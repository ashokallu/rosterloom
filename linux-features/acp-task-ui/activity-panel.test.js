"use strict";

// Focused activity-panel regressions: filter control shape, session
// pagination, conversation paging and the Resume "View activity" reveal.
//
// The panel is renderer code, so it is exercised through the same DOM stub
// the other panel tests use. The stub keeps the two facts these tests need
// that a plain object cannot: whether a node is attached to the tree, and
// whether a node was scrolled into view.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdtempSync, rmSync, readFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { acpTaskInlineFactory, acpTaskUiFactory } = require("./patch.js");
const { rendererBridgeSource } = require("./host-renderer-bridge.js");
const { ROUTES } = require("./host-main-bridge.js");

const TASK = "task-activity";
const TURN = "turn-activity";
const revision = "a".repeat(64);

function findAll(root, predicate, out = []) {
  for (const child of root.children || []) {
    // Text nodes carry no attributes, so only elements are offered.
    if (child.tagName && predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}
const find = (root, predicate) => findAll(root, predicate)[0] ?? null;

// The stub outlives one fixture, so the focused element is tracked here
// instead of through a global the test module does not own.
let currentDocument = null;

class Element {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {};
    this.isConnected = false; this.value = ""; this._text = ""; this.id = ""; this.open = true;
    this.disabled = false; this.hidden = false; this.checked = false;
    this.style = {}; this.dataset = {}; this.scrollCalls = 0;
  }
  set textContent(v) {
    this._text = String(v ?? "");
    this.children.forEach((child) => { child.parentNode = null; child.isConnected = false; });
    this.children = [];
  }
  get textContent() { return this._text + this.children.map((n) => n.textContent).join(""); }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  removeAttribute(name) { delete this.attributes[name]; }
  // A real select exposes its option children through `options`; the direct
  // send panel reads that collection when it pre-fills the loaded identity.
  get options() { return this.children.filter((child) => child.tagName === "option"); }
  get childElementCount() { return this.children.length; }
  appendChild(child) {
    child.remove?.();
    child.parentNode = this; child.isConnected = true;
    this.children.push(child); return child;
  }
  // Markup equality, as in a browser: properties that do not reflect are ignored.
  isEqualNode(other) {
    const same = (a, b) => {
      if (!(a instanceof Element) || !(b instanceof Element)) return !(a instanceof Element) &&
        !(b instanceof Element) && a?.textContent === b?.textContent;
      const shape = (n) => JSON.stringify([n.tagName, n._text, n.title || "", n.type || "", n.className || "",
        !!n.disabled, !!n.hidden, Object.entries(n.attributes).map(([k, v]) => [k, String(v)]).sort(), n.style]);
      return shape(a) === shape(b) && a.children.length === b.children.length &&
        a.children.every((child, index) => same(child, b.children[index]));
    };
    return same(this, other);
  }
  append(...children) { children.forEach((child) => this.appendChild(child)); }
  insertBefore(child, before) {
    child.remove?.();
    child.parentNode = this; child.isConnected = true;
    const index = this.children.indexOf(before);
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null; child.isConnected = false;
    return child;
  }
  replaceChildren(...children) {
    this._text = "";
    this.children.forEach((child) => { child.parentNode = null; child.isConnected = false; });
    this.children = [];
    this.append(...children);
  }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  removeEventListener(name) { delete this.listeners[name]; }
  querySelector(tag) {
    // The renderer reaches for an attribute selector when it patches a nested
    // grid in place, so the stub answers those the way a browser does.
    if (typeof tag === "string" && tag.startsWith("[") && tag.endsWith("]")) {
      const name = tag.slice(1, -1);
      return find(this, (n) => n.getAttribute?.(name) !== null);
    }
    return find(this, (n) => n.tagName === tag);
  }
  querySelectorAll(tag) { return (tag ? findAll(this, (n) => n.tagName === tag) : findAll(this, () => true)).filter(Boolean); }
  matches(selector) { return selector === "p" ? this.tagName === "P" : false; }
  contains(target) { return this === target || this.children.some((n) => n.contains?.(target)); }
  focus() { if (currentDocument) currentDocument.activeElement = this; }
  select() {}
  scrollIntoView() { this.scrollCalls += 1; }
  showModal() {}
  fire(name) { this.listeners[name]?.({ currentTarget: this, target: this }); }
}

function childRecord(index, turnId) {
  const childId = "child-" + String(index).padStart(2, "0");
  return {
    childId, parentTaskId: TASK, agentKind: "mcode", targetMode: "isolated-worktree",
    status: "running", label: "[workhorse] Session " + index,
    originTurnId: turnId, turnIds: [turnId],
  };
}

const mountedPanels = new Set();
test.afterEach(async () => {
  for (const unmount of mountedPanels) unmount();
  mountedPanels.clear();
  await Promise.resolve();
});

function fixture(options = {}) {
  const childCount = options.childCount ?? 25;
  const messageCount = options.messageCount ?? 0;
  // Turns are listed oldest first, the way the panel reads loaded history.
  const turnIds = options.turnIds ?? [TURN];
  const childTurn = options.childTurn ?? (() => turnIds[0]);
  const events = new Map();
  const body = new Element("body");
  body.isConnected = true;
  const document = {
    visibilityState: "visible", activeElement: null, body,
    addEventListener: (name, callback) => events.set(name, callback),
    removeEventListener: (name, callback) => {
      if (events.get(name) === callback) events.delete(name);
    },
    dispatchEvent: (event) => events.get(event.type)?.(event),
    // A disclosure starts closed in the browser. The stub opens every
    // element by default, which hides the state a reader sees first, so a
    // fixture can ask for the closed form.
    createElement: (tag) => {
      const element = new Element(tag);
      if (options.detailsClosed && tag === "details") element.open = false;
      return element;
    },
    createTextNode: (textContent) => ({ textContent }),
  };
  const agent = {
    kind: "mcode", label: "MiniMax Code", eligible: true, status: "ready",
    runtimeRevision: revision, catalogRevision: revision,
    capabilities: { readOnly: true, isolatedWorktree: true, currentBranch: false },
    modelOptions: [{ id: "minimax-code", label: "MiniMax Code", effortOptions: [{ id: "high", label: "High" }] }],
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
  };
  const children = [];
  const workbenchActivityAt = options.mountWorkbench ? new Date(Date.now() - 60_000).toISOString() : undefined;
  for (let index = 1; index <= childCount; index++) {
    const record = childRecord(index, childTurn(index));
    if (workbenchActivityAt) record.createdAt = workbenchActivityAt;
    children.push(options.childData ? options.childData(index, record) : record);
  }
  const details = new Map();
  children.forEach((item) => {
    const messages = [];
    for (let i = 1; i <= messageCount; i++) {
      messages.push({
        messageId: item.childId + "-m" + i, actor: i % 2 === 0 ? "agent" : "codex",
        text: "message " + i, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      });
    }
    const detail = {
      childId: item.childId, parentTaskId: TASK, agentKind: item.agentKind,
      targetMode: "isolated-worktree", status: "running", label: item.label,
      modelId: "minimax-code", effortId: "high", catalogRevision: revision, runtimeRevision: revision,
      accessMode: "trusted-full-host", messages, totalMessages: messages.length,
      historyTruncated: false, activity: [],
    };
    details.set(item.childId, options.detailData ? options.detailData(detail) : detail);
  });
  const bridge = options.bridgeOverride && typeof options.bridgeOverride === "object"
    ? options.bridgeOverride
    : {
    agents: [agent], eligibleAgents: [agent], acpEnabled: options.acpEnabled ?? true,
    hasSend: true, hasList: true, hasRead: true, hasCancel: true,
    async list() { bridge.lists++; return { children: children.map((item) => ({ ...item })), storedOnly: options.storedOnly ?? false }; },
    lists: 0,
    reads: 0,
    async read(params) {
      this.reads++;
      const detail = details.get(params && params.childId);
      if (!detail) return { error: "unknown child" };
      return { child: { ...detail, messages: detail.messages.map((m) => ({ ...m })) },
        ...(options.history ? { history: options.history } : {}) };
    },
    sends: [],
    followUps: [],
    replacements: [],
    replacementInspections: [],
    grantReads: 0,
    ...(typeof options.getGrantStatus === "function" ? {
      async getGrantStatus(payload) {
        bridge.grantReads++;
        return options.getGrantStatus(payload);
      },
    } : {}),
    async send(payload) {
      bridge.sends.push(payload);
      return typeof options.sendResult === "function" ? options.sendResult(payload)
        : options.sendResult ?? { ok: true };
    },
    async cancel() { return { ok: true }; },
    ...(typeof options.inspectLinkedReplacement === "function" ? {
      async inspectLinkedReplacement(payload) {
        bridge.replacementInspections.push(payload);
        return options.inspectLinkedReplacement(payload);
      },
    } : {}),
    ...(typeof options.startLinkedReplacement === "function" ? {
      async startLinkedReplacement(payload) {
        bridge.replacements.push(payload);
        return options.startLinkedReplacement(payload);
      },
    } : {}),
    ...(typeof options.sendGrantedFollowUp === "function" ? {
      async sendGrantedFollowUp(payload) {
        bridge.followUps.push(payload);
        return options.sendGrantedFollowUp(payload);
      },
    } : {}),
    ...(typeof options.findNativeSessions === "function" ? {
      nativeFinds: [],
      async findNativeSessions(payload) {
        bridge.nativeFinds.push(payload);
        return options.findNativeSessions(payload);
      },
    } : {}),
    ...(typeof options.branchNativeSession === "function" ? {
      nativeBranches: [],
      async branchNativeSession(payload) {
        bridge.nativeBranches.push(payload);
        return options.branchNativeSession(payload);
      },
    } : {}),
  };
  let timer = () => {};
  let now = Date.now();
  // A second window shares localStorage; the browser tells the other window of a change.
  const storageListeners = new Set();
  const clock = options.manualClock ? class extends Date { static now() { return now; } } : Date;
  const context = {
    document, Date: clock, __codexLinuxAcpTaskUiBridge: bridge,
    __codexLinuxAcpTurnPicker: { getSelection: () => null, getProjectRoot: () => null,
      openHomePicker: () => false, getSelectedAgentKinds: () => ["claude"] },
    ...(options.councilView ? { __codexLinuxAcpCouncilActivityView: options.councilView } : {}),
    ...(options.workbenchHelper ? { __codexLinuxAcpWorkbenchV1: options.workbenchHelper } : {}),
    ...(options.slashMenu ? { __codexLinuxAcpSlashMenu: options.slashMenu } : {}),
    ...(options.webCrypto ? { crypto: require("node:crypto").webcrypto, TextEncoder } : {}),
    ...(options.localStorage ? {
      localStorage: options.localStorage,
      addEventListener: (name, callback) => { if (name === "storage") storageListeners.add(callback); },
      removeEventListener: (name, callback) => { if (name === "storage") storageListeners.delete(callback); },
    } : {}),
    setTimeout, clearTimeout, setInterval: callback => { timer = callback; return 0; }, clearInterval: () => {},
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    MutationObserver: class { observe() {} disconnect() {} },
  };
  if (options.animationFrames) {
    context.requestAnimationFrame = (callback) => options.animationFrames.push(callback);
  }
  const factory = vm.runInNewContext("(" + acpTaskInlineFactory.toString() + ")()", context);
  currentDocument = document;
  const mount = new Element("div");
  body.appendChild(mount);
  const props = factory.Entry({
    jsx: (_, p) => p,
    conversationId: TASK,
    entries: turnIds.map((turnId) => ({ turn: { turnId,
      status: (typeof options.turnStatus === "function" ? options.turnStatus(turnId) : options.turnStatus) ?? "completed",
    } })),
  });
  assert.ok(props && typeof props.ref === "function", "session entry binds");
  props.ref(mount);
  mountedPanels.add(() => {
    mount.remove();
    props.ref(null);
  });
  // A task can be mounted in the conversation and in the Workbench at the same
  // time. Both surfaces show the same activity, so both are mounted here.
  let workbenchMount = null;
  if (options.mountWorkbench) {
    workbenchMount = new Element("div");
    body.appendChild(workbenchMount);
    const release = factory.mount(workbenchMount, TASK, turnIds.map((turnId) => ({ turn: { turnId,
      status: (typeof options.turnStatus === "function" ? options.turnStatus(turnId) : options.turnStatus) ?? "completed",
    } })), undefined, "workbench");
    mountedPanels.add(() => {
      if (typeof release === "function") release();
      workbenchMount.remove();
    });
  }
  return {
    mount, body, bridge, children, factory, props, createElement: document.createElement, fireTimer: () => timer(),
    workbenchMount,
    advanceClock: (ms) => { now += ms; },
    emitChildChange: () => document.dispatchEvent({ type: "codex-acp-child-change" }),
    revealInWorkbench: (childId) => document.dispatchEvent({
      type: "codex-acp-reveal-child", detail: { taskId: TASK, childId, workbenchOnly: true },
    }),
    fireStorage: (event) => { for (const callback of [...storageListeners]) callback(event); },
    storageListenerCount: () => storageListeners.size,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
function withoutIdempotencyKey(payload) {
  const copy = JSON.parse(JSON.stringify(payload));
  assert.match(copy.idempotencyKey, /^acp-[a-z0-9-]+$/i,
    "the launched action carries a bounded idempotency key");
  delete copy.idempotencyKey;
  return copy;
}
async function flush(turns = 30) { for (let i = 0; i < turns; i++) await tick(); }

const scopeButtons = (mount) => findAll(mount, (n) => n.tagName === "button" &&
  n.getAttribute("data-acp-scope-filter") !== null);
const sessionCards = (mount) => findAll(mount, (n) => n.tagName === "details" &&
  n.getAttribute("data-acp-session-card") !== null);
const sessionGroups = (mount) => findAll(mount, (n) => n.tagName === "details" &&
  n.getAttribute("data-acp-session-group") !== null);
const groupChoice = (mount, name) => find(mount, (n) => n.tagName === "input" &&
  n.getAttribute("aria-label") === "Group by " + name);
const panelStyle = (mount) => (find(mount, (n) => n.tagName === "style") || { textContent: "" }).textContent;

test("Turn and source options are filter buttons that share the other filter controls", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  const buttons = scopeButtons(f.mount);
  // This test only inspects the control family; start from an unpressed row.
  for (const button of buttons) {
    if (button.getAttribute("aria-pressed") === "true") button.fire("click");
  }
  await flush();
  assert.equal(buttons.length, 7, "one button per turn and source option");
  const scopes = buttons.map((b) => b.getAttribute("data-acp-scope-filter")).sort();
  assert.deepEqual(scopes, ["last", "panel", "recent", "resumed", "resumed-turn", "team", "turn"]);
  const labels = findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-scope-label") !== null)
    .map((n) => n.textContent);
  assert.deepEqual(labels, ["Chat turn", "Source"], "chat-turn and source scopes are explicitly grouped");
  for (const button of buttons) {
    assert.equal(button.getAttribute("aria-pressed"), "false", "scope starts unpressed: " + button.textContent);
    assert.ok(button.getAttribute("aria-label"), "scope button keeps an accessible name: " + button.textContent);
  }
  // The scope row is styled by the same rules as the status filter buttons,
  // so both families look and behave alike.
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-toolbar-row=status\]>button[^{]*,\[data-acp-task-id\] \[data-acp-toolbar-row=scope\] \[data-acp-scope-filters\]>button\{/,
    "scope buttons share the filter button rule");
  assert.match(css, /\[data-acp-toolbar-row=scope\] \[data-acp-scope-filters\]>button\[aria-pressed=true\]/,
    "scope buttons share the pressed treatment");
  assert.doesNotMatch(css, /\[data-acp-scope-filters\] label\{/, "the old plain label rule is gone");
});

test("the activity dashboard names its major sections", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  for (const [section, label] of [["overview", "Activity overview"],     ["filters", "Session filters"], ["sessions", "Sessions"]]) {
    const heading = find(f.mount, (n) => n.getAttribute("data-acp-section-title") === section);
    assert.equal(heading?.tagName, "h3");
    assert.equal(heading.textContent, label);
  }
});

test("chat-turn scopes combine while source scopes stay exclusive", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  for (const button of scopeButtons(f.mount)) {
    if (button.getAttribute("aria-pressed") === "true") button.fire("click");
  }
  await flush();
  const byId = (id) => scopeButtons(f.mount).find((b) => b.getAttribute("data-acp-scope-filter") === id);
  const last = byId("last");
  last.fire("click");
  await flush();
  assert.equal(last.getAttribute("aria-pressed"), "true", "clicked chat turn is pressed");
  const turn = byId("turn");
  turn.fire("click");
  await flush();
  assert.equal(turn.getAttribute("aria-pressed"), "true", "the current chat turn is pressed");
  assert.equal(last.getAttribute("aria-pressed"), "true", "current and previous chat turns combine (OR)");
  const panel = byId("panel");
  panel.fire("click");
  await flush();
  assert.equal(panel.getAttribute("aria-pressed"), "true");
  assert.equal(last.getAttribute("aria-pressed"), "false", "a source scope replaces the chat-turn scopes");
  assert.equal(turn.getAttribute("aria-pressed"), "false");
});

test("compaction status follows exact host evidence in inline and Workbench Activity", async () => {
  const f = fixture({ childCount: 1, mountWorkbench: true, sendGrantedFollowUp: () => ({ ok: true }) });
  const session = f.children[0];
  session.activityState = "idle";
  session.activityObservedAt = new Date().toISOString();
  session.followUpCapabilities = { queue: true };
  await flush();
  const read = f.bridge.read.bind(f.bridge);
  const older = "2026-10-01T00:00:00Z";
  const newer = "2026-10-01T00:01:00Z";
  const completed = "2026-10-01T00:02:00Z";
  const failed = "2026-10-01T00:03:00Z";
  const cards = [f.mount, f.workbenchMount].map((mount) => sessionCards(mount)[0]);
  for (const card of cards) {
    card.open = true;
    card.fire("toggle");
  }
  await flush();
  const statusOf = (card) => find(card, (node) => node.getAttribute("data-acp-compact-status") !== null);
  const readBoth = async () => {
    for (const card of cards) find(card, (node) => node.textContent === "Refresh details").fire("click");
    await flush();
  };
  const pollBoth = async () => {
    for (let tick = 0; tick < 4; tick++) {
      f.fireTimer();
      await flush();
    }
  };
  const expectStatus = (state, pattern) => {
    for (const card of cards) {
      assert.equal(statusOf(card).getAttribute("data-acp-send-state"), state);
      assert.match(statusOf(card).textContent, pattern);
    }
  };
  const compact = { messageId: "fixture-compact", childId: session.childId, text: "/compact" };
  let exactRows = [{ ...compact, childId: "unrelated-child", state: "queued" },
    { ...compact, messageId: "partial-text", textComplete: false, state: "queued" }];
  let occupancy = { lastCompactAt: older };
  let storedOnly = false;
  let recoveryPending = false;
  f.bridge.read = async (request) => {
    const result = await read(request);
    if (storedOnly) return { ...result, storedOnly: true };
    return { ...result, child: { ...result.child, contextOccupancy: occupancy },
      followUps: { childId: session.childId, items: exactRows, recoveryPending } };
  };
  session.followUps = { schema: 1, queueLength: 1, state: "queued", recent: 0 };
  f.emitChildChange();
  await readBoth();
  expectStatus("", /Last verified \/compact at 2026-10-01T00:00:00Z/);

  exactRows = [{ ...compact, state: "queued", position: 2 }];
  await readBoth();
  expectStatus("queued", /^\/compact queued.*position 2/);
  storedOnly = true;
  await readBoth();
  expectStatus("", /^$/);
  storedOnly = false;
  await readBoth();
  expectStatus("queued", /^\/compact queued.*position 2/);
  exactRows = [{ ...compact, state: "sent" }];
  await pollBoth();
  expectStatus("sending", /^Host is processing \/compact/);
  exactRows = [{ ...compact, state: "interrupted-uncertain", delivery: "uncertain" }];
  await readBoth();
  expectStatus("uncertain", /^\/compact delivery uncertain/);

  exactRows = [{ ...compact, state: "held", delivery: "not-dispatched", reason: "Resume to restore writer custody." }];
  await readBoth();
  expectStatus("held", /^\/compact held before dispatch\. Resume to restore writer custody/);
  for (const card of cards) {
    assert.equal(find(card, (node) => node.getAttribute("data-acp-action-compact-now") !== null).disabled, true);
    assert.equal(find(card, (node) => node.getAttribute("data-acp-action-queue-compact") !== null).disabled, true);
  }
  recoveryPending = true;
  exactRows = [];
  await readBoth();
  expectStatus("held", /^Last known: \/compact held before dispatch\. Resume to restore writer custody/);
  recoveryPending = false;
  exactRows = [{ ...compact, state: "queued", position: 1 }];
  const readsBeforeRelease = f.bridge.reads;
  await pollBoth();
  assert.ok(f.bridge.reads > readsBeforeRelease, "poll rechecks exact held rows after a recovery gap");
  expectStatus("queued", /^\/compact queued.*position 1/);

  exactRows = [{ ...compact, state: "delivered" }];
  occupancy = { lastCompactAt: older, lastAttemptAt: newer, lastCompactOutcome: "delivered" };
  await readBoth();
  expectStatus("", /Last verified \/compact at 2026-10-01T00:00:00Z.*completion unverified/);

  // The list sees a newer durable outcome before either exact detail changes.
  session.contextOccupancy = { lastCompactAt: completed, lastAttemptAt: failed, lastCompactOutcome: "failed" };
  await pollBoth();
  expectStatus("", /Last verified \/compact at 2026-10-01T00:02:00Z.*failed compaction attempt at 2026-10-01T00:03:00Z/);
  assert.equal(f.bridge.followUps.length, 0);
});

for (const surface of ["inline", "Workbench"]) {
  test(`${surface} Activity retains an exact compaction receipt through pending queue recovery`, async () => {
    const messageId = "fixture-accepted-compact";
    const f = fixture({ childCount: 2, mountWorkbench: surface === "Workbench",
      sendGrantedFollowUp: () => ({ queued: true, delivery: "queued", messageId }) });
    for (const session of f.children) {
      session.activityState = "idle";
      session.activityObservedAt = new Date().toISOString();
      session.followUpCapabilities = { queue: true };
      session.followUps = { schema: 1, queueLength: 0, recoveryPending: true, recent: 1 };
    }
    const [session, unrelated] = f.children;
    await flush();
    const read = f.bridge.read.bind(f.bridge);
    const pastRow = { messageId: "fixture-prior-compact", text: "/compact", state: "delivered" };
    let exactRows = [pastRow];
    let recoveryPending = true;
    f.bridge.read = async (request) => ({
      ...await read(request),
      followUps: { childId: request.childId, recent: request.childId === session.childId ? exactRows : [],
        recoveryPending },
    });
    const mount = f.workbenchMount || f.mount;
    const cardFor = (child) => sessionCards(mount).find((card) => card.getAttribute("data-acp-session-card") === child.childId);
    const action = (child, name) => find(cardFor(child), (node) => node.getAttribute("data-acp-action-" + name) !== null);
    for (const child of f.children) {
      const card = cardFor(child);
      card.open = true;
      card.fire("toggle");
    }
    await flush();
    const queue = action(session, "queue-compact");
    const compactNow = action(session, "compact-now");
    const status = find(cardFor(session), (node) => node.getAttribute("data-acp-compact-status") !== null);
    const poll = async () => {
      for (let tick = 0; tick < 4; tick++) {
        f.fireTimer();
        await flush();
      }
    };
    assert.equal(queue.disabled, false);
    queue.fire("click");
    await flush();
    assert.match(status.textContent, /^Host acknowledged queueing \/compact/);
    assert.equal(queue.disabled, true);
    assert.equal(compactNow.disabled, true);
    assert.equal(action(unrelated, "queue-compact").disabled, false);
    assert.equal(action(unrelated, "compact-now").disabled, false);
    queue.fire("click");
    assert.equal(f.bridge.followUps.length, 1);
    assert.equal(f.bridge.followUps[0].queueCompact, true);

    // Neither recovery settling nor a different compaction's terminal row
    // accounts for the receipt. The aggregate list stays unchanged.
    recoveryPending = false;
    await poll();
    assert.match(status.textContent, /^Host acknowledged queueing \/compact/);
    assert.equal(queue.disabled, true);
    exactRows = [{ ...pastRow, messageId, state: "queued", position: 1 }];
    const readsBeforeRecovery = f.bridge.reads;
    await poll();
    assert.ok(f.bridge.reads > readsBeforeRecovery, "poll rechecks the accepted receipt without a list change");
    assert.match(status.textContent, /^\/compact queued.*position 1/);
    assert.equal(queue.disabled, true);
    exactRows = [{ ...pastRow, messageId }];
    await poll();
    assert.equal(status.textContent, "");
    assert.equal(queue.disabled, false);
    assert.equal(compactNow.disabled, false);
  });
}

test("compaction retry stays fenced until its exact uncertain receipt settles", async () => {
  const messageId = "fixture-compact";
  const f = fixture({ childCount: 1, sendGrantedFollowUp: () => ({ delivery: "uncertain", messageId }) });
  const session = f.children[0];
  session.activityState = "idle";
  session.activityObservedAt = new Date().toISOString();
  await flush();
  const read = f.bridge.read.bind(f.bridge);
  let exactRows = [{ messageId: "prior-compact", text: "/compact", state: "delivered" }];
  f.bridge.read = async (request) => ({
    ...await read(request),
    followUps: { childId: session.childId, recent: exactRows },
  });
  const card = sessionCards(f.mount)[0];
  const compactNow = find(card, (node) => node.getAttribute("data-acp-action-compact-now") !== null);
  const status = find(card, (node) => node.getAttribute("data-acp-compact-status") !== null);
  const refresh = find(card, (node) => node.textContent === "Refresh details");
  assert.equal(compactNow.disabled, false);
  compactNow.fire("click");
  await flush();
  assert.equal(status.getAttribute("data-acp-send-state"), "uncertain");
  assert.equal(compactNow.disabled, true);
  compactNow.fire("click");
  assert.equal(f.bridge.followUps.length, 1);
  assert.equal(f.bridge.followUps[0].compactNow, true);
  assert.ok(f.bridge.followUps[0].idempotencyKey);

  exactRows = [{ messageId, text: "/compact", state: "sent", delivery: "invoked-unconfirmed" }];
  refresh.fire("click");
  await flush();
  assert.equal(compactNow.disabled, true);
  assert.equal(status.getAttribute("data-acp-send-state"), "uncertain");

  exactRows = [{ messageId, text: "/compact", state: "failed", delivery: "failed" }];
  refresh.fire("click");
  await flush();
  assert.equal(compactNow.disabled, false);
  assert.equal(status.textContent, "");
});

test("two expanded sessions keep metrics visible and retain independent details", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  const [first, second] = sessionCards(f.mount);
  first.open = true;
  first.fire("toggle");
  second.open = true;
  second.fire("toggle");
  await flush();

  const detailsOf = card => find(card, n => n.tagName === "details" &&
    n.children[0]?.textContent.startsWith("Session details"));
  const metricsOf = card => find(card, n => n.getAttribute("data-acp-metrics-body") !== null);
  for (const card of [first, second]) {
    const details = detailsOf(card);
    const metrics = metricsOf(card);
    assert.equal(details.open, false);
    assert.ok(metrics);
    assert.equal(find(details, n => n === metrics), null);
    for (const label of ["Requested", "Mode", "Cost"]) {
      const field = find(card, n => n.getAttribute("data-acp-session-field") === label);
      assert.ok(field);
      assert.equal(find(details, n => n === field), null);
    }
  }
  detailsOf(first).open = true;
  detailsOf(first).fire("toggle");
  const refresh = find(f.mount, n => n.getAttribute("aria-label") === "Refresh ACP activity");
  refresh.fire("click");
  await flush();

  const [refreshedFirst, refreshedSecond] = sessionCards(f.mount);
  assert.equal(refreshedFirst.open, true);
  assert.equal(refreshedSecond.open, true);
  assert.equal(detailsOf(refreshedFirst).open, true);
  assert.equal(detailsOf(refreshedSecond).open, false);
});

test("Activity remounts share a busy retry and retain only the same chat's last verified list", async () => {
  // The Workbench opens on Last 24 hours, which an unknown time never matches.
  const createdAt = new Date(Date.now() - 60000).toISOString();
  const f = fixture({ childCount: 167, manualClock: true, childData: (index, record) => ({
    ...record, createdAt, activityObservedAt: new Date().toISOString(), activityState: index === 0 ? "working" : "idle"
  }) });
  await flush();
  const total = root => find(root, n => n.getAttribute("data-acp-overview-count") === "total")?.textContent;
  assert.equal(total(f.mount), "167 sessions");
  f.props.ref(null);
  const goodList = f.bridge.list;
  let calls = 0;
  f.bridge.list = async () => {
    calls++;
    return { code: "STORE_BUSY", error: "Journal lock wait expired" };
  };
  const releases = [];
  function open(task, surface) {
    const root = new Element("div");
    f.body.appendChild(root);
    releases.push(f.factory.mount(root, task, [{ turn: { turnId: TURN } }], undefined, surface));
    return root;
  }
  try {
    const inline = open(TASK);
    const workbench = open(TASK, "workbench");
    for (const root of [inline, workbench]) {
      assert.equal(total(root), "167 sessions");
      assert.match(root.textContent, /Stale · last checked/);
    }
    await flush();
    assert.equal(calls, 1);
    for (let retry = 0; retry < 3; retry++) {
      f.advanceClock(3000);
      for (let tick = 0; tick < 4; tick++) f.fireTimer();
      await flush();
      assert.equal(calls, retry + 2);
      assert.match(workbench.textContent, /Session updates delayed/);
    }
    f.advanceClock(61000);
    const late = open(TASK, "workbench");
    await flush();
    assert.equal(total(late), "167 sessions");
    assert.match(late.textContent, /Live counts unavailable/);
    assert.match(late.textContent, /Session updates delayed/);
    const other = open(TASK + "-other");
    await flush();
    assert.equal(total(other), undefined);
    assert.match(other.textContent, /Waiting for the session list/);
    f.bridge.list = goodList;
    f.advanceClock(3000);
    for (let tick = 0; tick < 4; tick++) f.fireTimer();
    await flush();
    for (const root of [inline, workbench, late]) {
      assert.equal(total(root), "167 sessions");
      assert.doesNotMatch(root.textContent, /Session updates delayed|Stale · last checked/);
    }
    assert.doesNotMatch(other.textContent, /167 sessions/);
  } finally {
    releases.forEach(release => release());
  }
});

test("Activity remount never treats an explicit list failure as a busy or successful snapshot", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  f.bridge.list = async () => ({ ok: false, code: "STORE_CORRUPT", error: "Invalid record", children: [] });
  const root = new Element("div");
  f.body.appendChild(root);
  const release = f.factory.mount(root, TASK, [{ turn: { turnId: TURN } }], undefined, "workbench");
  try {
    await flush();
    assert.match(root.textContent, /ACP activity refresh failed: Invalid record/);
    assert.doesNotMatch(root.textContent, /Session updates delayed/);
  } finally { release(); }
});

test("journal lock contention keeps the last list and automatically recovers after backoff", async () => {
  const f = fixture({ childCount: 3, manualClock: true });
  await flush();
  const refresh = find(f.mount, n => n.getAttribute("aria-label") === "Refresh ACP activity");
  const goodList = f.bridge.list;
  let calls = 0;
  let settleBusy;
  f.bridge.list = (...args) => {
    calls++;
    if (calls > 1) return goodList(...args);
    return new Promise(resolve => { settleBusy = resolve; });
  };
  refresh.fire("click");
  await tick();
  f.emitChildChange();
  f.emitChildChange();
  settleBusy({ code: "STORE_BUSY", error: "Journal mutex temporarily contended" });
  await flush();
  const warning = find(f.mount, n => n.getAttribute("data-acp-activity-severity") === "warning");
  assert.match(warning?.textContent ?? "", /Showing the last known list/);
  for (let i = 0; i < 8; i++) f.fireTimer();
  await flush();
  assert.equal(calls, 1);

  f.advanceClock(6000);
  for (let i = 0; i < 4; i++) f.fireTimer();
  await flush();
  assert.equal(calls, 2);
  assert.doesNotMatch(warning.textContent, /Showing the last known list/);
});

test("quiet ticks do not queue another list behind an in-flight activity refresh", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  const refresh = find(f.mount, n => n.getAttribute("aria-label") === "Refresh ACP activity");
  const goodList = f.bridge.list;
  let calls = 0;
  let resolveList;
  f.bridge.list = (...args) => {
    calls++;
    if (calls !== 1) return goodList(...args);
    return new Promise(resolve => {
      resolveList = () => resolve(goodList(...args));
    });
  };
  refresh.fire("click");
  await tick();
  for (let i = 0; i < 8; i++) f.fireTimer();
  assert.equal(calls, 1);
  resolveList();
  await flush();
  assert.equal(calls, 1);
});

test("a slow or busy refresh preserves last-known status and open messages at 18 sessions", async () => {
  const observedAt = new Date().toISOString();
  const olderObservation = new Date(Date.parse(observedAt) - 10000).toISOString();
  const f = fixture({ childCount: 18, messageCount: 1, mountWorkbench: true, manualClock: true,
    childData: (index, record) => ({ ...record, activityState: index <= 16 ? "working" : "idle",
      activityObservedAt: index === 16 ? olderObservation : observedAt }) });
  await flush();
  const summary = (root) => find(root, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  const rows = (root) => findAll(root, n => n.getAttribute("data-acp-activity-mini-row") !== null);
  const empty = () => find(f.workbenchMount, n => n.getAttribute("data-acp-activity-mini-empty") !== null).textContent;
  assert.equal(rows(f.workbenchMount).length, 18);
  assert.match(summary(f.workbenchMount).textContent, /16 active.*2 waiting for follow-up/);
  const activeFilter = find(f.mount, n => n.getAttribute("data-acp-active-filter") !== null);
  const working = new Set(f.children.filter(child => child.activityState === "working" &&
    child.activityObservedAt !== olderObservation).map(child => child.childId));
  const card = find(f.mount, n => working.has(n.getAttribute("data-acp-session-card")));
  assert.ok(card, "the current page has an active card");
  card.open = true;
  card.fire("toggle");
  await flush();
  assert.ok(card?.textContent.includes("message 1"), "an active card has loaded messages");

  let settle;
  f.bridge.list = () => new Promise(resolve => { settle = resolve; });
  const row = rows(f.workbenchMount)[0];
  f.fireTimer(); await tick();
  assert.ok(rows(f.workbenchMount)[0] === row, "starting a poll does not rebuild the existing rows");

  f.advanceClock(46000);
  f.fireTimer(); await tick();
  assert.match(summary(f.workbenchMount).textContent, /16 active.*2 waiting for follow-up/);
  assert.match(summary(f.workbenchMount).textContent, /last known/i);
  assert.ok(f.mount.contains(card) && card.textContent.includes("message 1"));
  f.advanceClock(7000);
  f.fireTimer(); await tick();
  assert.match(summary(f.workbenchMount).textContent, /15 active.*2 waiting for follow-up/);
  const staleRows = rows(f.workbenchMount).filter(row => find(row, n =>
    n.getAttribute("data-acp-activity-mini-status") !== null && n.getAttribute("data-tone") === "stale"));
  assert.equal(staleRows.length, 1, "only the older observation turns stale during the pending poll");
  assert.match(summary(f.workbenchMount).textContent, /last known/i);
  activeFilter.fire("click");
  settle({ code: "STORE_BUSY", error: "Journal mutex temporarily contended" });
  await flush();
  assert.ok(f.mount.contains(card) && card.textContent.includes("message 1"));
  activeFilter.fire("click");
  await flush();
  assert.equal(rows(f.workbenchMount).length, 18);

  f.advanceClock(8000);
  f.fireTimer(); await tick();
  assert.equal(rows(f.workbenchMount).length, 0, "expired evidence is removed even while the retry is pending");
  assert.doesNotMatch(summary(f.workbenchMount).textContent, /active|waiting for follow-up/);
  assert.match(empty(), /unverified/);
  settle({ children: [] });
  await flush();
  assert.equal(empty(), "No open ACP sessions.");
});

test("authoritative closure and a chat switch retire older activity at 18 sessions", async () => {
  const f = fixture({ childCount: 18, mountWorkbench: true,
    childData: (_, record) => ({ ...record, activityState: "idle", activityObservedAt: new Date().toISOString() }) });
  await flush();
  const summary = (root) => find(root, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  const refresh = (root) => find(root, n => n.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
  assert.match(summary(f.mount).textContent, /18 waiting for follow-up/);
  const original = await f.bridge.list();
  f.bridge.list = async () => ({ children: [{ ...original.children[0], status: "succeeded", activityState: "closed" }] });
  refresh(f.mount); await flush();
  assert.doesNotMatch(summary(f.mount).textContent, /waiting for follow-up/);
  f.bridge.list = async () => ({ children: [] });
  refresh(f.mount); await flush();
  assert.equal(summary(f.mount).textContent, "ACP activity");

  let settleOld;
  f.bridge.list = ({ conversationId }) => conversationId === TASK
    ? new Promise(resolve => { settleOld = resolve; }) : Promise.resolve({ children: [] });
  refresh(f.mount); await tick();
  f.props.ref(null);
  const next = f.factory.Entry({ jsx: (_, props) => props, conversationId: "activity-other-chat", entries: [] });
  next.ref(f.mount);
  mountedPanels.add(() => next.ref(null));
  await flush();
  settleOld(original);
  await flush();
  assert.equal(summary(f.mount).textContent, "ACP activity");
  assert.match(summary(f.workbenchMount).textContent, /18 waiting for follow-up/,
    "the original chat's mounted Workbench view retains its own data");
});

test("a failed activity refresh keeps the last list visibly stale until a verified refresh", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  const summary = find(f.mount, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  const refresh = find(f.mount, n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh ACP activity");
  const goodList = f.bridge.list;
  let failures = 0;
  f.bridge.list = async () => { failures++; return { error: "host unavailable" }; };
  refresh.fire("click"); await flush();
  assert.equal(summary.textContent, "ACP activity",
    "a failed refresh hides live-only badges instead of showing an unavailable count");
  assert.doesNotMatch(summary.textContent, /last known status|most recent ACP turn|unavailable/);
  assert.match(find(f.mount, n => n.getAttribute("data-acp-activity-status") !== null).textContent, /statuses may be out of date/);
  assert.match(find(f.mount, n => n.getAttribute("data-acp-overview") !== null).textContent, /Live counts unavailable/);
  assert.match(find(f.mount, n => n.tagName === "button" && n.textContent.startsWith("Idle now")).textContent, /Idle now \(—\)/);
  assert.equal(findAll(f.mount, n => n.getAttribute("data-acp-session-card") !== null).length, 3);
  assert.match(find(f.mount, n => n.getAttribute("data-acp-session-card") !== null).textContent, /last known/);
  const failuresAfterRefresh = failures;
  for (let i = 0; i < 8; i++) f.fireTimer();
  await flush();
  assert.equal(failures, failuresAfterRefresh, "automatic retries back off after a failure");
  f.bridge.list = goodList;
  refresh.fire("click"); await flush();
  assert.doesNotMatch(summary.textContent, /last known status|unavailable/);
});

test("the ACP activity Workbench action occupies an end-aligned slot in the lower row", async () => {
  const nodeAction = () => ({ tagName: "SPAN", children: [], style: { cssText: "" }, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; }, addEventListener() {}, remove() {} });
  const f = fixture({ childCount: 0, workbenchHelper: { action: () => nodeAction() } });
  await flush();
  const summary = find(f.mount, (node) => node.tagName === "summary" &&
    node.textContent.startsWith("ACP activity"));
  assert.equal(summary.children.length, 2);
  const [title, lower] = summary.children;
  assert.equal(title.getAttribute("data-acp-summary-kind"), "title");
  assert.equal(lower.getAttribute("data-acp-summary-lower"), "");
  assert.equal(lower.children.length, 1, "the action is the only lower-row item when there are no badges");
  const [slot] = lower.children;
  assert.equal(slot.getAttribute("data-acp-summary-action"), "");
  assert.match(panelStyle(f.mount), /\[data-acp-summary-lower\]>\[data-acp-summary-action\]\{[^}]*margin-inline-start:auto/,
    "the action slot aligns to the end of the lower row");
  assert.equal(slot.children[0].tagName, "SPAN");
});

test("activity remains unavailable when no verified list has ever loaded", async () => {
  const f = fixture({ childCount: 1 });
  f.bridge.list = async () => ({ error: "host unavailable" });
  await flush();
  const summary = find(f.mount, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  assert.equal(summary.textContent, "ACP activity");
  assert.equal(find(f.mount, (n) => n.getAttribute?.("data-acp-overview-count") === "total"), null,
    "an unavailable total is not styled as a session count");
  assert.equal(findAll(f.mount, n => n.getAttribute("data-acp-session-card") !== null).length, 0);
});

test("Active now clearly reports both off and on states", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  const active = find(f.mount, (n) => n.tagName === "button" &&
    n.getAttribute("data-acp-active-filter") !== null);
  assert.ok(active, "Active now renders as a button");
  assert.match(active.textContent, /Active now/);
  assert.equal(active.getAttribute("aria-pressed"), "false");
  assert.equal(find(active, (n) => n.getAttribute("data-acp-active-state") !== null).textContent, "Off");
  assert.ok(active.getAttribute("aria-label"), "Active now keeps an accessible name");
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-toolbar-row=status\]>\[data-acp-active-filter\]\{[^}]*--acp-filter-accent:#22c55e/,
    "Active now has its own accent instead of the shared filter colour");
  active.fire("click");
  await flush();
  assert.equal(active.getAttribute("aria-pressed"), "true", "Active now reports the pressed state");
  assert.equal(find(active, (n) => n.getAttribute("data-acp-active-state") !== null).textContent, "On");
  active.fire("click");
  await flush();
  assert.equal(active.getAttribute("aria-pressed"), "false");
  assert.equal(find(active, (n) => n.getAttribute("data-acp-active-state") !== null).textContent, "Off");
});

test("the session list shows at most fifteen cards per page with older and newer navigation", async () => {
  const f = fixture({ childCount: 35 });
  await flush();
  assert.equal(sessionCards(f.mount).length, 15, "one page holds fifteen session cards");
  const range = find(f.mount, (n) => n.getAttribute("data-acp-session-range") !== null);
  assert.equal(range.textContent, "1–15 of 35");
  assert.match(find(f.mount, (n) => n.getAttribute("data-acp-filter-summary") !== null).textContent,
    /Showing 1–15 of 35 matching sessions/);
  const older = find(f.mount, (n) => n.tagName === "button" && n.getAttribute("aria-label") === "Older sessions");
  const newer = find(f.mount, (n) => n.tagName === "button" && n.getAttribute("aria-label") === "Newer sessions");
  assert.ok(older && newer, "older and newer navigation renders");
  assert.equal(older.textContent, "Older sessions");
  assert.equal(newer.textContent, "Newer sessions");
  assert.equal(newer.disabled, true, "newer is disabled on the first page");
  assert.equal(older.disabled, false, "older is available");
  older.fire("click");
  await flush();
  assert.equal(sessionCards(f.mount).length, 15, "the second page still holds ten cards");
  assert.equal(find(f.mount, (n) => n.getAttribute("data-acp-session-range") !== null).textContent, "16–30 of 35");
  assert.match(find(f.mount, (n) => n.getAttribute("data-acp-filter-summary") !== null).textContent,
    /Showing 16–30 of 35 matching sessions/);
  assert.equal(find(f.mount, (n) => n.tagName === "button" && n.getAttribute("aria-label") === "Newer sessions").disabled, false);
  older.fire("click");
  await flush();
  assert.equal(find(f.mount, (n) => n.getAttribute("data-acp-session-range") !== null).textContent, "31–35 of 35");
  assert.equal(sessionCards(f.mount).length, 5, "the last page holds the remainder");
  assert.equal(find(f.mount, (n) => n.tagName === "button" && n.getAttribute("aria-label") === "Older sessions").disabled, true);
  find(f.mount, (n) => n.tagName === "button" && n.getAttribute("aria-label") === "Newer sessions").fire("click");
  await flush();
  assert.equal(find(f.mount, (n) => n.getAttribute("data-acp-session-range") !== null).textContent, "16–30 of 35");
});

test("the page navigation is its own control beside the session list", async () => {
  const f = fixture({ childCount: 35 });
  await flush();
  const nav = find(f.mount, (n) => n.getAttribute("data-acp-page-nav") !== null);
  assert.ok(nav, "the page navigation renders as its own group");
  assert.equal(nav.getAttribute("aria-label"), "Session page navigation");
  const status = find(nav, (n) => n.getAttribute("data-acp-page-nav-status") !== null);
  assert.equal(status.textContent, "Page 1 of 3 · Sessions 1–15 of 35",
    "the navigation states the page it is on and the sessions it shows");
  const older = find(nav, (n) => n.getAttribute("data-acp-page-direction") === "older");
  const newer = find(nav, (n) => n.getAttribute("data-acp-page-direction") === "newer");
  assert.ok(older && newer, "both page directions live in the navigation");
  // Paging is not a filter, so it no longer rides along in the Sort group.
  const sortRow = find(f.mount, (n) => n.getAttribute("data-acp-toolbar-row") === "sort");
  assert.ok(sortRow, "the sort row still renders");
  assert.equal(findAll(sortRow, (n) => n.getAttribute("data-acp-page-direction") !== null).length, 0,
    "the sort group no longer carries the page navigation");
  // The navigation is rendered with the list it controls.
  const body = find(f.mount, (n) => n.getAttribute("data-acp-sessions-content") !== null);
  const list = find(f.mount, (n) => n.getAttribute("data-acp-session-groups") !== null);
  assert.ok(body.children.indexOf(nav) >= 0 && body.children.indexOf(list) >= 0,
    "the navigation and the session list both live in the panel body");
  assert.ok(body.children.indexOf(nav) < body.children.indexOf(list),
    "the navigation is rendered above the session list");
  assert.equal(older.getAttribute("aria-controls"), list.id, "the navigation points at the session list");
});

test("the available page control stands out and the unavailable one does not", async () => {
  const f = fixture({ childCount: 35 });
  await flush();
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-page-button\]:not\(:disabled\)\{[^}]*#60a5fa/,
    "an available page button carries the accent");
  assert.match(css, /\[data-acp-page-button\]:disabled\{[^}]*cursor:not-allowed/,
    "an unavailable page button reads as disabled");
  assert.match(css, /\[data-acp-page-button\]:focus-visible\{[^}]*outline:2px solid Highlight/,
    "the page buttons keep a visible focus ring");
  const older = find(f.mount, (n) => n.getAttribute("data-acp-page-direction") === "older");
  const newer = find(f.mount, (n) => n.getAttribute("data-acp-page-direction") === "newer");
  const status = find(f.mount, (n) => n.getAttribute("data-acp-page-nav-status") !== null);
  assert.equal(older.disabled, false, "older sessions is available on the first page");
  assert.equal(newer.disabled, true, "newer sessions is unavailable on the first page");
  older.fire("click");
  await flush();
  older.fire("click");
  await flush();
  assert.equal(older.disabled, true, "older sessions is unavailable on the last page");
  assert.equal(newer.disabled, false, "newer sessions is available once the list is paged");
  assert.equal(status.textContent, "Page 3 of 3 · Sessions 31–35 of 35", "the readout follows the page");
  // One page of sessions needs no navigation at all.
  const single = fixture({ childCount: 15 });
  await flush();
  assert.equal(find(single.mount, (n) => n.getAttribute("data-acp-page-nav") !== null).hidden, true,
    "the navigation is hidden when every session fits on one page");
});

test("sessions start ungrouped and optionally group by role, agent, or both", async () => {
  const f = fixture({ childCount: 8, childData: (index, record) => ({
    ...record, agentKind: index % 2 ? "mcode" : "muse",
    label: (index <= 4 ? "[workhorse] " : "[code-reviewer] ") + "Session " + index,
  }) });
  await flush();
  const role = groupChoice(f.mount, "role"), agent = groupChoice(f.mount, "agent");
  const list = find(f.mount, (n) => n.getAttribute("data-acp-session-groups") !== null);
  assert.ok(role && agent);
  assert.equal(role.checked, false);
  assert.equal(agent.checked, false);
  assert.equal(sessionGroups(f.mount).length, 0);
  const cards = sessionCards(f.mount);
  assert.equal(list.children.length, 8);
  assert.ok(cards.every((card) => card.parentNode === list));
  const first = cards[0];
  first.open = true; first.fire("toggle");
  await flush();
  const reads = f.bridge.reads;

  role.checked = true; role.fire("change");
  await flush();
  assert.deepEqual(sessionGroups(f.mount).map((group) => JSON.parse(group.getAttribute("data-acp-session-group"))),
    [["role", "workhorse"], ["role", "code-reviewer"]]);
  // The role group names its kind on the group and on the role label node, so
  // the accent rule can colour it without relying on text.
  const roleGroups = sessionGroups(f.mount);
  assert.deepEqual(roleGroups.map((group) => group.getAttribute("data-acp-group-role")),
    ["workhorse", "code-reviewer"], "role groups carry their role kind");
  for (const group of roleGroups) {
    const kind = group.getAttribute("data-acp-group-role");
    const roleLabel = group.children[0].children[0];
    assert.equal(roleLabel.getAttribute("data-acp-role"), kind,
      "the role label names the same kind as its group");
  }
  assert.equal(sessionCards(f.mount)[0], first, "regrouping retains the existing card and conversation state");
  assert.equal(first.open, true);
  assert.equal(f.bridge.reads, reads, "regrouping does not re-read an already open session");

  role.checked = false; role.fire("change");
  agent.checked = true; agent.fire("change");
  await flush();
  assert.deepEqual(sessionGroups(f.mount).map((group) => JSON.parse(group.getAttribute("data-acp-session-group"))),
    [["agent", "mcode"], ["agent", "muse"]]);
  assert.deepEqual(sessionGroups(f.mount).map((group) => group.getAttribute("data-acp-group-role")),
    ["", ""], "agent groups carry no role kind");
  const agentNames = sessionGroups(f.mount).map((group) =>
    find(group, (node) => node.getAttribute && node.getAttribute("data-acp-agent-name") !== null));
  assert.deepEqual(agentNames.map((node) => node.textContent).sort(), ["MiniMax Code", "Muse"],
    "agent groups carry the accented agent-name label");
  assert.deepEqual(agentNames.map((node) => node.getAttribute("data-acp-agent-kind")).sort(),
    ["mcode", "muse"], "the agent-name label keeps the exact kind");

  role.checked = true; role.fire("change");
  await flush();
  const nested = sessionGroups(f.mount);
  const outer = nested.filter((group) => JSON.parse(group.getAttribute("data-acp-session-group")).length === 2);
  const inner = nested.filter((group) => JSON.parse(group.getAttribute("data-acp-session-group")).length === 4);
  assert.equal(outer.length, 2);
  assert.equal(inner.length, 4);
  assert.ok(inner.every((group) => group.parentNode.parentNode === outer.find((parent) => parent.contains(group))),
    "agents are nested inside their role");
  assert.ok(nested.every((group) => group.open), "new groups show their sessions immediately");
  assert.equal(f.bridge.reads, reads);

  role.checked = false; role.fire("change");
  agent.checked = false; agent.fire("change");
  await flush();
  assert.equal(sessionGroups(f.mount).length, 0);
  assert.ok(sessionCards(f.mount).every((card) => card.parentNode === list));
  assert.equal(first.open, true);
});

test("the real host list projection drives the failed-turn card and its counts", async () => {
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "acp-panel-host-turn-"));
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
  const revision = createHash("sha256").update("panel-host-failed-turn").digest("hex");
  async function seed({ failedTurn }) {
    const created = await store.create({ parentTaskId: TASK, agentKind: "test-agent",
      targetMode: "read-only", target: "/workspace", modelId: "test-model", effortId: "high",
      catalogRevision: revision, runtimeRevision: revision, actor: "user", text: "Investigate" });
    const childId = created.childId;
    const child = (await store.read({ childId })).child;
    const promptId = child.messages.findLast((message) => message.actor !== "agent").messageId;
    await store.recordActivity({ childId, messageId: promptId, stage: "adapter-invoked" });
    if (failedTurn) {
      await store.recordActivity({ childId, messageId: promptId, stage: "response-observed" });
      await store.recordActivity({ childId, messageId: promptId, stage: "failed-after-response" });
    } else {
      await store.recordActivity({ childId, messageId: promptId, stage: "complete" });
    }
    await store.setStatus({ childId, status: "succeeded" });
    return childId;
  }
  try {
    const failedChildId = await seed({ failedTurn: true });
    const cleanChildId = await seed({ failedTurn: false });
    // The projection the panel consumes, straight from the host list route.
    const listed = await host.list({ conversationId: TASK });
    assert.equal(listed.ok, true, listed.error);
    const projection = listed.json;
    const projectionFailed = projection.children.filter((child) => child.turnStatus === "failed");
    assert.equal(projectionFailed.length, 1, "the host projects exactly one retained failed turn");
    assert.equal(projectionFailed[0].childId, failedChildId);

    const f = fixture({ childCount: 0, bridgeOverride: {
      agents: [], eligibleAgents: [], acpEnabled: true,
      hasSend: true, hasList: true, hasRead: true, hasCancel: true,
      lists: 0, reads: 0, sends: [], followUps: [],
      async list() { this.lists++; const result = await host.list({ conversationId: TASK });
        return result.ok ? result.json : { error: result.error }; },
      async read(params) { this.reads++; const result = await host.read({ conversationId: TASK,
        childId: params.childId }); return result.ok ? result.json : result; },
      async cancel() { return { ok: true }; },
      async send() { return { ok: true }; },
    } });
    await flush();
    // Both sessions are closed; reveal them through the closed/unavailable control.
    const showClosed = findAll(f.mount, (node) => node.tagName === "button" &&
      /^Show closed \/ unavailable \(/.test(node.textContent))[0];
    assert.ok(showClosed, "the panel accounts for the closed sessions");
    showClosed.fire("click");
    await flush(30);

    const cardFor = (childId) => find(f.mount, (node) =>
      node.getAttribute && node.getAttribute("data-acp-session-card") === childId);
    const failedCard = cardFor(failedChildId);
    const cleanCard = cardFor(cleanChildId);
    assert.ok(failedCard, "the failed-turn session card renders from the host projection");
    assert.ok(cleanCard, "the clean session card renders from the host projection");
    assert.match(failedCard.textContent, /failed turn · session retained/);
    assert.doesNotMatch(cleanCard.textContent, /failed turn/);

    const summary = find(f.mount, (node) => node.tagName === "summary" &&
      node.textContent.startsWith("ACP activity"));
    assert.match(summary.textContent, /1 closed/,
      "the scoped closed count reports the closed session the filter lists");
    assert.doesNotMatch(summary.textContent, /unavailable/, "the scoped closed count replaces the unavailable badge");
    const failedFilter = findAll(f.mount, (node) =>
      node.getAttribute && node.getAttribute("data-acp-failure-filter") !== null)[0];
    assert.equal(failedFilter.textContent, "Failed / unavailable (1)",
      "the failed filter count matches the host projection");
  } finally {
    await host.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("session messages start collapsed, show accurate counts, and page from the two newest", async () => {
  const f = fixture({ childCount: 1, messageCount: 5 });
  await flush();
  const card = sessionCards(f.mount)[0];
  assert.ok(card, "the session card renders");
  card.open = true;
  card.fire("toggle");
  await flush(40);
  const conversation = find(card, (n) => n.getAttribute("data-acp-conversation") !== null);
  const summary = find(card, (n) => n.getAttribute("data-acp-message-summary") !== null);
  assert.equal(conversation.open, false, "expanding the session leaves messages collapsed");
  assert.equal(summary.textContent, "Read messages · 3 host messages · 2 agent replies · Last: Orchestrator");
  assert.equal(find(summary, (n) => n.getAttribute("data-acp-message-title") !== null).textContent, "Read messages");
  conversation.open = true;
  conversation.fire("toggle");
  const messages = find(card, (n) => n.getAttribute("data-acp-session-messages") !== null);
  assert.ok(messages, "the message list renders");
  assert.equal(messages.children.length, 2, "an expanded conversation starts on the two newest messages");
  const pager = find(card, (n) => n.tagName === "span" && /Messages \d+–\d+ of \d+/.test(n.textContent));
  assert.ok(pager, "the message pager reports the window");
  assert.equal(pager.textContent, "Messages 4–5 of 5");
  const loadEarlier = find(card, (n) => n.tagName === "button" && n.getAttribute("data-acp-load-earlier") !== null);
  const loadAll = find(card, (n) => n.tagName === "button" && n.getAttribute("data-acp-load-all") !== null);
  assert.ok(loadEarlier && loadAll, "both history controls render");
  assert.equal(pager.getAttribute("data-acp-message-range"), "", "the message range has its own accent hook");
  const followUpSummary = find(card, (n) => n.getAttribute("data-acp-followup-summary") !== null);
  assert.ok(followUpSummary, "the Follow-up message disclosure has its own accent hook");
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-load-earlier\]\{--acp-action-accent:#5ca9ff\}/);
  assert.match(css, /\[data-acp-load-all\]\{--acp-action-accent:#ba83ff\}/);
  assert.match(css, /\[data-acp-message-range\]\{color:color-mix\(in srgb,#29cdb7 76%,CanvasText\);font-weight:600\}/);
  assert.match(css, /\[data-acp-followup-summary\]\{color:color-mix\(in srgb,#ffaf55 76%,CanvasText\);font-weight:650\}/);
  assert.match(css, /\[data-acp-summary-part=last\]\{color:light-dark\(#006e64,#56ddc5\)\}/,
    "the existing last-message accent is preserved");
  assert.equal(loadEarlier.hidden, false, "load earlier stays available");
  loadEarlier.fire("click");
  await flush(20);
  assert.equal(messages.children.length, 4, "load earlier adds two messages");
  assert.equal(find(card, (n) => n.tagName === "span" && /Messages /.test(n.textContent)).textContent, "Messages 2–5 of 5");
  loadAll.fire("click");
  await flush(20);
  assert.equal(messages.children.length, 5, "load all shows the whole conversation");
  assert.equal(find(card, (n) => n.tagName === "span" && /Messages /.test(n.textContent)).textContent, "Messages 1–5 of 5");
  card.open = false; card.fire("toggle");
  card.open = true; card.fire("toggle");
  await flush(20);
  assert.equal(conversation.open, false, "reopening the session collapses its messages again");
  conversation.open = true; conversation.fire("toggle");
  assert.equal(messages.children.length, 2, "reopening messages returns to the latest two");
});

test("message summary does not mistake a partial history for complete counts", async () => {
  const f = fixture({ childCount: 1, messageCount: 2, detailData: detail => ({ ...detail,
    totalMessages: 7, historyTruncated: true,
    messageTiming: { lastMessageActor: "agent", lastMessageAt: "2026-01-01T00:00:02.000Z" } }) });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true; card.fire("toggle");
  await flush(40);
  const summary = find(card, (n) => n.getAttribute("data-acp-message-summary") !== null);
  assert.equal(summary.textContent, "Read messages · Counts unavailable · Last: ACP agent");
});

test("message summary counts complete timing metadata without reading older message bodies", async () => {
  const entries = [1, 2, 3, 4, 5].map(i => ({ messageId: "child-01-m" + i,
    actor: i % 2 === 0 ? "agent" : "codex" }));
  const f = fixture({ childCount: 1, messageCount: 5,
    detailData: detail => ({ ...detail, messages: detail.messages.slice(-2), historyTruncated: true }),
    history: { view: "timing", metadataOnly: true, nextBeforeSeq: null,
      entries: [{ kind: "record", messages: entries.concat(entries.slice(-1)) }] } });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true; card.fire("toggle");
  await flush(40);
  const summary = find(card, (n) => n.getAttribute("data-acp-message-summary") !== null);
  assert.equal(summary.textContent, "Read messages · 3 host messages · 2 agent replies · Last: Orchestrator");
});

test("message summary shows authoritative host counts with only a page loaded", async () => {
  const f = fixture({ childCount: 1, messageCount: 5,
    detailData: detail => ({ ...detail, messages: detail.messages.slice(-2),
      hostMessages: 3, agentReplies: 2 }) });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true; card.fire("toggle");
  await flush(40);
  const summary = find(card, (n) => n.getAttribute("data-acp-message-summary") !== null);
  assert.equal(summary.textContent, "Read messages · 3 host messages · 2 agent replies · Last: Orchestrator");
});

test("message summary shows genuine zeros instead of unavailable counts", async () => {
  const f = fixture({ childCount: 1, messageCount: 0,
    detailData: detail => ({ ...detail, hostMessages: 0, agentReplies: 0 }) });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true; card.fire("toggle");
  await flush(40);
  const summary = find(card, (n) => n.getAttribute("data-acp-message-summary") !== null);
  assert.equal(summary.textContent, "Read messages · 0 host messages · 0 agent replies · No messages yet");
});

test("message summary updates when the host counts change", async () => {
  const growing = { messages: [], totalMessages: 5, hostMessages: 3, agentReplies: 2 };
  const f = fixture({ childCount: 1, messageCount: 5,
    childData: (index, record) => ({ ...record, totalMessages: growing.totalMessages,
      hostMessages: growing.hostMessages, agentReplies: growing.agentReplies }),
    // The bridge clones the stored detail on every read, so live getters
    // let the host counts grow between two reads.
    detailData: detail => {
      const base = detail.messages;
      for (const key of ["totalMessages", "hostMessages", "agentReplies"])
        Object.defineProperty(detail, key, { get: () => growing[key], enumerable: true });
      Object.defineProperty(detail, "messages",
        { get: () => base.concat(growing.messages), enumerable: true });
      return detail;
    } });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true; card.fire("toggle");
  await flush(40);
  const summaryOf = () => find(card, (n) => n.getAttribute("data-acp-message-summary") !== null);
  assert.equal(summaryOf().textContent, "Read messages · 3 host messages · 2 agent replies · Last: Orchestrator");
  growing.messages = [{ messageId: "child-01-m6", actor: "agent", text: "new reply",
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 6)).toISOString() }];
  growing.totalMessages = 6; growing.hostMessages = 3; growing.agentReplies = 3;
  find(f.mount, n => n.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
  await flush(40);
  const refreshed = sessionCards(f.mount)[0];
  const refreshedSummary = find(refreshed, (n) => n.getAttribute("data-acp-message-summary") !== null);
  assert.equal(refreshedSummary.textContent, "Read messages · 3 host messages · 3 agent replies · Last: ACP agent");
});

test("Resume sessions is discoverable as its own framed section", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  const details = find(f.mount, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-resume-details") !== null);
  assert.ok(details, "the resume section renders");
  const summary = details.children[0];
  assert.match(summary.textContent, /^Resume sessions · /, "the resume summary names the action and its scope");
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-resume-details\]\{[^}]*border:1px solid[^}]*border-radius:/,
    "the resume section is framed so it reads as its own action");
  const body = find(f.mount, (n) => n.getAttribute("data-acp-activity-body") !== null);
  const bodyChildren = body.children;
  const toolbarIndex = bodyChildren.findIndex((n) => n.getAttribute("data-acp-toolbar") !== null);
  assert.ok(toolbarIndex >= 0, "session filters live in the panel body");
  const filterContent = bodyChildren[toolbarIndex].children.find((child) => child.getAttribute("data-acp-filter-content") !== null);
  assert.ok(filterContent, "session filters contain their controls");
  const filterChildren = [...filterContent.children];
  assert.ok(bodyChildren.includes(details), "resume actions are outside the filters");
  assert.ok(!filterChildren.includes(details), "resume actions are not hidden inside the filters");
  const sessions = bodyChildren.find(child => child.getAttribute("data-acp-sessions-section") !== null);
  assert.ok(sessions, "sessions have their own section");
  assert.equal(sessions.tagName.toLowerCase(), "details");
  assert.equal(sessions.open, true);
  const sessionsContent = [...sessions.children].find(child => child.getAttribute("data-acp-sessions-content") !== null);
  assert.ok(sessionsContent && [...sessionsContent.children].some(child => child.getAttribute("data-acp-activity-toolbar") !== null), "session display controls live with the sessions");
});

test("Resume View activity reveals a session that filters and pagination would hide", async () => {
  const f = fixture({ childCount: 25 });
  await flush();
  const role = groupChoice(f.mount, "role"), agent = groupChoice(f.mount, "agent");
  role.checked = true; role.fire("change");
  agent.checked = true; agent.fire("change");
  await flush();
  sessionGroups(f.mount).forEach((group) => { group.open = false; group.fire("toggle"); });
  // A filter that hides every session, and a target far past the first page.
  const active = find(f.mount, (n) => n.tagName === "button" && n.getAttribute("data-acp-active-filter") !== null);
  active.fire("click");
  await flush();
  assert.equal(sessionCards(f.mount).length, 0, "the active filter hides every session");
  const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true;
  resume.fire("toggle");
  await flush(40);
  const row = find(f.mount, (n) => n.getAttribute("data-acp-resume-row") === "child-22");
  assert.ok(row, "the resume row for the target session renders");
  const view = find(row, (n) => n.tagName === "button" && n.getAttribute("data-acp-resume-view") !== null);
  assert.ok(view, "the row offers a View activity action");
  view.fire("click");
  await flush(40);
  assert.equal(active.getAttribute("aria-pressed"), "true", "an exact reveal leaves the hiding filter selected");
  const card = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-session-card") === "child-22");
  assert.ok(card, "the requested session card is rendered");
  assert.equal(card.open, true, "the requested session is expanded");
  let parent = card.parentNode;
  let ancestorGroups = 0;
  while (parent) {
    if (parent.getAttribute && parent.getAttribute("data-acp-session-group") !== null) {
      ancestorGroups++;
      assert.equal(parent.open, true, "each ancestor group is opened");
    }
    parent = parent.parentNode;
  }
  assert.equal(ancestorGroups, 2, "the session was revealed through role and agent groups");
  assert.ok(card.isConnected, "the requested session is attached to the panel");
  assert.ok(card.scrollCalls > 0, "the requested session is scrolled into view");
  assert.ok(sessionCards(f.mount).length <= 15, "the revealed page still respects the page size");
  assert.match(find(f.mount, (n) => n.getAttribute("data-acp-filter-summary") !== null).textContent,
    /1 revealed outside current filters/);
  // The details live behind the second accordion, so a reveal opens it too.
  const more = find(f.mount, (n) => n.getAttribute("data-acp-activity-more") !== null);
  assert.ok(more, "the activity details carry the second accordion");
  assert.equal(more.open, true, "the reveal opens the second accordion");
});

test("resumed sessions can be shown alone or alongside sessions used this turn", async () => {
  const turns = ["fixture-earlier", "fixture-now"];
  const f = fixture({
    childCount: 5,
    turnIds: turns,
    turnStatus: (turnId) => turnId === turns[1] ? "inProgress" : "completed",
    childTurn: (index) => turns[index >= 4 ? 1 : 0],
    childData: (index, record) => ({
      ...record,
      status: "running",
      label: "Resume scope case " + index,
      resumed: [1, 5].includes(index),
      ...(index === 2 ? { resumedFromChildId: "fixture-predecessor" } : {}),
    }),
  });
  await flush();
  for (const button of scopeButtons(f.mount)) {
    if (button.getAttribute("aria-pressed") === "true") button.fire("click");
  }
  await flush();
  const scope = (name) => scopeButtons(f.mount).find(button => button.textContent.startsWith(name));
  const shown = () => sessionCards(f.mount).map(card => Number(card.textContent.match(/Resume scope case (\d)/)?.[1]))
    .sort((a, b) => a - b);
  scope("Resumed sessions").fire("click");
  await flush();
  assert.deepEqual(shown(), [1, 5]);
  scope("Current chat turn").fire("click");
  await flush();
  assert.deepEqual(shown(), [1, 4, 5]);
  assert.equal(scope("Resumed sessions").getAttribute("aria-pressed"), "true");
  assert.equal(scope("Current chat turn").getAttribute("aria-pressed"), "true");
  assert.match(f.mount.textContent, /Current chat turn or Resumed sessions/);
  scope("Resumed sessions").fire("click");
  await flush();
  assert.deepEqual(shown(), [4, 5]);
});

test("saved-only mode filters to resumed sessions when ACP is off", async () => {
  const turns = ["fixture-earlier", "fixture-now"];
  const f = fixture({
    childCount: 4,
    turnIds: turns,
    acpEnabled: false,
    storedOnly: true,
    childData: (index, record) => ({
      ...record,
      status: "running",
      label: "Saved scope case " + index,
      resumed: [1, 3].includes(index),
    }),
  });
  await flush();
  const scope = (name) => scopeButtons(f.mount).find(button => button.textContent.startsWith(name));
  const shown = () => sessionCards(f.mount).map(card => Number(card.textContent.match(/Saved scope case (\d)/)?.[1]))
    .filter(n => !isNaN(n)).sort((a, b) => a - b);
  assert.ok(scope("Resumed sessions"), "resumed sessions filter exists in saved-only mode");
  scope("Resumed sessions").fire("click");
  const closed = find(f.mount, n => n.tagName === "button" && n.textContent.startsWith("Show closed"));
  assert.equal(closed.getAttribute("aria-pressed"), "false");
  assert.deepEqual(shown(), []);
  closed.fire("click");
  await flush();
  assert.equal(scope("Resumed sessions").getAttribute("aria-pressed"), "true");
  assert.deepEqual(shown(), [1, 3], "saved-only mode displays only resumed sessions");
  const activitySummary = find(f.mount, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  assert.match(activitySummary.textContent, /ACP off/);
  assert.doesNotMatch(activitySummary.textContent, /saved sessions|most recent ACP turn|saved status|\d+ open/i);
});

test("closed and cancelled are standalone filters that intersect with each turn scope", async () => {
  const turns = ["fixture-previous", "fixture-current"];
  const statuses = ["cancelled", "running", "succeeded", "failed", "cancelled", "running"];
  const f = fixture({
    childCount: statuses.length,
    turnIds: turns,
    turnStatus: (turnId) => turnId === turns[1] ? "inProgress" : "completed",
    childTurn: (index) => turns[index <= 2 ? 0 : 1],
    childData: (index, record) => ({ ...record, status: statuses[index - 1], label: "Status case " + index }),
  });
  await flush();
  // Start from all turns regardless of the filter state left by an earlier
  // test; this test is about standalone status filters and turn intersection.
  for (const button of scopeButtons(f.mount)) {
    if (button.getAttribute("aria-pressed") === "true") button.fire("click");
  }
  await flush();
  const filter = (attr) => find(f.mount, node => node.getAttribute?.(attr) != null);
  const scope = (label) => scopeButtons(f.mount).find(button => button.textContent.startsWith(label));
  const shown = () => sessionCards(f.mount).map(card => Number(card.textContent.match(/Status case (\d)/)?.[1]))
    .sort((a, b) => a - b);
  filter("data-acp-cancelled-filter").fire("click");
  await flush();
  assert.deepEqual(shown(), [1, 5]);
  const activitySummary = find(f.mount, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  // An explicit status selection scopes the header to the visible rows.
  assert.doesNotMatch(activitySummary.textContent, /\d+ open/);
  assert.match(activitySummary.textContent, /2 cancelled/,
    "an explicit cancelled selection scopes the header to the cancelled rows");
  assert.doesNotMatch(activitySummary.textContent, /4 closed/);
  scope("Current chat turn").fire("click");
  await flush();
  assert.deepEqual(shown(), [5]);
  assert.doesNotMatch(activitySummary.textContent, /\d+ open/, "the header keeps the status filter within the turn scope");
  assert.match(activitySummary.textContent, /1 cancelled/,
    "the turn scope keeps the header on the cancelled rows it shows");
  assert.doesNotMatch(activitySummary.textContent, /3 closed/);
  assert.doesNotMatch(activitySummary.textContent, /4 closed/);
  scope("Previous chat turn").fire("click");
  await flush();
  assert.equal(scope("Previous chat turn").getAttribute("aria-pressed"), "true");
  assert.equal(scope("Current chat turn").getAttribute("aria-pressed"), "true",
    "the current turn stays selected when the previous turn is added");
  assert.deepEqual(shown(), [1, 5], "the union keeps both turns' cancelled sessions");
  filter("data-acp-cancelled-filter").fire("click");
  filter("data-acp-closed-only-filter").fire("click");
  await flush();
  assert.deepEqual(shown(), [1, 3, 4, 5], "the closed-only filter applies across the turn union");
  scope("Current chat turn").fire("click");
  await flush();
  assert.deepEqual(shown(), [1], "the previous turn alone keeps only its closed session");
  scope("Previous chat turn").fire("click");
  await flush();
  assert.deepEqual(shown(), [1, 3, 4, 5], "releasing both chat turns falls back to all closed sessions");
});

test("the chat-turn hint reports ages only for the checked turn scopes", async () => {
  const turns = ["fixture-old-turn", "fixture-previous-turn", "fixture-current-turn"];
  const f = fixture({
    childCount: 4,
    turnIds: turns,
    turnStatus: (turnId) => turnId === turns[2] ? "inProgress" : "completed",
    childTurn: (index) => turns[index <= 1 ? 0 : index === 2 ? 1 : 2],
    childData: (index, record) => ({
      ...record,
      lastActivity: { at: new Date(Date.now() - (5 - index) * 3600_000).toISOString(),
        sourceTurnId: record.originTurnId },
    }),
  });
  await flush();
  for (const button of scopeButtons(f.mount)) {
    if (button.getAttribute("aria-pressed") === "true") button.fire("click");
  }
  await flush();
  const hint = () => find(f.mount, (node) => node.getAttribute?.("data-acp-turn-scope-hint") != null);
  assert.ok(hint(), "the chat-turn hint renders");
  assert.doesNotMatch(hint().textContent, /Latest recorded ACP activity/,
    "no age text appears before a turn scope is checked");
  const scope = (name) => scopeButtons(f.mount).find(button => button.textContent.startsWith(name));
  scope("Current chat turn").fire("click");
  await flush();
  assert.match(hint().textContent, /Latest recorded ACP activity: current turn /);
  assert.doesNotMatch(hint().textContent, /previous turn /,
    "an unchecked previous-turn scope contributes no age");
  assert.doesNotMatch(hint().textContent, /earlier turn/,
    "an unchecked earlier-turn scope contributes no age");
});

test("the scope filters still select sessions, and collapse behaviour is preserved", async () => {
  const f = fixture({
    childCount: 8,
    turnIds: ["turn-activity-old", "turn-activity-new"],
    // Every session belongs to the older turn, so "Previous chat turn" is empty
    // and "Earlier ACP turn" is the scope that holds them.
    childTurn: () => "turn-activity-old",
  });
  await flush();
  for (const button of scopeButtons(f.mount)) {
    if (button.getAttribute("aria-pressed") === "true") button.fire("click");
  }
  await flush();
  assert.equal(sessionCards(f.mount).length, 8, "every session is listed without a scope");
  const byId = (id) => scopeButtons(f.mount).find((b) => b.getAttribute("data-acp-scope-filter") === id);
  byId("last").fire("click");
  await flush();
  assert.equal(byId("last").getAttribute("aria-pressed"), "true", "the scope is pressed");
  assert.equal(sessionCards(f.mount).length, 0, "a scope with no sessions lists nothing");
  byId("recent").fire("click");
  await flush();
  assert.equal(byId("recent").getAttribute("aria-pressed"), "true", "the earlier scope is added");
  assert.equal(byId("last").getAttribute("aria-pressed"), "true", "the previous scope stays pressed");
  assert.equal(sessionCards(f.mount).length, 8, "the union lists the matching sessions");
  // Expand all and collapse all still drive the visible groups and cards.
  const groupAgent = groupChoice(f.mount, "agent");
  groupAgent.checked = true; groupAgent.fire("change");
  await flush();
  const groups = sessionGroups(f.mount);
  assert.ok(groups.length >= 1, "the session groups render");
  const expandAll = find(f.mount, (n) => n.tagName === "button" && n.textContent === "Expand all");
  const collapseAll = find(f.mount, (n) => n.tagName === "button" && n.textContent === "Collapse all");
  expandAll.fire("click");
  await flush();
  assert.ok(sessionCards(f.mount).every((card) => card.open === true), "expand all opens every visible card");
  assert.ok(groups.every((group) => group.open === true), "expand all opens every visible group");
  collapseAll.fire("click");
  await flush();
  assert.ok(sessionCards(f.mount).every((card) => card.open === false), "collapse all closes every visible card");
  assert.ok(groups.every((group) => group.open === false), "collapse all closes every visible group");
});

async function revealClosedSession(f) {
  await flush();
  const show = find(f.mount, node => node.tagName === 'button' && node.textContent.startsWith('Show closed / unavailable'));
  const statusLabels = findAll(f.mount, node => node.tagName === 'button' && /closed|unavailable/i.test(node.textContent)).map(node => node.textContent);
  assert.ok(show, `closed-session visibility control must be present: ${statusLabels.join(' | ')}`);
  // The surface defaults closed sessions visible; only press the toggle when
  // the restored filter state has them hidden.
  if (show.getAttribute('aria-pressed') !== 'true') { show.fire('click'); await flush(); }
  const card = sessionCards(f.mount)[0];
  assert.ok(card);
  card.open = true; card.fire('toggle'); await flush(40);
  return card;
}

for (const setting of ['toolNetworkDisabled', 'deepSeekTeamwork', 'fastMode']) {
  test(`resume and linked replacement preserve the saved ${setting} setting`, async () => {
    const makeFixture = () => fixture({ childCount: 1,
      childData: (_, record) => ({ ...record, targetMode: 'read-only', status: 'failed', modelId: 'minimax-code', effortId: 'high' }),
      detailData: detail => ({ ...detail, targetMode: 'read-only', status: 'failed', binding: { sessionId: detail.childId }, [setting]: true }),
    });
    const first = makeFixture();
    const sent = [];
    first.bridge.send = async payload => { sent.push(payload); return { childId: payload.resumeChildId, resumed: true, status: 'running' }; };
    const card = await revealClosedSession(first);
    const resume = find(card, node => node.getAttribute?.('data-acp-action-resume') != null);
    assert.equal(resume.disabled, false, resume.title);
    resume.fire('click'); await flush(10);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].agentConfig[setting], true);
    assert.equal(sent[0].message, '');

    const second = makeFixture();
    const replacements = [];
    second.bridge.send = async payload => { replacements.push(payload); return { childId: payload.reopenChildId, status: 'running' }; };
    const replacementCard = await revealClosedSession(second);
    const draft = find(replacementCard, node => node.tagName === 'textarea');
    draft.value = 'Continue the task'; draft.fire('input'); await flush(5);
    const start = find(replacementCard, node => node.tagName === 'button' && node.textContent === 'Start linked replacement child');
    assert.equal(start.disabled, false);
    start.fire('click'); await flush(10);
    assert.equal(replacements.length, 1);
    assert.equal(replacements[0].agentConfig[setting], true);
  });
}

test('resume distinguishes a known unavailable model from an unknown catalog', async () => {
  const makeFixture = () => fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, targetMode: 'read-only', status: 'failed', modelId: 'minimax-code', effortId: 'high' }),
    detailData: detail => ({ ...detail, targetMode: 'read-only', status: 'failed', binding: { sessionId: detail.childId } }),
  });
  const known = makeFixture();
  known.bridge.agents[0].modelOptions = [{ id: 'other-model', effortOptions: [{ id: 'high' }] }];
  const knownCard = await revealClosedSession(known);
  const knownResume = find(knownCard, node => node.getAttribute?.('data-acp-action-resume') != null);
  assert.equal(knownResume.disabled, true);
  const guidance = find(knownCard, node => node.getAttribute?.('data-acp-resume-reason') != null);
  assert.match(guidance.textContent, /saved model or effort is not in the loaded model list/i);

  const unknown = makeFixture();
  unknown.bridge.agents = [];
  const unknownCard = await revealClosedSession(unknown);
  const unknownResume = find(unknownCard, node => node.getAttribute?.('data-acp-action-resume') != null);
  assert.equal(unknownResume.disabled, false, unknownResume.title || 'missing catalog data must not itself block host discovery');
});

test('Resume selected resumes every selected session at the same time', async () => {
  const f = fixture({ childCount: 3,
    childData: (_, record) => ({ ...record, targetMode: 'read-only', status: 'failed', modelId: 'minimax-code', effortId: 'high' }),
    detailData: detail => ({ ...detail, targetMode: 'read-only', status: 'failed', binding: { sessionId: detail.childId } }),
  });
  // Every resume is held open until the test releases it, so a batch that
  // waits for one session before starting the next cannot finish.
  const started = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  f.bridge.send = async payload => {
    started.push(payload);
    await gate;
    return { childId: payload.resumeChildId, resumed: true, status: 'running' };
  };
  await flush();
  const section = find(f.mount, node => node.tagName === 'details' && node.getAttribute("data-acp-resume-details") !== null);
  assert.ok(section, "the resume section renders");
  section.open = true; section.fire("toggle"); await flush(40);
  const check = find(f.mount, node => node.tagName === 'button' && node.getAttribute("data-acp-resume-check") !== null);
  check.fire("click"); await flush(40);
  for (const id of ["child-01", "child-02", "child-03"]) {
    const input = find(f.mount, node => node.getAttribute("data-acp-resume-focus") === "select:" + id);
    assert.ok(input, "the resume row offers a selection for " + id);
    assert.equal(input.disabled, false, "the session can be selected");
    input.checked = true; input.fire("change");
  }
  await flush(5);
  const resume = find(f.mount, node => node.tagName === 'button' && /^Resume selected/.test(node.textContent));
  assert.ok(resume, "the batch control renders");
  assert.equal(resume.disabled, false, "the selected sessions can be resumed");
  resume.fire("click");
  await flush(10);
  assert.equal(started.length, 3,
    "every selected session is resumed without waiting for the previous one");
  release();
  await flush(20);
});

test('a failed resume is reported as an error on the resume row', async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, targetMode: 'read-only', status: 'failed', modelId: 'minimax-code', effortId: 'high' }),
    detailData: detail => ({ ...detail, targetMode: 'read-only', status: 'failed', binding: { sessionId: detail.childId } }),
  });
  f.bridge.send = async () => ({ error: "The saved session's write scope could not be verified for resume" });
  const card = await revealClosedSession(f);
  const resume = find(card, node => node.getAttribute?.('data-acp-action-resume') != null);
  assert.equal(resume.disabled, false, resume.title);
  resume.fire("click"); await flush(20);
  // The session stays eligible for another attempt, so the row must still
  // report the failure instead of reading as a green success.
  const section = find(f.mount, node => node.tagName === 'details' && node.getAttribute("data-acp-resume-details") !== null);
  assert.ok(section, "the resume section renders");
  section.open = true; section.fire("toggle"); await flush(40);
  const row = find(f.mount, node => node.getAttribute("data-acp-resume-row") === "child-01");
  assert.ok(row, "the resume row for the failed session renders");
  const reason = find(row, node => node.getAttribute("data-acp-resume-reason") !== null);
  assert.ok(reason, "the resume row reports why it stands");
  assert.match(reason.textContent, /Resume failed/);
  assert.equal(reason.getAttribute("data-acp-resume-severity"), "error",
    "a failed resume must not be rendered as a green success");
});

test('a closed child whose agent is ineligible names the agent, not the model', async () => {
  const makeFixture = () => fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, targetMode: 'read-only', status: 'failed', modelId: 'minimax-code', effortId: 'high' }),
    detailData: detail => ({ ...detail, targetMode: 'read-only', status: 'failed', binding: { sessionId: detail.childId } }),
  });
  const reasonOf = card => find(card, node => node.getAttribute?.('data-acp-send-reason') != null);

  // The agent is not offered any more. The saved session cannot be reused and
  // the card says so, instead of blaming the model the session was started on.
  const ineligible = makeFixture();
  ineligible.bridge.agents[0].eligible = false;
  const ineligibleCard = await revealClosedSession(ineligible);
  const ineligibleReason = reasonOf(ineligibleCard);
  assert.ok(ineligibleReason, 'the card states why a follow-up cannot be sent');
  assert.match(ineligibleReason.textContent, /agent is currently unavailable/i);
  assert.doesNotMatch(ineligibleReason.textContent, /model is not currently offered/i,
    'an unavailable agent outranks the saved model in the reason');
  const draft = find(ineligibleCard, node => node.tagName === 'textarea');
  draft.value = 'Continue the task'; draft.fire('input'); await flush(5);
  const blocked = find(ineligibleCard, node => node.tagName === 'button' && node.textContent === 'Start linked replacement child');
  assert.ok(blocked, 'the closed child keeps its replacement control');
  assert.equal(blocked.disabled, true, 'an ineligible agent cannot start a replacement from the closed child');

  // The agent is available and the saved model is offered, so the same control
  // accepts the follow-up. The disabled state above is the eligibility gate.
  const offered = makeFixture();
  const offeredCard = await revealClosedSession(offered);
  const offeredDraft = find(offeredCard, node => node.tagName === 'textarea');
  offeredDraft.value = 'Continue the task'; offeredDraft.fire('input'); await flush(5);
  const allowed = find(offeredCard, node => node.tagName === 'button' && node.textContent === 'Start linked replacement child');
  assert.equal(allowed.disabled, false, 'an eligible agent starts a replacement from the closed child');

  // The agent is available but the saved model is not offered: that is a
  // different reason, and the ineligible branch must not claim it.
  const unoffered = makeFixture();
  unoffered.bridge.agents[0].modelOptions = [{ id: 'other-model', effortOptions: [{ id: 'high' }] }];
  const unofferedCard = await revealClosedSession(unoffered);
  const unofferedReason = reasonOf(unofferedCard);
  assert.match(unofferedReason.textContent, /model is not currently offered/i);
  assert.doesNotMatch(unofferedReason.textContent, /agent is currently unavailable/i,
    'an unoffered model is not reported as an unavailable agent');
});


test("Activity overview colors total, active, and idle session counts", async () => {
  const observedAt = new Date().toISOString();
  const f = fixture({ childCount: 3, childData: (index, record) => ({
    ...record, status: "running", activityObservedAt: observedAt,
    activityState: index === 1 ? "working" : "idle",
    progress: { kind: "status", status: index === 1 ? "working" : "idle", observedAt },
  }) });
  await flush();
  const total = find(f.mount, (node) => node.getAttribute?.("data-acp-overview-count") === "total");
  assert.ok(total, "the Sessions total has its own accent hook");
  assert.equal(total.textContent, "3 sessions", "the total text is unchanged");
  const activity = find(f.mount, (node) => node.getAttribute?.("data-acp-session-activity") !== null);
  assert.ok(activity, "the active/idle summary is present");
  assert.equal(activity.textContent, "1 active · 2 idle", "the overview text and spacing are unchanged");
  assert.ok(find(activity, (node) => node.getAttribute?.("data-acp-overview-count") === "active"));
  assert.ok(find(activity, (node) => node.getAttribute?.("data-acp-overview-count") === "idle"));
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-overview-count=total\]\{color:light-dark\(#1d4ed8,#93c5fd\)\}/);
  assert.match(css, /\[data-acp-overview-count=active\]\{color:light-dark\(#166534,#86efac\)/);
  assert.match(css, /\[data-acp-overview-count=idle\]\{color:light-dark\(#92400e,#fcd34d\)/);
});

test("activity summary shows no badge for an unverified idle session", async () => {
  const f = fixture({ childCount: 1, childData: (_index, item) => ({ ...item,
    status: "running", recoveryPending: true, progress: { status: "idle" } }) });
  await flush();
  const summary = find(f.mount, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  assert.equal(summary.textContent, "ACP activity",
    "an unverified idle session belongs to none of the four badge kinds");
  assert.doesNotMatch(summary.textContent, /Saved · connection unverified|waiting for follow-up|unavailable/i);
});

test("a reply without a matching follow-up row keeps the banner label defined", async () => {
  const observedAt = new Date().toISOString();
  const detail = {
    childId: "child-01", parentTaskId: TASK, agentKind: "mcode",
    targetMode: "isolated-worktree", status: "running", label: "[workhorse] Session 1",
    modelId: "minimax-code", effortId: "high", catalogRevision: revision, runtimeRevision: revision,
    accessMode: "trusted-full-host", messages: [
      { messageId: "owner-followup", actor: "user", text: "owner follow-up", createdAt: observedAt },
      { messageId: "owner-reply", actor: "agent", text: "reply", replyToMessageId: "owner-followup", createdAt: observedAt },
    ], totalMessages: 2, historyTruncated: false, activity: [],
  };
  const f = fixture({ childCount: 1, detailData: () => detail,
    sendGrantedFollowUp: async () => ({ childId: "child-01", messageId: "owner-followup",
      delivery: "delivered", accepted: true }) });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true;
  card.fire("toggle");
  await flush(40);
  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "owner follow-up";
  draft.fire("input");
  const send = find(card, (node) => node.tagName === "button" && node.textContent === "Send follow-up to this child");
  send.fire("click");
  await flush(60);
  const status = find(card, (node) => node.getAttribute("data-acp-send-status") !== null);
  assert.equal(status.textContent, "Agent reply received.");
  assert.doesNotMatch(status.textContent, /undefined/);
});

test("an orchestrator follow-up banner is not attributed to the owner's manual send", async () => {
  const observedAt = new Date().toISOString();
  const f = fixture({ childCount: 1, detailData: (detail) => ({
    ...detail,
    followUps: { recent: [
      { id: "orchestrator-latest", actor: "codex", text: "Orchestrator follow-up",
        state: "delivered", delivery: "delivered", createdAt: observedAt },
    ] },
  }) });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true;
  card.fire("toggle");
  await flush(40);
  const status = find(card, (node) => node.getAttribute("data-acp-send-status") !== null);
  assert.ok(status, "the owner send status exists");
  assert.match(status.textContent, /Latest orchestrator follow-up settled/,
    "the banner names the orchestrator rather than implying the owner's message was delivered");
  assert.doesNotMatch(status.textContent, /^Follow-up settled/,
    "an orchestrator row is not presented as the owner's follow-up");
});

test("settled or retired follow-up rows are not presented as still queued", async () => {
  const observedAt = new Date().toISOString();
  const f = fixture({ childCount: 1, detailData: (detail) => ({
    ...detail,
    followUps: { recent: [
      { id: "stale-delivered", text: "Already settled owner prompt", state: "queued",
        delivery: "delivered", createdAt: observedAt },
      { id: "stale-retired", text: "Retired owner prompt", state: "queued",
        delivery: "not-dispatched", reason: "host retired it", createdAt: observedAt },
      { id: "stale-dispatching", text: "Pre-contact owner prompt", state: "dispatching",
        delivery: "invoked-unconfirmed", createdAt: new Date(Date.now() - 10000).toISOString() },
    ] },
  }) });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true;
  card.fire("toggle");
  await flush(40);
  const list = find(card, (node) => node.getAttribute("data-acp-followup-list") !== null);
  assert.ok(list, "the follow-up history renders");
  const rows = list.children.filter((node) => node.getAttribute("data-acp-followup-item") !== null);
  const delivered = rows.find((node) => node.getAttribute("data-acp-followup-item") === "stale-delivered");
  const dispatching = rows.find((node) => node.getAttribute("data-acp-followup-item") === "stale-dispatching");
  assert.equal(dispatching.getAttribute("data-acp-followup-status"), "sending",
    "the internal dispatching state is presented as sending");
  const retired = rows.find((node) => node.getAttribute("data-acp-followup-item") === "stale-retired");
  assert.equal(delivered.getAttribute("data-acp-followup-status"), "delivered");
  assert.match(delivered.textContent, /Follow-up settled/);
  assert.equal(retired.getAttribute("data-acp-followup-status"), "interrupted-not-dispatched");
  assert.match(retired.textContent, /interrupted before dispatch/);
  assert.equal(findAll(list, (node) => node.getAttribute("data-acp-followup-edit") !== null).length, 0,
    "settled rows cannot offer a queued-item edit action");
  const status = find(card, (node) => node.getAttribute("data-acp-send-status") !== null);
  assert.match(status.textContent, /Follow-up settled/,
    "the banner uses the same normalized terminal status as the history row");
  assert.doesNotMatch(status.textContent, /queued/,
    "a stale queued admission state does not make the banner claim a terminal row is still queued");
});

test("a retained failed turn is counted as failed, not open or idle", async () => {
  const f = fixture({ childCount: 1, childData: (_index, record) => ({ ...record,
    status: "running", phase: "failed", phaseScope: "prompt", phaseTerminalCause: "prompt-failure",
    lastActivity: { stage: "failed-unconfirmed" }, progress: { status: "idle" },
    activityState: "idle", activityObservedAt: new Date().toISOString(),
  }) });
  await flush();
  const open = findAll(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "open")[0];
  const idle = findAll(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "idle")[0];
  const failed = findAll(f.mount, (node) => node.getAttribute("data-acp-failure-filter") !== null)[0];
  assert.equal(open.textContent, "Open (0)");
  assert.equal(idle.textContent, "Idle now (0)");
  assert.equal(failed.textContent, "Failed / unavailable (1)");
  open.fire("click");
  assert.equal(findAll(f.mount, (node) => node.getAttribute("data-acp-session-card") !== null).length, 0);
  open.fire("click");
  failed.fire("click");
  assert.equal(findAll(f.mount, (node) => node.getAttribute("data-acp-session-card") !== null).length, 1);
  const activity = findAll(f.mount, (node) => node.getAttribute("data-acp-timing-state") === "failed");
  assert.ok(activity.some((node) => node.textContent === "Last turn failed; session retained"));
});

test("the activity header separates open sessions from retained failed turns", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => index === 1 ? { ...record,
    status: "running", phase: "failed", phaseScope: "prompt", phaseTerminalCause: "prompt-failure",
    lastActivity: { stage: "failed-unconfirmed" }, progress: { status: "idle" },
  } : record });
  await flush();
  const summary = findAll(f.mount, (node) => node.tagName === "summary" && node.textContent.startsWith("ACP activity"))[0];
  assert.doesNotMatch(summary.textContent, /failed turn/, "the default open scope excludes the failed card");
  find(f.mount, node => node.getAttribute("data-acp-session-filter") === "open").fire("click");
  find(f.mount, node => node.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();
  assert.match(summary.textContent, /1 active/);
  const errors = findAll(summary, (node) => node.getAttribute("data-acp-summary-kind") === "problem");
  assert.ok(errors.some((badge) => badge.textContent === "1 failed turn"));
  assert.doesNotMatch(summary.textContent, /closed|unavailable/);
});

test("a newer active prompt is not classified by an earlier failed turn", async () => {
  const f = fixture({ childCount: 1, childData: (_index, record) => ({ ...record,
    status: "running", phase: "working", phaseScope: "prompt",
    lastActivity: { stage: "failed-unconfirmed" }, progress: { status: "working" },
  }) });
  await flush();
  const open = findAll(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "open")[0];
  const failed = findAll(f.mount, (node) => node.getAttribute("data-acp-failure-filter") !== null)[0];
  assert.equal(open.textContent, "Open (1)");
  assert.equal(failed.textContent, "Failed / unavailable (0)");
});

test("the host-authoritative failed-turn fields outrank the old running-status heuristic", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => index === 1 ? { ...record,
    // A closed child whose last turn failed: the host still sets these fields,
    // but the child no longer has status "running".
    status: "succeeded", turnStatus: "failed", needsAttention: true,
    progress: { status: "idle" },
  } : { ...record,
    // An open child with no phase/lastActivity heuristic: only the host fields
    // name the retained failed turn.
    status: "running", turnStatus: "failed", needsAttention: true,
  } });
  await flush();
  const failed = findAll(f.mount, (node) => node.getAttribute("data-acp-failure-filter") !== null)[0];
  assert.equal(failed.textContent, "Failed / unavailable (2)",
    "both host-authoritative failed turns are counted");
  const open = findAll(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "open")[0];
  assert.equal(open.textContent, "Open (0)");
  // The closed failed turn can still be revealed through the closed/unavailable
  // control, and it renders with the failed retained-turn labels.
  const showClosed = findAll(f.mount, (node) => node.tagName === "button" &&
    /^Show closed \/ unavailable \(/.test(node.textContent))[0];
  assert.ok(showClosed, "the closed session is accounted for");
  showClosed.fire("click");
  await flush();
  const cards = sessionCards(f.mount);
  assert.equal(cards.length, 2);
  assert.ok(cards.every((card) => card.textContent.includes("failed turn · session retained")),
    "each card states that the last turn failed");
  assert.ok(findAll(f.mount, (node) => node.getAttribute("data-acp-timing-state") === "failed").length >= 1);
});

test("Failed turns is narrower than Failed / unavailable and keeps the broader filter", async () => {
  const f = fixture({ childCount: 3, childData: (index, record) => {
    if (index === 1) return { ...record, status: "running", turnStatus: "failed", needsAttention: true };
    if (index === 2) return { ...record, status: "reconciliation-required" };
    return record;
  } });
  await flush();
  const failedTurns = findAll(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "failed-turns")[0];
  const broad = findAll(f.mount, (node) => node.getAttribute("data-acp-failure-filter") !== null)[0];
  assert.ok(failedTurns, "the Failed turns filter renders");
  assert.equal(failedTurns.textContent, "Failed turns (1)",
    "the retained failed turn is counted");
  assert.equal(broad.textContent, "Failed / unavailable (2)",
    "the broader filter also counts the closed unavailable session");
  failedTurns.fire("click");
  assert.equal(failedTurns.getAttribute("aria-pressed"), "true");
  assert.equal(sessionCards(f.mount).length, 1,
    "Failed turns shows the retained failed-turn session only");
  const summary = find(f.mount, (node) => node.getAttribute("data-acp-filter-summary") !== null);
  assert.match(summary.textContent, /Failed turns/,
    "the filter summary names the selected status");
  failedTurns.fire("click");
  assert.equal(failedTurns.getAttribute("aria-pressed"), "false");
  assert.equal(sessionCards(f.mount).length, 1,
    "turning the filter off restores the open and recovering list");
});

test("Open and recovering excludes closed cards after a live refresh", async () => {
  const f = fixture({ childCount: 4, childData: (index, record) => {
    if (index === 3) return { ...record, status: "failed", turnStatus: "failed" };
    if (index === 4) return { ...record, status: "reconciliation-required",
      automaticResume: { status: "attempting" } };
    return record;
  } });
  await flush();
  const defaultFilter = find(f.mount, (node) => node.tagName === "button" &&
    node.textContent.startsWith("Open & recovering"));
  assert.equal(defaultFilter.textContent, "Open & recovering (3)");
  assert.equal(sessionCards(f.mount).length, 3);
  sessionCards(f.mount)[0].open = true;

  f.children[0].status = "cancelled";
  f.children[0].automaticResume = { status: "attempting" };
  f.children[1].status = "succeeded";
  f.children[3].automaticResume = { status: "held" };
  find(f.mount, (node) => node.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
  await flush();
  assert.equal(defaultFilter.textContent, "Open & recovering (0)");
  assert.equal(sessionCards(f.mount).length, 0);
  const summary = find(f.mount, (node) => node.getAttribute("data-acp-filter-summary") !== null);
  assert.match(summary.textContent, /Showing 0 of 4 sessions/);
  assert.doesNotMatch(summary.textContent, /retained failed|expanded sessions/);

  const cancelled = find(f.mount, (node) => node.getAttribute("data-acp-cancelled-filter") !== null);
  cancelled.fire("click");
  assert.equal(sessionCards(f.mount).length, 1);
  cancelled.fire("click");
  const failed = find(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "failed-turns");
  failed.fire("click");
  assert.equal(sessionCards(f.mount).length, 1);
});

test("Failed turns persists across a remount", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => index === 1
    ? { ...record, status: "running", turnStatus: "failed", needsAttention: true }
    : record });
  await flush();
  const failedTurns = findAll(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "failed-turns")[0];
  failedTurns.fire("click");
  assert.equal(sessionCards(f.mount).length, 1, "Failed turns selects its own card");
  // Unmount and mount the same factory on fresh roots, as a remount does.
  f.mount.remove();
  f.props.ref(null);
  await flush();
  const newMount = f.createElement("div");
  f.body.appendChild(newMount);
  f.props.ref(newMount);
  await flush(60);
  const newFailedTurns = findAll(newMount, (node) => node.getAttribute("data-acp-session-filter") === "failed-turns")[0];
  assert.equal(newFailedTurns.getAttribute("aria-pressed"), "true",
    "Failed turns survives the remount");
  assert.equal(newFailedTurns.textContent, "Failed turns (1)");
  newMount.remove();
  f.props.ref(null);
  await flush();
});

test("the header badges follow Open while keeping its waiting-for-follow-up count", async () => {
  const f = fixture({
    childCount: 5,
    childData: (index, record) => {
      if (index === 1) return { ...record, status: "running", activityState: "idle",
        activityObservedAt: new Date().toISOString(), progress: { status: "idle" } };
      if (index === 2) return { ...record, status: "cancelled" };
      if (index === 3) return { ...record, status: "succeeded" };
      return record;
    },
  });
  await flush();
  const summary = find(f.mount, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  // The waiting session is visible under Open but has its own badge.
  assert.match(summary.textContent, /2 active/);
  assert.match(summary.textContent, /1 waiting for follow-up/);
  assert.doesNotMatch(summary.textContent, /cancelled|closed/);
  const waitingButton = find(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "waiting");
  assert.equal(waitingButton.textContent, "Waiting for follow-up (1)",
    "the header waiting count is the filter count under the same predicate");
  const openButton = find(f.mount, (node) => node.getAttribute("data-acp-session-filter") === "open");
  openButton.fire("click");
  await flush();
  assert.match(summary.textContent, /2 active/);
  assert.match(summary.textContent, /1 waiting for follow-up/,
    "waiting-for-follow-up sessions are included in Open");
  assert.doesNotMatch(summary.textContent, /cancelled|closed/);
  assert.equal(sessionCards(f.mount).length, 3, "the list itself narrows to the Open selection");
});

test("the conversation and Workbench use separate filters over the same retained sessions", async () => {
  const turns = ["turn-wb-old", "turn-wb-new"];
  const f = fixture({ childCount: 3, mountWorkbench: true, turnIds: turns,
    turnStatus: (turnId) => turnId === turns[1] ? "inProgress" : "completed",
    childTurn: (index) => turns[index <= 2 ? 0 : 1],
    childData: (index, record) => index === 3 ? record
      : { ...record, status: "cancelled", label: "Header agree case " + index } });
  await flush();
  const summary = (root) => find(root, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  assert.ok(summary(f.workbenchMount), "the Workbench surface renders the same activity header");
  for (const surface of [f.mount, f.workbenchMount]) {
    const filters = find(surface, n => n.getAttribute("data-acp-toolbar") !== null);
    assert.ok(filters, "Session filters render on both surfaces");
    assert.equal(Boolean(filters.open), false, "Session filters start collapsed");
  }
  assert.equal(summary(f.workbenchMount).textContent, summary(f.mount).textContent,
    "collapsed and Workbench headers agree in the default context");
  for (let i = 0; i < 2; i++) { f.fireTimer(); await flush(); }
  assert.equal(summary(f.workbenchMount).textContent, summary(f.mount).textContent,
    "both headers update together on polling");
  const cancelledIn = (root) => find(root, button => button.getAttribute("data-acp-cancelled-filter") !== null);
  cancelledIn(f.workbenchMount).fire("click");
  await flush();
  assert.equal(cancelledIn(f.mount).getAttribute("aria-pressed"), "false");
  assert.match(summary(f.workbenchMount).textContent, /2 cancelled/);
  assert.equal(sessionCards(f.mount).length, 1);
  assert.equal(sessionCards(f.workbenchMount).length, 2);
  const scopeIn = (root, label) => scopeButtons(root).find(button => button.textContent.startsWith(label));
  scopeIn(f.mount, "Current chat turn").fire("click");
  await flush();
  assert.equal(scopeIn(f.workbenchMount, "Current chat turn").getAttribute("aria-pressed"), "false");
  assert.doesNotMatch(summary(f.mount).textContent, /cancelled/);
  assert.equal(sessionCards(f.mount).length, 1);
  assert.equal(sessionCards(f.workbenchMount).length, 2);
});

test("role and task markers are stripped from session titles without hiding the label or role badge", async () => {
  const f = fixture({ childCount: 6, childData: (index, record) => [
    { ...record, label: "[task:workhorse] Audit the parser",
      currentPurpose: "[task:workhorse] Audit the parser",
      continuity: { history: [{ role: "workhorse", phaseId: "build" }] } },
    // The marker is the whole purpose: it must not become an invented title.
    { ...record, label: "[task:workhorse]", currentPurpose: "[task:workhorse]",
      continuity: { history: [{ role: "planner", phaseId: "plan" }] } },
    { ...record, label: "Owner-authored session name", currentPurpose: "Owner-authored session name" },
    // A bare [role] marker that is the entire label stays a visible label; the
    // role badge reports the stored role instead of inventing one from the text.
    { ...record, label: "[workhorse]", currentPurpose: "[workhorse]" },
    // Host-generated bare council label: the grammar requires the purpose text.
    { ...record, label: "[workhorse] Audit the parser",
      currentPurpose: "[workhorse] Audit the parser" },
    { ...record, label: "[role:critic] Review the patch",
      currentPurpose: "[role:critic] Review the patch" },
  ][index - 1] });
  await flush();
  const cards = sessionCards(f.mount);
  assert.equal(cards.length, 6);
  assert.equal(cards.some((card) => card.textContent.includes("[task:")), false,
    "the internal task marker is never displayed");
  assert.ok(cards[0].textContent.includes("Audit the parser"),
    "the purpose after the internal marker survives");
  const badge = findAll(cards[0], (node) => node.getAttribute("data-acp-role") !== null)[0];
  assert.ok(badge, "the role badge still renders");
  assert.equal(badge.getAttribute("data-acp-role"), "workhorse");
  assert.equal(badge.textContent, "Role: Workhorse");
  assert.ok(cards[1].textContent.includes("Unlabelled ACP session"),
    "a marker-only purpose leaves no invented title");
  assert.ok(cards[2].textContent.includes("Owner-authored session name"));
  assert.ok(cards[2].textContent.includes("Role unspecified"));
  assert.ok(cards[3].textContent.includes("Role unspecified") && cards[3].textContent.includes("[workhorse]"),
    "a bare marker-only label is treated as owner text, not as an internal marker");
  assert.ok(cards[4].textContent.includes("Audit the parser"),
    "the purpose after a host-generated bare marker survives");
  assert.equal(cards[4].textContent.includes("[workhorse]"), false,
    "a host-generated bare marker with purpose text is stripped");
  assert.ok(cards[5].textContent.includes("Review the patch"));
  assert.equal(cards[5].textContent.includes("[role:"), false,
    "a host-generated [role:<role>] marker is stripped");
});

// --- Direct ACP send panel display names ------------------------------------
//
// Legacy records can still carry the short "claude"/"codex" kind. The direct
// direct-send panel shows the canonical adapter name in its badge and detail
// text while option values and host requests keep the recorded identity.
function directPanelFixture({ children, details, agents = [], selectedKinds = ["claude"],
  selection = null, grantAgents = null, startGrantedChild = null, sendGrantedFollowUp = null, inspectWorkflowReadiness = null, sendResult = null,
  slashMenu = null }) {
  const body = new Element("body");
  body.isConnected = true;
  const events = new Map();
  const document = {
    visibilityState: "visible", activeElement: null, body,
    addEventListener: (name, callback) => events.set(name, callback),
    removeEventListener: (name) => events.delete(name),
    dispatchEvent: (event) => events.get(event?.type)?.(event),
    createElement: (tag) => new Element(tag),
    createTextNode: (textContent) => ({ textContent }),
  };
  const calls = { send: [], startGrantedChild: [], sendGrantedFollowUp: [], inspectWorkflowReadiness: [] };
  const bridge = {
    agents, eligibleAgents: agents, acpEnabled: true,
    hasSend: true, hasList: true, hasRead: true, hasCancel: true,
    async list() { return { children }; },
    async read(params) { return { child: details[params.childId] ?? details["child-legacy"] }; },
    async send(payload) { calls.send.push(payload); return typeof sendResult === "function" ? sendResult(payload) : (sendResult ?? { ok: true }); },
    async cancel() { return { ok: true }; },
    ...(grantAgents === null ? {} : {
      async getGrantStatus() {
        return { threadId: TASK, turnId: TURN, state: "active",
          observedAt: new Date().toISOString(), agents: grantAgents, diagnostics: [] };
      },
    }),
    ...(startGrantedChild === null ? {} : {
      async startGrantedChild(payload) {
        calls.startGrantedChild.push(payload);
        return startGrantedChild(payload);
      },
    }),
    ...(sendGrantedFollowUp === null ? {} : {
      async sendGrantedFollowUp(payload) {
        calls.sendGrantedFollowUp.push(payload);
        return sendGrantedFollowUp(payload);
      },
    }),
    ...(inspectWorkflowReadiness === null ? {} : {
      async inspectWorkflowReadiness(payload) {
        calls.inspectWorkflowReadiness.push(payload);
        return inspectWorkflowReadiness(payload);
      },
    }),
  };
  const context = {
    document, __codexLinuxAcpTaskUiBridge: bridge,
    __codexLinuxAcpTurnPicker: { getSelection: () => selection, getProjectRoot: () => null,
      openHomePicker: () => false, getSelectedAgentKinds: () => selectedKinds },
    __codexLinuxAcpTurnLifecycle: new Map([[TASK, { turnId: TURN, active: true }]]),
    ...(slashMenu ? { __codexLinuxAcpSlashMenu: slashMenu } : {}),
    // The panel polls while a council is busy; a focused test does not need
    // the poll and must not leave its timer handle behind.
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    Event: class { constructor(type) { this.type = type; } },
  };
  const defaultStartStorage = fakeStartStorage();
  Object.defineProperty(context, "localStorage", { get() {
    return Object.prototype.hasOwnProperty.call(globalThis, "localStorage") ? globalThis.localStorage : defaultStartStorage;
  } });
  const factory = vm.runInNewContext("(" + acpTaskUiFactory.toString() + ")()", context);
  currentDocument = document;
  const mount = new Element("div");
  body.appendChild(mount);
  return { body, mount, bridge, calls, factory, open: () => factory.openPanel(TASK) };
}

test("the direct ACP send panel shows the canonical agent name for a legacy kind", async (t) => {
  const summary = { childId: "child-legacy", parentTaskId: TASK, agentKind: "claude",
    targetMode: "read-only", status: "running", modelId: "fixture", effortId: "high",
    council: { version: 1, assignments: [{ role: "workhorse", phaseId: "build", turnId: TURN,
      messageId: "m-legacy", state: "working", current: true }] } };
  const detail = { childId: "child-legacy", parentTaskId: TASK, agentKind: "claude",
    targetMode: "read-only", status: "running", modelId: "fixture", effortId: "high",
    target: "/workspace", messages: [], activity: [] };
  const f = directPanelFixture({ children: [summary], details: { "child-legacy": detail } });
  t.after(() => f.factory.closePanel());
  assert.equal(f.open().opened, true, "the direct panel opens");
  await flush();
  const agentBadges = findAll(f.body, (node) => node.textContent === "Agent: claude-code");
  assert.ok(agentBadges.length >= 1, "the legacy kind displays as the canonical adapter name");
  assert.equal(findAll(f.body, (node) => node.textContent === "Agent: claude").length, 0,
    "the short alias is never displayed as a badge");
  // The stored identity is not rewritten: the exact-kind option value survives.
  const identityOption = findAll(f.body, (node) => node.tagName === "option" &&
    node.getAttribute("value") === "claude")[0];
  assert.ok(identityOption, "the recorded kind remains the option value");
  assert.equal(identityOption.textContent, "claude-code", "only its display label is canonical");
});

// --- ACP session agent filter: one choice per supported agent --------------
//
// "claude"/"codex" are legacy short aliases for the registered adapter kinds
// "claude-code"/"codex-acp", not separate supported agents. The filter offers
// exactly one Claude Code choice and one Codex CLI choice in every state, and
// the canonical choices carry old short-kind rows for counts and filtering.
const agentFilterFieldset = (mount) => find(mount,
  (node) => node.getAttribute && node.getAttribute("aria-label") === "ACP session agents");
const agentChips = (mount) => {
  const fieldset = agentFilterFieldset(mount);
  if (!fieldset) return [];
  return findAll(fieldset, (node) =>
    node.getAttribute && node.getAttribute("data-acp-agent-filter") != null).map((input) => {
    const chip = input.parentNode;
    const text = chip && chip.children.find((child) =>
      child.getAttribute && child.getAttribute("data-acp-agent-kind") != null);
    return { kind: input.getAttribute("data-acp-agent-filter"), key: text &&
      text.getAttribute("data-acp-agent-kind"), input, chip, text };
  });
};
const familyChips = (mount, label) => agentChips(mount).filter((chip) =>
  chip.text && chip.text.textContent.includes(label));
const allAgentsInput = (mount) => {
  const fieldset = agentFilterFieldset(mount);
  return fieldset ? find(fieldset, (node) => node.tagName === "input" && node.parentNode &&
    node.parentNode.textContent.includes("All agents")) : null;
};

test("the agent filter offers one supported choice per family in the live-inventory state", async () => {
  const f = fixture({ childCount: 3, childData: (index, record) => ({ ...record,
    agentKind: index === 3 ? "codex-acp" : "claude-code", label: "Session " + index }) });
  // The live inventory reports the registered adapter kinds, exactly as the
  // runtime does; the short names are not registered agent types.
  f.bridge.agents.push({ kind: "claude-code", label: "Claude Code" },
    { kind: "codex-acp", label: "Codex CLI" });
  await flush();
  const claudeChoices = agentChips(f.mount).filter((chip) =>
    chip.text && /^ Claude/.test(chip.text.textContent));
  const codexChoices = agentChips(f.mount).filter((chip) =>
    chip.text && /^ Codex/.test(chip.text.textContent));
  assert.equal(claudeChoices.length, 1, "exactly one Claude choice in total");
  assert.equal(codexChoices.length, 1, "exactly one Codex choice in total");
  const claudeChips = familyChips(f.mount, "Claude Code");
  const codexChips = familyChips(f.mount, "Codex CLI");
  assert.equal(claudeChips.length, 1);
  assert.equal(codexChips.length, 1);
  assert.equal(claudeChips[0].kind, "claude-code");
  assert.equal(codexChips[0].kind, "codex-acp");
  assert.equal(claudeChips[0].text.textContent, " Claude Code (2)");
  assert.equal(codexChips[0].text.textContent, " Codex CLI (1)");
  assert.equal(agentChips(f.mount).some((chip) => chip.text && /legacy/.test(chip.text.textContent)), false,
    "no legacy duplicate label is offered");
});

test("older sessions with a legacy short kind are counted and filtered by the one canonical choice", async () => {
  const f = fixture({ childCount: 3, childData: (index, record) => ({ ...record,
    agentKind: ["claude-code", "claude", "codex-acp"][index - 1], label: "Session " + index }) });
  f.bridge.agents.push({ kind: "claude-code", label: "Claude Code" },
    { kind: "codex-acp", label: "Codex CLI" });
  await flush();
  const claudeChips = familyChips(f.mount, "Claude Code");
  assert.equal(claudeChips.length, 1, "the legacy row does not create a second choice");
  assert.equal(claudeChips[0].text.textContent, " Claude Code (2)",
    "the canonical choice counts the older short-kind row");
  // Selecting the only Claude Code choice keeps the older session visible.
  const all = allAgentsInput(f.mount);
  all.checked = false; all.fire("change"); await flush();
  assert.equal(sessionCards(f.mount).length, 0, "no agents selected hides every session");
  claudeChips[0].input.checked = true; claudeChips[0].input.fire("change"); await flush();
  const cards = sessionCards(f.mount);
  assert.equal(cards.length, 2, "the canonical filter includes the legacy-recorded session");
  assert.ok(cards.some((card) => card.textContent.includes("Session 1")));
  assert.ok(cards.some((card) => card.textContent.includes("Session 2")));
});

test("an older inventory that cannot prove the canonical kind still offers one labelled choice", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => ({ ...record,
    agentKind: index === 1 ? "claude" : "codex", label: "Session " + index }) });
  // This host reports no live adapter inventory, so the recorded rows are the
  // only evidence. They must not split into two visible choices per family.
  f.bridge.agents.length = 0;
  f.bridge.eligibleAgents.length = 0;
  await flush();
  const claudeChips = familyChips(f.mount, "Claude Code");
  const codexChips = familyChips(f.mount, "Codex CLI");
  assert.equal(claudeChips.length, 1, "exactly one Claude Code choice without canonical inventory");
  assert.equal(codexChips.length, 1, "exactly one Codex CLI choice without canonical inventory");
  assert.equal(claudeChips[0].text.textContent, " Claude Code (1)");
  assert.equal(codexChips[0].text.textContent, " Codex CLI (1)");
  assert.equal(claudeChips[0].kind, "claude",
    "the legacy integration identifier is kept without changing the visible choice");
  assert.equal(agentChips(f.mount).some((chip) => chip.text && /legacy/.test(chip.text.textContent)), false);
  // The single choice filters exactly the rows recorded under the old name.
  const all = allAgentsInput(f.mount);
  all.checked = false; all.fire("change"); await flush();
  claudeChips[0].input.checked = true; claudeChips[0].input.fire("change"); await flush();
  const cards = sessionCards(f.mount);
  assert.equal(cards.length, 1);
  assert.ok(cards[0].textContent.includes("Session 1"));
});

test("no state offers a zero-count legacy alias beside a supported agent", async () => {
  const f = fixture({ childCount: 2 });
  await flush();
  const legacy = agentChips(f.mount).filter((chip) =>
    chip.text && /^ (Claude|Codex) \(/.test(chip.text.textContent)).map((chip) => chip.kind);
  assert.deepEqual(legacy, [], "empty short-kind aliases are never listed");
  assert.equal(familyChips(f.mount, "Claude Code").length, 1);
  assert.equal(familyChips(f.mount, "Codex CLI").length, 1);
  assert.equal(familyChips(f.mount, "Claude Code")[0].text.textContent, " Claude Code (0)",
    "the one supported choice stays available even with no current sessions");
});

test("legacy kinds are normalized in session display and agent grouping without record changes", async () => {
  const f = fixture({ childCount: 3, childData: (index, record) => ({ ...record,
    agentKind: ["claude-code", "claude", "pi"][index - 1], label: "Session " + index }) });
  f.bridge.agents.push({ kind: "claude-code", label: "Claude Code" });
  await flush();
  const legacyCard = sessionCards(f.mount).find((card) =>
    card.getAttribute("data-acp-session-card") === "child-02");
  assert.ok(legacyCard, "the legacy-recorded session renders");
  assert.match(legacyCard.textContent, /Claude Code/, "its agent displays as the canonical kind");
  const groupAgent = groupChoice(f.mount, "agent");
  groupAgent.checked = true; groupAgent.fire("change"); await flush();
  const groups = sessionGroups(f.mount).map((group) => JSON.parse(group.getAttribute("data-acp-session-group")));
  const claudeGroups = groups.filter((parts) => parts[0] === "agent" && /claude/.test(parts[1]));
  assert.deepEqual(claudeGroups, [["agent", "claude-code"]],
    "one Claude Code group holds both canonically and legacy recorded sessions");
  assert.ok(sessionGroups(f.mount).find((group) =>
    JSON.parse(group.getAttribute("data-acp-session-group"))[1] === "claude-code").textContent
    .includes("2 sessions"), "the normalized group counts both sessions");
  // The cost breakdown groups the same way: one Claude Code agent group.
  const costCards = find(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-cards") !== null);
  assert.ok(costCards, "the cost breakdown renders");
  const costAgentNames = findAll(costCards, (node) =>
    node.getAttribute && node.getAttribute("data-acp-agent-kind") !== null).map((node) => node.textContent);
  // Each agent card names its agent in the disclosure header and in the card
  // body; two Claude sessions therefore produce exactly one Claude Code group.
  // The legacy row and the canonical row share one agent group, so the
  // breakdown names Claude Code once for that group and never for "claude".
  const costAgentCards = findAll(costCards, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-kind") === "agent");
  assert.deepEqual(costAgentCards.map((card) => find(card, (n) =>
    n.getAttribute && n.getAttribute("data-acp-agent-name") !== null).textContent).sort(),
    ["Claude Code", "Pi"],
    "the cost breakdown keeps one Claude Code agent group for legacy rows");
  assert.ok(!costAgentNames.includes("Claude"), "the legacy kind never reaches the cost breakdown");
});

test("a single-session agent shows its cost once in the cost breakdown", async () => {
  const f = fixture({ childCount: 1, childData: (_index, record) => ({ ...record,
    status: "running", usageUsd: 0.25, usageSource: "provider-reported" }) });
  await flush();
  const costBreakdown = find(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-cards") !== null);
  assert.ok(costBreakdown, "the cost breakdown renders");
  const costValues = findAll(costBreakdown, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-card-cost") !== null);
  assert.equal(costValues.length, 2,
    "the single session's cost appears on both the aggregate row and its session card");
  assert.match(costValues[0].textContent, /\$0\.2500/);
});

test("the activity header never shows pricing, visibly or in its accessible name, while the breakdown keeps it", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => index === 1
    ? { ...record, status: "running", usageUsd: 0.25, usageSource: "provider-reported" }
    : { ...record, status: "running" } });
  await flush();
  const summary = findAll(f.mount, (node) => node.tagName === "summary" && node.textContent.startsWith("ACP activity"))[0];
  assert.ok(summary, "the activity header renders");
  assert.equal(findAll(summary, (node) => node.getAttribute?.("data-acp-summary-kind") === "usage").length, 0,
    "no pricing badge is rendered in the header");
  assert.doesNotMatch(summary.textContent, /\$|partial/, "the header text carries no price or coverage note");
  assert.doesNotMatch(summary.getAttribute("aria-label") || "", /\$|partial/,
    "the header's accessible name carries no price or coverage note");
  const costBreakdown = find(f.mount, (node) => node.getAttribute && node.getAttribute("data-acp-cost-cards") !== null);
  assert.ok(costBreakdown, "the detailed cost accounting still renders");
  assert.match(costBreakdown.textContent, /\$0\.2500/);
});

const costAggregateField = (card, label) => {
  const fields = card.children.flatMap((child) =>
    child.getAttribute?.("data-acp-cost-metric-panel") != null ? [...child.children] : [child]);
  const field = fields.find((child) => child.getAttribute?.("data-acp-info-field") === label);
  return field ? field.children[1].textContent : null;
};

test("a one-session agent group renders the full cumulative grid with unreported metrics marked", async () => {
  const f = fixture({ childCount: 1, childData: (_index, record) => ({ ...record,
    modelId: "minimax-code", status: "running", usageUsd: 0.25, usageSource: "provider-reported",
    usageTokens: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 4000, source: "agent-artifact",
      observedAt: new Date().toISOString() },
    requestTiming: { requestCount: 2, meanTotalMs: 100000, meanQueueWaitMs: 500, queueWaitCount: 2,
      observedAt: new Date().toISOString() } }) });
  await flush();
  const group = findAll(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-row") !== null);
  assert.equal(group.length, 1, "one agent group renders");
  const aggregate = group[0];
  // Every cumulative section appears for the single included session.
  for (const label of ["Agents and models", "Known cost", "Coverage", "Tokens", "Token coverage",
    "Speed (incl. reasoning)", "Request time", "Context"]) {
    assert.notEqual(costAggregateField(aggregate, label), null, label + " renders for a one-session group");
  }
  assert.equal(costAggregateField(aggregate, "Known cost"), "$0.2500");
  assert.equal(costAggregateField(aggregate, "Coverage"), "1 reported · 0 not reported");
  assert.match(costAggregateField(aggregate, "Tokens"), /Output 200/);
  assert.match(costAggregateField(aggregate, "Token coverage"), /^Input 1\/1Output 1\/1/);
  assert.match(costAggregateField(aggregate, "Request time"), /1m 40\.0s/);
  // The one-session layout keeps its exact four-panel arrangement: agents and
  // models, cost and coverage share the first column, and context has its own.
  const panelsOf = (card) => [...card.children]
    .filter((child) => child.getAttribute?.("data-acp-cost-metric-panel") != null);
  assert.deepEqual(panelsOf(aggregate).map((panel) => panel.getAttribute("data-acp-cost-metric-panel")),
    ["cost", "tokens", "speed", "context"], "the one-session grid keeps its exact columns");
  assert.deepEqual([...panelsOf(aggregate)[0].children].map((field) => field.getAttribute("data-acp-info-field")),
    ["Agents and models", "Known cost", "Coverage"], "the one-session cost column keeps models, cost and coverage");
  // Metrics the session never reported stay unreported, never zeroed.
  assert.equal(costAggregateField(aggregate, "Context"), "Not reported");
  const sessionRows = findAll(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-session-row") !== null);
  assert.equal(sessionRows.length, 1, "the one session keeps its own card");
});

test("a multi-session group filtered down to one session keeps its cumulative grid over the included session", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => ({ ...record,
    modelId: index === 1 ? "minimax-code" : "minimax-max",
    status: "running",
    usageUsd: index === 1 ? 0.1 : 0.2, usageSource: "provider-reported",
    usageTokens: { inputTokens: index === 1 ? 100 : 300, outputTokens: index === 1 ? 50 : 70,
      source: "agent-artifact", observedAt: new Date().toISOString() },
    requestTiming: { requestCount: 1, meanTotalMs: index === 1 ? 40000 : 60000,
      observedAt: new Date().toISOString() } }) });
  await flush();
  const aggregateOf = () => findAll(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-row") !== null)[0];
  // Baseline: both sessions pooled.
  assert.equal(costAggregateField(aggregateOf(), "Known cost"), "$0.3000");
  assert.equal(costAggregateField(aggregateOf(), "Coverage"), "2 reported · 0 not reported");
  // Exclude the second session's model through the Models filter.
  const modelsToggle = findAll(f.mount, (node) =>
    node.textContent === "Models · 2 of 2 selected")[0];
  assert.ok(modelsToggle, "the models summary renders");
  modelsToggle.fire("click"); await flush();
  const modelChoice = findAll(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-model-choice") ===
    JSON.stringify(["mcode", "minimax-max"]))[0];
  assert.ok(modelChoice, "the minimax-max choice renders");
  modelChoice.checked = false;
  modelChoice.fire("change"); await flush();
  const narrowed = aggregateOf();
  assert.ok(narrowed, "the filtered group keeps its aggregate row");
  assert.equal(costAggregateField(narrowed, "Known cost"), "$0.1000",
    "cost covers only the included session");
  assert.equal(costAggregateField(narrowed, "Coverage"), "1 reported · 0 not reported");
  assert.equal(costAggregateField(narrowed, "Tokens"), "Uncached input 100 Output 50");
  assert.match(costAggregateField(narrowed, "Token coverage"), /^Input 1\/1Output 1\/1/);
  assert.match(costAggregateField(narrowed, "Request time"), /40\.0s/);
  assert.equal(costAggregateField(narrowed, "Context"), "Not reported");
  const sessionIds = findAll(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-session-row") !== null)
    .map((node) => node.getAttribute("data-acp-cost-session-id"));
  assert.deepEqual(sessionIds, ["child-01"], "only the included session card remains");
});

test("an idle conversation polls on the slow cadence and rebuilds only the cards that changed", async () => {
  const f = fixture({ childCount: 3, turnStatus: "inProgress" });
  await flush();
  const headingOf = (childId) => find(f.mount, (node) =>
    node.getAttribute("data-acp-session-card") === childId).children.find((node) => node.tagName === "summary");
  const first = headingOf(f.children[0].childId).children[0];
  const second = headingOf(f.children[1].childId).children[0];

  // An open turn with no working session is idle, so the panel waits for the
  // slow cadence instead of asking the host on every tick.
  const lists = f.bridge.lists;
  f.fireTimer(); await flush();
  assert.equal(f.bridge.lists, lists, "an idle conversation does not poll on every tick");
  f.fireTimer(); await flush();
  f.fireTimer(); await flush();
  f.fireTimer(); await flush();
  assert.equal(f.bridge.lists, lists + 1, "the slow cadence still polls every fourth tick");

  // The poll rebuilt no card, because no session changed.
  assert.equal(headingOf(f.children[0].childId).children[0], first, "an unchanged card is not rebuilt");
  assert.equal(headingOf(f.children[1].childId).children[0], second, "an unchanged card stays untouched");

  // A session that changed is rebuilt on the next poll; the rest are not.
  f.children[0].label = "[workhorse] Session 1 changed";
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.notEqual(headingOf(f.children[0].childId).children[0], first, "a changed card is rebuilt");
  assert.equal(headingOf(f.children[1].childId).children[0], second, "the other cards are left alone");
});

// --- One-click granted start from the direct panel -------------------------
//
// A new child whose agent, model and effort match exactly one tuple in the
// host's current grant starts from that grant: the host derives the run
// target, process access and workspace, so the panel forwards the selected
// agent, model and effort plus the prepared message. A grant-derived refusal
// is final for that request: the draft and selection stay, and only a new
// explicit Send may use the explicit target and access route.

const panelAgent = { kind: "mcode", label: "MiniMax Code", eligible: true, status: "ready",
  runtimeRevision: revision, catalogRevision: revision,
  capabilities: { readOnly: true, isolatedWorktree: true, currentBranch: false },
  modelOptions: [{ id: "minimax-code", label: "MiniMax Code",
    effortOptions: [{ id: "high", label: "High" }] }],
  modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
const panelConfig = { kind: "mcode", modelId: "minimax-code", effortId: "high",
  catalogRevision: revision, runtimeRevision: revision };
const panelGrant = { kind: "mcode", modelId: "minimax-code", effortId: "high",
  targetMode: "isolated-worktree", accessMode: "ordinary", workspace: null };

const panelMessage = (f) => find(f.body, (node) => node.tagName === "textarea" &&
  node.getAttribute("placeholder") === "Describe the child task for the agent.");
const panelSubmit = (f) => find(f.body, (node) => node.tagName === "button" &&
  node.getAttribute("data-acp-primary") !== null);

async function openPanelWithMessage(f, text) {
  assert.equal(f.open().opened, true, "the direct panel opens");
  await flush();
  const message = panelMessage(f);
  assert.ok(message, "the panel exposes its prepared-message field");
  message.value = text;
  message.fire("input");
  await flush();
  return panelSubmit(f);
}

test("a new child starts from the current grant with the selected tuple and prepared message", async (t) => {
  const f = directPanelFixture({ children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant],
    startGrantedChild: async () => ({ childId: "ct_granted",
      delivery: "response-observed", grantedStart: panelGrant }) });
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f, "prepared work");
  assert.equal(submit.disabled, false,
    "the granted start does not require repeated target, access or workspace choices");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.startGrantedChild.length, 1);
  // The selected model and effort are forwarded so the host can pick the one
  // granted tuple instead of refusing an ambiguous kind.
  assert.deepEqual(withoutIdempotencyKey(f.calls.startGrantedChild[0]),
    { conversationId: TASK, agentKind: "mcode", modelId: "minimax-code",
      effortId: "high", message: "prepared work" });
  assert.equal(f.calls.send.length, 0, "the explicit send path is not used");
});

test("a grant-derived refusal retains the draft and makes no explicit send", async (t) => {
  const f = directPanelFixture({ children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant],
    startGrantedChild: async () => ({ error: "no current ACP grant covers this task",
      code: "grant_unavailable", delivery: "not-dispatched" }) });
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f, "prepared work");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.startGrantedChild.length, 1, "exactly one host request");
  assert.equal(f.calls.send.length, 0,
    "a withdrawn grant never re-routes into an explicit send");
  assert.equal(panelMessage(f).value, "prepared work", "the draft is retained");
  const outcome = findAll(f.body, (node) => node.tagName === "p" &&
    /no current ACP grant covers this task/.test(node.textContent ?? ""))[0];
  assert.ok(outcome, "the host refusal is visible in the panel");
  assert.match(outcome.textContent, /grant_unavailable/,
    "the refusal names its stable code");

  // Only a later explicit Send, after the grant is gone, uses the authorized
  // explicit target and access route with its normal checks. Reopening the
  // panel drops the stale grant cache; nothing is replayed automatically.
  f.factory.closePanel();
  f.bridge.getGrantStatus = async () => ({
    threadId: TASK, turnId: TURN, state: "none",
    observedAt: new Date().toISOString(), agents: [], diagnostics: [] });
  assert.equal(f.open().opened, true);
  await flush();
  const message = panelMessage(f);
  message.value = "prepared work";
  message.fire("input");
  await flush();
  panelSubmit(f).fire("click");
  await flush();
  assert.equal(f.calls.startGrantedChild.length, 1,
    "the retained draft is not replayed through the granted route");
  assert.equal(f.calls.send.length, 1,
    "the explicit action uses the explicit route");
  assert.equal(f.calls.send[0].targetMode, "read-only");
  assert.equal(f.calls.send[0].acknowledgedDirectBranch, false,
    "the explicit route runs its own target and access checks");
});

test("a one-click start forwards the selected tuple when the kind has two grants", async (t) => {
  const twoEffortAgent = {
    ...panelAgent,
    modelOptions: [{ id: "minimax-code", label: "MiniMax Code",
      effortOptions: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] }],
  };
  const lowGrant = { ...panelGrant, effortId: "low" };
  const f = directPanelFixture({ children: [], details: {}, agents: [twoEffortAgent],
    selectedKinds: ["mcode"], selection: panelConfig,
    grantAgents: [panelGrant, lowGrant],
    startGrantedChild: async (payload) => ({ childId: "ct_granted",
      delivery: "response-observed", grantedStart: payload }) });
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f, "prepared work");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.startGrantedChild.length, 1);
  assert.deepEqual(withoutIdempotencyKey(f.calls.startGrantedChild[0]),
    { conversationId: TASK, agentKind: "mcode", modelId: "minimax-code",
      effortId: "high", message: "prepared work" },
    "the selected tuple, not an arbitrary granted one, reaches the host");
  assert.equal(f.calls.send.length, 0);
});

test("a changed sole grant tuple refuses the one-click start without substituting", async (t) => {
  const f = directPanelFixture({ children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant],
    startGrantedChild: async () => ({
      error: "this exact model and effort was not granted for this agent in the current turn",
      code: "grant_tuple_missing", delivery: "not-dispatched" }) });
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f, "prepared work");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.startGrantedChild.length, 1);
  assert.equal(f.calls.send.length, 0,
    "a tuple change is refused instead of silently substituting the new grant");
  assert.equal(panelMessage(f).value, "prepared work", "the draft is retained");
});

test("the one-click panel displays and inspects the grant's target and access", async (t) => {
  const reads = [];
  const f = directPanelFixture({ children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig,
    grantAgents: [{ ...panelGrant, targetMode: "isolated-worktree",
      accessMode: "trusted-full-host" }],
    inspectWorkflowReadiness: async (payload) => {
      reads.push(payload);
      return { level: "LOW", reasons: [] };
    },
    startGrantedChild: async () => ({ childId: "ct_granted",
      delivery: "response-observed", grantedStart: panelGrant }) });
  t.after(() => f.factory.closePanel());
  assert.equal(f.open().opened, true);
  await flush();
  const targetInput = (value) => find(f.body, (node) => node.tagName === "input" &&
    node.getAttribute("type") === "radio" && node.getAttribute("value") === value);
  assert.equal(targetInput("isolated-worktree").checked, true,
    "the panel shows the granted writable target");
  assert.equal(targetInput("read-only").checked, false,
    "the read-only default no longer hides the writable grant");
  const starts = reads.filter((payload) => payload.workflow === "start");
  assert.ok(starts.length >= 1, "start readiness is inspected");
  const latest = starts[starts.length - 1];
  assert.equal(latest.targetMode, "isolated-worktree",
    "readiness inspects the granted target mode");
  assert.equal(latest.accessMode, "trusted-full-host",
    "readiness carries the granted access mode");
});

test("the direct panel keeps the explicit send when no current grant covers the agent", async (t) => {
  const f = directPanelFixture({ children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [] });
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f, "prepared work");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.startGrantedChild.length, 0,
    "no grant means no host-derived start is attempted");
  assert.equal(f.calls.send.length, 1);
});

// --- One-click follow-up from the direct panel -----------------------------
//
// A bound session's Send button uses the host-derived follow-up route: the
// host derives the saved settings and the granted access, so the panel sends
// only the session and the prepared message. Older hosts keep the explicit
// send path, and a current-checkout follow-up still needs the owner's
// confirmation unless the current grant already records that exact tuple.

const followUpSummary = { childId: "child-follow", parentTaskId: TASK, agentKind: "mcode",
  targetMode: "read-only", status: "running", modelId: "minimax-code", effortId: "high" };
const followUpDetail = { childId: "child-follow", parentTaskId: TASK, agentKind: "mcode",
  targetMode: "read-only", status: "running", modelId: "minimax-code", effortId: "high",
  target: "/workspace", messages: [], activity: [] };
const followUpGrant = { kind: "mcode", modelId: "minimax-code", effortId: "high",
  targetMode: "read-only", accessMode: "ordinary", workspace: null };
const followUpResult = { childId: "child-follow", delivery: "response-observed",
  grantedFollowUp: { childId: "child-follow", agentKind: "mcode",
    modelId: "minimax-code", effortId: "high", targetMode: "read-only",
    accessMode: "ordinary", grantState: "active" } };

function followUpFixture(options = {}) {
  return directPanelFixture({ children: [followUpSummary],
    details: { "child-follow": followUpDetail }, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [followUpGrant],
    sendGrantedFollowUp: async () => followUpResult, ...options });
}

async function openBoundPanelWithMessage(f, text, target = null) {
  assert.equal(f.open().opened, true, "the direct panel opens");
  await flush();
  if (target !== null) {
    // The DOM stub has no radio-group semantics, so mirror the browser's
    // exclusive target selection before the panel recomputes its Send gate.
    for (const radio of findAll(f.body, (node) => node.tagName === "input" &&
      node.getAttribute("type") === "radio")) {
      radio.checked = radio.getAttribute("value") === target;
    }
  }
  const message = panelMessage(f);
  assert.ok(message, "the panel exposes its prepared-message field");
  message.value = text;
  message.fire("input");
  await flush();
  return panelSubmit(f);
}

test("the direct panel sends a follow-up through the host-derived route", async (t) => {
  const f = followUpFixture();
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  assert.equal(submit.disabled, false, "the bound session can send a follow-up");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.sendGrantedFollowUp.length, 1);
  assert.deepEqual(withoutIdempotencyKey(f.calls.sendGrantedFollowUp[0]),
    { conversationId: TASK, childId: "child-follow", message: "prepared follow-up" });
  assert.equal(f.calls.send.length, 0, "the explicit owner send is not used");
});

test("a deliberate retry after a refusal mints a new idempotency key", async (t) => {
  let attempts = 0;
  const f = followUpFixture({ sendGrantedFollowUp: async () => {
    attempts += 1;
    if (attempts === 1) return { error: "the host refused this follow-up",
      code: "follow_up_denied", delivery: "not-dispatched" };
    return followUpResult;
  } });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click");
  await flush(20);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1);
  const firstKey = f.calls.sendGrantedFollowUp[0].idempotencyKey;
  assert.match(firstKey, /^acp-d-/, "the launched action carries a bounded key");

  // The refusal is definite, so the retained draft can be sent again. That is
  // a new deliberate owner action, not a replay of the first dispatch.
  assert.equal(panelSubmit(f).disabled, false,
    "a definite refusal leaves Send available for an explicit retry");
  panelSubmit(f).fire("click");
  await flush(20);
  assert.equal(f.calls.sendGrantedFollowUp.length, 2);
  const secondKey = f.calls.sendGrantedFollowUp[1].idempotencyKey;
  assert.match(secondKey, /^acp-d-/);
  assert.notEqual(secondKey, firstKey,
    "intentional separate sends are never collapsed into one action");
});

test("the direct panel keeps the explicit send for a host without the follow-up route", async (t) => {
  const f = followUpFixture({ sendGrantedFollowUp: null });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.sendGrantedFollowUp.length, 0);
  assert.equal(f.calls.send.length, 1, "an older host keeps the explicit follow-up contract");
});

test("a grant-confirmed current-checkout follow-up needs no extra confirmation", async (t) => {
  const currentBranchDetail = { ...followUpDetail, targetMode: "current-branch" };
  const currentBranchGrant = { ...followUpGrant, targetMode: "current-branch" };
  const currentBranchResult = { childId: "child-follow", delivery: "response-observed",
    grantedFollowUp: { ...followUpResult.grantedFollowUp, targetMode: "current-branch" } };
  const f = directPanelFixture({ children: [{ ...followUpSummary, targetMode: "current-branch" }],
    details: { "child-follow": currentBranchDetail }, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [currentBranchGrant],
    sendGrantedFollowUp: async () => currentBranchResult });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "continue in the current checkout",
    "current-branch");
  assert.equal(submit.disabled, false,
    "the current grant's recorded selection replaces another confirmation");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.sendGrantedFollowUp.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(
    f.calls.sendGrantedFollowUp[0], "acknowledgedDirectBranch"), false,
    "the host derives the confirmation from the current grant");
});

test("a current-checkout follow-up without a grant confirmation still needs the owner's confirmation", async (t) => {
  const currentBranchDetail = { ...followUpDetail, targetMode: "current-branch" };
  const f = directPanelFixture({ children: [{ ...followUpSummary, targetMode: "current-branch" }],
    details: { "child-follow": currentBranchDetail }, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [],
    sendGrantedFollowUp: async () => followUpResult });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "continue in the current checkout",
    "current-branch");
  assert.equal(submit.disabled, true, "an unconfirmed current-checkout follow-up is blocked");
  const reason = findAll(f.body, (node) => node.textContent === "Confirm direct-branch mode to continue.");
  assert.ok(reason.length >= 1, "the panel asks for the direct-branch confirmation");
  const ack = findAll(f.body, (node) => node.tagName === "input" &&
    node.getAttribute("type") === "checkbox")[0];
  assert.ok(ack, "the panel exposes the direct-branch confirmation");
  ack.checked = true;
  ack.fire("change");
  await flush();
  assert.equal(panelSubmit(f).disabled, false);
  panelSubmit(f).fire("click");
  await flush();
  assert.equal(f.calls.sendGrantedFollowUp.length, 1);
  assert.equal(f.calls.sendGrantedFollowUp[0].acknowledgedDirectBranch, true,
    "the owner's explicit confirmation reaches the host");
});

// --- Uncertain follow-up replay guard --------------------------------------
//
// An uncertain or unconfirmed receipt retains the draft; a rapid second Send
// must not replay it. Only a fresh exact read that proves the retained message
// settled (or was never dispatched) re-enables Send.

test("an invoked-unconfirmed follow-up blocks a second Send until delivery settles", async (t) => {
  const f = followUpFixture({ sendGrantedFollowUp: async () => ({
    childId: "child-follow", messageId: "msg-uncertain",
    delivery: "invoked-unconfirmed", uncertain: true }) });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click");
  await flush(20);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1);
  const blocked = panelSubmit(f);
  assert.equal(blocked.disabled, true, "the uncertain follow-up blocks a resend");
  const reason = findAll(f.body, (node) => node.textContent ===
    "The previous message may have been sent. Load the child conversation and check its delivery before sending again.");
  assert.ok(reason.length >= 1, "the panel explains why Send is blocked");
  blocked.fire("click");
  await flush(10);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "no duplicate follow-up is sent");
});

test("a settled exact read re-enables Send after an uncertain follow-up", async (t) => {
  const settledDetail = { ...followUpDetail, activity: [{ messageId: "msg-uncertain",
    actor: "user", method: "session/prompt", stage: "complete",
    at: new Date().toISOString() }] };
  const f = followUpFixture({ details: { "child-follow": settledDetail },
    sendGrantedFollowUp: async () => ({ childId: "child-follow",
      messageId: "msg-uncertain", delivery: "invoked-unconfirmed", uncertain: true }) });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click");
  await flush(30);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1);
  assert.equal(panelSubmit(f).disabled, false,
    "settled delivery evidence releases the replay guard");
});

// --- Activity-panel follow-up routing --------------------------------------
//
// The session card's Send control uses the host-derived follow-up route for an
// idle session, while a working session keeps the explicit steer/queue path
// and a linked replacement keeps the explicit reopen contract. A
// current-checkout follow-up forwards the owner's confirmation.

test("historical ACP Activity recovery reaches older cards and preserves uncertainty", async () => {
  const cleanupHistoryHead = { seq: 9, hash: "a".repeat(64) };
  const f = fixture({ childCount: 25, childData: (_, child) => ({
    ...child, status: "reconciliation-required", canReconcileSession: true, cleanupHistoryHead,
  }) });
  const requests = [];
  let decline = true;
  f.bridge.reconcileSession = async request => {
    requests.push(request);
    if (request.disposition === "abandon" && decline) return { code: "owner_declined" };
    const child = f.children.find(item => item.childId === request.childId);
    child.cleanupReconciliation = { disposition: "abandoned",
      transport: request.disposition === "abandon" ? "unconfirmed" : "confirmed" };
    return { childId: child.childId, cleanupReconciliation: child.cleanupReconciliation };
  };
  await flush();
  find(f.mount, node => node.hasAttribute("data-acp-failure-filter")).fire("click");
  await flush();
  const firstPageIds = sessionCards(f.mount).map(card => card.getAttribute("data-acp-session-card"));
  const older = find(f.mount, node => node.getAttribute("data-acp-page-direction") === "older");
  assert.equal(older.disabled, false);
  older.fire("click");
  const card = await openActivityCard(f);
  const childId = card.getAttribute("data-acp-session-card");
  assert.equal(firstPageIds.includes(childId), false);
  const section = find(card, node => node.hasAttribute("data-acp-cleanup-actions"));
  const status = find(section, node => node.hasAttribute("data-acp-cleanup-status"));
  const abandon = find(section, node => node.textContent === "Acknowledge abandonment…");
  const recheck = find(section, node => node.textContent === "Recheck cleanup");
  assert.equal(section.hidden, false);
  assert.equal(status.textContent, "Transport cleanup unconfirmed.");
  abandon.fire("click");
  await flush();
  assert.equal(requests.length, 0);
  abandon.listeners.click({ isTrusted: true });
  await flush();
  assert.equal(status.textContent, "Transport cleanup unconfirmed.");
  assert.equal(f.children.find(child => child.childId === childId).cleanupReconciliation, undefined);
  decline = false;
  abandon.listeners.click({ isTrusted: true });
  await flush();
  assert.equal(status.textContent, "Abandonment acknowledged. Transport cleanup unconfirmed.");
  assert.equal(abandon.hidden, true);
  recheck.listeners.click({ isTrusted: true });
  await flush();
  assert.equal(status.textContent, "Abandonment acknowledged. Transport cleanup confirmed.");
  assert.equal(requests.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].expectedHistoryHead)), cleanupHistoryHead);
  assert.equal(requests.every(request => request.conversationId === TASK && request.childId === childId), true);
  assert.equal(section.textContent.includes("Delivery and write effects may still be unknown."), true);
});

test("historical ACP Activity recovery enables failed cards and reports unavailable exact proof", async () => {
  const f = fixture({ childCount: 1, childData: (_, child) => ({
    ...child, status: "failed", canReconcileSession: true,
  }) });
  const requested = [];
  f.bridge.reconcileSession = async request => {
    requested.push(request);
    return { childId: request.childId, cleanupReconciliation: { transport: "unconfirmed", disposition: null } };
  };
  await flush();
  find(f.mount, node => node.hasAttribute("data-acp-failure-filter")).fire("click");
  const card = await openActivityCard(f);
  const section = find(card, node => node.hasAttribute("data-acp-cleanup-actions"));
  assert.equal(section.hidden, false);
  const recheck = find(section, node => node.textContent === "Recheck cleanup");
  assert.equal(recheck.disabled, false);
  recheck.listeners.click({ isTrusted: true });
  await flush();
  assert.match(section.textContent, /No exact transport cleanup proof was available/i);
  assert.equal(requested.length, 1);
});

test("historical ACP Activity recovery shows stored abandonment with actions disabled", async () => {
  const f = fixture({ childCount: 1, storedOnly: true, childData: (_, child) => ({
    ...child, status: "reconciliation-required", canReconcileSession: true,
    cleanupReconciliation: { disposition: "abandoned", transport: "unconfirmed" },
  }) });
  f.bridge.reconcileSession = () => assert.fail("a stored-only card cannot invoke the host");
  await flush();
  find(f.mount, node => node.hasAttribute("data-acp-failure-filter")).fire("click");
  const card = await openActivityCard(f);
  const section = find(card, node => node.hasAttribute("data-acp-cleanup-actions"));
  assert.equal(section.textContent.includes("Abandonment acknowledged. Transport cleanup unconfirmed."), true);
  const recheck = find(section, node => node.textContent === "Recheck cleanup");
  assert.equal(recheck.disabled, true);
  recheck.listeners.click({ isTrusted: true });
});

async function openActivityCard(f, index = 0) {
  await flush();
  const card = sessionCards(f.mount)[index];
  assert.ok(card, "the session card renders");
  card.open = true;
  card.fire("toggle");
  await flush(40);
  return card;
}

const cardDraft = (card) => find(card, (node) => node.tagName === "textarea");
const cardSend = (card) => find(card, (node) => node.tagName === "button" &&
  ["Send follow-up to this child", "Queue follow-up"].includes(node.textContent));
const cardAck = (card) => find(card, (node) => node.tagName === "input" &&
  node.type === "checkbox");

async function sendActivityFollowUp(f, card, text) {
  const draft = cardDraft(card);
  assert.ok(draft, "the card exposes its follow-up draft");
  draft.value = text;
  draft.fire("input");
  await flush(10);
  const send = cardSend(card);
  assert.ok(send, "the card exposes its follow-up control");
  assert.equal(send.disabled, false, "the follow-up is enabled");
  send.fire("click");
  await flush(20);
  return send;
}

test("an idle activity-panel follow-up uses the host-derived route", async (t) => {
  const f = fixture({ childCount: 1, sendGrantedFollowUp: async (payload) => ({
    childId: payload.childId, delivery: "response-observed" }) });
  const card = await openActivityCard(f);
  await sendActivityFollowUp(f, card, "prepared idle follow-up");
  assert.equal(f.bridge.followUps.length, 1);
  assert.deepEqual(withoutIdempotencyKey(f.bridge.followUps[0]),
    { conversationId: TASK, childId: "child-01", message: "prepared idle follow-up" });
  assert.equal(f.bridge.sends.length, 0, "the explicit send is not used for an idle follow-up");
});

test("deliberate activity follow-ups mint distinct idempotency keys", async (t) => {
  const f = fixture({ childCount: 1, sendGrantedFollowUp: async (payload) => ({
    childId: payload.childId, delivery: "response-observed" }) });
  const card = await openActivityCard(f);
  await sendActivityFollowUp(f, card, "first idle follow-up");
  await flush(20);
  await sendActivityFollowUp(f, card, "second idle follow-up");
  await flush(20);
  assert.equal(f.bridge.followUps.length, 2, "both deliberate follow-ups dispatched");
  assert.match(f.bridge.followUps[0].idempotencyKey, /^acp-c-/);
  assert.match(f.bridge.followUps[1].idempotencyKey, /^acp-c-/);
  assert.notEqual(f.bridge.followUps[1].idempotencyKey, f.bridge.followUps[0].idempotencyKey,
    "a second deliberate follow-up is a new owner action");
});

test("a working activity-panel follow-up keeps queue and steering distinct", async () => {
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, activityState: "working" }),
    detailData: (detail) => ({ ...detail, activityState: "working",
      turnControls: { steer: true, interrupt: true, messageId: "active-prompt" } }),
    sendResult: (payload) => ({ childId: payload.childId, delivery: "queued", queued: true }),
    sendGrantedFollowUp: async (payload) => ({ childId: payload.childId,
      steered: true, delivery: "delivered" }) });
  f.bridge.agents[0].capabilities.queueing = true;
  const card = await openActivityCard(f);
  await sendActivityFollowUp(f, card, "queue this");
  assert.equal(f.bridge.sends[0].mode, "queue");
  assert.equal(f.bridge.followUps.length, 0);
  const draft = cardDraft(card);
  draft.value = "steer this";
  draft.fire("input");
  const steer = find(card, (node) => node.getAttribute("data-acp-action-steer") !== null);
  assert.equal(steer.disabled, false);
  steer.fire("click");
  await flush(30);
  assert.equal(f.bridge.followUps[0]?.steerTurnMessageId, "active-prompt");
  const status = find(card, (node) => node.getAttribute("data-acp-send-status") !== null);
  assert.match(status.textContent, /Provider accepted/);
});

test("activity-panel interrupt keeps the draft when ACP is toggled off", async () => {
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, activityState: "working" }),
    detailData: (detail) => ({ ...detail, activityState: "working" }) });
  const list = f.bridge.list, read = f.bridge.read;
  f.bridge.list = async function (payload) {
    return { ...await list.call(this, payload), storedOnly: !f.bridge.acpEnabled };
  };
  f.bridge.read = async function (payload) {
    return { ...await read.call(this, payload), storedOnly: !f.bridge.acpEnabled,
      liveInterruptControl: { interrupt: true, interrupting: false, messageId: "active-prompt" } };
  };
  let request;
  let finish;
  f.bridge.interruptTurn = payload => {
    request = payload;
    return new Promise(resolve => { finish = resolve; });
  };
  const card = await openActivityCard(f);
  const draft = cardDraft(card);
  draft.value = "keep this draft";
  switchAcp(f, false); await flush(40);
  // A saved copy cannot vouch for an open session, so it needs explicit
  // closed visibility. The card comes back with its draft and a fresh read.
  assert.equal(sessionCards(f.mount).length, 0, "a saved session leaves the open scope");
  find(f.mount, (n) => n.tagName === "button" && /^Show closed \/ unavailable/.test(n.textContent)).fire("click");
  await flush(40);
  assert.ok(sessionCards(f.mount)[0] === card, "the same card returns");
  const button = find(card, node => node.getAttribute("data-acp-action-interrupt") !== null);
  assert.equal(button.disabled, false);
  assert.equal(draft.disabled, true);
  button.fire("click");
  assert.equal(button.disabled, true);
  assert.equal(request.messageId, "active-prompt");
  finish({ childId: request.childId, interrupted: true, sessionRetained: true });
  await flush(25);
  assert.equal(draft.value, "keep this draft");
  switchAcp(f, true); await flush(40);
  assert.ok(sessionCards(f.mount)[0] === card);
  assert.equal(cardDraft(card).value, "keep this draft", "the draft survives ACP coming back on");
});

test("a working activity-panel follow-up keeps the explicit queue path", async (t) => {
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, activityState: "working" }),
    sendResult: (payload) => ({ childId: payload.childId, delivery: "queued",
      queued: true, accepted: true }),
    sendGrantedFollowUp: async (payload) => ({ childId: payload.childId,
      delivery: "response-observed" }) });
  f.bridge.agents[0].capabilities.queueing = true;
  const card = await openActivityCard(f);
  await sendActivityFollowUp(f, card, "queue this message");
  assert.equal(f.bridge.followUps.length, 0, "a working session keeps the explicit path");
  assert.equal(f.bridge.sends.length, 1);
  assert.equal(f.bridge.sends[0].queue, true);
  assert.equal(f.bridge.sends[0].mode, "queue");
});

test("an idle current-checkout follow-up forwards the owner's confirmation", async (t) => {
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "current-branch" }),
    detailData: (detail) => ({ ...detail, targetMode: "current-branch" }),
    sendGrantedFollowUp: async (payload) => ({ childId: payload.childId,
      delivery: "response-observed" }) });
  const card = await openActivityCard(f);
  const ack = cardAck(card);
  assert.ok(ack, "the current-checkout card exposes the confirmation");
  ack.checked = true;
  ack.fire("change");
  await flush(10);
  await sendActivityFollowUp(f, card, "continue in the current checkout");
  assert.equal(f.bridge.followUps.length, 1);
  assert.equal(f.bridge.followUps[0].acknowledgedDirectBranch, true);
  assert.equal(f.bridge.sends.length, 0);
});

test("an idle current-checkout follow-up without confirmation stays blocked", async (t) => {
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "current-branch" }),
    detailData: (detail) => ({ ...detail, targetMode: "current-branch" }),
    sendGrantedFollowUp: async (payload) => ({ childId: payload.childId,
      delivery: "response-observed" }) });
  const card = await openActivityCard(f);
  const draft = cardDraft(card);
  draft.value = "continue in the current checkout";
  draft.fire("input");
  await flush(10);
  assert.equal(cardSend(card).disabled, true, "the unconfirmed checkout follow-up is blocked");
  assert.equal(f.bridge.followUps.length, 0);
});

// --- Activity-panel current-checkout confirmation -------------------------
//
// The card can skip the explicit current-checkout confirmation only when the
// host reports an active grant that records this exact tuple. Unknown,
// revoked or stale grants keep the explicit confirmation, and a stale
// one-click send is answered by the host with direct_branch_ack_required.

const currentCheckoutGrant = { kind: "mcode", modelId: "minimax-code",
  effortId: "high", targetMode: "current-branch" };

function currentCheckoutFixture(options = {}) {
  return fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "current-branch" }),
    detailData: (detail) => ({ ...detail, targetMode: "current-branch" }),
    sendGrantedFollowUp: async (payload) => ({ childId: payload.childId,
      delivery: "response-observed" }),
    ...options });
}

function grantStatus(state, agents) {
  return { threadId: TASK, turnId: TURN, state,
    observedAt: new Date().toISOString(), agents, diagnostics: [] };
}

async function draftActivityFollowUp(card, text) {
  const draft = cardDraft(card);
  assert.ok(draft, "the card exposes its follow-up draft");
  draft.value = text;
  draft.fire("input");
  await flush(20);
}

test("a grant for a different checkout does not confirm the saved current checkout", async (t) => {
  const f = currentCheckoutFixture({
    childData: (_index, record) => ({ ...record, targetMode: "current-branch",
      target: "/repo/saved-checkout" }),
    detailData: (detail) => ({ ...detail, targetMode: "current-branch",
      target: "/repo/saved-checkout" }),
    getGrantStatus: () => grantStatus("active",
      [{ ...currentCheckoutGrant, projectRoot: "/repo/other-checkout" }]),
  });
  const card = await openActivityCard(f);
  await draftActivityFollowUp(card, "continue in the saved checkout");
  assert.equal(cardSend(card).disabled, true,
    "a grant for a different checkout does not replace the explicit confirmation");
  const reason = find(card, (node) => node.getAttribute?.("data-acp-send-reason") != null);
  assert.match(reason.textContent, /Confirm current-branch writing before sending/);
});

test("an activity-panel current-checkout follow-up is one click when the grant confirms it", async (t) => {
  const f = currentCheckoutFixture({ getGrantStatus: () =>
    grantStatus("active", [currentCheckoutGrant]) });
  const card = await openActivityCard(f);
  await draftActivityFollowUp(card, "continue in the current checkout");
  const send = cardSend(card);
  assert.equal(send.disabled, false,
    "the current grant's recorded selection replaces another confirmation");
  send.fire("click");
  await flush(20);
  assert.equal(f.bridge.followUps.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(
    f.bridge.followUps[0], "acknowledgedDirectBranch"), false,
    "the host derives the confirmation from the current grant");
});

test("an activity-panel current-checkout follow-up keeps the explicit confirmation without a confirming grant", async (t) => {
  const f = currentCheckoutFixture({ getGrantStatus: () => grantStatus("none", []) });
  const card = await openActivityCard(f);
  await draftActivityFollowUp(card, "continue in the current checkout");
  assert.equal(cardSend(card).disabled, true,
    "a missing current grant keeps the explicit confirmation");
  const reason = find(card, (node) => node.getAttribute?.("data-acp-send-reason") != null);
  assert.match(reason.textContent, /Confirm current-branch writing before sending/);
  const ack = cardAck(card);
  ack.checked = true;
  ack.fire("change");
  await flush(10);
  assert.equal(cardSend(card).disabled, false);
  cardSend(card).fire("click");
  await flush(20);
  assert.equal(f.bridge.followUps.length, 1);
  assert.equal(f.bridge.followUps[0].acknowledgedDirectBranch, true);
});

test("an activity-panel current-checkout session saved at medium is confirmed by high with optional medium", async (t) => {
  const f = currentCheckoutFixture({
    childData: (_index, record) => ({ ...record, effortId: "medium", targetMode: "current-branch",
      target: "/repo/saved-checkout" }),
    detailData: (detail) => ({ ...detail, effortId: "medium", targetMode: "current-branch",
      target: "/repo/saved-checkout" }),
    getGrantStatus: () => grantStatus("active", [{
      ...currentCheckoutGrant, effortId: "high", allowedReasoningEfforts: ["high", "medium"],
      projectRoot: "/repo/saved-checkout",
    }]),
  });
  const card = await openActivityCard(f);
  await draftActivityFollowUp(card, "continue medium in current checkout");
  assert.equal(cardSend(card).disabled, false,
    "a current-checkout grant whose optional reasoning efforts include the saved effort confirms it");
});

test("an activity-panel current-checkout session saved at medium is not confirmed without optional medium or matching target/checkout", async (t) => {
  for (const grant of [
    { ...currentCheckoutGrant, effortId: "high", allowedReasoningEfforts: ["high"],
      projectRoot: "/repo/saved-checkout" },
    { ...currentCheckoutGrant, effortId: "high", allowedReasoningEfforts: ["high", "medium"],
      targetMode: "isolated-worktree", projectRoot: "/repo/saved-checkout" },
    { ...currentCheckoutGrant, effortId: "high", allowedReasoningEfforts: ["high", "medium"],
      projectRoot: "/repo/other-checkout" },
  ]) {
    const f = currentCheckoutFixture({
      childData: (_index, record) => ({ ...record, effortId: "medium", targetMode: "current-branch",
        target: "/repo/saved-checkout" }),
      detailData: (detail) => ({ ...detail, effortId: "medium", targetMode: "current-branch",
        target: "/repo/saved-checkout" }),
      getGrantStatus: () => grantStatus("active", [grant]),
    });
    const card = await openActivityCard(f);
    await draftActivityFollowUp(card, "continue medium in current checkout");
    assert.equal(cardSend(card).disabled, true,
      "missing optional effort, different targetMode, or different checkout must keep confirmation required");
  }
});

test("a stale grant confirmation is refused by the host and the card asks for the explicit confirmation", async (t) => {
  let grant = grantStatus("active", [currentCheckoutGrant]);
  const f = currentCheckoutFixture({
    getGrantStatus: () => grant,
    sendGrantedFollowUp: async () => ({ error: "continuing this current-checkout session needs an explicit direct-branch confirmation",
      code: "direct_branch_ack_required", delivery: "not-dispatched" }),
  });
  const card = await openActivityCard(f);
  await draftActivityFollowUp(card, "continue on the stale grant");
  assert.equal(cardSend(card).disabled, false, "the stale read initially looks confirmable");
  grant = grantStatus("none", []);
  cardSend(card).fire("click");
  await flush(30);
  const status = findAll(card, (node) => node.getAttribute?.("data-acp-send-state") != null)
    .find((node) => node.textContent.length > 0);
  assert.ok(status, "the card reports the stale-grant refusal");
  assert.match(status.textContent, /Confirm current-branch writing before sending/,
    "the stale grant is not treated as a confirmation");
  assert.equal(status.getAttribute("data-acp-send-state"), "uncertain",
    "a confirmation requirement uses the attention tone, not the failed tone");
  assert.equal(cardSend(card).disabled, true, "the card now requires the explicit confirmation");
  assert.equal(f.bridge.followUps.length, 1);
});

test("an idle-looking activity-panel follow-up that the host queues reports the queued receipt", async (t) => {
  // The card snapshot can look idle while the host already has a prompt in
  // flight. The derived route still goes through the host queue admission and
  // returns a queued receipt (the host-level busy case is covered by
  // host-granted-followup.test.mjs).
  const f = fixture({ childCount: 1, sendGrantedFollowUp: async (payload) => ({
    childId: payload.childId, delivery: "queued", queued: true, accepted: true }) });
  const card = await openActivityCard(f);
  await sendActivityFollowUp(f, card, "queue despite an idle card");
  assert.equal(f.bridge.followUps.length, 1);
  const status = find(card, (node) => node.getAttribute?.("data-acp-send-state") === "queued");
  assert.ok(status, "the queued receipt is displayed as queued");
  assert.match(status.textContent, /Follow-up queued/);
});

test("the follow-up banner shows the newest outcome when its timestamp is missing", async (t) => {
  const sharedFollowUps = { items: [
    { messageId: "m-old", state: "failed", reason: "older recorded failure",
      createdAt: "2026-01-01T00:00:00.000Z" },
    { messageId: "m-new", state: "failed", reason: "newest outcome" },
  ] };
  const f = fixture({ childCount: 1,
    detailData: (detail) => ({ ...detail, targetMode: "read-only",
      binding: { sessionId: detail.childId }, followUps: sharedFollowUps }),
    sendGrantedFollowUp: async (payload) => ({ childId: payload.childId,
      messageId: "m-old", delivery: "response-observed" }) });
  const card = await openActivityCard(f);
  await sendActivityFollowUp(f, card, "track the older receipt");
  await flush(30);
  const status = findAll(card, (node) => node.getAttribute?.("data-acp-send-state") != null)
    .find((node) => node.textContent.length > 0);
  assert.ok(status, "the card shows a follow-up outcome");
  assert.match(status.textContent, /newest outcome/,
    "the newest record wins even when its timestamp is unparseable");
  assert.doesNotMatch(status.textContent, /older recorded failure/,
    "an older parseable record does not mask the newest one");
});

test("a follow-up summary change refreshes the outcome banner", async (t) => {
  const sharedFollowUps = { items: [] };
  const summary = { schema: 1, state: "queued", queueLength: 1, draining: false, recent: 1 };
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "read-only",
      followUps: summary }),
    detailData: (detail) => ({ ...detail, targetMode: "read-only",
      binding: { sessionId: detail.childId }, followUps: sharedFollowUps }) });
  const card = await openActivityCard(f);
  await flush(30);
  const readsBefore = f.bridge.reads;
  // A queued follow-up settles while the card is open. The list summary
  // changes but carries no per-item state, so the banner needs an exact read.
  sharedFollowUps.items.push({ messageId: "m-settled", state: "failed",
    reason: "settled after poll" });
  summary.recent = 2; summary.queueLength = 0; summary.state = "idle";
  for (let i = 0; i < 4; i++) f.fireTimer();
  await flush(80);
  assert.ok(f.bridge.reads > readsBefore,
    "the changed follow-up summary forces an exact re-read");
  const status = findAll(card, (node) => node.getAttribute?.("data-acp-send-state") != null)
    .find((node) => node.textContent.length > 0);
  assert.ok(status, "the banner still renders");
  assert.match(status.textContent, /settled after poll/,
    "the banner reflects the settled follow-up");
});

test("a grant-confirmed working current-checkout follow-up sends without the checkbox", async (t) => {
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "current-branch",
      activityState: "working" }),
    detailData: (detail) => ({ ...detail, targetMode: "current-branch" }),
    getGrantStatus: () => grantStatus("active", [currentCheckoutGrant]),
    sendResult: (payload) => ({ childId: payload.childId, delivery: "response-observed" }) });
  f.bridge.agents[0].capabilities.queue = true;
  const card = await openActivityCard(f);
  await draftActivityFollowUp(card, "follow up without the checkbox");
  const send = cardSend(card);
  assert.equal(send.disabled, false,
    "the current grant's confirmation enables the working follow-up");
  send.fire("click");
  await flush(20);
  assert.equal(f.bridge.sends.length, 1);
  assert.equal(f.bridge.sends[0].queue, true, "the working path queues the follow-up");
  assert.equal(f.bridge.sends[0].acknowledgedDirectBranch, false,
    "the renderer does not claim the confirmation; the host derives it");
});

test("a stale working current-checkout confirmation is refused and the card asks for the checkbox", async (t) => {
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "current-branch",
      activityState: "working" }),
    detailData: (detail) => ({ ...detail, targetMode: "current-branch" }),
    getGrantStatus: () => grantStatus("active", [currentCheckoutGrant]),
    sendResult: () => ({ error: "continuing this current-checkout session needs an explicit direct-branch confirmation",
      code: "direct_branch_ack_required", delivery: "not-dispatched" }) });
  f.bridge.agents[0].capabilities.queue = true;
  const card = await openActivityCard(f);
  await draftActivityFollowUp(card, "follow up on a stale grant");
  assert.equal(cardSend(card).disabled, false, "the stale read initially looks confirmable");
  f.bridge.getGrantStatus = async () => grantStatus("none", []);
  cardSend(card).fire("click");
  await flush(30);
  const status = findAll(card, (node) => node.getAttribute?.("data-acp-send-state") != null)
    .find((node) => node.textContent.length > 0);
  assert.ok(status, "the card reports the stale-grant refusal");
  assert.match(status.textContent, /Confirm current-branch writing before sending/,
    "the stale renderer snapshot is not treated as authority");
  assert.equal(cardSend(card).disabled, true, "the card now requires the explicit confirmation");
});

test("the direct panel prepares readiness for the selected grant and exposes it to start, send and resume without gating one-click action", async (t) => {
  const readinessMock = async (query) => {
    if (query.workflow === "start") {
      return {
        level: "HIGH",
        workflow: "start",
        reasons: ["Turn grant active and tuple granted", "Adapter available and verified"],
        providerAcceptance: "unconfirmed",
        restorationGuaranteed: false,
      };
    }
    if (query.workflow === "send") {
      return {
        level: query.childId ? "HIGH" : "LOW",
        workflow: "send",
        reasons: query.childId ? ["Active child session verified on host"] : ["Send requires an active session or child ID"],
        providerAcceptance: "unconfirmed",
        restorationGuaranteed: false,
      };
    }
    if (query.workflow === "resume") {
      return {
        level: query.childId ? "HIGH" : "LOW",
        workflow: "resume",
        reasons: query.childId ? ["Prior child closed and eligible"] : ["Resume requires a prior child ID or session"],
        providerAcceptance: "unconfirmed",
        restorationGuaranteed: false,
      };
    }
    return { level: "MEDIUM", reasons: ["Unknown workflow"] };
  };

  const f = directPanelFixture({
    children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant],
    inspectWorkflowReadiness: readinessMock,
    startGrantedChild: async () => ({
      childId: "ct_granted",
      delivery: "response-observed",
      grantedStart: panelGrant,
    }),
  });
  t.after(() => f.factory.closePanel());

  const panelRes = f.open();
  assert.equal(panelRes.opened, true, "the direct panel opens");
  await flush();

  // Readiness queries prepared in background for selected grant across workflows
  const readinessCalls = f.calls.inspectWorkflowReadiness;
  assert.ok(readinessCalls.length >= 3, "prepared readiness queries across start, send and resume workflows");
  const startQuery = readinessCalls.find((c) => c.workflow === "start");
  assert.ok(startQuery, "start workflow readiness was queried");
  assert.equal(startQuery.conversationId, TASK);
  assert.equal(startQuery.agentKind, "mcode");

  // Prepared readiness is immediately available on panel and factory
  const startReadiness = panelRes.getWorkflowReadiness("start");
  assert.ok(startReadiness, "start readiness is available to workflow");
  assert.equal(startReadiness.level, "HIGH");
  assert.equal(startReadiness.providerAcceptance, "unconfirmed");
  assert.equal(startReadiness.restorationGuaranteed, false);
  assert.equal(f.factory.getWorkflowReadiness("start")?.level, "HIGH");

  // Verified host confidence is reflected on dialog
  const dlg = find(f.body, (n) => n.tagName === "dialog");
  assert.equal(dlg?.getAttribute("data-acp-readiness"), "HIGH");

  // One-click action is NOT delayed or gated: immediately enabled and dispatches
  const message = panelMessage(f);
  message.value = "prepared work";
  message.fire("input");
  await flush();

  // Once message is provided, sendReason reflects host readiness
  const sendReason = find(f.body, (n) => n.tagName === "p" && n.getAttribute("data-acp-readiness") != null);
  assert.ok(sendReason, "sendReason reflects readiness attribute");
  assert.match(sendReason.textContent, /host readiness: HIGH/);

  const submit = panelSubmit(f);
  assert.equal(submit.disabled, false, "submit is not gated by readiness");
  submit.fire("click");
  await flush();

  assert.equal(f.calls.startGrantedChild.length, 1, "startGrantedChild dispatched immediately");
  assert.equal(f.calls.send.length, 0);
});

test("the direct panel preserves truthful host confidence when readiness reports unverified or blocked without disabling submit", async (t) => {
  const f = directPanelFixture({
    children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant],
    inspectWorkflowReadiness: async () => ({
      level: "LOW",
      workflow: "start",
      reasons: ["Checkout lock is held by another active writer"],
      providerAcceptance: "unconfirmed",
      restorationGuaranteed: false,
    }),
    startGrantedChild: async () => ({
      childId: "ct_granted",
      delivery: "response-observed",
      grantedStart: panelGrant,
    }),
  });
  t.after(() => f.factory.closePanel());

  const panelRes = f.open();
  await flush();

  // Host readiness is truthful LOW, not elevated to HIGH
  const startReadiness = panelRes.getWorkflowReadiness("start");
  assert.equal(startReadiness?.level, "LOW");
  assert.deepEqual(startReadiness?.reasons, ["Checkout lock is held by another active writer"]);

  // Submit button remains one-click and is NOT gated or disabled
  const message = panelMessage(f);
  message.value = "prepared work";
  message.fire("input");
  await flush();

  const submit = panelSubmit(f);
  assert.equal(submit.disabled, false, "readiness does not add a dispatch gate");
  submit.fire("click");
  await flush();
  assert.equal(f.calls.startGrantedChild.length, 1, "one-click action dispatched without delay");
});

test("session cards prepare resume readiness and make it available to the resume workflow without delaying one-click resume", async (t) => {
  const readinessCalls = [];
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, childId: "ct_closed", targetMode: "read-only", status: "failed", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, childId: "ct_closed", targetMode: "read-only", status: "failed", binding: { sessionId: "ct_closed" } }),
  });
  f.bridge.inspectWorkflowReadiness = async (payload) => {
    readinessCalls.push(payload);
    return {
      level: "HIGH",
      workflow: payload.workflow,
      reasons: ["Prior child closed and eligible"],
      providerAcceptance: "unconfirmed",
      restorationGuaranteed: false,
    };
  };

  const card = await revealClosedSession(f);
  const resume = find(card, (node) => node.getAttribute?.("data-acp-action-resume") != null);
  assert.ok(resume, "resume button found");
  await flush(20);

  const resumeQuery = readinessCalls.find((c) => c.workflow === "resume");
  assert.ok(resumeQuery, "resume readiness queried in background");
  assert.equal(resume.getAttribute("data-acp-readiness"), "HIGH");
  assert.equal(resume.disabled, false, "resume is not gated");

  const sent = [];
  f.bridge.send = async (payload) => {
    sent.push(payload);
    return { childId: payload.resumeChildId, resumed: true, status: "running" };
  };

  resume.fire("click");
  await flush(10);
  assert.equal(sent.length, 1, "resume dispatched immediately");
  assert.equal(sent[0].resumeChildId, "ct_closed");
});

test("a missing worktree can use the existing Resume action only after the host approves reconstruction", async () => {
  for (const allowed of [true, false]) {
    const worktree = { path: "/fixture/missing", lifecycleState: "invalid" };
    const f = fixture({ childCount: 1,
      childData: (_, record) => ({ ...record, childId: "missing-fixture", status: "failed", targetMode: "isolated-worktree", worktree }),
      detailData: detail => ({ ...detail, childId: "missing-fixture", status: "failed", targetMode: "isolated-worktree", worktree,
        binding: { sessionId: "fixture-provider-session" }, worktreeVerification: "unavailable",
        workspaceReconstructionAvailable: true, recoveryDecision: { schema: 1, actions: { resume: { allowed } } } }),
    });
    const card = await revealClosedSession(f);
    const resume = find(card, node => node.getAttribute?.("data-acp-action-resume") != null);
    assert.equal(Boolean(resume && !resume.disabled), allowed);
  }
});

test("the direct panel clears readiness and re-queries when target mode changes", async (t) => {
  const readinessCalls = [];
  const readinessMock = async (query) => {
    readinessCalls.push(query);
    if (query.workflow === "start") {
      return {
        level: query.targetMode === "isolated-worktree" ? "HIGH" : "LOW",
        workflow: "start",
        reasons: [query.targetMode === "isolated-worktree" ? "Ready" : "Target changed"],
        providerAcceptance: "unconfirmed",
        restorationGuaranteed: false,
      };
    }
    return { level: "MEDIUM", reasons: ["Other"] };
  };

  const agentWithTargets = {
    ...panelAgent,
    capabilities: { readOnly: true, isolatedWorktree: true, currentBranch: true },
  };
  const f = directPanelFixture({
    children: [], details: {}, agents: [agentWithTargets],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [],
    inspectWorkflowReadiness: readinessMock,
  });
  t.after(() => f.factory.closePanel());

  f.open();
  await flush();

  const dlg = find(f.body, (n) => n.tagName === "dialog");
  const readOnlyRadio = find(f.body, (n) => n.tagName === "input" && n.getAttribute("value") === "read-only");
  const isoRadio = find(f.body, (n) => n.tagName === "input" && n.getAttribute("value") === "isolated-worktree");
  assert.ok(readOnlyRadio, "read-only radio found");
  assert.ok(isoRadio, "isolated-worktree radio found");

  // Initial target: switch to isolated-worktree to establish verified HIGH readiness
  readOnlyRadio.checked = false;
  isoRadio.checked = true;
  isoRadio.fire("change");
  await flush();

  assert.equal(dlg?.getAttribute("data-acp-readiness"), "HIGH");

  // Switch target to read-only
  isoRadio.checked = false;
  readOnlyRadio.checked = true;
  readOnlyRadio.fire("change");

  // Synchronously on change, stale confidence attribute must be cleared immediately
  assert.equal(dlg?.getAttribute("data-acp-readiness"), null, "stale confidence cleared immediately");

  await flush();
  // New readiness response reflects updated target mode
  assert.equal(dlg?.getAttribute("data-acp-readiness"), "LOW", "confidence updated for read-only");
  const lastStartCall = readinessCalls.filter((c) => c.workflow === "start").pop();
  assert.equal(lastStartCall?.targetMode, "read-only");
});

test("the direct panel discards a readiness verdict evaluated for a different selection", async (t) => {
  const f = directPanelFixture({
    children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant],
    inspectWorkflowReadiness: async (payload) => ({
      level: "HIGH", workflow: payload.workflow, reasons: ["Host ready"],
      evaluatedSelection: { agentKind: "mcode", modelId: "different-model",
        effortId: "high", targetMode: "read-only" },
    }),
  });
  t.after(() => f.factory.closePanel());
  assert.equal(f.open().opened, true);
  await flush();
  const dlg = find(f.body, (n) => n.tagName === "dialog");
  assert.equal(dlg?.getAttribute("data-acp-readiness"), null,
    "a verdict evaluated for another selection is never displayed");
});

test("the direct panel discards stale in-flight readiness responses after target selection changes", async (t) => {
  let resolveSlow;
  const slowPromise = new Promise((resolve) => { resolveSlow = resolve; });

  const readinessMock = async (query) => {
    if (query.workflow === "start") {
      if (query.targetMode === "current-branch") {
        return slowPromise;
      }
      if (query.targetMode === "read-only") {
        return {
          level: "LOW",
          workflow: "start",
          reasons: ["Target is read-only"],
          providerAcceptance: "unconfirmed",
          restorationGuaranteed: false,
        };
      }
      return {
        level: "HIGH",
        workflow: "start",
        reasons: ["Isolated worktree ready"],
        providerAcceptance: "unconfirmed",
        restorationGuaranteed: false,
      };
    }
    return { level: "MEDIUM", reasons: ["Other"] };
  };

  const agentWithTargets = {
    ...panelAgent,
    capabilities: { readOnly: true, isolatedWorktree: true, currentBranch: true },
  };
  const f = directPanelFixture({
    children: [], details: {}, agents: [agentWithTargets],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [],
    inspectWorkflowReadiness: readinessMock,
  });
  t.after(() => f.factory.closePanel());

  f.open();
  await flush(20);

  const dlg = find(f.body, (n) => n.tagName === "dialog");
  const readOnlyRadio = find(f.body, (n) => n.tagName === "input" && n.getAttribute("value") === "read-only");
  const isoRadio = find(f.body, (n) => n.tagName === "input" && n.getAttribute("value") === "isolated-worktree");
  const curRadio = find(f.body, (n) => n.tagName === "input" && n.getAttribute("value") === "current-branch");

  // Switch to isolated-worktree to establish HIGH readiness
  readOnlyRadio.checked = false;
  curRadio.checked = false;
  isoRadio.checked = true;
  isoRadio.fire("change");
  await flush(10);
  assert.equal(dlg?.getAttribute("data-acp-readiness"), "HIGH");

  // User switches to current-branch (which triggers slowPromise)
  isoRadio.checked = false;
  curRadio.checked = true;
  curRadio.fire("change");
  await flush(5);

  // Still in-flight; stale HIGH was cleared immediately on selection change
  assert.equal(dlg?.getAttribute("data-acp-readiness"), null);

  // User changes mind and switches to read-only before current-branch finishes
  curRadio.checked = false;
  readOnlyRadio.checked = true;
  readOnlyRadio.fire("change");
  await flush(10);

  // Fast read-only query resolved with LOW
  assert.equal(dlg?.getAttribute("data-acp-readiness"), "LOW");

  // Now slow current-branch query resolves with HIGH
  resolveSlow({
    level: "HIGH",
    workflow: "start",
    reasons: ["Current-branch ready"],
    providerAcceptance: "unconfirmed",
    restorationGuaranteed: false,
  });
  await flush(10);

  // Stale current-branch response must NOT overwrite newer read-only LOW confidence
  assert.equal(dlg?.getAttribute("data-acp-readiness"), "LOW", "stale in-flight result did not overwrite selection state");
});

test("the direct panel clears the cached key on query rejection to allow retry", async (t) => {
  let shouldFail = true;
  let attempts = 0;

  const readinessMock = async (query) => {
    attempts++;
    if (shouldFail) {
      throw new Error("Temporary network failure");
    }
    return {
      level: "HIGH",
      workflow: query.workflow,
      reasons: ["Host ready on retry"],
      providerAcceptance: "unconfirmed",
      restorationGuaranteed: false,
    };
  };

  const f = directPanelFixture({
    children: [], details: {}, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant],
    inspectWorkflowReadiness: readinessMock,
  });
  t.after(() => f.factory.closePanel());

  f.open();
  await flush();

  const dlg = find(f.body, (n) => n.tagName === "dialog");
  assert.equal(dlg?.getAttribute("data-acp-readiness"), null, "rejected query sets no readiness");
  assert.ok(attempts >= 1, "initial attempt ran");

  // Fix the mock to succeed on retry
  shouldFail = false;
  const initialAttempts = attempts;

  // Trigger refresh by inputting message
  const message = panelMessage(f);
  message.value = "retry prompt";
  message.fire("input");
  await flush();

  assert.ok(attempts > initialAttempts, "query was re-attempted rather than remaining skipped by cached key");
  assert.equal(dlg?.getAttribute("data-acp-readiness"), "HIGH", "confidence populated on retry");
});

test("session cards re-query readiness when the host observation revision changes", async () => {
  let queryCount = 0;
  const readinessMock = async (payload) => {
    queryCount++;
    return { level: "HIGH", workflow: payload.workflow, reasons: ["Host ready"],
      observationRevision: "a".repeat(64) };
  };
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "read-only",
      status: "failed", modelId: "minimax-code", effortId: "high",
      observationRevision: "a".repeat(64) }),
    detailData: (detail) => ({ ...detail, childId: "child-01",
      targetMode: "read-only", binding: { sessionId: "session-child-01" } }) });
  f.bridge.inspectWorkflowReadiness = readinessMock;
  await revealClosedSession(f);
  await flush(20);
  const initialQueries = queryCount;
  assert.ok(initialQueries > 0, "initial readiness was queried");

  // The next list poll reports a changed host observation fingerprint for the
  // same selection and status; the cached verdict must be re-queried.
  f.children[0].observationRevision = "b".repeat(64);
  const refresh = find(f.mount, (node) => node.tagName === "button" &&
    node.getAttribute("aria-label") === "Refresh ACP activity");
  refresh.fire("click");
  await flush(40);
  assert.ok(queryCount > initialQueries,
    "a changed observation revision invalidates the readiness cache");
});

test("session cards clear readiness and re-query when session state or grant changes", async () => {
  let queryCount = 0;
  let statusLevel = "HIGH";
  const readinessMock = async (payload) => {
    queryCount++;
    return {
      level: statusLevel,
      workflow: payload.workflow,
      reasons: ["Status level: " + statusLevel],
      providerAcceptance: "unconfirmed",
      restorationGuaranteed: false,
    };
  };

  const mutable = { status: "failed" };
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, childId: "ct_state_change", targetMode: "read-only", status: "failed", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, childId: "ct_state_change", targetMode: "read-only", binding: { sessionId: "ct_state_change" } }),
  });
  const origRead = f.bridge.read.bind(f.bridge);
  f.bridge.read = async (params) => {
    const res = await origRead(params);
    if (res && res.child) {
      Object.defineProperty(res.child, "status", {
        get() { return mutable.status; },
        enumerable: true,
        configurable: true,
      });
    }
    return res;
  };
  f.bridge.inspectWorkflowReadiness = readinessMock;

  const card = await revealClosedSession(f);
  const resume = find(card, (node) => node.getAttribute?.("data-acp-action-resume") != null);
  await flush(20);

  assert.equal(resume.getAttribute("data-acp-readiness"), "HIGH");
  const initialQueries = queryCount;

  // Change child session state to cancelled
  statusLevel = "LOW";
  mutable.status = "cancelled";

  // Trigger action refresh via draft input
  const draft = find(card, (n) => n.tagName === "textarea");
  assert.ok(draft, "draft input found");
  draft.fire("input");

  // Synchronously on state change, stale confidence attribute must be cleared immediately
  assert.equal(resume.getAttribute("data-acp-readiness"), null, "stale readiness cleared immediately");

  await flush(20);
  assert.ok(queryCount > initialQueries, "fresh readiness was queried for updated session state");
  assert.equal(resume.getAttribute("data-acp-readiness"), "LOW", "readiness reflects updated session state");
});

test("session cards discard stale in-flight readiness responses after session state changes", async () => {
  let resolveSlow;
  const slowPromise = new Promise((resolve) => { resolveSlow = resolve; });
  let slowTriggered = false;

  const readinessMock = async (payload) => {
    if (payload.workflow === "resume") {
      if (slowTriggered) {
        return slowPromise;
      }
      return {
        level: "HIGH",
        workflow: "resume",
        reasons: ["State is ready"],
        providerAcceptance: "unconfirmed",
        restorationGuaranteed: false,
      };
    }
    return { level: "MEDIUM", workflow: payload.workflow };
  };

  const mutableInflight = { status: "failed" };
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, childId: "ct_inflight", targetMode: "read-only", status: "failed", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, childId: "ct_inflight", targetMode: "read-only", binding: { sessionId: "ct_inflight" } }),
  });
  const origReadInflight = f.bridge.read.bind(f.bridge);
  f.bridge.read = async (params) => {
    const res = await origReadInflight(params);
    if (res && res.child) {
      Object.defineProperty(res.child, "status", {
        get() { return mutableInflight.status; },
        enumerable: true,
        configurable: true,
      });
    }
    return res;
  };
  f.bridge.inspectWorkflowReadiness = readinessMock;

  const card = await revealClosedSession(f);
  const resume = find(card, (node) => node.getAttribute?.("data-acp-action-resume") != null);
  await flush(20);

  // Initial state settled on HIGH
  assert.equal(resume.getAttribute("data-acp-readiness"), "HIGH");

  // Arm slow query for next state change
  slowTriggered = true;
  mutableInflight.status = "running";

  const draft = find(card, (n) => n.tagName === "textarea");
  draft.fire("input");
  await flush(5);

  // In-flight query running; stale HIGH cleared immediately
  assert.equal(resume.getAttribute("data-acp-readiness"), null);

  // Fast query for cancelled state
  f.bridge.inspectWorkflowReadiness = async (payload) => ({
    level: "LOW",
    workflow: payload.workflow,
    reasons: ["Cancelled"],
    providerAcceptance: "unconfirmed",
    restorationGuaranteed: false,
  });

  mutableInflight.status = "cancelled";
  draft.fire("input");
  await flush(20);

  // Fast query resolved with LOW
  assert.equal(resume.getAttribute("data-acp-readiness"), "LOW");

  // Now earlier slow query resolves with HIGH
  resolveSlow({
    level: "HIGH",
    workflow: "resume",
    reasons: ["Old state ready"],
    providerAcceptance: "unconfirmed",
    restorationGuaranteed: false,
  });
  await flush(10);

  // Stale result must not overwrite newer LOW readiness
  assert.equal(resume.getAttribute("data-acp-readiness"), "LOW", "stale in-flight result did not overwrite session card state");
});

test("session cards clear cached key on query rejection to allow retry", async () => {
  let shouldFail = true;
  let attempts = 0;

  const readinessMock = async (payload) => {
    attempts++;
    if (shouldFail) {
      throw new Error("Query rejected");
    }
    return {
      level: "HIGH",
      workflow: payload.workflow,
      reasons: ["Host ready on card retry"],
      providerAcceptance: "unconfirmed",
      restorationGuaranteed: false,
    };
  };

  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, childId: "ct_retry", targetMode: "read-only", status: "failed", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, childId: "ct_retry", targetMode: "read-only", status: "failed", binding: { sessionId: "ct_retry" } }),
  });
  f.bridge.inspectWorkflowReadiness = readinessMock;

  const card = await revealClosedSession(f);
  const resume = find(card, (node) => node.getAttribute?.("data-acp-action-resume") != null);
  await flush(20);

  assert.equal(resume.getAttribute("data-acp-readiness"), null, "rejected query sets no readiness");
  assert.ok(attempts >= 1, "initial query was attempted");

  // Fix mock and trigger re-poll via draft input
  shouldFail = false;
  const initialAttempts = attempts;
  const draft = find(card, (n) => n.tagName === "textarea");
  draft.fire("input");
  await flush(20);

  assert.ok(attempts > initialAttempts, "query was re-attempted instead of remaining cached as failed");
  assert.equal(resume.getAttribute("data-acp-readiness"), "HIGH", "readiness populated on retry");
});

// Regression cases for readiness keys, uncertain sends, refusals, bound-child refresh, reopen readiness and shortcut-row status.
async function revealOpenSession(f) {
  await flush();
  const card = sessionCards(f.mount)[0];
  assert.ok(card, "the open session card is present");
  card.open = true; card.fire("toggle"); await flush(40);
  return card;
}

test("a reopenable child's linked-replacement button shows RESUME readiness, not SEND readiness", async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, targetMode: "read-only", status: "failed", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, targetMode: "read-only", status: "failed", binding: { sessionId: detail.childId } }),
  });
  f.bridge.inspectWorkflowReadiness = async ({ workflow }) => ({
    level: workflow === "resume" ? "HIGH" : "LOW", reasons: [workflow + " verdict"], blockers: [], workflow });
  const card = await revealClosedSession(f);
  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "Continue the task"; draft.fire("input"); await flush(10);
  const start = find(card, (node) => node.tagName === "button" && node.textContent === "Start linked replacement child");
  assert.ok(start, "the reopen button is offered");
  assert.equal(start.getAttribute("data-acp-readiness"), "HIGH", "the replacement reports RESUME readiness, not the SEND verdict");
});

test("an uncertain follow-up with no messageId keeps Send blocked, so a retry cannot deliver twice", async () => {
  const f = fixture({ childCount: 1, childData: (_, record) => ({ ...record, targetMode: "read-only", modelId: "minimax-code", effortId: "high" }) });
  const sent = [];
  f.bridge.send = async (payload) => { sent.push(payload); return { childId: payload.childId, uncertain: true, delivery: "uncertain" }; };
  const card = await revealOpenSession(f);
  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "Follow up once"; draft.fire("input"); await flush(5);
  const send = () => find(card, (node) => node.tagName === "button" && node.textContent === "Send follow-up to this child");
  assert.equal(send().disabled, false, "Send is available before the first attempt");
  send().fire("click"); await flush(20);
  assert.equal(sent.length, 1, "exactly one host request");
  assert.equal(send().disabled, true, "an uncertain delivery without a messageId blocks Send");
  send().fire("click"); await flush(5);
  assert.equal(sent.length, 1, "a second click does not re-deliver");
  assert.ok(find(card, (node) => node.getAttribute?.("data-acp-send-state") === "uncertain"), "the uncertain state is shown");
});

test("a plain follow-up refusal that names its child is shown as the refusal, not as an unconfirmed delivery", async (t) => {
  const summary = { childId: "ct_followed", parentTaskId: TASK, agentKind: "mcode", targetMode: "read-only", status: "running",
    label: "followed", originTurnId: TURN, turnIds: [TURN] };
  const detail = { childId: "ct_followed", parentTaskId: TASK, agentKind: "mcode", targetMode: "read-only", status: "running",
    label: "followed", modelId: "minimax-code", effortId: "high", catalogRevision: revision, runtimeRevision: revision,
    accessMode: "ordinary", messages: [], totalMessages: 0, historyTruncated: false, activity: [], binding: { sessionId: "ct_followed" } };
  const f = directPanelFixture({ children: [summary], details: { ct_followed: detail }, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant] });
  t.after(() => f.factory.closePanel());
  assert.equal(f.open().opened, true);
  await flush();
  // The sole running child is loaded, so the next send is a continuation of it.
  let sends = 0;
  // The real bridge names the child on a refusal (ownerSendOutcome), so the continuation refusal carries childId.
  f.bridge.send = async () => { sends += 1; return { error: "the current grant no longer covers this follow-up",
    childId: "ct_followed", messageId: null, code: "grant_withdrawn", delivery: "not-dispatched", uncertain: false }; };
  const message = panelMessage(f);
  message.value = "follow-up work"; message.fire("input"); await flush();
  panelSubmit(f).fire("click"); await flush();
  assert.equal(sends, 1, "exactly one host request for the continuation");
  const outcome = findAll(f.body, (node) => node.tagName === "p" && /grant no longer covers/.test(node.textContent ?? ""))[0];
  assert.ok(outcome, "the refusal is visible in the panel");
  assert.match(outcome.textContent, /\(grant_withdrawn\)/, "the stable code is kept");
  assert.equal(findAll(f.body, (node) => /delivery unconfirmed/.test(node.textContent ?? "")).length, 0,
    "a plain refusal is not reported as an unconfirmed delivery");
  assert.equal(panelSubmit(f).disabled, false, "Send stays available after a plain refusal");
  assert.equal(panelMessage(f).value, "follow-up work", "the draft is retained");
});

test("a bound child cancelled while the panel is open is re-read, and its readiness leaves HIGH", async (t) => {
  let level = "HIGH";
  const detail = { childId: "ct_bound", parentTaskId: TASK, agentKind: "mcode", targetMode: "read-only", status: "running",
    label: "bound", modelId: "minimax-code", effortId: "high", catalogRevision: revision, runtimeRevision: revision,
    accessMode: "ordinary", messages: [], totalMessages: 0, historyTruncated: false, activity: [], binding: { sessionId: "ct_bound" } };
  const summary = { childId: "ct_bound", parentTaskId: TASK, agentKind: "mcode", targetMode: "read-only", status: "running",
    label: "bound", originTurnId: TURN, turnIds: [TURN] };
  const f = directPanelFixture({ children: [summary], details: { ct_bound: detail }, agents: [panelAgent],
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [panelGrant],
    inspectWorkflowReadiness: async () => ({ level, reasons: [], blockers: [], verifiedPrerequisites: [] }) });
  t.after(() => f.factory.closePanel());
  assert.equal(f.open().opened, true);
  await flush();
  assert.equal(find(f.body, (n) => n.tagName === "dialog")?.getAttribute("data-acp-readiness"), "HIGH",
    "the bound running child is ready before the change");
  level = "LOW"; summary.status = "cancelled"; detail.status = "cancelled";
  find(f.body, (n) => n.tagName === "button" && n.textContent === "Refresh council").fire("click");
  await flush();
  assert.equal(find(f.body, (n) => n.tagName === "dialog")?.getAttribute("data-acp-readiness"), "LOW",
    "the cancelled child's readiness is re-read instead of staying HIGH");
});

test("a changed host-observed runtime revision re-validates the readiness verdict on the next refresh", async (t) => {
  const f = directPanelFixture({ children: [], details: {}, agents: [{ ...panelAgent }], selectedKinds: ["mcode"],
    selection: panelConfig, grantAgents: [panelGrant],
    inspectWorkflowReadiness: async () => ({ level: "HIGH", reasons: [], blockers: [], verifiedPrerequisites: [] }) });
  t.after(() => f.factory.closePanel());
  await openPanelWithMessage(f, "prepared work");
  await flush();
  const before = f.calls.inspectWorkflowReadiness.length;
  assert.ok(before > 0, "the panel reads readiness for the granted selection");
  f.bridge.agents[0].runtimeRevision = "b".repeat(64);
  const message = panelMessage(f);
  message.value = "prepared work, revised"; message.fire("input"); await flush();
  assert.ok(f.calls.inspectWorkflowReadiness.length > before,
    "a changed host-observed runtime revision is not served from the old verdict");
});

test("a closed child whose last turn failed is labelled as failed on the shortcut row, not as completed", async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, status: "succeeded", turnStatus: "failed", targetMode: "read-only" }) });
  await revealClosedSession(f);
  const shortcut = findAll(f.mount, (node) => node.getAttribute?.("data-acp-session-status") != null)
    .find((node) => /Closed · /.test(node.textContent ?? ""));
  assert.ok(shortcut, "the closed child has a shortcut-row status");
  assert.equal(shortcut.getAttribute("data-acp-session-status"), "failed", "a failed last turn is styled as failed");
  assert.match(shortcut.textContent, /Closed · failed turn/, "the shortcut row names the failed turn");
  assert.doesNotMatch(shortcut.textContent, /Closed · completed/, "a failed last turn is not shown as completed");
});

// --- P4-08 / P4-09: receipts and retained keys through the real renderer bridge ---
// The send mapping is the generated bridge's own: each test runs the bridge's
// sendGrantedFollowUp against a host stub, and the panel reads what that mapping
// returns. Other reads stay on the panel fixture.
function realSendBridge(post) {
  const source = rendererBridgeSource({ requestAsset: "request-fixture.js", requestExportName: "createHostRequest",
    requestModuleId: "request-fixture-module", requestChunkId: 0, requireName: "__fixtureRequire", initialEnabledForTests: true });
  const calls = [];
  const sandbox = {
    console: { warn() {}, error() {}, log() {} },
    document: { addEventListener() {}, dispatchEvent() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => ({ unref() {} }), clearInterval() {},
    Event: class { constructor(type) { this.type = type; } },
  };
  sandbox.__fixtureRequire = () => ({
    createHostRequest: (route, { params }) => { calls.push({ route, params }); return Promise.resolve(post(route, params)); },
  });
  sandbox.__fixtureRequire.e = () => Promise.resolve();
  vm.runInNewContext(source, sandbox);
  return { bridge: sandbox.__codexLinuxAcpTaskUiBridge, calls };
}
function grantedReceipt(childId, grantOverrides = {}) {
  return { childId, status: "running", delivery: "response-observed", messageId: "m-receipt",
    grantedFollowUp: { childId, agentKind: "mcode", modelId: "minimax-code", effortId: "high",
      targetMode: "read-only", accessMode: "ordinary", grantState: "active", ...grantOverrides } };
}
function receiptFixture(post) {
  const real = realSendBridge(post);
  const f = fixture({ childCount: 1, childData: (_, record) => ({ ...record, targetMode: "read-only", modelId: "minimax-code", effortId: "high" }) });
  // The bridge needs a parent conversation for every send; the fixture supplies the task identity.
  f.bridge.sendGrantedFollowUp = (payload) => real.bridge.sendGrantedFollowUp({ ...payload, conversationId: payload.conversationId ?? TASK });
  return { f, real, sends: () => real.calls.filter((call) => call.route === ROUTES.sendGrantedFollowUp) };
}
const followUpSend = (card) => find(card, (node) => node.tagName === "button" && node.textContent === "Send follow-up to this child");
const sendState = (card, state) => find(card, (node) => node.getAttribute?.("data-acp-send-state") === state);

test("a same-key replay through the real bridge is a confirmed receipt on the card", async () => {
  const { f, real, sends } = receiptFixture((route, params) => route === ROUTES.sendGrantedFollowUp
    ? { ok: true, deduplicated: true, json: grantedReceipt(params.childId) }
    : { ok: false, error: "the fixture host has no inventory" });
  const card = await revealOpenSession(f);
  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "Follow up once"; draft.fire("input"); await flush(5);
  followUpSend(card).fire("click"); await flush(20);
  assert.equal(sends().length, 1, "one host request reaches the bridge");
  assert.equal(sendState(card, "uncertain"), null, "a deduplicated replay is never uncertain");
  assert.equal(sendState(card, "failed"), null, "a deduplicated replay is not reported as a failure");
});

test("a partial-grant delivery through the real bridge is a confirmed receipt on the card", async () => {
  const { f, real, sends } = receiptFixture((route, params) => route === ROUTES.sendGrantedFollowUp
    ? { ok: true, json: grantedReceipt(params.childId, { grantState: "partial" }) }
    : { ok: false, error: "the fixture host has no inventory" });
  const card = await revealOpenSession(f);
  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "Follow up once"; draft.fire("input"); await flush(5);
  followUpSend(card).fire("click"); await flush(20);
  assert.equal(sends().length, 1, "one host request reaches the bridge");
  assert.equal(sendState(card, "uncertain"), null, "a partial-grant delivery is never uncertain");
  assert.equal(sendState(card, "failed"), null, "a partial-grant delivery is not reported as a failure");
});

test("a keyed transport failure stays held after a fresh read, so no resubmission reaches the host", async () => {
  let attempts = 0;
  const { f, real, sends } = receiptFixture((route, params) => {
    if (route !== ROUTES.sendGrantedFollowUp) return { ok: false, error: "the fixture host has no inventory" };
    attempts += 1;
    return attempts === 1 ? null : { ok: true, json: grantedReceipt(params.childId) };
  });
  const card = await revealOpenSession(f);
  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "Follow up once"; draft.fire("input"); await flush(5);
  followUpSend(card).fire("click"); await flush(20);
  assert.equal(sends().length, 1, "the first attempt reaches the bridge");
  assert.ok(sendState(card, "uncertain"), "a transport failure is uncertain");
  await flush(20);
  assert.equal(followUpSend(card).disabled, true,
    "a fresh read proves nothing about an attempt without a messageId, so Send stays held");
  followUpSend(card).fire("click"); await flush(20);
  assert.equal(sends().length, 1, "no resubmission reaches the bridge while the attempt is unresolved");
});

test("an edited draft after an uncertain keyed send stays held and sends nothing", async () => {
  let attempts = 0;
  const { f, real, sends } = receiptFixture((route, params) => {
    if (route !== ROUTES.sendGrantedFollowUp) return { ok: false, error: "the fixture host has no inventory" };
    attempts += 1;
    return attempts === 1 ? null : { ok: true, json: grantedReceipt(params.childId) };
  });
  const card = await revealOpenSession(f);
  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "Follow up once"; draft.fire("input"); await flush(5);
  followUpSend(card).fire("click"); await flush(20);
  await flush(20);
  draft.value = "Follow up twice"; draft.fire("input"); await flush(5);
  assert.equal(followUpSend(card).disabled, true,
    "an edited draft cannot be sent while the earlier attempt is unresolved");
  followUpSend(card).fire("click"); await flush(20);
  assert.equal(sends().length, 1, "no second action is minted for the edited draft");
});

test("a transport failure without a child ID on the direct panel stays held after a fresh read", async (t) => {
  let attempts = 0;
  const f = followUpFixture({ sendGrantedFollowUp: async () => {
    attempts += 1;
    return attempts === 1 ? { ok: false, error: "the host returned no usable response", transportFailure: true } : followUpResult;
  } });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click"); await flush(20);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "the first attempt reaches the host");
  const text = () => findAll(f.body, (node) => typeof node.textContent === "string").map((node) => node.textContent).join("\n");
  assert.ok(text().includes("delivery uncertain"), "the transport failure is reported as uncertain");
  assert.equal(text().includes("Send failed: the host returned no usable response"), false,
    "a transport failure is not reported as a plain failed send");
  await flush(20);
  assert.equal(panelSubmit(f).disabled, true,
    "a fresh read proves nothing about an attempt without a messageId, so Send stays held");
  panelSubmit(f).fire("click"); await flush(20);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "no resubmission reaches the host while the attempt is unresolved");
});

// --- P4-08: the direct panel reads delivered receipts through the real bridge as confirmed ---
test("a same-key replay through the real bridge is a confirmed receipt on the direct panel", async (t) => {
  const real = realSendBridge((route, params) => route === ROUTES.sendGrantedFollowUp
    ? { ok: true, deduplicated: true, json: grantedReceipt(params.childId) }
    : { ok: false, error: "the fixture host has no inventory" });
  const f = followUpFixture({ sendGrantedFollowUp: (payload) => real.bridge.sendGrantedFollowUp({ ...payload, conversationId: payload.conversationId ?? TASK }) });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click"); await flush(20);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "one host request reaches the bridge");
  const text = () => findAll(f.body, (node) => typeof node.textContent === "string").map((node) => node.textContent).join("\n");
  assert.equal(text().includes("delivery unconfirmed"), false, "a deduplicated replay is not reported as unconfirmed");
  assert.equal(text().includes("Send failed"), false, "a deduplicated replay is not reported as a failure");
});

test("a partial-grant delivery through the real bridge is a confirmed receipt on the direct panel", async (t) => {
  const real = realSendBridge((route, params) => route === ROUTES.sendGrantedFollowUp
    ? { ok: true, json: grantedReceipt(params.childId, { grantState: "partial" }) }
    : { ok: false, error: "the fixture host has no inventory" });
  const f = followUpFixture({ sendGrantedFollowUp: (payload) => real.bridge.sendGrantedFollowUp({ ...payload, conversationId: payload.conversationId ?? TASK }) });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click"); await flush(20);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "one host request reaches the bridge");
  const text = () => findAll(f.body, (node) => typeof node.textContent === "string").map((node) => node.textContent).join("\n");
  assert.equal(text().includes("delivery unconfirmed"), false, "a partial-grant delivery is not reported as unconfirmed");
  assert.equal(text().includes("Send failed"), false, "a partial-grant delivery is not reported as a failure");
});

test("the START readiness query carries only the explicit per-send direct-branch checkbox", async (t) => {
  const readinessMock = async (query) => ({
    level: "HIGH", workflow: query.workflow, reasons: [], providerAcceptance: "unconfirmed", restorationGuaranteed: false,
  });
  const f = directPanelFixture({ children: [], details: {}, agents: [panelAgent],
    // The checkbox belongs to a current-branch grant: refresh resets it under any other grant.
    selectedKinds: ["mcode"], selection: panelConfig, grantAgents: [{ ...panelGrant, targetMode: "current-branch" }],
    inspectWorkflowReadiness: readinessMock });
  t.after(() => f.factory.closePanel());
  await openBoundPanelWithMessage(f, "start in the current checkout", "current-branch");
  const startQueries = () => f.calls.inspectWorkflowReadiness.filter((c) => c.workflow === "start");
  assert.ok(startQueries().length >= 1, "start readiness is queried for the current-branch selection");
  assert.equal(startQueries().at(-1).acknowledgedDirectBranch, false,
    "an unchecked direct-branch box is sent as an explicit false, never inferred");
  // The direct panel's own confirmation carries its ack id; the first checkbox in the
  // body can belong to the council selection instead.
  const ack = findAll(f.body, (node) => node.tagName === "input" && node.getAttribute("type") === "checkbox" &&
    String(node.getAttribute("id") || "").startsWith("codex-acp-ack-"))[0];
  assert.ok(ack, "the panel exposes the direct-branch confirmation");
  ack.checked = true;
  ack.fire("change");
  await flush();
  assert.equal(startQueries().at(-1).acknowledgedDirectBranch, true,
    "the checked box refreshes START readiness with the explicit acknowledgement");
});

// --- Keyed uncertain follow-ups: settlement is host evidence tied to the attempt, never a fresh read ---

test("an uncertain keyed direct follow-up without a messageId stays held after a refreshed detail with unrelated settled activity", async (t) => {
  const details = { "child-follow": { ...followUpDetail } };
  const f = followUpFixture({ details, sendGrantedFollowUp: async () => {
    details["child-follow"] = { ...followUpDetail, activity: [{ messageId: "msg-other", actor: "user",
      method: "session/prompt", stage: "complete", at: new Date().toISOString() }] };
    return { childId: "child-follow", delivery: "invoked-unconfirmed", uncertain: true };
  } });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click");
  await flush(30);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "exactly one attempt reaches the host");
  assert.equal(panelSubmit(f).disabled, true,
    "a fresh detail object and unrelated settled activity do not settle an attempt without a messageId");
  panelSubmit(f).fire("click");
  await flush(10);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "a held attempt cannot be resent");
});

test("an edited draft after an uncertain keyed direct follow-up without a messageId stays held and mints no new key", async (t) => {
  const f = followUpFixture({ sendGrantedFollowUp: async () =>
    ({ childId: "child-follow", delivery: "invoked-unconfirmed", uncertain: true }) });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click");
  await flush(30);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "exactly one attempt reaches the host");
  const message = panelMessage(f);
  message.value = "prepared follow-up, edited";
  message.fire("input");
  await flush(10);
  assert.equal(panelSubmit(f).disabled, true,
    "an edited draft cannot be sent while the earlier attempt is unresolved");
  panelSubmit(f).fire("click");
  await flush(10);
  assert.equal(f.calls.sendGrantedFollowUp.length, 1, "no second action is minted for the edited draft");
});

test("a settled activity entry for the attempt's own messageId releases a keyed direct follow-up, and the next deliberate send mints a new key", async (t) => {
  const details = { "child-follow": { ...followUpDetail } };
  let attempts = 0;
  const f = followUpFixture({ details, sendGrantedFollowUp: async () => {
    attempts += 1;
    if (attempts > 1) return followUpResult;
    details["child-follow"] = { ...followUpDetail, activity: [{ messageId: "msg-keyed", actor: "user",
      method: "session/prompt", stage: "complete", at: new Date().toISOString() }] };
    return { childId: "child-follow", messageId: "msg-keyed", delivery: "invoked-unconfirmed", uncertain: true };
  } });
  t.after(() => f.factory.closePanel());
  const submit = await openBoundPanelWithMessage(f, "prepared follow-up");
  submit.fire("click");
  await flush(30);
  assert.equal(attempts, 1, "exactly one attempt reaches the host");
  assert.equal(panelSubmit(f).disabled, false, "settled activity for the attempt's own messageId releases Send");
  panelSubmit(f).fire("click");
  await flush(30);
  assert.equal(attempts, 2, "the next deliberate send reaches the host");
  assert.notEqual(f.calls.sendGrantedFollowUp[1].idempotencyKey, f.calls.sendGrantedFollowUp[0].idempotencyKey,
    "a settled attempt retires its key, so the next send is a new action");
});

test("a settled host item for the attempt's own messageId releases a keyed card follow-up, and the next deliberate send mints a new key", async () => {
  const sharedFollowUps = { items: [] };
  const sent = [];
  const f = fixture({ childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "read-only", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, targetMode: "read-only",
      binding: { sessionId: detail.childId }, followUps: sharedFollowUps }) });
  f.bridge.sendGrantedFollowUp = async (payload) => {
    sent.push(payload);
    return sent.length === 1
      ? { childId: payload.childId, messageId: "m-keyed", delivery: "invoked-unconfirmed", uncertain: true }
      : { childId: payload.childId, messageId: "m-next", delivery: "response-observed" };
  };
  const card = await revealOpenSession(f);
  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "Follow up once"; draft.fire("input"); await flush(5);
  followUpSend(card).fire("click"); await flush(20);
  assert.equal(sent.length, 1, "the first attempt reaches the host");
  assert.equal(followUpSend(card).disabled, true, "an uncertain attempt with a messageId holds Send");
  sharedFollowUps.items.push({ messageId: "m-keyed", state: "delivered" });
  for (let i = 0; i < 4; i++) f.fireTimer();
  await flush(60);
  assert.equal(followUpSend(card).disabled, true,
    "settled host evidence for the attempt's own messageId releases Send");
  draft.value = "Follow up once"; draft.fire("input"); await flush(5);
  followUpSend(card).fire("click"); await flush(20);
  assert.equal(sent.length, 2, "the next deliberate send reaches the host");
  assert.notEqual(sent[1].idempotencyKey, sent[0].idempotencyKey, "a settled attempt retires its key");
});

// --- Direct-panel start without a child ID: an unresolved start is durable and holds its conversation ---

const STARTED_HOLD = "A previous start in this conversation may have created a child, and its outcome is unresolved. Check the activity list before starting again.";
const START_GUARD_KEY = "codex-acp-start-guard-v1";

function fakeStartStorage(raw = null) {
  const values = new Map();
  if (raw !== null) values.set(START_GUARD_KEY, raw);
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
    stored: () => (values.has(START_GUARD_KEY) ? values.get(START_GUARD_KEY) : null),
  };
}

function installStartStorage(t, storage) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "localStorage");
  const previous = globalThis.localStorage;
  globalThis.localStorage = storage;
  t.after(() => {
    if (had) globalThis.localStorage = previous;
    else delete globalThis.localStorage;
  });
  return storage;
}

const explicitUncertain = { ok: false, error: "the host returned no usable response", transportFailure: true };
const keyedUncertain = { ok: false, error: "the one-click dispatch outcome could not be confirmed; the prepared message may already have been sent",
  code: "one_click_dispatch_uncertain", delivery: "uncertain", uncertain: true };
const startFixture = (options) => directPanelFixture({ children: [], details: {}, agents: [panelAgent],
  selectedKinds: ["mcode"], selection: panelConfig, ...options });

test("an uncertain explicit start without a child ID holds Start, since the explicit route has no key to retry safely", async (t) => {
  const f = startFixture({ grantAgents: [], sendResult: () => explicitUncertain });
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f, "start the task");
  submit.fire("click");
  await flush(20);
  assert.equal(f.calls.send.length, 1, "exactly one start reaches the host");
  assert.equal(panelSubmit(f).disabled, true, "the explicit route carries no key, so Start is held");
  assert.ok(findAll(f.body, (node) => node.textContent === STARTED_HOLD).length >= 1, "the hold is explained");
  panelSubmit(f).fire("click");
  await flush(10);
  assert.equal(f.calls.send.length, 1, "a same-text retry cannot launch a second child");
  const message = panelMessage(f);
  message.value = "start the task, edited";
  message.fire("input");
  await flush(10);
  assert.equal(panelSubmit(f).disabled, true, "an edited draft cannot launch a second child");
  panelSubmit(f).fire("click");
  await flush(10);
  assert.equal(f.calls.send.length, 1, "no second child is launched for the edited draft");
});

test("a start without a receipt or child ID is held", async (t) => {
  const f = startFixture({ grantAgents: [], sendResult: () => ({}) });
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f, "start the task");
  submit.fire("click");
  await flush(20);
  assert.equal(f.calls.send.length, 1, "exactly one start reaches the host");
  assert.equal(panelSubmit(f).disabled, true, "an unlabelled uncertain start is still held");
});

test("a keyed uncertain start without a child ID holds Start for the same draft too, since a retry cannot be proven safe across a reopen", async (t) => {
  const f = startFixture({ grantAgents: [panelGrant], startGrantedChild: async () => keyedUncertain });
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f, "start the task");
  submit.fire("click");
  await flush(20);
  assert.equal(f.calls.startGrantedChild.length, 1, "exactly one start reaches the host");
  assert.equal(panelSubmit(f).disabled, true, "the same draft cannot retry while the first start is unresolved");
  const message = panelMessage(f);
  message.value = "start the task, edited";
  message.fire("input");
  await flush(10);
  assert.equal(panelSubmit(f).disabled, true, "an edited draft cannot launch a second child");
  panelSubmit(f).fire("click");
  await flush(10);
  assert.equal(f.calls.startGrantedChild.length, 1, "no second start is sent");
});

test("an unresolved start in a conversation survives a refresh and a panel reopen, and no start reaches the host", async (t) => {
  const storage = installStartStorage(t, fakeStartStorage());
  const first = startFixture({ grantAgents: [], sendResult: () => explicitUncertain });
  t.after(() => first.factory.closePanel());
  const submit = await openPanelWithMessage(first, "start the task");
  submit.fire("click");
  await flush(20);
  assert.equal(first.calls.send.length, 1, "exactly one start reaches the host");
  assert.ok(storage.stored() !== null && storage.stored().includes(TASK),
    "the unresolved start is persisted for its conversation");
  const message = panelMessage(first);
  message.value = "start the task, edited";
  message.fire("input");
  await flush(10);
  assert.equal(panelSubmit(first).disabled, true, "a refresh keeps the start held");
  first.factory.closePanel();
  const second = startFixture({ grantAgents: [], sendResult: () => ({ ok: true, childId: "ct_reopened" }) });
  t.after(() => second.factory.closePanel());
  await openPanelWithMessage(second, "start the task");
  await flush(20);
  assert.equal(panelSubmit(second).disabled, true, "a reopened panel holds the unresolved start");
  assert.equal(second.calls.send.length, 0, "no start reaches the host after the reopen");
});

test("a keyed unresolved start is released only by host evidence for its own attempt key, across a reopen", async (t) => {
  const storage = installStartStorage(t, fakeStartStorage());
  const first = startFixture({ grantAgents: [panelGrant], startGrantedChild: async () => keyedUncertain });
  t.after(() => first.factory.closePanel());
  const submit = await openPanelWithMessage(first, "start the task");
  submit.fire("click");
  await flush(20);
  const attemptKey = first.calls.startGrantedChild[0].idempotencyKey;
  assert.equal(typeof attemptKey, "string", "the keyed start carries its attempt key");
  first.factory.closePanel();
  let evidence = [];
  const readinessWithEvidence = async (payload) => ({ level: "HIGH", workflow: payload.workflow, reasons: [],
    providerAcceptance: "unconfirmed", restorationGuaranteed: false,
    startAttempts: payload.workflow === "start" ? evidence : [] });
  const reopen = (options) => startFixture({ grantAgents: [panelGrant],
    inspectWorkflowReadiness: readinessWithEvidence, ...options });
  evidence = [{ attemptKey: "unrelated-key", state: "settled", childId: "ct_other" },
    { attemptKey, state: "uncertain" }];
  const unrelated = reopen({ details: { "child-other": { ...followUpDetail, childId: "child-other",
    activity: [{ messageId: "m-other", stage: "complete" }] } } });
  t.after(() => unrelated.factory.closePanel());
  await openPanelWithMessage(unrelated, "start the task");
  await flush(30);
  assert.equal(panelSubmit(unrelated).disabled, true,
    "evidence for another key, an unsettled state, or unrelated settled activity releases nothing");
  unrelated.factory.closePanel();
  evidence = [{ attemptKey, state: "settled", childId: "ct_granted" }];
  const released = reopen({});
  t.after(() => released.factory.closePanel());
  await openPanelWithMessage(released, "start the task");
  await flush(30);
  assert.equal(panelSubmit(released).disabled, true, "settled evidence for this attempt's own key releases the guard");
  assert.equal(storage.stored().includes(attemptKey), false, "the released record is removed from durable storage");
});

test("a stored guard holds only its own conversation, and an unreadable store holds every conversation", async (t) => {
  const storage = installStartStorage(t, fakeStartStorage(JSON.stringify({ v: 1,
    records: [{ taskId: "other-conversation", attemptKey: null, recordedAt: 1 }] })));
  const f = startFixture({ grantAgents: [panelGrant] });
  t.after(() => f.factory.closePanel());
  await openPanelWithMessage(f, "start the task");
  await flush(20);
  assert.equal(panelSubmit(f).disabled, false, "a guard for another conversation does not hold this one");
  f.factory.closePanel();
  storage.setItem(START_GUARD_KEY, "{not json");
  const g = startFixture({ grantAgents: [panelGrant] });
  t.after(() => g.factory.closePanel());
  await openPanelWithMessage(g, "start the task");
  await flush(20);
  assert.equal(panelSubmit(g).disabled, true, "an unreadable guard store holds every conversation");
});
test('a start does not dispatch when its recovery record cannot be saved', async (t) => {
  const storage = fakeStartStorage();
  storage.setItem = () => { throw new Error('storage unavailable'); };
  installStartStorage(t, storage);
  const f = startFixture({});
  t.after(() => f.factory.closePanel());
  const submit = await openPanelWithMessage(f);
  submit.fire('click');
  await flush();
  assert.equal(f.calls.send.length, 0);
  assert.equal(f.calls.startGrantedChild.length, 0);
});

test('a timing history page with an invalid cursor is rejected instead of paging with it', async () => {
  const f = fixture({ childCount: 1, messageCount: 1 });
  await flush();
  const card = sessionCards(f.mount)[0];
  const head = { seq: 300, hash: 'a'.repeat(64) };
  const timingPages = [];
  const originalRead = f.bridge.read;
  f.bridge.read = async (params) => {
    const base = await originalRead.call(f.bridge, params);
    if (params && params.historyView === 'timing') {
      timingPages.push(params.historyBeforeSeq);
      // Zero is not a usable cursor: the walk has to reject the page instead
      // of paging with a cursor that names no sequence.
      return { ...base, history: { view: 'timing', entries: [{ kind: 'record', messages: [], activity: [] }], nextBeforeSeq: 0, head } };
    }
    return base;
  };
  card.open = true; card.fire('toggle');
  await flush(120);
  assert.deepEqual(timingPages, [undefined], 'an invalid cursor stops the walk after the first page');
});

test('timing history reuses a complete load for the same head', async () => {
  const f = fixture({ childCount: 1, messageCount: 1 });
  await flush();
  const card = sessionCards(f.mount)[0];
  const head = { seq: 300, hash: 'a'.repeat(64) };
  const entry = { kind: 'record', messages: [], activity: [] };
  let reads = 0;
  const originalRead = f.bridge.read;
  const timingPages = [];
  f.bridge.read = async (params) => {
    reads++;
    if (params && params.historyView === "timing") timingPages.push(params.historyBeforeSeq);
    const base = await originalRead.call(f.bridge, params);
    if (params && params.historyView === 'timing') {
      const before = params.historyBeforeSeq;
      if (before === undefined) return { ...base, history: { view: 'timing', entries: [entry], nextBeforeSeq: 200, head } };
      if (before === 200) return { ...base, history: { view: 'timing', entries: [entry], nextBeforeSeq: 100, head } };
      if (before === 100) return { ...base, history: { view: 'timing', entries: [entry], nextBeforeSeq: null, head } };
      return { ...base, history: { view: 'timing', entries: [], nextBeforeSeq: null, head } };
    }
    return base;
  };
  card.open = true; card.fire('toggle');
  // The timing walk waits for the foreground read before it pages, so the
  // fixture has to let those timers run.
  await flush(200);
  // The whole timing history is paged, one read per page.
  assert.deepEqual(timingPages, [undefined, 200, 100], 'initial load pages through the full timing history');
  const readsBeforeRefresh = reads;
  const refresh = find(card, (n) => n.tagName === 'button' && n.textContent === 'Refresh details');
  assert.ok(refresh, 'refresh control renders');
  refresh.fire('click');
  await flush(200);
  assert.equal(reads, readsBeforeRefresh + 1, 'a refresh for the same head reuses the complete history');
  assert.deepEqual(timingPages, [undefined, 200, 100], 'the refresh reuses the complete timing cache without walking again');
});


// Resume's Current turn scope, and the cost breakdown's Group by controls.
test("Resume sessions offers a Current turn scope that lists only the latest turn's sessions", async () => {
  // Every turn is in progress, so the latest turn is the current one and
  // Previous turn names the turn before it.
  const f = fixture({ childCount: 4, turnIds: ["turn-prev", "turn-now"], turnStatus: "inProgress",
    childTurn: (index) => (index <= 2 ? "turn-now" : "turn-prev") });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true;
  resume.fire("toggle");
  await flush();
  const scopeInput = (label) => find(f.mount, (n) => n.tagName === "input" && n.getAttribute("aria-label") === label);
  const resumeRows = () => findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-row") !== null)
    .map((n) => n.getAttribute("data-acp-resume-row")).sort();
  const choose = async (label) => {
    const input = scopeInput(label);
    input.checked = true;
    input.fire("change");
    await flush();
  };
  const currentLabel = "Resume sessions from the current turn";
  const current = scopeInput(currentLabel);
  assert.ok(current, "the Current turn scope renders beside the other scopes");
  assert.equal(current.value, "current");
  assert.equal(current.disabled, false, "the scope is available while the latest turn has sessions");
  await choose(currentLabel);
  assert.deepEqual(resumeRows(), ["child-01", "child-02"],
    "Current turn lists the sessions the latest turn touched, and no others");
  assert.match(find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-summary-scope") !== null)
    .textContent, /2 in Current turn/);
  await choose("Resume sessions used in the previous completed turn");
  assert.deepEqual(resumeRows(), ["child-03", "child-04"],
    "Previous turn still lists the turn before the current one");
});

test("Resume Current turn hides confirmed-live noise and keeps terminal sessions created earlier", async () => {
  const now = new Date().toISOString();
  const freshWorking = { status: "running", activityState: "working", activityObservedAt: now };
  const freshIdle = { status: "running", activityState: "idle", activityObservedAt: now };
  const f = fixture({ childCount: 8, turnIds: ["turn-prev", "turn-now"], turnStatus: "inProgress",
    childTurn: (index) => (index <= 5 ? "turn-now" : "turn-prev"),
    childData: (index, record) => {
      if (index === 1) return { ...record, ...freshWorking };
      if (index === 2) return { ...record, ...freshIdle };
      if (index === 3) return { ...record, status: "failed", turnIds: ["turn-now"] };
      if (index === 4) return { ...record, status: "succeeded", turnIds: ["turn-now"] };
      if (index === 5) return { ...record, status: "cancelled", turnIds: ["turn-now"] };
      return record;
    },
    detailData: (detail) => {
      if (["child-03", "child-04", "child-05"].includes(detail.childId))
        return { ...detail, status: detail.childId === "child-03" ? "failed" :
          detail.childId === "child-04" ? "succeeded" : "cancelled", activity: [] };
      return detail;
    } });
  // created-earlier terminals: origin stays turn-now in this fixture, so
  // rewrite two of them to an earlier origin while keeping lifecycle in turn-now.
  f.children.find(c => c.childId === "child-03").originTurnId = "turn-prev";
  f.children.find(c => c.childId === "child-04").originTurnId = "turn-prev";
  const hiddenOlder = f.children.find(c => c.childId === "child-08");
  hiddenOlder.activityState = "working"; hiddenOlder.activityObservedAt = now;
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true; resume.fire("toggle"); await flush();
  const scopeInput = (label) => find(f.mount, (n) => n.tagName === "input" && n.getAttribute("aria-label") === label);
  const resumeRows = () => findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-row") !== null)
    .map((n) => n.getAttribute("data-acp-resume-row")).sort();
  const choose = async (label) => {
    const input = scopeInput(label);
    input.checked = true; input.fire("change"); await flush();
  };
  await choose("Resume sessions from the current turn");
  assert.deepEqual(resumeRows(), ["child-03", "child-04", "child-05"],
    "Current excludes confirmed-live working/follow-up noise but keeps fail/close/cancelled from earlier origins");
  assert.match(find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-summary-scope") !== null)
    .textContent, /3 in Current turn/, "scope count matches the rows");
  const olderInput = find(f.mount, (n) => n.tagName === "input" &&
    n.getAttribute("aria-label") === "Resume sessions from the most recent earlier turn with ACP activity");
  assert.ok(olderInput, "the earlier-turn scope choice renders");
  olderInput.checked = true; olderInput.fire("change"); await flush();
  const earlierRows = resumeRows();
  assert.ok(earlierRows.length > 0, "the earlier turn lists its own saved sessions");
  assert.ok(!earlierRows.includes("child-08"), "the confirmed-live session stays hidden in the earlier turn");
  assert.match(find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-summary-scope") !== null)
    .textContent, new RegExp(earlierRows.length + " in "), "the scope summary counts the rows it lists");
});

test("Resume Current turn keeps genuine outcomes and leaves a restart orphan to its own turn", async () => {
  // The rows come from the durable store, so the scope is checked against the
  // attribution the host actually publishes.
  const { createChildTaskStore } = await import("./child-task-store.mjs");
  const { RECONCILIATION_PROGRESS } = await import("./host-reconciliation-progress.mjs");
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "acp-resume-scope-"));
  try {
    const store = createChildTaskStore({ rootDir });
    const observedAt = new Date().toISOString();
    const request = { parentTaskId: TASK, agentKind: "mcode", targetMode: "read-only",
      target: "/workspace", actor: "user", text: "inspect" };
    // A genuine failure and a genuine cancellation of the current turn.
    const failed = await store.create({ ...request, originTurnId: "turn-now", label: "Genuine failure" });
    await store.setStatus({ childId: failed.childId, status: "failed", sourceTurnId: "turn-now",
      progress: { kind: "status", title: "Agent turn failed: TRANSPORT_LOST", status: "failed", observedAt } });
    const cancelled = await store.create({ ...request, originTurnId: "turn-now", label: "Genuine cancellation" });
    await store.setStatus({ childId: cancelled.childId, status: "cancelled", sourceTurnId: "turn-now" });
    // An old restart orphan: the session ran in an older turn, and the host
    // stamped the turn that was current when the restart closed it.
    const orphan = await store.create({ ...request, originTurnId: "turn-prev", label: "Restart orphan" });
    await store.setStatus({ childId: orphan.childId, status: "reconciliation-required", sourceTurnId: "turn-now",
      progress: { kind: "status", title: RECONCILIATION_PROGRESS.APP_RESTARTED, status: "failed", observedAt } });
    const rows = (await store.list({ parentTaskId: TASK })).children;
    const f = fixture({ childCount: rows.length, turnIds: ["turn-prev", "turn-now"], turnStatus: "inProgress",
      childData: (index) => rows[index - 1] });
    await flush();
    const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
    resume.open = true; resume.fire("toggle"); await flush();
    const scopeInput = (label) => find(f.mount, (n) => n.tagName === "input" && n.getAttribute("aria-label") === label);
    const resumeRows = () => findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-row") !== null)
      .map((n) => n.getAttribute("data-acp-resume-row")).sort();
    const choose = async (label) => {
      const input = scopeInput(label);
      input.checked = true; input.fire("change"); await flush();
    };
    await choose("Resume sessions from the current turn");
    assert.deepEqual(resumeRows(), [failed.childId, cancelled.childId].sort(),
      "a restart orphan the current turn never used is not a current-turn candidate");
    assert.match(find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-summary-scope") !== null)
      .textContent, /2 in Current turn/, "scope count matches the rows");
    await choose("Resume sessions used in the previous completed turn");
    assert.deepEqual(resumeRows(), [orphan.childId],
      "the restart orphan stays reachable in the turn it ran in");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("Resume distinguishes unobserved, stale, and confirmed-live starting rows", async () => {
  const now = new Date().toISOString();
  const stale = new Date(Date.now() - 60_000).toISOString();
  const f = fixture({ childCount: 5, turnIds: ["turn-prev", "turn-now"], turnStatus: "inProgress",
    childTurn: () => "turn-now",
    childData: (index, record) => {
      if (index === 1) return { ...record, status: "running", activityState: "idle", activityObservedAt: null, progress: { status: "idle" } };
      if (index === 2) return { ...record, status: "running", activityState: "idle", activityObservedAt: stale, progress: { status: "idle" } };
      if (index === 3) return { ...record, status: "starting", activityState: "starting", activityObservedAt: now };
      if (index === 4) return { ...record, status: "running", activityState: "working", activityObservedAt: now, savedFallback: true, hasSessionBinding: false };
      return record;
    } });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true; resume.fire("toggle"); await flush();
  const current = find(f.mount, (n) => n.tagName === "input" && n.getAttribute("aria-label") === "Resume sessions from the current turn");
  current.checked = true; current.fire("change"); await flush();
  const rows = findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-row") != null)
    .map((n) => n.getAttribute("data-acp-resume-row"));
  assert.ok(rows.includes("child-01"), "unobserved running row stays checkable");
  assert.ok(rows.includes("child-02"), "stale running row stays checkable");
  assert.ok(!rows.includes("child-03"), "confirmed-live starting row is not a Resume candidate");
  assert.ok(rows.includes("child-04"), "saved unverified row keeps the check-only route");
});

test("Resume last activity narrows retained sessions independently of the main list", async () => {
  const now = Date.now();
  const f = fixture({
    childCount: 2,
    childData: (index, record) => ({ ...record, status: "failed",
      lastActivity: { at: new Date(now - (index === 1 ? 1 : 30) * 3600000).toISOString() } }),
  });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true;
  resume.fire("toggle");
  const all = find(resume, (n) => n.getAttribute("data-acp-resume-focus") === "scope:all");
  all.checked = true;
  all.fire("change");
  await flush();
  const row = (index) => find(resume, (n) => n.getAttribute("data-acp-resume-focus") === "select:child-0" + index);
  assert.ok(row(1) && row(2));
  const summaryText = () => find(f.mount, (n) => n.getAttribute("data-acp-filter-summary") !== null).textContent;
  const beforeResumeFilter = summaryText();
  const group = find(resume, (n) => n.getAttribute("aria-label") === "Resume sessions by last activity");
  const recent = find(group, (n) => n.tagName === "input" && n.value === "24h");
  recent.checked = true;
  recent.fire("change");
  await flush();
  assert.ok(row(1));
  assert.ok(!row(2));
  assert.ok(summaryText().includes("of 2 sessions"), "the main list still accounts for both sessions");
  assert.equal(summaryText(), beforeResumeFilter, "the Resume last-activity filter does not change the main list");
  assert.ok(!find(f.mount, (n) => n.getAttribute("data-acp-filter-retained-turns") !== null));
  assert.ok(!find(resume, (n) => n.getAttribute("data-acp-resume-older-turns") !== null));
});

test("Resume clears selected rows when the scope changes", async () => {
  const f = fixture({ childCount: 1, turnIds: ["turn-now"], turnStatus: "inProgress",
    childTurn: () => "turn-now",
    childData: (index, record) => ({ ...record, status: "failed" }),
    detailData: (detail) => ({ ...detail, status: "failed", binding: { sessionId: detail.childId } }) });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true; resume.fire("toggle"); await flush();
  const scope = (name) => find(f.mount, (n) => n.tagName === "input" && n.getAttribute("data-acp-resume-focus") === "scope:" + name);
  const all = scope("all"), current = scope("current");
  all.checked = true; all.fire("change"); await flush();
  const input = () => find(f.mount, (n) => n.getAttribute("data-acp-resume-focus") === "select:child-01");
  assert.ok(input(), "all-retained scope lists the candidate");
  input().checked = true; input().fire("change"); await flush();
  assert.equal(input().checked, true, "candidate is selected");
  current.checked = true; current.fire("change"); await flush();
  assert.ok(input(), "current scope still lists the candidate");
  assert.equal(input().checked, false, "scope change clears the prior selection");
  const check = find(f.mount, (n) => n.getAttribute("data-acp-resume-check") !== null);
  assert.equal(check.textContent, "Check eligibility", "the old selected count is gone");
});

test("Resume Most recent turn skips a live-only newer past turn", async () => {
  const now = new Date().toISOString();
  const f = fixture({ childCount: 3, turnIds: ["turn-old", "turn-live", "turn-now"], turnStatus: "inProgress",
    childTurn: (index) => index === 1 ? "turn-live" : index === 2 ? "turn-old" : "turn-now",
    childData: (index, record) => index === 1
      ? { ...record, status: "running", activityState: "working", activityObservedAt: now }
      : index === 2
        ? { ...record, status: "succeeded", turnIds: ["turn-old"] }
        : record });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true; resume.fire("toggle"); await flush();
  const recent = find(f.mount, (n) => n.tagName === "input" && n.getAttribute("data-acp-resume-focus") === "scope:recent");
  assert.ok(recent, "most recent resume scope exists");
  recent.checked = true; recent.fire("change"); await flush();
  const rows = findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-row") != null)
    .map((n) => n.getAttribute("data-acp-resume-row"));
  assert.deepEqual(rows, ["child-02"],
    "the live-only newer past turn is skipped in favor of the older resumable turn");
});

test("Resume keeps saved unverified check-only rows while hiding confirmed-live", async () => {
  const now = new Date().toISOString();
  const f = fixture({ childCount: 3, turnIds: ["turn-prev", "turn-now"], turnStatus: "inProgress",
    childTurn: () => "turn-now",
    childData: (index, record) => index === 1
      ? { ...record, status: "running", activityState: "working", activityObservedAt: now }
      : index === 2
        ? { ...record, status: "running", activityState: "working", activityObservedAt: now, savedFallback: true, hasSessionBinding: false, lastActivity: { method: "session/prompt", actor: "codex", messageId: "saved-2", at: now, stage: "complete", sourceTurnId: "turn-now" } }
        : record,
  });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true; resume.fire("toggle"); await flush();
  const scopeInput = (label) => find(f.mount, (n) => n.tagName === "input" && n.getAttribute("aria-label") === label);
  const resumeRows = () => findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-resume-row") !== null)
    .map((n) => n.getAttribute("data-acp-resume-row")).sort();
  const input = scopeInput("Resume sessions from the current turn");
  input.checked = true; input.fire("change"); await flush();
  const rows = resumeRows();
  assert.ok(!rows.includes("child-01"), "confirmed-live working stays hidden");
  assert.ok(rows.includes("child-02"), "saved unverified keeps the check-only route");
});

test("cost model names use the shared theme-aware accent in cumulative and nested cards", async () => {
  const f = fixture({ childCount: 3, childData: (index, record) => ({ ...record,
    agentKind: index <= 2 ? "muse" : "mcode",
    modelId: index === 1 ? "muse-spark-1.3" : index === 2 ? "muse-wonder-1.0" : "minimax-code",
    usageUsd: 0.5, usageSource: "provider-reported" }) });
  await flush();
  const cost = find(f.mount, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-cost-details") !== null);
  assert.ok(cost);
  cost.open = true; cost.fire("toggle"); await flush();
  const summaryModels = findAll(f.mount, (n) => n.getAttribute?.("data-acp-cost-summary-model") !== null);
  assert.equal(summaryModels.length, 3, "the cumulative breakdown lists every model");
  summaryModels.forEach((node) => assert.equal(node.getAttribute("data-acp-cost-model-name"), "",
    "cumulative model names carry the shared accent hook"));
  const cardModels = findAll(f.mount, (n) => n.getAttribute?.("data-acp-cost-card-model") !== null);
  assert.ok(cardModels.length > 0, "nested cards render model names");
  cardModels.forEach((node) => assert.equal(node.getAttribute("data-acp-cost-model-name"), "",
    "nested card model names carry the shared accent hook"));
  const requestedFields = findAll(f.mount, (n) => n.getAttribute?.("data-acp-info-field") === "Requested");
  assert.ok(requestedFields.length > 0, "nested session cards render Requested fields");
  requestedFields.forEach((field) => assert.equal(field.children[1].getAttribute("data-acp-cost-model-name"), "",
    "Requested model values carry the shared accent hook"));
  const role = groupChoice(f.mount, "role"), agent = groupChoice(f.mount, "agent");
  for (const [byRole, byAgent] of [[false, false], [true, false], [false, true], [true, true]]) {
    role.checked = byRole; role.fire("change");
    agent.checked = byAgent; agent.fire("change");
    await flush(20);
    const summaries = findAll(f.mount, (n) => n.getAttribute?.("data-acp-cost-summary-model") !== null);
    assert.ok(summaries.length > 0, "cumulative model group remains rendered");
    summaries.forEach((node) => assert.equal(node.getAttribute("data-acp-cost-model-name"), ""));
    const nested = findAll(f.mount, (n) => n.getAttribute?.("data-acp-cost-card-model") !== null);
    assert.ok(nested.length > 0, "nested metric group remains rendered");
    nested.forEach((node) => assert.equal(node.getAttribute("data-acp-cost-model-name"), ""));
  }
  const css = panelStyle(f.mount);
  assert.match(css, /data-acp-cost-model-name\]\{[^}]*#6b3cc4[^}]*#c9adff/,
    "the shared accent remains theme-aware");
});
test("a singleton role group keeps one aggregate disclosure under combined Role+Agent grouping", async () => {
  const f = fixture({ childCount: 1, childData: (_index, record) => ({ ...record,
    modelId: "minimax-code", label: "[workhorse] Solo run",
    usageUsd: 0.25, usageSource: "provider-reported",
    usageTokens: { inputTokens: 1000, outputTokens: 200, source: "agent-artifact",
      observedAt: new Date().toISOString() } }) });
  await flush();
  const breakdown = () => find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-cost-cards") !== null);
  const cardsIn = (root, kind) => findAll(root, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-cost-card") !== null && n.getAttribute("data-acp-cost-kind") === kind);
  const role = groupChoice(f.mount, "role"), agent = groupChoice(f.mount, "agent");
  role.checked = true; role.fire("change");
  agent.checked = true; agent.fire("change");
  await flush();
  const top = breakdown().children.filter((n) => n.tagName === "details");
  assert.deepEqual(top.map((card) => card.getAttribute("data-acp-cost-kind")), ["role"],
    "one role group at the top level");
  const roleCard = top[0];
  assert.match(roleCard.children.find((n) => n.tagName === "summary").textContent,
    /Workhorse.*1 session.*\$0\.2500/);
  // No nested agent aggregate duplicates the role aggregate for the same
  // single session; the role grid alone carries the cumulative metrics.
  assert.equal(cardsIn(roleCard, "agent").length, 0,
    "a singleton role group has no nested agent aggregate");
  const roleGrid = find(roleCard, (n) => n.getAttribute && n.getAttribute("data-acp-cost-row") !== null);
  assert.ok(roleGrid, "the role grid renders");
  for (const label of ["Agents and models", "Known cost", "Coverage", "Tokens", "Token coverage",
    "Speed (incl. reasoning)", "Request time", "Context"]) {
    assert.notEqual(costAggregateField(roleGrid, label), null,
      label + " renders on the singleton role aggregate");
  }
  assert.equal(costAggregateField(roleGrid, "Known cost"), "$0.2500");
  assert.equal(costAggregateField(roleGrid, "Coverage"), "1 reported · 0 not reported");
  assert.match(costAggregateField(roleGrid, "Tokens"), /Output 200/);
  const sessionCards = cardsIn(roleCard, "session");
  assert.equal(sessionCards.length, 1, "the one session keeps its own card");
  // A multi-session role still nests one agent aggregate per agent.
  const f2 = fixture({ childCount: 2, childData: (index, record) => ({ ...record,
    agentKind: index === 1 ? "muse" : "mcode", label: "[planner] Session " + index,
    usageUsd: index * 0.25, usageSource: "provider-reported" }) });
  await flush();
  const role2 = groupChoice(f2.mount, "role"), agent2 = groupChoice(f2.mount, "agent");
  role2.checked = true; role2.fire("change");
  agent2.checked = true; agent2.fire("change");
  await flush();
  const breakdown2 = find(f2.mount, (n) => n.getAttribute && n.getAttribute("data-acp-cost-cards") !== null);
  const top2 = breakdown2.children.filter((n) => n.tagName === "details");
  assert.deepEqual(top2.map((card) => card.getAttribute("data-acp-cost-kind")), ["role"]);
  assert.equal(findAll(top2[0], (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-cost-card") !== null && n.getAttribute("data-acp-cost-kind") === "agent").length,
  2, "a multi-session role keeps its nested agent aggregates");
});

test("the cost breakdown follows the Group by role and agent controls in all four combinations", async () => {
  // Sessions 1 and 3 are workhorse work and 2 and 4 are planner work. Sessions
  // 1 and 2 run on Muse and 3 and 4 on MiniMax Code. Their costs are 0.25 to 1.00.
  const f = fixture({ childCount: 4, childData: (index, record) => ({ ...record,
    agentKind: index <= 2 ? "muse" : "mcode",
    label: (index % 2 ? "[workhorse] " : "[planner] ") + "Session " + index,
    usageUsd: index * 0.25, usageSource: "provider-reported" }) });
  await flush();
  const breakdown = () => find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-cost-cards") !== null);
  const topCards = () => breakdown().children.filter((n) => n.tagName === "details");
  const cardsIn = (root, kind) => findAll(root, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-cost-card") !== null && n.getAttribute("data-acp-cost-kind") === kind);
  const summaryOf = (card) => card.children.find((n) => n.tagName === "summary").textContent;
  const usdOf = (card) => Number(summaryOf(card).match(/\$(\d+\.\d{4})/)[1]);
  const kindsOf = () => topCards().map((card) => card.getAttribute("data-acp-cost-kind"));
  const totalOf = () => topCards().reduce((sum, card) => sum + usdOf(card), 0);
  const roleCard = (name) => topCards().find((card) => summaryOf(card).includes(name));
  const setGroups = async (roleOn, agentOn) => {
    const role = groupChoice(f.mount, "role"), agent = groupChoice(f.mount, "agent");
    role.checked = roleOn; role.fire("change");
    agent.checked = agentOn; agent.fire("change");
    await flush();
  };

  // Neither control on: one group holds every listed session.
  assert.deepEqual(kindsOf(), ["all"]);
  assert.match(summaryOf(topCards()[0]), /All sessions.*4 sessions.*\$2\.5000/);

  // Group by role: one group per role, each with its own sessions and cost.
  await setGroups(true, false);
  assert.deepEqual(kindsOf(), ["role", "role"]);
  assert.match(summaryOf(roleCard("Workhorse")), /2 sessions.*\$1\.0000/);
  assert.match(summaryOf(roleCard("Planner")), /2 sessions.*\$1\.5000/);
  assert.equal(totalOf(), 2.5, "role groups add up to every session's cost");

  // Group by agent alone: one group per agent.
  await setGroups(false, true);
  assert.deepEqual(kindsOf(), ["agent", "agent"]);
  assert.equal(totalOf(), 2.5, "agent groups add up to every session's cost");

  // Both: each role group holds one nested group per agent it used.
  await setGroups(true, true);
  assert.deepEqual(kindsOf(), ["role", "role"]);
  assert.equal(cardsIn(roleCard("Workhorse"), "agent").length, 2);
  assert.equal(cardsIn(roleCard("Planner"), "agent").length, 2);
  assert.match(roleCard("Workhorse").textContent, /\$0\.2500/);
  assert.match(roleCard("Workhorse").textContent, /\$0\.7500/);
  assert.match(roleCard("Planner").textContent, /\$0\.5000/);
  assert.match(roleCard("Planner").textContent, /\$1\.0000/);
  assert.equal(totalOf(), 2.5, "nested groups do not change the total");

  // Neither again: the single group returns.
  await setGroups(false, false);
  assert.deepEqual(kindsOf(), ["all"]);
  assert.match(summaryOf(topCards()[0]), /4 sessions.*\$2\.5000/);
});

test("the follow-up refresh key includes pending and busy recovery state", () => {
  // The factory source is the code the app runs, so the key is asserted on it
  // rather than on a file that only happens to hold it.
  const source = acpTaskInlineFactory.toString();
  const helper = source.match(/function followUpSummaryKey\(summary\) \{[\s\S]*?\n  \}/);
  assert.ok(helper, "the follow-up summary key helper exists");
  assert.match(helper[0], /summary\.recent,[\s\S]*?journalError[\s\S]*?recoveryPending/,
    "pending and busy participate in the refresh key");
  assert.match(source, /followUpSummary = followUpSummaryKey\(card\.data && card\.data\.followUps\)/);
});

test("Group by status uses authoritative status buckets alongside Role and Agent and keeps structured filter summary", async () => {
  const nowIso = new Date().toISOString();
  const f = fixture({
    childCount: 7,
    turnStatus: "inProgress",
    childData: (index, record) => {
      const states = [
        { childId: "child-01", label: "[investigator] Start", status: "starting", activityState: "starting", activityObservedAt: nowIso },
        { childId: "child-02", label: "[workhorse] Work", status: "running", activityState: "working", activityObservedAt: nowIso },
        { childId: "child-03", label: "[planner] Fresh Idle", status: "running", activityState: "idle", activityObservedAt: nowIso },
        { childId: "child-04", label: "[architect] Wait Followup", status: "running", activityState: "unknown", progress: { status: "idle" }, activityObservedAt: nowIso },
        { childId: "child-05", label: "[critic] Recovering", status: "running", automaticResume: { status: "attempting", attempts: 1, maxAttempts: 5 } },
        { childId: "child-06", label: "[workhorse] Failed", status: "failed" },
        { childId: "child-07", label: "[code-reviewer] Done", status: "succeeded" },
      ];
      return { ...record, ...states[index - 1] };
    },
  });
  await flush();
  const statusGroupToggle = groupChoice(f.mount, "status");
  assert.ok(statusGroupToggle, "Group by status checkbox renders alongside Role and Agent");
  statusGroupToggle.checked = true;
  statusGroupToggle.fire("change");
  const showClosedBtn = find(f.mount, (n) => n.tagName === "button" && /^Show closed \/ unavailable/.test(n.textContent));
  showClosedBtn.fire("click");
  await flush();

  const statusLabels = findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-status-group-label") !== null)
    .map((n) => n.textContent);
  for (const expected of ["Starting", "Working / open", "Idle", "Waiting for follow-up", "Recovering", "Failed / needs attention", "Completed"]) {
    assert.ok(statusLabels.includes(expected), "status group includes authoritative bucket: " + expected);
  }

  const summary = find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-filter-summary") !== null);
  assert.ok(find(summary, (n) => n.getAttribute("data-acp-filter-summary-count") !== null),
    "filter summary carries a structured visible/total count node");
  assert.ok(findAll(summary, (n) => n.getAttribute("data-acp-filter-summary-item") !== null).length >= 3,
    "filter summary structures active filters as distinct item chips");
  assert.match(summary.textContent, /Grouped by status/);
});

test("role and agent group headers total the statuses of the sessions they currently show", async () => {
  const nowIso = new Date().toISOString();
  const waiting = { status: "running", activityState: "unknown", progress: { status: "idle" }, activityObservedAt: nowIso };
  const rows = [
    { agentKind: "muse", ...waiting },
    { agentKind: "muse", status: "running", activityState: "working", activityObservedAt: nowIso },
    { agentKind: "muse", ...waiting },
    { agentKind: "muse", status: "succeeded" },
    { agentKind: "mcode", status: "running", activityState: "working", activityObservedAt: nowIso },
    { agentKind: "mcode", status: "running", activityState: "idle", activityObservedAt: nowIso },
    { agentKind: "mcode", status: "running", activityState: "idle",
      activityObservedAt: new Date(Date.now() - 120000).toISOString() },
  ];
  const f = fixture({ childCount: rows.length, turnStatus: "inProgress",
    childData: (index, record) => ({ ...record, label: "[workhorse] Session " + index, ...rows[index - 1] }) });
  await flush();
  const header = (group) => group.children[0];
  const groupFor = (kind) => sessionGroups(f.mount).find((group) => {
    const key = JSON.parse(group.getAttribute("data-acp-session-group"));
    return key[key.length - 1] === kind;
  });
  const pills = (group) => findAll(header(group),
    (n) => n.getAttribute && n.getAttribute("data-acp-group-status-count") !== null);
  const totals = (kind) => pills(groupFor(kind)).map((pill) => pill.textContent);
  const sessionCount = (kind) => header(groupFor(kind)).children.find((n) => n.tagName === "small").textContent;
  const toggle = async (name, checked) => {
    const choice = groupChoice(f.mount, name);
    choice.checked = checked; choice.fire("change");
    await flush();
  };
  const press = async (label) => {
    find(f.mount, (n) => n.tagName === "button" && label.test(n.textContent)).fire("click");
    await flush();
  };

  await toggle("agent", true);
  assert.deepEqual(totals("muse"), ["Working / open (1)", "Waiting for follow-up (2)"],
    "canonical labels and order, without zero or filtered-out statuses");
  assert.deepEqual(pills(groupFor("muse")).map((pill) => pill.getAttribute("data-acp-timing-state")),
    ["working", "idle"], "pills carry the canonical status tones");
  assert.equal(sessionCount("muse"), "3 sessions");
  assert.deepEqual(totals("mcode"), ["Working / open (1)", "Waiting for follow-up (2)"],
    "fresh and stale idle sessions count as their cards describe them");
  // The header count and the compact expansion come from the same open rows,
  // so they can never disagree.
  const waitingBadge = find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-summary-kind") === "waiting");
  assert.ok(waitingBadge, "the header carries the waiting count");
  const expansionRows = findAll(f.mount, (n) => n.getAttribute("data-acp-activity-mini-row") != null);
  const expansionWaiting = expansionRows.filter((row) => find(row, (n) => n.getAttribute?.("data-acp-activity-mini-status") !== null)
    .getAttribute("data-tone") === "idle").length;
  assert.equal(waitingBadge.textContent, expansionWaiting + " waiting for follow-up",
    "the header waiting count matches the compact expansion");

  const collapsed = groupFor("muse");
  collapsed.open = false; collapsed.fire("toggle");
  await press(/^Show closed \/ unavailable/);
  assert.equal(groupFor("muse"), collapsed);
  assert.equal(collapsed.open, false, "new totals do not reopen a collapsed group");
  assert.deepEqual(totals("muse"), ["Working / open (1)", "Waiting for follow-up (2)", "Completed (1)"]);
  assert.equal(sessionCount("muse"), "4 sessions");

  await press(/^Waiting for follow-up \(/);
  assert.deepEqual(totals("muse"), ["Waiting for follow-up (2)"]);
  assert.equal(sessionCount("muse"), "2 sessions");
  assert.deepEqual(totals("mcode"), ["Waiting for follow-up (2)"]);
  await press(/^Waiting for follow-up \(/);

  await toggle("agent", false);
  await toggle("role", true);
  assert.deepEqual(totals("workhorse"), ["Working / open (2)", "Waiting for follow-up (4)", "Completed (1)"]);

  await toggle("role", false);
  await toggle("agent", true);
  await toggle("status", true);
  for (const group of sessionGroups(f.mount)) {
    const key = JSON.parse(group.getAttribute("data-acp-session-group"));
    assert.equal(pills(group).length, key[key.length - 2] === "status" ? 0 : 1,
      "a status header names its status once; its agent headers still total it");
  }
});

test("Session shortcuts explains what links jump to", async () => {
  const f = fixture({
    childCount: 7,
    turnIds: ["turn-current"],
    turnStatus: "inProgress",
    childData: (index, record) => ({
      ...record,
      originTurnId: index === 1 ? "turn-current" : "turn-older-" + index,
      turnIds: [index === 1 ? "turn-current" : "turn-older-" + index],
      status: "failed",
    }),
  });
  await flush();
  const explain = find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-shortcut-explanation") !== null);
  assert.ok(explain, "Session shortcuts explanation node renders");
  assert.match(explain.textContent, /preserves the current turn, status, role, agent, grouping, and sort selections.*shows the target even when it falls outside the current filters.*opens its page and group.*expands the card.*loads its details/i,
    "explanation accurately describes the preserved-filter shortcut reveal");

});

test("a session shortcut preserves filters and pages a filtered target with normal navigation", async () => {
  const targetId = "child-01";
  const f = fixture({
    childCount: 16,
    turnIds: ["turn-current"],
    turnStatus: "completed",
    childData: (index, record) => ({
      ...record,
      originTurnId: "turn-current",
      turnIds: ["turn-current"],
      status: index === 1 ? "failed" : "running",
    }),
  });
  await flush();
  // The default view includes closed rows. Turn that visibility off so the
  // failed target is outside the status filters while its live shortcut stays
  // present (shortcuts do not depend on the show-closed page filter).
  const showClosed = find(f.mount, (node) => node.tagName === "button" && /^Show closed/.test(node.textContent));
  assert.ok(showClosed, "the show-closed control exists");
  if (showClosed.getAttribute("aria-pressed") !== "false") {
    showClosed.fire("click");
    await flush();
  }
  const sort = find(f.mount, (node) => node.tagName === "select" && node.getAttribute("aria-label") === "Sort ACP sessions");
  const groupAgent = groupChoice(f.mount, "agent");
  const roleInputs = findAll(f.mount, (node) => node.tagName === "input" &&
    node.getAttribute("aria-label")?.startsWith("Include ") && node.getAttribute("data-acp-agent-filter") === null);
  const agentInputs = findAll(f.mount, (node) => node.tagName === "input" &&
    node.getAttribute("data-acp-agent-filter") !== null);
  const recentTurn = find(f.mount, (node) => node.getAttribute("data-acp-scope-filter") === "recent");
  sort.value = "message";
  sort.fire("change");
  await flush();
  groupAgent.checked = true;
  groupAgent.fire("change");
  await flush();
  const shortcut = find(f.mount, (node) => node.getAttribute && node.getAttribute("data-acp-session-link") === targetId);
  assert.ok(shortcut, "the live shortcut remains after filters rerender");
  const before = {
    sort: sort.value,
    groupAgent: groupAgent.checked,
    roles: roleInputs.map((node) => node.checked),
    agents: agentInputs.map((node) => node.checked),
    showClosed: showClosed.getAttribute("aria-pressed"),
    recentTurn: recentTurn.getAttribute("aria-pressed"),
  };
  shortcut.fire("click");
  await flush(40);
  const pageStatus = find(f.mount, (node) => node.getAttribute("data-acp-page-nav-status") !== null);
  const pageNav = find(f.mount, (node) => node.getAttribute("data-acp-page-nav") !== null);
  const newer = find(f.mount, (node) => node.getAttribute("data-acp-page-direction") === "newer");
  const older = find(f.mount, (node) => node.getAttribute("data-acp-page-direction") === "older");
  const targetCard = () => find(f.mount, (node) => node.tagName === "details" &&
    node.getAttribute?.("data-acp-session-card") === targetId);
  assert.match(pageStatus.textContent, /Page 2 of 2 · Sessions 16–16 of 16/,
    "the page and counts include the temporary exception consistently");
  assert.equal(pageNav.hidden, false, "the pager is visible when the exception adds a second page");
  assert.equal(older.hidden, false, "older navigation is visible on the exception page");
  assert.equal(newer.hidden, false, "newer navigation is visible on the exception page");
  assert.equal(older.disabled, true, "the last page cannot go older");
  assert.equal(newer.disabled, false, "the newer page is reachable");
  assert.ok(targetCard(), "the filtered-out target is rendered on page 2");
  assert.equal(targetCard().getAttribute("data-acp-revealed-outside-filters"), "",
    "the target is marked as a temporary filter exception");
  assert.equal(targetCard().open, true, "the shortcut expands the exact target");
  assert.equal(sort.value, before.sort, "sort selection is preserved");
  assert.equal(groupAgent.checked, before.groupAgent, "grouping selection is preserved");
  assert.equal(showClosed.getAttribute("aria-pressed"), before.showClosed, "closed visibility is preserved");
  assert.equal(recentTurn.getAttribute("aria-pressed"), before.recentTurn, "turn selection is preserved");
  assert.deepEqual(roleInputs.map((node) => node.checked), before.roles, "role selections are preserved");
  assert.deepEqual(agentInputs.map((node) => node.checked), before.agents, "agent selections are preserved");
  const heading = find(targetCard(), (node) => node.tagName === "summary");
  assert.equal(currentDocument.activeElement, heading, "the shortcut focuses the target heading");
  f.emitChildChange();
  await flush(40);
  const refreshedTarget = targetCard();
  assert.ok(refreshedTarget, "the exception target survives a rerender");
  assert.equal(currentDocument.activeElement, find(refreshedTarget, (node) => node.tagName === "summary"),
    "focus survives the rerender");
  newer.fire("click");
  await flush(30);
  assert.match(pageStatus.textContent, /Page 1 of 2 · Sessions 1–15 of 16/,
    "newer navigation uses the consistent exception-inclusive list");
  assert.equal(pageNav.hidden, false, "the pager remains visible on page 1");
  assert.equal(older.hidden, false, "older navigation remains visible on page 1");
  assert.equal(newer.hidden, false, "newer navigation remains visible on page 1");
  assert.equal(older.disabled, false, "older navigation is reachable from page 1");
  assert.equal(newer.disabled, true, "the first page cannot go newer");
  assert.equal(targetCard(), null, "the target is off-page on page 1");
  older.fire("click");
  await flush(30);
  assert.ok(targetCard(), "older navigation returns to the exception page");
  assert.equal(pageNav.hidden, false, "the pager is still visible after returning");
  // Any explicit filter/group/sort change retires the temporary exception.
  sort.value = "activity";
  sort.fire("change");
  await flush(30);
  assert.equal(find(f.mount, (node) => node.getAttribute?.("data-acp-revealed-outside-filters") != null), null,
    "the temporary exception marker is cleared after a filter change");
  const summary = find(f.mount, (node) => node.getAttribute("data-acp-filter-summary") !== null);
  assert.doesNotMatch(summary.textContent, /revealed outside current filters/,
    "the exception is removed from page/count state after a filter change");
  assert.equal(targetCard(), null, "the filtered-out target leaves the normal page after cleanup");
});

test("Collapsed Cost breakdown matches sibling CSS geometry, stacks collapsed per-session cost cards, and separates cumulative metric groups", async () => {
  const f = fixture({
    childCount: 3,
    childData: (index, record) => ({
      ...record,
      agentKind: index <= 2 ? "muse" : "pi",
      status: "running",
      modelId: "muse-spark",
      effortId: "high",
      usageUsd: 0.25 * index,
      usageSource: "provider-reported",
      usageTokens: { inputTokens: 100 * index, outputTokens: 50 * index },
      usageSpeed: index === 1 ? { meanTokensPerSecond: 64.5, requestCount: 4 } : undefined,
    }),
  });
  await flush();
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-cost-details\]\{[^}]*padding:0 14px;/, "collapsed cost section keeps zero bottom padding");
  assert.match(css, /\[data-acp-cost-details\]\[open\]\{padding:0 14px 12px\}/, "bottom padding applies only when Cost breakdown opens");

  const byAgent = groupChoice(f.mount, "agent");
  byAgent.checked = true;
  byAgent.fire("change");
  await flush();

  const costCards = findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-cost-card") !== null &&
    ["session", "combined"].includes(n.getAttribute("data-acp-cost-kind")));
  assert.equal(costCards.length, 3);
  costCards.forEach((card) => {
    const body = find(card.children[0], (n) => n.getAttribute && n.getAttribute("data-acp-cost-card-body") !== null);
    assert.ok(body, "collapsed per-session cost card uses stacked body layout");
    assert.deepEqual(body.children.map((row) => row.getAttribute("data-acp-cost-card-row")),
      ["identity", "status", "harness", "cost"]);
    assert.ok(find(body.children[2], (n) => n.getAttribute && n.getAttribute("data-acp-cost-card-model") !== null),
      "harness row carries model/effort");
  });
  const tpsNodes = costCards.map((card) => find(card.children[0], (n) => n.getAttribute && n.getAttribute("data-acp-cost-card-tps") !== null));
  assert.match(tpsNodes[0].textContent, /64\.5 tok\/s/, "measured TPS renders on cost card when reported");
  assert.equal(tpsNodes[1], null, "unmeasured cost card omits TPS badge");
  assert.equal(tpsNodes[2], null, "unmeasured cost card omits TPS badge");
  assert.doesNotMatch(f.mount.textContent, /TPS not reported/, "collapsed cards omit unreported TPS clutter");
  assert.match(css, /\[data-acp-cost-metric-panel\]\{[^}]*border:1px solid/,
    "cumulative metric panels keep visible borders");
  assert.match(css, /\[data-acp-cost-metric-panel\]>\[data-acp-info-field\]\+\[data-acp-info-field\]\{[^}]*border-top:1px solid/,
    "stacked fields inside a metric panel keep a visible separator");
  assert.doesNotMatch(css, /\[data-acp-cost-row\]>\[data-acp-cost-metric=cost\][^}]*border-bottom:1px solid/,
    "obsolete direct-child band rule is gone");
  assert.match(css, /\[data-acp-usage-values\]>\[data-acp-usage-value\]\+\[data-acp-usage-value\]/,
    "cumulative usage metric values keep visual separators without altering textContent");
});

test("The cost breakdown keeps its cards across a poll that finds the same cost, and rebuilds them when the cost changes", async () => {
  const f = fixture({
    childCount: 2,
    childData: (index, record) => ({
      ...record,
      agentKind: "muse",
      status: "succeeded",
      modelId: "muse-spark",
      effortId: "high",
      usageUsd: 0.25 * index,
      usageSource: "provider-reported",
      usageTokens: { inputTokens: 100 * index, outputTokens: 50 * index },
    }),
  });
  await flush();
  const costCards = () => findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-cost-card") !== null);
  const first = costCards();
  assert.ok(first.length > 0, "the cost breakdown renders");
  const firstSession = first.find((card) => card.getAttribute("data-acp-cost-kind") === "session");
  assert.ok(firstSession, "a per-session cost card renders");

  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.equal(costCards().find((card) => card.getAttribute("data-acp-cost-kind") === "session"), firstSession,
    "a poll that reports the same cost keeps the very same cost card node instead of replacing it");
  assert.equal(costCards().length, first.length, "the same cost cards are still rendered");

  // A session reports a new cost. The breakdown has to show it.
  f.children[0].usageUsd = 1.75;
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  const rebuilt = costCards().find((card) => card.getAttribute("data-acp-cost-kind") === "session");
  assert.notEqual(rebuilt, firstSession, "a changed cost rebuilds the cost card");
  assert.match(f.mount.textContent, /1\.7500/, "the new cost reaches the breakdown");
});

test("The cost breakdown rebuilds when a session reports a new provider session id or mode", async () => {
  const f = fixture({
    childCount: 2,
    childData: (index, record) => ({
      ...record,
      agentKind: "muse",
      status: "succeeded",
      modelId: "muse-spark",
      effortId: "high",
      usageUsd: 0.25 * index,
      usageSource: "provider-reported",
      usageTokens: { inputTokens: 100 * index, outputTokens: 50 * index },
    }),
  });
  await flush();
  const costCards = () => findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-cost-card") !== null);
  const sessionCard = () => costCards().find((card) => card.getAttribute("data-acp-cost-kind") === "session");
  const first = sessionCard();
  assert.ok(first, "a per-session cost card renders");
  const scoped = f.children.find((child) => child.childId === first.getAttribute("data-acp-cost-key").replace(/^session:/, ""));
  assert.ok(scoped, "the cost card names a session the fixture listed");

  // A provider session id the row did not show before.
  scoped.providerSessionId = "prov-abc";
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.notEqual(sessionCard(), first, "a new provider session id rebuilds the cost card");
  assert.ok(findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-provider-session-id") === "prov-abc").length > 0,
    "the new provider session id reaches the breakdown");

  // A bound provider session id the row did not show before. The direct id
  // is dropped first, because the row prefers it over the bound one.
  const second = sessionCard();
  delete scoped.providerSessionId;
  scoped.binding = { sessionId: "bound-xyz" };
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.notEqual(sessionCard(), second, "a new bound provider session id rebuilds the cost card");
  assert.ok(findAll(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-provider-session-id") === "bound-xyz").length > 0,
    "the new bound provider session id reaches the breakdown");
});

test("ACP activity disclosure header visually joins expanded body while preserving collapsed pill, focus outline, and counts", async () => {
  const f = fixture({ childCount: 2, turnStatus: "inProgress" });
  await flush();
  const details = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-activity-details") !== null);
  assert.ok(details, "activity disclosure renders");
  assert.equal(details.open, false, "activity disclosure stays collapsed by default");
  scopeButtons(f.mount).find(button => button.textContent.startsWith("Current chat turn")).fire("click");
  await flush();
  const summary = details.children[0];
  assert.ok(find(summary, (n) => n.getAttribute && n.getAttribute("data-acp-summary-kind") === "open"),
    "summary retains open count token");
  const filterRow = find(summary, (n) => n.getAttribute?.("data-acp-summary-row") === "filters");
  assert.ok(!filterRow);
  assert.equal(summary.children.length, 2);
  const [title, lower] = summary.children;
  assert.equal(title.getAttribute("data-acp-summary-kind"), "title");
  assert.equal(lower.getAttribute("data-acp-summary-lower"), "");
  assert.equal(lower.children.length, 1, "the lower row contains only badges when there is no action");
  const [counts] = lower.children;
  assert.equal(counts.getAttribute("data-acp-summary-row"), "counts");
  const countTokens = counts.children;
  assert.deepEqual(countTokens.map((n) => [n.getAttribute("data-acp-summary-kind"), n.textContent]), [
    ["open", "2 active"],
  ]);
  for (const token of countTokens) {
    assert.equal(token.tagName, "span");
    assert.equal(token.getAttribute("tabindex"), null);
  }
  assert.match(summary.getAttribute("aria-label"), /ACP activity, 2 active/);
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-activity-details\]>summary\{[^}]*display:grid;grid-template-columns:auto minmax\(0,1fr\)/,
    "the marker and title use separate columns on the first row");
  assert.match(css, /\[data-acp-activity-details\]>summary>\[data-acp-summary-kind=title\]\{[^}]*white-space:nowrap/);
  assert.match(css, /\[data-acp-activity-details\]\[open\]\{border:1px solid/, "expanded activity details frames header and body together");
  assert.match(css, /\[data-acp-activity-details\]\[open\]>summary\{border-bottom:1px solid/, "expanded summary forms an attached header divider");
  assert.match(css, /\[data-acp-activity-details\]\[open\]>summary:focus-visible\{outline-offset:-2px\}/, "focus outline stays inside the attached header");
  assert.match(css, /\[data-acp-activity-details\]:not\(\[open\]\)>summary\{border:1px solid/, "collapsed state preserves pill border");
  assert.match(css, /\[data-acp-summary-lower\]>\[data-acp-summary-row\]>\[data-acp-summary-kind\]\{[^}]*display:inline-flex;[^}]*border:1px solid [^}]*border-radius:999px;background:transparent/,
    "activity counts render as outlined badges in the lower row");
  assert.match(css, /\[data-acp-summary-kind=turn\]\{color:color-mix\(in srgb,#60a5fa 70%,CanvasText\)\}/);
  assert.match(css, /\[data-acp-summary-kind=open\]\{color:color-mix\(in srgb,#4ade80 70%,CanvasText\)\}/);
  assert.match(css, /\[data-acp-summary-kind=problem\]\{color:color-mix\(in srgb,#fb7185 70%,CanvasText\)\}/);
  assert.match(css, /\[data-acp-summary-lower\]\{[^}]*grid-column:2;[^}]*flex-wrap:wrap/,
    "the lower row starts under the title and lets the action wrap");
  assert.match(css, /\[data-acp-summary-lower\]>\[data-acp-summary-row\]\{[^}]*flex-wrap:wrap/,
    "the badges can wrap within their group");
  assert.match(css, /\[data-acp-activity-more\]\{[^}]*margin:6px 10px 4px;[^}]*border:1px solid [^}]*border-radius:12px/, "activity details sit inset as their own bordered card");
  assert.match(css, /\[data-acp-activity-more\]>summary\{[^}]*padding:11px 14px;[^}]*border:0;border-radius:0;background:transparent/, "the summary is the header inside the one box, not a framed box of its own");
  assert.match(css, /\[data-acp-activity-more\]\[open\]>summary\{border-bottom:1px solid/, "an open box divides its header from its sections");
  assert.match(css, /\[data-acp-activity-body\]\{[^}]*gap:0;margin:0;padding:0;[^}]*border:0;border-radius:0;background:transparent/, "the expanded body adds no second frame");
});

test("collapsed card rows clean effortId empty string, omit unmeasured TPS/filler, wrap narrow timing, and hide raw turn IDs", async () => {
  const f = fixture({
    childCount: 3,
    turnIds: ["fixture-turn-id"],
    turnStatus: "completed",
    childData: (index, record) => {
      if (index === 1) {
        return {
          ...record,
          modelId: "claude-sonnet-4-5",
          effortId: "",
          usageSpeed: { meanTokensPerSecond: 72.4, requestCount: 3, method: "mcode-broker-v1" },
          totalMessages: 2,
        };
      }
      if (index === 2) {
        return {
          ...record,
          originTurnId: "raw-older-turn-id",
          turnIds: ["raw-older-turn-id"],
          modelId: "grok-4.7",
          effortId: "",
          usageSpeed: undefined,
          totalMessages: 0,
        };
      }
      return { ...record, modelId: undefined, effortId: undefined, usageSpeed: undefined };
    },
  });
  await flush();
  const cards = sessionCards(f.mount);
  assert.equal(cards.length, 3);
  const c1Harness = find(cards[0], (n) => n.getAttribute("data-acp-card-row") === "harness");
  const c2Harness = find(cards[1], (n) => n.getAttribute("data-acp-card-row") === "harness");
  const c3Harness = find(cards[2], (n) => n.getAttribute("data-acp-card-row") === "harness");
  assert.equal(find(c1Harness, (n) => n.getAttribute("data-acp-session-model") !== null).textContent, "claude-sonnet-4-5");
  assert.match(find(c1Harness, (n) => n.getAttribute("data-acp-session-tps") !== null).textContent, /72\.4 tok\/s/);
  assert.equal(find(c2Harness, (n) => n.getAttribute("data-acp-session-model") !== null).textContent, "grok-4.7");
  assert.equal(find(c2Harness, (n) => n.getAttribute("data-acp-session-tps") !== null), null, "unmeasured TPS omitted");
  assert.equal(find(c3Harness, (n) => n.getAttribute("data-acp-session-model") !== null).textContent, "Model not saved / Effort not saved");
  assert.equal(find(cards[0], n => n.getAttribute("data-acp-card-row") === "access"), null,
    "access/worktree row is removed from session card headers");
  assert.equal(find(cards[0], n => n.getAttribute("data-acp-card-connection") !== null), null,
    "connection badge is removed from session card headers");
  const timing = find(cards[0], n => n.getAttribute("data-acp-card-row") === "timing");
  const messages = find(cards[0], n => n.getAttribute("data-acp-card-row") === "messages");
  assert.ok(timing);
  assert.ok(messages);
  assert.equal(find(messages, n => n.getAttribute("data-acp-card-details") !== null).textContent, "2 messages");
  assert.equal(find(timing, n => n.getAttribute("data-acp-card-connection") !== null ||
    n.getAttribute("data-acp-card-details") !== null), null);
  const cardBody = find(cards[0], n => n.getAttribute("data-acp-card-body") !== null);
  assert.deepEqual(cardBody.children.map(n => n.getAttribute("data-acp-card-row")),
    ["identity", "status", "harness", "timing", "messages"],
    "expanded message count sits on its own lower line after timing");
  const filterSummary = find(f.mount, (n) => n.getAttribute("data-acp-filter-summary") !== null);
  assert.doesNotMatch(filterSummary.textContent, /raw-older-turn-id|fixture-turn-id/, "filter summary hides raw turn IDs");
  const activitySummary = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-activity-details") !== null).children[0];
  assert.doesNotMatch(activitySummary.textContent, /raw-older-turn-id|fixture-turn-id/);
  assert.doesNotMatch(cards.map((c) => c.children[0].textContent).join(" "), /TPS not reported|Details on expand|raw-older-turn-id|fixture-turn-id/,
    "unmeasured TPS, Details on expand filler, and raw turn IDs are excluded from card summaries");
  assert.match(panelStyle(f.mount), /@container\(max-width:560px\)\{\[data-acp-task-id\] \[data-acp-timing-time\]\{white-space:normal/,
    "narrow panes allow timing timestamps to wrap instead of overflowing");
});

test("startup-before-session and cancellation/connection copy stays truthful to renderer-available fields", async () => {
  const nowIso = new Date().toISOString();
  const f = fixture({
    childCount: 5,
    turnIds: ["turn-current"],
    turnStatus: "inProgress",
    childData: (index, record) => {
      const variants = [
        { childId: "child-01", label: "[critic] Pre-session cancel", status: "cancelled", hasSessionBinding: false, lastActivity: { stage: "recorded", prelaunchInterrupted: true } },
        { childId: "child-02", label: "[critic] Post-session cancel", status: "cancelled", binding: { sessionId: "sess-post" } },
        { childId: "child-03", label: "[critic] List-only cancel", status: "cancelled" },
        { childId: "child-04", label: "[investigator] Starting pending", status: "starting", activityState: "starting", activityObservedAt: nowIso },
        { childId: "child-05", label: "[investigator] Starting with session", status: "starting", activityState: "starting", activityObservedAt: nowIso, providerSessionId: "prov-1" },
      ];
      return { ...record, ...variants[index - 1] };
    },
  });
  await flush();
  const showClosed = find(f.mount, (n) => n.tagName === "button" && /^Show closed \/ unavailable/.test(n.textContent));
  if (showClosed) { showClosed.fire("click"); await flush(); }

  const cardStatus = (id) => find(find(f.mount, (n) => n.getAttribute("data-acp-session-card") === id),
    (n) => n.getAttribute("data-acp-card-status") !== null).textContent;
  const cardTiming = (id) => find(find(f.mount, (n) => n.getAttribute("data-acp-session-card") === id),
    (n) => n.getAttribute("data-acp-card-row") === "timing").textContent;
  const linkBadge = (id) => find(find(f.mount, (n) => n.getAttribute("data-acp-session-link") === id),
    (n) => n.getAttribute("data-acp-session-status") !== null).textContent;

  assert.equal(cardStatus("child-01"), "cancelled before session");
  assert.match(cardTiming("child-01"), /Cancelled before ACP session created/);
  assert.doesNotMatch(cardTiming("child-01"), /connection closed/i);
  assert.equal(linkBadge("child-01"), " · Cancelled · before session");

  assert.equal(cardStatus("child-02"), "cancelled · session closed");
  assert.match(cardTiming("child-02"), /Cancelled; connection closed/);
  assert.equal(linkBadge("child-02"), " · Closed · cancelled");

  assert.equal(cardStatus("child-03"), "cancelled");
  assert.match(cardTiming("child-03"), /Cancelled; connection status not stored/);
  assert.doesNotMatch(cardTiming("child-03"), /connection closed/i);

  assert.equal(cardStatus("child-04"), "starting · ACP session pending");
  assert.match(cardTiming("child-04"), /Starting ACP session/);
  assert.equal(cardStatus("child-05"), "session starting");
  assert.match(cardTiming("child-05"), /Starting ACP session turn/);
});

test("a poll re-reads an open session card awaiting an uncertain follow-up messageId even with Resume collapsed and fresh host clones", async () => {
  const sharedFollowUps = { items: [] };
  const sent = [];
  const f = fixture({
    childCount: 1,
    childData: (_index, record) => ({ ...record, targetMode: "read-only", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, targetMode: "read-only", binding: { sessionId: detail.childId } }),
  });
  const origRead = f.bridge.read.bind(f.bridge);
  f.bridge.read = async (params) => {
    const res = await origRead(params);
    if (res && res.child) res.child.followUps = { items: sharedFollowUps.items.map((it) => ({ ...it })) };
    return res;
  };
  f.bridge.sendGrantedFollowUp = async (payload) => {
    sent.push(payload);
    return sent.length === 1
      ? { childId: payload.childId, messageId: "m-poll-keyed", delivery: "invoked-unconfirmed", uncertain: true }
      : { childId: payload.childId, messageId: "m-poll-next", delivery: "response-observed" };
  };
  const card = await revealOpenSession(f);
  const resumeDetails = find(f.mount, (node) => node.getAttribute?.("data-acp-resume-details") !== null);
  assert.ok(resumeDetails, "the resume section is present");
  resumeDetails.open = false;

  const draft = find(card, (node) => node.tagName === "textarea");
  draft.value = "Follow up once";
  draft.fire("input");
  await flush(5);
  followUpSend(card).fire("click");
  await flush(20);
  assert.equal(sent.length, 1);
  assert.equal(followUpSend(card).disabled, true);

  const readsBefore = f.bridge.reads;
  sharedFollowUps.items.push({ messageId: "m-poll-keyed", state: "delivered" });
  for (let i = 0; i < 4; i++) f.fireTimer();
  await flush(60);

  assert.ok(f.bridge.reads > readsBefore, "the poll issues a fresh exact read while awaiting uncertain messageId");
  assert.equal(draft.value, "", "settled host evidence clears the retained draft");
  assert.equal(followUpSend(card).disabled, true);

  draft.value = "Follow up once";
  draft.fire("input");
  await flush(5);
  assert.equal(followUpSend(card).disabled, false, "settled evidence releases Send for the next deliberate follow-up");
  followUpSend(card).fire("click");
  await flush(20);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[1].idempotencyKey, sent[0].idempotencyKey, "the settled attempt retires its key");
});

test("Group by status agrees with card freshness across 45s expiry and successful/failed list refreshes while preserving recovery and closed evidence", async () => {
  const baseNow = Date.now();
  const initialIso = new Date(baseNow - 1000).toISOString();
  const f = fixture({
    childCount: 7,
    turnStatus: "inProgress",
    manualClock: true,
    childData: (index, record) => {
      const states = [
        { childId: "child-01", label: "[workhorse] Working", status: "running", activityState: "working", activityObservedAt: initialIso },
        { childId: "child-02", label: "[planner] Fresh Idle", status: "running", activityState: "idle", activityObservedAt: initialIso },
        { childId: "child-03", label: "[architect] Wait Followup", status: "running", activityState: "unknown", progress: { status: "idle" }, activityObservedAt: initialIso },
        { childId: "child-04", label: "[critic] Recovering", status: "running", automaticResume: { status: "attempting", attempts: 1, maxAttempts: 5 } },
        { childId: "child-05", label: "[workhorse] Failed", status: "failed" },
        { childId: "child-06", label: "[code-reviewer] Done", status: "succeeded" },
        { childId: "child-07", label: "[investigator] Cancelled", status: "cancelled" },
      ];
      return { ...record, ...states[index - 1] };
    },
  });
  await flush();
  const statusGroupToggle = groupChoice(f.mount, "status");
  statusGroupToggle.checked = true;
  statusGroupToggle.fire("change");
  const showClosedBtn = find(f.mount, (n) => n.tagName === "button" && /^Show closed \/ unavailable/.test(n.textContent));
  showClosedBtn.fire("click");
  await flush();

  const statusGroupFor = (key) => find(f.mount, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-group-status") === key);
  const groupCardIds = (key) => {
    const group = statusGroupFor(key);
    return group ? sessionCards(group).map((c) => c.getAttribute("data-acp-session-card")).sort() : [];
  };
  const cardTimingNode = (id) => {
    const card = find(f.mount, (n) => n.getAttribute("data-acp-session-card") === id);
    assert.ok(card, "session card renders for " + id);
    const timingRow = find(card, (n) => n.getAttribute("data-acp-card-row") === "timing");
    return find(timingRow, (n) => n.getAttribute("data-acp-timing-state") !== null);
  };
  const assertPreservedBuckets = () => {
    assert.deepEqual(groupCardIds("recovering"), ["child-04"]);
    assert.deepEqual(groupCardIds("failed"), ["child-05"]);
    assert.deepEqual(groupCardIds("succeeded"), ["child-06"]);
    assert.deepEqual(groupCardIds("cancelled"), ["child-07"]);
    assert.equal(cardTimingNode("child-04").getAttribute("data-acp-timing-state"), "recovering");
    assert.equal(cardTimingNode("child-05").getAttribute("data-acp-timing-state"), "failed");
    assert.equal(cardTimingNode("child-06").getAttribute("data-acp-timing-state"), "succeeded");
    assert.equal(cardTimingNode("child-07").getAttribute("data-acp-timing-state"), "cancelled");
  };

  assert.deepEqual(groupCardIds("working"), ["child-01"]);
  assert.deepEqual(groupCardIds("idle"), ["child-02"]);
  assert.deepEqual(groupCardIds("waiting"), ["child-03"]);
  assert.equal(statusGroupFor("stale"), null);
  assert.equal(cardTimingNode("child-01").getAttribute("data-acp-timing-state"), "working");
  assert.equal(cardTimingNode("child-02").getAttribute("data-acp-timing-state"), "idle");
  assert.doesNotMatch(cardTimingNode("child-03").textContent, /Activity status stale/);
  assertPreservedBuckets();

  // Expire observations past 45s while the next list refresh succeeds with the old timestamps.
  const refresh = find(f.mount, (n) => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh ACP activity");
  const goodList = f.bridge.list;
  f.advanceClock(46000);
  refresh.fire("click");
  await flush();

  assert.equal(statusGroupFor("working"), null, "expired working observation leaves Working / open after successful list refresh");
  assert.equal(statusGroupFor("idle"), null, "expired idle observation leaves Idle after successful list refresh");
  assert.equal(statusGroupFor("waiting"), null, "expired idle/waiting observation leaves Waiting for follow-up after successful list refresh");
  assert.deepEqual(groupCardIds("stale"), ["child-01", "child-02", "child-03"]);
  assert.equal(find(statusGroupFor("stale"), (n) => n.getAttribute("data-acp-status-group-label") === "stale")?.textContent, "Open · status stale");
  for (const id of ["child-01", "child-02", "child-03"]) {
    assert.equal(cardTimingNode(id).getAttribute("data-acp-timing-state"), "stale");
    assert.match(cardTimingNode(id).textContent, /Activity status stale/);
  }
  assertPreservedBuckets();

  // Fresh timestamps from a successful refresh restore live buckets.
  const refreshedIso = new Date(baseNow + 45000).toISOString();
  for (let i = 0; i < 3; i++) f.children[i].activityObservedAt = refreshedIso;
  refresh.fire("click");
  await flush();
  assert.deepEqual(groupCardIds("working"), ["child-01"]);
  assert.deepEqual(groupCardIds("idle"), ["child-02"]);
  assert.deepEqual(groupCardIds("waiting"), ["child-03"]);
  assert.equal(statusGroupFor("stale"), null);

  // A failed list refresh immediately invalidates live operational buckets in favor of stale while keeping closed/recovery evidence.
  f.bridge.list = async () => ({ error: "host unavailable" });
  refresh.fire("click");
  await flush();
  assert.equal(statusGroupFor("working"), null, "failed list refresh removes Working / open");
  assert.equal(statusGroupFor("idle"), null, "failed list refresh removes Idle");
  assert.equal(statusGroupFor("waiting"), null, "failed list refresh removes Waiting for follow-up");
  assert.deepEqual(groupCardIds("stale"), ["child-01", "child-02", "child-03"]);
  for (const id of ["child-01", "child-02", "child-03"]) {
    assert.equal(cardTimingNode(id).getAttribute("data-acp-timing-state"), "stale");
    assert.match(cardTimingNode(id).textContent, /Activity status stale/);
  }
  assertPreservedBuckets();

  // Advancing past 45s after a failed refresh keeps stale open buckets and preserved recovery/closed buckets.
  f.advanceClock(46000);
  refresh.fire("click");
  await flush();
  assert.equal(statusGroupFor("working"), null);
  assert.equal(statusGroupFor("idle"), null);
  assert.equal(statusGroupFor("waiting"), null);
  assert.deepEqual(groupCardIds("stale"), ["child-01", "child-02", "child-03"]);
  assertPreservedBuckets();

  // Recovery on a subsequent successful list refresh with fresh observations restores live grouping.
  const recoveredIso = new Date(baseNow + 91000).toISOString();
  for (let i = 0; i < 3; i++) f.children[i].activityObservedAt = recoveredIso;
  f.bridge.list = goodList;
  refresh.fire("click");
  await flush();
  assert.deepEqual(groupCardIds("working"), ["child-01"]);
  assert.deepEqual(groupCardIds("idle"), ["child-02"]);
  assert.deepEqual(groupCardIds("waiting"), ["child-03"]);
  assert.equal(statusGroupFor("stale"), null);
});

test("Estimated, measured, and live TPS badge text, hover copy, and DOM state agree across Activity and Cost cards", async () => {
  const nowIso = new Date().toISOString();
  const f = fixture({
    childCount: 4,
    turnIds: ["turn-current"],
    turnStatus: "inProgress",
    childData: (index, record) => {
      if (index === 1) {
        return {
          ...record, agentKind: "mcode", status: "completed",
          usageUsd: 0.4, usageSource: "estimated", usageObservedAt: "2026-11-18T12:00:00.000Z",
          usageSpeed: { meanTokensPerSecond: 72.4, requestCount: 3, method: "mcode-broker-v1", observedAt: "2026-11-18T12:00:00.000Z" },
        };
      }
      if (index === 2) {
        return {
          ...record, agentKind: "mcode", status: "completed",
          usageUsd: 0.2, usageSource: "estimated", usageObservedAt: "2026-11-18T12:00:00.000Z",
        };
      }
      if (index === 3) {
        return {
          ...record, agentKind: "muse", status: "completed",
          usageUsd: 0.3, usageSource: "provider-reported", usageObservedAt: "2026-11-18T12:00:00.000Z",
          usageSpeed: { meanTokensPerSecond: 58.2, requestCount: 2, observedAt: "2026-11-18T12:00:00.000Z" },
        };
      }
      return {
        ...record, agentKind: "deepseek", status: "running", activityState: "working", activityObservedAt: nowIso,
        usageUsd: 0.1, usageSource: "estimated", usageObservedAt: "2026-11-18T12:00:00.000Z",
        usageSpeed: { meanTokensPerSecond: 40.0, requestCount: 1, observedAt: "2026-11-18T12:00:00.000Z" },
        usageLive: {
          observedAt: "2026-11-18T12:00:10.000Z",
          speed: { meanTokensPerSecond: 91.5, requestCount: 1, observedAt: "2026-11-18T12:00:10.000Z" },
        },
      };
    },
  });
  await flush();

  const showClosed = find(f.mount, (n) => n.tagName === "button" && /^Show closed \/ unavailable/.test(n.textContent));
  showClosed.fire("click");
  const byAgent = groupChoice(f.mount, "agent");
  byAgent.checked = true;
  byAgent.fire("change");
  await flush();

  const costDetails = find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-cost-details") !== null);
  costDetails.open = true;
  const collapseCost = find(costDetails, (n) => n.tagName === "button" && n.textContent === "Collapse all");
  collapseCost.fire("click");
  await flush();

  const activityCard = (childId) => find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-session-card") === childId);
  const costCard = (childId) => find(costDetails, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-cost-card") !== null && n.getAttribute("data-acp-cost-key") === "session:" + childId);
  const activityTps = (childId) => find(activityCard(childId).children[0], (n) => n.getAttribute && n.getAttribute("data-acp-session-tps") !== null);
  const costTps = (childId) => find(costCard(childId).children[0], (n) => n.getAttribute && n.getAttribute("data-acp-cost-card-tps") !== null);

  function assertAgreedTps(childId, expectedText, expectedDomState, expectedTitle) {
    const aCard = activityCard(childId);
    const cCard = costCard(childId);
    assert.ok(aCard && cCard, childId + " renders both Activity and Cost cards");
    assert.equal(aCard.open, false, childId + " Activity card stays collapsed");
    assert.equal(cCard.open, false, childId + " Cost card stays collapsed");
    const aBadge = activityTps(childId);
    const cBadge = costTps(childId);
    assert.ok(aBadge && cBadge, childId + " renders TPS badges on both cards");
    assert.equal(aBadge.textContent, expectedText);
    assert.equal(cBadge.textContent, expectedText);
    assert.equal(aBadge.getAttribute("data-acp-tps-state"), expectedDomState);
    assert.equal(cBadge.getAttribute("data-acp-tps-state"), expectedDomState);
    assert.equal(aBadge.title, expectedTitle);
    assert.equal(cBadge.title, expectedTitle);
  }

  assertAgreedTps("child-01", "72.4 tok/s (est.)", "estimated", "Estimated mean output rate across 3 requests");
  assert.ok(costCard("child-02"), "unmeasured mcode session still renders its Cost card");
  assert.equal(activityTps("child-02"), null, "unmeasured mcode session omits Activity TPS badge");
  assert.equal(costTps("child-02"), null, "unmeasured mcode session omits Cost TPS badge");
  assertAgreedTps("child-03", "58.2 tok/s", "measured", "Measured mean output rate across 2 requests");
  assertAgreedTps("child-04", "91.5 tok/s (live)", "live", "Live mean output rate across 1 request");

  // Once a newer settled speed arrives, both card types transition together from live to measured.
  f.children[3] = {
    ...f.children[3],
    status: "completed",
    activityState: "idle",
    usageObservedAt: "2026-11-18T12:00:20.000Z",
    usageSpeed: { meanTokensPerSecond: 84.0, requestCount: 2, observedAt: "2026-11-18T12:00:20.000Z" },
  };
  find(f.mount, (n) => n.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
  await flush();
  assertAgreedTps("child-04", "84.0 tok/s", "measured", "Measured mean output rate across 2 requests");
});

test("resume sends saved child runtimeRevision and catalogRevision ahead of refreshed inventory", async () => {
  const newRevision = "b".repeat(64);
  const newCatalog = "c".repeat(64);
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, targetMode: "read-only", status: "failed",
      modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, targetMode: "read-only", status: "failed",
      binding: { sessionId: detail.childId },
      catalogRevision: revision, runtimeRevision: revision }),
  });
  f.bridge.agents[0].runtimeRevision = newRevision;
  f.bridge.agents[0].catalogRevision = newCatalog;
  const sent = [];
  f.bridge.send = async (payload) => {
    sent.push(payload);
    return { childId: payload.resumeChildId, resumed: true, status: "running" };
  };
  const card = await revealClosedSession(f);
  const resume = find(card, (node) => node.getAttribute?.("data-acp-action-resume") != null);
  assert.equal(resume.disabled, false, resume.title);
  resume.fire("click");
  await flush(10);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].agentConfig.runtimeRevision, revision,
    "saved child runtimeRevision is sent instead of the upgraded inventory revision");
  assert.equal(sent[0].agentConfig.catalogRevision, revision,
    "saved child catalogRevision is retained ahead of upgraded inventory");
});

test("resume falls back to current upgraded config when saved child revisions are omitted", async () => {
  const newRevision = "d".repeat(64);
  const newCatalog = "e".repeat(64);
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, targetMode: "read-only", status: "failed",
      modelId: "minimax-code", effortId: "high" }),
    detailData: ({ catalogRevision: _catalogRevision, runtimeRevision: _runtimeRevision, ...detail }) => ({
      ...detail, targetMode: "read-only", status: "failed", binding: { sessionId: detail.childId } }),
  });
  f.bridge.agents[0].runtimeRevision = newRevision;
  f.bridge.agents[0].catalogRevision = newCatalog;
  const sent = [];
  f.bridge.send = async (payload) => {
    sent.push(payload);
    return { childId: payload.resumeChildId, resumed: true, status: "running" };
  };
  const card = await revealClosedSession(f);
  const resume = find(card, (node) => node.getAttribute?.("data-acp-action-resume") != null);
  assert.equal(resume.disabled, false, resume.title);
  resume.fire("click");
  await flush(10);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].agentConfig.runtimeRevision, newRevision,
    "when saved revisions are absent, resume falls back to current inventory revision");
  assert.equal(sent[0].agentConfig.catalogRevision, newCatalog,
    "when saved revisions are absent, resume falls back to current catalog revision");
});

test("reopened card clears delivered banner on retained failure or recovery and blocks follow-up while recovering", async () => {
  let stateMode = "failed";
  const buildState = () => stateMode === "reopened-clean"
    ? { status: "running" }
    : stateMode === "retained-failed"
      ? { status: "running", turnStatus: "failed", needsAttention: true }
      : stateMode === "recovering-running"
        ? { status: "running", automaticResume: { status: "attempting", attempts: 1, maxAttempts: 5 } }
        : { status: "failed" };
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({
      ...record,
      targetMode: "read-only",
      modelId: "minimax-code",
      effortId: "high",
      ...buildState(),
    }),
    detailData: (detail) => ({
      ...detail,
      targetMode: "read-only",
      binding: { sessionId: detail.childId },
      ...buildState(),
    }),
  });
  const baseChild = { ...f.children[0] };
  const origRead = f.bridge.read.bind(f.bridge);
  const applyMode = (mode) => {
    stateMode = mode;
    f.children[0] = { ...baseChild, ...buildState() };
  };
  f.bridge.read = async (params) => {
    const res = await origRead(params);
    if (!res?.child) return res;
    const { turnStatus: _t, needsAttention: _n, automaticResume: _a, ...rest } = res.child;
    return { ...res, child: { ...rest, ...buildState() } };
  };
  f.bridge.send = async (payload) => {
    applyMode("reopened-clean");
    return { childId: payload.resumeChildId, resumed: true, status: "running" };
  };
  const card = await revealClosedSession(f);
  const resumeBtn = find(card, (node) => node.getAttribute?.("data-acp-action-resume") != null);
  assert.equal(resumeBtn.disabled, false);
  resumeBtn.fire("click");
  await flush(20);
  const resumeResult = find(card, (node) => node.getAttribute?.("data-acp-resume-status") !== null);
  assert.ok(resumeResult);
  assert.equal(resumeResult.getAttribute("data-acp-send-state"), "delivered");
  assert.match(resumeResult.textContent, /Session reopened/);

  const pollCycle = async () => {
    for (let i = 0; i < 4; i++) f.fireTimer();
    await flush(40);
  };
  await pollCycle();
  assert.equal(resumeResult.getAttribute("data-acp-send-state"), "delivered");

  const draft = find(card, (node) => node.tagName === "textarea");
  const sendBtn = find(card, (node) => node.tagName === "button" && node.textContent === "Send follow-up to this child");
  const sendReason = find(card, (node) => node.getAttribute?.("data-acp-send-reason") !== null);
  assert.ok(draft && sendBtn && sendReason);
  draft.value = "Follow up on reopened session";
  draft.fire("input");
  await flush(10);
  assert.equal(sendBtn.disabled, false);

  applyMode("retained-failed");
  await pollCycle();
  assert.equal(resumeResult.getAttribute("data-acp-send-state"), "");
  assert.equal(resumeResult.textContent, "");

  resumeResult.setAttribute("data-acp-send-state", "delivered");
  resumeResult.textContent = "Session reopened; ready for a follow-up.";
  applyMode("recovering-running");
  await pollCycle();
  assert.equal(resumeResult.getAttribute("data-acp-send-state"), "");
  assert.equal(resumeResult.textContent, "");
  assert.equal(sendBtn.disabled, true);
  assert.match(sendReason.textContent, /Automatic recovery is in progress/i);

  const f2 = fixture({
    childCount: 1,
    childData: (_, record) => ({
      ...record,
      targetMode: "read-only",
      status: "failed",
      modelId: "minimax-code",
      effortId: "high",
      automaticResume: { status: "attempting", attempts: 1, maxAttempts: 5 },
    }),
    detailData: (detail) => ({
      ...detail,
      targetMode: "read-only",
      status: "failed",
      binding: { sessionId: detail.childId },
      automaticResume: { status: "attempting", attempts: 1, maxAttempts: 5 },
    }),
  });
  await flush(20);
  const resumeDetails = find(f2.mount, (node) => node.tagName === "details" && node.getAttribute("data-acp-resume-details") !== null);
  resumeDetails.open = true;
  resumeDetails.fire("toggle");
  await flush(40);
  const row = find(f2.mount, (node) => node.getAttribute?.("data-acp-resume-row") !== null);
  const rowReason = find(row, (node) => node.getAttribute?.("data-acp-resume-reason") !== null);
  assert.equal(rowReason.textContent, "Session recovery in progress.");
  assert.equal(rowReason.getAttribute("data-acp-resume-severity"), "warning");
});

test("Session filters grid, aligned toolbars, container spacing, and fresh closed Cost breakdown defaults hold across refreshes", async () => {
  const f = fixture({
    childCount: 3,
    turnIds: ["turn-current"],
    turnStatus: "inProgress",
    childData: (index, record) => ({
      ...record,
      agentKind: index <= 2 ? "muse" : "pi",
      label: (index === 1 ? "[workhorse] " : "[investigator] ") + "Session " + index,
      originTurnId: index === 3 ? "turn-older" : "turn-current",
      turnIds: [index === 3 ? "turn-older" : "turn-current"],
      status: "running",
      usageUsd: 0.2 * index,
      usageSource: "provider-reported",
    }),
  });
  await flush();

  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-toolbar-row=scope\] \[data-acp-scope-filters\],\[data-acp-task-id\] \[data-acp-toolbar-row=status\]\{[^}]*display:grid;[^}]*grid-template-columns:repeat\(auto-fill,minmax\(min\(100%,205px\),1fr\)\)/,
    "Turn and source and Status share a restrained uniform grid");
  assert.match(css, /\[data-acp-toolbar-row=status\]>button,\[data-acp-task-id\] \[data-acp-toolbar-row=scope\] \[data-acp-scope-filters\]>button\{[^}]*width:100%;[^}]*min-height:\d+px/,
    "Session filter buttons fill uniform grid tracks without shifting sibling controls");
  assert.match(css, /@container\(max-width:300px\)\{[^}]*\[data-acp-toolbar-row=scope\] \[data-acp-scope-filters\],\[data-acp-task-id\] \[data-acp-toolbar-row=status\]\{grid-template-columns:minmax\(0,1fr\)\}/,
    "narrow containers stack Turn and source and Status controls cleanly");
  assert.match(css, /\[data-acp-role-filters\]>summary,\[data-acp-task-id\] \[data-acp-agent-filters\]>summary\{[^}]*border:1px solid/,
    "Roles and Agents disclosure triggers share compact pill framing");
  assert.match(css, /\[data-acp-cost-toolbar\] \{[^}]*padding-inline:0;/,
    "Cost breakdown toolbar removes nested horizontal inset");
  assert.match(css, /\[data-acp-activity-toolbar\]\{margin:0;padding:0\}/,
    "Sessions toolbar removes nested horizontal inset");
  assert.match(css, /\[data-acp-cost-group-items\] \{[^}]*padding:12px var\(--acp-cost-inset,14px\) 14px;/,
    "grouped and All sessions cost lists keep clear internal top and side spacing");
  assert.match(css, /\[data-acp-session-group-body\]\{gap:10px;padding:12px 14px 14px\}/,
    "grouped session lists keep clear internal top and side spacing");
  assert.match(css, /details\[data-acp-cost-card\] \{ display:block;/,
    "expanded cost cards keep contents below their header");

  const filterGrid = find(f.mount, (n) => n.getAttribute?.("data-acp-filter-grid") !== null);
  assert.ok(filterGrid, "the Sessions filter grid renders");
  const filterGroups = findAll(filterGrid, (n) => n.getAttribute?.("data-acp-filter-group") !== null);
  assert.deepEqual(filterGroups.map((g) => g.children[0].textContent),
    ["Turn and source", "Status", "Last activity", "Roles", "Agents", "Group by", "Sort"]);

  const lastActivityGroup = find(f.mount,
    (n) => n.getAttribute?.("data-acp-last-activity-filters") !== null);
  assert.ok(lastActivityGroup, "the Last activity choices render as one visible group");
  assert.equal(lastActivityGroup.getAttribute("role"), "radiogroup");
  assert.equal(lastActivityGroup.getAttribute("aria-label"), "Last activity");
  assert.deepEqual([...lastActivityGroup.children].map((label) => label.textContent),
    ["Any time", "Last 6 hours", "Last 12 hours", "Last 24 hours", "Older than 1 day"]);
  const lastActivityRadios = findAll(lastActivityGroup,
    (n) => n.tagName === "input" && n.type === "radio");
  assert.equal(lastActivityRadios.length, 5, "every checklist choice is a radio control");
  assert.deepEqual(lastActivityRadios.filter((input) => input.checked === true).map((input) => input.value),
    ["any"], "Any time is the single checked default");
  assert.match(css, /\[data-acp-last-activity-filters\]\{[^}]*display:grid/,
    "the Last activity checklist shares the filter grid");
  assert.match(css, /\[data-acp-last-activity-filters\] label\[data-acp-filter-chip\]\{[^}]*min-height:32px/,
    "the Last activity choices use the shared checklist treatment");

  const costDetails = find(f.mount, (n) => n.getAttribute?.("data-acp-cost-details") !== null);
  costDetails.open = true;
  const costCards = () => findAll(costDetails, (n) => n.tagName === "details" && n.getAttribute?.("data-acp-cost-card") !== null);
  const costStatus = () => find(costDetails, (n) => n.getAttribute?.("data-acp-cost-status") !== null).textContent;

  // Ungrouped ("All sessions") fresh first open: every inner card defaults closed.
  assert.ok(costCards().length >= 4);
  assert.ok(costCards().every((card) => card.open === false), "All sessions aggregate and inner session cards default closed");
  assert.equal(costStatus(), `0 of ${costCards().length} cost cards expanded`);

  // Grouping by role also starts closed on all newly created group cards.
  const byRole = groupChoice(f.mount, "role");
  byRole.checked = true;
  byRole.fire("change");
  await flush();
  assert.ok(costCards().every((card) => card.open === false), "grouped cost cards default closed on fresh first open");
  assert.equal(costStatus(), `0 of ${costCards().length} cost cards expanded`);

  // Opening one group and one session persists across activity refresh.
  const sessionCard = costCards().find((c) => ["session", "combined"].includes(c.getAttribute("data-acp-cost-kind")));
  const roleCard = costCards().find((c) => c.getAttribute("data-acp-cost-kind") === "role" && Boolean(find(c, (n) => n === sessionCard)));
  assert.ok(roleCard && sessionCard, "grouped role breakdown includes an enclosing role card and inner session card");
  roleCard.open = true;
  roleCard.fire("toggle");
  sessionCard.open = true;
  sessionCard.fire("toggle");
  await flush();
  find(f.mount, (n) => n.getAttribute?.("aria-label") === "Refresh ACP activity").fire("click");
  await flush();
  const reopenedRole = costCards().find((c) => c.getAttribute("data-acp-cost-key") === roleCard.getAttribute("data-acp-cost-key"));
  const reopenedSession = costCards().find((c) => c.getAttribute("data-acp-cost-key") === sessionCard.getAttribute("data-acp-cost-key"));
  assert.equal(reopenedRole.open, true, "explicit group open state persists across activity refresh");
  assert.equal(reopenedSession.open, true, "explicit inner session open state persists across activity refresh");
  assert.ok(costCards().some((c) => c.open === false), "untouched cost cards remain closed across refresh");

  // Expand all / Collapse all persist across refresh as well.
  const expandCost = find(costDetails, (n) => n.tagName === "button" && n.textContent === "Expand all");
  const collapseCost = find(costDetails, (n) => n.tagName === "button" && n.textContent === "Collapse all");
  expandCost.fire("click");
  await flush();
  assert.ok(costCards().every((card) => card.open === true));
  find(f.mount, (n) => n.getAttribute?.("aria-label") === "Refresh ACP activity").fire("click");
  await flush();
  assert.ok(costCards().every((card) => card.open === true), "Expand all persists across refresh");
  collapseCost.fire("click");
  await flush();
  assert.ok(costCards().every((card) => card.open === false), "Collapse all closes all cost cards");
});

test("collapsed session and per-session cost cards recalibrate readable summary density without header access line while keeping resume toolbar distinct", async () => {
  const f = fixture({ childCount: 2, turnIds: ["turn-current"], turnStatus: "inProgress" });
  await flush();

  const css = panelStyle(f.mount);
  const sharedPrefix = "\\[data-acp-task-id\\] :is\\(details\\[data-acp-session-card\\],details\\[data-acp-cost-card\\]:is\\(\\[data-acp-cost-kind=session\\],\\[data-acp-cost-kind=combined\\]\\)\\):not\\(\\[open\\]\\)";
  assert.doesNotMatch(css, /data-acp-card-row=access|data-acp-card-connection/,
    "access/worktree and connection selectors are removed from session card headers");
  assert.match(css, /details\[data-acp-session-card\]:not\(\[open\]\) \[data-acp-card-body\]\{[^}]*grid-template-areas:'identity status' 'harness harness' 'timing timing'/,
    "collapsed session header eliminates the access row and stacks identity, harness, and timing");
  assert.match(css, /details\[data-acp-session-card\]:not\(\[open\]\) \[data-acp-card-row=messages\],\[data-acp-task-id\] details\[data-acp-session-card\]:not\(\[open\]\) \[data-acp-card-details\]\{display:none\}/,
    "collapsed session header hides the expanded message-count row");
  assert.match(css, /details\[data-acp-session-card\]\[open\] \[data-acp-card-body\]\{[^}]*grid-template-areas:'identity status' 'harness harness' 'timing timing' 'messages messages'/,
    "expanded session header places message count on its own lower row after timing");
  assert.match(css, /\[data-acp-card-row=messages\]\{grid-area:messages;font-size:12px;line-height:1\.4;overflow-wrap:anywhere\}/,
    "expanded message count row uses readable lower-line typography");
  assert.match(css, new RegExp(sharedPrefix + ">summary\\{font-size:13px;line-height:1\\.4;gap:7px\\}"),
    "collapsed session and per-session cost summaries use readable 13px baseline typography");
  assert.match(css, /details\[data-acp-cost-card\]:is\(\[data-acp-cost-kind=session\],\[data-acp-cost-kind=combined\]\):not\(\[open\]\)>\[data-acp-cost-card-summary\]\{padding:12px var\(--acp-cost-inset,14px\);min-height:92px\}/,
    "collapsed per-session cost previews reserve taller vertical room and breathing padding");
  assert.match(css, /details\[data-acp-cost-card\]:is\(\[data-acp-cost-kind=session\],\[data-acp-cost-kind=combined\]\):not\(\[open\]\) \[data-acp-cost-card-body\]\{[^}]*row-gap:6px;column-gap:10px/,
    "collapsed per-session cost previews widen vertical body rhythm");
  assert.match(css, new RegExp(sharedPrefix + " :is\\(\\[data-acp-card-row=identity\\],\\[data-acp-cost-card-row=identity\\]\\)\\{font-size:13\\.5px;line-height:1\\.35\\}"),
    "collapsed identity rows keep readable 13.5px headings");
  assert.match(css, new RegExp(sharedPrefix + " :is\\(\\[data-acp-card-role\\],\\[data-acp-cost-card-role\\]\\)\\{font-size:11px;line-height:1\\.25;padding:1px 6px\\}"),
    "collapsed role badges use readable 11px pills");
  assert.match(css, new RegExp(sharedPrefix + " \\[data-acp-cost-card-task\\]\\{font-size:13px;line-height:1\\.35\\}"),
    "collapsed per-session cost titles keep readable 13px type");
  assert.match(css, new RegExp(sharedPrefix + " :is\\(\\[data-acp-card-row=status\\] \\[data-acp-card-status\\],\\[data-acp-cost-card-row=status\\] \\[data-acp-cost-card-status\\]\\)\\{[^}]*padding:1\\.5px 7px;font-size:11px;line-height:1\\.25"),
    "collapsed status pills use readable 11px sizing");
  assert.match(css, new RegExp(sharedPrefix + " :is\\(\\[data-acp-card-row=harness\\],\\[data-acp-cost-card-row=harness\\]\\)\\{font-size:12px;line-height:1\\.35\\}"),
    "collapsed harness rows stay readable at 12px");
  assert.match(css, new RegExp(sharedPrefix + " :is\\(\\[data-acp-agent-name\\],\\[data-acp-cost-card-agent\\]\\)\\{font-size:12px;line-height:1\\.35\\}"),
    "collapsed session and cost agent labels match 12px");
  assert.match(css, new RegExp(sharedPrefix + " \\[data-acp-card-row=timing\\]\\{[^}]*font-size:11\\.5px;line-height:1\\.35"),
    "collapsed timing row keeps readable 11.5px metadata");
  assert.match(css, new RegExp(sharedPrefix + " \\[data-acp-cost-card-row=cost\\]\\{[^}]*padding-top:6px"),
    "collapsed per-session cost footer keeps 6px divider padding");
  assert.match(css, new RegExp(sharedPrefix + " \\[data-acp-cost-card-cost-label\\]\\{font-size:11px;line-height:1\\.3\\}"),
    "collapsed per-session Known cost label stays readable at 11px");
  assert.match(css, new RegExp(sharedPrefix + " \\[data-acp-cost-card-cost-value\\]\\{font-size:13\\.5px;line-height:1\\.3\\}"),
    "collapsed per-session Known cost value stays prominent at 13.5px");
  assert.match(css, /\[data-acp-session-group-body\]>details\[data-acp-session-card\]:not\(\[open\]\),\[data-acp-task-id\] details\[data-acp-session-card\]:not\(\[open\]\)\{padding:9px 12px\}/,
    "collapsed session card uses compact 9px 12px padding while keeping readable type");
  assert.match(css, /details\[data-acp-session-card\]\[open\]>summary\{padding:10px 12px;margin:0 0 10px;/,
    "expanded session card summary preserves existing padding");
  assert.match(css, /details\[data-acp-session-card\]\[open\] \[data-acp-card-title\]\{font-size:15\.5px;/,
    "expanded session card title preserves full typography");
  assert.match(css, /\[data-acp-card-role\]\{flex:none;font-size:\.8em;padding:2px 6px\}/,
    "expanded role badge retains base .8em font and 2px 6px padding");
  assert.match(css, /\[data-acp-cost-group-name\]\{font-size:14px;font-weight:700/,
    "aggregate cost group headings preserve full 14px typography");
  assert.match(css, /\[data-acp-cost-row\] \[data-acp-cost-metric=cost\]>span\{font-size:16px;font-weight:700\}/,
    "aggregate cost metrics preserve full 16px typography");
  assert.match(css, /\[data-acp-resume-controls\]\{[^}]*background:transparent/,
    "resume controls wrapper stays borderless so scope/group card and action toolbar separate cleanly");
  assert.match(css, /\[data-acp-resume-scope\]\{[^}]*border-radius:10px 10px 0 0/,
    "resume scope forms top half of joined scope and group card");
  assert.match(css, /\[data-acp-resume-group-by\]\{[^}]*border-radius:0 0 10px 10px/,
    "resume group-by forms bottom half of joined scope and group card");
  assert.match(css, /\[data-acp-resume-actions\]\{[^}]*margin-top:10px;[^}]*border-radius:10px/,
    "resume action buttons sit in a visually distinct toolbar below scope and group-by");

  const card = sessionCards(f.mount)[0];
  const role = find(card, (n) => n.getAttribute?.("data-acp-card-role") !== null);
  assert.doesNotMatch(role.style.cssText || "", /font-size|padding/i,
    "role badge relies on CSS rules so collapsed and expanded sizes switch cleanly");
  const resumeActions = find(f.mount, (n) => n.getAttribute?.("data-acp-resume-actions") !== null);
  assert.ok(resumeActions, "resume actions toolbar is rendered in task activity panel");
  assert.equal(resumeActions.getAttribute("role"), "group");
  assert.equal(resumeActions.getAttribute("aria-label"), "Resume session actions");
});

test("one-click Try resume enables reconciliation-required retained isolated session", async () => {
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, childId: "child-recon", targetMode: "isolated-worktree", status: "reconciliation-required", modelId: "minimax-code", effortId: "high", recoveryPending: true }),
    detailData: (detail) => ({ ...detail, childId: "child-recon", targetMode: "isolated-worktree", status: "reconciliation-required", target: "/worktrees/child-recon", worktree: { path: "/worktrees/child-recon", lifecycleState: "active", creatorChildId: "child-recon", ownerEpoch: 1 }, binding: { sessionId: "sess-recon" }, modelId: "minimax-code", effortId: "high", accessMode: "ordinary", worktreeVerification: "verified", recoveryFence: { reason: "GENERAL_RECONCILIATION_REQUIRED" } }),
  });
  const sent = [];
  f.bridge.send = async (payload) => { sent.push(payload); return { childId: payload.resumeChildId, resumed: true, status: "running" }; };
  const card = await revealClosedSession(f);
  const resumeBtn = find(card, (n) => n.getAttribute?.("data-acp-action-resume") != null);
  assert.equal(resumeBtn.disabled, false, "reconciliation-required retained session must allow Try resume");
  assert.match(resumeBtn.textContent, /Try resume/);
  const reason = find(card, (n) => n.getAttribute?.("data-acp-resume-reason") != null);
  assert.match(reason.textContent, /Try resume/);
  assert.doesNotMatch(reason.textContent, /Ask Codex/);
  resumeBtn.fire("click");
  await flush(20);
  assert.equal(sent.length, 1, "one click must send exactly one resume");
  assert.equal(sent[0].resumeChildId, "child-recon");
  assert.equal(sent[0].message, "", "prompt-free reopen must not replay a failed message");
  const result = find(card, (n) => n.getAttribute?.("data-acp-resume-status") != null);
  assert.equal(result.getAttribute("data-acp-send-state"), "delivered");
});

for (const scenario of ["reopened", "blocked", "refused"]) {
  test(`bound-exceeded follow-up preserves the draft and requires confirmed resume: ${scenario}`, async () => {
    const childId = "fixture-bounded-child";
    const worktree = { path: "/worktrees/bounded", lifecycleState: "active", creatorChildId: childId, ownerEpoch: 1 };
    let reopened = false;
    const session = () => ({
      childId, worktree, targetMode: "isolated-worktree", modelId: "minimax-code", effortId: "high",
      worktreeVerification: "verified", status: reopened ? "running" : "reconciliation-required",
    });
    const f = fixture({
      childCount: 1,
      childData: (_, record) => ({ ...record, ...session() }),
      detailData: detail => ({
        ...detail, ...session(), target: worktree.path, binding: { sessionId: "fixture-binding" },
        recoveryDecision: reopened ? null : {
          schema: 1,
          recoveryClass: "bound-exceeded-partial-output",
          actions: { resume: {
            allowed: scenario !== "blocked",
            reasonCode: scenario === "blocked" ? "output-unreconciled" : "prompt-free-resume-ready",
            manualOnly: true,
          } },
        },
      }),
    });
    const requests = [];
    const read = f.bridge.read.bind(f.bridge);
    f.bridge.read = async (payload) => {
      const result = await read(payload);
      if (!reopened || !result.child) return result;
      return { ...result, child: { ...result.child, ...session(), recoveryDecision: null } };
    };
    f.bridge.sendGrantedFollowUp = undefined;
    f.bridge.send = async (payload) => {
      requests.push(payload);
      if (payload.resumeChildId) {
        if (scenario === "refused") return { error: "The host could not verify cleanup." };
        reopened = true;
        f.children[0] = { ...f.children[0], ...session() };
        return { childId, resumed: true, status: "running" };
      }
      return { childId, continued: true, status: "running" };
    };
    const card = await revealClosedSession(f);
    const draft = cardDraft(card);
    assert.equal(draft.disabled, scenario === "blocked");
    draft.value = "Continue from the saved work.";
    draft.fire("input");
    const resume = find(card, node => node.tagName === "button" && node.textContent === "Resume to send follow-up");
    if (scenario === "blocked") {
      assert.equal(Boolean(resume), false);
      assert.equal(cardSend(card).disabled, true);
      assert.equal(requests.length, 0);
      return;
    }
    assert.equal(resume.disabled, false);
    resume.fire("click");
    await flush(40);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].resumeChildId, childId);
    assert.equal(requests[0].message, "");
    assert.equal(draft.value, "Continue from the saved work.");
    if (scenario === "refused") {
      assert.match(find(card, node => node.getAttribute?.("data-acp-resume-status") != null).textContent, /could not verify cleanup/);
      return;
    }
    const send = cardSend(card);
    assert.equal(send.disabled, false);
    send.fire("click");
    await flush(20);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].childId, childId);
    assert.equal(requests[1].message, "Continue from the saved work.");
    assert.equal(requests[1].reopenChildId, null);
  });
}

test("explicit unresolved hold still blocks manual Try resume with single reason", async () => {
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, childId: "child-held", targetMode: "isolated-worktree", status: "reconciliation-required", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, childId: "child-held", targetMode: "isolated-worktree", status: "reconciliation-required", target: "/worktrees/child-held", worktree: { path: "/worktrees/child-held", lifecycleState: "active", creatorChildId: "child-held", ownerEpoch: 1 }, binding: { sessionId: "sess-held" }, modelId: "minimax-code", effortId: "high", recoveryFence: { reason: "UNRESOLVED" }, worktreeVerification: "verified" }),
  });
  // Host refuses with concrete reason; UI must surface one reason, not duplicate.
  f.bridge.send = async () => ({ error: "prior_writer_unreconciled: prior writer has unresolved output" });
  const card = await revealClosedSession(f);
  const resumeBtn = find(card, (n) => n.getAttribute?.("data-acp-action-resume") != null);
  // Even with fence, manual candidate is enabled to let host decide; after
  // click the concrete hold reason is shown.
  assert.equal(resumeBtn.disabled, false);
  resumeBtn.fire("click");
  await flush(20);
  const result = find(card, (n) => n.getAttribute?.("data-acp-resume-status") != null);
  assert.match(result.textContent, /Resume failed/);
  assert.doesNotMatch(result.textContent, /Ask Codex/);
  // Single readout: guidance hidden when reason present.
  const guidance = find(card, (n) => n.getAttribute?.("data-acp-resume-guidance") != null);
  assert.equal(guidance.hidden, true);
});

test("active live session still disables Try resume", async () => {
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({ ...record, childId: "child-live", targetMode: "isolated-worktree", status: "running", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, childId: "child-live", targetMode: "isolated-worktree", status: "running", target: "/worktrees/child-live", worktree: { path: "/worktrees/child-live", lifecycleState: "active", creatorChildId: "child-live", ownerEpoch: 1 }, binding: { sessionId: "sess-live" }, modelId: "minimax-code", effortId: "high" }),
  });
  const card = await revealClosedSession(f);
  const resumeBtn = find(card, (n) => n.getAttribute?.("data-acp-action-resume") != null);
  assert.equal(resumeBtn.disabled, true, "genuinely active live session must not offer resume");
});

test("manual Try resume fetches exact current evidence when detail is missing and aborts if session is no longer eligible", async () => {
  // 1. Missing detail with active summary worktree fetches exact read first, then resumes same session.
  const okFixture = fixture({
    childCount: 1,
    childData: (_, record) => ({
      ...record,
      childId: "child-unopened",
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      worktree: { path: "/worktrees/child-unopened", lifecycleState: "active", creatorChildId: "child-unopened", ownerEpoch: 1 },
      worktreeVerification: "verified",
      modelId: "minimax-code",
      effortId: "high",
    }),
    detailData: (detail) => ({
      ...detail,
      childId: "child-unopened",
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      target: "/worktrees/child-unopened",
      worktree: { path: "/worktrees/child-unopened", lifecycleState: "active", creatorChildId: "child-unopened", ownerEpoch: 1 },
      worktreeVerification: "verified",
      binding: { sessionId: "sess-unopened" },
      modelId: "minimax-code",
      effortId: "high",
    }),
  });
  const readCalls = [];
  const origRead = okFixture.bridge.read.bind(okFixture.bridge);
  okFixture.bridge.read = async (params) => {
    readCalls.push(params);
    return origRead(params);
  };
  const sent = [];
  okFixture.bridge.send = async (payload) => {
    sent.push(payload);
    return { childId: payload.resumeChildId, resumed: true, status: "running" };
  };
  await flush();
  find(okFixture.mount, (n) => n.tagName === "button" && n.textContent.startsWith("Show closed / unavailable")).fire("click");
  await flush();
  const card = sessionCards(okFixture.mount)[0];
  assert.equal(readCalls.length, 0, "unopened card has not read exact detail yet");
  const resumeBtn = find(card, (n) => n.getAttribute?.("data-acp-action-resume") != null);
  assert.equal(resumeBtn.disabled, false);
  assert.match(resumeBtn.textContent, /Try resume/);
  resumeBtn.fire("click");
  await flush(30);
  assert.ok(readCalls.some((r) => r.childId === "child-unopened" && r.resumePreflight === true),
    "manual Try resume must fetch exact resumePreflight evidence when detail was missing");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].resumeChildId, "child-unopened");
  assert.equal(sent[0].message, "");

  // 2. When exact read reveals the session is actually running (or worktree vanished), abort before sending.
  for (const staleChange of [
    { status: "running", worktree: { path: "/worktrees/child-stale", lifecycleState: "active" } },
    { status: "reconciliation-required", worktree: null, worktreeVerification: "unavailable" },
  ]) {
    const abortFixture = fixture({
      childCount: 1,
      childData: (_, record) => ({
        ...record,
        childId: "child-stale",
        targetMode: "isolated-worktree",
        status: "reconciliation-required",
        worktree: { path: "/worktrees/child-stale", lifecycleState: "active" },
        worktreeVerification: "verified",
        modelId: "minimax-code",
        effortId: "high",
      }),
      detailData: (detail) => ({
        ...detail,
        childId: "child-stale",
        targetMode: "isolated-worktree",
        binding: { sessionId: "sess-stale" },
        modelId: "minimax-code",
        effortId: "high",
        ...staleChange,
      }),
    });
    const abortedReads = [];
    const origAbortRead = abortFixture.bridge.read.bind(abortFixture.bridge);
    abortFixture.bridge.read = async (params) => {
      abortedReads.push(params);
      return origAbortRead(params);
    };
    const abortedSends = [];
    abortFixture.bridge.send = async (payload) => {
      abortedSends.push(payload);
      return { childId: payload.resumeChildId, resumed: true, status: "running" };
    };
    await flush();
    find(abortFixture.mount, (n) => n.tagName === "button" && n.textContent.startsWith("Show closed / unavailable")).fire("click");
    await flush();
    const abortCard = sessionCards(abortFixture.mount)[0];
    const abortBtn = find(abortCard, (n) => n.getAttribute?.("data-acp-action-resume") != null);
    assert.equal(abortBtn.disabled, false);
    abortBtn.fire("click");
    await flush(30);
    assert.equal(abortedReads.some((r) => r.resumePreflight === true), true);
    assert.equal(abortedSends.length, 0, "aborted manual click must never call host.send");
    assert.equal(abortBtn.disabled, true);
    const statusNode = find(abortCard, (n) => n.getAttribute?.("data-acp-resume-status") != null);
    assert.equal(statusNode.getAttribute("data-acp-send-state"), "failed");
    assert.match(statusNode.textContent, /Not resumed/);
  }
});

test("manual Try resume rejects cached worktree when summary drops it and reconciles uncertain outcomes before retry", async () => {
  let summaryWorktree = { path: "/worktrees/child-uncertain", lifecycleState: "active", creatorChildId: "child-uncertain", ownerEpoch: 1 };
  let summaryStatus = "reconciliation-required";
  let detailStatus = "reconciliation-required";
  let readMode = "ok";
  const reads = [];
  const sends = [];

  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({
      ...record,
      childId: "child-uncertain",
      targetMode: "isolated-worktree",
      status: summaryStatus,
      worktree: summaryWorktree,
      worktreeVerification: summaryWorktree ? "verified" : "unavailable",
      modelId: "minimax-code",
      effortId: "high",
    }),
    detailData: (detail) => ({
      ...detail,
      childId: "child-uncertain",
      targetMode: "isolated-worktree",
      status: detailStatus,
      target: "/worktrees/child-uncertain",
      worktree: { path: "/worktrees/child-uncertain", lifecycleState: "active", creatorChildId: "child-uncertain", ownerEpoch: 1 },
      worktreeVerification: "verified",
      binding: { sessionId: "sess-uncertain" },
      modelId: "minimax-code",
      effortId: "high",
    }),
  });
  f.bridge.list = async () => {
    f.bridge.lists++;
    return {
      storedOnly: false,
      children: [{
        childId: "child-uncertain",
        parentTaskId: TASK,
        agentKind: "mcode",
        targetMode: "isolated-worktree",
        status: summaryStatus,
        label: "[workhorse] Session 1",
        originTurnId: TURN,
        turnIds: [TURN],
        worktree: summaryWorktree,
        worktreeVerification: summaryWorktree ? "verified" : "unavailable",
        modelId: "minimax-code",
        effortId: "high",
      }],
    };
  };
  f.bridge.read = async (params) => {
    f.bridge.reads++;
    reads.push(params);
    if (readMode === "fail") return { error: "STORE_BUSY", code: "STORE_BUSY" };
    return {
      child: {
        childId: "child-uncertain",
        parentTaskId: TASK,
        agentKind: "mcode",
        targetMode: "isolated-worktree",
        status: detailStatus,
        label: "[workhorse] Session 1",
        target: "/worktrees/child-uncertain",
        worktree: summaryWorktree,
        worktreeVerification: summaryWorktree ? "verified" : "unavailable",
        binding: { sessionId: "sess-uncertain" },
        modelId: "minimax-code",
        effortId: "high",
        catalogRevision: f.bridge.agents[0].catalogRevision,
        runtimeRevision: f.bridge.agents[0].runtimeRevision,
        messages: [],
        totalMessages: 0,
        historyTruncated: false,
        activity: [],
      },
    };
  };
  f.bridge.send = async (payload) => {
    sends.push(payload);
    return { transportFailure: true, error: "ipc timeout waiting for resume ack" };
  };

  const card = await revealClosedSession(f);
  const resumeBtn = find(card, (n) => n.getAttribute?.("data-acp-action-resume") != null);
  assert.equal(resumeBtn.disabled, false);

  // 1. Uncertain outcome puts card into resumeUnconfirmed and blocks duplicate sends.
  resumeBtn.fire("click");
  await flush(30);
  assert.equal(sends.length, 1);
  assert.equal(resumeBtn.disabled, true, "uncertain prior resume must disable retry until reconciled");
  const statusNode = find(card, (n) => n.getAttribute?.("data-acp-resume-status") != null);
  assert.equal(statusNode.getAttribute("data-acp-send-state"), "uncertain");
  const reasonNode = find(card, (n) => n.getAttribute?.("data-acp-resume-reason") != null);
  assert.match(reasonNode.textContent, /previous resume was not confirmed/i);
  resumeBtn.fire("click");
  await flush(10);
  assert.equal(sends.length, 1, "clicking disabled Try resume during unconfirmed state must not send");

  // 2. Refreshing with fresh exact detail reconciles uncertain outcome:
  // when host confirms the session actually reopened as running, button stays disabled.
  detailStatus = "running";
  summaryStatus = "running";
  reads.length = 0;
  find(card, (n) => n.tagName === "button" && n.textContent === "Refresh details").fire("click");
  await flush(30);
  assert.equal(reads.some((r) => r.resumePreflight === true), true,
    "reconciling uncertain resume must pass resumePreflight: true");
  assert.equal(statusNode.getAttribute("data-acp-send-state"), "delivered");
  assert.equal(resumeBtn.disabled, true, "reconciled live running session stays non-resumable");

  // 3. Cached detail worktree must be ignored once list summary marks worktree gone,
  // and failed refresh must block retry while an uncertain outcome that reconciles
  // back to closed re-enables Try resume for a clean retry.
  detailStatus = "reconciliation-required";
  summaryStatus = "reconciliation-required";
  await flush();
  find(card, (n) => n.tagName === "button" && n.textContent === "Refresh details").fire("click");
  await flush(30);
  assert.equal(resumeBtn.disabled, false, "closed reconcilable session with active worktree re-enables");
  readMode = "fail";
  find(card, (n) => n.tagName === "button" && n.textContent === "Refresh details").fire("click");
  await flush(30);
  assert.equal(resumeBtn.disabled, true, "stale or failed detail read must block Try resume");
  readMode = "ok";
  find(card, (n) => n.tagName === "button" && n.textContent === "Refresh details").fire("click");
  await flush(30);
  assert.equal(resumeBtn.disabled, false, "recovered live read restores Try resume");
  summaryWorktree = null;
  find(f.mount, (n) => n.getAttribute?.("aria-label") === "Refresh ACP activity").fire("click");
  await flush(30);
  assert.equal(resumeBtn.disabled, true, "summary removing worktree must override stale cached detail worktree");

  // 4. Reconciling an uncertain prior outcome to a closed reconcilable session allows a clean retry.
  let retrySends = 0;
  let retryFail = true;
  const retryFix = fixture({
    childCount: 1,
    childData: (_, record) => ({
      ...record,
      childId: "child-retry",
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      worktree: { path: "/worktrees/child-retry", lifecycleState: "active" },
      worktreeVerification: "verified",
      modelId: "minimax-code",
      effortId: "high",
    }),
    detailData: (detail) => ({
      ...detail,
      childId: "child-retry",
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      worktree: { path: "/worktrees/child-retry", lifecycleState: "active" },
      worktreeVerification: "verified",
      binding: { sessionId: "sess-retry" },
      modelId: "minimax-code",
      effortId: "high",
    }),
  });
  retryFix.bridge.send = async (payload) => {
    retrySends++;
    if (retryFail) return { unconfirmed: true };
    return { childId: payload.resumeChildId, resumed: true, status: "running" };
  };
  const retryCard = await revealClosedSession(retryFix);
  const retryBtn = find(retryCard, (n) => n.getAttribute?.("data-acp-action-resume") != null);
  retryBtn.fire("click");
  await flush(30);
  assert.equal(retrySends, 1);
  assert.equal(retryBtn.disabled, true);
  retryFail = false;
  find(retryCard, (n) => n.tagName === "button" && n.textContent === "Refresh details").fire("click");
  await flush(30);
  assert.equal(retryBtn.disabled, false, "confirmed closed detail after unconfirmed resume re-enables retry");
  retryBtn.fire("click");
  await flush(30);
  assert.equal(retrySends, 2);
  const retryResult = find(retryCard, (n) => n.getAttribute?.("data-acp-resume-status") != null);
  assert.equal(retryResult.getAttribute("data-acp-send-state"), "delivered");
});

test("Try resume honors active, starting, unsupported, pending-cancel, and missing-binding guards while preserving review causes", async () => {
  for (const blockedCase of [
    { status: "starting" },
    { status: "cancelling" },
    { status: "failed", resumeUnavailable: true },
    { status: "reconciliation-required", supportsResume: false },
    { status: "reconciliation-required", resumeUnavailable: true, resumeUnavailableReason: "prior-owner-unverified" },
    { status: "reconciliation-required", acpEnabled: false },
    { status: "reconciliation-required", missingBinding: true, expectReason: /No stored ACP session binding/ },
  ]) {
    const f = fixture({
      childCount: 1,
      acpEnabled: blockedCase.acpEnabled ?? true,
      storedOnly: blockedCase.acpEnabled === false,
      childData: (_, record) => ({
        ...record,
        childId: "child-guarded",
        targetMode: "isolated-worktree",
        status: blockedCase.status,
        resumeUnavailable: blockedCase.resumeUnavailable === true,
        resumeUnavailableReason: blockedCase.resumeUnavailableReason,
        worktree: { path: "/worktrees/child-guarded", lifecycleState: "active" },
        worktreeVerification: "verified",
        modelId: "minimax-code",
        effortId: "high",
      }),
      detailData: (detail) => ({
        ...detail,
        childId: "child-guarded",
        targetMode: "isolated-worktree",
        status: blockedCase.status,
        resumeUnavailable: blockedCase.resumeUnavailable === true,
        resumeUnavailableReason: blockedCase.resumeUnavailableReason,
        worktree: { path: "/worktrees/child-guarded", lifecycleState: "active" },
        worktreeVerification: "verified",
        ...(blockedCase.missingBinding ? {} : { binding: { sessionId: "sess-guarded" } }),
        modelId: "minimax-code",
        effortId: "high",
      }),
    });
    if (blockedCase.supportsResume === false) {
      f.bridge.agents[0].capabilities = { ...f.bridge.agents[0].capabilities, resume: false };
    }
    await flush();
    const show = find(f.mount, (n) => n.tagName === "button" && n.textContent.startsWith("Show closed / unavailable"));
    if (show && show.getAttribute("aria-pressed") !== "true") { show.fire("click"); await flush(); }
    const card = sessionCards(f.mount)[0];
    assert.ok(card, `card rendered for ${JSON.stringify(blockedCase)}`);
    card.open = true;
    card.fire("toggle");
    await flush(40);
    const resumeBtn = find(card, (n) => n.getAttribute?.("data-acp-action-resume") != null);
    assert.equal(resumeBtn.disabled, true, `guard must disable Try resume for ${JSON.stringify(blockedCase)}`);
    if (blockedCase.expectReason) {
      const reasonNode = find(card, (n) => n.getAttribute?.("data-acp-resume-reason") != null);
      assert.match(reasonNode.textContent, blockedCase.expectReason);
    }
  }

  // Review cause is preserved alongside the enabled Try resume prompt-free guidance.
  const reviewFix = fixture({
    childCount: 1,
    childData: (_, record) => ({
      ...record,
      childId: "child-review-cause",
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      worktree: { path: "/worktrees/child-review-cause", lifecycleState: "active" },
      worktreeVerification: "verified",
      modelId: "minimax-code",
      effortId: "high",
    }),
    detailData: (detail) => ({
      ...detail,
      childId: "child-review-cause",
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      accessMode: "ordinary",
      recoveryFence: { reason: "GENERAL_RECONCILIATION_REQUIRED" },
      reconciliationReason: "sandbox exited unexpectedly before final ack",
      worktree: { path: "/worktrees/child-review-cause", lifecycleState: "active" },
      worktreeVerification: "verified",
      binding: { sessionId: "sess-review-cause" },
      modelId: "minimax-code",
      effortId: "high",
    }),
  });
  const reviewCard = await revealClosedSession(reviewFix);
  const reviewBtn = find(reviewCard, (n) => n.getAttribute?.("data-acp-action-resume") != null);
  const reviewReason = find(reviewCard, (n) => n.getAttribute?.("data-acp-resume-reason") != null);
  assert.equal(reviewBtn.disabled, false);
  assert.match(reviewBtn.textContent, /Try resume/);
  assert.match(reviewReason.textContent, /sandbox exited unexpectedly before final ack/);
  assert.match(reviewReason.textContent, /Try resume/);
});

test("single-card prompt-free resume updates persisted resumed and resumeTurnIds in Resumed this turn filter without fabricating raw turns", async () => {
  // 1. Persisted resumed + resumeTurnIds in exact refreshed detail updates the filter without background polling.
  let detailPersisted = false;
  const fRead = fixture({
    childCount: 1,
    turnIds: [TURN],
    childData: (_, record) => ({
      ...record,
      childId: "child-filter-read",
      originTurnId: "turn-older",
      turnIds: ["turn-older"],
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      worktree: { path: "/worktrees/child-filter-read", lifecycleState: "active" },
      worktreeVerification: "verified",
      modelId: "minimax-code",
      effortId: "high",
    }),
    detailData: (detail) => ({
      ...detail,
      childId: "child-filter-read",
      originTurnId: "turn-older",
      turnIds: ["turn-older"],
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      worktree: { path: "/worktrees/child-filter-read", lifecycleState: "active" },
      worktreeVerification: "verified",
      binding: { sessionId: "sess-filter-read" },
      modelId: "minimax-code",
      effortId: "high",
    }),
  });
  fRead.bridge.read = async () => ({
    child: {
      childId: "child-filter-read",
      parentTaskId: TASK,
      agentKind: "mcode",
      originTurnId: "turn-older",
      turnIds: ["turn-older"],
      targetMode: "isolated-worktree",
      status: detailPersisted ? "running" : "reconciliation-required",
      ...(detailPersisted ? { resumed: true, resumeTurnIds: [TURN] } : {}),
      label: "[workhorse] Session 1",
      target: "/worktrees/child-filter-read",
      worktree: { path: "/worktrees/child-filter-read", lifecycleState: "active" },
      worktreeVerification: "verified",
      binding: { sessionId: "sess-filter-read" },
      modelId: "minimax-code",
      effortId: "high",
      catalogRevision: fRead.bridge.agents[0].catalogRevision,
      runtimeRevision: fRead.bridge.agents[0].runtimeRevision,
      messages: [],
      totalMessages: 0,
      historyTruncated: false,
      activity: [],
    },
  });
  fRead.bridge.send = async (payload) => {
    detailPersisted = true;
    return { childId: payload.resumeChildId, resumed: true, status: "running" };
  };
  const cardRead = await revealClosedSession(fRead);
  const listsBeforeSend = fRead.bridge.lists;
  find(cardRead, (n) => n.getAttribute?.("data-acp-action-resume") != null).fire("click");
  await flush(30);
  assert.equal(fRead.bridge.lists, listsBeforeSend, "detail carrying persisted resumeTurnIds needs no extra list poll");
  const resumedTurnBtnRead = find(fRead.mount, (n) => n.getAttribute?.("data-acp-scope-filter") === "resumed-turn");
  resumedTurnBtnRead.fire("click");
  await flush(10);
  assert.equal(sessionCards(fRead.mount).length, 1, "Resumed this turn must show the resumed card immediately");
  assert.equal(sessionCards(fRead.mount)[0].getAttribute("data-acp-session-card"), "child-filter-read");

  // 2. When read omits resumeTurnIds, one targeted list refresh populates persisted resumed/resumeTurnIds;
  // and if neither returns current turn ID, the raw state.turnId is never fabricated into resumeTurnIds.
  for (const listReturnsTurn of [true, false]) {
    let settledOnHost = false;
    const fList = fixture({
      childCount: 1,
      turnIds: [TURN],
      childData: (_, record) => ({
        ...record,
        childId: "child-filter-list",
        originTurnId: "turn-older",
        turnIds: ["turn-older"],
        targetMode: "isolated-worktree",
        status: "reconciliation-required",
        worktree: { path: "/worktrees/child-filter-list", lifecycleState: "active" },
        worktreeVerification: "verified",
        modelId: "minimax-code",
        effortId: "high",
      }),
      detailData: (detail) => ({
        ...detail,
        childId: "child-filter-list",
        originTurnId: "turn-older",
        turnIds: ["turn-older"],
        targetMode: "isolated-worktree",
        status: "running",
        worktree: { path: "/worktrees/child-filter-list", lifecycleState: "active" },
        worktreeVerification: "verified",
        binding: { sessionId: "sess-filter-list" },
        modelId: "minimax-code",
        effortId: "high",
      }),
    });
    fList.bridge.list = async () => {
      fList.bridge.lists++;
      return {
        storedOnly: false,
        children: [{
          childId: "child-filter-list",
          parentTaskId: TASK,
          agentKind: "mcode",
          originTurnId: "turn-older",
          turnIds: ["turn-older"],
          targetMode: "isolated-worktree",
          status: settledOnHost ? "running" : "reconciliation-required",
          ...(settledOnHost ? {
            resumed: true,
            resumeTurnIds: listReturnsTurn ? [TURN] : ["turn-different"],
          } : {}),
          label: "[workhorse] Session 1",
          worktree: { path: "/worktrees/child-filter-list", lifecycleState: "active" },
          worktreeVerification: "verified",
          modelId: "minimax-code",
          effortId: "high",
        }],
      };
    };
    fList.bridge.read = async () => ({
      child: {
        childId: "child-filter-list",
        parentTaskId: TASK,
        agentKind: "mcode",
        originTurnId: "turn-older",
        turnIds: ["turn-older"],
        targetMode: "isolated-worktree",
        status: settledOnHost ? "running" : "reconciliation-required",
        label: "[workhorse] Session 1",
        target: "/worktrees/child-filter-list",
        worktree: { path: "/worktrees/child-filter-list", lifecycleState: "active" },
        worktreeVerification: "verified",
        binding: { sessionId: "sess-filter-list" },
        modelId: "minimax-code",
        effortId: "high",
        catalogRevision: fList.bridge.agents[0].catalogRevision,
        runtimeRevision: fList.bridge.agents[0].runtimeRevision,
        messages: [],
        totalMessages: 0,
        historyTruncated: false,
        activity: [],
      },
    });
    fList.bridge.send = async (payload) => {
      settledOnHost = true;
      return { childId: payload.resumeChildId, resumed: true, status: "running" };
    };
    const cardList = await revealClosedSession(fList);
    const listsBefore = fList.bridge.lists;
    find(cardList, (n) => n.getAttribute?.("data-acp-action-resume") != null).fire("click");
    await flush(40);
    assert.ok(fList.bridge.lists > listsBefore, "targeted list refresh populates missing resumeTurnIds");
    const resumedTurnBtn = find(fList.mount, (n) => n.getAttribute?.("data-acp-scope-filter") === "resumed-turn");
    resumedTurnBtn.fire("click");
    await flush(10);
    assert.equal(
      sessionCards(fList.mount).length,
      listReturnsTurn ? 1 : 0,
      listReturnsTurn
        ? "targeted list refresh populates Resumed this turn immediately"
        : "raw current turn ID must never be fabricated when persisted resumeTurnIds excludes it",
    );
  }
});

// --- Poll cost ------------------------------------------------------------
//
// The host stamps a fresh observation time on every session it lists, so a
// poll that only moved that observation leaves every rendered value alone.
// Rebuilding the session cards anyway costs a style recalc and a layout pass
// per card, and on a guest without accelerated compositing each pass makes
// the compositor repaint the whole window. The panel reports how many cards
// it rebuilt to the host with the next list, which is what these checks read.

function observedFixture(options = {}) {
  const f = fixture(options);
  const goodList = f.bridge.list;
  const reports = [];
  let tick = 0;
  f.bridge.list = async function (params) {
    reports.push(params?.panelTiming ?? null);
    tick += 1;
    const result = await goodList.call(this);
    // The owning host observes every listed session again on every list.
    result.children = result.children.map((child) => ({ ...child,
      activityObservedAt: new Date(Date.now() - tick).toISOString() }));
    return result;
  };
  return { ...f, reports };
}

// The host derives the elapsed counters from a clock when it lists a session,
// so it restates them for every session it lists, on every poll, even for a
// session that has done nothing since the last poll.
function elapsedFixture(options = {}) {
  const f = observedFixture(options);
  const goodList = f.bridge.list;
  let tick = 0;
  f.bridge.list = async function (params) {
    const result = await goodList.call(this, params);
    tick += 1;
    result.children = result.children.map((child) => ({ ...child,
      phaseElapsedMs: Number(child.phaseElapsedMs || 0) + tick,
      elapsedMs: Number(child.elapsedMs || 0) + tick }));
    return result;
  };
  return f;
}

test("quiet Activity refresh indexes replacement links once across a large history", async (t) => {
  const count = 287;
  const f = observedFixture({ childCount: count });
  await flush();
  const list = f.bridge.list;
  let reads = 0;
  f.bridge.list = async function (params) {
    const result = await list.call(this, params);
    for (const child of result.children) {
      Object.defineProperty(child, "reopenedFromChildId", {
        configurable: true,
        get() { reads++; return undefined; },
      });
    }
    return result;
  };
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  const firstReads = reads;
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  const report = f.reports.at(-1);
  assert.ok(report.cards > 1);
  assert.equal(report.rebuilt, 0);
  const linearSearchReads = count * report.cards;
  t.diagnostic("replacement reads " + firstReads + " previous minimum " + linearSearchReads);
  assert.ok(firstReads >= count && firstReads < linearSearchReads);
  assert.ok(reads > firstReads);
});

test("quiet Activity refresh picks up added and removed replacement links", async () => {
  const f = observedFixture({ childCount: 2 });
  await flush();
  const list = f.bridge.list;
  let linked = true, label;
  f.bridge.list = async function (params) {
    const result = await list.call(this, params);
    const [first, second] = result.children;
    label = "Replacement: " + second.childId;
    if (linked) second.reopenedFromChildId = first.childId;
    return result;
  };
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.ok(label && find(f.mount, node => node.textContent === label));
  linked = false;
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.ok(!find(f.mount, node => node.textContent === label));
});

test("a poll that only moved the host observation rebuilds no session card", async () => {
  const f = observedFixture({ childCount: 3 });
  await flush();
  assert.equal(f.reports.length, 1, "the mount asked the host once");

  // The idle conversation polls on the slow cadence, so a poll needs a full
  // cycle of ticks.
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }

  const report = f.reports.at(-1);
  assert.ok(report, "the panel reports its poll cost to the host");
  assert.equal(report.cards, 3, "every session card is rendered");
  assert.equal(report.rebuilt, 0,
    "a poll that only moved the observation rebuilt no card");
});

test("observation-only polls advance elapsed activity labels without rebuilding the card", async () => {
  const f = fixture({ childCount: 1, manualClock: true,
    childData: (_, record) => ({ ...record, status: "running", activityState: "working",
      activityObservedAt: new Date(Date.now() - 1000).toISOString(),
      messageTiming: { lastPromptAt: new Date(Date.now() - 50000).toISOString() },
      progress: { kind: "status", status: "working", observedAt: new Date().toISOString() } }),
    detailData: (detail) => ({ ...detail, status: "running", activityState: "working",
      messageTiming: { lastPromptAt: new Date(Date.now() - 50000).toISOString() } }),
  });
  await flush();
  const card = sessionCards(f.mount)[0];
  assert.ok(card, "the working card renders");
  // The request timing belongs to the card body, and the body is built when
  // the reader opens the card.
  card.open = true; card.fire("toggle");
  await flush();
  const headingBody = card.children.find((node) => node.tagName === "summary").children[0];
  const requestCell = () => find(card, (node) =>
    node.attributes?.["data-acp-request-timing-cell"] === "Current request");
  assert.match(card.textContent, /Active now \(<1m\)/, "the initial elapsed label is rendered");
  const initialRequest = requestCell().textContent;
  assert.match(initialRequest, /Running 50\.0s/, "the open request elapsed label is rendered");
  f.advanceClock(20_000);
  f.fireTimer(); await flush();
  assert.equal(card.children.find((node) => node.tagName === "summary").children[0], headingBody,
    "an observation-only poll does not rebuild the card");
  assert.match(card.textContent, /Active now \(1m\)/,
    "the relative activity label advances on the quiet poll");
  assert.notEqual(requestCell().textContent, initialRequest,
    "the open request elapsed label advances on the quiet poll");
  assert.match(requestCell().textContent, /Running 1m 10\.0s/);
});

test("a session that changed is rebuilt while the other cards are left alone", async () => {
  const f = observedFixture({ childCount: 3 });
  await flush();
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }

  f.children[0].label = "[workhorse] Session 1 changed";
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }

  const report = f.reports.at(-1);
  assert.ok(report, "the panel reports its poll cost to the host");
  assert.equal(report.cards, 3, "every session card is still rendered");
  assert.equal(report.rebuilt, 1,
    "only the session that changed is rebuilt");
});

test("reading one child rebuilds only that child's card", async () => {
  const f = observedFixture({ childCount: 3 });
  await flush();
  const headingOf = (childId) => find(f.mount, (node) =>
    node.getAttribute("data-acp-session-card") === childId).children.find((node) => node.tagName === "summary");
  const before = f.children.map((child) => headingOf(child.childId).children[0]);
  assert.equal(f.bridge.reads, 0, "no child is read while every card stays closed");

  // Opening a card reads that child from the host, and the read used to end
  // in a full page render. That rebuilt every card in the list: a rebuild
  // replaces the whole row, so each one costs a style recalc and a layout
  // pass for the window. An open card reads again on every poll, so the
  // whole list was rebuilt several times a cycle.
  await openActivityCard(f, 0);
  assert.ok(f.bridge.reads > 0, "opening a card reads that child from the host");

  const after = f.children.map((child) => headingOf(child.childId).children[0]);
  assert.notEqual(after[0], before[0], "the card that was read is rebuilt");
  assert.equal(after[1], before[1], "a card that was not read is left alone");
  assert.equal(after[2], before[2], "a card that was not read is left alone");
});

test("a read that finds a newer status rebuilds only that card", async () => {
  // The read finds a status the list has not caught up with yet, so the
  // panel asks the host for the list again. That list used to render the
  // page in full, which rebuilt every card in the list: a rebuild replaces
  // the whole row, so each one costs a style recalc and a layout pass for
  // the window.
  const f = fixture({
    childCount: 3,
    detailData: (detail) => (detail.childId === "child-01" ? { ...detail, status: "cancelling" } : detail),
  });
  const goodList = f.bridge.list;
  f.bridge.list = async function (params) {
    const observed = f.bridge.reads;
    const result = await goodList.call(this, params);
    // The list catches up with the status the read found.
    if (observed > 0) {
      result.children = result.children.map((child) =>
        child.childId === "child-01" ? { ...child, status: "cancelling" } : child);
    }
    return result;
  };
  await flush();
  const headingOf = (childId) => find(f.mount, (node) =>
    node.getAttribute("data-acp-session-card") === childId).children.find((node) => node.tagName === "summary");
  const before = f.children.map((child) => headingOf(child.childId).children[0]);

  await openActivityCard(f, 0);
  await flush();

  const after = f.children.map((child) => headingOf(child.childId).children[0]);
  assert.notEqual(after[0], before[0], "the card whose status moved is rebuilt");
  assert.equal(after[1], before[1], "a card that did not move is left alone");
  assert.equal(after[2], before[2], "a card that did not move is left alone");
});

test("a poll that only moved the host's elapsed counters rebuilds no session card", async () => {
  const f = elapsedFixture({ childCount: 3 });
  await flush();
  const headingOf = (childId) => find(f.mount, (node) =>
    node.getAttribute("data-acp-session-card") === childId).children.find((node) => node.tagName === "summary");
  const before = f.children.map((child) => headingOf(child.childId).children[0]);

  // The host restates the elapsed counters for every session on every poll.
  // The panel derives its own elapsed labels from timestamps, so a counter
  // that moved is not a change to the card.
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }

  const after = f.children.map((child) => headingOf(child.childId).children[0]);
  assert.equal(after[0], before[0], "a session whose elapsed counters moved is not rebuilt");
  assert.equal(after[1], before[1], "a session whose elapsed counters moved is not rebuilt");
  assert.equal(after[2], before[2], "a session whose elapsed counters moved is not rebuilt");

  const report = f.reports.at(-1);
  assert.ok(report, "the panel reports its poll cost to the host");
  assert.equal(report.cards, 3, "every session card is still rendered");
  assert.equal(report.rebuilt, 0, "a poll that only moved the elapsed counters rebuilt no card");
});

test("a quiet poll does not rewrite the filter chrome", async () => {
  const f = observedFixture({ childCount: 3 });
  await flush();
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }

  // The active filter control carries a state label. It used to be rebuilt
  // from scratch on every render, which replaced two nodes for nothing.
  const activeButton = find(f.mount, (n) => n.getAttribute?.("data-acp-active-filter") !== null);
  assert.ok(activeButton, "the active filter control renders");
  const indicator = activeButton.children[1];
  assert.ok(indicator, "the active control carries its state label");

  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.equal(activeButton.children[1], indicator,
    "an unchanged active control keeps the same state label node");
  assert.equal(activeButton.children.length, 2,
    "an unchanged active control is not rebuilt");
});

test("a quiet poll keeps the turn diagnostics instead of rebuilding them", async () => {
  const f = observedFixture({ childCount: 3 });
  await flush();
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }

  // The turn diagnostics name one turn. They used to be rebuilt from scratch
  // on every render, which threw two nodes away and cost the renderer a
  // style recalc for a block that sits inside the collapsed panel. A session
  // card carries its own diagnostics block, so the panel's block is the one
  // that sits directly in the activity body.
  const body = find(f.mount, (n) => n.getAttribute?.("data-acp-activity-body") !== null);
  assert.ok(body, "the activity body renders");
  const diagnostics = body.children.find((n) => n.getAttribute?.("data-acp-diagnostics") !== null);
  assert.ok(diagnostics, "the turn diagnostics render");
  const field = find(diagnostics, (n) => n.getAttribute?.("data-acp-info-field") === "Codex turn ID");
  assert.ok(field, "the turn diagnostics name the turn");
  const value = field.children[1];
  const children = diagnostics.children.length;

  for (let i = 0; i < 8; i++) { f.fireTimer(); await flush(); }

  assert.equal(diagnostics.children.length, children,
    "an unchanged turn keeps the diagnostics block as it was");
  assert.equal(find(diagnostics, (n) => n.getAttribute?.("data-acp-info-field") === "Codex turn ID"), field,
    "an unchanged turn keeps the same diagnostics field node");
  assert.equal(value.textContent, TURN, "the diagnostics still name the turn");
});

test("the conversation surface and the Workbench surface share one poll", async () => {
  const f = fixture({ childCount: 18, mountWorkbench: true });
  await flush();
  assert.ok(f.workbenchMount, "the Workbench surface mounts alongside the conversation");
  const lists = f.bridge.lists;

  // One tick drives every mounted surface, so both are polled in the same
  // cycle instead of each owning a timer of its own.
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.equal(f.bridge.lists, lists + 1,
    "one list request per tick supplies both mounted surfaces for the same chat and turn");

});

test("a draft activity surface shows an empty state without inventing a thread", async () => {
  const f = fixture({ childCount: 0 });
  await flush();
  const before = f.bridge.lists;
  const draftMount = new Element("div");
  const props = f.factory.Entry({ jsx: (_, p) => p, conversationId: null, entries: [] });
  assert.ok(props && typeof props.ref === "function", "a draft renders an empty state");
  props.ref(draftMount);
  assert.match(draftMount.textContent, /ACP activity/);
  assert.match(draftMount.textContent, /No ACP activity yet/);
  const button = find(draftMount, (node) => node.tagName === "button" &&
    node.getAttribute("data-acp-workbench-button") === "activity");
  assert.equal(button, null, "a draft has no disabled pre-Send Workbench row");
  assert.doesNotMatch(draftMount.textContent, /Available after first Send creates a chat/);
  assert.equal(f.bridge.lists, before, "the draft invents no thread, journal, or provider action");
  f.factory.mount(draftMount, TASK, [{ turn: { turnId: TURN, status: "completed" } }], undefined, "conversation");
  await flush();
  assert.equal(draftMount.getAttribute("data-acp-activity-draft"), null, "mounting a real task clears the draft marker");
  assert.equal(draftMount.getAttribute("data-acp-task-id"), TASK);
});

test("linked replacement links reveal the exact predecessor and successor across pages and filters", async () => {
  const f = fixture({ childCount: 18,
    childData: (index, record) => index === 1
      ? { ...record, status: "failed", label: "Original failed session" }
      : index === 18
        ? { ...record, status: "running", label: "Linked replacement session", reopenedFromChildId: "child-01" }
        : record,
    detailData: (detail) => detail.childId === "child-01"
      ? { ...detail, status: "failed", binding: { sessionId: detail.childId } }
      : detail.childId === "child-18"
        ? { ...detail, status: "running", reopenedFromChildId: "child-01" }
        : detail,
  });
  await flush();
  const filterState = () => findAll(f.mount, node =>
    node.getAttribute("data-acp-session-filter") !== null || node.getAttribute("data-acp-scope-filter") !== null)
    .map(node => node.getAttribute("aria-pressed"));
  const before = filterState();
  const cardFor = (child) => sessionCards(f.mount).find(card => card.getAttribute("data-acp-session-card") === child.childId);
  // Move to the page that holds the replacement and expand it.
  find(f.mount, (node) => node.tagName === "button" && node.getAttribute("aria-label") === "Older sessions").fire("click");
  await flush();
  const replacement = sessionCards(f.mount).find((card) => /Linked replacement session/.test(card.textContent));
  assert.ok(replacement, "the replacement card is on the second page");
  assert.match(replacement.textContent, /Linked replacement/,
    "the replacement card names its predecessor without a raw ID");
  const successorRow = find(replacement, (node) => node.getAttribute?.("data-acp-card-row") === "replacement");
  assert.ok(successorRow, "collapsed preview shows the replacement row");
  assert.doesNotMatch(successorRow.textContent, /child-01/, "collapsed preview hides the raw ID");
  assert.ok(find(successorRow, (node) => node.tagName === "button" && /View original/.test(node.textContent)),
    "collapsed preview offers View original navigation");
  replacement.open = true; replacement.fire("toggle"); await flush(40);
  const openPredecessor = find(replacement,
    (node) => node.getAttribute?.("data-acp-action-open-predecessor") != null);
  assert.ok(openPredecessor, "the replacement card offers the predecessor action");
  assert.ok(openPredecessor.isConnected);
  assert.equal(cardFor(f.children[0]), undefined, "the failed predecessor is outside the open-session filter");
  openPredecessor.fire("click"); await flush(60);
  const original = cardFor(f.children[0]);
  assert.ok(original, "the predecessor is rendered after the reveal");
  assert.equal(original.open, true, "the reveal opens the exact predecessor card");
  assert.ok(original.scrollCalls > 0, "the reveal scrolls the exact session into view");
  const originalRow = find(original, (node) => node.getAttribute?.("data-acp-card-row") === "replacement");
  assert.ok(originalRow, "original collapsed preview shows the replacement row");
  assert.doesNotMatch(originalRow.textContent, /child-18/, "original preview hides the raw successor ID");
  assert.ok(find(originalRow, (node) => node.tagName === "button" && /View replacement/.test(node.textContent)),
    "original preview offers View replacement navigation");
  assert.deepEqual(filterState(), before, "revealing the predecessor preserves the open-session filter");
  const openReplacement = find(original,
    (node) => node.getAttribute?.("data-acp-action-open-replacement") != null);
  assert.ok(openReplacement, "the original card offers the replacement action after a successor exists");
  openReplacement.fire("click"); await flush(60);
  const revealedReplacement = cardFor(f.children[17]);
  assert.ok(revealedReplacement, "the successor is rendered after the reveal");
  assert.equal(revealedReplacement.open, true, "the reveal opens the exact successor card");
  assert.ok(revealedReplacement.scrollCalls > 0, "the successor reveal scrolls into view");
  assert.deepEqual(filterState(), before, "returning to the replacement preserves the filters");

  // In the opposite scope the predecessor is visible and the successor
  // needs the exact-session exception.
  const failedFilter = find(f.mount, node => node.tagName === "button" && /^Failed \/ unavailable/.test(node.textContent));
  failedFilter.fire("click");
  await flush();
  const failedScope = filterState();
  assert.equal(failedFilter.getAttribute("aria-pressed"), "true");
  assert.equal(cardFor(f.children[17]), undefined);
  const reverse = find(cardFor(f.children[0]), node => node.getAttribute("data-acp-action-open-replacement") !== null);
  assert.ok(reverse?.isConnected);
  reverse.fire("click");
  await flush(60);
  const successor = cardFor(f.children[17]);
  assert.equal(successor?.open, true);
  assert.deepEqual(filterState(), failedScope, "revealing the successor preserves the failed-session filter");
  const back = find(successor, node => node.getAttribute("data-acp-action-open-predecessor") !== null);
  assert.ok(back?.isConnected);
  back.fire("click");
  await flush(60);
  assert.equal(cardFor(f.children[0])?.open, true);
  assert.deepEqual(filterState(), failedScope);
});

test("collapsed replacement previews navigate bidirectionally and keep IDs in Session details", async () => {
  const successorId = "child-02";
  const originalId = "child-01";
  const f = fixture({ childCount: 2,
    childData: (index, record) => index === 1
      ? { ...record, status: "failed", label: "Original for preview" }
      : { ...record, status: "running", label: "Successor for preview", reopenedFromChildId: originalId },
    detailData: (detail) => detail.childId === originalId
      ? { ...detail, status: "failed", binding: { sessionId: detail.childId } }
      : { ...detail, status: "running", reopenedFromChildId: originalId },
  });
  await flush();
  find(f.mount, node => node.tagName === "button" && /^Show closed/.test(node.textContent)).fire("click");
  await flush();
  const cards = sessionCards(f.mount);
  const originalCard = cards.find((card) => /Original for preview/.test(card.textContent));
  const successorCard = cards.find((card) => /Successor for preview/.test(card.textContent));
  assert.ok(originalCard && successorCard, "both cards render on the same page");

  // Collapsed previews hide raw IDs but expose navigation buttons.
  for (const [card, label, target, kind] of [
    [originalCard, "View replacement", successorId, "replacement"],
    [successorCard, "View original", originalId, "predecessor"],
  ]) {
    assert.equal(card.open, false, "cards start collapsed");
    const row = find(card, (node) => node.getAttribute?.("data-acp-card-row") === "replacement");
    assert.ok(row, kind + " collapsed preview shows the replacement row");
    assert.doesNotMatch(row.textContent, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      "collapsed preview does not print the raw ID");
    assert.match(row.textContent, kind === "predecessor" ? /Linked replacement/ : /Replacement/,
      "collapsed preview names the link without the ID");
    assert.match(row.style?.cssText || "", /color-mix\(in srgb,#a78bfa 70%,CanvasText\)/,
      "replacement line uses a theme-aware accent");
    const btn = find(row, (node) => node.tagName === "button" && node.textContent === label);
    assert.ok(btn, label + " button exists in the preview");
    assert.equal(btn.getAttribute("data-acp-view-target"), target, "button targets the exact fixture child");
    assert.equal(btn.getAttribute("data-acp-action-open-" + kind), target, "button reuses the linked-session binding");
    assert.equal(btn.getAttribute("aria-label"), kind === "predecessor" ? "View original session" : "View replacement session",
      "accessible name hides the raw ID the preview hides");
    assert.doesNotMatch(btn.getAttribute("aria-label") || "", new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      "accessible name does not announce the hidden ID");
    // Session details keeps the raw ID available.
    card.open = true; card.fire("toggle"); await flush(30);
    const detailsText = find(card, (node) => node.getAttribute?.("data-acp-session-details") != null)?.textContent || "";
    assert.match(detailsText, new RegExp(card.getAttribute("data-acp-session-card").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      "Session details retains the raw child ID");
    card.open = false; card.fire("toggle"); await flush(10);
    assert.equal(card.open, false, "cards return to collapsed for navigation checks");
  }

  // Clicking the collapsed preview must not toggle the source card.
  const originalRow = find(originalCard, (node) => node.getAttribute?.("data-acp-card-row") === "replacement");
  const viewReplacement = find(originalRow, (node) => node.tagName === "button" && node.textContent === "View replacement");
  const wasOpen = originalCard.open;
  viewReplacement.fire("click");
  await flush(60);
  assert.equal(originalCard.open, wasOpen, "clicking View replacement does not toggle the preview card");
  const revealedSuccessor = sessionCards(f.mount).find((card) => /Successor for preview/.test(card.textContent));
  assert.ok(revealedSuccessor && revealedSuccessor.open === true, "View replacement reveals the exact successor");
  assert.ok(revealedSuccessor.scrollCalls > 0, "View replacement scrolls the target into view");
  // Collapse the revealed card again for the reverse direction.
  revealedSuccessor.open = false; revealedSuccessor.fire("toggle"); await flush(10);

  const successorRow = find(successorCard, (node) => node.getAttribute?.("data-acp-card-row") === "replacement");
  const viewOriginal = find(successorRow, (node) => node.tagName === "button" && node.textContent === "View original");
  viewOriginal.fire("click");
  await flush(60);
  assert.equal(successorCard.open, false, "clicking View original does not toggle the preview card");
  const revealedOriginal = sessionCards(f.mount).find((card) => /Original for preview/.test(card.textContent));
  assert.ok(revealedOriginal && revealedOriginal.open === true, "View original reveals the exact predecessor");

  // Keyboard activation uses native button semantics: Enter and Space fire
  // click, so no manual keydown handler may duplicate activation.
  // Collapse both to ensure the reveal is the effect of native activation.
  const collapsedSuccessor = sessionCards(f.mount).find((card) => /Successor for preview/.test(card.textContent));
  const collapsedOriginal = sessionCards(f.mount).find((card) => /Original for preview/.test(card.textContent));
  collapsedSuccessor.open = false; collapsedSuccessor.fire("toggle");
  collapsedOriginal.open = false; collapsedOriginal.fire("toggle");
  await flush(20);
  assert.equal(sessionCards(f.mount).find((card) => /Original for preview/.test(card.textContent)).open, false,
    "original starts collapsed for the keyboard check");
  const keyTarget = sessionCards(f.mount).find((card) => /Successor for preview/.test(card.textContent));
  const keyRow = find(keyTarget, (node) => node.getAttribute?.("data-acp-card-row") === "replacement");
  const keyBtn = find(keyRow, (node) => node.tagName === "button" && node.textContent === "View original");
  assert.equal(typeof keyBtn.listeners?.["keydown"], "undefined",
    "no manual keydown handler duplicates native Enter/Space activation");
  // Enter fires click on a native button; the click path navigates.
  keyBtn.fire("click");
  await flush(60);
  const afterEnter = sessionCards(f.mount).find((card) => /Original for preview/.test(card.textContent));
  assert.ok(afterEnter && afterEnter.open === true, "Enter activation reveals the exact predecessor");
  // Space also fires click on a native button.
  afterEnter.open = false; afterEnter.fire("toggle"); await flush(10);
  collapsedSuccessor.open = false; collapsedSuccessor.fire("toggle"); await flush(10);
  const keyRow2 = find(sessionCards(f.mount).find((card) => /Successor for preview/.test(card.textContent)),
    (node) => node.getAttribute?.("data-acp-card-row") === "replacement");
  const keyBtn2 = find(keyRow2, (node) => node.tagName === "button" && node.textContent === "View original");
  assert.equal(typeof keyBtn2.listeners?.["keydown"], "undefined",
    "no manual keydown handler duplicates native activation for Space");
  keyBtn2.fire("click");
  await flush(60);
  const afterSpace = sessionCards(f.mount).find((card) => /Original for preview/.test(card.textContent));
  assert.ok(afterSpace && afterSpace.open === true, "Space activation reveals the exact predecessor");
});

test("one-click linked replacement sends only the exact child and idempotency key then shows a specific block", async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, status: "failed", label: "Failed replacement source", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, status: "failed", binding: { sessionId: detail.childId } }),
    inspectLinkedReplacement: async () => ({ available: true, childId: "child-01",
      action: "start-replacement", recoveryLabel: "Start linked replacement" }),
    startLinkedReplacement: async () => ({
      error: "The latest prompt was observed by the agent",
      code: "replacement_replay_blocked", delivery: "not-dispatched", blocked: true,
      childId: "child-01",
      replacement: { blocked: true, code: "prompt-observed",
        reason: "The latest prompt was observed by the agent",
        promptMessageId: "m-prompt", promptDigest: "a".repeat(64), promptObserved: true,
        promptText: "do not replay me", safeToReplay: false },
    }),
  });
  const card = await revealClosedSession(f);
  const start = find(card, (node) => node.getAttribute?.("data-acp-action-start-replacement") != null);
  assert.ok(start, "the failed card offers one-click linked replacement");
  assert.equal(start.disabled, false);
  start.fire("click"); await flush(20);
  assert.equal(f.bridge.replacements.length, 1, "one click dispatches one host action");
  const payload = f.bridge.replacements[0];
  assert.equal(payload.childId, "child-01");
  assert.match(payload.idempotencyKey, /^acp-[a-z0-9-]+$/i);
  assert.equal(payload.message, undefined, "the renderer never derives or sends the prompt");
  const status = find(card, (node) => node.getAttribute?.("data-acp-replacement-status") != null);
  assert.match(status.textContent, /Replacement unavailable: The latest prompt was observed/);
  const prompt = find(card, (node) => node.getAttribute?.("data-acp-replacement-prompt") != null);
  assert.equal(prompt.hidden, false, "the blocked prompt is available to review");
  assert.match(prompt.textContent, /do not replay me/);
  const writeNew = find(card, (node) => node.getAttribute?.("data-acp-action-replacement-new-prompt") != null);
  assert.equal(writeNew.hidden, false, "the failed card offers an explicit safe follow-up");
  writeNew.fire("click"); await flush(5);
  assert.ok(find(card, (node) => node.getAttribute?.('data-acp-followup-details') != null).open, "the explicit follow-up opens the existing composer");
});

test("one-click linked replacement reports the host-confirmed successor", async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, status: "failed", label: "Failed replacement source", modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, status: "failed", binding: { sessionId: detail.childId } }),
    inspectLinkedReplacement: async () => ({ available: true, childId: "child-01",
      action: "start-replacement", recoveryLabel: "Start linked replacement" }),
    startLinkedReplacement: async () => ({ childId: "child-02", status: "running",
      delivery: "accepted", reopenedFromChildId: "child-01", linkedReplacement: true,
      promptMessageId: "m-prompt", promptDigest: "b".repeat(64) }),
  });
  const card = await revealClosedSession(f);
  const start = find(card, (node) => node.getAttribute?.("data-acp-action-start-replacement") != null);
  start.fire("click"); await flush(30);
  const status = find(card, (node) => node.getAttribute?.("data-acp-replacement-status") != null);
  assert.match(status.textContent, /Linked replacement started as child-02/);
});

test("linked replacement stays disabled with an actionable reason while the original can recover", async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, status: "failed", label: "Recoverable original",
      modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, status: "failed", binding: { sessionId: detail.childId } }),
    inspectLinkedReplacement: async () => ({ available: false, childId: "child-01",
      code: "replacement_resume_available", action: "resume",
      recoveryLabel: "Resume session",
      reason: "The original session is still resumable. Use Resume session; replacement is the final resort." }),
    startLinkedReplacement: async () => ({ error: "should not start" }),
  });
  const card = await revealClosedSession(f);
  await flush(40);
  const start = find(card, (node) => node.getAttribute?.("data-acp-action-start-replacement") != null);
  assert.ok(start, "the failed card still explains replacement availability");
  assert.equal(start.disabled, true, "a recoverable original does not enable replacement");
  assert.equal(start.textContent, "Replacement unavailable");
  const status = find(card, (node) => node.getAttribute?.("data-acp-replacement-status") != null);
  assert.match(status.textContent, /still resumable.*Resume session.*final resort/i);
  assert.ok(f.bridge.replacementInspections.length >= 1, "the host checks availability");
  start.fire("click"); await flush(5);
  assert.equal(f.bridge.replacements.length, 0, "a disabled action sends nothing");
});

test("session actions render as one always-visible bordered section with separated cancel", async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, status: "failed", label: "Action section source",
      modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, status: "failed", binding: { sessionId: detail.childId } }),
    inspectLinkedReplacement: async () => ({ available: true, childId: "child-01",
      action: "start-replacement", recoveryLabel: "Start linked replacement" }),
  });
  const card = await revealClosedSession(f);
  await flush(30);
  const section = find(card, (node) => node.getAttribute?.("data-acp-session-actions") != null);
  assert.ok(section, "the session actions section renders");
  assert.equal(section.tagName.toLowerCase(), "section", "the section is not a disclosure");
  assert.equal(section.hidden, false, "the section is always visible");
  assert.match(section.textContent, /Session actions/);
  assert.match(section.style.cssText, /border:1px solid/);
  const labels = findAll(section, (node) => node.tagName === "button").map((node) => node.textContent);
  for (const label of ["Refresh details", "Compact now", "Queue compact", "Resume session",
    "Copy diagnostics", "Cancel child task", "Start linked replacement"]) {
    assert.ok(labels.includes(label), "section includes " + label + ": " + labels.join(" | "));
  }
  const cancelZone = find(section, (node) => node.getAttribute?.("data-acp-cancel-zone") != null);
  assert.ok(cancelZone, "cancel has its own zone");
  assert.match(cancelZone.style.cssText, /border-left/);
  assert.equal(find(cancelZone, (node) => node.tagName === "button" && node.textContent === "Cancel child task") != null,
    true, "Cancel stays in the separated zone");
  const help = find(section, (node) => node.getAttribute?.("data-acp-session-actions-help") != null);
  assert.ok(help, "the action help container lives in the section");
  for (const attr of ["data-acp-read-status", "data-acp-resume-reason", "data-acp-compact-status",
    "data-acp-replacement-status"]) {
    assert.ok(find(help, (node) => node.getAttribute?.(attr) != null), "help includes " + attr);
  }
});

test("activity summary counts follow the selected turn scope", async () => {
  const turns = ["scope-old", "scope-current"];
  const statuses = ["cancelled", "cancelled", "running", "cancelled"];
  const f = fixture({
    childCount: statuses.length,
    turnIds: turns,
    turnStatus: (turnId) => turnId === turns[1] ? "inProgress" : "completed",
    childTurn: (index) => index <= 3 ? turns[0] : turns[1],
    childData: (index, record) => ({ ...record, status: statuses[index - 1], label: "Scoped count " + index }),
  });
  await flush();
  const scope = (label) => scopeButtons(f.mount).find((button) => button.textContent.startsWith(label));
  const summary = () => find(f.mount, (node) => node.tagName === "summary" &&
    node.textContent.startsWith("ACP activity"));
  assert.doesNotMatch(summary().textContent, /cancelled|closed/, "hidden sessions do not count");
  find(f.mount, (n) => n.tagName === "button" && /^Show closed \/ unavailable/.test(n.textContent)).fire("click");
  await flush();
  assert.match(summary().textContent, /3 cancelled/,
    "the closed rows in scope are counted in the header");
  assert.doesNotMatch(summary().textContent, /closed/, "cancelled and closed categories do not overlap");
  scope("Current chat turn").fire("click"); await flush();
  assert.match(summary().textContent, /1 cancelled/,
    "the current turn scope keeps only its own cancelled rows");
  scope("Current chat turn").fire("click"); await flush();
  scope("Previous chat turn").fire("click"); await flush();
  assert.match(summary().textContent, /2 cancelled/,
    "the previous turn scope counts its own cancelled rows");
});

test("ACP activity header counts reconcile across collapse, expansion, filters and Workbench", async () => {
  const OLD = "counts-old";
  const NOW = "counts-new";
  const turns = [OLD, NOW];
  // One current failure and four idle sessions share the chat with 56
  // historical failures. Each surface keeps its own turn scope.
  const f = fixture({
    childCount: 61,
    turnIds: turns,
    turnStatus: (turnId) => turnId === NOW ? "inProgress" : "completed",
    childTurn: (index) => index <= 5 ? NOW : OLD,
    childData: (index, record) => {
      if (index >= 2 && index <= 5) return {
        ...record, status: "running", progress: { status: "idle" }, activityState: "idle",
        activityObservedAt: new Date().toISOString(),
      };
      return { ...record, status: "running", turnStatus: "failed", needsAttention: true };
    },
    mountWorkbench: true,
  });
  await flush();
  const inlineSummary = () => find(f.mount, (node) => node.tagName === "summary" &&
    node.textContent.startsWith("ACP activity"));
  const details = () => find(f.mount, (node) => node.tagName === "details" &&
    node.getAttribute("data-acp-activity-details") !== null);
  assert.equal(details().open, false, "inline starts collapsed");
  const collapsedHeader = inlineSummary().textContent;
  const badge = (kind) => { const node = find(inlineSummary(), (n) =>
    n.getAttribute("data-acp-summary-kind") === kind); return node ? node.textContent : null; };
  assert.equal(badge("problem"), null, "the default open scope keeps the failed cards out of the header");
  assert.equal(badge("waiting"), "4 waiting for follow-up");
  assert.equal(badge("waiting"), "4 waiting for follow-up");
  assert.doesNotMatch(collapsedHeader, /57 failed turns/, "historical failures do not count");

  // Expand and collapse must not change the header.
  details().open = true;
  details().fire("toggle");
  await flush();
  assert.equal(inlineSummary().textContent, collapsedHeader, "expanding keeps the same header counts");
  details().open = false;
  details().fire("toggle");
  await flush();
  assert.equal(inlineSummary().textContent, collapsedHeader, "collapsing keeps the same header counts");

  assert.ok(f.workbenchMount, "workbench mount exists");
  const wbSummary = () => find(f.workbenchMount, (node) => node.tagName === "summary" &&
    node.textContent.startsWith("ACP activity"));
  const wbDetails = () => find(f.workbenchMount, (node) => node.tagName === "details" &&
    node.getAttribute("data-acp-activity-details") !== null);
  assert.ok(wbDetails(), "workbench details renders");
  const recentInline = scopeButtons(f.mount).find((button) =>
    button.getAttribute("data-acp-scope-filter") === "recent");
  const currentWb = scopeButtons(f.workbenchMount).find((button) =>
    button.textContent.startsWith("Current chat turn"));
  recentInline.fire("click");
  currentWb.fire("click");
  await flush();
  const failedCount = (root) => find(root, (node) =>
    node.getAttribute("data-acp-session-filter") === "failed-turns").textContent;

  const waiting = (summary) => find(summary, (node) =>
    node.getAttribute("data-acp-summary-kind") === "waiting")?.textContent ?? null;
  assert.equal(failedCount(f.mount), "Failed turns (56)", "the conversation counts only its earlier turn");
  assert.equal(failedCount(f.workbenchMount), "Failed turns (1)", "the Workbench counts only its current turn");
  assert.equal(waiting(inlineSummary()), null, "no open session belongs to the earlier turn");
  assert.equal(waiting(wbSummary()), "4 waiting for follow-up");

  // Clearing both scopes brings the two surfaces back to the same counts.
  recentInline.fire("click");
  currentWb.fire("click");
  await flush();
  assert.equal(failedCount(f.mount), "Failed turns (57)");
  assert.equal(failedCount(f.workbenchMount), "Failed turns (57)");
  assert.equal(inlineSummary().textContent, collapsedHeader, "the conversation returns to its first header");
  assert.equal(wbSummary().textContent, collapsedHeader, "both surfaces report the same header counts");
});

test("session timing omits settled-only split lines when the running request split is unknown", async () => {
  const f = fixture({ childCount: 1 });
  const item = { activityState: "working",
    messageTiming: { lastPromptAt: new Date(Date.now() - 5000).toISOString() },
    requestTiming: { requestCount: 1, totalMs: 10000, totalQueueWaitMs: 100, totalSolveMs: 9900 } };
  const card = { data: item, detail: { requestTiming: item.requestTiming },
    derivedMessageTiming: item.messageTiming };
  const lineText = (parts) => parts.lines.map((line) => line.map((part) => part.text).join(""));
  const exact = { totalMs: 10000, waitMs: 100, agentMs: 9900, running: null,
    completedCount: 1, isPartial: false };
  const exactParts = f.factory.timingPolicy.sessionActiveTimeParts(item, card, exact);
  assert.equal(exactParts.totalMs > 10000, true, "the live request is included in the total");
  assert.equal(lineText(exactParts).some((text) => /host wait|agent active/.test(text)), false,
    "settled-only split lines are omitted");
  const fallbackParts = f.factory.timingPolicy.sessionActiveTimeParts(item, card, null);
  assert.equal(fallbackParts.totalMs > 10000, true, "the fallback total includes the live request");
  assert.equal(lineText(fallbackParts).some((text) => /host wait|agent active/.test(text)), false,
    "the fallback split is unknown, not zero");
});

test("a replacement notice clears after the card gains its successor", async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, status: "failed", label: "Stale notice source",
      modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, status: "failed", binding: { sessionId: detail.childId } }),
    inspectLinkedReplacement: async () => ({ available: true, childId: "child-01",
      action: "start-replacement", recoveryLabel: "Start linked replacement" }),
    startLinkedReplacement: async () => ({ error: "blocked", code: "replacement_unavailable",
      blocked: true, replacement: { available: false, blocked: true, code: "replacement_unavailable",
        reason: "The original session still needs reconciliation." } }),
  });
  const card = await revealClosedSession(f);
  await flush(30);
  find(card, (node) => node.getAttribute?.("data-acp-action-start-replacement") != null).fire("click");
  await flush(20);
  assert.match(card.textContent, /Replacement unavailable: The original session still needs reconciliation/);
  f.children.push({ childId: "child-02", parentTaskId: TASK, agentKind: "mcode",
    targetMode: "isolated-worktree", status: "running", label: "Replacement successor",
    reopenedFromChildId: "child-01" });
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.doesNotMatch(card.textContent, /Replacement unavailable: The original session still needs reconciliation/);
  assert.match(card.textContent, /Replacement: child-02/);
});

test("observation timestamp changes do not re-request replacement availability", async () => {
  const f = fixture({ childCount: 1,
    childData: (_, record) => ({ ...record, status: "failed", label: "Stable availability",
      modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, status: "failed", binding: { sessionId: detail.childId } }),
    inspectLinkedReplacement: async (payload) => ({
      available: false, childId: payload.childId, code: "replacement_resume_available",
      action: "resume", recoveryLabel: "Resume session",
      reason: "The original session is still resumable. Use Resume session; replacement is the final resort." }),
  });
  await revealClosedSession(f);
  await flush(40);
  const beforeInspections = f.bridge.replacementInspections.length;
  f.children[0].activityObservedAt = new Date().toISOString();
  const failedFilter = find(f.mount, (node) => node.tagName === "button" &&
    /^Failed \/ unavailable/.test(node.textContent));
  failedFilter.fire("click"); await flush(30);
  assert.equal(f.bridge.replacementInspections.length, beforeInspections,
    "an observation-only timestamp does not invalidate the availability cache");
});

test("Resume Sessions selects saved unverified rows for exact Check selected reads", async () => {
  const f = fixture({ childCount: 7,
    childData: (index, record) => index <= 4
      ? { ...record, status: "failed", agentKind: "mcode", detail: null }
      : { ...record, status: "running", savedFallback: true, agentKind: "longcat",
        modelId: "longcat-model", label: "[workhorse] Live LongCat session " + index },
    detailData: (detail) => {
      const index = Number(detail.childId.slice(-2));
      return index <= 4
        ? { ...detail, status: "failed", binding: { sessionId: "sess-" + index } }
        : { ...detail, status: "running", savedFallback: true, agentKind: "longcat",
          modelId: "longcat-model", binding: { sessionId: "sess-" + index } };
    },
  });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true; resume.fire("toggle"); await flush();
  const rows = () => findAll(f.mount, (n) => n.getAttribute?.("data-acp-resume-row") !== null);
  assert.equal(rows().length, 7, "all seven Resume rows render");
  const unverified = rows().filter((row) => /Live connection unverified/.test(row.textContent));
  assert.equal(unverified.length, 3, "the three saved LongCat rows name unverified live state");
  unverified.forEach((row) => {
    const checkbox = find(row, (n) => n.tagName === "input");
    const check = find(row, (n) => n.getAttribute?.("data-acp-resume-row-check") !== null);
    assert.ok(checkbox && !checkbox.disabled, "the unverified row is selectable");
    assert.ok(check && check.textContent === "Check session", "the exact per-row check remains available");
  });
  const ids = rows().map((row) => row.getAttribute("data-acp-resume-row"));
  const readIds = [];
  const originalRead = f.bridge.read;
  f.bridge.read = async function (params) { readIds.push(params.childId); return originalRead.call(this, params); };
  for (const id of ids) {
    const row = find(f.mount, (n) => n.getAttribute?.("data-acp-resume-row") === id);
    const checkbox = find(row, (n) => n.tagName === "input");
    assert.equal(checkbox.disabled, false, "every checkable row is selectable");
    checkbox.checked = true; checkbox.fire("change");
    await flush();
  }
  const checkSelected = find(f.mount, (n) => n.tagName === "button" && n.textContent === "Check selected (7)");
  assert.ok(checkSelected, "Check selected carries the exact seven-row subset");
  const resumeSelected = find(f.mount, (n) => n.tagName === "button" && /^Resume selected/.test(n.textContent));
  assert.equal(resumeSelected.textContent, "Resume selected",
    "Resume selected counts actionable rows before Check selected prunes saved blocked rows");
  assert.equal(resumeSelected.getAttribute("aria-label"),
    "Resume 0 selected ACP sessions after exact check",
    "the Resume selected accessibility label describes actionable rows before the check");
  checkSelected.fire("click");
  await flush(80);
  assert.equal(readIds.length, 7, "Check selected issues one exact read per selected row");
  assert.equal(new Set(readIds).size, 7, "the exact selected subset is checked once");
  assert.equal(f.bridge.sends.length, 0, "Check selected never sends a prompt");
  unverified.forEach((row) => {
    const current = find(f.mount, (n) => n.getAttribute?.("data-acp-resume-row") === row.getAttribute("data-acp-resume-row"));
    assert.doesNotMatch(current.textContent, /Live connection unverified/,
      "the exact read replaces the stale unverified copy");
    assert.match(current.textContent, /Not eligible: /,
      "the exact read reports the resolved eligibility outcome");
  });
});

test("Resume Sessions surfaces a blocked exact read without sending", async () => {
  const f = fixture({ childCount: 2,
    childData: (index, record) => index === 1
      ? { ...record, status: "failed", agentKind: "mcode" }
      : { ...record, status: "running", savedFallback: true, agentKind: "longcat",
        modelId: "longcat-model", label: "[workhorse] Live LongCat session" },
    detailData: (detail) => Number(detail.childId.slice(-2)) === 1
      ? { ...detail, status: "failed", binding: { sessionId: "sess-1" } }
      : { ...detail, status: "running", savedFallback: true, agentKind: "longcat",
        modelId: "longcat-model", binding: { sessionId: "sess-2" } },
  });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true; resume.fire("toggle"); await flush();
  const rows = () => findAll(f.mount, (n) => n.getAttribute?.("data-acp-resume-row") !== null);
  for (const row of rows()) {
    const checkbox = find(row, (n) => n.tagName === "input");
    checkbox.checked = true; checkbox.fire("change"); await flush();
  }
  const originalRead = f.bridge.read;
  f.bridge.read = async function (params) {
    if (params.childId === "child-02") return { error: "host blocked the exact read" };
    return originalRead.call(this, params);
  };
  const checkSelected = find(f.mount, (n) => n.tagName === "button" && n.textContent === "Check selected (2)");
  assert.ok(checkSelected);
  checkSelected.fire("click");
  await flush(80);
  const blockedRow = find(f.mount, (n) => n.getAttribute?.("data-acp-resume-row") === "child-02");
  const blockedInput = find(blockedRow, (n) => n.tagName === "input");
  assert.equal(f.bridge.sends.length, 0, "a blocked exact read never sends a prompt");
  assert.match(blockedRow.textContent, /host blocked the exact read/,
    "the blocked read reports the exact host error");
  assert.doesNotMatch(blockedRow.textContent, /Live connection unverified/,
    "the stale unverified copy is replaced");
  assert.equal(find(blockedRow, (n) => n.getAttribute?.("data-acp-resume-severity") !== null)
    .getAttribute("data-acp-resume-severity"), "warning");
  assert.equal(blockedInput.disabled, true, "a failed exact read deselects the row");
  assert.equal(blockedInput.checked, false, "a failed exact read clears the checkbox");
  assert.match(f.mount.textContent, /1 session could not be checked/,
    "the Resume status banner reports the failed exact read");
  const resumeSelected = find(f.mount, (n) => n.tagName === "button" && /^Resume selected/.test(n.textContent));
  assert.doesNotMatch(resumeSelected.textContent, /\(2\)/,
    "Resume selected excludes the blocked row");
});

test("Resume check-only selection stays disabled for needs-review and failed checks", async () => {
  const f = fixture({ childCount: 3,
    childData: (index, record) => index === 1
      ? { ...record, status: "failed", agentKind: "mcode" }
      : index === 2
        ? { ...record, status: "reconciliation-required", agentKind: "pi",
          label: "[workhorse] Needs review", reconciliationRequired: true }
        : { ...record, status: "failed", agentKind: "claude-code",
          label: "[workhorse] Read error session" },
    detailData: (detail) => Number(detail.childId.slice(-2)) === 2
      ? { ...detail, status: "reconciliation-required", reconciliationRequired: true,
        binding: { sessionId: "sess-2" } }
      : { ...detail, status: "failed", binding: { sessionId: "sess-" + detail.childId.slice(-1) } },
  });
  await flush();
  const resume = find(f.mount, (n) => n.tagName === "details" &&
    n.getAttribute("data-acp-resume-details") !== null);
  resume.open = true; resume.fire("toggle"); await flush();
  const row = (id) => find(f.mount, (n) => n.getAttribute?.("data-acp-resume-row") === id);
  const heldInput = find(row("child-02"), (n) => n.tagName === "input");
  assert.equal(heldInput.disabled, true, "needs-review rows are not selectable for check-only expansion");
  const failedInput = find(row("child-03"), (n) => n.tagName === "input");
  assert.equal(failedInput.disabled, false, "precheck-valid failed rows remain selectable");
  const originalRead = f.bridge.read;
  f.bridge.read = async function (params) {
    if (params.childId === "child-03") throw new Error("fixture read failure");
    return originalRead.call(this, params);
  };
  const check = find(f.mount, (n) => n.tagName === "button" && n.textContent === "Check eligibility");
  assert.ok(check);
  check.fire("click"); await flush(80);
  assert.equal(find(row("child-02"), (n) => n.tagName === "input").disabled, true,
    "a needs-review row stays deselected after an exact check");
  assert.equal(find(row("child-03"), (n) => n.tagName === "input").disabled, true,
    "a failed exact read deselects the row");
  assert.match(row("child-03").textContent, /fixture read failure/);
  assert.equal(f.bridge.sends.length, 0, "failed checks never send");
});

test("R16: a settled recovery over an empty queue reports an empty queue (no amber row)", async () => {
  // Host-backed: a settled disk scan with no entries must report no recoveryPending.
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-panel-r16-"));
  const { createChildTaskStore } = await import("./child-task-store-v2.mjs");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  try {
    const store = createChildTaskStore({ rootDir });
    const host = createAcpChildTaskHost({ rootDir, storeFactory: () => store });
    const child = await store.create({ parentTaskId: "task-r16", agentKind: "test-agent", targetMode: "read-only", target: "/workspace", projectRoot: "/workspace", modelId: "test-model", effortId: "high", catalogRevision: "a".repeat(64), runtimeRevision: "a".repeat(64), actor: "user", text: "initial" });
    const childId = child.childId;
    // Drive a real host read to force the disk scan to settle empty.
    const read1 = await host.read({ conversationId: "task-r16", childId });
    // after the first read the background recovery settles; second read reports settled empty.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const read2 = await host.read({ conversationId: "task-r16", childId });
    const followUps = read2.json?.followUps;
    if (followUps) {
      assert.equal(followUps.recoveryPending, undefined, "settled empty recovery has no recoveryPending");
      assert.equal(followUps.journalError, undefined, "settled empty has no journalError");
    }
    // Panel check: no amber row when the host reports settled empty.
    const f = fixture({ childCount: 1,
      childData: (index, record) => ({ ...record, childId: "child-empty", followUps: followUps ?? { schema: 1, queueLength: 0, draining: false, state: null, messageIds: [], recentMessageIds: [], items: [], recent: [] } }),
      detailData: (detail) => ({ ...detail, childId: "child-empty", followUps: followUps ?? { schema: 1, queueLength: 0, draining: false, state: null, messageIds: [], recentMessageIds: [], items: [], recent: [] } }),
    });
    await flush();
    const pending = find(f.mount, (n) => n.getAttribute && n.getAttribute("data-acp-followup-recovery") !== null);
    assert.equal(pending, null, "no recoveryPending amber row when the queue is empty and settled");
    await host.shutdown();
  } finally {
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}
  }
});

test("Last activity offers the bounded windows and reports the narrowed scope", async () => {
  const f = fixture({ childCount: 4 });
  await flush();
  const group = () => find(f.mount, (node) => node.getAttribute?.("data-acp-last-activity-filters") !== null);
  const radios = () => findAll(group(), (node) => node.tagName === "input" && node.type === "radio");
  const checkedValue = () => (radios().find((input) => input.checked === true) || {}).value || null;
  assert.ok(group(), "the Last activity checklist renders");
  assert.equal(group().getAttribute("role"), "radiogroup", "the choices are one accessible single-select group");
  assert.equal(group().getAttribute("aria-label"), "Last activity");
  assert.deepEqual([...group().children].map((label) => label.textContent),
    ["Any time", "Last 6 hours", "Last 12 hours", "Last 24 hours", "Older than 1 day"]);
  assert.equal(radios().length, 5);
  assert.equal(checkedValue(), "any", "Any time is the default");
  assert.equal(new Set(radios().map((input) => input.name)).size, 1, "one native radio group");
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-last-activity-filters\]\{[^}]*display:grid/,
    "the checklist shares the filter grid");
  assert.match(css, /\[data-acp-last-activity-filters\] label\[data-acp-filter-chip\]\{[^}]*min-height:32px/,
    "the choices use the shared checklist treatment");
  assert.match(css, /\[data-acp-last-activity-filters\] label\[data-acp-filter-chip\]:has\(input:checked\)\{[^}]*background:color-mix/,
    "the selected choice has a visible checked treatment");
  const choose = (value) => {
    const input = radios().find((item) => item.value === value);
    input.checked = true;
    input.fire("change");
  };
  choose("24h");
  await flush();
  assert.equal(checkedValue(), "24h", "the selected window survives a render");
  assert.deepEqual(radios().filter((input) => input.checked === true).map((input) => input.value),
    ["24h"], "exactly one window stays checked");
  const summary = find(f.mount, (node) => node.getAttribute("data-acp-filter-summary") !== null);
  assert.match(summary.textContent, /Last activity Last 24 hours/,
    "the neutral summary names the narrowed time scope");
  assert.ok(find(summary, (node) => node.getAttribute?.("data-acp-filter-summary-label") !== null &&
    node.textContent === "Last activity"), "the summary uses the neutral label/value pair");
  choose("any");
  await flush();
  assert.doesNotMatch(summary.textContent, /Last activity/, "Any time removes the narrowed entry");
});

test("a mixed-model cost aggregate hides timing and restores it for one selected model", async () => {
  const f = fixture({ childCount: 3, childData: (index, record) => ({ ...record,
    agentKind: "mcode", modelId: index === 1 ? "minimax-code" : "minimax-max",
    status: "succeeded", usageUsd: index * 0.25, usageSource: "provider-reported",
    usageTokens: { inputTokens: index * 1000, outputTokens: index * 100, cacheReadTokens: index * 400,
      source: "agent-artifact", observedAt: new Date().toISOString() },
    requestTiming: { requestCount: index, meanTotalMs: index * 40000, meanQueueWaitMs: 500,
      queueWaitCount: index, observedAt: new Date().toISOString() } }) });
  await flush();
  const showClosed = find(f.mount, (node) => node.tagName === "button" && /^Show closed \/ unavailable/.test(node.textContent));
  assert.ok(showClosed, "the completed sessions can be included");
  showClosed.fire("click"); await flush();
  const aggregate = findAll(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-row") !== null)[0];
  assert.ok(aggregate, "the multi-session aggregate renders");
  const panelsOf = (card) => [...card.children]
    .filter((child) => child.getAttribute?.("data-acp-cost-metric-panel") != null);
  const names = panelsOf(aggregate).map((panel) => panel.getAttribute("data-acp-cost-metric-panel"));
  assert.deepEqual(names, ["models", "tokens", "cost"],
    "the mixed-model grid omits the entire timing column");
  assert.equal(findAll(aggregate, (node) =>
    node.getAttribute?.("data-acp-cost-metric") === "context").length, 0,
  "no aggregate context slot is rendered for more than one session");
  assert.equal(costAggregateField(aggregate, "Context"), null,
    "the aggregate never presents context across sessions");
  assert.doesNotMatch(aggregate.textContent, /with context data/,
    "no aggregate context coverage line is calculated or shown");
  const fieldsOf = (panel) => [...panel.children].map((field) => field.getAttribute("data-acp-info-field"));
  assert.deepEqual(fieldsOf(panelsOf(aggregate)[0]), ["Agents and models"],
    "the models column no longer carries cost or coverage");
  assert.deepEqual(fieldsOf(panelsOf(aggregate)[2]), ["Known cost", "Coverage"],
    "known cost and coverage appear together, once, in their own column");
  assert.equal(costAggregateField(aggregate, "Known cost"), "$1.5000");
  assert.equal(costAggregateField(aggregate, "Coverage"), "3 reported · 0 not reported");
  assert.match(costAggregateField(aggregate, "Tokens"), /Uncached input 6\.0k/);
  assert.match(costAggregateField(aggregate, "Token coverage"), /^Input 3\/3Output 3\/3/);
  assert.equal(costAggregateField(aggregate, "Request time"), null);
  assert.equal(findAll(aggregate, (node) =>
    node.getAttribute?.("data-acp-cost-metric") === "cost").length, 1,
  "known cost appears exactly once in the metric grid");
  assert.equal(findAll(aggregate, (node) =>
    node.getAttribute?.("data-acp-cost-metric") === "coverage").length, 1,
  "reporting coverage appears exactly once in the metric grid");
  assert.equal(findAll(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-session-row") !== null).length, 3,
  "every included session keeps its individual detail card");
  const modelsToggle = findAll(f.mount, (node) => node.textContent === "Models · 2 of 2 selected")[0];
  modelsToggle.fire("click"); await flush();
  const excludedModel = findAll(f.mount, (node) =>
    node.getAttribute?.("data-acp-cost-model-choice") === JSON.stringify(["mcode", "minimax-code"]))[0];
  excludedModel.checked = false;
  excludedModel.fire("change"); await flush();
  assert.deepEqual(panelsOf(aggregate).map((panel) => panel.getAttribute("data-acp-cost-metric-panel")),
    ["models", "tokens", "speed", "cost"],
    "the timing column returns for multiple sessions of the selected model");
  assert.match(costAggregateField(aggregate, "Request time"), /mean /);
});

test("multi-session cost and coverage distinguish unreported, partial and genuine zero currency", async () => {
  const aggregate = (mount) => findAll(mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-row") !== null)[0];
  const partial = fixture({ childCount: 3, childData: (index, record) => ({ ...record,
    status: "succeeded",
    usageUsd: index === 1 ? 0 : index === 2 ? 0.25 : null,
    usageSource: index === 1 ? "provider-reported" : index === 2 ? "estimated" : null }) });
  await flush();
  const partialAggregate = aggregate(partial.mount);
  assert.equal(costAggregateField(partialAggregate, "Cost incl. estimates"), "$0.2500 estimated",
    "a partially reported total keeps the estimated amount and currency");
  assert.equal(costAggregateField(partialAggregate, "Coverage"),
    "1 reported · 1 estimated · 1 not reported", "partial coverage is stated, not collapsed to zero");
  assert.notEqual(costAggregateField(partialAggregate, "Cost incl. estimates"), "Not reported");
  assert.doesNotMatch(costAggregateField(partialAggregate, "Cost incl. estimates"), /\$0\.0000/);

  const missing = fixture({ childCount: 2, childData: (_index, record) => ({ ...record,
    status: "succeeded", usageUsd: null, usageSource: null }) });
  await flush();
  const missingAggregate = aggregate(missing.mount);
  assert.equal(costAggregateField(missingAggregate, "Known cost"), "Not reported",
    "an unreported multi-session cost stays Not reported, not zero currency");
  assert.equal(costAggregateField(missingAggregate, "Coverage"), "0 reported · 2 not reported");
  assert.doesNotMatch(missingAggregate.textContent, /\$0\.0000/);

  const zero = fixture({ childCount: 2, childData: (_index, record) => ({ ...record,
    status: "succeeded", usageUsd: 0, usageSource: "provider-reported" }) });
  await flush();
  const zeroAggregate = aggregate(zero.mount);
  assert.equal(costAggregateField(zeroAggregate, "Known cost"), "$0.0000",
    "a genuinely reported zero keeps its currency and is not Not reported");
  assert.equal(costAggregateField(zeroAggregate, "Coverage"), "2 reported · 0 not reported",
    "reported-zero coverage is complete");
  assert.notEqual(costAggregateField(zeroAggregate, "Known cost"), "Not reported");
});

test("grouped multi-session aggregates omit context while single-session nested aggregates keep it", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => ({ ...record,
    agentKind: index === 1 ? "mcode" : "muse", label: "[workhorse] Session " + index,
    modelId: "minimax-code",
    status: "succeeded", usageUsd: index * 0.25, usageSource: "provider-reported" }) });
  await flush();
  const role = groupChoice(f.mount, "role"), agent = groupChoice(f.mount, "agent");
  role.checked = true; role.fire("change");
  agent.checked = true; agent.fire("change");
  await flush();
  const breakdown = find(f.mount, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-cards") !== null);
  const top = breakdown.children.filter((node) => node.tagName === "details");
  const roleCard = top.find((card) => card.getAttribute("data-acp-cost-kind") === "role");
  assert.ok(roleCard, "the role aggregate renders");
  const roleGrid = find(roleCard, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-row") !== null);
  assert.equal(costAggregateField(roleGrid, "Context"), null,
    "a two-session role aggregate omits aggregate context");
  assert.equal(findAll(roleGrid, (node) =>
    node.getAttribute?.("data-acp-cost-metric") === "context").length, 0);
  const rolePanels = [...roleGrid.children]
    .filter((child) => child.getAttribute?.("data-acp-cost-metric-panel") != null)
    .map((panel) => panel.getAttribute("data-acp-cost-metric-panel"));
  assert.deepEqual(rolePanels, ["models", "tokens", "cost"],
    "the grouped multi-session aggregate uses the cost column layout; the speed panel needs one timing model");
  // Nested per-agent aggregates each contain one session, so they keep the
  // one-session layout and its context column; the individual cards remain too.
  const agentCards = findAll(roleCard, (node) => node.tagName === "details" &&
    node.getAttribute("data-acp-cost-card") !== null && node.getAttribute("data-acp-cost-kind") === "agent");
  assert.equal(agentCards.length, 2, "each agent keeps its own nested aggregate");
  for (const card of agentCards) {
    const grid = find(card, (node) => node.getAttribute && node.getAttribute("data-acp-cost-row") !== null);
    assert.notEqual(costAggregateField(grid, "Context"), null,
      "a one-session nested aggregate keeps its context column");
    const panels = [...grid.children]
      .filter((child) => child.getAttribute?.("data-acp-cost-metric-panel") != null)
      .map((panel) => panel.getAttribute("data-acp-cost-metric-panel"));
    assert.deepEqual(panels, ["cost", "tokens", "speed", "context"]);
  }
  assert.equal(findAll(roleCard, (node) =>
    node.getAttribute && node.getAttribute("data-acp-cost-session-row") !== null).length, 2,
  "individual detail cards are preserved");
});

test("activity-card helpers preserve saved fastMode across running follow-up and summary-only replacement", async () => {
  // Running follow-up uses childConfig(card) -> carries detail.fastMode.
  const openFixture = fixture({
    childCount: 1,
    childData: (_index, record) => ({
      ...record,
      agentKind: "codex-acp",
      targetMode: "read-only",
      status: "running",
      modelId: "minimax-code",
      effortId: "high",
    }),
    detailData: (detail) => ({
      ...detail,
      agentKind: "codex-acp",
      targetMode: "read-only",
      status: "running",
      fastMode: true,
      binding: { sessionId: detail.childId },
    }),
  });
  await flush();
  const openCard = sessionCards(openFixture.mount)[0];
  assert.ok(openCard);
  openCard.open = true;
  openCard.fire("toggle");
  await flush(40);
  const followUpDraft = find(openCard, (node) => node.tagName === "textarea");
  followUpDraft.value = "Continue with fast mode";
  followUpDraft.fire("input");
  await flush(5);
  const sendButton = find(openCard, (node) => node.tagName === "button" &&
    /Send follow-up/i.test(node.textContent));
  assert.equal(sendButton.disabled, false);
  sendButton.fire("click");
  await flush(10);
  assert.equal(openFixture.bridge.sends.length, 1);
  assert.equal(openFixture.bridge.sends[0].agentConfig.fastMode, true);

  // Closed linked replacement uses currentChildConfig(card) -> falls back to card.data.fastMode when detail omits it.
  const closedFixture = fixture({
    childCount: 1,
    childData: (_index, record) => ({
      ...record,
      agentKind: "codex-acp",
      targetMode: "read-only",
      status: "failed",
      modelId: "minimax-code",
      effortId: "high",
      fastMode: true,
    }),
    detailData: (detail) => ({
      ...detail,
      agentKind: "codex-acp",
      targetMode: "read-only",
      status: "failed",
      binding: { sessionId: detail.childId },
    }),
  });
  closedFixture.bridge.agents[0].kind = "codex-acp";
  const closedCard = await revealClosedSession(closedFixture);
  const replacementDraft = find(closedCard, (node) => node.tagName === "textarea");
  replacementDraft.value = "Replace with saved fast mode";
  replacementDraft.fire("input");
  await flush(5);
  const startReplacement = find(closedCard, (node) => node.tagName === "button" &&
    node.textContent === "Start linked replacement child");
  assert.equal(startReplacement.disabled, false);
  startReplacement.fire("click");
  await flush(10);
  assert.equal(closedFixture.bridge.sends.length, 1);
  assert.equal(closedFixture.bridge.sends[0].agentConfig.fastMode, true);
});

test("Workbench Activity defaults to open sessions from the last day and reveals exact historical links", async () => {
  const now = Date.now();
  const f = fixture({
    childCount: 4,
    mountWorkbench: true,
    childData: (index, record) => ({
      ...record,
      ...(index === 3 ? { status: "closed" } : {}),
      createdAt: index <= 3 ? new Date(now - (index === 2 ? 48 * 60 * 60 * 1000 : 60_000)).toISOString() : undefined,
    }),
  });
  await flush();
  const surface = f.workbenchMount;
  const time = (root, value) => find(root, n => n.type === "radio" && n.value === value);
  const status = (root, text) => find(root, n => n.tagName === "button" && n.textContent.startsWith(text));
  const cardIds = (root) => sessionCards(root).map(card => card.getAttribute("data-acp-session-card"));
  assert.equal(time(surface, "24h").checked, true);
  assert.equal(time(f.mount, "any").checked, true);
  assert.equal(status(surface, "Open & recovering").getAttribute("aria-pressed"), "true");
  assert.equal(status(surface, "Show closed").getAttribute("aria-pressed"), "false");
  assert.deepEqual(cardIds(surface), [f.children[0].childId]);

  for (const historical of f.children.slice(1, 3)) {
    f.revealInWorkbench(historical.childId);
    await flush();
    assert.deepEqual(new Set(cardIds(surface)), new Set([f.children[0].childId, historical.childId]));
    assert.equal(sessionCards(surface).find(card => card.getAttribute("data-acp-session-card") === historical.childId).open, true);
    assert.equal(status(surface, "Show closed").getAttribute("aria-pressed"), "false");
    assert.equal(time(surface, "24h").checked, true);
  }

  const older = time(surface, "older");
  older.checked = true;
  older.fire("change");
  f.emitChildChange();
  f.fireTimer();
  await flush();
  assert.equal(older.checked, true);
  assert.deepEqual(cardIds(surface), [f.children[1].childId]);

  const remount = new Element("div");
  f.body.appendChild(remount);
  const release = f.factory.mount(remount, TASK, undefined, undefined, "workbench");
  mountedPanels.add(() => { release(); remount.remove(); });
  await flush();
  assert.equal(time(remount, "older").checked, true);
  assert.equal(status(remount, "Show closed").getAttribute("aria-pressed"), "false");

  const newChat = new Element("div");
  f.body.appendChild(newChat);
  const releaseNew = f.factory.mount(newChat, "different-activity-chat", undefined, undefined, "workbench");
  mountedPanels.add(() => { releaseNew(); newChat.remove(); });
  await flush();
  assert.equal(time(newChat, "24h").checked, true);
  assert.equal(status(newChat, "Open & recovering").getAttribute("aria-pressed"), "true");
});

test("a fresh Workbench Activity open ignores the conversation's closed and turn filters", async () => {
  const f = fixture({
    childCount: 2,
    childData: (index, record) => ({
      ...record,
      ...(index === 2 ? { status: "closed" } : {}),
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    }),
  });
  await flush();
  const status = (root, text) => find(root, n => n.tagName === "button" && n.textContent.startsWith(text));
  const current = (root) => scopeButtons(root).find(n => n.getAttribute("data-acp-scope-filter") === "turn");
  const time = (root, value) => find(root, n => n.type === "radio" && n.value === value);
  const inlineClosed = status(f.mount, "Show closed");
  inlineClosed.fire("click");
  current(f.mount).fire("click");
  assert.equal(inlineClosed.getAttribute("aria-pressed"), "true");
  assert.equal(current(f.mount).getAttribute("aria-pressed"), "true");

  const workbench = lateWorkbench(f);
  await flush();
  const workbenchClosed = status(workbench, "Show closed");
  assert.equal(workbenchClosed.getAttribute("aria-pressed"), "false");
  assert.equal(current(workbench).getAttribute("aria-pressed"), "false");
  assert.equal(time(workbench, "24h").checked, true);
  assert.equal(status(workbench, "Open & recovering").getAttribute("aria-pressed"), "true");

  workbenchClosed.fire("click");
  inlineClosed.fire("click");
  f.emitChildChange();
  await flush();
  assert.equal(workbenchClosed.getAttribute("aria-pressed"), "true");
  assert.equal(inlineClosed.getAttribute("aria-pressed"), "false");
  assert.equal(current(f.mount).getAttribute("aria-pressed"), "true");
  assert.equal(current(workbench).getAttribute("aria-pressed"), "false");
});

test("Workbench Activity stored-only views and turn or source filters require explicit closed visibility", async () => {
  const f = fixture({
    childCount: 2,
    mountWorkbench: true,
    acpEnabled: false,
    storedOnly: true,
    childData: (_, record) => ({ ...record, status: "closed", createdAt: new Date(Date.now() - 60_000).toISOString() }),
  });
  await flush();
  const surface = f.workbenchMount;
  const closed = find(surface, n => n.tagName === "button" && n.textContent.startsWith("Show closed"));
  const open = find(surface, n => n.tagName === "button" && n.textContent.startsWith("Open & recovering"));
  const current = scopeButtons(surface).find(n => n.getAttribute("data-acp-scope-filter") === "turn");
  const panel = scopeButtons(surface).find(n => n.getAttribute("data-acp-scope-filter") === "panel");
  assert.equal(closed.getAttribute("aria-pressed"), "false");
  assert.equal(sessionCards(surface).length, 0);
  current.fire("click");
  panel.fire("click");
  assert.equal(closed.getAttribute("aria-pressed"), "false");
  panel.fire("click");
  closed.fire("click");
  assert.equal(closed.getAttribute("aria-pressed"), "true");
  assert.equal(sessionCards(surface).length, 2);
  f.emitChildChange();
  await flush();
  assert.equal(closed.getAttribute("aria-pressed"), "true");
  open.fire("click");
  assert.equal(closed.getAttribute("aria-pressed"), "false");
  assert.equal(open.getAttribute("aria-pressed"), "true");
  assert.equal(find(surface, n => n.type === "radio" && n.value === "24h").checked, true);
  assert.equal(sessionCards(surface).length, 0);
});

test("Last activity retains each placement's choice across repeated updates", async () => {
  const f = fixture({ childCount: 3, mountWorkbench: true });
  await flush();
  function radios(mount) {
    const group = find(mount, node => node.getAttribute("data-acp-last-activity-filters") !== null);
    return findAll(group, node => node.type === "radio");
  }
  function choose(mount, value) {
    const input = radios(mount).find(item => item.value === value);
    input.checked = true;
    input.fire("change");
  }
  assert.notEqual(radios(f.mount)[0].name, radios(f.workbenchMount)[0].name,
    "separate names prevent native radio selection from clearing the other placement");
  choose(f.mount, "6h");
  choose(f.workbenchMount, "older");
  for (let i = 0; i < 3; i++) {
    f.emitChildChange();
    await flush();
    assert.deepEqual(radios(f.mount).filter(input => input.checked).map(input => input.value), ["6h"]);
    assert.deepEqual(radios(f.workbenchMount).filter(input => input.checked).map(input => input.value), ["older"]);
  }
});

test("the open and recovering scope visibly accounts for seven of 153 sessions", async () => {
  const f = fixture({ childCount: 153, mountWorkbench: true, childData: (index, record) => ({
    ...record, status: index <= 8 ? "running" : "cancelled",
    ...(index === 1 ? { turnStatus: "failed", needsAttention: true } : {}),
  }) });
  await flush();
  for (const mount of [f.mount, f.workbenchMount]) {
    const findButton = pattern => find(mount, node => node.tagName === "button" && pattern.test(node.textContent));
    const open = findButton(/^Open & recovering/);
    assert.ok(open);
    open.fire("click");
    assert.equal(open.getAttribute("aria-pressed"), "true");
    assert.equal(findButton(/^Show closed/).getAttribute("aria-pressed"), "false");
    assert.equal(open.textContent, "Open & recovering (7)");
    const summary = find(mount, node => node.getAttribute("data-acp-filter-summary") !== null);
    assert.match(summary.textContent, /Showing 7 of 153 sessions/);
    assert.match(summary.textContent, /Open and recovering sessions/);
    assert.equal(find(mount, node => node.getAttribute("data-acp-overview-count") === "total").textContent,
      "7 sessions");
    assert.equal(findAll(mount, node => node.getAttribute("data-acp-session-card") !== null).length, 7);
    findButton(/^Show closed/).fire("click");
    assert.equal(open.getAttribute("aria-pressed"), "false");
    assert.match(summary.textContent, /All statuses/);
  }
});


test("ACP activity counts terminal sessions when their cards are in the selected scope", async () => {
  const open = (record) => ({ ...record, status: "running", activityState: "idle",
    activityObservedAt: new Date().toISOString(), progress: { status: "idle" } });
  const f = fixture({
    childCount: 4,
    childData: (index, record) => {
      if (index === 2) return { ...record, status: "cancelled" };
      return open(record);
    },
  });
  await flush();
  const summary = () => find(f.mount, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  const total = () => find(f.mount, n => n.getAttribute?.("data-acp-overview-count") === "total");
  assert.match(summary().textContent, /3 waiting for follow-up/);
  assert.doesNotMatch(summary().textContent, /cancelled|closed/);
  assert.equal(total().textContent, "3 sessions");

  f.children[2].status = "cancelled";
  f.emitChildChange();
  for (let i = 0; i < 8; i++) f.fireTimer();
  await flush();
  assert.match(summary().textContent, /2 waiting for follow-up/);
  assert.doesNotMatch(summary().textContent, /cancelled/);
  assert.equal(total().textContent, "2 sessions");

  f.children[3].status = "succeeded";
  f.emitChildChange();
  for (let i = 0; i < 8; i++) f.fireTimer();
  await flush();
  assert.match(summary().textContent, /1 waiting for follow-up/);
  assert.doesNotMatch(summary().textContent, /cancelled|closed/);
  assert.equal(total().textContent, "1 session");

  const showClosed = findAll(f.mount, n => /^Show closed/.test(n.textContent || ""))[0];
  assert.ok(showClosed, "the closed toggle is present");
  showClosed.fire("click");
  await flush();
  assert.equal(total().textContent, "4 sessions");
  assert.match(summary().textContent, /2 cancelled/);
  assert.match(summary().textContent, /1 closed/);
});

test("ACP off keeps historical cancelled and closed totals", async () => {
  const f = fixture({
    childCount: 3, acpEnabled: false,
    childData: (index, record) => index === 1 ? { ...record, status: "cancelled" }
      : index === 2 ? { ...record, status: "succeeded" } : record,
  });
  await flush();
  const summary = find(f.mount, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  assert.match(summary.textContent, /ACP off/);
  assert.doesNotMatch(summary.textContent, /cancelled|closed/, "the default ACP-off scope lists no historical rows");
  const showClosed = findAll(f.mount, n => /^Show closed/.test(n.textContent || ""))[0];
  assert.ok(showClosed, "the closed toggle is present when ACP is off");
  showClosed.fire("click");
  await flush();
  assert.match(summary.textContent, /1 cancelled/, "historical cancelled totals show when ACP is off and closed rows are in scope");
  assert.match(summary.textContent, /1 closed/, "historical closed totals show when ACP is off and closed rows are in scope");
});

test("ACP activity counts agree across inline, Workbench and a later remount of one task", async () => {
  const open = (record) => ({ ...record, status: "running", activityState: "idle",
    activityObservedAt: new Date().toISOString(), progress: { status: "idle" } });
  const f = fixture({ childCount: 3, mountWorkbench: true, childData: (index, record) => open(record) });
  await flush();
  const summaryIn = (root) => find(root, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  assert.match(summaryIn(f.mount).textContent, /3 waiting for follow-up/);
  assert.doesNotMatch(summaryIn(f.workbenchMount).textContent, /cancelled|closed/);

  // A live cancel reaches both mounts of the same task; each shows the same count.
  f.children[1].status = "cancelled";
  f.emitChildChange();
  for (let i = 0; i < 8; i++) f.fireTimer();
  await flush();
  assert.match(summaryIn(f.mount).textContent, /2 waiting for follow-up/);
  assert.doesNotMatch(summaryIn(f.mount).textContent, /cancelled/,
    "a terminal session leaves the live counts");
  assert.equal(summaryIn(f.workbenchMount).textContent, summaryIn(f.mount).textContent,
    "both mounts of the same task report the same counts");

  // A later mount of the same task (the view was switched) keeps the observed count.
  const remount = new Element("div");
  f.body.appendChild(remount);
  const release = f.factory.mount(remount, TASK, [{ turn: { turnId: TURN, status: "completed" } }], undefined, "conversation");
  for (let i = 0; i < 8; i++) f.fireTimer();
  await flush();
  assert.equal(summaryIn(remount).textContent, summaryIn(f.mount).textContent,
    "a remounted surface keeps the observed counts");
  assert.doesNotMatch(summaryIn(remount).textContent, /closed/);
  if (typeof release === "function") release();
});

test("ACP activity counts never show history from a remount when ACP is on", async () => {
  const f = fixture({ childCount: 3, mountWorkbench: true,
    childData: (index, record) => index === 0 ? { ...record, status: "cancelled" } : { ...record, status: "running",
      activityState: "idle", activityObservedAt: new Date().toISOString(), progress: { status: "idle" } } });
  await flush();
  const summaryIn = (root) => find(root, n => n.tagName === "summary" && n.textContent.startsWith("ACP activity"));
  assert.doesNotMatch(summaryIn(f.mount).textContent, /cancelled|closed/, "history never seen open is not counted");
  assert.doesNotMatch(summaryIn(f.workbenchMount).textContent, /cancelled|closed/);
});

// The cost breakdown of the ACP panel. Its cards are persistent: a card keeps
// the DOM it has when what it shows did not change, so a poll that changed
// one session does not rebuild the rest of the breakdown.
const costRowsBySession = (root) => {
  const rows = new Map();
  findAll(root, (node) => node.getAttribute && node.getAttribute("data-acp-cost-session-row") !== null)
    .forEach((row) => rows.set(row.getAttribute("data-acp-cost-session-id"), row));
  return rows;
};
const costTimingGrid = (row) => row
  ? findAll(row, (node) => node.getAttribute("data-acp-request-timing-grid") !== null)[0] ?? null
  : null;
const costMoreButton = (root) => find(root,
  (node) => node.getAttribute && node.getAttribute("data-acp-cost-more") !== null);

test("the cost breakdown builds the sessions of a group in pages", async () => {
  const f = fixture({ childCount: 30 });
  await flush();
  assert.equal(costRowsBySession(f.mount).size, 25, "only the first page of the group's sessions is built");
  const more = costMoreButton(f.mount);
  assert.ok(more, "the group asks for the sessions it did not build");
  assert.equal(more.textContent, "Show 5 more sessions");
  more.fire("click");
  await flush();
  assert.equal(costRowsBySession(f.mount).size, 30, "the reader gets every session of the group");
  const fewer = costMoreButton(f.mount);
  assert.equal(fewer.textContent, "Show fewer sessions");
  fewer.fire("click");
  await flush();
  assert.equal(costRowsBySession(f.mount).size, 25, "the group returns to its first page");
});

test("a changed session rebuilds only its own cost card", async () => {
  const f = fixture({ childCount: 3, childData: (index, record) => ({ ...record,
    modelId: "minimax-code", usageUsd: 0.25, usageSource: "provider-reported",
    usageTokens: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 4000,
      source: "agent-artifact", observedAt: new Date().toISOString() } }) });
  await flush();
  const before = costRowsBySession(f.mount);
  assert.equal(before.size, 3, "every session has its own card");
  f.children[1].usageUsd = 0.75;
  f.emitChildChange();
  for (let i = 0; i < 8; i++) f.fireTimer();
  await flush();
  const after = costRowsBySession(f.mount);
  assert.equal(after.size, 3);
  assert.notStrictEqual(after.get("child-02"), before.get("child-02"), "the changed session is rebuilt");
  assert.strictEqual(after.get("child-01"), before.get("child-01"), "the other sessions keep their card");
  assert.strictEqual(after.get("child-03"), before.get("child-03"), "the other sessions keep their card");
});

test("OpenCode retry shows a countdown in Activity and clears on settlement", async () => {
  const now = Date.now();
  const f = fixture({ childCount: 1, manualClock: true, childData: (_index, record) => ({ ...record,
    agentKind: "opencode", activityState: "working", activityObservedAt: new Date(now).toISOString(),
  }) });
  await flush();
  const activityShows = (pattern) => Boolean(find(f.mount, (node) => pattern.test(node.textContent)));
  assert.equal(activityShows(/Active now/), true);

  const child = f.children[0];
  const refresh = async () => { f.emitChildChange(); f.fireTimer(); await flush(); };
  child.openCodeRetry = { attempt: 1, nextRetryAt: new Date(now + 15000).toISOString() };
  await refresh();
  assert.equal(activityShows(/Agent retrying \(in 15s\)/), true);

  f.advanceClock(5000);
  f.fireTimer();
  await flush();
  assert.equal(activityShows(/Agent retrying \(in 10s\)/), true);

  child.openCodeRetry = { attempt: 2, nextRetryAt: null };
  await refresh();
  assert.equal(activityShows(/Agent retrying/), true);
  assert.equal(activityShows(/Agent retrying \(in /), false);

  delete child.openCodeRetry;
  child.status = "failed";
  await refresh();
  assert.equal(activityShows(/Agent retrying/), false);
  assert.equal(activityShows(/Failed/), true);
});

test("a working session's live counter is patched into its card instead of rebuilding it", async () => {
  const f = fixture({ childCount: 3, childData: (index, record) => index === 1 ? { ...record,
    activityState: "working", activityObservedAt: new Date().toISOString(),
    messageTiming: { lastPromptAt: "2026-01-01T00:00:00.000Z" },
    requestTiming: { requestCount: 1, lastTotalMs: 1000, meanTotalMs: 1000, meanQueueWaitMs: 100,
      queueWaitCount: 1, observedAt: new Date().toISOString() } } : record });
  await flush();
  const before = costRowsBySession(f.mount);
  const gridBefore = costTimingGrid(before.get("child-01"));
  assert.ok(gridBefore, "the working session shows its request timing");
  const textBefore = gridBefore.textContent;
  // The counter moves on its own while the session works.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  f.emitChildChange();
  for (let i = 0; i < 8; i++) f.fireTimer();
  await flush();
  const after = costRowsBySession(f.mount);
  assert.strictEqual(after.get("child-01"), before.get("child-01"),
    "the working session keeps the card it has");
  const gridAfter = costTimingGrid(after.get("child-01"));
  assert.strictEqual(gridAfter, gridBefore, "the timing grid is patched, not replaced");
  assert.notEqual(gridAfter.textContent, textBefore, "the counter shows the new elapsed time");
});

// The panel renders on a poll, and a poll happens every few seconds whether
// or not anything changed. The tests below cover the work a poll does not
// have to do: a panel that is closed builds nothing, a card that is closed
// holds no body, and a poll that changes one thing changes only that thing.

test("a closed cost breakdown holds no cost cards until the reader opens it", async () => {
  const f = fixture({ childCount: 3, detailsClosed: true });
  await flush();
  const costCards = () => findAll(f.mount, (n) => n.getAttribute("data-acp-cost-card") !== null);
  const modelRows = () => findAll(f.mount, (n) => n.getAttribute("data-acp-cost-model-row") !== null);
  assert.equal(costCards().length, 0, "a closed breakdown holds no cost cards");
  assert.equal(modelRows().length, 0, "a closed breakdown holds no model rows");

  const details = find(f.mount, (n) => n.getAttribute("data-acp-cost-details") !== null);
  assert.ok(details, "the cost breakdown panel renders");
  details.open = true;
  details.fire("toggle");
  await flush();
  assert.ok(costCards().length > 0, "opening the breakdown builds the cost cards");
});

test("a collapsed session card holds no body until the reader opens it", async () => {
  const f = fixture({ childCount: 3, detailsClosed: true });
  await flush();
  const cards = sessionCards(f.mount);
  assert.equal(cards.length, 3, "every session card renders");
  for (const card of cards) {
    assert.equal(find(card, (n) => n.getAttribute("data-acp-session-row") !== null), null,
      "a collapsed card holds no body rows");
    assert.equal(find(card, (n) => n.getAttribute("data-acp-session-field") !== null), null,
      "a collapsed card holds no body fields");
    assert.ok(find(card, (n) => n.tagName === "summary"), "a collapsed card still shows its heading");
  }

  const card = cards[0];
  card.open = true;
  card.fire("toggle");
  await flush();
  assert.ok(find(card, (n) => n.getAttribute("data-acp-session-row") !== null),
    "opening the card builds its body");
  assert.ok(find(card, (n) => n.getAttribute("data-acp-session-field") !== null),
    "the body of an open card holds its fields");
});

test("a poll that moves the live counter replaces one timing cell and keeps the others", async () => {
  const f = fixture({ childCount: 1, manualClock: true,
    childData: (_, record) => ({ ...record, status: "running", activityState: "working",
      activityObservedAt: new Date(Date.now() - 1000).toISOString(),
      messageTiming: { lastPromptAt: new Date(Date.now() - 50000).toISOString() },
      progress: { kind: "status", status: "working", observedAt: new Date().toISOString() } }),
    detailData: (detail) => ({ ...detail, status: "running", activityState: "working",
      messageTiming: { lastPromptAt: new Date(Date.now() - 50000).toISOString() } }),
  });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true; card.fire("toggle");
  await flush();
  const cell = (label) => find(card, (n) => n.getAttribute("data-acp-request-timing-cell") === label);
  const grid = find(card, (n) => n.getAttribute("data-acp-request-timing-grid") !== null);
  const current = cell("Current request");
  const previous = cell("Previous request");
  const total = cell("Session total");
  assert.ok(current && previous && total, "the open card shows its request timing");

  f.advanceClock(20_000);
  f.fireTimer(); await flush();
  assert.equal(find(card, (n) => n.getAttribute("data-acp-request-timing-grid") !== null), grid,
    "the timing grid is patched, not replaced");
  assert.notEqual(cell("Current request"), current, "the cell that moved is replaced");
  // The session total is a live projection and moves with the clock. The
  // settled request is not a measurement that moves, and its cell is kept.
  assert.notEqual(cell("Session total"), total, "the moving total is replaced");
  assert.equal(cell("Previous request"), previous, "the cell that did not move is kept");
});

test("a poll that changes one field of a card replaces that row and keeps the others", async () => {
  const f = fixture({ childCount: 1 });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true; card.fire("toggle");
  await flush();
  const row = (name) => find(card, (n) => n.getAttribute("data-acp-session-row") === name);
  const before = {
    identity: row("identity"), request: row("request"), usage: row("usage"),
    identifiers: row("identifiers"), workspace: row("workspace"), timing: row("timing"),
  };
  assert.ok(before.identity && before.request && before.usage && before.identifiers &&
    before.workspace && before.timing, "the open card shows every row");

  // The requested model is part of the identity row and of nothing else.
  f.children[0].modelId = "another-model";
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.notEqual(row("identity"), before.identity, "the row that changed is replaced");
  assert.equal(row("request"), before.request, "the request row is kept");
  assert.equal(row("usage"), before.usage, "the usage row is kept");
  assert.equal(row("identifiers"), before.identifiers, "the identifiers row is kept");
  assert.equal(row("workspace"), before.workspace, "the workspace row is kept");
  assert.equal(row("timing"), before.timing, "the timing row is kept");
});

// Any replaced node or toggled control dirties layout for the whole chat
// document, however small the panel's own JavaScript is.
async function idleHistoryPanel(options = {}) {
  const f = fixture({ childCount: 6, childData: (index, record) => ({ ...record,
    status: index % 2 ? "cancelled" : "reconciliation-required" }), ...options });
  await flush();
  assert.ok(find(f.mount, (n) => n.getAttribute?.("data-acp-resume-row") === "child-01"), "the Resume rows are shown");
  f.refresh = find(f.mount, (n) => n.getAttribute?.("aria-label") === "Refresh ACP activity");
  return f;
}
const everyNode = (mount) => findAll(mount, (n) => n instanceof Element);

test("a timer poll that changes nothing keeps every node and leaves Refresh alone", async () => {
  const f = await idleHistoryPanel();
  await pollList(f);
  const before = everyNode(f.mount);
  let toggles = 0, disabled = f.refresh.disabled, flushes = 0, rendering = false;
  Object.defineProperty(f.refresh, "disabled", { configurable: true, get: () => disabled,
    set(value) { disabled = value; toggles++; } });
  const list = f.bridge.list;
  f.bridge.list = async (params) => { const reply = await list(params); rendering = true; return reply; };
  f.mount.checkVisibility = () => { if (rendering) flushes++; return true; };
  await pollList(f);
  rendering = false;
  const after = everyNode(f.mount), kept = new Set(before);
  assert.equal(after.filter((node) => !kept.has(node)).length, 0, "no node is replaced");
  assert.equal(after.length, before.length);
  assert.equal(toggles, 0, "Refresh is not disabled and enabled again");
  assert.equal(flushes, 0, "nothing forces layout straight after the render");
});

test("a timer poll still shows a changed session and keeps the others", async () => {
  const f = await idleHistoryPanel();
  const row = (id) => find(f.mount, (n) => n.getAttribute?.("data-acp-resume-row") === id);
  const same = row("child-02"), changed = row("child-01");
  const list = f.bridge.list;
  f.bridge.list = async (params) => { const reply = await list(params);
    return { ...reply, children: reply.children.map((item) => item.childId === "child-01"
      ? { ...item, label: "[workhorse] Renamed session" } : item) }; };
  await pollList(f);
  assert.ok(row("child-01") !== changed, "the changed row is rebuilt");
  assert.match(row("child-01").textContent, /Renamed session/);
  assert.ok(row("child-02") === same, "the unchanged row stays");
});

test("a Resume row kept across polls still selects its own session", async () => {
  const f = await idleHistoryPanel();
  const input = (id) => find(f.mount, (n) => n.getAttribute?.("data-acp-resume-focus") === "select:" + id);
  const kept = input("child-02");
  await pollList(f);
  assert.ok(input("child-02") === kept, "the unchanged row stays");
  kept.checked = true; kept.fire("change");
  await flush();
  assert.equal(input("child-02").checked, true);
  assert.equal(input("child-01").checked, false);
  await pollList(f);
  assert.equal(input("child-02").checked, true, "the selection survives the next poll");
  input("child-02").checked = false; input("child-02").fire("change");
  await flush();
  assert.equal(input("child-02").checked, false);
});

test("Refresh is disabled for its own load, and a click during a timer poll reads the list again", async () => {
  const f = await idleHistoryPanel();
  const list = f.bridge.list;
  let release, calls = 0;
  f.bridge.list = async (params) => { calls++; await new Promise((resolve) => { release = resolve; }); return list(params); };
  for (let i = 0; i < 4; i++) f.fireTimer();
  await flush(3);
  assert.equal(calls, 1);
  assert.equal(f.refresh.disabled, false, "a timer poll leaves the control usable");
  f.refresh.fire("click");
  await flush(3);
  release(); await flush(5);
  assert.equal(calls, 2, "the click is not lost");
  release(); await flush();
  f.refresh.fire("click");
  await flush(3);
  assert.equal(f.refresh.disabled, true);
  release(); await flush();
  assert.equal(f.refresh.disabled, false);
});

test("a poll that changes nothing rewrites no overview text", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  const watched = [
    find(f.mount, (n) => n.getAttribute("data-acp-info-field") === "Chat turn")?.children[1],
    find(f.mount, (n) => n.getAttribute("data-acp-info-field") === "Sessions")?.children[1],
    find(f.mount, (n) => n.getAttribute("data-acp-info-field") === "Known cost")?.children[1],
    find(f.mount, (n) => n.getAttribute("data-acp-snapshot-time") !== null),
    find(f.mount, (n) => n.getAttribute("data-acp-shortcut-count") !== null),
    find(f.mount, (n) => n.getAttribute("data-acp-session-activity") !== null),
    find(f.mount, (n) => n.getAttribute("data-acp-resume-status") !== null),
    find(f.mount, (n) => n.getAttribute("data-acp-resume-scope-active") !== null),
    find(f.mount, (n) => n.getAttribute("data-acp-resume-check") !== null),
    find(f.mount, (n) => n.getAttribute("data-acp-resume-selected") !== null),
    find(f.mount, (n) => n.getAttribute("data-acp-resume-all") !== null),
  ];
  assert.ok(watched.every(Boolean), "the overview and the resume panel render");
  // Every write to a text node is counted, so a poll that rewrites a value it
  // already shows is caught.
  const writes = watched.map(() => 0);
  watched.forEach((element, index) => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "textContent");
    Object.defineProperty(element, "textContent", {
      get() { return descriptor.get.call(this); },
      set(value) { writes[index]++; descriptor.set.call(this, value); },
    });
  });

  f.fireTimer(); await flush();
  f.fireTimer(); await flush();
  assert.deepEqual(writes, watched.map(() => 0),
    "a poll that changes nothing writes no overview text");
});

test("a refresh that changes another field of a working card still moves its timer", async () => {
  const f = fixture({ childCount: 1, manualClock: true,
    childData: (_, record) => ({ ...record, status: "running", activityState: "working",
      activityObservedAt: new Date(Date.now() - 1000).toISOString(),
      messageTiming: { lastPromptAt: new Date(Date.now() - 50000).toISOString() },
      progress: { kind: "status", status: "working", observedAt: new Date().toISOString() } }),
    detailData: (detail) => ({ ...detail, status: "running", activityState: "working",
      messageTiming: { lastPromptAt: new Date(Date.now() - 50000).toISOString() } }),
  });
  await flush();
  const card = sessionCards(f.mount)[0];
  card.open = true; card.fire("toggle");
  await flush();
  const requestCell = () => find(card, (node) =>
    node.getAttribute("data-acp-request-timing-cell") === "Current request");
  assert.match(requestCell().textContent, /Running 50\.0s/, "the open card shows the elapsed time");

  // The requested model changes, so the card is rebuilt rather than left
  // alone by an observation-only poll. The running counter belongs to the
  // row the card keeps, so it has to be patched into that row here: the
  // card would otherwise show a time that is already stale.
  f.advanceClock(20_000);
  f.children[0].modelId = "another-model";
  f.emitChildChange();
  await new Promise((resolve) => setTimeout(resolve, 400));
  await flush();
  assert.match(requestCell().textContent, /Running 1m 10\.0s/,
    "the counter moves in the same refresh that changed another field");
});

test("a cost card that was expanded is collapsed when the breakdown is opened again", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => ({ ...record,
    usageUsd: index * 0.25, usageSource: "provider-reported" }) });
  await flush();
  const details = find(f.mount, (node) => node.getAttribute("data-acp-cost-details") !== null);
  assert.ok(details, "the cost breakdown panel renders");
  const cards = () => findAll(f.mount, (node) => node.tagName === "details" &&
    node.getAttribute("data-acp-cost-card") !== null);
  assert.ok(cards().length > 0, "the breakdown builds cost cards");
  cards()[0].open = true; cards()[0].fire("toggle");
  await flush();
  assert.equal(cards()[0].open, true, "the reader expanded the card");

  // The panel is closed and a refresh runs while it is closed. The refresh
  // empties the list of cards the panel is showing, so the cards that were
  // built before it are only reachable through the cache.
  details.open = false; details.fire("toggle");
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }

  // Every outer open starts with the nested cards collapsed, whether or not
  // a refresh ran while the panel was closed.
  details.open = true; details.fire("toggle");
  await flush();
  assert.equal(cards()[0].open, false, "the card is collapsed when the breakdown is opened again");
});

test("Find native session lists only recorded scoped sessions with provider and checkout", async () => {
  const f = fixture({ childCount: 1,
    findNativeSessions: async () => ({ provider: "codex-acp", heldScopeCount: 0, outOfScopeCount: 1,
      sessions: [{ sessionId: "native-1", childId: "child-01", agentKind: "codex-acp", provider: "codex-acp",
        title: "Earlier work", updatedAt: "2026-01-01T00:00:00Z", projectRoot: "/project-a",
        checkout: "/project-a", targetMode: "read-only", modelId: "gpt-test", effortId: "low",
        status: "succeeded", canResume: true,
        branch: { available: false, adapterProven: true, reason: "Branch is held in Desktop." } }] }) });
  await flush();
  const findButton = find(f.mount, (n) => n.tagName === "button" && n.getAttribute("data-acp-native-find") !== null);
  assert.ok(findButton, "the Find native session button is present");
  findButton.fire("click");
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(f.bridge.nativeFinds)), [{ conversationId: TASK, agentKind: "codex-acp" }]);
  const row = find(f.mount, (n) => n.getAttribute?.("data-acp-native-session") === "native-1");
  assert.ok(row, "the recorded native session row is shown");
  assert.match(row.textContent, /Earlier work · codex-acp · \/project-a/);
  const status = find(f.mount, (n) => n.getAttribute?.("data-acp-native-status") !== null);
  assert.match(status.textContent, /Found 1 native session\(s\) for codex-acp/);
  const branch = find(row, (n) => n.tagName === "button" && n.getAttribute("data-acp-native-branch") !== null);
  assert.equal(branch.disabled, true, "Branch stays disabled until a Desktop child can bind the fork");
  assert.equal(branch.title, "Branch is held in Desktop.");
  const resume = find(row, (n) => n.tagName === "button" && n.getAttribute("data-acp-native-resume") !== null);
  assert.ok(resume, "the exact Resume button is present for the recorded child");
});

// --- Slash menu listener disposal -------------------------------------------
//
// A card or panel composer slash menu owns a document listener, so every
// panel teardown must dispose it: unmounting, remounting, and closing the
// direct panel each end that panel's composer menus.
function recordingSlashMenu(attached) {
  return {
    attach() {
      const handle = { detached: false, detach() { this.detached = true; } };
      attached.push(handle);
      return handle;
    },
  };
}

test("unmounting and remounting Activity disposes every card slash menu", async () => {
  const attached = [];
  const f = fixture({ childCount: 3, slashMenu: recordingSlashMenu(attached) });
  await flush();
  assert.equal(attached.length, 3, "each rendered card composer attaches one menu");
  // Closing/unmounting the surface disposes every card menu.
  f.mount.remove();
  f.props.ref(null);
  await flush();
  assert.ok(attached.every((handle) => handle.detached), "unmounting Activity disposes every card menu");
  // A remount replaces the previous surface and disposes its menus too.
  const entries = [{ turn: { turnId: TURN, status: "completed" } }];
  const root = new Element("div");
  f.body.appendChild(root);
  const first = f.factory.mount(root, TASK, entries, undefined, "conversation");
  await flush();
  const previous = attached.slice(3);
  assert.equal(previous.length, 3, "the remounted surface attaches fresh menus");
  const second = f.factory.mount(root, "task-remounted", entries, undefined, "conversation");
  assert.ok(previous.every((handle) => handle.detached), "remounting Activity disposes the previous surface's menus");
  first();
  second();
});

test("closing the direct panel disposes its composer's slash menu", async (t) => {
  const attached = [];
  const f = directPanelFixture({ children: [], details: {}, slashMenu: recordingSlashMenu(attached) });
  t.after(() => f.factory.closePanel());
  f.open();
  assert.equal(attached.length, 1, "the panel composer attaches one menu");
  // Reopening for another conversation remounts the panel; the remount
  // teardown disposes the previous panel's menu.
  f.factory.openPanel("task-remounted");
  assert.equal(attached.length, 2);
  assert.equal(attached[0].detached, true, "the remount disposes the previous panel's menu");
  f.factory.closePanel();
  assert.ok(attached.every((handle) => handle.detached), "every panel teardown disposes its menu");
});

test("native Resume resolves a known local child that is not on the rendered page", async () => {
  const f = fixture({ childCount: 25,
    findNativeSessions: async () => ({ provider: "codex-acp", heldScopeCount: 0, partial: true,
      sessions: [{ sessionId: "native-25", childId: "child-25", agentKind: "codex-acp", provider: "codex-acp",
        title: "Off page work", projectRoot: "/project-a", checkout: "/project-a",
        targetMode: "read-only", status: "succeeded", canResume: true,
        branch: { available: false, adapterProven: true, reason: "held" } }] }) });
  await flush();
  const findButton = find(f.mount, (n) => n.tagName === "button" && n.getAttribute("data-acp-native-find") !== null);
  findButton.fire("click");
  await flush();
  const row = find(f.mount, (n) => n.getAttribute?.("data-acp-native-session") === "native-25");
  assert.ok(row, "the off-page native row is shown");
  const status = find(f.mount, (n) => n.getAttribute?.("data-acp-native-status") !== null);
  assert.match(status.textContent, /Results are partial/);
  const resume = find(row, (n) => n.tagName === "button" && n.getAttribute("data-acp-native-resume") !== null);
  assert.equal(resume.disabled, false,
    "Resume is governed by host admission, not by the rendered page's cards");
  const readsBefore = f.bridge.reads;
  resume.fire("click");
  await flush();
  assert.ok(f.bridge.reads > readsBefore,
    "clicking Resume resolves the known local child instead of requiring its rendered card");
});

test("Branch conversation is offered only for the complete verified route and sends no provider session ID", async () => {
  const f = fixture({ childCount: 1,
    findNativeSessions: async () => ({ provider: "codex-acp", heldScopeCount: 0,
      sessions: [{ sessionId: "native-1", childId: "child-01", agentKind: "codex-acp", provider: "codex-acp",
        title: "Earlier work", projectRoot: "/project-a", checkout: "/project-a",
        targetMode: "read-only", status: "succeeded", canResume: true,
        branch: { available: true, adapterProven: true, reason: null } }] }),
    branchNativeSession: async () => ({ childId: "child-branch" }) });
  await flush();
  const findButton = find(f.mount, (n) => n.tagName === "button" && n.getAttribute("data-acp-native-find") !== null);
  findButton.fire("click");
  await flush();
  const row = find(f.mount, (n) => n.getAttribute?.("data-acp-native-session") === "native-1");
  const branch = find(row, (n) => n.tagName === "button" && n.getAttribute("data-acp-native-branch") !== null);
  assert.equal(branch.disabled, false, "Branch is enabled when the host reports the complete path");
  assert.equal(branch.getAttribute("data-acp-native-branch"), "child-01",
    "the branch control names the Desktop child, never the provider session");
  branch.fire("click");
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(f.bridge.nativeBranches)),
    [{ conversationId: TASK, agentKind: "codex-acp", childId: "child-01" }]);
  assert.equal(JSON.stringify(f.bridge.nativeBranches).includes("native-1"), false);
  const status = find(f.mount, (n) => n.getAttribute?.("data-acp-native-status") !== null);
  assert.match(status.textContent, /Branch created as a new Activity session/);
});

// --- Native history paging and off-page Resume ------------------------------
// Native history exists only on the inline Activity surface (fixture), not on
// the direct panel (directPanelFixture).
const byAttribute = (root, name) => find(root, (n) => n.attributes[name] !== undefined);
const nativeEntry = (childId) => ({ sessionId: "fixture-native-" + childId, childId, title: childId,
  provider: "codex-acp", checkout: "/project-a", canResume: true, branch: { available: false } });

test("native history loads one scoped page per click and keeps the held warning", async () => {
  const f = fixture({ childCount: 2 });
  const requests = [];
  const pages = [
    { sessions: [nativeEntry("child-01")], nextCursor: "acp-native:v1:fixture", partial: true, heldScopeCount: 1 },
    { error: "fixture failure" },
    { sessions: [nativeEntry("child-01"), nativeEntry("child-02")], nextCursor: null,
      partial: false, heldScopeCount: 0 },
  ];
  f.bridge.findNativeSessions = async (request) => { requests.push({ ...request }); return pages.shift(); };
  await flush();
  const rows = () => findAll(f.mount, (n) => n.attributes["data-acp-native-session"] !== undefined).length;
  const more = byAttribute(f.mount, "data-acp-native-more");
  const status = byAttribute(f.mount, "data-acp-native-status");
  assert.equal(more.hidden, true);
  byAttribute(f.mount, "data-acp-native-find").fire("click");
  await flush();
  assert.equal(requests.length, 1, "one click reads one page");
  assert.equal(more.hidden, false);
  more.fire("click");
  await flush();
  assert.equal(rows(), 1, "a failed later page keeps the loaded rows");
  assert.equal(more.hidden, false, "a failed later page can be retried");
  more.fire("click");
  await flush();
  assert.deepEqual(requests.map((request) => request.cursor),
    [undefined, "acp-native:v1:fixture", "acp-native:v1:fixture"]);
  assert.equal(rows(), 2);
  assert.equal(more.hidden, true);
  assert.match(status.textContent, /scopes are held/);
  assert.match(status.textContent, /Results are partial/);
});

test("native Resume for a session outside the loaded list resumes after the reveal reload", async () => {
  const f = fixture({ childCount: 2,
    childData: (_, record) => ({ ...record, targetMode: "read-only", status: "failed",
      modelId: "minimax-code", effortId: "high" }),
    detailData: (detail) => ({ ...detail, targetMode: "read-only", status: "failed",
      binding: { sessionId: "fixture-native-" + detail.childId } }),
  });
  // Withheld before the first list read; its stored detail stays readable.
  const [late] = f.children.splice(1, 1);
  const sent = [];
  f.bridge.send = async (payload) => { sent.push(payload);
    return { childId: payload.resumeChildId, resumed: true, status: "running" }; };
  f.bridge.findNativeSessions = async () => ({ sessions: [nativeEntry(late.childId)], nextCursor: null });
  const lateCard = () => find(f.mount, (n) => n.attributes["data-acp-session-card"] === late.childId);
  await flush();
  byAttribute(f.mount, "data-acp-native-find").fire("click");
  await flush();
  assert.equal(lateCard(), null, "the session starts outside the loaded list");
  f.children.push(late);
  const listsBefore = f.bridge.lists;
  byAttribute(f.mount, "data-acp-native-resume").fire("click");
  await flush(60);
  assert.ok(f.bridge.lists > listsBefore, "the reveal reloads the session list");
  assert.equal(sent.length, 1, "one Resume click sends exactly one resume");
  assert.equal(sent[0].resumeChildId, late.childId);
  assert.equal(sent[0].message, "", "resume dispatches no prompt");
});

test("live ACP summary shows role, model and execution state without the prompt", async () => {
  const { mount } = fixture({ childCount: 1, childData: (_, record) => ({ ...record,
    status: "running", activityState: "working", activityObservedAt: new Date().toISOString(),
    modelId: "Example Model", label: "private assignment description",
    council: { version: 1, assignments: [{ current: true, role: "workhorse" }] },
  }) });
  await flush();
  const details = findAll(mount, el => el.getAttribute("data-acp-activity-details") != null)[0];
  const label = details.children[0].getAttribute("aria-label");
  // The collapsed header keeps counts only. The role, the model and the
  // execution state live in the compact expansion.
  assert.ok(!label.includes("private assignment"));
  const role = find(mount, (n) => n.getAttribute("data-acp-activity-mini-role") != null);
  assert.equal(role.textContent, "Workhorse");
  const rows = findAll(mount, (n) => n.getAttribute("data-acp-activity-mini-row") != null);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].children[0].textContent, "Example Model");
  assert.equal(find(rows[0], (n) => n.getAttribute?.("data-acp-activity-mini-status") !== null).textContent, "Running");
});

test("one activity disclosure owns Council history and keeps pricing out of its header", async () => {
  const { mount } = fixture({
    councilView: { mountInlineBand: () => ({ release() {} }) },
    childCount: 2,
    childData: (index, record) => ({
      ...record, activityState: "working", activityObservedAt: new Date(Date.now() - 120000).toISOString(),
      usageUsd: index === 2 ? 10 : 0.25, usageSource: index === 2 ? "estimated" : "provider-reported",
    }),
  });
  await flush();
  const details = findAll(mount, el => el.getAttribute("data-acp-activity-details") != null)[0];
  const bands = findAll(mount, el => el.getAttribute("data-acp-council-activity-band") != null);
  assert.equal(bands.length, 1);
  assert.ok(Array.from(details.children).includes(bands[0]));
  const label = details.children[0].getAttribute("aria-label");
  // Pricing left the header; the cost breakdown owns it.
  for (const text of [label, details.children[0].textContent])
    assert.doesNotMatch(text, /\$|provider-reported|estimate/i);
  assert.ok(!label.includes("Running") && !label.includes("calls"));
  const cost = find(mount, el => el.getAttribute("data-acp-cost-row") !== null);
  assert.equal(costAggregateField(cost, "Cost incl. estimates"), "$10.2500 estimated",
    "an estimate is never presented as provider-reported spend");
  assert.equal(costAggregateField(cost, "Coverage"), "1 reported · 1 estimated · 0 not reported");
});

test("a provider-only cost total sums every receipt and counts no unreported session as zero spend", async () => {
  const receipts = [0.25, 0.5, null];
  const { mount } = fixture({ childCount: 3, childData: (index, record) => ({ ...record, status: "succeeded",
    usageUsd: receipts[index - 1], usageSource: receipts[index - 1] === null ? null : "provider-reported" }) });
  await flush();
  const cost = find(mount, el => el.getAttribute("data-acp-cost-row") !== null);
  assert.equal(costAggregateField(cost, "Known cost"), "$0.7500");
  assert.equal(costAggregateField(cost, "Coverage"), "2 reported · 1 not reported");
});

test("the compact expansion counts every open session, not only the rows on this page", async () => {
  const f = fixture({ childCount: 20, childData: (_, record) => ({ ...record,
    status: "running", activityState: "working", activityObservedAt: new Date().toISOString(),
    modelId: "Example Model", label: "private assignment description",
    council: { version: 1, assignments: [{ current: true, role: "workhorse" }] },
  }) });
  await flush();
  // The page holds fifteen rows, but every open session counts.
  assert.ok(sessionCards(f.mount).length <= 15, "the page still respects the page size");
  const expansionRows = findAll(f.mount, (n) => n.getAttribute("data-acp-activity-mini-row") !== null);
  assert.equal(expansionRows.length, 20, "every open session is listed in the expansion");
  const active = findAll(f.mount, (n) => n.getAttribute("data-acp-summary-kind") === "open");
  assert.equal(active.length, 1, "the header carries one active count");
  assert.equal(active[0].textContent, "20 active", "the header counts every open session");
  // The second accordion keeps its summary styling.
  assert.match(panelStyle(f.mount), /\[data-acp-activity-more\]>summary\{/,
    "the second accordion summary keeps its styling");
});

test("a quiet poll refreshes live telemetry when only the measurements change", async () => {
  const nowIso = new Date().toISOString();
  const f = fixture({
    childCount: 1,
    turnStatus: "inProgress",
    childData: (_, record) => ({
      ...record,
      status: "running", activityState: "working", activityObservedAt: nowIso,
      modelId: "minimax-code", effortId: "high",
      usageUsd: 0.1, usageSource: "estimated", usageObservedAt: "2026-11-18T12:00:00.000Z",
      usageTokens: {
        inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
        method: "mcode-request-sum-v1", observedAt: "2026-11-18T12:00:00.000Z",
      },
      usageSpeed: {
        meanTokensPerSecond: 40, requestCount: 1,
        method: "mcode-broker-v1", observedAt: "2026-11-18T12:00:00.000Z",
      },
    }),
  });
  await flush();
  const activityCard = () => find(f.mount, (n) => n.tagName === "details" &&
    n.getAttribute?.("data-acp-session-card") !== null);
  const costCard = () => find(f.mount, (n) => n.tagName === "details" &&
    n.getAttribute?.("data-acp-cost-card") !== null &&
    n.getAttribute?.("data-acp-cost-key") === "session:child-01");
  const miniRow = () => find(f.mount, (n) => n.getAttribute?.("data-acp-activity-mini-row") !== null);
  const activityTps = () => find(activityCard().children[0], (n) => n.getAttribute?.("data-acp-session-tps") !== null);
  const costTps = () => find(costCard().children[0], (n) => n.getAttribute?.("data-acp-cost-card-tps") !== null);
  const miniTps = () => find(miniRow(), (n) => n.getAttribute?.("data-acp-session-tps") !== null);
  assert.equal(activityTps().textContent, "40.0 tok/s (est.)");
  assert.equal(costTps().textContent, "40.0 tok/s (est.)");
  assert.equal(miniTps().textContent, "40.0 tok/s (est.)");
  assert.equal(activityTps().getAttribute("data-acp-tps-state"), "estimated");

  // Only telemetry changes: no status, label, identity or message differs.
  f.children[0].usageLive = {
    observedAt: "2026-11-18T12:00:10.000Z",
    tokens: {
      inputTokens: 18400, outputTokens: 6140, cacheReadTokens: 131100,
      method: "mcode-request-sum-v1", observedAt: "2026-11-18T12:00:10.000Z",
    },
    speed: {
      meanTokensPerSecond: 68.7, requestCount: 2,
      method: "mcode-broker-v1", observedAt: "2026-11-18T12:00:10.000Z",
    },
  };
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }

  assert.equal(activityTps().textContent, "68.7 tok/s (live)");
  assert.equal(costTps().textContent, "68.7 tok/s (live)");
  assert.equal(miniTps().textContent, "68.7 tok/s (live)");
  assert.equal(activityTps().getAttribute("data-acp-tps-state"), "live");
  assert.equal(costTps().getAttribute("data-acp-tps-state"), "live");
  assert.equal(miniTps().getAttribute("data-acp-tps-state"), "live");
});

test("inline activity rows keep dotted dividers, effort badges and the inset details card", async () => {
  const f = fixture({
    childCount: 2,
    childData: (_, record) => ({
      ...record,
      status: "running", activityState: "working", activityObservedAt: new Date().toISOString(),
      modelId: "Example Model", effortId: "high",
    }),
  });
  await flush();
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-activity-more\]\{[^}]*padding:0;border:1px solid/);
  assert.match(css, /\[data-acp-activity-more\]>summary\{[^}]*padding:11px 14px;/);
  assert.match(css, /\[data-acp-activity-mini-items\]>\[data-acp-activity-mini-row\]\+\[data-acp-activity-mini-row\]\{border-top:1px dotted/);
  const rows = findAll(f.mount, (n) => n.getAttribute?.("data-acp-activity-mini-row") !== null);
  assert.equal(rows.length, 2);
  assert.equal(find(rows[0], (n) => n.getAttribute?.("data-acp-activity-mini-effort") !== null).textContent, "high");
});

test("retained failed turns list in their own card, apart from the live role rows", async () => {
  const now = new Date().toISOString();
  const childIds = [];
  const council = { version: 1, assignments: [{ role: "workhorse", current: true }] };
  const f = fixture({ childCount: 7, turnStatus: "inProgress", childData: (index, record) => {
    // The fixture numbers children from 1: one live, one closed, five retained.
    childIds.push(record.childId);
    if (index === 1) {
      return { ...record, council, modelId: "Live Model", status: "running",
        activityState: "working", activityObservedAt: now };
    }
    return { ...record, council, modelId: "Example Model",
      status: "running", phase: "failed", phaseScope: "prompt", phaseTerminalCause: "prompt-failure",
      lastActivity: { stage: "failed-unconfirmed" }, progress: { status: "idle" },
      activityState: "idle", activityObservedAt: now,
      ...(index === 2 ? { status: "failed", turnStatus: "failed",
        recoveryDecision: { schema: 1, proof: { transport: "closed-drained" } } } : {}) };
  } });
  await flush();
  const all = (name) => findAll(f.mount, (n) => n.getAttribute(name) !== null);
  const liveRows = () => all("data-acp-activity-mini-row");
  // Failed sessions are not live roles, even while their session stays open.
  assert.equal(liveRows().length, 1);
  assert.match(liveRows()[0].textContent, /Live Model/);
  // The card follows the same scope as the header count: open-only shows none.
  assert.equal(all("data-acp-failed-card").length, 0);

  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "open").fire("click");
  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();

  assert.equal(liveRows().length, 1, "the live rows ignore the session filters");
  assert.equal(all("data-acp-failed-card").length, 1);
  const rows = all("data-acp-failed-row");
  assert.equal(rows.length, 6);
  assert.ok(rows.every((row) => row.children[0].textContent === "Workhorse"));
  assert.equal(rows.filter((row) => row.children[1].textContent === "Example Model").length, 6);
  assert.deepEqual(all("data-acp-activity-mini-status")
    .filter((chip) => chip.parentNode.getAttribute("data-acp-failed-row") !== null)
    .map((chip) => chip.textContent).sort(),
  ["Closed", "Retained", "Retained", "Retained", "Retained", "Retained"]);
  const badge = find(f.mount, (n) => n.getAttribute("data-acp-summary-kind") === "problem"
    && /failed turn/.test(n.textContent));
  assert.equal(badge.textContent, "6 failed turns");
  assert.equal(Number.parseInt(badge.textContent, 10), rows.length, "every counted turn has a row, closed too");
  const card = all("data-acp-failed-card")[0];
  assert.equal(childIds.some((id) => card.textContent.includes(id)), false, "no session identifier");

  const more = all("data-acp-failed-more")[0];
  assert.equal(more.children[0].textContent, "2 more failed");
  assert.equal(findAll(more, (n) => n.getAttribute("data-acp-failed-row") !== null).length, 2);
  more.open = true;
  f.children[6].modelId = "Renamed Model";
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.match(all("data-acp-failed-card")[0].textContent, /Renamed Model/);
  assert.equal(all("data-acp-failed-more")[0].open, true, "a poll keeps the list open");
});

// --- "Sessions by role" accordion ------------------------------------------

const sessionsByRoleOf = (mount) => find(mount, (n) => n.getAttribute?.("data-acp-sessions-by-role") !== null);
const failedTurnChild = (index, record) => ({ ...record, modelId: "Example Model",
  status: "running", phase: "failed", phaseScope: "prompt", phaseTerminalCause: "prompt-failure",
  lastActivity: { stage: "failed-unconfirmed" }, progress: { status: "idle" },
  activityState: "idle", activityObservedAt: new Date().toISOString() });
const showFailedTurns = async (f) => {
  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "open").fire("click");
  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();
};

test("Sessions by role is one open native details holding the role groups and the failed turns", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => index === 1
    ? { ...record, modelId: "Live Model", status: "running", activityState: "working",
      activityObservedAt: new Date().toISOString() }
    : failedTurnChild(index, record) });
  await flush();
  await showFailedTurns(f);
  const accordion = sessionsByRoleOf(f.mount);
  assert.ok(accordion, "the accordion renders");
  assert.equal(accordion.tagName, "details", "a native disclosure, not a scripted one");
  assert.equal(accordion.open, true, "open by default");
  assert.equal(accordion.hidden, false);
  assert.equal(accordion.children[0].tagName, "summary");
  assert.equal(accordion.children[0].textContent, "Sessions by role");
  const inside = (name) => findAll(accordion, (n) => n.getAttribute?.(name) !== null).length;
  assert.equal(inside("data-acp-activity-mini-groups"), 1, "the compact role groups are inside");
  assert.equal(inside("data-acp-failed-card"), 1, "the failed turns are inside");
  assert.equal(accordion.parentNode, find(f.mount, (n) => n.getAttribute?.("data-acp-activity-details") !== null),
    "the accordion is a direct section of the activity disclosure");
});

test("Sessions by role leaves the header, alerts, Council band and Activity details outside as siblings", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => index === 1
    ? { ...record, modelId: "Live Model", status: "running", activityState: "working",
      activityObservedAt: new Date().toISOString() }
    : failedTurnChild(index, record) });
  await flush();
  await showFailedTurns(f);
  const accordion = sessionsByRoleOf(f.mount);
  const details = accordion.parentNode;
  ["data-acp-open-error", "data-acp-open-notice", "data-acp-activity-more", "data-acp-council-activity-band"]
    .forEach((name) => {
      assert.equal(findAll(accordion, (n) => n.getAttribute?.(name) !== null).length, 0, name + " is not inside");
    });
  assert.equal(findAll(accordion, (n) => n.getAttribute?.("data-acp-summary-kind") !== null).length, 0,
    "the header badges stay in the activity header");
  const siblings = details.children;
  const position = (name) => siblings.findIndex((n) => n.getAttribute?.(name) !== null);
  assert.ok(position("data-acp-open-error") > siblings.indexOf(accordion), "the alert follows the accordion");
  assert.ok(position("data-acp-activity-more") > position("data-acp-open-error"), "Activity details stays a later sibling");
  assert.equal(siblings[0].tagName, "summary", "the activity header is still first");
  assert.equal(siblings.indexOf(accordion), 1, "the accordion sits directly under the header");
});

test("Sessions by role keeps its open choice and its element across rerenders", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => index === 1
    ? { ...record, modelId: "Live Model", status: "running", activityState: "working",
      activityObservedAt: new Date().toISOString() }
    : failedTurnChild(index, record) });
  await flush();
  await showFailedTurns(f);
  const accordion = sessionsByRoleOf(f.mount);
  accordion.open = false;
  accordion.fire("toggle");
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.equal(sessionsByRoleOf(f.mount), accordion, "a poll refills the hosts, not the accordion");
  assert.equal(accordion.open, false, "a collapsed accordion stays collapsed after a render");
  accordion.open = true;
  accordion.fire("toggle");
  f.children[0].modelId = "Renamed Live Model";
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.equal(sessionsByRoleOf(f.mount).open, true, "an opened accordion stays open after a render");
  assert.match(accordion.textContent, /Renamed Live Model/, "the content still follows the live data");
});

test("Sessions by role is hidden when there is no role group and no failed turn", async () => {
  const empty = fixture({ childCount: 0 });
  await flush();
  assert.equal(sessionsByRoleOf(empty.mount).hidden, true, "nothing to show hides the whole accordion");
  const failedOnly = fixture({ childCount: 1, childData: failedTurnChild });
  await flush();
  assert.equal(sessionsByRoleOf(failedOnly.mount).hidden, true,
    "a failed turn outside the current scope does not show the accordion");
  await showFailedTurns(failedOnly);
  const accordion = sessionsByRoleOf(failedOnly.mount);
  assert.equal(accordion.hidden, false, "a failed turn alone is enough to show it");
  assert.equal(findAll(accordion, (n) => n.getAttribute?.("data-acp-activity-mini-groups") !== null).length, 0);
  assert.equal(findAll(accordion, (n) => n.getAttribute?.("data-acp-failed-card") !== null).length, 1);
  const live = fixture({ childCount: 1, childData: (_i, record) => ({ ...record, modelId: "Live Model",
    status: "running", activityState: "working", activityObservedAt: new Date().toISOString() }) });
  await flush();
  const liveAccordion = sessionsByRoleOf(live.mount);
  assert.equal(liveAccordion.hidden, false, "a role group alone is enough to show it");
  assert.equal(findAll(liveAccordion, (n) => n.getAttribute?.("data-acp-failed-card") !== null).length, 0);
});

test("Sessions by role keeps every session button, its label and its keyboard focus path", async () => {
  const f = fixture({ childCount: 2, childData: (index, record) => index === 1
    ? { ...record, modelId: "Live Model", status: "running", activityState: "working",
      activityObservedAt: new Date().toISOString() }
    : failedTurnChild(index, record) });
  await flush();
  await showFailedTurns(f);
  const accordion = sessionsByRoleOf(f.mount);
  const buttons = findAll(accordion, (n) => n.getAttribute?.("data-acp-activity-mini-open") !== null);
  assert.equal(buttons.length, 2, "the live row and the failed row each keep a session button");
  buttons.forEach((button) => {
    assert.equal(button.tagName, "button");
    assert.equal(button.type, "button");
    assert.match(button.getAttribute("aria-label"), /^Open session in Workbench: /);
  });
  buttons[0].focus();
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  const focused = currentDocument.activeElement;
  assert.ok(focused && accordion.contains(focused), "focus stays inside the accordion after a refresh");
  assert.equal(focused.getAttribute("data-acp-activity-mini-open"), "");
  assert.equal(focused.getAttribute("aria-label"), buttons[0].getAttribute("aria-label"),
    "a refresh puts focus back on the same session's button");
});

test("Sessions by role is framed like Activity details and the header still carries no pricing", async () => {
  const f = fixture({ childCount: 1, childData: (_i, record) => ({ ...record, modelId: "Live Model",
    status: "running", activityState: "working", activityObservedAt: new Date().toISOString(),
    usageUsd: 0.25, usageSource: "provider-reported" }) });
  await flush();
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-sessions-by-role\]\{margin:[^}]*border:var\(--acp-card-border\);border-radius:var\(--acp-card-radius\);background:var\(--acp-card-surface\)/,
    "the same border, radius and surface as the Activity details card");
  assert.match(css, /\[data-acp-sessions-by-role\]>summary\{[^}]*padding:var\(--acp-card-pad-y\) var\(--acp-card-pad-x\);[^}]*font-size:14px;font-weight:700/,
    "the same summary padding and type as Activity details");
  assert.match(css, /\[data-acp-sessions-by-role\]\[open\]>summary\{border-bottom:var\(--acp-card-border\)\}/);
  assert.match(css, /\[data-acp-sessions-by-role\]>summary::before\{content:'▸'/);
  assert.match(css, /\[data-acp-sessions-by-role\]\[open\]>summary::before\{content:'▾'\}/);
  const header = findAll(f.mount, (n) => n.tagName === "summary" && n.textContent.startsWith("ACP activity"))[0];
  assert.doesNotMatch(header.textContent, /\$/, "the pricing removal is intact");
  assert.equal(findAll(header, (n) => n.getAttribute?.("data-acp-summary-kind") === "usage").length, 0);
});

// --- Role boxes and failed turns share one responsive grid of disclosures ---

const councilOf = (role) => ({ version: 1, assignments: [{ role, current: true }] });
// The owner's reference state: Workhorse (3), Code reviewer (1), Investigator (2)
// and one failed turn.
const roleBoxFixture = (extra = {}) => fixture({ childCount: 7, ...extra, childData: (index, record) => {
  const live = { ...record, modelId: "Model " + index, status: "running", activityState: "working",
    activityObservedAt: new Date().toISOString() };
  if (index <= 3) return { ...live, council: councilOf("workhorse") };
  if (index === 4) return { ...live, council: councilOf("code-reviewer") };
  if (index <= 6) return { ...live, council: councilOf("investigator") };
  return { ...failedTurnChild(index, record), council: councilOf("workhorse") };
} });
const roleCard = (mount, role) => find(mount, (n) => n.getAttribute?.("data-acp-activity-mini-group") !== null
  && n.getAttribute("data-role") === role);
const failedCard = (mount) => find(mount, (n) => n.getAttribute?.("data-acp-failed-card") !== null);
const cardSummary = (card) => card.children[0];

test("every role box and the failed card are native disclosures in one shared grid, open by default", async () => {
  const f = roleBoxFixture();
  await flush();
  await showFailedTurns(f);
  const grid = find(f.mount, (n) => n.getAttribute?.("data-acp-sessions-grid") !== null);
  assert.ok(grid, "one grid holds the cards");
  assert.equal(grid.parentNode.getAttribute("data-acp-sessions-by-role-body"), "",
    "the grid sits in the body that is the size container");
  const cards = findAll(grid, (n) => n.getAttribute?.("data-acp-activity-mini-group") !== null
    || n.getAttribute?.("data-acp-failed-card") !== null);
  assert.equal(cards.length, 4, "three role boxes and the failed card are all in the same grid");
  assert.deepEqual(findAll(grid, (n) => n.getAttribute?.("data-acp-activity-mini-group") !== null)
    .map((card) => card.getAttribute("data-role")).sort(), ["code-reviewer", "investigator", "workhorse"]);
  cards.forEach((card) => {
    assert.equal(card.tagName, "details", "a native disclosure");
    assert.equal(card.open, true, "open by default");
    assert.equal(cardSummary(card).tagName, "summary", "the header is the control");
    assert.equal(cardSummary(card).getAttribute("data-acp-activity-mini-head"), "");
  });
  assert.equal(cardSummary(roleCard(f.mount, "workhorse")).textContent, "Workhorse3 sessions");
  assert.equal(cardSummary(roleCard(f.mount, "code-reviewer")).textContent, "Code reviewer1 session");
  assert.equal(cardSummary(roleCard(f.mount, "investigator")).textContent, "Investigator2 sessions");
  assert.equal(cardSummary(failedCard(f.mount)).textContent, "Failed turn1 session");
});

test("the shared grid steps from one to four capped columns and keeps each card at its own height", async () => {
  const f = roleBoxFixture();
  await flush();
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-sessions-by-role-body\]\{container:acp-sessions\/inline-size;/,
    "the body is the size container, so the Workbench and the conversation choose their own columns");
  assert.match(css, /\[data-acp-sessions-grid\]\{--acp-sessions-columns:1;display:grid;grid-template-columns:repeat\(var\(--acp-sessions-columns\),minmax\(0,22rem\)\);align-items:start;/);
  const columns = (rem) => new RegExp("@container acp-sessions \\(min-width:" + rem + "rem\\)\\{[^{]*\\{--acp-sessions-columns:(\\d)\\}\\}");
  assert.equal(css.match(columns(37))[1], "2", "two cards keep at least 18rem each");
  assert.equal(css.match(columns(56))[1], "3");
  assert.equal(css.match(columns(75))[1], "4", "the widest surfaces put all four cards of the reference state in one row");
  assert.doesNotMatch(css, /@container acp-sessions \(min-width:(?:19|29|38)rem\)/);
  assert.match(css, /\[data-acp-sessions-grid\] :is\(\[data-acp-activity-mini\],\[data-acp-activity-mini-groups\],\[data-acp-activity-mini-failed\]\)\{display:contents\}/,
    "the render hosts take no box, so every card is a grid cell");
  const cardRules = css.match(/\[data-acp-sessions-grid\] :is\(\[data-acp-activity-mini-group\],\[data-acp-failed-card\]\)[^{]*\{[^}]*\}/g);
  assert.ok(cardRules?.length >= 2, "open and collapsed cards are both styled");
  for (const rule of cardRules) assert.doesNotMatch(rule, /align-self|[{;](?:min-)?height:/,
    "a tall neighbour never stretches a card");
  assert.ok(cardRules.some((rule) => /:not\(\[open\]\)\{padding-block:4px\}/.test(rule)), "a collapsed card is compact");
  assert.match(css, /summary\[data-acp-activity-mini-head\]::-webkit-details-marker\{display:none\}/);
  assert.match(css, /\[open\]>summary\[data-acp-activity-mini-head\]::before\{content:'▾'\}/);
  assert.match(css, /\[data-acp-activity-mini-items\]\{display:grid;grid-template-columns:minmax\(2rem,max-content\) max-content max-content minmax\(max-content,1fr\);[^}]*overflow-x:auto;/,
    "a role list shares its columns, and scrolls rather than spilling out of its card");
  assert.match(css, /\[data-acp-failed-row\]\{display:flex;flex-wrap:wrap;/);
  assert.match(css, /\[data-acp-activity-mini-row\]\{display:grid;grid-column:1\/-1;grid-template-columns:subgrid;/,
    "role rows take the list's columns");
  assert.doesNotMatch(css, /\[data-acp-failed-row\]\{display:grid;grid-column:1\/-1;grid-template-columns:subgrid/,
    "failed rows no longer use fixed max-content columns");
  assert.doesNotMatch(css, /\[data-acp-failed-card\]\)\{flex:0 1 auto;width:fit-content/,
    "a card no longer sizes to its own content");
});

test("the failed card spans the grid at its natural width instead of taking one track", async () => {
  const f = roleBoxFixture();
  await flush();
  const css = panelStyle(f.mount);
  const rule = "[data-acp-sessions-grid] [data-acp-failed-card]{grid-column:1/-1;justify-self:start;width:fit-content;max-width:100%}";
  assert.ok(css.includes(rule), "the count and rows are not squeezed into a single grid column");
  const shared = ":is([data-acp-activity-mini-group],[data-acp-failed-card]){display:block;";
  assert.ok(css.indexOf(rule) > css.indexOf(shared), "the later rule wins over the shared card width");
  assert.doesNotMatch(css, /\[data-acp-activity-mini-group\]\{grid-column:1\/-1/,
    "live role cards keep their grid tracks");
});

test("failed rows align on one line only when the sessions body has room", async () => {
  const f = roleBoxFixture();
  await flush();
  await showFailedTurns(f);
  const css = panelStyle(f.mount);
  const start = css.indexOf("@container acp-sessions (min-width:24rem){");
  assert.ok(start >= 0);
  const wide = css.slice(start, css.indexOf("white-space:normal}}", start));
  assert.match(wide, /\[data-acp-failed-row\]\{display:grid;grid-template-columns:8em minmax\(0,1fr\) 6em;/,
    "the fixed role and status tracks line up visible and overflow rows");
  assert.match(wide, /\[data-acp-failed-row\]>\*\{grid-column:auto;white-space:nowrap\}/,
    "the status chip's live-row column placement is reset");
  assert.match(css.slice(0, start), /\[data-acp-failed-row\]\{display:flex;flex-wrap:wrap;/,
    "narrow surfaces keep wrapping rows");
  const row = find(failedCard(f.mount), (n) => n.getAttribute?.("data-acp-failed-row") !== null);
  assert.equal(row.children.length, 3, "role, model and status fill the three tracks");
  assert.ok(find(row, (n) => n.getAttribute?.("data-acp-activity-mini-open") !== null), "the model stays a link");
});

test("a role row keeps model, effort, speed and status on one line in both surfaces", async () => {
  const long = "A very long model name that cannot fit in a compact role card";
  const f = fixture({ mountWorkbench: true, childData: (index, record) => ({ ...record, modelId: long,
    status: "running", activityState: "working", activityObservedAt: new Date().toISOString() }) });
  await flush();
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-activity-mini-row\]\{display:grid;[^}]*column-gap:10px;/);
  assert.match(css, /\[data-acp-activity-mini-row\]>\[data-acp-activity-mini-model\]\{min-width:0;white-space:nowrap\}/,
    "the model column yields to the badges");
  assert.match(css, /\[data-acp-activity-mini-status\]\)\{padding-inline:5px\}/,
    "tighter badges keep the status beside them in a 16rem card");
  assert.match(css, /\[data-acp-activity-mini-open\]\{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/);
  for (const mount of [f.mount, f.workbenchMount]) {
    const row = find(mount, (n) => n.getAttribute?.("data-acp-activity-mini-row") !== null);
    const open = find(row, (n) => n.getAttribute?.("data-acp-activity-mini-open") !== null);
    assert.equal(open.title, open.textContent, "the cut name is available on hover");
    assert.ok(open.getAttribute("aria-label").includes(open.textContent), "and to assistive technology");
  }
});

test("a very narrow sessions body tightens role rows without going under 12px or clipping focus", async () => {
  const f = roleBoxFixture();
  await flush();
  const css = panelStyle(f.mount);
  const start = css.indexOf("@container acp-sessions (max-width:17rem){");
  assert.ok(start >= 0);
  const narrow = css.slice(start, css.indexOf("padding-inline:3px}}", start) + "padding-inline:3px}}".length);
  assert.match(narrow, /\[data-acp-activity-mini-model\],\[data-acp-activity-mini-effort\],\[data-acp-session-tps\],\[data-acp-activity-mini-no-speed\],\[data-acp-activity-mini-status\]\)\{font-size:max\(12px,\.6rem\)\}/);
  assert.match(narrow, /\[data-acp-activity-mini-effort\],\[data-acp-activity-mini-status\]\)\{padding-inline:3px\}\}$/);
  assert.match(narrow, /\[data-acp-activity-mini-row\]\{column-gap:7px\}/, "narrow rows keep the values apart");
  assert.ok(start > css.indexOf("{padding-inline:5px}"), "the narrow rule wins over the normal badge padding");
  assert.doesNotMatch(css, /\[data-acp-activity-mini-row\]\{[^}]*flex-wrap:wrap/, "no width lets a role row wrap");
  assert.match(css, /\[data-acp-activity-mini-row\] \[data-acp-activity-mini-open\]:focus-visible\{outline-offset:-2px\}/,
    "the scrolling row cannot clip the focus ring");
});

test("a session without a speed shows an accessible dash in the speed column", async () => {
  const f = roleBoxFixture({ mountWorkbench: true });
  await flush();
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-activity-mini-no-speed\]\{grid-column:3;justify-self:start;/);
  assert.match(css, /:is\(\[data-acp-activity-mini-effort\],\[data-acp-session-tps\],\[data-acp-activity-mini-status\]\)\{justify-self:start\}/,
    "each badge starts at its column's left edge");
  for (const mount of [f.mount, f.workbenchMount]) {
    const rows = findAll(mount, (n) => n.getAttribute?.("data-acp-activity-mini-row") !== null);
    assert.ok(rows.length);
    for (const row of rows) {
      const dash = find(row, (n) => n.getAttribute?.("data-acp-activity-mini-no-speed") !== null);
      assert.equal(dash.textContent, "\u2014");
      assert.equal(dash.getAttribute("role"), "img");
      assert.equal(dash.getAttribute("aria-label"), "Speed not reported");
      assert.equal(find(row, (n) => n.getAttribute?.("data-acp-session-tps") !== null), null);
    }
  }
});

test("the Workbench renders the same shared grid and keeps its own card choices", async () => {
  const f = roleBoxFixture({ mountWorkbench: true });
  await flush();
  await showFailedTurns(f);
  const inline = roleCard(f.mount, "workhorse");
  const bench = roleCard(f.workbenchMount, "workhorse");
  assert.ok(inline && bench, "both surfaces draw the role boxes from the one renderer");
  assert.ok(find(f.workbenchMount, (n) => n.getAttribute?.("data-acp-sessions-grid") !== null));
  assert.equal(sessionsByRoleOf(f.workbenchMount).hidden, false);
  inline.open = false;
  inline.fire("toggle");
  for (let i = 0; i < 3; i++) { f.fireTimer(); await flush(); }
  assert.equal(roleCard(f.mount, "workhorse").open, false);
  assert.equal(roleCard(f.workbenchMount, "workhorse").open, true, "each placement keeps its own choices");
});

test("a card keeps its collapsed choice by role through refresh and group reorder", async () => {
  const f = roleBoxFixture();
  await flush();
  await showFailedTurns(f);
  roleCard(f.mount, "code-reviewer").open = false;
  roleCard(f.mount, "code-reviewer").fire("toggle");
  failedCard(f.mount).open = false;
  failedCard(f.mount).fire("toggle");
  const openStates = () => Object.fromEntries(["workhorse", "code-reviewer", "investigator"]
    .map((role) => [role, roleCard(f.mount, role).open]));
  assert.deepEqual(openStates(), { workhorse: true, "code-reviewer": false, investigator: true });
  // A new poll rebuilds every card; the order of the sessions changes too.
  f.children.reverse();
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  assert.deepEqual(openStates(), { workhorse: true, "code-reviewer": false, investigator: true },
    "the choice follows the role, not the position");
  assert.equal(failedCard(f.mount).open, false, "the failed card keeps its own choice");
  // Reopening is remembered the same way.
  roleCard(f.mount, "code-reviewer").open = true;
  roleCard(f.mount, "code-reviewer").fire("toggle");
  for (let i = 0; i < 2; i++) { f.fireTimer(); await flush(); }
  assert.equal(roleCard(f.mount, "code-reviewer").open, true);
});

test("a collapsed card choice is dropped at the conversation boundary", async () => {
  const f = roleBoxFixture();
  await flush();
  roleCard(f.mount, "workhorse").open = false;
  roleCard(f.mount, "workhorse").fire("toggle");
  const entries = [{ turn: { turnId: TURN, status: "completed" } }];
  f.factory.mount(f.mount, TASK, entries);
  await flush();
  assert.equal(roleCard(f.mount, "workhorse").open, false, "the same conversation keeps the choice on a remount");
  f.factory.mount(f.mount, "another-conversation", entries);
  await flush();
  f.factory.mount(f.mount, TASK, entries);
  await flush();
  assert.equal(roleCard(f.mount, "workhorse").open, true, "a different conversation starts open again");
});

test("card headers stay keyboard reachable and every session button stays inside its card", async () => {
  const f = roleBoxFixture();
  await flush();
  await showFailedTurns(f);
  const card = roleCard(f.mount, "workhorse");
  assert.equal(cardSummary(card).tagName, "summary", "Enter and Space toggle a native summary");
  assert.equal(cardSummary(card).getAttribute("tabindex"), null, "no tab index trap: the summary is natively focusable");
  const buttons = findAll(card, (n) => n.getAttribute?.("data-acp-activity-mini-open") !== null);
  assert.equal(buttons.length, 3);
  buttons.forEach((button) => assert.match(button.getAttribute("aria-label"), /^Open session in Workbench: .*, Workhorse/));
  const failedButtons = findAll(failedCard(f.mount), (n) => n.getAttribute?.("data-acp-activity-mini-open") !== null);
  assert.equal(failedButtons.length, 1);
  assert.match(failedButtons[0].getAttribute("aria-label"), /^Open session in Workbench: Example Model, Workhorse/);
  // Collapsing a card never removes its rows; the browser hides them.
  card.open = false;
  card.fire("toggle");
  assert.equal(findAll(card, (n) => n.getAttribute?.("data-acp-activity-mini-open") !== null).length, 3);
  // Status and speed labels are plain text in the row, not clipped by the card.
  const row = find(roleCard(f.mount, "investigator"), (n) => n.getAttribute?.("data-acp-activity-mini-row") !== null);
  assert.ok(find(row, (n) => n.getAttribute?.("data-acp-activity-mini-status") !== null).textContent.length > 0);
});

// The Assignment history hands the panel an opaque session key. The panel
// opens that exact card or nothing.
async function sessionKeyFixture(options = {}) {
  const { councilSessionKey } = await import("./host-council-view.mjs");
  const mounts = [];
  const stub = (_root, mountOptions) => { mounts.push(mountOptions); return { refresh() {}, release() {} }; };
  const f = fixture({ childCount: 3, webCrypto: true, detailsClosed: true,
    childData: (_, record) => ({ ...record, modelId: "sonnet" }),
    councilView: { mountInlineBand: stub, mountPanelAvailability: stub }, ...options });
  await flush();
  const calls = [];
  for (const [name, value] of Object.entries(f.bridge)) {
    if (typeof value === "function") f.bridge[name] = (...args) => { calls.push(name); return value.apply(f.bridge, args); };
  }
  return { ...f, calls,
    key: (childId) => councilSessionKey(TASK, childId),
    open: (key, scope = { conversationId: TASK }) => mounts[0].openSession(key, scope),
    card: (childId) => sessionCards(f.mount).find((card) => card.getAttribute("data-acp-session-card") === childId),
    openCards: () => sessionCards(f.mount).filter((card) => card.open)
      .map((card) => card.getAttribute("data-acp-session-card")),
    closeAll: () => findAll(f.mount, (node) => node.tagName === "details").forEach((node) => { node.open = false; }) };
}
const assertOnlyReads = (f) => assert.deepEqual(
  f.calls.filter((name) => /send|resume|start|steer|cancel|replace|grant/i.test(name)), [], "opening never acts");

test("a session key opens its own card among identical models, on another page", async () => {
  const f = await sessionKeyFixture({ childCount: 20 });
  assert.equal(await f.open(f.key("child-01")), true);
  await flush();
  const firstPage = sessionCards(f.mount).map((card) => card.getAttribute("data-acp-session-card"));
  const target = f.children.map((child) => child.childId).find((childId) => !firstPage.includes(childId));
  assert.ok(target, "a session sits on another page");

  f.closeAll();
  assert.equal(await f.open(f.key(target)), true);
  await flush();
  assert.deepEqual(f.openCards(), [target], "only the matching card expands");
  const card = f.card(target);
  for (let node = card.parentNode; node && node !== f.mount; node = node.parentNode) {
    if (node.tagName === "details") assert.equal(node.open, true, "every enclosing section opens");
  }
  let focused = currentDocument.activeElement;
  while (focused && focused !== card) focused = focused.parentNode;
  assert.equal(focused, card, "focus moves into the matching card");
  assert.ok(card.scrollCalls > 0);
  assertOnlyReads(f);
});

test("a closed, filtered session is revealed without changing the filter", async () => {
  const f = await sessionKeyFixture({
    childData: (index, record) => ({ ...record, modelId: "sonnet", status: index === 2 ? "succeeded" : "running" }) });
  const toggle = find(f.mount, (node) => node.tagName === "button" &&
    node.textContent.startsWith("Show closed / unavailable"));
  if (toggle.getAttribute("aria-pressed") === "true") { toggle.fire("click"); await flush(); }
  assert.equal(f.card("child-02"), undefined, "the closed session is filtered out");

  assert.equal(await f.open(f.key("child-02")), true);
  await flush();
  assert.equal(f.card("child-02").open, true);
  assert.equal(f.card("child-02").hasAttribute("data-acp-revealed-outside-filters"), true);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assertOnlyReads(f);
});

test("a stale, foreign, ambiguous or unknown session key opens nothing", async () => {
  const f = await sessionKeyFixture();
  f.closeAll();
  const key = f.key("child-01");
  for (const attempt of [["0".repeat(64)], ["child-01"], [undefined], [key, { conversationId: "other-task" }],
    [key, null], [createHash("sha256").update(JSON.stringify(["other-task", "child-01"])).digest("hex")]]) {
    assert.equal(await f.open(...attempt), false);
  }
  assert.deepEqual(f.openCards(), []);

  const twins = await sessionKeyFixture({
    childData: (index, record) => ({ ...record, childId: index < 3 ? "child-01" : record.childId }) });
  twins.closeAll();
  assert.equal(await twins.open(twins.key("child-01")), false, "two sessions share the identifier");
  assert.deepEqual(twins.openCards(), []);

  const unavailable = await sessionKeyFixture({ webCrypto: false });
  assert.equal(await unavailable.open(unavailable.key("child-01")), false);

  // The panel is released while the key is still being matched.
  const gone = await sessionKeyFixture();
  const pending = gone.open(gone.key("child-01"));
  gone.mount.remove();
  gone.props.ref(null);
  assert.equal(await pending, false);
  assert.equal(await gone.open(gone.key("child-01")), false);
});

// --- A model name in a compact role row opens its own session in the Workbench ---

const MINI_MODELS = ["sonnet", "minimax-m2", "sonnet"];
const miniOpenButtons = (mount) => findAll(mount, (n) => n.getAttribute("data-acp-activity-mini-open") !== null);
const miniOpenCards = (mount) => sessionCards(mount).filter((card) => card.open)
  .map((card) => card.getAttribute("data-acp-session-card"));
function workbenchStub(threadId = TASK) {
  const calls = [];
  const pending = [];
  return { calls, pending, action: () => null,
    open(surface, id) {
      calls.push([surface, id]);
      return new Promise((resolve, reject) => pending.push({ resolve: () => resolve({ threadId, surface, status: "opened" }), reject }));
    } };
}
const miniFixture = (options = {}) => fixture({ childCount: 3, detailsClosed: true,
  childData: (index, record) => ({ ...record, modelId: MINI_MODELS[index - 1] }), ...options });
const lateWorkbench = (f) => {
  const element = new Element("div");
  f.body.appendChild(element);
  const release = f.factory.mount(element, TASK, [{ turn: { turnId: TURN, status: "completed" } }], undefined, "workbench");
  mountedPanels.add(() => { if (typeof release === "function") release(); element.remove(); });
  return element;
};

test("a compact row's model name is a keyboard button that never carries a session identifier", async () => {
  const f = miniFixture({ workbenchHelper: workbenchStub() });
  await flush();
  const buttons = miniOpenButtons(f.mount);
  assert.equal(buttons.length, 3, "every open session row has one");
  assert.ok(buttons.every((button) => button.tagName === "button" && button.type === "button"));
  assert.deepEqual(buttons.map((button) => button.textContent), ["Sonnet", "MiniMax M2", "Sonnet"]);
  const labels = buttons.map((button) => button.getAttribute("aria-label"));
  assert.match(labels[0], /^Open session in Workbench: Sonnet, .+ \(1 of 2\)$/);
  assert.match(labels[1], /^Open session in Workbench: MiniMax M2, [^()]+$/, "a single model needs no ordinal");
  assert.match(labels[2], /^Open session in Workbench: Sonnet, .+ \(2 of 2\)$/);
  const ids = f.children.map((child) => child.childId);
  for (const button of buttons) {
    const written = JSON.stringify(button.attributes) + button.textContent;
    assert.equal(ids.some((id) => written.includes(id)), false, "no session identifier on the row");
  }
});

test("choosing a model opens the Workbench Activity tab and expands only that session", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  assert.deepEqual(miniOpenCards(f.workbenchMount), [], "nothing is expanded to begin with");
  const choose = async (index) => {
    miniOpenButtons(f.mount)[index].fire("click");
    assert.deepEqual(bench.calls.at(-1), ["activity", TASK], "this chat's Activity tab");
    bench.pending.at(-1).resolve();
    await flush();
    return miniOpenCards(f.workbenchMount);
  };
  const second = await choose(2);
  assert.equal(second.length, 1, "exactly one session is expanded");
  assert.deepEqual(miniOpenCards(f.mount), [], "the compact band beside the chat is left alone");
  sessionCards(f.workbenchMount).forEach((card) => { card.open = false; });
  const first = await choose(0);
  assert.equal(first.length, 1);
  assert.notEqual(first[0], second[0], "the two sonnet rows open their own sessions");
});

test("a model name inside the Workbench reveals its session in place without reopening the tab", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  const before = findAll(f.workbenchMount, (n) => n.getAttribute("data-acp-session-filter") !== null)
    .map((button) => button.getAttribute("aria-pressed"));
  miniOpenButtons(f.workbenchMount)[1].fire("click");
  await flush();
  assert.deepEqual(bench.calls, [], "already in the Workbench");
  assert.equal(miniOpenCards(f.workbenchMount).length, 1);
  assert.deepEqual(findAll(f.workbenchMount, (n) => n.getAttribute("data-acp-session-filter") !== null)
    .map((button) => button.getAttribute("aria-pressed")), before, "the owner's filters are kept");
});

test("a Workbench tab that mounts after the click claims it once, and an old click expires", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ workbenchHelper: bench, manualClock: true });
  await flush();
  miniOpenButtons(f.mount)[2].fire("click");
  bench.pending[0].resolve();
  await flush();
  const late = lateWorkbench(f);
  await flush();
  assert.equal(miniOpenCards(late).length, 1, "the late tab expanded the chosen session");

  const staleBench = workbenchStub();
  const stale = miniFixture({ workbenchHelper: staleBench, manualClock: true });
  await flush();
  miniOpenButtons(stale.mount)[2].fire("click");
  staleBench.pending[0].resolve();
  await flush();
  stale.advanceClock(25000);
  const tooLate = lateWorkbench(stale);
  await flush();
  assert.deepEqual(miniOpenCards(tooLate), [], "a click from long ago is not acted on");
});

test("the latest click wins, another chat's tab is refused and a failed open says so", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  miniOpenButtons(f.mount)[0].fire("click");
  miniOpenButtons(f.mount)[2].fire("click");
  bench.pending[0].resolve();
  await flush();
  assert.deepEqual(miniOpenCards(f.workbenchMount), [], "the replaced click does nothing");
  bench.pending[1].resolve();
  await flush();
  assert.equal(miniOpenCards(f.workbenchMount).length, 1);

  const wrongBench = workbenchStub("another-task");
  const wrongChat = miniFixture({ mountWorkbench: true, workbenchHelper: wrongBench });
  await flush();
  miniOpenButtons(wrongChat.mount)[1].fire("click");
  wrongBench.pending[0].resolve();
  await flush();
  assert.deepEqual(miniOpenCards(wrongChat.workbenchMount), []);

  const failing = workbenchStub();
  const failed = miniFixture({ mountWorkbench: true, workbenchHelper: failing });
  await flush();
  miniOpenButtons(failed.mount)[1].fire("click");
  failing.pending[0].reject(new Error("secret-detail child-" + failed.children[1].childId));
  await flush();
  assert.deepEqual(miniOpenCards(failed.workbenchMount), []);
  const shown = failed.mount.textContent;
  assert.match(shown, /The Workbench could not be opened for this session\./);
  assert.equal(shown.includes("secret-detail"), false, "the failure detail is not echoed");
});

test("a row that went stale does nothing, and a window without a Workbench reveals in the band", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ workbenchHelper: bench });
  await flush();
  const stale = miniOpenButtons(f.mount)[1];
  f.children.splice(1, 1);
  for (let i = 0; i < 4; i++) { f.fireTimer(); await flush(); }
  stale.fire("click");
  await flush();
  assert.deepEqual(bench.calls, [], "the session left the list, so nothing opens");

  const bare = miniFixture();
  await flush();
  miniOpenButtons(bare.mount)[0].fire("click");
  await flush();
  assert.equal(miniOpenCards(bare.mount).length, 1, "shown in the band when no Workbench exists");
});

test("a failed Workbench confirmation cancels the reveal, even for a tab that mounts meanwhile or later", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ workbenchHelper: bench, manualClock: true });
  await flush();
  miniOpenButtons(f.mount)[2].fire("click");
  // The tab appears while the open is still unconfirmed: it must not act yet.
  const meanwhile = lateWorkbench(f);
  await flush();
  assert.deepEqual(miniOpenCards(meanwhile), [], "an unconfirmed request is not acted on");
  bench.pending[0].reject(new Error("open was not confirmed"));
  await flush();
  assert.deepEqual(miniOpenCards(meanwhile), [], "the failure leaves the tab alone");
  assert.match(f.mount.textContent, /The Workbench could not be opened for this session\./);
  const after = lateWorkbench(f);
  await flush();
  assert.deepEqual(miniOpenCards(after), [], "no later tab claims the cancelled request");

  // A confirmation that does arrive reaches a tab that mounted while it was in flight.
  const ok = workbenchStub();
  const g = miniFixture({ workbenchHelper: ok });
  await flush();
  miniOpenButtons(g.mount)[0].fire("click");
  const mounted = lateWorkbench(g);
  await flush();
  assert.deepEqual(miniOpenCards(mounted), []);
  ok.pending[0].resolve();
  await flush();
  assert.equal(miniOpenCards(mounted).length, 1, "confirmed, the mounted tab expands the session");
});

// --- Activity details is one continuous box --------------------------------------

for (const surface of ["inline", "Workbench"]) {
  test(`${surface} Activity details is one continuous box with the update time below it`, async () => {
    const f = fixture({ childCount: 3, mountWorkbench: surface === "Workbench" });
    await flush();
    const mount = surface === "Workbench" ? f.workbenchMount : f.mount;
    const details = find(mount, (n) => n.getAttribute("data-acp-activity-details") !== null);
    const more = find(details, (n) => n.getAttribute("data-acp-activity-more") !== null);
    assert.ok(details && more, "the activity and its details box render");
    // The summary is the header of the one box, and the box holds every section.
    assert.equal(more.children[0].getAttribute("data-acp-activity-more-summary"), "");
    assert.equal(more.children[0].textContent, "Activity details");
    for (const name of ["data-acp-overview-section", "data-acp-toolbar", "data-acp-resume-details",
      "data-acp-sessions-section", "data-acp-cost-details"]) {
      assert.ok(find(more, (n) => n.getAttribute(name) !== null), name + " sits inside the box");
    }
    // Each section keeps its own disclosure.
    for (const [name, title] of [["data-acp-toolbar", "Session filters"], ["data-acp-sessions-section", "Sessions"],
      ["data-acp-cost-details", "Cost breakdown"]]) {
      const section = find(more, (n) => n.getAttribute(name) !== null);
      assert.equal(section.tagName, "details");
      assert.match(section.children[0].textContent, new RegExp("^" + title));
    }
    // The update time is outside the box, directly below it.
    const stamp = find(details, (n) => n.getAttribute("data-acp-snapshot-time") !== null);
    assert.ok(stamp, "the update time renders");
    assert.equal(find(more, (n) => n.getAttribute("data-acp-snapshot-time") !== null), null, "not inside the box");
    assert.equal(details.children.indexOf(stamp), details.children.indexOf(more) + 1, "directly below the box");
    assert.match(stamp.textContent, /^(Updated|Stale)/);
    // A refresh still updates it, and the box keeps its open state.
    more.open = true;
    for (let i = 0; i < 3; i++) { f.fireTimer(); await flush(); }
    assert.equal(find(mount, (n) => n.getAttribute("data-acp-snapshot-time") !== null), stamp, "the same node is kept");
    assert.match(stamp.textContent, /^(Updated|Stale)/);
    assert.equal(more.open, true);
  });
}

test("Activity details draws one frame: no framed summary and no framed sections inside the box", async () => {
  const f = fixture({ childCount: 1 });
  await flush();
  const css = panelStyle(f.mount);
  const box = "[data-acp-task-id] [data-acp-activity-details] [data-acp-activity-more]{";
  assert.ok(css.includes(box + "margin:var(--acp-gutter) var(--acp-gutter) 8px;padding:0;border:var(--acp-card-border);" +
    "border-radius:var(--acp-card-radius);background:var(--acp-card-surface)"), "the box carries the Sessions card frame");
  assert.ok(css.includes("[data-acp-activity-more]>summary{border:0;border-radius:0;background:transparent}"),
    "the summary has no frame of its own");
  assert.ok(css.includes("[data-acp-activity-more][open]>summary{border-bottom:var(--acp-card-border)}"));
  // The sections inside are flat and share the box inset; only a hairline separates them.
  assert.match(css, /\[data-acp-activity-body\]>:is\(\[data-acp-overview-section\],\[data-acp-toolbar\],\[data-acp-resume-details\],\[data-acp-sessions-section\],\[data-acp-activity-footer\],\[data-acp-diagnostics\]\)\{margin:0;padding-inline:var\(--acp-card-pad-x\);border:0;border-radius:0;background:transparent/);
  assert.match(css, /\[data-acp-activity-body\]>:is\(\[data-acp-toolbar\],[^)]*\)\{border-top:var\(--acp-card-border\)\}/);
  assert.doesNotMatch(css, /:is\(\[data-acp-overview-section\],\[data-acp-toolbar\],\[data-acp-resume-details\],\[data-acp-sessions-section\],\[data-acp-cost-details\]\)\{border:var\(--acp-card-border\)/,
    "the sections are no longer separate frames");
  assert.ok(css.includes("[data-acp-cost-details][open]{padding-bottom:var(--acp-card-pad-y)}"),
    "an open cost breakdown keeps its last card off the box edge");
  // The update time aligns with the box text, below the box.
  assert.ok(css.includes("[data-acp-activity-details]>[data-acp-snapshot-time]{margin:0 var(--acp-gutter) var(--acp-gutter);padding-inline:var(--acp-card-pad-x)}"));
});

// --- Review follow-up: cross-window reveal, visible failure, superseded failure --

const memoryLocalStorage = () => {
  const data = new Map();
  return { data, getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); }, removeItem: (key) => { data.delete(key); } };
};
const miniNotice = (f) => findAll(f.mount, (n) => n.getAttribute("data-acp-open-notice") !== null)[0];
const miniNoticeShow = (f) => findAll(f.mount, (n) => n.getAttribute("data-acp-open-notice-show") !== null)[0];
const miniAlert = (f) => findAll(f.mount, (n) => n.getAttribute("data-acp-open-error") !== null)[0];

test("a confirmed open that no tab here took offers one explicit local reveal and shares nothing with another window", async () => {
  const shared = memoryLocalStorage();
  const bench = workbenchStub();
  const f = miniFixture({ workbenchHelper: bench, localStorage: shared });
  const primary = miniFixture({ localStorage: shared });
  await flush();
  const tab = lateWorkbench(primary);
  await flush();
  assert.equal(primary.storageListenerCount(), 0, "no Workbench tab reads shared storage");
  miniOpenButtons(f.mount)[2].fire("click");
  assert.equal(miniNotice(f).hidden, true, "nothing is offered while the open is in flight");
  bench.pending[0].resolve();
  await flush();
  assert.equal(shared.data.size, 0, "no session reference reaches shared storage");
  assert.equal(miniNotice(f).hidden, false, "the reader is told the session may not be selected");
  assert.equal(miniNotice(f).getAttribute("role"), "status");
  assert.deepEqual(miniOpenCards(tab), [], "the other window's tab is not driven");
  assert.deepEqual(miniOpenCards(f.mount), [], "nothing is revealed until the reader asks");
  // Neither the notice nor its button carries a session identifier.
  const written = JSON.stringify(miniNotice(f).attributes) + miniNotice(f).textContent;
  assert.equal(f.children.some((child) => written.includes(child.childId)), false);
  miniNoticeShow(f).fire("click");
  await flush();
  assert.equal(miniOpenCards(f.mount).length, 1, "exactly the chosen session is shown here");
  assert.equal(miniNotice(f).hidden, true);
  sessionCards(f.mount).forEach((card) => { card.open = false; });
  miniNoticeShow(f).fire("click");
  await flush();
  assert.deepEqual(miniOpenCards(f.mount), [], "the offer is single use");
});

test("a tab that mounts here within the grace claims the request and the offer goes away", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ workbenchHelper: bench, manualClock: true });
  await flush();
  miniOpenButtons(f.mount)[2].fire("click");
  bench.pending[0].resolve();
  await flush();
  assert.equal(miniNotice(f).hidden, false);
  const tab = lateWorkbench(f);
  await flush();
  assert.equal(miniOpenCards(tab).length, 1, "the tab expanded the chosen session");
  assert.equal(miniNotice(f).hidden, true, "the claimed request is no longer offered");
  const again = lateWorkbench(f);
  await flush();
  assert.deepEqual(miniOpenCards(again), [], "a claimed request is not replayed");
});

test("a tab that mounts here long after the click does not claim it, and the explicit offer still works", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ workbenchHelper: bench, manualClock: true });
  await flush();
  miniOpenButtons(f.mount)[1].fire("click");
  bench.pending[0].resolve();
  await flush();
  f.advanceClock(6000);
  const unrelated = lateWorkbench(f);
  await flush();
  assert.deepEqual(miniOpenCards(unrelated), [], "a tab mounting long after the click is not claimed for");
  assert.equal(miniNotice(f).hidden, false, "the explicit offer is still there");
  miniNoticeShow(f).fire("click");
  await flush();
  assert.equal(miniOpenCards(f.mount).length, 1);
  assert.deepEqual(miniOpenCards(unrelated), [], "and it still reveals only here");
});

test("an expired or replaced offer does nothing, and a failed open never leaves one behind", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ workbenchHelper: bench, manualClock: true });
  await flush();
  miniOpenButtons(f.mount)[0].fire("click");
  bench.pending[0].resolve();
  await flush();
  f.advanceClock(31000);
  miniNoticeShow(f).fire("click");
  await flush();
  assert.deepEqual(miniOpenCards(f.mount), [], "an expired offer reveals nothing");
  assert.equal(miniNotice(f).hidden, true);
  // A newer click withdraws the older offer at once.
  miniOpenButtons(f.mount)[1].fire("click");
  bench.pending[1].resolve();
  await flush();
  assert.equal(miniNotice(f).hidden, false);
  miniOpenButtons(f.mount)[2].fire("click");
  assert.equal(miniNotice(f).hidden, true, "the older offer is withdrawn when a newer click starts");
  bench.pending[2].reject(new Error("open was not confirmed"));
  await flush();
  assert.equal(miniNotice(f).hidden, true, "a failed open offers nothing");
  assert.equal(miniAlert(f).hidden, false);
  const afterFailure = lateWorkbench(f);
  await flush();
  assert.deepEqual(miniOpenCards(afterFailure), [], "a cancelled request is never claimed");
  assert.deepEqual(miniOpenCards(f.mount), []);
});

test("a failed Workbench open is shown outside the collapsed Activity details, with the helper's own wording", async () => {
  const bench = workbenchStub();
  bench.describe = (error) => (error && error.message === "no primary" ? "ACP could not open in Workbench: the primary window is not available." : "other");
  const f = miniFixture({ workbenchHelper: bench });
  await flush();
  miniOpenButtons(f.mount)[1].fire("click");
  bench.pending[0].reject(new Error("no primary"));
  await flush();
  const alert = miniAlert(f);
  assert.ok(alert, "an error element exists");
  assert.equal(alert.getAttribute("role"), "alert");
  assert.equal(alert.hidden, false);
  assert.equal(alert.textContent, "ACP could not open in Workbench: the primary window is not available.");
  const more = findAll(f.mount, (n) => n.getAttribute("data-acp-activity-more") !== null)[0];
  assert.ok(more, "the nested Activity details accordion exists");
  assert.equal(more.open, false, "the nested accordion stays closed");
  // Neither the alert nor any disclosure around it hides the message.
  for (let node = alert; node; node = node.parentNode) {
    if (node.tagName === "details") assert.equal(node.open, true, "an enclosing disclosure is open");
    assert.notEqual(node, more, "the alert is not inside the closed nested accordion");
  }
  assert.equal(more.textContent.includes("could not open in Workbench"), false);
  // The message survives the next refreshes, and the next click clears it.
  f.fireTimer();
  f.emitChildChange();
  await flush();
  assert.equal(miniAlert(f).hidden, false, "a refresh does not erase the failure");
  assert.equal(miniAlert(f).textContent, "ACP could not open in Workbench: the primary window is not available.");
  miniOpenButtons(f.mount)[0].fire("click");
  assert.equal(miniAlert(f).hidden, true);
  assert.equal(miniAlert(f).textContent, "");
});

test("a rejection from a superseded open writes no error and reveals nothing later", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  miniOpenButtons(f.mount)[0].fire("click");
  miniOpenButtons(f.mount)[2].fire("click");
  bench.pending[1].resolve();
  await flush();
  const chosen = miniOpenCards(f.workbenchMount);
  assert.equal(chosen.length, 1, "the newer choice is revealed");
  bench.pending[0].reject(new Error("late failure of the replaced click"));
  await flush();
  assert.equal(miniAlert(f).hidden, true, "the replaced request does not report a failure");
  assert.doesNotMatch(f.mount.textContent, /could not be opened/);
  assert.deepEqual(miniOpenCards(f.workbenchMount), chosen, "and nothing else is revealed afterwards");
  // A real failure shows; the next click starts clean.
  miniOpenButtons(f.mount)[1].fire("click");
  bench.pending[2].reject(new Error("open was not confirmed"));
  await flush();
  assert.equal(miniAlert(f).hidden, false);
  miniOpenButtons(f.mount)[0].fire("click");
  assert.equal(miniAlert(f).hidden, true, "a new click clears the earlier failure");
  bench.pending[3].resolve();
  await flush();
  assert.equal(miniAlert(f).hidden, true);
});

test("a refresh keeps keyboard focus on the same compact session button and never steals it", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  // The baseline: which session the second sonnet row opens.
  miniOpenButtons(f.mount)[2].fire("click");
  bench.pending[0].resolve();
  await flush();
  const expected = miniOpenCards(f.workbenchMount);
  assert.equal(expected.length, 1);
  sessionCards(f.workbenchMount).forEach((card) => { card.open = false; });
  // Two rows name the same model. Focus the second and refresh twice.
  const before = miniOpenButtons(f.mount);
  before[2].focus();
  assert.equal(currentDocument.activeElement, before[2]);
  // A quiet poll refreshes a conversation with no working session every fourth tick.
  for (let tick = 0; tick < 4; tick += 1) f.fireTimer();
  await flush();
  f.emitChildChange();
  await flush();
  const after = miniOpenButtons(f.mount);
  assert.notEqual(after[2], before[2], "the refresh replaced the button");
  assert.equal(currentDocument.activeElement, after[2], "focus follows the same session's new button");
  assert.match(after[2].getAttribute("aria-label"), /\(2 of 2\)$/);
  // Activating it opens that same session.
  currentDocument.activeElement.fire("click");
  bench.pending[1].resolve();
  await flush();
  assert.deepEqual(miniOpenCards(f.workbenchMount), expected, "the focused row still opens its own session");
  // Focus elsewhere is left alone.
  const outside = new Element("button");
  f.body.appendChild(outside);
  outside.focus();
  f.emitChildChange();
  await flush();
  assert.equal(currentDocument.activeElement, outside, "an unrelated focused control keeps focus");
});

const failedOpenButtons = (mount) => findAll(mount, (n) => n.getAttribute("data-acp-failed-card") !== null)
  .flatMap((card) => findAll(card, (n) => n.getAttribute("data-acp-activity-mini-open") !== null));

function failedMiniFixture(options = {}) {
  const now = new Date().toISOString();
  const specs = options.specs || [
    { role: "workhorse", modelId: "sonnet", closed: false },
    { role: "workhorse", modelId: "minimax-m2", closed: false },
    { role: "workhorse", modelId: "sonnet", closed: true },
    { role: "architect", modelId: "sonnet", closed: false },
    { role: "workhorse", modelId: "sonnet", closed: false },
  ];
  return fixture({
    childCount: specs.length,
    detailsClosed: true,
    turnStatus: "inProgress",
    ...options,
    childData: (index, record) => {
      const spec = specs[index - 1];
      return {
        ...record,
        council: { version: 1, assignments: [{ role: spec.role, current: true }] },
        modelId: spec.modelId,
        status: spec.closed ? "failed" : "running",
        ...(spec.closed ? { turnStatus: "failed",
          recoveryDecision: { schema: 1, proof: { transport: "closed-drained" } } } : {}),
        phase: "failed",
        phaseScope: "prompt",
        phaseTerminalCause: "prompt-failure",
        lastActivity: { stage: "failed-unconfirmed" },
        progress: { status: "idle" },
        activityState: "idle",
        activityObservedAt: now,
      };
    },
  });
}

test("failed turn model names reuse open-row button markup, accessible ordinals and omit session identifiers", async () => {
  const f = failedMiniFixture({ workbenchHelper: workbenchStub() });
  await flush();
  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();
  const buttons = failedOpenButtons(f.mount);
  assert.equal(buttons.length, 5, "visible and overflow failed rows all render buttons");
  assert.ok(buttons.every((button) => button.tagName === "button" && button.type === "button"));
  assert.deepEqual(buttons.map((button) => button.textContent),
    ["Sonnet", "MiniMax M2", "Sonnet", "Sonnet", "Sonnet"]);
  const labels = buttons.map((button) => button.getAttribute("aria-label"));
  assert.deepEqual(labels, [
    "Open session in Workbench: Sonnet, Workhorse (1 of 3)",
    "Open session in Workbench: MiniMax M2, Workhorse",
    "Open session in Workbench: Sonnet, Workhorse (2 of 3)",
    "Open session in Workbench: Sonnet, Architect",
    "Open session in Workbench: Sonnet, Workhorse (3 of 3)",
  ]);
  const ids = f.children.map((child) => child.childId);
  for (const button of buttons) {
    const written = JSON.stringify(button.attributes) + button.textContent;
    assert.equal(ids.some((id) => written.includes(id)), false, "no session identifier on the failed row");
  }
});

test("inline failed turn model buttons open Workbench and expand only their exact retained, closed or overflow session", async () => {
  const bench = workbenchStub();
  const f = failedMiniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();
  const wbFiltersBefore = findAll(f.workbenchMount, (n) => n.getAttribute("data-acp-session-filter") !== null)
    .map((button) => button.getAttribute("aria-pressed"));
  assert.deepEqual(miniOpenCards(f.workbenchMount), [], "nothing is expanded to begin with");

  const choose = async (index) => {
    failedOpenButtons(f.mount)[index].fire("click");
    assert.deepEqual(bench.calls.at(-1), ["activity", TASK], "this chat's Activity tab");
    bench.pending.at(-1).resolve();
    await flush();
    return miniOpenCards(f.workbenchMount);
  };

  // Duplicate Workhorse Sonnet #1 (retained)
  const retained = await choose(0);
  assert.deepEqual(retained, [f.children[0].childId], "opens only the exact retained session");
  assert.deepEqual(miniOpenCards(f.mount), [], "the inline compact band is left alone");

  // Duplicate Workhorse Sonnet #2 (closed)
  sessionCards(f.workbenchMount).forEach((card) => { card.open = false; });
  const closed = await choose(2);
  assert.deepEqual(closed, [f.children[2].childId], "opens only the exact closed duplicate session");

  // Duplicate Workhorse Sonnet #3 (overflow row inside 'more failed')
  sessionCards(f.workbenchMount).forEach((card) => { card.open = false; });
  const overflow = await choose(4);
  assert.deepEqual(overflow, [f.children[4].childId], "opens only the exact overflow duplicate session");

  assert.deepEqual(findAll(f.workbenchMount, (n) => n.getAttribute("data-acp-session-filter") !== null)
    .map((button) => button.getAttribute("aria-pressed")), wbFiltersBefore, "Workbench filters are preserved");
});

test("Workbench failed turn model buttons expand only their exact retained or closed session in place", async () => {
  const bench = workbenchStub();
  const f = failedMiniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  find(f.workbenchMount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();
  const filtersBefore = findAll(f.workbenchMount, (n) => n.getAttribute("data-acp-session-filter") !== null)
    .map((button) => button.getAttribute("aria-pressed"));

  failedOpenButtons(f.workbenchMount)[2].fire("click");
  await flush();
  assert.deepEqual(bench.calls, [], "already in the Workbench");
  assert.deepEqual(miniOpenCards(f.workbenchMount), [f.children[2].childId],
    "expands only the exact closed duplicate session in place");

  sessionCards(f.workbenchMount).forEach((card) => { card.open = false; });
  failedOpenButtons(f.workbenchMount)[0].fire("click");
  await flush();
  assert.deepEqual(bench.calls, [], "still does not reopen the Workbench tab");
  assert.deepEqual(miniOpenCards(f.workbenchMount), [f.children[0].childId],
    "expands only the exact retained duplicate session in place");
  assert.deepEqual(findAll(f.workbenchMount, (n) => n.getAttribute("data-acp-session-filter") !== null)
    .map((button) => button.getAttribute("aria-pressed")), filtersBefore, "Workbench filters stay untouched");
});

test("failed turn model buttons open their exact retained or closed session when ACP is off", async () => {
  const bench = workbenchStub();
  const f = failedMiniFixture({
    acpEnabled: false,
    storedOnly: true,
    mountWorkbench: true,
    workbenchHelper: bench,
  });
  await flush();
  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();
  const inlineButtons = failedOpenButtons(f.mount);
  assert.equal(inlineButtons.length, 5, "failed rows remain clickable when ACP is off");

  // Inline ACP off -> opens Workbench and expands exact closed duplicate session.
  inlineButtons[2].fire("click");
  assert.deepEqual(bench.calls, [["activity", TASK]]);
  bench.pending[0].resolve();
  await flush();
  assert.deepEqual(miniOpenCards(f.workbenchMount), [f.children[2].childId],
    "inline click opens exact closed session in Workbench while ACP is off");
  assert.deepEqual(miniOpenCards(f.mount), [], "inline band stays collapsed");

  // Workbench ACP off -> reveals exact retained duplicate session in place.
  sessionCards(f.workbenchMount).forEach((card) => { card.open = false; });
  find(f.workbenchMount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();
  failedOpenButtons(f.workbenchMount)[0].fire("click");
  await flush();
  assert.equal(bench.calls.length, 1, "Workbench click does not reopen the tab when ACP is off");
  assert.deepEqual(miniOpenCards(f.workbenchMount), [f.children[0].childId],
    "Workbench click expands exact retained session in place while ACP is off");
});

test("a refresh keeps keyboard focus on the same failed turn model button and never steals it", async () => {
  const bench = workbenchStub();
  const f = failedMiniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();

  // Focus the second duplicate Workhorse Sonnet (closed) and refresh.
  const before = failedOpenButtons(f.mount);
  before[2].focus();
  assert.equal(currentDocument.activeElement, before[2]);
  for (let tick = 0; tick < 4; tick += 1) f.fireTimer();
  await flush();
  f.emitChildChange();
  await flush();
  const after = failedOpenButtons(f.mount);
  assert.notEqual(after[2], before[2], "the refresh replaced the failed-row button");
  assert.equal(currentDocument.activeElement, after[2], "focus follows the same failed session's new button");
  assert.equal(after[2].getAttribute("aria-label"), "Open session in Workbench: Sonnet, Workhorse (2 of 3)");
  currentDocument.activeElement.fire("click");
  bench.pending[0].resolve();
  await flush();
  assert.deepEqual(miniOpenCards(f.workbenchMount), [f.children[2].childId],
    "the refocused failed-row button still opens its exact session");

  // Focus inside an open 'more failed' disclosure survives a refresh too.
  const more = find(f.mount, (n) => n.getAttribute("data-acp-failed-more") !== null);
  more.open = true;
  const overflowBefore = failedOpenButtons(f.mount)[4];
  overflowBefore.focus();
  for (let tick = 0; tick < 4; tick += 1) f.fireTimer();
  await flush();
  const overflowAfter = failedOpenButtons(f.mount)[4];
  assert.notEqual(overflowAfter, overflowBefore, "the overflow button was replaced");
  assert.equal(currentDocument.activeElement, overflowAfter, "focus follows the overflow session's new button");
  assert.equal(find(f.mount, (n) => n.getAttribute("data-acp-failed-more") !== null).open, true);

  // Focus elsewhere is left alone.
  const outside = new Element("button");
  f.body.appendChild(outside);
  outside.focus();
  for (let tick = 0; tick < 4; tick += 1) f.fireTimer();
  await flush();
  assert.equal(currentDocument.activeElement, outside, "an unrelated focused control keeps focus");
});

const cardHeads = (mount, cardAttribute) => findAll(mount, (n) => n.getAttribute("data-acp-activity-mini-head") !== null &&
  n.parentNode && n.parentNode.getAttribute(cardAttribute) !== null);
const cardKey = (head) => head.parentNode.getAttribute("data-acp-mini-card");

test("a refresh keeps keyboard focus on a focused role card header, by card key, and never steals it", async () => {
  const bench = workbenchStub();
  const f = miniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  const before = cardHeads(f.mount, "data-acp-activity-mini-group");
  assert.ok(before.length >= 1, "the fixture draws at least one role card");
  const focusedHead = before[before.length - 1], key = cardKey(focusedHead);
  assert.match(key, /^role:/);
  // The reader collapses it and keeps keyboard focus on its header.
  focusedHead.parentNode.open = false;
  focusedHead.focus();
  assert.equal(currentDocument.activeElement, focusedHead);
  for (let tick = 0; tick < 4; tick += 1) f.fireTimer();
  await flush();
  f.emitChildChange();
  await flush();
  const after = cardHeads(f.mount, "data-acp-activity-mini-group");
  const same = after.find((head) => cardKey(head) === key);
  assert.ok(same, "the card is drawn again under the same key");
  assert.notEqual(same, focusedHead, "the refresh replaced the header");
  assert.equal(currentDocument.activeElement, same, "focus follows the same card's new header");
  assert.equal(same.parentNode.open, false, "the reader's collapsed choice is kept");
  // Focus on another card header moves with that card, not with the position.
  const other = after.find((head) => cardKey(head) !== key);
  if (other) {
    const otherKey = cardKey(other);
    other.focus();
    f.emitChildChange();
    await flush();
    assert.equal(cardKey(currentDocument.activeElement), otherKey);
  }
  // Focus elsewhere is left alone.
  const outside = new Element("button");
  f.body.appendChild(outside);
  outside.focus();
  f.emitChildChange();
  await flush();
  assert.equal(currentDocument.activeElement, outside, "an unrelated focused control keeps focus");
});

test("a refresh keeps keyboard focus on the failed card header and its more-failed header", async () => {
  const bench = workbenchStub();
  const f = failedMiniFixture({ mountWorkbench: true, workbenchHelper: bench });
  await flush();
  find(f.mount, (n) => n.getAttribute("data-acp-session-filter") === "failed-turns").fire("click");
  await flush();
  const [head] = cardHeads(f.mount, "data-acp-failed-card");
  assert.ok(head, "the failed card header is a focusable summary");
  assert.equal(cardKey(head), "failed");
  head.focus();
  for (let tick = 0; tick < 4; tick += 1) f.fireTimer();
  await flush();
  const [headAfter] = cardHeads(f.mount, "data-acp-failed-card");
  assert.notEqual(headAfter, head, "the refresh replaced the header");
  assert.equal(currentDocument.activeElement, headAfter, "focus follows the failed card's new header");
  // The overflow disclosure's own summary is a second keyboard stop inside the same card.
  const more = find(f.mount, (n) => n.getAttribute("data-acp-failed-more") !== null);
  more.open = true;
  const moreHead = find(more, (n) => n.tagName === "summary");
  moreHead.focus();
  for (let tick = 0; tick < 4; tick += 1) f.fireTimer();
  await flush();
  const moreAfter = find(f.mount, (n) => n.getAttribute("data-acp-failed-more") !== null);
  const moreHeadAfter = find(moreAfter, (n) => n.tagName === "summary");
  assert.notEqual(moreHeadAfter, moreHead, "the overflow header was replaced");
  assert.equal(currentDocument.activeElement, moreHeadAfter, "focus follows the overflow header");
  assert.equal(moreAfter.open, true, "the overflow stays open");
  // A card header that is not focused is never given focus.
  const outside = new Element("button");
  f.body.appendChild(outside);
  outside.focus();
  for (let tick = 0; tick < 4; tick += 1) f.fireTimer();
  await flush();
  assert.equal(currentDocument.activeElement, outside, "an unrelated focused control keeps focus");
});

// The refresh cases below use the host's own shapes: a list row leaves out the
// session binding and history head, and an exact read leaves out activityState.
const closedReadOnly = (record) => ({ ...record, targetMode: "read-only", status: "failed",
  activityState: "closed", accessMode: "trusted-full-host", modelId: "minimax-code", effortId: "high" });
const boundDetail = (detail) => ({ ...detail, targetMode: "read-only", status: "failed",
  historyHead: { seq: 4 }, binding: { sessionId: "bound-" + detail.childId } });
const sessionCard = (f, childId) => sessionCards(f.mount).find((n) => n.getAttribute("data-acp-session-card") === childId);
const resumeButton = (card) => find(card, (n) => n.getAttribute("data-acp-action-resume") !== null);
const switchAcp = (f, enabled) => {
  f.bridge.acpEnabled = enabled;
  currentDocument.dispatchEvent({ type: "codex-acp-inventory-change" });
};
// Four ticks reach the slow cadence of a panel with no working session.
async function pollList(f) {
  const before = f.bridge.lists;
  for (let i = 0; i < 4; i++) f.fireTimer();
  await flush();
  assert.ok(f.bridge.lists > before, "the poll reads the list again");
}
// Counts message reads only; the timing walk asks for a history view.
function recordReads(f) {
  const ids = [], read = f.bridge.read;
  f.bridge.read = async function (params) {
    if (!params.historyView) ids.push(params.childId);
    return read.call(this, params);
  };
  return ids;
}

for (const [name, listed, ready] of [
  ["accepts a list row that only caught up with the check", {}, true],
  ["rejects a list row bound to another session", { binding: { sessionId: "another-session" } }, false],
  ["rejects a list row with activity newer than the check",
    { lastActivity: { messageId: "newer-message", stage: "recorded" } }, false],
  ["rejects a list row whose status differs from the check", { status: "cancelled" }, false],
]) {
  test("an eligibility check that settles a session " + name, async () => {
    const f = fixture({ childCount: 1, detailsClosed: true, detailData: boundDetail,
      childData: (_, record) => ({ ...closedReadOnly(record), status: "running",
        activityState: "unknown", recoveryPending: true }) });
    let checks = 0;
    const read = f.bridge.read;
    f.bridge.read = async function (params) {
      if (params.resumePreflight === true) {
        checks += 1;
        delete f.children[0].recoveryPending;
        Object.assign(f.children[0], { status: "failed", activityState: "closed" }, listed);
      }
      return read.call(this, params);
    };
    await flush();
    const resume = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
    resume.open = true; resume.fire("toggle"); await flush();
    const row = () => find(f.mount, (n) => n.getAttribute("data-acp-resume-row") === "child-01");
    const check = find(row(), (n) => n.getAttribute("data-acp-resume-row-check") !== null);
    assert.ok(check, "the saved row offers an exact check");
    check.fire("click"); await flush(80);
    assert.equal(checks, 1, "one exact read answers the check");
    if (ready) assert.match(row().textContent, /Ready to request resume/);
    else {
      assert.doesNotMatch(row().textContent, /Ready to request resume/);
      assert.match(row().textContent, /Changed since it was checked/);
    }
    assert.equal(f.bridge.sends.length, 0, "checking never sends");
  });
}

test("a list that changes only resume availability re-reads the open card once", async () => {
  const f = fixture({ childCount: 2, detailData: boundDetail,
    childData: (_, record) => ({ ...closedReadOnly(record), resumeUnavailable: true }) });
  await revealClosedSession(f);
  const open = sessionCard(f, "child-01"), closed = sessionCard(f, "child-02");
  closed.open = false; closed.fire("toggle"); await flush();
  assert.equal(resumeButton(open).disabled, true, "the host does not allow resume yet");
  const reads = recordReads(f);
  await pollList(f);
  assert.deepEqual(reads, [], "an unchanged list reads nothing");
  f.children.forEach((item) => { delete item.resumeUnavailable; });
  await pollList(f);
  assert.deepEqual(reads, ["child-01"], "only the open card is read again");
  assert.equal(resumeButton(open).disabled, false, "the fresh read allows resume");
  await pollList(f); await pollList(f);
  assert.deepEqual(reads, ["child-01"], "a settled row is not read on every poll");
});

test("resume history that only the exact read reports does not re-read the card on every poll", async () => {
  const f = fixture({ childCount: 1, childData: (_, record) => closedReadOnly(record),
    detailData: (detail) => ({ ...boundDetail(detail), resumed: true, resumeTurnIds: [TURN] }) });
  await revealClosedSession(f);
  const reads = recordReads(f);
  await pollList(f); await pollList(f); await pollList(f);
  assert.deepEqual(reads, [], "a lasting difference between list and detail starts no read loop");
});

test("an ACP switch during a read drops the old answer and leaves a collapsed card unread", async () => {
  const f = fixture({ childCount: 1 });
  let releaseOld, reads = 0;
  const read = f.bridge.read;
  f.bridge.list = async () => ({ children: f.children.map((item) => ({ ...item })), storedOnly: !f.bridge.acpEnabled });
  f.bridge.read = async function (params) {
    if (params.historyView) return read.call(this, params);
    reads += 1;
    return new Promise((resolve) => { releaseOld = resolve; });
  };
  await flush();
  const card = sessionCard(f, "child-01");
  card.open = true; card.fire("toggle"); await flush();
  assert.equal(reads, 1, "the open card is being read");
  card.open = false; card.fire("toggle");
  switchAcp(f, false); await flush();
  switchAcp(f, true); await flush();
  releaseOld({ child: { ...boundDetail({ ...f.children[0], messages: [
    { messageId: "old", actor: "agent", text: "Old answer" }] }) }, storedOnly: false });
  await flush();
  assert.equal(reads, 1, "a collapsed card is not read again");
  assert.doesNotMatch(card.textContent, /Old answer/, "the earlier ACP state cannot fill the card");
});

test("a saved card stops saying ACP is off once ACP is on, even when the live list fails", async () => {
  const f = fixture({ childCount: 1, acpEnabled: false, storedOnly: true,
    childData: (_, record) => closedReadOnly(record), detailData: boundDetail });
  const read = f.bridge.read;
  f.bridge.read = async function (params) {
    return { ...await read.call(this, params), storedOnly: !f.bridge.acpEnabled };
  };
  await flush();
  assert.equal(sessionCards(f.mount).length, 0, "a closed session waits for explicit closed visibility");
  const card = await revealClosedSession(f);
  assert.match(card.textContent, /live status unavailable while ACP is off/);
  const reads = recordReads(f);
  f.bridge.list = async () => { throw new Error("live list unavailable"); };
  switchAcp(f, true); await flush();
  assert.doesNotMatch(card.textContent, /while ACP is off/);
  assert.match(card.textContent, /live status not verified yet/, "the card does not claim a verified live state");
  assert.deepEqual(reads, [], "no exact read starts before a live list confirms the session");
  assert.equal(resumeButton(card).disabled, true, "a saved copy cannot authorize resume");
});

// A poll-driven (automatic) detail read is held while the next list fails.
async function automaticReadAcrossListFailure(failure) {
  let detail;
  const f = fixture({ childCount: 1, messageCount: 2, detailData: (value) => (detail = value) });
  const card = await openActivityCard(f);
  const read = f.bridge.read.bind(f.bridge);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let detailReads = 0;
  f.bridge.read = async (params) => {
    if (params.historyView === undefined) { detailReads++; await held; }
    return read(params);
  };
  // Idle surfaces poll every fourth tick.
  const poll = async () => { for (let i = 0; i < 4 && true; i++) { f.advanceClock(3000); f.fireTimer(); await flush(); } };
  detail.messages.push({ messageId: "late", actor: "agent", text: "late reply",
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 1, 0)).toISOString() });
  detail.totalMessages = f.children[0].totalMessages = 3;
  await poll();
  assert.equal(detailReads, 1, "the list change started one automatic read");
  f.bridge.list = async () => failure;
  await poll();
  release();
  await flush(40);
  return card;
}

test("a busy list during a detail read does not discard the owned same-chat messages", async () => {
  const card = await automaticReadAcrossListFailure({ code: "STORE_BUSY", error: "Journal lock wait expired" });
  assert.ok(card.textContent.includes("late reply"), "the verified messages paint");
});

test("a non-busy list failure still holds an in-flight automatic detail read", async () => {
  const card = await automaticReadAcrossListFailure({ error: "parent binding could not be verified" });
  assert.equal(card.textContent.includes("late reply"), false, "unverified evidence is not painted");
});

test("a new preview callback on a parent redraw does not rebuild session rows", async () => {
  const f = fixture({ childCount: 3 });
  await flush();
  const mount = f.createElement("div");
  f.body.appendChild(mount);
  const release = f.factory.mount(mount, TASK, [], () => {});
  await flush();
  const summaries = () => sessionCards(mount).map((card) => card.children[0].children[0]);
  const before = summaries();
  assert.equal(before.length, 3);
  f.factory.mount(mount, TASK, [], () => {});
  assert.deepEqual(summaries().map((node, index) => node === before[index]), [true, true, true]);
  release();
  mount.remove();
});

test("two placements of one chat share an identical detail read in flight", async () => {
  const f = fixture({ childCount: 1, mountWorkbench: true });
  await flush();
  const read = f.bridge.read.bind(f.bridge);
  let detailReads = 0, release;
  const held = new Promise((resolve) => { release = resolve; });
  f.bridge.read = async (params) => {
    if (params.historyView === undefined) { detailReads++; await held; }
    return read(params);
  };
  for (const mount of [f.mount, f.workbenchMount]) {
    const card = sessionCards(mount)[0];
    assert.ok(card, "each placement renders the session");
    card.open = true;
    card.fire("toggle");
  }
  await flush();
  assert.equal(detailReads, 1);
  release();
  await flush(40);
});

test("the send dialog replaces its queued notice once the message's own call activity moves on", async () => {
  let detail;
  const f = followUpFixture({
    details: { "child-follow": (detail = { ...followUpDetail, activity: [] }) },
    sendGrantedFollowUp: async () => {
      detail.activity = [{ messageId: "queued-m1", actor: "user", method: "session/prompt",
        stage: "local-write-complete", at: "2026-01-01T10:00:05Z" }];
      return { childId: "child-follow", messageId: "queued-m1", queued: true, delivery: "queued" };
    },
  });
  await openBoundPanelWithMessage(f, "please continue");
  panelSubmit(f).fire("click");
  await flush(60);
  const text = f.body.textContent;
  assert.match(text, /delivered to local transport for child task: child-follow/);
  assert.equal(text.includes("Follow-up queued to child task"), false);
});

// Three chats in one window, each with its own panel and four expanded cards.
async function threeChatPanels(onTiming) {
  const f = fixture({ childCount: 1 });
  await flush();
  const detailReads = [];
  f.bridge.list = async ({ conversationId }) => ({ storedOnly: false, children: [1, 2, 3, 4].map((index) =>
    ({ ...childRecord(index, TURN), parentTaskId: conversationId, childId: conversationId + "-" + index })) });
  f.bridge.read = async (params) => {
    if (params.historyView === "timing") return onTiming(params);
    detailReads.push(params.childId);
    return { child: { childId: params.childId, parentTaskId: params.conversationId, agentKind: "mcode",
      targetMode: "isolated-worktree", status: "running", label: "Session", messages: [], totalMessages: 0,
      historyTruncated: false, activity: [], accessMode: "trusted-full-host" } };
  };
  const panels = ["task-chat-a", "task-chat-b", "task-chat-c"].map((chat) => {
    const mount = f.createElement("div");
    f.body.appendChild(mount);
    return { chat, mount, release: f.factory.mount(mount, chat, [], undefined) };
  });
  await flush();
  return { f, panels, detailReads, dispose: () => panels.forEach((panel) => { panel.release(); panel.mount.remove(); }) };
}

test("background timing reads share one bound across chats, take turns, and drop collapsed or failed walks", async () => {
  const started = [], pending = [];
  let active = 0, peak = 0;
  const panels = await threeChatPanels((params) => {
    started.push(params.childId);
    peak = Math.max(peak, ++active);
    return new Promise((resolve, reject) => pending.push({
      resolve: () => { active--; resolve({ history: { entries: [], nextBeforeSeq: null, head: null } }); },
      reject: () => { active--; reject(new Error("timing failed")); },
    }));
  });
  const cards = panels.panels.flatMap((panel) => sessionCards(panel.mount));
  assert.equal(cards.length, 12);
  for (const card of cards) { card.open = true; card.fire("toggle"); }
  await flush(60);
  assert.equal(panels.detailReads.length, 12, "messages are not held behind timing");
  assert.equal(started.length, 2);
  // A queued card that is collapsed never reaches the host.
  const collapsed = cards[cards.length - 1];
  collapsed.open = false;
  collapsed.fire("toggle");
  let failed = false;
  while (pending.length) {
    const next = pending.shift();
    if (failed) next.resolve(); else { failed = true; next.reject(); }
    await flush(5);
  }
  assert.equal(peak, 2);
  assert.equal(started.length, 11, "a failed read frees its place and every open card still runs");
  assert.equal(started.includes("task-chat-c-4"), false);
  // Chats take turns: the last chat does not wait for the first two to finish.
  assert.ok(started.slice(0, 6).some((id) => id.startsWith("task-chat-c-")), started.slice(0, 6).join());
  panels.dispose();
});

test("card reads that finish together are drawn once per frame", async () => {
  const animationFrames = [];
  const f = fixture({ childCount: 4, messageCount: 2, animationFrames });
  await flush();
  animationFrames.splice(0).forEach((callback) => callback());
  const releases = [];
  const read = f.bridge.read.bind(f.bridge);
  f.bridge.read = (params) => params.historyView === "timing" ? new Promise(() => {}) :
    new Promise((resolve) => releases.push(() => resolve(read(params))));
  for (const card of sessionCards(f.mount)) { card.open = true; card.fire("toggle"); }
  await flush();
  animationFrames.length = 0;
  assert.equal(releases.length, 4);
  releases.forEach((release) => release());
  await flush();
  assert.equal(animationFrames.length, 1, "four completions queue one redraw");
  animationFrames.splice(0).forEach((callback) => callback());
  await flush();
  assert.equal(animationFrames.length, 0);
});

for (const [name, entry, expected] of [
  ["an answered follow-up that failed later", { stage: "failed-after-response" }, /Agent response observed .*a later operation failed/],
  ["a follow-up interrupted before launch", { stage: "failed-unconfirmed", prelaunchInterrupted: true }, /not sent to child task: child-follow/],
  ["an unproven failure", { stage: "failed-unconfirmed" }, /delivery uncertain for child task: child-follow/],
]) test("the send dialog reports " + name, async () => {
  let detail;
  const f = followUpFixture({
    details: { "child-follow": (detail = { ...followUpDetail, activity: [] }) },
    sendGrantedFollowUp: async () => {
      detail.activity = [{ messageId: "queued-m1", actor: "user", method: "session/prompt",
        at: "2026-01-01T10:00:05Z", ...entry }];
      return { childId: "child-follow", messageId: "queued-m1", queued: true, delivery: "queued" };
    },
  });
  await openBoundPanelWithMessage(f, "please continue");
  panelSubmit(f).fire("click");
  await flush(60);
  assert.match(f.body.textContent, expected);
  assert.equal(f.body.textContent.includes("delivery uncertain for child task"), name === "an unproven failure");
});

const messageList = (card) => find(card, (node) => node.hasAttribute("data-acp-session-messages"));

test("a message row keeps the observed response apart from the later failure and names an unsent prompt", async () => {
  const activity = (child, entry) => [{ messageId: "m-0", actor: "codex", method: "session/prompt",
    at: "2026-01-01T00:00:09Z", ...entry }];
  for (const [entry, expected] of [[{ stage: "failed-after-response" }, /Response observed; later operation failed/],
    [{ stage: "failed-unconfirmed", prelaunchInterrupted: true }, /interrupted before|not sent|not dispatched/i]]) {
    const f = fixture({ childCount: 1, messageCount: 1, detailData: (detail) => {
      detail.activity = activity(detail, { ...entry, messageId: detail.messages[0].messageId });
      return detail;
    } });
    const card = await openActivityCard(f);
    const delivery = find(card, (node) => node.hasAttribute("data-acp-message-delivery"));
    assert.ok(delivery, "the message row shows its delivery");
    assert.match(delivery.textContent, expected);
    assert.doesNotMatch(delivery.textContent, /uncertain|unconfirmed/i);
  }
});

const queueSummary = (queueLength) => ({ schema: 1, queueLength, draining: false, state: "queued", recent: queueLength });

test("queue changes on many cards at once share the bounded detail reads and every card still catches up", async () => {
  const f = fixture({ childCount: 12, messageCount: 2 });
  await flush();
  const cards = sessionCards(f.mount);
  assert.equal(cards.length, 12);
  for (const card of cards) { card.open = true; card.fire("toggle"); await flush(40); }
  // Half of them are collapsed again: their queue evidence is refreshed too.
  cards.slice(6).forEach((card) => { card.open = false; card.fire("toggle"); });
  await flush(40);
  const read = f.bridge.read.bind(f.bridge), started = [], releases = [];
  let active = 0, peak = 0;
  f.bridge.read = async (params) => {
    if (params.historyView !== undefined) return read(params);
    started.push(params.childId);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => releases.push(resolve));
    active--;
    return read(params);
  };
  f.children.forEach((child) => { child.followUps = queueSummary(1); });
  for (let tick = 0; tick < 4; tick++) { f.advanceClock(3000); f.fireTimer(); await flush(); }
  assert.ok(started.length > 0, "the queue change starts reads");
  assert.ok(peak <= 4, `peak ${peak}`);
  for (let turn = 0; turn < 60 && (releases.length || active); turn++) { releases.shift()?.(); await flush(10); }
  assert.ok(peak <= 4, `peak ${peak}`);
  assert.equal(new Set(started).size, 12, "no card lost its refresh");
});

test("a card collapsed during a read keeps new evidence without message nodes until it opens again", async () => {
  let detail;
  const f = fixture({ childCount: 1, messageCount: 2, detailData: (value) => (detail = value) });
  const card = await openActivityCard(f);
  assert.ok(messageList(card).children.length > 0);
  const read = f.bridge.read.bind(f.bridge);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  f.bridge.read = async (params) => { if (params.historyView === undefined) await held; return read(params); };
  const poll = async () => { for (let tick = 0; tick < 4; tick++) { f.advanceClock(3000); f.fireTimer(); await flush(); } };
  const say = (id) => {
    detail.messages.push({ messageId: id, actor: "agent", text: id + " text", createdAt: new Date(Date.UTC(2026, 0, 1, 0, 2, detail.messages.length)).toISOString() });
    detail.totalMessages = f.children[0].totalMessages = detail.messages.length;
  };
  say("during-read");
  await poll();
  card.open = false;
  card.fire("toggle");
  assert.equal(messageList(card).children.length, 0);
  release();
  await flush(40);
  assert.equal(messageList(card).children.length, 0, "a late read rebuilt the collapsed conversation");
  say("after-collapse");
  f.children[0].followUps = queueSummary(1);
  await poll();
  await flush(40);
  assert.equal(messageList(card).children.length, 0, "a queue change rebuilt the collapsed conversation");
  card.open = true;
  card.fire("toggle");
  assert.match(messageList(card).textContent, /after-collapse text/, "opening shows the evidence kept while closed");
});

test("a queue that drains while the card is read moves the message row and the banner together", async () => {
  const at = new Date(Date.UTC(2026, 0, 1, 0, 1)).toISOString();
  const f = fixture({ childCount: 1, messageCount: 1, detailData: (detail) => ({ ...detail, activity: [],
    followUps: { ...queueSummary(1), items: [{ messageId: detail.messages[0].messageId, state: "queued",
      delivery: "queued", queuedAt: at, text: "please continue", textComplete: true }] } }) });
  f.children[0].followUps = queueSummary(1);
  await flush();
  const read = f.bridge.read.bind(f.bridge), releases = [];
  f.bridge.read = async (params) => {
    if (params.historyView === undefined) await new Promise((resolve) => releases.push(resolve));
    return read(params);
  };
  const card = await openActivityCard(f);
  assert.equal(releases.length, 1);
  f.children[0].followUps = { ...queueSummary(0), state: "sent", recent: 1 };
  for (let tick = 0; tick < 4; tick++) { f.advanceClock(3000); f.fireTimer(); await flush(); }
  releases.shift()();
  await flush(40);
  // Any catch-up read is still held, so this is what the first read drew.
  const delivery = find(card, (node) => node.hasAttribute("data-acp-message-delivery"));
  assert.match(card.textContent, /Left the send queue; checking delivery/);
  assert.doesNotMatch(delivery.textContent, /^Queued/);
  releases.splice(0).forEach((release) => release());
});

for (const [name, row, expected] of [
  ["a message that left the queue unsent", { state: "interrupted-not-dispatched", delivery: "not-dispatched" }, /not sent to child task: child-follow/],
  ["a message removed before dispatch", { state: "failed", delivery: "not-dispatched" }, /not sent to child task: child-follow/],
  ["an interrupted message of unknown delivery", { state: "interrupted-uncertain", delivery: "uncertain" }, /delivery uncertain for child task: child-follow/],
  ["a steered message", { state: "delivered", delivery: "delivered" }, /provider receipt unconfirmed/],
  ["a message still waiting", { state: "queued", delivery: "queued" }, /Follow-up queued to child task/],
]) test("the send dialog reads the queue row without a call stage for " + name, async () => {
  let detail, followUps;
  const f = followUpFixture({
    details: { "child-follow": (detail = { ...followUpDetail, activity: [] }) },
    sendGrantedFollowUp: async () => {
      detail.activity = [{ messageId: "queued-m1", actor: "user", method: "session/prompt", stage: "recorded",
        at: "2026-01-01T10:00:05Z" }];
      followUps = { schema: 1, queueLength: 0, recent: [{ messageId: "queued-m1", ...row }] };
      return { childId: "child-follow", messageId: "queued-m1", queued: true, delivery: "queued" };
    },
  });
  // The host returns the queue beside the child, not inside it.
  const read = f.bridge.read.bind(f.bridge);
  f.bridge.read = async (params) => ({ ...await read(params), followUps });
  await openBoundPanelWithMessage(f, "please continue");
  panelSubmit(f).fire("click");
  await flush(60);
  assert.match(f.body.textContent, expected);
});

test("unanswered card reads never keep other cards from refreshing, even after they are asked for again", async (t) => {
  const leases = [], real = globalThis.setTimeout;
  globalThis.setTimeout = (run, ms, ...rest) => ms === 30000 ? (leases.push(run), { unref() {} }) : real(run, ms, ...rest);
  t.after(() => { globalThis.setTimeout = real; });
  const f = fixture({ childCount: 8, messageCount: 1 });
  await flush();
  const cards = sessionCards(f.mount);
  for (const card of cards) { card.open = true; card.fire("toggle"); await flush(40); }
  const read = f.bridge.read.bind(f.bridge), started = [];
  f.bridge.read = async (params) => {
    if (params.historyView !== undefined) return read(params);
    started.push(params.childId);
    return started.length <= 4 ? new Promise(() => {}) : read(params);
  };
  let length = 0;
  const change = async () => {
    length += 1;
    f.children.forEach((child) => { child.followUps = queueSummary(length); });
    for (let tick = 0; tick < 4; tick++) { f.advanceClock(3000); f.fireTimer(); await flush(20); }
  };
  await change();
  assert.equal(started.length, 4, "four unanswered reads fill the slots");
  const hung = new Set(started);
  leases.splice(0).forEach((run) => run());
  await flush(60);
  assert.equal(new Set(started).size, 8, "expired slots let the other cards read");
  started.length = 4;
  await change();
  await flush(60);
  assert.deepEqual(new Set(started.slice(4).filter((id) => !hung.has(id))).size, 4,
    "the unanswered cards do not take the slots a second time");
});

test("a card that changes during its read gives its slot back before reading again", async () => {
  const f = fixture({ childCount: 6, messageCount: 1 });
  await flush();
  const cards = sessionCards(f.mount);
  for (const card of cards) { card.open = true; card.fire("toggle"); await flush(40); }
  const read = f.bridge.read.bind(f.bridge), started = [], releases = [];
  f.bridge.read = async (params) => {
    if (params.historyView !== undefined) return read(params);
    started.push(params.childId);
    await new Promise((resolve) => releases.push(resolve));
    return read(params);
  };
  const change = async (length) => {
    f.children.forEach((child) => { child.followUps = queueSummary(length); child.totalMessages += 1; });
    for (let tick = 0; tick < 4; tick++) { f.advanceClock(3000); f.fireTimer(); await flush(20); }
  };
  await change(1);
  assert.equal(started.length, 4);
  // The same four cards change again while they are being read.
  await change(2);
  releases.splice(0).forEach((release) => release());
  await flush(60);
  assert.equal(new Set(started).size, 6, "the waiting cards are read before any card is read twice");
  for (let turn = 0; turn < 40 && releases.length; turn++) { releases.shift()(); await flush(10); }
});

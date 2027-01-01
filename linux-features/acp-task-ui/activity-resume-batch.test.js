"use strict";

// Focused regressions for resume batch scheduling in the ACP activity panel:
// exact reads and resumes share one journal, so a batch keeps a small number
// outstanding; a failed exact read leaves its session unchecked and recheckable
// instead of silently excluded; and dispatch stops when a batch or its
// selection changes while sessions are still waiting for a slot.
//
// It also pins the explicit-only verification boundary: opening the section,
// regrouping, changing turns and quiet polling read, verify and send nothing;
// valid candidates can be selected before any check, and Check eligibility
// verifies either the selected rows or all in-scope rows before Resume runs.
//
// The DOM stub, child record and fixture below are copied verbatim from
// activity-panel.test.js so this suite does not edit that file while the
// activity UI is being changed in parallel. Consolidate the two harnesses once
// those changes have landed.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTaskInlineFactory } = require("./patch.js");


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
    Element.created = (Element.created || []);
    Element.created.push(this);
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
  querySelector(tag) { return find(this, (n) => n.tagName === tag); }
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
  Element.created = [];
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
    createElement: (tag) => new Element(tag),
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
  for (let index = 1; index <= childCount; index++) {
    const record = childRecord(index, childTurn(index));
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
    agents: [agent], eligibleAgents: [agent], acpEnabled: true,
    hasSend: true, hasList: true, hasRead: true, hasCancel: true,
    async list() { bridge.lists++; return { children: children.map((item) => ({ ...item })), storedOnly: false }; },
    ...(typeof options.turnHistory === "function" ? { turnHistory: options.turnHistory } : {}),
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
    async cancel(payload) { return options.cancel ? options.cancel(payload) : { ok: true }; },
    ...(typeof options.sendGrantedFollowUp === "function" ? {
      async sendGrantedFollowUp(payload) {
        bridge.followUps.push(payload);
        return options.sendGrantedFollowUp(payload);
      },
    } : {}),
  };
  let timer = () => {};
  const context = {
    document, __codexLinuxAcpTaskUiBridge: bridge,
    __codexLinuxAcpTurnPicker: { getSelection: () => null, getProjectRoot: () => null,
      openHomePicker: () => false, getSelectedAgentKinds: () => ["claude"] },
    setTimeout, clearTimeout, setInterval: callback => { timer = callback; return 0; }, clearInterval: () => {},
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    MutationObserver: class { observe() {} disconnect() {} },
  };
  const factory = vm.runInNewContext("(" + acpTaskInlineFactory.toString() + ")()", context);
  currentDocument = document;
  const mount = new Element("div");
  body.appendChild(mount);
  const props = factory.Entry({
    jsx: (_, p) => p,
    conversationId: TASK,
    entries: turnIds.map((turnId) => ({ turn: { turnId, status: options.turnStatus ?? "completed" } })),
  });
  assert.ok(props && typeof props.ref === "function", "session entry binds");
  props.ref(mount);
  mountedPanels.add(() => {
    mount.remove();
    props.ref(null);
  });
  return { mount, body, bridge, children, fireTimer: () => timer(),
    recordReopened(result) {
      const summary = children.find(item => item.childId === result.childId);
      const detail = details.get(result.childId);
      const reopened = { status: result.status, activityState: result.status };
      Object.assign(summary, reopened);
      Object.assign(detail, reopened);
    },
    setAcpEnabled(enabled) {
      bridge.acpEnabled = enabled;
      document.dispatchEvent({ type: "codex-acp-inventory-change" });
    },
  };
}


const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function flush(turns = 30) { for (let i = 0; i < turns; i++) await tick(); }

test("Activity shows the automatic EMPTY_RESULT countdown and stops only the retry", async () => {
  const automaticResume = {
    kind: "empty-result-follow-up", status: "waiting", attempts: 0, maxAttempts: 2,
    nextAttemptAt: new Date(Date.now() + 30_000).toISOString(),
  };
  const cancellations = [];
  const f = fixture({
    childCount: 1,
    childData: (_, data) => ({ ...data, status: "running", activityState: "idle",
      progress: { kind: "status", status: "idle" }, automaticResume }),
    detailData: (detail) => ({ ...detail, status: "running", automaticResume }),
    cancel(payload) {
      cancellations.push(payload);
      automaticResume.status = "cancelled";
      return { ok: true, status: "running", automaticResumeStopped: true, cancelled: false };
    },
  });
  await flush();
  const session = find(f.mount, (node) => node.getAttribute("data-acp-session-card") !== null);
  assert.ok(session);
  session.open = true;
  session.fire("toggle");
  await flush();
  const countdown = find(session, (node) => node.getAttribute("data-acp-auto-resume-status") !== null);
  assert.ok(countdown && !countdown.hidden);
  assert.match(countdown.textContent, /Automatic follow-up 1 of 2 in \d+s/);
  const listCount = f.bridge.lists;
  f.fireTimer();
  await flush();
  assert.ok(f.bridge.lists > listCount, "a pending retry keeps the countdown on the fast poll cadence");
  const stop = find(session, (node) => node.textContent === "Stop automatic follow-up");
  assert.ok(stop && !stop.disabled);
  stop.fire("click");
  await flush();
  assert.equal(cancellations.length, 1);
  assert.equal(cancellations[0].stopAutomaticFollowUp, true);
  assert.match(countdown.textContent, /Session stays open/);
});

// Idle sessions use every fourth timer tick for their live list refresh.
async function pollActivity(f) {
  for (let step = 0; step < 4; step += 1) {
    f.fireTimer();
    await flush(1);
  }
  await flush();
}

const RESUMABLE = {
  childData: (_, record) => ({ ...record, targetMode: "read-only", status: "failed", modelId: "minimax-code", effortId: "high" }),
  detailData: (detail) => ({ ...detail, targetMode: "read-only", status: "failed", binding: { sessionId: detail.childId } }),
};
const childIds = (count) => Array.from({ length: count }, (_, index) => "child-" + String(index + 1).padStart(2, "0"));
const reopened = (childId) => ({ childId, resumed: true, status: "running" });
async function openResumeSection(f) {
  const section = find(f.mount, (node) => node.tagName === "details" && node.getAttribute("data-acp-resume-details") !== null);
  assert.ok(section, "the resume section renders");
  section.open = true;
  section.fire("toggle");
  await flush(40);
}
const checkButton = (f) => find(f.mount, (node) => node.tagName === "button" && node.getAttribute("data-acp-resume-check") !== null);
const batchButton = (f, pattern) => find(f.mount, (node) => node.tagName === "button" && pattern.test(node.textContent));
const resumeStatus = (f) => find(f.mount, (node) => node.getAttribute("data-acp-resume-status") !== null).textContent;
function resumeRowReason(f, childId) {
  const row = find(f.mount, (node) => node.getAttribute("data-acp-resume-row") === childId);
  assert.ok(row, "the resume row renders for " + childId);
  return find(row, (node) => node.getAttribute("data-acp-resume-reason") !== null).textContent;
}
async function selectSessions(f, ids) {
  for (const id of ids) {
    const input = find(f.mount, (node) => node.getAttribute("data-acp-resume-focus") === "select:" + id);
    assert.ok(input, "the resume row offers a selection for " + id);
    input.checked = true;
    input.fire("change");
  }
  await flush(5);
}
// Holds each send until the test answers it, so the test decides how many are
// outstanding at any moment.
function holdSends(f) {
  const started = [];
  const pending = [];
  f.bridge.send = (payload) => new Promise((resolve) => {
    started.push(payload.resumeChildId);
    pending.push({ id: payload.resumeChildId, finish: resolve });
  });
  return {
    started,
    inFlight: () => pending.length,
    answer(childId, result) {
      const index = pending.findIndex((entry) => entry.id === childId);
      assert.ok(index >= 0, childId + " must be in flight before it can be answered");
      if (result?.childId === childId && result.resumed === true) f.recordReopened(result);
      pending.splice(index, 1)[0].finish(result);
    },
  };
}

test("Resume selected keeps three resumes outstanding and starts the rest as slots free", async () => {
  const f = fixture({ childCount: 5, ...RESUMABLE });
  const sends = holdSends(f);
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  await selectSessions(f, childIds(5));
  batchButton(f, /^Resume selected/).fire("click");
  await flush(10);
  assert.equal(sends.started.length, 3, "only three resumes are outstanding while the rest wait");
  sends.answer("child-01", reopened("child-01"));
  await flush(10);
  assert.equal(sends.started.length, 4, "a finished resume frees one slot for the next session");
  assert.ok(sends.started.includes("child-04"));
  sends.answer("child-02", { error: "CAPABILITY_DENIED" });
  await flush(10);
  assert.ok(sends.started.includes("child-05"), "a refused resume frees its slot too");
  for (const childId of ["child-03", "child-04", "child-05"]) sends.answer(childId, reopened(childId));
  await flush(20);
  assert.equal(sends.inFlight(), 0);
  assert.equal(sends.started.length, 5, "every selected session is resumed exactly once");
  assert.match(resumeRowReason(f, "child-01"), /Session reopened/, "a resumed session keeps its own success");
  assert.equal(rowSeverity(f, "child-01"), "success");
  assert.match(resumeRowReason(f, "child-02"), /Resume failed/, "a refused session keeps its own failure");
});

test("Check eligibility reads at most three sessions at a time and completes once every session is read", async () => {
  const f = fixture({ childCount: 5, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const original = f.bridge.read.bind(f.bridge);
  const waiting = [];
  let inFlight = 0, peak = 0;
  f.bridge.read = (params) => new Promise((resolve) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    waiting.push(() => { inFlight -= 1; resolve(original(params)); });
  });
  checkButton(f).fire("click");
  await flush(10);
  assert.equal(inFlight, 3, "three exact reads are outstanding while the rest wait for a slot");
  for (let step = 0; waiting.length > 0 && step < 20; step += 1) {
    waiting.shift()();
    await flush(5);
  }
  await flush(40);
  assert.equal(waiting.length, 0, "every session is read");
  assert.equal(peak, 3, "the bound is reached and never exceeded");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, false, "a complete check enables batch resume");
});

test("Check eligibility waits for its own exact read when a queued timing refresh is skipped", async () => {
  const f = fixture({ childCount: 1, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const original = f.bridge.read.bind(f.bridge);
  const requests = [];
  let releaseForeground, releaseExact;
  const foreground = new Promise(resolve => { releaseForeground = resolve; });
  const exact = new Promise(resolve => { releaseExact = resolve; });
  f.bridge.read = async params => {
    requests.push(params);
    await (requests.length === 1 ? foreground : exact);
    return original(params);
  };
  try {
    find(resumeRow(f, "child-01"), n => n.getAttribute("data-acp-resume-view") !== null).fire("click");
    await flush(5);
    const card = find(f.mount, n => n.getAttribute("data-acp-session-card") === "child-01");
    assert.equal(card.open, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].historyView, undefined);

    find(f.mount, n => n.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
    await flush(5);
    checkButton(f).fire("click");
    await flush(5);
    card.open = false;
    card.fire("toggle");
    assert.equal(card.isConnected, true, "closing the card keeps the listed child attached");

    releaseForeground();
    await flush(10);
    assert.equal(requests[1].historyView, undefined);
    assert.equal(rowInput(f, "child-01").disabled, true, "the earlier response cannot authorize Resume");
    assert.equal(batchButton(f, /^Resume all\b/).disabled, true);

    releaseExact();
    await flush(20);
    assert.equal(rowInput(f, "child-01").disabled, false, "the check becomes eligible after its own read");
    assert.equal(f.bridge.sends.length, 0);
  } finally { releaseForeground(); releaseExact(); }
});

test("a superseded exact read with changed status cannot refresh the list after STORE_BUSY", async () => {
  const f = fixture({ childCount: 1, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const original = f.bridge.read.bind(f.bridge);
  let release, started = 0, busyLists = 0;
  const gate = new Promise(resolve => { release = resolve; });
  f.bridge.read = async params => {
    started++;
    await gate;
    const response = await original(params);
    return { ...response, child: { ...response.child, status: "running" } };
  };
  try {
    checkButton(f).fire("click");
    await flush(5);
    assert.equal(started, 1);
    f.bridge.list = async () => {
      busyLists++;
      return { error: "Journal queue is full", code: "STORE_BUSY" };
    };
    find(f.mount, n => n.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
    await flush(10);
    assert.equal(busyLists, 1, "the activity refresh reports busy while the exact read is pending");

    release();
    await flush(20);
    assert.equal(busyLists, 1, "the late changed status cannot trigger a live list");
    assert.equal(rowInput(f, "child-01").disabled, true);
    // Resume all verifies each row exactly before it sends, so the changed
    // status the late read reported keeps the row from being dispatched.
    batchButton(f, /^Resume all\b/).fire("click");
    await flush(40);
    assert.equal(f.bridge.sends.length, 0);
  } finally { release(); }
});

test("a superseded Resume check skips its queued list dispatch across an ACP epoch change", async () => {
  const f = fixture({ childCount: 1, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const list = f.bridge.list.bind(f.bridge);
  const modes = [];
  f.bridge.list = async payload => {
    const storedOnly = f.bridge.acpEnabled === false;
    modes.push(storedOnly ? "stored" : "live");
    return { ...await list(payload), storedOnly };
  };

  const refresh = find(f.mount, n => n.getAttribute("aria-label") === "Refresh ACP activity");
  let disabled = refresh.disabled, changeQueued = false;
  Object.defineProperty(refresh, "disabled", {
    configurable: true,
    get: () => disabled,
    set(value) {
      disabled = value;
      // load() sets this before queuing its host.list microtask.
      if (value && !changeQueued) {
        changeQueued = true;
        queueMicrotask(() => f.setAcpEnabled(false));
      }
    },
  });

  checkButton(f).fire("click");
  await flush(20);
  assert.equal(changeQueued, true, "the check reached the deferred list dispatch");
  assert.deepEqual(modes, ["stored"], "only the mode change's own refresh reaches the host");
  assert.equal(rowInput(f, "child-01").disabled, true);
  assert.equal(batchButton(f, /^Resume all\b/).disabled, true);
  assert.equal(f.bridge.sends.length, 0);
});

test("a busy shared journal leaves a failed exact read unchecked, blocks batch resume, and a recheck clears it", async () => {
  const f = fixture({ childCount: 4, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const original = f.bridge.read.bind(f.bridge);
  let journalBusy = true;
  f.bridge.read = async (params) => {
    if (journalBusy && (params.childId === "child-02" || params.childId === "child-03")) {
      throw Object.assign(new Error("Journal queue is full"), { code: "STORE_BUSY" });
    }
    return original(params);
  };
  checkButton(f).fire("click");
  await flush(40);
  assert.match(resumeStatus(f), /2 sessions could not be checked/, "the summary names the unchecked sessions");
  assert.match(resumeRowReason(f, "child-02"), /Journal queue is full/, "the unchecked session keeps its own failure");
  // Resume all offers only the rows whose exact read completed; the two
  // unchecked rows cannot be selected and stay out of its count.
  assert.match(batchButton(f, /^Resume all\b/).textContent, /^Resume all \(2\)$/, "an incomplete check leaves the unchecked sessions out of batch resume");
  assert.equal(rowInput(f, "child-02").disabled, true, "an unchecked session cannot be selected");
  assert.equal(rowInput(f, "child-03").disabled, true, "an unchecked session cannot be selected");
  assert.equal(batchButton(f, /^Resume selected/).disabled, true, "an incomplete check blocks selected resume");
  assert.equal(checkButton(f).disabled, false, "the check stays available for a recheck");
  journalBusy = false;
  checkButton(f).fire("click");
  await flush(40);
  assert.doesNotMatch(resumeStatus(f), /could not be checked/, "a recheck that reads every session clears the summary");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, false, "a complete recheck enables batch resume");
});

test("Resume all never dispatches a session whose exact read failed on a busy journal", async () => {
  const f = fixture({ childCount: 4, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const original = f.bridge.read.bind(f.bridge);
  f.bridge.read = async (params) => {
    if (params.childId === "child-02" || params.childId === "child-03") {
      throw Object.assign(new Error("Journal queue is full"), { code: "STORE_BUSY" });
    }
    return original(params);
  };
  checkButton(f).fire("click");
  await flush(40);
  batchButton(f, /^Resume all\b/).fire("click");
  await flush(40);
  assert.deepEqual(f.bridge.sends.map((payload) => payload.resumeChildId).sort(), ["child-01", "child-04"],
    "only the sessions whose exact read completed are dispatched");
  assert.match(resumeRowReason(f, "child-02"), /Journal queue is full/, "the unchecked session keeps its own failure");
});

test("a batch stops dispatching when a selected session leaves the candidate list", async () => {
  const f = fixture({ childCount: 5, ...RESUMABLE });
  const sends = holdSends(f);
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  await selectSessions(f, childIds(5));
  batchButton(f, /^Resume selected/).fire("click");
  await flush(10);
  assert.equal(sends.started.length, 3);
  // child-05 moves to another turn while the batch runs. The panel's interval
  // refresh reloads the list, which removes that session from the candidates.
  const moved = f.children[4];
  moved.originTurnId = "turn-moved";
  moved.turnIds = ["turn-moved"];
  await pollActivity(f);
  sends.answer("child-01", reopened("child-01"));
  await flush(10);
  sends.answer("child-02", reopened("child-02"));
  sends.answer("child-03", reopened("child-03"));
  await flush(20);
  assert.equal(sends.inFlight(), 0);
  assert.deepEqual(sends.started.slice().sort(), ["child-01", "child-02", "child-03"],
    "no session starts after the selection changed");
  assert.match(resumeStatus(f), /The selection changed/, "the operator is told the remaining sessions were not resumed");
  assert.equal(batchButton(f, /^Resume selected/).disabled, true, "a changed selection must be checked again");
});

// Verification is explicit for the Check actions. Opening the section,
// regrouping, changing the turn and quiet polling must not read exact state, ask
// host readiness or send. Valid candidate rows can be selected before any check,
// and Check eligibility reads exact session state without sending. Resume all and
// Resume selected are the one-click path: they read each exact session first and
// send only to the sessions that verify.
const panelStyle = (mount) => (find(mount, (n) => n.tagName === "style") || { textContent: "" }).textContent;
const exactReads = (reads) => reads.filter((params) => params.historyView === undefined);
const resumeRow = (f, childId) => find(f.mount, (node) => node.getAttribute("data-acp-resume-row") === childId);
const rowInput = (f, childId) => find(f.mount, (node) => node.getAttribute("data-acp-resume-focus") === "select:" + childId);
const rowSeverity = (f, childId) => find(resumeRow(f, childId), (node) => node.getAttribute("data-acp-resume-reason") !== null)
  .getAttribute("data-acp-resume-severity");
const statusSeverity = (f) => find(f.mount, (node) => node.getAttribute("data-acp-resume-status") !== null)
  .getAttribute("data-acp-resume-severity");
const scopeInput = (f, label) => find(f.mount, (node) => node.tagName === "input" && node.getAttribute("aria-label") === label);
function recordReads(f) {
  const reads = [];
  const original = f.bridge.read.bind(f.bridge);
  f.bridge.read = async (params) => { reads.push(params); return original(params); };
  return reads;
}
function recordReadiness(f) {
  const calls = [];
  f.bridge.inspectWorkflowReadiness = async (payload) => {
    calls.push(payload);
    return { level: "HIGH", workflow: payload.workflow, reasons: ["Ready for this test"] };
  };
  return calls;
}

test("opening the section, regrouping, changing turns and quiet polling read, verify and send nothing", async () => {
  const f = fixture({ childCount: 3, turnIds: ["turn-previous", TURN],
    childTurn: (index) => (index <= 2 ? TURN : "turn-previous"), ...RESUMABLE });
  const reads = recordReads(f);
  const readiness = recordReadiness(f);
  await flush();
  const baseline = { exact: exactReads(reads).length, readiness: readiness.length, sends: f.bridge.sends.length };
  const measure = () => ({ exact: exactReads(reads).length, readiness: readiness.length, sends: f.bridge.sends.length });

  await openResumeSection(f);
  assert.deepEqual(measure(), baseline, "opening the section reads no exact state, asks no readiness and sends nothing");

  const groupRole = scopeInput(f, "Group resume sessions by role");
  assert.ok(groupRole, "the role grouping control renders");
  groupRole.checked = true;
  groupRole.fire("change");
  await flush(20);
  assert.deepEqual(measure(), baseline, "regrouping verifies nothing");

  const recentTurn = scopeInput(f, "Resume sessions from the most recent earlier turn with ACP activity");
  assert.ok(recentTurn, "the most-recent-turn scope control renders");
  recentTurn.checked = true;
  recentTurn.fire("change");
  await flush(20);
  assert.deepEqual(measure(), baseline, "changing the turn verifies nothing");

  f.bridge.agents[0].runtimeRevision = "c".repeat(64);
  const lists = f.bridge.lists;
  await pollActivity(f);
  assert.ok(f.bridge.lists > lists, "the ordinary poll still refreshes the activity list");
  assert.deepEqual(measure(), baseline, "a quiet poll verifies nothing");
});

test("a checkout reservation explains why an idle writable session blocks another resume", async () => {
  const [childId] = childIds(1);
  const f = fixture({
    childCount: 1,
    ...RESUMABLE,
    sendResult: {
      ok: false,
      code: "resume_checkout_unavailable",
      delivery: "not-dispatched",
      error: "the current checkout has an active writer",
    },
  });
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  await selectSessions(f, [childId]);
  batchButton(f, /^Resume selected/).fire("click");
  await flush(40);

  assert.match(resumeRowReason(f, childId), /holds this checkout, even while idle/);
  assert.match(resumeRowReason(f, childId), /Keep it open/);
  assert.equal(f.bridge.sends.length, 1);
});

test("Check eligibility is the only trigger: valid rows are selectable pre-check, Resume waits for verification, and reads stay exact", async () => {
  const f = fixture({ childCount: 3, ...RESUMABLE });
  const reads = recordReads(f);
  const readiness = recordReadiness(f);
  await flush();
  await openResumeSection(f);
  const readsBefore = reads.length, readinessBefore = readiness.length;
  assert.equal(rowInput(f, "child-01").disabled, false, "a valid closed session is selectable before any check");
  assert.equal(batchButton(f, /^Resume selected/).disabled, true, "Resume selected stays held until verified");
  assert.match(batchButton(f, /^Resume all\b/).textContent, /^Resume all \(3\)$/, "Resume all offers the valid rows before a check and verifies them when pressed");
  assert.equal(readiness.length, readinessBefore, "offering Resume all asks no host readiness");
  assert.equal(reads.length, readsBefore, "offering Resume all reads nothing");
  checkButton(f).fire("click");
  await flush(40);
  const checkReads = reads.slice(readsBefore);
  assert.deepEqual(checkReads.map((params) => params.childId).sort(), childIds(3), "each session is read once");
  assert.equal(exactReads(checkReads).length, 3, "the check reads without timing history");
  assert.equal(readiness.length, readinessBefore, "the check does not ask host readiness");
  assert.equal(f.bridge.sends.length, 0, "the check sends nothing");
  assert.match(resumeStatus(f), /^3 eligible/, "a complete check reports the eligible sessions");
  assert.equal(statusSeverity(f), "info", "a complete check is informational");
  for (const childId of childIds(3)) {
    assert.equal(rowInput(f, childId).disabled, false, childId + " stays selectable after its check");
  }
  assert.equal(rowSeverity(f, "child-01"), "success", "a fresh eligible check may be green");
});

test("Resume all reads each session exactly before it sends, without a prior Check eligibility", async () => {
  const f = fixture({ childCount: 3, ...RESUMABLE });
  const timeline = [];
  const read = f.bridge.read.bind(f.bridge);
  f.bridge.read = async (params) => {
    if (params.historyView === undefined) timeline.push("read:" + params.childId);
    return read(params);
  };
  const send = f.bridge.send.bind(f.bridge);
  f.bridge.send = async (payload) => { timeline.push("send:" + payload.resumeChildId); return send(payload); };
  await flush();
  await openResumeSection(f);
  assert.deepEqual(timeline, [], "opening the section reads and sends nothing");
  batchButton(f, /^Resume all\b/).fire("click");
  await flush(40);
  for (const childId of childIds(3)) {
    assert.ok(timeline.indexOf("read:" + childId) >= 0, childId + " is read exactly");
    assert.ok(timeline.indexOf("read:" + childId) < timeline.indexOf("send:" + childId),
      childId + " is verified before it is sent");
  }
  assert.equal(timeline.filter((entry) => entry.startsWith("send:")).length, 3, "each verified session is resumed once");
});

test("a stale session is selectable for recheck, is not counted eligible, and is re-verified before Resume all sends it", async () => {
  const f = fixture({ childCount: 3, ...RESUMABLE });
  const sends = holdSends(f);
  const reads = recordReads(f);
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  assert.equal(rowSeverity(f, "child-02"), "success", "before the change the session is a green eligible row");
  f.children[1].totalMessages = 4;
  await pollActivity(f);
  assert.match(resumeRowReason(f, "child-02"), /Changed since it was checked/, "the changed session asks for a new check");
  assert.equal(rowSeverity(f, "child-02"), "warning", "a stale row is a warning, never a success");
  assert.equal(rowInput(f, "child-02").disabled, false, "a stale row can be selected for an individual check");
  assert.match(resumeStatus(f), /^2 eligible/, "only fresh rows count as eligible");
  assert.equal(statusSeverity(f), "warning", "a stale check is shown as a warning");
  // Resume all re-verifies a changed row exactly instead of trusting the old
  // check, so the stale session is read again before it can be dispatched.
  const readsBeforeResume = reads.length;
  batchButton(f, /^Resume all\b/).fire("click");
  await flush(20);
  assert.ok(reads.slice(readsBeforeResume).some((params) => params.childId === "child-02" && params.historyView === undefined),
    "the changed session is read exactly again before Resume all dispatches it");
  assert.deepEqual(sends.started.slice().sort(), ["child-01", "child-02", "child-03"], "every session that verifies is dispatched");
});

test("a failed exact read is never green: its row cannot be selected and the status names it", async () => {
  const f = fixture({ childCount: 3, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const original = f.bridge.read.bind(f.bridge);
  f.bridge.read = async (params) => {
    if (params.childId === "child-02") throw Object.assign(new Error("Journal queue is full"), { code: "STORE_BUSY" });
    return original(params);
  };
  checkButton(f).fire("click");
  await flush(40);
  assert.match(resumeRowReason(f, "child-02"), /Journal queue is full/, "the failed session keeps its own failure");
  assert.notEqual(rowSeverity(f, "child-02"), "success", "a failed read is never green");
  assert.equal(rowInput(f, "child-02").disabled, true, "a failed read cannot be selected");
  assert.match(resumeStatus(f), /1 session could not be checked/, "the status names the unchecked session");
  assert.equal(statusSeverity(f), "warning", "an unchecked session is a warning");
  assert.equal(rowSeverity(f, "child-01"), "success", "a session that was read stays green");
});

test("Group by integrates inside the controls card before the actions row, with status below actions and bordered by severity", async () => {
  const f = fixture({ childCount: 2, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const panel = find(f.mount, (node) => node.getAttribute("data-acp-resume-panel") !== null);
  assert.ok(panel, "the resume panel renders");
  const kinds = [["data-acp-resume-explanation", "explanation"], ["data-acp-resume-controls", "controls"],
    ["data-acp-resume-status", "status"], ["data-acp-resume-groups", "groups"], ["data-acp-native-sessions", "native"]];
  const kindOf = (node) => (kinds.find(([attr]) => node.getAttribute(attr) !== null) || [null, "other"])[1];
  assert.deepEqual(panel.children.filter((node) => typeof node.getAttribute === "function").map(kindOf),
    ["explanation", "controls", "status", "groups", "native"], "status follows controls without sitting between actions and Group by");
  const controls = find(f.mount, (node) => node.getAttribute("data-acp-resume-controls") !== null);
  const controlKinds = [["data-acp-resume-scope", "scope"], ["data-acp-resume-activity", "activity"],
    ["data-acp-resume-filters", "filters"], ["data-acp-resume-group-by", "group-by"],
    ["data-acp-resume-actions", "actions"]];
  const controlKindOf = (node) => (controlKinds.find(([attr]) => node.getAttribute(attr) !== null) || [null, "other"])[1];
  assert.deepEqual(controls.children.filter((node) => typeof node.getAttribute === "function").map(controlKindOf),
    ["scope", "activity", "filters", "group-by", "actions"], "Group by sits inside controls before the action buttons");
  const filters = resumeControl(f, "filters");
  assert.deepEqual(filters.children.map((row) => row.children[0].textContent), ["Roles", "Agents", "Sort"]);
  assert.ok(filters.children.every((row) => row.getAttribute("data-acp-filter-group") !== null),
    "Resume uses the same full-width rows as Session filters");
  assert.equal(filters.children[2].children[1].getAttribute("data-acp-toolbar-row"), "sort");
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-resume-status\]\{[^}]*border:1px solid/, "the status is bordered");
  for (const severity of ["info", "warning", "error"]) {
    assert.match(css, new RegExp("\\[data-acp-resume-status\\]\\[data-acp-resume-severity=" + severity + "\\]\\{border-color:"),
      severity + " has its own status border colour");
  }
  assert.equal(statusSeverity(f), "info", "before a check the status is informational");
});

test("a Resume-only card stays inert after Expand all until View activity attaches it", async () => {
  const f = fixture({ childCount: 12, ...RESUMABLE });
  const reads = recordReads(f);
  const readiness = recordReadiness(f);
  await flush();
  const expandAll = find(f.mount, (n) => n.tagName === "button" && n.textContent === "Expand all");
  expandAll.fire("click");
  await openResumeSection(f);
  const card = Element.created.filter((n) => n.tagName === "details" && n.getAttribute("data-acp-session-card") === "child-11").at(-1);
  assert.ok(card, "the Resume-only child has a card object");
  assert.equal(card.isConnected, false, "the candidate card is not attached to the Activity tree");
  const baseline = { reads: reads.length, readiness: readiness.length };
  card.open = true; card.fire("toggle");
  await flush(20);
  assert.equal(reads.length, baseline.reads, "the disconnected card does not issue an exact read");
  assert.equal(readiness.length, baseline.readiness, "the disconnected card does not request readiness");
  const view = find(resumeRow(f, "child-11"), (n) => n.getAttribute("data-acp-resume-view") !== null);
  view.fire("click");
  await flush(40);
  assert.equal(card.isConnected, true, "View activity attaches the card");
  assert.ok(reads.length > baseline.reads, "View activity reads the child");
  assert.ok(readiness.length > baseline.readiness, "View activity requests card readiness");
});

test("a failed list refresh invalidates eligibility and stops the next batch slot", async () => {
  const f = fixture({ childCount: 5, ...RESUMABLE });
  const sends = holdSends(f);
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  await selectSessions(f, childIds(5));
  batchButton(f, /^Resume selected/).fire("click");
  await flush(10);
  assert.equal(sends.started.length, 3);
  const list = f.bridge.list.bind(f.bridge);
  f.bridge.list = async () => { throw Object.assign(new Error("journal unavailable"), { code: "STORE_BUSY" }); };
  await pollActivity(f);
  assert.equal(rowInput(f, "child-04").disabled, true, "a failed list refresh disables eligibility");
  assert.equal(statusSeverity(f), "warning", "a stale saved snapshot is shown as stale, not as a failed check");
  sends.answer("child-01", reopened("child-01"));
  sends.answer("child-02", reopened("child-02"));
  sends.answer("child-03", reopened("child-03"));
  await flush(20);
  assert.deepEqual(sends.started.slice().sort(), ["child-01", "child-02", "child-03"], "no later batch slot starts after the list becomes stale");
  assert.match(resumeStatus(f), /could not be refreshed.*not resumed/i);
  f.bridge.list = list;
  // An explicit refresh is available immediately. Idle polling is backed off.
  find(f.mount, node => node.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
  await flush(40);
  assert.equal(rowInput(f, "child-01").disabled, true, "a successful refresh does not resurrect the invalidated check");
});

test("a scope change between the lane check and the deferred send prevents the send", async () => {
  const f = fixture({ childCount: 5, ...RESUMABLE });
  const sends = holdSends(f);
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  await selectSessions(f, childIds(5));
  const currentScope = scopeInput(f, "Resume sessions from the current turn");
  assert.ok(currentScope, "the current-turn scope control renders");
  // The batch lanes queue worker microtasks synchronously on click, and each
  // resume queues its host send one microtask later. Queue the scope change
  // so it lands after the workers checked eligibility but before any queued
  // send runs. The scope change bumps the generation synchronously, so
  // only a recheck immediately before host.send can prevent the dispatch.
  batchButton(f, /^Resume selected/).fire("click");
  Promise.resolve().then(() => {
    currentScope.checked = true;
    currentScope.fire("change");
  });
  await flush(40);
  assert.equal(sends.started.length, 0, "no session sends after the scope moved in the deferred window");
  assert.equal(sends.inFlight(), 0, "no held send remains outstanding");
  // The batch verifies each session exactly before its lane starts, so the
  // scope change can land during that check or in the later deferred window.
  // Either way the batch stops: a slot that was already queued reports that the
  // session is no longer eligible, and an earlier stop leaves the row unchecked
  // in the new scope.
  assert.match(resumeRowReason(f, "child-01"), /no longer eligible|Not checked yet/, "an aborted batch never leaves the session looking verified");
  assert.doesNotMatch(resumeStatus(f), /The selection changed/, "a superseded batch does not write its error into the newer turn");
});

test("an unchecked running row is never green, and a first unavailable snapshot is an error", async () => {
  const f = fixture({ childCount: 1 });
  await flush();
  await openResumeSection(f);
  assert.equal(rowSeverity(f, "child-01"), "info", "a running row without evidence is informational, not a success");
  assert.equal(statusSeverity(f), "info", "the status severity tracks the current state");

  const unavailable = fixture({ childCount: 1, bridgeOverride: {} });
  unavailable.bridge.list = async () => { throw Object.assign(new Error("journal unavailable"), { code: "STORE_BUSY" }); };
  await flush(40);
  await openResumeSection(unavailable);
  assert.equal(statusSeverity(unavailable), "error", "an unavailable first snapshot is an error");
});

test("host readiness is requested only when the owner opens a session, and a changed runtime is never shown as current", async () => {
  const f = fixture({ childCount: 2, ...RESUMABLE });
  const readiness = recordReadiness(f);
  await flush();
  const resumeAsks = () => readiness.filter((payload) => payload.workflow === "resume" && payload.childId === "child-01").length;
  const asked = resumeAsks();
  // A failed session starts hidden in the activity filters. Showing its
  // collapsed card does not count as the owner's decision to open it.
  find(f.mount, node => node.tagName === "button" && /^Show closed \/ unavailable/.test(node.textContent)).fire("click");
  await flush();
  const card = find(f.mount, (node) => node.tagName === "details" && node.getAttribute("data-acp-session-card") === "child-01");
  assert.ok(card, "the session card renders");
  const resume = find(card, (node) => node.getAttribute?.("data-acp-action-resume") != null);
  assert.ok(resume, "the resume button renders");
  assert.equal(resume.getAttribute("data-acp-readiness"), null, "no verdict is shown before the owner opens the session");
  card.open = true;
  card.fire("toggle");
  await flush(20);
  assert.equal(resumeAsks(), asked + 1, "opening the session asks the host once");
  assert.equal(resume.getAttribute("data-acp-readiness"), "HIGH");
  f.bridge.agents[0].runtimeRevision = "c".repeat(64);
  const outstanding = readiness.length;
  await pollActivity(f);
  assert.equal(readiness.length, outstanding, "a quiet poll asks the host for nothing");
  assert.equal(resume.getAttribute("data-acp-readiness"), null, "a verdict for an earlier runtime is not shown as current");
  card.open = false;
  card.fire("toggle");
  card.open = true;
  card.fire("toggle");
  await flush(20);
  assert.equal(resumeAsks(), asked + 2, "reopening asks again for the changed runtime");
  assert.equal(resume.getAttribute("data-acp-readiness"), "HIGH");
});

test("a continuation retains its dispatched head when timing advances the card", async () => {
  const firstHead = { seq: 8, hash: "first" };
  const nextHead = { seq: 9, hash: "next" };
  const f = fixture({ childCount: 1, messageCount: 1, detailData: detail => ({
    ...detail, historyHead: firstHead, historyTruncated: true, totalMessages: 4,
  }) });
  let releaseTiming, releaseContinuation;
  const timing = new Promise(resolve => { releaseTiming = resolve; });
  const continuation = new Promise(resolve => { releaseContinuation = resolve; });
  const rawRequests = [];
  const read = f.bridge.read.bind(f.bridge);
  const frame = (seq, text) => ({ seq, body: { kind: "record", messages: [{
    messageId: String(seq), actor: "agent", text,
  }] } });
  const page = (head, nextBeforeSeq, entries) => ({ history: { head, nextBeforeSeq, entries }, historyTotal: 4 });
  const rejectedText = "Outside the requested history head";
  const restartedText = "Recovered from the top of history";
  let timingRequested = false;
  f.bridge.read = params => {
    if (params.historyView === "timing") {
      timingRequested = true;
      return timing;
    }
    if (!params.includeHistory) return read(params);
    rawRequests.push(params);
    if (rawRequests.length === 1) return Promise.resolve(page(firstHead, 6, [frame(7, "First page")]));
    if (rawRequests.length === 2) return continuation;
    return Promise.resolve(page(nextHead, null, [frame(8, restartedText), frame(6, "Earlier message")]));
  };
  try {
    await flush();
    const card = find(f.mount, node => node.getAttribute("data-acp-session-card") === f.children[0].childId);
    card.open = true;
    card.fire("toggle");
    const conversation = find(card, node => node.getAttribute("data-acp-conversation") !== null);
    conversation.open = true;
    conversation.fire("toggle");
    await flush(70);
    assert.ok(timingRequested);
    find(card, node => node.getAttribute("data-acp-load-earlier") !== null).fire("click");
    await flush();
    assert.equal(rawRequests.length, 2);
    assert.equal(rawRequests[1].historyExpectSeq, firstHead.seq);
    releaseTiming(page(nextHead, null, []));
    await flush();
    releaseContinuation(page(nextHead, 3, [frame(5, rejectedText)]));
    await flush();
    assert.equal(rawRequests.length, 3);
    assert.equal(rawRequests[2].historyBeforeSeq, undefined);
    assert.equal(rawRequests[2].historyExpectSeq, undefined);
    assert.ok(card.textContent.includes(restartedText));
    assert.ok(!card.textContent.includes(rejectedText));
  } finally {
    releaseTiming(page(nextHead, null, []));
    releaseContinuation(page(nextHead, null, []));
  }
});

test("a busy list pauses raw-history continuations and restarts while leaving explicit reads available", async () => {
  const firstHead = { seq: 8, hash: "first" };
  const nextHead = { seq: 9, hash: "next" };
  const f = fixture({ childCount: 1, messageCount: 1, detailData: detail => ({
    ...detail, historyHead: firstHead, historyTruncated: true, totalMessages: 4,
  }) });
  let releaseContinuation;
  const continuation = new Promise(resolve => { releaseContinuation = resolve; });
  const read = f.bridge.read.bind(f.bridge);
  const requests = [];
  const page = (head, nextBeforeSeq, text) => ({
    history: { head, nextBeforeSeq, entries: text ? [{
      seq: 5, body: { kind: "record", messages: [{ messageId: text, actor: "agent", text }] },
    }] : [] },
    historyTotal: 4,
  });
  const lateText = "Late continuation";
  const explicitText = "Explicit stored page";
  f.bridge.read = params => {
    if (!params.includeHistory) return read(params);
    requests.push(params);
    if (requests.length === 1) return Promise.resolve(page(firstHead, 6));
    if (requests.length === 2) return continuation;
    return Promise.resolve(page(firstHead, 4, explicitText));
  };
  try {
    await flush();
    const card = find(f.mount, node => node.getAttribute("data-acp-session-card") === f.children[0].childId);
    const conversation = find(card, node => node.getAttribute("data-acp-conversation") !== null);
    const loadAll = find(card, node => node.getAttribute("data-acp-load-all") !== null);
    function openConversation() {
      card.open = true;
      card.fire("toggle");
      conversation.open = true;
      conversation.fire("toggle");
    }
    openConversation();
    await flush();
    assert.ok(!loadAll.hidden && !loadAll.disabled);
    loadAll.fire("click");
    await flush();
    assert.equal(requests.length, 2);

    let busyObserved = false;
    f.bridge.list = async () => {
      busyObserved = true;
      return { error: "Journal busy", code: "STORE_BUSY" };
    };
    find(f.mount, node => node.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
    await flush();
    assert.ok(busyObserved);
    releaseContinuation(page(nextHead, 4, lateText));
    await flush();
    assert.equal(requests.length, 2);
    assert.ok(!card.textContent.includes(lateText));
    assert.ok(!loadAll.hidden && !loadAll.disabled);

    card.open = false;
    card.fire("toggle");
    openConversation();
    await flush();
    assert.equal(requests.length, 2);
    assert.ok(!loadAll.hidden && !loadAll.disabled);
    loadAll.fire("click");
    await flush();
    assert.equal(requests.length, 3);
    assert.ok(card.textContent.includes(explicitText));
  } finally {
    releaseContinuation(page(nextHead, null));
  }
});

test("pre-check selection verifies only exact selected rows, preserves valid sibling evidence, and leaves Resume all to verify the rest", async () => {
  const f = fixture({
    childCount: 4,
    childData: (index, record) => ({
      ...record,
      targetMode: "read-only",
      status: index === 4 ? "running" : "failed",
      modelId: "minimax-code",
      effortId: "high",
    }),
    detailData: (detail) => ({
      ...detail,
      targetMode: "read-only",
      status: detail.childId === "child-04" ? "running" : "failed",
      binding: { sessionId: detail.childId },
    }),
  });
  const reads = recordReads(f);
  await flush();
  await openResumeSection(f);
  assert.equal(rowInput(f, "child-01").disabled, false, "valid closed row is selectable before check");
  assert.equal(rowInput(f, "child-04").disabled, true, "active running row cannot be pre-selected");

  // Select only child-01 before any check and click Check eligibility.
  await selectSessions(f, ["child-01"]);
  assert.equal(batchButton(f, /^Resume selected/).disabled, false, "a valid selected row can be resumed in one click; its exact check runs first");
  const readsBeforeFirst = reads.length;
  checkButton(f).fire("click");
  await flush(40);
  const firstBatchReads = exactReads(reads.slice(readsBeforeFirst)).map((r) => r.childId);
  assert.deepEqual(firstBatchReads, ["child-01"], "Check eligibility reads only the exact selected row");
  assert.equal(rowSeverity(f, "child-01"), "success");
  assert.equal(rowSeverity(f, "child-02"), "info", "unselected sibling stays unchecked and untouched");
  assert.equal(batchButton(f, /^Resume selected/).disabled, false, "verified selected row enables Resume selected");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, false, "Resume all stays available while valid in-scope siblings remain unchecked; pressing it verifies them first");

  // Deselect child-01, select only child-02, and verify child-02 without wiping child-01's valid evidence.
  rowInput(f, "child-01").checked = false;
  rowInput(f, "child-01").fire("change");
  await flush(5);
  await selectSessions(f, ["child-02"]);
  const readsBeforeSecond = reads.length;
  checkButton(f).fire("click");
  await flush(40);
  const secondBatchReads = exactReads(reads.slice(readsBeforeSecond)).map((r) => r.childId);
  assert.deepEqual(secondBatchReads, ["child-02"], "second Check eligibility reads only newly selected child-02");
  assert.equal(rowSeverity(f, "child-01"), "success", "child-01 preserves its still-valid eligibility evidence");
  assert.equal(rowSeverity(f, "child-02"), "success");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, false, "Resume all stays available while child-03 is unchecked");

  // Check child-03; once all valid candidates in scope have valid evidence, Resume all enables.
  rowInput(f, "child-02").checked = false;
  rowInput(f, "child-02").fire("change");
  await selectSessions(f, ["child-03"]);
  checkButton(f).fire("click");
  await flush(40);
  assert.equal(rowSeverity(f, "child-01"), "success");
  assert.equal(rowSeverity(f, "child-02"), "success");
  assert.equal(rowSeverity(f, "child-03"), "success");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, false, "Resume all enables once all valid rows in scope are verified");
  assert.equal(f.bridge.sends.length, 0, "checking eligibility never replays or dispatches prompts");
});

test("Resume scope exposes All retained turns, including no-turn sessions, without eager reads", async () => {
  const f = fixture({
    childCount: 8,
    turnIds: ["turn-current"],
    turnStatus: "inProgress",
    childData: (index, record) => {
      if (index === 8) {
        return {
          ...record,
          originTurnId: null,
          turnIds: [],
          lastActivity: null,
          targetMode: "read-only",
          status: "failed",
          modelId: "minimax-code",
          effortId: "high",
        };
      }
      const turnTag = index === 1 ? "turn-current" : "turn-old-" + String(index).padStart(2, "0");
      return {
        ...record,
        originTurnId: turnTag,
        turnIds: [turnTag],
        targetMode: "read-only",
        status: "failed",
        modelId: "minimax-code",
        effortId: "high",
      };
    },
    detailData: (detail) => ({ ...detail, targetMode: "read-only", status: "failed", binding: { sessionId: detail.childId } }),
  });
  const reads = recordReads(f);
  await flush();
  await openResumeSection(f);
  const readsAtOpen = exactReads(reads).length;

  const scopeLabel = find(f.mount, (n) => n.getAttribute("data-acp-resume-scope-label") !== null);
  assert.equal(scopeLabel?.textContent, "Resume scope", "first controls are labeled Resume scope");
  const explanation = find(f.mount, (n) => n.getAttribute("data-acp-resume-explanation") !== null);
  assert.match(explanation.textContent, /Resume scope.*main Sessions filters.*separate/i,
    "adjacent guidance differentiates Resume scope from Session filters");
  const actionsRow = find(f.mount, (n) => n.getAttribute("data-acp-resume-actions") !== null);
  assert.ok(actionsRow, "three resume actions live in one dedicated action row");
  assert.deepEqual(actionsRow.children.map((b) => b.textContent.replace(/\s*\(\d+\)/, "")),
    ["Check eligibility", "Resume selected", "Resume all"]);
  const css = panelStyle(f.mount);
  assert.match(css, /\[data-acp-resume-actions\]\{[^}]*display:flex[^}]*flex-wrap:wrap/, "the three action buttons share one flex row that wraps only when it is narrow");
  assert.match(css, /\[data-acp-resume-actions\]>button\{[^}]*white-space:nowrap/, "each action label stays on one line");

  const allTurns = scopeInput(f, "Resume sessions across all retained turns, including sessions without a turn");
  assert.ok(allTurns, "All retained turns scope radio renders");
  allTurns.checked = true;
  allTurns.fire("change");
  await flush();
  assert.equal(exactReads(reads).length, readsAtOpen, "switching to All retained turns never eager-loads transcripts");
  for (let i = 1; i <= 8; i++) {
    assert.ok(resumeRow(f, "child-" + String(i).padStart(2, "0")), "All retained turns includes turn and no-turn sessions");
  }

  // The older-turn picker and its paging were removed from the panel when the
  // Resume filters were simplified; All retained turns is the way to reach
  // sessions outside the current, previous and earlier ACP turn scopes.
  assert.equal(find(f.mount, (n) => n.getAttribute("data-acp-resume-older-turns") !== null), null,
    "there is no older-turn picker to page through");
  assert.equal(exactReads(reads).length, readsAtOpen, "viewing every retained session never eager-loads transcripts");

  await selectSessions(f, ["child-08"]);
  checkButton(f).fire("click");
  await flush(40);
  batchButton(f, /^Resume selected/).fire("click");
  await flush(20);
  assert.equal(f.bridge.sends.length, 1);
  assert.equal(f.bridge.sends[0].resumeChildId, "child-08");
  assert.equal(f.bridge.sends[0].message, "", "resuming a no-turn session under All retained turns never replays a prompt");
});

test("resume reason rows keep busy/stale transcript wording out of reason cells across first-load and cached STORE_BUSY", async () => {
  const f = fixture({ childCount: 3, ...RESUMABLE });
  await flush();
  await openResumeSection(f);
  const original = f.bridge.read.bind(f.bridge);
  // Populate cached detail on child-03 first so subsequent STORE_BUSY shows stale snapshot semantics,
  // while child-01 has no prior detail (first-load STORE_BUSY).
  await selectSessions(f, ["child-03"]);
  assert.equal(checkButton(f).textContent, "Check selected (1)", "check button names selected check mode");
  checkButton(f).fire("click");
  await flush(40);
  rowInput(f, "child-03").checked = false;
  rowInput(f, "child-03").fire("change");
  await flush(5);
  assert.equal(checkButton(f).textContent, "Check eligibility", "unselected mode restores Check eligibility label");

  f.bridge.read = async (params) => {
    if (params.childId === "child-01" || params.childId === "child-03") {
      return { error: "Journal queue is full", code: "STORE_BUSY" };
    }
    if (params.childId === "child-02") return { error: "Journal checksum mismatch" };
    return original(params);
  };
  checkButton(f).fire("click");
  await flush(40);

  const busyReason = resumeRowReason(f, "child-01");
  const failReason = resumeRowReason(f, "child-02");
  const cachedBusyReason = resumeRowReason(f, "child-03");
  assert.match(busyReason, /Journal queue is full/);
  assert.match(cachedBusyReason, /Journal queue is full/);
  assert.match(failReason, /Journal checksum mismatch/);
  assert.doesNotMatch(busyReason, /stored messages|previous snapshot|previous messages retained/i);
  assert.doesNotMatch(cachedBusyReason, /stored messages|previous snapshot|previous messages retained/i);
  assert.doesNotMatch(failReason, /stored messages|previous snapshot|previous messages retained/i);

  // Verify first-load vs cached readStatus directly on session cards (no false previous-snapshot claim on child-01).
  const firstCard = Element.created.filter((n) => n.tagName === "details" && n.getAttribute("data-acp-session-card") === "child-01").at(-1);
  const cachedCard = Element.created.filter((n) => n.tagName === "details" && n.getAttribute("data-acp-session-card") === "child-03").at(-1);
  const firstReadStatus = find(firstCard, (n) => n.getAttribute && n.getAttribute("data-acp-read-state") !== null);
  const cachedReadStatus = find(cachedCard, (n) => n.getAttribute && n.getAttribute("data-acp-read-state") !== null);
  assert.equal(firstReadStatus.getAttribute("data-acp-read-state"), "failed");
  assert.doesNotMatch(firstReadStatus.textContent, /previous snapshot/i, "first-load STORE_BUSY never claims a previous snapshot");
  assert.equal(cachedReadStatus.getAttribute("data-acp-read-state"), "stale");
  assert.match(cachedReadStatus.textContent, /previous snapshot/, "cached STORE_BUSY retains previous snapshot wording");
});

test("multi-page turnHistory indexes retained older turns without loading transcripts or leaking raw turn IDs", async () => {
  const historyPayloads = [];
  const f = fixture({
    childCount: 3,
    ...RESUMABLE,
    turnIds: ["turn-current"],
    childData: (index, record) => {
      if (index === 1) return { ...record, originTurnId: "turn-page-1", turnIds: ["turn-page-1"], status: "failed" };
      if (index === 2) return { ...record, originTurnId: "raw-turn-id-page-2", turnIds: ["raw-turn-id-page-2"], status: "failed" };
      return { ...record, originTurnId: null, turnIds: [], lastActivity: null, status: "failed" };
    },
    turnHistory: async (payload) => {
      historyPayloads.push(payload);
      if (payload.cursor === null) {
        return { turns: [{ turnId: "turn-current", status: "completed" }, { turnId: "turn-page-1", status: "completed" }], nextCursor: "cursor-2" };
      }
      return { turns: [{ turnId: "raw-turn-id-page-2", status: "completed" }], nextCursor: null };
    },
  });
  const reads = recordReads(f);
  await flush(40);
  await openResumeSection(f);
  assert.deepEqual(historyPayloads.map((p) => p.cursor), [null, "cursor-2"],
    "turnHistory keeps paging until all retained child turn IDs are indexed");
  assert.equal(historyPayloads.some((p) => p.includeHistory === true), false, "turnHistory requests metadata only");
  assert.equal(exactReads(reads).length, 0, "multi-page turn indexing never triggers transcript reads");
  assert.doesNotMatch(f.mount.textContent, /raw-turn-id-page-2/, "raw internal turn IDs are not displayed in visible UI text");
});

test("the Resume summary updates its no-turn session hint on snapshot polls while the All retained turns scope stays constant", async () => {
  const f = fixture({
    childCount: 2,
    turnIds: ["turn-old", "turn-current"],
    turnStatus: "completed",
    childData: (index, record) => ({
      ...record,
      originTurnId: index === 1 ? "turn-current" : "turn-old",
      turnIds: [index === 1 ? "turn-current" : "turn-old"],
      targetMode: "read-only",
      status: "failed",
      modelId: "minimax-code",
      effortId: "high",
    }),
  });
  await flush();
  await openResumeSection(f);

  // The older-turn picker was removed; the no-turn count now lives in the
  // Resume summary and is shown only under All retained turns.
  const lastScope = scopeInput(f, "Resume sessions used in the previous completed turn");
  assert.equal(lastScope.checked, true, "default scope starts on previous completed turn");
  const noTurnNote = () => find(f.mount, (n) => n.getAttribute("data-acp-resume-summary-age") !== null);
  const summaryScope = () => find(f.mount, (n) => n.getAttribute("data-acp-resume-summary-scope") !== null)?.textContent ?? "";
  assert.equal(noTurnNote(), null, "the no-turn hint is absent outside All retained turns");
  const allTurns = scopeInput(f, "Resume sessions across all retained turns, including sessions without a turn");
  allTurns.checked = true;
  allTurns.fire("change");
  await flush();
  assert.equal(allTurns.checked, true, "All retained turns is the selected scope");
  assert.match(summaryScope(), /^2 in /, "the summary counts both sessions under All retained turns");
  assert.equal(noTurnNote(), null, "no-turn hint is absent when zero no-turn sessions exist");

  // Add a session with no retained turn while keeping scope unchanged.
  const listsBeforeAdd = f.bridge.lists;
  f.children.push({
    childId: "child-03",
    parentTaskId: TASK,
    agentKind: "mcode",
    targetMode: "read-only",
    status: "failed",
    label: "[workhorse] Session 3",
    originTurnId: null,
    turnIds: [],
    lastActivity: null,
    modelId: "minimax-code",
    effortId: "high",
  });
  await pollActivity(f);
  assert.equal(f.bridge.lists, listsBeforeAdd + 1, "snapshot poll fetches the updated session list");
  assert.equal(allTurns.checked, true, "scope stays unchanged across the poll");
  assert.match(summaryScope(), /^3 in /, "the summary counts the added session");
  assert.match(noTurnNote()?.textContent ?? "", /includes 1 without a turn/,
    "no-turn hint appears when a no-turn session enters the snapshot");

  // Remove the no-turn session again without switching scope.
  const listsBeforeRemove = f.bridge.lists;
  f.children.pop();
  await pollActivity(f);
  assert.equal(f.bridge.lists, listsBeforeRemove + 1, "second snapshot poll fetches the updated session list");
  assert.equal(allTurns.checked, true, "scope stays unchanged after removing the no-turn session");
  assert.match(summaryScope(), /^2 in /, "the summary drops the removed session");
  assert.equal(noTurnNote(), null, "no-turn hint disappears when the no-turn count returns to zero");
});

test("checked Resume evidence binds to the failure epoch so STORE_BUSY plus an unchanged list still requires recheck", async () => {
  const f = fixture({ childCount: 3, ...RESUMABLE });
  const reads = recordReads(f);
  await openResumeSection(f);
  const origList = f.bridge.list.bind(f.bridge);

  // Check child-01, then check child-02 separately: sibling evidence stays green in the same epoch.
  await selectSessions(f, ["child-01"]);
  checkButton(f).fire("click");
  await flush();
  assert.equal(exactReads(reads).length, 1);
  assert.equal(rowSeverity(f, "child-01"), "success");
  assert.equal(batchButton(f, /^Resume all/).disabled, false, "Resume all stays available for the unchecked valid siblings and verifies them when pressed");

  rowInput(f, "child-01").checked = false;
  rowInput(f, "child-01").fire("change");
  await flush(5);
  await selectSessions(f, ["child-02"]);
  checkButton(f).fire("click");
  await flush();
  assert.equal(exactReads(reads).length, 2);
  assert.equal(rowSeverity(f, "child-01"), "success", "sibling check stays valid within the same failure epoch");
  assert.equal(rowSeverity(f, "child-02"), "success");

  rowInput(f, "child-02").checked = false;
  rowInput(f, "child-02").fire("change");
  await flush(5);
  await selectSessions(f, ["child-03"]);
  checkButton(f).fire("click");
  await flush();
  assert.equal(exactReads(reads).length, 3);
  rowInput(f, "child-03").checked = false;
  rowInput(f, "child-03").fire("change");
  await flush(5);
  assert.equal(batchButton(f, /^Resume all/).textContent, "Resume all (3)");
  assert.equal(batchButton(f, /^Resume all/).disabled, false);

  // A transient STORE_BUSY list refresh advances snapshotFailureEpoch.
  f.bridge.list = async () => { throw Object.assign(new Error("Journal queue is full"), { code: "STORE_BUSY" }); };
  await pollActivity(f);
  assert.match(resumeStatus(f), /Session activity could not be refreshed/, "the failed refresh asks for a new check");
  const sendsBeforeBusy = f.bridge.sends.length;
  batchButton(f, /^Resume all/).fire("click");
  await flush(40);
  assert.equal(f.bridge.sends.length, sendsBeforeBusy, "Resume all sends nothing while the list refresh keeps failing");

  // An unchanged successful list refresh recovers snapshot freshness without resurrecting prior-epoch checks.
  const readsBeforeRecover = exactReads(reads).length;
  f.bridge.list = origList;
  find(f.mount, (n) => n.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
  await flush();
  assert.equal(exactReads(reads).length, readsBeforeRecover, "list recovery triggers zero automatic exact reads");
  assert.equal(batchButton(f, /^Resume all/).disabled, false, "Resume all only offers a fresh exact check across failure epochs, never the prior epoch's evidence");
  ["child-01", "child-02", "child-03"].forEach((id) => {
    assert.equal(rowSeverity(f, id), "info", id + " reverts to unchecked severity after failure epoch change");
  });

  // Explicit Check eligibility reads all 3 rows in the new epoch and re-enables Resume all.
  checkButton(f).fire("click");
  await flush();
  assert.equal(exactReads(reads).length, readsBeforeRecover + 3, "recheck performs 3 exact reads in the new epoch");
  ["child-01", "child-02", "child-03"].forEach((id) => {
    assert.equal(rowSeverity(f, id), "success");
  });
  assert.equal(batchButton(f, /^Resume all/).textContent, "Resume all (3)");
  assert.equal(batchButton(f, /^Resume all/).disabled, false);
  assert.equal(f.bridge.sends.length, 0);
});

test("collapsed All retained turns avoids allocating off-page cards while preserving selected-row eligibility and Resume all exactness", async () => {
  const allocatedCards = () => Element.created.filter((n) => n.tagName === "details" && n.getAttribute("data-acp-session-card") !== null);

  // Part A: 200 failed sessions with Resume collapsed under All retained turns only allocate cards for the visible page.
  const bulk = fixture({
    childCount: 200,
    turnIds: [],
    ...RESUMABLE,
    childTurn: () => null,
    childData: (index, record) => ({
      ...record,
      targetMode: "read-only",
      status: "failed",
      modelId: "minimax-code",
      effortId: "high",
      originTurnId: null,
      turnIds: [],
      lastActivity: null,
      createdAt: new Date(Date.UTC(2026, 10, 18, 12, 0, 0) - index * 1000).toISOString(),
    }),
  });
  // Set deterministic collapsed Resume state before the large retained set renders
  // (the test DOM stub initializes Element.open to true unless collapsed here).
  const bulkResumeDetails = find(bulk.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  assert.ok(bulkResumeDetails, "Resume section mounts before the initial snapshot settles");
  bulkResumeDetails.open = false;
  await flush();
  assert.equal(bulkResumeDetails.open, false);
  assert.equal(scopeInput(bulk, "Resume sessions across all retained turns, including sessions without a turn").checked, true);
  assert.equal(batchButton(bulk, /^Resume all/).disabled, true);
  assert.equal(allocatedCards().length, 0, "collapsed Resume allocates zero cards when zero Activity cards are visible");

  find(bulk.mount, (node) => node.tagName === "button" && /^Show closed \/ unavailable/.test(node.textContent)).fire("click");
  await flush();
  assert.equal(allocatedCards().length, 15, "only the first page of 15 visible sessions allocates cards");
  assert.equal(findAll(bulk.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-session-card") !== null).length, 15);
  // Collapsed, Resume offers only the cards that exist; its buttons are not shown until it is expanded.
  assert.equal(batchButton(bulk, /^Resume all/).disabled, false);

  find(bulk.mount, (node) => node.tagName === "button" && node.getAttribute("aria-label") === "Older sessions").fire("click");
  await flush();
  assert.equal(allocatedCards().length, 30, "paging to page 2 allocates only the 15 page-2 cards rather than all 200 candidates");

  await pollActivity(bulk);
  assert.equal(allocatedCards().length, 30, "polling with collapsed All retained turns allocates zero off-page candidate cards");
  const allocatedIdsBeforeExpand = new Set(allocatedCards().map((n) => n.getAttribute("data-acp-session-card")));
  assert.equal(allocatedIdsBeforeExpand.has("child-200"), false, "off-page child-200 stays unallocated while Resume is collapsed");

  // Explicit Resume expansion now allocates cards for the previously unallocated off-page candidates.
  bulkResumeDetails.open = true;
  bulkResumeDetails.fire("toggle");
  await flush();
  assert.equal(allocatedCards().length, 215, "explicitly expanding Resume allocates the 185 remaining candidate cards");
  assert.equal(new Set(allocatedCards().map((n) => n.getAttribute("data-acp-session-card"))).size, 200);
  assert.ok(find(bulk.mount, (n) => n.getAttribute("data-acp-resume-row") === "child-200"));
  assert.equal(batchButton(bulk, /^Resume all/).textContent, "Resume all (200)", "expanded Resume counts every retained candidate, not only the visible page");

  // Part B: Checked and selected sessions keep Resume selected enabled off-page, and unchecked off-page arrivals never allocate cards.
  Element.created = [];
  const f = fixture({
    childCount: 20,
    turnIds: ["turn-prev", "turn-current"],
    turnStatus: "inProgress",
    ...RESUMABLE,
    childTurn: (index) => (index <= 2 ? "turn-prev" : "turn-current"),
    childData: (index, record) => ({
      ...record,
      targetMode: "read-only",
      status: "failed",
      modelId: "minimax-code",
      effortId: "high",
      lastActivity: null,
      createdAt: index <= 2
        ? new Date(Date.UTC(2026, 10, 18, 10, 0, 3 - index)).toISOString()
        : new Date(Date.UTC(2026, 10, 18, 11, 0, 21 - index)).toISOString(),
    }),
  });
  const incoming = f.children.splice(2);
  await openResumeSection(f);

  const allTurnsScope = scopeInput(f, "Resume sessions across all retained turns, including sessions without a turn");
  allTurnsScope.checked = true;
  allTurnsScope.fire("change");
  await flush();
  checkButton(f).fire("click");
  await flush();
  await selectSessions(f, ["child-01"]);
  assert.equal(batchButton(f, /^Resume all/).disabled, false);
  assert.equal(batchButton(f, /^Resume selected/).textContent, "Resume selected (1)");
  assert.equal(batchButton(f, /^Resume selected/).disabled, false);

  const resumeDetails = find(f.mount, (n) => n.tagName === "details" && n.getAttribute("data-acp-resume-details") !== null);
  resumeDetails.open = false;
  resumeDetails.fire("toggle");
  await flush();
  find(f.mount, (node) => node.tagName === "button" && /^Show closed \/ unavailable/.test(node.textContent)).fire("click");
  await flush();

  const beforeIncomingCount = allocatedCards().length;
  f.children.push(...incoming);
  await pollActivity(f);

  const allocatedIds = new Set(allocatedCards().map((n) => n.getAttribute("data-acp-session-card")));
  assert.equal(allocatedCards().length, beforeIncomingCount + 15,
    "poll allocates only the 15 visible page-1 sessions while off-page child-18..child-20 stay unallocated");
  ["child-18", "child-19", "child-20"].forEach((id) => {
    assert.equal(allocatedIds.has(id), false, "off-page retained session " + id + " is never allocated a card");
  });
  assert.equal(batchButton(f, /^Resume all/).disabled, false,
    "unchecked off-page candidates do not hold Resume all; pressing it verifies them first");
  assert.equal(batchButton(f, /^Resume selected/).textContent, "Resume selected (1)");
  assert.equal(batchButton(f, /^Resume selected/).disabled, false,
    "checked selected off-page session remains eligible for Resume selected");

  batchButton(f, /^Resume selected/).fire("click");
  await flush();
  assert.deepEqual(f.bridge.sends.map((p) => p.resumeChildId), ["child-01"]);
});

test("trusted-host recoveryPending running candidate in Resume sessions guides to Check selected without claiming open state", async () => {
  const f = fixture({
    childCount: 3,
    childData: (index, record) => {
      if (index === 1) {
        return {
          ...record,
          targetMode: "read-only",
          status: "running",
          recoveryPending: true,
          accessMode: "trusted-full-host",
          activityState: "unknown",
          activityObservedAt: null,
          modelId: "minimax-code",
          effortId: "high",
        };
      }
      if (index === 2) {
        return {
          ...record,
          targetMode: "read-only",
          status: "running",
          recoveryPending: true,
          accessMode: "read-only",
          activityState: "unknown",
          activityObservedAt: null,
          modelId: "minimax-code",
          effortId: "high",
        };
      }
      return {
        ...record,
        targetMode: "read-only",
        status: "running",
        accessMode: "trusted-full-host",
        activityState: "working",
        activityObservedAt: new Date(Date.now() - 1000).toISOString(),
        modelId: "minimax-code",
        effortId: "high",
      };
    },
    detailData: (detail) => ({
      ...detail,
      targetMode: "read-only",
      status: "running",
      accessMode: detail.childId === "child-02" ? "read-only" : "trusted-full-host",
      binding: { sessionId: detail.childId },
    }),
  });
  const reads = recordReads(f);
  await flush();
  await openResumeSection(f);

  assert.equal(exactReads(reads).length, 0, "opening Resume sessions after restart triggers no exact reads");
  assert.equal(f.bridge.sends.length, 0, "opening Resume sessions after restart sends nothing");
  assert.equal(rowInput(f, "child-01").disabled, false,
    "trusted-host running recoveryPending candidate is selectable before checking");
  assert.equal(rowInput(f, "child-02").disabled, false,
    "unverified recoveryPending session keeps the check-only route");
  assert.match(resumeRowReason(f, "child-02"), /Live connection unverified/,
    "the unverified row is distinguished from a confirmed-live row");
  assert.equal(resumeRow(f, "child-03"), null,
    "confirmed-live running session without recoveryPending is omitted from Resume rows");

  const uncheckedReason = resumeRowReason(f, "child-01");
  assert.equal(
    uncheckedReason,
    "Saved session · select it and choose Check selected to see if it can resume.",
    "unchecked trusted-host saved candidate guides to Check selected",
  );
  assert.doesNotMatch(
    uncheckedReason,
    /session open|session running|live|working|may be idle/i,
    "unchecked saved candidate must not claim live or open state",
  );
  assert.equal(rowSeverity(f, "child-01"), "info", "unchecked saved candidate is informational, never green");
  assert.equal(rowSeverity(f, "child-02"), "info");
  assert.equal(checkButton(f).textContent, "Check eligibility");
  assert.equal(batchButton(f, /^Resume selected/).disabled, true,
    "Resume selected stays disabled before selection and exact eligibility");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, true,
    "Resume all stays disabled while saved candidate is unchecked");

  await selectSessions(f, ["child-01"]);
  assert.equal(rowInput(f, "child-01").checked, true);
  assert.equal(checkButton(f).textContent, "Check selected (1)",
    "selecting the saved candidate offers Check selected (1)");
  assert.equal(batchButton(f, /^Resume selected/).textContent, "Resume selected",
    "a check-only saved selection is not counted as resume-actionable before exact eligibility");
  assert.equal(batchButton(f, /^Resume selected/).disabled, true,
    "Resume selected stays disabled before exact eligibility");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, true,
    "Resume all stays disabled before exact eligibility");
  const selectedReason = resumeRowReason(f, "child-01");
  assert.equal(
    selectedReason,
    "Saved session · select it and choose Check selected to see if it can resume.",
  );
  assert.doesNotMatch(
    selectedReason,
    /session open|session running|live|working|may be idle/i,
    "selected unchecked saved candidate must not claim live or open state",
  );
  assert.equal(rowSeverity(f, "child-01"), "info");
  assert.equal(exactReads(reads).length, 0, "selecting the unchecked candidate triggers no exact reads");
  assert.equal(f.bridge.sends.length, 0, "selecting the unchecked candidate sends nothing");

  checkButton(f).fire("click");
  await flush(40);
  assert.deepEqual(exactReads(reads).map((r) => r.childId), ["child-01"],
    "Check selected reads only the selected candidate");
  assert.equal(batchButton(f, /^Resume selected/).disabled, true,
    "Resume selected stays disabled when exact read still reports running");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, true,
    "Resume all stays disabled when no checked session is eligible");
  assert.equal(rowInput(f, "child-01").disabled, true,
    "still-running exact read blocks selection for resume");
  assert.notEqual(rowSeverity(f, "child-01"), "success",
    "still-running exact read is never green");
  assert.equal(f.bridge.sends.length, 0, "checking eligibility never dispatches a resume send");
});


test("checking a retained running session enables a prompt-free resume when the host projects recovery", async () => {
  const f = fixture({
    childCount: 3,
    childData: (index, record) => {
      if (index === 1) {
        return {
          ...record,
          targetMode: "read-only",
          status: "running",
          recoveryPending: true,
          accessMode: "trusted-full-host",
          activityState: "unknown",
          activityObservedAt: null,
          modelId: "minimax-code",
          effortId: "high",
        };
      }
      if (index === 2) {
        return {
          ...record,
          targetMode: "read-only",
          status: "running",
          recoveryPending: true,
          accessMode: "read-only",
          activityState: "unknown",
          activityObservedAt: null,
          modelId: "minimax-code",
          effortId: "high",
        };
      }
      return {
        ...record,
        targetMode: "read-only",
        status: "running",
        accessMode: "trusted-full-host",
        activityState: "working",
        activityObservedAt: new Date(Date.now() - 1000).toISOString(),
        modelId: "minimax-code",
        effortId: "high",
      };
    },
    detailData: (detail) => ({
      ...detail,
      targetMode: "read-only",
      status: "reconciliation-required",
      accessMode: detail.childId === "child-02" ? "read-only" : "trusted-full-host",
      binding: { sessionId: detail.childId },
    }),
  });
  const reads = recordReads(f);
  await flush();
  await openResumeSection(f);
  await selectSessions(f, ["child-01"]);
  checkButton(f).fire("click");
  await flush(40);
  assert.equal(exactReads(reads).length, 1);
  assert.equal(exactReads(reads)[0].resumePreflight, true);
  assert.equal(f.bridge.sends.length, 0);
  assert.equal(batchButton(f, /^Resume selected/).disabled, false);
  batchButton(f, /^Resume selected/).fire("click");
  await flush(40);
  assert.equal(f.bridge.sends.length, 1);
  assert.equal(f.bridge.sends[0].message, "");
});

test("Resumed this turn narrows strictly, composes additively, stays mutually exclusive with Resumed sessions, and supports filters, pagination, reset, and default batch selection", async () => {
  const scopeButton = (f, scope) =>
    find(f.mount, (node) => node.tagName === "button" && node.getAttribute("data-acp-scope-filter") === scope);
  const visibleCardIds = (f) =>
    findAll(f.mount, (node) => node.getAttribute("data-acp-session-card") !== null)
      .map((node) => node.getAttribute("data-acp-session-card"));
  // Summary entries render as a label and a value ("Turns", "Resumed this turn"),
  // so the value is what names the active scope.
  const summaryTexts = (f) =>
    findAll(f.mount, (node) => node.getAttribute("data-acp-filter-summary-item") !== null)
      .map((node) => find(node, (child) => child.getAttribute("data-acp-filter-summary-value") !== null)?.textContent ?? node.textContent);

  const f = fixture({
    childCount: 21,
    turnIds: ["turn-older", "turn-current"],
    turnStatus: "inProgress",
    detailData: (detail) => (detail.childId === "child-18"
      ? { ...detail, targetMode: "read-only", status: "failed", binding: { sessionId: detail.childId } }
      : detail),
    childData: (index, record) => {
      const id = "child-" + String(index).padStart(2, "0");
      if (index === 1) {
        return {
          ...record, childId: id, agentKind: "claude", status: "running", resumed: true,
          originTurnId: "turn-older", turnIds: ["turn-older"], resumeTurnIds: ["turn-current"],
          council: { version: 1, assignments: [{ current: true, role: "planner", phaseId: "plan" }] },
        };
      }
      if (index <= 17) {
        return {
          ...record, childId: id, agentKind: "mcode", status: "running", resumed: true,
          originTurnId: "turn-older", turnIds: ["turn-older", "turn-current"],
          resumeTurnIds: ["turn-older", "turn-current"],
          council: { version: 1, assignments: [{ current: true, role: "reviewer", phaseId: "review" }] },
        };
      }
      if (index === 18) {
        return {
          ...record, childId: id, agentKind: "mcode", targetMode: "read-only", status: "failed",
          resumed: false, originTurnId: "turn-older", turnIds: ["turn-older", "turn-current"],
          modelId: "minimax-code", effortId: "high",
        };
      }
      if (index === 19) {
        return {
          ...record, childId: id, agentKind: "mcode", status: "running", resumed: true,
          originTurnId: "turn-older", turnIds: ["turn-older", "turn-current"], resumeTurnIds: ["turn-older"],
          lastActivity: { method: "session/prompt", actor: "user", messageId: "m-fu", sourceTurnId: "turn-current", at: "2026-01-01T00:00:01Z" },
        };
      }
      if (index === 20) {
        return {
          ...record, childId: id, agentKind: "mcode", status: "running", resumed: true,
          originTurnId: "turn-current", turnIds: ["turn-current"],
          lastActivity: { method: "session/prompt", actor: "user", messageId: "m-leg", sourceTurnId: "turn-current", at: "2026-01-01T00:00:02Z" },
        };
      }
      return { ...record, childId: id, agentKind: "claude", status: "running", originTurnId: "turn-current", turnIds: ["turn-current"] };
    },
  });
  await flush();

  const resumedHistoryBtn = scopeButton(f, "resumed");
  const resumedTurnBtn = scopeButton(f, "resumed-turn");
  const currentTurnBtn = scopeButton(f, "turn");
  assert.equal(resumedHistoryBtn.getAttribute("aria-pressed"), "false");
  assert.equal(resumedTurnBtn.getAttribute("aria-pressed"), "false");

  // Mutually exclusive: enabling Resumed this turn clears active Resumed sessions so history cannot mask narrowing.
  resumedHistoryBtn.fire("click");
  await flush(5);
  assert.equal(visibleCardIds(f).length, 15, "Resumed sessions shows history before narrowing");
  resumedTurnBtn.fire("click");
  await flush(5);
  assert.equal(resumedHistoryBtn.getAttribute("aria-pressed"), "false");
  assert.equal(resumedTurnBtn.getAttribute("aria-pressed"), "true");
  const page1Ids = visibleCardIds(f);
  assert.equal(page1Ids.length, 15, "Page 1 of 17 running current-turn resumes renders");
  assert.ok(summaryTexts(f).includes("Resumed this turn"));

  // Pagination within Resumed this turn (17 running items -> 15 on page 1, 2 on page 2).
  const olderPageBtn = find(f.mount, (node) => node.tagName === "button" && /^Older sessions\b/.test(node.title || ""));
  olderPageBtn.fire("click");
  await flush(5);
  const page2Ids = visibleCardIds(f);
  assert.equal(page2Ids.length, 2);
  assert.equal(new Set([...page1Ids, ...page2Ids]).size, 17);
  find(f.mount, (node) => node.tagName === "button" && /^Newer sessions\b/.test(node.title || "")).fire("click");
  await flush(5);

  // Role, agent, and status filters compose cleanly inside Resumed this turn.
  const roleChips = findAll(f.mount, (node) => node.getAttribute("data-acp-filter-chip") === "role");
  const allRolesInput = find(roleChips[0], (node) => node.tagName === "input");
  const plannerInput = find(roleChips.find((chip) => find(chip, (n) => n.getAttribute("data-acp-role") === "planner")), (n) => n.tagName === "input");
  allRolesInput.checked = false; allRolesInput.fire("change");
  plannerInput.checked = true; plannerInput.fire("change");
  await flush(5);
  assert.deepEqual(visibleCardIds(f), ["child-01"]);
  allRolesInput.checked = true; allRolesInput.fire("change");
  await flush(5);

  const agentChips = findAll(f.mount, (node) => node.getAttribute("data-acp-filter-chip") === "agent");
  const allAgentsInput = find(agentChips[0], (node) => node.tagName === "input");
  const claudeInput = find(f.mount, (node) => node.getAttribute("data-acp-agent-filter") === "claude");
  allAgentsInput.checked = false; allAgentsInput.fire("change");
  claudeInput.checked = true; claudeInput.fire("change");
  await flush(5);
  assert.deepEqual(visibleCardIds(f), ["child-01"]);
  allAgentsInput.checked = true; allAgentsInput.fire("change");
  await flush(5);

  const failedBtn = find(f.mount, (node) => node.tagName === "button" && /^Failed \/ unavailable\b/.test(node.textContent || ""));
  failedBtn.fire("click");
  await flush(5);
  assert.deepEqual(visibleCardIds(f), []);
  failedBtn.fire("click");
  await flush(5);

  // Additive union: Current chat turn + Resumed this turn includes child-01 (resumed only) and child-21 (created only).
  currentTurnBtn.fire("click");
  await flush(5);
  assert.ok(summaryTexts(f).includes("Current chat turn or Resumed this turn"));
  const everyPage = async () => {
    const ids = new Set(visibleCardIds(f));
    if (!olderPageBtn.disabled) {
      olderPageBtn.fire("click");
      await flush(5);
      for (const id of visibleCardIds(f)) ids.add(id);
      find(f.mount, (node) => node.tagName === "button" && /^Newer sessions\b/.test(node.title || "")).fire("click");
      await flush(5);
    }
    return ids;
  };
  const openIds = await everyPage();
  assert.ok(openIds.has("child-01") && openIds.has("child-21"));
  assert.equal(openIds.has("child-18"), false, "a turn scope does not reveal closed sessions by itself");
  // Current chat turn lists every session with an event of its own in the turn,
  // so child-18 (failed in it, never resumed in it) joins the union once closed
  // sessions are shown, even though Resumed this turn alone excludes it.
  const closedBtn = find(f.mount, (node) => node.tagName === "button" && /^Show closed \/ unavailable/.test(node.textContent || ""));
  closedBtn.fire("click");
  await flush(5);
  const allIds = await everyPage();
  for (const id of openIds) assert.ok(allIds.has(id), "showing closed sessions removes none");
  assert.equal(allIds.has("child-18"), true);
  closedBtn.fire("click");
  await flush(5);
  currentTurnBtn.fire("click");
  await flush(5);

  // Same-turn poll preserves Resumed this turn; turning it off returns to every retained turn; toggling Resumed sessions clears it; new turn resets it.
  await pollActivity(f);
  assert.equal(resumedTurnBtn.getAttribute("aria-pressed"), "true");
  resumedHistoryBtn.fire("click");
  await flush(5);
  assert.equal(resumedTurnBtn.getAttribute("aria-pressed"), "false");
  resumedTurnBtn.fire("click");
  await flush(5);
  // The All retained turns button was removed with the other scope shortcuts;
  // turning the active scope off is what returns the list to every retained turn.
  resumedTurnBtn.fire("click");
  await flush(5);
  assert.equal(resumedTurnBtn.getAttribute("aria-pressed"), "false");
  assert.ok(summaryTexts(f).includes("All retained"), "with no scope selected the summary shows every retained turn");

  // Default batch selection still resumes child-18 cleanly and forwards originTurnId.
  await openResumeSection(f);
  await selectSessions(f, ["child-18"]);
  checkButton(f).fire("click");
  await flush(40);
  batchButton(f, /^Resume selected/).fire("click");
  await flush(40);
  assert.equal(f.bridge.sends[0].resumeChildId, "child-18");
  assert.equal(f.bridge.sends[0].originTurnId, "turn-current");
  assert.equal(f.bridge.sends[0].message, "");

  assert.equal(scopeButton(fixture({ childCount: 1, turnIds: ["turn-next"] }), "resumed-turn").getAttribute("aria-pressed"), "false");
  assert.equal(scopeButton(fixture({ childCount: 1, turnIds: [] }), "resumed-turn").disabled, true);
});

test("v2 journal, owner turn validation, and real prompt-free owner-panel and ACP paths record canonical resumeTurnIds", async (t) => {
  const { existsSync, mkdtempSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const path = require("node:path");
  const { rendererBridgeSource } = require("./host-renderer-bridge.js");
  const { ROUTES } = require("./host-main-bridge.js");
  const { createAcpChildTaskHost } = await import("./host-child-task-service.mjs");
  const { createChildTaskStore: createChildTaskStoreV2 } = await import("./child-task-store-v2.mjs");

  const rootDir = mkdtempSync(path.join(tmpdir(), "acp-resumed-turn-v2-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const revisionHash = "b".repeat(64);
  const modelOptions = [{ id: "claude-sonnet-4-5", label: "Claude Sonnet", effortOptions: [{ id: "high", label: "High" }] }];
  let failResolve = false, failResume = false, closeNextTurn = true, seq = 0;

  function makeHost() {
    const h = createAcpChildTaskHost({
      rootDir,
      assignedFolder: { homeDir: rootDir, env: {}, ...(typeof process.getuid === "function" ? { uid: process.getuid() } : {}) },
      storeFactory: ({ rootDir: dir }) => createChildTaskStoreV2({ rootDir: dir }),
    });
    h.registerAgentAdapter({
      kind: "claude", label: "Claude",
      role: { roleId: "acp-claude-readonly" }, readOnlyRole: { roleId: "acp-claude-readonly" },
      readinessCheck: async () => ({
        eligible: true, status: "ready", runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: revisionHash, modelOptions, expectedVersion: "1.0.0", installedVersion: "1.0.0",
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
      }),
      discoverModelOptions: async () => ({ models: modelOptions }),
      resolveTarget: async () => { if (failResolve) { failResolve = false; throw new Error("prelaunch refused"); } return "/workspace"; },
      createSession: async () => ({ sessionId: `sess-c-${++seq}`, jobId: `job-c-${seq}`, connectionId: `conn-c-${seq}`, provider: "anthropic", model: "claude-sonnet-4-5" }),
      resumeSession: async ({ sessionId }) => { if (failResume) { failResume = false; throw new Error("resume failed"); } return { sessionId: sessionId || `sess-r-${++seq}`, jobId: `job-r-${++seq}`, connectionId: `conn-r-${seq}`, provider: "anthropic", model: "claude-sonnet-4-5" }; },
      sendMessage: async () => ({
        turnComplete: true,
        sessionClosed: closeNextTurn,
        cleanupComplete: true,
        ...(closeNextTurn ? {} : { nextJobId: `job-n-${++seq}` }),
        terminalSummary: {
          outcome: "COMPLETED",
          completeness: "COMPLETE",
          reason: "completed",
          sessionClosed: closeNextTurn,
          cleanupComplete: true,
        },
        messages: [{ messageId: `msg-reply-${++seq}`, actor: "agent", text: "ok" }],
      }),
      cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }), shutdown: async () => {},
    });
    return h;
  }

  let host = makeHost();
  const ready = await host.eligibleAgents({ refresh: true });
  assert.ok(ready.ok, ready.error);
  const claudeReady = ready.json.agents.find((agent) => agent.kind === "claude");
  assert.ok(claudeReady, "fake claude adapter is admitted by host readiness");
  const agentConfig = {
    kind: "claude",
    modelId: "claude-sonnet-4-5",
    effortId: "high",
    catalogRevision: claudeReady.catalogRevision,
    runtimeRevision: claudeReady.runtimeRevision,
  };
  const threadId = "task-e2e-v2";
  async function grantTurn(turnId) {
    const p = await host.prepareGrant({
      conversationId: threadId,
      threadId,
      agentKinds: ["claude"],
      agentConfigs: [agentConfig],
    });
    assert.ok(p.ok, p.error);
    const committed = await host.grantCommit({
      intentId: p.json.intentId,
      conversationId: threadId,
      threadId,
      turnId,
      agentKinds: ["claude"],
      agentConfigs: [agentConfig],
    });
    assert.ok(committed.ok, committed.error);
  }
  async function ownerSend(payload) {
    const c = await host.commitOwnerDirectSend(payload);
    assert.ok(c.ok, c.error);
    return host.send({ ...payload, ownerDirectToken: c.json.ownerDirectToken });
  }

  // Create ACP child A (turn-init), panel child B (turn-init).
  await grantTurn("turn-init");
  const childARes = await host.codexSend({
    conversationId: threadId, sourceThreadId: threadId, sourceHostId: "local",
    sourceTurnId: "turn-init", sourceCallId: "c1", agentKind: "claude", targetMode: "read-only", message: "init A",
  });
  assert.ok(childARes.ok, childARes.error);
  const childA = childARes.json.childId;
  const baseOwner = {
    conversationId: threadId, agentKind: "claude",
    agentConfig: { ...agentConfig, agentKind: "claude", targetMode: "read-only" },
    targetMode: "read-only",
  };
  const childBRes = await ownerSend({ ...baseOwner, label: "Child B", message: "init B", originTurnId: "turn-init" });
  assert.ok(childBRes.ok, childBRes.error);
  const childB = childBRes.json.childId;
  closeNextTurn = false;

  // Eligibility check & failed ACP resume must not record resumeTurnIds; successful ACP resume records turn-acp-ok only.
  assert.ok((await host.inspectWorkflowReadiness({ workflow: "resume", conversationId: threadId, childId: childA, resumeChildId: childA, agentKind: "claude", targetMode: "read-only" })).ok);
  await grantTurn("turn-acp-fail");
  failResolve = true;
  assert.equal((await host.codexSend({ conversationId: threadId, sourceThreadId: threadId, sourceHostId: "local", sourceTurnId: "turn-acp-fail", sourceCallId: "c2", agentKind: "claude", targetMode: "read-only", resumeChildId: childA, message: "fail" })).ok, false);
  assert.equal((await host.read({ conversationId: threadId, childId: childA })).json.child.resumeTurnIds, undefined);
  await grantTurn("turn-acp-ok");
  const okAcp = await host.codexSend({ conversationId: threadId, sourceThreadId: threadId, sourceHostId: "local", sourceTurnId: "turn-acp-ok", sourceCallId: "c3", agentKind: "claude", targetMode: "read-only", resumeChildId: childA, message: "resume" });
  assert.ok(okAcp.ok, okAcp.error);
  await grantTurn("turn-followup");
  const fuAcp = await host.codexSend({ conversationId: threadId, sourceThreadId: threadId, sourceHostId: "local", sourceTurnId: "turn-followup", sourceCallId: "c4", agentKind: "claude", targetMode: "read-only", childId: childA, message: "follow-up" });
  assert.ok(fuAcp.ok, fuAcp.error);
  assert.deepEqual((await host.read({ conversationId: threadId, childId: childA })).json.child.resumeTurnIds, ["turn-acp-ok"]);

  // Create settled panel child C on turn-followup so it sits in the previous-turn default resume scope for turn-panel.
  closeNextTurn = true;
  const childCRes = await ownerSend({ ...baseOwner, label: "Child C", message: "init C", originTurnId: "turn-followup" });
  assert.ok(childCRes.ok, childCRes.error);
  const childC = childCRes.json.childId;
  closeNextTurn = false;

  // While host activeTurnByThread knows turn-followup, mismatched owner originTurnId must omit attribution without blocking resume;
  // a later resumeSession launch failure must also leave resumeTurnIds unattributed.
  const mismatchResume = await ownerSend({ ...baseOwner, resumeChildId: childB, message: "", originTurnId: "turn-spoofed" });
  assert.ok(mismatchResume.ok, mismatchResume.error);
  const childBRead = (await host.read({ conversationId: threadId, childId: childB })).json.child;
  assert.equal(childBRead.resumed, true);
  assert.equal(childBRead.resumeTurnIds, undefined);
  assert.ok((await host.cancel({ conversationId: threadId, childId: childB })).ok);
  failResume = true;
  assert.equal((await ownerSend({ ...baseOwner, resumeChildId: childB, message: "", originTurnId: "turn-launch-fail" })).ok, false);
  assert.equal((await host.read({ conversationId: threadId, childId: childB })).json.child.resumeTurnIds, undefined);

  // Grant turn-panel, wire real rendererBridgeSource + patch.js panel, and perform prompt-free owner-panel resume of Child C.
  await grantTurn("turn-panel");
  const bridgeSource = rendererBridgeSource({ requestAsset: "r.js", requestExportName: "createHostRequest", requestModuleId: "m", requestChunkId: 0, requireName: "__e2eReq", initialEnabledForTests: true });
  const events = new Map(), body = new Element("body");
  body.isConnected = true;
  const document = {
    visibilityState: "visible", activeElement: null, body,
    addEventListener: (n, cb) => events.set(n, cb), removeEventListener: (n, cb) => { if (events.get(n) === cb) events.delete(n); },
    dispatchEvent: (e) => events.get(e.type)?.(e), createElement: (tag) => new Element(tag), createTextNode: (t) => ({ textContent: t }),
  };
  const routeMap = new Map(Object.entries(ROUTES).map(([k, v]) => [v, k]));
  const windowStub = { document, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {} };
  const bridgeSandbox = {
    console: { warn() {}, error() {}, log() {} }, document, window: windowStub, setTimeout, clearTimeout,
    setInterval: () => ({ unref() {} }), clearInterval: () => {}, Event: class { constructor(type) { this.type = type; } },
    __e2eReq: () => ({ createHostRequest: (route, { params }) => {
      if (route === ROUTES.acpStartupStatus) return Promise.resolve({ ok: true, json: { enabled: true, revision: 1 } });
      if (route === ROUTES.turnHistory) return Promise.resolve({ ok: true, json: { turns: [{ turnId: "turn-panel", status: "inProgress" }, { turnId: "turn-followup", status: "completed" }, { turnId: "turn-acp-ok", status: "completed" }, { turnId: "turn-init", status: "completed" }], nextCursor: null } });
      const act = routeMap.get(route);
      return Promise.resolve(act && typeof host[act] === "function" ? host[act](params) : { ok: false, error: `unexpected ${route}` });
    } }),
  };
  bridgeSandbox.__e2eReq.e = () => Promise.resolve();
  vm.runInNewContext(bridgeSource, bridgeSandbox);
  windowStub.__codexLinuxAcpTaskUiBridge = bridgeSandbox.__codexLinuxAcpTaskUiBridge;
  const factory = vm.runInNewContext("(" + acpTaskInlineFactory.toString() + ")()", {
    document, window: windowStub, Element,
    __codexLinuxAcpTaskUiBridge: bridgeSandbox.__codexLinuxAcpTaskUiBridge,
    __codexLinuxAcpTurnPicker: { getSelection: () => null, getProjectRoot: () => null, openHomePicker: () => false, getSelectedAgentKinds: () => ["claude"] },
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    MutationObserver: class { observe() {} disconnect() {} },
  });
  await bridgeSandbox.__codexLinuxAcpTaskUiBridge.refreshEligibleAgents({ force: true, waitForCompletion: true });
  const mount = new Element("div");
  body.appendChild(mount);
  const props = factory.Entry({
    jsx: (_, p) => p, conversationId: threadId,
    entries: [{ turn: { turnId: "turn-init", status: "completed" } }, { turn: { turnId: "turn-acp-ok", status: "completed" } }, { turn: { turnId: "turn-followup", status: "completed" } }, { turnId: "turn-panel", status: "inProgress" }].map((e) => (e.turn ? e : { turn: e })),
  });
  props.ref(mount);
  mountedPanels.add(() => { mount.remove(); props.ref(null); });
  await flush(50);
  find(mount, (node) => node.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
  await flush(50);

  await openResumeSection({ mount });
  await selectSessions({ mount }, [childC]);
  checkButton({ mount }).fire("click");
  for (let step = 0; step < 40; step += 1) {
    await flush(10);
    const btn = batchButton({ mount }, /^Resume selected/);
    if (btn && !btn.disabled) break;
  }
  const resumeSelectedBtn = batchButton({ mount }, /^Resume selected/);
  assert.equal(resumeSelectedBtn.disabled, false, resumeStatus({ mount }));
  resumeSelectedBtn.fire("click");
  for (let step = 0; step < 60; step += 1) {
    await flush(10);
    const cur = (await host.read({ conversationId: threadId, childId: childC }))?.json?.child;
    if (cur?.status === "running" && Array.isArray(cur?.resumeTurnIds) && cur.resumeTurnIds.includes("turn-panel")) break;
  }
  await flush(30);

  // Cancel Child C, trigger failed prelaunch retry (restorePrelaunchResume), reload host, and assert canonical v2 persistence (no sidecar).
  const cancelCRes = await host.cancel({ conversationId: threadId, childId: childC });
  assert.ok(cancelCRes.ok, cancelCRes.error);
  failResolve = true;
  assert.equal((await ownerSend({ ...baseOwner, resumeChildId: childC, message: "", originTurnId: "turn-panel" })).ok, false);
  host = makeHost();
  assert.ok((await host.eligibleAgents({ refresh: true })).ok);
  assert.equal(existsSync(path.join(rootDir, "resume-turns")), false, "no per-child resume-turns sidecar directory is used");
  assert.deepEqual((await host.read({ conversationId: threadId, childId: childC })).json.child.resumeTurnIds, ["turn-panel"]);

  find(mount, (node) => node.getAttribute("aria-label") === "Refresh ACP activity").fire("click");
  await flush(60);
  find(mount, (node) => node.tagName === "button" && node.getAttribute("data-acp-scope-filter") === "turn").fire("click");
  find(mount, (node) => node.tagName === "button" && node.getAttribute("data-acp-scope-filter") === "resumed-turn").fire("click");
  await flush(10);
  const showClosedBtn = find(mount, (node) => node.tagName === "button" && /^Show closed \/ unavailable \(1\)$/.test(node.textContent || ""));
  assert.ok(showClosedBtn, "cancelled current-turn resume counts toward Show closed / unavailable");
  // A turn scope never reveals closed sessions by itself.
  const shownIds = () => findAll(mount, (node) => node.getAttribute("data-acp-session-card") !== null)
    .map((n) => n.getAttribute("data-acp-session-card"));
  assert.equal(showClosedBtn.getAttribute("aria-pressed"), "false");
  assert.deepEqual(shownIds(), []);
  showClosedBtn.fire("click");
  await flush(10);
  assert.deepEqual(shownIds(), [childC]);
});

test("a withdrawn isolated checkout blocks resume and names the checkout before cleanup guidance", async () => {
  const f = fixture({
    childCount: 2,
    childData: (index, record) => ({
      ...record,
      targetMode: "isolated-worktree",
      status: "running",
      recoveryPending: true,
      accessMode: "trusted-full-host",
      activityState: "unknown",
      activityObservedAt: null,
      modelId: "minimax-code",
      effortId: "high",
    }),
    detailData: (detail) => ({
      ...detail,
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      accessMode: "trusted-full-host",
      binding: { sessionId: detail.childId },
      worktree: { lifecycleState: "active", path: "/tmp/acp-checkout-" + detail.childId },
      worktreeVerification: detail.childId === "child-01" ? "verified" : "unavailable",
      ...(detail.childId === "child-02"
        ? { resumeUnavailable: true, resumeUnavailableReason: "checkout-unavailable",
            // The host's recovery decision names why Resume is refused; the
            // row reports that reason rather than the generic refusal.
            recoveryDecision: { schema: 1, actions: { resume: { allowed: false, reasonCode: "worktree-unavailable" } } } }
        : {}),
    }),
  });
  const reads = recordReads(f);
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  assert.equal(exactReads(reads).length, 2, "the check reads each isolated candidate exactly");
  assert.equal(exactReads(reads).every((r) => r.resumePreflight === true), true);
  assert.equal(f.bridge.sends.length, 0, "checking eligibility sends nothing");
  assert.equal(rowSeverity(f, "child-01"), "success", "the verified checkout stays green");
  assert.match(resumeRowReason(f, "child-01"), /Check previous process cleanup before resuming/,
    "a verified checkout names the cleanup step");
  assert.notEqual(rowSeverity(f, "child-02"), "success", "a withdrawn checkout is never green");
  const blockedReason = resumeRowReason(f, "child-02");
  assert.match(blockedReason, /original checkout or isolated worktree could not be verified/i,
    "the blocked row names the checkout refusal");
  assert.doesNotMatch(blockedReason, /Check the previous process cleanup/,
    "the checkout refusal precedes the cleanup guidance");
  await selectSessions(f, ["child-01"]);
  assert.equal(batchButton(f, /^Resume selected/).disabled, false,
    "the verified checkout can resume");
  const verified = rowInput(f, "child-01");
  verified.checked = false;
  verified.fire("change");
  await flush(5);
  await selectSessions(f, ["child-02"]);
  assert.equal(rowInput(f, "child-02").disabled, true, "the withdrawn checkout cannot be selected");
  assert.equal(batchButton(f, /^Resume selected/).disabled, true,
    "a blocked selection cannot resume");
  batchButton(f, /^Resume selected/).fire("click");
  await flush(20);
  assert.equal(f.bridge.sends.length, 0, "a blocked row never dispatches");
});

test("withdrawn summary worktree invalidates cached eligible resume state and blocks batch and manual resume", async () => {
  let activeWorktree = true;
  const f = fixture({
    childCount: 1,
    childData: (_, record) => ({
      ...record,
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      accessMode: "trusted-full-host",
      modelId: "minimax-code",
      effortId: "high",
      worktree: { lifecycleState: "active", path: "/tmp/acp-checkout-child-01" },
      worktreeVerification: "verified",
    }),
    detailData: (detail) => ({
      ...detail,
      targetMode: "isolated-worktree",
      status: "reconciliation-required",
      accessMode: "trusted-full-host",
      binding: { sessionId: detail.childId },
      worktree: { lifecycleState: "active", path: "/tmp/acp-checkout-" + detail.childId },
      worktreeVerification: "verified",
    }),
  });
  f.bridge.list = async () => {
    f.bridge.lists++;
    return {
      storedOnly: false,
      children: [{
        childId: "child-01",
        parentTaskId: TASK,
        agentKind: "mcode",
        targetMode: "isolated-worktree",
        status: "reconciliation-required",
        accessMode: "trusted-full-host",
        label: "[workhorse] Session 1",
        originTurnId: TURN,
        turnIds: [TURN],
        modelId: "minimax-code",
        effortId: "high",
        worktree: activeWorktree ? { lifecycleState: "active", path: "/tmp/acp-checkout-child-01" } : null,
        worktreeVerification: activeWorktree ? "verified" : "unavailable",
      }],
    };
  };
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  assert.equal(rowSeverity(f, "child-01"), "success");
  assert.equal(rowInput(f, "child-01").disabled, false);

  activeWorktree = false;
  find(f.mount, (n) => n.getAttribute?.("aria-label") === "Refresh ACP activity").fire("click");
  await flush(40);
  // A changed row is offered for an individual recheck, so its checkbox stays
  // usable; what the withdrawn worktree must remove is the cached eligibility.
  assert.match(resumeRowReason(f, "child-01"), /Changed since it was checked/, "removed summary worktree must override cached detail worktree");
  assert.notEqual(rowSeverity(f, "child-01"), "success", "the cached eligible check is no longer green");
  assert.match(resumeStatus(f), /^0 eligible/, "the withdrawn session no longer counts as eligible");
  assert.equal(batchButton(f, /^Resume selected/).disabled, true, "batch resume of the selection is blocked");
  assert.equal(batchButton(f, /^Resume all\b/).disabled, true, "batch resume of the scope is blocked");
  const manualResume = find(resumeRow(f, "child-01"), (n) => n.tagName === "button" && /^Resume$/.test(n.textContent));
  assert.ok(!manualResume || manualResume.disabled, "manual resume is blocked");
  assert.equal(f.bridge.sends.length, 0, "nothing was sent for the withdrawn worktree");
});

function resumeControl(f, attribute) {
  const result = find(f.mount, (node) => node.getAttribute("data-acp-resume-" + attribute) !== null);
  assert.ok(result);
  return result;
}

function inputByLabel(root, label) {
  const input = find(root, (node) => node.getAttribute("aria-label") === label);
  assert.ok(input);
  return input;
}

function changeChecked(input, checked) {
  input.checked = checked;
  input.fire("change");
}

function selectResumeFacet(f, facet, label) {
  const panel = resumeControl(f, facet + "-filters");
  changeChecked(find(panel, (node) => node.tagName === "input"), false);
  changeChecked(inputByLabel(panel, "Include " + label + " in Resume sessions"), true);
}

function resumeRowIds(f) {
  return findAll(f.mount, (node) => node.getAttribute("data-acp-resume-row") !== null)
    .map((row) => row.getAttribute("data-acp-resume-row"));
}

test("Resume filters intersect scope and time and sort independently of Sessions", async () => {
  const now = Date.now();
  const hoursAgo = (hours) => new Date(now - hours * 3600000).toISOString();
  const f = fixture({
    ...RESUMABLE,
    childCount: 4,
    childData: (index, record) => ({
      ...RESUMABLE.childData(index, record),
      label: (index === 2 ? "[critic] " : "[workhorse] ") + record.label,
      agentKind: ["mcode", "mcode", "codex", "codex-acp"][index - 1],
      lastActivity: { at: hoursAgo([0.1, 0.8, 30, 0.5][index - 1]) },
      messageTiming: { lastMessageAt: hoursAgo([5, 3, 35, 2][index - 1]) },
      ...(index === 4 ? { originTurnId: null, turnIds: [] } : {}),
    }),
  });
  const [first, second, third, fourth] = childIds(4);
  await flush();
  await openResumeSection(f);
  changeChecked(find(resumeControl(f, "scope"), (node) => node.tagName === "input"), true);
  changeChecked(inputByLabel(f.mount, "Group resume sessions by agent"), false);
  assert.deepEqual(resumeRowIds(f), [first, fourth, second, third]);

  const sort = inputByLabel(f.mount, "Sort resume sessions");
  const sessionsSort = inputByLabel(f.mount, "Sort ACP sessions");
  assert.deepEqual(sort.children.map((option) => option.textContent),
    ["Active first", "Recent activity", "Last message"]);
  sort.value = "message";
  sort.fire("change");
  assert.deepEqual(resumeRowIds(f), [fourth, second, first, third]);
  assert.equal(sessionsSort.value, "active");
  sessionsSort.value = "activity";
  sessionsSort.fire("change");
  assert.deepEqual(resumeRowIds(f), [fourth, second, first, third]);
  sort.value = "activity";
  sort.fire("change");
  assert.deepEqual(resumeRowIds(f), [first, fourth, second, third]);

  selectResumeFacet(f, "role", "Workhorse");
  assert.deepEqual(resumeRowIds(f), [first, fourth, third]);
  selectResumeFacet(f, "agent", "Codex CLI");
  assert.deepEqual(resumeRowIds(f), [fourth, third], "Codex includes canonical and legacy records");
  assert.match(resumeControl(f, "summary-scope").textContent, /^2 in All retained turns/);
  assert.match(resumeControl(f, "summary-age").textContent, /1 without a turn/);
  assert.equal(inputByLabel(f.mount, "Include Critic sessions").checked, true);
  const sessionAgent = find(f.mount, (node) => node.getAttribute("data-acp-agent-filters") !== null);
  assert.equal(find(sessionAgent, (node) => node.getAttribute("data-acp-agent-filter") === "mcode").checked, true);
  changeChecked(inputByLabel(f.mount, "Include Workhorse sessions"), false);
  assert.deepEqual(resumeRowIds(f), [fourth, third]);

  const lastActivity = inputByLabel(f.mount, "Resume sessions by last activity");
  const lastSixHours = find(lastActivity, (node) => node.tagName === "input" && node.value === "6h");
  changeChecked(lastSixHours, true);
  assert.deepEqual(resumeRowIds(f), [fourth]);
  changeChecked(inputByLabel(f.mount, "Group resume sessions by role"), true);
  assert.deepEqual(resumeRowIds(f), [fourth]);
  changeChecked(inputByLabel(f.mount, "Resume sessions from the current turn"), true);
  assert.equal(resumeRowIds(f).length, 0);
  assert.match(resumeStatus(f), /No sessions match the Resume filters/);
  assert.equal(checkButton(f).disabled, true);
  assert.equal(resumeControl(f, "selected").disabled, true);
  assert.equal(resumeControl(f, "all").disabled, true);
});

test("filtered Resume actions check and send only visible candidates", async () => {
  const f = fixture({
    ...RESUMABLE,
    childCount: 4,
    childData: (index, record) => ({
      ...RESUMABLE.childData(index, record),
      label: (index === 1 ? "[workhorse] " : index === 3 ? "[investigator] " : "[critic] ") + record.label,
    }),
  });
  const [first, hidden, third] = childIds(4);
  const reads = recordReads(f);
  const sends = holdSends(f);
  await flush();
  await openResumeSection(f);
  await selectSessions(f, [hidden]);
  selectResumeFacet(f, "role", "Workhorse");
  changeChecked(inputByLabel(f.mount, "Include Investigator in Resume sessions"), true);
  assert.deepEqual(resumeRowIds(f), [first, third]);
  assert.equal(resumeControl(f, "selected").disabled, true);
  assert.equal(resumeControl(f, "all").textContent, "Resume all (2)");
  assert.equal(checkButton(f).textContent, "Check eligibility");

  const beforeCheck = reads.length;
  checkButton(f).fire("click");
  await flush(40);
  assert.deepEqual(exactReads(reads.slice(beforeCheck)).map((read) => read.childId), [first, third]);
  assert.match(resumeStatus(f), /^2 eligible/);
  await selectSessions(f, [first]);
  const beforeSelected = reads.length;
  resumeControl(f, "selected").fire("click");
  await flush(40);
  assert.deepEqual(exactReads(reads.slice(beforeSelected)).map((read) => read.childId), [first]);
  assert.deepEqual(sends.started, [first]);
  sends.answer(first, reopened(first));
  await flush(40);

  selectResumeFacet(f, "role", "Investigator");
  assert.deepEqual(resumeRowIds(f), [third]);
  assert.equal(resumeControl(f, "all").textContent, "Resume all (1)");
  const beforeAll = reads.length;
  resumeControl(f, "all").fire("click");
  await flush(40);
  assert.deepEqual(exactReads(reads.slice(beforeAll)).map((read) => read.childId), [third]);
  assert.deepEqual(sends.started, [first, third]);
  sends.answer(third, reopened(third));
  await flush(40);
  const roles = resumeControl(f, "role-filters");
  changeChecked(find(roles, (node) => node.tagName === "input"), true);
  assert.equal(rowInput(f, hidden).checked, false);
});

test("changing Resume filters during exact verification cancels the queued bulk send", async () => {
  const f = fixture({
    ...RESUMABLE,
    childCount: 2,
    childData: (index, record) => ({
      ...RESUMABLE.childData(index, record),
      label: (index === 1 ? "[workhorse] " : "[critic] ") + record.label,
    }),
  });
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  assert.match(resumeStatus(f), /^2 eligible/);
  const [, outsideAction] = childIds(2);
  selectResumeFacet(f, "role", "Workhorse");
  const originalRead = f.bridge.read.bind(f.bridge);
  let release;
  f.bridge.read = (params) => exactReads([params]).length
    ? new Promise((resolve) => { release = () => resolve(originalRead(params)); })
    : originalRead(params);
  resumeControl(f, "all").fire("click");
  await flush();
  assert.equal(typeof release, "function");
  const roles = resumeControl(f, "role-filters");
  changeChecked(find(roles, (node) => node.tagName === "input"), true);
  release();
  await flush(40);
  assert.equal(rowSeverity(f, outsideAction), "success");
  assert.equal(f.bridge.sends.length, 0);
});

test("filtered Resume counts hide failed checks until their rows are visible again", async () => {
  const f = fixture({
    ...RESUMABLE,
    childCount: 2,
    childData: (index, record) => ({
      ...RESUMABLE.childData(index, record),
      label: (index === 1 ? "[workhorse] " : "[critic] ") + record.label,
    }),
  });
  const [visible, failed] = childIds(2);
  const originalRead = f.bridge.read.bind(f.bridge);
  f.bridge.read = (params) => params.childId === failed && exactReads([params]).length
    ? Promise.resolve({ error: "STORE_BUSY" })
    : originalRead(params);
  await flush();
  await openResumeSection(f);
  checkButton(f).fire("click");
  await flush(40);
  assert.match(resumeStatus(f), /1 session could not be checked/);
  assert.notEqual(rowSeverity(f, failed), "success");

  selectResumeFacet(f, "role", "Workhorse");
  assert.deepEqual(resumeRowIds(f), [visible]);
  checkButton(f).fire("click");
  await flush(40);
  assert.match(resumeStatus(f), /^1 eligible/);
  const roles = resumeControl(f, "role-filters");
  changeChecked(find(roles, (node) => node.tagName === "input"), true);
  assert.match(resumeStatus(f), /1 session could not be checked/);
  assert.notEqual(rowSeverity(f, failed), "success");
  assert.equal(f.bridge.sends.length, 0);
});

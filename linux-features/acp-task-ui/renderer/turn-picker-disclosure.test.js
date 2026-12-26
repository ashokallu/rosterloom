"use strict";

// The council disclosure is rebuilt from the state the picker recorded for it.
// The browser applies the disclosure toggle as the default action of a summary
// click, but the "toggle" event that reports the new state arrives later as a
// task, and the browser drops that task when a redraw has already replaced
// the element. The recorded state was then still the old one, so the next
// redraw brought the panel the user had closed back on its own.
//
// These tests drive the real picker against a small DOM that behaves like the
// browser: a summary click toggles the parent disclosure, and a queued
// "toggle" event is dropped when its element is disconnected before it runs.

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTurnPickerFactory } = require("./turn-picker.js");

function find(root, predicate) {
  for (const child of root.children || []) {
    if (predicate(child)) return child;
    const nested = find(child, predicate);
    if (nested) return nested;
  }
  return null;
}

function dom() {
  const queuedToggles = [];

  function setOpen(details, open) {
    details.open = open;
    // The browser queues the toggle event as a task and drops it when the
    // element is disconnected before that task runs.
    queuedToggles.push(() => {
      if (!details.isConnected) return;
      const handler = details.listeners.get("toggle");
      if (handler) handler({ currentTarget: details, target: details });
    });
  }

  class Element {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = {};
      this.listeners = new Map();
      this.style = {};
      this.value = "";
      this.isConnected = true;
      this._text = "";
      if (this.tagName === "DETAILS") this.open = false;
    }
    get textContent() { return this._text + this.children.map(c => c.textContent || "").join(""); }
    set textContent(value) { this._text = String(value); this.children = []; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
    removeAttribute(name) { delete this.attributes[name]; }
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    removeEventListener(name, handler) { if (this.listeners.get(name) === handler) this.listeners.delete(name); }
    appendChild(child) {
      child.parentNode = this;
      child.parentElement = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
      return child;
    }
    append(...children) { children.forEach(child => this.appendChild(child)); }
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
      newNode.remove();
      newNode.parentNode = this;
      newNode.parentElement = this;
      const index = this.children.indexOf(reference);
      if (index === -1) this.children.push(newNode); else this.children.splice(index, 0, newNode);
      return newNode;
    }
    querySelector(tag) {
      const attribute = /^\[([a-z0-9-]+)\]$/.exec(tag);
      const name = String(tag).toUpperCase();
      return find(this, node => attribute
        ? node.attributes?.[attribute[1]] !== undefined
        : node.tagName === name);
    }
    querySelectorAll(tag) {
      const attribute = /^\[([a-z0-9-]+)\]$/.exec(tag);
      if (!attribute) return [];
      const found = [];
      const walk = root => {
        for (const child of root.children || []) {
          if (child.attributes?.[attribute[1]] !== undefined) found.push(child);
          walk(child);
        }
      };
      walk(this);
      return found;
    }
    contains(target) {
      if (!target) return false;
      if (this === target) return true;
      return this.children.some(child => child.contains?.(target));
    }
    focus() { this.focused = true; }
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }; }
    scrollIntoView() {}
    click() {
      const event = {
        currentTarget: this,
        target: this,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      };
      const handler = this.listeners.get("click");
      if (handler) handler(event);
      if (event.defaultPrevented) return;
      const parent = this.parentNode;
      if (parent && parent.tagName === "DETAILS") setOpen(parent, !parent.open);
    }
  }

  const documentListeners = new Map();
  const document = {
    activeElement: null,
    visibilityState: "visible",
    createElement: tag => new Element(tag),
    createTextNode: value => ({ textContent: value }),
    dispatchEvent() {},
    addEventListener(name, handler) {
      if (!documentListeners.has(name)) documentListeners.set(name, new Set());
      documentListeners.get(name).add(handler);
    },
    removeEventListener(name, handler) {
      const handlers = documentListeners.get(name);
      if (handlers) handlers.delete(handler);
    },
  };

  return {
    document,
    Element,
    dispatch(name) {
      const handlers = [...(documentListeners.get(name) || [])];
      for (const handler of handlers) handler({ type: name });
    },
    flushToggles() {
      while (queuedToggles.length) queuedToggles.shift()();
    },
  };
}

// The picker reads and writes its durable preferences through localStorage.
function fakeStorage(seed = {}) {
  const entries = new Map(Object.entries(seed));
  return {
    getItem(key) { return entries.has(key) ? entries.get(key) : null; },
    setItem(key, value) { entries.set(key, String(value)); },
    removeItem(key) { entries.delete(key); },
    get length() { return entries.size; },
    key(index) { return Array.from(entries.keys())[index] ?? null; },
  };
}

function fixture(options = {}) {
  const ui = dom();
  let resolveModelWait = null;
  const bridge = {
    acpEnabled: true,
    acpStartupPending: false,
    acpEnabledForChat: () => true,
    setAcpEnabled: async () => ({ enabled: true, chatEnabled: true }),
    agentInventoryReady: true,
    agentInventoryObservedAtMs: Date.now(),
    agents: options.agents || [],
    eligibleAgents: options.eligibleAgents || options.agents || [],
    async refreshEligibleAgents() {},
    ...options.approvalBridge,
    readModelWaitPreferences: () => new Promise(resolve => { resolveModelWait = resolve; }),
    readAutoCompactPreferences: options.readAutoCompactPreferences ||
      (async () => ({ version: 2, decisions: [] })),
    ...(options.setAutoCompactPreference
      ? { setAutoCompactPreference: options.setAutoCompactPreference } : {}),
  };
  const context = {
    document: ui.document,
    __codexLinuxAcpTaskUiBridge: bridge,
    ...(options.localStorage ? { localStorage: options.localStorage } : {}),
    ...(options.sessionStorage ? { sessionStorage: options.sessionStorage } : {}),
    setTimeout: () => 1,
    clearTimeout() {},
    queueMicrotask: fn => queueMicrotask(fn),
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
  };
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new ui.Element("div");
  picker.Entry({ jsx: (_, props) => props, taskId: options.draft ? null : options.taskId || "council-task",
    projectRoot: options.projectRoot === undefined ? "/proj" : options.projectRoot, submitKey() {} }).ref(mount);

  const disclosure = () => mount.querySelector("details");
  const summaryOf = details => details.children.find(child => child.tagName === "SUMMARY");

  return {
    picker,
    mount,
    remountInline() {
      const next = new ui.Element("div");
      picker.Entry({ jsx: (_, props) => props, taskId: options.taskId || "council-task",
        projectRoot: "/proj", submitKey() {} }).ref(next);
      return next;
    },
    Element: ui.Element,
    disclosure,
    summaryOf,
    // The background redraw the preferences drive once they resolve.
    redraw() {
      if (!resolveModelWait) throw new Error("the picker never asked for the model wait preferences");
      resolveModelWait({ models: [] });
    },
    flushToggles: ui.flushToggles,
    dispatch: ui.dispatch,
    async settle() {
      for (let tick = 0; tick < 40; tick += 1) await Promise.resolve();
    },
  };
}

test("MiniMax Code usage appears and checks only when enabled for the project", async () => {
  const calls = [];
  for (const status of ["enabled", "disabled"]) {
    const f = fixture({ approvalBridge: {
      agentStates: { mcode: status },
      async checkProviderUsage({ kind }) {
        calls.push(kind);
        return { ok: true, json: { limits: [{ label: "Weekly", usedPercent: 25 }] } };
      },
    } });
    f.summaryOf(f.disclosure()).click();
    f.flushToggles();
    await f.settle();
    const card = () => find(f.mount, item => item.getAttribute?.("data-acp-provider-usage-row") === "mcode");
    if (status === "disabled") {
      assert.equal(card(), null);
      continue;
    }
    assert.match(card().textContent, /MiniMax Code/);
    find(card(), item => item.getAttribute?.("aria-label") === "Check MiniMax Code usage limits now").click();
    await f.settle();
    assert.match(card().textContent, /Weekly.*75% left/s);
  }
  assert.deepEqual(calls, ["mcode"]);
});

test("MiniMax Code shows reset countdowns and only the account fields that validate", async () => {
  const at = ms => new Date(Date.now() + ms).toISOString();
  const minute = 60_000, hour = 60 * minute, day = 24 * hour;
  const show = async (resetsAt, account) => {
    const f = fixture({ approvalBridge: {
      agentStates: { mcode: "enabled" },
      checkProviderUsage: async () => ({ ok: true, json: { limits: [{ label: "Weekly", usedPercent: 25, resetsAt }], account } }),
    } });
    f.summaryOf(f.disclosure()).click();
    f.flushToggles();
    await f.settle();
    const card = () => find(f.mount, item => item.getAttribute?.("data-acp-provider-usage-row") === "mcode");
    find(card(), item => item.getAttribute?.("aria-label") === "Check MiniMax Code usage limits now").click();
    await f.settle();
    return { text: card().textContent,
      account: find(card(), item => item.getAttribute?.("data-acp-quota-plan") != null)?.textContent ?? null };
  };
  // Half a minute of slack keeps the rounded-up label stable while the test runs.
  for (const [left, label] of [[2 * hour + 13.5 * minute, "in 2h 14m"], [3 * day + 4 * hour - minute / 2, "in 3d 4h"],
    [minute / 2, "in 1m"]]) {
    const { text, account } = await show(at(left), null);
    assert.match(text, /Resets /);
    assert.ok(text.includes(label));
    assert.equal(account, null);
  }
  const past = await show(at(-hour), { plan: "Plus", expiresAt: at(30 * day), credits: "123456789012345.5" });
  assert.match(past.text, /Reset pending/);
  assert.doesNotMatch(past.text, /Resets /);
  assert.match(past.account, /^Plan Plus · Expires .+ · Credits 123456789012345\.5$/);
  const partial = await show(null, { plan: null, expiresAt: at(-day), credits: "12,34" });
  assert.doesNotMatch(partial.text, /Reset/);
  assert.match(partial.account, /^Expired [^·]+$/);
  const unreadable = await show("soon", { plan: " ", expiresAt: "soon", credits: 12 });
  assert.doesNotMatch(unreadable.text, /Reset|Invalid/);
  assert.equal(unreadable.account, null);
});

test("round-plan approval is visible without project council roles", async () => {
  for (const projectRoot of [null, "/proj"]) {
    const f = fixture({
      projectRoot,
      approvalBridge: {
        readPlanAutoApproval: async () => ({ available: false, enabled: false }),
      },
    });
    f.summaryOf(f.disclosure()).click();
    f.flushToggles();
    await f.settle();
    const toggle = find(f.disclosure(), item => item.getAttribute?.("aria-label") === "Auto-approve ACP round plans");
    assert.ok(toggle);
    assert.equal(toggle.checked, false);
  }
});

test("eligibility rechecks replace cached warnings only for the agent being checked", async () => {
  for (const projectless of [false, true]) {
    const stale = {
      kind: "opencode", label: "OpenCode", status: "version-mismatch", eligible: false,
      cliInstalledVersion: "2.4.3", expectedCliVersion: "2.4.4", reason: "Old OpenCode version.",
    };
    const agents = [stale, { ...stale, kind: "pi", label: "Pi", reason: "Unrelated Pi warning." }];
    const eligibleAgents = [];
    let finish;
    const checkAgent = () => new Promise(resolve => { finish = resolve; });
    const f = fixture({
      projectRoot: projectless ? null : "/proj",
      agents, eligibleAgents,
      approvalBridge: {
        projectCouncilPresence: async () => ({ present: true }),
        retryAgent: checkAgent,
        checkProjectlessAgent: checkAgent,
      },
    });
    f.summaryOf(f.disclosure()).click();
    f.flushToggles();
    await f.settle();
    const card = kind => find(f.disclosure(), item => item.getAttribute?.("data-acp-agent-card") === kind);
    const action = () => find(card("opencode"), item => item.getAttribute?.("data-acp-agent-action") === "check-eligibility");
    assert.match(card("opencode").textContent, /Old OpenCode version/);

    action().click();
    await f.settle();
    assert.equal(action().disabled, true);
    const pending = card("opencode").textContent;
    assert.match(pending, /Checking eligibility…/);
    assert.match(pending, /Read checking/);
    assert.match(pending, /Writes checking/);
    assert.doesNotMatch(pending, /2\.4\.3|Old OpenCode version|Version differs/);
    assert.match(card("pi").textContent, /Unrelated Pi warning/);

    const ready = {
      ...stale, status: "ready", eligible: true, cliInstalledVersion: "2.4.4", reason: "",
      catalogRevision: "a".repeat(64), runtimeRevision: "b".repeat(64),
      modelOptions: [{ id: "fixture-model", label: "Fixture model", effortOptions: [{ id: "default", label: "Default" }] }],
      capabilities: { readOnly: true, isolatedWorktree: true },
    };
    agents[0] = ready;
    eligibleAgents.push(ready);
    finish(projectless ? { ok: true } : { refreshed: true });
    await f.settle();
    assert.match(card("opencode").textContent, /Read ready/);
    assert.match(card("opencode").textContent, /Writes available/);
    assert.doesNotMatch(card("opencode").textContent, /Checking eligibility|2\.4\.3/);
  }
});

test("a council the user closed stays closed when a redraw lands before the toggle event", async () => {
  const f = fixture();
  const opened = f.disclosure();
  assert.ok(opened, "the composer renders the council disclosure");
  const summary = f.summaryOf(opened);
  assert.ok(summary, "the council disclosure carries a summary");

  // The user opens the council and the browser reports it.
  summary.click();
  assert.equal(opened.open, true, "the browser opened the disclosure");
  f.flushToggles();
  await f.settle();

  // The user closes it again. The browser queues the toggle event, but a
  // background redraw was already waiting and lands first.
  summary.click();
  assert.equal(opened.open, false, "the browser closed the disclosure");
  await f.settle();

  f.redraw();
  await f.settle();
  f.flushToggles();

  const after = f.disclosure();
  assert.ok(after, "the redraw kept the council disclosure");
  assert.notEqual(after, opened, "the redraw rebuilt the disclosure");
  assert.equal(after.open, false, "the panel the user closed stayed closed");
});

test("a council the user opened is not collapsed by a redraw", async () => {
  const f = fixture();
  const disclosure = f.disclosure();
  const summary = f.summaryOf(disclosure);

  summary.click();
  assert.equal(disclosure.open, true, "the browser opened the disclosure");
  await f.settle();

  f.redraw();
  await f.settle();
  f.flushToggles();

  const after = f.disclosure();
  assert.ok(after, "the redraw kept the council disclosure");
  assert.equal(after.open, true, "the panel the user opened stayed open");
});

test("draft Workbench binding survives a renderer reload in the same project and window", () => {
  const sessionStorage = fakeStorage();
  const first = fixture({ draft: true, sessionStorage });
  const id = first.picker.getDraftWorkbenchId();
  assert.ok(id);
  const reloaded = fixture({ draft: true, sessionStorage });
  assert.equal(reloaded.picker.getDraftWorkbenchId() === id, true);
  const otherProject = fixture({ draft: true, sessionStorage, projectRoot: "/other" });
  assert.equal(otherProject.picker.mountTaskPicker(id, new otherProject.Element("div"), { draft: true }), null);
  const otherWindow = fixture({ draft: true, sessionStorage: fakeStorage() });
  assert.equal(otherWindow.picker.getDraftWorkbenchId() === id, false);
});

test("each Classic council keeps its own title when two copies redraw", async () => {
  const f = fixture({ localStorage: fakeStorage({ "codex-linux-acp-council-layout-v1": "classic" }) });
  const workbench = new f.Element("div");
  workbench.setAttribute("data-codex-acp-workbench", "");
  f.picker.mountTaskPicker("council-task", workbench, { open: true });

  const findTitle = root => find(root, child => child.hasAttribute?.("data-acp-picker-summary-title"));
  const inline = f.disclosure();
  f.summaryOf(inline).click();
  f.flushToggles();
  await f.settle();
  f.redraw();
  await f.settle();
  f.flushToggles();

  const inlineTitle = findTitle(f.mount);
  const workbenchTitle = findTitle(workbench);
  assert.ok(inlineTitle && workbenchTitle);
  f.summaryOf(f.disclosure()).click();
  f.flushToggles();
  const inlineActionBar = find(f.mount, child => child.hasAttribute?.("data-acp-classic-action-bar"));
  assert.equal(inlineActionBar === null, true);
  assert.equal(findTitle(f.disclosure()) === inlineTitle, true);
  assert.equal(findTitle(workbench) === workbenchTitle, true);
});

test("the Workbench copy keeps a collapse the browser no longer reports", async () => {
  const f = fixture();
  const workbench = new f.Element("div");
  workbench.setAttribute("data-codex-acp-workbench", "");
  const reported = [];
  f.picker.mountTaskPicker("council-task", workbench, {
    open: true,
    onOpenChange: open => reported.push(open),
  });
  const copy = workbench.querySelector("details");
  assert.ok(copy, "the Workbench renders its own council copy");
  assert.equal(copy.open, true, "the Workbench copy starts open");

  // The user closes the Workbench copy.
  const summary = f.summaryOf(copy);
  summary.click();
  assert.equal(copy.open, false, "the browser closed the Workbench copy");
  await f.settle();
  assert.deepEqual(reported, [false], "the collapse reached the Workbench state");

  // A redraw replaces the element, so the browser drops the queued toggle.
  f.redraw();
  await f.settle();
  f.flushToggles();

  const after = workbench.querySelector("details");
  assert.ok(after, "the redraw kept the Workbench copy");
  assert.equal(after.open, false, "the Workbench copy stayed closed");
  assert.deepEqual(reported, [false], "the dropped toggle did not report the state again");
});

// The picker polls the host for the current grant status and redraws the
// panel from it every fifteen seconds. A poll that reports the same status has
// nothing new to show, so it must not rebuild the DOM; a poll that reports a
// different status, or a check that failed, must redraw as it always did.
function grantStatus(extra) {
  return Object.assign({
    threadId: "grant-task",
    turnId: "turn-1",
    state: "active",
    observedAt: new Date().toISOString(),
    agents: [{ kind: "codex", modelId: "model-1", effortId: "effort-1",
      targetMode: "read-only", accessMode: "ordinary" }],
    diagnostics: [],
    trustedHost: null,
    trustedHosts: [],
  }, extra);
}

function grantFixture() {
  const ui = dom();
  const timers = [];
  let status = grantStatus();
  let failure = null;
  const bridge = {
    acpEnabled: true,
    acpStartupPending: false,
    acpEnabledForChat: () => true,
    setAcpEnabled: async () => ({ enabled: true, chatEnabled: true }),
    agentInventoryReady: true,
    agentInventoryObservedAtMs: Date.now(),
    agents: [],
    eligibleAgents: [],
    async refreshEligibleAgents() {},
    readModelWaitPreferences: () => new Promise(() => {}),
    async readAutoCompactPreferences() { return { version: 2, decisions: [] }; },
    async getGrantStatus() {
      if (failure) throw failure;
      return JSON.parse(JSON.stringify(status));
    },
  };
  const context = {
    document: ui.document,
    __codexLinuxAcpTaskUiBridge: bridge,
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout() {},
    queueMicrotask: fn => queueMicrotask(fn),
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
  };
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new ui.Element("div");
  picker.Entry({ jsx: (_, props) => props, taskId: "grant-task", projectRoot: "/proj", submitKey() {} }).ref(mount);

  return {
    picker,
    mount,
    panel: () => mount.querySelector("details"),
    accessStatus: () => mount.querySelector("[data-acp-current-access]"),
    async settle() { for (let tick = 0; tick < 25; tick += 1) await Promise.resolve(); },
    // The fifteen second grant poll is the timer the picker schedules; the
    // test fires it instead of waiting for it.
    async poll() {
      const timer = timers.filter(entry => entry.delay === 15000).pop();
      assert.ok(timer, "the picker scheduled a grant poll");
      timers.length = 0;
      timer.fn();
      await this.settle();
    },
    report(next) { status = next; },
    failWith(error) { failure = error; },
  };
}

test("a poll that reports the same grant status does not rebuild the panel", async () => {
  const f = grantFixture();
  await f.settle();
  const before = f.panel();
  assert.ok(before, "the picker rendered a panel");

  // The host restates the same grant with a fresh observation time. The
  // observation is freshness, not content, so the panel stays as it is.
  f.report(grantStatus());
  await f.poll();
  assert.equal(f.panel(), before, "an unchanged grant status did not rebuild the panel");
  assert.ok(f.accessStatus(), "the panel still shows the current access");
});

test("a poll that reports a different grant status rebuilds the panel", async () => {
  const f = grantFixture();
  await f.settle();
  const before = f.panel();
  assert.ok(before, "the picker rendered a panel");

  f.report(grantStatus({ state: "none", agents: [] }));
  await f.poll();
  assert.notEqual(f.panel(), before, "a changed grant status rebuilt the panel");
});

test("a failed grant check still redraws the panel", async () => {
  const f = grantFixture();
  await f.settle();
  const before = f.panel();
  assert.ok(before, "the picker rendered a panel");

  f.failWith(new Error("Current access could not be confirmed"));
  await f.poll();
  assert.notEqual(f.panel(), before, "a failed grant check redrew the panel");
  assert.match(f.accessStatus().textContent, /not confirmed/, "the failed check shows the error");
});

// A preference read can be in flight while the owner saves a decision from the
// always-enabled control. The read's older snapshot must not overwrite the
// completed save.
test("a preference load that started before a completed save cannot restore the pre-save snapshot", async () => {
  const taskId = "auto-compact-task";
  const catalogRevision = "a".repeat(64);
  const runtimeRevision = "b".repeat(64);
  const modelOptions = [{ id: "test-model", label: "Test model",
    effortOptions: [{ id: "high", label: "High" }] }];
  const agent = { kind: "mcode", label: "MiniMax Code", eligible: true, status: "ready",
    catalogRevision, runtimeRevision, modelOptions,
    capabilities: { autoCompact: { supported: true, defaultOn: true,
      availability: "supported", basis: "verified-occupancy", reason: null,
      models: { "test-model": { decision: "absent", enabled: true, source: "default-on" } } } } };
  const storage = fakeStorage({ "codex-linux-acp-turn-picker-drafts-v1": JSON.stringify({
    [taskId]: { savedAt: Date.now(), selected: ["mcode"],
      configs: [["mcode", { modelId: "test-model", effortId: "high",
        catalogRevision, runtimeRevision }]] } }) });
  const loads = [];
  const savedOff = { kind: "mcode", modelId: "test-model", enabled: false };
  const f = fixture({ taskId, agents: [agent], localStorage: storage,
    readAutoCompactPreferences: () => new Promise(resolve => loads.push(resolve)),
    setAutoCompactPreference: async () => ({ version: 2, decisions: [savedOff] }) });
  await f.settle();
  assert.equal(loads.length, 1, "the first preference load starts");
  loads[0]({ version: 2, decisions: [] });
  await f.settle();

  const control = () => find(f.mount, node => node.attributes &&
    node.attributes["data-acp-auto-compact"] !== undefined);
  assert.ok(control(), "the Auto-compact control renders for the selected agent");
  const checkbox = () => find(control(), node => node.tagName === "INPUT");
  assert.equal(checkbox().disabled, false);
  assert.equal(checkbox().checked, true, "the audited route default is on");

  // A background refresh starts, then the owner saves an explicit off before
  // the refresh resolves.
  f.dispatch("visibilitychange");
  await f.settle();
  assert.equal(loads.length, 2, "the background refresh read is in flight");
  checkbox().checked = false;
  checkbox().listeners.get("change")({ currentTarget: checkbox(), target: checkbox() });
  await f.settle();
  assert.equal(control().getAttribute("data-acp-auto-compact-decision"), "opt-out");
  assert.equal(checkbox().checked, false, "the completed save shows Off");

  // The older read lands with the pre-save (absent) decision list.
  loads[1]({ version: 2, decisions: [] });
  await f.settle();
  assert.equal(checkbox().checked, false,
    "a load that started before the save cannot restore the pre-save snapshot");
  assert.equal(control().getAttribute("data-acp-auto-compact-decision"), "opt-out");
});

// Exported so a failing fixture can be driven from a scratch script.
module.exports = { fixture, grantFixture };

test("the approval change uses the checkbox that fired in either picker placement", async () => {
  const revision = "00000000-0000-4000-8000-000000000001";
  let saved = true;
  let disables = 0;
  const f = fixture({ approvalBridge: {
    readPlanAutoApproval: async () => ({ available: true, enabled: saved, revision }),
    disablePlanAutoApproval: async request => {
      assert.equal(request.expectedRevision, revision);
      disables++;
      saved = false;
      return { disabled: true, revision };
    },
  } });
  await f.settle();
  const workbench = new f.Element("div");
  workbench.setAttribute("data-codex-acp-workbench", "");
  f.picker.mountTaskPicker("council-task", workbench, { open: true });
  const inline = f.remountInline();
  await f.settle();
  const checkbox = mount => find(mount, node => node.getAttribute?.("data-acp-focus") === "auto-approve-plans");
  assert.ok(checkbox(inline)?.checked);
  const target = checkbox(workbench);
  assert.ok(target?.checked);
  target.checked = false;
  target.listeners.get("change")({ currentTarget: target, target });
  await f.settle();
  assert.equal(disables, 1);
  assert.equal(saved, false);
  assert.equal(checkbox(inline)?.checked === true, false);
  assert.equal(checkbox(workbench)?.checked === true, false);
});

test("hidden picker ancestors suppress grant refresh until visible again", async () => {
  let grantReads = 0;
  const f = fixture({
    approvalBridge: {
      async getGrantStatus() {
        grantReads += 1;
        return grantStatus();
      },
    },
  });
  await f.settle();
  const initialReads = grantReads;

  const panel = new f.Element("div");
  f.mount.parentNode = panel;
  panel.style = { display: "none" };
  f.dispatch("visibilitychange");
  await f.settle();
  assert.equal(grantReads, initialReads, "hidden ancestor skips grant refresh on visibilitychange");

  panel.style = { display: "" };
  f.dispatch("visibilitychange");
  await f.settle();
  assert.equal(grantReads, initialReads + 1, "visible ancestor runs grant refresh on visibilitychange");
});

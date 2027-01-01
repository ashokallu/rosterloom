"use strict";

// Bounded settlement for selected-council Send waits. Uses controllable
// fake timers: a stalled prepare must time out without submitting, a late
// intent must be aborted, a stalled commit must settle UNKNOWN and later
// reconcile, and a newer Send must never be overwritten by an older result.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTurnPickerFactory } = require("./patch.js");

const MODEL = "muse-spark-1.3-contributor";
const revision = "a".repeat(64);

function find(root, predicate) {
  for (const child of root.children || []) {
    if (predicate(child)) return child;
    const nested = find(child, predicate);
    if (nested) return nested;
  }
  return null;
}

// Access is never preselected. Check Sandboxed and its read-only workspace on
// the one rendered choice, through the same controls the owner uses.
function chooseSandboxed(mount) {
  const check = (root, name, value) => {
    const input = () => find(root(), (n) => n.attributes?.[name] === value);
    assert.ok(input(), `${name} offers ${value}`);
    assert.equal(input().disabled, false, `${name} can select ${value}`);
    input().checked = true; input().fire("change");
    assert.equal(input()?.checked, true, `${name} keeps ${value} selected`);
  };
  check(() => mount, "data-acp-trusted-host-choice", "read-only");
  check(() => find(mount, (n) => n.attributes?.["data-acp-mode-workspace"] === "sandboxed"),
    "data-acp-writer-target-choice", "read-only");
}

function fixture() {
  const events = new Map();
  const document = { visibilityState: "visible", activeElement: null,
    addEventListener: (name, callback) => events.set(name, callback),
    dispatchEvent: (event) => events.get(event.type)?.(event),
    createElement: (tag) => new Element(tag), createTextNode: (textContent) => ({ textContent, parentNode: null }) };
  class Element {
    constructor(tag) {
      // Tree links stay out of assertion diffs, which would otherwise walk them.
      Object.defineProperties(this, {
        parentNode: { value: null, writable: true, enumerable: false },
        children: { value: [], writable: true, enumerable: false },
      });
      this.tagName = tag; this.attributes = {}; this.listeners = {}; this.style = {};
      this.isConnected = true; this.disabled = false; this.value = ""; this._text = "";
    }
    set textContent(text) { this.replaceChildren(); this._text = String(text); }
    get textContent() { return this._text + this.children.map((n) => n.textContent).join(""); }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); }
    removeAttribute(name) { delete this.attributes[name]; }
    // A node has one parent, as in a real DOM: inserting it again moves it.
    insertBefore(child, reference) {
      child.parentNode?.removeChild(child);
      const index = this.children.indexOf(reference);
      this.children.splice(index === -1 ? this.children.length : index, 0, child);
      child.parentNode = this;
      return child;
    }
    appendChild(child) { return this.insertBefore(child, null); }
    append(...children) { children.forEach((child) => this.appendChild(child)); }
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index === -1) throw new Error("The node to be removed is not a child of this node");
      this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    }
    remove() { this.parentNode?.removeChild(this); }
    replaceChildren(...children) { this._text = ""; for (const child of [...this.children]) this.removeChild(child); this.append(...children); }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    querySelector(selector) { const name = /^\[([a-z0-9-]+)\]$/.exec(selector)?.[1]; return find(this, (n) => name ? n.attributes?.[name] !== undefined : n.tagName === selector); }
    querySelectorAll() { const nodes = []; const visit = (root) => { for (const child of root.children || []) { if (child.attributes?.["data-acp-focus"]) nodes.push(child); visit(child); } }; visit(this); return nodes; }
    contains(target) { return this === target || this.children.some((n) => n.contains?.(target)); }
    focus() { document.activeElement = this; }
    fire(name) { this.listeners[name]?.({ currentTarget: this }); }
  }
  const agent = { kind: "muse", label: "Muse", eligible: true, status: "ready",
    runtimeRevision: revision, catalogRevision: revision,
    modelOptions: [{ id: MODEL, label: "Muse", effortOptions: [{ id: "max", label: "max" }] }],
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
  // Controllable timers: bounded waits register here; tests fire them.
  const timers = [];
  let timerSeq = 0;
  const fakeSetTimeout = (fn, ms) => { const id = ++timerSeq; timers.push({ id, fn, ms }); return id; };
  const fakeClearTimeout = id => { const i = timers.findIndex(t => t.id === id); if (i >= 0) timers.splice(i, 1); };
  const fireTimers = () => { const due = timers.splice(0); for (const t of due) t.fn(); };
  const pendingTimers = () => timers.length;
  // Controllable host: stalled by default, tests resolve manually.
  const calls = { prepare: 0, commit: 0, abort: [], submit: 0 };
  const deferred = { prepare: [], commit: [] };
  const hostState = { stallAbort: false };
  const bridge = { agentInventoryReady: true, agentInventoryObservedAtMs: Date.now(),
    agents: [agent], eligibleAgents: [{ kind: "muse", label: "Muse" }],
    async refreshEligibleAgents() {},
    prepareGrant(request) {
      calls.prepare += 1;
      return new Promise((resolve, reject) => deferred.prepare.push({ resolve, reject }));
    },
    grantCommit() {
      calls.commit += 1;
      return new Promise((resolve, reject) => deferred.commit.push({ resolve, reject }));
    },
    abortGrant(request) {
      calls.abort.push(request);
      return hostState.stallAbort ? new Promise(() => {}) : Promise.resolve();
    } };
  const context = { document, __codexLinuxAcpTaskUiBridge: bridge,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } } };
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new Element("div");
  picker.Entry({ jsx: (_, props) => props, taskId: "muse-picker", submitKey() {} }).ref(mount);
  const select = () => { const box = find(mount, (n) => n.tagName === "input" && n.value === "muse"); box.checked = true; box.fire("change"); };
  const send = picker.wrap(async () => { calls.submit += 1; return { threadId: "muse-picker", turnId: "picker-turn" }; }, "muse-picker");
  const resolvePrepare = (intentId = "intent-1") => {
    // Resolve every outstanding prepare: stale ones (already timed out)
    // must be aborted by the late path; the current one proceeds.
    let n = 0;
    while (deferred.prepare.length) deferred.prepare.shift().resolve({ prepared: true, intentId: intentId + "-" + (n++) });
  };
  const resolveCommit = (value = { committed: true, threadId: "muse-picker", turnId: "picker-turn" }) => {
    while (deferred.commit.length) deferred.commit.shift().resolve(value);
  };
  const rejectCommit = (message = "host refused") => { const d = deferred.commit.shift(); d.reject(new Error(message)); };
  return { mount, picker, select, send, calls, deferred, hostState, fireTimers, pendingTimers, resolvePrepare, resolveCommit, rejectCommit };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("stalled council prepare times out without submitting, then a fresh Send succeeds", async () => {
  const f = fixture();
  f.select();
  chooseSandboxed(f.mount);
  const first = f.send();
  const firstOutcome = first.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  assert.equal(f.calls.prepare, 1, "prepare started");
  assert.ok(f.pendingTimers() >= 1, "a deadline is registered");
  f.fireTimers();
  const outcome = await firstOutcome;
  assert.ok(outcome.startsWith("rejected:"));
  assert.match(outcome, /timed out/);
  assert.equal(f.calls.submit, 0, "prompt was never submitted");
  assert.ok(f.mount.textContent.includes("timed out"), "UI names the timeout");
  // The composer is not locked: a fresh Send drives a new prepare.
  const second = f.send();
  const secondOutcome = second.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  assert.equal(f.calls.prepare, 2, "fresh Send prepares again");
  f.resolvePrepare("intent-2");
  await tick();
  assert.equal(f.deferred.commit.length, 1, "the fresh Send reaches its commit");
  f.resolveCommit();
  assert.equal(await secondOutcome, "settled");
  assert.equal(f.calls.submit, 1);
  assert.equal(f.calls.commit, 1);
});

test("late successful prepare is aborted after the timeout settles", async () => {
  const f = fixture();
  f.select();
  chooseSandboxed(f.mount);
  const pending = f.send();
  const outcome = pending.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  assert.equal(f.calls.prepare, 1);
  f.fireTimers();
  assert.ok((await outcome).startsWith("rejected:"), "timeout settles first");
  // The host eventually answers: the intent must be retired, never kept.
  f.resolvePrepare("intent-late");
  await tick();
  assert.equal(f.calls.abort.length, 1);
  assert.equal(f.calls.abort[0].intentId, "intent-late-0");
  assert.equal(f.calls.submit, 0);
});

test("stalled commit settles UNKNOWN, then reconciles a late success against thread/turn", async () => {
  const f = fixture();
  f.select();
  chooseSandboxed(f.mount);
  const pending = f.send();
  await tick();
  f.resolvePrepare("intent-1");
  await tick();
  assert.equal(f.calls.submit, 1, "native submit ran before commit");
  assert.equal(f.calls.commit, 1, "commit started");
  f.fireTimers();
  const result = await pending;
  assert.equal(result.threadId, "muse-picker", "composer settles with the submit result");
  assert.ok(f.mount.textContent.includes("still being confirmed"), "UI reports UNKNOWN, not absent");
  assert.equal(f.calls.commit, 1, "no duplicate commit");
  // Late success with exact identities reconciles into the current UI.
  f.resolveCommit({ committed: true, threadId: "muse-picker", turnId: "picker-turn" });
  await tick();
  assert.ok(f.mount.textContent.includes("Late confirmation"), "late grant is confirmed visibly");
  // No abandoned intent is aborted after a committed late result.
  assert.equal(f.calls.abort.length, 0);
});

test("late refused commit updates the note and aborts the intent", async () => {
  const f = fixture();
  f.select();
  chooseSandboxed(f.mount);
  const pending = f.send();
  await tick();
  f.resolvePrepare("intent-1");
  await tick();
  f.fireTimers();
  await pending;
  assert.ok(f.mount.textContent.includes("still being confirmed"));
  f.resolveCommit({ error: "grant refused late" });
  await tick();
  assert.ok(f.mount.textContent.includes("could not be confirmed"), "refusal is visible");
  assert.ok(f.calls.abort.some(req => req.intentId === "intent-1-0"), "refused intent is aborted");
});

test("a newer follow-up Send is never overwritten by the older late result", async () => {
  const f = fixture();
  f.select();
  chooseSandboxed(f.mount);
  const first = f.send();
  await tick();
  f.resolvePrepare("intent-1");
  await tick();
  f.fireTimers();
  await first;
  assert.ok(f.mount.textContent.includes("still being confirmed"), "first Send settled UNKNOWN");
  // Second Send drives a fresh generation to completion first.
  const second = f.send();
  const secondOutcome = second.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  assert.equal(f.calls.prepare, 2);
  f.resolvePrepare("intent-2");
  await tick();
  assert.equal(f.deferred.commit.length, 2, "the older commit is still outstanding");
  f.deferred.commit.pop().resolve({ committed: true, threadId: "muse-picker", turnId: "picker-turn" });
  assert.equal(await secondOutcome, "settled");
  assert.ok(f.mount.textContent.includes("ACP access granted"), "second Send owns the UI");
  // The older commit lands late and must be dropped as superseded.
  assert.equal(f.deferred.commit.length, 1);
  f.resolveCommit({ committed: true, threadId: "muse-picker", turnId: "picker-turn" });
  await tick();
  assert.ok(f.mount.textContent.includes("ACP access granted"), "newer outcome is preserved");
  assert.ok(!f.mount.textContent.includes("Late confirmation"), "stale result does not overwrite");
});

test("stalled cleanup abort never holds the composer's promise", async () => {
  const f = fixture();
  f.select();
  chooseSandboxed(f.mount);
  // Stall the cleanup path: submit throws, then finally aborts.
  f.hostState.stallAbort = true;
  let submitCalls = 0;
  const wrapped = f.picker.wrap(async () => { submitCalls += 1; throw new Error("submit failed"); }, "muse-picker");
  const pending = wrapped();
  const outcome = pending.then(() => "settled", (error) => "rejected:" + error.message);
  await tick();
  f.resolvePrepare("intent-1");
  await tick();
  assert.equal(submitCalls, 1);
  assert.equal(f.calls.abort.length, 1, "cleanup asked the host to abort and is still waiting");
  f.fireTimers();
  const settled = await Promise.race([outcome, tick().then(() => "still waiting")]);
  assert.ok(settled.startsWith("rejected:submit failed"), "composer settles despite stalled cleanup");
});

"use strict";

// Turn-picker Rebind checkout regressions: a missing local checkout offers an
// explicit rebind, blocks the council Send, and never sends or reapplies access.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { acpTurnPickerFactory } = require("./turn-picker.js");

const REVISION = "a".repeat(64);
const TASK = "rebind-picker-task";
const OLD = "/work/old-checkout";
const NEW = "/work/new-checkout";

function findAll(root, predicate, out = []) {
  for (const child of root.children || []) {
    if (predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}
const find = (root, predicate) => findAll(root, predicate)[0] ?? null;

function createDom() {
  class Element {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = {};
      this.listeners = new Map();
      this.style = {};
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.isConnected = true;
      this._text = "";
      if (this.tagName === "DETAILS") this.open = false;
    }
    get textContent() { return this._text + this.children.map(c => c.textContent || "").join(""); }
    set textContent(value) { this._text = String(value); this.children = []; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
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
    querySelector(selector) {
      const attr = /^\[([a-z0-9-]+)\]$/.exec(selector);
      const name = String(selector).toUpperCase();
      return find(this, node => attr ? node.attributes?.[attr[1]] !== undefined : node.tagName === name);
    }
    querySelectorAll(selector) {
      const attr = /^\[([a-z0-9-]+)\]$/.exec(selector);
      if (!attr) return [];
      return findAll(this, node => node.attributes?.[attr[1]] !== undefined);
    }
    contains(target) { return this === target || this.children.some(child => child.contains?.(target)); }
    focus() { document.activeElement = this; }
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }; }
    scrollIntoView() {}
    fire(name, fields = {}) {
      const handler = this.listeners.get(name);
      if (handler) handler({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {}, ...fields });
    }
    click() { this.fire("click"); }
  }
  const document = {
    activeElement: null,
    visibilityState: "visible",
    createElement: tag => new Element(tag),
    createTextNode: value => ({ textContent: value }),
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  return { document, Element };
}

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

const gone = root => ({ error: `ENOENT: no such file or directory, realpath '${root}'` });

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function fixture({ folders = [OLD, NEW], bridge: overrides = {}, scope = "project", taskId = TASK, root = OLD } = {}) {
  const ui = createDom();
  const existing = new Set(folders);
  const calls = { rebind: [], prepare: [], council: [], presence: [], commit: [], projectRoots: [] };
  let sends = 0;
  const agent = { kind: "codex-acp", label: "Codex", capabilities: { sessionEffort: true }, eligible: true,
    status: "ready", catalogRevision: REVISION, runtimeRevision: REVISION,
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    modelOptions: [{ id: "model", label: "Model", effortOptions: [{ id: "medium", label: "Medium" }] }] };
  const bridge = {
    acpEnabled: true, acpStartupPending: false, acpEnabledForChat: () => true,
    agentInventoryReady: true, agentInventoryObservedAtMs: Date.now(),
    agents: [agent], eligibleAgents: [{ kind: agent.kind, label: agent.label }],
    async refreshEligibleAgents() {},
    async readModelWaitPreferences() { return { models: [] }; },
    async readAutoCompactPreferences() { return { version: 2, decisions: [] }; },
    setAgentProjectRoot(value) { calls.projectRoots.push(value); },
    async projectCouncilPresence({ projectRoot }) {
      calls.presence.push(projectRoot);
      return existing.has(projectRoot) ? { present: true, gitCheckout: true } : gone(projectRoot);
    },
    async loadCouncilDefaults({ projectRoot }) { calls.council.push(projectRoot); return { error: "no policy" }; },
    async prepareGrant(params) {
      calls.prepare.push(structuredClone(params));
      return existing.has(params.projectRoot) ? { prepared: true, intentId: "intent" } : gone(params.projectRoot);
    },
    async grantCommit({ threadId, turnId }) { calls.commit.push(turnId); return { committed: true, threadId, turnId }; },
    async abortGrant() {},
    async rebindCheckout(params) { calls.rebind.push(structuredClone(params)); return { ok: true, projectRoot: params.projectRoot }; },
    ...overrides,
  };
  const context = {
    document: ui.document, __codexLinuxAcpTaskUiBridge: bridge, localStorage: fakeStorage(),
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
    clearTimeout, queueMicrotask: fn => queueMicrotask(fn),
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    crypto: webcrypto,
  };
  context.globalThis = context;
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new ui.Element("div");
  const compose = projectRoot => picker.Entry({ jsx: (_, props) => props, taskId, projectRoot,
    projectScope: scope, submitKey() {} }).ref(mount);
  compose(root);
  const f = {
    picker, mount, existing, calls, compose, document: ui.document,
    get sends() { return sends; },
    async settle() { for (let tick = 0; tick < 60; tick += 1) await Promise.resolve(); },
    send() { return picker.wrap(async () => { sends += 1; return { threadId: taskId, turnId: "turn-1" }; }, taskId)(); },
    panel() { return find(mount, node => node.hasAttribute?.("data-acp-rebind")); },
    byFocus(token) { return find(mount, node => node.getAttribute?.("data-acp-focus") === token); },
    selected() { return find(mount, node => node.tagName === "INPUT" && node.value === "codex-acp")?.checked; },
    async press(name) { const button = f.byFocus("rebind:" + name); assert.ok(button, name); button.click(); await f.settle(); },
    async selectAgent() {
      const toggle = find(mount, node => node.tagName === "INPUT" && node.value === "codex-acp");
      toggle.checked = true; toggle.fire("change"); await f.settle();
      for (const [field, value] of [["model", "model"], ["effort", "medium"]]) {
        const select = f.byFocus("codex-acp:" + field);
        select.value = value; select.fire("change"); await f.settle();
      }
      // A new choice has no access until it is ticked.
      await f.tickSandbox();
    },
    accessBoxes() {
      return ["data-acp-trusted-host-choice", "data-acp-writer-target-choice"]
        .map(attribute => find(mount, node => node.getAttribute?.(attribute) === "read-only"));
    },
    async tickSandbox() {
      for (const index of [0, 1]) {
        const box = f.accessBoxes()[index];
        assert.ok(box);
        box.checked = true; box.fire("change"); await f.settle();
      }
    },
    async type(value) {
      if (!f.byFocus("rebind:checkout-path")) await f.press("open");
      const input = f.byFocus("rebind:checkout-path");
      input.value = value; input.fire("input");
      await f.press("review");
    },
  };
  return f;
}

test("a missing checkout offers recovery without opening the council", async () => {
  const f = fixture({ folders: [NEW] });
  await f.settle();
  assert.ok(f.panel().hasAttribute("data-acp-rebind-missing"));
  assert.match(f.panel().textContent, /Checkout folder not found.*\/work\/old-checkout/);
  assert.equal(f.calls.rebind.length, 0);
});

test("reviewed checkout keyboard focus in classic", async () => {
  const f = fixture();
  await f.settle();
  const section = f.panel().parentNode;
  assert.equal(section.getAttribute("data-acp-access-group"), "checkout");
  assert.ok(section.hasAttribute("data-acp-advanced-view"));
  await f.press("open");
  const input = f.byFocus("rebind:checkout-path");
  input.value = NEW;
  input.fire("input");
  input.fire("keydown", { key: "Enter" });
  await f.settle();
  assert.ok(f.byFocus("rebind:confirm"));
  assert.equal(f.document.activeElement === f.byFocus("rebind:confirm"), true);
  await f.press("back");
  f.byFocus("rebind:checkout-path").fire("keydown", { key: "Escape" });
  await f.settle();
  assert.equal(f.document.activeElement === f.byFocus("rebind:open"), true);
});

test("a missing checkout can be rebound with ACP off", async () => {
  const f = fixture({ folders: [NEW], bridge: { acpEnabled: false, acpEnabledForChat: () => false } });
  await f.settle();
  assert.ok(f.panel().hasAttribute("data-acp-rebind-missing"));
  await f.type(NEW);
  await f.press("confirm");
  assert.equal(f.calls.rebind.length, 1);
  assert.equal(f.calls.prepare.length, 0);
  assert.equal(f.calls.council.length, 0);
});

test("other host refusals, projectless, remote and new chats offer no missing recovery", async () => {
  const refused = fixture({ bridge: { projectCouncilPresence: async () => ({ error: "symbolic links are not allowed in x" }) } });
  const projectless = fixture({ folders: [], scope: "projectless" });
  const remote = fixture({ folders: [], scope: null, root: null });
  const draft = fixture({ folders: [], scope: null, taskId: null });
  for (const f of [refused, projectless, remote, draft]) await f.settle();
  assert.equal(refused.panel().hasAttribute("data-acp-rebind-missing"), false);
  for (const f of [projectless, remote, draft]) assert.equal(f.panel(), null);
});

test("the normal entry sits in its own Advanced-only checkout section", async () => {
  const f = fixture();
  await f.settle();
  const section = f.panel().parentNode;
  assert.equal(section.getAttribute("data-acp-access-group"), "checkout");
  assert.ok(section.hasAttribute("data-acp-advanced-view"));
  assert.equal(find(section, node => node.tagName === "LEGEND").textContent, "Checkout folder");
  await f.press("open");
  assert.equal(f.panel().parentNode.getAttribute("data-acp-access-group"), "checkout");
});

test("a Send after the folder disappears is blocked with a discoverable recovery", async () => {
  const f = fixture();
  await f.settle();
  await f.selectAgent();
  f.existing.delete(OLD);
  await assert.rejects(f.send(), /checkout folder was not found/);
  await f.settle();
  assert.equal(f.sends, 0);
  assert.equal(f.calls.commit.length, 0);
  assert.equal(f.selected(), true);
  assert.ok(f.panel().hasAttribute("data-acp-rebind-missing"));
});

test("a confirmed rebind keeps the draft, reloads policy and authorizes only the new root", async () => {
  const f = fixture();
  await f.settle();
  await f.selectAgent();
  f.existing.delete(OLD);
  await assert.rejects(f.send());
  await f.settle();
  const prepared = f.calls.prepare.length;
  await f.type(NEW + "/");
  assert.match(f.panel().textContent, /From \/work\/old-checkout.*To \/work\/new-checkout/);
  assert.equal(f.calls.rebind.length, 0, "review is not confirmation");
  await f.press("confirm");
  assert.equal(f.panel().parentNode.getAttribute("data-acp-access-group"), null, "recovery result is not Advanced-only");
  assert.deepEqual(f.calls.rebind, [{ threadId: TASK, previousProjectRoot: OLD, projectRoot: NEW }]);
  assert.match(f.panel().textContent, /Checkout rebound to \/work\/new-checkout/);
  assert.equal(f.calls.council.at(-1), NEW);
  assert.equal(f.calls.projectRoots.at(-1), NEW);
  assert.equal(f.calls.prepare.length, prepared, "no automatic grant");
  assert.equal(f.sends, 0, "no automatic Send");
  assert.equal(f.selected(), true);

  f.compose(OLD); // a composer still holding the old pathname
  await f.settle();
  assert.deepEqual(f.accessBoxes().map(box => !!box.checked), [false, false]);
  await assert.rejects(f.send(), /no access mode selected/);
  await f.tickSandbox();
  await f.send();
  assert.equal(f.calls.prepare.at(-1).projectRoot, NEW);
  assert.deepEqual(f.calls.prepare.at(-1).trustedHosts, []);
  assert.equal(f.sends, 1);
});

test("typed paths must be a different absolute folder", async () => {
  const f = fixture({ folders: [NEW] });
  await f.settle();
  for (const [value, message] of [["relative/path", /full path/], [OLD + "/", /saved folder/]]) {
    await f.type(value);
    assert.match(f.panel().textContent, message);
    assert.equal(f.byFocus("rebind:confirm"), null);
  }
  assert.equal(f.calls.rebind.length, 0);
});

test("unavailable, refused, unconfirmed and thrown rebinds leave the chat unchanged", async () => {
  const cases = [
    [undefined, /unavailable in this Desktop runtime/],
    [async () => ({ ok: false, error: "Choose a Git checkout root" }), /Choose a Git checkout root/],
    [async () => ({ ok: true }), /did not confirm the new folder/],
    [async () => { throw new Error("private detail"); }, /did not answer/],
  ];
  for (const [rebindCheckout, message] of cases) {
    const f = fixture({ folders: [NEW], bridge: { rebindCheckout } });
    await f.settle();
    await f.type(NEW);
    await f.press("confirm");
    assert.match(f.panel().textContent, message);
    assert.doesNotMatch(f.panel().textContent, /private detail|Checkout rebound/);
    assert.ok(f.panel().hasAttribute("data-acp-rebind-missing"));
    assert.ok(f.byFocus("rebind:confirm"), "retry is possible");
    assert.equal(f.calls.projectRoots.includes(NEW), false);
  }
});

test("the folder chooser handles cancel, refusal and a valid pick", async () => {
  const replies = [{ canceled: true }, { error: "The picked folder could not be validated" },
    { canceled: false, valid: true, kind: "workspace", path: NEW }];
  const f = fixture({ folders: [NEW], bridge: { chooseFolder: async () => replies.shift() } });
  await f.settle();
  await f.press("open");
  await f.press("choose");
  assert.match(f.panel().textContent, /canceled/);
  await f.press("choose");
  assert.match(f.panel().textContent, /type the full path/);
  await f.press("choose");
  assert.ok(f.byFocus("rebind:confirm"));
  assert.equal(f.calls.rebind.length, 0);
});

test("a pending rebind runs once and pauses Send", async () => {
  const reply = deferred();
  let requests = 0;
  const f = fixture({ folders: [NEW], bridge: { rebindCheckout: () => { requests += 1; return reply.promise; } } });
  await f.settle();
  await f.type(NEW);
  const confirm = f.byFocus("rebind:confirm");
  confirm.click(); confirm.click();
  await f.settle();
  assert.equal(requests, 1);
  assert.equal(f.byFocus("rebind:cancel").disabled, true);
  await assert.rejects(f.send(), /rebind is still in progress/);
  assert.equal(f.sends, 0);
  reply.resolve({ ok: true, projectRoot: NEW });
  await f.settle();
  assert.match(f.panel().textContent, /Checkout rebound/);
});

test("a late reply does not override a newer project change", async () => {
  const reply = deferred();
  const other = "/work/other";
  const f = fixture({ folders: [NEW, other], bridge: { rebindCheckout: () => reply.promise } });
  await f.settle();
  await f.type(NEW);
  await f.press("confirm");
  f.compose(other);
  await f.settle();
  reply.resolve({ ok: true, projectRoot: NEW });
  await f.settle();
  assert.equal(f.calls.projectRoots.at(-1), other);
  assert.doesNotMatch(f.mount.textContent, /Checkout rebound/);
});

const staleAccess = () => ({ threadId: TASK, turnId: "turn-1", state: "active", observedAt: new Date().toISOString(),
  agents: [{ kind: "codex-acp", modelId: "model", effortId: "medium", targetMode: "isolated-worktree", accessMode: "ordinary" }],
  diagnostics: [], trustedHost: null, trustedHosts: [] });
const currentAccess = f => find(f.mount, node => node.hasAttribute?.("data-acp-current-access"))?.textContent || "";
const revokeAction = f => find(f.mount, node => node.getAttribute?.("data-acp-preset-action") === "revoke");

// A turn that already completed, whose access the host snapshot still reports.
async function completedTurnWithStaleAccess(bridge = {}) {
  let reads = 0, hold = false;
  const f = fixture({ bridge: {
    getGrantStatus: () => { reads += 1; return hold ? new Promise(() => {}) : Promise.resolve(staleAccess()); },
    ...bridge,
  } });
  await f.settle();
  await f.selectAgent();
  await f.send();
  await f.settle();
  assert.match(currentAccess(f), /Turn turn-1/);
  assert.ok(revokeAction(f), "the old turn still looks active");
  f.existing.delete(OLD);
  return Object.assign(f, { holdReads() { hold = true; }, reads: () => reads });
}

test("a stale active access snapshot does not block rebinding or follow the chat", async () => {
  const f = await completedTurnWithStaleAccess();
  const first = f.calls.prepare.at(-1);
  const counts = () => [f.sends, f.calls.prepare.length, f.calls.commit.length];
  const before = counts(), reads = f.reads();
  f.holdReads();
  await f.type(NEW);
  assert.equal(f.calls.rebind.length, 0, "review is not confirmation");
  await f.press("confirm");
  assert.deepEqual(f.calls.rebind, [{ threadId: TASK, previousProjectRoot: OLD, projectRoot: NEW }]);
  assert.match(f.panel().textContent, /Checkout rebound/);
  assert.doesNotMatch(currentAccess(f), /turn-1|write-enabled/);
  assert.equal(revokeAction(f), null);
  assert.ok(f.reads() > reads, "the host is asked again");
  assert.deepEqual(counts(), before, "no implicit Send or grant");
  assert.equal(f.selected(), true);

  await assert.rejects(f.send(), /no access mode selected/);
  await f.tickSandbox();
  await f.send();
  const next = f.calls.prepare.at(-1);
  assert.equal(next.projectRoot, NEW);
  assert.deepEqual(next.agentConfigs, first.agentConfigs);
  assert.deepEqual(next.trustedHosts, []);
  assert.equal(next.councilPreferences, null);
});

test("a host refusal keeps the existing access, selection and checkout", async () => {
  const f = await completedTurnWithStaleAccess({
    rebindCheckout: async () => ({ ok: false, error: "This chat is still running a turn." }),
  });
  await f.type(NEW);
  await f.press("confirm");
  assert.match(f.panel().textContent, /Rebind not confirmed: This chat is still running a turn/);
  assert.match(currentAccess(f), /Turn turn-1/);
  assert.ok(revokeAction(f));
  assert.equal(f.selected(), true);
  assert.equal(f.calls.projectRoots.includes(NEW), false);
  assert.equal(f.sends, 1);
});

test("an access read started before the rebind cannot restore the old snapshot", async () => {
  const first = deferred();
  let reads = 0;
  const f = fixture({ folders: [NEW], bridge: {
    getGrantStatus: () => (reads += 1) === 1 ? first.promise : new Promise(() => {}),
  } });
  await f.settle();
  await f.type(NEW);
  await f.press("confirm");
  first.resolve(staleAccess());
  await f.settle();
  assert.equal(reads, 2, "the rebound chat starts its own read");
  assert.doesNotMatch(currentAccess(f), /turn-1/);
  assert.equal(revokeAction(f), null);
});

test("rebinding waits for a pending approval check", async () => {
  const f = fixture({ folders: [NEW], bridge: { readPlanAutoApproval: () => new Promise(() => {}) } });
  await f.settle();
  await f.type(NEW);
  await f.press("confirm");
  assert.match(f.panel().textContent, /automatic approval check/);
  assert.equal(f.calls.rebind.length, 0);
});

test("rebinding waits for a Send that is still in flight", async () => {
  const prepare = deferred();
  const f = fixture({ bridge: { prepareGrant: () => prepare.promise } });
  await f.settle();
  await f.selectAgent();
  const send = f.send();
  await f.settle();
  await f.type(NEW);
  await f.press("confirm");
  assert.match(f.panel().textContent, /Wait for the current Send/);
  assert.equal(f.calls.rebind.length, 0);
  prepare.resolve({ error: "stopped" });
  await assert.rejects(send);
});

test("a composer redraw with the same project is not a picker change", async () => {
  const f = fixture();
  await f.settle();
  let events = 0;
  f.mount.isConnected = true;
  f.document.dispatchEvent = () => { events += 1; };
  const entry = (projectRoot) => f.picker.Entry({ jsx: (_, props) => props, taskId: TASK, projectRoot,
    projectScope: "project", submitKey() {} });
  let previous = entry(OLD);
  previous.ref(f.mount);
  await f.settle();
  events = 0;
  for (let render = 0; render < 20; render += 1) {
    const next = entry(OLD);
    previous.ref(null);
    next.ref(f.mount);
    previous = next;
    await f.settle();
  }
  assert.equal(events, 0, "typing redraws do not fan out to every activity panel");
  previous.ref(null);
  entry(NEW).ref(f.mount);
  await f.settle();
  assert.ok(events > 0, "a real project change still announces itself");
});

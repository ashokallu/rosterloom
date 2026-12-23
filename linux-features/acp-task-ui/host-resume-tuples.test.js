"use strict";

// Panel Resume regression: resuming an isolated trusted child must send
// the retained tuple (targetMode included in agentConfig), so the host
// does not read the writable ceiling as read-only and refuse it.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { acpTaskInlineFactory } = require("./patch.js");

const MODEL = "minimax-code";
const revision = "a".repeat(64);
const TASK = "task-panel";
const CHILD = "trusted-child";

function findAll(root, predicate, out = []) {
  for (const child of root.children || []) {
    if (predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}
const find = (root, predicate) => findAll(root, predicate)[0] ?? null;

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {};
    this.isConnected = true; this.value = ""; this._text = ""; this.id = ""; this.open = true;
    this.disabled = false; this.hidden = false; this.checked = false;
    this.style = {}; this.dataset = {}; }
  set textContent(v) { this._text = String(v ?? ""); this.children = []; }
  get textContent() { return this._text + this.children.map((n) => n.textContent).join(""); }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  appendChild(child) { child.remove?.(); child.parentNode = this; this.children.push(child); return child; }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  insertBefore(child, before) {
    child.remove?.(); child.parentNode = this;
    const index = this.children.indexOf(before);
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  replaceChildren(...children) { this._text = ""; this.children.forEach(child => { child.parentNode = null; }); this.children = []; this.append(...children); }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  querySelector(tag) { return find(this, (n) => n.tagName === tag); }
  querySelectorAll(tag) { return (tag ? findAll(this, (n) => n.tagName === tag) : findAll(this, () => true)).filter(Boolean); }
  matches(selector) { return selector === "p" ? this.tagName === "P" : false; }
  contains(target) { return this === target || this.children.some((n) => n.contains?.(target)); }
  focus() { document.activeElement = this; }
  select() {} scrollIntoView() {} showModal() {}
  fire(name) { this.listeners[name]?.({ currentTarget: this, target: this }); }
}

function fixture() {
  const events = new Map();
  const body = new Element("body");
  const document = { visibilityState: "visible", activeElement: null, body,
    addEventListener: (name, callback) => events.set(name, callback),
    dispatchEvent: (event) => events.get(event.type)?.(event),
    createElement: (tag) => new Element(tag), createTextNode: (textContent) => ({ textContent }) };
  const agent = { kind: "mcode", label: "MiniMax Code", eligible: true, status: "ready",
    runtimeRevision: revision, catalogRevision: revision,
    capabilities: { readOnly: true, isolatedWorktree: true, currentBranch: false },
    modelOptions: [{ id: MODEL, label: MODEL, effortOptions: [{ id: "high", label: "High" }] }],
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
  const detail = { childId: CHILD, parentTaskId: TASK, agentKind: "mcode",
    targetMode: "isolated-worktree", status: "failed", label: "[workhorse] Trusted work",
    modelId: MODEL, effortId: "high", catalogRevision: revision, runtimeRevision: revision,
    accessMode: "trusted-full-host",
    messages: [{ messageId: "m-1", actor: "owner", text: "do the work", status: "failed" }],
    activity: [],
    binding: { sessionId: "provider-session-1", connectionId: "conn-1", provider: "mcode" },
    worktree: { lifecycleState: "active", path: "/worktrees/ct_trusted" } };
  const sent = [];
  const bridge = { agents: [agent], eligibleAgents: [agent], acpEnabled: true, hasSend: true, hasList: true, hasRead: true, hasCancel: true,
    async list() { return { children: [{ childId: CHILD, parentTaskId: TASK, agentKind: "mcode",
      targetMode: "isolated-worktree", status: "failed", label: "[workhorse] Trusted work", accessMode: "trusted-full-host" }], storedOnly: false }; },
    async read() { return { child: detail }; },
    async send(params) { sent.push(params); return { ok: true, childId: CHILD, resumed: true, status: "running" }; },
    async cancel() { return { ok: true }; } };
  const context = { document, __codexLinuxAcpTaskUiBridge: bridge,
    __codexLinuxAcpTurnPicker: { getSelection: () => null, getProjectRoot: () => null, openHomePicker: () => false },
    setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    MutationObserver: class { observe() {} disconnect() {} } };
  const factory = vm.runInNewContext("(" + acpTaskInlineFactory.toString() + ")()", context);
  const mount = new Element("div");
  body.appendChild(mount);
  const props = factory.Entry({ jsx: (_, p) => p, conversationId: TASK });
  assert.ok(props && typeof props.ref === "function", "session entry binds");
  props.ref(mount);
  return { mount, body, sent };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function flush(turns = 24) { for (let i = 0; i < turns; i++) await tick(); }

test("panel resume sends the retained tuple for a trusted isolated child", async () => {
  const f = fixture();
  await flush();
  // Closed/failed children sit behind the show-closed toggle.
  const toggle = find(f.mount, (n) => n.tagName === "button" && /Show closed/i.test(n.textContent));
  assert.ok(toggle, "show-closed toggle renders");
  toggle.fire("click");
  await flush();
  // Cards load exact detail on details-toggle (real DOM event); simulate it
  // on every details element that owns a resume action (the panel can hold
  // more than one).
  const cardDetails = findAll(f.mount, (n) => n.tagName === "details" &&
    findAll(n, (inner) => inner.tagName === "button" && /Resume session/i.test(inner.textContent)).length);
  assert.ok(cardDetails.length >= 1, "card details render");
  for (const candidate of cardDetails) { candidate.open = true; candidate.fire("toggle"); }
  await flush(48);
  const resumeButtons = findAll(f.mount, (n) => n.tagName === "button" &&
    /Resume session/i.test(n.textContent));
  assert.equal(resumeButtons.length, 1, "resume action renders for the failed child");
  const reason = find(f.mount, n => n.getAttribute && n.getAttribute("data-acp-resume-reason") !== null);
  assert.equal(resumeButtons[0].disabled, false, "resume is enabled for the resumable child: " + (reason?.textContent || "no reason"));
  resumeButtons[0].fire("click");
  await flush();
  assert.equal(f.sent.length, 1, "one resume send");
  const params = f.sent[0];
  assert.equal(params.resumeChildId, CHILD);
  assert.equal(params.targetMode, "isolated-worktree");
  // The retained tuple: the config carries the same contact mode, so the
  // host does not read the ceiling as read-only and refuse the tuple.
  assert.equal(params.agentConfig.modelId, MODEL);
  assert.equal(params.agentConfig.effortId, "high");
  assert.equal(params.agentConfig.targetMode, "isolated-worktree");
  assert.equal(params.agentConfig.catalogRevision, revision);
  assert.equal(params.agentConfig.runtimeRevision, revision);
  assert.equal(params.message, "", "resume dispatches no prompt replay");
});

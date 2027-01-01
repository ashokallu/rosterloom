"use strict";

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

function fixture(modelId = MODEL, efforts = ["max"], extraModels = []) {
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
    modelOptions: [{ id: modelId, label: "Muse", effortOptions: efforts.map((id) => ({ id, label: id })) }, ...extraModels],
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
  const prepared = [];
  let committed = 0, submitted = 0;
  const bridge = { agentInventoryReady: true, agentInventoryObservedAtMs: Date.now(),
    agents: [agent], eligibleAgents: [{ kind: "muse", label: "Muse" }],
    async refreshEligibleAgents() {},
    async prepareGrant(request) { prepared.push(request); return { prepared: true, intentId: "muse-intent" }; },
    async grantCommit() { committed++; return { committed: true, threadId: "muse-picker", turnId: "picker-turn" }; },
    async abortGrant() {} };
  const context = { document, __codexLinuxAcpTaskUiBridge: bridge, setTimeout: () => 1, clearTimeout() {},
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } } };
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new Element("div");
  picker.Entry({ jsx: (_, props) => props, taskId: "muse-picker", submitKey() {} }).ref(mount);
  const select = () => { const box = find(mount, (n) => n.tagName === "input" && n.value === "muse"); box.checked = true; box.fire("change"); };
  const send = picker.wrap(async () => { submitted++; return { threadId: "muse-picker", turnId: "picker-turn" }; }, "muse-picker");
  return { agent, document, mount, picker, select, send, prepared,
    counts: () => ({ committed, submitted }) };
}

test("checking Muse initializes its displayed contributor/Max pair and prepares that exact grant", async () => {
  const f = fixture();
  f.select();
  const selection = f.picker.getSelection("muse-picker", "muse");
  assert.equal(selection?.modelId, MODEL);
  assert.equal(selection?.effortId, "max");
  chooseSandboxed(f.mount);
  await f.send();
  assert.equal(f.prepared[0].agentConfigs[0].modelId, MODEL);
  assert.equal(f.prepared[0].agentConfigs[0].effortId, "max");
  assert.equal(f.prepared[0].agentConfigs[0].catalogRevision, revision);
  assert.deepEqual(f.counts(), { committed: 1, submitted: 1 });
});

test("Muse prepares no grant until the owner picks access for its seeded pair", async () => {
  const f = fixture();
  f.select();
  assert.equal(f.picker.getSelection("muse-picker", "muse")?.effortId, "max");
  await assert.rejects(f.send(), /has no access mode selected/);
  assert.equal(f.prepared.length, 0);
  assert.deepEqual(f.counts(), { committed: 0, submitted: 0 });
  chooseSandboxed(f.mount);
  await f.send();
  assert.equal(f.prepared.length, 1);
  assert.equal(f.prepared[0].agentConfigs[0].accessMode ?? "sandboxed", "sandboxed");
  assert.equal(f.prepared[0].agentConfigs[0].targetMode ?? "read-only", "read-only");
});

test("Muse retains the owner's different offered effort while rebinding fresh host revisions", async () => {
  const f = fixture(MODEL, ["high", "max"]);
  f.select();
  const model = find(f.mount, (n) => n.attributes?.["aria-label"] === "Muse model");
  assert.ok(model); model.value = MODEL; model.fire("change");
  const effort = find(f.mount, (n) => n.attributes?.["aria-label"] === "Muse reasoning effort");
  assert.ok(effort);
  effort.value = "high"; effort.fire("change");
  chooseSandboxed(f.mount);
  f.agent.catalogRevision = "b".repeat(64);
  f.agent.runtimeRevision = "c".repeat(64);
  f.document.dispatchEvent({ type: "codex-acp-inventory-change" });
  await f.send();
  assert.equal(f.prepared[0].agentConfigs[0].effortId, "high");
  assert.equal(f.prepared[0].agentConfigs[0].catalogRevision, f.agent.catalogRevision);
  assert.equal(f.prepared[0].agentConfigs[0].runtimeRevision, f.agent.runtimeRevision);
});

test("Muse requires an explicit effort when several qualified efforts are offered", async () => {
  const f = fixture(MODEL, ["high", "max"]);
  f.select();
  await assert.rejects(f.send(), /Complete Muse choice 1/);
  assert.equal(f.prepared.length, 0);
  assert.deepEqual(f.counts(), { committed: 0, submitted: 0 });
  assert.deepEqual(Array.from(f.picker.getSelectedAgentKinds("muse-picker")), ["muse"]);
});

test("Muse requires an explicit model with both models and seeds no hidden default", async () => {
  const f = fixture(MODEL, ["max"], [{ id: "muse-spark-1.3", label: "Muse Standard", effortOptions: [{ id: "high", label: "High" }] }]);
  f.select();
  await assert.rejects(f.send(), /Complete Muse choice 1/);
  assert.equal(f.prepared.length, 0);
  const model = find(f.mount, n => n.attributes?.["aria-label"] === "Muse model");
  model.value = "muse-spark-1.3"; model.fire("change");
  const effort = find(f.mount, n => n.attributes?.["aria-label"] === "Muse reasoning effort");
  effort.value = "high"; effort.fire("change");
  chooseSandboxed(f.mount);
  await f.send();
  assert.equal(f.prepared[0].agentConfigs[0].modelId, "muse-spark-1.3");
  assert.equal(f.prepared[0].agentConfigs[0].effortId, "high");
});

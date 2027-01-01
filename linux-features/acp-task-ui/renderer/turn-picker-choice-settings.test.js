"use strict";

// Collapsed ACP council choice cards summarize Fast mode, Slow model and
// Auto-compact. Each summary must report the same effective value as the
// expanded card: Fast only for eligible Codex models, Slow and Auto-compact
// with the same gates, and defaults applied the same way.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { acpTurnPickerFactory } = require("./turn-picker.js");
const { rendererBridgeSource } = require("../host-renderer-bridge.js");
const { ROUTES } = require("../host-main-bridge.js");

const REVISION = "a".repeat(64);
const TASK_ID = "choice-settings-task";

function findAll(root, predicate, out = []) {
  for (const child of root.children || []) {
    if (predicate(child)) out.push(child);
    findAll(child, predicate, out);
  }
  return out;
}
const find = (root, predicate) => findAll(root, predicate)[0] ?? null;
const hasAttr = (name) => (node) => node.getAttribute?.(name) !== null && node.getAttribute?.(name) !== undefined;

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
    toggleAttribute(name, force = !this.hasAttribute(name)) {
      if (force) this.setAttribute(name, "");
      else this.removeAttribute(name);
      return !!force;
    }
    addEventListener(name, handler) { this.listeners.set(name, handler); }
    removeEventListener(name, handler) { if (this.listeners.get(name) === handler) this.listeners.delete(name); }
    appendChild(child) {
      const previous = child.parentNode?.children;
      if (previous?.includes(child)) previous.splice(previous.indexOf(child), 1);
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
      const attr = /^\[([a-z0-9-]+)\]$/.exec(String(selector));
      const name = String(selector).toUpperCase();
      return find(this, node => attr ? node.attributes?.[attr[1]] !== undefined : node.tagName === name);
    }
    querySelectorAll(selector) {
      const attr = /^\[([a-z0-9-]+)\]$/.exec(String(selector));
      if (!attr) return [];
      return findAll(this, node => node.attributes?.[attr[1]] !== undefined);
    }
    contains(target) { return this === target || this.children.some(child => child.contains?.(target)); }
    focus() {}
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }; }
    scrollIntoView() {}
    fire(name) {
      const handler = this.listeners.get(name);
      if (handler) handler({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {} });
    }
    click() { this.fire("click"); }
    select() {}
  }
  const document = {
    body: new Element("body"),
    execCommand: () => false,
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

function codexAgent(overrides = {}) {
  return {
    kind: "codex-acp",
    label: "Codex",
    eligible: true,
    status: "ready",
    catalogRevision: REVISION,
    runtimeRevision: REVISION,
    capabilities: { autoCompact: { supported: true, availability: "available", basis: "estimate", defaultOn: true, models: {} } },
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    modelOptions: [
      { id: "gpt-fast", label: "GPT Fast", supportsFastMode: true,
        fastModeOptions: [{ id: "off", label: "Off" }, { id: "on", label: "On" }],
        effortOptions: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }] },
      { id: "gpt-standard", label: "GPT Standard", supportsFastMode: false,
        effortOptions: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }] },
    ],
    ...overrides,
  };
}

// A non-Codex agent: Fast mode is a Codex-only setting even when a model advertises it.
function otherAgent() {
  return {
    kind: "mcode",
    label: "MiniMax Code",
    eligible: true,
    status: "ready",
    catalogRevision: REVISION,
    runtimeRevision: REVISION,
    capabilities: { autoCompact: { supported: true, availability: "available", basis: "estimate", defaultOn: false, models: {} } },
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    modelOptions: [{ id: "minimax-fast", label: "MiniMax Fast", supportsFastMode: true,
      fastModeOptions: [{ id: "off", label: "Off" }, { id: "on", label: "On" }],
      effortOptions: [{ id: "high", label: "High" }] }],
  };
}

function fixture({ agents = [codexAgent()], models = [], decisions = [], host = {}, clipboard,
  globals = {}, projectRoot = "/proj" } = {}) {
  const ui = createDom();
  const slowModels = models.map(item => ({ ...item }));
  const autoDecisions = decisions.map(item => ({ ...item }));
  const bridge = {
    acpEnabled: true,
    acpStartupPending: false,
    acpEnabledForChat: () => true,
    agentInventoryReady: true,
    agentInventoryObservedAtMs: Date.now(),
    agents,
    eligibleAgents: agents.map(agent => ({ kind: agent.kind, label: agent.label })),
    async refreshEligibleAgents() {},
    async readPlanAutoApproval() { return { enabled: false, version: 1, generation: 1 }; },
    async readModelWaitPreferences() { return { models: slowModels.map(item => ({ ...item })) }; },
    async setModelWaitPreference({ kind, modelId, slow }) {
      const rest = slowModels.filter(item => !(item.kind === kind && item.modelId === modelId));
      if (slow) rest.push({ kind, modelId });
      slowModels.splice(0, slowModels.length, ...rest);
      return { models: slowModels.map(item => ({ ...item })) };
    },
    async readAutoCompactPreferences() { return { version: 2, decisions: autoDecisions.map(item => ({ ...item })) }; },
    async setAutoCompactPreference({ kind, modelId, enabled }) {
      const rest = autoDecisions.filter(item => !(item.kind === kind && item.modelId === modelId));
      rest.push({ kind, modelId, enabled });
      autoDecisions.splice(0, autoDecisions.length, ...rest);
      return { version: 2, decisions: autoDecisions.map(item => ({ ...item })) };
    },
    async prepareGrant(params) { return { prepared: true, params }; },
    async grantCommit({ threadId, turnId }) { return { committed: true, threadId, turnId }; },
    async abortGrant() {},
    ...host,
  };
  const context = {
    document: ui.document,
    navigator: { clipboard },
    __codexLinuxAcpTaskUiBridge: bridge,
    setTimeout: () => 1,
    clearTimeout() {},
    queueMicrotask: fn => queueMicrotask(fn),
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    crypto: webcrypto,
    ...globals,
  };
  context.globalThis = context;
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new ui.Element("div");
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: TASK_ID, projectRoot, submitKey() {} });
  entry.ref(mount);
  return {
    picker,
    bridge,
    entry,
    mount,
    Element: ui.Element,
    async settle() {
      for (let tick = 0; tick < 40; tick += 1) await Promise.resolve();
    },
    byFocus(token, root = mount) {
      return find(root, node => node.getAttribute?.("data-acp-focus") === token);
    },
    mountWorkbench() {
      const host = new ui.Element("div");
      host.setAttribute("data-codex-acp-workbench", "");
      picker.mountTaskPicker(TASK_ID, host, { open: true });
      return host;
    },
  };
}

test("usage limits are checked only on a click for the chosen provider", async () => {
  const checked = [];
  const f = fixture({ host: {
    agentStates: { "claude-code": "enabled", agy: "enabled", muse: "enabled", "grok-build": "enabled" },
    async checkProviderUsage({ kind }) {
      checked.push(kind);
      return { ok: true, json: { limits: [{ label: "Gemini Pro", usedPercent: 25 }] } };
    },
  } });
  await f.settle();
  assert.deepEqual(checked, []);
  assert.ok(f.byFocus("claude-code:check-usage"));
  const usage = find(f.mount, hasAttr("data-acp-provider-usage"));
  assert.equal(usage.parentNode.tagName, "DETAILS", "the Classic spacing rule targets this position");
  f.byFocus("usage-limits-toggle").click();
  assert.equal(f.byFocus("usage-limits-toggle").attributes["aria-expanded"], "false");
  f.byFocus("usage-limits-toggle").click();
  assert.equal(f.byFocus("usage-limits-toggle").attributes["aria-expanded"], "true");
  assert.deepEqual(checked, []);
  f.byFocus("agy:check-usage").click();
  await f.settle();
  assert.deepEqual(checked, ["agy"]);
  assert.ok(find(f.mount, (node) => node.textContent === "75% left"));
  const bar = find(f.mount, (node) => node.attributes?.role === "progressbar");
  assert.ok(bar);
  assert.equal(bar.attributes["aria-valuenow"], "75");
  assert.equal(bar.attributes["aria-valuetext"], "75% left");
  f.byFocus("muse:check-usage").click();
  await f.settle();
  assert.deepEqual(checked, ["agy", "muse"]);
  assert.ok(f.byFocus("grok-build:check-usage"));
  f.byFocus("grok-build:check-usage").click();
  await f.settle();
  assert.deepEqual(checked, ["agy", "muse", "grok-build"]);
});

test("usage limits show only providers enabled in the project", async () => {
  const f = fixture({ host: {
    agentStates: { "claude-code": "enabled", "grok-build": "enabled", agy: "paused" },
    async checkProviderUsage() { throw new Error("Usage should not be checked during rendering"); },
  } });
  await f.settle();
  assert.ok(f.byFocus("claude-code:check-usage"));
  assert.ok(f.byFocus("grok-build:check-usage"));
  assert.ok(!f.byFocus("agy:check-usage"));
  assert.ok(!f.byFocus("muse:check-usage"));

  const empty = fixture({ host: { agentStates: { "grok-build": "disabled" }, async checkProviderUsage() {} } });
  await empty.settle();
  assert.ok(!empty.byFocus("usage-limits-toggle"));
});

test("confirmed projectless scope clears a stale ACP project", async () => {
  const f = fixture();
  await f.settle();
  assert.ok(f.picker.getProjectRoot(TASK_ID));

  const bridgedRoots = [];
  f.bridge.setAgentProjectRoot = root => bridgedRoots.push(root);
  function attach(projectScope, projectRoot) {
    f.picker.Entry({ jsx: (_, props) => props, taskId: TASK_ID, projectScope, projectRoot,
      submitKey() {} }).ref(new f.Element("div"));
  }

  const generatedCwd = "/example/Documents/Codex/generated";
  attach("pending", generatedCwd);
  assert.equal(f.picker.getProjectRoot(TASK_ID), null);
  assert.equal(bridgedRoots.length, 0);

  attach("projectless", generatedCwd);
  assert.equal(f.picker.getProjectRoot(TASK_ID), null);
  assert.deepEqual(bridgedRoots, [null]);

  attach("project", "/example/checkout");
  assert.equal(f.picker.getProjectRoot(TASK_ID), "/example/checkout");
});

// Choose the Codex agent, then set the primary model and effort. Most layout
// fixtures want a concrete sandboxed read-only draft to exercise; pass
// fresh=true when the assertion is about the uncoupled empty access state.
async function selectCodexModel(f, modelId, effortId = "medium", fresh = false) {
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "codex-acp");
  assert.ok(toggle, "Codex agent checkbox renders");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const model = f.byFocus("codex-acp:model");
  model.value = modelId;
  model.fire("change");
  const effort = f.byFocus("codex-acp:effort");
  effort.value = effortId;
  effort.fire("change");
  await f.settle();
  if (fresh) return;
  const sandboxMode = modeInput(f, false);
  if (!sandboxMode.checked) setPickerCheck(sandboxMode, true);
  await f.settle();
  const sandbox = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === "sandboxed");
  const readOnly = sandbox && find(sandbox, node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only");
  if (readOnly && !readOnly.checked) setPickerCheck(readOnly, true);
  await f.settle();
}

// A choice is its preview card plus, while expanded, its editor in the section
// below all previews. Queries see both; attributes are the card's. Choice order,
// not the section a card sits in, decides the index within one agent.
function cardsIn(root) {
  const cards = findAll(root, hasAttr("data-acp-choice-card"));
  const settings = card => card.parentNode?.parentNode;
  const number = card => Number(card.getAttribute("data-acp-model-choice"));
  const groups = [...new Set(cards.map(settings))];
  return cards.sort((a, b) => groups.indexOf(settings(a)) - groups.indexOf(settings(b)) || number(a) - number(b))
    .map(card => {
      const editor = find(settings(card) ?? { children: [] },
        node => node.getAttribute?.("data-acp-choice-editor") === String(number(card)));
      if (!editor) return card;
      return Object.create(card, { children: { value: [...card.children, editor] } });
    });
}
const chipsIn = root => findAll(root, hasAttr("data-acp-choice-setting")).map(node => ({
  key: node.getAttribute("data-acp-choice-setting"),
  state: node.getAttribute("data-acp-choice-setting-state"),
  text: node.textContent,
}));
const chip = (root, key) => chipsIn(root).find(item => item.key === key) ?? null;
function slowCheckbox(card) {
  const box = find(card, hasAttr("data-acp-slow-model"));
  return box ? find(box, node => node.tagName === "INPUT") : null;
}
function autoCheckbox(card) {
  const box = find(card, hasAttr("data-acp-auto-compact"));
  return box ? find(box, node => node.tagName === "INPUT") : null;
}
function setExpanded(card, expanded) {
  const toggle = find(card, hasAttr("data-acp-model-choice-toggle"));
  assert.ok(toggle, "choice card has a collapse toggle");
  if ((card.getAttribute("data-acp-expanded") === "true") !== expanded) toggle.fire("click");
}

// The collapsed chips must report the same values as the expanded controls.
async function assertParity(f, card, { fast = true } = {}) {
  await f.settle();
  const fastChip = chip(card, "fast");
  if (fast) {
    // The primary card is choice 1; alternates are numbered from 2 and focus-tokened from 0.
    const number = Number(card.getAttribute("data-acp-model-choice"));
    const fastControl = number === 1
      ? f.byFocus("codex-acp:fast-mode", card) : f.byFocus("codex-acp:choice:" + (number - 2) + ":fast-mode", card);
    if (fastChip) assert.equal(fastChip.state, fastControl && fastControl.checked ? "on" : "off", "Fast summary matches its control");
    else assert.equal(fastControl, null, "Fast control is absent when its summary is absent");
  }
  const slow = slowCheckbox(card);
  if (slow) assert.equal(chip(card, "slow")?.state, slow.checked ? "on" : "off", "Slow summary matches its control");
  else assert.equal(chip(card, "slow"), null, "Slow summary is absent when its control is absent");
  const auto = autoCheckbox(card);
  if (auto) assert.equal(chip(card, "auto-compact")?.state, auto.checked ? "on" : "off", "Auto-compact summary matches its control");
}

test("reopening agent settings collapses all model choices", async () => {
  const f = fixture();
  await f.settle();
  await selectCodexModel(f, "gpt-6.2-sol", "medium", true);
  const add = find(f.mount, node => node.tagName === "BUTTON" && node.textContent === "Add choice");
  add.fire("click");
  await f.settle();
  assert.equal(cardsIn(f.mount)[1].querySelector("[data-acp-choice-access-workspace]"), null);

  const toggle = () => f.byFocus("codex-acp:settings-toggle");
  toggle().fire("click");
  await f.settle();
  assert.equal(f.mount.querySelector("[data-acp-selected-model-count]")?.textContent, "1 model selected");
  toggle().fire("click");
  await f.settle();

  const expandedStates = () => cardsIn(f.mount).map(card => card.getAttribute("data-acp-expanded"));
  assert.deepEqual(expandedStates(), ["false", "false"]);
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  assert.deepEqual(expandedStates(), ["true", "false"]);
});

test("model choices can reach the full 64-choice Send limit", async () => {
  const f = fixture();
  await f.settle();
  await selectCodexModel(f, "gpt-6.2-sol", "medium", true);
  const add = () => find(f.mount, node => node.tagName === "BUTTON" && node.textContent === "Add choice");
  for (let count = 2; count <= 64; count += 1) {
    add().fire("click");
    await f.settle();
  }
  assert.equal(cardsIn(f.mount).length, 64, "the primary and 63 alternatives make 64 choices");
  assert.equal(add().disabled, true, "Add is disabled at the 64-choice Send limit");
  add().fire("click");
  await f.settle();
  assert.equal(cardsIn(f.mount).length, 64, "a 65th choice is refused");
});

test("Antigravity shows only offered reasoning efforts in ascending order", async () => {
  const agent = otherAgent();
  agent.kind = "agy";
  agent.modelOptions = [{
    id: "gemini-neon",
    label: "Neon",
    effortOptions: ["high", "xhigh", "medium", "low"].map(id => ({ id, label: id })),
  }];
  const f = fixture({ agents: [agent] });
  await f.settle();
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "agy");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const card = cardsIn(f.mount)[0];
  setExpanded(card, true);
  await f.settle();
  const model = f.byFocus("agy:model");
  model.value = "gemini-neon";
  model.fire("change");
  await f.settle();
  const effort = f.byFocus("agy:effort");
  const options = findAll(effort, node => node.tagName === "OPTION");
  assert.deepEqual(options.map(option => option.value).filter(Boolean), ["low", "medium", "high", "xhigh"]);
});

test("every eligible ACP family uses the same sandbox tool networking switch", async () => {
  const kinds = ["agy", "claude-code", "codex-acp", "deepseek", "grok-build",
    "mcode", "mimo", "muse", "opencode", "pi", "qwen-code", "vibe"];
  for (const kind of kinds) {
    const agent = otherAgent();
    agent.kind = kind;
    agent.capabilities.toolNetworkIsolation = true;
    agent.modelOptions = [{ id: "model", label: "Model",
      effortOptions: [{ id: "medium", label: "Medium" }] }];
    const f = fixture({ agents: [agent] });
    await f.settle();
    const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === kind);
    toggle.checked = true;
    toggle.fire("change");
    await f.settle();
    setExpanded(cardsIn(f.mount)[0], true);
    await f.settle();
    const model = f.byFocus(kind + ":model");
    model.value = "model";
    model.fire("change");
    await f.settle();
    const effort = f.byFocus(kind + ":effort");
    effort.value = "medium";
    effort.fire("change");
    await f.settle();
    const check = () => find(f.mount, node => node.tagName === "INPUT" &&
      node.parentNode?.hasAttribute("data-acp-tool-network-choice"));
    assert.equal(check()?.checked, false, kind + " defaults to enabled");
    assert.equal(check().disabled, false, kind + " can toggle networking");
    check().checked = true;
    check().fire("change");
    await f.settle();
    assert.equal(check()?.checked, true, kind + " retains disabled networking after render");
    check().checked = false;
    check().fire("change");
    await f.settle();
    assert.equal(check()?.checked, false, kind + " can reenable networking");
  }
});

test("an eligible Codex choice summarizes Fast, Slow and Auto-compact with defaults when collapsed", async () => {
  const f = fixture();
  await f.settle();
  await selectCodexModel(f, "gpt-fast");
  const primary = cardsIn(f.mount)[0];
  setExpanded(primary, false);
  await f.settle();
  assert.deepEqual(chipsIn(primary), [
    { key: "fast", state: "off", text: "Fast mode Off" },
    { key: "slow", state: "off", text: "Slow model Off" },
    { key: "auto-compact", state: "on", text: "Auto-compact On" },
  ], "defaults: Fast off, Slow off, Auto-compact on by default for an audited route");
  await assertParity(f, primary);
});

test("an ineligible model drops the Fast summary while Slow and Auto-compact remain", async () => {
  const f = fixture();
  await f.settle();
  await selectCodexModel(f, "gpt-standard");
  const primary = cardsIn(f.mount)[0];
  setExpanded(primary, false);
  await f.settle();
  assert.equal(chip(primary, "fast"), null, "Fast mode is not offered for a model without Fast support");
  assert.equal(chip(primary, "slow")?.text, "Slow model Off");
  assert.equal(chip(primary, "auto-compact")?.text, "Auto-compact On");
  await assertParity(f, primary);
});

test("Fast mode is never summarized for a non-Codex agent even when its model advertises it", async () => {
  const f = fixture({ agents: [otherAgent()] });
  await f.settle();
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "mcode");
  assert.ok(toggle, "MiniMax checkbox renders");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const model = f.byFocus("mcode:model");
  model.value = "minimax-fast";
  model.fire("change");
  await f.settle();
  const card = cardsIn(f.mount)[0];
  setExpanded(card, false);
  await f.settle();
  assert.equal(chip(card, "fast"), null, "Fast summary is Codex-only, matching the expanded card");
  assert.equal(chip(card, "auto-compact")?.text, "Auto-compact Off", "this agent's Auto-compact default is off");
});

test("saved On values show On in the collapsed summary and match the expanded controls", async () => {
  const f = fixture({
    models: [{ kind: "codex-acp", modelId: "gpt-fast" }],
    decisions: [{ kind: "codex-acp", modelId: "gpt-fast", enabled: false }],
  });
  await f.settle();
  await selectCodexModel(f, "gpt-fast");
  const primary = cardsIn(f.mount)[0];
  const fastControl = f.byFocus("codex-acp:fast-mode", primary);
  fastControl.checked = true;
  fastControl.fire("change");
  await f.settle();
  const updated = cardsIn(f.mount)[0];
  setExpanded(updated, false);
  await f.settle();
  assert.deepEqual(chipsIn(updated), [
    { key: "fast", state: "on", text: "Fast mode On" },
    { key: "slow", state: "on", text: "Slow model On" },
    { key: "auto-compact", state: "off", text: "Auto-compact Off" },
  ]);
  await assertParity(f, updated);
});

test("an unsupported Auto-compact route says Unavailable instead of On or Off", async () => {
  const agent = codexAgent({ capabilities: { autoCompact: { supported: false, availability: "unavailable", models: {} } } });
  const f = fixture({ agents: [agent] });
  await f.settle();
  await selectCodexModel(f, "gpt-fast");
  const primary = cardsIn(f.mount)[0];
  setExpanded(primary, false);
  await f.settle();
  assert.equal(chip(primary, "auto-compact")?.text, "Auto-compact Unavailable");
  assert.equal(chip(primary, "auto-compact")?.state, "unavailable");
  assert.equal(autoCheckbox(primary)?.checked, false, "the expanded control is off for an unsupported route");
});

test("the summaries stay in sync when the settings or the selected model change", async () => {
  const f = fixture();
  await f.settle();
  await selectCodexModel(f, "gpt-fast");
  let primary = cardsIn(f.mount)[0];
  setExpanded(primary, false);
  await f.settle();
  assert.equal(chip(primary, "fast")?.text, "Fast mode Off");

  // Fast mode on.
  const fastControl = f.byFocus("codex-acp:fast-mode", primary);
  fastControl.checked = true;
  fastControl.fire("change");
  await f.settle();
  primary = cardsIn(f.mount)[0];
  assert.equal(chip(primary, "fast")?.text, "Fast mode On");

  // Slow model on.
  const slow = slowCheckbox(primary);
  slow.checked = true;
  slow.fire("change");
  await f.settle();
  primary = cardsIn(f.mount)[0];
  assert.equal(chip(primary, "slow")?.text, "Slow model On");

  // Auto-compact off.
  const auto = autoCheckbox(primary);
  auto.checked = false;
  auto.fire("change");
  await f.settle();
  primary = cardsIn(f.mount)[0];
  assert.equal(chip(primary, "auto-compact")?.text, "Auto-compact Off");

  // Switching to an ineligible model removes the Fast summary and reads the new model's settings.
  const model = f.byFocus("codex-acp:model");
  model.value = "gpt-standard";
  model.fire("change");
  await f.settle();
  primary = cardsIn(f.mount)[0];
  setExpanded(primary, false);
  await f.settle();
  assert.equal(chip(primary, "fast"), null, "the ineligible model has no Fast summary");
  assert.equal(chip(primary, "slow")?.text, "Slow model Off", "Slow is saved per model, so this model reads Off");
  assert.equal(chip(primary, "auto-compact")?.text, "Auto-compact On", "this model has no saved Auto-compact decision");
  await assertParity(f, primary);

  // Back to the eligible model shows its own saved values again.
  model.value = "gpt-fast";
  model.fire("change");
  await f.settle();
  primary = cardsIn(f.mount)[0];
  setExpanded(primary, false);
  await f.settle();
  assert.equal(chip(primary, "slow")?.text, "Slow model On", "the eligible model keeps its saved Slow choice");
  assert.equal(chip(primary, "auto-compact")?.text, "Auto-compact Off", "the eligible model keeps its saved Auto-compact choice");
  await assertParity(f, primary);
});

test("the Workbench copy shows the same collapsed summaries as the composer", async () => {
  const f = fixture({
    models: [{ kind: "codex-acp", modelId: "gpt-fast" }],
    decisions: [{ kind: "codex-acp", modelId: "gpt-fast", enabled: false }],
  });
  await f.settle();
  await selectCodexModel(f, "gpt-fast");
  const composer = cardsIn(f.mount)[0];
  setExpanded(composer, false);
  const workbench = f.mountWorkbench();
  await f.settle();
  const copy = cardsIn(workbench)[0];
  assert.ok(copy, "the Workbench renders the choice card");
  setExpanded(copy, false);
  await f.settle();
  assert.deepEqual(chipsIn(copy), chipsIn(cardsIn(f.mount)[0]), "composer and Workbench report the same values");
  assert.equal(chip(copy, "auto-compact")?.text, "Auto-compact Off");
});

test("complete choices place the preview before the controls in one header row", async () => {
  const f = fixture();
  await f.settle();
  await selectCodexModel(f, "gpt-fast");
  const header = card => find(card, hasAttr("data-acp-model-choice-header"));
  const parts = card => header(card).children.map(node =>
    ["data-acp-choice-heading", "data-acp-model-choice-summary", "data-acp-model-choice-actions"]
      .find(name => hasAttr(name)(node)));
  const complete = ["data-acp-model-choice-summary", "data-acp-model-choice-actions"];
  const empty = ["data-acp-choice-heading", "data-acp-model-choice-actions", "data-acp-model-choice-summary"];
  const button = focus => find(f.mount, node => node.getAttribute?.("data-acp-focus") === focus);
  button("codex-acp:add-choice").click();
  await f.settle();
  assert.deepEqual(cardsIn(f.mount).map(parts), [complete, empty]);
  const preview = find(header(cardsIn(f.mount)[0]), hasAttr("data-acp-choice-access-workspace"));
  assert.ok(hasAttr("data-acp-choice-heading")(preview.children[0]), "the model title is the first preview row");
  // Removing the first choice promotes the empty one, which keeps its heading beside the controls.
  assert.ok(!button("codex-acp:choice:0:remove"), "one variant leaves removal to the header");
  assert.equal(button("codex-acp:choice:1:remove")?.textContent, "Remove choice", "an incomplete choice keeps its only removal");
  button("codex-acp:choice:0:remove-group").click();
  await f.settle();
  assert.deepEqual(cardsIn(f.mount).map(parts), [empty]);
  assert.equal(button("codex-acp:choice:0:remove")?.textContent, "Remove choice");
  const style = find(f.mount, node => node.tagName === "STYLE");
  assert.match(style.textContent, /\[data-acp-model-choice-header\] > \[data-acp-model-choice-summary\]:first-child\{flex:1 1 15rem\}/,
    "a leading preview shares its row and wraps only when the controls no longer fit");
  assert.match(style.textContent, /@container \(min-width:621px\)\{[^}]*\[data-acp-model-choice-header\]:has\(> \[data-acp-model-choice-summary\]:first-child\)\{display:grid;grid-template-columns:50% minmax\(0,1fr\)/,
    "at desktop widths the preview takes half of the card's content width");
  assert.ok(hasAttr("data-acp-choice-settings-summary")(preview.children[1]),
    "the settings badges share the preview heading row");
  assert.doesNotMatch(style.textContent, /\[data-acp-choice-access-workspace\]\{[^}]*max-width:\d/, "no fixed cap narrows the preview");
});

test("Help starts with first-time setup and links every topic", async () => {
  const copied = [];
  const f = fixture({ clipboard: { writeText: async text => { copied.push(text); } } });
  await f.settle();
  const help = () => find(f.mount, hasAttr("data-acp-council-command-help"));
  const topics = () => findAll(help(), hasAttr("data-acp-help-topic"));
  const jumps = () => findAll(help(), hasAttr("data-acp-help-jump"));
  const button = focus => find(help(), node => node.getAttribute?.("data-acp-focus") === focus);
  const titles = topics().map(topic => topic.children[0].textContent);
  assert.deepEqual(titles.slice(0, 3), ["Set up ACP agents", "Update ACP agents", "Set app_root"]);
  assert.deepEqual(jumps().map(jump => jump.textContent), titles, "every topic has a jump button in reading order");
  const current = () => jumps().filter(jump => jump.getAttribute("aria-current") === "true").map(jump => jump.textContent);
  assert.deepEqual(current(), ["Set up ACP agents"]);
  jumps()[1].click();
  await f.settle();
  assert.deepEqual(current(), ["Update ACP agents"]);
  const steps = findAll(help(), node => node.tagName === "LI" && node.parentNode?.getAttribute?.("data-acp-help-steps") === "");
  const links = step => findAll(step, hasAttr("data-acp-help-step-jump")).map(link => link.textContent);
  assert.deepEqual(steps.map(step => [step.children[0].textContent, links(step)]), [
    ["Install or update all supported ACP agents", ["Set up ACP agents", "Update ACP agents"]],
    ["Set app_root", ["Set app_root"]],
    ["Initialize .codex-council", ["Set up a project council"]],
    ["Generate model-catalog.jsonc", ["Refresh the model catalog"]],
  ]);
  for (const focus of ["0-0", "0-1", "1-0", "2-0", "3-0"]) {
    const link = button("council-help-step-" + focus);
    link.click();
    await f.settle();
    assert.deepEqual(current(), [link.textContent], "each setup link opens the topic it names");
  }
  const initCommands = findAll(help(), node => node.tagName === "CODE" && / --init "\$PWD"$/.test(node.textContent));
  assert.equal(initCommands.length, 1, "the init command appears only in its own topic");
  button("council-help-copy-setup").click();
  button("council-help-copy-update").click();
  await f.settle();
  assert.equal(copied.length, 2);
  assert.match(copied[0], /briefs\/ACP-INSTALL\.md/);
  assert.match(copied[0], /under the app root\. The app root is that of the app running this chat/);
  assert.match(copied[0], /Keep installed components, project settings, and version pins unchanged/);
  assert.match(copied[1], /^Use the packaged install guide to identify supported ACP adapters and CLIs already installed/);
});

test("Antigravity Auth help links each topic and keeps its disclosures and commands", async () => {
  const copied = [];
  const agy = { ...codexAgent(), kind: "agy", label: "Antigravity CLI" };
  const f = fixture({ agents: [agy], clipboard: { writeText: async text => { copied.push(text); } } });
  await f.settle();
  const help = () => find(f.mount, hasAttr("data-acp-agy-auth-help"));
  const topics = () => findAll(help(), hasAttr("data-acp-help-topic"));
  const jumps = () => findAll(help(), hasAttr("data-acp-help-jump"));
  const titles = ["Sandbox profile terminal sign-in", "Trusted full host CLI terminal sign-in",
    "Normal CLI sign-in for model listing", "Standalone ACP server on Trusted full host", "How it works", "Contributors"];
  assert.deepEqual(topics().map(topic => topic.children[0].textContent), titles);
  assert.deepEqual(jumps().map(jump => jump.textContent), titles);
  assert.deepEqual(topics().map(topic => topic.tagName), ["SECTION", "SECTION", "SECTION", "SECTION", "DETAILS", "DETAILS"]);
  for (const [index, title] of titles.entries()) {
    jumps()[index].click();
    await f.settle();
    assert.deepEqual(jumps().filter(jump => jump.getAttribute("aria-current") === "true").map(jump => jump.textContent), [title]);
  }
  assert.ok(topics().slice(4).every(topic => topic.open !== true), "a jump leaves disclosures closed");
  for (const button of findAll(help(), node => node.getAttribute?.("data-acp-focus")?.startsWith("agy:copy-"))) button.click();
  await f.settle();
  const connect = CONNECTOR + " agy-connect";
  assert.deepEqual(copied, [connect + " --terminal-login", connect + " --terminal-login --trusted-host", "agy acp --login",
    connect + " --trusted-host", "node scripts/acp/agy-owner-connect.mjs --terminal-login"]);
});

test("settings badges stay in the preview header, with no second settings panel", async () => {
  const f = fixture();
  await f.settle();
  await selectCodexModel(f, "gpt-fast");
  const primary = cardsIn(f.mount)[0];
  setExpanded(primary, true);
  await f.settle();
  const preview = find(cardsIn(f.mount)[0], hasAttr("data-acp-choice-access-workspace"));
  assert.ok(chip(preview, "fast"), "the badge is part of the preview");
  const style = find(f.mount, node => node.tagName === "STYLE");
  assert.ok(!style.textContent.includes("[data-acp-choice-settings-summary]{display:none}"), "expanding keeps the badges");
  assert.ok(!find(f.mount, hasAttr("data-acp-choice-settings-label")));
});

test("selecting a CLI-listed OpenCode provider checks its exact route and enables its models", async () => {
  const sibling = { id: "opencode-go/ready", label: "Ready",
    effortOptions: [{ id: "default", label: "Default" }] };
  const slow = { ...sibling, id: "opencode/slow", label: "Slow" };
  const agent = codexAgent({ kind: "opencode", label: "OpenCode", modelOptions: [sibling],
    availableModelCatalog: [sibling, slow] });
  const f = fixture({ agents: [agent] });
  const requests = [];
  let finish;
  f.bridge.refreshAgentModels = request => {
    requests.push(JSON.parse(JSON.stringify(request)));
    return new Promise(resolve => { finish = resolve; });
  };
  await f.settle();
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "opencode");
  assert.ok(toggle);
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const provider = () => f.byFocus("opencode:choice:0:provider") || f.byFocus("opencode:provider");
  const model = () => f.byFocus("opencode:choice:0:model") || f.byFocus("opencode:model");
  const option = () => provider().children.find(node => node.value === "opencode");
  assert.match(option().textContent, /Select to check models/);
  provider().value = "opencode";
  provider().fire("change");
  await f.settle();
  assert.deepEqual(requests, [{ kind: "opencode", automatic: true, background: false, modelIds: [slow.id] }]);
  assert.match(option().textContent, /Checking models/);
  assert.match(f.mount.textContent, /Checking provider models; this may take a moment/);
  assert.equal(model().children.find(node => node.value === slow.id).disabled, true);
  f.bridge.agents = [{ ...agent, modelOptions: [sibling, slow] }];
  finish({ refreshed: true });
  await f.settle();
  assert.equal(option().textContent, "opencode");
  assert.equal(model().children.find(node => node.value === slow.id).disabled, false);
});

test("opening a saved CLI-listed OpenCode provider checks its route once", async () => {
  const available = { id: "available/model", label: "Available", effortOptions: [{ id: "default", label: "Default" }] };
  const saved = { ...available, id: "saved/model", label: "Saved" };
  const agent = codexAgent({ kind: "opencode", label: "OpenCode", modelOptions: [available, saved],
    availableModelCatalog: [available, saved] });
  const f = fixture({ agents: [agent] });
  await f.settle();
  const selectAgent = find(f.mount, node => node.tagName === "INPUT" && node.value === "opencode");
  selectAgent.checked = true;
  selectAgent.fire("change");
  await f.settle();
  const provider = f.byFocus("opencode:choice:0:provider") || f.byFocus("opencode:provider");
  provider.value = "saved";
  provider.fire("change");
  await f.settle();

  const requests = [];
  f.bridge.agents = [{ ...agent, modelOptions: [available] }];
  f.bridge.refreshAgentModels = async request => {
    requests.push(request.modelIds);
    return { refreshed: true };
  };
  const toggle = () => f.byFocus("opencode:settings-toggle");
  toggle().fire("click");
  await f.settle();
  toggle().fire("click");
  await f.settle();
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.[0], saved.id);
});

for (const stillOffered of [true, false]) {
  test(`a collapsed saved OpenCode choice checks its provider before reporting model availability (${stillOffered ? "offered" : "removed"})`, async () => {
    const ready = { id: "available/model", label: "Available", effortOptions: [{ id: "default", label: "Default" }] };
    const saved = { ...ready, id: "opencode-go/step-5", label: "Step-5" };
    const replacement = { ...ready, id: "opencode-go/replacement" };
    const agent = codexAgent({ kind: "opencode", label: "OpenCode", modelOptions: [ready, saved],
      availableModelCatalog: [ready, saved] });
    const f = fixture({ agents: [agent] });
    await f.settle();
    const checkbox = find(f.mount, node => node.tagName === "INPUT" && node.value === "opencode");
    checkbox.checked = true;
    checkbox.fire("change");
    await f.settle();
    setExpanded(cardsIn(f.mount)[0], true);
    await f.settle();
    const provider = f.byFocus("opencode:choice:0:provider") || f.byFocus("opencode:provider");
    provider.value = "opencode-go";
    provider.fire("change");
    await f.settle();
    const model = () => f.byFocus("opencode:choice:0:model") || f.byFocus("opencode:model");
    model().value = saved.id;
    model().fire("change");
    await f.settle();
    assert.equal(model().value, saved.id);

    const requests = [];
    let finish;
    f.bridge.agents = [{ ...agent, modelOptions: [ready] }];
    f.bridge.refreshAgentModels = request => new Promise(resolve => {
      requests.push(request.modelIds);
      finish = resolve;
    });
    if (stillOffered) {
      f.byFocus("opencode:refresh-models").fire("click");
      await f.settle();
      assert.equal(requests.length, 1);
      assert.equal(requests[0], undefined, "the manual refresh starts with an aggregate catalog");
      finish({ refreshed: true });
    }
    f.byFocus("opencode:settings-toggle").fire("click");
    await f.settle();
    const expectedRequests = stillOffered ? 2 : 1;
    assert.equal(requests.length, expectedRequests);
    assert.equal(requests.at(-1)?.length, 1);
    assert.equal(requests.at(-1)?.[0], saved.id);
    assert.doesNotMatch(f.mount.textContent, /selected model is (?:no longer offered|unavailable)/i);
    assert.match(f.mount.textContent, /Checking provider models/);

    f.bridge.agents = [{ ...agent, modelOptions: [ready, stillOffered ? saved : replacement] }];
    finish({ refreshed: true });
    await f.settle();
    assert.equal(requests.length, expectedRequests, "settled provider checks should not restart");
    if (stillOffered) assert.doesNotMatch(f.mount.textContent, /selected model is (?:no longer offered|unavailable)/i);
    else assert.match(f.mount.textContent, /selected model is no longer offered/i);
    f.byFocus("opencode:settings-toggle").fire("click");
    await f.settle();
    assert.equal(model().value, saved.id, "checking the provider preserves the saved model");
  });
}

test("an already-selected unchecked OpenCode provider shows delayed progress once", async () => {
  const ready = { id: "other/ready", label: "Ready",
    effortOptions: [{ id: "default", label: "Default" }] };
  const slow = { ...ready, id: "opencode-go/slow", label: "Slow" };
  const agent = codexAgent({ kind: "opencode", label: "OpenCode", modelOptions: [ready],
    availableModelCatalog: [ready, slow] });
  const f = fixture({ agents: [agent] });
  const requests = [];
  let finish;
  f.bridge.refreshAgentModels = request => {
    requests.push(JSON.parse(JSON.stringify(request)));
    return new Promise(resolve => { finish = resolve; });
  };
  await f.settle();
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "opencode");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const provider = () => f.byFocus("opencode:choice:0:provider") || f.byFocus("opencode:provider");
  const option = () => provider().children.find(node => node.value === "opencode-go");
  provider().value = "opencode-go";
  provider().fire("change");
  await f.settle();
  assert.equal(requests.length, 1);
  assert.match(option().textContent, /Checking models/);
  assert.match(f.mount.textContent, /Checking provider models; this may take a moment/);

  const settingsToggle = () => f.byFocus("opencode:settings-toggle");
  settingsToggle().fire("click");
  await f.settle();
  settingsToggle().fire("click");
  await f.settle();
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  assert.equal(requests.length, 1, "repeated entry must not duplicate the live provider check");
  assert.match(option().textContent, /Checking models/);

  f.bridge.agents = [{ ...agent, modelOptions: [ready, slow] }];
  finish({ refreshed: true });
  await f.settle();
  assert.equal(option().textContent, "opencode-go");
  assert.doesNotMatch(f.mount.textContent, /Checking provider models/);
  const model = f.byFocus("opencode:choice:0:model") || f.byFocus("opencode:model");
  assert.equal(model.children.find(node => node.value === slow.id).disabled, false);
});

test("a failed OpenCode provider check stays distinct from empty and pending", async () => {
  const ready = { id: "other/ready", label: "Ready",
    effortOptions: [{ id: "default", label: "Default" }] };
  const slow = { ...ready, id: "opencode-go/slow", label: "Slow" };
  const agent = codexAgent({ kind: "opencode", label: "OpenCode", modelOptions: [ready],
    availableModelCatalog: [ready, slow] });
  const f = fixture({ agents: [agent] });
  const requests = [];
  let fail;
  f.bridge.refreshAgentModels = request => {
    requests.push(JSON.parse(JSON.stringify(request)));
    return new Promise((resolve, reject) => { fail = reject; });
  };
  await f.settle();
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "opencode");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const provider = () => f.byFocus("opencode:choice:0:provider") || f.byFocus("opencode:provider");
  provider().value = "opencode-go";
  provider().fire("change");
  await f.settle();
  fail(new Error("Synthetic provider failure"));
  await f.settle();
  const option = () => provider().children.find(node => node.value === "opencode-go");
  assert.match(option().textContent, /Model check failed/);
  assert.match(f.mount.textContent, /Provider model check failed\. Refresh models to retry\./);
  assert.doesNotMatch(f.mount.textContent, /Checking provider models|No callable ACP models for this provider/);

  const settingsToggle = () => f.byFocus("opencode:settings-toggle");
  settingsToggle().fire("click");
  await f.settle();
  settingsToggle().fire("click");
  await f.settle();
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  assert.equal(requests.length, 1, "a settled failure must not auto-retry on repeated entry");
});

test("a successful empty OpenCode provider check is not reported as a failure", async () => {
  const ready = { id: "other/ready", label: "Ready",
    effortOptions: [{ id: "default", label: "Default" }] };
  const slow = { ...ready, id: "opencode-go/slow", label: "Slow" };
  const agent = codexAgent({ kind: "opencode", label: "OpenCode", modelOptions: [ready],
    availableModelCatalog: [ready, slow] });
  const f = fixture({ agents: [agent] });
  let finish;
  f.bridge.refreshAgentModels = () => new Promise(resolve => { finish = resolve; });
  await f.settle();
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "opencode");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const provider = () => f.byFocus("opencode:choice:0:provider") || f.byFocus("opencode:provider");
  provider().value = "opencode-go";
  provider().fire("change");
  await f.settle();
  finish({ refreshed: true });
  await f.settle();
  assert.match(provider().children.find(node => node.value === "opencode-go").textContent, /No models available/);
  assert.match(f.mount.textContent, /No callable ACP models for this provider/);
  assert.doesNotMatch(f.mount.textContent, /Model check failed|Checking provider models/);
});

test("OpenCode provider switches queue only the latest selected route", async () => {
  const model = id => ({ id: id + "/model", label: id,
    effortOptions: [{ id: "default", label: "Default" }] });
  const ready = model("ready");
  const first = model("first");
  const skipped = model("skipped");
  const latest = model("latest");
  const agent = codexAgent({ kind: "opencode", label: "OpenCode", modelOptions: [ready],
    availableModelCatalog: [ready, first, skipped, latest] });
  const f = fixture({ agents: [agent] });
  const requests = [];
  const finishes = [];
  f.bridge.refreshAgentModels = request => {
    requests.push(JSON.parse(JSON.stringify(request)));
    return new Promise(resolve => { finishes.push(resolve); });
  };
  await f.settle();
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "opencode");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const provider = () => f.byFocus("opencode:choice:0:provider") || f.byFocus("opencode:provider");
  const option = id => provider().children.find(node => node.value === id);
  provider().value = "first";
  provider().fire("change");
  await f.settle();
  provider().value = "skipped";
  provider().fire("change");
  await f.settle();
  assert.equal(requests.length, 1);
  assert.match(option("skipped").textContent, /Check pending/);
  assert.match(f.mount.textContent, /Provider model check is pending; this may take a moment/);

  provider().value = "latest";
  provider().fire("change");
  await f.settle();
  assert.equal(requests.length, 1);
  assert.match(option("latest").textContent, /Check pending/);
  assert.match(option("skipped").textContent, /Select to check models/);

  f.bridge.agents = [{ ...agent, modelOptions: [ready, first] }];
  finishes[0]({ refreshed: true });
  await f.settle();
  assert.deepEqual(requests.map(request => request.modelIds[0]), [first.id, latest.id]);
  assert.match(option("latest").textContent, /Checking models/);

  f.bridge.agents = [{ ...agent, modelOptions: [ready, first, latest] }];
  finishes[1]({ refreshed: true });
  await f.settle();
  assert.equal(option("latest").textContent, "latest");
});

test("trusted full host targets show checkout metadata and the legend accents the effort", async () => {
  const copies = [];
  const f = fixture({ clipboard: { writeText: value => new Promise((resolve, reject) => {
    copies.push({ value, resolve, reject });
  }) }, host: {
  projectCouncilPresence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }),
  trustedHostRoutes: async () => ({ launchState: "ready", launchReason: "ready", checkingAgents: [], routes: [{
    routeId: "codex-trusted-host", agentKind: "codex-acp", accessModes: ["trusted-full-host"], selectable: true,
    targetModes: ["read-only", "isolated-worktree", "current-branch"], runtimeDigest: "b".repeat(64),
    launchState: "ready", launchReason: "ready",
  }] }),
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();

  const route = () => find(cardsIn(f.mount)[0],
    node => node.getAttribute?.("data-acp-trusted-host-choice") === "codex-trusted-host");
  assert.ok(route(), "the trusted full host route renders");
  route().checked = true;
  route().fire("change");
  await f.settle();
  // Checking a route adds that access; show the trusted settings on their own.
  setPickerCheck(modeInput(f, false), false);
  await f.settle();
  // Until a workspace is chosen the preview is incomplete and shows no checkout.
  const pending = find(cardsIn(f.mount)[0], hasAttr("data-acp-choice-access-workspace"));
  assert.ok(pending.hasAttribute("data-acp-choice-incomplete"));
  assert.ok(find(pending, hasAttr("data-acp-choice-incomplete-note")));
  assert.equal(findAll(pending, hasAttr("data-acp-checkout-copy")).length, 0);
  setPickerCheck(find(cardsIn(f.mount)[0], node =>
    node.hasAttribute?.("data-acp-writer-target-choice") && !node.disabled), true);
  await f.settle();

  const card = cardsIn(f.mount)[0];
  const options = find(card, hasAttr("data-acp-sandbox-options"));
  assert.equal(options.getAttribute("data-acp-sandbox-mode"), "trusted-full-host");
  const workspaceOptions = findAll(find(card, node => node.getAttribute?.("data-acp-mode-workspace") === "trusted-full-host"), hasAttr("data-acp-workspace-option"));
  const rows = Object.fromEntries(workspaceOptions.map(option => [
    option.getAttribute("data-acp-workspace-option"),
    findAll(option, node => hasAttr("data-acp-checkout-path")(node) || hasAttr("data-acp-checkout-branch")(node))
      .map(node => find(node, child => child.tagName === "CODE")?.textContent),
  ]));
  const path = "/proj";
  assert.deepEqual(rows, {
    "read-only": [path],
    "isolated-worktree": [path, "topic/example"],
    "current-branch": [path, "topic/example"],
  });

  assert.equal(findAll(options, node => node.tagName === "BUTTON" &&
    (node.textContent === "Copy" || node.getAttribute("aria-label")?.startsWith("Copy "))).length, 0);
  const preview = find(card, hasAttr("data-acp-choice-access-workspace"));
  assert.ok(!preview.hasAttribute("data-acp-choice-incomplete"));
  assert.equal(findAll(preview, hasAttr("data-acp-checkout-copy")).length, 2);
  for (const [attr, value, label] of [
    ["data-acp-checkout-path", path, "Copy project path"],
    ["data-acp-checkout-branch", rows["isolated-worktree"][1], "Copy source branch"],
  ]) {
    const row = find(preview, hasAttr(attr));
    assert.equal(find(row, node => node.tagName === "CODE")?.textContent, value);
    const copy = find(row, hasAttr("data-acp-checkout-copy"));
    assert.equal(copy?.tagName, "BUTTON");
    assert.equal(copy.type, "button");
    assert.equal(copy.textContent, "⧉");
    assert.equal(copy.getAttribute("aria-label"), label);
    assert.ok(copy.getAttribute("data-acp-focus"));
  }
  const copy = find(preview, hasAttr("data-acp-checkout-copy"));
  const feedback = find(preview, hasAttr("data-acp-checkout-copy-status"));
  copy.click();
  assert.equal(feedback.textContent, "");
  copies[0].resolve();
  await f.settle();
  assert.equal(copies[0].value, path);
  assert.equal(feedback.textContent, "Copied");
  copy.click();
  copy.click();
  copies[2].reject(new Error("test clipboard unavailable"));
  await f.settle();
  assert.equal(feedback.textContent, "Copy failed. Select the text to copy it.");
  copies[1].resolve();
  await f.settle();
  assert.equal(feedback.textContent, "Copy failed. Select the text to copy it.");

  assert.equal(find(card, hasAttr("data-acp-access-legend-effort"))?.textContent, "high");
  const css = find(f.mount, node => node.tagName === "STYLE").textContent;
  assert.match(css, /\[data-acp-choice-access-workspace\]\)\{box-sizing:border-box;width:50%;/);
  assert.doesNotMatch(css, /data-acp-choice-access-workspace\][^{}]*\{width:30%/);
  assert.match(css, /@container \(max-width:620px\)\{[^{}]*data-acp-choice-access-workspace\]\)\{width:100%\}/);
});

test("model choice edits immediately update inline and Workbench Council rosters", async () => {
  const kind = "codex-acp";
  const sol = "gpt-6.2-sol", astra = "gpt-6.2-astra";
  const roles = Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
    .map(role => [role, { quorum: 1, width: 1, parallelAgents: 1 }]));
  const modelOptions = [sol, astra].map(id => ({ id, label: id,
    effortOptions: ["high", "xhigh"].map(effort => ({ id: effort, label: effort })) }));
  const claude = { ...otherAgent(), kind: "claude-code", label: "Claude",
    modelOptions: [{ id: "sonnet", label: "Sonnet", effortOptions: [{ id: "high", label: "High" }] }] };
  const f = fixture({ agents: [codexAgent({ modelOptions }), claude], host: {
    async loadCouncilDefaults() { return { loaded: true, turnPolicy: { revision: REVISION, roles } }; },
  } });
  await f.settle();
  await selectCodexModel(f, sol, "xhigh");
  const workbench = f.mountWorkbench();
  await f.settle();

  const change = (focus, value, root = f.mount) => {
    const control = f.byFocus(focus, root);
    assert.ok(control, "expected picker control " + focus);
    if (typeof value === "boolean") control.checked = value;
    else control.value = value;
    control.fire("change");
  };
  change("claude-code:select-agent", true);
  change("claude-code:model", "sonnet");
  for (const role of ["investigator", "workhorse"]) change("role-" + role, true);
  f.byFocus("role-toggle-unassigned").fire("click");
  const member = (role, model, effort) => "member-" + role + "-" +
    JSON.stringify([kind, model, effort, "sandboxed", "read-only", null, null, null]);
  change(member("investigator", sol, "xhigh"), true);
  const check = (model, effort, present) => {
    for (const root of [f.mount, workbench]) {
      for (const role of ["investigator", "workhorse"]) {
        assert.equal(Boolean(f.byFocus(member(role, model, effort), root)), present, role + " candidate");
        assert.ok(f.byFocus("member-" + role + "-" + JSON.stringify(["claude-code", "sonnet", "high",
          "sandboxed", "read-only", null, null, null]), root));
      }
      assert.equal(Boolean(f.byFocus("unassigned-" + JSON.stringify([kind, model, effort, "sandboxed", "read-only", null, null, null]), root)), present, "unassigned choice");
      assert.equal(f.byFocus(member("investigator", sol, "xhigh"), root)?.checked, true, "existing assignment");
    }
  };
  assert.equal(f.byFocus("save-favourite").disabled, false);
  f.byFocus(kind + ":add-choice", workbench).fire("click");
  check(sol, "xhigh", true);
  assert.equal(f.byFocus("save-favourite").disabled, true);
  change(kind + ":choice:0:model", astra, workbench);
  change(kind + ":choice:0:effort", "high", workbench);
  check(astra, "high", true);
  assert.equal(f.byFocus("save-favourite").disabled, false);
  change("role-planner", true);
  change(member("planner", astra, "high"), true);
  change("main-planner", true);
  check(astra, "high", true);
  for (const root of [f.mount, workbench]) {
    assert.equal(f.byFocus(member("planner", astra, "high"), root).checked, true);
    assert.equal(f.byFocus("unassigned-" + JSON.stringify([kind, astra, "high", "sandboxed", "read-only", null, null, null]), root).checked, false);
  }
  change(kind + ":choice:0:effort", "xhigh");
  check(astra, "high", false);
  check(astra, "xhigh", true);
  f.byFocus(kind + ":choice:1:remove-group").fire("click");
  check(astra, "xhigh", false);
  check(sol, "xhigh", true);
});

// Synthetic private locations. None of them may reach renderer storage.
const PRIVATE = "/srv/private-fixture";
const ROOT = PRIVATE + "/project";
const FOLDER = PRIVATE + "/assigned";
const OUTPUT = PRIVATE + "/output";
const TUPLE = JSON.stringify(["codex-acp", "gpt-fast", "medium"]);
const KEYS = {
  access: "codex-linux-acp-access-preferences-v1:" + TASK_ID,
  role: "codex-linux-acp-role-preferences-v1:" + TASK_ID,
  drafts: "codex-linux-acp-turn-picker-drafts-v1",
  presets: "codex-linux-acp-council-presets-v1",
  grant: "codex-linux-acp-prior-grant-v1:" + TASK_ID,
  corrupt: "codex-linux-acp-role-preferences-v1:corrupt",
  workbench: "codex-linux-acp-draft-workbench-v1",
};

function memoryStorage(initial = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    get length() { return rows.size; },
    key: index => [...rows.keys()][index] ?? null,
    getItem: key => rows.has(key) ? rows.get(key) : null,
    setItem: (key, value) => { rows.set(key, String(value)); },
    removeItem: key => { rows.delete(key); },
  };
}

// `accessMode: null` leaves the field out, as records older than access choices did.
function legacyStorage({ assigned = true, output = true, writes = true, accessMode = "sandboxed" } = {}) {
  const config = { modelId: "gpt-fast", effortId: "medium", catalogRevision: REVISION, runtimeRevision: REVISION,
    ...(accessMode ? { accessMode } : {}) };
  const draft = { savedAt: Date.now() - 1000, selected: ["codex-acp"], configs: [["codex-acp", config]],
    projectRoot: ROOT, writePreferences: writes ? [[TUPLE, true]] : [],
    projectRoleSeats: [{ role: "workhorse", kind: "codex-acp", seat: { workspace: { path: FOLDER } } }],
    projectCouncilSignature: JSON.stringify([ROOT, ["codex-acp"], []]) };
  return memoryStorage({
    [KEYS.access]: JSON.stringify({ version: 1, projectRoot: ROOT, writerTargets: writes ? [[TUPLE, "current-branch"]] : [],
      trustedHostChoices: [], assignedFolders: assigned ? [[TUPLE, { path: FOLDER, access: "read-only" }]] : [],
      outputFolders: output ? [[TUPLE, OUTPUT]] : [] }),
    [KEYS.role]: JSON.stringify(draft),
    [KEYS.drafts]: JSON.stringify({ [TASK_ID]: draft }),
    [KEYS.presets]: JSON.stringify({ previous: { savedAt: Date.now() - 1000, selected: draft.selected,
      configs: draft.configs, turnSettings: { projectRoot: ROOT, preferences: {} } } }),
    [KEYS.grant]: JSON.stringify({ threadId: TASK_ID, tuples: [
      { workspace: { path: FOLDER, access: "read-write" }, outputFolder: OUTPUT }] }),
    [KEYS.corrupt]: "{" + ROOT,
    "unrelated-app-key": JSON.stringify({ projectRoot: ROOT }),
    "codex-linux-acp-panel-view-v1": "advanced",
  });
}

function assertNoStoredPaths(localStorage, sessionStorage) {
  for (const storage of [localStorage, sessionStorage]) {
    for (const [key, value] of storage.rows) {
      if (key === "unrelated-app-key") continue;
      assert.equal(value.includes("private-fixture"), false, "a draft record kept a filesystem path");
    }
  }
}

async function sendGrant(view) {
  let prepared = null;
  view.bridge.prepareGrant = async params => { prepared = params; throw new Error("stop after capture"); };
  await view.picker.wrap(async () => {}, TASK_ID)().catch(() => {});
  assert.notEqual(prepared, null, "Send did not prepare a grant");
  return JSON.stringify(prepared);
}

// A Send also reports how long its own preflight took, so two identical requests
// can differ in that one measurement.
async function sendRequest(view) {
  const { rendererPreflightMs, ...request } = JSON.parse(await sendGrant(view));
  return request;
}

test("legacy draft records are scrubbed on load without touching other storage", () => {
  const localStorage = legacyStorage();
  const sessionStorage = memoryStorage({ [KEYS.workbench]: JSON.stringify({ id: "draft-one", projectRoot: ROOT }) });
  const unrelated = localStorage.getItem("unrelated-app-key");
  fixture({ globals: { localStorage, sessionStorage }, projectRoot: ROOT });
  assertNoStoredPaths(localStorage, sessionStorage);
  assert.equal(localStorage.getItem("unrelated-app-key"), unrelated);
  assert.equal(localStorage.getItem("codex-linux-acp-panel-view-v1"), "advanced");
  assert.equal(localStorage.getItem(KEYS.corrupt), null);
  assert.equal(JSON.parse(sessionStorage.getItem(KEYS.workbench)).id, "draft-one");
  const [prior] = JSON.parse(localStorage.getItem(KEYS.grant)).tuples;
  assert.equal(prior.workspace.access, "read-write");
  assert.equal(prior.workspace.path, "folder not retained");
  assert.equal(prior.outputFolder, "folder not retained");
  assert.deepEqual(JSON.parse(localStorage.getItem(KEYS.access)).withheldFolders, [TUPLE]);
  // A withheld report folder is tracked apart from the workspace, so choosing one never releases the other.
  assert.deepEqual(JSON.parse(localStorage.getItem(KEYS.access)).withheldOutputs, [TUPLE]);
});

for (const [name, choice, kept] of [
  ["assigned folder", { output: false }, FOLDER],
  ["output folder", { assigned: false, writes: false }, OUTPUT],
]) test("switching chats keeps the " + name + " in memory while storage stays path-free", async () => {
  const localStorage = legacyStorage(choice), sessionStorage = memoryStorage();
  const view = fixture({ globals: { localStorage, sessionStorage }, projectRoot: ROOT });
  await view.settle();
  view.entry.ref(null);
  await view.settle();
  // Visit enough other chats to evict the first chat's in-memory draft state.
  for (let index = 0; index < 24; index += 1) {
    const other = view.picker.Entry({ jsx: (_, props) => props, taskId: "other-" + index, projectRoot: ROOT, submitKey() {} });
    const node = new view.Element("div");
    other.ref(node);
    other.ref(null);
    await view.settle();
  }
  assert.equal(view.picker.getProjectRoot(TASK_ID), null, "the first chat was not evicted");
  view.entry.ref(view.mount);
  await view.settle();
  assert.equal(view.picker.getProjectRoot(TASK_ID), ROOT);
  const grant = await sendGrant(view);
  assert.equal(grant.includes(kept), true);
  assertNoStoredPaths(localStorage, sessionStorage);
});

// Storage as a new renderer sees it: path-free records and none of the memory.
function restartedStorage() {
  const first = legacyStorage();
  fixture({ globals: { localStorage: first, sessionStorage: memoryStorage() }, projectRoot: ROOT });
  return memoryStorage(Object.fromEntries(first.rows));
}

async function refusedSend(view, reason = /lost its folder at restart/) {
  let prepared = 0, submitted = 0;
  view.bridge.prepareGrant = async () => { prepared += 1; throw new Error("unexpected"); };
  await assert.rejects(view.picker.wrap(async () => { submitted += 1; }, TASK_ID)(), reason);
  assert.deepEqual([prepared, submitted], [0, 0], "a held choice was dispatched");
}

test("a restart holds a folder-bound choice until the default workspace is chosen", async () => {
  const restarted = restartedStorage(), sessionStorage = memoryStorage();
  const view = fixture({ globals: { localStorage: restarted, sessionStorage }, projectRoot: ROOT });
  await view.settle();
  assert.equal(view.picker.getProjectRoot(TASK_ID), ROOT);
  assert.deepEqual([...view.picker.getSelectedAgentKinds(TASK_ID)], ["codex-acp"]);
  assert.equal(view.picker.getModelChoices(TASK_ID, "codex-acp").length, 0);
  assert.equal(view.picker.getSelection(TASK_ID, "codex-acp"), null);
  await refusedSend(view);
  // Neither another restart nor a repeated Send releases the hold.
  const again = fixture({ globals: { localStorage: memoryStorage(Object.fromEntries(restarted.rows)), sessionStorage },
    projectRoot: ROOT });
  await again.settle();
  await refusedSend(again);
  assert.ok(find(again.mount, node => node.textContent.includes("Confirm the workspace for a restored choice before Send.")));
  const confirm = find(again.mount, node => node.getAttribute?.("data-acp-withheld-folder-default") === TUPLE);
  assert.ok(confirm, "the default workspace choice is not offered");
  confirm.click();
  await again.settle();
  assert.equal(again.picker.getModelChoices(TASK_ID, "codex-acp").length, 1);
  const grant = await sendGrant(again);
  assert.equal(grant.includes("gpt-fast"), true);
  assert.equal(grant.includes(FOLDER) || grant.includes(OUTPUT), false);
  assert.equal(grant.includes("current-branch"), false);
  assertNoStoredPaths(restarted, sessionStorage);
});

test("a held choice leaves an unrelated model choice usable", async () => {
  const restarted = restartedStorage();
  for (const key of [KEYS.role, KEYS.drafts]) {
    const record = JSON.parse(restarted.getItem(key));
    for (const draft of key === KEYS.role ? [record] : Object.values(record))
      draft.configs[0][1] = { ...draft.configs[0][1], modelId: "gpt-standard" };
    restarted.setItem(key, JSON.stringify(record));
  }
  const view = fixture({ globals: { localStorage: restarted, sessionStorage: memoryStorage() }, projectRoot: ROOT });
  await view.settle();
  assert.equal(view.picker.getModelChoices(TASK_ID, "codex-acp").length, 1);
  assert.equal((await sendGrant(view)).includes("gpt-standard"), true);
});

test("a restart under a different project does not adopt the saved project scope", async () => {
  const localStorage = legacyStorage(), sessionStorage = memoryStorage();
  fixture({ globals: { localStorage, sessionStorage }, projectRoot: ROOT });
  const restarted = memoryStorage(Object.fromEntries(localStorage.rows));
  const view = fixture({ globals: { localStorage: restarted, sessionStorage }, projectRoot: "/proj" });
  await view.settle();
  assert.equal(view.picker.getProjectRoot(TASK_ID), "/proj");
  await refusedSend(view);
  assertNoStoredPaths(restarted, sessionStorage);
});

async function branchRows({ presence, localStorage, projectRoot }) {
  const f = fixture({ globals: { localStorage, sessionStorage: memoryStorage() }, projectRoot, host: {
    projectCouncilPresence: presence,
    trustedHostRoutes: async () => ({ launchState: "ready", launchReason: "ready", checkingAgents: [], routes: [{
      routeId: "codex-trusted-host", agentKind: "codex-acp", accessModes: ["trusted-full-host"], selectable: true,
      targetModes: ["read-only", "isolated-worktree", "current-branch"], runtimeDigest: "b".repeat(64),
      launchState: "ready", launchReason: "ready",
    }] }),
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const route = find(cardsIn(f.mount)[0],
    node => node.getAttribute?.("data-acp-trusted-host-choice") === "codex-trusted-host");
  route.checked = true;
  route.fire("change");
  await f.settle();
  return { f, texts: () => findAll(cardsIn(f.mount)[0], hasAttr("data-acp-checkout-branch"))
    .map(node => find(node, child => child.tagName === "CODE")?.textContent),
  states: () => findAll(cardsIn(f.mount)[0], hasAttr("data-acp-checkout-branch"))
    .map(node => node.getAttribute("data-acp-checkout-branch-state")) };
}

test("a source branch lookup in progress reads Checking, not Unavailable, until the host answers", async () => {
  let answer;
  const pending = new Promise(resolve => { answer = resolve; });
  const view = await branchRows({ presence: () => pending, localStorage: memoryStorage(), projectRoot: "/proj" });
  assert.ok(view.texts().length > 0 && view.texts().every(text => text === "Checking…"));
  answer({ present: false, gitCheckout: true, projectBranch: "topic/example" });
  await view.f.settle();
  assert.ok(view.texts().every(text => text === "topic/example"));
});

test("the last verified source branch survives a restart for the same project only and clears when the host finds none", async () => {
  const localStorage = memoryStorage(), never = () => new Promise(() => {});
  const first = await branchRows({ localStorage, projectRoot: "/proj",
    presence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }) });
  assert.ok(first.texts().every(text => text === "topic/example"));
  for (const [, value] of localStorage.rows) assert.equal(value.includes("/proj"), false, "the cache stored a path");

  const warm = await branchRows({ localStorage, projectRoot: "/proj", presence: never });
  assert.ok(warm.texts().length > 0 && warm.texts().every(text => text === "topic/example"),
    "a restarted picker shows the cached branch while the host lookup is pending");
  const other = await branchRows({ localStorage, projectRoot: "/other", presence: never });
  assert.ok(other.texts().length > 0 && other.texts().every(text => text === "Checking…"),
    "another project never borrows a cached branch");

  await branchRows({ localStorage, projectRoot: "/proj",
    presence: async () => ({ present: false, gitCheckout: true, projectBranch: null }) });
  const cleared = await branchRows({ localStorage, projectRoot: "/proj", presence: never });
  assert.ok(cleared.texts().every(text => text === "Checking…"), "a host answer with no branch invalidates the cache");
});

test("a failed branch lookup drops the cached branch and reads Unavailable, never the stale value", async () => {
  const localStorage = memoryStorage();
  await branchRows({ localStorage, projectRoot: "/proj",
    presence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }) });
  const failed = await branchRows({ localStorage, projectRoot: "/proj", presence: async () => { throw new Error("offline"); } });
  assert.ok(failed.texts().length > 0 && failed.texts().every(text => text === "Unavailable"),
    "a rejected lookup must not keep rendering the unverified cached branch");
  const malformed = await branchRows({ localStorage, projectRoot: "/proj", presence: async () => ({}) });
  assert.ok(malformed.texts().every(text => text === "Unavailable"));
});

test("the source branch is requested while ACP is off or starting, never waiting on the council", async () => {
  for (const host of [{ acpEnabled: false, acpEnabledForChat: () => false },
    { acpStartupPending: true, acpEnabledForChat: () => false }]) {
    const asked = [];
    const view = fixture({ projectRoot: "/proj", host: { ...host,
      projectCouncilPresence: async ({ projectRoot }) => { asked.push(projectRoot); return { present: false, gitCheckout: true, projectBranch: "topic/example", branchState: "branch" }; } } });
    await view.settle();
    assert.deepEqual(asked, ["/proj"], "the project's own branch is asked for without ACP");
  }
});

// Sandboxed project access: the read-only option shows the source branch from the
// same host lookup as the choice preview, and only what that lookup answered.
async function sandboxReadOnlyView({ presence, localStorage = memoryStorage(), projectRoot = "/proj" }) {
  const f = fixture({ globals: { localStorage, sessionStorage: memoryStorage() }, projectRoot, host: {
    projectCouncilPresence: presence,
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const card = cardsIn(f.mount)[0];
  return { f, card, option: find(card, node => node.getAttribute?.("data-acp-workspace-option") === "read-only") };
}

test("a sandboxed read-only project option names the source branch that the preview names", async () => {
  const view = await sandboxReadOnlyView({ presence: async () => ({
    present: false, gitCheckout: true, projectBranch: "topic/example",
  }) });
  const row = find(view.option, hasAttr("data-acp-checkout-branch"));
  assert.ok(row, "the read-only option has a source branch row");
  assert.equal(find(row, node => node.tagName === "CODE")?.textContent, "topic/example");
  assert.equal(row.getAttribute("data-acp-checkout-branch-state"), "known");
  const previewRow = find(find(view.card, hasAttr("data-acp-choice-access-workspace")),
    hasAttr("data-acp-checkout-branch"));
  assert.equal(find(previewRow, node => node.tagName === "CODE")?.textContent, "topic/example");
});

test("reopening sandboxed workspace settings refreshes the source branch for the same project", async () => {
  let projectBranch = "previous-branch";
  const { f } = await sandboxReadOnlyView({ presence: async () => ({
    present: false, gitCheckout: true, projectBranch,
  }) });
  const toggle = () => find(cardsIn(f.mount)[0], hasAttr("data-acp-workspace-toggle"));
  if (toggle().getAttribute("aria-expanded") === "true") {
    toggle().click();
    await f.settle();
  }
  projectBranch = "updated-branch";
  toggle().click();
  await f.settle();
  const option = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-workspace-option") === "read-only");
  assert.equal(find(find(option, hasAttr("data-acp-checkout-branch")), node => node.tagName === "CODE")?.textContent, "updated-branch");
});

test("a sandboxed read-only option reports a detached HEAD or a non-Git folder without inventing a branch", async () => {
  for (const [answer, text, state] of [
    [{ present: false, gitCheckout: true, branchState: "detached" }, "Detached HEAD", "detached"],
    [{ present: false, gitCheckout: false }, "Not a Git checkout", "not-git"],
  ]) {
    const view = await sandboxReadOnlyView({ presence: async () => answer });
    const row = find(view.option, hasAttr("data-acp-checkout-branch"));
    assert.equal(find(row, node => node.tagName === "CODE")?.textContent, text, text);
    assert.equal(row.getAttribute("data-acp-checkout-branch-state"), state, state);
    assert.ok(find(view.option, hasAttr("data-acp-checkout-path")), "the project path row stays on the option");
  }
});

test("a sandboxed read-only option without a project keeps its review label and shows no branch row", async () => {
  const view = await sandboxReadOnlyView({ projectRoot: null, presence: async () => ({
    present: false, gitCheckout: true, projectBranch: "topic/example",
  }) });
  assert.ok(view.option, "the read-only option renders");
  assert.equal(find(view.option, hasAttr("data-acp-checkout-meta")), null);
  assert.equal(find(view.option, hasAttr("data-acp-checkout-branch")), null);
});

test("a source branch answer names a detached HEAD, a non-Git folder and a Git failure separately", async () => {
  for (const [answer, text, state] of [
    [{ present: false, gitCheckout: true, branchState: "detached" }, "Detached HEAD", "detached"],
    [{ present: false, gitCheckout: false }, "Not a Git checkout", "not-git"],
    [{ present: false, gitCheckout: true, branchState: "unavailable" }, "Unavailable", "unavailable"],
  ]) {
    const view = await branchRows({ presence: async () => answer, localStorage: memoryStorage(), projectRoot: "/proj" });
    assert.ok(view.texts().length > 0 && view.texts().every(value => value === text), text);
    assert.ok(view.states().every(value => value === state), state);
  }
});

test("a cached branch reads last known while checking, and a Git failure keeps it for the next start", async () => {
  const localStorage = memoryStorage(), never = () => new Promise(() => {});
  await branchRows({ localStorage, projectRoot: "/proj",
    presence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example", branchState: "branch" }) });
  const warm = await branchRows({ localStorage, projectRoot: "/proj", presence: never });
  assert.ok(warm.states().length > 0 && warm.states().every(value => value === "stale"), "cached value is labelled stale");
  const failed = await branchRows({ localStorage, projectRoot: "/proj",
    presence: async () => ({ present: false, gitCheckout: true, branchState: "unavailable" }) });
  assert.ok(failed.texts().every(text => text === "Unavailable"), "the failed lookup does not show the unverified value");
  const next = await branchRows({ localStorage, projectRoot: "/proj", presence: never });
  assert.ok(next.texts().every(text => text === "topic/example"), "a Git failure did not erase the last verified branch");
  await branchRows({ localStorage, projectRoot: "/proj",
    presence: async () => ({ present: false, gitCheckout: true, branchState: "detached" }) });
  const afterDetach = await branchRows({ localStorage, projectRoot: "/proj", presence: never });
  assert.ok(afterDetach.texts().every(text => text === "Checking…"), "a detached HEAD invalidates the cached branch");
});

test("a host without a council presence check never shows Checking forever", async () => {
  const view = await branchRows({ localStorage: memoryStorage(), projectRoot: "/proj", presence: undefined });
  assert.ok(view.texts().every(text => text !== "Checking…"));
});

// Two agents are loaded and assigned to roles; the second is then disabled, as
// after an owner pauses agents and restarts. Its saved members are stale.
async function staleRoleSend(seats, { partialInventoryAtSend = false } = {}) {
  const roles = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const agents = [codexAgent(), codexAgent({ kind: "second-acp", label: "Second",
    modelOptions: [{ id: "gpt-standard", label: "GPT Standard", supportsFastMode: false,
      effortOptions: [{ id: "high", label: "High" }] }] })];
  const modelOf = { "codex-acp": "gpt-fast", "second-acp": "gpt-standard" };
  const modelLabel = { "gpt-fast": "GPT Fast", "gpt-standard": "GPT Standard" };
  const agentStates = { "codex-acp": "enabled", "second-acp": "enabled" };
  const seated = new Set(seats.flatMap(([, seatRoles]) => seatRoles));
  const f = fixture({ agents, globals: { localStorage: memoryStorage({ "codex-linux-acp-panel-view-v1": "advanced" }),
    sessionStorage: memoryStorage() }, host: {
    agentStates,
    projectCouncilPresence: async () => ({ present: true, gitCheckout: false }),
    loadCouncilDefaults: async () => ({ loaded: true,
      defaults: seats.map(([kind, seatRoles]) => ({ kind, modelId: modelOf[kind], effortId: "high", roles: seatRoles, access: { mode: "sandboxed", target: "read-only" } })),
      turnPolicy: { revision: REVISION, roles: Object.fromEntries(roles.map(role =>
        [role, { quorum: 1, width: 3, parallelAgents: 2 }])) } }),
  } });
  await f.settle();
  find(f.mount, node => node.textContent === "Load project council").fire("click");
  await f.settle();
  const label = role => role[0].toUpperCase() + role.slice(1);
  for (const role of seated) {
    find(f.mount, node => node.getAttribute?.("data-acp-edit-members") === role).fire("click");
    await f.settle();
  }
  for (const [kind, seatRoles] of seats) for (const role of seatRoles) {
    const box = find(f.mount, node => node.getAttribute?.("aria-label") ===
      "Allow " + modelLabel[modelOf[kind]] + " / High as " + label(role));
    assert.ok(box, "the " + role + " role lists " + kind);
    box.checked = true; box.fire("change");
    await f.settle();
  }
  // A partial inventory has not reported the agent yet; a settled one disables it.
  if (partialInventoryAtSend) delete agentStates["second-acp"]; else agentStates["second-acp"] = "disabled";
  await f.settle();
  const grant = JSON.parse(await sendGrant(f));
  assert.ok(grant.councilPreferences && grant.councilPreferences.selectedMembers,
    "the prepared grant carries the role preferences");
  return grant.councilPreferences;
}

test("Send trims saved role members the exact selection cannot grant", async () => {
  const preferences = await staleRoleSend([["codex-acp", ["workhorse", "critic"]], ["second-acp", ["workhorse"]]]);
  assert.deepEqual(preferences.selectedMembers.workhorse.map(member => member.modelId), ["gpt-fast"]);
  assert.equal(preferences.parallelAgents.workhorse, 2);
  assert.deepEqual(preferences.selectedMembers.critic.map(member => member.modelId), ["gpt-fast"]);
});

test("Send turns a role off only when every saved member is stale", async () => {
  const preferences = await staleRoleSend([["codex-acp", ["critic"]], ["second-acp", ["workhorse"]]]);
  assert.deepEqual(preferences.selectedMembers.workhorse, []);
  assert.equal(preferences.parallelAgents.workhorse, 0);
  assert.deepEqual(preferences.selectedMembers.critic.map(member => member.modelId), ["gpt-fast"]);
  assert.equal(preferences.parallelAgents.critic, 2, "a valid role still sends");
});

test("Send keeps saved role members while an agent is missing from a partial inventory", async () => {
  const preferences = await staleRoleSend([["codex-acp", ["workhorse"]], ["second-acp", ["workhorse"]]],
    { partialInventoryAtSend: true });
  assert.deepEqual(preferences.selectedMembers.workhorse.map(member => member.modelId).sort(), ["gpt-fast", "gpt-standard"],
    "an unsettled inventory never reads as disabled agents");
});

async function workspaceFolderView(replies) {
  const calls = [];
  const f = fixture({ host: { chooseFolder: async request => { calls.push(request); return replies.shift(); } } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const reveal = find(cardsIn(f.mount)[0], node => node.textContent === "Show workspace and writes");
  if (reveal) { reveal.fire("click"); await f.settle(); }
  const box = () => find(f.mount, hasAttr("data-acp-assigned-folder"));
  const control = name => find(box(), hasAttr(name));
  const shown = () => find(box(), hasAttr("data-acp-selected-folder"))?.textContent ?? "";
  async function press(name) { control(name).fire("click"); await f.settle(); }
  return { f, calls, box, control, shown, press };
}

test("workspace folder chooser records the validated native choice in a read-only field", async () => {
  const v = await workspaceFolderView([{ canceled: false, path: "/example/chosen", kind: "workspace", valid: true }]);
  assert.ok(v.control("data-acp-folder-choose"), "the native chooser button renders");
  assert.ok(!find(v.box(), node => node.textContent === "Validate folder"), "typed validation is gone");
  await v.press("data-acp-folder-choose");
  assert.equal(v.calls.length, 1);
  assert.equal(v.calls[0].kind, "workspace");
  assert.equal(v.calls[0].projectRoot, "/proj");
  assert.equal(v.shown(), "/example/chosen");
  assert.equal(findAll(v.box(), node => node.tagName === "INPUT" && node.type === "text").length, 0,
    "the Existing folder has no text input, not even a read-only one");
});

test("workspace folder chooser keeps the last chosen path when the picker is canceled or fails", async () => {
  const v = await workspaceFolderView([
    { canceled: false, path: "/example/chosen", kind: "workspace", valid: true },
    { canceled: true },
    { error: "The folder could not be validated" },
  ]);
  await v.press("data-acp-folder-choose");
  await v.press("data-acp-folder-choose");
  assert.equal(v.shown(), "/example/chosen");
  assert.equal(v.calls[1].defaultPath, "/example/chosen", "the picker starts at the current folder");
  await v.press("data-acp-folder-choose");
  assert.equal(v.shown(), "/example/chosen");
});

test("workspace folder Clear removes the chosen path and hides itself", async () => {
  const v = await workspaceFolderView([{ canceled: false, path: "/example/chosen", kind: "workspace", valid: true }]);
  await v.press("data-acp-folder-choose");
  assert.equal(v.control("data-acp-folder-clear").hidden, false);
  await v.press("data-acp-folder-clear");
  assert.equal(v.shown(), "");
  assert.equal(v.control("data-acp-folder-clear").hidden, true);
});

// Project subfolder scope. Every path is synthetic.
async function projectFolderView(replies) {
  const calls = [];
  const f = fixture({ host: {
    chooseFolder: async request => { calls.push(request); const next = replies.shift(); return typeof next === "function" ? next() : next; },
    projectCouncilPresence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }),
    trustedHostRoutes: async () => ({ launchState: "ready", launchReason: "ready", checkingAgents: [], routes: [{
      routeId: "codex-trusted-host", agentKind: "codex-acp", accessModes: ["trusted-full-host"], selectable: true,
      targetModes: ["read-only", "isolated-worktree", "current-branch"], runtimeDigest: "b".repeat(64),
      launchState: "ready", launchReason: "ready",
    }] }),
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const route = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-trusted-host-choice") === "codex-trusted-host");
  setPickerCheck(route, true);
  await f.settle();
  setPickerCheck(modeInput(f, false), false);
  await f.settle();
  // The new mode starts with no workspace, so pick read-only as the owner would.
  await pickWorkspace(f, "trusted-full-host", "read-only");
  const box = () => find(f.mount, hasAttr("data-acp-project-folder"));
  const shown = () => find(box(), hasAttr("data-acp-selected-folder"))?.textContent ?? "";
  async function press(name) { find(box(), hasAttr(name)).fire("click"); await f.settle(); }
  async function mode(value) {
    const radio = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-writer-target-choice") === value);
    radio.checked = true; radio.fire("change"); await f.settle();
  }
  async function sent() { return JSON.parse(await sendGrant(f)).agentConfigs[0]; }
  return { f, calls, box, shown, press, mode, sent };
}

for (const target of ["read-only", "isolated-worktree", "current-branch"]) {
  test("project subfolder scope is sent as a relative projectFolder with the " + target + " target", async () => {
    const v = await projectFolderView([{ canceled: false, path: "/proj/packages/app", kind: "workspace", valid: true }]);
    await v.mode(target);
    await v.press("data-acp-project-folder-choose");
    assert.equal(v.calls[0].kind, "workspace");
    assert.equal(v.calls[0].projectRoot, "/proj");
    assert.equal(v.calls[0].defaultPath, "/proj", "the picker starts at the active project");
    assert.equal(v.shown(), "packages/app");
    assert.equal(find(v.box(), hasAttr("data-acp-project-folder-path")).textContent, "Selected path /proj/packages/app");
    const config = await v.sent();
    assert.equal(config.projectFolder, "packages/app");
    assert.equal(config.workspace, undefined, "the scope is an alternative to an external workspace");
  });
}

test("a project subfolder pick outside the project, with dot segments or a backslash is refused and the project is not substituted", async () => {
  const v = await projectFolderView([
    { canceled: false, path: "/elsewhere/app", kind: "workspace", valid: true },
    { canceled: false, path: "/proj/a/../b", kind: "workspace", valid: true },
    { canceled: false, path: "/proj", kind: "workspace", valid: true },
    { canceled: false, path: "/proj-other/app", kind: "workspace", valid: true },
    { canceled: false, path: "/proj/a\\b", kind: "workspace", valid: true },
    { error: "The picked folder could not be validated" },
  ]);
  for (let i = 0; i < 6; i += 1) {
    await v.press("data-acp-project-folder-choose");
    assert.equal(v.shown(), "", "refused pick " + i + " selects nothing");
  }
  assert.equal((await v.sent()).projectFolder, undefined, "an unscoped Send is unchanged");
});

test("a pending project subfolder choice blocks Send and a cleared scope sends none", async () => {
  let release;
  const v = await projectFolderView([
    () => new Promise(resolve => { release = resolve; }),
    { canceled: false, path: "/proj/docs", kind: "workspace", valid: true },
  ]);
  await v.press("data-acp-project-folder-choose");
  await assert.rejects(v.f.picker.wrap(async () => {}, TASK_ID)(), /project folder choice/);
  release({ canceled: true });
  await v.f.settle();
  assert.equal(v.shown(), "", "cancellation keeps the empty selection");
  await v.press("data-acp-project-folder-choose");
  assert.equal(v.shown(), "docs");
  await v.press("data-acp-project-folder-clear");
  assert.equal(v.shown(), "");
  assert.equal((await v.sent()).projectFolder, undefined);
});

const folderInputs = root => findAll(root, node => node.tagName === "INPUT" && (node.type === "text" || node.type === undefined));

test("Existing folder and Parent folder pickers use native choosers, not text inputs, and each accepts one reply", async () => {
  const calls = [];
  let release;
  const f = fixture({ host: { chooseFolder: async request => {
    calls.push(request);
    if (request.kind === "report") return new Promise(resolve => { release = resolve; });
    return { canceled: false, path: "/example/chosen", kind: "workspace", valid: true };
  } } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const reveal = find(cardsIn(f.mount)[0], node => node.textContent === "Show workspace and writes");
  if (reveal) { reveal.fire("click"); await f.settle(); }
  const workspace = () => find(f.mount, hasAttr("data-acp-assigned-folder"));
  const report = () => find(f.mount, hasAttr("data-acp-output-folder"));
  assert.ok(workspace() && report(), "both folder sections render");
  for (const section of [workspace(), report(), find(f.mount, hasAttr("data-acp-project-folder"))].filter(Boolean))
    assert.equal(folderInputs(section).length, 0, "no folder text input remains");
  assert.ok(find(workspace(), node => node.getAttribute?.("aria-label")?.startsWith("Choose workspace folder")));
  assert.ok(find(report(), node => node.getAttribute?.("aria-label")?.startsWith("Choose report output folder")));

  find(workspace(), hasAttr("data-acp-folder-choose")).fire("click"); await f.settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "workspace");
  assert.equal(find(workspace(), hasAttr("data-acp-selected-folder")).textContent, "/example/chosen");
  find(workspace(), hasAttr("data-acp-folder-clear")).fire("click"); await f.settle();

  const chooseReport = () => find(report(), hasAttr("data-acp-folder-choose"));
  chooseReport().fire("click"); await f.settle();
  chooseReport().fire("click"); await f.settle();
  assert.equal(calls.filter(call => call.kind === "report").length, 1, "a pending choice accepts no second picker");
  assert.equal(chooseReport().disabled, true);
  release({ canceled: false, path: "/example/reports", kind: "report", valid: true });
  await f.settle();
  assert.equal(find(report(), hasAttr("data-acp-selected-folder")).textContent, "/example/reports");
});

test("a folder reply of the wrong kind is refused and the selected-path text only appears once selected", async () => {
  const f = fixture({ host: { chooseFolder: async () => ({ canceled: false, path: "/example/chosen", kind: "report", valid: true }) } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const reveal = find(cardsIn(f.mount)[0], node => node.textContent === "Show workspace and writes");
  if (reveal) { reveal.fire("click"); await f.settle(); }
  const box = () => find(f.mount, hasAttr("data-acp-assigned-folder"));
  assert.equal(find(box(), hasAttr("data-acp-selected-folder")), null);
  find(box(), hasAttr("data-acp-folder-choose")).fire("click"); await f.settle();
  assert.equal(find(box(), hasAttr("data-acp-selected-folder")), null, "a workspace picker never accepts a report reply");
});

// Restart with both a workspace and a report folder withheld, and a native
// chooser whose replies the test controls per kind.
async function restartedHoldView(replies) {
  const restarted = restartedStorage(), sessionStorage = memoryStorage();
  const calls = [];
  const view = fixture({ globals: { localStorage: restarted, sessionStorage }, projectRoot: ROOT,
    host: { chooseFolder: async request => {
      calls.push(request.kind);
      const next = replies[request.kind].shift();
      return typeof next === "function" ? next() : next;
    } } });
  await view.settle();
  const holdOffered = () => Boolean(find(view.mount, node => node.getAttribute?.("data-acp-withheld-folder-default") === TUPLE));
  const choose = async kind => {
    find(view.mount, node => node.getAttribute?.("data-acp-folder-choose") === kind).fire("click");
    await view.settle();
  };
  const stored = () => JSON.parse(restarted.getItem(KEYS.access));
  return { view, restarted, sessionStorage, calls, holdOffered, choose, stored };
}
const picked = (kind, name) => ({ canceled: false, path: "/example/" + name, kind, valid: true });

test("a report folder chosen after restart never releases the workspace hold", async () => {
  const h = await restartedHoldView({ report: [picked("report", "reports")], workspace: [picked("workspace", "work")] });
  assert.equal(h.holdOffered(), true);
  await h.choose("report");
  assert.equal(h.holdOffered(), true, "a report folder does not stand in for the workspace");
  await refusedSend(h.view);
  assert.deepEqual(h.stored().withheldFolders, [TUPLE], "the workspace hold survives in storage");
  await h.choose("workspace");
  assert.equal(h.holdOffered(), false, "choosing the workspace releases it once the report folder is also chosen");
  assert.equal(h.view.picker.getModelChoices(TASK_ID, "codex-acp").length, 1);
  assertNoStoredPaths(h.restarted, h.sessionStorage);
});

test("an existing workspace folder chosen after restart settles both holds, since it replaces the report option", async () => {
  const h = await restartedHoldView({ report: [], workspace: [picked("workspace", "work")] });
  assert.equal(h.holdOffered(), true);
  await h.choose("workspace");
  assert.equal(h.holdOffered(), false, "the owner made an explicit workspace choice; nothing falls back to the project");
  assert.equal(h.view.picker.getModelChoices(TASK_ID, "codex-acp").length, 1);
});

test("a rejected, canceled, wrong-kind or stale reply releases neither hold", async () => {
  let release;
  const h = await restartedHoldView({
    workspace: [{ error: "The picked folder could not be validated" }, { canceled: true }, picked("report", "wrong-kind"),
      () => new Promise(resolve => { release = resolve; })],
    report: [{ error: "The picked folder could not be validated" }, { canceled: true }, picked("workspace", "wrong-kind")],
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await h.choose("workspace");
    await h.choose("report");
    assert.equal(h.holdOffered(), true, "attempt " + attempt + " released a hold");
  }
  // A reply that arrives after the project changed is discarded.
  await h.choose("workspace");
  const other = h.view.picker.Entry({ jsx: (_, props) => props, taskId: TASK_ID, projectRoot: "/other", submitKey() {} });
  other.ref(h.view.mount);
  await h.view.settle();
  release(picked("workspace", "late"));
  await h.view.settle();
  // The project switch also withdrew the access pick.
  await refusedSend(h.view, /has no access mode selected/);
  assert.equal(JSON.stringify(h.stored()).includes("/example/late"), false);
});

test("both holds persist independently across further restarts until each is chosen", async () => {
  const h = await restartedHoldView({ report: [picked("report", "reports")], workspace: [] });
  await h.choose("report");
  const again = fixture({ globals: { localStorage: memoryStorage(Object.fromEntries(h.restarted.rows)), sessionStorage: memoryStorage() },
    projectRoot: ROOT });
  await again.settle();
  assert.equal(Boolean(find(again.mount, node => node.getAttribute?.("data-acp-withheld-folder-default") === TUPLE)), true);
  await refusedSend(again);
});

test("same-chat Send refreshes a changed council policy and retains the exact role selection", async () => {
  const agent = codexAgent();
  const model = agent.modelOptions[0];
  const choice = { kind: agent.kind, modelId: model.id, effortId: model.effortOptions[0].id };
  const previousRevision = "1".repeat(64);
  const nextRevision = "2".repeat(64);
  let revision = previousRevision;
  const prepared = [];
  const f = fixture({ agents: [agent], host: {
    loadCouncilDefaults: async () => ({ loaded: true,
      defaults: [{ ...choice, access: { mode: "sandboxed", target: "read-only" }, roles: [revision === previousRevision ? "planner" : "critic"] }],
      turnPolicy: { revision, roles: Object.fromEntries(
        ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"].map(role =>
          [role, { quorum: 1, width: 2, parallelAgents: revision === previousRevision ? 2 : 1 }])
      ) },
    }),
  } });
  f.bridge.prepareGrant = async params => {
    prepared.push(params);
    return { prepared: true, intentId: `council-${prepared.length}` };
  };
  await f.settle();
  f.byFocus("load-project-council").fire("click");
  await f.settle();

  let submits = 0;
  const submit = f.picker.wrap(() => ({ threadId: TASK_ID, turnId: `council-turn-${++submits}` }), TASK_ID);
  await submit();
  revision = nextRevision;
  await submit();

  assert.equal(submits, 2);
  const [first, followUp] = prepared.map(request => request.councilPreferences);
  assert.equal(first.revision, previousRevision);
  assert.equal(followUp.revision, nextRevision);
  assert.equal(followUp.parallelAgents.planner, 1);
  assert.equal(JSON.stringify(followUp.selectedMembers.planner), JSON.stringify([choice]));
  assert.equal(followUp.selectedMembers.critic.length, 0);
});

// Portable per-choice access. Every path, branch and route below is synthetic.
const accessRoute = { routeId: "codex-trusted-host", agentKind: "codex-acp", accessModes: ["trusted-full-host"],
  selectable: true, targetModes: ["read-only", "isolated-worktree", "current-branch"], runtimeDigest: "b".repeat(64),
  launchState: "ready", launchReason: "ready" };
const accessAgent = (capabilities = {}) => codexAgent({ capabilities: { ...codexAgent().capabilities,
  isolatedWorktree: true, nativeCurrentBranch: true, ...capabilities } });
const accessHost = (routes, extra) => ({
  projectCouncilPresence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }),
  trustedHostRoutes: async () => ({ launchState: "ready", launchReason: "ready", checkingAgents: [], routes }),
  ...extra,
});
const savedChoice = (effortId, access) => ({ modelId: "gpt-fast", effortId, catalogRevision: REVISION,
  runtimeRevision: REVISION, ...(access ? { access } : {}) });
const hostCheckout = { mode: "trusted-full-host", target: "current-branch" };
const sandboxWorktree = { mode: "sandboxed", target: "isolated-worktree" };
const accessSummary = prepared => ({
  targets: prepared.agentConfigs.map(config => [config.kind, config.effortId, config.targetMode ?? "read-only"]),
  hosts: prepared.trustedHosts.map(host => [host.effortId, host.routeId]),
});

test("a project favourite round-trips access per choice and skips disabled agents", async () => {
  let saved = null;
  const f = fixture({ agents: [accessAgent()], projectRoot: "/other-project", host: accessHost([accessRoute], {
    readProjectAgentSettings: async () => ({ agentStates: { "codex-acp": "enabled", "claude-code": "disabled" } }),
    projectCouncilFavourite: async ({ preset }) => {
      if (preset) { saved = JSON.parse(JSON.stringify(preset)); return {}; }
      return { preset: { version: 1, configs: [
        ["codex-acp", { ...savedChoice("medium", hostCheckout), alternatives: [savedChoice("high", sandboxWorktree)] }],
        ["claude-code", savedChoice("high", hostCheckout)],
      ] } };
    },
  }) });
  await f.settle();
  f.byFocus("use-favourite").fire("click");
  await f.settle();
  f.byFocus("save-project-favourite").fire("click");
  await f.settle();

  assert.deepEqual(saved.configs.map(([kind, config]) => [kind, config.access, config.alternatives[0].access]),
    [["codex-acp", hostCheckout, sandboxWorktree]]);
  assert.doesNotMatch(JSON.stringify(saved), /routeId|codex-trusted-host|other-project/);
  const prepared = JSON.parse(await sendGrant(f));
  assert.deepEqual(accessSummary(prepared), {
    targets: [["codex-acp", "medium", "current-branch"], ["codex-acp", "high", "isolated-worktree"]],
    hosts: [["medium", "codex-trusted-host"]],
  });
  assert.equal(prepared.agentConfigs.some(config => Object.hasOwn(config, "access")), false);
});

test("a saved access setting this runtime cannot honor holds Send instead of changing", async () => {
  for (const [agent, routes, access] of [
    [accessAgent(), [], { mode: "trusted-full-host", target: "read-only" }],
    [accessAgent({ nativeCurrentBranch: false }), [accessRoute], { mode: "sandboxed", target: "current-branch" }],
  ]) {
    const f = fixture({ agents: [agent], host: accessHost(routes, {
      projectCouncilFavourite: async () => ({ preset: { version: 1,
        configs: [["codex-acp", savedChoice("medium", access)]] } }),
    }) });
    await f.settle();
    f.byFocus("use-favourite").fire("click");
    await f.settle();
    let prepared = 0;
    f.bridge.prepareGrant = async () => { prepared += 1; throw new Error("stop after capture"); };
    await f.picker.wrap(async () => {}, TASK_ID)().catch(() => {});
    assert.equal(prepared, 0, access.mode + " " + access.target);
  }
});

test("loading the project council applies seat access and leaves conflicting choices unset", async () => {
  const roles = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
  const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => ({ loaded: true, autoWorkhorseWrites: false,
      defaults: [
        { kind: "codex-acp", modelId: "gpt-fast", effortId: "medium", roles: ["workhorse"],
          access: { mode: "trusted-full-host", target: "isolated-worktree" } },
        { kind: "codex-acp", modelId: "gpt-fast", effortId: "high", roles: ["planner", "critic"],
          accessConflict: true },
      ],
      turnPolicy: { revision: REVISION, roles: Object.fromEntries(
        roles.map(role => [role, { quorum: 0, width: 2, parallelAgents: 2 }])) },
    }),
  }) });
  await f.settle();
  f.byFocus("load-project-council").fire("click");
  await f.settle();

  assert.equal(await attemptSend(f), null, "the conflicting choice is held");
  await chooseSandboxReadOnly(f, 1);
  assert.deepEqual(accessSummary(JSON.parse(await sendGrant(f))), {
    targets: [["codex-acp", "medium", "isolated-worktree"], ["codex-acp", "high", "read-only"]],
    hosts: [["medium", "codex-trusted-host"]],
  });

  // The owner switches back to the sandbox; a refresh retry must not undo that.
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const sandbox = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-trusted-host-choice") === "read-only");
  setPickerCheck(sandbox, true);
  await f.settle();
  setPickerCheck(modeInput(f, true), false);
  await f.settle();
  // Removing the first row moves this model's card below the other one.
  setExpanded(cardsIn(f.mount)[1], true);
  await f.settle();
  setPickerCheck(find(cardsIn(f.mount)[1], node =>
    node.getAttribute?.("data-acp-writer-target-choice") === "isolated-worktree"), true);
  await f.settle();
  f.byFocus("refresh-council").fire("click");
  await f.settle();
  assert.deepEqual(accessSummary(JSON.parse(await sendGrant(f))).hosts, []);
});

const councilReply = (defaults, extra = {}) => ({ loaded: true, autoWorkhorseWrites: false, defaults,
  turnPolicy: { revision: REVISION, roles: Object.fromEntries(
    ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
      .map(role => [role, { quorum: 0, width: 2, parallelAgents: 2 }])) }, ...extra });
const seat = (effortId, extra) => ({ kind: "codex-acp", modelId: "gpt-fast", effortId, roles: ["workhorse"], ...extra });
const favouriteOf = choice => ({ preset: { version: 1, configs: [["codex-acp", choice]] } });
const sandboxReadOnly = { mode: "sandboxed", target: "read-only" };
const press = async (f, focus) => { f.byFocus(focus).fire("click"); await f.settle(); await f.settle(); };
const openAccess = async f => {
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const reveal = find(cardsIn(f.mount)[0], node => node.textContent === "Show workspace and writes");
  if (reveal) { reveal.fire("click"); await f.settle(); }
};
const pickRadio = async (f, attribute, value) => {
  const radio = find(cardsIn(f.mount)[0], node => node.getAttribute?.(attribute) === value);
  radio.checked = true; radio.fire("change"); await f.settle();
};
const clearCheck = async (f, attribute, value) => {
  setPickerCheck(find(cardsIn(f.mount)[0], node => node.getAttribute?.(attribute) === value), false);
  await f.settle();
};
const sentAccess = async f => accessSummary(JSON.parse(await sendGrant(f)));

test("a project Council sends 64 choices and preserves them when an import offers 65", async () => {
  const agent = codexAgent();
  const modelOptions = Array.from({ length: 65 }, (_, index) => ({
    ...agent.modelOptions[0], id: `choice-${index + 1}`, label: `Choice ${index + 1}`,
  }));
  const defaults = modelOptions.map(model => seat("medium", { modelId: model.id, roles: [], access: sandboxReadOnly }));
  let count = 64;
  const view = fixture({
    agents: [{ ...agent, modelOptions }],
    host: accessHost([], { loadCouncilDefaults: async () => councilReply(defaults.slice(0, count)) }),
  });
  await view.settle();
  await press(view, "load-project-council");
  const sentModels = async () =>
    JSON.parse(await sendGrant(view)).agentConfigs.map(choice => choice.modelId);
  const expected = modelOptions.slice(0, 64).map(model => model.id);
  assert.deepEqual(await sentModels(), expected);

  count = 65;
  await press(view, "load-project-council");
  assert.match(view.mount.textContent, /exceeds 64 model\/effort pairs/);
  assert.deepEqual(await sentModels(), expected);
});

test("a conflicting seat drops a trusted current-branch choice even with auto-writes on", async () => {
  const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
    projectCouncilFavourite: async () => favouriteOf(savedChoice("medium", hostCheckout)),
    loadCouncilDefaults: async () => councilReply([seat("medium", { accessConflict: true })],
      { autoWorkhorseWrites: true }),
  }) });
  await f.settle();
  await press(f, "use-favourite");
  assert.deepEqual(await sentAccess(f), {
    targets: [["codex-acp", "medium", "current-branch"]], hosts: [["medium", "codex-trusted-host"]],
  });
  await press(f, "load-project-council");
  assert.equal(await attemptSend(f), null, "neither the old grant nor a read-only stand-in is sent");
  await chooseSandboxReadOnly(f);
  assert.deepEqual(await sentAccess(f), { targets: [["codex-acp", "medium", "read-only"]], hosts: [] });

  // The owner then picks access with the usual control; a refresh retry keeps it.
  await openAccess(f);
  await pickRadio(f, "data-acp-writer-target-choice", "isolated-worktree");
  await clearCheck(f, "data-acp-writer-target-choice", "read-only");
  await press(f, "refresh-council");
  assert.deepEqual(await sentAccess(f), { targets: [["codex-acp", "medium", "isolated-worktree"]], hosts: [] });
});

test("a refresh retry neither grants nor restores trusted or current-branch access", async () => {
  let loads = 0;
  const missing = seat("medium", { access: sandboxReadOnly, modelId: "gpt-missing" });
  const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply(++loads === 1
      ? [seat("medium", { access: sandboxReadOnly }), missing]
      : [seat("medium", { access: hostCheckout }), seat("high", { access: hostCheckout }), missing]),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  await press(f, "refresh-council");

  assert.equal(loads, 2, "the refresh retried the project load");
  // Withheld access leaves the new choice unset, not Sandboxed, until it is ticked.
  assert.equal(await attemptSend(f), null);
  await chooseSandboxReadOnly(f, 1);
  assert.deepEqual(await sentAccess(f), {
    targets: [["codex-acp", "medium", "read-only"], ["codex-acp", "high", "read-only"]], hosts: [],
  });
});

test("a late project favourite reply does not overwrite access picked while it loaded", async () => {
  for (const [start, attribute, replaced, expected] of [
    [hostCheckout, "data-acp-trusted-host-choice", "codex-trusted-host", "current-branch"],
    [sandboxWorktree, "data-acp-writer-target-choice", "isolated-worktree", "read-only"],
  ]) {
    let reads = 0, release;
    const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
      projectCouncilFavourite: async () => ++reads === 1 ? favouriteOf(savedChoice("medium", start))
        : new Promise(resolve => { release = resolve; }),
    }) });
    await f.settle();
    await press(f, "use-favourite");
    await openAccess(f);
    await press(f, "use-favourite");
    await pickRadio(f, attribute, "read-only");
    await clearCheck(f, attribute, replaced);
    // A newly ticked mode has no workspace until the owner picks one.
    if (attribute === "data-acp-trusted-host-choice")
      await pickRadio(f, "data-acp-writer-target-choice", "current-branch");
    release(favouriteOf(savedChoice("medium", hostCheckout)));
    await f.settle();
    assert.deepEqual(await sentAccess(f), { targets: [["codex-acp", "medium", expected]], hosts: [] }, attribute);
  }
});

test("the Desktop favourite fallback skips disabled agents and keeps the draft when none survive", async () => {
  const key = "codex-linux-acp-council-presets-v1";
  const desktop = (...kinds) => JSON.stringify({ favourite: { savedAt: Date.now() - 1000, selected: kinds,
    configs: kinds.map(kind => [kind, savedChoice("medium", sandboxWorktree)]) } });
  const localStorage = memoryStorage({ [key]: desktop("codex-acp", "claude-code") });
  let saved = null;
  const f = fixture({ agents: [accessAgent()], globals: { localStorage, sessionStorage: memoryStorage() },
    host: accessHost([accessRoute], {
      readProjectAgentSettings: async () => ({ agentStates: { "codex-acp": "enabled", "claude-code": "disabled" } }),
      projectCouncilFavourite: async ({ preset }) => {
        if (preset) { saved = JSON.parse(JSON.stringify(preset)); return {}; }
        return { preset: null };
      },
    }) });
  await f.settle();
  await press(f, "use-favourite");
  await press(f, "save-project-favourite");
  assert.deepEqual(saved.configs.map(([kind]) => kind), ["codex-acp"]);

  localStorage.setItem(key, desktop("claude-code"));
  saved = null;
  await press(f, "use-favourite");
  await press(f, "save-project-favourite");
  assert.deepEqual(saved.configs.map(([kind]) => kind), ["codex-acp"]);
});

test("restored access that removes a report folder also clears its validation hold", async () => {
  let reads = 0;
  const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
    chooseFolder: async () => picked("report", "reports"),
    projectCouncilFavourite: async () => favouriteOf(savedChoice("medium",
      ++reads === 1 ? sandboxReadOnly : { mode: "sandboxed", target: "current-branch" })),
  }) });
  await f.settle();
  await press(f, "use-favourite");
  await openAccess(f);
  const report = () => find(f.mount, hasAttr("data-acp-output-folder"));
  find(report(), hasAttr("data-acp-folder-choose")).fire("click");
  await f.settle();
  assert.ok(find(report(), hasAttr("data-acp-selected-folder")), "a report folder is selected");

  await press(f, "use-favourite");
  assert.deepEqual(await sentAccess(f), { targets: [["codex-acp", "medium", "current-branch"]], hosts: [] });
});

test("seat access on an empty reasoning effort is reported instead of silently dropped", async () => {
  const agent = { ...accessAgent(), modelOptions: [
    { id: "gpt-fast", label: "GPT Fast", effortOptions: [{ id: "", label: "Default" }] }] };
  const f = fixture({ agents: [agent], host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("", { access: hostCheckout })]),
  }) });
  await f.settle();
  await press(f, "load-project-council");

  assert.ok(find(f.mount, node => /needs? a reasoning effort/.test(node.textContent || "")));
  let prepared = 0;
  f.bridge.prepareGrant = async () => { prepared += 1; throw new Error("stop after capture"); };
  await f.picker.wrap(async () => {}, TASK_ID)().catch(() => {});
  assert.equal(prepared, 0);
});

test("distinct access choices survive a project favourite with the same starting effort", async () => {
  let saved;
  const storage = memoryStorage();
  const hostReadOnly = { mode: "trusted-full-host", target: "read-only" };
  const sandboxReadOnly = { mode: "sandboxed", target: "read-only" };
  const f = fixture({
    agents: [accessAgent()], projectRoot: ROOT, globals: { localStorage: storage },
    host: {
      ...accessHost([accessRoute]),
      async projectCouncilFavourite({ preset } = {}) {
        if (preset) { saved = JSON.parse(JSON.stringify(preset)); return { preset: saved }; }
        return { preset: { version: 1, configs: [
          ["codex-acp", { ...savedChoice("medium", hostReadOnly), alternatives: [
            savedChoice("medium", sandboxReadOnly), savedChoice("medium", sandboxWorktree),
          ] }],
        ] } };
      },
    },
  });
  await f.settle();
  f.byFocus("use-favourite").fire("click");
  await f.settle();
  f.byFocus("save-project-favourite").fire("click");
  await f.settle();
  assert.ok(saved);
  const choice = saved.configs[0][1];
  assert.deepEqual([choice.access, ...choice.alternatives.map(entry => entry.access)], [
    hostReadOnly, sandboxReadOnly, sandboxWorktree,
  ]);
  let prepared;
  f.bridge.prepareGrant = async params => {
    prepared = params;
    return { prepared: true, intentId: "distinct-choice-preview" };
  };
  await f.picker.wrap(async () => ({ threadId: TASK_ID, turnId: "distinct-choice-send" }), TASK_ID)();
  const keys = JSON.parse(JSON.stringify(prepared.agentConfigs)).map(entry => [entry.modelId, entry.effortId, entry.accessMode, entry.targetMode ?? "read-only"]);
  assert.equal(new Set(keys.map(key => JSON.stringify(key.slice(0, 2)))).size, 1);
  assert.deepEqual(keys.map(key => key.slice(2)), [
    ["trusted-full-host", "read-only"], ["sandboxed", "read-only"], ["sandboxed", "isolated-worktree"],
  ]);
  const key = "codex-linux-acp-council-presets-v1";
  const raw = storage.getItem(key);
  const previous = JSON.parse(raw).previous.configs[0][1];
  assert.deepEqual([previous.access, ...previous.alternatives.map(entry => entry.access)], [
    hostReadOnly, sandboxReadOnly, sandboxWorktree,
  ]);
  const next = fixture({ agents: [accessAgent()], projectRoot: ROOT,
    host: accessHost([accessRoute]), globals: { localStorage: memoryStorage({ [key]: raw }) } });
  await next.settle();
  next.byFocus("fill-previous").fire("click");
  await next.settle();
  const restored = JSON.parse(await sendGrant(next));
  assert.deepEqual(restored.agentConfigs.map(entry => [
    entry.modelId, entry.effortId, entry.accessMode, entry.targetMode ?? "read-only",
  ]), keys);
});

// Reachable means no ancestor up to the root is hidden.
function reachable(root, match) {
  if (root.hidden) return null;
  if (match(root)) return root;
  for (const child of root.children || []) {
    const found = reachable(child, match);
    if (found) return found;
  }
  return null;
}

function trustedRoute(overrides = {}) {
  return {
    routeId: "codex-trusted-host", agentKind: "codex-acp", accessModes: ["trusted-full-host"],
    selectable: true, targetModes: ["read-only", "isolated-worktree", "current-branch"],
    runtimeDigest: "a".repeat(64), launchState: "ready", launchReason: "ready", ...overrides,
  };
}

function routeInventory(routes = [trustedRoute()], checkingAgents = []) {
  return { launchState: "ready", launchReason: "ready", checkingAgents, routes };
}

async function trustedView(trustedHostRoutes, agents = [codexAgent()]) {
  const f = fixture({ agents, host: {
    projectCouncilPresence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }),
    trustedHostRoutes,
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const card = () => cardsIn(f.mount)[0];
  const node = (name, value) => find(card(), n => n.getAttribute?.(name) === value);
  return {
    f, card, node,
    workspaceToggle: () => reachable(card(), n => n.hasAttribute?.("data-acp-workspace-toggle")),
    collapse: mode => node("data-acp-mode-collapse", mode).fire("click"),
    choose: value => {
      const requested = node("data-acp-trusted-host-choice", value);
      if (!requested.checked) setPickerCheck(requested, true);
      // This fixture exercises one mode in isolation. Select it before
      // clearing the other mode, as the last selection is protected.
      const other = modeInput(f, value === "read-only");
      if (other.checked) setPickerCheck(other, false);
    },
    refreshButton: () => find(card(), n => n.tagName === "BUTTON" &&
      /^Refresh(ing)? trusted-host routes/.test(n.textContent)),
    refreshStatus: () => find(card(), hasAttr("data-acp-trusted-host-refresh-status")),
  };
}

test("collapsed access details never hide Show workspace and writes", async () => {
  const view = await trustedView(async () => routeInventory());
  // Open then collapse the unselected Trusted card, so its collapsed state is
  // remembered when it becomes the selected one.
  view.collapse("trusted-full-host");
  view.collapse("trusted-full-host");
  view.choose("codex-trusted-host");
  await view.f.settle();
  assert.equal(view.node("data-acp-mode-card", "trusted-full-host").getAttribute("data-acp-mode-expanded"), "false");
  assert.ok(view.workspaceToggle(), "trusted selection keeps the workspace toggle");
  view.workspaceToggle().fire("click");
  await view.f.settle();
  assert.equal(view.workspaceToggle().getAttribute("aria-expanded"), "true");
  assert.ok(reachable(view.card(), hasAttr("data-acp-sandbox-options")), "write options are reachable");

  view.choose("read-only");
  view.collapse("sandboxed");
  await view.f.settle();
  assert.ok(view.workspaceToggle(), "a collapsed Sandboxed card keeps the toggle");
});

test("an unconfirmed trusted route keeps workspace settings visible and holds Send", async () => {
  let inventory = routeInventory();
  const view = await trustedView(async () => inventory);
  view.choose("codex-trusted-host");
  view.collapse("trusted-full-host");
  inventory = routeInventory([], ["codex-acp"]);
  view.refreshButton().fire("click");
  await view.f.settle();

  assert.ok(view.workspaceToggle());
  view.workspaceToggle().fire("click");
  await view.f.settle();
  const options = reachable(view.card(), hasAttr("data-acp-sandbox-options"));
  assert.equal(options.getAttribute("data-acp-sandbox-mode"), "trusted-full-host-unavailable");
  assert.match(view.card().textContent, /readiness is still being checked/);
  assert.match(view.card().textContent, /Send is held/);
  assert.doesNotMatch(view.card().textContent, /not available for this target/);
  assert.match(view.refreshStatus().textContent, /still being checked/);

  view.choose("read-only");
  await view.f.settle();
  assert.ok(view.workspaceToggle(), "returning to Sandboxed keeps the toggle");
});

test("refreshing trusted-host routes reports start and outcome without a second request", async () => {
  const refreshes = [];
  const view = await trustedView(request => {
    if (!request.refresh) return Promise.resolve(routeInventory());
    return new Promise((resolve, reject) => refreshes.push({ resolve, reject }));
  });
  const status = view.refreshStatus();
  assert.equal(status.getAttribute("role"), "status");
  assert.equal(status.textContent, "");

  const first = view.refreshButton();
  first.fire("click");
  first.fire("click");
  view.refreshButton().fire("click");
  await view.f.settle();
  assert.equal(refreshes.length, 1);
  assert.equal(view.refreshButton().getAttribute("aria-busy"), "true");
  assert.equal(view.refreshButton().getAttribute("aria-disabled"), "true");
  assert.match(view.refreshStatus().textContent, /Refresh started/);
  assert.equal(view.refreshStatus(), status, "the live region survives a render");

  refreshes[0].resolve(routeInventory());
  await view.f.settle();
  assert.equal(view.refreshStatus().getAttribute("data-acp-refresh-outcome"), "succeeded");
  assert.match(view.refreshStatus().textContent, /refreshed.*A route is ready/);
  assert.equal(view.refreshButton().getAttribute("aria-busy"), null);

  view.refreshButton().fire("click");
  await view.f.settle();
  refreshes[1].reject(new Error("host went away"));
  await view.f.settle();
  assert.equal(view.refreshStatus().getAttribute("data-acp-refresh-outcome"), "failed");
  assert.match(view.refreshStatus().textContent, /Refresh failed: host went away.*last checked routes/);
  assert.equal(view.refreshButton().disabled, false);
});

const offersIn = root => findAll(root, hasAttr("data-acp-choice-twin"));
// One entry per model-and-effort card: the mode its previews offer, with
// ":pending" when the offer only leads back to an added mode that has no
// workspace yet, or null. Offers sit in workspace previews, at most one per
// preview, and never in the card header.
const offerModes = f => cardsIn(f.mount).map(card => {
  const header = find(card, hasAttr("data-acp-model-choice-header"));
  assert.equal(header.children.filter(hasAttr("data-acp-choice-twin")).length, 0, "the header holds no offer");
  const previews = findAll(card, hasAttr("data-acp-choice-access-workspace"));
  const offers = offersIn(card);
  assert.ok(offers.every(offer => previews.includes(offer.parentNode)), "each offer sits in a workspace preview");
  assert.ok(previews.every(preview => offersIn(preview).length <= 1), "a preview offers the other mode once");
  const modes = [...new Set(offers.map(offer => offer.getAttribute("data-acp-choice-twin") +
    (offer.getAttribute("data-acp-choice-twin-state") === "pending" ? ":pending" : "")))];
  assert.ok(modes.length <= 1, "every preview of a card offers the same next step");
  return modes[0] ?? null;
});
function modeInput(f, trusted) {
  const inputs = findAll(cardsIn(f.mount)[0], hasAttr("data-acp-trusted-host-choice"));
  assert.equal(inputs.length, 2);
  assert.ok(inputs.every(input => input.type === "checkbox"));
  return inputs.find(input => (input.getAttribute("data-acp-trusted-host-choice") !== "read-only") === trusted);
}
function setPickerCheck(input, checked) {
  assert.ok(input);
  assert.equal(input.type, "checkbox");
  if (input.checked === checked) return;
  assert.ok(!input.disabled);
  input.checked = checked;
  input.fire("change");
}
const draftModes = f => findAll(cardsIn(f.mount)[0], hasAttr("data-acp-workspace-accordion"))
  .map(box => box.getAttribute("data-acp-workspace-mode"));
async function takeOffer(f, index) {
  const button = find(offersIn(cardsIn(f.mount)[index])[0], node => node.tagName === "BUTTON");
  assert.equal(button.type, "button");
  assert.ok(!button.disabled);
  button.fire("click");
  await f.settle();
}

test("a sandboxed draft offers one matching trusted choice and then stops offering it", async () => {
  const view = await trustedView(async () => routeInventory());
  const f = view.f;
  assert.deepEqual(offerModes(f), ["trusted-full-host"]);
  assert.equal(modeInput(f, true).checked, false);
  setExpanded(cardsIn(f.mount)[0], false);
  await f.settle();
  await takeOffer(f, 0);
  assert.equal(cardsIn(f.mount).length, 1);
  assert.deepEqual(draftModes(f), ["sandboxed", "trusted-full-host"]);
  assert.ok(modeInput(f, false).checked && modeInput(f, true).checked);
  assert.equal(f.byFocus("codex-acp:model").value, "gpt-fast");
  assert.equal(f.byFocus("codex-acp:effort").value, "high");
  assert.deepEqual(offerModes(f), ["trusted-full-host:pending"], "the paired card only leads back to the added mode");
  const live = find(f.mount, hasAttr("data-acp-layout-live"));
  assert.match(live.textContent, /Enabled Trusted full host for .* Nothing is granted until you Send\./);
  f.byFocus("codex-acp:choice:1:remove").fire("click");
  await f.settle();
  assert.deepEqual(offerModes(f), ["trusted-full-host"], "removing the copy offers it again");
});

test("a trusted draft offers the sandboxed choice", async () => {
  const view = await trustedView(async () => routeInventory());
  view.choose("codex-trusted-host");
  await view.f.settle();
  assert.deepEqual(offerModes(view.f), ["sandboxed"]);
  await takeOffer(view.f, 0);
  assert.equal(cardsIn(view.f.mount).length, 1);
  assert.deepEqual(draftModes(view.f), ["sandboxed", "trusted-full-host"]);
  assert.ok(modeInput(view.f, true).checked && modeInput(view.f, false).checked);
  // Neither mode has a workspace yet, so each preview only reports that.
  assert.deepEqual(offerModes(view.f), [null]);
});

test("each workspace preview in one mode offers the other mode, which is added only once", async () => {
  for (const [trusted, mode, offered] of [
    [false, "sandboxed", "trusted-full-host"], [true, "trusted-full-host", "sandboxed"],
  ]) {
    const { f, choose } = await trustedView(async () => routeInventory(),
      [codexAgent({ capabilities: { isolatedWorktree: true, nativeCurrentBranch: true } })]);
    if (trusted) { choose("codex-trusted-host"); await f.settle(); }
    for (const target of ["read-only", "isolated-worktree"]) {
      const box = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === mode);
      const input = find(box, node => node.getAttribute?.("data-acp-writer-target-choice") === target);
      if (!input.checked) { setPickerCheck(input, true); await f.settle(); }
    }
    const previews = () => findAll(f.mount, hasAttr("data-acp-choice-access-workspace")).length;
    assert.equal(previews(), 2);
    assert.deepEqual(offerModes(f), [offered]);
    assert.equal(offersIn(cardsIn(f.mount)[0]).length, 2, "each workspace preview carries its own offer");
    await takeOffer(f, 0);
    assert.equal(previews(), 3, "taking the offer keeps both workspaces");
    assert.deepEqual(offerModes(f), [offered + ":pending"]);
    // Either preview's shortcut, taken again, only leads back to the added mode.
    for (const index of [1, 0]) {
      find(offersIn(cardsIn(f.mount)[0])[index], node => node.tagName === "BUTTON").fire("click");
      await f.settle();
      assert.equal(previews(), 3, "a repeated shortcut adds no second selection");
    }
    const kept = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === mode);
    for (const target of ["read-only", "isolated-worktree"]) {
      assert.equal(find(kept, node => node.getAttribute?.("data-acp-writer-target-choice") === target).checked, true,
        "the existing workspaces keep their scopes");
    }
  }
});

test("several ready routes leave the offered trusted choice unresolved until one is picked", async () => {
  const second = "codex-trusted-host-2";
  const view = await trustedView(async () => routeInventory([trustedRoute(), trustedRoute({ routeId: second })]));
  const f = view.f;
  await takeOffer(f, 0);
  const selectRoute = () => find(cardsIn(f.mount)[0], hasAttr("data-acp-trusted-route-select"));
  assert.ok(modeInput(f, false).checked && modeInput(f, true).checked);
  assert.equal(selectRoute().value, "");
  await assert.rejects(sendGrant(f));
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const route = selectRoute();
  assert.ok(find(route, option => option.value === second && !option.disabled));
  route.value = second;
  route.fire("change");
  await f.settle();
  for (const mode of ["sandboxed", "trusted-full-host"]) {
    const box = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === mode);
    setPickerCheck(find(box, node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only"), true);
    await f.settle();
  }
  const prepared = JSON.parse(await sendGrant(f));
  assert.deepEqual(prepared.agentConfigs.map(config => config.accessMode ?? "sandboxed"),
    ["sandboxed", "trusted-full-host"]);
});

// The checklist cannot create two choices with one access mode and target, so
// restore explicit saved choices through the favourite loader.
const savedAccessChoice = (modelId, effortId, mode, target) =>
  ({ ...savedChoice(effortId, { mode, target }), modelId });
async function openSavedChoices([primary, ...alternatives], { picked, ...options } = {}) {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, ...options, host: {
    ...accessHost([accessRoute]),
    chooseFolder: async () => ({ canceled: false, kind: "workspace", valid: true, ...picked }),
    async projectCouncilFavourite() {
      return { preset: { version: 1, configs: [["codex-acp", { ...primary, alternatives }]] } };
    },
  } });
  await f.settle();
  f.byFocus("use-favourite").fire("click");
  await f.settle();
  return f;
}
const savedStandardSandbox = () => savedAccessChoice("gpt-standard", "medium", "sandboxed", "read-only");

// A newly added mode has no workspace until the owner ticks one.
const tickReadOnly = async (f, mode) => {
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const box = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === mode);
  setPickerCheck(find(box, node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only"), true);
  await f.settle();
};

test("a project subfolder stays with its choice and the offered twin starts without one", async () => {
  const v = await projectFolderView([{ canceled: false, path: "/proj/packages/app", kind: "workspace", valid: true }]);
  await v.mode("read-only");
  await v.press("data-acp-project-folder-choose");
  assert.equal(v.shown(), "packages/app");
  assert.deepEqual(offerModes(v.f), ["sandboxed"], "a finished pick does not hold the offer back");
  await takeOffer(v.f, 0);
  assert.equal(await attemptSend(v.f), null, "the added mode holds Send until a workspace is ticked");
  await tickReadOnly(v.f, "sandboxed");
  const prepared = JSON.parse(await sendGrant(v.f));
  assert.deepEqual(prepared.agentConfigs.map(config => [config.accessMode ?? "sandboxed", config.projectFolder]),
    [["trusted-full-host", "packages/app"], ["sandboxed", undefined]]);
  // Both access modes are checked, so neither offers the other again.
  assert.deepEqual(offerModes(v.f), [null]);
  const edited = JSON.parse(await sendGrant(v.f)).agentConfigs;
  assert.deepEqual(edited[0].projectFolder, prepared.agentConfigs[0].projectFolder);
  assert.ok(!edited[1].projectFolder);
  // A checklist cannot select the same target twice, and adding the same model
  // again changes nothing.
  setPickerCheck(modeInput(v.f, false), false);
  await v.f.settle();
  await takeOffer(v.f, 0);
  await tickReadOnly(v.f, "sandboxed");
  setPickerCheck(modeInput(v.f, true), false);
  await v.f.settle();
  const scoped = await sendRequest(v.f);
  await addChoiceCard(v.f, 0, "gpt-fast", "high");
  assert.equal(cardsIn(v.f.mount).length, 1);
  assert.deepEqual(await sendRequest(v.f), scoped);
  // Folder scope is not part of a choice's identity. A saved pair with one
  // access mode and target is refused even when their folders differ.
  const saved = await openSavedChoices([savedStandardSandbox(), savedStandardSandbox()],
    { picked: { path: "/proj/packages/app" }, projectRoot: "/proj" });
  setExpanded(cardsIn(saved.mount)[0], true);
  await saved.settle();
  find(saved.mount, hasAttr("data-acp-project-folder-choose")).fire("click");
  await saved.settle();
  assert.equal(find(saved.mount, hasAttr("data-acp-selected-folder"))?.textContent, "packages/app");
  await assert.rejects(sendGrant(saved));
  assert.match(saved.mount.textContent, /choices 1 and 2 both use .* with Sandboxed and /);
});

test("an offered trusted choice reuses the route already picked for its model and effort", async () => {
  const second = "codex-trusted-host-2";
  let routes = [trustedRoute(), trustedRoute({ routeId: second })];
  const f = fixture({ agents: [codexAgent({ capabilities: { isolatedWorktree: true, nativeCurrentBranch: true } })], host: {
    projectCouncilPresence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }),
    trustedHostRoutes: async () => routeInventory(routes),
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  await takeOffer(f, 0);
  const route = find(cardsIn(f.mount)[0], hasAttr("data-acp-trusted-route-select"));
  route.value = second;
  route.fire("change");
  await f.settle();
  const sandbox = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === "sandboxed");
  setPickerCheck(find(sandbox, node => node.getAttribute?.("data-acp-writer-target-choice") === "isolated-worktree"), true);
  await f.settle();
  setPickerCheck(find(cardsIn(f.mount)[0], node =>
    node.getAttribute?.("data-acp-writer-target-choice") === "read-only"), false);
  await f.settle();
  assert.deepEqual(offerModes(f), ["trusted-full-host:pending"], "the added mode is only revealed, never added again");
  await tickReadOnly(f, "trusted-full-host");
  assert.deepEqual(offerModes(f), [null], "both modes have a workspace, so neither is offered");
  const trusted = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === "trusted-full-host");
  setPickerCheck(find(trusted, node => node.getAttribute?.("data-acp-writer-target-choice") === "isolated-worktree"), true);
  await f.settle();
  assert.equal(cardsIn(f.mount).length, 1);
  assert.deepEqual(draftModes(f), ["sandboxed", "trusted-full-host", "trusted-full-host"]);
  const prepared = JSON.parse(await sendGrant(f));
  assert.deepEqual(prepared.trustedHosts.map(host => host.routeId), [second]);
});

test("an assigned-folder choice and its offered twin keep the extra efforts, not the folder", async () => {
  let answer;
  const chosen = { canceled: false, path: "/example/chosen", kind: "workspace", valid: true };
  const replies = [chosen, new Promise(resolve => { answer = resolve; }), { canceled: true }];
  const f = fixture({ agents: [codexAgent({ capabilities: { readOnly: true, sessionEffort: true } })], host: {
    chooseFolder: async () => replies.shift(),
    projectCouncilPresence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }),
    trustedHostRoutes: async () => routeInventory(),
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const reveal = find(cardsIn(f.mount)[0], node => node.textContent === "Show workspace and writes");
  if (reveal) { reveal.fire("click"); await f.settle(); }
  const box = find(f.mount, hasAttr("data-acp-assigned-folder"));
  find(box, hasAttr("data-acp-folder-choose")).fire("click");
  await f.settle();
  const extra = find(cardsIn(f.mount)[0], node =>
    node.getAttribute?.("data-acp-focus")?.endsWith(":allowed-effort:medium"));
  extra.checked = true;
  extra.fire("change");
  await f.settle();
  assert.deepEqual(offerModes(f), ["trusted-full-host"]);
  async function chooseAgain() {
    find(find(f.mount, hasAttr("data-acp-assigned-folder")), hasAttr("data-acp-folder-choose")).fire("click");
    await f.settle();
  }
  await chooseAgain();
  await takeOffer(f, 0);
  assert.equal(cardsIn(f.mount).length, 1, "an offer taken while the chooser is open adds nothing");
  assert.deepEqual(offerModes(f), [null]);
  answer({ error: "The folder could not be selected." });
  await f.settle();
  assert.deepEqual(offerModes(f), [null], "a failed pick is settled on its own card first");
  await chooseAgain();
  assert.deepEqual(offerModes(f), ["trusted-full-host"], "canceling keeps the folder already chosen");
  await takeOffer(f, 0);
  assert.equal(await attemptSend(f), null, "the added mode holds Send until a workspace is ticked");
  await tickReadOnly(f, "trusted-full-host");
  const prepared = JSON.parse(await sendGrant(f));
  assert.deepEqual(prepared.agentConfigs.map(config =>
    [config.accessMode ?? "sandboxed", config.workspace, config.allowedReasoningEfforts]), [
    ["sandboxed", { path: "/example/chosen", access: "read-only" }, ["medium"]],
    ["trusted-full-host", undefined, ["medium"]],
  ]);
});

test("no trusted offer without a ready route or room for another choice", async () => {
  const held = await trustedView(async () => routeInventory([trustedRoute({ launchState: "held", launchReason: "held" })]));
  assert.deepEqual(offerModes(held.f), [null]);
  const full = await trustedView(async () => routeInventory());
  // The Send limit is 64 choices, so the offer disappears only at the 64th.
  for (let count = 1; count < 64; count += 1) {
    full.f.byFocus("codex-acp:add-choice").click();
    await full.f.settle();
  }
  assert.equal(cardsIn(full.f.mount).length, 64);
  assert.equal(offersIn(full.f.mount).length, 0);
});

test("passive renewal retires an earlier signed-out or expired verdict, and nothing else", async () => {
  const past = "2000-01-01T00:00:00.000Z", future = "2099-01-01T00:00:00.000Z";
  let reply;
  const claude = codexAgent({ kind: "claude-code", label: "Claude Code",
    credentialExpiry: { expiresAt: past, entries: [] } });
  const f = fixture({ agents: [claude], host: {
    openClaudeSignIn: async () => ({ ok: true, json: { opened: true } }),
    checkClaudeSignIn: async () => reply,
  } });
  await f.settle();
  async function select(checked) {
    const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "claude-code");
    toggle.checked = checked;
    toggle.fire("change");
    await f.settle();
  }
  async function repaint(expiresAt) {
    claude.credentialExpiry = { expiresAt, entries: [] };
    await select(false);
    await select(true);
  }
  async function press(name) { f.byFocus("claude-code:" + name).fire("click"); await f.settle(); }
  const phase = () => find(f.mount, hasAttr("data-acp-claude-sign-in-status"))
    ?.getAttribute("data-acp-claude-sign-in-status") ?? null;
  await select(true);
  for (const [json, verdict] of [
    [{ loggedIn: false }, "signed-out"],
    [{ loggedIn: true, loginExpiresAt: past }, "expired"],
  ]) {
    reply = { ok: true, json };
    await repaint(past);
    await press("check-sign-in");
    await repaint(past);
    assert.equal(phase(), verdict, "the same deadline proves nothing new");
    await repaint(future);
    assert.equal(phase(), null);
    // A verdict given while the deadline was already ahead outranks it.
    await press("check-sign-in");
    await repaint(future);
    assert.equal(phase(), verdict);
  }
  await repaint(past);
  await press("refresh-sign-in");
  await repaint(future);
  assert.equal(phase(), "opened", "a launch request is not retired or promoted");
  reply = { ok: false };
  await repaint(past);
  await press("check-sign-in");
  await repaint(future);
  assert.equal(phase(), "check-failed");
});

test("a renewed access token retires a signed-out verdict when no login deadline is recorded", async () => {
  const deadline = (accessExpiresAt) => ({ expiresAt: null, accessExpiresAt, entries: [],
    reason: "no login deadline recorded" });
  const past = "2000-01-01T00:00:00.000Z", future = "2099-01-01T00:00:00.000Z";
  const claude = codexAgent({ kind: "claude-code", label: "Claude Code", credentialExpiry: deadline(past) });
  const f = fixture({ agents: [claude], host: {
    openClaudeSignIn: async () => ({ ok: true, json: { opened: true } }),
    checkClaudeSignIn: async () => ({ ok: true, json: { loggedIn: false } }),
  } });
  await f.settle();
  async function repaint(accessExpiresAt) {
    claude.credentialExpiry = deadline(accessExpiresAt);
    for (const checked of [false, true]) {
      const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "claude-code");
      toggle.checked = checked;
      toggle.fire("change");
      await f.settle();
    }
  }
  const phase = () => find(f.mount, hasAttr("data-acp-claude-sign-in-status"))
    ?.getAttribute("data-acp-claude-sign-in-status") ?? null;
  await repaint(past);
  f.byFocus("claude-code:check-sign-in").fire("click");
  await f.settle();
  await repaint(past);
  assert.equal(phase(), "signed-out");
  await repaint(future);
  assert.equal(phase(), null);
});

test("a sign-in verdict that settles while its chat is away is retired only by a later renewal", async () => {
  const past = "2000-01-01T00:00:00.000Z", future = "2099-01-01T00:00:00.000Z";
  // A renewal already known when the check settles is older than the verdict. So
  // is one first seen when the agent list loads after a check settled without it.
  for (const [shownDeadline, expected, known] of [[future, null], [past, "expired"],
    [future, "expired", "renewed"], [future, "expired", "unloaded"]]) {
    let release;
    const claude = codexAgent({ kind: "claude-code", label: "Claude Code",
      credentialExpiry: { expiresAt: past, entries: [] } });
    const inventory = [claude];
    const f = fixture({ agents: inventory, host: {
      openClaudeSignIn: async () => ({ ok: true, json: { opened: true } }),
      checkClaudeSignIn: () => new Promise(resolve => { release = resolve; }),
    } });
    await f.settle();
    const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "claude-code");
    toggle.checked = true;
    toggle.fire("change");
    await f.settle();
    const phase = () => find(f.mount, hasAttr("data-acp-claude-sign-in-status"))
      ?.getAttribute("data-acp-claude-sign-in-status") ?? null;
    f.byFocus("claude-code:check-sign-in").fire("click");
    await f.settle();
    assert.equal(phase(), "checking");
    // The owner switches chats before the expired verdict arrives.
    f.entry.ref(null);
    await f.settle();
    if (known === "renewed") claude.credentialExpiry = { expiresAt: future, entries: [] };
    const eligible = f.bridge.eligibleAgents;
    if (known === "unloaded") { inventory.length = 0; f.bridge.eligibleAgents = []; }
    release({ ok: true, json: { loggedIn: true, loginExpiresAt: past } });
    await f.settle();
    if (known === "unloaded") { inventory.push(claude); f.bridge.eligibleAgents = eligible; }
    // Sign-in renews, or does not, before this chat is shown again.
    claude.credentialExpiry = { expiresAt: shownDeadline, entries: [] };
    f.entry.ref(f.mount);
    await f.settle();
    assert.equal(phase(), expected);
  }
});

test("Refresh sign-in acknowledges at once and only Check sign-in reports an account state", async () => {
  let openResult, checkResult;
  const claude = codexAgent({ kind: "claude-code", label: "Claude Code" });
  const f = fixture({ agents: [claude], host: {
    openClaudeSignIn: () => new Promise(resolve => { openResult = resolve; }),
    checkClaudeSignIn: () => new Promise(resolve => { checkResult = resolve; }),
  } });
  await f.settle();
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "claude-code");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  const status = () => find(f.mount, hasAttr("data-acp-claude-sign-in-status"));
  const live = () => find(f.mount, hasAttr("data-acp-layout-live")).textContent;
  const refresh = () => f.byFocus("claude-code:refresh-sign-in");
  refresh().fire("click");
  assert.equal(status().getAttribute("data-acp-claude-sign-in-status"), "opening");
  assert.equal(refresh().disabled, true);
  assert.equal(live(), status().textContent);
  await f.settle();
  openResult({ ok: true, json: { opened: true } });
  await f.settle();
  assert.equal(status().getAttribute("data-acp-claude-sign-in-status"), "opened");
  assert.match(status().textContent, /Not verified yet/);
  assert.equal(refresh().disabled, false);
  refresh().fire("click");
  await f.settle();
  openResult({ ok: false, error: "Could not open a terminal. Run claude auth login." });
  await f.settle();
  assert.equal(status().getAttribute("data-acp-severity"), "error");
  assert.equal(live(), "Could not open a terminal. Run claude auth login.");
  for (const [reply, phase] of [
    [{ ok: true, json: { loggedIn: true, loginExpiresAt: null } }, "signed-in"],
    [{ ok: true, json: { loggedIn: true, loginExpiresAt: "2000-01-01T00:00:00.000Z" } }, "expired"],
    [{ ok: true, json: { loggedIn: false } }, "signed-out"],
    [{ ok: false }, "check-failed"],
  ]) {
    f.byFocus("claude-code:check-sign-in").fire("click");
    await f.settle();
    checkResult(reply);
    await f.settle();
    assert.equal(status().getAttribute("data-acp-claude-sign-in-status"), phase);
    assert.equal(live(), status().textContent);
  }
});

// Two same-model, same-effort choices that differ only in where they may edit
// are distinct access choices, not a duplicate; a true twin is still refused.
async function setTrustedTargets(f, targets) {
  const card = () => cardsIn(f.mount)[0];
  setExpanded(card(), true);
  await f.settle();
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  setPickerCheck(modeInput(f, false), false);
  await f.settle();
  const workspace = () => find(card(), node => node.getAttribute?.("data-acp-mode-workspace") === "trusted-full-host");
  if (find(workspace(), hasAttr("data-acp-workspace-toggle")).getAttribute("aria-expanded") !== "true") {
    find(workspace(), hasAttr("data-acp-workspace-toggle")).fire("click");
    await f.settle();
  }
  const option = target => find(workspace(), node => node.getAttribute?.("data-acp-writer-target-choice") === target);
  for (const target of targets) {
    setPickerCheck(option(target), true);
    await f.settle();
  }
  setPickerCheck(option("read-only"), false);
  await f.settle();
  assert.ok(targets.every(target => option(target).checked));
  assert.equal(cardsIn(f.mount).length, 1);
}
test("one editor and one control per mode retain independent workspace settings through Send", async () => {
  const agent = accessAgent();
  const f = fixture({ agents: [agent], projectRoot: ROOT,
    globals: { localStorage: memoryStorage() }, host: accessHost([accessRoute]) });
  await f.settle();
  await buildTrustedPair(f, ["isolated-worktree", "current-branch"]);
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  await pickWorkspace(f, "sandboxed", "read-only");
  const card = () => cardsIn(f.mount)[0];
  const all = attr => findAll(card(), hasAttr(attr));
  const workspace = label => all("data-acp-workspace-accordion").find(box =>
    box.getAttribute("data-acp-workspace-mode") === "trusted-full-host" &&
    find(box, hasAttr("data-acp-workspace-title"))?.textContent.includes(label));
  const fast = label => find(workspace(label), hasAttr("data-acp-fast-mode-toggle"));
  setPickerCheck(fast("isolated worktree"), true);
  await f.settle();
  assert.equal(cardsIn(f.mount).length, 1);
  assert.equal(all("data-acp-choice-settings").length, 1);
  assert.equal(all("data-acp-choice-caption").length, 0);
  assert.equal(all("data-acp-mode-card").length, 2);
  assert.equal(all("data-acp-trusted-host-choice").length, 2);
  assert.equal(all("data-acp-workspace-accordion").length, 3);
  const editors = findAll(card(), node => String(node.tagName).toLowerCase() === "select" &&
    / (model|reasoning effort)$/.test(node.getAttribute("aria-label") || ""));
  assert.equal(editors.length, 2);
  assert.equal(fast("isolated worktree").checked, true);
  assert.equal(fast("current checkout").checked, false);
  for (const setting of ["slow", "auto-compact"]) {
    assert.equal(all("data-acp-choice-setting").filter(node =>
      node.getAttribute("data-acp-choice-setting") === setting).length, 1);
  }
  const sent = JSON.parse(await sendGrant(f)).agentConfigs;
  assert.equal(sent.length, 3);
  const trusted = sent.filter(config => config.accessMode === "trusted-full-host");
  assert.equal(trusted.length, 2);
  assert.equal(trusted.find(config => config.targetMode === "isolated-worktree").fastMode, true);
  assert.notEqual(trusted.find(config => config.targetMode === "current-branch").fastMode, true);
});

test("durable roles recover a corroborated trusted checkout without overriding a newer target", async () => {
  const agent = accessAgent(), model = agent.modelOptions[0];
  const roles = ["investigator", "workhorse", "code-reviewer"];
  const declaration = seat(model.effortOptions[0].id, { modelId: model.id, roles, access: hostCheckout });
  const open = localStorage => fixture({ agents: [agent], projectRoot: ROOT,
    globals: { localStorage, sessionStorage: memoryStorage() },
    host: accessHost([accessRoute], {
      projectCouncilPresence: async () => ({ present: true, gitCheckout: true }),
      loadCouncilDefaults: async () => councilReply([declaration]),
    }) });
  const storage = memoryStorage();
  const initial = open(storage);
  await initial.settle();
  await press(initial, "load-project-council");
  setExpanded(cardsIn(initial.mount)[0], true);
  await initial.settle();
  // Project seats start as model-only selections. Adding a sibling binds
  // them to the exact current checkout before Fast mode changes.
  setPickerCheck(modeInput(initial, false), true);
  await initial.settle();
  setPickerCheck(modeInput(initial, false), false);
  await initial.settle();
  const fast = find(initial.mount, hasAttr("data-acp-fast-mode-toggle"));
  setPickerCheck(fast, true);
  await initial.settle();
  await new Promise(resolve => setTimeout(resolve, 50));
  const snapshot = Object.fromEntries(storage.rows);
  const draftKey = "codex-linux-acp-turn-picker-drafts-v1";
  const accessKey = Object.keys(snapshot).find(key => key.startsWith("codex-linux-acp-access-preferences-v1:"));
  const access = JSON.parse(snapshot[accessKey]);
  assert.equal(access.writerTargets.length, 1);
  const [choiceKey, target] = access.writerTargets[0];
  assert.equal(target, "current-branch");
  const assertExact = async view => {
    const prepared = JSON.parse(await sendGrant(view));
    assert.equal(prepared.agentConfigs.length, 1);
    assert.equal(prepared.agentConfigs[0].targetMode, "current-branch");
    assert.equal(prepared.agentConfigs[0].accessMode, "trusted-full-host");
    assert.equal(prepared.agentConfigs[0].fastMode, true);
    for (const role of roles) {
      const members = prepared.councilPreferences.selectedMembers[role];
      assert.equal(members.length, 1);
      assert.equal(members[0].accessMode, "trusted-full-host");
      assert.equal(members[0].targetMode, "current-branch");
    }
  };
  await assertExact(initial);
  const durable = { ...snapshot };
  delete durable[draftKey];
  const restored = open(memoryStorage(durable));
  await restored.settle();
  await assertExact(restored);

  // A current draft's explicit read-only preference beats a stale target map.
  const drafts = JSON.parse(snapshot[draftKey]);
  for (const draft of Object.values(drafts)) {
    draft.savedAt = Date.now();
    draft.writePreferences = [[choiceKey, false]];
  }
  const changed = open(memoryStorage({ ...snapshot, [draftKey]: JSON.stringify(drafts) }));
  await changed.settle();
  const workspace = view => find(cardsIn(view.mount)[0], hasAttr("data-acp-choice-summary-workspace"));
  assert.match(workspace(changed).textContent, /Project folder as working directory/);
  const unconfirmed = open(memoryStorage({ ...durable,
    [accessKey]: JSON.stringify({ ...access, writerTargets: [] }) }));
  await unconfirmed.settle();
  assert.match(workspace(unconfirmed).textContent, /Project folder as working directory/);
});

test("one model card checks both modes and independent workspace targets without replacing grants", async () => {
  const agent = accessAgent();
  const f = fixture({ agents: [agent], projectRoot: ROOT,
    globals: { localStorage: memoryStorage() }, host: accessHost([accessRoute]) });
  await f.settle();
  const model = agent.modelOptions[0];
  await selectCodexModel(f, model.id, model.effortOptions[0].id, true);
  const card = () => {
    const cards = cardsIn(f.mount);
    assert.equal(cards.length, 1);
    return cards[0];
  };
  setExpanded(card(), true);
  await f.settle();
  const mode = trusted => modeInput(f, trusted);
  const sandbox = () => find(card(), node => node.getAttribute?.("data-acp-mode-workspace") === "sandboxed");
  const workspace = target => find(sandbox(), node => node.getAttribute?.("data-acp-writer-target-choice") === target);
  const change = async (input, checked) => {
    setPickerCheck(input, checked);
    await f.settle();
  };
  assert.equal(mode(false).checked, false, "a fresh model starts with Sandboxed unchecked");
  assert.equal(mode(true).checked, false, "a fresh model starts with Trusted full host unchecked");
  assert.equal(mode(false).disabled, false, "both fresh mode checkboxes are usable");
  await change(mode(true), true);
  assert.ok(!mode(false).checked && mode(true).checked, "one mode can be selected alone");
  await change(mode(false), true);
  assert.ok(mode(false).checked && mode(true).checked, "both modes are independent checkboxes");
  if (sandbox().getAttribute("data-acp-expanded") !== "true") {
    find(sandbox(), hasAttr("data-acp-workspace-toggle")).fire("click");
    await f.settle();
  }
  const trustedWorkspace = () => find(card(), node => node.getAttribute?.("data-acp-mode-workspace") === "trusted-full-host");
  const trustedTarget = target => find(trustedWorkspace(), node => node.getAttribute?.("data-acp-writer-target-choice") === target);
  await change(workspace("read-only"), true);
  await change(trustedTarget("read-only"), true);
  await change(workspace("current-branch"), true);
  await change(workspace("isolated-worktree"), true);
  assert.ok(workspace("current-branch").checked && workspace("isolated-worktree").checked);
  const effort = model.effortOptions[0].id;
  const read = [effort, "sandboxed", "read-only"];
  const trusted = [effort, "trusted-full-host", "read-only"];
  const isolated = [effort, "sandboxed", "isolated-worktree"];
  assert.deepEqual(await sendDto(f), [trusted, read, [effort, "sandboxed", "current-branch"], isolated]);
  await change(workspace("current-branch"), false);
  assert.equal(workspace("current-branch").checked, false);
  assert.equal(workspace("isolated-worktree").checked, true);
  assert.deepEqual(await sendDto(f), [trusted, read, isolated]);
  await change(mode(false), false);
  assert.ok(!mode(false).checked && mode(true).checked && !mode(true).disabled,
    "clearing one mode leaves the other independently checked");
  assert.deepEqual(await sendDto(f), [trusted]);
});

async function buildTrustedPair(f, targets) {
  await selectCodexModel(f, "gpt-fast", "high");
  await setTrustedTargets(f, targets);
}
const duplicateWarnings = f => findAll(f.mount, node => /Duplicate model and reasoning effort/.test(node.textContent || "")
  && node.tagName === "SMALL");

const sendDto = async f => JSON.parse(await sendGrant(f)).agentConfigs
  .map(config => [config.effortId, config.accessMode ?? "sandboxed", config.targetMode ?? "read-only"]);

for (const targets of [["current-branch", "isolated-worktree"], ["isolated-worktree", "current-branch"]]) {
  test(`two trusted choices with one model and effort coexist as ${targets.join(" and ")}`, async () => {
    const storage = memoryStorage();
    const open = () => fixture({ agents: [accessAgent()], projectRoot: ROOT,
      globals: { localStorage: storage, sessionStorage: memoryStorage() }, host: accessHost([accessRoute]) });
    const f = open();
    await f.settle();
    await buildTrustedPair(f, targets);
    assert.equal(duplicateWarnings(f).length, 0, "different edit targets are not a duplicate");
    const expected = targets.map(target => ["high", "trusted-full-host", target]);
    assert.deepEqual(await sendDto(f), expected, "Send carries each choice's own target");

    // The same pair survives a restart with its authority intact.
    await new Promise(resolve => setTimeout(resolve, 50));
    await f.settle();
    const restarted = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]),
      globals: { localStorage: memoryStorage(Object.fromEntries(storage.rows)), sessionStorage: memoryStorage() } });
    await restarted.settle();
    // Both targets sit on the one card for their model and effort.
    assert.equal(cardsIn(restarted.mount).length, 1);
    assert.equal(duplicateWarnings(restarted).length, 0);
    assert.deepEqual(await sendDto(restarted), expected);
  });
}

test("two trusted choices with the same model, effort and edit target are still a duplicate", async () => {
  for (const target of ["current-branch", "isolated-worktree"]) {
    // The checklist prevents adding a target twice. Restore the conflicting
    // pair through the existing favourite loader to exercise Send's guard.
    const access = { mode: "trusted-full-host", target };
    const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: {
      ...accessHost([accessRoute]),
      async projectCouncilFavourite() {
        return { preset: { version: 1, configs: [
          ["codex-acp", { ...savedChoice("medium", access), alternatives: [
            savedChoice("medium", access),
          ] }],
        ] } };
      },
    } });
    await f.settle();
    f.byFocus("use-favourite").fire("click");
    await f.settle();
    assert.equal(duplicateWarnings(f).length, 1, target);
    let prepared = 0;
    f.bridge.prepareGrant = async () => { prepared += 1; throw new Error("stop after capture"); };
    await f.picker.wrap(async () => {}, TASK_ID)().catch(() => {});
    assert.equal(prepared, 0, "Send must refuse an identical pair");
  }
});

const addChoiceCard = async (f, index, modelId, effortId) => {
  const count = cardsIn(f.mount).length;
  f.byFocus("codex-acp:add-choice").fire("click");
  await f.settle();
  f.byFocus(`codex-acp:choice:${index}:model`).value = modelId;
  f.byFocus(`codex-acp:choice:${index}:model`).fire("change");
  f.byFocus(`codex-acp:choice:${index}:effort`).value = effortId;
  f.byFocus(`codex-acp:choice:${index}:effort`).fire("change");
  await f.settle();
  // An existing model and effort reuses its card and keeps its selections.
  if (cardsIn(f.mount).length === count) return;
  // Each check re-renders, so look the added card up again.
  let card = cardsIn(f.mount).at(-1);
  assert.ok(card, "the added model choice card renders");
  // A new card must take its first checks directly, at the choice limit too.
  const mode = find(card, node => node.getAttribute?.("data-acp-trusted-host-choice") === "read-only");
  if (mode && !mode.checked) { setPickerCheck(mode, true); await f.settle(); }
  card = cardsIn(f.mount).at(-1);
  const sandbox = find(card, node => node.getAttribute?.("data-acp-mode-workspace") === "sandboxed");
  const readOnly = sandbox && find(sandbox, node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only");
  if (readOnly && !readOnly.checked) { setPickerCheck(readOnly, true); await f.settle(); }
};
const duplicateNotes = f => findAll(f.mount, hasAttr("data-acp-duplicate-note"));
const duplicateCardNumbers = f => findAll(f.mount, hasAttr("data-acp-duplicate-number"))
  .map(marker => marker.getAttribute("data-acp-duplicate-number"));

test("projectless private workspace selection matches Send and restores write access", async () => {
  const storage = memoryStorage();
  const agent = accessAgent({ readOnly: true, assignedFolderWriter: true });
  const open = (localStorage) => fixture({ projectRoot: null, agents: [agent], globals: { localStorage, sessionStorage: memoryStorage() },
    host: { chooseFolder: async () => ({ canceled: false, path: ROOT, kind: "workspace", valid: true }) } });
  let f = open(storage);
  await f.settle();
  const model = agent.modelOptions[0];
  await selectCodexModel(f, model.id, model.effortOptions[0].id, true);
  const target = value => find(f.mount, node => node.getAttribute?.("data-acp-writer-target-choice") === value);
  const config = async () => JSON.parse(await sendGrant(f)).agentConfigs[0];
  async function choose(value) {
    setPickerCheck(target(value), true);
    await f.settle();
    for (const option of ["read-only", "isolated-worktree", "existing-folder"])
      assert.equal(target(option).checked, option === value, "projectless option " + option);
  }
  assert.equal(target("read-only").checked, false, "a fresh projectless model has no workspace checked");
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  assert.equal(target("read-only").checked, false, "the mode check does not invent a workspace");
  await choose("isolated-worktree");
  assert.equal((await config()).targetMode, "isolated-worktree");
  await new Promise(resolve => setTimeout(resolve, 50));
  await f.settle();
  f = open(memoryStorage(Object.fromEntries(storage.rows)));
  await f.settle();
  assert.ok(target("isolated-worktree").checked && !target("read-only").checked);
  assert.equal((await config()).targetMode, "isolated-worktree");
  await choose("existing-folder");
  await assert.rejects(sendGrant(f));
  find(f.mount, hasAttr("data-acp-folder-choose")).fire("click");
  await f.settle();
  assert.deepEqual((await config()).workspace, { path: ROOT, access: "read-only" });
  await choose("isolated-worktree");
  const privateConfig = await config();
  assert.equal(privateConfig.workspace, undefined);
  assert.equal(privateConfig.targetMode, "isolated-worktree");
  await choose("read-only");
  const read = await config();
  assert.equal(read.targetMode, undefined);
  assert.equal(read.workspace, undefined);
});

test("projectless private workspace requires write capability", async () => {
  const agent = accessAgent({ readOnly: true, isolatedWorktree: false });
  const f = fixture({ projectRoot: null, agents: [agent] });
  await f.settle();
  const model = agent.modelOptions[0];
  await selectCodexModel(f, model.id, model.effortOptions[0].id);
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  const read = find(f.mount, node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only");
  setPickerCheck(read, true);
  await f.settle();
  const option = find(f.mount, node => node.getAttribute?.("data-acp-writer-target-choice") === "isolated-worktree");
  assert.ok(option.disabled && !option.checked);
  option.checked = true;
  option.fire("change");
  await f.settle();
  assert.equal(JSON.parse(await sendGrant(f)).agentConfigs[0].targetMode, undefined);
});

test("64 choices allow explicit replacements without changing other choices or losing roles", async () => {
  const agent = accessAgent();
  const model = agent.modelOptions[0];
  const effortId = model.effortOptions[0].id;
  agent.modelOptions = Array.from({ length: 64 }, (_, i) => i === 0 ? model :
    { ...model, id: "extra-" + i, label: "Extra " + i });
  const choice = { kind: agent.kind, modelId: model.id, effortId };
  const revision = "1".repeat(64);
  const writeRoute = { ...accessRoute, routeId: "write-route", targetModes: ["isolated-worktree", "current-branch"] };
  const f = fixture({ agents: [agent], projectRoot: ROOT, host: accessHost([accessRoute, writeRoute], {
    projectCouncilPresence: async () => ({ present: true, gitCheckout: true }),
    loadCouncilDefaults: async () => ({ loaded: true, revision, defaults: [{ ...choice, access: { mode: "sandboxed", target: "read-only" }, roles: ["planner", "critic"] },
        { ...choice, access: { mode: "sandboxed", target: "read-only" }, modelId: agent.modelOptions[1].id, roles: ["architect"] }],
      turnPolicy: { revision, roles: Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
        .map(role => [role, { quorum: 1, width: 1, parallelAgents: 1 }])) } })
  }) });
  await f.settle();
  f.byFocus("load-project-council").fire("click");
  await f.settle();
  for (let i = 2; i < 64; i++) await addChoiceCard(f, i - 1, agent.modelOptions[i].id, effortId);
  const card = () => cardsIn(f.mount)[0];
  setExpanded(card(), true);
  await f.settle();
  const before = JSON.parse(await sendGrant(f));
  assert.equal(before.agentConfigs.length, 64);
  assert.ok(before.councilPreferences);
  assert.equal(before.councilPreferences.selectedMembers.planner.length, 1);
  assert.equal(before.agentConfigs[0].targetMode, undefined);
  assert.ok(modeInput(f, true).disabled && !modeInput(f, true).checked);
  const replace = async (value, trusted, targetMode) => {
    const button = find(card(), node => node.getAttribute?.("data-acp-replace-access") === value);
    assert.ok(button && !button.disabled);
    button.fire("click");
    await f.settle();
    // Replacing the access mode leaves the workspace for the owner to pick.
    if (value === "trusted-full-host" || value === "sandboxed") {
      assert.equal(await attemptSend(f), null);
      await pickWorkspace(f, value, targetMode || "read-only");
    }
    const grant = JSON.parse(await sendGrant(f));
    assert.equal(grant.agentConfigs.length, 64);
    assert.deepEqual(grant.agentConfigs.slice(1), before.agentConfigs.slice(1));
    const changed = grant.agentConfigs[0];
    assert.equal(changed.modelId, choice.modelId);
    assert.equal(changed.effortId, choice.effortId);
    assert.equal(changed.accessMode, trusted ? "trusted-full-host" : undefined);
    assert.equal(changed.targetMode, targetMode);
    assert.deepEqual((grant.trustedHosts || []).map(host => host.routeId), trusted ? [accessRoute.routeId] : []);
    for (const role of ["planner", "critic"]) {
      const members = grant.councilPreferences.selectedMembers[role];
      assert.equal(members.length, 1);
      assert.equal(members[0].modelId, model.id);
      assert.equal(members[0].effortId, effortId);
      assert.equal(members[0].accessMode, trusted ? "trusted-full-host" : "sandboxed");
      assert.equal(members[0].targetMode, targetMode || "read-only");
    }
    assert.equal(before.councilPreferences.selectedMembers.architect.length, 1);
    assert.deepEqual(grant.councilPreferences.selectedMembers.architect, before.councilPreferences.selectedMembers.architect);
  };
  await replace("trusted-full-host", true, undefined);
  await replace("isolated-worktree", true, "isolated-worktree");
  await replace("current-branch", true, "current-branch");
  await replace("sandboxed", false, "current-branch");
  await replace("read-only", false, undefined);
});

test("shared trusted route checks every workspace before changing the grant", async () => {
  const other = { ...accessRoute, routeId: "other-trusted-host" };
  const limited = { ...accessRoute, routeId: "checkout-only", targetModes: ["current-branch"] };
  const agent = accessAgent();
  const f = fixture({ agents: [agent], projectRoot: ROOT,
    host: accessHost([accessRoute, other, limited]) });
  await f.settle();
  const model = agent.modelOptions[0];
  await selectCodexModel(f, model.id, model.effortOptions[0].id);
  const card = () => cardsIn(f.mount)[0];
  setExpanded(card(), true);
  await f.settle();
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  const select = () => {
    const routes = findAll(card(), hasAttr("data-acp-trusted-route-select"));
    assert.equal(routes.length, 1);
    return routes[0];
  };
  async function choose(route) {
    const input = select();
    input.value = route.routeId;
    input.fire("change");
    await f.settle();
  }
  await choose(accessRoute);
  setPickerCheck(modeInput(f, false), false);
  await f.settle();
  const workspace = () => find(card(), node => node.getAttribute?.("data-acp-mode-workspace") === "trusted-full-host");
  const option = target => find(workspace(), node => node.getAttribute?.("data-acp-writer-target-choice") === target);
  for (const target of ["current-branch", "isolated-worktree", "read-only"]) {
    setPickerCheck(option(target), target !== "read-only");
    await f.settle();
  }
  assert.ok(find(select(), node => node.value === limited.routeId).disabled);
  assert.ok(find(card(), node => /remove unsupported workspaces/.test(node.textContent)));
  await choose(other);
  async function verifyShared() {
    assert.equal(select().value, other.routeId);
    const grant = JSON.parse(await sendGrant(f));
    assert.deepEqual(grant.trustedHosts.map(host => host.routeId), [other.routeId]);
    assert.deepEqual(grant.agentConfigs.map(config => [config.accessMode, config.targetMode]),
      [["trusted-full-host", "current-branch"], ["trusted-full-host", "isolated-worktree"]]);
  }
  await verifyShared();
  await choose(limited);
  await verifyShared();
});

test("a duplicate elsewhere names its own choices and never the distinct trusted pair", async () => {
  // Choices 1 and 2: one model and effort, distinct trusted edit targets.
  // Choices 3 and 4: an identical sandboxed read-only pair, restored from a
  // saved record because the UI reuses a model's card instead of repeating it.
  const trustedPair = target => savedAccessChoice("gpt-fast", "high", "trusted-full-host", target);
  const f = await openSavedChoices([trustedPair("current-branch"), trustedPair("isolated-worktree"),
    savedStandardSandbox(), savedStandardSandbox()]);

  const [warning, ...others] = duplicateWarnings(f);
  assert.equal(others.length, 0, "one provider warning");
  assert.match(warning.textContent, /choices 3 and 4 both use GPT Standard \/ Medium with Sandboxed and /);
  assert.doesNotMatch(warning.textContent, /choices? [12]\b/, "the distinct trusted pair is not implicated");
  assert.equal(warning.getAttribute("role"), null, "the persistent hint is not re-announced");
  assert.equal(warning.getAttribute("data-acp-severity"), "error");
  assert.deepEqual(duplicateCardNumbers(f), ["3", "4"], "the conflicting rows are marked");
  assert.match(find(f.mount, node => node.tagName === "STYLE").textContent,
    /\[data-acp-choice-card\]\[data-acp-duplicate-choice\]\{border-color:var\(--acp-status-error\)\}/);
  const [firstNote, secondNote] = duplicateNotes(f);
  const markers = findAll(f.mount, hasAttr("data-acp-duplicate-number"));
  assert.equal(markers[0].getAttribute("data-acp-duplicate-choice"), "4");
  assert.equal(markers[1].getAttribute("data-acp-duplicate-choice"), "3");
  assert.match(firstNote.textContent, /^Choice 4 repeats this choice\./);
  assert.match(secondNote.textContent, /^Choice 4 repeats choice 3\. Change this choice's model, effort, access or workspace, or remove it\.$/);

  // Send names the same pair and prepares nothing.
  let prepared = 0;
  f.bridge.prepareGrant = async () => { prepared += 1; throw new Error("stop after capture"); };
  await assert.rejects(f.picker.wrap(async () => {}, TASK_ID)(), /choices 3 and 4 both use GPT Standard \/ Medium with Sandboxed/);
  assert.equal(prepared, 0);

  // Removing choice 4 clears the warning and the marks; the trusted pair still sends exactly.
  // Both rows share one card, so its model and effort move them together.
  f.byFocus("codex-acp:choice:3:remove").fire("click");
  await f.settle();
  assert.equal(duplicateWarnings(f).length, 0);
  assert.deepEqual(duplicateCardNumbers(f), []);
  assert.equal(duplicateNotes(f).length, 0);
  assert.deepEqual((await sendDto(f)).slice(0, 2), [
    ["high", "trusted-full-host", "current-branch"], ["high", "trusted-full-host", "isolated-worktree"]]);
});

test("a project change that clears two saved modes leaves one neutral card", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]) });
  await f.settle();
  await buildTrustedPair(f, ["current-branch", "isolated-worktree"]);
  f.picker.Entry({ jsx: (_, props) => props, taskId: TASK_ID, projectScope: "project",
    projectRoot: "/example/other-checkout", submitKey() {} }).ref(new f.Element("div"));
  await f.settle();
  assert.equal(cardsIn(f.mount).length, 1);
  assert.equal(modeInput(f, false).checked, false);
  assert.equal(modeInput(f, true).checked, false);
  assert.deepEqual(offerModes(f), [null]);
  let prepared = 0;
  f.bridge.prepareGrant = async () => { prepared += 1; throw new Error("stop after capture"); };
  await assert.rejects(f.picker.wrap(async () => {}, TASK_ID)(), /choice 1 has no access mode selected/);
  assert.equal(prepared, 0);
});

test("a sign-in blocked MiniMax row shows its sign-in guidance and keeps Refresh models available", async () => {
  const guidance = "MiniMax Code needs sign-in. Run mcode login, then select Refresh models.";
  const blocked = codexAgent({ kind: "mcode", label: "MiniMax Code", eligible: false, status: "model-discovery-required",
    reason: guidance, modelOptions: [] });
  const f = fixture({ agents: [codexAgent(), blocked] });
  f.bridge.refreshAgentModels = async () => ({ refreshed: false });
  await f.settle();
  assert.ok(f.mount.textContent.includes(guidance), "the adapter's sign-in guidance reaches the row");
  assert.ok(!/Check to load live model choices/.test(f.mount.textContent.split(guidance)[1]?.slice(0, 40) ?? ""),
    "the generic discovery hint does not replace the guidance");
  const refresh = f.byFocus("mcode:refresh-models");
  assert.ok(refresh, "Refresh models is rendered for the blocked row");
  assert.equal(refresh.disabled, false);
});

test("a discovery-required row without a reason keeps the generic discovery hint", async () => {
  const cold = codexAgent({ kind: "mcode", label: "MiniMax Code", eligible: false, status: "model-discovery-required",
    reason: null, modelOptions: [] });
  const f = fixture({ agents: [codexAgent(), cold] });
  await f.settle();
  assert.match(f.mount.textContent, /Check to load live model choices; no child task is sent/);
});

// Cards that share one state key (a saved draft written before per-card ids) must
// still be numbered as distinct cards, not as the same card twice.
test("identical legacy cards without per-card ids are numbered as separate choices", async () => {
  const storage = memoryStorage();
  const open = globals => fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]), globals });
  // Repeated choices can only come from saved records, not from the UI.
  const f = await openSavedChoices([savedStandardSandbox(), savedStandardSandbox(), savedStandardSandbox()],
    { globals: { localStorage: storage, sessionStorage: memoryStorage() } });
  await new Promise(resolve => setTimeout(resolve, 50));
  await f.settle();
  const stripIds = value => Array.isArray(value) ? value.map(stripIds)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== "choiceId").map(([key, item]) => [key, stripIds(item)])) : value;
  const rows = Object.fromEntries([...storage.rows].map(([key, value]) => {
    if (key !== KEYS.drafts) return [key, value];
    return [key, JSON.stringify(stripIds(JSON.parse(value)))];
  }));
  assert.notEqual(rows[KEYS.drafts], storage.rows.get(KEYS.drafts), "the saved draft carried per-card ids");
  const legacy = open({ localStorage: memoryStorage(rows), sessionStorage: memoryStorage() });
  await legacy.settle();
  assert.equal(cardsIn(legacy.mount).length, 1);
  const [warning, ...others] = duplicateWarnings(legacy);
  assert.equal(others.length, 0);
  assert.match(warning.textContent, /choices 1 and 2 both use GPT Standard \/ Medium with Sandboxed and [^;]*; choices 1 and 3 both use /);
  assert.doesNotMatch(warning.textContent, /choices 1 and 1\b|choices 2 and 2\b/);
  assert.deepEqual(duplicateCardNumbers(legacy), ["1", "2", "3"]);
  const notes = duplicateNotes(legacy).map(note => note.textContent);
  assert.ok(notes.includes("Choice 2 and choice 3 repeat this choice."), "plural subject takes a plural verb");
  assert.ok(notes.some(text => /^Choice 2 repeats choice 1\./.test(text)));
  assert.ok(notes.some(text => /^Choice 3 repeats choice 1\./.test(text)));
  let prepared = 0;
  legacy.bridge.prepareGrant = async () => { prepared += 1; throw new Error("stop after capture"); };
  await assert.rejects(legacy.picker.wrap(async () => {}, TASK_ID)(), /choices 1 and 2 both use GPT Standard/);
  assert.equal(prepared, 0);
});

test("Add choice with an existing model and effort reuses its card, selections and roles", async () => {
  const agent = accessAgent();
  const model = agent.modelOptions[0];
  const effortId = model.effortOptions[0].id;
  const revision = "1".repeat(64);
  const f = fixture({ agents: [agent], projectRoot: ROOT, host: accessHost([accessRoute], {
    projectCouncilPresence: async () => ({ present: true, gitCheckout: true }),
    loadCouncilDefaults: async () => ({ loaded: true, revision,
      defaults: [{ kind: agent.kind, modelId: model.id, effortId, access: { mode: "sandboxed", target: "read-only" }, roles: ["planner", "critic"] }],
      turnPolicy: { revision, roles: Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
        .map(role => [role, { quorum: 1, width: 1, parallelAgents: 1 }])) } }),
  }) });
  await f.settle();
  f.byFocus("load-project-council").fire("click");
  await f.settle();
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const target = (mode, value) => find(find(cardsIn(f.mount)[0],
    node => node.getAttribute?.("data-acp-mode-workspace") === mode),
    node => node.getAttribute?.("data-acp-writer-target-choice") === value);
  setPickerCheck(target("sandboxed", "isolated-worktree"), true);
  await f.settle();
  const before = JSON.parse(await sendGrant(f));
  assert.equal(before.agentConfigs.length, 2);
  assert.ok(before.councilPreferences.selectedMembers.planner.length);

  await addChoiceCard(f, 1, model.id, effortId);
  assert.equal(cardsIn(f.mount).length, 1);
  assert.equal(f.byFocus("codex-acp:choice:1:model"), null);
  assert.match(f.mount.textContent, /already have a card/);
  const after = JSON.parse(await sendGrant(f));
  assert.deepEqual(after.agentConfigs, before.agentConfigs);
  assert.deepEqual(after.councilPreferences, before.councilPreferences);

  // The next mode is checked in that card, and Send carries it once it has a workspace.
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  assert.equal(await attemptSend(f), null);
  await pickWorkspace(f, "trusted-full-host", "isolated-worktree");
  assert.equal(JSON.parse(await sendGrant(f)).agentConfigs.filter(config =>
    config.accessMode === "trusted-full-host").length, 1);
});

test("a duplicate pair whose cards resolve to different workspaces names both", async () => {
  const f = await openSavedChoices([savedStandardSandbox(), savedStandardSandbox()], { picked: { path: "/example/chosen" } });
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const reveal = find(cardsIn(f.mount)[0], node => node.textContent === "Show workspace and writes");
  if (reveal) { reveal.fire("click"); await f.settle(); }
  const choose = find(cardsIn(f.mount)[0], hasAttr("data-acp-folder-choose"));
  assert.ok(choose, "the first card offers an existing-folder chooser");
  choose.fire("click");
  await f.settle();
  const [warning] = duplicateWarnings(f);
  assert.ok(warning, "the two cards still repeat model, effort, access and edit target");
  assert.match(warning.textContent, /choices 1 and 2 both use GPT Standard \/ Medium with Sandboxed and Existing folder selected[^;]* for choice 1 and [^;]* for choice 2/);
});

test("a fresh model choice starts with neither access mode nor workspace checked and can clear both", async () => {
  const agent = accessAgent();
  const f = fixture({ agents: [agent], projectRoot: ROOT,
    globals: { localStorage: memoryStorage() }, host: accessHost([accessRoute]) });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high", true);
  const card = () => cardsIn(f.mount)[0];
  setExpanded(card(), true);
  await f.settle();

  assert.deepEqual(offerModes(f), [null], "no shortcut before a mode is checked");
  assert.equal(modeInput(f, false).checked, false, "Sandboxed starts unchecked");
  assert.equal(modeInput(f, true).checked, false, "Trusted full host starts unchecked");
  assert.equal(modeInput(f, false).disabled, false, "Sandboxed remains independently selectable");
  const workspaceBox = () => find(card(), hasAttr("data-acp-workspace-accordion"));
  for (const target of ["read-only", "isolated-worktree", "current-branch"])
    assert.equal(find(workspaceBox(), node => node.getAttribute?.("data-acp-writer-target-choice") === target)?.checked, false,
      target + " starts unchecked");

  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  assert.equal(modeInput(f, false).checked, true);
  assert.equal(modeInput(f, true).checked, false, "checking Sandboxed does not check Trusted full host");
  assert.equal(modeInput(f, true).disabled, false, "Trusted full host remains independently selectable");

  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  assert.ok(modeInput(f, false).checked && modeInput(f, true).checked, "both mode checkboxes can be checked");
  setPickerCheck(modeInput(f, false), false);
  setPickerCheck(modeInput(f, true), false);
  await f.settle();
  assert.equal(modeInput(f, false).checked, false);
  assert.equal(modeInput(f, true).checked, false);
  assert.equal(f.byFocus("codex-acp:model").value, "gpt-fast", "clearing both modes keeps the selected model");
  let prepared = 0;
  f.bridge.prepareGrant = async () => { prepared += 1; throw new Error("unexpected"); };
  await assert.rejects(f.picker.wrap(async () => {}, TASK_ID)(), /no access mode selected/);
  assert.equal(prepared, 0, "Send refuses a choice with no access mode");
});

for (const surface of ["Composer", "Workbench"]) {
  test(`${surface} rows every model preview above a separate form section`, async () => {
    const agent = accessAgent();
    const f = fixture({ agents: [agent], projectRoot: ROOT,
      globals: { localStorage: memoryStorage() }, host: accessHost([accessRoute]) });
    await f.settle();
    await selectCodexModel(f, "gpt-fast", "high");
    await addChoiceCard(f, 0, "gpt-standard", "medium");
    const root = surface === "Composer" ? f.mount : f.mountWorkbench();
    await f.settle();
    let focused = null;
    Object.getPrototypeOf(root).focus = function () { focused = this; };
    const byFocus = id => find(root, node => node.getAttribute?.("data-acp-focus") === id);
    const press = async id => {
      byFocus(id).fire("click");
      await f.settle();
    };
    const expanded = async (index, value) => {
      const id = `codex-acp:choice:${index}:toggle`;
      if ((byFocus(id).getAttribute("aria-expanded") === "true") !== value) await press(id);
    };
    const parts = () => ({
      previews: find(root, hasAttr("data-acp-choice-cards")),
      forms: find(root, hasAttr("data-acp-choice-editors")),
    });
    const blocks = node => findAll(node, hasAttr("data-acp-choice-card"));
    const selects = node => findAll(node, child => child.tagName === "SELECT" &&
      /(model|reasoning effort)$/.test(child.getAttribute("aria-label") || ""));
    const controls = node => findAll(node, child => ["BUTTON", "SELECT", "INPUT"].includes(child.tagName));

    await expanded(0, false);
    await expanded(1, false);
    assert.ok(!parts().forms, "collapsed editors add no form section");
    assert.equal(blocks(parts().previews).length, 2);

    await expanded(1, true);
    await expanded(0, true);
    let { previews, forms } = parts();
    assert.equal(blocks(previews).length, 2, "each model and effort group keeps its preview card");
    assert.equal(selects(previews).length, 0, "no form control stays with the previews");
    assert.equal(selects(forms).length, 4, "both expanded editors move to the form section");
    const titles = findAll(forms, hasAttr("data-acp-choice-editor-title")).map(node => node.textContent);
    assert.equal(titles.length, 2);
    assert.ok(titles.every(title => title.includes(" / ")) && titles[0] !== titles[1],
      "each editor names its model and effort");
    assert.equal(selects(forms)[0].getAttribute("data-acp-focus"), "codex-acp:model", "editors keep choice order");
    const siblings = previews.parentNode.children;
    assert.ok(siblings.indexOf(previews) < siblings.indexOf(forms), "the form section follows the previews");
    assert.ok(siblings.indexOf(forms) < siblings.findIndex(hasAttr("data-acp-choice-footer")),
      "Add choice stays below the editors");

    // Tab follows the DOM: every preview control, then every editor control.
    const order = controls(previews.parentNode);
    const lastPreview = order.indexOf(controls(previews).at(-1));
    assert.ok(lastPreview >= 0 && lastPreview < order.indexOf(controls(forms)[0]), "previews tab before editors");

    // Two access modes in one group: two previews that stay while it is edited.
    const access = findAll(forms, hasAttr("data-acp-trusted-host-choice"));
    for (let i = 0; i < 2; i++) {
      setPickerCheck(findAll(parts().forms, hasAttr("data-acp-trusted-host-choice"))[i], true);
      await f.settle();
    }
    ({ previews, forms } = parts());
    assert.ok(access.length >= 2);
    assert.equal(findAll(previews, hasAttr("data-acp-trusted-host-choice")).length, 0);
    const shared = blocks(previews)[0];
    assert.equal(shared.getAttribute("data-acp-expanded"), "true");
    assert.equal(findAll(shared, hasAttr("data-acp-choice-access-workspace")).length, 2,
      "one group holds both access previews");

    focused = null;
    await press("codex-acp:add-choice");
    ({ previews, forms } = parts());
    assert.equal(blocks(previews).length, 2, "a draft without a model has no preview");
    assert.equal(blocks(forms).length, 1, "the draft card moves whole into the form section");
    assert.ok(find(blocks(forms)[0], hasAttr("data-acp-model-empty")));
    assert.ok(focused && findAll(forms, node => node === focused).length === 1,
      "Add choice moves focus to the draft below the previews");
    assert.ok(focused.getAttribute("data-acp-focus").endsWith(":model"));

    const css = find(root, node => node.tagName === "STYLE").textContent;
    assert.ok(!/\[data-acp-choice-cards\]\{grid-template-columns:repeat/.test(css),
      "model and effort groups never share a row");
    assert.ok(css.includes("[data-acp-choice-cards]{display:grid;grid-template-columns:minmax(0,1fr);"));
    assert.ok(css.includes("[data-acp-model-choice-summary]{grid-column:1/-1;display:grid;" +
      "grid-template-columns:repeat(auto-fit,minmax(max(min(100%,22rem),calc(50% - 5px)),1fr))"),
      "previews inside a group pair up at most, and stack when narrow");
    assert.ok(!css.includes("[data-acp-model-choice-summary]{display:none}"),
      "an expanded group keeps its previews, since its editor is elsewhere");
    assert.ok(css.includes("[data-acp-mode-cards]{display:grid;grid-template-columns:minmax(0,1fr)"),
      "inner access modes stack in one column");
  });
}

test("same model and effort share one model/effort/settings editor without Choice titles", async () => {
  const agent = accessAgent();
  const f = fixture({ agents: [agent], projectRoot: ROOT,
    globals: { localStorage: memoryStorage() }, host: accessHost([accessRoute]) });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  const card = cardsIn(f.mount)[0];
  assert.equal(findAll(card, hasAttr("data-acp-choice-settings")).length, 1, "one shared settings editor");
  assert.equal(findAll(card, node => String(node.tagName).toLowerCase() === "select" &&
    / (model|reasoning effort)$/.test(node.getAttribute("aria-label") || "")).length, 2,
    "one model and one effort editor");
  assert.doesNotMatch(card.textContent, /Choice 1|Choice 2/, "same model and effort never get Choice titles");
});

const PRESET_KEY = "codex-linux-acp-council-presets-v1";
const accessChecks = f => cardsIn(f.mount).map(card =>
  findAll(card, hasAttr("data-acp-trusted-host-choice")).map(input => input.checked));
const savedAccess = preset => preset.configs.flatMap(([, config]) =>
  [config, ...(config.alternatives ?? [])].map(choice => choice.access));
async function pressFavourite(f, action) {
  f.byFocus(action).fire("click");
  await f.settle();
}

test("a choice with no access stays unchecked after either favourite reloads it", async () => {
  const storage = memoryStorage();
  let project = { version: 1, configs: [["codex-acp", savedStandardSandbox()]] };
  const host = { ...accessHost([accessRoute]), async projectCouncilFavourite({ preset } = {}) {
    if (preset) project = JSON.parse(JSON.stringify(preset));
    return { preset: project };
  } };
  const open = async (projectHost, localStorage) => {
    const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: projectHost, globals: { localStorage } });
    await f.settle();
    await pressFavourite(f, "use-favourite");
    return f;
  };
  const f = await open(host, storage);
  f.byFocus("codex-acp:add-choice").fire("click");
  await f.settle();
  for (const [field, value] of [["model", "gpt-fast"], ["effort", "high"]]) {
    f.byFocus(`codex-acp:choice:0:${field}`).value = value;
    f.byFocus(`codex-acp:choice:0:${field}`).fire("change");
  }
  await f.settle();
  const checks = [[true, false], [false, false]];
  assert.deepEqual(accessChecks(f), checks);
  await pressFavourite(f, "save-favourite");
  await pressFavourite(f, "save-project-favourite");
  const local = JSON.parse(storage.getItem(PRESET_KEY)).favourite;
  const access = [{ mode: "sandboxed", target: "read-only" }, null];
  assert.deepEqual(savedAccess(local), access);
  assert.deepEqual(savedAccess(project), access);

  const fromProject = await open(host, memoryStorage());
  assert.deepEqual(accessChecks(fromProject), checks);
  const fromDesktop = await open(accessHost([accessRoute]),
    memoryStorage({ [PRESET_KEY]: storage.getItem(PRESET_KEY) }));
  assert.deepEqual(accessChecks(fromDesktop), checks);
});

test("a folder-scoped trusted choice does not reload from a favourite as sandboxed", async () => {
  const storage = memoryStorage();
  const f = await openSavedChoices([savedAccessChoice("gpt-standard", "medium", "trusted-full-host", "read-only")], {
    globals: { localStorage: storage }, picked: { path: `${ROOT}/packages/app` },
  });
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  find(f.mount, hasAttr("data-acp-project-folder-choose")).fire("click");
  await f.settle();
  await pressFavourite(f, "save-favourite");
  const raw = storage.getItem(PRESET_KEY);
  assert.deepEqual(savedAccess(JSON.parse(raw).favourite), [null]);
  assert.equal(raw.includes("packages/app"), false);

  const next = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]),
    globals: { localStorage: memoryStorage({ [PRESET_KEY]: raw }) } });
  await next.settle();
  await pressFavourite(next, "use-favourite");
  assert.deepEqual(accessChecks(next), [[false, false]]);
});

// The Send request, or null when an unfinished choice holds Send.
async function attemptSend(f) {
  let prepared = null;
  f.bridge.prepareGrant = async params => { prepared = params; throw new Error("stop after capture"); };
  await f.picker.wrap(async () => {}, TASK_ID)().catch(() => {});
  return prepared === null ? null : JSON.parse(JSON.stringify(prepared));
}
const sentScopes = request => request.agentConfigs.map(config =>
  [config.accessMode ?? "sandboxed", config.targetMode ?? "read-only"]);
async function selectSandboxWorktree(f) {
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  const sandbox = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === "sandboxed");
  const option = target => find(sandbox, node => node.getAttribute?.("data-acp-writer-target-choice") === target);
  setPickerCheck(option("isolated-worktree"), true);
  await f.settle();
  await clearCheck(f, "data-acp-writer-target-choice", "read-only");
}

for (const action of ["use-favourite", "load-project-council"]) {
  for (const [label, choose] of [["trusted", f => setTrustedTargets(f, ["current-branch"])],
    ["sandboxed", selectSandboxWorktree]]) {
    test(`${action} does not revive a ${label} write the earlier draft left behind`, async () => {
      const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute], {
        projectCouncilFavourite: async () => favouriteOf(savedChoice("medium")),
        loadCouncilDefaults: async () => councilReply([seat("medium")]),
      }) });
      await f.settle();
      await selectCodexModel(f, "gpt-fast", "medium");
      await choose(f);
      assert.notEqual((await attemptSend(f)).agentConfigs[0].targetMode, undefined, "the draft holds a write first");
      await press(f, action);
    assert.equal(await attemptSend(f), null, "a record without access holds Send");
    await chooseSandboxReadOnly(f, 0);
      const request = await attemptSend(f);
      assert.deepEqual(sentScopes(request), [["sandboxed", "read-only"]]);
      assert.equal(request.trustedHosts?.length ?? 0, 0);
    });
  }
}

test("a saved write target is not sent once the short-lived write consent expired", async () => {
  const storage = memoryStorage();
  const open = localStorage => fixture({ agents: [accessAgent()], projectRoot: ROOT,
    globals: { localStorage, sessionStorage: memoryStorage() }, host: accessHost([accessRoute], {
      loadCouncilDefaults: async () => councilReply([seat("medium", { roles: [], access: sandboxReadOnly })]),
    }) });
  const f = open(storage);
  await f.settle();
  await press(f, "load-project-council");
  await selectSandboxWorktree(f);
  assert.deepEqual(sentScopes(await attemptSend(f)), [["sandboxed", "isolated-worktree"]]);
  await new Promise(resolve => setTimeout(resolve, 50));
  await f.settle();
  // Past the draft's lifetime only the role and access records remain.
  const rows = Object.fromEntries(storage.rows);
  delete rows[KEYS.drafts];
  const later = open(memoryStorage(rows));
  await later.settle();
  assert.equal(await attemptSend(later), null, "the lapsed write is neither sent nor narrowed");
  setExpanded(cardsIn(later.mount)[0], true);
  await later.settle();
  await openAccess(later);
  assert.deepEqual(findAll(cardsIn(later.mount)[0], node =>
    node.getAttribute?.("data-acp-writer-target-choice") != null && node.checked), []);
  setPickerCheck(find(cardsIn(later.mount)[0], node =>
    node.getAttribute?.("data-acp-writer-target-choice") === "isolated-worktree"), true);
  await later.settle();
  assert.deepEqual(sentScopes(await attemptSend(later)), [["sandboxed", "isolated-worktree"]]);
});

for (const [label, trusted] of [["Trusted full host", true], ["Sandboxed", false]]) {
  test(`${label} with no workspace chosen reloads from a favourite unselected`, async () => {
    const storage = memoryStorage();
    const host = accessHost([accessRoute]);
    const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host, globals: { localStorage: storage } });
    await f.settle();
    await selectCodexModel(f, "gpt-fast", "medium", true);
    setExpanded(cardsIn(f.mount)[0], true);
    await f.settle();
    setPickerCheck(modeInput(f, trusted), true);
    await f.settle();
    assert.equal(await attemptSend(f), null);
    await pressFavourite(f, "save-favourite");
    assert.deepEqual(savedAccess(JSON.parse(storage.getItem(PRESET_KEY)).favourite), [null]);
    const next = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]),
      globals: { localStorage: memoryStorage({ [PRESET_KEY]: storage.getItem(PRESET_KEY) }) } });
    await next.settle();
    await pressFavourite(next, "use-favourite");
    assert.deepEqual(accessChecks(next), [[false, false]]);
    assert.equal(await attemptSend(next), null);
  });
}

test("an automatic council retry keeps a choice the owner unchecked", async () => {
  let loads = 0;
  const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => {
      loads += 1;
      return councilReply([seat("medium"), seat("medium", { modelId: "gpt-missing" })]);
    },
  }) });
  await f.settle();
  await press(f, "load-project-council");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  setPickerCheck(modeInput(f, false), false);
  await f.settle();
  await press(f, "refresh-council");
  assert.equal(loads, 2, "the refresh retried the project load");
  assert.deepEqual(accessChecks(f), [[false, false]]);
  assert.equal(await attemptSend(f), null);
});

test("a role chosen before access stays when access is first set, but not across a change", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("medium", { roles: ["code-reviewer"], accessConflict: true })]),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  assert.deepEqual(accessChecks(f), [[false, false]]);
  assert.equal(await attemptSend(f), null);
  const sentReviewers = async () => (await attemptSend(f)).councilPreferences.selectedMembers["code-reviewer"]
    .map(entry => [entry.accessMode ?? "sandboxed", entry.targetMode ?? "read-only"]);
  await setTrustedTargets(f, ["current-branch"]);
  assert.deepEqual(await sentReviewers(), [["trusted-full-host", "current-branch"]]);
  // Unticking the mode drops its role; the next mode does not inherit it.
  setPickerCheck(modeInput(f, true), false);
  await f.settle();
  assert.equal(await attemptSend(f), null);
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  await openAccess(f);
  setPickerCheck(find(cardsIn(f.mount)[0], node =>
    node.getAttribute?.("data-acp-writer-target-choice") === "read-only"), true);
  await f.settle();
  assert.ok(!find(f.mount, node => node.getAttribute?.("data-acp-role-member") === "code-reviewer")?.checked);
});

test("clearing a withheld folder leaves a trusted choice unselected", async () => {
  const storage = memoryStorage();
  const f = await openSavedChoices([savedAccessChoice("gpt-standard", "medium", "trusted-full-host", "read-only")], {
    globals: { localStorage: storage, sessionStorage: memoryStorage() }, picked: { path: `${ROOT}/packages/app` },
  });
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  find(f.mount, hasAttr("data-acp-project-folder-choose")).fire("click");
  await f.settle();
  await new Promise(resolve => setTimeout(resolve, 50));
  await f.settle();
  const restarted = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]),
    globals: { localStorage: memoryStorage(Object.fromEntries(storage.rows)), sessionStorage: memoryStorage() } });
  await restarted.settle();
  const confirm = find(restarted.mount, hasAttr("data-acp-withheld-folder-default"));
  assert.ok(confirm, "the default workspace choice is offered");
  confirm.click();
  await restarted.settle();
  assert.deepEqual(accessChecks(restarted), [[false, false]]);
  assert.equal(await attemptSend(restarted), null);
});

test("a live favourite reload keeps a choice the draft left unselected", async () => {
  const unchecked = { ...savedChoice("medium"), access: null };
  let choice = unchecked, revision = "1", reads = 0, poll = null;
  // The project files are polled on a timer; run each poll by hand.
  const globals = { setTimeout: (callback, delay) => { if (delay === 10000) poll = callback; return 1; } };
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, globals, host: accessHost([accessRoute], {
    projectCouncilPresence: async () => ({ present: true, gitCheckout: true, projectBranch: "topic/example",
      councilFiles: { roster: "1", policy: "1", favourite: revision } }),
    projectCouncilFavourite: async () => { reads += 1; return favouriteOf(choice); },
    loadCouncilDefaults: async () => councilReply([]),
  }) });
  const pollOnce = async () => {
    assert.ok(poll, "a project file poll is scheduled");
    poll();
    await f.settle();
    await f.settle();
  };
  await f.settle();
  // Only an open panel follows project files.
  assert.equal(f.picker.setTaskPickerOpen(TASK_ID, true, f.mount), true);
  await f.settle();
  await press(f, "use-favourite");
  assert.deepEqual(accessChecks(f), [[false, false]]);
  await pollOnce();
  // The file changes to a record without the unselected marker.
  choice = savedChoice("medium");
  revision = "2";
  await pollOnce();
  assert.equal(reads, 2, "the changed favourite was read again");
  assert.deepEqual(accessChecks(f), [[false, false]]);
  assert.equal(await attemptSend(f), null);
});

const chosenModels = f => f.picker.getModelChoices(TASK_ID, "codex-acp").length;
async function changeControl(f, focus, value) {
  const control = f.byFocus(focus);
  assert.ok(control, "expected picker control " + focus);
  control.value = value;
  control.fire("change");
  await f.settle();
}

for (const [field, value] of [["effort", "high"], ["model", "gpt-standard"]]) {
  test(`changing a shared card's ${field} moves the whole card and clears its access`, async () => {
    const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]) });
    await f.settle();
    await selectCodexModel(f, "gpt-fast", "medium");
    setPickerCheck(modeInput(f, true), true);
    await f.settle();
    assert.equal(chosenModels(f), 1, "two access rows share one model and effort");
    await changeControl(f, "codex-acp:" + field, value);
    if (field === "model") await changeControl(f, "codex-acp:effort", "medium");
    assert.equal(chosenModels(f), 1, "no row keeps the old model and effort");
    assert.equal(cardsIn(f.mount).length, 1);
    assert.deepEqual(accessChecks(f), [[false, false]]);
    assert.equal(await attemptSend(f), null);
  });
}

test("changing a second shared card leaves the first card alone", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]) });
  await f.settle();
  await selectCodexModel(f, "gpt-standard", "medium");
  await addChoiceCard(f, 0, "gpt-fast", "medium");
  const second = () => cardsIn(f.mount)[1];
  setExpanded(second(), true);
  await f.settle();
  for (const input of findAll(second(), hasAttr("data-acp-trusted-host-choice"))) {
    if (!input.checked) setPickerCheck(findAll(second(), hasAttr("data-acp-trusted-host-choice"))
      .find(item => !item.checked), true);
    await f.settle();
  }
  assert.equal(chosenModels(f), 2);
  await changeControl(f, "codex-acp:choice:0:effort", "high");
  assert.equal(chosenModels(f), 2);
  assert.deepEqual(accessChecks(f), [[true, false], [false, false]]);
});

test("a projectless workspace pick selects no access and can be cleared", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: null, host: accessHost([accessRoute]) });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high", true);
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  const target = value => find(cardsIn(f.mount)[0], node =>
    node.getAttribute?.("data-acp-writer-target-choice") === value);
  setPickerCheck(target("read-only"), true);
  await f.settle();
  assert.deepEqual(accessChecks(f), [[false, false]], "a workspace pick selects no process access");
  assert.equal(target("read-only").checked, true);
  assert.equal(await attemptSend(f), null);
  setPickerCheck(target("read-only"), false);
  await f.settle();
  assert.equal(target("read-only").checked, false);
  assert.equal(chosenModels(f), 1);
  setPickerCheck(target("existing-folder"), true);
  await f.settle();
  assert.deepEqual(accessChecks(f), [[false, false]], "an existing folder selects no process access");
  assert.equal(target("existing-folder").checked, true);
  assert.equal(findAll(cardsIn(f.mount)[0], hasAttr("data-acp-workspace-toggle"))
    .some(toggle => /existing folder/i.test(toggle.getAttribute("aria-label"))), true);
  const workspace = find(cardsIn(f.mount)[0], hasAttr("data-acp-workspace-accordion"));
  assert.equal(workspace.getAttribute("role"), "group");
  assert.match(workspace.getAttribute("aria-label"), /existing folder/i);
  assert.doesNotMatch(workspace.getAttribute("aria-label"), /sandboxed|trusted full host/i);
  assert.equal(!!find(workspace, hasAttr("data-acp-workspace-title")), false);
  assert.equal(await attemptSend(f), null);
  setPickerCheck(target("existing-folder"), false);
  await f.settle();
  assert.equal(target("existing-folder").checked, false);
  // Workspace first, then access: the picked workspace is kept.
  setPickerCheck(target("isolated-worktree"), true);
  await f.settle();
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  assert.deepEqual(sentScopes(await attemptSend(f)), [["trusted-full-host", "isolated-worktree"]]);
});

test("projectless existing folder rerenders before a model effort is selected", async () => {
  const agent = accessAgent();
  const f = fixture({ agents: [agent], projectRoot: null, host: accessHost([accessRoute]) });
  await f.settle();
  await selectCodexModel(f, agent.modelOptions[0].id, "", true);
  await openAccess(f);
  const card = () => cardsIn(f.mount)[0];
  const target = () => find(card(), node => node.getAttribute?.("data-acp-writer-target-choice") === "existing-folder");
  assert.equal(findAll(card(), hasAttr("data-acp-trusted-host-choice")).length, 0);
  assert.ok(target());
  setPickerCheck(target(), true);
  await f.settle();
  const workspace = find(card(), hasAttr("data-acp-workspace-accordion"));
  assert.equal(target().checked, true);
  assert.equal(workspace.getAttribute("role"), "group");
  assert.match(workspace.getAttribute("aria-label"), /existing folder/i);
  assert.doesNotMatch(workspace.getAttribute("aria-label"), /sandboxed|trusted full host/i);
  assert.equal(findAll(card(), hasAttr("data-acp-trusted-host-choice")).length, 0);
});

// Only an exact saved role corroborates a trusted current checkout after expiry.
for (const [outcome, extra, restored] of [
  ["holds Send without a role", { roles: [] }, null],
  ["is restored by its exact saved role", {}, [["trusted-full-host", "current-branch"]]],
]) {
  test(`a lapsed trusted current-checkout write ${outcome}`, async () => {
    const storage = memoryStorage();
    const open = localStorage => fixture({ agents: [accessAgent()], projectRoot: ROOT,
      globals: { localStorage, sessionStorage: memoryStorage() }, host: accessHost([accessRoute], {
        loadCouncilDefaults: async () => councilReply([seat("medium", extra)]),
      }) });
    const f = open(storage);
    await f.settle();
    await press(f, "load-project-council");
    await setTrustedTargets(f, ["current-branch"]);
    if (!extra.roles) {
      // Swapping access modes drops the saved role, so assign it to the new row.
      setPickerCheck(find(f.mount, node => node.getAttribute?.("data-acp-role-member") === "workhorse"), true);
      await f.settle();
    }
    const first = await attemptSend(f);
    assert.deepEqual(sentScopes(first), [["trusted-full-host", "current-branch"]]);
    if (!extra.roles) assert.match(JSON.stringify(first), /workhorse/i);
    await new Promise(resolve => setTimeout(resolve, 50));
    await f.settle();
    const rows = Object.fromEntries(storage.rows);
    delete rows[KEYS.drafts];
    const later = open(memoryStorage(rows));
    await later.settle();
    const again = await attemptSend(later);
    assert.deepEqual(again && sentScopes(again), restored);
  });
}

// Every newly checked mode starts empty: nothing comes over from the other one.
const workspaceGroup = (f, mode) => find(cardsIn(f.mount)[0],
  node => node.getAttribute?.("data-acp-mode-workspace") === mode);
const pickedIn = (f, mode) => findAll(workspaceGroup(f, mode), hasAttr("data-acp-writer-target-choice"))
  .filter(node => node.checked).map(node => node.getAttribute("data-acp-writer-target-choice"));
async function pickWorkspace(f, mode, target) {
  if (find(workspaceGroup(f, mode), hasAttr("data-acp-workspace-toggle")).getAttribute("aria-expanded") !== "true") {
    find(workspaceGroup(f, mode), hasAttr("data-acp-workspace-toggle")).fire("click");
    await f.settle();
  }
  setPickerCheck(find(workspaceGroup(f, mode),
    node => node.getAttribute?.("data-acp-writer-target-choice") === target), true);
  await f.settle();
}
async function unsetModelCard(host = {}) {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: { ...accessHost([accessRoute]), ...host } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "medium", true);
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  return f;
}
const MODES = { "sandboxed": false, "trusted-full-host": true };
const otherMode = mode => mode === "sandboxed" ? "trusted-full-host" : "sandboxed";
for (const [first, target] of [["sandboxed", "read-only"], ["sandboxed", "isolated-worktree"],
  ["sandboxed", "current-branch"], ["trusted-full-host", "current-branch"],
  ["trusted-full-host", "isolated-worktree"]]) {
  test(`ticking a second mode beside ${first} ${target} selects no workspace`, async () => {
    const f = await unsetModelCard();
    setPickerCheck(modeInput(f, MODES[first]), true);
    await f.settle();
    await pickWorkspace(f, first, target);
    const second = otherMode(first);
    setPickerCheck(modeInput(f, MODES[second]), true);
    await f.settle();
    assert.deepEqual(accessChecks(f), [[true, true]]);
    assert.deepEqual(pickedIn(f, second), [], "the new mode has no workspace");
    assert.deepEqual(pickedIn(f, first), [target], "the first mode keeps its own");
    assert.equal(await attemptSend(f), null);
    await pickWorkspace(f, second, "isolated-worktree");
    assert.deepEqual(sentScopes(await attemptSend(f)).sort(),
      [[first, target], [second, "isolated-worktree"]].sort());
  });
}

test("ticking a second mode carries no project folder over", async () => {
  const v = await projectFolderView([{ canceled: false, path: "/proj/packages/app", kind: "workspace", valid: true }]);
  await v.mode("read-only");
  await v.press("data-acp-project-folder-choose");
  assert.equal(v.shown(), "packages/app");
  setExpanded(cardsIn(v.f.mount)[0], true);
  await v.f.settle();
  setPickerCheck(modeInput(v.f, false), true);
  await v.f.settle();
  assert.deepEqual(pickedIn(v.f, "sandboxed"), []);
  await pickWorkspace(v.f, "sandboxed", "read-only");
  const sent = JSON.parse(await sendGrant(v.f)).agentConfigs;
  assert.deepEqual(sent.map(config => [config.accessMode ?? "sandboxed", config.projectFolder ?? null]).sort(),
    [["sandboxed", null], ["trusted-full-host", "packages/app"]]);
});

test("unticking the only mode and ticking the other leaves the role behind", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("medium", { roles: ["critic"], access: sandboxReadOnly })]),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  const critic = () => find(f.mount, node => node.getAttribute?.("data-acp-role-member") === "critic");
  assert.equal(critic().checked, true);
  setPickerCheck(modeInput(f, false), false);
  await f.settle();
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  // An emptied role may drop its box altogether; it must never stay ticked.
  assert.ok(!critic()?.checked, "the role is not moved to the new mode");
});

test("a choice whose roles disagree on access is held with nothing checked", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("medium", { accessConflict: true })]),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  assert.deepEqual(accessChecks(f), [[false, false]]);
  assert.equal(findAll(cardsIn(f.mount)[0], hasAttr("data-acp-writer-target-choice"))
    .filter(node => node.checked).length, 0);
  assert.equal(await attemptSend(f), null);
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  await pickWorkspace(f, "sandboxed", "read-only");
  assert.deepEqual(sentScopes(await attemptSend(f)), [["sandboxed", "read-only"]]);
});

test("a repeated model row with no access is not labelled Sandboxed", async () => {
  const f = await unsetModelCard();
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  await pickWorkspace(f, "sandboxed", "current-branch");
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  const text = f.mount.textContent;
  assert.ok(text.includes("Trusted full host · No workspace selected"), "the empty mode claims no workspace");
  assert.ok(!text.includes("Trusted full host · read-only"));
  assert.ok(text.includes("Sandboxed · current-branch"), "a checked mode keeps its label");
});

async function chooseSandboxReadOnly(f, index = 0) {
  const card = () => cardsIn(f.mount)[index];
  setExpanded(card(), true);
  await f.settle();
  const reveal = find(card(), node => node.textContent === "Show workspace and writes");
  if (reveal) { reveal.fire("click"); await f.settle(); }
  setPickerCheck(find(card(), node => node.getAttribute?.("data-acp-trusted-host-choice") === "read-only"), true);
  await f.settle();
  const sandbox = find(card(), node => node.getAttribute?.("data-acp-mode-workspace") === "sandboxed");
  setPickerCheck(find(sandbox, node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only"), true);
  await f.settle();
}

test("ticking a second mode carries no workspace folder over", async () => {
  const f = fixture({ agents: [codexAgent({ capabilities: { readOnly: true, sessionEffort: true } })], host: {
    chooseFolder: async () => ({ canceled: false, path: "/example/chosen", kind: "workspace", valid: true }),
    projectCouncilPresence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }),
    trustedHostRoutes: async () => routeInventory(),
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const reveal = find(cardsIn(f.mount)[0], node => node.textContent === "Show workspace and writes");
  if (reveal) { reveal.fire("click"); await f.settle(); }
  find(find(f.mount, hasAttr("data-acp-assigned-folder")), hasAttr("data-acp-folder-choose")).fire("click");
  await f.settle();
  const folders = async () => (await attemptSend(f))?.agentConfigs
    .map(config => [config.accessMode ?? "sandboxed", config.workspace?.path ?? null]).sort() ?? null;
  assert.deepEqual(await folders(), [["sandboxed", "/example/chosen"]]);
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  assert.deepEqual(accessChecks(f), [[true, true]]);
  assert.deepEqual(pickedIn(f, "trusted-full-host"), []);
  assert.equal(await attemptSend(f), null, "the new mode is held until it has its own workspace");
  await pickWorkspace(f, "trusted-full-host", "read-only");
  assert.deepEqual(await folders(), [["sandboxed", "/example/chosen"], ["trusted-full-host", null]]);
});

// Trusted routes: the owner's exact route, and readiness per workspace target.
const secondRoute = { ...accessRoute, routeId: "other-trusted-host" };
async function routedCard(routes, extra = {}) {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost(routes, extra) });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "medium", true);
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  return f;
}
const routeSelects = f => findAll(cardsIn(f.mount)[0], hasAttr("data-acp-trusted-route-select"));
const unavailableGroups = f => findAll(cardsIn(f.mount)[0], node =>
  node.getAttribute?.("data-acp-workspace-mode") === "trusted-full-host-unavailable");
const sentRoutes = request => Object.values(request.trustedHosts || {}).map(host => host.routeId);
async function chooseRoute(f, route) {
  const select = routeSelects(f)[0];
  select.value = route.routeId;
  select.fire("change");
  await f.settle();
}

for (const sandboxedFirst of [false, true]) {
  test(`a Trusted route can be chosen before its workspace${sandboxedFirst ? " as a second mode" : ""}`, async () => {
    const f = await routedCard([accessRoute, secondRoute]);
    if (sandboxedFirst) {
      setPickerCheck(modeInput(f, false), true);
      await f.settle();
      await pickWorkspace(f, "sandboxed", "read-only");
    }
    setPickerCheck(modeInput(f, true), true);
    await f.settle();
    assert.equal(routeSelects(f).length, 1);
    assert.deepEqual(findAll(routeSelects(f)[0], node => node.tagName === "OPTION" && node.value)
      .map(option => !!option.disabled), [false, false]);
    assert.ok(!f.mount.textContent.includes("unavailable for this target"));
    assert.equal(unavailableGroups(f).length, 0);
    assert.ok(f.mount.textContent.includes("Choose a trusted-host route before Send."));
    assert.equal(await attemptSend(f), null);
    await chooseRoute(f, secondRoute);
    await pickWorkspace(f, "trusted-full-host", "isolated-worktree");
    const request = await attemptSend(f);
    assert.deepEqual(sentScopes(request).filter(scope => scope[0] === "trusted-full-host"),
      [["trusted-full-host", "isolated-worktree"]]);
    assert.deepEqual(sentRoutes(request), ["other-trusted-host"]);
  });
}

test("a workspace the chosen route cannot serve is disabled rather than rerouted", async () => {
  const readOnlyRoute = { ...secondRoute, targetModes: ["read-only"] };
  const f = await routedCard([accessRoute, readOnlyRoute]);
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  await chooseRoute(f, readOnlyRoute);
  await pickWorkspace(f, "trusted-full-host", "read-only");
  const branch = find(workspaceGroup(f, "trusted-full-host"),
    node => node.getAttribute?.("data-acp-writer-target-choice") === "current-branch");
  assert.equal(!!branch.disabled, true);
  assert.deepEqual(sentRoutes(await attemptSend(f)), ["other-trusted-host"]);
});

test("each Trusted workspace reports its own route readiness", async () => {
  const choice = target => savedChoice("medium", { mode: "trusted-full-host", target });
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT,
    host: accessHost([{ ...accessRoute, targetModes: ["read-only"] }], {
      projectCouncilFavourite: async () => favouriteOf({ ...choice("read-only"),
        alternatives: [choice("current-branch")] }),
    }) });
  await f.settle();
  await press(f, "use-favourite");
  await openAccess(f);
  const groups = findAll(cardsIn(f.mount)[0], hasAttr("data-acp-workspace-mode"));
  assert.deepEqual(groups.map(node => node.getAttribute("data-acp-workspace-mode")),
    ["trusted-full-host", "trusted-full-host-unavailable"]);
  assert.equal(await attemptSend(f), null);
});

test("Trusted full host cannot be ticked while no route is ready", async () => {
  const f = await routedCard([]);
  assert.equal(!!modeInput(f, true).disabled, true);
  assert.equal(!!modeInput(f, false).disabled, false);
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  assert.equal(!!modeInput(f, true).disabled, true, "nor as a second mode");
});

test("a refused folder pick disables the mode that cannot be added", async () => {
  let calls = 0;
  const f = fixture({ agents: [codexAgent({ capabilities: { readOnly: true, sessionEffort: true } })], host: {
    chooseFolder: async () => { calls += 1; return { canceled: false, path: "relative", kind: "workspace", valid: false }; },
    projectCouncilPresence: async () => ({ present: false, gitCheckout: true, projectBranch: "topic/example" }),
    trustedHostRoutes: async () => routeInventory(),
  } });
  await f.settle();
  await selectCodexModel(f, "gpt-fast", "high");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  assert.equal(!!modeInput(f, true).disabled, false);
  find(find(f.mount, hasAttr("data-acp-assigned-folder")), hasAttr("data-acp-folder-choose")).fire("click");
  await f.settle();
  await f.settle();
  assert.equal(calls, 1);
  assert.equal(!!modeInput(f, true).disabled, true);
});

test("a draft without access is not reported ready for Send", async () => {
  const f = await routedCard([accessRoute],
    { readPlanAutoApproval: async request => ({ conversationId: request.conversationId, available: true,
      enabled: false, revision: "00000000-0000-4000-8000-000000000000" }) });
  assert.ok(!f.mount.textContent.includes("Ready for next Send"));
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  assert.ok(!f.mount.textContent.includes("Ready for next Send"), "access alone has no workspace");
  await pickWorkspace(f, "sandboxed", "read-only");
  assert.ok(f.mount.textContent.includes("Ready for next Send"));
});

test("the inactive Sandboxed summary shows only while Sandboxed is unticked", async () => {
  const f = await routedCard([accessRoute]);
  const inactive = () => findAll(cardsIn(f.mount)[0],
    node => node.getAttribute?.("data-acp-mode-description") === "sandboxed" &&
      node.textContent.startsWith("Not selected")).length;
  assert.equal(inactive(), 1);
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  assert.equal(inactive(), 0);
});

for (const nativeCurrentBranch of [true, false]) {
  test(`an expired sandboxed current-branch write is not sent, checkout capable ${nativeCurrentBranch}`, async () => {
    const storage = memoryStorage();
    const open = (localStorage, capable) => fixture({ agents: [accessAgent({ nativeCurrentBranch: capable })],
      projectRoot: ROOT, globals: { localStorage, sessionStorage: memoryStorage() }, host: accessHost([accessRoute], {
        loadCouncilDefaults: async () => councilReply([seat("medium", { roles: [],
          access: { mode: "sandboxed", target: "current-branch" } })]),
      }) });
    const f = open(storage, true);
    await f.settle();
    await press(f, "load-project-council");
    assert.deepEqual(sentScopes(await attemptSend(f)), [["sandboxed", "current-branch"]]);
    await new Promise(resolve => setTimeout(resolve, 50));
    await f.settle();
    const rows = Object.fromEntries(storage.rows);
    delete rows[KEYS.drafts];
    const later = open(memoryStorage(rows), nativeCurrentBranch);
    await later.settle();
    assert.equal(await attemptSend(later), null);
  });
}

test("an at-limit replacement never moves off the chosen route", async () => {
  const modelOptions = Array.from({ length: 10 }, (_, index) => ({ id: "model-" + index, label: "Model " + index,
    effortOptions: [{ id: "medium", label: "Medium" }] }));
  const f = fixture({ agents: [{ ...accessAgent(), modelOptions }], projectRoot: ROOT, host: accessHost([
    { ...accessRoute, targetModes: ["read-only"] }, { ...secondRoute, targetModes: ["current-branch"] }]) });
  await f.settle();
  await selectCodexModel(f, "model-0", "medium", true);
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  await chooseRoute(f, accessRoute);
  await pickWorkspace(f, "trusted-full-host", "read-only");
  for (let index = 1; index < 10; index += 1) await addChoiceCard(f, index - 1, "model-" + index, "medium");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  const replacement = () => find(cardsIn(f.mount)[0],
    node => node.getAttribute?.("data-acp-replace-access") === "current-branch");
  assert.ok(!replacement() || replacement().disabled, "the chosen route cannot serve that target");
  // Moving to the other route is the owner's own two steps.
  setPickerCheck(find(workspaceGroup(f, "trusted-full-host"),
    node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only"), false);
  await f.settle();
  await chooseRoute(f, secondRoute);
  await pickWorkspace(f, "trusted-full-host", "current-branch");
  assert.deepEqual(pickedIn(f, "trusted-full-host"), ["current-branch"]);
  assert.equal(routeSelects(f)[0].value, "other-trusted-host");
});

const accessFavourite = configs => ({ version: 1, configs: [["codex-acp", configs]] });

for (const source of ["Desktop", "project"]) {
  test(`a ${source} favourite without an access field loads unchecked and keeps explicit access`, async () => {
    const preset = accessFavourite({ ...savedChoice("medium"),
      alternatives: [savedChoice("high", sandboxReadOnly),
        savedChoice("high", { mode: "trusted-full-host", target: "read-only" })] });
    const f = fixture({ agents: [accessAgent()], projectRoot: ROOT,
      host: accessHost([accessRoute], source === "project" ? { projectCouncilFavourite: async () => ({ preset }) } : {}),
      globals: source === "Desktop" ? { localStorage: memoryStorage({ [PRESET_KEY]: JSON.stringify({
        favourite: { savedAt: Date.now(), selected: ["codex-acp"], ...preset } }) }) } : {} });
    await f.settle();
    await pressFavourite(f, "use-favourite");
    assert.deepEqual(accessChecks(f), [[false, false], [true, true]]);
    assert.equal(await attemptSend(f), null, "the undeclared choice holds Send");
    await chooseSandboxReadOnly(f, 0);
    assert.deepEqual(sentScopes(await attemptSend(f)),
      [["sandboxed", "read-only"], ["sandboxed", "read-only"], ["trusted-full-host", "read-only"]]);
  });
}

test("a council seat without an access field keeps its role and holds Send until ticked", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("medium", { roles: ["critic"] })]),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  await openAccess(f);
  const critic = () => find(f.mount, node => node.getAttribute?.("data-acp-role-member") === "critic");
  assert.deepEqual(accessChecks(f), [[false, false]]);
  assert.equal(critic().checked, true);
  assert.equal(await attemptSend(f), null);
  await chooseSandboxReadOnly(f);
  assert.equal(critic().checked, true);
  assert.deepEqual(sentScopes(await attemptSend(f)), [["sandboxed", "read-only"]]);
});

test("a saved draft without an access field does not turn its write preference into a write", async () => {
  const f = fixture({ globals: { localStorage: legacyStorage({ assigned: false, output: false, accessMode: null }),
    sessionStorage: memoryStorage() }, projectRoot: ROOT });
  await f.settle();
  assert.deepEqual(accessChecks(f), [[false, false]]);
  assert.equal(await attemptSend(f), null);
  await chooseSandboxReadOnly(f);
  assert.deepEqual(sentScopes(await attemptSend(f)), [["sandboxed", "read-only"]]);
});

test("explicit Sandboxed read-only on a model without effort options is saved, not omitted", async () => {
  const agent = accessAgent();
  agent.modelOptions = agent.modelOptions.map(model => ({ ...model, effortOptions: [] }));
  const storage = memoryStorage({ [PRESET_KEY]: JSON.stringify({
    favourite: { savedAt: Date.now(), selected: ["codex-acp"], ...accessFavourite(savedChoice("", sandboxReadOnly)) } }) });
  const f = fixture({ agents: [agent], projectRoot: ROOT, host: accessHost([accessRoute]),
    globals: { localStorage: storage } });
  await f.settle();
  await pressFavourite(f, "use-favourite");
  await pressFavourite(f, "save-favourite");
  assert.deepEqual(savedAccess(JSON.parse(storage.getItem(PRESET_KEY)).favourite), [sandboxReadOnly]);
});

// Literal shell text: the renderer is given no install root, so each command
// takes it from app_root and stops while that is unset.
const SKILL = "resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/";
const CONNECTOR = '"${app_root:?}/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp"';
const CONFIG_CLI = '"${app_root:?}/resources/cua_node/bin/node" "${app_root:?}/' + SKILL + 'scripts/council-config.mjs"';
const INIT_COMMAND = CONFIG_CLI + ' --init "$PWD"';
const GUIDE_COMMAND = 'less "${app_root:?}/' + SKILL + 'briefs/ACP-INSTALL.md"';

test("Council help prints and copies exact commands and organized council paths", async () => {
  const copied = [];
  const f = fixture({ clipboard: { writeText: async text => { copied.push(text); } } });
  await f.settle();
  const help = find(f.mount, hasAttr("data-acp-council-command-help"));
  const rows = findAll(help, hasAttr("data-acp-council-setup-command"));
  const printed = rows.map(row => row.children[0].textContent);
  for (const row of findAll(find(f.mount, hasAttr("data-acp-council-command-help")), hasAttr("data-acp-council-setup-command"))) {
    find(row, node => node.tagName === "BUTTON").click();
    await f.settle();
  }
  assert.deepEqual(copied, printed, "each button copies exactly what its row prints");
  assert.deepEqual(printed.filter(text => /^(app_root=|less |"\$\{app_root)/.test(text)), [
    GUIDE_COMMAND, GUIDE_COMMAND,
    "app_root=/opt/rosterloom", "app_root=/opt/rosterloom",
    INIT_COMMAND,
    CONFIG_CLI + ' --init --refresh-docs "$PWD"',
    CONFIG_CLI + ' --init --refresh-briefs "$PWD"',
    CONNECTOR + ' council-catalog --project-root "$PWD"',
    CONNECTOR + ' council-agents --project-root "$PWD"',
    CONFIG_CLI + ' --check "$PWD"',
    CONFIG_CLI + ' --check-catalog "$PWD"',
    CONFIG_CLI + " --template",
  ]);
  assert.deepEqual(printed.filter(text => text.startsWith(".codex-council/")), [
    ".codex-council/config/config.jsonc",
    ".codex-council/config/role-policy.jsonc",
    ".codex-council/config/config.jsonc.example",
    ".codex-council/config/agents.json",
    ".codex-council/model-catalog.jsonc",
    ".codex-council/roles/orchestrator.md",
    ".codex-council/setup/ACP-INSTALL.md",
    ".codex-council/config/.brief-baselines.json",
  ]);
  for (const prompt of copied.filter(text => /^(Set up|Use the packaged)/.test(text))) {
    assert.ok(prompt.includes(SKILL + "briefs/ACP-INSTALL.md under the app root. "));
    assert.ok(prompt.includes("/opt/rosterloom for Rosterloom, or /opt/rosterloom only if this chat is in ChatGPT Community"));
    assert.ok(prompt.includes("do not choose by which folder exists"));
  }
});

for (const [state, projectRoot] of [["without a project", null], ["for a project with no council", ROOT]]) {
  test(`the setup notice ${state} shows app_root beside the exact init command`, async () => {
    const copied = [];
    const f = fixture({ projectRoot, host: accessHost([]),
      clipboard: { writeText: async text => { copied.push(text); } } });
    await f.settle();
    const notice = find(f.mount, hasAttr("data-acp-project-council-notice"));
    if (projectRoot === null) {
      // Without a project there are no setup steps: one sentence names both products.
      assert.ok(notice.textContent.includes("app_root=/opt/rosterloom for Rosterloom, or " +
        "app_root=/opt/rosterloom only if this is ChatGPT Community"));
      const command = find(notice, hasAttr("data-acp-council-setup-command"));
      assert.equal(command.children[0].textContent, INIT_COMMAND);
      find(command, node => node.tagName === "BUTTON").click();
      await f.settle();
      assert.deepEqual(copied, [INIT_COMMAND]);
      return;
    }
    const step = name => find(notice, node => node.getAttribute?.("data-acp-council-setup-step") === name);
    // Step 1 offers both products by name and picks neither.
    assert.ok(step("app-root").textContent.includes("Choose the app you are using."));
    const roots = findAll(step("app-root"), hasAttr("data-acp-council-setup-root"));
    assert.deepEqual(roots.map(row => [row.children[0].textContent, row.children[1].textContent]),
      [["Rosterloom", "app_root=/opt/rosterloom"], ["ChatGPT Community", "app_root=/opt/rosterloom"]]);
    // Step 2 keeps the exact init command, which stops while app_root is unset.
    const command = find(step("init"), hasAttr("data-acp-council-setup-command"));
    assert.equal(command.children[0].textContent, INIT_COMMAND);
    for (const row of [...roots, command]) {
      find(row, node => node.tagName === "BUTTON").click();
      await f.settle();
    }
    assert.deepEqual(copied, ["app_root=/opt/rosterloom", "app_root=/opt/rosterloom", INIT_COMMAND]);
  });
}

// One workspace section per checked mode: the chooser belongs to the section,
// and every selected target is a sibling below it, never its parent.
const modeCardOf = (f, mode) => find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-card") === mode);
const targetsOf = (f, mode) => findAll(modeCardOf(f, mode), hasAttr("data-acp-workspace-accordion"));
const targetNamed = (f, mode, name) => targetsOf(f, mode).find(box =>
  find(box, hasAttr("data-acp-workspace-title"))?.textContent.startsWith(name));
function assertModeSection(f, mode, names) {
  const card = modeCardOf(f, mode);
  const sections = findAll(card, hasAttr("data-acp-mode-workspace"));
  assert.equal(sections.length, 1, mode + " section count");
  const [section] = sections;
  assert.equal(section.getAttribute("data-acp-mode-workspace"), mode);
  const [title, chooser, ...targets] = section.children;
  assert.equal(title.textContent, "Workspace and file edits");
  assert.equal(section.getAttribute("aria-labelledby"), title.id);
  assert.equal(findAll(card, node => !node.children?.length &&
    node.textContent === "Workspace and file edits").length, 1, "one heading");
  assert.deepEqual(findAll(card, hasAttr("data-acp-writer-target")), [chooser]);
  assert.equal(targets.length, names.length);
  assert.deepEqual(targets, targetsOf(f, mode), "targets are direct siblings");
  assert.deepEqual(targets.map(box => find(box, hasAttr("data-acp-workspace-title")).textContent), names);
  assert.equal(new Set(targets.map(box => box.getAttribute("data-acp-workspace-key"))).size, names.length);
  for (const box of targets) {
    assert.equal(box.getAttribute("role"), "group");
    assert.equal(findAll(box, hasAttr("data-acp-writer-target-choice")).length, 0, "no chooser under a target");
    assert.equal(findAll(box, hasAttr("data-acp-sandbox-options")).length, 1);
  }
  return section;
}

for (const surface of ["Composer", "Workbench"])
test(surface + " model editor gives each checked mode one workspace section over sibling targets", async () => {
  let f = await unsetModelCard();
  if (surface === "Workbench") {
    f = { ...f, mount: f.mountWorkbench() };
    await f.settle();
    await openAccess(f);
  }
  assert.equal(findAll(cardsIn(f.mount)[0], hasAttr("data-acp-mode-workspace")).length, 0, "nothing auto-selected");

  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  assert.equal(findAll(modeCardOf(f, "sandboxed"), hasAttr("data-acp-mode-workspace")).length, 0);
  for (const target of ["read-only", "isolated-worktree", "current-branch"])
    await pickWorkspace(f, "trusted-full-host", target);
  assertModeSection(f, "trusted-full-host", ["Project folder as working directory",
    "Request edits in an isolated worktree", "Request edits in the current checkout"]);

  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  for (const target of ["current-branch", "isolated-worktree"]) await pickWorkspace(f, "sandboxed", target);
  assertModeSection(f, "sandboxed", ["Edit current checkout", "Edit in an isolated worktree"]);
  assert.equal(targetsOf(f, "trusted-full-host").length, 3, "the other mode keeps its targets");

  setPickerCheck(modeInput(f, true), false);
  await f.settle();
  assert.equal(findAll(modeCardOf(f, "trusted-full-host"), hasAttr("data-acp-mode-workspace")).length, 0);
  assertModeSection(f, "sandboxed", ["Edit current checkout", "Edit in an isolated worktree"]);
});

test("sibling workspace toggles are named by their target and track expansion", async () => {
  const f = await unsetModelCard();
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  await pickWorkspace(f, "sandboxed", "isolated-worktree");
  await pickWorkspace(f, "sandboxed", "current-branch");
  const chooser = find(workspaceGroup(f, "sandboxed"), hasAttr("data-acp-writer-target"));
  assert.equal(chooser.tagName, "FIELDSET");
  assert.ok(find(chooser, hasAttr("data-acp-checkout-meta")), "project details stay inside their option");
  const toggleFor = name => findAll(workspaceGroup(f, "sandboxed"), hasAttr("data-acp-workspace-toggle"))
    .find(node => name.test(node.getAttribute("aria-label")));
  const isolated = () => toggleFor(/isolated worktree/i);
  const current = () => toggleFor(/current checkout/i);
  assert.notEqual(isolated(), current());
  const currentLabel = current().getAttribute("aria-label");
  const wasExpanded = isolated().getAttribute("aria-expanded") === "true";
  isolated().click();
  await f.settle();
  assert.equal(isolated().getAttribute("aria-expanded"), String(!wasExpanded));
  assert.match(isolated().getAttribute("aria-label"), wasExpanded ? /^Show / : /^Hide /);
  assert.equal(current().getAttribute("aria-label"), currentLabel);
});

test("saved workspace toggles name their target while readiness is pending", async () => {
  const targets = [["isolated-worktree", /isolated worktree/i], ["current-branch", /current checkout/i]];
  const f = await openSavedChoices(targets.map(([target]) => ({
    ...savedStandardSandbox(), access: { mode: "sandboxed", target },
  })), { agents: [{ ...accessAgent(), status: "startup-pending" }] });
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  await openAccess(f);
  assert.deepEqual(pickedIn(f, "sandboxed").sort(), ["current-branch", "isolated-worktree"]);
  const labels = findAll(workspaceGroup(f, "sandboxed"), hasAttr("data-acp-workspace-toggle"))
    .map(node => node.getAttribute("aria-label"));
  assert.equal(labels.length, targets.length);
  assert.equal(new Set(labels).size, targets.length);
  for (const [, name] of targets) assert.equal(labels.filter(label => name.test(label)).length, 1);
  for (const label of labels) assert.doesNotMatch(label, /pending or unavailable/);
});

test("each target keeps its own folders, and the mode chooser keeps focus", async () => {
  let picked;
  const f = await unsetModelCard({
    chooseFolder: async request => ({ canceled: false, valid: true, kind: request.kind, path: picked }),
  });
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  const isolated = "Edit in an isolated worktree", current = "Edit current checkout";
  for (const target of ["isolated-worktree", "current-branch"]) await pickWorkspace(f, "sandboxed", target);
  const choose = async (name, attribute, path) => {
    picked = path;
    const box = targetNamed(f, "sandboxed", name);
    const toggle = find(box, hasAttr("data-acp-workspace-toggle"));
    if (toggle.getAttribute("aria-expanded") !== "true") { toggle.fire("click"); await f.settle(); }
    const owner = targetNamed(f, "sandboxed", name);
    find(attribute === "report" ? find(owner, hasAttr("data-acp-output-folder")) : owner,
      hasAttr(attribute === "report" ? "data-acp-folder-choose" : attribute)).fire("click");
    await f.settle();
    await f.settle();
  };
  await choose(isolated, "data-acp-project-folder-choose", ROOT + "/isolated-sub");
  await choose(current, "data-acp-project-folder-choose", ROOT + "/current-sub");
  await choose(isolated, "report", "/reports/isolated");

  const values = name => {
    const box = targetNamed(f, "sandboxed", name);
    return findAll(box, node => typeof node.value === "string" && node.value !== "")
      .map(node => node.value).concat(box.textContent).join(" ");
  };
  assert.match(values(isolated), /isolated-sub/);
  assert.match(values(isolated), /\/reports\/isolated/);
  assert.doesNotMatch(values(isolated), /current-sub/);
  assert.match(values(current), /current-sub/);
  assert.doesNotMatch(values(current), /isolated-sub|\/reports\/isolated/);

  // Removing the first target must not move focus off the chooser or
  // hand its folders to the target that remains.
  const chooserInput = target => find(find(modeCardOf(f, "sandboxed"), hasAttr("data-acp-mode-workspace")),
    node => node.getAttribute?.("data-acp-writer-target-choice") === target);
  const first = find(targetsOf(f, "sandboxed")[0], hasAttr("data-acp-workspace-title")).textContent;
  const [removed, kept] = first.startsWith(isolated) ? ["isolated-worktree", current] : ["current-branch", isolated];
  const focused = [];
  f.Element.prototype.focus = function () { focused.push(this); };
  setPickerCheck(chooserInput(removed), false);
  await f.settle();
  assert.equal(chooserInput(removed).checked, false);
  assert.equal(focused.at(-1), chooserInput(removed));
  assert.equal(targetsOf(f, "sandboxed").length, 1);
  assert.match(values(kept), kept === current ? /current-sub/ : /isolated-sub/);
  assert.doesNotMatch(values(kept), kept === current ? /isolated-sub|\/reports\/isolated/ : /current-sub/);
});
// A model and effort group owns one removal in its common header. It takes
// the whole group, every access and workspace row that shares it, and the
// role bindings bound to it. Each workspace row keeps its own removal, so one
// row can go without taking the rest of the group with it.
const groupFixture = async () => {
  const kind = "codex-acp";
  const sol = "gpt-6.2-sol", astra = "gpt-6.2-astra";
  const roles = Object.fromEntries(["investigator", "planner", "architect", "workhorse",
    "critic", "code-reviewer"].map(role => [role, { quorum: 1, width: 1, parallelAgents: 1 }]));
  const modelOptions = [sol, astra].map(id => ({ id, label: id,
    effortOptions: ["high", "xhigh"].map(effort => ({ id: effort, label: effort })) }));
  const f = fixture({ agents: [codexAgent({ modelOptions,
    capabilities: { readOnly: true, isolatedWorktree: true, nativeCurrentBranch: true } })], host: {
    async loadCouncilDefaults() { return { loaded: true, turnPolicy: { revision: REVISION, roles } }; },
    trustedHostRoutes: async () => routeInventory(),
  } });
  await f.settle();
  await selectCodexModel(f, sol, "xhigh");
  await addChoiceCard(f, 0, astra, "high");
  // The offered trusted choice adds a second access row to the same model and
  // effort, so one group holds two workspace variants.
  await takeOffer(f, 0);
  await f.settle();
  return { f, kind, sol, astra };
};
const groupRemoves = card => findAll(card, hasAttr("data-acp-remove-model-group"));
const groupHeaderActions = card => find(find(card, hasAttr("data-acp-model-choice-header")),
  hasAttr("data-acp-model-choice-actions"));

test("a model and effort group offers one removal in its common header, collapsed or expanded", async () => {
  const { f, sol } = await groupFixture();
  const cards = cardsIn(f.mount);
  assert.equal(cards.length, 2, "one card per model and effort group");
  for (const card of cards) {
    assert.equal(groupRemoves(card).length, 1, "one group removal per group");
    const actions = groupHeaderActions(card);
    assert.ok(find(actions, hasAttr("data-acp-remove-model-group")),
      "the group removal sits in the common header actions");
    assert.ok(find(actions, hasAttr("data-acp-model-choice-toggle")),
      "the collapse toggle shares the header actions");
  }
  // The group removal names the group it takes, and never a workspace row.
  const removal = find(groupHeaderActions(cards[0]), hasAttr("data-acp-remove-model-group"));
  assert.equal(removal.textContent, "Remove choice");
  assert.equal(removal.getAttribute("aria-label"),
    "Remove Codex gpt-6.2-sol / xhigh and its access and workspace variants");
  // It stays in the header while the group is collapsed.
  setExpanded(cards[0], false);
  await f.settle();
  const collapsed = cardsIn(f.mount)[0];
  assert.equal(groupRemoves(collapsed).length, 1, "the group removal stays while the group is collapsed");
  assert.equal(find(groupHeaderActions(collapsed), hasAttr("data-acp-remove-model-group"))?.textContent, "Remove choice");
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  assert.equal(groupRemoves(cardsIn(f.mount)[0]).length, 1, "the group removal stays while the group is expanded");
  assert.ok(findAll(f.mount, hasAttr("data-acp-remove-model-group")).length >= 2,
    "every group keeps its own removal");
});

test("the group removal takes the whole group and leaves the other groups alone", async () => {
  const { f, kind, sol, astra } = await groupFixture();
  const member = (role, model, effort) => "member-" + role + "-" +
    JSON.stringify([kind, model, effort, "sandboxed", "read-only", null, null, null]);
  const change = (focus, value) => {
    const control = f.byFocus(focus);
    assert.ok(control, "expected picker control " + focus);
    control.checked = value;
    control.fire("change");
  };
  change("role-investigator", true);
  f.byFocus("role-toggle-unassigned").fire("click");
  change(member("investigator", sol, "xhigh"), true);
  change(member("investigator", astra, "high"), true);
  await f.settle();
  assert.ok(f.byFocus(member("investigator", sol, "xhigh")), "the first group holds a role binding");
  assert.ok(f.byFocus(member("investigator", astra, "high")), "the second group holds a role binding");

  const solCard = cardsIn(f.mount)[0];
  assert.equal(findAll(solCard, hasAttr("data-acp-choice-access-workspace")).length, 2,
    "the group holds two access rows before it is removed");
  find(groupHeaderActions(solCard), hasAttr("data-acp-remove-model-group")).fire("click");
  await f.settle();

  const remaining = cardsIn(f.mount);
  assert.equal(remaining.length, 1, "the removed group is gone");
  assert.equal(groupRemoves(remaining[0]).length, 1, "the other group keeps its own removal");
  assert.equal(findAll(f.mount, hasAttr("data-acp-choice-access-workspace")).length, 1,
    "the other group keeps its access row");
  assert.equal(Boolean(f.byFocus(member("investigator", sol, "xhigh"))), false,
    "the role binding of the removed group is gone");
  assert.ok(f.byFocus(member("investigator", astra, "high")),
    "the role binding of the other group stays");
});

test("a workspace row keeps its own removal and preserves the other rows", async () => {
  const { f, sol } = await groupFixture();
  const solCard = cardsIn(f.mount)[0];
  const rowRemoves = findAll(solCard, hasAttr("data-acp-remove-choice"));
  assert.equal(rowRemoves.length, 2, "each access row of the group keeps its own removal");
  // The row removal keeps its own exact label, distinct from the group one.
  // It names its access mode and its own choice, never the whole group.
  const labels = rowRemoves.map(button => button.getAttribute("aria-label"));
  assert.match(labels[0], /^Remove workspace · Sandboxed · .+ · Codex gpt-6\.2-sol \/ xhigh choice 1$/);
  assert.match(labels[1], /^Remove workspace · Trusted full host · .+ · Codex gpt-6\.2-sol \/ xhigh choice 3$/);
  assert.notEqual(labels[0], labels[1], "each access row names itself");
  assert.ok(rowRemoves.every(button => button.textContent === "Remove workspace"),
    "the row removal says what it removes, and its accessible name starts the same way");
  assert.ok(rowRemoves.every(button => !button.hasAttribute("data-acp-remove-model-group")),
    "the row removal is not the group removal");
  const focused = [];
  f.Element.prototype.focus = function () { focused.push(this); };
  rowRemoves[0].fire("click");
  await f.settle();
  const after = cardsIn(f.mount);
  assert.equal(after.length, 2, "removing one access row keeps both groups");
  // The surviving row now follows the other group's card.
  const [other, kept] = after;
  assert.match(find(kept, hasAttr("data-acp-remove-model-group")).getAttribute("aria-label"), /gpt-6\.2-sol/);
  const keptRows = findAll(kept, hasAttr("data-acp-choice-access-workspace"));
  assert.equal(keptRows.length, 1, "the group keeps its other access row");
  assert.match(keptRows[0].textContent, /Trusted full host/, "the other row keeps its access");
  assert.equal(findAll(kept, hasAttr("data-acp-remove-choice")).length, 0,
    "the last variant leaves removal to the header");
  assert.equal(groupRemoves(kept).length, 1, "the group keeps one group removal");
  assert.equal(findAll(kept, node => node === focused.at(-1)).length, 1, "focus stays in the same group");
  assert.ok(!hasAttr("data-acp-remove-model-group")(focused.at(-1)), "focus never lands on the group removal");
  assert.equal(findAll(other, hasAttr("data-acp-choice-access-workspace")).length, 1,
    "the other group keeps its own access row");
  assert.equal(groupRemoves(other).length, 1, "the other group keeps its group removal");
});

// The owner's trusted card has an isolated-worktree and a current-checkout
// preview. Each carries the Sandboxed shortcut for this model and effort.
async function twoTrustedWorkspaces() {
  const view = await trustedView(async () => routeInventory(),
    [codexAgent({ capabilities: { isolatedWorktree: true, nativeCurrentBranch: true } })]);
  const { f } = view;
  view.choose("codex-trusted-host");
  await f.settle();
  for (const target of ["isolated-worktree", "current-branch"]) {
    const box = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === "trusted-full-host");
    const input = find(box, node => node.getAttribute?.("data-acp-writer-target-choice") === target);
    if (!input.checked) { setPickerCheck(input, true); await f.settle(); }
  }
  const box = find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === "trusted-full-host");
  const readOnly = find(box, node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only");
  if (readOnly?.checked) { setPickerCheck(readOnly, false); await f.settle(); }
  return f;
}
const modeSection = (f, mode) => find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-mode-workspace") === mode);
const previewsOf = f => findAll(cardsIn(f.mount)[0], hasAttr("data-acp-choice-access-workspace"));
const checkedTargets = (f, mode) => findAll(modeSection(f, mode) || { children: [] }, hasAttr("data-acp-writer-target-choice"))
  .filter(input => input.checked).map(input => input.getAttribute("data-acp-writer-target-choice"));
// Each shortcut sits in a preview that already names its own workspace, which
// its own Remove reports.
const previewTargetOf = offer => {
  const remove = offer.parentNode.children.find(hasAttr("data-acp-remove-choice"));
  assert.ok(remove, "each preview holds its own Remove");
  return /current checkout/i.test(remove.getAttribute("aria-label")) ? "current-branch" : "isolated-worktree";
};

test("the Sandboxed shortcut in each trusted preview opens and focuses the unchosen sandbox workspace", async () => {
  const f = await twoTrustedWorkspaces();
  const focused = [];
  f.Element.prototype.focus = function () { focused.push(this); };
  assert.equal(previewsOf(f).length, 2);
  assert.deepEqual(offerModes(f), ["sandboxed"]);
  const offers = offersIn(cardsIn(f.mount)[0]);
  assert.equal(offers.length, 2, "both trusted workspace previews offer Sandboxed");
  const labels = offers.map(offer => find(offer, node => node.tagName === "BUTTON").getAttribute("aria-label"));
  assert.ok(labels.every(label => /^Enable Sandboxed for Codex GPT Fast \/ High choice \d$/.test(label)));
  assert.notEqual(labels[0], labels[1], "each shortcut names its own preview");
  setExpanded(cardsIn(f.mount)[0], false);
  await f.settle();

  const clicked = offersIn(cardsIn(f.mount)[0])[1];
  const clickedTarget = previewTargetOf(clicked);
  find(clicked, node => node.tagName === "BUTTON").fire("click");
  await f.settle();
  const card = cardsIn(f.mount)[0];
  assert.equal(card.getAttribute("data-acp-expanded"), "true", "the shortcut expands the card and its editor");
  assert.ok(modeInput(f, false).checked && modeInput(f, true).checked);
  assert.deepEqual(checkedTargets(f, "trusted-full-host").sort(), ["current-branch", "isolated-worktree"]);
  assert.deepEqual(checkedTargets(f, "sandboxed"), [], "no sandbox workspace is chosen for the owner");
  const sandbox = modeSection(f, "sandboxed");
  assert.ok(find(sandbox, hasAttr("data-acp-workspace-next")), "the sandbox workspace options are highlighted");
  const target = focused.at(-1);
  assert.ok(target?.hasAttribute("data-acp-writer-target-choice"), "focus moves to a sandbox workspace option");
  assert.equal(findAll(sandbox, node => node === target).length, 1);
  assert.equal(target.checked, false);
  assert.equal(target.disabled, false, "the revealed option is one the owner can pick");
  assert.equal(target.getAttribute("data-acp-writer-target-choice"), clickedTarget,
    "the shortcut leads to the workspace its own preview already uses");
  const suggested = findAll(sandbox, hasAttr("data-acp-workspace-suggest"));
  assert.equal(suggested.length, 1, "only the revealed option is emphasized");
  assert.equal(suggested[0], target.parentNode, "the emphasized row is the focused option");
  const suggestCss = find(f.mount, node => node.tagName === "STYLE").textContent;
  assert.ok(/\[data-acp-workspace-option\]\[data-acp-workspace-suggest\]\{outline:0;border-color:[^}]*box-shadow:inset 0 0 0 1px/.test(suggestCss),
    "the emphasized option is marked inside its own border, not by an outline crowding its siblings");
  assert.ok(/\[data-acp-file-edits\]\[data-acp-workspace-next\]\{outline:0;border:2px solid/.test(suggestCss)
    && !/\[data-acp-workspace-next\]\{[^}]*outline-offset/.test(suggestCss),
    "the pending workspace group is marked by its own border, with no outline hugging the neighbouring panel");
  const pending = previewsOf(f).find(preview => preview.hasAttribute("data-acp-choice-incomplete"));
  assert.ok(pending, "the added Sandboxed preview is marked incomplete");
  assert.match(find(pending, hasAttr("data-acp-choice-incomplete-note")).textContent, /^Incomplete: no workspace chosen\./);
  assert.equal(findAll(pending, node => hasAttr("data-acp-checkout-path")(node) || hasAttr("data-acp-checkout-branch")(node)).length, 0,
    "an incomplete preview shows no checkout as if it were ready");
  assert.equal(previewsOf(f).filter(preview => !preview.hasAttribute("data-acp-choice-incomplete")).length, 2);

  // Every trusted preview now leads back to the same pending selection.
  assert.deepEqual(offerModes(f), ["sandboxed:pending"]);
  for (const index of [0, 1, 0]) {
    const offer = offersIn(cardsIn(f.mount)[0])[index];
    const button = find(offer, node => node.tagName === "BUTTON");
    assert.equal(button.textContent, "Choose Sandboxed workspace");
    setExpanded(cardsIn(f.mount)[0], false);
    await f.settle();
    const fresh = offersIn(cardsIn(f.mount)[0])[index];
    const expected = previewTargetOf(fresh);
    find(fresh, node => node.tagName === "BUTTON").fire("click");
    await f.settle();
    assert.equal(cardsIn(f.mount)[0].getAttribute("data-acp-expanded"), "true");
    assert.equal(previewsOf(f).length, 3, "a repeated shortcut adds no second Sandboxed selection");
    assert.deepEqual(checkedTargets(f, "sandboxed"), []);
    assert.deepEqual(checkedTargets(f, "trusted-full-host").sort(), ["current-branch", "isolated-worktree"]);
    assert.ok(findAll(modeSection(f, "sandboxed"), node => node === focused.at(-1)).length === 1);
    assert.equal(focused.at(-1).getAttribute("data-acp-writer-target-choice"), expected,
      "each shortcut leads to its own preview's workspace");
    assert.equal(findAll(modeSection(f, "sandboxed"), hasAttr("data-acp-workspace-suggest")).length, 1,
      "only the revealed option is emphasized");
  }
  const live = find(f.mount, hasAttr("data-acp-layout-live"));
  assert.match(live.textContent, /Sandboxed is already enabled for .* Choose its workspace below\. Nothing is granted until you Send\./);

  // Choosing the workspace completes the preview and retires the shortcut.
  setPickerCheck(find(modeSection(f, "sandboxed"), node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only"), true);
  await f.settle();
  assert.deepEqual(offerModes(f), [null]);
  assert.equal(previewsOf(f).filter(preview => preview.hasAttribute("data-acp-choice-incomplete")).length, 0);
  assert.equal(find(modeSection(f, "sandboxed"), hasAttr("data-acp-workspace-next")), null);
  assert.deepEqual(checkedTargets(f, "trusted-full-host").sort(), ["current-branch", "isolated-worktree"]);
});

test("each workspace preview has a compact Remove that removes exactly its own access and workspace", async () => {
  const f = await twoTrustedWorkspaces();
  await takeOffer(f, 0);
  const previews = previewsOf(f);
  assert.equal(previews.length, 3);
  const removes = previews.map(preview => preview.children.filter(hasAttr("data-acp-remove-choice")));
  assert.ok(removes.every(list => list.length === 1), "each preview holds one Remove of its own");
  const names = removes.map(list => list[0].getAttribute("aria-label"));
  assert.ok(removes.every(list => list[0].textContent === "Remove workspace"));
  assert.equal(new Set(names).size, 3, "each Remove names its own access and workspace");
  assert.ok(names.filter(name => /^Remove workspace · Trusted full host · .+ · Codex GPT Fast \/ High choice \d$/.test(name)).length === 2);
  const sandboxIndex = names.findIndex(name => /^Remove workspace · Sandboxed · Choose a workspace · /.test(name));
  assert.ok(sandboxIndex >= 0);
  const css = find(f.mount, node => node.tagName === "STYLE").textContent;
  assert.ok(css.includes("[data-acp-choice-access-workspace] > [data-acp-remove-choice]{grid-column:2;grid-row:1;justify-self:end;align-self:start;"),
    "Remove sits at the top right of its preview");

  removes[sandboxIndex][0].fire("click");
  await f.settle();
  assert.equal(previewsOf(f).length, 2);
  assert.ok(!modeInput(f, false).checked, "removing the pending preview clears only that Sandboxed selection");
  assert.deepEqual(checkedTargets(f, "trusted-full-host").sort(), ["current-branch", "isolated-worktree"]);
  assert.deepEqual(offerModes(f), ["sandboxed"], "the shortcut is offered again");

  const trustedRemove = previewsOf(f)[1].children.find(hasAttr("data-acp-remove-choice"));
  assert.match(trustedRemove.getAttribute("aria-label"), /^Remove workspace · Trusted full host · /);
  trustedRemove.fire("click");
  await f.settle();
  assert.equal(previewsOf(f).length, 1, "only that trusted workspace is removed");
  assert.equal(checkedTargets(f, "trusted-full-host").length, 1);
});

test("grouping a role by agent draws a labelled box per agent and keeps its selections", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("medium", { roles: ["critic"], access: sandboxReadOnly })]),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  const critic = () => find(f.mount, node => node.getAttribute?.("data-acp-role-member") === "critic");
  const grouping = () => find(f.mount, node => node.getAttribute?.("data-acp-focus") === "role-group-by-agent-critic");
  assert.equal(critic().checked, true);
  assert.ok(grouping(), "the role offers grouping by agent");
  assert.equal(grouping().checked, true, "single-member role defaults to grouped by agent");
  const groups = findAll(f.mount, hasAttr("data-acp-role-agent-group"));
  assert.ok(groups.length >= 1);
  for (const group of groups) {
    const heading = group.children[0];
    assert.equal(heading.tagName, "H4");
    assert.ok(heading.hasAttribute("data-acp-role-agent-heading"));
    assert.ok(heading.id);
    assert.equal(group.getAttribute("aria-labelledby"), heading.id);
    assert.equal(group.children[1].tagName, "OL");
  }
  assert.ok(groups.some(group => findAll(group, node => node === critic()).length === 1), "the member moves into its agent box");
  assert.equal(critic().checked, true, "grouping keeps the role selection");
  const css = find(f.mount, node => node.tagName === "STYLE").textContent;
  assert.match(css, /\[data-acp-role-agent-group\]\{[^}]*border:1px solid [^}]*border-radius:8px/);
  assert.match(css, /\[data-acp-role-agent-group\]>h4\{[^}]*font-weight:700;[^}]*color:var\(--acp-accent\)/);
  setPickerCheck(grouping(), false);
  await f.settle();
  assert.equal(findAll(f.mount, hasAttr("data-acp-role-agent-group")).length, 0, "ungrouped roles keep their plain list");
  assert.equal(critic().checked, true);
});

test("agent boxes share a lone role's width and keep their members and access", async () => {
  const second = { ...accessAgent(), kind: "mcode", label: "MiniMax Code" };
  const f = fixture({ agents: [accessAgent(), second], projectRoot: ROOT, host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply(["codex-acp", "mcode"].map(kind =>
      seat("medium", { kind, roles: ["critic"], access: sandboxReadOnly }))),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  const members = () => findAll(f.mount, node => node.getAttribute?.("data-acp-role-member") === "critic");
  const columns = () => findAll(f.mount, hasAttr("data-acp-role-agent-columns"));
  const picked = () => members().map(node => node.getAttribute("data-acp-focus") + ":" + node.checked).sort();
  const before = picked();
  assert.equal(members().length, 2);
  assert.equal(columns().length, 1, "two agents share one row of boxes");
  assert.equal(columns()[0].children.length, 2);
  assert.ok(columns()[0].children.every(box => box.hasAttribute("data-acp-role-agent-group")));
  const css = find(f.mount, node => node.tagName === "STYLE").textContent;
  assert.match(css, /:only-child \[data-acp-role-agent-columns\]\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,20rem\),1fr\)\)/);
  assert.match(css, /:only-child\[data-acp-role-span=wide\] ol:not\(\[data-acp-role-agent-group\] ol\)\{grid-template-columns:repeat\(2,/,
    "models stack inside agent boxes; ungrouped wide lone lists keep two columns");
  const grouping = () => find(f.mount, node => node.getAttribute?.("data-acp-focus") === "role-group-by-agent-critic");
  setPickerCheck(grouping(), false);
  await f.settle();
  assert.equal(columns().length, 0, "ungrouped members use no agent boxes");
  assert.ok(JSON.stringify(picked()) === JSON.stringify(before), "ungrouping changes no member or access");
});

test("Refresh models sits in the agent header immediately before settings toggle beside readiness badges", async () => {
  let refreshed = [];
  let finishRefresh = null;
  const agy = {
    ...accessAgent(),
    kind: "agy",
    label: "Antigravity CLI",
    ownerConnect: { phase: "ready" },
    modelOptions: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", effortOptions: [{ id: "high", label: "High" }] }],
    nativeWriteTuples: [{ modelId: "gemini-4-neon", effortId: "high", revision: REVISION }],
  };
  const f = fixture({
    agents: [agy],
    projectRoot: ROOT,
    host: accessHost([accessRoute], {
      refreshAgentModels: (kind) => new Promise((resolve) => {
        refreshed.push(kind);
        finishRefresh = () => resolve({ refreshed: true, agents: [agy] });
      }),
    }),
  });
  await f.settle();
  const toggle = () => f.byFocus("agy:settings-toggle");
  toggle().fire("click");
  await f.settle();

  const card = find(f.mount, node => node.getAttribute?.("data-acp-agent-card") === "agy");
  const headerActions = find(card, hasAttr("data-acp-agent-header-actions"));
  const badges = find(headerActions, hasAttr("data-acp-readiness-badges"));
  const refresh = f.byFocus("agy:refresh-models");
  const bodyActions = find(card, hasAttr("data-acp-agent-actions"));
  const authHelp = find(card, node => node.tagName === "SUMMARY" && node.textContent === "Auth help");

  assert.ok(headerActions && badges && refresh && toggle(), "header actions, readiness badges, Refresh models, and Hide settings render");
  assert.ok(authHelp, "Auth help remains intact in the agent body");
  assert.equal(toggle().textContent, "Hide settings");
  assert.ok(headerActions.children.includes(refresh), "Refresh models lives in the agent header actions");
  assert.equal(headerActions.children.indexOf(refresh) + 1, headerActions.children.indexOf(toggle()),
    "Refresh models sits immediately before Hide settings");
  assert.ok(headerActions.children.indexOf(badges) < headerActions.children.indexOf(refresh),
    "Refresh models sits beside readiness badges");
  assert.ok(!bodyActions.children.includes(refresh), "Refresh models no longer occupies the row below Auth help");
  assert.equal(bodyActions.children.length, 0, "empty agent-actions row has no stray buttons");

  const css = find(f.mount, node => node.tagName === "STYLE").textContent;
  assert.match(css, /\[data-acp-agent-header-actions\]\{[^}]*flex-wrap:wrap/);
  assert.match(css, /\[data-acp-agent-header-actions\] \[data-acp-agent-toggle\]\{margin-inline-start:0\}/);
  assert.match(css, /\[data-acp-agent-actions\]:empty\{display:none\}/);
  assert.equal(refresh.getAttribute("aria-label"), "Refresh models for Antigravity CLI",
    "Refresh models accessible name identifies its agent");

  refresh.fire("click");
  await f.settle();
  const loadingRefresh = f.byFocus("agy:refresh-models");
  assert.equal(loadingRefresh.textContent, "Loading models…");
  assert.equal(loadingRefresh.getAttribute("aria-label"), "Loading models for Antigravity CLI",
    "loading Refresh models accessible name identifies its agent");
  finishRefresh();
  await f.settle();
  assert.equal(f.byFocus("agy:refresh-models").getAttribute("aria-label"), "Refresh models for Antigravity CLI");
  assert.equal(refreshed.length, 1, "Refresh models invokes refreshAgentModels once");
  assert.equal(refreshed[0]?.kind, "agy", "Refresh models targets the exact agent kind");
  assert.equal(refreshed[0]?.automatic, false);
});

test("Group by agent defaults checked for fresh and reopened single-member roles and honors explicit opt-out", async () => {
  const agy = {
    ...accessAgent(),
    kind: "agy",
    label: "Antigravity CLI",
    modelOptions: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", effortOptions: [{ id: "high", label: "High" }] }],
    nativeWriteTuples: [{ modelId: "gemini-4-neon", effortId: "high", revision: REVISION }],
  };
  const agySeat = { kind: "agy", modelId: "gemini-4-neon", effortId: "high", roles: ["workhorse"], access: sandboxReadOnly };
  const f = fixture({
    agents: [agy],
    projectRoot: ROOT,
    host: accessHost([accessRoute], {
      loadCouncilDefaults: async () => councilReply([agySeat]),
    }),
  });
  await f.settle();
  await press(f, "load-project-council");

  const roleCard = () => find(f.mount, node => node.getAttribute?.("data-acp-member-role") === "workhorse");
  const roleToggle = () => find(roleCard(), hasAttr("data-acp-role-toggle"));
  const grouping = () => f.byFocus("role-group-by-agent-workhorse");
  const member = () => find(f.mount, node => node.getAttribute?.("data-acp-role-member") === "workhorse");

  // Fresh single-member role defaults checked.
  assert.equal(grouping().checked, true, "fresh single-member Workhorse role defaults to Group by agent checked");
  assert.equal(findAll(roleCard(), hasAttr("data-acp-role-agent-group")).length, 1);
  assert.equal(member().checked, true);

  // Expanding, collapsing, and reopening without opt-out stays checked.
  roleToggle().fire("click");
  await f.settle();
  assert.equal(roleCard().getAttribute("data-acp-expanded"), "true");
  assert.equal(grouping().checked, true);
  roleToggle().fire("click");
  await f.settle();
  roleToggle().fire("click");
  await f.settle();
  assert.equal(grouping().checked, true, "reopened role remains grouped by agent");

  // Disabling and re-enabling (reopening) the role without opt-out stays checked.
  const roleEnable = () => {
    const label = find(f.mount, node => node.getAttribute?.("data-acp-preview-role") === "workhorse");
    return label ? find(label, node => node.tagName === "INPUT") : null;
  };
  assert.ok(roleEnable(), "Workhorse role enable toggle renders");
  setPickerCheck(roleEnable(), false);
  await f.settle();
  setPickerCheck(roleEnable(), true);
  await f.settle();
  assert.equal(grouping().checked, true, "re-enabled role remains grouped by agent");

  // Explicit opt-out ungroups and survives collapse/reopen without dropping selection.
  setPickerCheck(grouping(), false);
  await f.settle();
  assert.equal(grouping().checked, false);
  assert.equal(findAll(roleCard(), hasAttr("data-acp-role-agent-group")).length, 0);
  assert.equal(member().checked, true, "opt-out preserves role member selection");
  roleToggle().fire("click");
  await f.settle();
  roleToggle().fire("click");
  await f.settle();
  assert.equal(grouping().checked, false, "reopened role honors explicit opt-out");
  assert.equal(findAll(roleCard(), hasAttr("data-acp-role-agent-group")).length, 0);

  // Resetting the council restores default-checked grouping for fresh reloaded roles.
  const resetBtn = find(f.mount, node => node.tagName === "BUTTON" && node.textContent === "Reset all");
  assert.ok(resetBtn);
  resetBtn.fire("click");
  await f.settle();
  await press(f, "load-project-council");
  assert.equal(grouping().checked, true, "reloaded role after council reset defaults back to grouped");
});

test("single role with one agent group uses compact half-width layout while multi-agent role stays wide", async () => {
  const agy = {
    ...accessAgent(),
    kind: "agy",
    label: "Antigravity CLI",
    modelOptions: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", effortOptions: [{ id: "high", label: "High" }] }],
    nativeWriteTuples: [{ modelId: "gemini-4-neon", effortId: "high", revision: REVISION }],
  };
  const codex = { ...accessAgent(), kind: "codex-acp", label: "Codex CLI" };
  const agySeat = { kind: "agy", modelId: "gemini-4-neon", effortId: "high", roles: ["workhorse"], access: sandboxReadOnly };
  const codexSeat = { kind: "codex-acp", modelId: "gpt-fast", effortId: "medium", roles: ["workhorse"], access: sandboxReadOnly };

  // 1) Single role + single agent group -> compact (half-width on wide screens, full-width on narrow).
  const single = fixture({
    agents: [agy],
    projectRoot: ROOT,
    host: accessHost([accessRoute], { loadCouncilDefaults: async () => councilReply([agySeat]) }),
  });
  await single.settle();
  await press(single, "load-project-council");
  const singleCard = () => find(single.mount, node => node.getAttribute?.("data-acp-member-role") === "workhorse");
  assert.equal(singleCard().getAttribute("data-acp-role-span"), "compact",
    "collapsed single-agent role already uses compact width to avoid width jump on expand");
  find(singleCard(), hasAttr("data-acp-role-toggle")).fire("click");
  await single.settle();
  assert.equal(singleCard().getAttribute("data-acp-role-span"), "compact",
    "single role with one agent group stays compact instead of spanning full width");
  assert.equal(findAll(singleCard(), hasAttr("data-acp-role-agent-group")).length, 1);
  assert.equal(findAll(singleCard(), hasAttr("data-acp-role-agent-columns")).length, 0);

  // Explicit opt-out with 1 member still stays compact (no empty right column).
  setPickerCheck(single.byFocus("role-group-by-agent-workhorse"), false);
  await single.settle();
  assert.equal(singleCard().getAttribute("data-acp-role-span"), "compact");

  const css = find(single.mount, node => node.tagName === "STYLE").textContent;
  assert.match(css, /\[data-acp-role-detail-list\]>\[data-acp-member-role\]:only-child\[data-acp-role-span=wide\]\{grid-column:1\/-1\}/);
  assert.doesNotMatch(css, /\[data-acp-role-detail-list\]>\[data-acp-member-role\]:only-child\{grid-column:1\/-1\}/,
    "single compact role is no longer forced to grid-column:1/-1");
  assert.match(css, /:only-child\[data-acp-role-span=wide\] ol:not\(\[data-acp-role-agent-group\] ol\)>\[data-acp-model-chip\]\{padding-top:6px\}[^}]*:only-child\[data-acp-role-span=wide\] ol:not\(\[data-acp-role-agent-group\] ol\)>\[data-acp-model-chip\]:nth-child\(2\)\{border-top:0;margin-top:0\}/,
    "two-column nth-child(2) divider reset matches wide ungrouped scope so stacked models in a single agent box keep their divider");
  assert.doesNotMatch(css, /:only-child ol:not\(\[data-acp-role-agent-columns\] ol\)>\[data-acp-model-chip\]:nth-child\(2\)/,
    "legacy :only-child divider reset no longer strips the divider between stacked models in a single-agent group");
  assert.match(css, /@container \(max-width:620px\)\{\[data-codex-acp-turn-picker\] \[data-acp-role-detail-list\]\{grid-template-columns:minmax\(0,1fr\)\}\}/);

  // 2) Single role + multiple agent groups -> wide so agent boxes sit side by side where fit.
  const multi = fixture({
    agents: [agy, codex],
    projectRoot: ROOT,
    host: accessHost([accessRoute], { loadCouncilDefaults: async () => councilReply([agySeat, codexSeat]) }),
  });
  await multi.settle();
  await press(multi, "load-project-council");
  const multiCard = () => find(multi.mount, node => node.getAttribute?.("data-acp-member-role") === "workhorse");
  assert.equal(multiCard().getAttribute("data-acp-role-span"), "wide",
    "collapsed multi-agent lone role keeps wide span to avoid width jump on expand/collapse");
  find(multiCard(), hasAttr("data-acp-role-toggle")).fire("click");
  await multi.settle();
  assert.equal(multiCard().getAttribute("data-acp-role-span"), "wide",
    "single role with multiple agent boxes spans wide to place boxes side by side");
  const cols = findAll(multiCard(), hasAttr("data-acp-role-agent-columns"));
  assert.equal(cols.length, 1);
  assert.equal(cols[0].children.length, 2);
});

test("role roster always shows access and workspace on singleton rows across selected, unselected, grouped, and ungrouped views", async () => {
  const agy = {
    ...accessAgent(),
    kind: "agy",
    label: "Antigravity CLI",
    modelOptions: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", effortOptions: [{ id: "high", label: "High" }] }],
    nativeWriteTuples: [{ modelId: "gemini-4-neon", effortId: "high", revision: REVISION }],
  };
  const codex = { ...accessAgent(), kind: "codex-acp", label: "Codex CLI" };
  const agySeat = { kind: "agy", modelId: "gemini-4-neon", effortId: "high", roles: ["workhorse"], access: sandboxWorktree };
  const codexSeat = { kind: "codex-acp", modelId: "gpt-fast", effortId: "medium", roles: ["workhorse", "critic"], access: hostCheckout };
  const f = fixture({
    agents: [agy, codex],
    projectRoot: ROOT,
    host: accessHost([accessRoute], { loadCouncilDefaults: async () => councilReply([agySeat, codexSeat]) }),
  });
  await f.settle();
  await press(f, "load-project-council");

  const roleCard = (role) => find(f.mount, node => node.getAttribute?.("data-acp-member-role") === role);
  const chipsOf = (role) => findAll(roleCard(role), hasAttr("data-acp-model-chip"));
  const fieldOf = (chip, kind) => find(chip, node => node.getAttribute?.("data-acp-member-field") === kind);

  // Selected singleton rows in Workhorse (grouped by default).
  const workhorseChips = chipsOf("workhorse");
  assert.equal(workhorseChips.length, 2);
  const agyChip = workhorseChips.find(chip => fieldOf(chip, "model")?.textContent === "Gemini 4 Neon");
  const codexChip = workhorseChips.find(chip => fieldOf(chip, "model")?.textContent === "GPT Fast");
  assert.ok(agyChip && codexChip);
  assert.equal(fieldOf(agyChip, "access")?.textContent, "Sandboxed");
  assert.equal(fieldOf(agyChip, "access")?.getAttribute("data-acp-member-field-state"), "sandboxed");
  assert.equal(fieldOf(agyChip, "workspace")?.textContent, "isolated-worktree");
  assert.equal(fieldOf(agyChip, "workspace")?.getAttribute("data-acp-member-field-state"), "set");
  assert.equal(fieldOf(codexChip, "access")?.textContent, "Trusted full host");
  assert.equal(fieldOf(codexChip, "access")?.getAttribute("data-acp-member-field-state"), "trusted");
  assert.equal(fieldOf(codexChip, "workspace")?.textContent, "current-branch");
  assert.equal(fieldOf(codexChip, "workspace")?.getAttribute("data-acp-member-field-state"), "set");
  assert.equal(find(agyChip, hasAttr("data-acp-role-member"))?.getAttribute("aria-label"), "Allow Gemini 4 Neon / High as Workhorse",
    "singleton checkbox aria-label stays unchanged");

  // Unselected singleton row revealed under Edit members in Critic also shows access and workspace.
  const editCritic = find(roleCard("critic"), hasAttr("data-acp-edit-members"));
  assert.ok(editCritic);
  editCritic.fire("click");
  await f.settle();
  const criticChips = chipsOf("critic");
  assert.equal(criticChips.length, 2);
  const unselectedAgy = criticChips.find(chip => fieldOf(chip, "model")?.textContent === "Gemini 4 Neon");
  assert.equal(find(unselectedAgy, hasAttr("data-acp-role-member"))?.checked, false, "unselected member stays unchecked");
  assert.equal(fieldOf(unselectedAgy, "access")?.textContent, "Sandboxed");
  assert.equal(fieldOf(unselectedAgy, "workspace")?.textContent, "isolated-worktree");

  // Ungrouped view preserves access and workspace fields alongside the agent sub-line.
  setPickerCheck(f.byFocus("role-group-by-agent-workhorse"), false);
  await f.settle();
  for (const chip of chipsOf("workhorse")) {
    assert.ok(fieldOf(chip, "access")?.textContent, "ungrouped singleton row keeps access field");
    assert.ok(fieldOf(chip, "workspace")?.textContent, "ungrouped singleton row keeps workspace field");
    assert.ok(find(chip, hasAttr("data-acp-member-agent"))?.textContent, "ungrouped row keeps agent label");
  }

  // The roster row stacks its identity line above its access line, even for a
  // short model name, and keeps its semantic accents and responsive CSS.
  assert.ok(find(agyChip, node => node.getAttribute?.("data-acp-member-line") === "identity"),
    "the model and effort share one identity line");
  assert.ok(find(agyChip, hasAttr("data-acp-member-access")),
    "the access and workspace share a separate line below");
  assert.equal(fieldOf(agyChip, "access")?.parentNode?.getAttribute("data-acp-member-access"), "",
    "access sits on the access line, not the identity line");
  const css = find(f.mount, node => node.tagName === "STYLE").textContent;
  assert.match(css, /\[data-acp-member-name\]\{display:flex;flex-direction:column;align-items:flex-start;[^}]*min-width:0;overflow-wrap:anywhere/);
  assert.match(css, /\[data-acp-member-line\]\{display:inline;min-width:0;overflow-wrap:anywhere/);
  assert.match(css, /\[data-acp-member-access\]\{display:inline-flex;flex-wrap:wrap;[^}]*max-width:100%/);
  assert.match(css, /\[data-acp-member-field=access\]\{color:/);
  assert.match(css, /\[data-acp-member-field=workspace\]\{color:/);
  assert.match(css, /\[data-acp-member-field-state=trusted\],\[data-codex-acp-turn-picker\] \[data-acp-member-field-state=pending\]\{color:var\(--acp-status-warning\)\}/);
});

test("role roster shows pending access and pending workspace states on singleton rows", async () => {
  const f = fixture({
    agents: [accessAgent()],
    projectRoot: ROOT,
    host: accessHost([accessRoute], {
      loadCouncilDefaults: async () => councilReply([seat("medium", { roles: ["critic"] })]),
    }),
  });
  await f.settle();
  await press(f, "load-project-council");
  const criticChips = () => {
    const card = find(f.mount, node => node.getAttribute?.("data-acp-member-role") === "critic");
    return card ? findAll(card, hasAttr("data-acp-model-chip")) : [];
  };
  const fieldOf = (chip, kind) => find(chip, node => node.getAttribute?.("data-acp-member-field") === kind);

  // Pending access on a singleton row (no access mode selected yet).
  assert.equal(criticChips().length, 1);
  assert.equal(fieldOf(criticChips()[0], "access")?.textContent, "No access selected");
  assert.equal(fieldOf(criticChips()[0], "access")?.getAttribute("data-acp-member-field-state"), "pending");
  assert.equal(fieldOf(criticChips()[0], "workspace"), null);

  // Pending workspace on a singleton row (Trusted full host checked, no workspace chosen yet).
  await openAccess(f);
  setPickerCheck(modeInput(f, true), true);
  await f.settle();
  assert.equal(criticChips().length, 1);
  assert.equal(fieldOf(criticChips()[0], "access")?.textContent, "Trusted full host");
  assert.equal(fieldOf(criticChips()[0], "access")?.getAttribute("data-acp-member-field-state"), "trusted");
  assert.equal(fieldOf(criticChips()[0], "workspace")?.textContent, "No workspace selected");
  assert.equal(fieldOf(criticChips()[0], "workspace")?.getAttribute("data-acp-member-field-state"), "pending");
});

// Restart restore of saved edit access. The role draft outlives the 24-hour
// draft cache, so after it lapses only the durable role and access records
// remain. Each test builds those records through the real picker, ages the
// short-lived write consent out, and restarts on the persisted rows.
const sandboxCurrentCheckout = { mode: "sandboxed", target: "current-branch" };
const DAY_MS = 24 * 60 * 60 * 1000;
const roleRestartHost = (extra = {}, access = sandboxCurrentCheckout) => accessHost([accessRoute], {
  agentStates: { "codex-acp": "enabled" },
  projectCouncilPresence: async () => ({ present: true, gitCheckout: true, projectBranch: "topic/example" }),
  loadCouncilDefaults: async () => councilReply([
    seat("medium", { roles: ["architect"], access }),
    seat("high", { roles: ["architect"], access }),
  ]),
  ...extra,
});
const openRoleRestart = (rows, host) => fixture({ agents: [accessAgent()], projectRoot: ROOT, host,
  globals: { localStorage: memoryStorage(rows), sessionStorage: memoryStorage() } });
async function savedRoleEdits({ exactMembers = true, access = sandboxCurrentCheckout } = {}) {
  const storage = memoryStorage();
  const first = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: roleRestartHost({}, access),
    globals: { localStorage: storage, sessionStorage: memoryStorage() } });
  await first.settle();
  await press(first, "load-project-council");
  if (exactMembers) {
    // Choosing each member again records its exact access and workspace.
    find(first.mount, node => node.getAttribute?.("data-acp-edit-members") === "architect").fire("click");
    await first.settle();
    const boxes = () => findAll(first.mount, node => /^Allow .* as Architect/.test(node.getAttribute?.("aria-label") || ""));
    for (const checked of [false, true]) for (const box of boxes()) {
      box.checked = checked; box.fire("change"); await first.settle();
    }
  }
  assert.deepEqual((await sentAccess(first)).targets,
    [["codex-acp", "medium", "current-branch"], ["codex-acp", "high", "current-branch"]], "the edits are sent before the restart");
  await new Promise(resolve => setTimeout(resolve, 50));
  await first.settle();
  return Object.fromEntries(storage.rows);
}
// The 24-hour draft cache has lapsed, but the role record is still current.
function lapseDraftCache(rows, change = () => {}) {
  const next = { ...rows };
  const drafts = JSON.parse(next[KEYS.drafts]);
  for (const entry of Object.values(drafts)) entry.savedAt -= 2 * DAY_MS;
  next[KEYS.drafts] = JSON.stringify(drafts);
  const role = JSON.parse(next[KEYS.role]);
  role.savedAt -= 60 * 1000;
  next[KEYS.role] = JSON.stringify(role);
  const access = JSON.parse(next[KEYS.access]);
  change({ role, access });
  next[KEYS.role] = JSON.stringify(role);
  next[KEYS.access] = JSON.stringify(access);
  return next;
}
const staleNotices = view => view.mount.textContent.match(/was saved as/g) || [];

test("a restart keeps a saved Sandboxed current-checkout edit once the draft cache has lapsed", async () => {
  const rows = await savedRoleEdits();
  const restarted = openRoleRestart(lapseDraftCache(rows), roleRestartHost());
  await restarted.settle();
  assert.equal(staleNotices(restarted).length, 0, "no saved edit assignment is reported as read-only");
  assert.deepEqual(await sentAccess(restarted),
    { targets: [["codex-acp", "medium", "current-branch"], ["codex-acp", "high", "current-branch"]], hosts: [] });
  // The restored edit is the same Sandboxed choice, never a trusted route.
  assert.deepEqual(JSON.parse(await sendGrant(restarted)).agentConfigs.map(config => config.accessMode ?? "sandboxed"),
    ["sandboxed", "sandboxed"]);
});

test("a restart never restores a write the saved record does not name exactly", async () => {
  const exact = await savedRoleEdits();
  const rolesOnly = await savedRoleEdits({ exactMembers: false });
  const cases = [
    // The roles name no access, so the role alone says nothing about editing.
    ["a role with no saved access", rolesOnly, () => {}],
    // The saved checkout target disagrees with the saved edit.
    ["a different saved target", exact, ({ access }) => {
      access.writerTargets = access.writerTargets.map(([key]) => [key, "isolated-worktree"]);
    }],
    // No durable host record supports the edit.
    ["no saved target", exact, ({ access }) => { access.writerTargets = []; }],
    // Another project's record is never applied to this one.
    ["another project's record", exact, ({ access }) => { access.projectRoot = PRIVATE + "/other-project"; }],
    // The choice itself no longer says it is a sandboxed edit.
    ["a choice without a recorded mode", exact, ({ role }) => {
      for (const [, config] of role.configs) for (const choice of [config, ...(config.alternatives || [])]) {
        delete choice.accessMode; delete choice.targetMode;
      }
    }],
    // A trusted choice is never turned into a Sandboxed edit, or the reverse.
    ["a trusted-mode choice", exact, ({ role }) => {
      for (const [, config] of role.configs) for (const choice of [config, ...(config.alternatives || [])]) choice.accessMode = "trusted-full-host";
    }],
  ];
  for (const [label, saved, change] of cases) {
    const restarted = openRoleRestart(lapseDraftCache(saved, change), roleRestartHost());
    await restarted.settle();
    const sent = await attemptSend(restarted);
    assert.ok(!sent || !sent.agentConfigs.some(config => config.targetMode === "current-branch"), label + " grants no edit");
    assert.equal(sent?.trustedHosts?.length ?? 0, 0, label + " grants no trusted host");
  }
});

test("a restart keeps warning when a saved edit assignment cannot be restored", async () => {
  const rows = await savedRoleEdits();
  const restarted = openRoleRestart(lapseDraftCache(rows, ({ access }) => { access.writerTargets = []; }), roleRestartHost());
  await restarted.settle();
  assert.ok(staleNotices(restarted).length > 0 || /read-only this turn|write access/i.test(restarted.mount.textContent),
    "an unrestorable edit stays visible as a warning");
});

test("a restart still restores a saved trusted current-checkout request only for its saved host route", async () => {
  const rows = await savedRoleEdits({ access: hostCheckout });
  const restarted = openRoleRestart(lapseDraftCache(rows), roleRestartHost({}, hostCheckout));
  await restarted.settle();
  assert.equal(staleNotices(restarted).length, 0);
  assert.deepEqual((await sentAccess(restarted)).targets,
    [["codex-acp", "medium", "current-branch"], ["codex-acp", "high", "current-branch"]]);
  assert.deepEqual((await sentAccess(restarted)).hosts.map(host => host[1]), ["codex-trusted-host", "codex-trusted-host"]);
  // The same records with the trusted route removed restore no edit at all.
  const unrouted = lapseDraftCache(rows, ({ access }) => { access.trustedHostChoices = []; });
  const held = openRoleRestart(unrouted, roleRestartHost({}, hostCheckout));
  await held.settle();
  const sent = await attemptSend(held);
  assert.ok(!sent || !sent.agentConfigs.some(config => config.targetMode === "current-branch"), "no edit without its trusted route");
});

const storedRoleAccess = storage => {
  const access = JSON.parse(storage.getItem(KEYS.access)), role = JSON.parse(storage.getItem(KEYS.role));
  const choices = role.configs.flatMap(([, config]) => [config, ...(config.alternatives || [])]);
  return { writerTargets: access.writerTargets,
    members: role.councilPreferences.selectedMembers.architect.map(member => [member.effortId, member.accessMode, member.targetMode]).sort(),
    choices: choices.map(choice => [choice.effortId, choice.accessMode, choice.targetMode]).sort() };
};
const persisted = async view => { await new Promise(resolve => setTimeout(resolve, 50)); await view.settle(); };

const openOn = (storage, host = roleRestartHost()) => fixture({ agents: [accessAgent()], projectRoot: ROOT, host,
  globals: { localStorage: storage, sessionStorage: memoryStorage() } });
const SENT_EDITS = [["codex-acp", "medium", "current-branch"], ["codex-acp", "high", "current-branch"]];

test("a restored Sandboxed edit survives re-persisting and further restarts, and a prior grant is only a comparison", async () => {
  const rows = lapseDraftCache(await savedRoleEdits());
  const before = storedRoleAccess(memoryStorage(rows));
  // The previous grant names a workspace folder; it never becomes a choice's workspace.
  rows[KEYS.grant] = JSON.stringify({ threadId: TASK_ID, tuples: [{ workspace: { path: FOLDER, access: "read-write" }, outputFolder: OUTPUT }] });
  let storage = memoryStorage(rows);
  for (let restart = 1; restart <= 2; restart += 1) {
    const view = openOn(storage);
    await view.settle();
    assert.deepEqual((await sentAccess(view)).targets, SENT_EDITS, "restart " + restart);
    assert.equal(view.mount.textContent.includes("no workspace chosen"), false, "no restored choice is incomplete");
    // Re-open the card so the restored draft is saved again.
    setExpanded(cardsIn(view.mount)[0], true);
    await persisted(view);
    assert.deepEqual(storedRoleAccess(storage), before, "re-persisting leaves the exact saved access and workspace untouched");
    // The 24-hour draft cache lapses again before the next restart.
    storage = memoryStorage(lapseDraftCache(Object.fromEntries(storage.rows)));
  }
});

test("an intentional clear to read-only is kept across restarts and never restored as an edit", async () => {
  const rows = lapseDraftCache(await savedRoleEdits());
  const storage = memoryStorage(rows);
  const view = openOn(storage);
  await view.settle();
  assert.deepEqual((await sentAccess(view)).targets, SENT_EDITS);
  await chooseSandboxReadOnly(view, 0);
  await clearCheck(view, "data-acp-writer-target-choice", "current-branch");
  const cleared = (await sentAccess(view)).targets;
  assert.deepEqual(cleared.map(target => target[2]).sort(), ["current-branch", "read-only"], "one choice is cleared, the other stays an edit");
  await persisted(view);
  const restarted = openOn(memoryStorage(lapseDraftCache(Object.fromEntries(storage.rows))));
  await restarted.settle();
  assert.deepEqual((await sentAccess(restarted)).targets.slice().sort(), cleared.slice().sort(),
    "the cleared choice stays read-only and the other edit is restored");
});

const ALL_ROLES = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];
const rolePolicyReply = (role, optedIn) => councilReply([seat("medium", { roles: [role] })], {
  autoWorkhorseWrites: true,
  turnPolicy: { revision: REVISION, roles: Object.fromEntries(ALL_ROLES.map(name => [name,
    { quorum: 0, width: 2, parallelAgents: 2, ...(name === optedIn ? { autoWrites: true } : {}) }])) },
});

for (const role of ALL_ROLES) test(`auto-writes preselects ${role} seats only when that role opts in`, async () => {
  const other = ALL_ROLES.find(name => name !== role);
  for (const [optedIn, selected] of [[role, 1], [other, 0]]) {
    const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
      loadCouncilDefaults: async () => rolePolicyReply(role, optedIn),
    }) });
    await f.settle();
    await press(f, "load-project-council");
    const readiness = find(f.mount, node => node.getAttribute?.("data-acp-role-readiness") === role);
    assert.match(readiness.textContent, new RegExp(`Write available 1.*Writes selected ${selected}`), `opted in: ${optedIn}`);
  }
});

test("a read-only choice stays selectable and unblocked in every role", async () => {
  const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("medium", { roles: ALL_ROLES })]),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  for (const role of ALL_ROLES) {
    const toggle = find(f.mount, node => node.getAttribute?.("data-acp-role-member") === role);
    assert.ok(toggle, role);
    assert.notEqual(toggle.disabled, true, `${role} accepts a read-only choice`);
    const readiness = find(f.mount, node => node.getAttribute?.("data-acp-role-readiness") === role);
    assert.equal(readiness.getAttribute("data-acp-role-state"), "Ready", role);
    assert.match(readiness.textContent, /Write available \d.*Writes selected 0/, `${role} shows the same write counts`);
  }
});

// Additional reasoning efforts belong to the model and starting effort. Choosing
// an access mode or workspace afterwards must not reset them.
const effortAgent = () => ({ ...accessAgent({ sessionEffort: true }), modelOptions: [
  { id: "gpt-fast", label: "GPT Fast", effortOptions: [{ id: "xhigh", label: "Extra High" },
    { id: "high", label: "High" }, { id: "medium", label: "Medium" }, { id: "low", label: "Low" }] },
  { id: "gpt-standard", label: "GPT Standard",
    effortOptions: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }] },
] });
const effortFields = root => findAll(root, hasAttr("data-acp-effort-allowlist"));
const effortBox = (field, effort) => find(field, node => node.tagName === "INPUT" && node.value === effort);
function assertCheckedEfforts(f, expected, message) {
  const fields = effortFields(cardsIn(f.mount)[0]);
  assert.ok(fields.length >= 1, message + ": the card shows its allowed efforts");
  for (const field of fields) assert.deepEqual(findAll(field, node => node.tagName === "INPUT" && node.checked)
    .map(node => node.value), expected, message);
}
async function setEffort(f, effort, checked) {
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  setPickerCheck(effortBox(effortFields(cardsIn(f.mount)[0])[0], effort), checked);
  await f.settle();
}
async function chooseReadOnlyMode(f, mode) {
  setExpanded(cardsIn(f.mount)[0], true);
  await f.settle();
  setPickerCheck(modeInput(f, mode === "trusted-full-host"), true);
  await f.settle();
  await pickWorkspace(f, mode, "read-only");
}
const effortDto = async f => JSON.parse(await sendGrant(f)).agentConfigs
  .map(config => [config.modelId, config.effortId, config.accessMode ?? "sandboxed",
    config.targetMode ?? "read-only", config.allowedReasoningEfforts ?? null])
  .sort((a, b) => JSON.stringify(a.slice(0, 4)).localeCompare(JSON.stringify(b.slice(0, 4))));

for (const order of [["sandboxed", "trusted-full-host"], ["trusted-full-host", "sandboxed"]]) {
  test(`allowed reasoning efforts survive choosing ${order.join(" then ")} and reach Send`, async () => {
    const f = fixture({ agents: [effortAgent()], projectRoot: ROOT, host: accessHost([accessRoute]),
      globals: { localStorage: memoryStorage(), sessionStorage: memoryStorage() } });
    await f.settle();
    await selectCodexModel(f, "gpt-fast", "xhigh", true);
    await setEffort(f, "high", true);
    await setEffort(f, "medium", true);
    for (const mode of order) {
      await chooseReadOnlyMode(f, mode);
      assertCheckedEfforts(f, ["high", "medium"], `after choosing ${mode}`);
    }
    const granted = efforts => [
      ["gpt-fast", "xhigh", "sandboxed", "read-only", efforts],
      ["gpt-fast", "xhigh", "trusted-full-host", "read-only", efforts],
    ];
    assert.deepEqual(await effortDto(f), granted(["high", "medium"]));

    // A later check or uncheck applies to every choice on the card.
    await setEffort(f, "low", true);
    assertCheckedEfforts(f, ["high", "medium", "low"], "a later addition is shared");
    assert.deepEqual(await effortDto(f), granted(["high", "medium", "low"]));
    await setEffort(f, "medium", false);
    await setEffort(f, "low", false);
    assertCheckedEfforts(f, ["high"], "an explicit uncheck stays unchecked");
    assert.deepEqual(await effortDto(f), granted(["high"]));

    // A workspace added afterwards carries only the efforts still checked.
    setExpanded(cardsIn(f.mount)[0], true);
    await f.settle();
    await pickWorkspace(f, "sandboxed", "isolated-worktree");
    assertCheckedEfforts(f, ["high"], "after adding a workspace");
    assert.deepEqual(await effortDto(f), [
      ["gpt-fast", "xhigh", "sandboxed", "isolated-worktree", ["high"]],
      ...granted(["high"]),
    ]);

    // Another model starts with nothing checked and grants nothing extra.
    await addChoiceCard(f, 2, "gpt-standard", "medium");
    const other = cardsIn(f.mount).at(-1);
    assert.ok(effortFields(other).length >= 1);
    for (const field of effortFields(other)) assert.equal(effortBox(field, "high").checked, false);
    const standard = (await effortDto(f)).filter(row => row[0] === "gpt-standard");
    assert.ok(standard.length >= 1);
    for (const row of standard) assert.equal(row[4], null);
  });
}

// Trusted full host is chosen for one chat. Opening an unrelated chat soon after
// may carry the model and effort, never the trusted mode or its write target.
test("an unrelated chat does not inherit the new-chat trusted full host choice", async () => {
  const f = fixture({ agents: [accessAgent()], projectRoot: ROOT, host: accessHost([accessRoute]),
    globals: { localStorage: memoryStorage(), sessionStorage: memoryStorage() } });
  await f.settle();
  const attach = async taskId => {
    const node = new f.Element("div");
    f.picker.Entry({ jsx: (_, props) => props, taskId, projectRoot: ROOT, submitKey() {} }).ref(node);
    await f.settle();
    await f.settle();
    return { ...f, mount: node, byFocus: token => find(node, child => child.getAttribute?.("data-acp-focus") === token) };
  };
  const home = await attach(null);
  await selectCodexModel(home, "gpt-fast", "high", true);
  await setTrustedTargets(home, ["current-branch"]);
  assert.equal(modeInput(home, true).checked, true);

  const other = await attach("unrelated-chat");
  assert.equal(cardsIn(other.mount).length, 1, "the model and effort carry over");
  setExpanded(cardsIn(other.mount)[0], true);
  await other.settle();
  assert.equal(modeInput(other, true).checked, false, "trusted full host is not carried");
  assert.equal(modeInput(other, false).checked, false, "no other access mode is chosen for the owner");
  assert.deepEqual(findAll(cardsIn(other.mount)[0], hasAttr("data-acp-writer-target-choice"))
    .filter(node => node.checked).map(node => node.getAttribute("data-acp-writer-target-choice")), []);
});

// The picker cannot reach a saved trusted member without a trusted choice, so
// the real hand-over functions run here over a minimal pair of drafts.
function handOver(carried) {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "turn-picker.js"), "utf8");
  const fn = name => {
    const start = source.indexOf(`  function ${name}(`), end = source.indexOf("\n  }\n", start);
    assert.ok(start >= 0 && end > start, name);
    return source.slice(start, end + 4);
  };
  const state = { selected: new Set(), configs: new Map(), autoApproval: {}, trustedHostChoices: new Set() };
  require("node:vm").runInNewContext(["clearEntryAccess", "withholdCarriedTrustedAccess", "adoptNewChatDraft"]
    .map(fn).join("") + "adoptNewChatDraft('thread', state);", {
    state, drafts: new Map([["new", carried]]), NEW_CHAT_DRAFT_KEY: "new", NEW_CHAT_HANDOVER_MS: 60_000,
    hasMainRoles: () => false, persistTaskDrafts() {}, render() {}, resetHomeAfterTransfer: () => new Set(),
    choiceStateKey: (kind, entry) => `${kind}:${entry.modelId}:${entry.effortId}`,
    choiceEntries: draft => [...draft.configs].flatMap(([kind, config]) =>
      [config, ...(config.alternatives ?? [])].map(entry => ({ kind, entry }))),
    choiceAccessMode: (draft, kind, entry) => entry.accessMode,
    carryCouncilTurnSettings: (from, to) => {
      to.councilPreferences = JSON.parse(JSON.stringify(from.councilPreferences));
    },
  });
  return state;
}

const carriedDraft = (accessMode) => {
  const config = { modelId: "model", effortId: "high", accessMode, targetMode: "current-branch" };
  return { config, draft: { selected: new Set(["agent"]), configs: new Map([["agent", config]]),
    armedAt: Date.now(), autoApproval: {}, nodes: new Set(), deepSeekTeamworkChoices: new Set(),
    councilPreferences: { selectedMembers: { workhorse: [{ accessMode: "trusted-full-host" },
      { accessMode: "sandboxed" }] } } } };
};

for (const accessMode of ["trusted-full-host", "sandboxed"]) {
  test(`a hand-over of a ${accessMode} choice drops trusted members and leaves the carried entry intact`, () => {
    const { config, draft } = carriedDraft(accessMode);
    const state = handOver(draft);
    assert.deepEqual(state.councilPreferences.selectedMembers.workhorse.map(member => member.accessMode),
      ["sandboxed"]);
    assert.equal(state.configs.get("agent").accessMode, accessMode === "sandboxed" ? "sandboxed" : null);
    assert.deepEqual([config.accessMode, config.targetMode], [accessMode, "current-branch"]);
  });
}

const roleWriteStates = (f, role) => findAll(find(f.mount, node => node.getAttribute?.("data-acp-role-body") === role),
  hasAttr("data-acp-role-write-state")).map(node => [node.getAttribute("data-acp-role-write-state"), node.textContent]);

test("role chips for one tuple with opposite modes each show their own write state", async () => {
  const f = fixture({ agents: [accessAgent()], host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("medium", { access: hostCheckout })]),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  await openAccess(f);
  setPickerCheck(modeInput(f, false), true);
  await f.settle();
  assert.deepEqual(roleWriteStates(f, "workhorse").map(([state]) => state).sort(), ["not-selected", "selected"]);
});

test("a writable assigned folder counts as selected writes", async () => {
  const f = fixture({ agents: [accessAgent({ readOnly: true, assignedFolderWriter: true })], projectRoot: ROOT, host: accessHost([accessRoute], {
    loadCouncilDefaults: async () => councilReply([seat("medium", { access: sandboxReadOnly })]),
    chooseFolder: async () => ({ canceled: false, path: ROOT + "-assigned", kind: "workspace", valid: true }),
  }) });
  await f.settle();
  await press(f, "load-project-council");
  const counted = () => find(f.mount, node => node.getAttribute?.("data-acp-role-readiness") === "workhorse").textContent;
  assert.match(counted(), /Writes selected 0/);
  await openAccess(f);
  find(cardsIn(f.mount)[0], node => node.getAttribute?.("data-acp-folder-choose") === "workspace").fire("click");
  await f.settle();
  await pickRadio(f, "data-acp-assigned-access", "read-write");
  assert.match(counted(), /Writes selected 1/);
  assert.deepEqual(roleWriteStates(f, "workhorse"), [["selected", "Writes selected"]]);
});

// Slow model and Auto-compact preferences are read over the same host route, so
// one unready host fails both. These cases use synthetic preferences only.
const MIMO_MODEL = "opencode-go/mimo-v2.6-pro";
function mimoAgent() {
  return { ...otherAgent(), kind: "opencode", label: "OpenCode", modelOptions: [
    { id: MIMO_MODEL, label: "MiMo-V2.6-Pro", effortOptions: [{ id: "high", label: "High" }] },
  ] };
}
const SAVED_SLOW = [{ kind: "opencode", modelId: MIMO_MODEL }, { kind: "mcode", modelId: "minimax-fast" }];
const SAVED_AUTO = [{ kind: "opencode", modelId: MIMO_MODEL, enabled: false },
  { kind: "mcode", modelId: "minimax-fast", enabled: true }];

function eventDocument() {
  const { document } = createDom(), listeners = new Map();
  document.addEventListener = (name, handler) => listeners.set(name, [...(listeners.get(name) ?? []), handler]);
  document.dispatchEvent = event => { for (const handler of listeners.get(event.type) ?? []) handler(event); };
  return document;
}
async function openMimoCard(f) {
  const toggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "opencode");
  assert.ok(toggle, "OpenCode checkbox renders");
  toggle.checked = true;
  toggle.fire("change");
  await f.settle();
  for (const [token, value] of [["opencode:model", MIMO_MODEL], ["opencode:effort", "high"]]) {
    const control = f.byFocus(token);
    if (!control) continue;
    control.value = value;
    control.fire("change");
    await f.settle();
  }
  return () => cardsIn(f.mount)[0];
}
const slowError = card => find(card, hasAttr("data-acp-slow-error"));
const autoError = card => find(card, hasAttr("data-acp-auto-compact-error"));
function assertSavedPreferences(card) {
  // Compare text, not nodes: a failed node comparison would print the whole DOM.
  assert.equal(slowError(card)?.textContent ?? "", "", "no slow-model error");
  assert.equal(autoError(card)?.textContent ?? "", "", "no auto-compact error");
  assert.equal(slowCheckbox(card).checked, true, "the saved slow-model choice is shown");
  assert.equal(slowCheckbox(card).disabled, false);
  assert.equal(autoCheckbox(card).checked, false, "the saved auto-compact opt-out is shown");
  assert.equal(autoCheckbox(card).disabled, false);
}
// Fires the picker's bounded preference timeouts on demand. Other timers never run.
function manualTimeouts() {
  const timers = new Map();
  let next = 0;
  return {
    setTimeout(fn, delay) { timers.set(++next, { fn, delay }); return next; },
    clearTimeout(id) { timers.delete(id); },
    expirePreferenceReads() {
      for (const [id, timer] of [...timers]) if (timer.delay === 10000) { timers.delete(id); timer.fn(); }
    },
  };
}
// A preference host whose reads can be held, failed or answered.
function preferenceHost() {
  const state = { mode: "ready", reads: { slow: 0, auto: 0 } };
  const reply = (name, value) => {
    state.reads[name] += 1;
    if (state.mode === "hung") return new Promise(() => {});
    return Promise.resolve(state.mode === "failed" ? { error: "synthetic failure" } : value);
  };
  return { state, host: {
    readModelWaitPreferences: () => reply("slow", { models: SAVED_SLOW.map(item => ({ ...item })) }),
    readAutoCompactPreferences: () => reply("auto", { version: 2, decisions: SAVED_AUTO.map(item => ({ ...item })) }),
  } };
}

test("turning ACP on app-wide with an open chat loads both model preferences", async () => {
  const document = eventDocument(), requested = [];
  const answers = {
    [ROUTES.setAcpStartupEnabled]: { enabled: true, defaultEnabled: true, revision: 1, chats: {} },
    [ROUTES.eligibleAgents]: { agents: [mimoAgent()], eligibleAgents: [mimoAgent()] },
    [ROUTES.readModelWaitPreferences]: { models: SAVED_SLOW },
    [ROUTES.readAutoCompactPreferences]: { version: 2, decisions: SAVED_AUTO },
  };
  const realBridge = { document, setTimeout: () => 1, clearTimeout() {},
    Event: class { constructor(type) { this.type = type; } },
    post: async route => {
      requested.push(route);
      return answers[route] ? { ok: true, json: structuredClone(answers[route]) } : { ok: false, error: "unused fixture route" };
    } };
  vm.runInNewContext(rendererBridgeSource({ requestAsset: "fake.js", requestExportName: "post" })
    .replace('import("./fake.js")', "Promise.resolve({post:post})"), realBridge);
  const api = realBridge.__codexLinuxAcpTaskUiBridge;
  const f = fixture({ globals: { document, __codexLinuxAcpTaskUiBridge: api } });
  await f.settle();
  assert.equal(requested.includes(ROUTES.readModelWaitPreferences), false, "nothing is read while ACP is off");

  assert.equal((await api.setAcpEnabled({ enabled: true })).enabled, true);
  for (let i = 0; i < 5; i += 1) await f.settle();
  assertSavedPreferences((await openMimoCard(f))());
  assert.equal(requested.filter(route => route === ROUTES.setModelWaitPreference ||
    route === ROUTES.setAutoCompactPreference).length, 0, "recovery never writes a preference");
});

for (const readFailsFirst of [true, false]) {
  const order = readFailsFirst ? "read first" : "save first";
  test(`auto-compact save failure survives a concurrent read failure (${order})`, async () => {
    const document = eventDocument();
    document.defaultView = eventDocument();
    const { host } = preferenceHost();
    let rejectSave;
    host.setAutoCompactPreference = () => new Promise((_, reject) => { rejectSave = reject; });
    const f = fixture({ agents: [mimoAgent()], globals: { document }, host });
    await f.settle();
    const currentCard = await openMimoCard(f);

    let reads = 0;
    let rejectRead;
    f.bridge.readAutoCompactPreferences = () => {
      reads += 1;
      if (reads > 1) return Promise.resolve({ decisions: [] });
      return new Promise((_, reject) => { rejectRead = reject; });
    };
    document.defaultView.dispatchEvent({ type: "focus" });
    await f.settle();
    assert.equal(reads, 1);
    const input = autoCheckbox(currentCard());
    assert.ok(input && !input.disabled);
    input.checked = true;
    input.fire("change");
    await f.settle();
    assert.equal(typeof rejectRead, "function");
    assert.equal(typeof rejectSave, "function");

    const failRead = () => rejectRead(new Error("Preference read failed"));
    const failSave = () => rejectSave(new Error("Auto-compact save rejected"));
    const [firstFailure, secondFailure] = readFailsFirst ? [failRead, failSave] : [failSave, failRead];
    firstFailure();
    await f.settle();
    if (readFailsFirst) {
      assert.ok(!autoError(currentCard()), "the stale read cannot show its error while the save is pending");
      document.defaultView.dispatchEvent({ type: "focus" });
      await f.settle();
      assert.equal(reads, 1, "the stale read cannot clear the save's pending state");
    }
    secondFailure();
    await f.settle();
    assert.match(autoError(currentCard())?.textContent ?? "", /Auto-compact save rejected/);

    f.bridge.agentInventoryObservedAtMs = Date.now() + 1000;
    document.dispatchEvent({ type: "codex-acp-inventory-change" });
    await f.settle();
    assert.equal(reads, 1, "inventory does not refresh a failed save");
    assert.match(autoError(currentCard())?.textContent ?? "", /Auto-compact save rejected/);

    document.defaultView.dispatchEvent({ type: "focus" });
    await f.settle();
    assert.equal(reads, 1, "focus does not refresh a failed save");
    assert.match(autoError(currentCard())?.textContent ?? "", /Auto-compact save rejected/);
  });
}

test("preference reads that time out during a cold host start recover once the host answers", async () => {
  const document = eventDocument(), timers = manualTimeouts(), { state, host } = preferenceHost();
  state.mode = "hung";
  const f = fixture({ agents: [mimoAgent()], host, globals: { document,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout } });
  await f.settle();
  const card = await openMimoCard(f);
  timers.expirePreferenceReads();
  await f.settle();
  assert.match(slowError(card()).textContent, /Slow-model preferences are unavailable/);
  assert.match(autoError(card()).textContent, /Auto-compact preferences are unavailable/);

  state.mode = "ready";
  document.dispatchEvent({ type: "codex-acp-inventory-change" });
  await f.settle();
  assert.ok(slowError(card()), "an event without a newer host answer does not reread");
  f.bridge.agentInventoryObservedAtMs = Date.now() + 1000;
  document.dispatchEvent({ type: "codex-acp-inventory-change" });
  await f.settle();
  assertSavedPreferences(card());
});

test("inventory received during a pending preference read triggers recovery on timeout", async () => {
  const document = eventDocument(), timers = manualTimeouts();
  const { state, host } = preferenceHost();
  state.mode = "hung";
  host.agentInventoryObservedAtMs = Date.now() - 1000;
  const f = fixture({ agents: [mimoAgent()], host,
    globals: { document, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout } });
  await f.settle();
  const card = await openMimoCard(f);
  assert.deepEqual(state.reads, { slow: 1, auto: 1 });

  state.mode = "ready";
  f.bridge.agentInventoryObservedAtMs = Date.now();
  document.dispatchEvent({ type: "codex-acp-inventory-change" });
  await f.settle();
  assert.deepEqual(state.reads, { slow: 1, auto: 1 }, "the pending reads are allowed to settle");

  timers.expirePreferenceReads();
  await f.settle();
  assert.deepEqual(state.reads, { slow: 2, auto: 2 });
  assertSavedPreferences(card());
});

test("a persistent preference failure rereads once and keeps Retry", async () => {
  const document = eventDocument(), { state, host } = preferenceHost();
  state.mode = "failed";
  const f = fixture({ agents: [mimoAgent()], host, globals: { document } });
  await f.settle();
  const card = await openMimoCard(f);
  assert.deepEqual(state.reads, { slow: 1, auto: 1 });
  for (let i = 1; i <= 4; i += 1) {
    f.bridge.agentInventoryObservedAtMs = Date.now() + i * 1000;
    document.dispatchEvent({ type: "codex-acp-inventory-change" });
    await f.settle();
  }
  assert.deepEqual(state.reads, { slow: 2, auto: 2 }, "each failed read gets one automatic reread");
  state.mode = "ready";
  for (const error of [slowError, autoError])
    find(error(card()), node => node.tagName === "BUTTON").click();
  await f.settle();
  assertSavedPreferences(card());
});

test("a failed preference save stays visible when newer inventory arrives", async () => {
  const document = eventDocument(), { state, host } = preferenceHost();
  const f = fixture({ agents: [mimoAgent()], globals: { document }, host: { ...host,
    setModelWaitPreference: async () => ({ error: "synthetic save failure" }),
    setAutoCompactPreference: async () => ({ error: "synthetic save failure" }) } });
  await f.settle();
  const card = await openMimoCard(f);
  for (const checkbox of [slowCheckbox, autoCheckbox]) {
    const input = checkbox(card());
    input.checked = !input.checked;
    input.fire("change");
    await f.settle();
  }
  const reads = { ...state.reads };
  f.bridge.agentInventoryObservedAtMs = Date.now() + 1000;
  document.dispatchEvent({ type: "codex-acp-inventory-change" });
  await f.settle();
  assert.match(slowError(card()).textContent, /Could not save the slow-model preference/);
  assert.match(autoError(card()).textContent, /synthetic save failure/);
  assert.deepEqual(state.reads, reads);
});

// Saved current-checkout and isolated choices for one model and effort, for
// several agents at once. Earlier builds cut each saved access list at 64.
const PAIR_KINDS = ["codex-acp", "deepseek", "claude-code", "mcode"];
const PAIR_TARGETS = ["current-branch", "isolated-worktree"];
const pairKey = (kind, index) => JSON.stringify([kind, "gpt-fast", "high", ...(index ? ["c" + index] : [])]);
const pairAgents = (capabilities = {}) => PAIR_KINDS.map(kind =>
  ({ ...accessAgent(capabilities[kind]), kind, label: kind }));
const pairRoutes = (kinds = PAIR_KINDS) => kinds.map(kind =>
  ({ ...accessRoute, agentKind: kind, routeId: kind === "deepseek" ? "deepseek-trusted-host" : kind + "-trusted-host" }));
const leftovers = (count, value) => Array.from({ length: count }, (_, index) =>
  [JSON.stringify(["retired-agent", "model-" + index, "high"]), value]);
function pairStorage({ cut = true, targets = PAIR_TARGETS, kept = ["claude-code", "mcode"], drafts = true, roles = null,
  consent = true } = {}) {
  const choice = (target, index) => ({ providerId: "", modelId: "gpt-fast", effortId: "high",
    accessMode: "trusted-full-host", targetMode: target, catalogRevision: REVISION, runtimeRevision: REVISION,
    ...(index ? { choiceId: "c" + index } : {}) });
  const list = (value, leftover) => [...leftovers(cut ? 64 - kept.length : 0, leftover),
    ...kept.map(kind => [pairKey(kind, 0), value(kind)])];
  const preferences = roles && { version: 1, revision: councilReply([]).turnPolicy.revision, rankWorkhorses: false,
    newPlanningTask: false, parallelAgents: Object.fromEntries(Object.keys(councilReply([]).turnPolicy.roles)
      .map(role => [role, role === "workhorse" ? 1 : 0])),
    selectedMembers: Object.fromEntries(Object.keys(councilReply([]).turnPolicy.roles)
      .map(role => [role, role === "workhorse" ? roles : []])) };
  const draft = { savedAt: Date.now(), selected: PAIR_KINDS, projectRoot: ROOT,
    configs: PAIR_KINDS.map(kind => [kind, { ...choice(targets[0], 0), alternatives: [choice(targets[1], 1)] }]),
    writePreferences: consent ? PAIR_KINDS.flatMap(kind => [[pairKey(kind, 0), true], [pairKey(kind, 1), true]]) : [],
    ...(preferences ? { turnPolicy: councilReply([]).turnPolicy, councilPreferences: preferences, projectRoleSeats: [],
      councilSelectionScope: "task" } : {}) };
  return memoryStorage({
    [KEYS.access]: JSON.stringify({ version: 1, projectRoot: ROOT, withheldFolders: [], withheldOutputs: [],
      writerTargets: list(() => targets[0], "read-only"),
      trustedHostChoices: list(kind => kind + "-trusted-host", "retired-route"), assignedFolders: [], outputFolders: [] }),
    ...(drafts ? { [KEYS.drafts]: JSON.stringify({ [TASK_ID]: draft }) } : {}),
    ...(preferences ? { [KEYS.role]: JSON.stringify({ ...draft, writePreferences: [] }) } : {}),
  });
}
const openPairs = (localStorage, { agents = pairAgents(), routes = pairRoutes(), projectRoot = ROOT, host = {}, globals = {} } = {}) =>
  fixture({ agents, projectRoot, globals: { ...globals, localStorage, sessionStorage: memoryStorage() },
    host: accessHost(routes, host) });
const sentPairs = async f => JSON.parse(await sendGrant(f)).agentConfigs
  .map(config => [config.kind, config.accessMode, config.targetMode]);
const allPairs = PAIR_KINDS.flatMap(kind => PAIR_TARGETS.map(target => [kind, "trusted-full-host", target]));
const pairSummaries = f => cardsIn(f.mount).flatMap(card =>
  findAll(card, hasAttr("data-acp-choice-summary-workspace")).map(node => node.textContent));
async function assertHeld(f, message) {
  let prepared = 0;
  f.bridge.prepareGrant = async () => { prepared += 1; throw new Error("stop after capture"); };
  await f.picker.wrap(async () => {}, TASK_ID)().catch(() => {});
  assert.equal(prepared, 0, message);
}

test("access lists cut by an earlier build keep each agent's exact current and isolated choices", async () => {
  const storage = pairStorage();
  const f = openPairs(storage);
  await f.settle();
  assert.equal(duplicateWarnings(f).length, 0);
  assert.deepEqual(pairSummaries(f), PAIR_KINDS.flatMap(() =>
    ["Request edits in the current checkout", "Request edits in an isolated worktree"]));
  assert.deepEqual(await sentPairs(f), allPairs);

  // Saving again keeps every choice, however many leftovers the draft carries.
  await new Promise(resolve => setTimeout(resolve, 50));
  await f.settle();
  const saved = JSON.parse(storage.rows.get(KEYS.access));
  for (const list of [saved.writerTargets, saved.trustedHostChoices]) {
    assert.ok(list.length > 64);
    for (const kind of PAIR_KINDS) for (const index of [0, 1])
      assert.ok(list.some(pair => pair[0] === pairKey(kind, index)), pairKey(kind, index));
  }
  const again = openPairs(memoryStorage(Object.fromEntries(storage.rows)));
  await again.settle();
  assert.deepEqual(await sentPairs(again), allPairs);
});

test("saved access that no cut explains is held, never narrowed, moved or restored", async () => {
  const f = openPairs(pairStorage({ cut: false }));
  await f.settle();
  assert.equal(duplicateWarnings(f).length, 0, "two held choices are not a duplicate");
  const summaries = pairSummaries(f);
  assert.equal(summaries.filter(text => text === "Choose a workspace").length, 6);
  assert.equal(summaries.some(text => /isolated worktree/.test(text)), false, "no workspace is inferred");
  await assertHeld(f, "Send waits for the missing workspace choices");
});

test("a trusted choice without its route never borrows a sibling's route", async () => {
  const storage = pairStorage({ cut: false });
  const access = JSON.parse(storage.rows.get(KEYS.access));
  access.writerTargets = PAIR_KINDS.flatMap(kind => PAIR_TARGETS.map((target, index) => [pairKey(kind, index), target]));
  access.trustedHostChoices = PAIR_KINDS.map(kind => [pairKey(kind, 0), kind + "-trusted-host"]);
  storage.rows.set(KEYS.access, JSON.stringify(access));
  const f = openPairs(storage);
  await f.settle();
  await assertHeld(f, "each trusted choice needs its own route");
});

test("a partial catalog keeps saved pairs and fresh capabilities make them sendable again", async () => {
  const unready = { nativeCurrentBranch: false, isolatedWorktree: false }, document = eventDocument();
  const f = openPairs(pairStorage(), { globals: { document }, routes: pairRoutes(["codex-acp", "deepseek"]),
    agents: pairAgents({ "claude-code": unready, mcode: unready }) });
  await f.settle();
  assert.equal(duplicateWarnings(f).length, 0);
  assert.deepEqual(pairSummaries(f).slice(0, 4), ["Request edits in the current checkout",
    "Request edits in an isolated worktree", "Request edits in the current checkout", "Request edits in an isolated worktree"]);
  assert.equal(pairSummaries(f).slice(4).every(text => /unavailable/.test(text)), true);
  await assertHeld(f, "unavailable targets are not replaced");

  const fresh = "b".repeat(64);
  f.bridge.agents = pairAgents().map(agent => ({ ...agent, catalogRevision: fresh, runtimeRevision: fresh }));
  f.bridge.trustedHostRoutes = accessHost(pairRoutes()).trustedHostRoutes;
  f.bridge.agentInventoryObservedAtMs = Date.now() + 1000;
  f.bridge.trustedHostRoutesRevision = 1;
  document.dispatchEvent({ type: "codex-acp-inventory-change" });
  await f.settle(); await f.settle();
  assert.deepEqual(await sentPairs(f), allPairs);
});

test("identical saved choices are still a real duplicate for every agent", async () => {
  for (const target of PAIR_TARGETS) {
    const f = openPairs(pairStorage({ targets: [target, target] }));
    await f.settle();
    assert.equal(duplicateWarnings(f).length, PAIR_KINDS.length, target);
    await assertHeld(f, "Send refuses identical choices");
  }
});

test("durable roles restore both saved targets and refuse an unconfirmed one", async () => {
  const member = (kind, targetMode) => ({ kind, modelId: "gpt-fast", effortId: "high",
    accessMode: "trusted-full-host", targetMode });
  const both = openPairs(pairStorage({ consent: false,
    roles: PAIR_KINDS.flatMap(kind => PAIR_TARGETS.map(target => member(kind, target))) }));
  await both.settle();
  assert.deepEqual(await sentPairs(both), allPairs);
  const one = openPairs(pairStorage({ consent: false, roles: PAIR_KINDS.map(kind => member(kind, "current-branch")) }));
  await one.settle();
  assert.deepEqual(pairSummaries(one), PAIR_KINDS.flatMap(() =>
    ["Request edits in the current checkout", "Choose a workspace"]));
  await assertHeld(one, "a target no saved role confirms stays held");
});

test("council notices name only settled, distinct access choices and end at a word", async () => {
  const member = { kind: "codex-acp", modelId: "gpt-fast", effortId: "high", accessMode: "sandboxed", targetMode: "read-only" };
  const host = { agentStates: Object.fromEntries(PAIR_KINDS.map(kind => [kind, "enabled"])),
    projectCouncilPresence: async () => ({ present: true, gitCheckout: true }) };
  const notices = async storage => {
    const f = openPairs(storage, { host });
    await f.settle();
    return new Set(findAll(f.mount, node => /was saved as/.test(node.textContent || "") &&
      !(node.children || []).some(child => /was saved as/.test(child.textContent || ""))).map(node => node.textContent));
  };
  const ready = [...await notices(pairStorage({ roles: [member] }))].join("\n");
  assert.match(ready, /Available: Trusted full host · Request edits in the current checkout or Trusted full host · Request edits in an isolated worktree\. Select an exact choice in Council roles to include this assignment on Send\./);
  const held = [...await notices(pairStorage({ cut: false, roles: [member] }))].join("\n");
  assert.match(held, /No matching choice has its access and workspace set\./);
  assert.doesNotMatch(held, /Available:/);
});

test("a draft saved for another project leaves no access on its choices", async () => {
  const storage = pairStorage();
  // Loading the picker rewrites the records without paths, as a restart sees them.
  openPairs(storage);
  const f = openPairs(memoryStorage(Object.fromEntries(storage.rows)), { projectRoot: "/srv/other-fixture/project" });
  await f.settle();
  assert.equal(duplicateWarnings(f).length, 0);
  assert.deepEqual(pairSummaries(f), PAIR_KINDS.map(() => "Choose an access mode and workspace"));
  await assertHeld(f, "another project's access is not reused");
});

"use strict";

// Turn-picker Fast mode forwarding regressions: primary and alternate prepared
// council grant payloads forward fastMode only for Codex models that support
// it, and strip unsupported or non-Codex fastMode opt-ins.
const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { acpTurnPickerFactory } = require("./turn-picker.js");

const REVISION = "a".repeat(64);
const TASK_ID = "fast-mode-picker-task";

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
    focus() {}
    getBoundingClientRect() { return { top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }; }
    scrollIntoView() {}
    fire(name) {
      const handler = this.listeners.get(name);
      if (handler) handler({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {} });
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

function makeAgent(overrides = {}) {
  return {
    kind: "codex-acp",
    label: "Codex",
    capabilities: { sessionEffort: true },
    eligible: true,
    status: "ready",
    catalogRevision: REVISION,
    runtimeRevision: REVISION,
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() },
    modelOptions: [
      {
        id: "gpt-fast",
        label: "GPT Fast",
        supportsFastMode: true,
        fastModeOptions: [{ id: "off", label: "Off" }, { id: "on", label: "On" }],
        effortOptions: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" } , { id: "max", label: "Fable Max" }, { id: "ultra", label: "Astra Ultra" }],
      },
      {
        id: "gpt-fast-options-only",
        label: "GPT Fast Options",
        fastModeOptions: [{ id: "off", label: "Off" }, { id: "on", label: "On" }],
        effortOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }],
      },
      {
        id: "gpt-standard",
        label: "GPT Standard",
        supportsFastMode: false,
        effortOptions: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }],
      },
    ],
    ...overrides,
  };
}

function pickerFixture({ agents = [makeAgent()], localStorage = fakeStorage(), taskId = TASK_ID } = {}) {
  const ui = createDom();
  const prepared = [];
  const bridge = {
    acpEnabled: true,
    acpStartupPending: false,
    acpEnabledForChat: () => true,
    agentInventoryReady: true,
    agentInventoryObservedAtMs: Date.now(),
    agents,
    eligibleAgents: agents.map(agent => ({ kind: agent.kind, label: agent.label })),
    async refreshEligibleAgents() {},
    async readModelWaitPreferences() { return { models: [] }; },
    async readAutoCompactPreferences() { return { version: 2, decisions: [] }; },
    async readPlanAutoApproval() { return { enabled: false, version: 1, generation: 1 }; },
    async prepareGrant(params) {
      prepared.push(structuredClone(params));
      return { prepared: true, intentId: `intent-${prepared.length}` };
    },
    async grantCommit({ threadId, turnId }) { return { committed: true, threadId, turnId }; },
    async abortGrant() {},
  };
  const context = {
    document: ui.document,
    __codexLinuxAcpTaskUiBridge: bridge,
    localStorage,
    setTimeout,
    clearTimeout,
    queueMicrotask: fn => queueMicrotask(fn),
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    crypto: webcrypto,
  };
  context.globalThis = context;
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const mount = new ui.Element("div");
  picker.Entry({ jsx: (_, props) => props, taskId, projectRoot: "/proj", submitKey() {} }).ref(mount);
  return {
    picker,
    mount,
    prepared,
    localStorage,
    async settle() {
      for (let tick = 0; tick < 30; tick += 1) await Promise.resolve();
    },
    async submit() {
      await picker.wrap(async () => ({ threadId: taskId, turnId: "turn-1" }), taskId)();
    },
    byFocus(token) {
      return find(mount, node => node.getAttribute?.("data-acp-focus") === token);
    },
  };
}

// A new or changed model starts with no access. Check Sandboxed and its
// read-only workspace on each card that still lacks them.
async function checkSandboxedReadOnly(f) {
  const cards = () => findAll(f.mount, node => node.getAttribute?.("data-acp-choice-card") != null);
  const check = async input => {
    assert.ok(input, "the access checkbox renders");
    if (input.checked) return;
    assert.ok(!input.disabled);
    input.checked = true;
    input.fire("change");
    await f.settle();
  };
  assert.ok(cards().length, "a model choice card renders");
  for (let index = 0; index < cards().length; index += 1) {
    await check(find(cards()[index], node => node.getAttribute?.("data-acp-trusted-host-choice") === "read-only"));
    const sandbox = find(cards()[index], node => node.getAttribute?.("data-acp-mode-workspace") === "sandboxed");
    assert.ok(sandbox, "the sandboxed workspace choices render");
    await check(find(sandbox, node => node.getAttribute?.("data-acp-writer-target-choice") === "read-only"));
  }
}

test("prepared council grant forwards fastMode for supported Codex primary and alternate choices", async () => {
  const f = pickerFixture();
  await f.settle();

  const agentToggle = find(f.mount, node => node.tagName === "INPUT" && node.value === "codex-acp");
  assert.ok(agentToggle, "Codex agent checkbox renders");
  agentToggle.checked = true;
  agentToggle.fire("change");
  await f.settle();

  const primaryModel = f.byFocus("codex-acp:model");
  primaryModel.value = "gpt-fast";
  primaryModel.fire("change");
  const primaryEffort = f.byFocus("codex-acp:effort");
  primaryEffort.value = "medium";
  primaryEffort.fire("change");
  await f.settle();

  const addChoice = f.byFocus("codex-acp:add-choice");
  assert.ok(addChoice, "Add choice button renders");
  addChoice.click();
  await f.settle();

  const altModel = f.byFocus("codex-acp:choice:0:model");
  altModel.value = "gpt-fast-options-only";
  altModel.fire("change");
  const altEffort = f.byFocus("codex-acp:choice:0:effort");
  altEffort.value = "low";
  altEffort.fire("change");
  await f.settle();
  await checkSandboxedReadOnly(f);

  // Primary off + alternate on -> only alternate carries fastMode: true.
  const primaryFast = f.byFocus("codex-acp:fast-mode");
  const altFast = f.byFocus("codex-acp:choice:0:fast-mode");
  assert.ok(primaryFast, "primary Fast mode checkbox renders");
  assert.ok(altFast, "alternate Fast mode checkbox renders");
  for (const checkbox of [primaryFast, altFast]) {
    const row = checkbox.parentElement;
    assert.equal(row.tagName.toLowerCase(), "label");
    assert.equal(row.getAttribute("data-acp-fast-selected"), "false");
    assert.match(row.textContent, /Fast mode.*higher usage.*Off/u);
  }
  assert.equal(primaryFast.checked, false);
  assert.equal(altFast.checked, false);
  altFast.checked = true;
  altFast.fire("change");
  await f.settle();

  await f.submit();
  assert.equal(f.prepared.length, 1);
  assert.deepEqual(f.prepared[0].agentConfigs.map(cfg => ({
    kind: cfg.kind, modelId: cfg.modelId, effortId: cfg.effortId, fastMode: cfg.fastMode,
  })), [
    { kind: "codex-acp", modelId: "gpt-fast", effortId: "medium", fastMode: undefined },
    { kind: "codex-acp", modelId: "gpt-fast-options-only", effortId: "low", fastMode: true },
  ]);

  // Toggle primary on as well -> both primary and alternate carry fastMode: true.
  const primaryFastAfter = f.byFocus("codex-acp:fast-mode");
  primaryFastAfter.checked = true;
  primaryFastAfter.fire("change");
  await f.settle();

  await f.submit();
  assert.equal(f.prepared.length, 2);
  assert.deepEqual(f.prepared[1].agentConfigs.map(cfg => ({
    kind: cfg.kind, modelId: cfg.modelId, effortId: cfg.effortId, fastMode: cfg.fastMode,
  })), [
    { kind: "codex-acp", modelId: "gpt-fast", effortId: "medium", fastMode: true },
    { kind: "codex-acp", modelId: "gpt-fast-options-only", effortId: "low", fastMode: true },
  ]);
  const presets = JSON.parse(f.localStorage.getItem("codex-linux-acp-council-presets-v1"));
  assert.equal(presets.previous.configs[0][1].fastMode, true);
  assert.equal(presets.previous.configs[0][1].alternatives[0].fastMode, true);
});

test("prepared council grant drops stale fastMode for unsupported Codex models and non-Codex agents", async () => {
  const nonCodex = makeAgent({
    kind: "mcode",
    label: "MiniMax Code",
    modelOptions: [{
      id: "minimax-fast-flagged",
      label: "MiniMax",
      supportsFastMode: true,
      fastModeOptions: [{ id: "off", label: "Off" }, { id: "on", label: "On" }],
      effortOptions: [{ id: "high", label: "High" }],
    }],
  });
  const storage = fakeStorage({
    "codex-linux-acp-turn-picker-drafts-v1": JSON.stringify({
      [TASK_ID]: {
        savedAt: Date.now(),
        selected: ["codex-acp", "mcode"],
        configs: [
          ["codex-acp", {
            providerId: "",
            modelId: "gpt-standard",
            effortId: "medium",
            accessMode: "sandboxed",
            fastMode: true,
            catalogRevision: REVISION,
            runtimeRevision: REVISION,
            alternatives: [{
              providerId: "",
              modelId: "gpt-standard",
              effortId: "high",
              accessMode: "sandboxed",
              fastMode: true,
              catalogRevision: REVISION,
              runtimeRevision: REVISION,
            }],
          }],
          ["mcode", {
            providerId: "",
            modelId: "minimax-fast-flagged",
            effortId: "high",
            accessMode: "sandboxed",
            fastMode: true,
            catalogRevision: REVISION,
            runtimeRevision: REVISION,
            alternatives: [],
          }],
        ],
      },
    }),
  });
  const f = pickerFixture({ agents: [makeAgent(), nonCodex], localStorage: storage });
  await f.settle();

  await f.submit();
  assert.equal(f.prepared.length, 1);
  for (const cfg of f.prepared[0].agentConfigs) {
    assert.equal(cfg.fastMode, undefined, `fastMode must not be forwarded for ${cfg.kind}/${cfg.modelId}`);
    assert.equal(Object.hasOwn(cfg, "fastMode"), false);
  }
  const presets = JSON.parse(f.localStorage.getItem("codex-linux-acp-council-presets-v1"));
  for (const [, saved] of presets.previous.configs) {
    assert.equal(Object.hasOwn(saved, "fastMode"), false);
    for (const alt of saved.alternatives || []) {
      assert.equal(Object.hasOwn(alt, "fastMode"), false);
    }
  }
});

test("reasoning effort allowlist uses advertised labels and applies only to the edited choice", async () => {
  const f = pickerFixture();
  await f.settle();
  const agent = find(f.mount, node => node.tagName === "INPUT" && node.value === "codex-acp");
  agent.checked = true;
  agent.fire("change");
  const select = async (token, value) => {
    const field = f.byFocus(token);
    assert.ok(field);
    field.value = value;
    field.fire("change");
    await f.settle();
  };
  await select("codex-acp:model", "gpt-fast");
  await select("codex-acp:effort", "medium");
  const max = f.byFocus("codex-acp:allowed-effort:max");
  const ultra = f.byFocus("codex-acp:allowed-effort:ultra");
  assert.equal(max?.parentElement.textContent, "Fable Max");
  assert.equal(ultra?.parentElement.textContent, "Astra Ultra");
  assert.equal(max.checked, false);
  assert.equal(ultra.checked, false);
  assert.equal(f.byFocus("codex-acp:allowed-effort:medium"), null);
  const high = f.byFocus("codex-acp:allowed-effort:high");
  // One labelled checkbox per additional effort, in advertised order, inside the named group.
  const list = high.parentElement.parentElement;
  const group = list.parentElement;
  assert.equal(group.tagName, "FIELDSET");
  assert.equal(group.hasAttribute("data-acp-effort-allowlist"), true);
  assert.equal(group.children[0].tagName, "LEGEND");
  assert.equal(group.children[0].textContent, "Allowed reasoning efforts");
  assert.equal(list.hasAttribute("data-acp-effort-allowlist-options"), true);
  assert.deepEqual(list.children.map(option => {
    const [input, text] = option.children;
    assert.equal(option.tagName, "LABEL");
    assert.equal(option.hasAttribute("data-acp-effort-option"), true);
    assert.equal(option.children.length, 2);
    assert.equal(input.type, "checkbox");
    return [input.value, text.textContent];
  }), [["high", "High"], ["max", "Fable Max"], ["ultra", "Astra Ultra"]]);
  high.checked = true;
  high.fire("change");
  f.byFocus("codex-acp:add-choice").click();
  await f.settle();
  await select("codex-acp:choice:0:model", "gpt-fast-options-only");
  await select("codex-acp:choice:0:effort", "low");
  assert.equal(f.byFocus("codex-acp:choice:0:allowed-effort:high").checked, false);
  await checkSandboxedReadOnly(f);
  await f.submit();
  assert.equal(JSON.stringify(f.prepared[0].agentConfigs[0].allowedReasoningEfforts), '["high"]');
  assert.equal(f.prepared[0].agentConfigs[1].allowedReasoningEfforts, undefined);
  await select("codex-acp:model", "gpt-standard");
  await select("codex-acp:effort", "medium");
  assert.equal(f.byFocus("codex-acp:allowed-effort:high").checked, false);
  await checkSandboxedReadOnly(f);
  await f.submit();
  assert.equal(f.prepared[1].agentConfigs[0].allowedReasoningEfforts, undefined);
});

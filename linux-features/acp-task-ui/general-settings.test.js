"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Module = require("node:module");
const os = require("node:os");
const test = require("node:test");

// The product tree is two levels under the repository root.
const REPO = path.resolve(__dirname, "../..");
const PROPOSED_SOURCE = path.join(__dirname, "general-settings.js");
// The fixture is a product test fixture: the product never depends on the
// preview tree.
const FIXTURE = path.join(__dirname, "test-fixtures/general-settings-source.js");
const COMPOSER_SETTINGS = path.join(REPO, "linux-features/composer-stats-bar/settings.js");
const HOST_MAIN_BRIDGE = path.join(REPO, "linux-features/acp-task-ui/host-main-bridge.js");

function loadProposed() {
  const productionPath = path.join(REPO, "linux-features/acp-task-ui/general-settings.js");
  const loaded = new Module(productionPath, module);
  loaded.filename = productionPath;
  loaded.paths = Module._nodeModulePaths(path.dirname(productionPath));
  loaded._compile(fs.readFileSync(PROPOSED_SOURCE, "utf8"), productionPath);
  return loaded.exports;
}

const proposed = loadProposed();
const composer = require(COMPOSER_SETTINGS);
const fixture = fs.readFileSync(FIXTURE, "utf8");
const REQUEST = { moduleId: "preview-host-request", chunkId: null, exportName: "codexDesktopLinuxRequest" };

function syntaxCheck(source) {
  new vm.Script(source.replace("export const ", "const "));
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

test("App-wide ACP settings patch applies after Composer stats and stays idempotent", () => {
  const base = composer.patchComposerStatsSettings(fixture);
  const patched = proposed.patchAppwideAcpSettings(base);
  assert.ok(patched.includes("children:[(0,j.jsx)(codexLinuxComposerStatsSettings,{}),(0,j.jsx)(codexLinuxAppwideAcpSettings,{}),n]"));
  assert.ok(patched.includes("(React,Sec.X,Stk.t,Rows.G,Switch.l)}"));
  assert.equal(proposed.patchAppwideAcpSettings(patched), patched);
  assert.doesNotThrow(() => syntaxCheck(patched));
  assert.equal(patched.split("function codexLinuxAppwideAcpSettings(").length, 2);
});

test("App-wide ACP patch inserts at page children start without Composer stats", () => {
  const patched = proposed.patchAppwideAcpSettings(fixture);
  assert.ok(patched.includes("children:[(0,j.jsx)(codexLinuxAppwideAcpSettings,{}),n]"));
  assert.doesNotThrow(() => syntaxCheck(patched));
  assert.equal(proposed.patchAppwideAcpSettings(patched), patched);
});

test("App-wide ACP patch fails closed on missing or ambiguous General settings anchors", () => {
  assert.throws(
    () => proposed.patchAppwideAcpSettings(fixture.replace("plat.V()", "local.V()")),
    /native General settings contract missing/,
  );
  assert.throws(
    () => proposed.patchAppwideAcpSettings(fixture.replace("entry:Entries.composerTips", "entry:Entries.other")),
    /native General settings switch contract missing or ambiguous/,
  );
  const incomplete = fixture.replace("t.GeneralSettings=page;", "t.GeneralSettings=page;function codexLinuxAppwideAcpSettings(){}");
  assert.throws(
    () => proposed.patchAppwideAcpSettings(incomplete),
    /incomplete App-wide ACP General settings patch/,
  );
});

test("App-wide ACP bridge injection is unique, narrow and idempotent", () => {
  const base = composer.patchComposerStatsSettings(fixture);
  const patched = proposed.patchAppwideAcpSettings(base);
  const injected = proposed.injectAppwideAcpSettingsBridge(patched, REQUEST);
  assert.equal(injected.split(proposed.BRIDGE_MARKER).length - 1, 1);
  assert.ok(injected.includes("Object.defineProperty(globalThis,\"__codexLinuxAcpAppwideSettingsBridge\""));
  assert.ok(!/prepareGrant|revokeGrant|readCouncilActivity|projectCouncilPresence/.test(
    injected.slice(injected.indexOf(proposed.BRIDGE_MARKER), injected.indexOf("module.exports")),
  ));
  assert.equal(proposed.injectAppwideAcpSettingsBridge(injected, REQUEST), injected);
  assert.doesNotThrow(() => syntaxCheck(injected));
  assert.throws(
    () => proposed.injectAppwideAcpSettingsBridge(injected, { ...REQUEST, moduleId: "another-request-module" }),
    /incomplete App-wide ACP General settings bridge/,
  );
  const sharedRoutes = proposed.APP_WIDE_ROUTES;
  const { ROUTES } = require(HOST_MAIN_BRIDGE);
  for (const key of Object.keys(sharedRoutes)) assert.equal(sharedRoutes[key], ROUTES[key]);
});

function executeSettingsModule(source, post) {
  const sandbox = {
    console,
    modules: null,
    request: { codexDesktopLinuxRequest: post },
  };
  vm.createContext(sandbox);
  const executable = source.replace("export const __webpack_modules__=", "globalThis.__modules=");
  vm.runInContext(executable, sandbox);
  const factories = sandbox.__modules;
  const factoryKey = Object.keys(factories)[0];
  const exportsObject = {};
  const requirePreview = function (id) {
    if (id === "preview-host-request") return sandbox.request;
    return {};
  };
  requirePreview.e = undefined;
  factories[factoryKey]({}, exportsObject, requirePreview);
  return { sandbox, exports: exportsObject };
}

test("Generated settings bridge uses only trusted app-wide host routes", async () => {
  const source = proposed.injectAppwideAcpSettingsBridge(
    proposed.patchAppwideAcpSettings(composer.patchComposerStatsSettings(fixture)),
    REQUEST,
  );
  const calls = [];
  const responses = new Map();
  const post = async (route, options) => {
    calls.push({ route, options: plain(options) });
    const handler = responses.get(route);
    if (!handler) throw new Error("unexpected route " + route);
    return handler(options);
  };
  responses.set(proposed.APP_WIDE_ROUTES.acpStartupStatus, () => ({ ok: true, json: { enabled: false, defaultEnabled: true, revision: 5, chats: {} } }));
  responses.set(proposed.APP_WIDE_ROUTES.setAcpStartupEnabled, (options) => ({
    ok: true,
    json: { enabled: options.params.enabled, defaultEnabled: options.params.enabled, revision: 6, chats: {} },
  }));
  responses.set(proposed.APP_WIDE_ROUTES.readCouncilProductionMode, () => ({
    ok: true, json: { mode: "observe", status: "observe", version: 2, protocolPinned: false, modes: ["off", "observe", "enforce"] },
  }));
  responses.set(proposed.APP_WIDE_ROUTES.setCouncilProductionMode, (options) => ({
    ok: true,
    json: {
      mode: options.params.mode, status: options.params.mode, version: 3, protocolPinned: false,
      previous: "observe", changed: options.params.mode !== "observe",
    },
  }));
  responses.set(proposed.APP_WIDE_ROUTES.readAcpCouncilLayout, () => ({ ok: true, json: { layout: "classic", source: "default" } }));
  responses.set(proposed.APP_WIDE_ROUTES.writeAcpCouncilLayout, (options) => ({
    ok: true, json: { layout: options.params.layout, source: "file", persisted: true },
  }));
  const { sandbox } = executeSettingsModule(source, post);
  const bridge = sandbox.__codexLinuxAcpAppwideSettingsBridge;
  assert.ok(bridge);
  assert.deepEqual(Object.keys(bridge).sort(), [
    "acpAppWideEnabled", "acpEnabled", "acpStartupError", "acpStartupPending",
    "readAcpAppWideState", "readAcpCouncilLayout", "readCouncilProductionMode",
    "setAcpEnabled", "setCouncilProductionMode", "syncAcpEnabled", "writeAcpCouncilLayout",
  ]);
  assert.equal(typeof bridge.prepareGrant, "undefined");
  assert.equal(typeof bridge.revokeGrant, "undefined");
  assert.equal(bridge.acpEnabled, false);

  const wide = await bridge.readAcpAppWideState();
  assert.deepEqual(plain(wide), { enabled: false, defaultEnabled: true, revision: 5 });
  assert.equal(calls.at(-1).route, proposed.APP_WIDE_ROUTES.acpStartupStatus);
  assert.deepEqual(calls.at(-1).options, { params: {} });
  assert.equal(bridge.acpAppWideEnabled, true);

  const mode = await bridge.readCouncilProductionMode();
  assert.deepEqual(plain(mode), { mode: "observe", status: "observe", version: 2, protocolPinned: false });

  const before = calls.length;
  assert.deepEqual(plain(await bridge.setCouncilProductionMode({ mode: "enforce" })), { error: "enforcement needs an explicit confirmation" });
  assert.deepEqual(plain(await bridge.setCouncilProductionMode({ mode: "invalid" })), { error: "the Council mode must be off, observe or enforce" });
  assert.equal(calls.length, before);
  const enforce = await bridge.setCouncilProductionMode({ mode: "enforce", confirmEnforce: true });
  assert.equal(enforce.mode, "enforce");
  assert.equal(enforce.previous, "observe");
  assert.equal(enforce.changed, true);
  assert.deepEqual(calls.at(-1).options, { params: { mode: "enforce", confirmEnforce: true } });

  assert.deepEqual(plain(await bridge.readAcpCouncilLayout()), { layout: "classic", source: "default" });
  const layout = await bridge.writeAcpCouncilLayout({ layout: "ledger" });
  assert.deepEqual(plain(layout), { layout: "ledger", persisted: true, source: "file" });
  assert.deepEqual(plain(await bridge.writeAcpCouncilLayout({ layout: "other" })), { error: "ACP council layout must be classic or ledger" });
  assert.deepEqual(calls.at(-1).options, { params: { layout: "ledger" } });

  const callsBeforeScope = calls.length;
  assert.deepEqual(plain(await bridge.setAcpEnabled({ enabled: true, conversationId: "chat-1" })), { error: "the App-wide ACP switch is not chat scoped" });
  assert.equal(calls.length, callsBeforeScope);
  const enabled = await bridge.setAcpEnabled({ enabled: true });
  assert.deepEqual(plain(enabled), { enabled: true });
  assert.equal(bridge.acpEnabled, true);
  assert.deepEqual(calls.at(-1).options, { params: { enabled: true } });
  assert.deepEqual(plain(await bridge.setAcpEnabled({ enabled: false })), { enabled: false });
  assert.deepEqual(calls.at(-1).options, { params: { enabled: false } });
  assert.equal(bridge.acpEnabled, false);
});

test("Generated settings bridge reports host failures and retries module loading", async () => {
  const source = proposed.injectAppwideAcpSettingsBridge(
    proposed.patchAppwideAcpSettings(composer.patchComposerStatsSettings(fixture)),
    REQUEST,
  );
  const sandbox = {
    console,
    request: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(source.replace("export const __webpack_modules__=", "globalThis.__modules="), sandbox);
  const factories = sandbox.__modules;
  const exportsObject = {};
  const requirePreview = function (id) { if (id === "preview-host-request") return sandbox.request; return {}; };
  requirePreview.e = undefined;
  factories[Object.keys(factories)[0]]({}, exportsObject, requirePreview);
  const bridge = sandbox.__codexLinuxAcpAppwideSettingsBridge;

  const unavailable = await bridge.readAcpAppWideState();
  assert.match(unavailable.error, /host request module is unavailable/);

  sandbox.request = {
    codexDesktopLinuxRequest: async (route) => {
      if (route === proposed.APP_WIDE_ROUTES.acpStartupStatus) {
        return { ok: true, json: { enabled: true, defaultEnabled: true, revision: 9 } };
      }
      return { ok: false, error: "the host refused the request" };
    },
  };
  assert.deepEqual(plain(await bridge.readAcpAppWideState()), { enabled: true, defaultEnabled: true, revision: 9 });
  assert.deepEqual(plain(await bridge.readCouncilProductionMode()), { error: "the host refused the request" });

});

function createFakeBridge(options = {}) {
  const calls = [];
  const failures = new Map(options.fail || []);
  const state = {
    doctrine: { mode: options.mode || "off", status: options.mode || "off" },
    acp: { enabled: options.acpEnabled === true },
    layout: { layout: options.layout || "classic" },
  };
  const bridge = {
    async readCouncilProductionMode() {
      calls.push({ method: "readCouncilProductionMode" });
      return { mode: state.doctrine.mode, status: state.doctrine.status, version: 1, protocolPinned: false };
    },
    async setCouncilProductionMode(payload) {
      calls.push({ method: "setCouncilProductionMode", payload });
      if (failures.has("setCouncilProductionMode")) {
        const message = failures.get("setCouncilProductionMode");
        failures.delete("setCouncilProductionMode");
        return { error: message };
      }
      const previous = state.doctrine.mode;
      state.doctrine.mode = payload.mode;
      state.doctrine.status = payload.mode;
      return { mode: payload.mode, status: payload.mode, version: 2, protocolPinned: false, previous, changed: true };
    },
    async readAcpAppWideState() {
      calls.push({ method: "readAcpAppWideState" });
      return { enabled: state.acp.enabled, defaultEnabled: state.acp.enabled, revision: 1 };
    },
    async setAcpEnabled(payload) {
      calls.push({ method: "setAcpEnabled", payload });
      if (failures.has("setAcpEnabled")) {
        const message = failures.get("setAcpEnabled");
        failures.delete("setAcpEnabled");
        return { error: message };
      }
      state.acp.enabled = payload.enabled;
      return { enabled: payload.enabled };
    },
    async readAcpCouncilLayout() {
      calls.push({ method: "readAcpCouncilLayout" });
      return { layout: state.layout.layout };
    },
    async writeAcpCouncilLayout(payload) {
      calls.push({ method: "writeAcpCouncilLayout", payload });
      if (failures.has("writeAcpCouncilLayout")) {
        const message = failures.get("writeAcpCouncilLayout");
        failures.delete("writeAcpCouncilLayout");
        return { error: message };
      }
      state.layout.layout = payload.layout;
      return { layout: payload.layout, persisted: true };
    },
  };
  return { bridge, calls, state, failures };
}

function createComponentHarness(fakeBridge) {
  const hooks = new Map();
  let hookIndex = 0;
  let tree = null;
  let scheduled = false;
  let pendingEffects = [];
  let renderError = null;
  const React = {
    createElement: function (type, props) {
      const children = Array.prototype.slice.call(arguments, 2);
      const next = Object.assign({}, props || {});
      if (children.length > 0) next.children = children.length === 1 ? children[0] : children;
      return { type: type, props: next };
    },
    useState: function (initial) {
      const index = hookIndex++;
      if (!hooks.has(index)) hooks.set(index, { value: typeof initial === "function" ? initial() : initial });
      const cell = hooks.get(index);
      return [cell.value, function (nextValue) {
        const value = typeof nextValue === "function" ? nextValue(cell.value) : nextValue;
        if (Object.is(value, cell.value)) return;
        cell.value = value;
        schedule();
      }];
    },
    useEffect: function (effect, deps) {
      const index = hookIndex++;
      let cell = hooks.get(index);
      if (!cell) {
        cell = { mounted: false, deps: null, cleanup: null };
        hooks.set(index, cell);
      }
      let changed = !cell.mounted || deps === undefined;
      if (!changed && Array.isArray(deps)) {
        changed = !Array.isArray(cell.deps) || deps.length !== cell.deps.length ||
          deps.some(function (value, position) { return !Object.is(value, cell.deps[position]); });
      }
      if (!changed) return;
      cell.mounted = true;
      cell.deps = Array.isArray(deps) ? deps.slice() : null;
      if (typeof cell.cleanup === "function") {
        const cleanup = cell.cleanup;
        cell.cleanup = null;
        pendingEffects.push({ cleanup: cleanup });
      }
      pendingEffects.push({
        run: function () {
          const result = effect();
          cell.cleanup = typeof result === "function" ? result : null;
        },
      });
    },
    useRef: function (initial) {
      const index = hookIndex++;
      if (!hooks.has(index)) hooks.set(index, { current: initial });
      return hooks.get(index);
    },
  };
  function Section() {}
  Section.Header = "Section.Header";
  Section.Content = "Section.Content";
  function Stack() {}
  function Row() {}
  function Toggle() {}

  function renderNow() {
    hookIndex = 0;
    pendingEffects = [];
    try {
      tree = proposed.renderAppwideAcpSettings(React, Section, Stack, Row, Toggle);
    } catch (error) {
      renderError = error;
      throw error;
    }
    const queue = pendingEffects;
    pendingEffects = [];
    for (const item of queue) {
      if (item.cleanup) item.cleanup();
      else if (item.run) item.run();
    }
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(function () {
      scheduled = false;
      try { renderNow(); } catch (error) { renderError = error; }
    });
  }
  async function idle() {
    for (let round = 0; round < 16; round += 1) {
      await new Promise(function (resolve) { setTimeout(resolve, 0); });
      if (!scheduled && pendingEffects.length === 0) break;
    }
    if (renderError) throw renderError;
  }
  return {
    hooks, React, Section, Stack, Row, Toggle,
    mount: function () { renderNow(); },
    idle,
    tree: function () { return tree; },
  };
}

function visitNodes(root, visitor) {
  const seen = new Set();
  function visit(value) {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (value.type !== undefined && value.props !== undefined) visitor(value);
    for (const key of Object.keys(value)) {
      if (key === "type") continue;
      const next = value[key];
      if (next && typeof next === "object") visit(next);
    }
  }
  visit(root);
}

function findNodes(root, predicate) {
  const matches = [];
  visitNodes(root, function (node) { if (predicate(node)) matches.push(node); });
  return matches;
}

function findButton(root, attribute, value) {
  const matches = findNodes(root, function (node) {
    return node.type === "button" && (value === undefined ? node.props[attribute] !== undefined : node.props[attribute] === value);
  });
  assert.equal(matches.length, 1, "button " + attribute + "=" + value + " should be unique");
  return matches[0];
}

function nodeText(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (typeof node !== "object") return "";
  return nodeText(node.props && node.props.children);
}

function findTextNode(root, attribute) {
  const matches = findNodes(root, function (node) { return node.props && node.props[attribute] !== undefined; });
  assert.equal(matches.length, 1, "node " + attribute + " should be unique");
  return nodeText(matches[0]);
}

function withGlobalBridge(bridge, events, callback) {
  const hadSettingsBridge = Object.prototype.hasOwnProperty.call(globalThis, "__codexLinuxAcpAppwideSettingsBridge");
  const previousSettingsBridge = globalThis.__codexLinuxAcpAppwideSettingsBridge;
  const hadTaskBridge = Object.prototype.hasOwnProperty.call(globalThis, "__codexLinuxAcpTaskUiBridge");
  const previousTaskBridge = globalThis.__codexLinuxAcpTaskUiBridge;
  const hadDispatch = Object.prototype.hasOwnProperty.call(globalThis, "dispatchEvent");
  const previousDispatch = globalThis.dispatchEvent;
  const hadCustomEvent = Object.prototype.hasOwnProperty.call(globalThis, "CustomEvent");
  const previousCustomEvent = globalThis.CustomEvent;
  globalThis.__codexLinuxAcpAppwideSettingsBridge = bridge;
  delete globalThis.__codexLinuxAcpTaskUiBridge;
  globalThis.dispatchEvent = function (event) { events.push(event); return true; };
  if (typeof globalThis.CustomEvent !== "function") {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, init) { this.type = type; this.detail = init && init.detail; }
    };
  }
  let result;
  try {
    result = callback();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
  function restore() {
    if (hadSettingsBridge) globalThis.__codexLinuxAcpAppwideSettingsBridge = previousSettingsBridge;
    else delete globalThis.__codexLinuxAcpAppwideSettingsBridge;
    if (hadTaskBridge) globalThis.__codexLinuxAcpTaskUiBridge = previousTaskBridge;
    else delete globalThis.__codexLinuxAcpTaskUiBridge;
    if (hadDispatch) globalThis.dispatchEvent = previousDispatch;
    else delete globalThis.dispatchEvent;
    if (hadCustomEvent) globalThis.CustomEvent = previousCustomEvent;
    else delete globalThis.CustomEvent;
  }
}

test("Role doctrine requires confirmation for Enforce and rolls back in one click", async () => {
  const fake = createFakeBridge({ mode: "off" });
  const events = [];
  await withGlobalBridge(fake.bridge, events, async () => {
    const harness = createComponentHarness(fake.bridge);
    harness.mount();
    await harness.idle();
    assert.deepEqual(fake.calls.map(function (call) { return call.method; }).sort(), [
      "readAcpAppWideState", "readAcpCouncilLayout", "readCouncilProductionMode",
    ]);
    assert.equal(fake.calls.filter(function (call) { return call.method.startsWith("set"); }).length, 0);
    const rows = findNodes(harness.tree(), function (node) { return node.type === harness.Row; });
    assert.deepEqual(rows.map(function (row) { return row.props.entry.title.localizedText; }),
      ["Role doctrine", "Enable ACP", "ACP layout"]);
    assert.deepEqual(rows.map(function (row) { return row.props.description; }), [
      "Off skips role checks. Observe records decisions. Enforce blocks sends that break the rules.",
      "Available by default in all chats. Turning it off also disables Autopilot.",
      "Applies to Composer and Workbench.",
    ]);
    assert.equal(findTextNode(harness.tree(), "data-acp-doctrine-summary"), "Role doctrine is Off.");
    assert.equal(findTextNode(harness.tree(), "data-acp-appwide-status"), "Enable ACP is Off.");
    assert.equal(findTextNode(harness.tree(), "data-acp-layout-status"), "ACP layout is Classic.");
    for (const attribute of ["data-acp-doctrine-summary", "data-acp-appwide-status", "data-acp-layout-status"]) {
      const status = findNodes(harness.tree(), function (node) { return node.props && node.props[attribute] !== undefined; })[0];
      assert.equal(status.props.style.position, "absolute");
    }

    findButton(harness.tree(), "data-acp-doctrine-option", "enforce").props.onClick();
    await harness.idle();
    assert.equal(findNodes(harness.tree(), function (node) { return node.props && node.props["data-acp-doctrine-confirm"] !== undefined; }).length, 1);
    assert.equal(fake.calls.filter(function (call) { return call.method === "setCouncilProductionMode"; }).length, 0);
    findButton(harness.tree(), "data-acp-doctrine-cancel").props.onClick();
    await harness.idle();
    assert.equal(findNodes(harness.tree(), function (node) { return node.props && node.props["data-acp-doctrine-confirm"] !== undefined; }).length, 0);
    assert.equal(fake.state.doctrine.mode, "off");

    findButton(harness.tree(), "data-acp-doctrine-option", "enforce").props.onClick();
    await harness.idle();
    findButton(harness.tree(), "data-acp-doctrine-confirm-enforce").props.onClick();
    await harness.idle();
    assert.deepEqual(fake.calls.at(-1), { method: "setCouncilProductionMode", payload: { mode: "enforce", confirmEnforce: true } });
    assert.equal(fake.state.doctrine.mode, "enforce");
    assert.equal(findTextNode(harness.tree(), "data-acp-doctrine-summary"), "Role doctrine is Enforce.");

    findButton(harness.tree(), "data-acp-doctrine-option", "observe").props.onClick();
    await harness.idle();
    assert.deepEqual(fake.calls.at(-1), { method: "setCouncilProductionMode", payload: { mode: "observe", confirmEnforce: false } });
    assert.equal(fake.state.doctrine.mode, "observe");
    assert.equal(findNodes(harness.tree(), function (node) { return node.props && node.props["data-acp-doctrine-confirm"] !== undefined; }).length, 0);
    assert.equal(findTextNode(harness.tree(), "data-acp-doctrine-summary"), "Role doctrine is Observe.");

    findButton(harness.tree(), "data-acp-doctrine-option", "off").props.onClick();
    await harness.idle();
    assert.deepEqual(fake.calls.at(-1), { method: "setCouncilProductionMode", payload: { mode: "off", confirmEnforce: false } });
    assert.equal(fake.state.doctrine.mode, "off");
    assert.equal(findTextNode(harness.tree(), "data-acp-doctrine-summary"), "Role doctrine is Off.");
  });
});

test("App-wide ACP, layout failures and pending states keep the previous value", async () => {
  const fake = createFakeBridge({
    mode: "off",
    fail: [
      ["setCouncilProductionMode", "the host could not confirm the new Role doctrine mode"],
      ["setAcpEnabled", "the host refused the App-wide ACP change"],
      ["writeAcpCouncilLayout", "the host refused the ACP layout change"],
    ],
  });
  const events = [];
  await withGlobalBridge(fake.bridge, events, async () => {
    const harness = createComponentHarness(fake.bridge);
    harness.mount();
    await harness.idle();

    findButton(harness.tree(), "data-acp-doctrine-option", "observe").props.onClick();
    await harness.idle();
    assert.match(findTextNode(harness.tree(), "data-acp-doctrine-error"),
      /The host could not confirm the new Role doctrine mode\. Off is active\./);
    assert.equal(fake.state.doctrine.mode, "off");
    assert.equal(findTextNode(harness.tree(), "data-acp-doctrine-summary"), "Role doctrine is Off.");

    const toggle = findNodes(harness.tree(), function (node) { return node.type === harness.Toggle; });
    assert.equal(toggle.length, 1);
    assert.equal(toggle[0].props.ariaLabel, "Enable ACP");
    toggle[0].props.onChange(true);
    await harness.idle();
    assert.match(findTextNode(harness.tree(), "data-acp-appwide-error"),
      /The host refused the App-wide ACP change\. Off remains active\./);
    assert.equal(fake.state.acp.enabled, false);
    assert.equal(findTextNode(harness.tree(), "data-acp-appwide-status"), "Enable ACP is Off.");

    findButton(harness.tree(), "data-acp-layout-option", "ledger").props.onClick();
    await harness.idle();
    assert.match(findTextNode(harness.tree(), "data-acp-layout-error"),
      /The host refused the ACP layout change\. Classic remains active\./);
    assert.equal(fake.state.layout.layout, "classic");
    assert.equal(events.length, 0);

    findButton(harness.tree(), "data-acp-layout-option", "ledger").props.onClick();
    await harness.idle();
    assert.equal(fake.state.layout.layout, "ledger");
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "codex-acp-layout-change");
    assert.deepEqual(events[0].detail, { layout: "ledger" });
    assert.equal(findTextNode(harness.tree(), "data-acp-layout-status"), "Saved for Composer and Workbench. ACP layout is Ledger.");

    let resolvePending;
    fake.bridge.setCouncilProductionMode = function (payload) {
      fake.calls.push({ method: "setCouncilProductionMode", payload });
      return new Promise(function (resolve) { resolvePending = resolve; });
    };
    findButton(harness.tree(), "data-acp-doctrine-option", "observe").props.onClick();
    await harness.idle();
    assert.match(findTextNode(harness.tree(), "data-acp-doctrine-summary"),
      /^Saving Observe… Off stays active until the host confirms\./);
    const pendingButtons = findNodes(harness.tree(), function (node) {
      return node.type === "button" && node.props["data-acp-doctrine-option"] !== undefined;
    });
    assert.equal(pendingButtons.length, 3);
    assert.ok(pendingButtons.every(function (button) { return button.props.disabled === true; }));
    resolvePending({ mode: "observe", status: "observe", version: 3, protocolPinned: false, previous: "off", changed: true });
    await harness.idle();
    assert.equal(findTextNode(harness.tree(), "data-acp-doctrine-summary"), "Role doctrine is Observe.");
  });
});

test("Settings component falls back to the full bridge and reports a missing bridge", async () => {
  const fake = createFakeBridge({ mode: "observe" });
  const events = [];
  await withGlobalBridge(undefined, events, async () => {
    delete globalThis.__codexLinuxAcpAppwideSettingsBridge;
    const hadTaskBridge = Object.prototype.hasOwnProperty.call(globalThis, "__codexLinuxAcpTaskUiBridge");
    const previousTaskBridge = globalThis.__codexLinuxAcpTaskUiBridge;
    globalThis.__codexLinuxAcpTaskUiBridge = fake.bridge;
    try {
      const harness = createComponentHarness(fake.bridge);
      harness.mount();
      await harness.idle();
      assert.equal(findTextNode(harness.tree(), "data-acp-doctrine-summary"), "Role doctrine is Observe.");
    } finally {
      if (hadTaskBridge) globalThis.__codexLinuxAcpTaskUiBridge = previousTaskBridge;
      else delete globalThis.__codexLinuxAcpTaskUiBridge;
    }
  });

  await withGlobalBridge(undefined, events, async () => {
    delete globalThis.__codexLinuxAcpAppwideSettingsBridge;
    const harness = createComponentHarness(createFakeBridge().bridge);
    harness.mount();
    await harness.idle();
    assert.match(findTextNode(harness.tree(), "data-acp-doctrine-error"),
      /The trusted host settings bridge is unavailable in this view\./);
    assert.equal(findButton(harness.tree(), "data-acp-doctrine-retry").props.onClick !== undefined, true);
  });
});

test("General settings descriptor stages the request module and settings patch transactionally", () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "acp-general-settings-"));
  try {
    const extracted = path.join(scratch, "extracted");
    const assets = path.join(extracted, "webview", "assets");
    fs.mkdirSync(assets, { recursive: true });
    const settingsAsset = "settings.abc.js";
    fs.writeFileSync(path.join(assets, settingsAsset), fixture, "utf8");
    const transportSource = "export const __rspack_esm_id=4242;export const __webpack_modules__={" +
      "111(e,t,a){var q=Error(\"HTTP fetch service is unavailable.\");function r(){if(!appServices?.httpFetch)throw q;return crypto.randomUUID()}function z(){return new F.FetchError(\"x\",500)}a.d(t,{X:()=>r})}," +
      "222(e,t,a){var v=a(\"333\");function x(){v.O.dispatchMessage(\"codex-linux-host-request\",{})}a.d(t,{x:()=>x})}," +
      "333(e,t,a){var u=a(\"444\"),H=u.H;let i=H.getInstance();i.initialize();var hostMessageInterceptors=[];var h={dispatchMessage(e,t){if(null==i.F)throw Error(\"VS Code API is unavailable\");i.F.postMessage({...t,type:e})},subscribe(e,t){}};a.d(t,{O:i})}," +
      "444(e,t,a){a.d(t,{H:{getInstance(){return {}}}})}" +
      "};";
    fs.writeFileSync(path.join(assets, "4242.abc.js"), transportSource, "utf8");
    const descriptor = proposed.generalSettingsDescriptor;
    assert.equal(descriptor.id, "acp-task-appwide-general-settings");
    assert.equal(descriptor.phase, "extracted-app:post-webview");
    assert.equal(descriptor.ciPolicy, "optional");
    const first = descriptor.apply(extracted);
    assert.equal(first.changed, 2);
    assert.equal(first.assetName, settingsAsset);
    const settingsAfter = fs.readFileSync(path.join(assets, settingsAsset), "utf8");
    assert.ok(settingsAfter.includes("codexLinuxAppwideAcpSettings"));
    assert.ok(settingsAfter.includes("codexLinuxAppwideAcpSettingsBridgeV1"));
    assert.ok(settingsAfter.includes("codexLinuxComposerStatsSettings") === false);
    new vm.Script(settingsAfter.replace("export const ", "const "));
    const transportAfter = fs.readFileSync(path.join(assets, "4242.abc.js"), "utf8");
    assert.ok(transportAfter.includes("codexDesktopLinuxRequest"));
    new vm.Script(transportAfter.replaceAll("export const ", "const "));
    const second = descriptor.apply(extracted);
    assert.equal(second.changed, 0);
    assert.equal(fs.readFileSync(path.join(assets, settingsAsset), "utf8"), settingsAfter);
    assert.equal(fs.readFileSync(path.join(assets, "4242.abc.js"), "utf8"), transportAfter);
    assert.throws(() => descriptor.apply(path.join(scratch, "empty")),
      /General settings asset missing or ambiguous/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("a doctrine write that cannot be read back reports an unknown mode and allows an explicit rewrite", async () => {
  const fake = createFakeBridge({ mode: "off" });
  const bridge = fake.bridge;
  const originalRead = bridge.readCouncilProductionMode;
  let reads = 0;
  // The first read is the initial load. The read after the failed write
  // fails too, so the surface cannot know what the host holds.
  bridge.readCouncilProductionMode = async function () {
    reads += 1;
    if (reads > 1) throw new Error("the host setting could not be read");
    return originalRead();
  };
  bridge.setCouncilProductionMode = async (payload) => {
    fake.calls.push({ method: "setCouncilProductionMode", payload });
    return { error: "the host did not confirm the write" };
  };
  const events = [];
  await withGlobalBridge(bridge, events, async () => {
    const harness = createComponentHarness(bridge);
    harness.mount();
    await harness.idle();

    findButton(harness.tree(), "data-acp-doctrine-option", "observe").props.onClick();
    await harness.idle();
    assert.match(findTextNode(harness.tree(), "data-acp-doctrine-error"),
      /The host did not confirm the write\. The current mode is unknown/);
    // The unknown state is visible, not a silent fallback.
    assert.match(findTextNode(harness.tree(), "data-acp-doctrine-summary"),
      /Role doctrine is unknown/);
    // An explicit rewrite stays possible even though the cached mode is Off.
    const off = findButton(harness.tree(), "data-acp-doctrine-option", "off");
    assert.equal(off.props.disabled, false, "the Off mode can still be written");
    off.props.onClick();
    await harness.idle();
    assert.ok(fake.calls.some((call) => call.method === "setCouncilProductionMode"),
      "the explicit rewrite reached the host");
  });
});

test("a lost acknowledgement reports the mode the host actually holds", async () => {
  const fake = createFakeBridge({ mode: "off" });
  const bridge = fake.bridge;
  // The write reached the file, but the acknowledgement was lost.
  bridge.setCouncilProductionMode = async () => {
    fake.state.doctrine.mode = "enforce";
    fake.state.doctrine.status = "enforce";
    return { error: "the acknowledgement was lost" };
  };
  const events = [];
  await withGlobalBridge(bridge, events, async () => {
    const harness = createComponentHarness(bridge);
    harness.mount();
    await harness.idle();

    findButton(harness.tree(), "data-acp-doctrine-option", "enforce").props.onClick();
    await harness.idle();
    findButton(harness.tree(), "data-acp-doctrine-confirm-enforce").props.onClick();
    await harness.idle();
    assert.match(findTextNode(harness.tree(), "data-acp-doctrine-error"),
      /The acknowledgement was lost\. Enforce is active\./);
    // The surface follows the host, not the value it hoped for.
    assert.equal(fake.state.doctrine.mode, "enforce");
  });
});

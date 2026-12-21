"use strict";

// Focused tests for the ACP Workbench surfaces: the request helper the two
// buttons share, the React tab component that renders the surface again, and
// the fact that both surfaces really publish the button.

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  acpWorkbenchRuntimeFactory,
  acpWorkbenchComponentFactory,
  workbenchRuntimeSource,
  workbenchComponentSource,
} = require("./workbench-runtime.js");
const { acpTaskInlineFactory, acpTurnPickerFactory } = require("../patch.js");

const REQUESTS_GLOBAL = "__codexLinuxAcpWorkbenchRequestsV1";
const SHARED_PREFIX = "__codexLinuxAcpWorkbenchSharedRequestV1:";
const DONE_PREFIX = "__codexLinuxAcpWorkbenchDoneV1:";
const ROUTE_GLOBAL = "__codexLinuxAcpWorkbenchRouteV1";

function fakeStorage() {
  const values = new Map();
  return {
    values,
    get size() { return values.size; },
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}

// The button only needs a handful of DOM behaviours, so the stub stays small.
function fakeElement(tagName) {
  const listeners = new Map();
  return {
    tagName: tagName.toUpperCase(),
    children: [],
    attributes: {},
    style: {},
    textContent: "",
    disabled: false,
    type: "",
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    appendChild(child) { this.children.push(child); return child; },
    addEventListener(type, handler) { listeners.set(type, handler); },
    dispatch(type, event = {}) { const handler = listeners.get(type); if (handler) handler(event); },
    querySelector() { return null; },
  };
}

async function withGlobals(values, run) {
  const saved = new Map();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
  try { return await run(); }
  finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

const tick = (ms = 250) => new Promise(resolve => setTimeout(resolve, ms));

test("the request helper sends the ACP pseudo path to the primary window", async () => {
  const storage = fakeStorage();
  let captured = null;
  const helper = acpWorkbenchRuntimeFactory();
  const actions = {
    runInPrimaryWindow(action) {
      captured = action;
      // An accepted action stays pending until the surface reports its mount.
      const path = action.action.target.path;
      helper.watchSurface(action.action.threadId, "activity", path);
      assert.equal(storage.getItem(DONE_PREFIX + path), null);
      helper.reportSurface(action.action.threadId, "activity", null);
      return Promise.resolve({ status: "opened" });
    },
  };
  await withGlobals({
    localStorage: storage,
    [ROUTE_GLOBAL]: true,
    __codexLinuxAcpWorkbenchServicesV1: { appServices: { appActions: actions } },
  }, async () => {
    const result = await helper.open("activity", "thread-1");
    assert.equal(result.status, "opened");
    assert.equal(result.surface, "activity");
    assert.equal(captured.action.type, "windows.tabs.open");
    assert.equal(captured.action.windowId, "current");
    assert.equal(captured.action.threadId, "thread-1");
    assert.equal(captured.action.placement, "right");
    assert.equal(captured.action.target.type, "file");
    assert.match(captured.action.target.path, /^:codex-acp-activity:/);
    assert.equal(captured.sourceThreadId, "thread-1");
    // The request is cleaned up once the tab is confirmed.
    assert.equal(storage.getItem(SHARED_PREFIX + captured.action.target.path), null);
    assert.equal(globalThis[REQUESTS_GLOBAL].size, 0);
  });
});

test("the request helper reports a mounted surface failure after the tab action succeeded", async () => {
  const helper = acpWorkbenchRuntimeFactory();
  const storage = fakeStorage();
  const error = "The ACP council view is not available for this chat.";
  const actions = {
    runInPrimaryWindow({ action }) {
      helper.watchSurface(action.threadId, "council", action.target.path);
      assert.equal(storage.getItem(DONE_PREFIX + action.target.path), null);
      helper.reportSurface(action.threadId, "council", error);
      return Promise.resolve({ status: "opened" });
    },
  };
  await withGlobals({ localStorage: storage, __codexLinuxAcpWorkbenchServicesV1: { appActions: actions } },
    () => assert.rejects(helper.open("council", "workbench-fixture"), /council view is not available/));
});

test("the request helper refuses an unknown surface and a missing conversation", async () => {
  const helper = acpWorkbenchRuntimeFactory();
  await withGlobals({
    localStorage: fakeStorage(),
    __codexLinuxAcpWorkbenchServicesV1: { appServices: { appActions: { runInPrimaryWindow() { return Promise.resolve({}); } } } },
  }, async () => {
    await assert.rejects(() => helper.open("nonsense", "thread-1"), /Unknown ACP workbench surface/);
    await assert.rejects(() => helper.open("activity", ""), /conversation id/);
  });
});

test("the request helper reports a failed open without leaving the request behind", async () => {
  const storage = fakeStorage();
  const helper = acpWorkbenchRuntimeFactory();
  await withGlobals({
    localStorage: storage,
    [ROUTE_GLOBAL]: true,
    __codexLinuxAcpWorkbenchServicesV1: { appServices: { appActions: {
      runInPrimaryWindow() { return Promise.reject(new Error("ACP workbench request is unavailable.")); },
    } } },
  }, async () => {
    await assert.rejects(() => helper.open("council", "thread-1"), /request is unavailable/);
    assert.equal(storage.size, 0);
    assert.equal(globalThis[REQUESTS_GLOBAL].size, 0);
    assert.match(helper.describe(new Error("ACP workbench request is unavailable.")), /not accepted/);
  });
});

test("the Workbench button stops the disclosure, opens the tab once, and dismisses its success after five seconds", async () => {
  const storage = fakeStorage();
  const sent = [];
  const helper = acpWorkbenchRuntimeFactory();
  const actions = {
    runInPrimaryWindow(action) {
      sent.push(action);
      storage.setItem(DONE_PREFIX + action.action.target.path, "1");
      return Promise.resolve({ status: "opened" });
    },
  };
  await withGlobals({
    document: { createElement: fakeElement },
    localStorage: storage,
    [ROUTE_GLOBAL]: true,
    __codexLinuxAcpWorkbenchServicesV1: { appServices: { appActions: actions } },
  }, async () => {
    const confirmations = [];
    const row = helper.action("activity", "thread-9", confirmation => confirmations.push(confirmation));
    const button = row.children[0];
    const status = row.children[1];
    assert.equal(button.textContent, "Open in Workbench");
    assert.equal(button.getAttribute("data-acp-workbench-button"), "activity");
    let prevented = false, stopped = false;
    button.dispatch("click", {
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    });
    assert.equal(prevented, true, "the disclosure must not toggle");
    assert.equal(stopped, true, "the click must not reach the summary");
    assert.equal(sent.length, 1);
    assert.match(sent[0].action.target.path, /^:codex-acp-activity:/);
    assert.equal(sent[0].action.threadId, "thread-9");
    assert.equal(button.disabled, true);
    assert.match(status.textContent, /Opening ACP in Workbench/);
    assert.equal(confirmations.length, 0);
    await tick();
    assert.equal(button.disabled, false);
    assert.match(status.textContent, /Opened in Workbench/);
    assert.equal(confirmations.length, 1);
    assert.equal(confirmations[0].surface, "activity");
    // The confirmation follows the ACP convention and reads green.
    assert.equal(status.style.color, "light-dark(#166534,#86efac)");
    // The success receipt is transient: visible until five seconds, then gone.
    await tick(4600);
    assert.match(status.textContent, /Opened in Workbench/, "success stays readable just under five seconds");
    await tick(700);
    assert.equal(status.textContent, "", "success is dismissed at five seconds");
    assert.equal(status.style.color, "color-mix(in srgb,CanvasText 70%,Canvas)");
    assert.equal(button.disabled, false, "the button stays usable after the receipt clears");
  });
});

test("the Workbench button reports an unavailable route instead of opening a tab", async () => {
  const helper = acpWorkbenchRuntimeFactory();
  let calls = 0;
  await withGlobals({
    document: { createElement: fakeElement },
    localStorage: fakeStorage(),
    [ROUTE_GLOBAL]: false,
    __codexLinuxAcpWorkbenchServicesV1: { appServices: { appActions: {
      runInPrimaryWindow() { calls++; return Promise.resolve({}); },
    } } },
  }, async () => {
    const row = helper.action("council", "thread-2");
    const button = row.children[0];
    const status = row.children[1];
    button.dispatch("click", { preventDefault() {}, stopPropagation() {} });
    await tick(20);
    assert.equal(calls, 0);
    assert.match(status.textContent, /no ACP Workbench tabs/);
  });
});

test("the draft council opens in Workbench without a saved conversation", async () => {
  const helper = acpWorkbenchRuntimeFactory();
  const storage = fakeStorage();
  const sent = [];
  await withGlobals({
    document: { createElement: fakeElement },
    localStorage: storage,
    [ROUTE_GLOBAL]: true,
    __codexLinuxAcpWorkbenchServicesV1: { appServices: { appActions: {
      runInPrimaryWindow(call) {
        sent.push(call);
        const path = call.action.target.path;
        assert.deepEqual(Object.keys(JSON.parse(storage.getItem("__codexLinuxAcpWorkbenchSharedRequestV1:" + path))).sort(),
          ["createdAt", "draft", "surface", "threadId"]);
        storage.setItem(DONE_PREFIX + path, "1");
        return Promise.resolve({ status: "opened" });
      },
    } } },
  }, async () => {
    assert.equal(helper.action("activity", null), null);
    const confirmations = [];
    const row = helper.action("council", "draft-binding", confirmation => confirmations.push(confirmation), true);
    row.children[0].dispatch("click", { preventDefault() {}, stopPropagation() {} });
    await tick();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].action.threadId, undefined);
    assert.equal(sent[0].sourceThreadId, undefined);
    assert.equal(confirmations[0].threadId, "draft-binding");
    assert.equal(confirmations[0].surface, "council");
  });
});


test("the Workbench tab component mounts the ACP activity and releases it again", () => {
  const mounted = [];
  const fakeNode = {
    ownerDocument: { createElement: fakeElement },
    children: [],
    appendChild(child) { this.children.push(child); return child; },
    querySelector() { return null; },
  };
  const released = [];
  const opened = [];
  const actions = { runInPrimaryWindow: (request) => opened.push(request) };
  globalThis.__codexLinuxAcpWorkbenchServicesV1 = { appActions: actions };
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  globalThis.__codexLinuxAcpTaskInline = {
    mount(root, threadId, entries, openPreview, surface) {
      mounted.push({ threadId, surface, openPreview });
      return () => released.push(root);
    },
  };
  try {
    const effects = [];
    const React = {
      useRef(initial) { return { current: initial }; },
      useEffect(fn) { effects.push(fn); },
    };
    const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const element = components.activity({ threadId: "thread-3", surface: "activity" });
    element.props.ref(fakeNode);
    const cleanup = effects[0]();
    assert.equal(mounted.length, 1);
    assert.equal(mounted[0].threadId, "thread-3");
    assert.ok(cleanup, "the tab must release the surface when it closes");
    assert.equal(mounted[0].surface, "workbench");
    const previewPath = "/private/reply.md";
    mounted[0].openPreview(previewPath);
    assert.equal(opened[0].action.target.path, previewPath);
    assert.equal(opened[0].sourceThreadId, mounted[0].threadId);
    cleanup();
    assert.equal(released.length, 1);
  } finally {
    delete globalThis.__codexLinuxAcpTaskInline;
    delete globalThis.__codexLinuxAcpWorkbenchV1;
    delete globalThis.__codexLinuxAcpWorkbenchServicesV1;
  }
});

test("the Workbench activity panel keeps the collapse the user made across remounts", () => {
  // The Workbench tab owns the full canvas, so the activity panel opens with
  // the surface. A collapse the user made has to survive a remount: the
  // surface mounts again whenever the request path changes.
  const mounted = [];
  const fakeNode = {
    ownerDocument: { createElement: fakeElement },
    children: [],
    appendChild(child) { this.children.push(child); return child; },
    querySelector() { return null; },
  };
  globalThis.__codexLinuxAcpWorkbenchServicesV1 = { appActions: { runInPrimaryWindow: () => {} } };
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  globalThis.__codexLinuxAcpTaskInline = {
    mount(host) {
      const details = {
        open: false,
        listeners: new Map(),
        addEventListener(name, handler) { this.listeners.set(name, handler); },
        fire(name) { this.listeners.get(name)?.({ currentTarget: this }); },
      };
      host.children.push(details);
      host.querySelector = tag => (tag === "details" ? details : null);
      mounted.push(details);
      return () => {};
    },
  };
  const storage = fakeStorage();
  const previousStorage = globalThis.sessionStorage;
  globalThis.sessionStorage = storage;
  try {
    const effects = [];
    const React = {
      useRef(initial) { return { current: initial }; },
      useEffect(fn) { effects.push(fn); },
    };
    const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const element = components.activity({ threadId: "thread-activity", surface: "activity" });
    element.props.ref(fakeNode);
    const cleanup = effects[0]();
    assert.equal(mounted.length, 1);
    assert.equal(mounted[0].open, true, "the activity panel opens with the Workbench surface");

    // The user minimises the activity panel.
    mounted[0].open = false;
    mounted[0].fire("toggle");
    cleanup();

    // The surface mounts again under a new request path.
    const again = components.activity({ threadId: "thread-activity", surface: "activity" });
    again.props.ref(fakeNode);
    effects[effects.length - 1]();
    assert.equal(mounted.length, 2);
    assert.equal(mounted[1].open, false, "the activity panel stayed collapsed");
  } finally {
    delete globalThis.__codexLinuxAcpTaskInline;
    delete globalThis.__codexLinuxAcpWorkbenchV1;
    delete globalThis.__codexLinuxAcpWorkbenchServicesV1;
    globalThis.sessionStorage = previousStorage;
  }
});

for (const draft of [true, false]) test(
  draft ? "a restored draft Workbench tab waits for the composer and mounts once"
    : "a handed-off Workbench council waits for the new chat composer and mounts once", async () => {
  const effects = [];
  const React = { useRef: current => ({ current }), useEffect: effect => effects.push(effect) };
  const jsx = (type, props) => ({ type, props });
  const document = new EventTarget();
  document.createElement = fakeElement;
  const node = {
    ownerDocument: document,
    textContent: "",
    appendChild() {},
  };
  let ready = false;
  let mounts = 0;
  let releases = 0;
  const threadId = draft ? "restored-draft" : "created-chat";
  globalThis.__codexLinuxAcpTurnPicker = {
    getDraftWorkbenchId: () => ready ? threadId : null,
    hasTaskComposer: id => ready && id === threadId,
    mountTaskPicker: () => { mounts++; return () => { releases++; }; },
  };
  try {
    const components = acpWorkbenchComponentFactory({ jsx }, React);
    components.council({ threadId, surface: "council", draft }).props.ref(node);
    const cleanup = effects.shift()();
    assert.match(node.textContent, /Waiting for the chat composer/);
    assert.equal(mounts, 0);
    ready = true;
    document.dispatchEvent(new Event("codex-acp-draft-change"));
    document.dispatchEvent(new Event("codex-acp-draft-change"));
    assert.equal(node.textContent, "");
    assert.equal(mounts, 1);
    cleanup();
    assert.equal(releases, 1);
    if (!draft) return;
    globalThis.sessionStorage = fakeStorage();
    globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  let nativeCloses = 0;
    components.council({ tab: { props: {
      threadId: "older-draft", surface: "council", draft: true,
      closeStaleDraft: () => { nativeCloses++; },
    } } }).props.ref(node);
    const cleanupOlder = effects.shift()();
  await Promise.resolve();
  assert.equal(nativeCloses, 1);
    assert.equal(node.textContent, "", "stale draft tab closes instead of persisting the earlier-draft warning");
    assert.equal(mounts, 1, "stale draft surface does not mount");
    assert.equal(globalThis.__codexLinuxAcpWorkbenchV1.readClosed("older-draft", "council"), 0,
      "stale removal does not record an intentional close");
    cleanupOlder();
    // A remount with the stale identity cannot mount the current draft's picker.
    components.council({ threadId: "older-draft", surface: "council", draft: true }).props.ref(node);
    const cleanupStaleAgain = effects.shift()();
    assert.equal(node.textContent, "", "stale remount stays empty");
    assert.equal(mounts, 1, "stale remount does not mount the picker");
    cleanupStaleAgain();
    delete globalThis.__codexLinuxAcpWorkbenchV1;
    delete globalThis.sessionStorage;
  } finally {
    delete globalThis.__codexLinuxAcpTurnPicker;
  }
});

test("an open draft Council restores after switching to a saved chat and back", async () => {
  const draftId = "draft";
  let activeDraft = draftId;
  let mounts = 0;
  let releases = 0;
  const runtime = acpWorkbenchRuntimeFactory();
  const React = { useRef: current => ({ current }), useEffect(effect) { this.effect = effect; } };
  const jsx = (type, props) => ({ type, props });
  const document = Object.assign(new EventTarget(), { createElement: fakeElement });
  const node = { ownerDocument: document, appendChild() {}, textContent: "" };
  const composerChanged = () => document.dispatchEvent(new Event("codex-acp-draft-change"));
  await withGlobals({
    sessionStorage: fakeStorage(),
    __codexLinuxAcpWorkbenchV1: runtime,
    __codexLinuxAcpTurnPicker: {
      getDraftWorkbenchId: () => activeDraft,
      mountTaskPicker(id) {
        assert.equal(id, draftId);
        mounts++;
        return () => { releases++; };
      },
    },
  }, async () => {
    const components = acpWorkbenchComponentFactory({ jsx }, React);
    let nativeCloses = 0;
    const element = components.council({
      threadId: draftId, surface: "council", draft: true,
      closeStaleDraft() { nativeCloses++; },
    });
    element.props.ref(node);
    const cleanup = React.effect();
    try {
      assert.equal(mounts, 1);
      activeDraft = null;
      composerChanged();
      activeDraft = draftId;
      composerChanged();
      composerChanged();
      assert.equal(mounts, 2, "the retained Workbench tab mounts the returning draft once");
      assert.equal(releases, 1);
      assert.equal(node.textContent, "");

      activeDraft = "replacement";
      composerChanged();
      activeDraft = draftId;
      composerChanged();
      await Promise.resolve();
      assert.equal(mounts, 3, "an intervening composer does not strand the returning draft");
      assert.equal(releases, 2);
      assert.equal(nativeCloses, 0);
      assert.equal(runtime.readClosed(draftId, "council"), 0);
    } finally {
      cleanup();
    }
  });
});

test("the Workbench tab component reports a surface that is not ready", () => {
  const effects = [];
  const React = {
    useRef(initial) { return { current: initial }; },
    useEffect(fn) { effects.push(fn); },
  };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const components = acpWorkbenchComponentFactory(jsxRuntime, React);
  const node = {
    ownerDocument: { createElement: fakeElement },
    children: [],
    textContent: "",
    appendChild(child) { this.children.push(child); return child; },
    querySelector() { return null; },
  };
  const element = components.council({ threadId: "thread-4", surface: "council" });
  element.props.ref(node);
  const cleanup = effects[0]();
  assert.match(node.textContent, /not ready in this window/);
  cleanup();
});

test("both ACP surfaces publish the Workbench button", () => {
  const inline = acpTaskInlineFactory.toString();
  assert.match(inline, /workbenchHelper\.action\("activity", state\.taskId\)/);
  const picker = acpTurnPickerFactory.toString();
  // The council surface asks the helper for its button with the chat's own key (or the
  // draft Workbench id), and acts on the confirmation only for that id and surface.
  assert.match(picker, /var workbenchId = draftWorkbench \? getDraftWorkbenchId\(\) : key;/);
  assert.match(picker, /councilWorkbench\.action\("council", workbenchId, function \(confirmation\) \{/);
  assert.match(picker, /confirmation\.threadId !== workbenchId \|\| confirmation\.surface !== "council"/);
  assert.match(picker, /\}, draftWorkbench\);/);
  // The button is absent from a Workbench copy of the surface.
  assert.match(picker, /if \(!workbenchCopy && councilWorkbench && typeof councilWorkbench\.action === "function"\)/);
  // Drafts have no pre-Send Workbench row at all.
  const runtime = workbenchRuntimeSource();
  assert.doesNotMatch(runtime, /data-acp-workbench-draft/);
  assert.doesNotMatch(runtime, /Available after first Send creates a chat/);
});

test("the activity surface exports its mount entry point for the Workbench tab", () => {
  const inline = acpTaskInlineFactory();
  assert.equal(typeof inline.mount, "function");
});

test("the injected runtime carries the helper next to each surface", () => {
  const source = workbenchRuntimeSource();
  assert.match(source, /codexLinuxAcpWorkbenchRuntimeV1/);
  assert.match(source, /__codexLinuxAcpWorkbenchV1/);
  assert.match(source, /:codex-acp-activity:/);
  assert.match(source, /:codex-acp-council:/);
  const component = workbenchComponentSource("n.jsx", 'req("react")');
  assert.match(component, /codexLinuxAcpWorkbenchComponentsV1/);
  assert.match(component, /\(n\.jsx\)/);
  assert.match(component, /req\("react"\)/);
});

test("a fresh explicit open expands an already-present collapsed Workbench tab", async () => {
  const calls = [];
  const fakeNode = () => ({ ownerDocument: { createElement: fakeElement }, children: [],
    appendChild(child) { this.children.push(child); return child; }, querySelector() { return null; } });
  const picker = {
    mountTaskPicker(threadId, host, options) { calls.push({ threadId, options }); return () => {}; },
    setTaskPickerOpen(threadId, open) { calls.push({ threadId, open }); return true; },
  };
  const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const listeners = new Map();
  const saved = ["__codexLinuxAcpTurnPicker", "__codexLinuxAcpWorkbenchServicesV1", "sessionStorage",
    "addEventListener", "removeEventListener", "dispatchEvent", "CustomEvent"]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  globalThis.__codexLinuxAcpTurnPicker = picker;
  globalThis.sessionStorage = fakeStorage();
  globalThis.addEventListener = (name, fn) => listeners.set(name, fn);
  globalThis.removeEventListener = (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); };
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options?.detail; } };
  globalThis.dispatchEvent = (event) => { listeners.get(event.type)?.(event); };
  try {
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const node = fakeNode();
    const element = components.council({ threadId: "thread-existing", surface: "council",
      requestPath: ":codex-acp-council:first" });
    element.props.ref(node);
    React.effect();
    assert.equal(calls[0].options.open, true);
    calls[0].options.onOpenChange(false);
    acpWorkbenchRuntimeFactory().announceOpen("thread-existing", "council", ":codex-acp-council:fresh");
    assert.deepEqual(calls.at(-1), { threadId: "thread-existing", open: true },
      "the existing collapsed tab receives a fresh open signal");
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("the Workbench council disclosure survives remounts, refresh, and window scope", async () => {
  const calls = [];
  const fakeNode = () => ({
    ownerDocument: { createElement: fakeElement },
    children: [],
    appendChild(child) { this.children.push(child); return child; },
    querySelector() { return null; },
  });
  const picker = {
    mountTaskPicker(threadId, host, options) {
      calls.push({ threadId, host, options });
      return () => {};
    },
  };
  const storage = fakeStorage();
  const otherWindow = fakeStorage();
  globalThis.sessionStorage = storage;
  globalThis.__codexLinuxAcpTurnPicker = picker;
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  try {
    const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
    const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const one = (requestPath) => {
      const node = fakeNode();
      const element = components.council({ threadId: "thread-cycle", surface: "council", requestPath });
      element.props.ref(node);
      const cleanup = React.effect();
      return { node, cleanup, call: calls.at(-1) };
    };
    const first = one(":codex-acp-council:fresh-1");
    assert.equal(first.call.options.open, true, "a fresh explicit open starts expanded");
    assert.equal(first.node.children[0].children[0].open, true);
    first.call.options.onOpenChange(false);
    first.cleanup();
    const second = one(":codex-acp-council:fresh-1");
    assert.equal(second.call.options.open, false, "manual collapse survives the first remount");
    assert.equal(second.node.children[0].children[0].open, false);
    second.cleanup();
    const third = one(":codex-acp-council:fresh-1");
    assert.equal(third.call.options.open, false, "manual collapse survives a second refresh/remount");
    third.cleanup();
    // A complete renderer refresh creates a new factory/global set but keeps
    // the per-window session storage.
    const refreshedReact = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
    const refreshed = acpWorkbenchComponentFactory(jsxRuntime, refreshedReact);
    const refreshedNode = fakeNode();
    const refreshedElement = refreshed.council({ threadId: "thread-cycle", surface: "council",
      requestPath: ":codex-acp-council:fresh-1" });
    refreshedElement.props.ref(refreshedNode);
    refreshedReact.effect();
    assert.equal(calls.at(-1).options.open, false, "full renderer refresh preserves manual collapse");
    const churn = one(":codex-acp-council:fresh-2");
    assert.equal(churn.call.options.open, false,
      "a bare request-path remount must not re-expand a user-collapsed council");
    assert.equal(churn.node.children[0].children[0].open, false);
    churn.cleanup();
    // The native explicit-open signal re-expands a collapsed council on a
    // fresh explicit open.
    const expected = one(":codex-acp-council:fresh-3");
    assert.equal(expected.call.options.open, false, "still collapsed before the explicit open signal");
    acpWorkbenchRuntimeFactory().announceOpen("thread-cycle", "council", ":codex-acp-council:fresh-3");
    const afterExplicit = one(":codex-acp-council:fresh-3");
    assert.equal(afterExplicit.call.options.open, true, "the explicit open expands again");
    assert.equal(afterExplicit.node.children[0].children[0].open, true);
    expected.cleanup();
    afterExplicit.cleanup();
    // The same chat in another window has its own session storage.
    globalThis.sessionStorage = otherWindow;
    const other = one(":codex-acp-council:fresh-1");
    assert.equal(other.call.options.open, true, "window scope does not inherit the first window's collapse");
    other.cleanup();
    refreshedReact.effect(); // Release the refreshed component.
  } finally {
    delete globalThis.__codexLinuxAcpWorkbenchV1;
    delete globalThis.sessionStorage;
    delete globalThis.__codexLinuxAcpWorkbenchCouncilStateV1;
    delete globalThis.__codexLinuxAcpTurnPicker;
  }
});

test("a closed Workbench tab stays closed until a fresh explicit open, which expands it again", () => {
  const fakeNode = () => ({ ownerDocument: { createElement: fakeElement }, children: [],
    appendChild(child) { this.children.push(child); return child; }, querySelector() { return null; } });
  const calls = [];
  const picker = {
    mountTaskPicker(threadId, host, options) { calls.push({ threadId, host, options }); return () => {}; },
    setTaskPickerOpen() { return true; },
  };
  const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const storage = fakeStorage();
  globalThis.__codexLinuxAcpTurnPicker = picker;
  globalThis.sessionStorage = storage;
  delete globalThis.__codexLinuxAcpWorkbenchClosedV1;
  delete globalThis.__codexLinuxAcpWorkbenchExplicitOpenV1;
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  try {
    const runtime = acpWorkbenchRuntimeFactory();
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const mount = (requestPath) => {
      const node = fakeNode();
      const element = components.council({ threadId: "thread-close2", surface: "council", requestPath });
      element.props.ref(node);
      return { node, cleanup: React.effect() || (() => {}), mountedBefore: calls.length };
    };
    const opened = mount(":codex-acp-council:open-1");
    assert.ok(calls.length > 0, "the first open mounts the council");
    opened.cleanup();
    runtime.markClosed("thread-close2", "council");
    const stale = mount(":codex-acp-council:stale-2");
    assert.equal(calls.length, 1, "a stuck remount after close does not resurrect the surface");
    assert.equal(stale.node.children.length, 0, "the closed tab's region stays empty");
    stale.cleanup();
    // A fresh explicit open clears the fence and expands on mount.
    runtime.announceOpen("thread-close2", "council", ":codex-acp-council:fresh-3");
    const fresh = mount(":codex-acp-council:fresh-3");
    assert.ok(calls.length > 1, "the fresh explicit open mounts the council again");
    assert.equal(calls.at(-1).options.open, true, "and starts expanded");
    fresh.cleanup();
  } finally {
    delete globalThis.__codexLinuxAcpWorkbenchClosedV1;
    delete globalThis.__codexLinuxAcpWorkbenchExplicitOpenV1;
    delete globalThis.__codexLinuxAcpTurnPicker;
    delete globalThis.sessionStorage;
  }
});

test("generic Workbench cleanup and immediate remount do not record a close", () => {
  const fakeNode = () => ({ ownerDocument: { createElement: fakeElement }, children: [],
    appendChild(child) { this.children.push(child); return child; }, querySelector() { return null; } });
  const picker = { mountTaskPicker() { return () => {}; } };
  const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const storage = fakeStorage();
  globalThis.__codexLinuxAcpTurnPicker = picker;
  globalThis.sessionStorage = storage;
  try {
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const mount = () => {
      const node = fakeNode();
      const element = components.council({ threadId: "thread-close", surface: "council" });
      element.props.ref(node);
      return React.effect();
    };
    const cleanup = mount();
    cleanup();
    assert.equal(globalThis.__codexLinuxAcpWorkbenchClosedV1, undefined,
      "generic cleanup is not the production close action");
    assert.equal(storage.getItem("__codexLinuxAcpWorkbenchClosedV1:thread-close:council"), null);
    const remount = mount();
    remount();
  } finally {
    delete globalThis.__codexLinuxAcpWorkbenchClosedV1;
    delete globalThis.__codexLinuxAcpTurnPicker;
    delete globalThis.sessionStorage;
  }
});


test("a repeated background announcement of an already-expanded request does not re-expand a collapsed council", () => {
  const fakeNode = () => ({ ownerDocument: { createElement: fakeElement }, children: [],
    appendChild(child) { this.children.push(child); return child; }, querySelector() { return null; } });
  const calls = [];
  const picker = {
    mountTaskPicker(threadId, host, options) { calls.push({ threadId, options }); return () => {}; },
    setTaskPickerOpen(threadId, open) { calls.push({ threadId, open }); return true; },
  };
  const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const listeners = new Map();
  const saved = ["__codexLinuxAcpTurnPicker", "__codexLinuxAcpWorkbenchV1", "sessionStorage",
    "addEventListener", "removeEventListener", "dispatchEvent", "CustomEvent"]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  const storage = fakeStorage();
  globalThis.sessionStorage = storage;
  globalThis.__codexLinuxAcpTurnPicker = picker;
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  globalThis.addEventListener = (name, fn) => listeners.set(name, fn);
  globalThis.removeEventListener = (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); };
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options?.detail; } };
  globalThis.dispatchEvent = (event) => { listeners.get(event.type)?.(event); };
  try {
    const runtime = acpWorkbenchRuntimeFactory();
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const openSignalCount = () => calls.filter(c => c.open === true || c.options?.open === true).length;
    // The explicit open is announced before the mount, as production does.
    runtime.announceOpen("thread-repeat", "council", ":codex-acp-council:one");
    const node = fakeNode();
    const element = components.council({ threadId: "thread-repeat", surface: "council",
      requestPath: ":codex-acp-council:one" });
    element.props.ref(node);
    const cleanup = React.effect();
    assert.equal(calls[0].options.open, true, "the first open mounts expanded");
    // User collapses the council.
    calls[0].options.onOpenChange(false);
    const before = openSignalCount();
    // Repeated background announcements of the SAME already-expanded request
    // must not re-expand it.
    for (let i = 0; i < 3; i++)
      runtime.announceOpen("thread-repeat", "council", ":codex-acp-council:one");
    assert.equal(openSignalCount(), before, "repeated announcements of one request never re-expand");
    // A genuinely new explicit open (new request path) does expand again.
    runtime.announceOpen("thread-repeat", "council", ":codex-acp-council:two");
    assert.equal(openSignalCount(), before + 1, "a new explicit open expands the collapsed council");
    cleanup();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    delete globalThis.__codexLinuxAcpWorkbenchExplicitOpenV1;
    delete globalThis.__codexLinuxAcpWorkbenchExpandedRequestsV1;
  }
});

test("a fresh explicit-open event on a mounted closed region mounts the surface without remount", () => {
  const fakeNode = () => ({ ownerDocument: { createElement: fakeElement }, children: [],
    appendChild(child) { this.children.push(child); return child; }, querySelector() { return null; } });
  const calls = [];
  const picker = {
    mountTaskPicker(threadId, host, options) { calls.push({ threadId, options }); return () => {}; },
    setTaskPickerOpen(threadId, open) { calls.push({ threadId, open }); return true; },
  };
  const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const listeners = new Map();
  const saved = ["__codexLinuxAcpTurnPicker", "__codexLinuxAcpWorkbenchV1", "sessionStorage",
    "addEventListener", "removeEventListener", "dispatchEvent", "CustomEvent"]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  globalThis.sessionStorage = fakeStorage();
  globalThis.__codexLinuxAcpTurnPicker = picker;
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  globalThis.addEventListener = (name, fn) => listeners.set(name, fn);
  globalThis.removeEventListener = (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); };
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options?.detail; } };
  globalThis.dispatchEvent = (event) => { listeners.get(event.type)?.(event); };
  try {
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const node = fakeNode();
    const element = components.council({ threadId: "thread-samemount", surface: "council",
      requestPath: ":codex-acp-council:first" });
    element.props.ref(node);
    const cleanup = React.effect();
    assert.equal(calls.length, 1, "the first mount renders");
    cleanup();
    acpWorkbenchRuntimeFactory().markClosed("thread-samemount", "council");
    const node2 = fakeNode();
    const element2 = components.council({ threadId: "thread-samemount", surface: "council",
      requestPath: ":codex-acp-council:first" });
    element2.props.ref(node2);
    const closedMount = React.effect();
    assert.equal(calls.length, 1, "the closed mount stays empty");
    // The explicit-open event arrives on the SAME mounted closed region:
    // no remount, but the surface must appear.
    acpWorkbenchRuntimeFactory().announceOpen("thread-samemount", "council", ":codex-acp-council:fresh-explicit");
    assert.equal(calls.length, 2, "the same closed region mounts on the fresh explicit open");
    closedMount();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    delete globalThis.__codexLinuxAcpWorkbenchClosedV1;
    delete globalThis.__codexLinuxAcpWorkbenchExplicitOpenV1;
  }
});

test("a duplicate announcement after close leaves the close fence intact and the tab closed", () => {
  const fakeNode = () => ({ ownerDocument: { createElement: fakeElement }, children: [],
    appendChild(child) { this.children.push(child); return child; }, querySelector() { return null; } });
  const calls = [];
  const picker = {
    mountTaskPicker(threadId, host, options) { calls.push({ threadId, options }); return () => {}; },
    setTaskPickerOpen(threadId, open) { calls.push({ threadId, open }); return true; },
  };
  const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const listeners = new Map();
  const saved = ["__codexLinuxAcpTurnPicker", "__codexLinuxAcpWorkbenchV1", "sessionStorage",
    "addEventListener", "removeEventListener", "dispatchEvent", "CustomEvent"]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  globalThis.sessionStorage = fakeStorage();
  globalThis.__codexLinuxAcpTurnPicker = picker;
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  globalThis.addEventListener = (name, fn) => listeners.set(name, fn);
  globalThis.removeEventListener = (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); };
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options?.detail; } };
  globalThis.dispatchEvent = (event) => { listeners.get(event.type)?.(event); };
  try {
    const runtime = acpWorkbenchRuntimeFactory();
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const mount = (requestPath) => {
      const node = fakeNode();
      const element = components.council({ threadId: "thread-dupclose", surface: "council", requestPath });
      element.props.ref(node);
      return { node, cleanup: React.effect() || (() => {}) };
    };
    // Explicit open: announce, mount (consumes), expanded.
    runtime.announceOpen("thread-dupclose", "council", ":codex-acp-council:one");
    const opened = mount(":codex-acp-council:one");
    assert.equal(calls.length, 1, "the first open mounts");
    opened.cleanup();
    // Native close stamps the fence.
    runtime.markClosed("thread-dupclose", "council");
    // A repeated background announcement of the already-expanded request
    // arrives: it must not clear the fence.
    const duplicate = runtime.announceOpen("thread-dupclose", "council", ":codex-acp-council:one");
    assert.equal(duplicate.duplicate, true, "duplicate delivery is reported");
    assert.ok(runtime.readClosed("thread-dupclose", "council") > 0, "the close fence survives duplicate delivery");
    const stale = mount(":codex-acp-council:stale-remount");
    assert.equal(calls.length, 1, "the tab does not resurrect after close + duplicate");
    assert.equal(stale.node.children.length, 0, "and its region stays empty");
    stale.cleanup();
    // A fresh explicit open still reopens it.
    runtime.announceOpen("thread-dupclose", "council", ":codex-acp-council:two");
    const fresh = mount(":codex-acp-council:two");
    assert.equal(calls.length, 2, "a fresh explicit open mounts again");
    assert.equal(calls.at(-1).options.open, true, "and starts expanded");
    fresh.cleanup();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    delete globalThis.__codexLinuxAcpWorkbenchClosedV1;
    delete globalThis.__codexLinuxAcpWorkbenchExplicitOpenV1;
    delete globalThis.__codexLinuxAcpWorkbenchExpandedRequestsV1;
  }
});

test("a fresh same-mount open expands a council collapsed before close", () => {
  const fakeNode = () => ({ ownerDocument: { createElement: fakeElement }, children: [],
    appendChild(child) { this.children.push(child); return child; }, querySelector() { return null; } });
  const calls = [];
  const picker = {
    mountTaskPicker(threadId, host, options) { calls.push({ threadId, options }); return () => {}; },
    setTaskPickerOpen(threadId, open) { calls.push({ threadId, open }); return true; },
  };
  const React = { useRef(initial) { return { current: initial }; }, useEffect(fn) { this.effect = fn; } };
  const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
  const listeners = new Map();
  const saved = ["__codexLinuxAcpTurnPicker", "__codexLinuxAcpWorkbenchV1", "sessionStorage",
    "addEventListener", "removeEventListener", "dispatchEvent", "CustomEvent"]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  globalThis.sessionStorage = fakeStorage();
  globalThis.__codexLinuxAcpTurnPicker = picker;
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  globalThis.addEventListener = (name, fn) => listeners.set(name, fn);
  globalThis.removeEventListener = (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); };
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options?.detail; } };
  globalThis.dispatchEvent = (event) => { listeners.get(event.type)?.(event); };
  try {
    const runtime = acpWorkbenchRuntimeFactory();
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const mount = (requestPath) => {
      const node = fakeNode();
      const element = components.council({ threadId: "thread-collapseclose", surface: "council", requestPath });
      element.props.ref(node);
      return { node, cleanup: React.effect() || (() => {}) };
    };
    const opened = mount(":codex-acp-council:first");
    assert.equal(calls[0].options.open, true, "first mount starts expanded");
    calls[0].options.onOpenChange(false); // user collapses
    opened.cleanup();
    runtime.markClosed("thread-collapseclose", "council");
    // The still-mounted closed region reuses the OLD tab request path.
    const closedRegion = mount(":codex-acp-council:first");
    assert.equal(calls.length, 1, "the closed region stays empty");
    // A fresh explicit open arrives on the SAME mounted region: the event's
    // new request path must expand the collapsed council.
    runtime.announceOpen("thread-collapseclose", "council", ":codex-acp-council:fresh");
    assert.equal(calls.length, 2, "the same closed region mounts on the fresh open");
    assert.equal(calls.at(-1).options.open, true, "and starts expanded despite the stored collapse");
    closedRegion.cleanup();
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    delete globalThis.__codexLinuxAcpWorkbenchClosedV1;
    delete globalThis.__codexLinuxAcpWorkbenchExplicitOpenV1;
    delete globalThis.__codexLinuxAcpWorkbenchExpandedRequestsV1;
  }
});

test("the turn picker exposes the remount open state used by the Workbench", () => {
  const picker = acpTurnPickerFactory.toString();
  assert.match(picker, /function mountTaskPicker\(taskId, node, options\)/);
  assert.match(picker, /state\.openByNode\.set\(node, options\.open\)/,
    "the first open is scoped to the Workbench mount");
  assert.match(picker, /state\.openListeners\.set\(node, options\.onOpenChange\)/,
    "the picker reports explicit disclosure changes back to the Workbench");
  assert.match(picker, /state\.openListeners\.get\(node\)/,
    "manual toggle events reach the persistent Workbench state");
});

test("the Workbench tab component marks the council copy so the picker cap is lifted", () => {
  const mounted = [];
  const released = [];
  const fakeNode = {
    ownerDocument: { createElement: fakeElement },
    children: [],
    appendChild(child) { this.children.push(child); return child; },
    querySelector() { return null; },
  };
  globalThis.__codexLinuxAcpWorkbenchV1 = acpWorkbenchRuntimeFactory();
  globalThis.__codexLinuxAcpTurnPicker = {
    mountTaskPicker(threadId, host) {
      mounted.push({ threadId, host });
      return () => released.push(host);
    },
  };
  try {
    const effects = [];
    const React = {
      useRef(initial) { return { current: initial }; },
      useEffect(fn) { effects.push(fn); },
    };
    const jsxRuntime = { jsx: (type, props) => ({ type, props }) };
    const components = acpWorkbenchComponentFactory(jsxRuntime, React);
    const element = components.council({ threadId: "thread-9", surface: "council" });
    element.props.ref(fakeNode);
    const cleanup = effects[0]();
    assert.equal(mounted.length, 1);
    assert.equal(mounted[0].threadId, "thread-9");
    // The Workbench copy is marked, so the picker lifts its disclosure cap.
    assert.equal(mounted[0].host.getAttribute("data-codex-acp-workbench"), "");
    cleanup();
    assert.equal(released.length, 1);
  } finally {
    delete globalThis.__codexLinuxAcpTurnPicker;
    delete globalThis.__codexLinuxAcpWorkbenchV1;
  }
});

test("the council picker lifts its disclosure cap only in the Workbench", () => {
  const picker = acpTurnPickerFactory.toString();
  assert.match(picker, /\[data-codex-acp-turn-picker\]\[data-codex-acp-workbench\]>details\{max-block-size:none;overflow:visible\}/);
  // The composer copy keeps the cap that keeps the council a small popover.
  assert.match(picker, /\[data-codex-acp-turn-picker\] details\{[^}]*max-block-size:min\(52dvh,34rem\)/);
});

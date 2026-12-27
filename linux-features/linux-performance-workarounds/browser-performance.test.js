"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { patchBreaksJavaScriptSyntax } = require("../../scripts/patches/lib/javascript-syntax.js");
const {
  HIDDEN_SECONDARY_PANE_ASSET_NEEDLES,
  SOFTWARE_COMPOSITING_CHANNEL,
  SOFTWARE_REDRAW_GUARD_MARKER,
  applyBrowserSoftwareCompositingStatusPatch,
  applyBrowserSoftwareRedrawGuardPatch,
  applyHiddenSecondaryPanePatch,
  codexLinuxIsSoftwareCompositing,
  createBrowserSoftwareRedrawGuardSource,
  matchesHiddenSecondaryPaneContract,
  patchAnnotationMutationScans,
  patchAnnotationSurfaceObserver,
  patchBrowserRuntimeSnapshots,
  patchBrowserSoftwareCompositingStatus,
  patchBrowserSoftwareRedrawGuard,
  patchHiddenSecondaryPane,
} = require("./browser-performance.js");

const transport = [
  "function send(guest,message){var view,payload;let connection=connections.get(guest);if(!connection){",
  'if(message.type==="browser-sidebar-runtime-sync"||message.type==="browser-sidebar-runtime-capture-text-selection")pending.push(message);return}',
  'connection.current()&&(view=connection.view,"browser-site-annotation-feature-preview"===(payload=message).type?view.previewAnnotation(payload.preview):view.receiveAnnotationMessage(payload)).catch(()=>connection.dispose())}',
].join("");

function transportFixture() {
  const connections = new WeakMap();
  const sent = [];
  const pending = [];
  const guest = { capturing: false, isBeingCaptured() { return this.capturing; } };
  const patched = patchBrowserRuntimeSnapshots(transport);
  assert.ok(patched);
  const send = vm.runInNewContext(`${patched};send`, { connections, pending, require, structuredClone });
  const connect = () => {
    const connection = {
      active: true,
      current() { return this.active; },
      dispose() { this.active = false; },
      view: {
        async receiveAnnotationMessage(message) { sent.push(structuredClone(message)); },
        async previewAnnotation(preview) { sent.push(preview); },
      },
    };
    connections.set(guest, connection);
    return connection;
  };
  return { connect, guest, pending, sent, send: message => send(guest, message) };
}

function browseSnapshot() {
  return {
    type: "browser-sidebar-runtime-sync", interactionMode: "browse", comments: [], intlConfig: { locale: "en-US" },
    isAgentControllingBrowser: false, isTweaksEditorOpen: false, isOriginalViewEnabled: false, zoomPercent: 100,
  };
}

test("Browser snapshots deduplicate ordinary browsing on one live connection", () => {
  const { connect, pending, sent, send } = transportFixture();
  const first = browseSnapshot();
  send(first);
  assert.equal(pending.length, 1);
  const connection = connect();
  send(first);
  send(browseSnapshot());
  assert.equal(sent.length, 1);
  first.intlConfig.locale = "en-GB";
  send(first);
  assert.equal(sent.at(-1).intlConfig.locale, "en-GB");
  assert.equal(sent.length, 2);
  connection.active = false;
  send(first);
  assert.equal(sent.length, 2);
  connection.active = true;
  send(first);
  assert.equal(sent.length, 3);
  connect();
  send(first);
  assert.equal(sent.length, 4);
});

test("Browser snapshots keep commands and active annotation, browser-use and capture updates", () => {
  const { connect, guest, sent, send } = transportFixture();
  connect();
  const first = browseSnapshot();
  send(first);
  send({ type: "browser-sidebar-runtime-close-editor" });
  send(first);
  send({ type: "browser-site-annotation-feature-preview", preview: "preview" });
  send(first);
  assert.equal(sent.length, 5);
  assert.equal(sent[3], "preview");
  for (const change of [
    { interactionMode: "comment" },
    { comments: [{}] },
    { activeDesignChange: {} },
    { isTweaksEditorOpen: true },
    { isOriginalViewEnabled: true },
    { isAgentControllingBrowser: true },
  ]) {
    const count = sent.length;
    send({ ...first, ...change });
    send({ ...first, ...change });
    assert.equal(sent.length, count + 2);
  }
  guest.capturing = true;
  const count = sent.length;
  send(first);
  send(first);
  assert.equal(sent.length, count + 2);
});

const surfaceRegistry = [
  "function setup(document,report){const surfaces=new Map;const surfaceApi=document.surfaceApi;",
  'let attach=e=>{let host=e.element,item={options:e};return surfaces.set(host,item),report("surfaces"),notify(item,"registered"),{dispose(){release(item)}}};',
  'Reflect.defineProperty(surfaceApi,"registerSurface",{configurable:!0,value:attach});',
  'let cleanup=()=>{for(let item of surfaces.values())release(item);observer.disconnect(),document.removeEventListener("cleanup",cleanup)};',
  'document.addEventListener("cleanup",cleanup);',
  "let observer=new MutationObserver(()=>{for(let item of surfaces.values())connected(item.options.element)||release(item)});return observer.observe(document,{childList:!0,subtree:!0}),!0;",
  'function connected(host){return host.connected}function release(item){surfaces.delete(item.options.element),notify(item,"disposed")}',
  "function notify(item,event){document.notifications.push(event)} }",
].join("");

test("Browser annotation surface observation is lazy and releases disconnected surfaces", () => {
  const observers = [];
  const listeners = new Map();
  const document = {
    notifications: [], surfaceApi: {},
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type) { listeners.delete(type); },
  };
  class MutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target) { assert.equal(target, document); this.active = true; }
    disconnect() { this.active = false; }
  }
  const patched = patchAnnotationSurfaceObserver(surfaceRegistry);
  assert.ok(patched);
  const setup = vm.runInNewContext(`${patched};setup`, { MutationObserver });
  assert.equal(setup(document, () => {}), true);
  assert.equal(typeof document.surfaceApi.registerSurface, "function");
  assert.equal(observers.length, 0);
  const first = { connected: true };
  document.surfaceApi.registerSurface({ element: first });
  const second = document.surfaceApi.registerSurface({ element: { connected: true } });
  assert.equal(observers.length, 1);
  assert.equal(observers[0].active, true);
  first.connected = false;
  observers[0].callback();
  assert.equal(observers[0].active, true);
  assert.equal(document.notifications.at(-1), "disposed");
  second.dispose();
  assert.equal(observers[0].active, false);
  document.surfaceApi.registerSurface({ element: { connected: true } });
  assert.equal(observers.length, 2);
  listeners.get("cleanup")();
  assert.equal(observers[1].active, false);
  assert.equal(listeners.size, 0);
});

const annotationDetector = [
  "function install(document,track,finish){let options={childList:!0,subtree:!0,attributes:!0};",
  'let scan=root=>{root.isConnected&&root.ownerDocument===document&&(track(root),root.querySelectorAll("*").forEach(track))};',
  'function collect(records){for(let record of records)if("attributes"===record.type&&record.target instanceof Element)track(record.target);else for(let node of record.addedNodes)node instanceof Element&&scan(node);finish()}',
  'let shadow=event=>{let host=event.composedPath()[0];host instanceof Element&&(scan(host),finish())},observer=new MutationObserver(collect);observer.observe(document,options);',
  "return {deliver:observer.callback,shadow}}",
].join("");

function annotationDetectorFixture(patch = patchAnnotationMutationScans) {
  const document = {};
  const scans = [];
  const tracked = [];
  let deliveries = 0;
  class Element {
    constructor() {
      this.ownerDocument = document;
      this.isConnected = true;
      this.parentElement = null;
      this.children = [];
    }
    append(child) {
      if (child.parentElement) {
        const siblings = child.parentElement.children;
        siblings.splice(siblings.indexOf(child), 1);
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    querySelectorAll(selector) {
      assert.equal(selector, "*");
      scans.push(this);
      function descend(node) { return node.children.flatMap(child => [child, ...descend(child)]); }
      return descend(this);
    }
  }
  class MutationObserver {
    constructor(callback) { this.callback = callback; }
    observe() {}
  }
  const source = patch(annotationDetector);
  assert.ok(source);
  const install = vm.runInNewContext(`${source};install`, { Element, MutationObserver });
  return {
    ...install(document, node => tracked.push(node), () => { deliveries++; }),
    Element, scans, tracked, deliveries: () => deliveries,
  };
}

function addedNodes(...nodes) { return { type: "childList", addedNodes: nodes }; }

test("Browser annotation mutations scan one subtree per overlapping burst", () => {
  const baseline = annotationDetectorFixture(source => source);
  const patched = annotationDetectorFixture();
  for (const fixture of [baseline, patched]) {
    for (let burst = 0; burst < 80; burst++) {
      const outer = new fixture.Element();
      const middle = outer.append(new fixture.Element());
      const inner = middle.append(new fixture.Element());
      fixture.deliver([addedNodes(inner), addedNodes(outer, middle), addedNodes(middle, outer)]);
    }
  }
  assert.equal(baseline.scans.length, 400);
  assert.equal(patched.scans.length, 80);
  assert.equal(patched.tracked.length, 240);
  assert.equal(patched.deliveries(), 80);
});

test("Browser annotation mutations preserve moved and separate additions, attributes, and shadow discovery", () => {
  const { Element, deliver, shadow, scans, tracked, deliveries } = annotationDetectorFixture();
  const outer = new Element();
  const covered = outer.append(new Element());
  const movedOut = outer.append(new Element());
  const movedIn = new Element();
  const otherHost = new Element();
  const shadowChild = new Element();
  otherHost.shadowRoot = { children: [shadowChild] };
  const disconnected = new Element();
  disconnected.isConnected = false;
  const adopted = new Element();
  adopted.ownerDocument = {};
  const attributeOnly = new Element();
  const records = [
    addedNodes(covered, movedOut, shadowChild, disconnected, adopted, movedIn),
    { type: "attributes", target: attributeOnly },
    addedNodes(outer, otherHost),
  ];
  new Element().append(movedOut);
  outer.append(movedIn);
  deliver(records);
  assert.deepEqual(scans, [movedOut, shadowChild, outer, otherHost]);
  assert.deepEqual(tracked, [movedOut, shadowChild, attributeOnly, outer, covered, movedIn, otherHost]);
  deliver([addedNodes(covered), { type: "attributes", target: covered }]);
  assert.equal(scans.at(-1), covered);
  assert.deepEqual(tracked.slice(-2), [covered, covered]);
  deliver([addedNodes()]);
  assert.equal(deliveries(), 3);
  shadow({ composedPath: () => [otherHost] });
  assert.equal(scans.at(-1), otherHost);
  assert.equal(deliveries(), 4);
});

test("Browser performance patches skip duplicate, drifted and already patched contracts", () => {
  for (const [patch, source, needle] of [
    [patchBrowserRuntimeSnapshots, transport, "receiveAnnotationMessage"],
    [patchAnnotationSurfaceObserver, surfaceRegistry, '"disposed"'],
    [patchAnnotationMutationScans, annotationDetector, "composedPath"],
    [patchBrowserSoftwareCompositingStatus, softwareCompositingMainFixture, "getGPUFeatureStatus"],
    [patchBrowserSoftwareRedrawGuard, browserPreloadFixture, "codex_desktop:connect-browser-page"],
  ]) {
    const patched = patch(source);
    assert.ok(patched);
    assert.equal(patch(patched), null);
    assert.equal(patch(source + source), null);
    assert.equal(patch(source.replace(needle, "contractDrift")), null);
  }
});

const softwareCompositingMainFixture = [
  'function checkBackdrop(){return "enabled"===tP.app.getGPUFeatureStatus().gpu_compositing}',
  'function bindGuest(t){eux.has(t)||(eux.add(t),t.on("ipc-message-sync",(e,r)=>{if("codex_desktop:get-browser-annotation-api-policy"===r){e.returnValue={enabled:!0}}}))}',
].join("\n");

const browserPreloadFixture = [
  'const { ipcRenderer } = require("electron");',
  'ipcRenderer.postMessage("codex_desktop:connect-browser-page", void 0, []);',
  'ipcRenderer.sendSync("codex_desktop:get-browser-annotation-api-policy");',
  "//# sourceMappingURL=browser-page-preload.js.map",
].join("\n");

const hiddenSecondaryPaneFixture = [
  "function renderSecondary(a,f,L,gl,p,o,mU){",
  "let b,I,D=a.standalone||f&&!a.open;",
  "b=(0,o.jsx)(p.X,{view:gl,getInput:()=>({...a,hasStrip:!1,hidden:D})});",
  'let t=L,n=f,r=D;I=n?(0,o.jsx)(mU.Y,{mode:r?"hidden":"visible",children:t}):!r&&t;',
  "return {hidden:D,rendered:I};}",
  "function renderFallback(Q,eo,Z,e2,o,tI){",
  'let e5=Q&&!eo,k=Z?(0,o.jsx)(tI.Y,{mode:e5?"visible":"hidden",children:e2}):!eo&&e2;',
  "return k;}",
].join("\n");

test("Browser software compositing IPC reports software vs hardware accurately without breaking policy IPC", () => {
  assert.equal(codexLinuxIsSoftwareCompositing({ getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }) }), false);
  assert.equal(codexLinuxIsSoftwareCompositing({ getGPUFeatureStatus: () => ({ gpu_compositing: "enabled_on" }) }), false);
  assert.equal(codexLinuxIsSoftwareCompositing({ getGPUFeatureStatus: () => ({ gpu_compositing: "disabled_software" }) }), true);
  assert.equal(codexLinuxIsSoftwareCompositing({ getGPUFeatureStatus: () => ({ gpu_compositing: "unavailable_off" }) }), true);
  assert.equal(
    codexLinuxIsSoftwareCompositing({
      getGPUFeatureStatus: () => ({}),
      commandLine: { hasSwitch: name => name === "disable-gpu-compositing" },
    }),
    true,
  );
  assert.equal(codexLinuxIsSoftwareCompositing(null), null);
  assert.equal(codexLinuxIsSoftwareCompositing({ getGPUFeatureStatus: () => ({ gpu_compositing: "unknown" }) }), null);
  assert.equal(codexLinuxIsSoftwareCompositing({
    getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
    commandLine: { hasSwitch: name => name === "disable-gpu-compositing" },
  }), true);

  const renamed = softwareCompositingMainFixture
    .replace(/\btP\b/g, "elMod")
    .replace(/\beux\b/g, "seenSet");
  const patched = patchBrowserSoftwareCompositingStatus(renamed);
  assert.ok(patched);
  assert.doesNotThrow(() => new Function(patched));

  let status = { gpu_compositing: "disabled_software" };
  let syncListener = null;
  const guest = {
    on(event, fn) {
      if (event === "ipc-message-sync") syncListener = fn;
    },
  };
  const context = {
    elMod: { app: { getGPUFeatureStatus: () => status, commandLine: { hasSwitch: () => false } } },
    seenSet: new WeakSet(),
  };
  vm.runInNewContext(`${patched}\nbindGuest(guest);`, { ...context, guest });
  assert.equal(typeof syncListener, "function");

  const swEvent = { returnValue: null };
  syncListener(swEvent, SOFTWARE_COMPOSITING_CHANNEL);
  assert.equal(swEvent.returnValue, true);

  status = { gpu_compositing: "enabled" };
  const hwEvent = { returnValue: null };
  syncListener(hwEvent, SOFTWARE_COMPOSITING_CHANNEL);
  assert.equal(hwEvent.returnValue, false);

  const policyEvent = { returnValue: null };
  syncListener(policyEvent, "codex_desktop:get-browser-annotation-api-policy");
  assert.deepEqual({ ...policyEvent.returnValue }, { enabled: true });
});

function createRedrawGuardHarness({
  softwareCompositing, userActivation = false, visibilityState = "visible",
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  const intervals = new Map();
  const windowCaptureListeners = new Map();
  const windowBubbleListeners = new Map();
  const documentListeners = new Map();
  const videos = [];
  const animations = [];
  let pointElements = [];

  function addListener(map, type, fn) {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  }

  function dispatch(map, type, event) {
    for (const fn of map.get(type) || []) fn(event);
  }

  function makeElement(tagName, { attrs = {}, className = "", parent = null, videosInside = [] } = {}) {
    return {
      tagName,
      className,
      parentElement: parent,
      parentNode: parent,
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null; },
      hasAttribute(name) { return Object.prototype.hasOwnProperty.call(attrs, name); },
      removeAttribute(name) { delete attrs[name]; },
      querySelectorAll(selector) { return selector === "video" ? videosInside : []; },
    };
  }

  function makeVideo(overrides = {}) {
    const attrs = overrides.autoplay ? { autoplay: "" } : {};
    const video = {
      ...makeElement("VIDEO", { attrs }),
      muted: true,
      defaultMuted: false,
      volume: 1,
      loop: false,
      autoplay: Boolean(overrides.autoplay),
      paused: false,
      srcObject: null,
      pauseCalls: 0,
      pause() {
        this.paused = true;
        this.pauseCalls += 1;
      },
      play() {
        this.paused = false;
        dispatch(documentListeners, "play", { type: "play", target: this });
        dispatch(documentListeners, "playing", { type: "playing", target: this });
      },
      playAsync() {
        this.paused = false;
        return new Promise(resolve => {
          setImmediate(() => {
            if (!this.paused) dispatch(documentListeners, "play", { type: "play", target: this });
            if (!this.paused) dispatch(documentListeners, "playing", { type: "playing", target: this });
            resolve();
          });
        });
      },
      ...overrides,
    };
    videos.push(video);
    return video;
  }

  function makeAnimation(iterations, playState = "running") {
    return {
      playState,
      pauseCalls: 0,
      effect: { getTiming: () => ({ iterations }) },
      pause() {
        this.playState = "paused";
        this.pauseCalls += 1;
      },
    };
  }

  const document = {
    readyState: "complete",
    visibilityState,
    activeElement: null,
    addEventListener(type, fn) { addListener(documentListeners, type, fn); },
    removeEventListener(type, fn) {
      documentListeners.set(type, (documentListeners.get(type) || []).filter(listener => listener !== fn));
    },
    querySelectorAll(selector) { return selector === "video" ? videos : []; },
    getAnimations() { return animations; },
    elementsFromPoint() { return pointElements; },
  };
  const window = {
    addEventListener(type, fn, capture) {
      addListener(capture ? windowCaptureListeners : windowBubbleListeners, type, fn);
    },
  };
  const sandbox = {
    globalThis: null,
    window,
    document,
    navigator: { userActivation: { hasBeenActive: userActivation } },
    require(name) {
      if (name === "electron") {
        return {
          ipcRenderer: {
            sendSync(channel) {
              assert.equal(channel, SOFTWARE_COMPOSITING_CHANNEL);
              return typeof softwareCompositing === "function" ? softwareCompositing() : softwareCompositing;
            },
          },
        };
      }
      throw new Error(`unexpected require: ${name}`);
    },
    Date,
    Set,
    WeakMap,
    WeakSet,
    Number,
    Boolean,
    Promise,
    queueMicrotask,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    setInterval(fn, delay) {
      const id = intervals.size + 1;
      intervals.set(id, { fn, delay });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
  };
  sandbox.globalThis = sandbox;

  const guardSource = createBrowserSoftwareRedrawGuardSource();
  assert.doesNotThrow(() => new Function(guardSource));
  vm.runInNewContext(guardSource, sandbox);

  const flushMicrotasks = () => Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve());

  return {
    sandbox,
    document,
    windowListeners: windowCaptureListeners,
    windowBubbleListeners,
    documentListeners,
    videos,
    animations,
    intervals,
    makeElement,
    makeVideo,
    makeAnimation,
    setPointElements(list) { pointElements = list; },
    async emitWindow(type, event, targetAction, { stopPropagation = false } = {}) {
      const ev = { type, ...event };
      dispatch(windowCaptureListeners, type, ev);
      // Blink runs a microtask checkpoint between native event listeners (before target onclick).
      await flushMicrotasks();
      if (typeof targetAction === "function") targetAction(ev);
      await flushMicrotasks();
      if (!stopPropagation) {
        dispatch(windowBubbleListeners, type, ev);
        await flushMicrotasks();
      }
    },
    emitDocument(type, event) { dispatch(documentListeners, type, { type, ...event }); },
    flushMicrotasks,
    waitNextTask() { return new Promise(resolve => setTimeout(resolve, 10)); },
  };
}

test("Browser software redraw guard stays completely inactive under hardware compositing", () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: false });
  assert.equal(harness.windowListeners.size, 0);
  assert.equal(harness.documentListeners.size, 0);
  const video = harness.makeVideo({ muted: true, autoplay: true, loop: true });
  video.play();
  assert.equal(video.paused, false);
  assert.equal(video.pauseCalls, 0);
});

test("Browser software redraw guard retries unknown status while selected and suspends checks when hidden", () => {
  let status;
  let queries = 0;
  const timers = new Set();
  const harness = createRedrawGuardHarness({
    visibilityState: "hidden", softwareCompositing: () => { queries += 1; return status; },
    setTimer(callback) { timers.add(callback); return callback; },
    clearTimer(callback) { timers.delete(callback); },
  });
  assert.equal(queries, 0);
  assert.equal(harness.sandbox[SOFTWARE_REDRAW_GUARD_MARKER], "checking");
  harness.document.visibilityState = "visible";
  harness.emitDocument("visibilitychange", { isTrusted: false });
  assert.equal(queries, 0);
  harness.emitDocument("visibilitychange", { isTrusted: true });
  assert.equal(harness.intervals.size, 0);
  harness.document.visibilityState = "hidden";
  harness.emitDocument("visibilitychange", { isTrusted: true });
  assert.equal(timers.size, 0);
  status = null;
  harness.document.visibilityState = "visible";
  harness.emitDocument("visibilitychange", { isTrusted: true });
  assert.equal(queries, 2);
  status = true;
  const [retry] = timers;
  timers.delete(retry);
  retry();
  assert.equal(harness.sandbox[SOFTWARE_REDRAW_GUARD_MARKER], "active");
  assert.equal(harness.intervals.size, 1);
  harness.emitDocument("visibilitychange", { isTrusted: true });
  assert.equal(queries, 3);
});

test("Browser software redraw guard rechecks playback changes while visible and preserves media streams", async () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true });
  const unnoticed = harness.makeVideo({ muted: false, paused: true });
  const deliberate = harness.makeVideo({ muted: true, paused: true });
  const stream = harness.makeVideo({ muted: true, paused: true, srcObject: {} });
  const detached = harness.makeVideo({ muted: false, paused: true, isConnected: true });
  unnoticed.play();
  stream.play();
  detached.play();
  await harness.emitWindow("click", { isTrusted: true, target: deliberate }, () => deliberate.play());
  assert.equal(unnoticed.paused, false);
  unnoticed.loop = true; // No volumechange or playing event follows this assignment.
  detached.loop = true;
  detached.isConnected = false;
  const [sweep] = harness.intervals.values();
  sweep.fn();
  assert.equal(unnoticed.paused, true);
  assert.equal(deliberate.paused, false);
  assert.equal(stream.paused, false);
  assert.equal(detached.paused, false);

  harness.document.visibilityState = "hidden";
  harness.emitDocument("visibilitychange", {});
  const hidden = harness.makeVideo({ paused: true });
  hidden.play();
  assert.equal(hidden.paused, false);
  harness.document.visibilityState = "visible";
  harness.emitDocument("visibilitychange", {});
  assert.equal(hidden.paused, true);
});

test("Browser software redraw guard pauses recurrent decoration and preserves finite controls and scrolling", async () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true });
  harness.document.timeline = {};
  function fixture({ interactive = false, scrolling = false } = {}) {
    const animation = Object.assign(harness.makeAnimation(1), {
      animationName: "decoration",
      timeline: scrolling ? {} : harness.document.timeline,
    });
    const target = {
      closest(selector) { return selector === '[aria-hidden="true"]' || interactive ? this : null; },
      getAnimations() { return [animation]; },
    };
    return { animation, target };
  }
  function start({ target }) {
    harness.emitDocument("animationstart", { target, isTrusted: true, animationName: "decoration" });
  }
  const decoration = fixture();
  const control = fixture({ interactive: true });
  const scrolling = fixture({ scrolling: true });
  const once = fixture();
  start(once);
  for (let i = 0; i < 2; i++) start(decoration);
  assert.equal(decoration.animation.pauseCalls, 0);
  start(decoration);
  for (let i = 0; i < 3; i++) {
    start(control);
    start(scrolling);
  }
  assert.equal(decoration.animation.pauseCalls, 1);
  assert.equal(once.animation.pauseCalls, 0);
  assert.equal(control.animation.pauseCalls, 0);
  assert.equal(scrolling.animation.pauseCalls, 0);

  const duringInput = fixture();
  await harness.emitWindow("wheel", { isTrusted: true, target: duringInput.target });
  for (let i = 0; i < 3; i++) start(duringInput);
  assert.equal(duringInput.animation.pauseCalls, 0);
});

test("Browser software redraw guard stops unattended video/infinite animations while preserving intentional playback", async () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: false });

  // Unattended muted feed video and looping GIF-video are paused and autoplay stripped.
  const feedVideo = harness.makeVideo({ muted: true, autoplay: true });
  const gifVideo = harness.makeVideo({ muted: false, loop: true, autoplay: true });
  // Live WebRTC stream and intentional unmuted non-looping playback are preserved.
  const liveStreamVideo = harness.makeVideo({ muted: true, srcObject: { id: "stream-1" } });
  const intentionalUnmutedVideo = harness.makeVideo({ muted: false, volume: 0.8, loop: false, autoplay: false });

  feedVideo.play();
  gifVideo.play();
  liveStreamVideo.play();
  intentionalUnmutedVideo.play();

  assert.equal(feedVideo.paused, true);
  assert.equal(feedVideo.autoplay, false);
  assert.equal(gifVideo.paused, true);
  assert.equal(liveStreamVideo.paused, false);
  assert.equal(intentionalUnmutedVideo.paused, false);

  // Untrusted clicks and unrelated tweet Like clicks/scroll keys do NOT unlock feedVideo.
  const article = harness.makeElement("ARTICLE", { videosInside: [feedVideo] });
  const likeButton = harness.makeElement("BUTTON", { attrs: { "aria-label": "Like" }, parent: article });
  await harness.emitWindow("click", { isTrusted: false, target: feedVideo, composedPath: () => [feedVideo] });
  await harness.emitWindow("click", { isTrusted: true, target: likeButton, clientX: 20, clientY: 20 });
  await harness.emitWindow("keydown", { isTrusted: true, key: "ArrowDown", target: likeButton });
  feedVideo.play();
  assert.equal(feedVideo.paused, true);

  // Clicking a transparent overlay positioned over feedVideo unlocks intentional playback.
  const overlay = harness.makeElement("DIV", { parent: article });
  harness.setPointElements([overlay, feedVideo]);
  await harness.emitWindow("pointerdown", { isTrusted: true, target: overlay, clientX: 120, clientY: 240 });
  feedVideo.play();
  assert.equal(feedVideo.paused, false);

  // Clicking an explicit media play button inside the player container unlocks gifVideo.
  harness.setPointElements([]);
  const playerBox = harness.makeElement("DIV", {
    attrs: { "data-testid": "videoPlayer" },
    parent: article,
    videosInside: [gifVideo],
  });
  const playButton = harness.makeElement("BUTTON", {
    attrs: { "data-testid": "playButton", "aria-label": "Play" },
    parent: playerBox,
  });
  await harness.emitWindow("click", { isTrusted: true, target: playButton });
  gifVideo.play();
  assert.equal(gifVideo.paused, false);

  // A local control can unmute and start its paired video.
  const unmutedLater = harness.makeVideo({ muted: true, autoplay: true });
  unmutedLater.play();
  assert.equal(unmutedLater.paused, true);
  const audioBox = harness.makeElement("DIV", { parent: article, videosInside: [unmutedLater] });
  const customUnmute = harness.makeElement("BUTTON", { attrs: { "aria-label": "Unmute" }, parent: audioBox });
  await harness.emitWindow("click", { isTrusted: true, target: customUnmute });
  unmutedLater.muted = false;
  unmutedLater.volume = 1;
  harness.emitDocument("volumechange", { target: unmutedLater });
  unmutedLater.play();
  assert.equal(unmutedLater.paused, false);

  // Infinite CSS/Web animations are paused while finite animations & transitions stay running.
  const spinner = harness.makeAnimation(Infinity);
  const transition = harness.makeAnimation(1);
  const finite = harness.makeAnimation(3);
  harness.animations.push(spinner, transition, finite);
  harness.emitDocument("animationstart", { target: { getAnimations: () => [spinner, transition] } });
  harness.emitDocument("visibilitychange", {});
  assert.equal(spinner.playState, "paused");
  assert.equal(transition.playState, "running");
  assert.equal(finite.playState, "running");
});

test("Browser software redraw guard stops late script animations within one bounded sweep", () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true });
  assert.equal(harness.intervals.size, 1);
  const [sweep] = harness.intervals.values();
  assert.ok(sweep.delay >= 1000 && sweep.delay <= 5000);

  // Element.animate() after load: no load, animationstart or visibility event follows.
  const lateSpinner = harness.makeAnimation(Infinity);
  const lateFinite = harness.makeAnimation(3);
  harness.animations.push(lateSpinner, lateFinite);
  sweep.fn();
  assert.equal(lateSpinner.playState, "paused");
  assert.equal(lateFinite.playState, "running");
  assert.equal(lateFinite.pauseCalls, 0);
  lateSpinner.playState = "running";
  sweep.fn();
  assert.equal(lateSpinner.playState, "paused");

  // Repeated visibility events keep one timer, and a hidden page keeps none.
  harness.emitDocument("visibilitychange", {});
  assert.equal(harness.intervals.size, 1);
  harness.document.visibilityState = "hidden";
  harness.emitDocument("visibilitychange", {});
  assert.equal(harness.intervals.size, 0);
  harness.document.visibilityState = "visible";
  harness.emitDocument("visibilitychange", {});
  assert.equal(harness.intervals.size, 1);

  assert.equal(createRedrawGuardHarness({ softwareCompositing: false }).intervals.size, 0);
});

test("Browser software redraw guard blocks programmatic video during unrelated clicks and typing", async () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: true });
  const body = harness.makeElement("BODY");
  const unrelated = harness.makeElement("BUTTON", {
    attrs: { "aria-controls": "post-details" }, parent: body,
  });
  const typing = harness.makeElement("INPUT", {
    attrs: { "aria-controls": "editor-video" }, parent: body,
  });
  harness.document.activeElement = typing;

  for (const [type, event] of [
    ["click", { target: unrelated }],
    ["keydown", { target: typing, key: "k", code: "KeyK" }],
    ["keydown", { target: typing, key: " ", code: "Space" }],
  ]) {
    const muted = harness.makeVideo({ paused: true });
    const loop = harness.makeVideo({ paused: true, muted: false, loop: true });
    const autoplay = harness.makeVideo({ paused: true, muted: false, autoplay: true });
    const audible = harness.makeVideo({ paused: true, muted: false });
    const details = harness.makeElement("DIV", { parent: body, videosInside: [muted] });
    harness.document.getElementById = id => id === "editor-video" ? muted : details;
    await harness.emitWindow(type, { isTrusted: true, ...event }, () => {
      muted.play();
      loop.play();
      autoplay.play();
      audible.play();
    });
    assert.equal(muted.paused, true, type);
    assert.equal(loop.paused, true, type);
    assert.equal(autoplay.paused, true, type);
    assert.equal(autoplay.autoplay, false, type);
    autoplay.play();
    assert.equal(autoplay.paused, true, "removing autoplay must not unlock a script retry");
    assert.equal(audible.paused, false, "ordinary audible playback stays available");
  }
});

test("Browser software redraw guard allows direct-sibling Play in a section or article", async () => {
  for (const tag of ["SECTION", "ARTICLE", "BODY"]) {
    const harness = createRedrawGuardHarness({ softwareCompositing: true });
    const videos = [];
    const container = harness.makeElement(tag, { videosInside: videos });
    const play = harness.makeElement("BUTTON", { parent: container });
    const video = harness.makeVideo({ paused: true, loop: true, parentElement: container });
    const unrelated = harness.makeVideo({ paused: true, loop: true });
    videos.push(video);

    await harness.emitWindow("click", { isTrusted: true, target: play }, () => {
      video.play();
      unrelated.play();
    });
    assert.equal(video.paused, tag === "BODY", tag);
    assert.equal(unrelated.paused, true, tag);
  }
});

test("Browser software redraw guard resolves a unique video among multiple aria-controls references", async () => {
  for (const ambiguous of [false, true]) {
    const harness = createRedrawGuardHarness({ softwareCompositing: true });
    const video = harness.makeVideo({ paused: true, loop: true });
    const other = harness.makeVideo({ paused: true, loop: true });
    const captions = harness.makeElement("DIV");
    const control = harness.makeElement("BUTTON", {
      attrs: { "aria-controls": ambiguous ? "clip captions second-clip" : "captions clip" },
      parent: harness.makeElement("BODY"),
    });
    const byId = { clip: video, captions, "second-clip": other };
    control.getRootNode = () => ({ getElementById: id => byId[id] });
    await harness.emitWindow("click", { isTrusted: true, target: control }, () => {
      video.play();
      other.play();
    });
    assert.equal(video.paused, ambiguous);
    assert.equal(other.paused, true);
  }
});

test("Browser software redraw guard follows a Play icon's enclosing explicit video link", async () => {
  for (const delayed of [false, true]) {
    const harness = createRedrawGuardHarness({ softwareCompositing: true });
    const body = harness.makeElement("BODY");
    const unrelated = harness.makeVideo({ paused: true, loop: true });
    const video = harness.makeVideo({ paused: true, loop: true });
    const toolbar = harness.makeElement("DIV", { parent: body, videosInside: delayed ? [unrelated] : [] });
    const button = harness.makeElement("BUTTON", { parent: toolbar, attrs: { "aria-controls": "clip" } });
    const icon = harness.makeElement("SPAN", { parent: button, attrs: { "data-testid": "play-icon" } });
    harness.document.getElementById = id => id === "clip" ? video : null;

    await harness.emitWindow("click", { isTrusted: true, target: icon }, () => {
      unrelated.play();
      if (!delayed) video.play();
    });
    if (delayed) {
      await harness.waitNextTask();
      video.play();
    }
    assert.equal(video.paused, false);
    assert.equal(unrelated.paused, true);
  }
});

test("Browser software redraw guard pairs nested icon and localized controls with their local player", async () => {
  for (const [label, className] of [["", ""], ["Abspielen", ""], ["Abspielen", "vjs-play-control"]]) {
    const harness = createRedrawGuardHarness({ softwareCompositing: true });
    const body = harness.makeElement("BODY");
    const localVideos = [];
    const player = harness.makeElement("DIV", { parent: body, videosInside: localVideos });
    const bar = harness.makeElement("DIV", { parent: player });
    const frame = harness.makeElement("DIV", { parent: player });
    const button = harness.makeElement("BUTTON", { attrs: { "aria-label": label }, className, parent: bar });
    const video = harness.makeVideo({ paused: true, loop: true, parentElement: frame });
    const unrelated = harness.makeVideo({ paused: true, loop: true, parentElement: body });
    localVideos.push(video);
    await harness.emitWindow("click", { isTrusted: true, target: button }, () => {
      video.play();
      unrelated.play();
    });
    assert.equal(video.paused, false, className || label || "plain icon");
    assert.equal(unrelated.paused, true);

    // Two local videos leave a plain or semantic control ambiguous.
    const second = harness.makeVideo({ paused: true, loop: true, parentElement: player });
    localVideos.push(second);
    await harness.emitWindow("click", { isTrusted: true, target: button }, () => second.play());
    assert.equal(second.paused, true);
  }
});

test("Browser software redraw guard supports body-focused Play shortcuts for one visible video", async () => {
  for (const [kind, count, visible, modifiers, allowed] of [
    ["single video", 1, true, {}, true],
    ["multiple videos", 2, true, {}, false],
    ["offscreen video", 1, false, {}, false],
    ["modified key", 1, true, { ctrlKey: true }, false],
  ]) {
    const harness = createRedrawGuardHarness({ softwareCompositing: true });
    const body = harness.makeElement("BODY");
    harness.document.body = harness.document.activeElement = body;
    Object.assign(harness.sandbox.window, { innerWidth: 1280, innerHeight: 720 });
    const left = visible ? 20 : 1400;
    const videos = Array.from({ length: count }, () => harness.makeVideo({
      paused: true, loop: true,
      getBoundingClientRect: () => ({ left, right: left + 320, top: 20, bottom: 200, width: 320, height: 180 }),
    }));
    await harness.emitWindow("keydown", { isTrusted: true, target: body, key: "k", code: "KeyK", ...modifiers }, () => {
      videos.forEach(video => video.play());
    });
    for (const video of videos) assert.equal(video.paused, !allowed, kind);
  }
});

test("Browser software redraw guard preserves plain, linked, and keyboard Play controls without unlocking unrelated autoplay", async () => {
  // Case 1: <div><video autoplay loop muted playsinline></video><button onclick="video.play()">Play</button></div>
  // plus a sibling unrelated autoplay video that must stay paused.
  const divHarness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: false });
  const body = divHarness.makeElement("BODY");
  const wrapperVideos = [];
  const wrapper = divHarness.makeElement("DIV", { parent: body, videosInside: wrapperVideos });
  const targetVideo = divHarness.makeVideo({ muted: true, loop: true, autoplay: true, parentElement: wrapper, parentNode: wrapper });
  wrapperVideos.push(targetVideo);
  const unrelatedVideo = divHarness.makeVideo({ muted: true, loop: true, autoplay: true, parentElement: body, parentNode: body });
  await targetVideo.playAsync();
  await unrelatedVideo.playAsync();
  assert.equal(targetVideo.paused, true);
  assert.equal(unrelatedVideo.paused, true);

  // Plain <button> with no aria-label/data-testid (or localized text) clicking targetVideo.play().
  // emitWindow drains microtasks between capture and onclick just like Blink.
  const plainPlayButton = divHarness.makeElement("BUTTON", { parent: wrapper });
  let playTask;
  await divHarness.emitWindow("click", { isTrusted: true, target: plainPlayButton, detail: 1, clientX: 40, clientY: 40 }, () => {
    playTask = Promise.all([targetVideo.playAsync(), unrelatedVideo.playAsync()]);
  });
  await playTask;
  assert.equal(targetVideo.paused, false, "plain Play button inside div keeps video playing after Blink inter-listener microtasks");

  assert.equal(unrelatedVideo.paused, true, "a simultaneous sibling start must stay guarded");
  // Unrelated autoplay video must remain guarded after the Play click.
  await unrelatedVideo.playAsync();
  assert.equal(unrelatedVideo.paused, true, "clicking Play on one video does not unlock unrelated autoplay videos");

  // A body-level localized or icon button names its player explicitly.
  const bodyHarness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: false });
  const directBody = bodyHarness.makeElement("BODY");
  const bodyVideo = bodyHarness.makeVideo({ muted: true, loop: true, autoplay: true, parentElement: directBody, parentNode: directBody });
  const bodyOtherVideo = bodyHarness.makeVideo({ muted: true, loop: true, autoplay: true, parentElement: directBody, parentNode: directBody });
  await bodyVideo.playAsync();
  await bodyOtherVideo.playAsync();
  assert.equal(bodyVideo.paused, true);
  assert.equal(bodyOtherVideo.paused, true);

  // Untrusted synthetic click calling bodyVideo.play() must NOT unlock it.
  bodyHarness.document.getElementById = id => id === "body-player" ? bodyVideo : null;
  const localizedButton = bodyHarness.makeElement("BUTTON", {
    attrs: { "aria-controls": "body-player" }, parent: directBody,
  });
  let untrustedTask;
  await bodyHarness.emitWindow("click", { isTrusted: false, target: localizedButton, detail: 1 }, () => {
    untrustedTask = bodyVideo.playAsync();
  });
  await untrustedTask;
  assert.equal(bodyVideo.paused, true, "untrusted synthetic click does not unlock autoplay video");

  // Genuine click on plain localized button directly in body (even via async microtask handler).
  let bodyPlayTask;
  await bodyHarness.emitWindow("click", { isTrusted: true, target: localizedButton, detail: 1, clientX: 12, clientY: 12 }, () => {
    Promise.resolve().then(() => { bodyPlayTask = bodyVideo.playAsync(); });
  });
  await bodyPlayTask;
  assert.equal(bodyVideo.paused, false, "plain localized Play button directly in body keeps video playing");
  await bodyOtherVideo.playAsync();
  assert.equal(bodyOtherVideo.paused, true, "sibling autoplay video directly in body stays paused");

  // A linked control still works when its handler stops propagation.
  const stopHarness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: false });
  const stopBody = stopHarness.makeElement("BODY");
  const stopVideo = stopHarness.makeVideo({ muted: true, loop: true, autoplay: true, parentElement: stopBody, parentNode: stopBody });
  const stopUnrelated = stopHarness.makeVideo({ muted: true, loop: true, autoplay: true, parentElement: stopBody, parentNode: stopBody });
  await stopVideo.playAsync();
  await stopUnrelated.playAsync();
  stopHarness.document.getElementById = id => id === "stopped-player" ? stopVideo : null;
  const stopBtn = stopHarness.makeElement("BUTTON", {
    attrs: { "aria-controls": "stopped-player" }, parent: stopBody,
  });
  let stopPlayTask;
  await stopHarness.emitWindow(
    "click",
    { isTrusted: true, target: stopBtn, detail: 1, clientX: 16, clientY: 16 },
    () => { stopPlayTask = stopVideo.playAsync(); },
    { stopPropagation: true },
  );
  await stopPlayTask;
  assert.equal(stopVideo.paused, false, "stopPropagation() Play click keeps video playing");
  await stopHarness.waitNextTask();
  await stopUnrelated.playAsync();
  assert.equal(stopUnrelated.paused, true, "unrelated autoplay video stays paused after stopPropagation() cleanup");

  // Case 3: Keyboard activation (Enter/Space/localized KeyK) preserves explicit play,
  // while keyboard click at (0,0) on an unrelated button does not hit a video at (0,0).
  const keyHarness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: false });
  const keyBody = keyHarness.makeElement("BODY");
  const keyVideo = keyHarness.makeVideo({ muted: true, loop: true, autoplay: true, parentElement: keyBody, parentNode: keyBody });
  const cornerVideo = keyHarness.makeVideo({ muted: true, loop: true, autoplay: true, parentElement: keyBody, parentNode: keyBody });
  await keyVideo.playAsync();
  await cornerVideo.playAsync();
  assert.equal(keyVideo.paused, true);
  assert.equal(cornerVideo.paused, true);

  // Keyboard click (detail: 0, clientX: 0, clientY: 0) on an unrelated button must not unlock cornerVideo at (0,0).
  const unrelatedBtn = keyHarness.makeElement("BUTTON", { parent: keyBody });
  keyHarness.setPointElements([cornerVideo]);
  await keyHarness.emitWindow("click", { isTrusted: true, target: unrelatedBtn, detail: 0, clientX: 0, clientY: 0 });
  await cornerVideo.playAsync();
  assert.equal(cornerVideo.paused, true, "keyboard click at (0,0) does not unlock unrelated video at viewport origin");

  // A focused custom control can use its localized keyboard shortcut.
  let keyPlayTask;
  keyHarness.document.getElementById = id => id === "keyboard-player" ? keyVideo : null;
  const keyControl = keyHarness.makeElement("DIV", {
    attrs: { role: "button", "aria-controls": "keyboard-player" }, parent: keyBody,
  });
  keyHarness.document.activeElement = keyControl;
  await keyHarness.emitWindow("keydown", { isTrusted: true, key: "л", code: "KeyK", target: keyControl }, () => {
    keyPlayTask = keyVideo.playAsync();
  });
  await keyPlayTask;
  assert.equal(keyVideo.paused, false, "keyboard activation calling play() preserves playback");
});

test("Browser software redraw guard preserves a nested localized Mute control in its player", async () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true });
  const body = harness.makeElement("BODY");
  const localVideos = [];
  const player = harness.makeElement("DIV", { className: "video-js", parent: body, videosInside: localVideos });
  const bar = harness.makeElement("DIV", { parent: player });
  const frame = harness.makeElement("DIV", { parent: player });
  const mute = harness.makeElement("BUTTON", { attrs: { "aria-label": "Ton aus" }, parent: bar });
  const unrelated = harness.makeElement("BUTTON", { parent: body });
  const video = harness.makeVideo({ muted: false, paused: true, parentElement: frame });
  localVideos.push(video);

  function muteVideo() {
    video.muted = true;
    harness.emitDocument("volumechange", { target: video });
  }
  video.play();
  await harness.emitWindow("click", { isTrusted: true, target: unrelated }, muteVideo);
  assert.equal(video.paused, true);

  video.muted = false;
  video.play();
  await harness.emitWindow("click", { isTrusted: true, target: mute }, muteVideo);
  assert.equal(video.paused, false);
});

test("Browser software redraw guard scopes page mute shortcuts to an already audible video", async () => {
  for (const [key, outside, ambiguous, restart] of [
    ["m", false, false, false],
    ["ArrowDown", false, false, false],
    ["AudioVolumeMute", true, false, false],
    ["m", false, true, false],
    ["m", false, false, true],
  ]) {
    const harness = createRedrawGuardHarness({ softwareCompositing: true });
    const body = harness.makeElement("BODY");
    const target = outside ? harness.makeElement("BUTTON", { parent: body }) : body;
    harness.document.body = body;
    harness.document.activeElement = target;
    Object.assign(harness.sandbox.window, { innerWidth: 1280, innerHeight: 720 });
    const bounds = () => ({ left: 20, right: 340, top: 20, bottom: 200, width: 320, height: 180 });
    const video = harness.makeVideo({ muted: false, paused: true, getBoundingClientRect: bounds });
    const other = harness.makeVideo({ muted: false, paused: true, getBoundingClientRect: bounds });
    video.play();
    if (ambiguous) other.play();

    await harness.emitWindow("keydown", { isTrusted: true, target, key }, () => {
      if (key === "ArrowDown") video.volume = 0;
      else video.muted = true;
      if (restart) video.play();
      else harness.emitDocument("volumechange", { target: video });
      if (!ambiguous) {
        other.muted = true;
        other.play();
      }
    });
    assert.equal(video.paused, ambiguous || restart, key);
    assert.equal(other.paused, !ambiguous, key);
    if (!ambiguous && !restart) {
      video.paused = true;
      harness.emitDocument("pause", { target: video });
      video.play();
      assert.equal(video.paused, true, "the prior mute does not authorize another playback");
    }
  }
});

test("Browser software redraw guard keeps suppressed autoplay tied to the first resolved source", () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: true });
  const video = harness.makeVideo({ muted: false, paused: true, autoplay: true, src: "", currentSrc: "" });
  harness.emitDocument("visibilitychange", { isTrusted: true });
  assert.equal(video.autoplay, false);

  video.currentSrc = "https://example.test/first.mp4";
  video.play();
  assert.equal(video.paused, true);
  video.play();
  assert.equal(video.paused, true);

  video.currentSrc = "https://example.test/second.mp4";
  video.play();
  assert.equal(video.paused, false);
});

test("Browser software redraw guard keeps a watched video playing when the user mutes it", async () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: true });
  const body = harness.makeElement("BODY");
  const localizedMute = harness.makeElement("BUTTON", {
    attrs: { "aria-label": "Ton aus", "aria-controls": "watched-player" }, parent: body,
  });
  const cases = [
    ["m key", "keydown", { key: "m", target: localizedMute }, video => { video.muted = true; }],
    ["volume key", "keydown", { key: "ArrowDown", target: localizedMute }, video => { video.volume = 0; }],
    ["localized button", "click", { target: localizedMute }, video => { video.muted = true; }],
  ];
  for (const [label, type, event, mute] of cases) {
    const video = harness.makeVideo({ muted: false, volume: 0.8, paused: true });
    harness.document.getElementById = id => id === "watched-player" ? video : null;
    video.play();
    assert.equal(video.paused, false, label);
    await harness.emitWindow(type, { isTrusted: true, ...event }, () => mute(video));
    harness.emitDocument("volumechange", { target: video });
    harness.emitDocument("visibilitychange", {});
    assert.equal(video.paused, false, label);
  }

  // A page that starts a silent video near an unrelated key press stays blocked.
  const feed = harness.makeVideo({ muted: true, paused: true });
  await harness.emitWindow("keydown", { isTrusted: true, key: "ArrowDown", target: body });
  feed.paused = false;
  harness.emitDocument("volumechange", { target: feed });
  assert.equal(feed.paused, true);

  // Without user input, a page muting its own video no longer looks watched.
  const quiet = createRedrawGuardHarness({ softwareCompositing: true, userActivation: true });
  const selfMuted = quiet.makeVideo({ muted: false, volume: 0.8, paused: true });
  selfMuted.play();
  selfMuted.muted = true;
  quiet.emitDocument("volumechange", { target: selfMuted });
  assert.equal(selfMuted.paused, true);
});

test("Browser software redraw guard covers open shadow roots within a bounded scan", async () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true, userActivation: true });
  const [sweep] = harness.intervals.values();
  let visited = 0;
  harness.document.createTreeWalker = scope => {
    const nodes = scope === harness.document ? lightNodes : scope.elements;
    let index = 0;
    return { nextNode() { visited += 1; return nodes[index++] ?? null; } };
  };
  function attach(host, videos = [], elements = []) {
    const listeners = new Map();
    const root = { nodeType: 11, host, elements, videos, animations: [], added: 0,
      addEventListener(type, fn) { root.added += 1; listeners.set(type, fn); },
      querySelectorAll: selector => selector === "video" ? videos : [],
      getAnimations: () => root.animations,
      emit(type, target) { listeners.get(type)?.({ type, target }); } };
    host.shadowRoot = root;
    host.isConnected = true;
    return root;
  }
  const video = () => {
    const item = harness.makeVideo({ muted: true, loop: true, paused: true });
    harness.videos.pop(); // Not reachable from the document's own query.
    return item;
  };
  const start = (root, item) => { item.paused = false; root.emit("play", item); };

  // A late nested component: autoplay and an infinite animation are both stopped.
  const nestedVideo = video();
  const nestedHost = harness.makeElement("X-INNER");
  const nested = attach(nestedHost, [nestedVideo]);
  const spinner = harness.makeAnimation(Infinity);
  const finite = harness.makeAnimation(2);
  nested.animations.push(spinner, finite);
  delete nested.getAnimations;
  nested.children = [{
    getAnimations(options) {
      assert.equal(options.subtree, true);
      return nested.animations;
    },
  }];
  nestedVideo.paused = false;
  const outerHost = harness.makeElement("X-OUTER");
  attach(outerHost, [], [nestedHost]);
  const closedHost = harness.makeElement("X-CLOSED");
  closedHost.shadowRoot = null;
  const lightNodes = [closedHost, outerHost];
  sweep.fn();
  assert.equal(nestedVideo.paused, true);
  assert.equal(spinner.playState, "paused");
  assert.equal(finite.playState, "running");
  start(nested, nestedVideo);
  assert.equal(nestedVideo.paused, true, "later autoplay inside the root is stopped by its own listener");
  const added = nested.added;
  sweep.fn();
  assert.equal(nested.added, added, "a root is only listened to once");

  // A Play button in a root no scan has reached yet still starts its video.
  const playerVideo = video();
  const playerHost = harness.makeElement("X-PLAYER");
  const player = attach(playerHost, [playerVideo]);
  playerVideo.parentNode = player;
  const button = { ...harness.makeElement("BUTTON", { parent: null }), parentNode: player, getRootNode: () => player };
  await harness.emitWindow("click", { isTrusted: true, target: playerHost,
    composedPath: () => [button, player, playerHost] }, () => start(player, playerVideo));
  sweep.fn();
  assert.equal(playerVideo.paused, false);
  start(nested, nestedVideo);
  assert.equal(nestedVideo.paused, true, "another root's autoplay stays blocked");

  // A large page costs a fixed number of steps per sweep and is still finished.
  const lateVideo = video();
  lateVideo.paused = false;
  const lateHost = harness.makeElement("X-LATE");
  attach(lateHost, [lateVideo]);
  lightNodes.push(...Array(12_000).fill(closedHost), lateHost);
  for (let i = 0; i < 4 && !lateVideo.paused; i += 1) {
    visited = 0;
    sweep.fn();
    assert.ok(visited <= 5000);
  }
  assert.equal(lateVideo.paused, true);
});

test("Browser software redraw guard allows one deferred start from the control's own container", async () => {
  const harness = createRedrawGuardHarness({ softwareCompositing: true });
  let now = Date.now();
  harness.sandbox.Date = { now: () => now };
  const body = harness.makeElement("BODY");
  const make = () => {
    const videosInside = [];
    const box = harness.makeElement("DIV", { parent: body, videosInside });
    const video = harness.makeVideo({ muted: true, loop: true, paused: true, parentElement: box });
    videosInside.push(video);
    return { video, videosInside, button: harness.makeElement("BUTTON", { attrs: { "aria-label": "Abspielen" }, parent: box }) };
  };
  const chosen = make();
  const other = make();
  await harness.emitWindow("click", { isTrusted: true, target: chosen.button });
  await harness.waitNextTask();
  other.video.play();
  assert.equal(other.video.paused, true, "a video outside the control's container stays blocked");
  chosen.video.play();
  assert.equal(chosen.video.paused, false);

  // Pausing arms nothing, and neither does an ambiguous or synthetic click.
  const crowded = make();
  crowded.videosInside.push(harness.makeVideo({ muted: true, paused: true }));
  await harness.emitWindow("click", { isTrusted: true, target: crowded.button });
  await harness.waitNextTask();
  crowded.video.play();
  assert.equal(crowded.video.paused, true);
  await harness.emitWindow("click", { isTrusted: false, target: other.button });
  await harness.waitNextTask();
  other.video.play();
  assert.equal(other.video.paused, true);
  await harness.emitWindow("click", { isTrusted: true, target: other.button });
  now += 1501;
  other.video.play();
  assert.equal(other.video.paused, true, "a delayed script must not inherit an expired interaction");
});

test("Browser software redraw guard needs the main-process status handler", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-browser-perf-"));
  const build = path.join(root, ".vite", "build");
  const main = path.join(build, "main.js");
  const preload = path.join(build, "browser-page-preload.js");
  try {
    fs.mkdirSync(build, { recursive: true });
    fs.writeFileSync(preload, browserPreloadFixture);
    fs.writeFileSync(main, softwareCompositingMainFixture.replaceAll("getGPUFeatureStatus", "driftedStatus")
      .replaceAll("codex_desktop:get-browser-annotation-api-policy", "codex_desktop:drifted-policy"));
    assert.equal(applyBrowserSoftwareCompositingStatusPatch(root).changed, false);
    assert.equal(applyBrowserSoftwareRedrawGuardPatch(root).changed, false);
    assert.equal(fs.readFileSync(preload, "utf8"), browserPreloadFixture);

    fs.writeFileSync(main, softwareCompositingMainFixture);
    assert.equal(applyBrowserSoftwareCompositingStatusPatch(root).changed, true);
    assert.equal(applyBrowserSoftwareRedrawGuardPatch(root).changed, true);
    assert.ok(fs.readFileSync(preload, "utf8").includes(SOFTWARE_REDRAW_GUARD_MARKER));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Browser software redraw guard keeps sourceMappingURL last and fails closed on foreign preloads", () => {
  const patched = patchBrowserSoftwareRedrawGuard(browserPreloadFixture);
  assert.ok(patched);
  assert.ok(patched.includes(SOFTWARE_REDRAW_GUARD_MARKER));
  assert.ok(patched.indexOf(SOFTWARE_REDRAW_GUARD_MARKER) < patched.indexOf("//# sourceMappingURL="));
  assert.equal(patchBrowserSoftwareRedrawGuard(patched), null);
});

test("Hidden secondary pane patch hides non-retained collapsed panes while preserving retained and open panes", () => {
  assert.equal(matchesHiddenSecondaryPaneContract(hiddenSecondaryPaneFixture), true);
  const patched = patchHiddenSecondaryPane(hiddenSecondaryPaneFixture);
  assert.ok(patched);
  assert.notEqual(patched, hiddenSecondaryPaneFixture);
  assert.equal(matchesHiddenSecondaryPaneContract(patched), true);
  assert.equal(patchHiddenSecondaryPane(patched), patched);
  assert.doesNotThrow(() => new Function(patched));

  const jsx = (type, props) => ({ type, props });
  const o = { jsx };
  const p = { X: "View" };
  const mU = { Y: "Activity" };
  const { renderSecondary: evalSecondary, renderFallback: evalFallback } = vm.runInNewContext(
    `${patched}\n({ renderSecondary, renderFallback })`,
  );

  // Non-retained + Hide tabs (open: false) must now hide and unmount the secondary body.
  assert.deepEqual({ ...evalSecondary({ standalone: false, open: false }, false, "BODY", "gl", p, o, mU) }, {
    hidden: true,
    rendered: false,
  });
  // Non-retained + Show tabs (open: true) still mounts cleanly.
  assert.deepEqual({ ...evalSecondary({ standalone: false, open: true }, false, "BODY", "gl", p, o, mU) }, {
    hidden: false,
    rendered: "BODY",
  });
  // Retained + Hide tabs keeps Activity mode="hidden".
  const retainedHidden = evalSecondary({ standalone: false, open: false }, true, "BODY", "gl", p, o, mU);
  assert.equal(retainedHidden.hidden, true);
  assert.deepEqual(JSON.parse(JSON.stringify(retainedHidden.rendered)), {
    type: "Activity",
    props: { mode: "hidden", children: "BODY" },
  });
  // Non-ee fallback unmounts when open is false and retain is false.
  assert.equal(evalFallback(false, false, false, "BODY", o, mU), false);
  assert.equal(evalFallback(true, false, false, "BODY", o, mU), "BODY");
  assert.deepEqual(JSON.parse(JSON.stringify(evalFallback(false, false, true, "BODY", o, mU))), {
    type: "Activity",
    props: { mode: "hidden", children: "BODY" },
  });

  // Drift and duplicates fail closed.
  assert.equal(matchesHiddenSecondaryPaneContract(hiddenSecondaryPaneFixture + hiddenSecondaryPaneFixture), false);
  assert.equal(patchHiddenSecondaryPane(hiddenSecondaryPaneFixture.replace("standalone", "detached")), null);
});

const SIGNED_EXTRACTED_APP = process.env.CODEX_SIGNED_EXTRACTED_APP || "";
test("Signed extracted app matches browser software redraw and hidden secondary pane contracts", { skip: !SIGNED_EXTRACTED_APP }, () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-browser-perf-"));
  try {
    const srcBuild = path.join(SIGNED_EXTRACTED_APP, ".vite", "build");
    const dstBuild = path.join(tempRoot, ".vite", "build");
    fs.mkdirSync(dstBuild, { recursive: true });
    for (const name of fs.readdirSync(srcBuild)) {
      if (!name.endsWith(".js")) continue;
      fs.copyFileSync(path.join(srcBuild, name), path.join(dstBuild, name));
    }

    const ipcFirst = applyBrowserSoftwareCompositingStatusPatch(tempRoot);
    assert.equal(ipcFirst.changed, true);
    assert.equal(ipcFirst.assetNames.length, 1);
    assert.deepEqual(applyBrowserSoftwareCompositingStatusPatch(tempRoot), { changed: false, assetNames: [] });
    const mainOrig = fs.readFileSync(path.join(SIGNED_EXTRACTED_APP, ipcFirst.assetNames[0]), "utf8");
    const mainPatched = fs.readFileSync(path.join(tempRoot, ipcFirst.assetNames[0]), "utf8");
    assert.equal(patchBreaksJavaScriptSyntax(mainOrig, mainPatched), false);

    const guardFirst = applyBrowserSoftwareRedrawGuardPatch(tempRoot);
    assert.equal(guardFirst.changed, true);
    assert.deepEqual(guardFirst.assetNames, [path.join(".vite", "build", "browser-page-preload.js")]);
    assert.deepEqual(applyBrowserSoftwareRedrawGuardPatch(tempRoot), { changed: false, assetNames: [] });
    const preloadOrig = fs.readFileSync(path.join(SIGNED_EXTRACTED_APP, ".vite", "build", "browser-page-preload.js"), "utf8");
    const preloadPatched = fs.readFileSync(path.join(tempRoot, ".vite", "build", "browser-page-preload.js"), "utf8");
    assert.equal(patchBreaksJavaScriptSyntax(preloadOrig, preloadPatched), false);

    const asyncDir = path.join(SIGNED_EXTRACTED_APP, "webview", "assets", "async");
    const secondaryOwners = fs.readdirSync(asyncDir)
      .filter(name => name.endsWith(".js"))
      .map(name => ({ name, source: fs.readFileSync(path.join(asyncDir, name), "utf8") }))
      .filter(({ source }) => matchesHiddenSecondaryPaneContract(source));
    assert.equal(secondaryOwners.length, 1);
    // The engine selects candidates by these needles before running the matcher.
    for (const needle of HIDDEN_SECONDARY_PANE_ASSET_NEEDLES) {
      assert.ok(secondaryOwners[0].source.includes(needle), needle);
    }
    const patchedSecondary = applyHiddenSecondaryPanePatch(secondaryOwners[0].source);
    assert.notEqual(patchedSecondary, secondaryOwners[0].source);
    assert.equal(matchesHiddenSecondaryPaneContract(patchedSecondary), true);
    assert.equal(applyHiddenSecondaryPanePatch(patchedSecondary), patchedSecondary);
    assert.equal(patchBreaksJavaScriptSyntax(secondaryOwners[0].source, patchedSecondary), false);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

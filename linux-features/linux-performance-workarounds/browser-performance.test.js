"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const {
  patchAnnotationMutationScans,
  patchAnnotationSurfaceObserver,
  patchBrowserRuntimeSnapshots,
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
  ]) {
    const patched = patch(source);
    assert.ok(patched);
    assert.equal(patch(patched), null);
    assert.equal(patch(source + source), null);
    assert.equal(patch(source.replace(needle, "contractDrift")), null);
  }
});

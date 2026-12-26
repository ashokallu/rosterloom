"use strict";

// Focused revision-04 cases for the Phase 5B renderer surface, the two-layer
// bridge seams and the frozen §4.3 copy. Static seam checks bind the exact
// owned files; renderer behavior runs against a minimal fake DOM. Fixtures
// are synthetic. Main owns serialized execution of this suite.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import vm from "node:vm";
import { acpCouncilActivityViewFactory } from "./renderer/council-activity-view.js";
import { acceptSnapshot as hostAcceptSnapshot } from "./host-council-view.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (relative) => readFileSync(path.join(here, relative), "utf8");

const factorySource = acpCouncilActivityViewFactory.toString();
const mainBridgeSource = read("host-main-bridge.js");
const rendererBridgeSource = read("host-renderer-bridge.js");
const inlineSource = read("renderer/task-inline.js");
const taskUiSource = read("renderer/task-ui.js");
const loaderSource = read("renderer/source.js");

// --- Minimal fake DOM (structure only; no rendering) ----------------------

class FakeNode {
  constructor(tag, doc) {
    this.tag = tag;
    this.doc = doc;
    this.children = [];
    this.attrs = new Map();
    this.textContentValue = "";
    this.listeners = new Map();
    this.style = {
      values: new Map(),
      setProperty(key, value) { this.values.set(key, String(value)); },
      getPropertyValue(key) { return this.values.get(key) || ""; }
    };
  }
  setAttribute(key, value) { this.attrs.set(key, String(value)); }
  getAttribute(key) { return this.attrs.has(key) ? this.attrs.get(key) : null; }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { for (const child of children) this.children.push(child); }
  replaceChildren(...children) { this.children = [...children]; }
  removeChild(child) { this.children = this.children.filter((entry) => entry !== child); return child; }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  set textContent(value) { this.textContentValue = String(value); this.children = []; }
  get textContent() {
    return this.textContentValue + this.children.map((child) => child.textContent).join("");
  }
  set open(value) { if (value) this.attrs.set("open", ""); else this.attrs.delete("open"); }
  get open() { return this.attrs.has("open"); }
  querySelector(selector) {
    const match = selector.match(/^\[([a-z-]+)\]$/);
    if (!match) return null;
    for (const child of this.children) {
      if (child.attrs && child.attrs.has(match[1])) return child;
      const nested = child.querySelector ? child.querySelector(selector) : null;
      if (nested) return nested;
    }
    return null;
  }
  querySelectorAll(selector) {
    const match = selector.match(/^\[([a-z0-9-]+)\]$/);
    if (!match) return [];
    const out = [];
    for (const child of this.children) {
      if (child.attrs && child.attrs.has(match[1])) out.push(child);
      if (child.querySelectorAll) out.push(...child.querySelectorAll(selector));
    }
    return out;
  }
  walk() {
    const out = [this];
    for (const child of this.children) out.push(...(child.walk ? child.walk() : [child]));
    return out;
  }
}

class FakeDocument {
  constructor() { this.created = []; }
  createElement(tag) { const el = new FakeNode(tag, this); this.created.push(el); return el; }
  createDocumentFragment() { return new FakeNode("#fragment", this); }
}

function makeDoc() { return new FakeDocument(); }

function viewWith(overrides) {
  return {
    schema: "CouncilActivityView.v1",
    binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", snapshotRevision: 1, authzGeneration: 0, authorizedTrustEpochs: [], trustState: "unavailable", generatedAt: 0, sourceCapabilities: {} },
    availability: { presence: "none", enabledCount: 0, roles: [], acpEnabled: true, eligibilityState: "observational" },
    duties: { presence: "none", obligations: [] },
    assignments: { presence: "none", roles: [] },
    progress: { presence: "none", queuedDemand: 0, reserved: 0, contacting: 0, active: 0, reconciling: 0, settled: 0, uncertain: 0 },
    coverage: { presence: "none", subjects: [] },
    diversity: { presence: "unavailable", state: "unknown_family", catalogBasis: null, correlatedBlindSpotNote: null },
    critiqueAccounting: { presence: "unavailable", activeRoundOrdinal: 0, activeRoundState: "none", roundConsumed: 0, roundLimitEffective: 0, roundRemaining: 0, roundExhausted: false, doctrineRoundMax: 3, assessmentsArrived: 0, assessmentsRequired: 0, assessmentsPending: 0, assessmentsDelayedOrIncomplete: 0 },
    operationalUsage: { presence: "unavailable", callsActual: 0, callsReserved: 0, callsUncertain: 0, spendActual: null, spendBounded: null, spendUncertain: null },
    holds: { presence: "none", list: [] },
    completion: { state: "open", qualifiers: [] },
    custody: { presence: "unavailable", claimState: null, dirtyCustodyHolder: null, attributionClass: null, releasePath: null },
    quiet: { inlineQuiet: true, reason: "No Council duties, assignments, active work or holds for this task" },
    ...overrides,
  };
}

// --- Frozen §4.3 copy -----------------------------------------------------

test("B03 copy: Main ownership and external seat stay separated", () => {
  const view = viewWith({
    assignments: {
      presence: "none",
      roles: [
        { role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: false, reason: "explicitly assigned" },
        { role: "Critic", ownerType: "external", selfReviewFlag: false, reason: "required external seat" },
      ],
    },
    quiet: { inlineQuiet: false, reason: "council-state" },
  });
  const summary = acpCouncilActivityViewFactory().summaryFor(view);
  assert.equal(summary.sentence, "Main owns Workhorse (explicitly assigned); Critic remains external.");
});

test("B03 copy: self-review is an explicit notice, never independent coverage", () => {
  const view = viewWith({
    assignments: {
      presence: "none",
      roles: [
        { role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: true, reason: "main holds both roles" },
        { role: "Critic", ownerType: "main_explicit", selfReviewFlag: true, reason: "main holds both roles" },
      ],
    },
  });
  const summary = acpCouncilActivityViewFactory().summaryFor(view);
  assert.match(summary.sentence, /Self-review notice: Main cannot supply independent Critic coverage for its own edit/);
});

test("B04 copy: reduced reviewer diversity notice is separate from lineage", () => {
  const view = viewWith({ diversity: { presence: "none", state: "same_family_fallback", catalogBasis: "trusted catalog", correlatedBlindSpotNote: null } });
  const summary = acpCouncilActivityViewFactory().summaryFor(view);
  assert.equal(summary.sentence, "Reduced reviewer diversity — selected reviewers share one model family.");
});

test("B05 copy: active round, reserved round and exhausted allowance match the frozen examples", () => {
  const factory = acpCouncilActivityViewFactory();
  const active = viewWith({
    critiqueAccounting: {
      presence: "none", activeRoundOrdinal: 2, activeRoundState: "active_consumed", roundConsumed: 1,
      roundLimitEffective: 3, roundRemaining: 2, roundExhausted: false, doctrineRoundMax: 3,
      assessmentsArrived: 2, assessmentsRequired: 3, assessmentsPending: 1, assessmentsDelayedOrIncomplete: 0,
    },
    operationalUsage: { presence: "none", callsActual: 4, callsReserved: 0, callsUncertain: 0, spendActual: 0.18, spendBounded: 0.05, spendUncertain: null },
    quiet: { inlineQuiet: false, reason: "council-state" },
  });
  assert.equal(factory.summaryFor(active).sentence, "Critique round 2 of 3 · 2 of 3 assessments arrived, 1 pending.");
  assert.deepEqual(factory.summaryFor(active).counters, ["Round 2 of 3 · 2/3 arrived", "Usage: 4 calls"]);

  const reserved = viewWith({
    critiqueAccounting: {
      presence: "none", activeRoundOrdinal: 2, activeRoundState: "reserved", roundConsumed: 0,
      roundLimitEffective: 3, roundRemaining: 3, roundExhausted: false, doctrineRoundMax: 3,
      assessmentsArrived: 0, assessmentsRequired: 3, assessmentsPending: 3, assessmentsDelayedOrIncomplete: 0,
    },
    quiet: { inlineQuiet: false, reason: "council-state" },
  });
  assert.equal(factory.summaryFor(reserved).sentence, "Critique round 2 of 3 (reserved, 0 consumed yet) · 0 of 3 arrived.");

  const exhausted = viewWith({
    critiqueAccounting: {
      presence: "none", activeRoundOrdinal: 2, activeRoundState: "closing", roundConsumed: 2,
      roundLimitEffective: 2, roundRemaining: 0, roundExhausted: true, doctrineRoundMax: 3,
      assessmentsArrived: 2, assessmentsRequired: 2, assessmentsPending: 0, assessmentsDelayedOrIncomplete: 0,
    },
    quiet: { inlineQuiet: false, reason: "council-state" },
  });
  assert.equal(factory.summaryFor(exhausted).sentence, "Critique allowance exhausted (2 of 2 effective rounds used; doctrine cap 3).");
});

test("B06 copy: delayed assessment keeps acceptance waiting while unaffected work continues", () => {
  const view = viewWith({
    critiqueAccounting: {
      presence: "none", activeRoundOrdinal: 2, activeRoundState: "active_consumed", roundConsumed: 1,
      roundLimitEffective: 3, roundRemaining: 2, roundExhausted: false, doctrineRoundMax: 3,
      assessmentsArrived: 1, assessmentsRequired: 3, assessmentsPending: 1, assessmentsDelayedOrIncomplete: 1,
    },
    quiet: { inlineQuiet: false, reason: "council-state" },
  });
  assert.equal(acpCouncilActivityViewFactory().summaryFor(view).sentence,
    "1 assessment delayed; acceptance waits while unaffected work continues.");
});

test("B07/B08/B09 copy: hold summaries render verbatim with the right chip", () => {
  const factory = acpCouncilActivityViewFactory();
  const held = viewWith({
    holds: { presence: "none", list: [{ boundaryId: "B10", code: "P01.c", mode: "observe", evidenceBasis: "judged", summary: "Protected acceptance held — ACP is off, so independent review cannot run.", releasePath: "enable ACP", unaffectedWork: "B08 submission permitted" }] },
    quiet: { inlineQuiet: false, reason: "holds" },
  });
  assert.equal(factory.summaryFor(held).sentence, "Protected acceptance held — ACP is off, so independent review cannot run.");
  assert.equal(factory.summaryFor(held).chip, "Held");

  const dirty = viewWith({
    holds: { presence: "none", list: [{ boundaryId: "S02.b", code: "S02.b", mode: "observe", evidenceBasis: "dirty custody", summary: "Writer held — uncommitted edits belong to another writer's custody.", releasePath: "transfer", unaffectedWork: "review" }] },
  });
  assert.equal(factory.summaryFor(dirty).sentence, "Writer held — uncommitted edits belong to another writer's custody.");

  const observed = viewWith({
    holds: { presence: "none", list: [{ boundaryId: "direct", code: "X2", mode: "unsupported", evidenceBasis: "ungated writes", summary: "Observation only — host cannot enforce direct tool writes on this surface.", releasePath: "mediate", unaffectedWork: "editing" }] },
  });
  assert.equal(factory.summaryFor(observed).sentence, "Observation only — host cannot enforce direct tool writes on this surface.");
  assert.equal(factory.summaryFor(observed).chip, "Observation only");
});

test("B10 copy: qualified owner acceptance is labeled not verified", () => {
  const view = viewWith({ completion: { state: "owner_accepted", qualifiers: ["with recorded local exception", "with open findings", "without independent review"] } });
  const summary = acpCouncilActivityViewFactory().summaryFor(view);
  assert.equal(summary.sentence, "Owner accepted (qualified) — not verified.");
  assert.equal(summary.chip, "Owner accepted — qualified");
});

// --- B01/B02 rendering behavior -------------------------------------------

test("B01 quiet inline lookup renders nothing", async () => {
  const doc = makeDoc();
  const container = doc.createElement("div");
  const factory = acpCouncilActivityViewFactory();
  const view = viewWith({
    availability: { presence: "none", enabledCount: 3, roles: ["Workhorse", "Architect", "Critic"], acpEnabled: true, eligibilityState: "observational" },
  });
  const host = {
    readCouncilActivityView: async () => view,
    onCouncilActivityAuthzInvalidation: () => () => {},
  };
  const handle = factory.mountInlineBand(container, { conversationId: "task-one", host, doc });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(container.children.length, 0);
  handle.release();
});

test("B02 opened panel shows availability separated from duties, assignments and usage", async () => {
  const doc = makeDoc();
  const container = doc.createElement("div");
  const factory = acpCouncilActivityViewFactory();
  const view = viewWith({
    availability: { presence: "none", enabledCount: 3, roles: ["Workhorse", "Architect", "Critic"], acpEnabled: true, eligibilityState: "observational" },
  });
  const host = {
    readCouncilActivityView: async () => view,
    onCouncilActivityAuthzInvalidation: () => () => {},
  };
  const handle = factory.mountPanelAvailability(container, { conversationId: "task-one", host, doc });
  await new Promise((resolve) => setImmediate(resolve));
  const text = container.walk().map((node) => node.textContent).join("\n");
  assert.match(text, /Baseline only · 3 roles enabled, none needed for this request\./);
  const sections = Object.fromEntries(container.querySelectorAll("[data-council-section]")
    .map((node) => [node.getAttribute("data-council-section"), node.textContent]));
  assert.match(sections.duties, /None/);
  assert.match(sections.assignments, /None/);
  handle.release();
});

// --- B11 renderer-side stale rejection and cache purge --------------------

test("B11 in-flight responses under a revoked generation are discarded and the cache purges", async () => {
  const doc = makeDoc();
  const container = doc.createElement("div");
  const factory = acpCouncilActivityViewFactory();
  const stale = viewWith({
    holds: { presence: "none", list: [{ boundaryId: "B10", code: "P01.c", mode: "observe", evidenceBasis: "revoked", summary: "Revoked Project A detail.", releasePath: "re-read", unaffectedWork: "Project B" }] },
    binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", snapshotRevision: 5, authzGeneration: 1, authorizedTrustEpochs: [], trustState: "trusted", generatedAt: 0, sourceCapabilities: {} },
    quiet: { inlineQuiet: false, reason: "holds" },
  });
  const fresh = viewWith({
    holds: { presence: "none", list: [] },
    binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", snapshotRevision: 1, authzGeneration: 2, authorizedTrustEpochs: ["epoch-1"], trustState: "trusted", generatedAt: 0, sourceCapabilities: {} },
    quiet: { inlineQuiet: true, reason: "No Council duties, assignments, active work or holds for this task" },
  });
  const listeners = [];
  let calls = 0;
  const pending = [];
  const host = {
    readCouncilActivityView: () => {
      calls += 1;
      return new Promise((resolve) => pending.push(resolve));
    },
    onCouncilActivityAuthzInvalidation: (listener) => { listeners.push(listener); return () => {}; },
    armCouncilActivityAuthzInvalidation: () => {},
    stopCouncilActivityAuthzInvalidation: () => {},
  };
  const handle = factory.mountInlineBand(container, { conversationId: "task-one", host, doc });
  // In-flight request started under generation 1.
  assert.equal(calls, 1);
  // Revocation advances to generation 2 and purges: the started-under-1
  // response must never restore the revoked detail.
  for (const listener of listeners) listener({ authzGeneration: 2 });
  assert.equal(calls, 2, "a fresh read is issued under the new generation");
  pending[0](stale);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(container.walk().some((node) => node.textContent.includes("Revoked Project A detail.")), false);
  pending[1](fresh);
  await new Promise((resolve) => setImmediate(resolve));
  handle.release();
});

test("renderer and host acceptSnapshot copies agree on the frozen stale rules", () => {
  const factory = acpCouncilActivityViewFactory();
  const state = { minAcceptedAuthzGeneration: 3, authzGeneration: 3, highestSnapshotRevision: 7, expectedTaskId: "task-one" };
  const cases = [
    { binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", authzGeneration: 3, snapshotRevision: 7 } },
    { binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", authzGeneration: 2, snapshotRevision: 9 } },
    { binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", authzGeneration: 3, snapshotRevision: 6 } },
    { binding: { taskId: "task-two", viewerPrincipalDigest: "abcdef1234567890", authzGeneration: 3, snapshotRevision: 8 } },
    { binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", authzGeneration: 4, snapshotRevision: 1 } },
  ];
  for (const snapshot of cases) {
    assert.equal(factory.acceptSnapshot(snapshot, state), hostAcceptSnapshot(snapshot, state));
  }
});

// --- Zero-dispatch and seam invariants (B11, §4.2) ------------------------

test("the renderer surface never references readiness or dispatch routes", () => {
  for (const forbidden of ["inspectWorkflowReadiness", "dispatchNative", "prepareGrant", "grantCommit", "startGrantedChild", "revokeGrant", "sendGrantedFollowUp", "rebindCheckout"]) {
    assert.equal(factorySource.includes(forbidden), false, forbidden);
  }
});

test("both bridges carry the two-layer readCouncilActivityView seam", () => {
  // Main-process layer: route registered beside the other read routes.
  assert.match(mainBridgeSource, /readCouncilActivityView: `\$\{ROUTE_PREFIX\}-council-activity-view-read`/);
  assert.match(mainBridgeSource, /subscribeCouncilActivityAuthzInvalidation: `\$\{ROUTE_PREFIX\}-council-activity-authz-subscribe`/);
  // Stored-state short-circuit precedes the ACP-off gate and the router
  // fall-through, so it can never call load() or touch pending.
  const shortCircuit = mainBridgeSource.indexOf("// Phase 5B read-only Council activity projection");
  const acpOffGate = mainBridgeSource.indexOf("if(!acpChatEffective(gateThread)){");
  const routerFallThrough = mainBridgeSource.indexOf("var result=await router.route(action,params)");
  assert.ok(shortCircuit > 0 && shortCircuit < acpOffGate, "short-circuit precedes the ACP-off gate");
  assert.ok(shortCircuit < routerFallThrough, "short-circuit precedes the router fall-through");
  const slice = mainBridgeSource.slice(shortCircuit, mainBridgeSource.indexOf('if(action==="chooseFolder")', shortCircuit));
  assert.equal(slice.includes("await load()"), false);
  assert.equal(slice.includes("pending"), false);
  assert.match(slice, /params\?\.viewerContext!==undefined/, "renderer-supplied authority is rejected");
  assert.match(slice, /councilViewerOf\(owner,webContents\)/, "viewer identity is host-derived");

  // Renderer layer: unconditional allowlist plus strict response validation.
  assert.match(rendererBridgeSource, /"projectCouncilPresence","rebindCheckout","readCouncilActivityView","subscribeCouncilActivityAuthzInvalidation"\]\.includes\(action\)/);
  assert.match(rendererBridgeSource, /readCouncilActivityView:function\(payload\)\{/);
  assert.match(rendererBridgeSource, /subscribeCouncilActivityAuthzInvalidation:function\(payload\)\{/);
  assert.match(rendererBridgeSource, /codex-council-activity-authz-invalidated/);
});

test("renderer loader publishes the surface and the narrow hooks delegate to it", () => {
  assert.match(loaderSource, /councilActivityViewRendererSource\(\)/);
  assert.match(loaderSource, /__codexLinuxAcpCouncilActivityView/);
  assert.match(inlineSource, /mountInlineBand/);
  assert.match(inlineSource, /data-acp-council-activity-band/);
  assert.match(taskUiSource, /mountPanelAvailability/);
  assert.match(taskUiSource, /data-acp-council-activity-band/);
});

// --- Neon-51R #2 & #3: real host-renderer-bridge.js lifecycle regressions ---

function loadRendererAuthzHarness() {
  const start = rendererBridgeSource.indexOf("var councilAuthzListeners=");
  const end = rendererBridgeSource.indexOf("function call(action,params){", start);
  assert.ok(start > 0 && end > start, "authz subscription block found in host-renderer-bridge.js");
  const code = rendererBridgeSource.slice(start, end);
  const pending = [];
  const timers = [];
  const clearedTimers = [];
  let nextTimerId = 1;
  const events = [];
  const sandbox = {
    Map,
    Set,
    Number,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    document: { dispatchEvent: (event) => events.push(event) },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      clearedTimers.push(id);
      const t = timers.find(item => item.id === id);
      if (t) t.cleared = true;
    },
    bridge: {
      subscribeCouncilActivityAuthzInvalidation: (payload) => {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        pending.push({ payload, resolve, reject });
        return promise;
      },
    },
  };
  vm.runInNewContext(code, sandbox);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { sandbox, pending, timers, clearedTimers, events, flush };
}

test("Neon-51R #2: unmount stops long-poll loop, prevents duplicate polls, and refcounts co-mounted views", async () => {
  const h = loadRendererAuthzHarness();
  const seen = [];
  const unbind = h.sandbox.onCouncilActivityAuthzInvalidation(sig => seen.push(sig));

  // Co-mount inline band + task panel on the same conversation -> refcount 2, only 1 IPC call in flight.
  h.sandbox.armCouncilActivityAuthzSubscription("conv-1");
  h.sandbox.armCouncilActivityAuthzSubscription("conv-1");
  assert.equal(h.pending.length, 1);

  // Close task panel (refcount 2 -> 1): live inline band keeps receiving signals and re-polling.
  h.sandbox.stopCouncilActivityAuthzSubscription("conv-1");
  h.pending[0].resolve({ authzGeneration: 2, heartbeat: false });
  await h.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ authzGeneration: 2 }]);
  assert.equal(h.pending.length, 2, "remaining co-mounted view keeps long-poll alive");

  // Unmount inline band (refcount 1 -> 0) while poll #2 is in flight -> poll #3 must NOT start.
  h.sandbox.stopCouncilActivityAuthzSubscription("conv-1");
  // Rapid remount before poll #2 settles must NOT launch a duplicate concurrent long-poll.
  h.sandbox.armCouncilActivityAuthzSubscription("conv-1");
  assert.equal(h.pending.length, 2, "in-flight poll reused instead of starting duplicate");
  h.pending[1].resolve({ authzGeneration: 2, heartbeat: true });
  await h.flush();
  assert.equal(h.pending.length, 3, "re-arms cleanly after in-flight poll settles while remounted");

  // Final unmount: settling poll #3 must NOT start poll #4.
  h.sandbox.stopCouncilActivityAuthzSubscription("conv-1");
  h.pending[2].resolve({ authzGeneration: 2, heartbeat: true });
  await h.flush();
  assert.equal(h.pending.length, 3, "stopped view never restarts permanent long-poll loop");

  // Failed IPC retry timer is cancelled on unmount.
  h.sandbox.armCouncilActivityAuthzSubscription("conv-2");
  assert.equal(h.pending.length, 4);
  h.pending[3].reject(new Error("transient"));
  await h.flush();
  assert.equal(h.timers.length, 1);
  h.sandbox.stopCouncilActivityAuthzSubscription("conv-2");
  assert.equal(h.timers[0].cleared, true);
  h.timers[0].fn();
  await h.flush();
  assert.equal(h.pending.length, 4, "cancelled retry does not re-poll after unmount");

  unbind();
});

test("Neon-51R #3: heartbeat carrying newer authzGeneration signals revocation while idle/stale heartbeats stay quiet", async () => {
  const h = loadRendererAuthzHarness();
  const seen = [];
  h.sandbox.onCouncilActivityAuthzInvalidation(sig => seen.push(sig));

  // Initial observation from readCouncilActivityView sets baseline gen 3 without spurious signal.
  h.sandbox.observeCouncilAuthzGeneration(3, true);
  assert.deepEqual(seen, []);

  h.sandbox.armCouncilActivityAuthzSubscription("conv-gap");
  assert.equal(h.pending.length, 1);

  // Heartbeat with unchanged gen 3 -> quiet.
  h.pending[0].resolve({ authzGeneration: 3, heartbeat: true });
  await h.flush();
  assert.deepEqual(seen, []);

  // Revocation happened between polls: heartbeat carries gen 4 > 3 -> MUST invalidate immediately.
  h.pending[1].resolve({ authzGeneration: 4, heartbeat: true });
  await h.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ authzGeneration: 4 }]);

  // Stale heartbeat carrying gen 3 < 4 -> ignored, never regresses latest observed generation.
  h.pending[2].resolve({ authzGeneration: 3, heartbeat: true });
  await h.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ authzGeneration: 4 }]);

  // Non-heartbeat signal carrying gen 5 -> advances and invalidates.
  h.pending[3].resolve({ authzGeneration: 5, heartbeat: false });
  await h.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ authzGeneration: 4 }, { authzGeneration: 5 }]);

  h.sandbox.stopCouncilActivityAuthzSubscription("conv-gap");
  h.pending[4].resolve({ authzGeneration: 5, heartbeat: true });
  await h.flush();

  // Confirm readCouncilActivityView response path updates councilAuthzLastGen and signals advances.
  assert.match(rendererBridgeSource, /if\(councilAuthzLastGen===null\)councilAuthzLastGen=value\.binding\.authzGeneration;/);
  assert.match(rendererBridgeSource, /else if\(value\.binding\.authzGeneration>councilAuthzLastGen\)\{councilAuthzLastGen=value\.binding\.authzGeneration;signalCouncilAuthzInvalidation\(value\.binding\.authzGeneration\);\}/);
});

// --- Council activity authorization storm regressions -----------------------
//
// The host answers a caller without viewer authority immediately. An
// immediate re-arm on that fulfilled denial turned one denied request into a
// tight host loop, so denials and malformed replies now purge the stale view
// and back off, rejections back off, and only a confirmed subscription re-arms
// the long poll.

test("a fulfilled denial stops the tight poll loop, purges the stale view and backs off", async () => {
  const h = loadRendererAuthzHarness();
  const seen = [];
  h.sandbox.onCouncilActivityAuthzInvalidation((sig) => seen.push(sig));

  h.sandbox.armCouncilActivityAuthzSubscription("conv-denied");
  assert.equal(h.pending.length, 1, "one subscription request is in flight");

  // The host denies the caller instead of holding the subscription open.
  h.pending[0].resolve({ error: "The task view is not available for this caller" });
  await h.flush();

  assert.equal(h.pending.length, 1, "a denial must not re-arm the poll");
  assert.equal(h.timers.length, 1, "the denial schedules exactly one backoff");
  assert.equal(h.timers[0].ms, 15000, "the backoff paces the next attempt");
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [{ authzGeneration: 0, conversationId: "conv-denied", purge: true }],
    "the stale view is purged for the denied conversation only");

  // The backoff, not the reply, paces the poll: a second denial cannot storm.
  h.timers[0].fn();
  await h.flush();
  assert.equal(h.pending.length, 2, "the backoff re-arms exactly one request");
  h.pending[1].resolve({ error: "The task view is not available for this caller" });
  await h.flush();
  assert.equal(h.pending.length, 2, "the second denial does not re-arm either");
  assert.equal(h.timers.length, 2, "one backoff per denial round");

  h.sandbox.stopCouncilActivityAuthzSubscription("conv-denied");
  assert.equal(h.timers[1].cleared, true, "the pending backoff is disposed with the view");
});

test("the denial backoff recovers: a confirmed subscription re-arms the long poll", async () => {
  const h = loadRendererAuthzHarness();
  const seen = [];
  h.sandbox.onCouncilActivityAuthzInvalidation((sig) => seen.push(sig));

  h.sandbox.armCouncilActivityAuthzSubscription("conv-recover");
  h.pending[0].resolve({ error: "The task view is not available for this caller" });
  await h.flush();
  assert.equal(h.pending.length, 1, "the denial does not re-arm");

  // The host answers again after the backoff and now confirms the subscription.
  h.timers[0].fn();
  await h.flush();
  assert.equal(h.pending.length, 2, "the backoff re-arms the request");
  h.pending[1].resolve({ authzGeneration: 7, heartbeat: false });
  await h.flush();
  assert.equal(h.pending.length, 3, "a confirmed subscription re-arms the long poll");
  assert.deepEqual(JSON.parse(JSON.stringify(seen)),
    [{ authzGeneration: 0, conversationId: "conv-recover", purge: true }, { authzGeneration: 7 }],
    "the denial purged the stale view and the confirmation invalidated at the new generation");

  h.sandbox.stopCouncilActivityAuthzSubscription("conv-recover");
});

test("a malformed subscription reply backs off instead of re-arming", async () => {
  const h = loadRendererAuthzHarness();
  h.sandbox.armCouncilActivityAuthzSubscription("conv-malformed");
  h.pending[0].resolve({ authzGeneration: "7" });
  await h.flush();
  assert.equal(h.pending.length, 1, "a malformed reply must not re-arm the poll");
  assert.equal(h.timers.length, 1, "a malformed reply schedules the backoff");
  h.sandbox.stopCouncilActivityAuthzSubscription("conv-malformed");
  assert.equal(h.timers[0].cleared, true, "the pending backoff is disposed with the view");
});

test("rapid confirmed replies are capped instead of re-arming forever", async () => {
  const h = loadRendererAuthzHarness();
  h.sandbox.armCouncilActivityAuthzSubscription("conv-rapid");
  for (let index = 0; index < 5; index += 1) {
    h.pending[index].resolve({ authzGeneration: 1, heartbeat: true });
    await h.flush();
  }
  assert.equal(h.pending.length, 5, "the rapid burst stops at the cap");
  assert.equal(h.timers.length, 1, "the cap schedules the backoff");
  assert.equal(h.timers[0].ms, 1000, "the burst backoff is short: the host holds no subscriber while it is parked");
  h.sandbox.stopCouncilActivityAuthzSubscription("conv-rapid");
  assert.equal(h.timers[0].cleared, true, "the burst backoff is disposed with the view");
});

test("an invalidation burst keeps every revocation observed and never parks the poll for the denial backoff", async () => {
  const h = loadRendererAuthzHarness();
  const seen = [];
  h.sandbox.onCouncilActivityAuthzInvalidation((sig) => seen.push(sig));
  h.sandbox.armCouncilActivityAuthzSubscription("conv-burst");
  for (let index = 0; index < 5; index += 1) {
    h.pending[index].resolve({ authzGeneration: index + 1, heartbeat: false });
    await h.flush();
  }
  // Every invalidation is observed and signalled before the burst cap, so a
  // revocation is never missed by the cap.
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [
    { authzGeneration: 1 }, { authzGeneration: 2 }, { authzGeneration: 3 },
    { authzGeneration: 4 }, { authzGeneration: 5 },
  ], "each invalidation in the burst is observed");
  assert.equal(h.pending.length, 5, "the burst stops at the cap");
  assert.equal(h.timers.length, 1, "the burst schedules one backoff");
  assert.equal(h.timers[0].ms, 1000, "the burst backoff is short, not the denial backoff");
  h.sandbox.stopCouncilActivityAuthzSubscription("conv-burst");
});

test("a denied read clears the stale view instead of leaving revoked details on screen", async () => {
  const doc = makeDoc();
  const container = doc.createElement("div");
  const factory = acpCouncilActivityViewFactory();
  const rendered = viewWith({
    holds: { presence: "none", list: [{ boundaryId: "B10", code: "P01.c", mode: "observe", evidenceBasis: "revoked", summary: "Revoked Project A detail.", releasePath: "re-read", unaffectedWork: "Project B" }] },
    binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", snapshotRevision: 5, authzGeneration: 1, authorizedTrustEpochs: [], trustState: "trusted", generatedAt: 0, sourceCapabilities: {} },
    quiet: { inlineQuiet: false, reason: "holds" },
  });
  const pending = [];
  const host = {
    readCouncilActivityView: () => new Promise((resolve) => pending.push(resolve)),
    onCouncilActivityAuthzInvalidation: () => () => {},
    armCouncilActivityAuthzInvalidation: () => {},
    stopCouncilActivityAuthzInvalidation: () => {},
  };
  const handle = factory.mountInlineBand(container, { conversationId: "task-one", host, doc });
  pending[0](rendered);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(container.walk().some((node) => node.textContent.includes("Revoked Project A detail.")), true,
    "the accepted view is rendered");

  // The host denies the next read for this caller.
  handle.refresh();
  pending[1]({ error: "The task view is not available for this caller" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(container.walk().some((node) => node.textContent.includes("Revoked Project A detail.")), false,
    "the denied read clears the stale view");
  assert.match(container.walk().map((node) => node.textContent).join("\n"), /Status unavailable/);

  handle.release();
});

test("a denied read cancels the other in-flight reads so revoked details cannot come back", async () => {
  const doc = makeDoc();
  const container = doc.createElement("div");
  const factory = acpCouncilActivityViewFactory();
  const stale = viewWith({
    holds: { presence: "none", list: [{ boundaryId: "B10", code: "P01.c", mode: "observe", evidenceBasis: "revoked", summary: "Revoked Project A detail.", releasePath: "re-read", unaffectedWork: "Project B" }] },
    binding: { taskId: "task-one", viewerPrincipalDigest: "abcdef1234567890", snapshotRevision: 5, authzGeneration: 1, authorizedTrustEpochs: [], trustState: "trusted", generatedAt: 0, sourceCapabilities: {} },
    quiet: { inlineQuiet: false, reason: "holds" },
  });
  const pending = [];
  const host = {
    readCouncilActivityView: () => new Promise((resolve) => pending.push(resolve)),
    onCouncilActivityAuthzInvalidation: () => () => {},
    armCouncilActivityAuthzInvalidation: () => {},
    stopCouncilActivityAuthzInvalidation: () => {},
  };
  const handle = factory.mountInlineBand(container, { conversationId: "task-one", host, doc });
  // A second read is started while the first one is still in flight.
  handle.refresh();
  assert.equal(pending.length, 2, "two reads are in flight");

  // The denial lands first: it cancels the read that was still in flight.
  pending[1]({ error: "The task view is not available for this caller" });
  await new Promise((resolve) => setImmediate(resolve));

  // The older read resolves afterwards. It is unauthorized now and must not
  // restore the revoked view.
  pending[0](stale);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(container.walk().some((node) => node.textContent.includes("Revoked Project A detail.")), false,
    "a read that was in flight when the denial landed never restores the view");
  handle.release();
});

test("a scoped purge clears only its own conversation and cancels its in-flight reads", async () => {
  const doc = makeDoc();
  const containerA = doc.createElement("div");
  const containerB = doc.createElement("div");
  const factory = acpCouncilActivityViewFactory();
  const holdFor = (taskId, summary) => viewWith({
    holds: { presence: "none", list: [{ boundaryId: "B10", code: "P01.c", mode: "observe", evidenceBasis: "revoked", summary, releasePath: "re-read", unaffectedWork: "Project B" }] },
    binding: { taskId, viewerPrincipalDigest: "abcdef1234567890", snapshotRevision: 5, authzGeneration: 1, authorizedTrustEpochs: [], trustState: "trusted", generatedAt: 0, sourceCapabilities: {} },
    quiet: { inlineQuiet: false, reason: "holds" },
  });
  const listeners = [];
  const pending = [];
  const host = {
    readCouncilActivityView: (payload) => new Promise((resolve) => pending.push({ id: payload.conversationId, resolve })),
    onCouncilActivityAuthzInvalidation: (listener) => { listeners.push(listener); return () => {}; },
    armCouncilActivityAuthzInvalidation: () => {},
    stopCouncilActivityAuthzInvalidation: () => {},
  };
  const handleA = factory.mountInlineBand(containerA, { conversationId: "task-a", host, doc });
  const handleB = factory.mountInlineBand(containerB, { conversationId: "task-b", host, doc });
  const firstFor = (id) => pending.find((entry) => entry.id === id);
  firstFor("task-a").resolve(holdFor("task-a", "Task A hold detail."));
  firstFor("task-b").resolve(holdFor("task-b", "Task B hold detail."));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(containerA.walk().some((node) => node.textContent.includes("Task A hold detail.")), true, "task A is rendered");
  assert.equal(containerB.walk().some((node) => node.textContent.includes("Task B hold detail.")), true, "task B is rendered");

  // A denial purges only the conversation it belongs to.
  for (const listener of listeners) listener({ authzGeneration: 0, conversationId: "task-a", purge: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(containerA.walk().some((node) => node.textContent.includes("Task A hold detail.")), false,
    "the purged task is cleared");
  assert.equal(containerB.walk().some((node) => node.textContent.includes("Task B hold detail.")), true,
    "another task's view is untouched");
  handleA.release();
  handleB.release();
});

test("stored assignments stay collapsed in the Workbench surface and never inline", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const records = Array.from({ length: 55 }, () => ({
    role: "workhorse", model: "Example Model", ownerType: "external", recorded: true,
    reason: "cancelled", status: "cancelled",
  }));
  for (const acpEnabled of [false, true]) {
    const view = viewWith({
      availability: { acpEnabled }, assignments: { roles: records },
      operationalUsage: { presence: "unavailable" },
      quiet: { inlineQuiet: false }, progress: { settled: 55 },
    });
    const summary = factory.summaryFor(view);
    assert.equal(summary.chip, "History");
    assert.equal(summary.counters.length, 0);

    // The inline seam never carries the Assignment history.
    const inlineRoot = doc.createElement("div");
    const inline = factory.mountInlineBand(inlineRoot, { doc, host: { readCouncilActivityView: async () => view } });
    await Promise.resolve();
    assert.equal(inlineRoot.querySelector("[data-council-history]"), null,
      "the inline seam carries no Assignment history");
    inline.release();

    // The Workbench surface carries it, collapsed.
    const panelRoot = doc.createElement("div");
    const handle = factory.mountPanelAvailability(panelRoot, { doc,
      host: { readCouncilActivityView: async () => view } });
    await new Promise(resolve => setImmediate(resolve));
    const history = panelRoot.querySelector("[data-council-history]");
    assert.ok(history, "the Workbench surface renders the Assignment history");
    assert.equal(Boolean(history.open), false, "the history starts collapsed");
    assert.equal(history.children[0].textContent, "Assignment history (55)");
    // Select the scrollable list by contract, not by child position: the
    // explanation and the group control sit between the header and the rows.
    const region = history.querySelector("[data-council-history-list]");
    assert.ok(region, "the history exposes its scrollable list");
    assert.equal(region.getAttribute("data-council-scroll"), "", "the list is the bounded scroll region");
    assert.equal(region.children.length, 56, "one column header plus 55 stored rows");
    // The row markup is human readable: role, model, stored state and the
    // named measurement columns.
    const firstRow = region.children[1].children;
    assert.equal(firstRow.length, 8);
    assert.equal(firstRow[0].textContent, "Workhorse");
    assert.equal(firstRow[1].textContent, "Example Model");
    assert.equal(firstRow[2].textContent, "Cancelled");
    assert.equal(firstRow[2].getAttribute("data-tone"), "halted");
    assert.equal(firstRow[2].getAttribute("data-stored"), "true");
    // A session with no stored measurement says so per column, never shows a zero.
    for (const index of [3, 4, 5, 6, 7]) {
      assert.equal(firstRow[index].textContent, "—");
      assert.equal(firstRow[index].getAttribute("data-missing"), "");
    }
    assert.equal(firstRow[3].getAttribute("data-label"), "Input");
    assert.equal(firstRow[3].getAttribute("aria-label"), "Input: Not reported");
    assert.equal(firstRow[6].getAttribute("data-label"), "Avg speed");
    assert.equal(firstRow[6].getAttribute("aria-label"), "Avg speed: Speed not reported");
    assert.equal(firstRow[7].getAttribute("data-label"), "requests");
    assert.equal(firstRow[7].getAttribute("aria-label"), "requests: Request count not reported");
    handle.release();
  }
});

test("long Council history and Details keep a bounded scroll position only within the current grant", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc(), root = doc.createElement("div");
  const view = viewWith({ availability: { acpEnabled: true },
    assignments: { roles: Array.from({ length: 116 }, (_, i) => ({
      role: "Assignment " + i, recorded: i < 58, ownerType: "external", reason: "Review"
    })) } });
  const mounted = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view } });
  await new Promise(resolve => setImmediate(resolve));
  // The disclosures are selected by contract, not by child position.
  const band = () => root.children.find(el => el.getAttribute("data-council-activity-view") === "v1");
  const disclosures = () => [root.querySelector("[data-council-history]"),
    band().querySelector("[data-council-details]")];
  const summary = band().querySelector("[data-council-summary]");
  assert.ok(summary, "the panel summary stays inside its accordion");
  assert.match(summary.textContent, /58 current assignments/);
  assert.ok(summary.textContent.length < 240);
  for (const el of disclosures()) {
    el.open = true;
    // Both disclosures expose their bounded region by contract, so the
    // history's explanation line cannot change which element it is.
    const region = el.querySelector("[data-council-scroll]");
    assert.ok(region, "each disclosure exposes its bounded scroll region");
    assert.match(region.getAttribute("style"), /max-height:min\(36vh,24rem\);overflow:auto/);
    assert.equal(region.getAttribute("tabindex"), "0");
    region.scrollTop = 152;
  }
  mounted.refresh();
  await new Promise(resolve => setImmediate(resolve));
  for (const el of disclosures()) {
    assert.equal(el.open, true);
    assert.equal(el.querySelector("[data-council-scroll]").scrollTop, 152);
  }
  view.binding.authzGeneration++;
  mounted.refresh();
  await new Promise(resolve => setImmediate(resolve));
  for (const el of disclosures()) assert.equal(Boolean(el.open), false);
  mounted.release();
});

test("assignment history rows are human readable, scoped and closed with an explanation", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const records = [
    { role: "workhorse", model: "gemini-4-neon", ownerType: "external", recorded: true,
      reason: "cancelled", status: "cancelled" },
    { role: "code-reviewer", model: "gpt-6.3-astra", ownerType: "external", recorded: true,
      reason: "failed", status: "failed" },
    { role: "investigator", model: "minimax/MiniMax-M3.1-Flash", ownerType: "external", recorded: true,
      reason: "closed", status: "completed" },
    { role: "planner", model: null, ownerType: "external", recorded: true,
      reason: "Summarize the stored prompt", status: "waiting" },
    { role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
      reason: "recorded", status: "running",
      telemetry: { presence: "none", inputTokens: 20480, outputTokens: null, cacheReadTokens: 0,
        meanTokensPerSecond: 62.5, requestCount: 9 } },
    { role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
      reason: "recorded", status: "running",
      telemetry: { presence: "none", inputTokens: 4096, outputTokens: 0, cacheReadTokens: 0,
        meanTokensPerSecond: 40, requestCount: 1 } },
    // A record without a reported status keeps the neutral wording.
    { role: "critic", model: "grok-4", ownerType: "external", recorded: true,
      reason: "Review note" },
  ];
  const view = viewWith({
    availability: { acpEnabled: true }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" },
    quiet: { inlineQuiet: true }, progress: { settled: 0 },
  });
  const handle = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view } });
  await new Promise(resolve => setImmediate(resolve));

  // A stored record is the last recorded state, never live evidence, so it
  // never becomes an active role. The live groups are covered by the Workbench
  // surface test.
  assert.equal(root.querySelector("[data-council-role-groups]"), null,
    "a stored record never becomes an active role");

  const history = root.querySelector("[data-council-history]");
  assert.ok(history, "the Workbench surface renders the Assignment history");
  assert.equal(Boolean(history.open), false, "the disclosure starts closed");

  // The header keeps the neutral history wording and the record count.
  const header = history.querySelector("[data-council-history-summary]");
  assert.ok(header, "the disclosure keeps a summary header");
  assert.equal(header.textContent, "Assignment history (7)");
  assert.equal(header.querySelector("[data-council-history-count]").textContent, "(7)");

  // The explanation sits with the rows and describes the disclosure control.
  const explanation = history.querySelector("[data-council-history-hint]");
  assert.ok(explanation, "the disclosure explains the status column");
  assert.match(explanation.textContent, /Statuses describe stored sessions and may differ from assignment outcomes\./);
  assert.match(explanation.textContent, /Live status is shown in the activity overview\./);
  assert.equal(header.getAttribute("aria-describedby"), explanation.getAttribute("id"));

  // The group control is named and offers the four groupings.
  const groupBy = history.querySelector("[data-council-history-group-by]");
  assert.ok(groupBy, "the history exposes its group control");
  assert.equal(groupBy.getAttribute("role"), "radiogroup");
  assert.equal(groupBy.querySelector("[data-council-history-group-by-label]").textContent, "Group by");
  for (const option of ["none", "role", "model", "status"]) {
    assert.ok(groupBy.querySelector("[data-council-history-group-option]"),
      "the group control offers its options");
  }

  // The scrollable list is selected by contract, not by child position.
  const region = history.querySelector("[data-council-history-list]");
  assert.ok(region, "the history exposes its scrollable list");
  assert.equal(region.getAttribute("data-council-scroll"), "", "the list is the bounded scroll region");
  assert.equal(region.getAttribute("role"), "list");
  assert.equal(region.children.length, records.length + 1,
    "one column header plus every stored record");

  // Human readable rows: role, model, stored state and the named measurements.
  const cells = region.children.slice(1).map((row) => row.children);
  assert.deepEqual(cells.map((row) => row.length), [8, 8, 8, 8, 8, 8, 8]);
  assert.deepEqual(cells.map((row) => row[0].textContent),
    ["Workhorse", "Code reviewer", "Investigator", "Planner", "Workhorse", "Workhorse", "Critic"]);
  assert.deepEqual(cells.map((row) => row[1].textContent),
    ["Gemini 4 Neon", "GPT-6.3 Astra", "MiniMax M3.1 Flash", "Model unavailable", "GPT-6.1 Sol", "GPT-6.1 Sol", "Grok 4"]);
  // A live status names the row; a record without one keeps the neutral chip.
  assert.deepEqual(cells.map((row) => row[2].textContent),
    ["Cancelled", "Failed", "Closed", "Waiting", "Running", "Running", "Recorded"]);
  assert.deepEqual(cells.map((row) => row[2].getAttribute("data-tone")),
    ["halted", "failed", "ended", "waiting", "running", "running", "unknown"]);

  // The measurements are named per column, and a missing value, a reported
  // zero and a partly reported row stay three different things.
  assert.deepEqual(cells[0].slice(3).map((cell) => cell.textContent), ["—", "—", "—", "—", "—"]);
  assert.deepEqual(cells.map((row) => row.slice(3, 6).map((cell) => cell.getAttribute("data-label"))),
    Array.from({ length: 7 }, () => ["Input", "Output", "Cached"]));
  assert.equal(cells[4][3].textContent, "20.5k");
  assert.equal(cells[4][3].getAttribute("title"), "20,480 input tokens");
  assert.equal(cells[4][4].textContent, "—");
  assert.equal(cells[4][4].getAttribute("data-missing"), "");
  assert.equal(cells[4][4].getAttribute("title"), "Not reported (partly reported row)");
  assert.equal(cells[4][5].textContent, "0");
  assert.equal(cells[4][5].getAttribute("title"), "0 cached tokens");
  assert.equal(cells[4][6].textContent, "62.5 tok/s");
  assert.equal(cells[4][6].getAttribute("title"), "62.5 tokens per second");
  assert.equal(cells[4][7].textContent, "9");
  assert.equal(cells[4][7].getAttribute("title"), "9 requests");
  assert.equal(cells[5][3].textContent, "4.10k");
  assert.equal(cells[5][3].getAttribute("title"), "4,096 input tokens");
  assert.equal(cells[5][4].textContent, "0");
  assert.equal(cells[5][4].getAttribute("title"), "0 output tokens");
  assert.equal(cells[5][5].textContent, "0");
  assert.equal(cells[5][6].textContent, "40 tok/s");
  assert.equal(cells[5][6].getAttribute("title"), "40 tokens per second");
  assert.equal(cells[5][7].textContent, "1");
  assert.equal(cells[5][7].getAttribute("title"), "1 request");

  // No raw ids reach the surface and no host string is echoed into it: an
  // unreported state stays a neutral chip instead of carrying the raw text.
  const rowText = cells.map((row) => row.map((cell) => cell.textContent).join(" ")).join(" ");
  assert.ok(!/workhorse|code-reviewer|investigator|planner/.test(rowText), "no raw role ids");
  assert.ok(!/gemini-4-neon|gpt-6\.3-astra|minimax\//.test(rowText), "no raw model ids");
  assert.ok(!rowText.includes("prompt"), "no host string is echoed into the surface");

  // The history ships a scoped stylesheet that never touches upstream DOM.
  const style = history.children.find((child) => child.tag === "style");
  assert.ok(style, "the history carries its own stylesheet");
  const css = style.textContent;
  assert.match(css, /\[data-council-history\]/);
  assert.ok(!css.includes("[data-acp-"), "the history stylesheet never touches upstream DOM");
  assert.match(css, /\[data-council-history\]\{[^}]*color:CanvasText;background:var\(--acp-activity-surface,[^;]*Canvas\)+;/,
    "the panel keeps readable text on its surface");
  assert.ok(!css.includes("color-scheme"), "the panel inherits the surrounding color-scheme");
  // The activity panel owns the inset, so the view must not add a second one.
  assert.match(css, /\[data-council-history\]\{[^}]*width:100%;min-width:0;margin:0;/);
  assert.match(inlineSource, /\[data-acp-council-activity-band\]\{[^}]*padding:var\(--acp-gutter\) var\(--acp-gutter\) 0\}/,
    "the panel is inset like the adjacent activity cards");
  assert.match(css, /@container council-history/, "the narrow layout stays scoped to the panel");
  assert.match(css, /\[data-council-history-state\]\[data-tone=/, "each session state has its own chip tone");

  handle.release();
});

test("the Workbench panel never duplicates live role groups over the stored history", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const liveRows = [
    { role: "workhorse", model: "minimax/MiniMax-M3.1-Flash", status: "running", live: true },
    { role: "workhorse", model: "gpt-6.1-sol", status: "running", live: true },
    { role: "workhorse", model: "claude-sonnet-5.5", status: "waiting", live: true },
    { role: "planner", model: "grok-4", status: "waiting", live: true }
  ];
  const records = [
    { role: "workhorse", model: "minimax/MiniMax-M3.1-Flash", ownerType: "external", recorded: true,
      reason: "recorded", status: "running" },
    { role: "architect", model: "deepseek-v4-pro", ownerType: "external", recorded: true,
      reason: "succeeded", status: "succeeded" }
  ];
  const view = viewWith({
    availability: { acpEnabled: true }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 1 }
  });
  const handle = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view }, liveRows });
  await new Promise(resolve => setImmediate(resolve));

  // The compact expansion owns the live role cards; the Council panel must
  // not draw the same live roles again, or one Workhorse session appears twice.
  assert.equal(root.querySelector("[data-council-role-groups]"), null,
    "the panel does not draw a second live role list");
  assert.equal(root.walk().filter((node) => node.getAttribute("data-council-role-row") !== null).length, 0,
    "no live role row duplicates the compact expansion");

  const history = root.querySelector("[data-council-history]");
  assert.ok(history, "the Workbench surface keeps the Assignment history");
  const region = history.querySelector("[data-council-history-list]");
  assert.equal(region.children.length, 3, "one column header plus every stored record");
  assert.deepEqual(region.children.slice(1).map((row) => row.children[0].textContent),
    ["Workhorse", "Architect"], "one stored row per Workhorse and Architect record");
  handle.release();
});

test("a stored record is never an active session", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const records = [{ role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
    reason: "recorded", status: "running" }];
  const view = viewWith({
    availability: { acpEnabled: false }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 0 }
  });
  // No live evidence: a stored "running" record is history only.
  const handle = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view }, liveRows: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(root.querySelector("[data-council-role-groups]"), null,
    "a stored session never becomes an active role");
  const history = root.querySelector("[data-council-history]");
  assert.ok(history, "the stored record still reaches the history");
  handle.release();
});

test("a missing measurement reads as not reported", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const records = [
    { role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true, reason: "recorded",
      status: "running", telemetry: { presence: "none", inputTokens: 100, outputTokens: null,
        cacheReadTokens: 0, meanTokensPerSecond: null, requestCount: 2 } },
    { role: "planner", model: "grok-4", ownerType: "external", recorded: true, reason: "recorded",
      status: "running", telemetry: { presence: "none", inputTokens: null, outputTokens: null,
        cacheReadTokens: null, meanTokensPerSecond: 40, requestCount: 1 } }
  ];
  const view = viewWith({
    availability: { acpEnabled: true }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 0 }
  });
  const handle = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view }, liveRows: [] });
  await new Promise(resolve => setImmediate(resolve));
  const region = root.querySelector("[data-council-history-list]");
  const rows = region.children.slice(1);
  // Tokens reported, speed not: each column keeps its own missing mark.
  assert.equal(rows[0].children[3].textContent, "100");
  assert.equal(rows[0].children[3].getAttribute("data-label"), "Input");
  assert.equal(rows[0].children[3].getAttribute("title"), "100 input tokens");
  assert.equal(rows[0].children[4].textContent, "—");
  assert.equal(rows[0].children[4].getAttribute("data-missing"), "");
  assert.equal(rows[0].children[4].getAttribute("title"), "Not reported (partly reported row)");
  assert.equal(rows[0].children[5].textContent, "0");
  assert.equal(rows[0].children[5].getAttribute("title"), "0 cached tokens");
  assert.equal(rows[0].children[6].textContent, "—");
  assert.equal(rows[0].children[6].getAttribute("data-missing"), "");
  assert.equal(rows[0].children[7].textContent, "2");
  assert.equal(rows[0].children[7].getAttribute("title"), "2 requests");
  // Only a speed reported: the token columns say so and the rate stays exact.
  assert.equal(rows[1].children[3].textContent, "—");
  assert.equal(rows[1].children[3].getAttribute("data-missing"), "");
  assert.equal(rows[1].children[4].textContent, "—");
  assert.equal(rows[1].children[5].textContent, "—");
  assert.equal(rows[1].children[6].textContent, "40 tok/s");
  assert.equal(rows[1].children[6].getAttribute("title"), "40 tokens per second");
  assert.equal(rows[1].children[7].textContent, "1");
  assert.equal(rows[1].children[7].getAttribute("title"), "1 request");
  handle.release();
});

test("a settled record keeps its settled state in the row and in the grouping", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const records = [{ role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
    reason: "succeeded", status: "running" }];
  const view = viewWith({
    availability: { acpEnabled: true }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 1 }
  });
  const handle = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view }, liveRows: [] });
  await new Promise(resolve => setImmediate(resolve));
  const history = root.querySelector("[data-council-history]");
  const region = history.querySelector("[data-council-history-list]");
  // The settled reason wins over a stale stored status.
  assert.equal(region.children[1].children[2].textContent, "Completed");
  // The grouping follows the same state, so the row and its heading agree.
  const statusOption = history.walk().find((node) =>
    node.getAttribute("data-council-history-group-option") === "status");
  assert.ok(statusOption, "the history offers the status grouping");
  for (const listener of statusOption.children[0].listeners.get("change") || []) listener();
  await new Promise(resolve => setImmediate(resolve));
  const grouped = root.querySelector("[data-council-history-list]");
  const item = grouped.children.find((child) => child.getAttribute("data-council-history-group-item") !== null);
  assert.ok(item, "the status grouping has a heading");
  const group = item.children.find((child) => child.getAttribute("data-council-history-group-card") !== null);
  assert.ok(group, "the status grouping is a collapsible card");
  assert.equal(group.getAttribute("data-council-history-group-card"), "Completed");
  assert.equal(group.children[0].children[0].textContent, "Completed");
  handle.release();
});

function pressHistoryOption(history, selector, value) {
  const option = history.walk().find((node) => node.getAttribute(selector) === value);
  assert.ok(option, "the history offers " + value);
  const input = option.children[0];
  for (const listener of input.listeners ? (input.listeners.get("change") || []) : []) listener();
}

test("live telemetry marks only live buckets and Running requires the host live proof", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const records = [
    { role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
      reason: "recorded", status: "running", live: true,
      telemetry: { presence: "none", inputTokens: 18400, outputTokens: 6140,
        cacheReadTokens: 131100, meanTokensPerSecond: 62.5, requestCount: 3,
        tokensLive: true, speedLive: true } },
    { role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
      reason: "recorded", status: "running", live: false,
      telemetry: { presence: "none", inputTokens: 2000000, outputTokens: 1500000000,
        cacheReadTokens: null, meanTokensPerSecond: 40, requestCount: 1,
        tokensLive: false, speedLive: false } },
    { role: "planner", model: "grok-4", ownerType: "external", recorded: true,
      reason: "recorded", status: "waiting", live: true,
      telemetry: { presence: "none", inputTokens: null, outputTokens: null,
        cacheReadTokens: null, meanTokensPerSecond: null, requestCount: null,
        tokensLive: false, speedLive: false } },
    { role: "architect", model: "deepseek-v4-pro", ownerType: "external", recorded: true,
      reason: "completed", status: "completed", live: false }
  ];
  const view = viewWith({
    availability: { acpEnabled: true }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 1 }
  });
  const handle = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view } });
  await new Promise(resolve => setImmediate(resolve));

  let history = root.querySelector("[data-council-history]");
  let rows = history.querySelector("[data-council-history-list]").children.slice(1);
  assert.equal(rows.length, 4);

  // The host flags mark only the buckets they measured as live; the compact
  // text never replaces the exact value in the cell title or accessible name.
  assert.equal(rows[0].children[3].textContent, "18.4klive");
  assert.equal(rows[0].children[3].getAttribute("data-live"), "");
  assert.equal(rows[0].children[3].getAttribute("title"), "Live 18,400 input tokens");
  assert.equal(rows[0].children[4].textContent, "6.14klive");
  assert.equal(rows[0].children[5].textContent, "131.1klive");
  assert.equal(rows[0].children[6].textContent, "62.5 tok/slive");
  assert.equal(rows[0].children[6].getAttribute("title"), "Live 62.5 tokens per second");
  assert.equal(rows[0].children[7].textContent, "3");
  assert.equal(rows[0].children[7].getAttribute("data-live"), null);
  assert.equal(rows[1].children[3].textContent, "2.0M");
  assert.equal(rows[1].children[4].textContent, "1.5B");
  assert.equal(rows[1].children[3].getAttribute("data-live"), null,
    "a settled value is not marked live just because the row stores a run");
  assert.equal(rows[1].children[3].getAttribute("title"), "2,000,000 input tokens");
  assert.equal(rows[1].children[6].getAttribute("data-live"), null);

  // Running only keeps the row the host proves live and drops a stale stored
  // "running"; waiting and settled records stay out as well.
  pressHistoryOption(history, "data-council-history-filter-option", "status:running");
  history = root.querySelector("[data-council-history]");
  rows = history.querySelector("[data-council-history-list]").children.slice(1);
  assert.equal(history.querySelector("[data-council-history-count]").textContent, "(1 of 4)");
  assert.equal(rows.length, 1, "only the live running row matches Running only");
  assert.equal(rows[0].children[2].textContent, "Running");
  assert.equal(rows[0].children[2].getAttribute("data-stored"), "true");
  assert.equal(rows[0].children[3].getAttribute("title"), "Live 18,400 input tokens");

  // Group the filtered row and fold its card; a telemetry-only re-read keeps
  // both the filter choice and the card state while updating the live value.
  pressHistoryOption(history, "data-council-history-group-option", "role");
  history = root.querySelector("[data-council-history]");
  let card = history.walk().find((node) => node.getAttribute("data-council-history-group-card") === "workhorse");
  assert.ok(card, "the filtered row groups under its role");
  card.open = false;
  for (const listener of card.listeners.get("toggle") || []) listener();
  records[0].telemetry = { presence: "none", inputTokens: 25000, outputTokens: 6140,
    cacheReadTokens: 131100, meanTokensPerSecond: 71.2, requestCount: 3,
    tokensLive: true, speedLive: true };
  handle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  history = root.querySelector("[data-council-history]");
  const runningFilter = history.walk().find((node) =>
    node.getAttribute("data-council-history-filter-option") === "status:running");
  assert.equal(runningFilter.children[0].checked, true, "the Running filter survives the re-read");
  const grouped = history.querySelector("[data-council-history-list]");
  assert.equal(grouped.children.length, 1, "no empty group is drawn for a filtered-out role");
  card = grouped.children[0].children.find((node) => node.getAttribute("data-council-history-group-card") === "workhorse");
  assert.ok(card, "the role group survives the re-read");
  assert.equal(card.open, false, "the folded group stays folded after the re-read");
  rows = card.querySelector("[data-council-history-group-list]").children;
  assert.equal(rows.length, 2, "the group keeps its column header and its single matching row");
  assert.equal(rows[1].children[3].getAttribute("title"), "Live 25,000 input tokens",
    "the telemetry-only re-read reaches the rendered live cell");
  assert.equal(rows[1].children[6].getAttribute("title"), "Live 71.2 tokens per second");
  handle.release();
});

test("role and model filters narrow before grouping and keep their choices across re-reads", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const records = [
    { role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
      reason: "recorded", status: "completed", live: false },
    { role: "planner", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
      reason: "recorded", status: "completed", live: false },
    { role: "planner", model: "grok-4", ownerType: "external", recorded: true,
      reason: "recorded", status: "completed", live: false }
  ];
  const view = viewWith({
    availability: { acpEnabled: true }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 3 }
  });
  const handle = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view } });
  await new Promise(resolve => setImmediate(resolve));

  let history = root.querySelector("[data-council-history]");
  pressHistoryOption(history, "data-council-history-group-option", "role");
  history = root.querySelector("[data-council-history]");
  const roleOption = history.walk().find((node) =>
    node.getAttribute("data-council-history-filter-option") === "role:Planner");
  assert.ok(roleOption, "the role filter lists the human role name");
  for (const listener of roleOption.children[0].listeners.get("change") || []) listener();
  history = root.querySelector("[data-council-history]");
  let list = history.querySelector("[data-council-history-list]");
  assert.equal(history.querySelector("[data-council-history-count]").textContent, "(2 of 3)");
  assert.deepEqual(list.children.map((item) => item.children[0].getAttribute("data-council-history-group-card")),
    ["planner"], "role filtering happens before grouping, so no empty Workhorse group is drawn");

  const modelOption = history.walk().find((node) =>
    node.getAttribute("data-council-history-filter-option") === "model:GPT-6.1 Sol");
  assert.ok(modelOption, "the model filter lists the readable model name");
  for (const listener of modelOption.children[0].listeners.get("change") || []) listener();
  history = root.querySelector("[data-council-history]");
  list = history.querySelector("[data-council-history-list]");
  assert.equal(history.querySelector("[data-council-history-count]").textContent, "(1 of 3)");
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0].children[0].getAttribute("data-council-history-group-card"), "planner");
  const groupRows = list.children[0].querySelector("[data-council-history-group-list]").children;
  assert.equal(groupRows.length, 2, "one column header plus the surviving row");
  assert.equal(groupRows[1].children[1].textContent, "GPT-6.1 Sol");

  handle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  history = root.querySelector("[data-council-history]");
  assert.equal(history.walk().find((node) =>
    node.getAttribute("data-council-history-filter-option") === "role:Planner").children[0].checked, true);
  assert.equal(history.walk().find((node) =>
    node.getAttribute("data-council-history-filter-option") === "model:GPT-6.1 Sol").children[0].checked, true);
  assert.equal(history.walk().find((node) =>
    node.getAttribute("data-council-history-group-option") === "role").children[0].checked, true);
  assert.equal(history.querySelector("[data-council-history-count]").textContent, "(1 of 3)");
  handle.release();
});

test("status filters keep failed, cancelled and running states exact", async () => {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const records = [
    { role: "architect", model: "deepseek-v4-pro", ownerType: "external", recorded: true,
      reason: "failed", status: "failed", live: false },
    { role: "planner", model: "grok-4", ownerType: "external", recorded: true,
      reason: "cancelled", status: "cancelled", live: false },
    { role: "investigator", model: "minimax/MiniMax-M3.1-Flash", ownerType: "external", recorded: true,
      reason: "cancelling", status: "cancelling", live: true },
    { role: "code-reviewer", model: "gpt-6.3-astra", ownerType: "external", recorded: true,
      reason: "reconciliation-required", status: "failed", live: true },
    { role: "workhorse", model: "gpt-6.1-sol", ownerType: "external", recorded: true,
      reason: "recorded", status: "running", live: true },
    { role: "critic", model: "gemini-4-neon", ownerType: "external", recorded: true,
      reason: "recorded", status: "running", live: false },
    { role: "critic", model: "claude-sonnet-5.5", ownerType: "external", recorded: true,
      reason: "recorded", status: "recovering", live: true }
  ];
  const view = viewWith({
    availability: { acpEnabled: true }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 1 }
  });
  const handle = factory.mountPanelAvailability(root, { doc,
    host: { readCouncilActivityView: async () => view } });
  await new Promise(resolve => setImmediate(resolve));

  let history = root.querySelector("[data-council-history]");
  const option = (name) => history.walk().find((node) =>
    node.getAttribute("data-council-history-filter-option") === name);
  const statuses = () => history.querySelector("[data-council-history-list]")
    .children.slice(1).map((row) => row.children[2].textContent);

  const cancelledOption = option("status:cancelled");
  assert.ok(cancelledOption, "Cancelled has its own status option when a cancelled row exists");
  assert.equal(cancelledOption.children[1].textContent, "Cancelled");

  pressHistoryOption(history, "data-council-history-filter-option", "status:failed");
  history = root.querySelector("[data-council-history]");
  assert.deepEqual(statuses(), ["Failed"], "Failed matches only the actual Failed row");

  pressHistoryOption(history, "data-council-history-filter-option", "status:cancelled");
  history = root.querySelector("[data-council-history]");
  assert.deepEqual(statuses(), ["Cancelled"], "Cancelled matches its own row, never Cancelling or Failed");

  pressHistoryOption(history, "data-council-history-filter-option", "status:running");
  history = root.querySelector("[data-council-history]");
  assert.deepEqual(statuses(), ["Running"], "Running keeps only the live Running row, never Recovering or a stale run");
  const rows = history.querySelector("[data-council-history-list]").children.slice(1);
  assert.equal(rows[0].children[0].textContent, "Workhorse", "the live running row is the one the host proved");
  handle.release();
});

async function mountHistory(records) {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const root = doc.createElement("div");
  const view = viewWith({
    availability: { acpEnabled: true }, assignments: { roles: records },
    operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 1 }
  });
  factory.mountPanelAvailability(root, { doc, host: { readCouncilActivityView: async () => view } });
  await new Promise(resolve => setImmediate(resolve));
  return () => root.querySelector("[data-council-history]");
}

const historyRecord = (telemetry) => ({ role: "workhorse", model: "gpt-6.1-sol", ownerType: "external",
  recorded: true, reason: "completed", status: "completed", live: false,
  telemetry: { presence: "none", outputTokens: 5, meanTokensPerSecond: null, requestCount: 1,
    tokensLive: false, speedLive: false, ...telemetry } });

test("assignment history shows the cache read share only over the projected input buckets", async () => {
  const buckets = (inputTokens, cacheReadTokens, extra = {}) =>
    historyRecord({ inputTokens, cacheReadTokens, ...extra });
  const cases = [
    { record: buckets(50, 100, { cacheWriteTokens: 50 }), text: "100 (50.0%)", share: "50.0%" },
    // The provider reported no write count: the host says so with null.
    { record: buckets(50, 150, { cacheWriteTokens: null }), text: "150 (75.0%)", share: "75.0%" },
    { record: buckets(100, 300, { cacheWriteTokens: 0 }), text: "300 (75.0%)", share: "75.0%" },
    { record: buckets(100, 0, { cacheWriteTokens: 0 }), text: "0 (0.0%)", share: "0.0%" },
    // A host that does not project writes at all must not yield an inflated share.
    { record: buckets(100, 300), text: "300", share: null },
    { record: buckets(null, 300, { cacheWriteTokens: 0 }), text: "300", share: null },
    { record: buckets(0, 0, { cacheWriteTokens: 0 }), text: "0", share: null },
    { record: buckets(50, 100, { cacheWriteTokens: 50, tokensLive: true }), text: "100 (50.0%)live", share: "50.0%" },
  ];
  const history = await mountHistory(cases.map((entry) => entry.record));
  const rows = history().querySelector("[data-council-history-list]").children.slice(1);
  assert.equal(rows.length, cases.length);
  cases.forEach(({ text, share }, index) => {
    const cell = rows[index].children[5];
    assert.equal(cell.textContent, text, "cached text of row " + index);
    const badge = cell.querySelector("[data-council-history-share]");
    assert.equal(badge ? badge.textContent : null, share === null ? null : "(" + share + ")");
    const suffix = share === null ? "" : ", " + share + " cache read share";
    assert.equal(cell.getAttribute("title").endsWith("cached tokens" + suffix), true);
    for (const other of [3, 4]) assert.equal(rows[index].children[other].textContent.includes("%"), false);
  });
  assert.equal(rows[0].children[5].getAttribute("aria-label"), "Cached: 100 cached tokens, 50.0% cache read share");
  assert.equal(rows[7].children[5].getAttribute("aria-label"),
    "Cached: Live 100 cached tokens, 50.0% cache read share, live");
});

test("history grouping and filters wrap their options and mark only a grouped list", async () => {
  const history = await mountHistory([historyRecord({ inputTokens: 1, cacheReadTokens: 1 })]);
  const list = () => history().querySelector("[data-council-history-list]");
  const groupOptions = history().querySelector("[data-council-history-group-by]")
    .querySelector("[data-council-history-options]");
  assert.ok(groupOptions.children.length >= 2);
  assert.ok(groupOptions.children.every((label) => label.getAttribute("data-council-history-group-option") !== null));

  const rows = history().walk().filter((node) => node.getAttribute("data-council-history-filter") !== null);
  assert.deepEqual(rows.map((row) => row.getAttribute("data-council-history-filter")), ["status", "role", "model"]);
  for (const row of rows) {
    const kind = row.getAttribute("data-council-history-filter");
    const options = row.querySelector("[data-council-history-options]");
    assert.ok(options.children.length > 0, kind + " offers choices");
    assert.ok(options.children.every((label) =>
      label.getAttribute("data-council-history-filter-option").startsWith(kind + ":")));
  }
  assert.equal(history().querySelector("[data-council-history-actions]").children.length, 1);

  assert.equal(list().getAttribute("data-council-history-grouped"), null);
  pressHistoryOption(history(), "data-council-history-group-option", "role");
  assert.equal(list().getAttribute("data-council-history-grouped"), "");
  pressHistoryOption(history(), "data-council-history-group-option", "none");
  assert.equal(list().getAttribute("data-council-history-grouped"), null);
});

const openRecord = (model, extra = {}) => ({ ...historyRecord({ inputTokens: 1, cacheReadTokens: 1 }),
  model, reason: "recorded", status: "running", live: true, ...extra });
const historyRows = (history) => history().walk()
  .filter((node) => node.getAttribute("data-council-history-row") !== null)
  .map((row) => row.children[2].textContent);

test("history shows the Sessions card states, groups them and filters them", async () => {
  const history = await mountHistory([
    openRecord("neon"),
    openRecord("sonnet-a", { displayState: "waiting-follow-up" }),
    openRecord("sonnet-b", { displayState: "waiting-follow-up", live: false }),
    openRecord("old", { displayState: "stale" }),
    openRecord("disk", { displayState: "saved" }),
    openRecord("broken", { displayState: "failed" }),
    openRecord("healing", { displayState: "recovering" }),
  ]);
  const shown = () => historyRows(history);
  assert.deepEqual(shown(), ["Running", "Waiting for follow-up", "Waiting for follow-up",
    "Open · status stale", "Saved", "Failed", "Recovering"]);

  pressHistoryOption(history(), "data-council-history-filter-option", "status:running");
  assert.deepEqual(shown(), ["Running"]);
  pressHistoryOption(history(), "data-council-history-filter-option", "status:waiting");
  assert.deepEqual(shown(), ["Waiting for follow-up", "Waiting for follow-up"]);
  pressHistoryOption(history(), "data-council-history-filter-option", "status:failed");
  assert.deepEqual(shown(), ["Failed"]);

  pressHistoryOption(history(), "data-council-history-filter-option", "status:all");
  pressHistoryOption(history(), "data-council-history-group-option", "status");
  const groups = history().walk()
    .map((node) => node.getAttribute("data-council-history-group-card")).filter((key) => key !== null);
  assert.deepEqual(groups,
    ["Running", "Waiting for follow-up", "Open · status stale", "Saved", "Failed", "Recovering"]);
});

// A panel mount inside a document that reports timers and events.
async function mountPolled(records, { mode = "panel", gate = null, conversationId, openSession, generation = 0 } = {}) {
  const factory = acpCouncilActivityViewFactory();
  const doc = makeDoc();
  const timers = new Map();
  const listeners = new Map();
  let timerId = 0;
  doc.defaultView = {
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  };
  doc.addEventListener = (type, listener) => listeners.set(type, listener);
  doc.removeEventListener = (type, listener) => { if (listeners.get(type) === listener) listeners.delete(type); };
  const root = doc.createElement("div");
  const host = { records, reads: 0, gate, generation,
    onCouncilActivityAuthzInvalidation(listener) { this.signal = listener; return () => {}; },
    async readCouncilActivityView(request) {
    this.reads += 1;
    const view = viewWith({ availability: { acpEnabled: true }, assignments: { roles: this.records },
      operationalUsage: { presence: "unavailable" }, quiet: { inlineQuiet: false }, progress: { settled: 1 } });
    view.binding = { ...view.binding, authzGeneration: this.generation };
    if (request?.conversationId) view.binding.taskId = request.conversationId;
    if (this.gate) await this.gate;
    return view;
  } };
  const mount = mode === "panel" ? factory.mountPanelAvailability : factory.mountInlineBand;
  const handle = mount(root, { doc, host, conversationId, openSession });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  const history = () => root.querySelector("[data-council-history]");
  return { doc, root, host, handle, history, timers, listeners, settle,
    async emit(type = "toggle") { listeners.get(type)?.(); await settle(); },
    async open(value = true) { history().open = value; await this.emit(); },
    async fire() {
      assert.equal(timers.size, 1, "exactly one re-read is pending");
      const [[id, callback]] = timers;
      timers.delete(id);
      callback();
      await settle();
    } };
}

test("open sessions are re-read so a follow-up turn moves from waiting to running", async () => {
  const f = await mountPolled([openRecord("sonnet", { displayState: "waiting-follow-up" })]);
  assert.deepEqual(historyRows(f.history), ["Waiting for follow-up"]);
  assert.deepEqual([f.host.reads, f.timers.size], [1, 0], "a collapsed history is not polled");

  await f.open();
  assert.deepEqual([f.host.reads, f.timers.size], [2, 1], "opening reads at once");
  await f.emit();
  assert.equal(f.host.reads, 2, "an unrelated toggle reads nothing");

  f.host.records = [openRecord("sonnet")];
  await f.fire();
  assert.deepEqual(historyRows(f.history), ["Running"]);
  assert.equal(f.history().open, true);
});

test("a telemetry-only change refills the visible rows without repainting", async () => {
  const f = await mountPolled([openRecord("sonnet")]);
  await f.open();
  const card = f.history();
  const row = () => f.history().walk().find((node) => node.getAttribute("data-council-history-row") !== null);
  const before = row();
  assert.equal(before.children[3].textContent, "1");
  const record = openRecord("sonnet");
  f.host.records = [{ ...record, telemetry: { ...record.telemetry, inputTokens: 7, tokensLive: true } }];
  await f.fire();
  assert.equal(f.history(), card, "the history card is not replaced");
  assert.equal(row(), before, "the row is not replaced");
  assert.equal(before.children[3].textContent, "7live");
  assert.equal(card.open, true);
});

test("nothing is re-read while the history is collapsed, hidden, detached or unmounted", async () => {
  const f = await mountPolled([openRecord("sonnet")]);
  await f.open();
  let reads = f.host.reads;
  const stopped = async (label) => {
    assert.deepEqual([f.host.reads, f.timers.size], [reads, 0], label);
  };
  const reopened = async (label) => {
    reads += 1;
    assert.deepEqual([f.host.reads, f.timers.size], [reads, 1], label);
  };

  await f.open(false);
  await stopped("collapsed history");
  await f.open();
  await reopened("reopened history");

  f.doc.visibilityState = "hidden";
  await f.emit("visibilitychange");
  await stopped("hidden page");
  f.doc.visibilityState = "visible";
  await f.emit("visibilitychange");
  await reopened("visible page");

  f.root.parentNode = { tagName: "DETAILS", open: false, parentNode: null };
  await f.emit();
  await stopped("collapsed panel");
  f.root.parentNode.open = true;
  await f.emit();
  await reopened("reopened panel");

  f.root.isConnected = false;
  await f.fire();
  await stopped("detached panel");
  f.root.isConnected = true;
  await f.emit();
  await reopened("attached panel");

  f.handle.release();
  assert.deepEqual([f.timers.size, f.listeners.size], [0, 0], "release removes timers and listeners");
});

test("re-reads never overlap, stop without a live session and resume on reopening", async () => {
  const f = await mountPolled([openRecord("sonnet")]);
  await f.open();
  let release;
  f.host.gate = new Promise((resolve) => { release = resolve; });
  await f.fire();
  const reads = f.host.reads;
  await f.open(false);
  await f.open();
  assert.deepEqual([f.host.reads, f.timers.size], [reads, 0], "no second read while one is in flight");
  release();
  f.host.gate = null;
  await f.settle();
  assert.equal(f.timers.size, 1);

  f.root.parentNode = { tagName: "DETAILS", open: true, parentNode: null };
  f.host.records = [];
  await f.fire();
  assert.equal(f.history(), null);
  assert.equal(f.timers.size, 0, "an emptied list is not polled");
  f.host.records = [openRecord("sonnet")];
  f.root.parentNode.open = false;
  await f.emit();
  f.root.parentNode.open = true;
  await f.emit();
  assert.deepEqual(historyRows(f.history), ["Running"], "reopening the panel reads the new list");
  assert.equal(f.history().open, true, "the new history card stays as the owner left it");
  assert.equal(f.timers.size, 1, "polling resumes with the open history");

  f.host.records = [openRecord("sonnet", { status: "succeeded", reason: "completed", live: false })];
  await f.fire();
  assert.equal(f.timers.size, 0, "a list without a live session is not polled");
});

test("the inline surface never re-reads on a timer or a toggle", async () => {
  const f = await mountPolled([openRecord("sonnet")], { mode: "inline" });
  await f.emit();
  await f.emit("visibilitychange");
  assert.deepEqual([f.host.reads, f.timers.size, f.listeners.size], [1, 0, 0]);
});

const HISTORY_PREFS_KEY = "codex-linux-acp-council-history-view-v1";

function useStorage(t, descriptor) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, ...descriptor });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, "localStorage", prior);
    else delete globalThis.localStorage;
  });
}

function memoryStorage(t) {
  const data = new Map();
  const storage = { data, writes: 0,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem(key, value) { this.writes += 1; data.set(key, String(value)); },
    entries: () => JSON.parse(data.get(HISTORY_PREFS_KEY) ?? "[]") };
  useStorage(t, { value: storage });
  return storage;
}

const rememberedRecords = () => [openRecord("neon"),
  openRecord("sonnet", { role: "reviewer", displayState: "waiting-follow-up" })];
const toggle = (node) => { for (const listener of node.listeners.get("toggle") ?? []) listener(); };
const checkedOptions = (history) => history().walk()
  .filter((node) => node.children?.[0]?.checked === true)
  .map((node) => node.getAttribute("data-council-history-filter-option") ??
    node.getAttribute("data-council-history-group-option"));
const roleOption = (history) => history().walk()
  .map((node) => node.getAttribute("data-council-history-filter-option"))
  .find((value) => value?.startsWith("role:"));
const groupCards = (history) => history().querySelectorAll("[data-council-history-group-card]");
const chooseStatus = (f, value) =>
  pressHistoryOption(f.history(), "data-council-history-filter-option", "status:" + value);
const chooseGroup = (f, value) =>
  pressHistoryOption(f.history(), "data-council-history-group-option", value);

async function openHistory(f) {
  f.history().open = true;
  toggle(f.history());
  await f.emit();
}

test("history selections return on remounting the same conversation only", async (t) => {
  const storage = memoryStorage(t);
  const first = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
  await openHistory(first);
  chooseStatus(first, "running");
  const role = roleOption(first.history);
  pressHistoryOption(first.history(), "data-council-history-filter-option", role);
  chooseGroup(first, "role");
  const [card] = groupCards(first.history);
  card.open = false;
  toggle(card);
  first.handle.release();

  const again = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
  assert.equal(again.history().open, true);
  assert.deepEqual(checkedOptions(again.history).sort(), ["role", role, "status:running"].sort());
  assert.deepEqual(groupCards(again.history).map((entry) => entry.open), [false]);
  assert.deepEqual(historyRows(again.history), ["Running"]);
  assert.deepEqual([again.host.reads, again.timers.size], [1, 1], "a fresh read, then live re-reads");

  const other = await mountPolled(rememberedRecords(), { conversationId: "task-two" });
  assert.equal(Boolean(other.history().open), false);
  assert.deepEqual(checkedOptions(other.history).sort(), ["none", "status:all"]);

  const [[id, saved]] = storage.entries();
  assert.equal(id, "task-one");
  assert.deepEqual(Object.keys(saved).sort(),
    ["collapsed", "grant", "groupBy", "model", "open", "role", "sort", "status"], "selections only");
});

test("a selection matching nothing stays visible and Clear filters sticks", async (t) => {
  memoryStorage(t);
  const first = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
  await openHistory(first);
  chooseStatus(first, "running");
  const role = roleOption(first.history);
  pressHistoryOption(first.history(), "data-council-history-filter-option", role);
  first.handle.release();

  const others = [openRecord("sonnet", { role: "reviewer", displayState: "waiting-follow-up" })];
  const again = await mountPolled(others, { conversationId: "task-one" });
  assert.deepEqual(historyRows(again.history), []);
  assert.deepEqual(checkedOptions(again.history).sort(), ["none", role, "status:running"].sort());
  const clear = again.history().walk()
    .find((node) => node.getAttribute("data-acp-focus") === "clear-history-filters-empty");
  for (const listener of clear.listeners.get("click")) listener();
  again.handle.release();

  const cleared = await mountPolled(others, { conversationId: "task-one" });
  assert.deepEqual(checkedOptions(cleared.history).sort(), ["none", "status:all"]);
  assert.deepEqual(historyRows(cleared.history), ["Waiting for follow-up"]);
  assert.equal(cleared.history().open, true);
});

test("stale surfaces and replaced or unmounted cards never write older selections", async (t) => {
  const storage = memoryStorage(t);
  const sessions = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
  const workbench = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
  chooseStatus(sessions, "waiting");
  chooseGroup(workbench, "role");
  assert.equal(storage.entries()[0][1].status, "waiting", "only the changed field is written");
  assert.equal(storage.entries()[0][1].groupBy, "role");

  const replaced = workbench.history();
  chooseGroup(workbench, "model");
  const writes = storage.writes;
  replaced.open = true;
  toggle(replaced);
  assert.equal(storage.writes, writes, "a replaced card writes nothing");

  const unmounted = workbench.history();
  const [card] = groupCards(workbench.history);
  workbench.handle.release();
  unmounted.open = true;
  toggle(unmounted);
  card.open = false;
  toggle(card);
  assert.equal(storage.writes, writes, "an unmounted surface writes nothing");
});

test("remembered selections are validated and bounded", async (t) => {
  const storage = memoryStorage(t);
  for (const raw of ["{not json", JSON.stringify({ "task-one": {} }), JSON.stringify([["task-one",
    { open: "yes", groupBy: "__proto__", status: 9, role: "Neon", collapsed: [1, "x".repeat(200)] }]])]) {
    storage.data.set(HISTORY_PREFS_KEY, raw);
    const f = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
    assert.equal(Boolean(f.history().open), false);
    assert.deepEqual(checkedOptions(f.history).sort(), ["none", "status:all"]);
    f.handle.release();
  }
  storage.data.set(HISTORY_PREFS_KEY,
    JSON.stringify(Array.from({ length: 60 }, (_, index) => ["other-" + index, {}])));
  const f = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
  chooseStatus(f, "waiting");
  assert.equal(storage.entries().length, 50);
  assert.equal(storage.entries().at(-1)[0], "task-one");
});

test("history selections still work without storage", async (t) => {
  useStorage(t, { get() { throw new Error("storage unavailable"); } });
  const f = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
  await openHistory(f);
  chooseStatus(f, "running");
  assert.deepEqual(historyRows(f.history), ["Running"]);
  assert.equal(f.history().open, true);
});

const openButtons = (f) => f.root.querySelectorAll("[data-council-history-open]");
const press = (button) => { for (const listener of button.listeners.get("click")) listener(); };
const keyed = (model, letter, extra = {}) => openRecord(model, { sessionKey: letter.repeat(64), ...extra });

test("the model opens exactly the session named by its row key", async (t) => {
  const storage = memoryStorage(t);
  const opened = [];
  const f = await mountPolled([keyed("sonnet", "a"), keyed("sonnet", "b"), keyed("neon", "c"),
    keyed("neon", "c"), openRecord("opus"), keyed("", "d"), openRecord("haiku", { sessionKey: "ct_raw" })],
    { conversationId: "task-one", openSession: (key, scope) => { opened.push([key, scope]); return true; } });
  const buttons = openButtons(f);
  assert.equal(buttons.length, 2, "duplicated, missing and malformed keys and models stay plain text");
  assert.equal(buttons[0].tag, "button");
  assert.equal(buttons[0].type, "button");
  assert.equal(buttons[0].textContent, buttons[1].textContent);
  press(buttons[1]);
  press(buttons[0]);
  await f.settle();
  assert.deepEqual(opened, [["b".repeat(64), { conversationId: "task-one" }],
    ["a".repeat(64), { conversationId: "task-one" }]]);
  assert.equal(f.root.walk().some((node) => [...(node.attrs?.values() ?? [])]
    .some((value) => value.includes("a".repeat(64)))), false, "no key in the DOM");

  await openHistory(f);
  chooseStatus(f, "running");
  assert.equal(JSON.stringify([...storage.data]).includes("a".repeat(64)), false, "no key in storage");

  const button = openButtons(f)[0];
  f.host.records = [keyed("sonnet", "a", { telemetry: { ...openRecord("sonnet").telemetry, inputTokens: 900 } }),
    ...f.host.records.slice(1)];
  await f.fire();
  assert.equal(openButtons(f)[0], button, "a telemetry re-read keeps the focused button");

  f.handle.release();
  press(button);
  await f.settle();
  assert.equal(opened.length, 2, "an unmounted panel opens nothing");
});

test("an unresolved or failing open is announced and changes nothing", async () => {
  for (const openSession of [() => false, async () => false, () => { throw new Error("gone"); },
    () => Promise.reject(new Error("gone"))]) {
    const f = await mountPolled([keyed("sonnet", "a")], { conversationId: "task-one", openSession });
    press(openButtons(f)[0]);
    await f.settle();
    assert.equal(f.root.querySelector("[data-council-live]").textContent, "This session could not be opened.");
    assert.equal(openButtons(f).length, 1);
  }
});

test("the model stays plain text without a callback, a conversation or a panel", async () => {
  const records = [keyed("sonnet", "a")];
  const openSession = () => true;
  for (const options of [{ conversationId: "task-one" }, { openSession },
    { conversationId: "task-one", openSession, mode: "inline" }]) {
    const f = await mountPolled(records, options);
    assert.equal(openButtons(f).length, 0);
  }
});

test("a new grant closes the history and its navigation but keeps filters and grouping", async (t) => {
  memoryStorage(t);
  const opened = [];
  const records = [keyed("neon", "a")];
  const options = { conversationId: "task-one", openSession: (key) => { opened.push(key); return true; } };
  const chosen = ["role", "status:running"];
  const f = await mountPolled(records, options);
  const details = () => f.root.walk().find((node) => node.getAttribute?.("data-council-details") === "");
  await openHistory(f);
  chooseStatus(f, "running");
  chooseGroup(f, "role");
  details().open = true;
  const stale = openButtons(f)[0];

  // The re-read returns identical rows under a new grant.
  f.host.generation = 1;
  await f.fire();
  assert.equal(Boolean(f.history().open), false);
  assert.equal(Boolean(details().open), false);
  assert.deepEqual(checkedOptions(f.history).sort(), chosen);
  press(stale);
  await f.settle();
  assert.deepEqual(opened, [], "a button from the earlier grant opens nothing");
  f.handle.release();

  const later = await mountPolled(records, { ...options, generation: 1 });
  assert.equal(Boolean(later.history().open), false, "opened under another grant");
  assert.deepEqual(checkedOptions(later.history).sort(), chosen);
  await openHistory(later);
  later.handle.release();

  const same = await mountPolled(records, { ...options, generation: 1 });
  assert.equal(same.history().open, true, "the same grant restores it");
  assert.deepEqual(checkedOptions(same.history).sort(), chosen);
});

// Every place a model's name can reach a reader: text, attributes and accessible names.
const mentions = (f, text) => [f.root.textContent ?? "",
  ...f.root.walk().flatMap((node) => [...(node.attrs?.values() ?? [])])]
  .some((value) => String(value).toLowerCase().includes(text));

test("a stricter grant withholds a model it no longer names from the controls, labels and storage", async (t) => {
  const storage = memoryStorage(t);
  const options = { conversationId: "task-one" };
  const f = await mountPolled(rememberedRecords(), options);
  await openHistory(f);
  chooseGroup(f, "model");
  pressHistoryOption(f.history(), "data-council-history-filter-option", "model:Sonnet");
  const folded = [...groupCards(f.history)].find((card) => card.getAttribute("data-council-history-group-card") === "Sonnet");
  assert.ok(folded, "the withheld model has its group card");
  folded.open = false;
  toggle(folded);
  assert.equal(mentions(f, "sonnet"), true, "the earlier grant showed the model");
  assert.equal(JSON.stringify(storage.entries()).toLowerCase().includes("sonnet"), true, "its choice was remembered");

  // The re-read names only another model under a stricter grant.
  f.host.records = [openRecord("neon")];
  f.host.generation = 1;
  await f.fire();
  assert.equal(mentions(f, "sonnet"), false, "no text, attribute or accessible name keeps the withheld model");
  assert.equal(checkedOptions(f.history).some((value) => value.startsWith("model:")), false);
  assert.equal(JSON.stringify(storage.entries()).toLowerCase().includes("sonnet"), false, "the saved choice and fold are dropped");

  // Reopening the history under the new grant still offers only the models it names.
  await openHistory(f);
  assert.equal(mentions(f, "sonnet"), false, "reopening does not bring it back");
  assert.equal(f.history().walk().some((node) => node.getAttribute?.("data-council-history-filter-option") === "model:Neon"), true);
  f.handle.release();
});

test("a remount under a stricter grant never restores a saved model the new grant withholds", async (t) => {
  const storage = memoryStorage(t);
  const options = { conversationId: "task-one" };
  const first = await mountPolled(rememberedRecords(), options);
  await openHistory(first);
  pressHistoryOption(first.history(), "data-council-history-filter-option", "model:Sonnet");
  assert.equal(JSON.stringify(storage.entries()).toLowerCase().includes("sonnet"), true);
  first.handle.release();

  const later = await mountPolled([openRecord("neon")], { ...options, generation: 1 });
  assert.equal(mentions(later, "sonnet"), false, "the remount shows nothing of the withheld model");
  await openHistory(later);
  assert.equal(mentions(later, "sonnet"), false, "opening it does not either");
  assert.equal(checkedOptions(later.history).some((value) => value.startsWith("model:")), false);
  assert.equal(JSON.stringify(storage.entries()).toLowerCase().includes("sonnet"), false);
  later.handle.release();
});

test("a model choice that matches nothing is kept under the same grant", async (t) => {
  memoryStorage(t);
  const f = await mountPolled(rememberedRecords(), { conversationId: "task-one" });
  await openHistory(f);
  pressHistoryOption(f.history(), "data-council-history-filter-option", "model:Sonnet");
  f.host.records = [openRecord("neon")];
  await f.fire();
  assert.equal(checkedOptions(f.history).includes("model:Sonnet"), true, "the owner's no-match filter stays");
  f.handle.release();
});

test("an authorization signal or a purge closes the open history", async () => {
  for (const [generation, purge] of [[1, false], [0, true]]) {
    const f = await mountPolled([openRecord("neon")]);
    await openHistory(f);
    f.host.generation = generation;
    f.host.signal({ authzGeneration: generation, purge });
    await f.settle();
    assert.equal(Boolean(f.history().open), false, "purge " + purge);
    f.handle.release();
  }
});

// --- Sorting the numeric columns of the Assignment history ------------------

const sortTelemetry = (inputTokens, outputTokens, cacheReadTokens, meanTokensPerSecond, requestCount, extra = {}) =>
  ({ presence: "none", inputTokens, outputTokens, cacheReadTokens, meanTokensPerSecond, requestCount,
    tokensLive: false, speedLive: false, ...extra });
const sortRow = (model, telemetry, extra = {}) => ({ ...historyRecord({}), model, telemetry, ...extra });
// a and d tie on every column but the output; c reports only its input; f withholds telemetry.
const sortRows = () => [
  sortRow("m-a", sortTelemetry(18400, 6140, 131100, 62.5, 3)),
  sortRow("m-b", sortTelemetry(2000000, 100, 5, 40, 0)),
  sortRow("m-c", sortTelemetry(900, null, null, null, null)),
  sortRow("m-d", sortTelemetry(18400, 50, 131100, 62.5, 3)),
  sortRow("m-e", sortTelemetry(7, 7000, 0, 0.4, 12)),
  sortRow("m-f", { presence: "unavailable" })
];
const sortModels = (f, scope = null) => {
  const holder = scope ?? f.history();
  return holder.querySelectorAll("[data-council-history-row]")
    .map((row) => row.children[1].textContent.toLowerCase().replace(" ", "-"));
};
const sortButtons = (f, key) => f.history().querySelectorAll("[data-council-history-sort]")
  .filter((button) => button.getAttribute("data-council-history-sort") === key);
async function clickSort(f, key, scope = "") {
  const button = sortButtons(f, key).find((entry) => entry.getAttribute("data-council-history-sort-scope") === scope);
  assert.ok(button, "the history offers a sort button for " + key);
  for (const listener of button.listeners.get("click") ?? []) listener();
  await f.settle();
}
const sortState = (f, key, scope = "") => sortButtons(f, key)
  .find((entry) => entry.getAttribute("data-council-history-sort-scope") === scope);

test("the five numeric columns sort ascending, descending and back by raw number, missing last", async () => {
  const f = await mountPolled(sortRows());
  await openHistory(f);
  const stored = ["m-a", "m-b", "m-c", "m-d", "m-e", "m-f"];
  assert.deepEqual(sortModels(f), stored, "no sort by default: the stored order");
  const labels = { input: "Input", output: "Output", cached: "Cached", speed: "Avg speed", requests: "Requests" };
  for (const [key, label] of Object.entries(labels)) {
    const button = sortState(f, key);
    assert.equal(button.tag, "button");
    assert.equal(button.getAttribute("type") ?? button.type, "button");
    assert.equal(button.getAttribute("data-sort"), "none");
    assert.match(button.getAttribute("aria-label"), new RegExp("^Sort by " + label + ", not sorted"));
    assert.equal(button.children[0].textContent, label);
  }
  // Equal values keep the stored order in both directions; unreported rows stay last in both.
  const expected = {
    input: [["m-e", "m-c", "m-a", "m-d", "m-b", "m-f"], ["m-b", "m-a", "m-d", "m-c", "m-e", "m-f"]],
    output: [["m-d", "m-b", "m-a", "m-e", "m-c", "m-f"], ["m-e", "m-a", "m-b", "m-d", "m-c", "m-f"]],
    cached: [["m-e", "m-b", "m-a", "m-d", "m-c", "m-f"], ["m-a", "m-d", "m-b", "m-e", "m-c", "m-f"]],
    speed: [["m-e", "m-b", "m-a", "m-d", "m-c", "m-f"], ["m-a", "m-d", "m-b", "m-e", "m-c", "m-f"]],
    requests: [["m-b", "m-a", "m-d", "m-e", "m-c", "m-f"], ["m-e", "m-a", "m-d", "m-b", "m-c", "m-f"]]
  };
  for (const key of Object.keys(labels)) {
    await clickSort(f, key);
    assert.deepEqual(sortModels(f), expected[key][0], key + " ascending");
    assert.equal(sortState(f, key).getAttribute("data-sort"), "asc");
    assert.equal(sortState(f, key).children[1].textContent, "\u25B2", "the arrow names the direction");
    assert.match(sortState(f, key).getAttribute("aria-label"), /ascending\. Activate for descending/);
    await clickSort(f, key);
    assert.deepEqual(sortModels(f), expected[key][1], key + " descending");
    assert.equal(sortState(f, key).getAttribute("data-sort"), "desc");
    assert.equal(sortState(f, key).children[1].textContent, "\u25BC");
    await clickSort(f, key);
    assert.deepEqual(sortModels(f), stored, key + " back to the stored order");
    assert.equal(sortState(f, key).getAttribute("data-sort"), "none");
  }
  // Only one column sorts at a time.
  await clickSort(f, "input");
  await clickSort(f, "output");
  assert.equal(sortState(f, "input").getAttribute("data-sort"), "none");
  assert.equal(sortState(f, "output").getAttribute("data-sort"), "asc");
});

test("Cached sorts by the cache read count, never by its share", async () => {
  const f = await mountPolled([
    sortRow("m-x", sortTelemetry(1000, 5, 1000, 1, 1, { cacheWriteTokens: 0 })),
    sortRow("m-y", sortTelemetry(10, 5, 500, 1, 1, { cacheWriteTokens: 0 })),
    sortRow("m-z", sortTelemetry(10, 5, null, 1, 1, { cacheWriteTokens: 0 }))
  ]);
  await openHistory(f);
  await clickSort(f, "cached");
  assert.deepEqual(sortModels(f), ["m-y", "m-x", "m-z"], "500 before 1000 although its share is higher");
  await clickSort(f, "cached");
  assert.deepEqual(sortModels(f), ["m-x", "m-y", "m-z"]);
});

test("a sorted history keeps its filters, its groups and its group order", async () => {
  const f = await mountPolled([
    sortRow("m-a", sortTelemetry(30, 1, 1, 1, 1), { role: "workhorse" }),
    sortRow("m-b", sortTelemetry(10, 1, 1, 1, 1), { role: "workhorse" }),
    sortRow("m-c", sortTelemetry(50, 1, 1, 1, 1), { role: "reviewer" }),
    sortRow("m-d", sortTelemetry(20, 1, 1, 1, 1), { role: "reviewer" }),
    sortRow("m-e", sortTelemetry(40, 1, 1, 1, 1), { role: "workhorse", status: "failed", reason: "failed" })
  ]);
  await openHistory(f);
  chooseGroup(f, "role");
  await clickSort(f, "input", "workhorse");
  const cards = groupCards(f.history);
  assert.equal(cards.length, 2, "two role groups");
  assert.deepEqual(cards.map((card) => card.getAttribute("data-council-history-group-card")),
    ["workhorse", "reviewer"], "the groups keep their order");
  assert.deepEqual(sortModels(f, cards[0]), ["m-b", "m-a", "m-e"], "sorted inside the first group");
  assert.deepEqual(sortModels(f, cards[1]), ["m-d", "m-c"], "sorted inside the second group");
  assert.equal(cards[0].querySelectorAll("[data-council-history-sort]").length, 5, "each group names its columns");
  assert.equal(cards[1].querySelectorAll("[data-council-history-sort]").length, 5);
  // The other group's header drives the same sort and flips it.
  await clickSort(f, "input", "reviewer");
  assert.deepEqual(sortModels(f, groupCards(f.history)[1]), ["m-c", "m-d"], "descending");
  // Filters narrow the rows first; the sort holds over what is left.
  chooseStatus(f, "completed");
  assert.equal(sortState(f, "input", "workhorse").getAttribute("data-sort"), "desc");
  const afterFilter = groupCards(f.history);
  assert.deepEqual(sortModels(f, afterFilter[0]), ["m-a", "m-b"], "the failed row is filtered out");
  assert.deepEqual(sortModels(f, afterFilter[1]), ["m-c", "m-d"]);
  // Ungrouped again: one flat sorted list of the filtered rows.
  chooseGroup(f, "none");
  assert.deepEqual(sortModels(f), ["m-c", "m-a", "m-d", "m-b"]);
});

test("a live value that moves a row repaints the order; one that does not leaves the rows alone", async () => {
  const live = (model, input) => openRecord(model, { telemetry: sortTelemetry(input, 1, 1, 1, 1, { tokensLive: true }) });
  const f = await mountPolled([live("m-a", 30), live("m-b", 10), live("m-c", 20)]);
  await f.open();
  await clickSort(f, "input");
  assert.deepEqual(sortModels(f), ["m-b", "m-c", "m-a"]);
  const card = f.history();
  const firstRow = () => f.history().querySelector("[data-council-history-row]");
  const row = firstRow();
  f.host.records = [live("m-a", 31), live("m-b", 11), live("m-c", 21)];
  await f.fire();
  assert.equal(f.history(), card, "the order held, so nothing is replaced");
  assert.equal(firstRow(), row);
  assert.equal(row.children[3].textContent, "11live", "the value is refilled in place");
  f.host.records = [live("m-a", 31), live("m-b", 50), live("m-c", 21)];
  await f.fire();
  assert.deepEqual(sortModels(f), ["m-c", "m-a", "m-b"], "the new value moved its row");
  assert.equal(sortState(f, "input").getAttribute("data-sort"), "asc", "the sort holds");
  assert.equal(f.history().open, true);
});

test("the sort header returns keyboard focus to the pressed column after the repaint", async (t) => {
  const proto = Object.getPrototypeOf(makeDoc().createElement("div"));
  const focused = [];
  proto.focus = function () { focused.push([this.getAttribute("data-council-history-sort"), this.getAttribute("data-sort")]); };
  t.after(() => { delete proto.focus; });
  const f = await mountPolled(sortRows());
  await openHistory(f);
  await clickSort(f, "speed");
  await clickSort(f, "speed");
  assert.deepEqual(focused, [["speed", "asc"], ["speed", "desc"]]);
});

test("the sort is remembered per conversation and unknown stored sorts are ignored", async (t) => {
  const storage = memoryStorage(t);
  const first = await mountPolled(sortRows(), { conversationId: "task-one" });
  await openHistory(first);
  await clickSort(first, "output");
  await clickSort(first, "output");
  assert.equal(storage.entries()[0][1].sort, "output:desc");
  const again = await mountPolled(sortRows(), { conversationId: "task-one" });
  assert.deepEqual(sortModels(again), ["m-e", "m-a", "m-b", "m-d", "m-c", "m-f"], "the same chat returns sorted");
  assert.equal(sortState(again, "output").getAttribute("data-sort"), "desc");
  const other = await mountPolled(sortRows(), { conversationId: "task-two" });
  assert.deepEqual(sortModels(other), ["m-a", "m-b", "m-c", "m-d", "m-e", "m-f"], "another chat has no sort");
  await clickSort(again, "output");
  assert.equal(storage.entries().find(([id]) => id === "task-one")[1].sort, null, "cleared sorts are stored as none");
  for (const junk of ["output:sideways", "__proto__:asc", "output", 7, "constructor:desc"]) {
    storage.data.set(HISTORY_PREFS_KEY, JSON.stringify([["task-junk", { sort: junk }]]));
    const mounted = await mountPolled(sortRows(), { conversationId: "task-junk" });
    assert.deepEqual(sortModels(mounted), ["m-a", "m-b", "m-c", "m-d", "m-e", "m-f"], String(junk));
  }
});

test("the narrow view keeps the sort buttons while the other column names fold away", () => {
  assert.doesNotMatch(factorySource, /\[data-council-history-head\]\{display:none\}/);
  assert.match(factorySource, /@container council-history \(max-width:46rem\)\{[^@]*\[data-council-history-head\]\{display:flex/);
  assert.match(factorySource, /\[data-council-history-head\]::before\{content:'Sort by'/);
  assert.match(factorySource, /\[data-council-history-head\]>span\{display:none\}/);
});

test("an unsorted column draws a full-contrast up-and-down pair and a sorted one keeps its single triangle", async () => {
  const f = await mountPolled(sortRows());
  await openHistory(f);
  const css = f.history().walk().filter((node) => node.tag === "style").map((node) => node.textContent).join("");
  const none = "[data-council-history-sort][data-sort=none] [data-council-history-sort-arrow]";
  assert.ok(css.includes(none + "{opacity:1;color:CanvasText;font-size:0;display:inline-grid;gap:2px;" +
    "align-content:center;width:12px;height:16px}"), "the pair is full contrast and sized by the owner's rule");
  assert.ok(css.includes(none + "::before," + none + '::after{content:"";justify-self:center;' +
    "border-left:5px solid transparent;border-right:5px solid transparent;border-bottom:5px solid currentColor}"));
  assert.ok(css.includes(none + "::after{transform:rotate(180deg)}"), "the second triangle points down");
  assert.doesNotMatch(css, /sort-arrow\]\{opacity:\.45\}/, "the faint arrow is gone");
  // The arrow rules win by specificity alone. Other history rules may use !important; these must not.
  const arrowRules = css.split("}").filter((rule) => rule.includes("sort-arrow"));
  assert.ok(arrowRules.length >= 4, "the arrow rules are present");
  assert.doesNotMatch(arrowRules.join("}"), /!important/);
  // Every header stays a titled keyboard button with a hidden arrow; only the sorted one shows one triangle.
  const buttons = f.history().querySelectorAll("[data-council-history-sort]");
  assert.equal(buttons.length, 5);
  for (const button of buttons) {
    assert.equal(button.tag, "button");
    assert.equal(button.getAttribute("data-sort"), "none");
    assert.match(button.getAttribute("title"), /^Sort by .+, not sorted\./);
    assert.equal(button.children[1].getAttribute("aria-hidden"), "true");
  }
  await clickSort(f, "output");
  const sorted = sortState(f, "output");
  assert.equal(sorted.children[1].textContent, "\u25B2", "one triangle when sorted");
  assert.equal(sorted.children[1].getAttribute("aria-hidden"), "true");
  assert.equal(sorted.getAttribute("data-sort"), "asc");
  assert.match(sorted.getAttribute("title"), /ascending\. Activate for descending/);
  assert.equal(sortState(f, "input").getAttribute("data-sort"), "none");
});

test("a telemetry refresh that swaps rows returns keyboard focus to the same control", async (t) => {
  const proto = Object.getPrototypeOf(makeDoc().createElement("div"));
  const focused = [];
  proto.focus = function () { focused.push(this); };
  proto.contains = function (other) { return other === this || this.walk().includes(other); };
  t.after(() => { delete proto.focus; delete proto.contains; });
  const live = (letter, input) => keyed("m-" + letter, letter, { telemetry: sortTelemetry(input, 1, 1, 1, 1, { tokensLive: true }) });
  const f = await mountPolled([live("a", 30), live("b", 10), live("c", 20)],
    { conversationId: "task-one", openSession: () => true });
  await f.open();
  await clickSort(f, "input");
  focused.length = 0;
  assert.deepEqual(sortModels(f), ["m-b", "m-c", "m-a"]);

  // A row's model button holds focus when a refresh moves that row to the top.
  const label = openButtons(f)[2];
  const before = openButtons(f).slice();
  f.doc.activeElement = label;
  f.host.records = [live("a", 5), live("b", 10), live("c", 20)];
  await f.fire();
  assert.deepEqual(sortModels(f), ["m-a", "m-b", "m-c"], "the refresh swapped the rows");
  assert.equal(before.includes(openButtons(f)[0]), false, "the rows were repainted");
  assert.equal(focused.length, 1, "focus moved once");
  assert.equal(focused[0], openButtons(f)[0], "focus is on the same session's new button");
  assert.equal(focused[0].textContent, label.textContent);

  // A sort header holds focus across the same repaint.
  focused.length = 0;
  const header = sortState(f, "input");
  f.doc.activeElement = header;
  f.host.records = [live("a", 50), live("b", 10), live("c", 20)];
  await f.fire();
  assert.deepEqual(sortModels(f), ["m-b", "m-c", "m-a"]);
  assert.equal(focused.length, 1);
  assert.equal(focused[0], sortState(f, "input"), "the equivalent sort key regains focus");
  assert.notEqual(focused[0], header);

  // Focus outside the history is never pulled in.
  focused.length = 0;
  f.doc.activeElement = f.doc.createElement("button");
  f.host.records = [live("a", 5), live("b", 10), live("c", 20)];
  await f.fire();
  assert.deepEqual(focused, [], "an unrelated focused control keeps focus");
});

test("grouped, a sort header and a model link each keep focus when a measurement-only update reverses ranks", async (t) => {
  const proto = Object.getPrototypeOf(makeDoc().createElement("div"));
  const focused = [];
  proto.focus = function () { focused.push(this); };
  proto.contains = function (other) { return other === this || this.walk().includes(other); };
  t.after(() => { delete proto.focus; delete proto.contains; });
  const live = (letter, input) => keyed("m-" + letter, letter, { telemetry: sortTelemetry(input, 1, 1, 1, 1, { tokensLive: true }) });
  const f = await mountPolled([live("a", 30), live("b", 10), live("c", 20)],
    { conversationId: "task-one", openSession: () => true });
  await f.open();
  chooseGroup(f, "role");
  await f.settle();
  const groupHeader = () => groupCards(f.history)[0].querySelectorAll("[data-council-history-sort]")
    .find((button) => button.getAttribute("data-council-history-sort") === "input");
  press(groupHeader());
  await f.settle();
  assert.equal(groupHeader().getAttribute("data-sort"), "asc");
  const order = () => openButtons(f).map((button) => button.textContent);
  const initial = order();
  assert.equal(initial.length, 3);

  // Focus on the group's own sort header, then reverse the first and last ranks.
  focused.length = 0;
  const header = groupHeader();
  f.doc.activeElement = header;
  f.host.records = [live("a", 5), live("b", 10), live("c", 20)];
  await f.fire();
  assert.notDeepEqual(order(), initial, "the ranks reversed");
  assert.equal(focused.length, 1);
  assert.equal(focused[0], groupHeader(), "the same group's same column regains focus");
  assert.notEqual(focused[0], header);

  // Focus on a model link follows its session, not its position.
  focused.length = 0;
  const link = openButtons(f)[0];
  const label = link.textContent;
  f.doc.activeElement = link;
  f.host.records = [live("a", 50), live("b", 10), live("c", 20)];
  await f.fire();
  assert.equal(focused.length, 1);
  assert.equal(focused[0].textContent, label, "the same session's link has focus");
  assert.equal(openButtons(f).indexOf(focused[0]) !== 0, true, "the link moved with its session");
});

// --- Unreported facts are never read as zero ---------------------------------

test("an unreported availability or duty fact never reads as Direct, none needed or Baseline only", () => {
  const factory = acpCouncilActivityViewFactory();
  const unreported = { presence: "unavailable", enabledCount: 0, roles: [], acpEnabled: null, eligibilityState: "observational" };
  const cases = [
    viewWith({ availability: unreported, duties: { presence: "unavailable", obligations: [] } }),
    viewWith({ availability: unreported }),
    viewWith({ duties: { presence: "unsupported", obligations: [] } }),
    viewWith({ availability: undefined, duties: undefined })
  ];
  for (const view of cases) {
    const summary = factory.summaryFor(view);
    assert.equal(summary.chip, "Not reported");
    assert.doesNotMatch(summary.sentence, /none needed|Baseline only/);
    assert.match(summary.sentence, /not reported/);
  }
  const known = factory.summaryFor(viewWith({
    availability: { presence: "none", enabledCount: 0, roles: [], acpEnabled: true, eligibilityState: "observational" }
  }));
  assert.equal(known.chip, "Direct", "a reported zero stays a genuine zero");
  assert.equal(known.sentence, "Baseline only · 0 roles enabled, none needed for this request.");
});

test("a known duty is reported instead of none needed", () => {
  const summary = acpCouncilActivityViewFactory().summaryFor(viewWith({
    availability: { presence: "none", enabledCount: 3, roles: [], acpEnabled: true, eligibilityState: "observational" },
    duties: { presence: "none", obligations: [{ ruleId: "r1", origin: "baseline", status: "open", policyProvenance: "overlay_applied" }] }
  }));
  assert.equal(summary.sentence, "Overlay applied · 3 roles enabled, 1 required duty open.");
  assert.equal(summary.chip, "Duty pending", "a known required duty is never labelled Direct");
  assert.notEqual(summary.chip, "Direct");
});

test("met duties are neither counted as open nor called pending", () => {
  const summaryOf = (...statuses) => acpCouncilActivityViewFactory().summaryFor(viewWith({
    availability: { presence: "none", enabledCount: 3, roles: [], acpEnabled: true, eligibilityState: "observational" },
    duties: { presence: "none", obligations: statuses.map((status) =>
      ({ ruleId: "G01.a", origin: "baseline", status, policyProvenance: "baseline_only" })) }
  }));
  const mixed = summaryOf("satisfied", "outstanding", "due");
  assert.equal(mixed.chip, "Duty pending");
  assert.match(mixed.sentence, /2 of 3 required duties open\.$/);
  const met = summaryOf("satisfied", "satisfied");
  assert.equal(met.chip, "Duties met");
  assert.match(met.sentence, /2 required duties met\.$/);
  const settled = summaryOf("satisfied", "excepted");
  assert.equal(settled.chip, "Duties settled", "an exception is never reported as met");
  assert.match(settled.sentence, /2 required duties settled\.$/);
  assert.equal(summaryOf("satisfied", "new_state").chip, "Duty pending", "an unknown state stays open");
});

test("the Direct chip and the active-duty sentence never appear together", () => {
  const factory = acpCouncilActivityViewFactory();
  const availability = { presence: "none", enabledCount: 3, roles: [], acpEnabled: true, eligibilityState: "observational" };
  const duty = { ruleId: "r1", origin: "baseline", status: "open", policyProvenance: "baseline_only" };
  const withDuty = factory.summaryFor(viewWith({ availability, duties: { presence: "none", obligations: [duty] } }));
  assert.equal(withDuty.chip, "Duty pending");
  assert.match(withDuty.sentence, /1 required duty open/);
  const noDuty = factory.summaryFor(viewWith({ availability, duties: { presence: "none", obligations: [] } }));
  assert.equal(noDuty.chip, "Direct", "a reported zero duties keeps Direct");
  assert.match(noDuty.sentence, /none needed/);
  // An assignment still takes precedence over a pending duty.
  const assigned = factory.summaryFor(viewWith({ availability,
    duties: { presence: "none", obligations: [duty] },
    assignments: { presence: "none", roles: [{ role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: false, reason: "explicitly assigned" }] } }));
  assert.equal(assigned.chip, "Assigned");
});

test("the opened panel marks unreported availability, duties and assignments instead of zero or none", async () => {
  const doc = makeDoc();
  const container = doc.createElement("div");
  const factory = acpCouncilActivityViewFactory();
  const view = viewWith({
    availability: { presence: "unavailable", enabledCount: 0, roles: [], acpEnabled: null, eligibilityState: "observational" },
    duties: { presence: "unavailable", obligations: [] },
    assignments: { presence: "unavailable", roles: [] }
  });
  const handle = factory.mountPanelAvailability(container, { conversationId: "task-one", host: {
    readCouncilActivityView: async () => view, onCouncilActivityAuthzInvalidation: () => () => {}
  }, doc });
  await new Promise((resolve) => setImmediate(resolve));
  const text = container.walk().map((node) => node.textContent).join("\n");
  const sections = Object.fromEntries(container.querySelectorAll("[data-council-section]")
    .map((node) => [node.getAttribute("data-council-section"), node.textContent]));
  assert.match(sections.availability, /Not reported/);
  assert.match(sections.duties, /Unavailable/);
  assert.match(sections.duties, /Not confirmed as zero/);
  assert.match(sections.assignments, /Unavailable/);
  assert.match(sections.assignments, /Not confirmed as zero/);
  assert.doesNotMatch(text, /0 enabled|Eligibility|not a genuine zero-duty result/);
  handle.release();
});

// --- History role names follow the Council roles control panel ---------------

test("history role names use the control panel's light and dark pairs and leave other roles uncoloured", async () => {
  const turnPicker = read("renderer/turn-picker.js");
  const accents = [...turnPicker.match(/var ROLE_ACCENTS = \[([^;]*?)\];/)[1].matchAll(/\["(#[0-9a-f]{6})", "(#[0-9a-f]{6})"\]/g)]
    .map((match) => [match[1], match[2]]);
  const panelRoles = [...turnPicker.match(/var COUNCIL_ROLES = \[([^;]*?)\];/)[1].matchAll(/\["([a-z-]+)", "/g)]
    .map((match) => match[1]);
  assert.equal(panelRoles.length, 6);
  assert.equal(accents.length, panelRoles.length);
  const rows = panelRoles.map((role) => ({ ...historyRecord({}), role }))
    .concat([{ ...historyRecord({}), role: "mystery" }, { ...historyRecord({}), role: undefined }]);
  const history = await mountHistory(rows);
  const names = history().querySelectorAll("[data-council-history-role]");
  assert.equal(names.length, 8);
  const coloured = names.filter((node) => node.getAttribute("data-acp-role-name") !== null);
  assert.deepEqual(coloured.map((node) => node.getAttribute("data-acp-role-name")).sort(), [...panelRoles].sort());
  coloured.forEach((node) => assert.equal(node.textContent.toLowerCase().replace(" ", "-"),
    node.getAttribute("data-acp-role-name"), "the attribute names the role the cell shows"));
  assert.deepEqual(names.filter((node) => node.getAttribute("data-acp-role-name") === null)
    .map((node) => node.textContent).sort(), ["Mystery", "Unassigned"],
  "an unknown or unassigned role keeps the surrounding colour");
  const style = history().walk().find((node) => node.tag === "style").textContent;
  panelRoles.forEach((role, index) => {
    assert.ok(style.includes("[data-council-history-role][data-acp-role-name=\"" + role + "\"]"), role);
    assert.ok(style.includes("{color:light-dark(" + accents[index].join(",") + ")}"),
      role + " uses the control panel's pair");
  });
});

test("grouping history by role colours the group name with the same role pair", async () => {
  const history = await mountHistory([
    { ...historyRecord({}), role: "critic" }, { ...historyRecord({}), role: "mystery" }]);
  pressHistoryOption(history(), "data-council-history-group-option", "role");
  const labels = history().querySelectorAll("[data-council-history-group-label]");
  assert.deepEqual(labels.map((node) => [node.textContent, node.getAttribute("data-acp-role-name")])
    .sort((x, y) => x[0].localeCompare(y[0])), [["Critic", "critic"], ["Mystery", null]]);
});

// --- The Sort row of the Assignment history ----------------------------------
//
// Active first (the default), Recent activity and Last message, as the Session
// filters offer them. The host projects only relative recency ranks, 1 for the
// newest; the view never holds a time.

const rankedRow = (model, extra = {}) => ({ ...historyRecord({}), model, ...extra });
const orderRows = () => [
  rankedRow("m-a", { activityRank: 1, messageRank: 3 }),
  openRecord("m-b", { activityRank: 4, messageRank: 1 }),
  rankedRow("m-c"),
  rankedRow("m-d", { activityRank: 2, messageRank: 2 }),
  rankedRow("m-e", { activityRank: 2, messageRank: 2 }),
];
const sortSelect = (f) => f.history().querySelectorAll("[data-council-history-sort-select]")[0];
const sortReset = (f) => f.history().querySelectorAll("[data-council-history-sort-reset]")[0];
async function chooseOrder(f, value) {
  const select = sortSelect(f);
  select.value = value;
  for (const listener of select.listeners.get("change") ?? []) listener();
  await f.settle();
}
async function pressReset(f) {
  for (const listener of sortReset(f).listeners.get("click") ?? []) listener();
  await f.settle();
}

test("the Sort row offers the Session filters' three choices, Active first by default, before the list", async () => {
  const f = await mountPolled(orderRows(), { conversationId: "task-one" });
  await openHistory(f);
  const row = f.history().querySelectorAll("[data-council-history-sort-row]")[0];
  assert.ok(row, "the history offers a Sort row");
  assert.equal(row.getAttribute("role"), "group");
  assert.equal(row.children[0].textContent, "Sort");
  const select = sortSelect(f);
  assert.equal(select.tag, "select", "a native select, like the Session filters");
  assert.equal(select.getAttribute("aria-label"), "Sort assignment history by");
  assert.deepEqual(select.children.map((option) => [option.getAttribute("value"), option.textContent]),
    [["active", "Active first"], ["activity", "Recent activity"], ["message", "Last message"]]);
  assert.equal(select.value, "active");
  assert.equal(sortReset(f).tag, "button");
  assert.equal(sortReset(f).disabled, true, "the default has nothing to reset");
  assert.match(sortReset(f).getAttribute("aria-label"), /Reset assignment history sort to Active first/);
  const order = f.history().walk();
  assert.ok(order.indexOf(row) < order.indexOf(f.history().querySelectorAll("[data-council-history-list]")[0]),
    "the Sort row sits above the table");
  assert.ok(f.history().querySelectorAll("[data-council-history-filter]").every((entry) => entry !== row),
    "the existing filter rows are unchanged");
});

test("Active first, Recent activity and Last message order by rank, live first, missing last, ties stable", async () => {
  const f = await mountPolled(orderRows(), { conversationId: "task-one" });
  await openHistory(f);
  assert.deepEqual(sortModels(f), ["m-b", "m-a", "m-d", "m-e", "m-c"],
    "the live session first, then the newest, equal ranks in stored order, no rank last");
  await chooseOrder(f, "activity");
  assert.deepEqual(sortModels(f), ["m-a", "m-d", "m-e", "m-b", "m-c"], "a live session gets no priority here");
  assert.equal(sortSelect(f).value, "activity");
  assert.equal(sortReset(f).disabled, false);
  await chooseOrder(f, "message");
  assert.deepEqual(sortModels(f), ["m-b", "m-d", "m-e", "m-a", "m-c"]);
  assert.equal(sortSelect(f).value, "message");
  await chooseOrder(f, "active");
  assert.deepEqual(sortModels(f), ["m-b", "m-a", "m-d", "m-e", "m-c"]);
  assert.equal(sortReset(f).disabled, true);
});

test("a rank that is not a positive whole number counts as missing and is never trusted", async () => {
  const f = await mountPolled([
    rankedRow("m-a", { activityRank: "1" }), rankedRow("m-b", { activityRank: 0 }),
    rankedRow("m-c", { activityRank: 5 }), rankedRow("m-d", { activityRank: 1.5 }),
    rankedRow("m-e", { activityRank: -3 }), rankedRow("m-f", { activityRank: Number.NaN }),
    rankedRow("m-g", { activityRank: Number.POSITIVE_INFINITY }), rankedRow("m-h", { activityRank: { n: 1 } }),
  ], { conversationId: "task-one" });
  await openHistory(f);
  await chooseOrder(f, "activity");
  assert.deepEqual(sortModels(f), ["m-c", "m-a", "m-b", "m-d", "m-e", "m-f", "m-g", "m-h"],
    "only the valid rank leads; every other row keeps its stored place below it");
});

test("the order applies inside every group and the groups keep their own order", async () => {
  const f = await mountPolled([
    rankedRow("m-a", { role: "planner", activityRank: 3 }), rankedRow("m-b", { role: "planner", activityRank: 1 }),
    rankedRow("m-c", { role: "critic", activityRank: 2 }), rankedRow("m-d", { role: "critic" }),
    rankedRow("m-e", { role: "planner" }),
  ], { conversationId: "task-one" });
  await openHistory(f);
  chooseGroup(f, "role");
  await f.settle();
  await chooseOrder(f, "activity");
  const cards = groupCards(f.history);
  assert.deepEqual(cards.map((card) => card.getAttribute("data-council-history-group-card")), ["planner", "critic"]);
  assert.deepEqual(cards.map((card) => sortModels(f, card)), [["m-b", "m-a", "m-e"], ["m-c", "m-d"]]);
  assert.equal(sortSelect(f).value, "activity", "the one Sort row serves every group");
  assert.equal(f.history().querySelectorAll("[data-council-history-sort-select]").length, 1);
});

test("the Sort row and the column buttons share one state and Reset returns to Active first", async () => {
  const f = await mountPolled(orderRows(), { conversationId: "task-one" });
  await openHistory(f);
  await chooseOrder(f, "message");
  await clickSort(f, "input");
  assert.equal(sortState(f, "input").getAttribute("data-sort"), "asc");
  assert.equal(sortSelect(f).value, "column", "the select names the column sort that is in force");
  const current = sortSelect(f).children.find((option) => option.getAttribute("value") === "column");
  assert.equal(current.textContent, "Input (ascending)");
  assert.equal(sortSelect(f).children.length, 4);
  assert.equal(sortReset(f).disabled, false);
  // Picking an order replaces the column sort; no column stays marked.
  await chooseOrder(f, "activity");
  assert.equal(sortState(f, "input").getAttribute("data-sort"), "none");
  assert.equal(sortSelect(f).value, "activity");
  assert.equal(sortSelect(f).children.length, 3);
  // Reset clears a column sort back to Active first.
  await clickSort(f, "output");
  await pressReset(f);
  assert.equal(sortState(f, "output").getAttribute("data-sort"), "none");
  assert.equal(sortSelect(f).value, "active");
  assert.equal(sortReset(f).disabled, true);
  assert.deepEqual(sortModels(f), ["m-b", "m-a", "m-d", "m-e", "m-c"]);
  // Cycling a column through ascending and descending ends at Active first too.
  await clickSort(f, "input"); await clickSort(f, "input"); await clickSort(f, "input");
  assert.equal(sortSelect(f).value, "active");
  assert.equal(sortReset(f).disabled, true);
});

test("the chosen order is remembered per conversation like the column sort, and nothing else is stored", async (t) => {
  const storage = memoryStorage(t);
  const first = await mountPolled(orderRows(), { conversationId: "task-one" });
  await openHistory(first);
  await chooseOrder(first, "message");
  first.handle.release();
  const [[id, saved]] = storage.entries();
  assert.equal(id, "task-one");
  assert.equal(saved.sort, "order:message");
  assert.deepEqual(Object.keys(saved).sort(),
    ["collapsed", "grant", "groupBy", "model", "open", "role", "sort", "status"], "selections only, never a rank or a time");
  const again = await mountPolled(orderRows(), { conversationId: "task-one" });
  assert.equal(sortSelect(again).value, "message");
  assert.deepEqual(sortModels(again), ["m-b", "m-d", "m-e", "m-a", "m-c"]);
  const other = await mountPolled(orderRows(), { conversationId: "task-two" });
  assert.equal(sortSelect(other).value, "active", "another conversation starts at Active first");
  await pressReset(again);
  assert.equal(storage.entries().find(([key]) => key === "task-one")[1].sort, null);
});

test("an unknown remembered sort falls back to Active first", async (t) => {
  const storage = memoryStorage(t);
  for (const bad of ["order:bogus", "order:", "input", "input:sideways", 7, { sort: 1 }]) {
    storage.data.set(HISTORY_PREFS_KEY, JSON.stringify([["task-one", { sort: bad }]]));
    const f = await mountPolled(orderRows(), { conversationId: "task-one" });
    assert.equal(sortSelect(f).value, "active", String(bad));
    f.handle.release();
  }
});

test("a column sort is remembered beside the order choice and shown as the current choice", async (t) => {
  memoryStorage(t);
  const first = await mountPolled(orderRows().map((row) => ({ ...row, telemetry: sortTelemetry(1, 1, 1, 1, 1) })),
    { conversationId: "task-one" });
  await openHistory(first);
  await clickSort(first, "requests");
  first.handle.release();
  const again = await mountPolled(orderRows(), { conversationId: "task-one" });
  assert.equal(sortSelect(again).value, "column");
  assert.equal(sortState(again, "requests").getAttribute("data-sort"), "asc");
});

test("choosing an order or Reset gives keyboard focus back to the same control", async (t) => {
  const proto = Object.getPrototypeOf(makeDoc().createElement("div"));
  const focused = [];
  proto.focus = function () { focused.push(this); };
  proto.contains = function (other) { return other === this || this.walk().includes(other); };
  t.after(() => { delete proto.focus; delete proto.contains; });
  const f = await mountPolled(orderRows(), { conversationId: "task-one" });
  await openHistory(f);
  f.doc.activeElement = sortSelect(f);
  await chooseOrder(f, "activity");
  assert.equal(focused.at(-1), sortSelect(f), "the select is the new one and holds focus");
  f.doc.activeElement = sortReset(f);
  await pressReset(f);
  assert.equal(focused.at(-1), sortSelect(f), "a disabled Reset cannot keep focus, so the select takes it");
});

test("the Sort row keeps the approved layout hooks and the narrow single column", () => {
  const css = acpCouncilActivityViewFactory.toString();
  assert.match(css, /\[data-council-history-group-by\],\[data-council-history-filter\],\[data-council-history-sort-row\]\{display:grid;/,
    "the row shares the label-and-controls grid of the other filters");
  assert.match(css, /\[data-council-history-sort-row\]>strong\{font-weight:600;line-height:28px;/);
  assert.match(css, /\[data-council-history-sort-row\] select,\[data-council-history-sort-row\] button\{/);
  assert.match(css, /\[data-council-history-sort-row\] :is\(select,button\):focus-visible\{outline:2px solid/);
  assert.match(css, /@container council-history \(max-width:30rem\)\{[^}]*\[data-council-history-sort-row\]/);
});

test("Council overview box matches Sessions by role in both Preview and Workbench with grouped boxes and preserved disclosure state", async () => {
  const doc = makeDoc();
  const factory = acpCouncilActivityViewFactory();
  const baseView = (gen = 1, rev = 1, overrides = {}) => ({
    schemaVersion: 1,
    binding: { taskId: "task-overview", snapshotRevision: rev, authzGeneration: gen },
    generatedAt: "2026-12-25T14:00:00Z",
    availability: { presence: "none", enabledCount: 3, roles: ["Workhorse", "Architect", "Critic"], acpEnabled: true, eligibilityState: "observational" },
    duties: { presence: "none", obligations: [] },
    assignments: {
      presence: "none",
      roles: [
        { role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: false, reason: "explicitly assigned" },
        { role: "Critic", ownerType: "external", selfReviewFlag: false, reason: "external seat" },
        { role: "Workhorse", recorded: true, model: "gpt-5.4-codex", status: "succeeded", live: false, reason: "succeeded", displayState: "saved" },
      ],
    },
    progress: { presence: "none", active: 0, uncertain: 0, queuedDemand: 0, settled: 1 },
    operationalUsage: { presence: "none", callsActual: 4, callsReserved: 0, callsUncertain: 0 },
    completion: { state: "open", qualifiers: [] },
    holds: { presence: "none", list: [] },
    quiet: { inlineQuiet: false, reason: null },
    ...overrides,
  });

  // Preview (inline): named open Council overview with 3 grouped boxes and no Council details.
  let inlineGen = 1, inlineRev = 1;
  let live = [];
  const inlineRoot = doc.createElement("div");
  const inlineHandle = factory.mountInlineBand(inlineRoot, {
    conversationId: "task-overview",
    doc,
    liveRows: () => live,
    host: {
      readCouncilActivityView: async () => baseView(inlineGen, inlineRev++),
      onCouncilActivityAuthzInvalidation: () => () => {},
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const inlineOverview = () => inlineRoot.querySelector("[data-council-overview]");
  const inlineSummary = () => inlineRoot.querySelector("[data-council-overview-summary]");
  assert.ok(inlineOverview(), "inline renders Council overview disclosure");
  assert.equal(inlineOverview().open, true, "Council overview defaults to open");
  assert.equal(inlineSummary().getAttribute("aria-expanded"), "true");
  assert.equal(inlineSummary().getAttribute("aria-controls"), inlineRoot.querySelector("[data-council-overview-body]").getAttribute("id"));
  assert.equal(inlineRoot.querySelector("[data-council-overview-title]").textContent, "Council overview");
  assert.match(inlineRoot.querySelector("[data-council-chip]").textContent, /Assigned/);
  assert.equal(inlineRoot.querySelector("[data-council-details]"), null, "inline stays compact without Council details");
  assert.equal(inlineRoot.querySelector("[data-council-facts]").getAttribute("data-group-count"), "3");
  assert.deepEqual(
    inlineRoot.querySelectorAll("[data-council-fact-card]").map(el => el.getAttribute("data-council-fact-card")),
    ["sessions-progress", "assignments-roles", "duties-usage"]
  );

  // User collapses inline Council overview; syncLiveRows and refresh preserve collapse until new grant.
  inlineOverview().open = false;
  live = [{ role: "critic", model: "claude-sonnet", status: "waiting", live: true }];
  inlineHandle.syncLiveRows();
  assert.equal(inlineOverview().open, false, "syncLiveRows preserves collapsed Council overview");
  assert.equal(inlineSummary().getAttribute("aria-expanded"), "false");
  inlineHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inlineOverview().open, false, "refresh preserves collapsed Council overview");
  inlineGen = 2;
  inlineHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inlineOverview().open, true, "new authz generation resets Council overview to open");
  inlineHandle.release();

  // Workbench (panel): Council overview wraps the grouped boxes and nested closed Council details.
  let panelGen = 1, panelRev = 1;
  let panelView = baseView(panelGen, panelRev++);
  const panelRoot = doc.createElement("div");
  const panelHandle = factory.mountPanelAvailability(panelRoot, {
    conversationId: "task-overview",
    doc,
    host: {
      readCouncilActivityView: async () => panelView,
      onCouncilActivityAuthzInvalidation: () => () => {},
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const panelOverview = () => panelRoot.querySelector("[data-council-overview]");
  const panelDetails = () => panelRoot.querySelector("[data-council-details]");
  assert.ok(panelOverview(), "Workbench renders Council overview disclosure");
  assert.equal(panelOverview().open, true);
  assert.match(panelRoot.querySelector("[data-council-title]").textContent, /Assigned/);
  assert.ok(panelDetails(), "Workbench preserves Council details");
  assert.equal(panelDetails().open, false, "Council details starts closed");
  assert.equal(panelRoot.querySelector("[data-council-overview-body]").querySelector("[data-council-details]"), panelDetails());
  assert.equal(panelRoot.querySelector("[data-council-details-title]").textContent, "Council details");
  assert.match(panelRoot.querySelector("[data-council-details-count]").textContent, /\d+ sections?/);

  // Open Council details, scroll it, then collapse Council overview and refresh; both states survive.
  panelDetails().open = true;
  panelDetails().querySelector("[data-council-scroll]").scrollTop = 96;
  panelOverview().open = false;
  panelView = baseView(panelGen, panelRev++);
  panelHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panelOverview().open, false, "panel keeps collapsed Council overview");
  assert.equal(panelDetails().open, true, "panel keeps open Council details across refresh");
  assert.equal(panelDetails().querySelector("[data-council-scroll]").scrollTop, 96);

  // When neither sessions nor progress is reported, only 2 grouped boxes render (no empty slot).
  panelView = baseView(panelGen = 2, panelRev++, {
    assignments: { presence: "none", roles: [{ role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: false, reason: "explicitly assigned" }] },
    progress: { presence: "unavailable" },
  });
  panelHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(panelOverview().open, true, "new grant resets Council overview to open");
  assert.equal(panelDetails().open, false, "new grant resets Council details to closed");
  assert.equal(panelRoot.querySelector("[data-council-facts]").getAttribute("data-group-count"), "2");
  assert.deepEqual(
    panelRoot.querySelectorAll("[data-council-fact-card]").map(el => el.getAttribute("data-council-fact-card")),
    ["assignments-roles", "duties-usage"]
  );
  panelHandle.release();

  // Responsive grouped-box CSS and task-inline override contracts.
  const councilCss = acpCouncilActivityViewFactory.toString();
  assert.match(councilCss, /\[data-council-overview\]\[open\]>summary\{border-bottom:1px solid/);
  assert.match(councilCss, /\[data-council-fact\]\{display:grid;grid-template-columns:minmax\(0,1fr\);gap:3px;/);
  assert.match(councilCss, /@container council-overview \(min-width:30rem\)\{\[data-council-facts\]\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(councilCss, /@container council-overview \(min-width:46rem\)[\s\S]*?\[data-council-facts\]\[data-group-count=.*?\]\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  assert.doesNotMatch(councilCss, /\[data-council-fact-card\]:last-child\{[^}]*grid-column/);
  assert.match(inlineSource, /\[data-council-activity-view\]:not\(:has\(>\[data-council-overview\],>\[data-council-details\]\)\)/);
  assert.match(inlineSource, /:is\(\[data-council-overview\],\[data-council-details\]\)\[open\]>summary\{border-bottom:var\(--acp-card-border\)\}/);
  assert.match(inlineSource, /\[data-council-overview\]>summary \[data-council-title\]\{font-size:12px;font-weight:600;line-height:1\.45\}/);
  assert.match(inlineSource, /:is\([^)]*\[data-council-overview\][^)]*\)>summary::-webkit-details-marker\{display:none\}/);
  assert.doesNotMatch(councilCss, /\[data-council-header\]/);
});

test("Council overview, nested Details, and recap summaries keep keyboard focus across same-scope repaints only", async (t) => {
  const doc = makeDoc();
  const focused = [];
  const proto = Object.getPrototypeOf(doc.createElement("div"));
  proto.focus = function () { focused.push(this); doc.activeElement = this; };
  proto.contains = function (other) { return other === this || this.walk().includes(other); };
  t.after(() => { delete proto.focus; delete proto.contains; });
  const factory = acpCouncilActivityViewFactory();
  const makeView = (taskId, gen, rev, overrides = {}) => ({
    schemaVersion: 1,
    binding: { taskId, snapshotRevision: rev, authzGeneration: gen },
    generatedAt: "2026-12-25T20:00:00Z",
    availability: { presence: "none", enabledCount: 3, roles: ["Workhorse", "Architect", "Critic"], acpEnabled: true, eligibilityState: "observational" },
    duties: { presence: "none", obligations: [] },
    assignments: {
      presence: "none",
      roles: [
        { role: "Workhorse", ownerType: "main_explicit", selfReviewFlag: false, reason: "explicitly assigned" },
        { role: "Critic", ownerType: "external", selfReviewFlag: false, reason: "external seat" },
      ],
    },
    progress: { presence: "none", active: 0, uncertain: 0, queuedDemand: 0, settled: 1 },
    operationalUsage: { presence: "none", callsActual: 4, callsReserved: 0, callsUncertain: 0 },
    completion: { state: "open", qualifiers: [] },
    holds: { presence: "none", list: [] },
    quiet: { inlineQuiet: false, reason: null },
    ...overrides,
  });

  // Preview (inline): Overview summary retains focus across refresh and syncLiveRows, including while collapsed.
  let inlineView = makeView("task-focus", 1, 1);
  let live = [];
  const inlineRoot = doc.createElement("div");
  const inlineHandle = factory.mountInlineBand(inlineRoot, {
    conversationId: "task-focus",
    doc,
    liveRows: () => live,
    host: {
      readCouncilActivityView: async () => inlineView,
      onCouncilActivityAuthzInvalidation: () => () => {},
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const inlineSummary = () => inlineRoot.querySelector("[data-council-overview-summary]");
  const firstInlineSummary = inlineSummary();
  doc.activeElement = firstInlineSummary;
  live = [{ role: "critic", model: "claude-sonnet", status: "waiting", live: true }];
  inlineHandle.syncLiveRows();
  assert.notEqual(inlineSummary(), firstInlineSummary, "syncLiveRows repainted the inline overview");
  assert.equal(focused.at(-1), inlineSummary(), "inline overview summary kept focus across syncLiveRows");

  focused.length = 0;
  inlineRoot.querySelector("[data-council-overview]").open = false;
  doc.activeElement = inlineSummary();
  inlineView = makeView("task-focus", 1, 2, {
    operationalUsage: { presence: "none", callsActual: 5, callsReserved: 0, callsUncertain: 0 },
  });
  inlineHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(focused.at(-1), inlineSummary(), "collapsed inline overview summary kept focus across accepted refresh");

  // External focus outside the band is never stolen.
  focused.length = 0;
  const outside = doc.createElement("button");
  doc.activeElement = outside;
  inlineView = makeView("task-focus", 1, 3, {
    operationalUsage: { presence: "none", callsActual: 6, callsReserved: 0, callsUncertain: 0 },
  });
  inlineHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(focused.length, 0, "focus outside the band is untouched");
  inlineHandle.release();

  // Workbench (panel): Overview and nested Details summaries keep focus within same task & grant only.
  let panelView = makeView("task-focus", 1, 1);
  let invalidate = null;
  const panelRoot = doc.createElement("div");
  const panelHandle = factory.mountPanelAvailability(panelRoot, {
    conversationId: "task-focus",
    doc,
    host: {
      readCouncilActivityView: async () => panelView,
      onCouncilActivityAuthzInvalidation: (cb) => { invalidate = cb; return () => {}; },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const panelOverview = () => panelRoot.querySelector("[data-council-overview]");
  const panelOverviewSummary = () => panelRoot.querySelector("[data-council-overview-summary]");
  const panelDetailsSummary = () => panelRoot.querySelector("[data-council-details-summary]");

  // Same-grant accepted refresh preserves Overview summary focus.
  focused.length = 0;
  const prevOverviewSummary = panelOverviewSummary();
  doc.activeElement = prevOverviewSummary;
  panelView = makeView("task-focus", 1, 2, {
    operationalUsage: { presence: "none", callsActual: 7, callsReserved: 0, callsUncertain: 0 },
  });
  panelHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(panelOverviewSummary(), prevOverviewSummary, "refresh repainted the panel overview");
  assert.equal(focused.at(-1), panelOverviewSummary(), "panel overview summary kept focus");

  // Same-grant accepted refresh preserves nested Details summary focus when Overview is open.
  focused.length = 0;
  const prevDetailsSummary = panelDetailsSummary();
  doc.activeElement = prevDetailsSummary;
  panelView = makeView("task-focus", 1, 3, {
    operationalUsage: { presence: "none", callsActual: 8, callsReserved: 0, callsUncertain: 0 },
  });
  panelHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(panelDetailsSummary(), prevDetailsSummary, "refresh repainted the nested details summary");
  assert.equal(focused.at(-1), panelDetailsSummary(), "nested details summary kept focus when visible");

  // Nested Details summary must not receive focus when enclosing Overview is collapsed.
  focused.length = 0;
  panelOverview().open = false;
  doc.activeElement = panelDetailsSummary();
  panelView = makeView("task-focus", 1, 4, {
    operationalUsage: { presence: "none", callsActual: 9, callsReserved: 0, callsUncertain: 0 },
  });
  panelHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(focused.length, 0, "hidden nested details summary does not receive focus");

  // Grant change (without prior invalidation) never restores focus across generations.
  focused.length = 0;
  doc.activeElement = panelOverviewSummary();
  panelView = makeView("task-focus", 2, 5);
  panelHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(focused.length, 0, "new authz generation does not restore focus");

  // Task change (with higher generation so acceptSnapshot accepts the repaint) never restores focus.
  focused.length = 0;
  doc.activeElement = panelOverviewSummary();
  panelView = makeView("task-other", 3, 6);
  panelHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(focused.length, 0, "different taskId repaint does not restore focus");

  // Authz invalidation never restores focus.
  focused.length = 0;
  doc.activeElement = panelOverviewSummary();
  invalidate({ authzGeneration: 4, conversationId: "task-focus" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(focused.length, 0, "revocation repaint does not restore focus");
  panelHandle.release();

  // History-only recap summary preserves focus on same-scope accepted refresh.
  const recapView = (rev, count) => makeView("task-recap", 1, rev, {
    duties: { presence: "unavailable", obligations: [] },
    quiet: { inlineQuiet: true, reason: null },
    assignments: {
      presence: "none",
      roles: Array.from({ length: count }, () => ({
        role: "Critic", recorded: true, model: "claude-sonnet", status: "succeeded", live: false, reason: "succeeded", displayState: "saved",
      })),
    },
    progress: { presence: "none", active: 0, uncertain: 0, queuedDemand: 0, reserved: 0, contacting: 0, reconciling: 0, settled: count },
    operationalUsage: { presence: "none", callsActual: count, callsReserved: 0, callsUncertain: 0 },
  });
  let currentRecap = recapView(1, 3);
  const recapRoot = doc.createElement("div");
  const recapHandle = factory.mountPanelAvailability(recapRoot, {
    conversationId: "task-recap",
    doc,
    host: {
      readCouncilActivityView: async () => currentRecap,
      onCouncilActivityAuthzInvalidation: () => () => {},
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const recapSummary = () => recapRoot.querySelector("[data-council-recap-summary]");
  assert.ok(recapSummary(), "panel renders recap summary");
  focused.length = 0;
  const prevRecapSummary = recapSummary();
  doc.activeElement = prevRecapSummary;
  currentRecap = recapView(2, 4);
  recapHandle.refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(recapSummary(), prevRecapSummary, "refresh repainted the recap summary");
  assert.equal(focused.at(-1), recapSummary(), "recap summary kept focus across same-scope accepted refresh");
  recapHandle.release();
});

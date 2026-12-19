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
  }
  setAttribute(key, value) { this.attrs.set(key, String(value)); }
  getAttribute(key) { return this.attrs.has(key) ? this.attrs.get(key) : null; }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { for (const child of children) this.children.push(child); }
  replaceChildren(...children) { this.children = [...children]; }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  set textContent(value) { this.textContentValue = String(value); this.children = []; }
  get textContent() {
    return this.textContentValue + this.children.map((child) => child.textContent).join("");
  }
  set open(value) { this.attrs.set("open", value ? "" : null); }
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
  assert.match(text, /Required duties: none/);
  assert.match(text, /Active assignments: none/);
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

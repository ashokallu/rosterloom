import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { acpCouncilActivityViewFactory } from "./renderer/council-activity-view.js";

class TestNode {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.attributes = new Map();
    this.style = { setProperty() {} };
    this.text = "";
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener() {}
  appendChild(child) {
    this.children.push(...(child.tagName ? [child] : child.children));
    return child;
  }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  replaceChildren(...children) { this.children = children; }
  set textContent(value) { this.text = String(value); }
  get textContent() { return [this.text, ...this.children.map(child => child.textContent)].join(" "); }

  querySelectorAll(selector) {
    const matches = [];
    for (const child of this.children) {
      if (child.attributes.has(selector.slice(1, -1))) matches.push(child);
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

async function render(t, mode, facts) {
  const renderer = acpCouncilActivityViewFactory();
  const container = new TestNode("div");
  const doc = {
    createElement: tag => new TestNode(tag),
    createDocumentFragment: () => new TestNode(null),
  };
  const view = {
    schema: "CouncilActivityView.v1",
    binding: { authzGeneration: 1, snapshotRevision: 1 },
    ...facts,
  };
  const handle = renderer[mode](container, {
    doc,
    host: { readCouncilActivityView: async () => view },
  });
  t.after(() => handle.release());
  await setImmediate();
  return container;
}

function section(root, name) {
  const target = root.querySelectorAll("[data-council-section]")
    .find(node => node.getAttribute("data-council-section") === name);
  assert.ok(target, "Expected Council section " + name);
  return target.textContent;
}

function recordedSession(role, overrides) {
  return {
    recorded: true,
    ownerType: "external",
    role,
    model: "claude-opus",
    reason: "recorded",
    status: "running",
    live: true,
    displayState: "waiting-follow-up",
    ...overrides,
  };
}

test("preview and Workbench keep uncertainty visible with reported active and idle sessions", async t => {
  for (const active of [true, false]) {
    const roles = ["architect", "critic"].flatMap(role =>
      Array.from({ length: 6 }, (_, index) =>
        recordedSession(role, active && role === "architect" && index === 0 ? { displayState: null } : {})));
    const facts = {
      availability: { presence: "unavailable", enabledCount: 0, roles: [] },
      duties: { presence: "unavailable", obligations: [] },
      assignments: { presence: "none", roles },
      operationalUsage: { presence: "unavailable", callsActual: 0 },
    };
    const inline = await render(t, "mountInlineBand", facts);
    const panel = await render(t, "mountPanelAvailability", facts);
    const sessions = active ? /Council sessions: 1 active · 11 idle\./ : /Council sessions: 12 idle\./;
    assert.match(inline.querySelector("[data-council-chip]").textContent, /Uncertain/);
    assert.equal(panel.querySelector("[data-council-title]").textContent.trim(), "Uncertain");
    for (const root of [inline, panel]) {
      const summary = root.querySelector("[data-council-summary]").textContent;
      assert.match(summary, sessions);
      assert.match(summary, /Role availability and required duties are not reported/);
      assert.equal(root.querySelectorAll("[data-council-counter]").length, 0);
    }
    assert.match(section(panel, "availability"), /Availability: not reported/);
    assert.match(section(panel, "duties"), /Required duties: unavailable/);
    assert.match(section(panel, "assignments"), /Current assignments: none/);
    assert.match(section(panel, "assignments"), sessions);
    assert.match(section(panel, "operationalUsage"), /Call count unavailable/);
    assert.equal(panel.querySelectorAll("[data-council-history-row]").length, 12);
    assert.equal(inline.querySelector("[data-council-history]"), null);
  }
});

test("Workbench keeps saved and settled sessions historical and unconfirmed running records out of active totals", async t => {
  const facts = {
    assignments: { presence: "none", roles: [
      recordedSession("architect", { displayState: "saved" }),
      recordedSession("critic", { reason: "cancelled", displayState: null }),
      recordedSession("critic", { live: false, displayState: null }),
    ] },
  };
  const panel = await render(t, "mountPanelAvailability", facts);
  assert.equal(panel.querySelector("[data-council-title]").textContent.trim(), "Uncertain");
  assert.match(panel.querySelector("[data-council-summary]").textContent, /2 historical · 1 status unconfirmed/);
  assert.match(section(panel, "assignments"), /Current assignments: none/);
  assert.match(section(panel, "operationalUsage"), /Call count unavailable/);
});

test("preview and Workbench keep current assignments and recorded sessions in separate counts", async t => {
  const facts = {
    availability: { presence: "none", roles: ["Architect", "Critic"] },
    assignments: { presence: "none", roles: [
      { role: "Architect", ownerType: "main_explicit" },
      recordedSession("architect", {}),
      recordedSession("critic", { displayState: "saved" }),
    ] },
  };
  const inline = await render(t, "mountInlineBand", facts);
  const panel = await render(t, "mountPanelAvailability", facts);
  for (const root of [inline, panel]) {
    assert.equal(root.querySelector("[data-council-summary]").textContent,
      "Main owns Architect (explicitly assigned).");
    const counters = root.querySelectorAll("[data-council-counter]");
    assert.equal(counters.length, 1);
    assert.equal(counters[0].textContent, "Architect, Critic enabled · Council sessions: 1 idle · 1 historical.");
  }
  assert.match(section(panel, "availability"), /Architect, Critic enabled/);
  assert.match(section(panel, "assignments"), /Current assignments: 1 recorded/);
  assert.equal(panel.querySelectorAll("[data-council-history-row]").length, 2);
});

test("a retained failed turn counts as historical even if the session is open", async t => {
  const panel = await render(t, "mountPanelAvailability", {
    assignments: { presence: "none", roles: [
      recordedSession("architect", { status: "running", live: true, displayState: "failed" }),
    ] },
  });
  assert.match(section(panel, "assignments"), /1 historical/);
  assert.doesNotMatch(section(panel, "assignments"), /status unconfirmed/);
});

test("Workbench displays reported zeroes and available fields in a partial report", async t => {
  const partial = await render(t, "mountPanelAvailability", {
    availability: { presence: "none", roles: ["Architect"] },
    duties: { presence: "none" },
    assignments: { presence: "none" },
    progress: { presence: "none", active: 0 },
    operationalUsage: { presence: "none", callsReserved: 2 },
  });
  assert.match(partial.querySelector("[data-council-summary]").textContent, /Architect enabled · required duties not reported/);
  assert.match(section(partial, "duties"), /Required duties: unavailable/);
  assert.match(section(partial, "assignments"), /Current assignments: unavailable/);
  assert.match(section(partial, "progress"), /active 0/);
  assert.doesNotMatch(section(partial, "progress"), /Queued 0/);
  const partialUsage = section(partial, "operationalUsage");
  assert.match(partialUsage, /2 reserved/);
  assert.match(partialUsage, /Call count unavailable/);
  assert.doesNotMatch(partialUsage, /0 calls/);

  const empty = await render(t, "mountPanelAvailability", {
    availability: { presence: "none", enabledCount: 0, roles: [] },
    duties: { presence: "none", obligations: [] },
    assignments: { presence: "none", roles: [] },
    operationalUsage: { presence: "none", callsActual: 0 },
  });
  assert.match(section(empty, "availability"), /Availability: 0 enabled/);
  assert.match(section(empty, "duties"), /Required duties: none/);
  assert.match(section(empty, "assignments"), /Current assignments: none/);
  assert.match(section(empty, "operationalUsage"), /0 calls actual/);
  assert.doesNotMatch(section(empty, "operationalUsage"), /Call count unavailable/);
});

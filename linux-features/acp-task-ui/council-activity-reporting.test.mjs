import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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

function fact(root, name) {
  const target = root.querySelectorAll("[data-council-fact]")
    .find(node => node.getAttribute("data-council-fact") === name);
  assert.ok(target, "Expected Council fact " + name);
  return target;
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

test("Preview 26 compact and Workbench show open waiting sessions even with zero active and avoid scary Uncertain", async t => {
  const waiting = Array.from({ length: 10 }, (_, index) =>
    recordedSession(index % 2 === 0 ? "architect" : "critic"));
  const historical = Array.from({ length: 54 }, () =>
    recordedSession("workhorse", { reason: "succeeded", status: "succeeded", live: false, displayState: null }));
  const unconfirmed = Array.from({ length: 3 }, () =>
    recordedSession("critic", { live: false, displayState: null }));
  const facts = {
    availability: { presence: "unavailable", enabledCount: 0, roles: [] },
    duties: { presence: "unavailable", obligations: [] },
    assignments: { presence: "none", roles: [...waiting, ...historical, ...unconfirmed] },
    operationalUsage: { presence: "none", callsActual: 45 },
    quiet: { inlineQuiet: true },
  };
  const inline = await render(t, "mountInlineBand", facts);
  const panel = await render(t, "mountPanelAvailability", facts);

  const chip = inline.querySelector("[data-council-chip]");
  assert.ok(chip, "compact Council renders when open waiting sessions exist even if inlineQuiet is true");
  assert.match(chip.textContent, /Waiting/);
  assert.equal(chip.getAttribute("data-tone"), "waiting");
  assert.doesNotMatch(chip.textContent, /Uncertain/);

  const title = panel.querySelector("[data-council-title]");
  assert.match(title.textContent, /Waiting/);
  assert.equal(title.getAttribute("data-tone"), "waiting");

  for (const root of [inline, panel]) {
    const sessionsText = fact(root, "sessions").textContent;
    assert.match(sessionsText, /10 waiting/);
    assert.match(sessionsText, /54 historical/);
    assert.match(sessionsText, /3 unconfirmed/);
    assert.match(fact(root, "roles").textContent, /Not reported/);
    assert.match(fact(root, "duties").textContent, /Unavailable/);
    assert.match(fact(root, "usage").textContent, /45 calls/);
    assert.doesNotMatch(root.textContent, /not a genuine zero-duty result/);
  }
  assert.equal(inline.querySelector("[data-council-history]"), null);
  assert.equal(panel.querySelectorAll("[data-council-history-row]").length, 67);
});

test("compact Council reflects live waiting sessions via liveRows and syncLiveRows even when stored snapshot has only history", async t => {
  const renderer = acpCouncilActivityViewFactory();
  const container = new TestNode("div");
  const doc = {
    createElement: tag => new TestNode(tag),
    createDocumentFragment: () => new TestNode(null),
  };
  let live = [];
  const view = {
    schema: "CouncilActivityView.v1",
    binding: { authzGeneration: 1, snapshotRevision: 1 },
    availability: { presence: "unavailable", enabledCount: 0, roles: [] },
    duties: { presence: "unavailable", obligations: [] },
    assignments: {
      presence: "none",
      roles: [
        ...Array.from({ length: 54 }, () =>
          recordedSession("workhorse", { reason: "succeeded", status: "succeeded", live: false, displayState: null })),
        ...Array.from({ length: 3 }, () =>
          recordedSession("critic", { live: false, displayState: null })),
      ],
    },
    operationalUsage: { presence: "none", callsActual: 45 },
    quiet: { inlineQuiet: false },
  };
  const handle = renderer.mountInlineBand(container, {
    doc,
    host: { readCouncilActivityView: async () => view },
    liveRows: () => live,
  });
  t.after(() => handle.release());
  await setImmediate();

  // Before live waiting rows arrive, historical + missing metadata stays calm ("History"), never "Uncertain".
  assert.match(container.querySelector("[data-council-chip]").textContent, /Council history/);
  assert.match(container.querySelector("[data-council-recap]").textContent, /54 historical.*3 unconfirmed/s);
  assert.equal(container.querySelector("[data-council-chip]").getAttribute("data-tone"), "muted");

  // Once 10 open waiting sessions populate liveRows, syncLiveRows updates compact Council without extra host RPC.
  live = Array.from({ length: 10 }, () => ({ role: "architect", model: "claude-opus", status: "waiting", live: true }));
  handle.syncLiveRows();
  assert.match(container.querySelector("[data-council-chip]").textContent, /Waiting/);
  assert.equal(container.querySelector("[data-council-chip]").getAttribute("data-tone"), "waiting");
  assert.match(fact(container, "sessions").textContent, /10 waiting/);
  assert.match(fact(container, "sessions").textContent, /54 historical/);
  assert.match(fact(container, "sessions").textContent, /3 unconfirmed/);
});

test("Workbench at 1 active / 9 waiting renders labeled semantic values, role accents, and clean drawer sections", async t => {
  const roles = [
    { role: "critic", ownerType: "external", selfReviewFlag: false, reason: "Host observed active Council assignment" },
    recordedSession("critic", { displayState: null }),
    ...Array.from({ length: 9 }, (_, index) => recordedSession(index % 2 === 0 ? "critic" : "architect")),
  ];
  const facts = {
    availability: { presence: "none", enabledCount: 2, roles: ["critic", "architect"], acpEnabled: true, eligibilityState: "observational" },
    duties: { presence: "unavailable", obligations: [] },
    assignments: { presence: "none", roles },
    progress: { presence: "none", queuedDemand: 0, reserved: 0, contacting: 0, active: 1, reconciling: 0, settled: 54, uncertain: 0 },
    operationalUsage: { presence: "none", callsActual: 45, callsReserved: 0, callsUncertain: 0 },
    completion: { state: "open", qualifiers: [] },
  };
  const inline = await render(t, "mountInlineBand", facts);
  const panel = await render(t, "mountPanelAvailability", facts);

  assert.match(inline.querySelector("[data-council-chip]").textContent, /Assigned/);
  assert.equal(inline.querySelector("[data-council-chip]").getAttribute("data-tone"), "assigned");
  assert.match(panel.querySelector("[data-council-title]").textContent, /Assigned/);
  assert.equal(panel.querySelector("[data-council-title]").getAttribute("data-tone"), "assigned");

  for (const root of [inline, panel]) {
    const rolePills = root.querySelectorAll("[data-council-role-pill]");
    assert.ok(rolePills.some(el => el.getAttribute("data-acp-role-name") === "critic" && el.textContent.trim() === "Critic"));
    assert.ok(rolePills.some(el => el.getAttribute("data-acp-role-name") === "architect" && el.textContent.trim() === "Architect"));
    assert.match(fact(root, "sessions").textContent, /1 active/);
    assert.match(fact(root, "sessions").textContent, /9 waiting/);
    assert.match(fact(root, "assignments").textContent, /1 external/);
    assert.match(fact(root, "duties").textContent, /Unavailable/);
    assert.match(fact(root, "progress").textContent, /Active 1/);
    assert.match(fact(root, "usage").textContent, /45 calls/);
    assert.doesNotMatch(root.textContent, /not a genuine zero-duty result|critic = external/);
  }

  assert.match(section(panel, "availability"), /Critic/);
  assert.match(section(panel, "availability"), /Architect/);
  assert.match(section(panel, "availability"), /2 enabled/);
  assert.match(section(panel, "duties"), /Unavailable/);
  assert.match(section(panel, "duties"), /Not confirmed as zero/);
  assert.match(section(panel, "assignments"), /1 external/);
  assert.match(section(panel, "assignments"), /1 active/);
  assert.match(section(panel, "assignments"), /9 waiting/);
  assert.match(section(panel, "progress"), /Active 1/);
  assert.match(section(panel, "progress"), /Settled 54/);
  assert.match(section(panel, "operationalUsage"), /45 calls actual/);
  assert.equal(panel.querySelectorAll("[data-council-kv]").length >= 5, true);
  assert.equal(panel.querySelector("[data-council-details]").querySelector("[data-council-scroll]").getAttribute("tabindex"), "0");
});

test("genuine live delivery uncertainty and delayed assessments keep the Uncertain badge while missing metadata alone does not", async t => {
  const missingOnly = await render(t, "mountPanelAvailability", {
    availability: { presence: "unavailable", enabledCount: 0, roles: [] },
    duties: { presence: "unavailable", obligations: [] },
    assignments: { presence: "none", roles: [] },
    operationalUsage: { presence: "unavailable" },
  });
  assert.match(missingOnly.querySelector("[data-council-title]").textContent, /Not reported/);
  assert.equal(missingOnly.querySelector("[data-council-title]").getAttribute("data-tone"), "muted");
  assert.doesNotMatch(missingOnly.querySelector("[data-council-title]").textContent, /Uncertain|Direct/);

  const liveUncertain = await render(t, "mountInlineBand", {
    availability: { presence: "unavailable", enabledCount: 0, roles: [] },
    duties: { presence: "unavailable", obligations: [] },
    assignments: { presence: "none", roles: [] },
    progress: { presence: "none", active: 0, uncertain: 2 },
    quiet: { inlineQuiet: false },
  });
  assert.match(liveUncertain.querySelector("[data-council-chip]").textContent, /Uncertain/);
  assert.equal(liveUncertain.querySelector("[data-council-chip]").getAttribute("data-tone"), "uncertain");

  const delayedAssessment = await render(t, "mountPanelAvailability", {
    critiqueAccounting: {
      presence: "none",
      activeRoundOrdinal: 1,
      activeRoundState: "active_consumed",
      roundConsumed: 1,
      roundLimitEffective: 3,
      doctrineRoundMax: 3,
      assessmentsArrived: 1,
      assessmentsPending: 1,
      assessmentsRequired: 2,
      assessmentsDelayedOrIncomplete: 1,
      roundExhausted: false,
    },
  });
  assert.match(delayedAssessment.querySelector("[data-council-title]").textContent, /Uncertain/);
  assert.equal(delayedAssessment.querySelector("[data-council-title]").getAttribute("data-tone"), "uncertain");
  assert.doesNotMatch(section(delayedAssessment, "critiqueAccounting"), /per C10\.2|G04\.a/);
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
  assert.match(panel.querySelector("[data-council-title]").textContent, /Council history/);
  assert.equal(panel.querySelector("[data-council-title]").getAttribute("data-tone"), "muted");
  assert.deepEqual(panel.querySelectorAll("[data-council-recap-fact]").map(el => el.textContent.trim()), ["2 historical", "1 unconfirmed"]);
  assert.match(section(panel, "assignments"), /2 historical/);
  assert.match(section(panel, "assignments"), /1 unconfirmed/);
  assert.match(section(panel, "assignments"), /None/);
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
    assert.match(root.querySelector("[data-council-summary]").textContent, /Main owns/);
    assert.match(root.querySelector("[data-council-summary]").textContent, /Architect/);
    assert.match(fact(root, "roles").textContent, /Architect/);
    assert.match(fact(root, "roles").textContent, /Critic/);
    assert.match(fact(root, "sessions").textContent, /1 waiting/);
    assert.match(fact(root, "sessions").textContent, /1 historical/);
    assert.match(fact(root, "assignments").textContent, /1 main/);
  }
  assert.match(section(panel, "availability"), /Architect/);
  assert.match(section(panel, "availability"), /Critic/);
  assert.match(section(panel, "assignments"), /1 main/);
  assert.equal(panel.querySelectorAll("[data-council-history-row]").length, 2);
});

test("a retained failed turn counts as historical even if the session is open", async t => {
  const panel = await render(t, "mountPanelAvailability", {
    assignments: { presence: "none", roles: [
      recordedSession("architect", { status: "running", live: true, displayState: "failed" }),
    ] },
  });
  assert.match(section(panel, "assignments"), /1 historical/);
  assert.doesNotMatch(section(panel, "assignments"), /unconfirmed/);
});

test("Workbench displays reported zeroes and available fields in a partial report while keeping unknown distinct from zero", async t => {
  const partial = await render(t, "mountPanelAvailability", {
    availability: { presence: "none", roles: ["Architect"] },
    duties: { presence: "none" },
    assignments: { presence: "none" },
    progress: { presence: "none", active: 0 },
    operationalUsage: { presence: "none", callsReserved: 2 },
  });
  assert.match(partial.querySelector("[data-council-summary]").textContent, /Required duties not reported/);
  assert.match(section(partial, "duties"), /Unavailable/);
  assert.match(section(partial, "assignments"), /Unavailable/);
  assert.match(section(partial, "progress"), /Active 0/);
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
  assert.match(section(empty, "availability"), /0 enabled/);
  assert.match(section(empty, "duties"), /None/);
  assert.match(section(empty, "assignments"), /None/);
  assert.match(section(empty, "operationalUsage"), /0 calls actual/);
  assert.doesNotMatch(section(empty, "operationalUsage"), /Call count unavailable/);
});

test("Council styles define light/dark status and role accents, muted labels, and responsive container breakpoints", () => {
  const source = acpCouncilActivityViewFactory.toString();
  assert.match(source, /\[data-council-role-pill\]\[data-acp-role-name=/);
  assert.match(source, /\[data-tone=active\]\{color:light-dark\(/);
  assert.match(source, /\[data-tone=waiting\]\{color:light-dark\(/);
  assert.match(source, /\[data-tone=assigned\]\{color:light-dark\(/);
  assert.match(source, /\[data-tone=muted\]\{[^}]*border-style:dashed/);
  assert.match(source, /\[data-council-fact-label\]\{[^}]*color:color-mix\(/);
  assert.match(source, /@container council-band \(max-width:30rem\)/);
  assert.match(source, /@container council-details \(max-width:34rem\)/);
});

const dutyContract = JSON.parse(readFileSync(new URL("./contract.v1.json", import.meta.url), "utf8")).subObligations;
const duty = (ruleId, status, overrides) => ({ ruleId, status, scope: "B07", origin: "baseline", policyProvenance: "baseline_only", ...overrides });
const renderDuties = (t, obligations) => render(t, "mountPanelAvailability", { duties: { presence: "none", obligations } });

test("every contract duty has its own plain name and explanation, reviewed against the current definitions", async t => {
  const root = await renderDuties(t, dutyContract.map(item => duty(item.id, "outstanding")));
  const textOf = selector => root.querySelectorAll(selector).map(node => node.textContent.trim());
  const names = textOf("[data-council-duty-name]"), ids = textOf("[data-council-duty-id]");
  const text = section(root, "duties");
  assert.doesNotMatch(text, /Unrecognized Council check|no description/);
  assert.deepEqual(ids, dutyContract.map(item => item.id), "every ID stays available for diagnosis");
  assert.equal(names.length, dutyContract.length);
  assert.ok(names.every(name => !/[A-Z]\d{2}\./.test(name)), "an ID is never the name");
  assert.equal(new Set(names).size, dutyContract.length, "names are distinct");
  // A changed definition needs a fresh look at DUTY_TEXT before this digest moves.
  assert.equal(createHash("sha256").update(dutyContract.map(item => `${item.id}|${item.coverageAndOrdinaryRelease}`).join("\n")).digest("hex"),
    "1b1f5e02d5fb015dacc095d76c59746023690dfbd30754954856504a7b594beb");
});

test("duty states, counts and provenance read clearly and are not repeated", async t => {
  const root = await renderDuties(t, [duty("G01.a", "satisfied"), duty("S02.a", "outstanding"), duty("S02.a", "outstanding"),
    duty("V01.b", "due"), duty("P05.c", "owner_resolved"), duty("P06.a", "excepted", { origin: "overlay", policyProvenance: "overlay_applied" })]);
  const text = section(root, "duties");
  assert.match(text, /3 open.*1 met.*2 settled/s);
  assert.match(fact(root, "duties").textContent, /3 open.*1 met.*2 settled/s);
  assert.match(text, /Resolve conflicting claims\s+S02\.a\s+Not yet met ×2/);
  assert.match(text, /State limits and skipped checks\s+V01\.b\s+Not checked yet/);
  assert.match(text, /Settled by owner decision/);
  assert.match(text, /Exception applied\s+Project policy/);
  assert.equal(text.split("Standard Council rules").length, 2, "the source is stated once");
  assert.equal(text.split("Checkpoint B07").length, 2, "the checkpoint is stated once");
  assert.doesNotMatch(text, /Baseline|Outstanding|Satisfied|\d active/);
  assert.match(text, /The Council checks these automatically\. Open checks still need evidence\./);
  for (const row of root.querySelectorAll("[data-council-kv-row]").filter(node => node.getAttribute("data-council-kv-row") === "duty")) {
    assert.deepEqual(row.children.map(child => child.tagName), ["dt", "dd", "dd"]);
    assert.ok(row.children[1].querySelectorAll("[data-council-badge]").length > 0, "the state sits beside the title");
    assert.equal(row.children[2].querySelectorAll("[data-council-badge]").length, 0, "the explanation has its own line");
    assert.equal(row.children[2].querySelectorAll("[data-council-note]").length, 1);
  }
  assert.ok(text.indexOf("Resolve conflicting claims") < text.indexOf("Confirm authority to act"), "open duties come first");

  const met = section(await renderDuties(t, [duty("G01.a", "satisfied")]), "duties");
  assert.match(met, /1 met/);
  assert.doesNotMatch(met, /\bopen\b|still need evidence/i);
});

test("unknown duties and states fall back without a guess and never count as met", async t => {
  const text = section(await renderDuties(t, [duty("Z99.z", "new_state"), duty("constructor", "satisfied"), duty(null, null)]), "duties");
  assert.match(text, /Unrecognized Council check\s+Z99\.z\s+New state/);
  assert.match(text, /Unrecognized Council check\s+constructor\s+Met/);
  assert.match(text, /No ID reported/);
  assert.match(text, /2 open.*1 met/s);
});

// What the host sends once every recorded session has settled: the quiet flag is set even
// though there is history to show.
const settledHistory = (overrides) => ({
  availability: { presence: "none", acpEnabled: true, enabledCount: 2, roles: ["critic", "architect"] },
  duties: { presence: "unavailable", obligations: [] },
  assignments: { presence: "none", roles: Array.from({ length: 17 }, () =>
    recordedSession("critic", { reason: "succeeded", status: "succeeded", live: false, displayState: "saved" })) },
  progress: { presence: "none", settled: 17, uncertain: 0 },
  operationalUsage: { presence: "none", callsActual: 7 },
  quiet: { inlineQuiet: true },
  ...overrides,
});
const visibleRecap = row => row.children.filter(child => child.getAttribute("aria-hidden") === "true");

for (const [surface, mode] of [["inline", "mountInlineBand"], ["Workbench", "mountPanelAvailability"]]) {
  test(`${surface} folds settled Council history to one row`, async t => {
    const root = await render(t, mode, settledHistory());
    const rows = root.querySelectorAll("[data-council-recap]");
    assert.equal(rows.length, 1, "history is shown even though the host calls the task quiet");
    const [row] = rows;
    assert.equal(row.querySelector("[data-council-recap-title]").textContent.trim(), "Council history");
    assert.deepEqual(row.querySelectorAll("[data-council-recap-fact]").map(el => el.textContent.trim()), ["17 sessions", "7 calls"]);
    const roles = row.querySelectorAll("[data-council-recap-role]");
    assert.deepEqual(roles.map(el => el.textContent.trim()), ["Critic", "Architect"]);
    assert.deepEqual(roles.map(el => el.getAttribute("data-acp-role-name")), ["critic", "architect"]);
    // The narrow layout swaps the names for a count; the unhidden text keeps every value.
    assert.equal(row.querySelector("[data-council-recap-role-count]").textContent.trim(), "2 roles");
    const spoken = row.querySelector("[data-council-recap-text]");
    assert.equal(spoken.getAttribute("aria-hidden"), null);
    for (const value of ["17 sessions", "Critic, Architect", "7 calls"]) assert.ok(spoken.textContent.includes(value));
    assert.equal(visibleRecap(row).length, row.children.length - 1);
    assert.doesNotMatch(row.textContent, /Recorded session|historical|Settled|Unavailable|Duties|Progress/);
    assert.equal(root.querySelector("[data-council-facts]"), null);
    assert.equal(root.querySelector("[data-council-summary]"), null);

    const details = root.querySelector("[data-council-details]");
    if (surface === "inline") {
      assert.equal(details, null);
      return;
    }
    assert.equal(details.children[0].tagName, "summary", "the row is the expand control");
    assert.equal(details.children[0].querySelector("[data-council-recap]"), row);
    assert.match(section(root, "assignments"), /17 historical/);
    assert.equal(root.querySelectorAll("[data-council-history-row]").length, 17);
  });

  test(`${surface} history omits unreported facts and never folds unsettled state`, async t => {
    const bare = await render(t, mode, settledHistory({
      availability: { presence: "unavailable", roles: [] }, operationalUsage: { presence: "unavailable" },
    }));
    const row = bare.querySelector("[data-council-recap]");
    assert.deepEqual(visibleRecap(row).map(el => el.textContent.trim()), ["Council history", "17 sessions"]);
    assert.doesNotMatch(row.textContent, /role|call|Unavailable/);

    const settled = settledHistory().assignments.roles;
    const withSession = overrides => ({ assignments: { presence: "none", roles: [...settled, recordedSession("critic", overrides)] } });
    for (const [name, overrides, shown] of [
      ["active", withSession({ displayState: "running" }), /1 active/],
      ["waiting", withSession({}), /1 waiting/],
      ["uncertain delivery", { progress: { presence: "none", uncertain: 1 }, quiet: { inlineQuiet: false } }, /Uncertain/],
      ["uncertain call", { operationalUsage: { presence: "none", callsActual: 7, callsUncertain: 1 } }, /1 uncertain/],
    ]) {
      const root = await render(t, mode, settledHistory(overrides));
      assert.equal(root.querySelector("[data-council-recap]"), null, name + " keeps the full summary");
      assert.match(root.querySelector("[data-council-facts]").textContent, shown, name);
    }
  });
}

for (const [surface, mode] of [["inline", "mountInlineBand"], ["Workbench", "mountPanelAvailability"]]) {
  test(`${surface} history with an unconfirmed session is one row that keeps the uncertainty visible`, async t => {
    const settled = settledHistory().assignments.roles.slice(0, 16);
    const unconfirmed = recordedSession("critic", { live: false, displayState: null });
    const root = await render(t, mode, settledHistory({
      assignments: { presence: "none", roles: [...settled, unconfirmed] },
      progress: { presence: "none", settled: 16, uncertain: 0 },
    }));
    assert.equal(root.querySelectorAll("[data-council-recap]").length, 1);
    const row = root.querySelector("[data-council-recap]");
    assert.equal(row.getAttribute("data-council-recap"), "mixed");
    const facts = row.querySelectorAll("[data-council-recap-fact]");
    assert.deepEqual(facts.map(el => el.textContent.trim()), ["16 historical", "1 unconfirmed", "7 calls"]);
    assert.match(row.querySelector("[data-council-recap-text]").textContent,
      /16 historical sessions; 1 unconfirmed session; enabled roles: Critic, Architect; 7 calls/);
    assert.equal(root.querySelector("[data-council-facts]"), null);
    assert.doesNotMatch(row.textContent, /Recorded session|Settled|Unavailable|Duties/);

    const css = root.querySelector("[data-council-activity-view]").children[0].textContent;
    assert.match(css, /max-width:30rem\)\{\[data-council-recap=mixed\]>\[data-council-recap-fact=calls\]\{display:none\}/);
    assert.match(css, /max-width:26rem\)\{\[data-council-recap=mixed\]>\[data-council-recap-role-count\]\{display:none\}/);
    assert.doesNotMatch(css, /recap-fact=(unconfirmed|historical)\]\{display:none/);
    if (surface === "Workbench") {
      assert.match(section(root, "assignments"), /1 unconfirmed/);
      assert.equal(root.querySelectorAll("[data-council-history-row]").length, 17);
    }
  });
}

test("inline stays empty for a quiet task without history, and the history row never wraps", async t => {
  const empty = await render(t, "mountInlineBand", settledHistory({ assignments: { presence: "none", roles: [] } }));
  assert.equal(empty.children.length, 0);
  const off = await render(t, "mountInlineBand", settledHistory({ availability: { presence: "none", acpEnabled: false, roles: [] } }));
  assert.ok(off.querySelector("[data-council-recap]"), "recorded history survives ACP being turned off");

  const root = await render(t, "mountInlineBand", settledHistory());
  const css = root.querySelector("[data-council-activity-view]").children[0].textContent;
  assert.match(css, /\[data-council-recap\]\{[^}]*flex-wrap:nowrap;[^}]*overflow:hidden;white-space:nowrap/);
  assert.match(css, /max-width:28rem\)\{\[data-council-recap-roles\]\{display:none\}\[data-council-recap-role-count\]\{display:inline\}/);
  assert.match(css, /\[data-council-recap-role\]\[data-acp-role-name="critic"\]\{color:light-dark\(/);
});

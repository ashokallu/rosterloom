"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "turn-picker.js"), "utf8");
const start = source.indexOf("function autopilotLaunchDraft(");
const end = source.indexOf("function loadTaskAutopilot(", start);
assert.ok(start >= 0 && end > start);
const draft = vm.runInNewContext("(" + source.slice(start, end).trim() + ")");
const access = {mode:"sandboxed", target:"read-only"};
const selected = {modelId:"small", effortId:"high", access};
const last = {root:"project", configs:[["agent", {modelId:"large", effortId:"low", access,
  alternatives:[selected]}]], settings:{preferences:{}}};
const row = {kind:"agent", modelId:"small", effortId:"high", accessMode:"ordinary", targetMode:"read-only",
  liveSessionCount:0, selected:true};
const control = {enabled:true, choices:[row]};
test("Autopilot stages just the selected unstarted choice without changing the last grant", () => {
  const next = draft(control, last, "project");
  assert.equal(next.configs[0][1].modelId, "small");
  assert.equal(next.configs[0][1].alternatives.length, 0);
  next.configs[0][1].access.target = "current-branch";
  assert.equal(selected.access.target, "read-only");
});
test("Autopilot never substitutes a project, missing choice or different access", () => {
  assert.equal(draft(control, last, "another"), null);
  assert.equal(draft(control, null, "project"), null);
  for (const change of [{pending:true},{error:"stale"},{enabled:false},{allowAllLapsed:true}])
    assert.equal(draft({...control,...change},last,"project"),null);
  for (const change of [{accessMode:"trusted-full-host"},{accessMode:"unknown"},{effortId:"low"},
    {selected:false},{toolNetworkDisabled:true},{deepSeekTeamwork:true},{targetMode:"current-branch"}])
    assert.equal(draft({...control,choices:[{...row,...change}]}, last,"project"),null);
});

test("a late Autopilot Send cannot label a draft with another project", () => {
  const begin = source.indexOf("function rememberAutopilotSend(");
  assert.ok(begin >= 0 && begin < start);
  const remember = vm.runInNewContext("(" + source.slice(begin, start).trim() + ")");
  const state = { projectRoot: "first" }, target = { projectRoot: "first" };
  const configs = [{ enabled: true }];
  remember(state, target, "first", configs, {});
  configs[0].enabled = false;
  assert.equal(target.autopilotLastSend.configs[0].enabled, true);
  state.projectRoot = "second";
  remember(state, target, "first", configs, {});
  assert.equal(target.autopilotLastSend.configs[0].enabled, true);
  remember(target, state, "first", configs, {});
  assert.equal(state.autopilotLastSend, undefined);
});

// The Full Autopilot button is exercised through the real renderer and the same
// fake DOM the picker suite uses, so the button, its guards and the host call
// are checked together. The host here only mirrors the documented read/set
// contract: availableChoices is the whole grant, choices is what is selected.
const { acpTurnPickerFactory } = require("./turn-picker.js");
const suiteSource = fs.readFileSync(path.join(__dirname, "..", "test.js"), "utf8");
const fakeStart = suiteSource.indexOf("function fakePickerDocument(");
const fakeEnd = suiteSource.indexOf("\n}\n", fakeStart);
// The fake's querySelector calls the suite's top-level findNode, so that helper is sliced in beside it;
// nothing else in the fake reaches outside its own closure and the standard globals.
const suiteFindStart = suiteSource.indexOf("function findNode(");
const suiteFindEnd = suiteSource.indexOf("\n}\n", suiteFindStart);
assert.ok(fakeStart >= 0 && fakeEnd > fakeStart && suiteFindStart >= 0 && suiteFindEnd > suiteFindStart);
const fakePickerDocument = vm.runInNewContext("(function () {\n" + suiteSource.slice(suiteFindStart, suiteFindEnd + 2) + "\n" +
  suiteSource.slice(fakeStart, fakeEnd + 2) + "\nreturn fakePickerDocument;\n})()");
{
  // Fail at load, with a clear message, if the fake ever gains another unbound dependency.
  const probe = fakePickerDocument(), root = new probe.Element("div"), leaf = new probe.Element("span");
  leaf.setAttribute("data-probe", ""); root.appendChild(leaf);
  assert.equal(root.querySelector("[data-probe]"), leaf);
  assert.equal(root.querySelector("span"), leaf);
}
const fullRevision = (serial) => String(serial).padStart(36, "0");
const choiceKey = (item) => JSON.stringify([item.kind, item.modelId, item.effortId]);
const fullRow = (kind, modelId, effortId, liveSessionCount) => ({ kind, modelId, effortId,
  targetMode: "read-only", accessMode: "ordinary", toolNetworkDisabled: false, deepSeekTeamwork: false,
  liveSessionCount, selected: false });
const fullGrant = () => [fullRow("alpha", "model-live", "high", 2), fullRow("beta", "model-idle", "low", 0),
  fullRow("beta", "model-idle", "high", 0), fullRow("gamma", "model-new", "medium", 0)];
function findFullNode(root, predicate) {
  for (const child of root.children || []) {
    if (predicate(child)) return child;
    const found = findFullNode(child, predicate);
    if (found) return found;
  }
  return null;
}
async function settleFull() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}
async function withFullAutopilot(options, body) {
  const saved = [globalThis.document, globalThis.__codexLinuxAcpTaskUiBridge];
  const { document, Element } = fakePickerDocument();
  globalThis.document = document;
  let serial = 1;
  const mode = { conversationId: "full-autopilot", enabled: false, allowAll: false, includeUnstarted: false,
    revision: fullRevision(serial), available: options.available || fullGrant(), ...(options.mode || {}) };
  const calls = [];
  globalThis.__codexLinuxAcpTaskUiBridge = { acpEnabled: true, agentInventoryReady: true, agents: [], eligibleAgents: [],
    refreshEligibleAgents: async () => {}, readTrustedHostRoutes: async () => ({ routes: [] }),
    readAutopilotMode: async () => {
      if (mode.failReads) throw new Error("status unavailable");
      const available = structuredClone(mode.available);
      const choices = available.filter((item) => mode.includeUnstarted || item.liveSessionCount > 0);
      const value = { conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision,
        includeUnstarted: mode.includeUnstarted, choices,
        allowAll: (mode.allowAll || mode.includeUnstarted) && choices.length > 0 && choices.every((item) => item.selected) };
      if (!options.withoutAvailable) value.availableChoices = available;
      return value;
    },
    setAutopilotMode: async (args) => {
      calls.push(structuredClone(args));
      if (mode.failSets) throw new Error("host refused");
      if (args.expectedRevision !== mode.revision)
        return { conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision, conflict: true };
      mode.enabled = args.enabled; mode.includeUnstarted = args.includeUnstarted === true; mode.allowAll = args.allowAll === true;
      const keys = new Set(args.choices.map(choiceKey));
      for (const item of mode.available) item.selected = mode.enabled && keys.has(choiceKey(item));
      mode.revision = fullRevision(++serial);
      return { conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision };
    } };
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: mode.conversationId, submitKey: () => {} });
  const full = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-full") != null);
  const rowBox = (item) => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-choice") === choiceKey(item));
  try {
    entry.ref(mount); await settleFull(); await settleFull();
    await body({ mode, calls, mount, full, rowBox, settle: async () => { for (let i = 0; i < 4; i++) await settleFull(); },
      press: async (node) => { node.fire("click"); for (let i = 0; i < 4; i++) await settleFull(); } });
  } finally {
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
}

test("Full Autopilot submits the exact visible availableChoices, unstarted included, as explicit revision-bound choices", async () => {
  await withFullAutopilot({}, async ({ mode, calls, full, rowBox, press }) => {
    assert.equal(full().textContent, "Enable full autopilot");
    assert.equal(full().disabled, false);
    const shown = mode.revision, visible = mode.available.map((item) => ({ kind: item.kind, modelId: item.modelId, effortId: item.effortId }));
    await press(full());
    assert.equal(calls.length, 1);
    // The existing explicit choice API: the visible tuples in order, the revision that was read,
    // and no wildcard (allowAll stays false), with unstarted agents requested explicitly.
    assert.deepEqual(calls[0], { conversationId: "full-autopilot", enabled: true, allowAll: false,
      includeUnstarted: true, choices: visible, expectedRevision: shown });
    assert.equal(calls[0].choices.length, 4);
    assert.ok(calls[0].choices.some((item) => item.modelId === "model-new"), "an unstarted agent is named, not implied");
    for (const item of calls[0].choices) assert.deepEqual(Object.keys(item).sort(), ["effortId", "kind", "modelId"]);
    // Only the host-confirmed result is drawn: every listed agent is selected and the button offers the way back.
    assert.equal(mode.enabled, true);
    assert.equal(full().textContent, "Turn off full autopilot");
    for (const item of mode.available) assert.equal(rowBox(item).checked, true);
  });
});

test("Full Autopilot submits what was on screen, never a grant that changed after it was drawn", async () => {
  await withFullAutopilot({}, async ({ mode, calls, full, press }) => {
    const drawn = mode.available.map((item) => ({ kind: item.kind, modelId: item.modelId, effortId: item.effortId }));
    mode.available.push(fullRow("delta", "model-late", "high", 0));
    await press(full());
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].choices, drawn);
    assert.equal(calls[0].choices.some((item) => item.kind === "delta"), false);
    assert.equal(calls[0].allowAll, false);
  });
});

test("Full Autopilot is bound to the revision it displayed, so a changed grant is refused and refreshed", async () => {
  await withFullAutopilot({}, async ({ mode, calls, mount, full, press }) => {
    const shown = mode.revision;
    mode.revision = fullRevision(99);
    await press(full());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].expectedRevision, shown);
    assert.equal(mode.enabled, false, "the host applied nothing for a stale revision");
    assert.ok(mode.available.every((item) => item.selected === false));
    assert.match(mount.textContent, /Autopilot choices changed; review the refreshed selection\./);
  });
});

test("Full Autopilot leaves each agent opt-out-able and turning it off clears every choice", async () => {
  await withFullAutopilot({}, async ({ mode, calls, full, rowBox, press }) => {
    await press(full());
    assert.equal(full().textContent, "Turn off full autopilot");
    // Opting one agent out is an ordinary explicit selection of the rest; nothing wildcard remains.
    const optedOut = mode.available[1];
    rowBox(optedOut).checked = false;
    rowBox(optedOut).fire("change");
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].enabled, true);
    assert.equal(calls[1].allowAll, false);
    assert.equal(calls[1].includeUnstarted, true);
    assert.deepEqual(calls[1].choices.map(choiceKey), mode.available.filter((item) => item !== optedOut).map(choiceKey));
    assert.equal(optedOut.selected, false);
    assert.equal(rowBox(optedOut).checked, false);
    assert.equal(rowBox(mode.available[0]).checked, true);
    // With an opt-out the grant is no longer fully covered, so the preset is offered again, not shown as active.
    assert.equal(full().textContent, "Enable full autopilot");
    await press(full());
    assert.deepEqual(calls[2].choices.map(choiceKey), mode.available.map(choiceKey));
    assert.equal(full().textContent, "Turn off full autopilot");
    await press(full());
    assert.deepEqual(calls[3], { conversationId: "full-autopilot", enabled: false, allowAll: false,
      includeUnstarted: false, choices: [], expectedRevision: fullRevision(4) });
    assert.equal(mode.enabled, false);
    assert.ok(mode.available.every((item) => item.selected === false));
    assert.equal(full().textContent, "Enable full autopilot");
  });
});

test("Full Autopilot stays disabled and sends nothing without a listed, bounded grant", async () => {
  const oversized = Array.from({ length: 65 }, (_, index) => fullRow("many", "model-" + index, "high", 0));
  for (const options of [{ withoutAvailable: true }, { available: [] }, { available: oversized }]) {
    await withFullAutopilot(options, async ({ mode, calls, full, press }) => {
      assert.ok(full(), "the button is drawn so the absent grant is visible");
      assert.equal(full().disabled, true);
      await press(full());
      assert.equal(calls.length, 0);
      assert.equal(mode.enabled, false);
    });
  }
  // The largest allowed grant still goes through as one explicit list.
  await withFullAutopilot({ available: oversized.slice(0, 64) }, async ({ calls, full, press }) => {
    assert.equal(full().disabled, false);
    await press(full());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].choices.length, 64);
    assert.equal(calls[0].allowAll, false);
  });
});

const refreshButton = (mount) => findFullNode(mount, (node) => node.tagName === "button" && node.textContent === "Refresh Autopilot status");

test("after a revision conflict Enable full autopilot retries with the refreshed list, never the old one", async () => {
  await withFullAutopilot({}, async ({ mode, calls, mount, full, press }) => {
    const drawn = mode.available.map(choiceKey);
    // The grant changes on the host after the list was drawn: a new agent and a new revision.
    mode.available.push(fullRow("delta", "model-late", "high", 0));
    mode.revision = fullRevision(99);
    await press(full());
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].choices.map(choiceKey), drawn, "the first press sent only what was drawn");
    assert.match(mount.textContent, /Autopilot choices changed; review the refreshed selection\./);
    assert.equal(mode.enabled, false);
    // The refresh keeps the message, yet Enable is available again because its list is current.
    assert.equal(full().textContent, "Enable full autopilot");
    assert.equal(full().disabled, false, "a shown error alone no longer blocks the retry");
    await press(full());
    assert.equal(calls.length, 2);
    assert.equal(calls[1].expectedRevision, fullRevision(99));
    assert.deepEqual(calls[1].choices.map(choiceKey), mode.available.map(choiceKey));
    assert.equal(calls[1].choices.length, drawn.length + 1, "the retry names the refreshed list, including the new agent");
    assert.equal(calls[1].allowAll, false);
    assert.equal(mode.enabled, true);
  });
});

test("a change whose status refresh failed leaves nothing stale to send until a refresh succeeds", async () => {
  await withFullAutopilot({}, async ({ mode, calls, mount, full, press }) => {
    mode.failReads = true;
    await press(full());
    assert.equal(calls.length, 1, "the first press was a normal, revision-bound change");
    assert.match(mount.textContent, /Could not confirm|status unavailable/);
    // The revision moved with the change result but the list was not re-read, so the list is stale.
    assert.equal(full().disabled, true, "no submission from a list older than the revision");
    await press(full());
    assert.equal(calls.length, 1);
    // Still refused while refreshes keep failing.
    refreshButton(mount).fire("click");
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().disabled, true);
    // A successful refresh makes the current list and revision available together.
    mode.failReads = false;
    refreshButton(mount).fire("click");
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().textContent, "Turn off full autopilot", "the host-confirmed full state is drawn after the refresh");
    assert.equal(full().disabled, false);
  });
});

test("Turn off full autopilot always works, even with a shown error or an oversized grant", async () => {
  await withFullAutopilot({}, async ({ mode, calls, mount, full, rowBox, settle, press }) => {
    await press(full());
    assert.equal(full().textContent, "Turn off full autopilot");
    // A refused opt-out puts an error on screen while the host-confirmed state stays full.
    mode.failSets = true;
    rowBox(mode.available[1]).checked = false;
    rowBox(mode.available[1]).fire("change");
    await settle();
    assert.equal(calls.length, 2, "the opt-out was attempted and refused");
    assert.match(mount.textContent, /host refused/);
    assert.equal(full().textContent, "Turn off full autopilot");
    assert.equal(full().disabled, false, "an error never locks out the stop");
    mode.failSets = false;
    await press(full());
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2], { conversationId: "full-autopilot", enabled: false, allowAll: false,
      includeUnstarted: false, choices: [], expectedRevision: fullRevision(2) });
    assert.equal(mode.enabled, false);
    assert.ok(mode.available.every((item) => item.selected === false));
  });
  // A grant that grew past the preset's bound cannot be enabled, but a running full state can still be stopped.
  const oversizedFull = Array.from({ length: 70 }, (_, index) => ({ ...fullRow("many", "model-" + index, "low", 0), selected: true }));
  await withFullAutopilot({ available: oversizedFull, mode: { enabled: true, includeUnstarted: true } }, async ({ mode, calls, full, press }) => {
    assert.equal(full().textContent, "Turn off full autopilot", "the oversized, fully selected grant reads as the full state");
    assert.equal(full().disabled, false, "the 64-agent bound limits enabling, never stopping");
    await press(full());
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { conversationId: "full-autopilot", enabled: false, allowAll: false,
      includeUnstarted: false, choices: [], expectedRevision: fullRevision(1) });
    assert.equal(mode.enabled, false);
  });
});

test("after a failed refresh no row, Select all, include or master control can send the old list; turning off still can", async () => {
  await withFullAutopilot({}, async ({ mode, calls, mount, full, rowBox, press, settle }) => {
    await press(full());
    assert.equal(full().textContent, "Turn off full autopilot");
    assert.equal(calls.length, 1);
    const attr = (name) => findFullNode(mount, (node) => node.getAttribute?.(name) != null);
    // The grant changes on the host, then the owner's next change conflicts and the refresh fails.
    mode.available.push(fullRow("delta", "model-late", "high", 0));
    mode.revision = fullRevision(77);
    mode.failReads = true;
    const first = mode.available[0];
    rowBox(first).checked = false;
    rowBox(first).fire("change");
    await settle();
    assert.equal(calls.length, 2, "only the first change reached the host, and it conflicted");
    assert.equal(mode.enabled, true);
    assert.match(mount.textContent, /Could not confirm|status unavailable/);
    // Every enabling or selection-changing control is disabled, and refuses even if it is fired.
    assert.equal(rowBox(first).disabled, true);
    assert.equal(attr("data-acp-autopilot-all").disabled, true);
    assert.equal(attr("data-acp-autopilot-include-unstarted").disabled, true);
    rowBox(first).checked = false; rowBox(first).fire("change"); await settle();
    attr("data-acp-autopilot-all").checked = true; attr("data-acp-autopilot-all").fire("change"); await settle();
    attr("data-acp-autopilot-include-unstarted").checked = false; attr("data-acp-autopilot-include-unstarted").fire("change"); await settle();
    assert.equal(calls.length, 2, "no stale list was sent");
    assert.match(mount.textContent, /out of date|Refresh Autopilot status/);
    // Turn off is not gated by the list and sends nothing to choose.
    attr("data-acp-autopilot-toggle").checked = false;
    attr("data-acp-autopilot-toggle").fire("change"); await settle();
    assert.equal(calls.length, 3);
    assert.equal(calls[2].enabled, false);
    assert.equal(mode.enabled, false);
  });
});

test("without availableChoices, Enable full autopilot uses choices only when includeUnstarted is true and stays disabled on live-only or empty grants", async () => {
  // Exact screenshot state: bridge omitted availableChoices, master and include-unstarted checked, 0 listed.
  await withFullAutopilot({ withoutAvailable: true, available: [], mode: { enabled: true, includeUnstarted: true } },
    async ({ mode, calls, mount, full, press }) => {
      const attr = (name) => findFullNode(mount, (node) => node.getAttribute?.(name) != null);
      assert.equal(full().disabled, true);
      assert.equal(attr("data-acp-autopilot-toggle").checked, true);
      assert.equal(attr("data-acp-autopilot-include-unstarted").checked, true);
      assert.equal(attr("data-acp-autopilot-all").checked, false);
      assert.equal(attr("data-acp-autopilot-all").disabled, true);
      assert.match(mount.textContent, /Send with agents selected in Desktop first\./);
      assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
      await press(full());
      assert.equal(calls.length, 0);
      assert.equal(mode.enabled, true);
    });
  // Populated grant with includeUnstarted: true has the full list in choices when the bridge omits availableChoices.
  await withFullAutopilot({ withoutAvailable: true, mode: { enabled: true, includeUnstarted: true } },
    async ({ mode, calls, mount, full, rowBox, press }) => {
      assert.equal(full().textContent, "Enable full autopilot");
      assert.equal(full().disabled, false);
      const shown = mode.revision;
      const expected = mode.available.map((item) => ({ kind: item.kind, modelId: item.modelId, effortId: item.effortId }));
      await press(full());
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], { conversationId: "full-autopilot", enabled: true, allowAll: false,
        includeUnstarted: true, choices: expected, expectedRevision: shown });
      assert.equal(full().textContent, "Turn off full autopilot");
      for (const item of mode.available) assert.equal(rowBox(item).checked, true);
      await press(full());
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1], { conversationId: "full-autopilot", enabled: false, allowAll: false,
        includeUnstarted: false, choices: [], expectedRevision: fullRevision(2) });
      // After turning off (includeUnstarted: false), live-only choices are never reused as the full grant.
      assert.equal(full().disabled, true);
      assert.match(mount.textContent, /Full grant list unavailable from this host\./);
      assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
    });
  // With includeUnstarted: false and no availableChoices, live-only choices must stay disabled until unstarted agents are shown.
  await withFullAutopilot({ withoutAvailable: true, mode: { enabled: true, includeUnstarted: false } },
    async ({ calls, mount, full, press, settle }) => {
      const attr = (name) => findFullNode(mount, (node) => node.getAttribute?.(name) != null);
      assert.equal(full().disabled, true);
      assert.match(mount.textContent, /Include unstarted agents below/);
      assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
      await press(full());
      assert.equal(calls.length, 0);
      attr("data-acp-autopilot-include-unstarted").checked = true;
      attr("data-acp-autopilot-include-unstarted").fire("change");
      await settle();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].includeUnstarted, true);
      assert.equal(calls[0].allowAll, false);
      assert.equal(full().disabled, false);
      assert.match(mount.textContent, /Select all 4 agents from the latest grant/);
    });
});

test("Full Autopilot status text reflects loading, stale refresh, and missing host list honestly", async () => {
  const saved = [globalThis.document, globalThis.__codexLinuxAcpTaskUiBridge];
  const { document, Element } = fakePickerDocument();
  globalThis.document = document;
  let resolveInitial;
  globalThis.__codexLinuxAcpTaskUiBridge = { acpEnabled: true, agentInventoryReady: true, agents: [], eligibleAgents: [],
    refreshEligibleAgents: async () => {}, readTrustedHostRoutes: async () => ({ routes: [] }),
    readAutopilotMode: () => new Promise((resolve) => { resolveInitial = resolve; }),
    setAutopilotMode: async () => ({ conversationId: "status-honesty", enabled: false, revision: fullRevision(1) }) };
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: "status-honesty", submitKey: () => {} });
  const full = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-full") != null);
  try {
    entry.ref(mount); await settleFull();
    assert.equal(full().disabled, true);
    assert.match(mount.textContent, /Waiting for the latest grant\./);
    resolveInitial({ error: "initial read failed" });
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().disabled, true);
    assert.match(mount.textContent, /out of date/);
    assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
  } finally {
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
  await withFullAutopilot({ withoutAvailable: true }, async ({ mount, full }) => {
    assert.equal(full().disabled, true);
    assert.match(mount.textContent, /Full grant list unavailable from this host\./);
    assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
  });
  await withFullAutopilot({}, async ({ mode, mount, full, press }) => {
    mode.failReads = true;
    await press(full());
    assert.equal(full().disabled, true);
    assert.match(mount.textContent, /out of date/);
    assert.doesNotMatch(mount.textContent, /Select all 4 agents/);
  });
});

test("turning ACP off resets cached availableChoices and revision so stale grant details never reappear", async () => {
  const saved = [globalThis.document, globalThis.__codexLinuxAcpTaskUiBridge];
  const { document, Element } = fakePickerDocument();
  const listeners = new Map();
  document.addEventListener = (name, callback) => {
    const list = listeners.get(name) || [];
    list.push(callback);
    listeners.set(name, list);
  };
  document.dispatchEvent = (event) => {
    for (const callback of listeners.get(event.type) || []) callback(event);
  };
  globalThis.document = document;
  let reads = 0;
  const available = fullGrant();
  const bridge = { acpEnabled: true, agentInventoryReady: true, agents: [], eligibleAgents: [],
    refreshEligibleAgents: async () => {}, readTrustedHostRoutes: async () => ({ routes: [] }),
    readAutopilotMode: async () => {
      reads++;
      if (reads > 1) throw new Error("status unavailable");
      return { conversationId: "reset-autopilot", enabled: false, revision: fullRevision(1),
        allowAll: false, includeUnstarted: false, choices: [], availableChoices: structuredClone(available) };
    },
    setAutopilotMode: async () => ({ conversationId: "reset-autopilot", enabled: false, revision: fullRevision(2) }) };
  globalThis.__codexLinuxAcpTaskUiBridge = bridge;
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: "reset-autopilot", submitKey: () => {} });
  const full = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-full") != null);
  try {
    entry.ref(mount);
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().disabled, false);
    assert.match(mount.textContent, /Select all 4 agents from the latest grant/);
    assert.match(mount.textContent, /alpha/);
    bridge.acpEnabled = false;
    document.dispatchEvent({ type: "codex-acp-inventory-change" });
    for (let i = 0; i < 4; i++) await settleFull();
    bridge.acpEnabled = true;
    document.dispatchEvent({ type: "codex-acp-inventory-change" });
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().disabled, true);
    assert.doesNotMatch(mount.textContent, /Select all 4 agents from the latest grant/);
    assert.doesNotMatch(mount.textContent, /alpha · model-live/);
    assert.match(mount.textContent, /out of date/);
  } finally {
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
});

test("Autopilot writes access and target selectors only for a tuple the grant repeats", async () => {
  const sandboxed = fullRow("alpha", "model-live", "high", 2);
  const trusted = { ...sandboxed, accessMode: "trusted-full-host" };
  const lone = fullRow("beta", "model-idle", "low", 1);
  const tuple = ({ kind, modelId, effortId }) => ({ kind, modelId, effortId });
  const sandboxedChoice = { ...tuple(sandboxed), accessMode: "sandboxed", targetMode: "read-only" };
  const trustedChoice = { ...tuple(trusted), accessMode: "trusted-full-host", targetMode: "read-only" };
  await withFullAutopilot({ available: [sandboxed, trusted, lone] }, async ({ calls, mount, full, press }) => {
    await press(full());
    assert.deepEqual(calls.at(-1).choices, [sandboxedChoice, trustedChoice, tuple(lone)]);
    const box = findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-choice") ===
      JSON.stringify(["alpha", "model-live", "high", "trusted-full-host", "read-only"]));
    assert.ok(box, "each access mode of a repeated tuple has its own checkbox identity");
    box.checked = false; box.fire("change");
    for (let i = 0; i < 4; i++) await settleFull();
    assert.deepEqual(calls.at(-1).choices, [sandboxedChoice, tuple(lone)]);
  });
});

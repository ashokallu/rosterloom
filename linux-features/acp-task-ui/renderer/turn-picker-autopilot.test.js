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
  const keysBegin = source.indexOf("function autopilotGrantKeys(");
  const keysEnd = source.indexOf("function autopilotIsFull(", keysBegin);
  assert.ok(keysBegin >= 0 && keysEnd > keysBegin);
  const remember = vm.runInNewContext(
    source.slice(keysBegin, keysEnd) + source.slice(begin, start) + "\nrememberAutopilotSend;"
  );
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
function assertAutopilotPreview(mount, full, title, count, expanded) {
  const attr = (root, name) => findFullNode(root, (node) => node.getAttribute?.(name) != null);
  const panel = attr(mount, "data-acp-autopilot");
  const preset = attr(panel, "data-acp-autopilot-preset");
  const preview = attr(panel, "data-acp-autopilot-preview");
  const body = attr(preview, "data-acp-disclosure-body");
  const toggle = attr(preview, "data-acp-autopilot-preview-toggle");
  const feedback = attr(panel, "data-acp-autopilot-feedback");
  assert.equal(preset.children[0], full);
  assert.equal(attr(preset, "data-acp-autopilot-feedback"), feedback);
  assert.match(preset.textContent, /1 trusted full host/);
  assert.equal(panel.children.indexOf(preview), panel.children.indexOf(preset) + 1);
  assert.equal(attr(preset, "data-acp-autopilot-preview-list"), null);
  assert.equal(findFullNode(preview, (node) => node.tagName?.toLowerCase() === "h3").textContent, title);
  assert.equal(attr(preview, "data-acp-disclosure-count").textContent, String(count));
  assert.equal(attr(body, "data-acp-autopilot-preview-list").children.length, count);
  assert.equal(toggle.tagName.toLowerCase(), "button");
  assert.equal(toggle.getAttribute("aria-label"), `${expanded ? "Collapse" : "Expand"} ${title}`);
  assert.equal(toggle.getAttribute("aria-controls"), body.id);
  assert.equal(toggle.getAttribute("aria-expanded"), String(expanded));
  assert.equal(body.hidden, !expanded);
  return { body, toggle };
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
  Object.assign(globalThis.__codexLinuxAcpTaskUiBridge, options.attentionBridge);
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

test("Full Autopilot grant preview keeps the action above a collapsed counted roster", async () => {
  const model = "provider/long-model-name-with-a-complete-revision-suffix";
  const available = Array.from({ length: 10 }, (_, index) => fullRow("codex", `model-${index}`, "medium", 0));
  available[0] = { ...fullRow("opencode", model, "xhigh", 1), accessMode: "trusted-full-host",
    targetMode: "isolated-worktree", toolNetworkDisabled: true };
  available[1] = { ...available[1], kind: "deepseek", deepSeekTeamwork: true };
  await withFullAutopilot({ available }, async ({ mount, full, press, calls }) => {
    const preview = (open) => assertAutopilotPreview(mount, full(), "Review eligible agents", 10, open);
    await press(preview(false).toggle);
    const { body, toggle } = preview(true);
    const list = findFullNode(body, (node) => node.getAttribute?.("data-acp-autopilot-grant-preview") != null);
    const part = (row, name) => findFullNode(list.children[row], (node) =>
      node.getAttribute?.("data-acp-autopilot-part") === name).textContent;
    assert.equal(part(0, "agent"), "opencode");
    assert.equal(part(0, "model"), model);
    assert.equal(part(0, "effort"), "xhigh");
    assert.equal(part(0, "workspace"), "isolated worktree");
    assert.equal(part(0, "warning"), "trusted full host");
    assert.equal(part(0, "network"), "network disabled");
    assert.equal(part(0, "sessions"), "1 live session");
    assert.equal(part(1, "flag"), "Teamwork");
    assert.equal(part(1, "sessions"), "not started");
    await press(toggle);
    preview(false);
    assert.equal(calls.length, 0);
  });
});

test("Full Autopilot submits the exact visible availableChoices, unstarted included, as explicit revision-bound choices", async () => {
  await withFullAutopilot({}, async ({ mode, calls, mount, full, rowBox, press }) => {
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
    assertAutopilotControlsChecked(mount);
    assert.equal(full().textContent, "Turn off full autopilot");
    for (const item of mode.available) assert.equal(rowBox(item).checked, true);
  });
});

function assertAutopilotControlsChecked(mount) {
  for (const attr of ["data-acp-autopilot-toggle", "data-acp-autopilot-include-unstarted", "data-acp-autopilot-select-all"]) {
    const checkbox = findFullNode(mount, (node) => node.getAttribute?.(attr) != null);
    assert.equal(checkbox?.checked, true, attr);
  }
}

test("task attention options switch between usual, short and off", async () => {
  const writes = [];
  const attentionBridge = {
    readTaskAttentionAlerts: async ({ conversationId }) => ({ conversationId, enabled: false }),
    setTaskAttentionAlerts: async (preference) => { writes.push(preference); return preference; },
  };
  await withFullAutopilot({ attentionBridge }, async ({ mount, settle }) => {
    const get = (attr) => findFullNode(mount, (node) => node.getAttribute?.(attr) != null);
    const normal = () => get("data-acp-attention-alerts-toggle");
    const short = () => get("data-acp-short-attention-alerts-toggle");
    async function choose(option, checked) {
      assert.equal(option().disabled, false);
      option().checked = checked;
      option().fire("change");
      await settle();
    }
    const checked = () => [normal().checked, short().checked];
    assert.deepEqual(checked(), [false, false]);
    await choose(normal, true);
    assert.deepEqual(checked(), [true, false]);
    await choose(short, true);
    assert.deepEqual(checked(), [false, true]);
    await choose(short, false);
    assert.deepEqual(checked(), [false, false]);
    assert.deepEqual(writes.map(({ enabled, short }) => [enabled, short === true]),
      [[true, false], [true, true], [false, false]]);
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

test("Full Autopilot stays actionable without auto-enabling on missing, empty, or oversized grants", async () => {
  const oversized = Array.from({ length: 65 }, (_, index) => fullRow("many", "model-" + index, "high", 0));
  for (const [options, expectedKind, expectedAction, expectedFeedback] of [
    [{ withoutAvailable: true }, "missing-list", "refresh", /Full grant list is unavailable from this host\./],
    [{ available: [] }, "no-grant", "refresh", /No eligible grant found for this chat yet\. Send with agents selected in Desktop first\./],
    [{ available: oversized }, "oversized", "explain", /Cannot enable full autopilot for 65 agents at once\./]
  ]) {
    await withFullAutopilot(options, async ({ mode, calls, mount, full, press }) => {
      assert.ok(full(), "the button is drawn so the absent grant is visible");
      assert.equal(full().disabled, false, "stays focusable and clickable so clicks refresh or explain");
      assert.equal(full().getAttribute("aria-disabled"), null, "clickable refresh/explain states never use aria-disabled not-allowed styling");
      assert.equal(full().getAttribute("data-acp-autopilot-action"), expectedAction);
      assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), expectedKind);
      assert.ok(full().title && full().title.length > 0);
      assert.match(full().getAttribute("aria-label") || "", /^Enable full autopilot/);
      await press(full());
      assert.equal(calls.length, 0);
      assert.equal(mode.enabled, false);
      const feedback = findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-feedback") != null);
      assert.ok(feedback);
      assert.equal(feedback.getAttribute("role"), "status");
      assert.equal(feedback.getAttribute("aria-live"), "polite");
      assert.match(feedback.textContent, expectedFeedback);
    });
  }
  // The largest allowed grant still goes through as one explicit list.
  await withFullAutopilot({ available: oversized.slice(0, 64) }, async ({ calls, full, press }) => {
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "enable");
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
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null, "clickable refresh state does not inherit aria-disabled not-allowed");
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "stale", "no submission from a list older than the revision");
    await press(full());
    assert.equal(calls.length, 1);
    const feedback = findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-feedback") != null);
    assert.match(feedback?.textContent || "", /still out of date; full autopilot was not enabled/);
    // Still refused while refreshes keep failing.
    refreshButton(mount).fire("click");
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "stale");
    // A successful refresh makes the current list and revision available together.
    mode.failReads = false;
    refreshButton(mount).fire("click");
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().textContent, "Turn off full autopilot", "the host-confirmed full state is drawn after the refresh");
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "disable");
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

test("without availableChoices, Enable full autopilot uses choices only when includeUnstarted is true and stays unavailable on live-only or empty grants", async () => {
  // Exact bridge-omitted availableChoices state: master and include-unstarted checked, 0 listed.
  await withFullAutopilot({ withoutAvailable: true, available: [], mode: { enabled: true, includeUnstarted: true } },
    async ({ mode, calls, mount, full, press }) => {
      const attr = (name) => findFullNode(mount, (node) => node.getAttribute?.(name) != null);
      assert.equal(full().disabled, false);
      assert.equal(full().getAttribute("aria-disabled"), null);
      assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
      assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "no-grant");
      assert.equal(attr("data-acp-autopilot-toggle").checked, true);
      assert.equal(attr("data-acp-autopilot-include-unstarted").checked, true);
      assert.equal(attr("data-acp-autopilot-all").checked, false);
      assert.equal(attr("data-acp-autopilot-all").disabled, true);
      assert.match(mount.textContent, /Send with agents selected in Desktop first\./);
      assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
      await press(full());
      assert.equal(calls.length, 0);
      assert.equal(mode.enabled, true);
      assert.match(attr("data-acp-autopilot-feedback").textContent, /No eligible grant found for this chat yet\. Send with agents selected in Desktop first\./);
    });
  // Populated grant with includeUnstarted: true has the full list in choices when the bridge omits availableChoices.
  await withFullAutopilot({ withoutAvailable: true, mode: { enabled: true, includeUnstarted: true } },
    async ({ mode, calls, mount, full, rowBox, press }) => {
      assert.equal(full().textContent, "Enable full autopilot");
      assert.equal(full().disabled, false);
      assert.equal(full().getAttribute("aria-disabled"), null);
      assert.equal(full().getAttribute("data-acp-autopilot-action"), "enable");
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
      assert.equal(full().disabled, false);
      assert.equal(full().getAttribute("aria-disabled"), null);
      assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
      assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "missing-list");
      assert.match(mount.textContent, /Full grant list unavailable from this host\./);
      assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
    });
  // With includeUnstarted: false and no availableChoices, live-only choices must stay non-enabling until unstarted agents are shown.
  await withFullAutopilot({ withoutAvailable: true, mode: { enabled: true, includeUnstarted: false } },
    async ({ calls, mount, full, press, settle }) => {
      const attr = (name) => findFullNode(mount, (node) => node.getAttribute?.(name) != null);
      assert.equal(full().disabled, false);
      assert.equal(full().getAttribute("aria-disabled"), null);
      assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
      assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "missing-list");
      assert.match(mount.textContent, /Include unstarted agents below/);
      assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
      await press(full());
      assert.equal(calls.length, 0);
      assert.match(attr("data-acp-autopilot-feedback").textContent, /include unstarted agents below/);
      attr("data-acp-autopilot-include-unstarted").checked = true;
      attr("data-acp-autopilot-include-unstarted").fire("change");
      await settle();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].includeUnstarted, true);
      assert.equal(calls[0].allowAll, false);
      assert.equal(full().disabled, false);
      assert.equal(full().getAttribute("aria-disabled"), null);
      assert.equal(full().getAttribute("data-acp-autopilot-action"), "enable");
      assert.equal(attr("data-acp-autopilot-feedback").textContent, "");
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
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), "true");
    assert.equal(full().getAttribute("aria-busy"), "true");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "pending");
    assert.match(mount.textContent, /Waiting for the latest grant\./);
    full().fire("click");
    const feedback = findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-feedback") != null);
    assert.match(feedback?.textContent || "", /Still loading Autopilot status/);
    resolveInitial({ error: "initial read failed" });
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "stale");
    assert.match(mount.textContent, /out of date/);
    assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
  } finally {
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
  await withFullAutopilot({ withoutAvailable: true }, async ({ mount, full }) => {
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "missing-list");
    assert.match(mount.textContent, /Full grant list unavailable from this host\./);
    assert.doesNotMatch(mount.textContent, /Waiting for the latest grant\./);
  });
  await withFullAutopilot({}, async ({ mode, mount, full, press }) => {
    mode.failReads = true;
    await press(full());
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "stale");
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
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "stale");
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

test("Enable full autopilot on locally current empty list re-queries host once, shows immediate checking feedback, and handles still-empty, populated, failure, and repeated pending clicks", async () => {
  const saved = [globalThis.document, globalThis.__codexLinuxAcpTaskUiBridge];
  const { document, Element } = fakePickerDocument();
  globalThis.document = document;
  let serial = 1;
  let readCalls = 0;
  let pendingRead = null;
  const mode = { conversationId: "empty-requery", enabled: false, allowAll: false, includeUnstarted: false,
    revision: fullRevision(serial), available: [], failReads: false, omitAvailable: false };
  const setCalls = [];
  const makeSnapshot = () => {
    const snap = structuredClone(mode.available);
    const choices = snap.filter((item) => mode.includeUnstarted || item.liveSessionCount > 0);
    const value = { conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision,
      includeUnstarted: mode.includeUnstarted, choices,
      allowAll: (mode.allowAll || mode.includeUnstarted) && choices.length > 0 && choices.every((item) => item.selected) };
    if (!mode.omitAvailable) value.availableChoices = snap;
    return value;
  };
  globalThis.__codexLinuxAcpTaskUiBridge = { acpEnabled: true, agentInventoryReady: true, agents: [], eligibleAgents: [],
    refreshEligibleAgents: async () => {}, readTrustedHostRoutes: async () => ({ routes: [] }),
    readAutopilotMode: () => {
      readCalls += 1;
      if (readCalls === 1) return Promise.resolve(makeSnapshot());
      return new Promise((resolve, reject) => {
        pendingRead = {
          resolve: () => { pendingRead = null; resolve(makeSnapshot()); },
          reject: (err) => { pendingRead = null; reject(err); }
        };
      });
    },
    setAutopilotMode: async (args) => {
      setCalls.push(structuredClone(args));
      mode.enabled = args.enabled; mode.includeUnstarted = args.includeUnstarted === true;
      const keys = new Set(args.choices.map(choiceKey));
      for (const item of mode.available) item.selected = mode.enabled && keys.has(choiceKey(item));
      mode.revision = fullRevision(++serial);
      return { conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision };
    } };
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: mode.conversationId, submitKey: () => {} });
  const attr = (name) => findFullNode(mount, (node) => node.getAttribute?.(name) != null);
  const full = () => attr("data-acp-autopilot-full");
  const feedback = () => attr("data-acp-autopilot-feedback");
  const live = () => attr("data-acp-layout-live");
  const alertNode = () => findFullNode(mount, (node) => node.getAttribute?.("role") === "alert");
  try {
    entry.ref(mount);
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(readCalls, 1);
    assert.equal(full().textContent, "Enable full autopilot");
    assert.equal(full().disabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null, "clickable refresh state does not inherit aria-disabled not-allowed");
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "no-grant");
    assert.match(full().title, /Check host for an eligible grant/i);
    assert.match(full().getAttribute("aria-label") || "", /^Enable full autopilot/);
    assert.equal(attr("data-acp-autopilot-toggle").checked, false);
    assert.match(mount.textContent, /Send with agents selected in Desktop first\./);
    const initialRegion = feedback();
    assert.equal(initialRegion.getAttribute("role"), "status");
    assert.equal(initialRegion.getAttribute("aria-live"), "polite");
    assert.equal(initialRegion.getAttribute("aria-atomic"), "true");

    // 1) Empty -> still empty, plus repeated clicks while pending send NO duplicate reads or mutations.
    full().fire("click");
    assert.equal(setCalls.length, 0);
    assert.equal(attr("data-acp-autopilot-toggle").checked, false);
    assert.equal(full().getAttribute("aria-busy"), "true");
    assert.equal(full().getAttribute("aria-disabled"), "true");
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "pending");
    assert.equal(feedback(), initialRegion, "persistent live region survives re-render");
    assert.match(feedback().textContent, /Checking Autopilot status for an eligible grant…/);
    assert.match(live().textContent, /Checking Autopilot status for an eligible grant…/);
    assert.ok((full().getAttribute("aria-describedby") || "").includes(feedback().id));
    await Promise.resolve();
    assert.equal(readCalls, 2);

    // Repeated clicks while the re-query is in flight must not queue another read or mutate.
    full().fire("click");
    full().fire("click");
    await Promise.resolve();
    assert.equal(readCalls, 2, "no duplicate read during pending");
    assert.equal(setCalls.length, 0, "no mutation during pending");
    assert.match(feedback().textContent, /Already checking Autopilot status for an eligible grant/);

    // Resolve still-empty read: clear no-grant message, still clickable, master unchanged, no extra read queued.
    pendingRead.resolve();
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(readCalls, 2, "no refreshAfter duplicate read queued by repeated pending clicks");
    assert.equal(setCalls.length, 0);
    assert.equal(attr("data-acp-autopilot-toggle").checked, false);
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("aria-busy"), null);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.match(feedback().textContent, /No eligible grant found for this chat yet\. Send with agents selected in Desktop first\./);
    assert.equal(feedback().getAttribute("data-acp-severity"), "warning");

    // 2) Re-query failure: error stays visible in role="alert", failure feedback announced, master unchanged.
    full().fire("click");
    await Promise.resolve();
    assert.equal(readCalls, 3);
    pendingRead.reject(new Error("host read failed"));
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(setCalls.length, 0);
    assert.equal(attr("data-acp-autopilot-toggle").checked, false);
    assert.ok(alertNode(), "host error stays visible");
    assert.match(alertNode().textContent, /host read failed/);
    assert.match(feedback().textContent, /Could not check Autopilot status: host read failed\. Full autopilot was not enabled\./);
    assert.equal(feedback().getAttribute("data-acp-severity"), "error");

    // 3) Empty -> populated: fresh choices arrive on re-query; show review & click again, NEVER grant unseen choices.
    mode.available = fullGrant();
    mode.revision = fullRevision(++serial);
    full().fire("click");
    assert.match(feedback().textContent, /Checking Autopilot status for an eligible grant…/);
    await Promise.resolve();
    assert.equal(readCalls, 4);
    pendingRead.resolve();
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(setCalls.length, 0, "freshly loaded unseen choices are never auto-granted");
    assert.equal(mode.enabled, false);
    assert.equal(attr("data-acp-autopilot-toggle").checked, false);
    assert.equal(alertNode(), null, "successful refresh clears prior read error");
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "enable");
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.match(mount.textContent, /Select all 4 agents from the latest grant/);
    assert.match(feedback().textContent, /Grant loaded with 4 agents\. Review the agents below and click Enable full autopilot again\./);

    // 4) Second explicit click after review enables all 4 agents at the refreshed revision.
    full().fire("click");
    await Promise.resolve();
    assert.equal(setCalls.length, 1);
    assert.equal(setCalls[0].allowAll, false);
    assert.equal(setCalls[0].includeUnstarted, true);
    assert.equal(setCalls[0].choices.length, 4);
    assert.equal(setCalls[0].expectedRevision, fullRevision(2));
    for (let i = 0; i < 4; i++) await settleFull();
    if (pendingRead) pendingRead.resolve();
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().textContent, "Turn off full autopilot");
    assert.match(feedback().textContent, /Full autopilot enabled for 4 agents\./);
  } finally {
    if (pendingRead) pendingRead.resolve();
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
});

test("Enable full autopilot on missing availableChoices re-queries host once and never auto-grants when list appears", async () => {
  const saved = [globalThis.document, globalThis.__codexLinuxAcpTaskUiBridge];
  const { document, Element } = fakePickerDocument();
  globalThis.document = document;
  let readCalls = 0;
  let omitAvailable = true;
  const available = fullGrant();
  const setCalls = [];
  globalThis.__codexLinuxAcpTaskUiBridge = { acpEnabled: true, agentInventoryReady: true, agents: [], eligibleAgents: [],
    refreshEligibleAgents: async () => {}, readTrustedHostRoutes: async () => ({ routes: [] }),
    readAutopilotMode: async () => {
      readCalls += 1;
      const value = { conversationId: "missing-requery", enabled: false, revision: fullRevision(omitAvailable ? 1 : 2),
        allowAll: false, includeUnstarted: false, choices: [] };
      if (!omitAvailable) value.availableChoices = structuredClone(available);
      return value;
    },
    setAutopilotMode: async (args) => { setCalls.push(args); return { conversationId: "missing-requery", enabled: true, revision: fullRevision(3) }; } };
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: "missing-requery", submitKey: () => {} });
  const full = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-full") != null);
  const feedback = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-feedback") != null);
  try {
    entry.ref(mount);
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(readCalls, 1);
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "missing-list");
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.equal(full().getAttribute("aria-disabled"), null);

    // Host begins returning availableChoices: click re-queries once, never auto-enables, asks user to review & click again.
    omitAvailable = false;
    full().fire("click");
    assert.match(feedback().textContent, /Checking Autopilot status for the latest grant…/);
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(readCalls, 2);
    assert.equal(setCalls.length, 0);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "enable");
    assert.match(feedback().textContent, /Grant loaded with 4 agents\. Review the agents below and click Enable full autopilot again\./);
  } finally {
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
});

test("Enable full autopilot gives immediate pending and completion feedback and blocks duplicate clicks while in flight", async () => {
  const saved = [globalThis.document, globalThis.__codexLinuxAcpTaskUiBridge];
  const { document, Element } = fakePickerDocument();
  globalThis.document = document;
  const available = fullGrant();
  let serial = 1;
  const mode = { conversationId: "pending-full", enabled: false, allowAll: false, includeUnstarted: false,
    revision: fullRevision(serial), available };
  const calls = [];
  let resolveSet = null;
  globalThis.__codexLinuxAcpTaskUiBridge = { acpEnabled: true, agentInventoryReady: true, agents: [], eligibleAgents: [],
    refreshEligibleAgents: async () => {}, readTrustedHostRoutes: async () => ({ routes: [] }),
    readAutopilotMode: async () => {
      const snap = structuredClone(mode.available);
      const choices = snap.filter((item) => mode.includeUnstarted || item.liveSessionCount > 0);
      return { conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision,
        includeUnstarted: mode.includeUnstarted, choices, availableChoices: snap,
        allowAll: (mode.allowAll || mode.includeUnstarted) && choices.length > 0 && choices.every((item) => item.selected) };
    },
    setAutopilotMode: (args) => {
      calls.push(structuredClone(args));
      return new Promise((resolve) => {
        resolveSet = () => {
          mode.enabled = args.enabled; mode.includeUnstarted = args.includeUnstarted === true;
          const keys = new Set(args.choices.map(choiceKey));
          for (const item of mode.available) item.selected = mode.enabled && keys.has(choiceKey(item));
          mode.revision = fullRevision(++serial);
          resolve({ conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision });
        };
      });
    } };
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: mode.conversationId, submitKey: () => {} });
  const full = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-full") != null);
  const feedback = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-feedback") != null);
  try {
    entry.ref(mount);
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().getAttribute("aria-disabled"), null);

    // First click starts the explicit full enable and gives immediate synchronous accessible acknowledgment.
    full().fire("click");
    assert.equal(full().getAttribute("aria-busy"), "true");
    assert.equal(full().getAttribute("aria-disabled"), "true");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "pending");
    assert.match(mount.textContent, /Updating Autopilot selection…/);
    assert.match(feedback().textContent, /Enabling full autopilot for 4 agents…/);
    await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].allowAll, false);
    assert.equal(calls[0].includeUnstarted, true);
    assert.equal(calls[0].choices.length, 4);

    // Clicking again while in flight sends no duplicate mutation and gives immediate feedback.
    full().fire("click");
    await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.match(feedback().textContent, /already in progress/i);

    resolveSet();
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().textContent, "Turn off full autopilot");
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("aria-busy"), null);
    assert.match(feedback().textContent, /Full autopilot enabled for 4 agents\./);

    // Turn off also gives immediate pending feedback and confirmed completion feedback.
    full().fire("click");
    assert.match(feedback().textContent, /Turning off full autopilot…/);
    await Promise.resolve();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].enabled, false);
    resolveSet();
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().textContent, "Enable full autopilot");
    assert.match(feedback().textContent, /Full autopilot turned off\./);
  } finally {
    if (resolveSet) resolveSet();
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
});

test("clicking Enable full autopilot on a stale grant refreshes for review without auto-enabling, and stale DOM references never submit", async () => {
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
  let failReads = true;
  let serial = 1;
  const mode = { conversationId: "stale-refresh-review", enabled: false, allowAll: false, includeUnstarted: false,
    revision: fullRevision(serial), available: fullGrant() };
  const calls = [];
  globalThis.__codexLinuxAcpTaskUiBridge = { acpEnabled: true, agentInventoryReady: true, agents: [], eligibleAgents: [],
    refreshEligibleAgents: async () => {}, readTrustedHostRoutes: async () => ({ routes: [] }),
    readAutopilotMode: async () => {
      if (failReads) throw new Error("temporary read outage");
      const snap = structuredClone(mode.available);
      const choices = snap.filter((item) => mode.includeUnstarted || item.liveSessionCount > 0);
      return { conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision,
        includeUnstarted: mode.includeUnstarted, choices, availableChoices: snap,
        allowAll: (mode.allowAll || mode.includeUnstarted) && choices.length > 0 && choices.every((item) => item.selected) };
    },
    setAutopilotMode: async (args) => {
      calls.push(structuredClone(args));
      mode.enabled = args.enabled; mode.includeUnstarted = args.includeUnstarted === true;
      const keys = new Set(args.choices.map(choiceKey));
      for (const item of mode.available) item.selected = mode.enabled && keys.has(choiceKey(item));
      mode.revision = fullRevision(++serial);
      return { conversationId: mode.conversationId, enabled: mode.enabled, revision: mode.revision };
    } };
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: mode.conversationId, submitKey: () => {} });
  const full = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-full") != null);
  const feedback = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-feedback") != null);
  try {
    entry.ref(mount);
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.equal(full().getAttribute("data-acp-autopilot-action"), "refresh");
    assert.equal(full().getAttribute("data-acp-autopilot-unavailable"), "stale");

    // Host recovers, then user clicks the stale button: refreshes for review, never auto-enables.
    failReads = false;
    full().fire("click");
    assert.equal(calls.length, 0);
    assert.match(feedback().textContent, /full autopilot was not enabled/i);
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(calls.length, 0, "refreshing a stale state never silently enables Autopilot");
    assert.equal(mode.enabled, false);
    assert.equal(full().getAttribute("aria-disabled"), null);
    assert.match(feedback().textContent, /Review the agents below and click Enable full autopilot again\./);

    // Keep a stale reference to the button drawn at revision 1, then advance state via Refresh.
    const staleButton = full();
    mode.available.push(fullRow("delta", "model-new", "medium", 0));
    mode.revision = fullRevision(9);
    // Trigger an unrelated refresh via master checkbox / inventory change so control updates to revision 9.
    globalThis.__codexLinuxAcpTaskUiBridge.acpEnabled = false;
    document.dispatchEvent({ type: "codex-acp-inventory-change" });
    globalThis.__codexLinuxAcpTaskUiBridge.acpEnabled = true;
    document.dispatchEvent({ type: "codex-acp-inventory-change" });
    for (let i = 0; i < 4; i++) await settleFull();

    // Clicking the old button reference never submits the old 4-agent list or the unreviewed 5-agent list.
    staleButton.fire("click");
    assert.equal(calls.length, 0);
    assert.match(feedback().textContent, /Autopilot choices changed since this button was shown/i);

    // Explicit click on the current refreshed button enables all 5 reviewed agents.
    full().fire("click");
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].choices.length, 5);
    assert.equal(calls[0].expectedRevision, fullRevision(9));
    assert.equal(full().textContent, "Turn off full autopilot");
  } finally {
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
});

test("Enable full autopilot explains ACP-off and missing host setter clicks without mutating", async () => {
  const saved = [globalThis.document, globalThis.__codexLinuxAcpTaskUiBridge];
  const { document, Element } = fakePickerDocument();
  globalThis.document = document;
  const available = fullGrant();
  const calls = [];
  const bridge = { acpEnabled: true, agentInventoryReady: true, agents: [], eligibleAgents: [],
    refreshEligibleAgents: async () => {}, readTrustedHostRoutes: async () => ({ routes: [] }),
    readAutopilotMode: async () => ({ conversationId: "guard-paths", enabled: false, revision: fullRevision(1),
      allowAll: false, includeUnstarted: false, choices: [], availableChoices: structuredClone(available) }),
    setAutopilotMode: async (args) => { calls.push(args); return { conversationId: "guard-paths", enabled: true, revision: fullRevision(2) }; } };
  globalThis.__codexLinuxAcpTaskUiBridge = bridge;
  const mount = new Element("div"), picker = acpTurnPickerFactory();
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: "guard-paths", submitKey: () => {} });
  const full = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-full") != null);
  const feedback = () => findFullNode(mount, (node) => node.getAttribute?.("data-acp-autopilot-feedback") != null);
  try {
    entry.ref(mount);
    for (let i = 0; i < 4; i++) await settleFull();
    assert.equal(full().getAttribute("aria-disabled"), null);

    // If ACP turns off before a held button is clicked, the click is refused with immediate feedback.
    const held = full();
    bridge.acpEnabled = false;
    held.fire("click");
    assert.equal(calls.length, 0);
    assert.match(findFullNode(mount, (node) => node.getAttribute?.("data-acp-layout-live") != null)?.textContent || "",
      /ACP is turned off for this chat/i);

    // If the host exposes readAutopilotMode without setAutopilotMode, clicking gives an immediate error.
    bridge.acpEnabled = true;
    bridge.setAutopilotMode = undefined;
    const mount2 = new Element("div"), picker2 = acpTurnPickerFactory();
    const entry2 = picker2.Entry({ jsx: (_, props) => props, taskId: "guard-paths-no-setter", submitKey: () => {} });
    entry2.ref(mount2);
    for (let i = 0; i < 4; i++) await settleFull();
    const full2 = () => findFullNode(mount2, (node) => node.getAttribute?.("data-acp-autopilot-full") != null);
    const feedback2 = () => findFullNode(mount2, (node) => node.getAttribute?.("data-acp-autopilot-feedback") != null);
    assert.equal(full2().disabled, false);
    assert.equal(full2().getAttribute("aria-disabled"), null);
    assert.equal(full2().getAttribute("data-acp-autopilot-action"), "explain");
    assert.equal(full2().getAttribute("data-acp-autopilot-unavailable"), "host-unavailable");
    full2().fire("click");
    assert.equal(calls.length, 0);
    assert.match(feedback2().textContent, /Autopilot changes are unavailable from this host\./);
    assert.equal(feedback2().getAttribute("data-acp-severity"), "error");
  } finally {
    globalThis.document = saved[0]; globalThis.__codexLinuxAcpTaskUiBridge = saved[1];
  }
});

test("Ledger and Classic CSS keep disabled buttons distinct while pending Autopilot uses progress cursor and clickable actions stay pointer", () => {
  // Ledger section disabled/aria-disabled rule (specificity 0,4,1) overrides the section baseline
  // [data-acp-ledger-section] :where(button):not([data-acp-council-hint]) (specificity 0,4,0).
  assert.match(source, /\[data-acp-layout=ledger\] \[data-acp-ledger-section\] :where\(button\):not\(\[data-acp-council-hint\]\)\{/);
  assert.match(source, /\[data-codex-acp-turn-picker\]\[data-acp-layout=ledger\] :is\(button:disabled,button\[aria-disabled=true\]\),\[data-codex-acp-turn-picker\]\[data-acp-layout=ledger\] \[data-acp-ledger-section\] :is\(button:disabled,button\[aria-disabled=true\]\)\{opacity:1;border-style:dashed;border-color:var\(--acp-v2-overview-subborder\);color:var\(--acp-v2-quiet\);background:transparent;cursor:not-allowed\}/);
  assert.match(source, /\[data-codex-acp-turn-picker\] \[data-acp-autopilot-preset\] button\[data-acp-autopilot-full\]\[aria-busy=true\],\[data-codex-acp-turn-picker\]\[data-acp-layout=ledger\] \[data-acp-ledger-section\] button\[data-acp-autopilot-full\]\[aria-busy=true\]\{cursor:progress\}/);
  assert.match(source, /\[data-codex-acp-turn-picker\] button:not\(:disabled\):not\(\[aria-disabled=true\]\):hover\{/);
  assert.match(source, /\[data-codex-acp-turn-picker\] :is\(button:disabled,button\[aria-disabled=true\]\)\{opacity:\.5;cursor:not-allowed\}/);
});

// Real draft and Send path: the picker prepares, submits and commits; the fake
// host stores a grant only on commit, as the real one does.
const { webcrypto } = require("node:crypto");
const draftSource = fs.readFileSync(path.join(__dirname, "turn-picker-fast-mode.test.js"), "utf8");
const draftSlice = (from, to) => {
  const first = draftSource.indexOf(from), last = draftSource.indexOf(to, first);
  assert.ok(first >= 0 && last > first, "shared picker fixture is available");
  return draftSource.slice(first, last);
};
const draftKit = new Function("assert", "REVISION",
  draftSlice("function findAll(", "function pickerFixture(") +
  "return { createDom, fakeStorage, makeAgent };")(assert, "a".repeat(64));

function draftAutopilotFixture(real) {
  const { document, Element } = draftKit.createDom();
  const listeners = [], calls = [], prepared = [], commits = [], tasks = new Map();
  const flags = { enabled: true, commit: true, failReads: false, changeGrant: null };
  let serial = 1;
  document.addEventListener = (name, handler) => { listeners.push([name, handler]); };
  document.dispatchEvent = (event) => {
    for (const [name, handler] of listeners.slice()) if (name === event.type) handler(event);
  };
  const task = (id) => {
    if (!tasks.has(id)) tasks.set(id, { enabled: false, includeUnstarted: false, revision: fullRevision(serial++), available: [] });
    return tasks.get(id);
  };
  const agents = [real?.agent || draftKit.makeAgent({ capabilities: {
    sessionEffort: true, readOnly: true, assignedFolderWriter: true
  } })];
  const bridge = {
    get acpEnabled() { return flags.enabled; }, acpStartupPending: false, acpEnabledForChat: () => flags.enabled,
    agentInventoryReady: true, agentInventoryObservedAtMs: Date.now(), agents,
    eligibleAgents: agents.map((agent) => ({ kind: agent.kind, label: agent.label })),
    async refreshEligibleAgents() {},
    async trustedHostRoutes() {
      return { launchState: "ready", launchReason: "ready", checkingAgents: [], routes: [{ routeId: "codex-trusted",
        agentKind: "codex-acp", accessModes: ["trusted-full-host"], targetModes: ["read-only"], selectable: true,
        runtimeDigest: "a".repeat(64), launchState: "ready", launchReason: "ready" }] };
    },
    async readModelWaitPreferences() { return { models: [] }; },
    async readAutoCompactPreferences() { return { version: 2, decisions: [] }; },
    async readPlanAutoApproval() { return { enabled: false, version: 1, generation: 1 }; },
    async prepareGrant(params) {
      prepared.push(structuredClone(params));
      if (real) return real.bridge.prepareGrant(params);
      return { prepared: true, intentId: `intent-${prepared.length}` };
    },
    async grantCommit(params) {
      const { threadId, turnId, agentConfigs } = params;
      if (flags.duringCommit) await flags.duringCommit(threadId);
      if (!flags.commit) return { error: "refused" };
      if (real) {
        const result = await real.bridge.grantCommit(params);
        commits.push(result.committed === true);
        if (result.committed && flags.afterCommit) await flags.afterCommit(threadId, turnId);
        return result;
      }
      const mode = task(threadId);
      if (!flags.keepPriorGrant) {
        const projectRoot = prepared.at(-1).projectRoot || null;
        const priorAgents = mode.agents || [], priorAvailable = mode.available;
        mode.turnId = turnId;
        mode.agents = agentConfigs.map((config) => ({ ...config, projectRoot,
          targetMode: config.targetMode || "read-only",
          accessMode: config.accessMode === "trusted-full-host" ? "trusted-full-host" : "ordinary" }));
        mode.available = mode.agents.map((config) => ({ ...fullRow(config.kind, config.modelId, config.effortId, 0),
          targetMode: config.targetMode, accessMode: config.accessMode,
          selected: priorAgents.some((prior, index) => priorAvailable[index]?.selected &&
            JSON.stringify(prior) === JSON.stringify(config)) }));
        if (flags.changeGrant) flags.changeGrant(mode.available);
        mode.revision = fullRevision(serial++);
      }
      return { committed: true, threadId, turnId, agentConfigs };
    },
    async getGrantStatus({ conversationId }) {
      if (real) return real.bridge.getGrantStatus({ conversationId });
      const mode = task(conversationId);
      return { threadId: conversationId, turnId: mode.turnId, state: mode.agents?.length ? "active" : "none",
        agents: mode.agents || [], observedAt: new Date().toISOString() };
    },
    async chooseFolder({ kind }) {
      return { canceled: false, valid: true, kind, path: flags.folder };
    },
    async abortGrant(params) { if (real) return real.bridge.abortGrant(params); },
    async readAutopilotMode({ conversationId }) {
      if (flags.failReads) throw new Error("status unavailable");
      if (real) return real.bridge.readAutopilotMode({ conversationId });
      const mode = task(conversationId), available = structuredClone(mode.available);
      const choices = available.filter((row) => mode.includeUnstarted || row.liveSessionCount > 0);
      return { conversationId, enabled: mode.enabled, revision: mode.revision, includeUnstarted: mode.includeUnstarted,
        availableChoices: available, choices,
        allowAll: mode.enabled && choices.length > 0 && choices.every((item) => item.selected) };
    },
    async setAutopilotMode(args) {
      calls.push(structuredClone(args));
      if (real) return real.bridge.setAutopilotMode(args);
      const mode = task(args.conversationId);
      if (args.enabled && args.expectedRevision !== mode.revision)
        return { enabled: mode.enabled, revision: mode.revision, conflict: true };
      const keys = new Set(args.choices.map(choiceKey));
      mode.enabled = args.enabled; mode.includeUnstarted = args.includeUnstarted;
      for (const item of mode.available) item.selected = args.enabled && keys.has(choiceKey(item));
      mode.revision = fullRevision(serial++);
      return { enabled: mode.enabled, revision: mode.revision };
    },
  };
  const context = { document, __codexLinuxAcpTaskUiBridge: bridge, localStorage: draftKit.fakeStorage(),
    setTimeout, clearTimeout, queueMicrotask: (fn) => queueMicrotask(fn), crypto: webcrypto,
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } } };
  context.globalThis = context;
  const picker = vm.runInNewContext("(" + acpTurnPickerFactory.toString() + ")()", context);
  const settle = async () => { for (let i = 0; i < 4; i++) await settleFull(); };
  // taskId null is the new-chat composer, which has no thread yet.
  const open = async (taskId) => {
    const mount = new Element("div");
    const show = async (projectRoot) => {
      picker.Entry({ jsx: (_, props) => props, taskId, projectRoot, submitKey() {} }).ref(mount);
      await settle();
    };
    await show(real?.projectRoot || "/proj");
    const attr = (name) => findFullNode(mount, (node) => node.getAttribute?.(name) != null);
    const focus = (token) => findFullNode(mount, (node) => node.getAttribute?.("data-acp-focus") === token);
    const pick = async (token, value) => { const node = focus(token); node.value = value; node.fire("change"); await settle(); };
    const access = async (index, trusted) => {
      const card = () => {
        const cards = []; const walk = (node) => { for (const child of node.children || []) {
          if (child.getAttribute?.("data-acp-choice-card") != null) cards.push(child); walk(child); } };
        walk(mount); return cards[index];
      };
      const check = async (find) => {
        const input = find(); assert.ok(input && !input.disabled, "the access control is available");
        if (!input.checked) { input.checked = true; input.fire("change"); await settle(); }
      };
      await check(() => findFullNode(card(), (node) =>
        node.getAttribute?.("data-acp-trusted-host-choice") === (trusted ? "codex-trusted" : "read-only")));
      await check(() => findFullNode(findFullNode(card(), (node) =>
        node.getAttribute?.("data-acp-mode-workspace") === (trusted ? "trusted-full-host" : "sandboxed")),
        (node) => node.getAttribute?.("data-acp-writer-target-choice") === "read-only"));
    };
    const chat = { mount, settle, show, full: () => attr("data-acp-autopilot-full"),
      draftRoster: () => attr("data-acp-autopilot-draft-roster"),
      liveRoster: () => attr("data-acp-autopilot-roster"),
      async refreshAutopilot() { focus("autopilot-refresh-choices").fire("click"); await settle(); },
      async clearSelection() {
        const box = findFullNode(mount, (node) => node.tagName === "INPUT" && node.value === "codex-acp");
        box.checked = false; box.fire("change"); await settle();
      },
      action: () => attr("data-acp-autopilot-full")?.getAttribute("data-acp-autopilot-action") ?? null,
      has: (name) => attr(name) != null,
      feedback: () => attr("data-acp-autopilot-feedback").textContent,
      press: async () => { attr("data-acp-autopilot-full").fire("click"); await settle(); },
      async select(trusted = false, model = "gpt-standard") {
        const box = findFullNode(mount, (node) => node.tagName === "INPUT" && node.value === "codex-acp");
        box.checked = true; box.fire("change"); await settle();
        await pick("codex-acp:model", model); await pick("codex-acp:effort", "medium");
        await access(0, trusted);
      },
      async addChoice(model = "gpt-fast", trusted = false) {
        focus("codex-acp:add-choice").click(); await settle();
        await pick("codex-acp:choice:0:model", model); await pick("codex-acp:choice:0:effort", "high");
        await access(1, trusted);
      },
      async assignFolder(folder, writable = false) {
        flags.folder = folder;
        findFullNode(mount, (node) => node.getAttribute?.("data-acp-folder-choose") === "workspace" && !node.disabled).fire("click");
        await settle();
        if (writable) {
          const write = findFullNode(mount, (node) => node.getAttribute?.("data-acp-assigned-access") === "read-write");
          assert.ok(write && !write.disabled);
          write.checked = true; write.fire("change"); await settle();
        }
      },
      async changeFastMode() {
        const fast = attr("data-acp-fast-mode-toggle");
        assert.ok(fast && !fast.disabled);
        fast.checked = true; fast.fire("change"); await settle();
      },
      async send(turnId, submit) {
        await picker.wrap(submit || (async () => ({ threadId: taskId, turnId })), taskId)();
        await settle();
      } };
    return chat;
  };
  return { open, calls, prepared, commits, flags, document, picker, task };
}

test("Full Autopilot draft preview keeps the selected roster open across picker updates", async () => {
  for (const taskName of [null, "autopilot-preview-draft"]) {
    const fixture = draftAutopilotFixture();
    const chat = taskName == null ? await fixture.open(null) : await openFollowingPreviousGrant(fixture, taskName);
    const preview = (count, open) => assertAutopilotPreview(chat.mount, chat.full(), "Selected agents", count, open);
    await chat.select(true);
    preview(1, false).toggle.fire("click");
    await chat.settle();
    preview(1, true);
    await chat.addChoice();
    const { toggle } = preview(2, true);
    assert.match(chat.draftRoster().textContent, /trusted full host/);
    assert.match(chat.draftRoster().textContent, /ordinary access/);
    toggle.fire("click");
    await chat.settle();
    preview(2, false);
    assert.equal(fixture.calls.length, 0);
  }
});

function previousClaudeAutopilot(fixture, taskName, { full = true, live = 0 } = {}) {
  const mode = fixture.task(taskName);
  Object.assign(mode, { enabled: true, includeUnstarted: true, available: [
    { ...fullRow("claude", "opus", "medium", live), targetMode: "current-branch", accessMode: "trusted-full-host", selected: true },
    { ...fullRow("claude", "sonnet", "default", 0), targetMode: "isolated", accessMode: "trusted-full-host", selected: full }
  ] });
  return mode;
}

async function openFollowingPreviousGrant(fixture, taskName, live = 0) {
  previousClaudeAutopilot(fixture, taskName, { full: false, live });
  const chat = await fixture.open(taskName);
  await chat.press();
  assert.equal(chat.action(), "disable");
  fixture.calls.length = 0;
  return chat;
}

test("an armed Full Autopilot draft keeps a direct off control for the live partial grant", async () => {
  const f = draftAutopilotFixture(), taskName = "mixed-autopilot";
  const mode = previousClaudeAutopilot(f, taskName, { full: false, live: 1 });
  const chat = await f.open(taskName);
  await chat.select();
  await chat.press();
  assert.equal(chat.action(), "cancel-draft");
  const checkbox = (attr) => findFullNode(chat.mount, node => node.getAttribute?.(attr) != null);
  const draft = checkbox("data-acp-autopilot-draft-toggle");
  const live = checkbox("data-acp-autopilot-toggle");
  const pending = checkbox("data-acp-autopilot-draft-controls");
  assert.ok(draft?.checked && live?.checked);
  assert.notEqual(draft, live);
  assert.ok(pending.contains(draft));
  assert.ok(pending.contains(checkbox("data-acp-autopilot-select-all")));
  assert.ok(!pending.contains(live));
  assert.equal(live.disabled, false);

  draft.checked = false;
  draft.fire("change");
  await chat.settle();
  assert.equal(mode.enabled, true);
  assert.equal(f.calls.length, 0);
  assert.match(chat.feedback(), /current Autopilot selection stays on/);

  await chat.press();
  const liveOff = checkbox("data-acp-autopilot-toggle");
  assert.equal(chat.action(), "cancel-draft");
  liveOff.checked = false;
  liveOff.fire("change");
  await chat.settle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].enabled, false);
  assert.deepEqual(f.calls[0].choices, []);
  assert.equal(mode.enabled, false);
  assert.ok(!checkbox("data-acp-autopilot-draft-toggle"));
  await chat.send("after-live-revocation");
  assert.equal(f.calls.length, 1, "a later Send does not reauthorize Autopilot");
});

test("full Autopilot follows an equal-count Council switch immediately and through Refresh", async () => {
  const f = draftAutopilotFixture(), taskName = "council-switch";
  const chat = await openFollowingPreviousGrant(f, taskName);
  assert.equal(chat.action(), "disable");
  assert.match(chat.liveRoster().textContent, /claude.*opus/);
  const oldSelectAll = findFullNode(chat.mount, (node) => node.getAttribute?.("data-acp-autopilot-all") != null);

  await chat.select();
  await chat.addChoice();
  const preview = chat.draftRoster().textContent;
  assert.equal(chat.draftRoster().children.length, 2);
  assert.match(preview, /codex-acp/);
  assert.doesNotMatch(chat.liveRoster().textContent, /claude/);
  assert.match(chat.liveRoster().textContent, /0 live/);
  oldSelectAll.fire("change");
  await chat.refreshAutopilot();
  assert.equal(chat.draftRoster().textContent, preview);
  assert.doesNotMatch(chat.liveRoster().textContent, /claude/);
  assert.equal(f.calls.length, 0);

  await chat.send("first-codex-send");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].allowAll, false);
  assert.equal(f.calls[0].includeUnstarted, true);
  assert.deepEqual(f.calls[0].choices.map(choiceKey).sort(), f.prepared[0].agentConfigs.map(choiceKey).sort());
  assert.equal(chat.draftRoster(), null);
  assert.equal(chat.action(), "disable");
});

test("a refused Send or stale grant read cannot activate the changed full selection", async () => {
  const f = draftAutopilotFixture(), taskName = "council-stale-confirmation";
  const chat = await openFollowingPreviousGrant(f, taskName);
  await chat.select(true);
  assert.match(chat.draftRoster().textContent, /trusted full host/);
  f.flags.commit = false;
  await chat.send("refused-codex-send");
  assert.equal(f.calls.length, 0);
  assert.match(chat.draftRoster().textContent, /codex-acp/);

  f.flags.commit = true;
  f.flags.keepPriorGrant = true;
  await chat.send("stale-grant-read");
  assert.equal(f.calls.length, 0);
  assert.match(chat.feedback(), /current grant does not match/);
  await chat.refreshAutopilot();
  assert.match(chat.draftRoster().textContent, /codex-acp/);
  assert.equal(f.calls.length, 0);
});

test("changing the Council preserves actual live sessions and does not replace an explicit Autopilot subset", async () => {
  for (const full of [true, false]) {
    const f = draftAutopilotFixture(), taskName = "council-with-live-session";
    if (!full) previousClaudeAutopilot(f, taskName, { full: false, live: 1 });
    const chat = full ? await openFollowingPreviousGrant(f, taskName, 1) : await f.open(taskName);
    await chat.select();
    await chat.refreshAutopilot();
    assert.match(chat.draftRoster().textContent, /codex-acp/);
    assert.match(chat.liveRoster().textContent, /claude.*opus.*1 live session/);
    assert.equal(f.calls.length, 0);
    if (!full) {
      assert.match(chat.liveRoster().textContent, /1 of 2 selected/);
      await chat.send("explicit-subset-send");
      assert.equal(f.calls.length, 0);
    }
  }
});

test("explicitly enabling full Autopilot with a previous grant waits for the edited draft's Send", async () => {
  const f = draftAutopilotFixture(), taskName = "council-arm-with-grant";
  previousClaudeAutopilot(f, taskName, { full: false });
  const chat = await f.open(taskName);
  const oldEnable = chat.full();
  await chat.select();
  oldEnable.fire("click");
  assert.equal(f.calls.length, 0);
  assert.equal(chat.action(), "arm-draft");
  await chat.press();
  await chat.addChoice();
  await chat.refreshAutopilot();
  assert.equal(chat.action(), "cancel-draft");
  assert.equal(chat.draftRoster().children.length, 2);
  assert.equal(f.calls.length, 0);
  await chat.send("edited-draft-send");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].choices.map(choiceKey).sort(), f.prepared[0].agentConfigs.map(choiceKey).sort());
});

test("full Autopilot follows an access-only edit after a matching Send", async () => {
  const f = draftAutopilotFixture(), taskName = "council-access-edit";
  const chat = await f.open(taskName);
  await chat.select();
  await chat.press();
  await chat.send("initial-ordinary-send");
  assert.equal(chat.action(), "disable");
  assert.equal(f.calls.length, 1);

  await chat.clearSelection();
  await chat.select(true);
  await chat.refreshAutopilot();
  assert.equal(chat.draftRoster().children.length, 1);
  assert.match(chat.draftRoster().textContent, /trusted full host/);
  assert.equal(f.calls.length, 1);
  await chat.send("confirmed-trusted-send");
  assert.equal(f.calls.length, 2);
  assert.equal(f.task(taskName).available[0].accessMode, "trusted-full-host");
  assert.deepEqual(f.calls[1].choices.map(choiceKey), f.calls[0].choices.map(choiceKey));
  assert.equal(chat.draftRoster(), null);
});

test("turning full Autopilot off during the replacement Send cannot re-enable it", async () => {
  const f = draftAutopilotFixture(), taskName = "council-off-during-send";
  const chat = await openFollowingPreviousGrant(f, taskName);
  await chat.select();
  f.flags.duringCommit = () => chat.press();
  await chat.send("replacement-send-with-autopilot-off");
  assert.deepEqual(f.calls.map((call) => call.enabled), [false]);
  assert.notEqual(chat.action(), "disable");
});

test("clearing the Council draft cannot bring the previous full Autopilot grant back into the pending list", async () => {
  const f = draftAutopilotFixture(), taskName = "council-cleared";
  const chat = await openFollowingPreviousGrant(f, taskName);
  await chat.select();
  await chat.clearSelection();
  await chat.refreshAutopilot();
  assert.match(chat.mount.textContent, /current draft has no ready agents/);
  assert.doesNotMatch(chat.liveRoster().textContent, /claude/);
  assert.equal(f.calls.length, 0);
});
const createdBy = (threadId, turnId = "turn-1") => async () => ({ threadId, turnId,
  creation: { status: "created", conversationId: threadId, firstTurn: { status: "accepted", turnId } } });

test("Enable full autopilot before the first Send follows draft edits and activates exactly the approved agents", async () => {
  const f = draftAutopilotFixture(), chat = await f.open("draft-autopilot");
  await chat.select();
  assert.equal(chat.action(), "arm-draft");
  await chat.press();
  assertAutopilotControlsChecked(chat.mount);
  assert.equal(chat.action(), "cancel-draft");
  assert.equal(chat.feedback(), "", "the status line is not repeated as feedback");
  assert.equal(chat.mount.textContent.split("nothing is enabled yet").length, 2);
  assert.match(chat.mount.textContent, /Pending for 1 agent in the current draft/);
  await chat.addChoice();
  assert.match(chat.mount.textContent, /Pending for 2 agents in the current draft/);
  assert.equal(f.calls.length, 0, "nothing is enabled before Send");
  await chat.send("turn-1");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].enabled, true);
  assert.equal(f.calls[0].allowAll, false);
  assert.equal(f.calls[0].includeUnstarted, true);
  assert.deepEqual(f.calls[0].choices.map(choiceKey).sort(), f.prepared[0].agentConfigs.map(choiceKey).sort());
  assert.equal(f.calls[0].choices.length, 2);
  assert.match(chat.feedback(), /Full autopilot enabled for 2 agents\./);
  assert.equal(chat.action(), "disable");
  await chat.send("turn-2");
  assert.equal(f.calls.length, 1, "one request activates once");
});

test("canceling pending full autopilot, before or during Send, enables nothing", async () => {
  for (const during of [false, true]) {
    const f = draftAutopilotFixture(), chat = await f.open("cancel-autopilot");
    await chat.select(); await chat.press();
    if (!during) {
      await chat.press();
      assert.match(chat.feedback(), /canceled\. Nothing was enabled/);
      assert.equal(chat.action(), "arm-draft");
    }
    await chat.send("turn-1", async () => {
      if (during) await chat.press();
      return { threadId: "cancel-autopilot", turnId: "turn-1" };
    });
    assert.equal(f.calls.length, 0);
  }
});

test("a failed or refused Send keeps full autopilot pending until a Send succeeds", async () => {
  const f = draftAutopilotFixture(), chat = await f.open("retry-autopilot");
  await chat.select(); await chat.press();
  await assert.rejects(chat.send("turn-1", async () => { throw new Error("submit failed"); }), /submit failed/);
  await chat.settle();
  assert.equal(chat.action(), "cancel-draft");
  f.flags.commit = false;
  await chat.send("turn-2");
  assert.equal(chat.action(), "cancel-draft");
  assert.equal(f.calls.length, 0);
  f.flags.commit = true;
  await chat.send("turn-3");
  assert.equal(f.calls.length, 1);
});

test("a grant that differs from the approved agents, or cannot be read, is never enabled", async () => {
  const changes = [
    (rows) => { rows.push(fullRow("codex-acp", "gpt-fast", "high", 0)); },
    (rows) => { rows[0].accessMode = "trusted-full-host"; },
    (rows) => { rows[0].targetMode = "current-branch"; },
    (rows) => { rows.length = 0; },
    null,
  ];
  for (const change of changes) {
    const f = draftAutopilotFixture(), chat = await f.open("mismatch-autopilot");
    await chat.select(); await chat.press();
    f.flags.changeGrant = change; f.flags.failReads = change === null;
    await chat.send("turn-1");
    assert.equal(f.calls.length, 0);
    assert.match(chat.feedback(), /Full autopilot was not enabled/);
    assert.notEqual(chat.action(), "cancel-draft");
  }
});

test("turning ACP off discards pending full autopilot", async () => {
  const f = draftAutopilotFixture(), chat = await f.open("off-autopilot");
  await chat.select(); await chat.press();
  for (const enabled of [false, true]) {
    f.flags.enabled = enabled;
    f.document.dispatchEvent({ type: "codex-acp-inventory-change", detail: { conversationId: "off-autopilot" } });
    await chat.settle();
  }
  assert.notEqual(chat.action(), "cancel-draft");
  await chat.send("turn-1");
  assert.equal(f.calls.length, 0);
});

test("pending full autopilot stays in the chat where it was requested", async () => {
  const f = draftAutopilotFixture(), first = await f.open("chat-one"), second = await f.open("chat-two");
  await first.select(); await second.select(); await first.press();
  assert.equal(second.action(), "arm-draft");
  await second.send("turn-1");
  assert.equal(f.calls.length, 0);
  assert.equal(first.action(), "cancel-draft");
  await first.send("turn-1");
  assert.deepEqual(f.calls.map((call) => call.conversationId), ["chat-one"]);
});

test("trusted full host is matched per model and effort before full autopilot turns on", async () => {
  for (const swap of [false, true]) {
    const f = draftAutopilotFixture(), chat = await f.open("trusted-autopilot");
    await chat.select(true); await chat.addChoice("gpt-standard", false); await chat.press();
    assert.match(chat.mount.textContent, /Pending for 2 agents.*1 trusted full host/);
    // Same model, same two modes, but exchanged between the two efforts.
    if (swap) f.flags.changeGrant = (rows) => {
      const mode = rows[0].accessMode; rows[0].accessMode = rows[1].accessMode; rows[1].accessMode = mode;
    };
    await chat.send("turn-1");
    const sent = Object.fromEntries(f.prepared[0].agentConfigs.map((item) => [item.effortId, item.accessMode === "trusted-full-host"]));
    assert.deepEqual(sent, { medium: true, high: false });
    assert.equal(f.calls.length, swap ? 0 : 1);
    if (swap) assert.match(chat.feedback(), /does not match the agents approved/);
    else assert.deepEqual(f.calls[0].choices.map((item) => item.effortId).sort(), ["high", "medium"]);
  }
});

test("a new chat offers only the draft request and activates it in the chat its Send created", async () => {
  for (const trusted of [false, true]) {
    const f = draftAutopilotFixture(), home = await f.open(null);
    assert.equal(home.has("data-acp-autopilot"), false, "nothing to request without agents");
    await home.select(trusted);
    assert.equal(home.action(), "arm-draft");
    for (const name of ["data-acp-autopilot-toggle", "data-acp-autopilot-roster", "data-acp-autopilot-launch"])
      assert.equal(home.has(name), false);
    await home.press();
    assertAutopilotControlsChecked(home.mount);
    assert.equal(f.calls.length, 0);
    assert.equal(home.action(), "cancel-draft");
    assert.equal(home.mount.textContent.split("nothing is enabled yet").length, 2);
    await home.send("turn-1", createdBy("created-chat"));
    assert.deepEqual(f.calls.map((call) => [call.conversationId, call.enabled, call.choices.length]), [["created-chat", true, 1]]);
    assert.notEqual(home.action(), "cancel-draft", "the next new chat inherits nothing");
    const created = await f.open("created-chat");
    assert.equal(created.action(), "disable");
  }
});

test("new-chat full autopilot is canceled before or during its Send", async () => {
  for (const during of [false, true]) {
    const f = draftAutopilotFixture(), home = await f.open(null);
    await home.select(); await home.press();
    if (!during) await home.press();
    await home.send("turn-1", async () => { if (during) await home.press(); return createdBy("canceled-chat")(); });
    assert.equal(f.calls.length, 0);
    assert.notEqual((await f.open("canceled-chat")).action(), "cancel-draft");
  }
});

test("new-chat full autopilot follows its own Send, not another chat, draft or project", async () => {
  const opened = draftAutopilotFixture(), first = await opened.open(null);
  await first.select(); await first.press();
  const other = await opened.open("existing-chat");
  assert.notEqual(other.action(), "cancel-draft", "opening a chat is not a Send");
  if (other.action() === "arm-draft") await other.send("turn-1");
  assert.equal(opened.calls.length, 0);

  const moved = draftAutopilotFixture(), project = await moved.open(null);
  await project.select(); await project.press();
  await project.show("/other");
  assert.notEqual(project.action(), "cancel-draft", "another project drops the request");

  const raced = draftAutopilotFixture(), home = await raced.open(null);
  await home.select(); await home.press();
  await home.send("turn-1", async () => { raced.picker.beginNewChatDraft(); return createdBy("raced-chat")(); });
  assert.deepEqual(raced.calls.map((call) => call.conversationId), ["raced-chat"]);
  assert.notEqual(home.action(), "cancel-draft", "a new draft starts without the request");
});

test("a failed first Send keeps the new-chat request, but an unconfirmed or refused one never leaks it", async () => {
  const failed = draftAutopilotFixture(), home = await failed.open(null);
  await home.select(); await home.press();
  await assert.rejects(home.send("turn-1", async () => { throw new Error("submit failed"); }), /submit failed/);
  await home.settle();
  assert.equal(home.action(), "cancel-draft");
  await home.send("turn-2", createdBy("retried-chat", "turn-2"));
  assert.deepEqual(failed.calls.map((call) => call.conversationId), ["retried-chat"]);

  const unconfirmed = draftAutopilotFixture(), second = await unconfirmed.open(null);
  await second.select(); await second.press();
  await second.send("turn-1", async () => ({ threadId: "unconfirmed-chat", turnId: "turn-1" }));
  assert.equal(unconfirmed.calls.length, 0);
  assert.notEqual(second.action(), "cancel-draft");
  const target = await unconfirmed.open("unconfirmed-chat");
  assert.match(target.feedback(), /could not confirm that this chat was created/);

  const refused = draftAutopilotFixture(), third = await refused.open(null);
  await third.select(); await third.press();
  refused.flags.commit = false;
  await third.send("turn-1", createdBy("refused-chat"));
  assert.equal(refused.calls.length, 0);
  assert.notEqual(third.action(), "cancel-draft");
  // The created chat received the submitted draft, so its own retry may still use the request.
  const retry = await refused.open("refused-chat");
  assert.equal(retry.action(), "cancel-draft");
  refused.flags.commit = true;
  await retry.send("turn-2");
  assert.deepEqual(refused.calls.map((call) => call.conversationId), ["refused-chat"]);
});

test("canceling in the created chat while its grant commits enables nothing", async () => {
  const f = draftAutopilotFixture(), home = await f.open(null);
  await home.select(); await home.press();
  let created = null;
  f.flags.duringCommit = async (threadId) => {
    created = await f.open(threadId);
    assert.equal(created.action(), "cancel-draft", "the created chat holds the request");
    await created.press();
  };
  await home.send("turn-1", createdBy("commit-chat"));
  assert.ok(created, "the grant commit ran");
  assert.equal(f.calls.length, 0);
  assert.notEqual(created.action(), "cancel-draft");
  assert.notEqual(home.action(), "cancel-draft");
});


async function hostBackedAutopilot(t) {
  const { createChildTaskStore } = await import("../child-task-store-v2.mjs");
  const { createAcpChildTaskHost } = await import("../host-child-task-service.mjs");
  const { tmpdir } = require("node:os");
  const tmp = await fs.promises.mkdtemp(path.join(tmpdir(), "autopilot-picker-"));
  const projectRoot = path.join(tmp, "project");
  const folders = ["first", "second"].map((name) => path.join(tmp, name));
  for (const dir of [projectRoot, ...folders, path.join(tmp, "state")]) await fs.promises.mkdir(dir);
  const host = createAcpChildTaskHost({ rootDir: path.join(tmp, "state"), storeFactory: createChildTaskStore,
    readAcpControlState: () => ({ enabled: true, generation: 1 }) });
  t.after(async () => {
    await host.shutdown();
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });
  const agent = draftKit.makeAgent();
  host.registerAgentAdapter({
    kind: agent.kind, label: agent.label, readOnlyRole: { roleId: "readonly" },
    assignedFolderWriterRole: { roleId: "writer" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: agent.runtimeRevision,
      modelOptions: agent.modelOptions, modelDiscovery: agent.modelDiscovery }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: projectRoot }),
    createSession: async () => { assert.fail("Autopilot selection must not start a session"); },
    sendMessage: async () => { assert.fail("Autopilot selection must not send a message"); },
    cancel: async () => { assert.fail("Autopilot selection must not cancel a session"); },
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const unwrap = (result) => result.ok ? result.json : { error: result.error };
  const inventory = unwrap(await host.eligibleAgents({ projectRoot }));
  const ready = inventory.agents.find((item) => item.kind === agent.kind);
  assert.ok(ready?.eligible, "the fixture adapter is grant-eligible");
  const { rendererBridgeSource } = require("../host-renderer-bridge.js");
  const { ROUTES } = require("../host-main-bridge.js");
  const requestHandlers = new Map(["prepareGrant", "grantCommit", "abortGrant",
    "list", "readAutopilotMode", "setAutopilotMode"].map((action) => [ROUTES[action], host[action]]));
  const sandbox = {
    console: { warn() {}, error() {}, log() {} },
    document: { addEventListener() {}, dispatchEvent() {} },
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => ({ unref() {} }), clearInterval() {},
    Event: class { constructor(type) { this.type = type; } },
    fixtureRequire: () => ({ createHostRequest: async (route, { params }) => {
      const handle = requestHandlers.get(route);
      return handle ? structuredClone(await handle(params)) : { ok: false, error: "unexpected fixture request" };
    } }),
  };
  sandbox.fixtureRequire.e = () => Promise.resolve();
  vm.runInNewContext(rendererBridgeSource({ requestAsset: "request-fixture.js",
    requestExportName: "createHostRequest", requestModuleId: "request-fixture-module",
    requestChunkId: 0, requireName: "fixtureRequire", initialEnabledForTests: true }), sandbox);
  const fixture = draftAutopilotFixture({ bridge: sandbox.__codexLinuxAcpTaskUiBridge, projectRoot, agent: ready });
  return { ...fixture, folders, host, mode: (id) => unwrap(host.readAutopilotMode({ conversationId: id })) };
}

test("host grants preserve an explicit Autopilot subset through shrink, refresh and expansion", async (t) => {
  const f = await hostBackedAutopilot(t), id = "subset";
  const chat = await f.open(id);
  await chat.select();
  await chat.addChoice();
  await chat.press();
  await chat.send("initial");
  assert.equal(f.mode(id).choices.filter((row) => row.selected).length, 2);
  const optOut = findFullNode(chat.liveRoster(), (node) =>
    node.getAttribute?.("data-acp-autopilot-choice")?.includes("gpt-fast"));
  assert.ok(optOut?.checked);
  optOut.checked = false; optOut.fire("change"); await chat.settle();
  assert.equal(f.mode(id).choices.filter((row) => row.selected).length, 1);
  const calls = f.calls.length;

  await chat.clearSelection();
  await chat.select();
  await chat.send("shrink");
  await chat.refreshAutopilot();
  assert.equal(f.mode(id).allowAll, true, "host reports complete coverage of the smaller grant");

  await chat.addChoice();
  await chat.send("expand");
  assert.equal(f.calls.length, calls, "an explicit opt-out prevents automatic enrollment");
  assert.deepEqual(f.mode(id).choices.map((row) => row.selected).sort(), [false, true]);
});

test("host grants follow an exact assigned folder move and Fast mode change after Send", async (t) => {
  const f = await hostBackedAutopilot(t), id = "workspace";
  const chat = await f.open(id);
  await chat.select(false, "gpt-fast");
  await chat.assignFolder(f.folders[0]);
  await chat.press();
  await chat.send("initial");
  assert.equal(f.commits[0], true, "the host committed the assigned folder grant");
  assert.equal(f.mode(id).choices.filter((row) => row.selected).length, 1);

  await chat.assignFolder(f.folders[1]);
  assert.ok(chat.draftRoster().textContent.includes(f.folders[1]));
  assert.match(chat.draftRoster().textContent, /read-only/);
  assert.equal(f.calls.length, 1);
  await chat.send("folder-move");
  assert.equal(f.calls.length, 2, "the host invalidated and then renewed the folder approval");
  assert.equal(f.mode(id).choices[0].selected, true);

  await chat.changeFastMode();
  assert.match(chat.draftRoster().textContent, /Fast mode/);
  assert.equal(f.calls.length, 2);
  await chat.send("fast-mode");
  assert.equal(f.calls.length, 3, "the host invalidated and then renewed the Fast mode approval");
  assert.equal(f.mode(id).choices[0].selected, true);
});

test("host grants keep a writable folder preview and successful unchanged Send consistent", async (t) => {
  const f = await hostBackedAutopilot(t), id = "writable";
  const chat = await f.open(id);
  await chat.select();
  await chat.assignFolder(f.folders[0], true);
  await chat.press();
  assert.ok(chat.draftRoster().textContent.includes(f.folders[0]));
  assert.match(chat.draftRoster().textContent, /read-write/);
  assert.doesNotMatch(chat.draftRoster().textContent, /read-only/);
  assert.equal(f.calls.length, 0);
  await chat.send("initial");
  assert.equal(f.commits[0], true, "the host committed the assigned folder grant");
  assert.equal(f.prepared[0].agentConfigs[0].targetMode, "current-branch");
  assert.equal(f.prepared[0].agentConfigs[0].workspace.access, "read-write");
  assert.equal(f.mode(id).choices[0].selected, true);
  assert.equal(chat.draftRoster(), null);
  await chat.send("unchanged");
  assert.equal(f.calls.length, 1, "unchanged grant approvals stay in place");
  assert.equal(f.mode(id).choices[0].selected, true);
});

test("host grants with the same visible agents cannot replace the Send being confirmed", async (t) => {
  for (const reuseTurn of [false, true]) {
    const f = await hostBackedAutopilot(t), id = "superseded";
    const chat = await f.open(id);
    await chat.select();
    await chat.assignFolder(f.folders[0]);
    await chat.press();
    f.flags.afterCommit = async (threadId, turnId) => {
      const selection = structuredClone(f.prepared.at(-1));
      if (reuseTurn) selection.agentConfigs[0].workspace.path = f.folders[1];
      const prepared = await f.host.prepareGrant(selection);
      assert.equal(prepared.ok, true);
      const committed = await f.host.grantCommit({ ...selection, threadId,
        turnId: reuseTurn ? turnId : "replacement", intentId: prepared.json.intentId });
      assert.equal(committed.ok, true);
    };
    await chat.send("original");
    assert.equal(f.calls.length, 0);
    assert.equal(f.mode(id).availableChoices.length, 1);
    assert.equal(f.mode(id).availableChoices[0].selected, false);
    assert.match(chat.feedback(), /current grant does not match/);
  }
});

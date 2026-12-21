"use strict";

// The view factory must render host-supplied rows as text nodes with bounded
// output. This test uses a minimal DOM stub (no browser) to prove the source
// contract Main renders against.

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { taskListViewFactory, buildTaskListViewModule, TASK_VIEW_STATUSES, normalizeTaskListSnapshot,
  createLiveTaskListController } = require("./task-view.js");

function findByTestId(root, selector) {
  const match = /^\[data-testid="([^"]+)"\]$/.exec(selector);
  if (!match) return null;
  const visit = node => {
    if (node.attributes?.["data-testid"] === match[1]) return node;
    for (const child of node.children ?? []) { const found = visit(child); if (found) return found; }
    return null;
  };
  return visit(root);
}

function makeDocument() {
  const created = [];
  function node(tag) {
    const element = { tagName: String(tag).toUpperCase(), children: [], style: {}, attributes: {},
      setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; },
      appendChild(child) { this.children.push(child); return child; },
      replaceChildren(...children) { this.children = children; },
      get firstChild() { return this.children[0] ?? null; },
      listeners: {},
      addEventListener(name, listener) { this.listeners[name] = listener; },
      querySelector(selector) { return findByTestId(this, selector); } };
    created.push(element);
    return element;
  }
  return {
    created,
    createElement: tag => node(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
  };
}

function collectText(element, sink = []) {
  for (const child of element.children ?? []) {
    if (child.nodeType === 3) sink.push(child.textContent);
    else collectText(child, sink);
  }
  return sink;
}

function findAll(root, predicate) {
  return [
    ...(predicate(root) ? [root] : []),
    ...(root.children ?? []).flatMap(child => findAll(child, predicate)),
  ];
}

test("shared task renderer sorts recorded dates and keeps missing dates last", () => {
  const dates = ["2026-01-01T12:00:00.000Z", "2026-01-02T12:00:00.000Z", "2026-01-03T12:00:00.000Z"];
  const snapshot = normalizeTaskListSnapshot({ items: [
    { id: "old", text: "Legacy", status: "pending", updatedAt: "invalid" },
    { id: "a", text: "First", status: "completed", createdAt: dates[0], updatedAt: dates[2], completedAt: dates[1] },
    { id: "b", text: "Second", status: "completed", createdAt: dates[1], updatedAt: dates[1], completedAt: dates[2] },
    { id: "c", text: "Third", status: "in_progress", createdAt: dates[2], updatedAt: dates[1] },
  ] });
  assert.equal(snapshot.items[0].updatedAt, undefined);
  assert.deepEqual(Object.fromEntries(["createdAt", "updatedAt", "completedAt"].map(field =>
    [field, snapshot.items[1][field]])), { createdAt: dates[0], updatedAt: dates[2], completedAt: dates[1] });
  const document = makeDocument();
  const mount = document.createElement("div");
  const render = vm.runInNewContext(`(${taskListViewFactory.toString()})()`, { document });
  const view = { ...snapshot, placement: "workbench" };
  render(mount, view);
  const get = id => findByTestId(mount, '[data-testid="' + id + '"]');
  const grouped = get("live-task-group-by-status");
  assert.equal(grouped.checked, true);
  assert.deepEqual(get("live-task-list-groups").children.map(node => node.attributes["data-status"]),
    ["in_progress", "pending", "completed"]);
  assert.equal(get("live-task-group-completed").open, false);
  get("live-task-count-completed").listeners.click();
  assert.equal(get("live-task-group-completed").open, true);

  grouped.checked = false;
  grouped.listeners.change();
  assert.equal(get("live-task-group-completed"), null);
  const rows = () => findAll(mount, node => node.attributes?.["data-testid"] === "live-task-row");
  const labels = () => rows().map(row => collectText(row.children[0]).join(""));
  assert.deepEqual(labels(), ["First", "Second"]);
  get("live-task-count-completed").listeners.click();
  assert.deepEqual(labels(), ["Third", "Legacy", "First", "Second"]);
  const sort = get("live-task-sort");
  for (const [value, expected] of [
    ["updatedAt", ["First", "Second", "Third", "Legacy"]],
    ["createdAt", ["Third", "Second", "First", "Legacy"]],
    ["completedAt", ["Second", "First", "Legacy", "Third"]],
  ]) {
    sort.value = value;
    sort.listeners.change();
    assert.deepEqual(labels(), expected);
  }
  get("live-task-count-completed").listeners.click();
  assert.equal(get("live-task-count-completed").attributes["aria-pressed"], "true");
  assert.deepEqual(labels(), ["Second", "First"]);
  get("live-task-count-completed").listeners.click();
  assert.deepEqual(labels(), ["Second", "First", "Legacy", "Third"]);
  const firstRow = rows()[1];
  const [detail] = findAll(firstRow, node => node.attributes?.class === "ctl-row-detail");
  assert.equal(detail.hidden, true);
  const [toggle] = findAll(firstRow, node => node.attributes?.class === "ctl-detail-toggle");
  toggle.listeners.click();
  assert.equal(detail.hidden, false);
  const firstRowDates = findAll(detail, node => node.tagName === "TIME");
  assert.deepEqual(firstRowDates.map(time => time.attributes.datetime), [dates[0], dates[2], dates[1]]);
  assert.match(collectText(detail).join(" "), /Created .*Updated .*Completed /);
  assert.ok(firstRowDates.every(time => collectText(time).join("").length > 0));
  assert.equal(findAll(rows()[2], node => node.tagName === "TIME").length, 0);
  render(mount, { ...view, revision: 1 });
  assert.equal(get("live-task-sort").value, "completedAt");
  assert.equal(get("live-task-group-by-status").checked, false);
});

test("shared task renderer combines status, role and agent grouping with unassigned buckets", () => {
  const { items } = normalizeTaskListSnapshot({ items: [
    { id: "a", text: "Assigned", status: "in_progress", acpRole: "code-reviewer", acpAgent: "minimax" },
    { id: "b", text: "Agent missing", status: "in_progress", acpRole: "code-reviewer" },
    { id: "c", text: "Role missing", status: "pending", owner: "Reported owner", acpAgent: "opencode" },
  ] });
  assert.equal(items[0].acpRole, "code-reviewer");
  assert.equal(items[0].acpAgent, "minimax");
  const document = makeDocument();
  const mount = document.createElement("div");
  const render = taskListViewFactory({ document });
  render(mount, { items, placement: "floating" });
  const get = id => findByTestId(mount, '[data-testid="' + id + '"]');
  for (const key of ["acpRole", "acpAgent"]) {
    const input = get("live-task-group-by-" + key);
    input.checked = true;
    input.listeners.change();
  }
  const headings = (root, key) => findAll(root, node => node.attributes?.["data-testid"] === "live-task-category-" + key)
    .map(node => {
      assert.equal(node.tagName.toLowerCase(), "summary");
      const label = node.children.filter(child => child.attributes?.class?.startsWith("ctl-task-category-"))
        .flatMap(child => collectText(child)).join("");
      return [label, collectText(node.children.at(-1)).join("")];
    });
  const active = get("live-task-group-in_progress");
  assert.deepEqual(headings(active, "acpRole"), [["Role / Code reviewer", "2"]]);
  assert.deepEqual(headings(active, "acpAgent"), [["Agent / MiniMax", "1"], ["Agent / Unassigned", "1"]]);
  const pending = get("live-task-group-pending");
  assert.deepEqual(headings(pending, "acpRole"), [["Role / Unassigned", "1"]]);
  assert.deepEqual(headings(pending, "acpAgent"), [["Agent / OpenCode", "1"]]);
});

test("task view preserves and displays reported ownership, handoffs and commit", () => {
  const payload = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null,
    items: [{ id: "b".repeat(32), text: "Finish review", status: "completed", owner: "Main",
      workLocation: "committed", commit: "c".repeat(40), completionOrigin: "after-handoff",
      handoffs: [
        { from: "Haiku", to: "Main", kind: "takeover" },
        { from: "Plan", to: "Haiku", kind: "reassigned" },
      ] }] };
  const snapshot = normalizeTaskListSnapshot(payload);
  assert.equal(snapshot.items[0].handoffs[0].kind, "takeover");
  const document = makeDocument(), mount = document.createElement("div");
  const uiState = { threadId: "t-meta", groups: { completed: true } };
  taskListViewFactory({ document })(mount, { ...snapshot, threadId: "t-meta", uiState });
  const text = collectText(mount).join("");
  assert.ok(text.includes("Owner"));
  assert.ok(text.includes("Main"));
  assert.ok(text.includes("Committed to main"));
  assert.ok(text.includes("c".repeat(12)));
  assert.ok(text.includes("reported"));
  assert.ok(text.includes("Completed after handoff (reported)"));
  assert.ok(text.includes("Haiku → Main"));
  assert.ok(text.includes("takeover"));
  assert.ok(text.includes("c".repeat(40)));
  // Details disclosure starts collapsed and persists across re-renders for the same chat.
  const detailToggle = findByTestId(mount, `[data-testid="live-task-detail-toggle-${"b".repeat(32)}"]`);
  const detailPanel = findByTestId(mount, `[data-testid="live-task-row-detail-${"b".repeat(32)}"]`);
  assert.ok(detailToggle && detailPanel);
  assert.equal(detailToggle.attributes["aria-expanded"], "false");
  assert.equal(detailPanel.attributes.hidden, "");
  detailToggle.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(detailToggle.attributes["aria-expanded"], "true");
  assert.equal(uiState.detailsOpen["b".repeat(32)], true);
  assert.equal(detailPanel.attributes.hidden, undefined);
  taskListViewFactory({ document })(mount, { ...snapshot, revision: 2, threadId: "t-meta", uiState });
  const nextToggle = findByTestId(mount, `[data-testid="live-task-detail-toggle-${"b".repeat(32)}"]`);
  assert.equal(nextToggle.attributes["aria-expanded"], "true");
  assert.equal(normalizeTaskListSnapshot({ ...payload, items: [{ ...payload.items[0], commit: "not-a-hash" }] }), null);
});

test("expanded task details contain color-coded metadata and a safe session link indicator", () => {
  const childId = `ct_${"a".repeat(32)}`;
  const snapshot = normalizeTaskListSnapshot({ items: [
    { id: "task", text: "Keep the verification evidence", status: "completed",
      owner: "Main", workLocation: "isolated-worktree", acpChildId: childId,
      acpRole: "workhorse", acpAgent: "codex-acp",
      createdAt: "2026-11-26T03:30:00.000Z", updatedAt: "2026-11-27T06:00:00.000Z",
      completedAt: "2026-11-27T05:30:00.000Z" },
  ] });
  assert.equal(snapshot.items[0].hasLinkedSession, true);
  assert.equal(snapshot.items[0].acpChildId, undefined);
  const document = makeDocument();
  const mount = document.createElement("div");
  taskListViewFactory({ document })(mount, snapshot);
  findByTestId(mount, '[data-testid="live-task-detail-toggle-task"]').listeners.click();
  const details = findAll(mount, node => node.tagName === "DD");
  assert.deepEqual(details.map(node => node.attributes["data-field"]),
    ["status", "owner", "work", "role", "agent", "session", "createdAt", "updatedAt", "completedAt"]);
  assert.match(collectText(mount).join(" "), /Workhorse.*Codex CLI.*Linked to this task/);
  assert.ok(!collectText(mount).join(" ").includes(childId));
});

test("linked task reasoning ignores superseded reads when a chat is revisited", async t => {
  const childId = `ct_${"a".repeat(32)}`;
  const threadA = "effort-chat-a";
  const threadB = "effort-chat-b";
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const requests = [];
  const controller = createLiveTaskListController({
    threadId: threadA,
    fetchPage: async () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true,
      items: [{ id: "row", text: "Linked task", status: "pending", acpAgent: "claude", acpChildId: childId }] }),
    listAcpSessions: threadId => new Promise(resolve => requests.push({ threadId, resolve })),
  });
  t.after(() => controller.dispose());
  const finish = (index, currentEffortId) => requests[index].resolve({
    children: [{ childId, agentKind: "claude-code", modelId: "sonnet", currentEffortId }],
  });
  const runtime = () => controller.getState().items[0].acpRuntime;

  await controller.refresh();
  controller.setThreadId(threadB);
  await settle();
  controller.setThreadId(threadA);
  await settle();
  assert.deepEqual(requests.map(request => request.threadId), [threadA, threadB, threadA]);
  await controller.refresh();

  finish(0, "low");
  await settle();
  assert.equal(runtime(), undefined, "the first visit cannot populate the revisited chat");
  assert.equal(requests.length, 3, "the earlier completion cannot release the current lookup");
  finish(2, "medium");
  await settle();
  assert.equal(runtime(), "Sonnet / Medium");
  assert.equal(requests.length, 4, "a queued refresh belongs to the current visit");
  finish(3, "high");
  finish(1, "low");
  await settle();
  assert.equal(runtime(), "Sonnet / High");
});

test("linked task reasoning refreshes only while visible and linked", async t => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const listeners = new Map();
  const document = {
    hidden: false,
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type, listener) => { if (listeners.get(type) === listener) listeners.delete(type); },
  };
  Object.defineProperty(globalThis, "document", { configurable: true, value: document });
  t.after(() => previousDocument ? Object.defineProperty(globalThis, "document", previousDocument) : delete globalThis.document);

  const childId = `ct_${"b".repeat(32)}`;
  const row = { id: "row", text: "Linked task", status: "pending", acpAgent: "claude" };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const timers = new Map();
  let linked = true, reads = 0, currentEffortId = "low";
  const controller = createLiveTaskListController({
    threadId: "visible-effort-chat",
    fetchPage: async () => ({ generation: "b".repeat(32), revision: 1, nextOffset: null, complete: true,
      items: [linked ? { ...row, acpChildId: childId } : row] }),
    listAcpSessions: async () => {
      reads++;
      return { children: [{ childId, agentKind: "claude-code", modelId: "sonnet", currentEffortId }] };
    },
    setTimeout: (fn, delay) => { const id = Symbol(); timers.set(id, { fn, delay }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  t.after(() => controller.dispose());
  controller.start();
  await settle();
  assert.equal(reads, 1);
  const [[id, { fn, delay }]] = timers;
  assert.equal(delay, 15_000);
  currentEffortId = "high";
  timers.delete(id);
  await fn();
  assert.equal(reads, 2);
  assert.equal(controller.getState().items[0].acpRuntime, "Sonnet / High");

  document.hidden = true;
  listeners.get("visibilitychange")();
  assert.equal(timers.size, 0);
  await controller.refresh();
  assert.equal(reads, 2);
  document.hidden = false;
  listeners.get("visibilitychange")();
  await settle();
  assert.equal(reads, 3);
  assert.equal(timers.size, 1);

  linked = false;
  await controller.refresh();
  assert.equal(reads, 3);
  assert.equal(timers.size, 0);

  linked = true;
  await controller.refresh();
  assert.equal(timers.size, 1);
  controller.stop();
  assert.equal(listeners.size, 0);
  assert.equal(timers.size, 0);
  controller.resume();
  await settle();
  assert.equal(timers.size, 1);
  controller.dispose();
  assert.equal(listeners.size, 0);
  assert.equal(timers.size, 0);
});

test("linked task rows add the session's model and effort to the ACP agent line from one saved read", async () => {
  const link = letter => `ct_${letter.repeat(32)}`;
  const row = (id, acpAgent, letter) => ({ id, text: `Row ${id}`, status: "pending", acpAgent,
    ...(letter ? { acpChildId: link(letter) } : {}) });
  const rows = [row("confirmed", "claude", "a"), row("saved", "grok-build", "b"), row("older", "pi", "c"),
    row("reassigned", "muse", "d"), row("noeffort", "mcode", "e"), row("unlinked", "claude-code")];
  const sessions = [
    { childId: link("a"), agentKind: "claude-code", modelId: "opus", effortId: "low",
      observedModelId: "sonnet", observedEffortId: "high", currentEffortId: "medium" },
    { childId: link("b"), agentKind: "grok-build", modelId: "grok-4.7", effortId: "xhigh" },
    { childId: link("c"), agentKind: "pi" },
    { childId: link("d"), agentKind: "claude-code", modelId: "opus", effortId: "max" },
    { childId: link("e"), agentKind: "mcode", modelId: "MiniMax-M3", effortId: "" },
  ];
  const expected = {
    confirmed: "Claude · Sonnet / Medium", saved: "Grok Build · grok-4.7 / XHigh (saved)", older: "Pi",
    reassigned: "Muse", noeffort: "MiniMax Code · MiniMax-M3", unlinked: "Claude Code",
  };
  const agentLines = state => {
    const document = makeDocument();
    const mount = document.createElement("div");
    const render = taskListViewFactory({ document });
    const lines = {};
    for (const item of state.items) {
      render(mount, { ...state, items: [item] });
      findByTestId(mount, `[data-testid="live-task-detail-toggle-${item.id}"]`).listeners.click();
      lines[item.id] = findAll(mount, node => node.tagName === "DD" && node.attributes["data-field"] === "agent")
        .map(node => collectText(node).join("")).join("");
      assert.ok(!collectText(mount).join(" ").includes("ct_"));
    }
    return lines;
  };
  const calls = [], states = [];
  const previous = globalThis.__codexLinuxAcpTaskUiBridge;
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const controller = () => createLiveTaskListController({ threadId: "thread-1",
    fetchPage: async () => ({ generation: "a".repeat(32), revision: 1, nextOffset: null, complete: true, items: rows }),
    onStateChange: state => states.push(state) });
  try {
    globalThis.__codexLinuxAcpTaskUiBridge = { list: async params => { calls.push(params); return { children: sessions }; } };
    const linked = controller();
    await linked.refresh();
    await settle();
    assert.deepEqual(calls, [{ conversationId: "thread-1", storedFallback: true, freshStored: true }], "one fresh saved read for the whole chat");
    assert.deepEqual(agentLines(states.at(-1)), expected);
    assert.ok(!JSON.stringify(states).includes("ct_"), "session ids are never published");
    assert.deepEqual(states.at(-1).items.map(item => item.acpAgent), rows.map(item => item.acpAgent),
      "grouping keys are unchanged");
    const published = states.length;
    await linked.refresh();
    assert.ok(states.slice(published).filter(state => state.items.length)
      .every(state => state.items[0].acpRuntime === "Sonnet / Medium"), "a refresh does not blank the details");
    linked.dispose();

    // ACP absent, refused or failing: every row keeps the provider alone.
    for (const bridge of [undefined, { list: async () => ({ ok: false, error: "ACP is off" }) },
      { list: async () => { throw new Error("unavailable"); } }]) {
      globalThis.__codexLinuxAcpTaskUiBridge = bridge;
      const plain = controller();
      await plain.refresh();
      await settle();
      assert.ok(states.at(-1).items.every(item => item.acpRuntime === undefined));
      assert.equal(agentLines(states.at(-1)).confirmed, "Claude");
      plain.dispose();
    }
  } finally {
    if (previous === undefined) delete globalThis.__codexLinuxAcpTaskUiBridge;
    else globalThis.__codexLinuxAcpTaskUiBridge = previous;
  }
});

test("waiting, blocked and cancelled details show one plain-text reason", () => {
  const unsafe = '<img src=x onerror="alert(1)"> needs a key';
  const rows = [
    { id: "waiting", status: "pending", statusReason: "Waiting for the review slot" },
    { id: "blocked", status: "blocked", statusReason: unsafe },
    { id: "cancelled", status: "cancelled" },
    { id: "multiline", status: "blocked", statusReason: "two\nlines" },
    { id: "active", status: "in_progress", statusReason: "must not show" },
    { id: "done", status: "completed", statusReason: "must not show" },
  ].map(row => ({ text: `Blocked because ${row.id}`, ...row }));
  const snapshot = normalizeTaskListSnapshot({ items: rows });
  const expected = {
    waiting: "Waiting for the review slot", blocked: unsafe, cancelled: "Reason not recorded.",
    multiline: "Reason not recorded.", active: "", done: "",
  };
  for (const item of snapshot.items) {
    const document = makeDocument();
    const mount = document.createElement("div");
    taskListViewFactory({ document })(mount, { ...snapshot, items: [item] });
    findByTestId(mount, `[data-testid="live-task-detail-toggle-${item.id}"]`).listeners.click();
    const reasons = findAll(mount, node => node.tagName === "DD" && node.attributes["data-field"] === "reason");
    assert.equal(reasons.map(node => collectText(node).join("")).join(""), expected[item.id], item.id);
    assert.equal(reasons.length, expected[item.id] ? 1 : 0, item.id);
    assert.equal(findAll(mount, node => node.tagName === "IMG").length, 0, "reasons are never parsed as markup");
  }
});

test("every task card starts with only its title and a Details button in both placements", () => {
  const statuses = ["in_progress", "blocked", "pending", "completed", "cancelled"];
  const groupLabels = ["In progress", "Blocked", "Waiting", "Completed", "Cancelled"];
  const { items } = normalizeTaskListSnapshot({ items: statuses.map((status, i) => ({
    id: "card-" + i,
    text: "Task title " + i,
    status,
    ...(i === 0 ? { owner: "Reported owner", acpRole: "workhorse", acpAgent: "codex-acp",
      createdAt: "2026-11-26T03:30:00.000Z" } : {}),
  })) });
  for (const placement of ["floating", "workbench"]) {
    const document = makeDocument(), mount = document.createElement("div");
    const groups = Object.fromEntries(statuses.map(status => [status, true]));
    taskListViewFactory({ document })(mount, { items, placement, uiState: { groups } });
    const get = id => findByTestId(mount, '[data-testid="' + id + '"]');
    for (const [i, status] of statuses.entries()) {
      const summary = get("live-task-group-summary-" + status);
      const heading = findAll(summary, n => n.attributes?.class === "ctl-group-name")[0];
      const badge = findAll(summary, n => n.attributes?.class === "ctl-group-state")[0];
      assert.equal(collectText(heading).join(""), groupLabels[i]);
      assert.equal(collectText(badge.children.at(-1)).join(""), groupLabels[i]);
    }
    for (const grouped of [true, false]) {
      if (!grouped) {
        const checkbox = get("live-task-group-by-status");
        checkbox.checked = false;
        checkbox.listeners.change();
      }
      const rows = findAll(mount, node => node.attributes?.["data-testid"] === "live-task-row");
      assert.equal(rows.length, statuses.length);
      for (const [i, row] of rows.entries()) {
        const [title, toggle, detail] = row.children;
        assert.equal(row.children.length, 3);
        assert.equal(collectText(title).join(""), "Task title " + i);
        assert.equal(toggle.tagName, "BUTTON");
        assert.equal(collectText(toggle).join(""), "Details");
        assert.equal(toggle.attributes["aria-expanded"], "false");
        assert.equal(toggle.attributes["aria-controls"], detail.attributes.id);
        assert.equal(detail.hidden, true);
        toggle.listeners.click();
        assert.equal(detail.hidden, false);
        assert.equal(toggle.attributes["aria-expanded"], "true");
        const [status] = findAll(detail, node => node.attributes?.["data-field"] === "status");
        const [badge] = findAll(status, node => node.attributes?.class === "ctl-row-badge");
        assert.equal(collectText(badge).join(""), ["In progress", "Blocked", "Pending", "Completed", "Cancelled"][i]);
        toggle.listeners.click();
        assert.equal(detail.hidden, true);
      }
    }
  }
});

test("task view renders bounded rows as text and names partial pages", () => {
  assert.deepEqual([...TASK_VIEW_STATUSES], ["pending", "in_progress", "blocked", "completed", "cancelled"]);
  const document = makeDocument();
  const context = { document };
  vm.runInNewContext(`globalThis.render=(${taskListViewFactory.toString()})();`, context);
  const mount = document.createElement("div");
  const first = context.render(mount, { generation: "a".repeat(32), revision: 1, complete: true,
    nextOffset: null, items: [
      { id: "a".repeat(32), text: "<b>not html</b>", status: "in_progress" },
      { id: "b".repeat(32), text: "Done", status: "completed" },
    ] });
  // vm realm objects fail deepStrictEqual prototype checks; compare fields.
  assert.equal(first.ok, true); assert.equal(first.rows, 2);
  assert.equal(first.revision, 1); assert.equal(first.complete, true);
  assert.equal(first.nextOffset, null);
  const text = collectText(mount).join("");
  assert.ok(text.includes("<b>not html</b>"), "row text is a text node, never parsed");
  assert.ok(text.includes("In progress") && text.includes("Completed"));
  assert.ok(!text.includes("partial"), "a complete page is not labeled partial");
  const second = context.render(mount, { generation: "a".repeat(32), revision: 1, complete: false,
    nextOffset: 2, items: [{ id: "c".repeat(32), text: "Next", status: "pending" }] });
  assert.equal(second.nextOffset, 2);
  assert.ok(collectText(mount).join("").includes("partial"));
  // The factory source must never use innerHTML or eval.
  const source = taskListViewFactory.toString();
  assert.equal(source.includes("innerHTML"), false);
  assert.equal(source.includes("outerHTML"), false);
  assert.equal(source.includes("eval("), false);
});

test("the view counts its renders, rows and render time into the shared counters", () => {
  const counters = { refreshes: 0, fetches: 0, rowsFetched: 0, renders: 0, rowsRendered: 0,
    renderMs: 0, lastRenderMs: 0, skipped: 0, views: 0, controllers: 0 };
  const document = makeDocument(), mount = document.createElement("div");
  // A view that is not mounted is the module's own defaults view and must not
  // inflate the counter.
  taskListViewFactory({ document, perf: counters });
  assert.equal(counters.views, 0);
  const render = taskListViewFactory({ document, mounted: true, perf: counters });
  assert.equal(counters.views, 1);
  render(mount, { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null,
    items: [{ id: "a".repeat(32), text: "One", status: "in_progress" },
      { id: "b".repeat(32), text: "Two", status: "pending" }] });
  assert.equal(counters.renders, 1);
  assert.equal(counters.rowsRendered, 2);
  assert.ok(counters.renderMs >= 0, "the render cost is measured");
  // The counters are content-free: they carry counts, never a row or an id.
  assert.deepEqual(Object.keys(counters).sort(), ["controllers", "fetches", "lastRenderMs",
    "refreshes", "renderMs", "renders", "rowsFetched", "rowsRendered", "skipped", "views"]);
});

test("the view does not rebuild its rows when the content did not change", () => {
  const counters = { refreshes: 0, fetches: 0, rowsFetched: 0, renders: 0, rowsRendered: 0,
    renderMs: 0, lastRenderMs: 0, skipped: 0, views: 0, controllers: 0 };
  const document = makeDocument(), mount = document.createElement("div");
  const render = taskListViewFactory({ document, mounted: true, perf: counters });
  const view = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null,
    items: [{ id: "a".repeat(32), text: "One", status: "in_progress" }] };
  const first = render(mount, view);
  assert.equal(counters.renders, 1);
  assert.equal(counters.rowsRendered, 1);
  const created = document.created.length;
  // The same content with the same revision is already on screen.
  const second = render(mount, { ...view });
  assert.equal(counters.renders, 1, "an unchanged view does not rebuild the rows");
  assert.equal(counters.skipped, 1);
  assert.equal(document.created.length, created, "an unchanged view creates no nodes");
  assert.equal(second.rows, first.rows);
  assert.equal(second.element, first.element, "the screen still shows the same list");
  // A changed row rebuilds the list.
  render(mount, { ...view, revision: 2, items: [{ ...view.items[0], text: "Changed" }] });
  assert.equal(counters.renders, 2);
  assert.ok(document.created.length > created, "a changed row rebuilds the list");
});

test("the view keeps its rows when only the transient header state changed", () => {
  const counters = { refreshes: 0, fetches: 0, rowsFetched: 0, renders: 0, rowsRendered: 0,
    renderMs: 0, lastRenderMs: 0, skipped: 0, views: 0, controllers: 0 };
  const document = makeDocument(), mount = document.createElement("div");
  const render = taskListViewFactory({ document, mounted: true, perf: counters });
  const view = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null,
    items: [{ id: "a".repeat(32), text: "One", status: "in_progress" }] };
  const first = render(mount, view);
  assert.equal(counters.renders, 1);
  assert.equal(counters.rowsRendered, 1);
  // A refresh flips the transient syncing state. The header changes, the rows
  // do not, so the body the card already shows is kept.
  const second = render(mount, { ...view, refreshing: true });
  assert.equal(counters.renders, 2, "the changed header is rendered");
  assert.equal(second.body, first.body, "the rows are not rebuilt");
  assert.equal(counters.rowsRendered, 1, "no row was rendered again");
  assert.ok(collectText(mount).join("").includes("Syncing"), "the header shows the syncing state");
  // A changed row still rebuilds the body.
  const third = render(mount, { ...view, refreshing: false, revision: 2,
    items: [{ ...view.items[0], text: "Changed" }] });
  assert.notEqual(third.body, first.body, "a changed row rebuilds the body");
  assert.equal(counters.rowsRendered, 2);
  assert.ok(collectText(mount).join("").includes("Changed"));
});

test("a second copy of the view module reports the same counters", () => {
  const first = buildTaskListViewModule();
  const second = buildTaskListViewModule();
  const before = second.liveTaskListPerf().controllers;
  first.createLiveTaskListController({ fetchPage: async () => ({ ok: true, json: { items: [] } }) });
  assert.equal(second.liveTaskListPerf().controllers, before + 1,
    "both copies of the module report one counter set");
  assert.equal(globalThis.__codexLinuxLiveTaskListPerfV1, second.liveTaskListPerf(),
    "the published counters are the ones the module owns");
});

test("an unchanged list does not re-serialise its rows when the view repaints", () => {
  const document = makeDocument(), mount = document.createElement("div");
  const render = taskListViewFactory({ document, mounted: true });
  let serialised = 0;
  const items = Array.from({ length: 20 }, (_, index) => {
    const row = { id: String(index).padStart(32, "0"), text: `Row ${index}`, status: "in_progress" };
    Object.defineProperty(row, "toJSON", { enumerable: false, value() {
      serialised += 1;
      return { id: row.id, text: row.text, status: row.status };
    } });
    return row;
  });
  const view = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null, items };
  render(mount, view);
  const firstPaint = serialised;
  render(mount, { ...view });
  assert.equal(serialised - firstPaint, 0, "the second paint reuses every row's serialised form");
  items[3] = { ...items[3], text: "Changed row" };
  render(mount, { ...view, revision: 2 });
  assert.ok(collectText(mount).join("").includes("Changed row"), "a changed row still re-renders");
});

test("scrolling one view leaves another view that shares its state where it was", () => {
  const document = makeDocument();
  const render = taskListViewFactory({ document, mounted: true });
  const shared = { threadId: "example-chat", groups: {}, scrollTop: 0 };
  const items = Array.from({ length: 30 }, (_, index) => ({
    id: String(index).padStart(32, "0"), text: `Row ${index}`, status: "in_progress" }));
  const view = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null,
    threadId: "example-chat", uiState: shared, items };
  const listOf = mount => findByTestId(mount, '[data-testid="live-task-list-scroll"]');
  const first = document.createElement("div"), second = document.createElement("div");
  render(first, view);
  render(second, view);
  listOf(first).scrollTop = 240;
  listOf(first).listeners.scroll();
  render(second, { ...view, revision: 2 });
  assert.equal(listOf(second).scrollTop, 0, "the other view keeps its own position");
  const created = document.createElement("div");
  render(created, { ...view, revision: 3 });
  assert.equal(listOf(created).scrollTop, 240, "a new view still inherits the chat's latest position");
  render(first, { ...view, revision: 2 });
  assert.equal(listOf(first).scrollTop, 240, "the scrolled view keeps its position");
});

test("views that show one list serialise each row once between them", () => {
  const document = makeDocument();
  const render = taskListViewFactory({ document, mounted: true });
  let serialised = 0;
  const items = Array.from({ length: 20 }, (_, index) => {
    const row = { id: String(index).padStart(32, "0"), text: `Row ${index}`, status: "in_progress" };
    Object.defineProperty(row, "toJSON", { enumerable: false, value() {
      serialised += 1;
      return { id: row.id, text: row.text, status: row.status };
    } });
    return row;
  });
  const view = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null, items };
  render(document.createElement("div"), view);
  const firstView = serialised;
  render(document.createElement("div"), { ...view });
  assert.equal(firstView, 20, "the first view serialises the rows once");
  assert.equal(serialised - firstView, 0, "the second view reuses the rows the first view serialised");
});

test("a handoff list changed in place is seen again, and a shared row keeps its cached form", () => {
  const document = makeDocument();
  const render = taskListViewFactory({ document, mounted: true });
  let serialised = 0;
  const handoffs = [{ from: "Haiku", to: "Main", kind: "takeover" }];
  const row = { id: "a".repeat(32), text: "Finish review", status: "in_progress", owner: "Main", handoffs };
  Object.defineProperty(row, "toJSON", { enumerable: false, value() {
    serialised += 1;
    return { id: row.id, text: row.text, status: row.status, owner: row.owner, handoffs: row.handoffs };
  } });
  const view = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null, items: [row] };
  const text = mount => collectText(mount).join(" ");
  const first = document.createElement("div");
  render(first, view);
  assert.match(text(first), /Haiku/);
  const afterFirst = serialised;
  // A second view of the same list still reuses the row's cached form.
  render(document.createElement("div"), { ...view });
  assert.equal(serialised, afterFirst, "the shared row keeps its cached serialised form");
  // The same row object, with one more handoff in the list it already holds.
  handoffs.push({ from: "Main", to: "Codex", kind: "reassigned" });
  render(first, { ...view });
  assert.match(text(first), /Codex/, "a handoff list changed in place is seen again");
});

test("a header-only change still shows a handoff list that changed in place", () => {
  const document = makeDocument();
  const render = taskListViewFactory({ document, mounted: true });
  const handoffs = [{ from: "Haiku", to: "Main", kind: "takeover" }];
  const row = { id: "b".repeat(32), text: "Second row", status: "in_progress", owner: "Main", handoffs };
  const view = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null, items: [row] };
  const mount = document.createElement("div");
  render(mount, view);
  const text = collectText(mount).join(" ");
  assert.match(text, /Haiku/);
  // The rows changed even though the header is all that moved afterwards.
  handoffs.push({ from: "Main", to: "Codex", kind: "reassigned" });
  render(mount, { ...view, refreshing: true });
  assert.match(collectText(mount).join(" "), /Codex/, "the changed rows are rebuilt with the header");
});

test("factory called with mounted: true and perf increments perf.views", () => {
  const document = makeDocument();
  const perf = { views: 0, renders: 0, rowsRendered: 0, renderMs: 0, skipped: 0 };
  const render = taskListViewFactory({ document, mounted: true, perf });
  assert.equal(perf.views, 1, "passing mounted: true increments perf.views");
  const unmounted = taskListViewFactory({ document, mounted: false, perf });
  assert.equal(perf.views, 1, "passing mounted: false does not increment perf.views");
});

test("nested mutation at depth 4 on row item is detected by row signature walk", () => {
  const document = makeDocument();
  const render = taskListViewFactory({ document, mounted: true });
  const row = {
    id: "c".repeat(32),
    text: "Deep nested row",
    status: "in_progress",
    owner: "Main",
    handoffs: [{ from: "A", to: "B", kind: "takeover", meta: { detail: { deep: { tag: "initial" } } } }],
  };
  const view = { generation: "a".repeat(32), revision: 1, complete: true, nextOffset: null, items: [row] };
  const mount = document.createElement("div");
  render(mount, view);
  // Mutate nested field at depth 4
  row.handoffs[0].meta.detail.deep.tag = "mutated";
  row.handoffs.push({ from: "B", to: "C", kind: "reassigned" });
  render(mount, { ...view, revision: 2 });
  assert.match(collectText(mount).join(" "), /C/, "nested mutation at depth 4 updates the rendered row");
});

test("task-view CSS applies full-height flex layout to both floating panel and workbench views", () => {
  const { TASK_LIST_CSS } = require("./task-view.js");
  for (const attr of ["[data-codex-task-list-panel]", "[data-codex-task-list-workbench]"]) {
    assert.ok(TASK_LIST_CSS.includes(`${attr} [data-testid="live-task-list"]`), `${attr} sets flex root`);
    assert.ok(TASK_LIST_CSS.includes(`${attr} .ctl-body`), `${attr} sets flex body`);
    assert.ok(TASK_LIST_CSS.includes(`${attr} .ctl-list`), `${attr} removes 480px cap on list`);
    assert.ok(TASK_LIST_CSS.includes(`${attr} .ctl-detail-list`), `${attr} sets readable metadata font size`);
  }
});

test("Ledger V2 renders the Workbench strip, Details on every row, and inline error retry", () => {
  const document = makeDocument();
  const render = taskListViewFactory({ document, mounted: true });
  const mount = document.createElement("div");
  const longOwner = "LongOwnerNameExceedingThirtyTwoCharacters";
  let retries = 0;

  render(mount, {
    status: "ready",
    threadId: "t-v2",
    placement: "workbench",
    generation: "a".repeat(32),
    revision: 3,
    items: [
      { id: "1".repeat(32), text: "Sparse task", status: "pending", owner: "Main" },
      { id: "2".repeat(32), text: "Long owner task", status: "blocked", owner: longOwner },
    ],
    onRefresh: () => { retries += 1; },
  });

  const root = findByTestId(mount, '[data-testid="live-task-list"]');
  assert.equal(root.attributes["data-placement"], "workbench");
  assert.ok(findByTestId(mount, '[data-testid="live-task-workbench-strip"]'), "docked strip shown for workbench");
  assert.ok(findByTestId(mount, `[data-testid="live-task-detail-toggle-${"1".repeat(32)}"]`), "sparse row shows Details");
  assert.ok(findByTestId(mount, `[data-testid="live-task-detail-toggle-${"2".repeat(32)}"]`), "long owner shows Details");

  render(mount, {
    status: "error",
    threadId: "t-v2",
    placement: "floating",
    code: "request_unavailable",
    error: "Bridge timed out",
    onRefresh: () => { retries += 1; },
  });
  assert.equal(findByTestId(mount, '[data-testid="live-task-workbench-strip"]'), null, "floating hides docked strip");
  const retry = findByTestId(mount, '[data-testid="live-task-list-error-retry"]');
  assert.ok(retry, "inline retry button renders in error banner");
  retry.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(retries, 1);

  // Header-only refreshing transitions reuse body nodes, so inline error Retry stays enabled.
  render(mount, {
    status: "error",
    threadId: "t-v2-refresh",
    placement: "floating",
    refreshing: true,
    code: "request_unavailable",
    error: "Bridge timed out",
    onRefresh: () => { retries += 1; },
  });
  render(mount, {
    status: "error",
    threadId: "t-v2-refresh",
    placement: "floating",
    refreshing: false,
    code: "request_unavailable",
    error: "Bridge timed out",
    onRefresh: () => { retries += 1; },
  });
  const settledRetry = findByTestId(mount, '[data-testid="live-task-list-error-retry"]');
  assert.ok(settledRetry, "inline retry persists after refreshing settles");
  assert.notEqual(settledRetry.disabled, true, "inline retry is not stuck disabled when refreshing flips false");
  settledRetry.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(retries, 2);
});

test("Tasks and Reminders enforce distinct reminder cards, no inner reminder scroll, floating-only larger type, and workbench scroll focus", () => {
  const { TASK_LIST_CSS } = require("./task-view.js");
  assert.match(TASK_LIST_CSS, /--ctl-reminder-card:\s*light-dark\(/);
  assert.match(TASK_LIST_CSS, /--ctl-reminder-card-owner:\s*light-dark\(/);
  assert.match(TASK_LIST_CSS, /\.ctl-docked\s*\{[^}]*flex:\s*0 0 auto;/);
  assert.match(TASK_LIST_CSS, /\.ctl-header\s*\{[^}]*flex:\s*0 0 auto;/);
  assert.match(TASK_LIST_CSS, /\[data-codex-task-list-workbench\] \[data-testid="live-task-list"\]\s*\{[^}]*height:\s*100%;[^}]*max-height:\s*100%;/);
  for (const selector of [".ctl-status-heading", ".ctl-group-name", ".ctl-row-text", ".ctl-reminder-text", ".ctl-detail-list"]) {
    assert.ok(TASK_LIST_CSS.includes(`[data-codex-task-list-panel] ${selector}`), `floating CSS scales ${selector}`);
  }
  assert.equal(/\[data-codex-task-list-workbench\]\s+\.ctl-row-text/.test(TASK_LIST_CSS), false, "Workbench row scale stays untouched");
  const remindersListRule = TASK_LIST_CSS.match(/\.ctl-reminders-list\s*\{([^}]*)\}/)?.[1] || "";
  assert.equal(/max-height|overflow-y:\s*auto/.test(remindersListRule), false, "Reminders list must not use an inner fixed-height scroller");

  const document = makeDocument();
  const render = taskListViewFactory({ document, mounted: true });
  const mount = document.createElement("div");
  render(mount, { status: "empty", threadId: "t-scroll-focus", placement: "workbench" });
  const scrollEl = findByTestId(mount, '[data-testid="live-task-list-scroll"]');
  assert.equal(scrollEl.attributes.tabindex, "0", "scroll region must be keyboard-focusable");
});

test("floating header sides share an outline through the status strip", () => {
  const { TASK_LIST_CSS } = require("./task-view.js");
  assert.match(TASK_LIST_CSS, /\[data-codex-task-list-panel\] \.ctl-panel-topbar,\s+\[data-codex-task-list-panel\] > \[role="status"\]:not\(:empty\),\s+\[data-codex-task-list-panel\] \.ctl-header,\s+\[data-codex-task-list-panel\] \.ctl-status-section\s*\{\s*border-inline: 1\.2px solid var\(--ctl-task-outline\);/);
  assert.match(TASK_LIST_CSS, /\.ctl-panel-topbar\s*\{[^}]*border-top: 1\.2px solid var\(--ctl-task-outline\);/);
  assert.match(TASK_LIST_CSS, /\[data-codex-task-list-panel\] \.ctl-status-section\s*\{[^}]*border-bottom: 1\.2px solid var\(--ctl-task-outline\);/);
  assert.match(TASK_LIST_CSS, /:not\(\[data-status="ready"\]\) \.ctl-header\s*\{[^}]*border-bottom: 1\.2px solid var\(--ctl-task-outline\);/);
});

test("Floating and Workbench task groups use neutral borders and no left accents", () => {
  const { TASK_LIST_CSS, taskListViewFactory } = require("./task-view.js");
  const bothSurfaces = String.raw`:is\(\[data-codex-task-list-panel\], \[data-codex-task-list-workbench\]\)`;
  assert.match(TASK_LIST_CSS, /\[data-codex-task-list-panel\]\s+\.ctl-reminders\[data-reminders-state="owner"\]/);
  assert.match(TASK_LIST_CSS, /\[data-codex-task-list-panel\]\s+\.ctl-banner\[data-tone="danger"\]/);
  assert.match(TASK_LIST_CSS, new RegExp(bothSurfaces + String.raw`\s+:is\(\.ctl-tasks-section, \.ctl-group\)\s*\{[^}]*border:\s*1\.2px solid var\(--ctl-task-outline\)`));
  assert.match(TASK_LIST_CSS, new RegExp(bothSurfaces + String.raw`\s+\.ctl-group-summary\s*\{[^}]*border:\s*0;`));
  assert.match(TASK_LIST_CSS, new RegExp(bothSurfaces + String.raw`\s+\.ctl-row\s*\{[^}]*border-color: var\(--ctl-task-outline\);`));
  assert.doesNotMatch(TASK_LIST_CSS, /--ctl-status-accent|\.ctl-row\[data-status[^\n]*(?:\.ctl-row-text|\{\s*\n\s*background)/);

  const document = makeDocument();
  const render = taskListViewFactory({ document, mounted: true });
  const mount = document.createElement("div");

  render(mount, {
    status: "ready",
    threadId: "t-float-tones",
    placement: "floating",
    collapsible: false,
    items: [
      { id: "a".repeat(32), text: "Blocked task", status: "blocked" },
      { id: "b".repeat(32), text: "Active task", status: "in_progress" },
      { id: "c".repeat(32), text: "Waiting task", status: "pending" },
      { id: "d".repeat(32), text: "Done task", status: "completed" },
      { id: "e".repeat(32), text: "Dropped task", status: "cancelled" },
    ],
    reminders: { status: "ready", items: [{ id: "r1", source: "owner", text: "Owner note", priority: "owner" }] },
  });
  let root = findByTestId(mount, '[data-testid="live-task-list"]');
  let rem = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  let grpSec = findByTestId(mount, '[data-testid="live-task-groups-section"]');
  assert.equal(root.attributes["data-summary-tone"], "warning");
  assert.equal(rem.attributes["data-reminders-state"], "owner");
  assert.equal(grpSec.attributes["data-tasks-tone"], "danger");

  render(mount, {
    status: "ready",
    threadId: "t-float-neutral",
    placement: "floating",
    collapsible: false,
    items: [{ id: "f".repeat(32), text: "Pending task", status: "pending" }],
    reminders: { status: "ready", items: [{ id: "r2", source: "main", text: "Main note", priority: "default" }] },
  });
  root = findByTestId(mount, '[data-testid="live-task-list"]');
  rem = findByTestId(mount, '[data-testid="live-task-reminders-section"]');
  grpSec = findByTestId(mount, '[data-testid="live-task-groups-section"]');
  assert.equal(root.attributes["data-summary-tone"], "neutral");
  assert.equal(rem.attributes["data-reminders-state"], "active");
  assert.equal(grpSec.attributes["data-tasks-tone"], "neutral");

  render(mount, { status: "loading", threadId: "t-float-load", placement: "floating", collapsible: false, reminders: { status: "loading", items: [] } });
  assert.equal(findByTestId(mount, '[data-testid="live-task-list"]').attributes["data-summary-tone"], "info");
  assert.equal(findByTestId(mount, '[data-testid="live-task-reminders-section"]').attributes["data-reminders-state"], "loading");

  render(mount, { status: "empty", threadId: "t-float-empty", placement: "floating", collapsible: false, reminders: { status: "ready", items: [] } });
  assert.equal(findByTestId(mount, '[data-testid="live-task-list"]').attributes["data-summary-tone"], "neutral");
  assert.equal(findByTestId(mount, '[data-testid="live-task-reminders-section"]').attributes["data-reminders-state"], "neutral");

  render(mount, { status: "error", threadId: "t-float-err", placement: "floating", collapsible: false, code: "unavailable", error: "Unavailable", reminders: { status: "error", error: "Unavailable" } });
  assert.equal(findByTestId(mount, '[data-testid="live-task-list"]').attributes["data-summary-tone"], "danger");
  assert.equal(findByTestId(mount, '[data-testid="live-task-reminders-section"]').attributes["data-reminders-state"], "danger");
});

test("only in-progress cards receive the active surface, collapsed or expanded, in any group", () => {
  const { TASK_LIST_CSS, taskListViewFactory } = require("./task-view.js");
  const activeRule = TASK_LIST_CSS.match(/\.ctl-row\[data-card-tone="active"\]\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(activeRule, /background:/);
  assert.match(activeRule, /var\(--ctl-active\)/);
  assert.match(TASK_LIST_CSS, /\.ctl-row\[data-card-tone="active"\] \.ctl-row-detail\s*\{[^}]*border-left-color: var\(--ctl-active\)/);
  assert.match(TASK_LIST_CSS, /\.ctl-row\[data-card-tone="active"\] \.ctl-detail-toggle\s*\{[^}]*color: var\(--ctl-active-strong\)/);
  assert.doesNotMatch(TASK_LIST_CSS, /\.ctl-row\[data-card-tone="neutral"\][^{]*\{[^}]*background:/);

  const document = makeDocument();
  const render = taskListViewFactory({ document });
  const mount = document.createElement("div");
  render(mount, {
    status: "ready",
    threadId: "t-active-tone",
    placement: "workbench",
    items: [
      { id: "a".repeat(32), text: "Active task", status: "in_progress" },
      { id: "b".repeat(32), text: "Blocked task", status: "blocked" },
      { id: "c".repeat(32), text: "Waiting task", status: "pending" },
      { id: "d".repeat(32), text: "Done task", status: "completed" },
      { id: "e".repeat(32), text: "Dropped task", status: "cancelled" },
    ],
    reminders: { status: "ready", items: [] },
  });
  const rows = findAll(mount, node => node.attributes?.["data-testid"] === "live-task-row");
  assert.deepEqual(rows.map(row => row.attributes["data-card-tone"]),
    ["active", "neutral", "neutral", "neutral", "neutral"]);
  const activeRow = rows[0];
  const detail = findAll(activeRow, node => node.attributes?.class === "ctl-row-detail")[0];
  const toggle = findAll(activeRow, node => node.attributes?.class === "ctl-detail-toggle")[0];
  assert.equal(detail.hidden, true);
  assert.equal(collectText(toggle).join(""), "Details");
  toggle.listeners.click();
  assert.equal(detail.hidden, false);
  assert.equal(collectText(toggle).join(""), "Hide details");
});

test("Reminders keeps its count, disclosure and actions when collapsed or expanded", () => {
  const document = makeDocument();
  const render = taskListViewFactory({ document });
  const mount = document.createElement("div");
  render(mount, {
    status: "ready",
    threadId: "t-reminder-header",
    placement: "floating",
    items: [{ id: "a".repeat(32), text: "Task", status: "in_progress" }],
    reminders: { status: "ready", items: [
      { id: "r1", source: "main", text: "First reminder" },
      { id: "r2", source: "owner", text: "Second reminder" },
    ] },
  });
  const toggle = findByTestId(mount, '[data-testid="live-task-reminders-toggle"]');
  const body = findByTestId(mount, '[data-testid="live-task-reminders-body"]');
  const count = findByTestId(mount, '[data-testid="live-task-reminders-count"]');
  const add = findByTestId(mount, '[data-testid="live-task-reminder-add"]');
  const reset = findByTestId(mount, '[data-testid="live-task-reminder-reset"]');
  assert.equal(toggle.attributes["aria-expanded"], "false");
  assert.equal(body.hidden, true);
  assert.equal(collectText(count).join(""), "2");
  assert.ok(add, "Add action stays mounted while collapsed");
  assert.ok(reset, "Reset action stays mounted while collapsed");
  assert.equal(collectText(toggle).includes("Show"), true);

  toggle.listeners.click();
  assert.equal(toggle.attributes["aria-expanded"], "true");
  assert.equal(body.hidden, false);
  assert.equal(collectText(count).join(""), "2");
  assert.ok(findByTestId(mount, '[data-testid="live-task-reminder-add"]'), "Add action stays mounted while expanded");
  assert.ok(findByTestId(mount, '[data-testid="live-task-reminder-reset"]'), "Reset action stays mounted while expanded");
});

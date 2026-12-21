"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createTaskListCoordinator } = require("./coordinator.js");
const vm = require("node:vm");
const {
  VALID_STATUSES,
  TASK_VIEW_STATUSES,
  STATUS_META,
  TASK_LIST_CSS,
  normalizeTaskListSnapshot,
  parseHostTaskListError,
  isRelevantTaskListNotification,
  taskListViewFactory,
  createLiveTaskListController,
  buildTaskListViewModule,
} = require("./task-view.js");

function makeDomEnv() {
  const listenersByNode = new WeakMap();

  function createEl(tag, ns = null) {
    const attributes = {};
    const children = [];
    const el = {
      nodeType: 1,
      namespaceURI: ns,
      tagName: String(tag).toUpperCase(),
      attributes,
      children,
      style: {},
      disabled: false,
      open: false,
      scrollTop: 0,
      parentNode: null,
      ownerDocument: null,
      get firstChild() {
        return children[0] ?? null;
      },
      setAttribute(name, value) {
        const str = String(value);
        attributes[name] = str;
        if (name === "open") el.open = true;
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null;
      },
      appendChild(child) {
        if (!child) return child;
        child.parentNode = el;
        children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) {
          children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      replaceChildren(...next) {
        for (const existing of children) existing.parentNode = null;
        children.length = 0;
        for (const item of next) {
          if (item) {
            item.parentNode = el;
            children.push(item);
          }
        }
      },
      addEventListener(type, fn) {
        let map = listenersByNode.get(el);
        if (!map) {
          map = new Map();
          listenersByNode.set(el, map);
        }
        if (!map.has(type)) map.set(type, []);
        map.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        const map = listenersByNode.get(el);
        const list = map?.get(type) ?? [];
        for (const fn of list) fn(event);
      },
      contains(candidate) {
        return candidate === el || children.some((child) => child.contains?.(candidate));
      },
      focus() {
        if (el.ownerDocument) el.ownerDocument.activeElement = el;
      },
      querySelector(selector) {
        const matchTag = selector.match(/^([a-z0-9-]+)(?:\.([a-z0-9_-]+))?$/i);
        const matchAttr = selector.match(/^\[([^=\]]+)="([^"]*)"\]$/);
        const visit = (node) => {
          for (const child of node.children ?? []) {
            if (child.nodeType !== 1) continue;
            if (matchAttr) {
              if (child.attributes[matchAttr[1]] === matchAttr[2]) return child;
            } else if (matchTag) {
              const [, wantTag, wantClass] = matchTag;
              const tagOk = child.tagName === wantTag.toUpperCase();
              const cls = (child.attributes.class || "").split(/\s+/);
              if (tagOk && (!wantClass || cls.includes(wantClass))) return child;
            }
            const nested = visit(child);
            if (nested) return nested;
          }
          return null;
        };
        return visit(el);
      },
    };
    return el;
  }

  const head = createEl("head");
  const document = {
    head,
    createElement(tag) {
      const el = createEl(tag);
      el.ownerDocument = document;
      return el;
    },
    createElementNS(ns, tag) {
      const el = createEl(tag, ns);
      el.ownerDocument = document;
      return el;
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text), parentNode: null };
    },
    getElementById(id) {
      for (const child of head.children) {
        if (child.attributes.id === id || child.id === id) return child;
      }
      return null;
    },
  };
  head.ownerDocument = document;
  return { document, head };
}

function collectText(node, sink = []) {
  if (!node) return sink;
  if (node.nodeType === 3) {
    sink.push(node.textContent);
    return sink;
  }
  for (const child of node.children ?? []) collectText(child, sink);
  return sink;
}

function findAllByTestId(node, testId, out = []) {
  for (const child of node.children ?? []) {
    if (child.nodeType !== 1) continue;
    if (child.attributes["data-testid"] === testId) out.push(child);
    findAllByTestId(child, testId, out);
  }
  return out;
}

test("task-view module is self-contained for browser or vm embedding", () => {
  assert.deepEqual([...VALID_STATUSES], [...TASK_VIEW_STATUSES]);
  assert.equal(Object.keys(STATUS_META).length, 5);
  assert.ok(TASK_LIST_CSS.includes('[data-testid="live-task-list"]'));

  const ctx = {};
  vm.runInNewContext(`globalThis.mod = (${buildTaskListViewModule.toString()})();`, ctx);
  assert.deepEqual([...ctx.mod.VALID_STATUSES], VALID_STATUSES);
  assert.equal(typeof ctx.mod.createLiveTaskListController, "function");
  assert.equal(typeof ctx.mod.taskListViewFactory, "function");
});

test("task groups prioritize active work and retain expansion, focus and scroll across refreshes", () => {
  const { document } = makeDomEnv();
  const mount = document.createElement("div");
  const render = taskListViewFactory({ document });
  const view = {
    status: "ready", threadId: "chat-a", collapsible: true,
    items: [
      { id: "done", text: "Finished", status: "completed" },
      { id: "pending", text: "Next", status: "pending" },
      { id: "cancelled", text: "Stopped", status: "cancelled" },
      { id: "active", text: "Working", status: "in_progress" },
      { id: "blocked", text: "Needs help", status: "blocked" },
    ],
  };
  render(mount, view);
  const list = mount.querySelector('[data-testid="live-task-list-groups"]');
  const scroll = () => mount.querySelector('[data-testid="live-task-list-scroll"]');
  assert.deepEqual(list.children.map((group) => group.getAttribute("data-status")),
    ["in_progress", "blocked", "pending", "completed", "cancelled"]);
  assert.deepEqual(list.children.map((group) => group.open), [true, true, true, false, false]);

  mount.querySelector('[data-testid="live-task-group-pending"]').open = false;
  mount.querySelector('[data-testid="live-task-group-completed"]').open = true;
  scroll().scrollTop = 120;
  mount.querySelector('[data-testid="live-task-group-summary-completed"]').focus();
  render(mount, { ...view, refreshing: true });
  assert.equal(scroll().scrollTop, 120);
  assert.equal(mount.querySelector('[data-testid="live-task-group-pending"]').open, false);
  assert.equal(mount.querySelector('[data-testid="live-task-group-completed"]').open, true);
  assert.equal(document.activeElement, mount.querySelector('[data-testid="live-task-group-summary-completed"]'));

  render(mount, { ...view, status: "loading" });
  render(mount, view);
  assert.equal(scroll().scrollTop, 120);
  assert.equal(mount.querySelector('[data-testid="live-task-group-completed"]').open, true);

  render(mount, { ...view, threadId: "chat-b" });
  assert.equal(scroll().scrollTop, 0);
  assert.equal(mount.querySelector('[data-testid="live-task-group-pending"]').open, true);
  assert.equal(mount.querySelector('[data-testid="live-task-group-completed"]').open, false);
});

test("view renders loading, empty (rev 0 vs >0), ready across all statuses, partial warning, and error safely", () => {
  const { document, head } = makeDomEnv();
  const mount = document.createElement("div");
  const render = taskListViewFactory({ document });

  // Injects styles exactly once into document.head.
  const loadingRes = render(mount, { status: "loading", threadId: "thread-1", onRefresh: () => {} });
  assert.equal(loadingRes.ok, true);
  assert.equal(loadingRes.status, "loading");
  assert.ok(head.children.some((c) => c.attributes.id === "codex-live-task-list-styles"));
  assert.ok(mount.querySelector('[data-testid="live-task-list-loading"]'));
  const syncBtn = mount.querySelector('[data-testid="live-task-list-refresh"]');
  assert.equal(syncBtn.disabled, true);
  assert.equal(head.children.length, 1);

  // Empty revision 0 vs revision > 0
  render(mount, { status: "empty", revision: 0 });
  assert.ok(collectText(mount).join(" ").includes("No tasks in this chat yet."));
  assert.equal(head.children.length, 1);

  render(mount, { status: "empty", revision: 3 });
  assert.ok(collectText(mount).join(" ").includes("No remaining tasks in this chat."));

  // Ready with all 5 statuses, partial flag, XSS string, and collapsible callbacks
  let refreshes = 0;
  let toggledTo = null;
  let stopPropCalled = false;
  const readyRes = render(mount, {
    status: "ready",
    threadId: "thread-1",
    generation: "abcdef1234567890",
    revision: 4,
    complete: false,
    nextOffset: 5,
    collapsible: true,
    open: true,
    onToggle: (open) => { toggledTo = open; },
    onRefresh: () => { refreshes += 1; },
    items: [
      { id: "t1", text: "<img src=x onerror=alert(1)>", status: "in_progress" },
      { id: "t2", text: "Blocked step", status: "blocked" },
      { id: "t3", text: "Queued step", status: "pending" },
      { id: "t4", text: "Finished step", status: "completed" },
      { id: "t5", text: "Dropped step", status: "cancelled" },
    ],
  });
  assert.equal(readyRes.ok, true);
  assert.equal(readyRes.status, "ready");
  assert.equal(readyRes.rows, 5);
  assert.ok(mount.querySelector('[data-testid="live-task-list-partial"]'));
  const rows = findAllByTestId(mount, "live-task-row");
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((r) => r.attributes["data-status"]), [
    "in_progress", "blocked", "pending", "completed", "cancelled",
  ]);
  const fullText = collectText(mount).join(" ");
  assert.ok(fullText.includes("<img src=x onerror=alert(1)>"));
  assert.ok(fullText.includes("1/5 done"));
  assert.ok(fullText.includes("partial"));
  assert.ok(fullText.includes("Current chat"));
  assert.ok(!fullText.includes("rev 4"));
  assert.ok(!fullText.includes("gen abcdef12"));

  // Refresh button stops event bubbling on summary and invokes callback.
  const refreshBtn = mount.querySelector('[data-testid="live-task-list-refresh"]');
  refreshBtn.dispatch("click", { preventDefault() {}, stopPropagation() { stopPropCalled = true; } });
  assert.equal(stopPropCalled, true);
  assert.equal(refreshes, 1);

  const details = mount.querySelector("details.ctl-details");
  details.dispatch("toggle");
  assert.equal(toggledTo, null, "the initial programmatic open is not recorded as a user choice");
  details.open = false;
  details.dispatch("toggle");
  assert.equal(toggledTo, false);
  assert.doesNotMatch(TASK_LIST_CSS, /^\s*\.ctl[^\n]*[{,]/m, "task-card styles stay scoped to their own surface");

  // Error never renders stale rows even if stale items are supplied alongside status:"error".
  const errRes = render(mount, {
    status: "error",
    code: "unsupported_origin",
    error: "Subagent origin cannot read parent task list",
    items: [{ id: "stale", text: "Should never render", status: "pending" }],
    onRefresh: () => { refreshes += 1; },
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.rows, 0);
  assert.equal(findAllByTestId(mount, "live-task-row").length, 0);
  assert.ok(mount.querySelector('[data-testid="live-task-list-error"]'));
  assert.ok(collectText(mount).join(" ").includes("Task list unavailable in this chat"));
  assert.ok(collectText(mount).join(" ").includes("unsupported_origin"));
});

test("normalizeTaskListSnapshot and parseHostTaskListError validate inputs strictly", () => {
  assert.equal(normalizeTaskListSnapshot(null), null);
  assert.equal(normalizeTaskListSnapshot({ items: [{ id: "x", text: "ok", status: "bogus" }] }), null);
  assert.equal(normalizeTaskListSnapshot({ items: [{ id: "", text: "ok", status: "pending" }] }), null);

  const snap = normalizeTaskListSnapshot({
    generation: "gen-1",
    revision: 2,
    nextOffset: 20,
    items: [{ id: "1", text: "Run checks", status: "in_progress" }],
  });
  assert.equal(snap.complete, false);
  assert.equal(snap.nextOffset, 20);

  // Unwraps upstream FetchError JSON messages cleanly.
  const fetchErr = new Error(JSON.stringify({
    ok: false,
    code: "unsupported_origin",
    error: "This thread is a subagent chat.",
  }));
  assert.deepEqual(parseHostTaskListError(fetchErr), {
    code: "unsupported_origin",
    error: "This thread is a subagent chat.",
  });

  assert.deepEqual(parseHostTaskListError({ ok: false, code: "state_identity_mismatch", error: "Profile moved" }), {
    code: "state_identity_mismatch",
    error: "Profile moved",
  });
});

test("controller paginates, retries mid-read generation changes, and enforces snapshot_inconsistent", async () => {
  const states = [];
  let callNum = 0;
  const genA = "a".repeat(32);
  const genB = "b".repeat(32);

  // Attempt 1 changes generation mid-pagination (genA -> genB); attempt 2 completes consistently under genB.
  const ctrl = createLiveTaskListController({
    threadId: "thread-1",
    maxItems: 10,
    fetchPage: async ({ offset, limit }) => {
      callNum += 1;
      assert.ok(limit >= 1 && limit <= 256);
      if (callNum === 1 && offset === 0) {
        return { generation: genA, revision: 1, nextOffset: 1, complete: false, items: [{ id: "1", text: "Old p1", status: "pending" }] };
      }
      if (callNum === 2 && offset === 1) {
        return { generation: genB, revision: 2, nextOffset: null, complete: true, items: [{ id: "2", text: "New p2", status: "completed" }] };
      }
      if (callNum === 3 && offset === 0) {
        return { generation: genB, revision: 2, nextOffset: 1, complete: false, items: [{ id: "1", text: "Fresh p1", status: "in_progress" }] };
      }
      return { generation: genB, revision: 2, nextOffset: null, complete: true, items: [{ id: "2", text: "Fresh p2", status: "completed" }] };
    },
    onStateChange: (s) => states.push(s),
  });

  await ctrl.refresh();
  const final = ctrl.getState();
  assert.equal(final.status, "ready");
  assert.equal(final.generation, genB);
  assert.deepEqual(final.items.map((x) => x.text), ["Fresh p1", "Fresh p2"]);
  assert.equal(final.complete, true);
  assert.equal(callNum, 4);

  // Updates normally advance the revision without changing the generation.
  // Do not stitch pages from different revisions into a misleading list.
  let revisionCalls = 0;
  const revisionDrift = createLiveTaskListController({
    threadId: "thread-1", maxItems: 10,
    fetchPage: async ({ offset }) => {
      revisionCalls += 1;
      const revision = revisionCalls === 1 ? 1 : 2;
      return { generation: genA, revision, nextOffset: offset === 0 ? 1 : null,
        complete: false, items: [{ id: String(offset), text: `Revision ${revision} page ${offset}`, status: "pending" }] };
    },
  });
  await revisionDrift.refresh();
  assert.equal(revisionCalls, 4);
  assert.equal(revisionDrift.getState().revision, 2);
  assert.deepEqual(revisionDrift.getState().items.map((item) => item.text), ["Revision 2 page 0", "Revision 2 page 1"]);
  assert.equal(revisionDrift.getState().complete, true, "the final cursor completes a consistent multi-page read");

  // Repeated generation drift fails closed with snapshot_inconsistent and no partial stitched rows.
  let tick = 0;
  const drifter = createLiveTaskListController({
    threadId: "thread-1",
    fetchPage: async ({ offset }) => {
      tick += 1;
      return {
        generation: `gen-${tick}`,
        revision: tick,
        nextOffset: offset === 0 ? 1 : null,
        complete: offset > 0,
        items: [{ id: `id-${tick}`, text: `Task ${tick}`, status: "pending" }],
      };
    },
  });
  await drifter.refresh();
  assert.equal(drifter.getState().status, "error");
  assert.equal(drifter.getState().code, "snapshot_inconsistent");
  assert.deepEqual(drifter.getState().items, []);
});

test("controller isolates root-chat switches, aborts stale reads, and preserves error codes", async () => {
  const states = [];
  const abortedThreads = [];
  let resolveA;

  const ctrl = createLiveTaskListController({
    threadId: "thread-a",
    fetchPage: ({ threadId, signal }) => {
      signal.addEventListener("abort", () => abortedThreads.push(threadId));
      if (threadId === "thread-a") {
        return new Promise((resolve) => { resolveA = resolve; });
      }
      if (threadId === "thread-b") {
        return Promise.resolve({
          generation: "g-b",
          revision: 2,
          nextOffset: null,
          complete: true,
          items: [{ id: "b1", text: "Task in B", status: "completed" }],
        });
      }
      return Promise.reject(new Error(JSON.stringify({
        ok: false,
        code: "unsupported_origin",
        error: "Subagent origin denied",
      })));
    },
    onStateChange: (s) => states.push(s),
  });

  ctrl.start();
  assert.equal(ctrl.getState().status, "loading");
  assert.equal(ctrl.getState().threadId, "thread-a");

  // Switch to thread-b while thread-a is still in flight.
  ctrl.setThreadId("thread-b");
  assert.deepEqual(abortedThreads, ["thread-a"]);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctrl.getState().status, "ready");
  assert.equal(ctrl.getState().threadId, "thread-b");
  assert.deepEqual(ctrl.getState().items.map((x) => x.id), ["b1"]);

  // Late completion from thread-a must never overwrite thread-b!
  resolveA({
    generation: "g-a",
    revision: 1,
    nextOffset: null,
    complete: true,
    items: [{ id: "a1", text: "Stale A task", status: "pending" }],
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.getState().threadId, "thread-b");
  assert.deepEqual(ctrl.getState().items.map((x) => x.id), ["b1"]);

  // Switching to an unsupported origin immediately clears thread-b rows and shows error.
  ctrl.setThreadId("subagent-thread");
  assert.deepEqual(states[states.length - 1].items, []);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctrl.getState().status, "error");
  assert.equal(ctrl.getState().code, "unsupported_origin");
  assert.deepEqual(ctrl.getState().items, []);
  ctrl.dispose();
});

test("controller reacts only to account changes and active-thread task/turn notifications, and unsubscribes on dispose", async () => {
  const listeners = new Set();
  const fetchedThreads = [];
  const itemsByThread = { "thread-1": [{ id: "1", text: "First", status: "in_progress" }] };

  // Pre-verify filter logic directly
  assert.equal(isRelevantTaskListNotification({ method: "account/updated", params: {} }, "thread-1").clearBeforeLoad, true);
  assert.equal(isRelevantTaskListNotification({ method: "account/login/completed", params: {} }, "thread-1").clearBeforeLoad, true);
  assert.equal(isRelevantTaskListNotification({ method: "item/completed", params: { threadId: "other", item: { tool: "desktop_task_list_update" } } }, "thread-1").relevant, false);
  assert.equal(isRelevantTaskListNotification({ method: "item/completed", params: { threadId: "thread-1", item: { tool: "read_thread_terminal" } } }, "thread-1").relevant, false);
  assert.equal(isRelevantTaskListNotification({ method: "item/completed", params: { threadId: "thread-1", item: { tool: "desktop_task_list_update" } } }, "thread-1").immediate, true);

  const ctrl = createLiveTaskListController({
    threadId: "thread-1",
    fetchPage: async ({ threadId }) => {
      fetchedThreads.push(threadId);
      return {
        generation: "g1",
        revision: fetchedThreads.length,
        nextOffset: null,
        complete: true,
        items: itemsByThread[threadId] ?? [],
      };
    },
    subscribeNotifications: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });

  ctrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchedThreads.length, 1);

  // Unrelated thread or unrelated tool does not refetch
  for (const fn of listeners) {
    fn({ method: "item/completed", params: { threadId: "thread-other", item: { tool: "desktop_task_list_update" } } });
    fn({ method: "item/completed", params: { threadId: "thread-1", item: { tool: "read_thread_terminal" } } });
  }
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(fetchedThreads.length, 1);

  // Matching desktop_task_list_update item completion triggers immediate refresh
  itemsByThread["thread-1"] = [{ id: "1", text: "First", status: "completed" }];
  for (const fn of listeners) {
    fn({ method: "item/completed", params: { threadId: "thread-1", item: { tool: "desktop_task_list_update" } } });
  }
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fetchedThreads.length, 2);
  assert.equal(ctrl.getState().items[0].status, "completed");

  // account/updated clears stale rows immediately and refetches
  const seenDuringAccountSwitch = [];
  itemsByThread["thread-1"] = [];
  for (const fn of listeners) {
    fn({ method: "account/updated", params: {} });
    seenDuringAccountSwitch.push(ctrl.getState());
  }
  assert.equal(seenDuringAccountSwitch[0].status, "loading");
  assert.deepEqual(seenDuringAccountSwitch[0].items, []);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctrl.getState().status, "empty");

  // Dispose removes subscription
  ctrl.dispose();
  assert.equal(listeners.size, 0);
});

test("controller stop unsubscribes notifications and resume re-subscribes and refreshes", async () => {
  const listeners = new Set();
  let fetchCount = 0;
  const ctrl = createLiveTaskListController({
    threadId: "thread-suspend",
    fetchPage: async () => {
      fetchCount += 1;
      return { items: [{ id: "t1".padEnd(32, "0"), text: "Task 1", status: "pending" }], complete: true, revision: 1 };
    },
    subscribeNotifications: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });

  ctrl.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCount, 1);
  assert.equal(listeners.size, 1, "start subscribes to notifications");

  // Suspend/stop while idle
  ctrl.stop();
  assert.equal(listeners.size, 0, "stop unsubscribes to prevent idle host traffic");

  // Notifications while stopped are not received since listener was removed
  assert.equal(listeners.size, 0);

  // Resume when re-acquired
  ctrl.resume();
  assert.equal(listeners.size, 1, "resume re-subscribes to notifications");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fetchCount, 2, "resume refreshes the task list snapshot");

  ctrl.dispose();
  assert.equal(listeners.size, 0);
});

test("the coordinator persists and the controller reads 512 realistic task descriptions with ownership metadata", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-list-capacity-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const coordinator = createTaskListCoordinator({ root });
  const scope = { profile: "capacity-profile", rootTask: "capacity-chat" };
  const request = (kind, input) => coordinator.start({ kind, scope, input, assertCurrent() {} }).result;
  const expected = Array.from({ length: 512 }, (_, index) => ({
    type: "add",
    text: `Task ${index + 1} — Review the retry behavior for the "pending approval" path and verify that the UI preserves the original workspace. Compare the recorded result against the request, reproduce the timing window in a fixture, and summarize the evidence. Record the selected model and the verification output in the handoff notes.`,
    owner: ["Main", "Reviewer", "Implementation agent"][index % 3],
    workLocation: "isolated-worktree",
    status: index % 2 === 0 ? "pending" : "in_progress",
  }));
  let generation = null;
  for (let batch = 0; batch < 8; batch++) {
    const result = await request("update", { expectedGeneration: generation, expectedRevision: batch,
      operationId: `capacity-${batch}`, operations: expected.slice(batch * 64, (batch + 1) * 64) });
    assert.equal(result.ok, true, result.code);
    generation = result.value.generation;
  }
  const firstPage = await request("read", { limit: 256 });
  assert.equal(firstPage.ok, true, firstPage.code);
  assert.equal(firstPage.value.items.length, 256);
  assert.equal(firstPage.value.complete, false);
  assert.equal(firstPage.value.nextOffset, 256);
  const secondPage = await request("read", { offset: 256, limit: 256 });
  assert.equal(secondPage.ok, true, secondPage.code);
  assert.equal(secondPage.value.items.length, 256);
  assert.equal(secondPage.value.complete, false);
  assert.equal(secondPage.value.nextOffset, null);
  const tooLarge = await request("read", { limit: 257 });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.code, "invalid_page");
  assert.ok(Buffer.byteLength(JSON.stringify([...firstPage.value.items, ...secondPage.value.items])) > 64 * 1024);
  let pageCount = 0;
  const ctrl = createLiveTaskListController({
    threadId: scope.rootTask,
    async fetchPage({ offset, limit }) {
      assert.ok(limit >= 1 && limit <= 256);
      pageCount += 1;
      const result = await request("read", { offset, limit });
      assert.equal(result.ok, true, result.code);
      return result.value;
    },
  });
  t.after(() => ctrl.dispose());
  await ctrl.refresh();
  assert.equal(pageCount, 2);
  const state = ctrl.getState();
  assert.equal(state.status, "ready");
  assert.equal(state.complete, true);
  assert.deepEqual(state.items.map(({ text, owner, workLocation, status }) => ({ text, owner, workLocation, status })),
    expected.map(({ type, ...row }) => row));
});

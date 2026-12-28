"use strict";

// End to end across the real coordinator/worker/store: the model tool path
// stamps `main` under an active turn and refuses without one or from another
// chat's turn. The owner route stamps `owner` for the view's explicitly
// selected root chat (authenticated local owner connection + validated
// canonical root + per-chat revision). Cross-task CRUD by the authenticated
// owner on the same connection is explicitly allowed; matching the requested
// root to the active WebContents route is not required. The native Main tool
// keeps its current-chat origin semantics (see plugin: agent handoffs with an
// explicit target task/session ID are a separate future feature).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createTaskListCoordinator } = require("./coordinator.js");
const { createTaskListIngress } = require("./ingress.js");
const { installTaskListHost } = require("./host-desktop.js");

const rootThread = { id: "root", sessionId: "root", parentThreadId: null, source: "vscode", threadSource: null };
const payload = result => JSON.parse(result.contentItems[0].text);

function ingressFixture(t, authenticateMcp = null, remindersOverride = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-reminders-ingress-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    fs.rmSync(root, { recursive: true, force: true });
  });
  const remindersRoot = path.join(root, "reminders");
  fs.mkdirSync(remindersRoot, { mode: 0o700 });
  const coordinator = createTaskListCoordinator({ root, storeKind: "task-list" });
  const remindersCoordinator = remindersOverride ?? createTaskListCoordinator({ root: remindersRoot, storeKind: "reminders" });
  const ingress = createTaskListIngress({ coordinator, remindersCoordinator, resolveScope: origin =>
    ({ profile: "profile", rootTask: origin.threadId }), replayRoot: root, authenticateMcp });
  const listeners = new Set(), sent = [];
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => { if (connection.disposed) throw Error("disconnected"); },
    registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    handleClientResponse: (result, current) => { if (current() && ingress.allowResponse(connection, result)) sent.push(result); },
    emit: event => { ingress.observe(connection, event); for (const listener of listeners) listener(event); },
  };
  const start = (threadId = "root-a", turnId = "turn-a") => connection.emit({ method: "turn/started",
    params: { threadId, turn: { id: turnId, status: "inProgress" } } });
  const request = (id, tool, args = {}, threadId = "root-a", turnId = "turn-a") => ({ id,
    method: "item/tool/call", params: { namespace: "codex_app", tool, threadId, turnId, callId: `call-${id}`, arguments: args } });
  return { root, remindersRoot, ingress, connection, start, request };
}

const defaultEntries = require("./default-reminders.json").map(entry =>
  typeof entry === "string" ? { text: entry } : entry);
const pinnedDefaults = defaultEntries.filter(({ pinned }) => pinned).map(({ text }) => text);
const defaultTexts = defaultEntries.map(({ text }) => text);
const pinnedTexts = items => items.filter(({ pinned }) => pinned === true).map(({ text }) => text);

test("first agent read initializes packaged reminders and respects an intentional reset", async t => {
  const { ingress, connection, start, request } = ingressFixture(t);
  start();
  const call = async (id, tool, args) => payload(await ingress.handle(connection, request(id, tool, args)));
  const readReminders = id => call(id, "desktop_reminders_read", {});
  const initial = await readReminders(1);
  assert.equal(initial.revision, 1);
  assert.deepEqual(pinnedTexts(initial.items), pinnedDefaults);
  assert.deepEqual(initial.items.map(({ source, text }) => ({ source, text })),
    defaultTexts.map(text => ({ source: "main", text })));
  const args = { expectedGeneration: null, expectedRevision: 0, operationId: "first-task-add",
    operations: [{ type: "add", text: "First task" }] };
  const task = await call(2, "desktop_task_list_update", args);
  assert.equal(task.ok, true);
  const reminders = await readReminders(3);
  assert.equal(reminders.revision, 1);
  assert.deepEqual(reminders.items.map(({ source, text }) => ({ source, text })),
    defaultTexts.map(text => ({ source: "main", text })));
  assert.equal((await call(4, "desktop_task_list_update", args)).replayed, true);
  assert.equal((await readReminders(5)).revision, 1);

  const withCustom = await call(9, "desktop_reminders_update", {
    expectedGeneration: reminders.generation, expectedRevision: reminders.revision,
    operationId: "custom-after-bootstrap", operations: [{ type: "create", text: "My chat reminder" }],
  });
  assert.equal(withCustom.ok, true);
  const firstPage = await call(10, "desktop_reminders_read", { offset: pinnedDefaults.length, limit: 1 });
  assert.equal(firstPage.items[0].text, "My chat reminder");
  assert.equal(firstPage.items[0].source, "main");
  assert.equal(firstPage.items[0].priority, "owner");
  const secondPage = await call(11, "desktop_reminders_read", { offset: firstPage.nextOffset, limit: 1 });
  assert.equal(secondPage.items[0].priority, "default");

  const reset = await call(6, "desktop_reminders_update", {
    expectedGeneration: withCustom.generation, expectedRevision: withCustom.revision,
    operationId: "intentional-reset", operations: [{ type: "reset" }],
  });
  assert.equal(reset.ok, true);
  assert.equal((await call(7, "desktop_task_list_update", {
    ...args, expectedGeneration: task.generation, expectedRevision: task.revision, operationId: "next-task-add",
  })).ok, true);
  assert.deepEqual((await readReminders(8)).items, []);
});

test("manual default loading preserves custom reminders and adds each default once", async t => {
  const { installed } = ownerFixture(t);
  const customText = "Keep my custom reminder";
  const current = await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "manual-custom",
    operations: [{ type: "create", text: customText }],
  } });
  const load = (state, operationId) => installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: state.generation, expectedRevision: state.revision, operationId,
    operations: [{ type: "load-defaults" }],
  } });
  const loaded = await load(current, "manual-defaults");
  assert.equal(loaded.revision, 2);
  await load(loaded, "manual-defaults-again");
  const snapshot = await installed.readRemindersSnapshot({ threadId: "root" });
  assert.deepEqual(snapshot.items.map(item => item.text), [...pinnedDefaults, customText, ...defaultTexts.slice(pinnedDefaults.length)]);
  assert.deepEqual(pinnedTexts(snapshot.items), pinnedDefaults);
  const unpinnedItems = snapshot.items.filter(item => !item.pinned);
  assert.equal(unpinnedItems[0].priority, "owner");
  assert.ok(unpinnedItems.slice(1).every(item => item.priority === "default"));

  const original = unpinnedItems[1];
  const editedText = `${original.text} Keep for this chat.`;
  const edited = await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: snapshot.generation, expectedRevision: snapshot.revision,
    operationId: "edit-default", operations: [{ type: "update", itemId: original.id, text: editedText }],
  } });
  assert.equal(edited.revision, snapshot.revision + 1);
  const refilled = await load(edited, "manual-defaults-after-edit");
  assert.equal(refilled.revision, edited.revision + 1);
  const refreshed = await installed.readRemindersSnapshot({ threadId: "root" });
  const ownerItems = refreshed.items.filter(item => !item.pinned).slice(0, 2);
  assert.deepEqual(ownerItems.map(item => item.text), [customText, editedText]);
  assert.ok(ownerItems.every(item => item.priority === "owner"));
  assert.equal(ownerItems[1].id, original.id);
  assert.deepEqual(new Set(refreshed.items.filter(item => item.priority === "default").map(item => item.text)), new Set(defaultTexts));
  assert.equal(refreshed.items.length, defaultTexts.length + 2);
});

test("manual reload preserves durable owner unpins and fills only the remaining pin slots", async t => {
  const { installed } = ownerFixture(t);
  const read = () => installed.readRemindersSnapshot({ threadId: "root" });
  let serial = 0;
  const mutate = async operations => {
    const { generation, revision } = await read();
    return installed.mutateReminders({ threadId: "root", input: {
      expectedGeneration: generation, expectedRevision: revision,
      operationId: "pin-defaults-" + ++serial, operations,
    } });
  };
  const created = await mutate([
    { type: "create", text: pinnedDefaults[0] },
    ...Array.from({ length: 4 }, (_, i) => ({ type: "create", text: "Owner pin " + (i + 1) })),
  ]);
  const [existingDefaultId, ...ownerIds] = created.addedIds;
  await mutate(ownerIds.map(itemId => ({ type: "pin", itemId, pinned: true })));
  await mutate([{ type: "load-defaults" }]);
  let items = (await read()).items;
  assert.deepEqual(items.filter(item => item.pinned).map(item => item.id).slice(0, 4), ownerIds);
  assert.deepEqual(pinnedTexts(items).slice(4), [pinnedDefaults[1]]);
  assert.equal(items.find(item => item.text === pinnedDefaults[0]).id, existingDefaultId);
  const inserted = items.find(item => item.text === pinnedDefaults[1]);
  await mutate([{ type: "pin", itemId: inserted.id, pinned: false }]);
  assert.deepEqual((await mutate([{ type: "load-defaults" }])).addedIds, []);
  items = (await read()).items;
  assert.deepEqual(items.filter(item => item.pinned).map(item => item.id), ownerIds);
  assert.equal(items.find(item => item.text === pinnedDefaults[1]).id, inserted.id);
  assert.equal(items.length, defaultTexts.length + ownerIds.length);
  assert.equal(new Set(items.map(item => item.text)).size, items.length);
  await mutate([{ type: "archive-all" }]);
  assert.deepEqual((await mutate([{ type: "load-defaults" }])).addedIds, []);
  assert.deepEqual((await read()).items, []);
});

test("draft default loading keeps owner unpins through repeated loads and first Send", async () => {
  const { createDraftReminders } = require("./draft-reminders.js");
  const draft = createDraftReminders(require("./default-reminders.json"));
  draft.loadDefaults();
  assert.deepEqual(pinnedTexts(draft.snapshot()), pinnedDefaults);
  const first = draft.snapshot()[0];
  draft.pin(first.id, false);
  draft.loadDefaults();
  assert.deepEqual(pinnedTexts(draft.snapshot()), pinnedDefaults.slice(1));
  assert.equal(draft.snapshot().find(item => item.text === first.text).id, first.id);
  assert.equal(draft.snapshot().length, defaultTexts.length);
  await draft.capture()("draft-default-pin-test", async ({ input }) => {
    assert.deepEqual(pinnedTexts(input.operations[0].items), pinnedDefaults.slice(1));
    assert.ok(input.operations[0].items.some(item => item.text === first.text && !item.pinned));
    return { ok: true };
  });
});

test("first task add initializes the five pinned reminders without a prior reminder read", async t => {
  const { ingress, connection, start, request } = ingressFixture(t);
  start();
  const call = async (id, tool, args) => payload(await ingress.handle(connection, request(id, tool, args)));
  const result = await call(1, "desktop_task_list_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "first-task-with-pinned-reminders",
    operations: [{ type: "add", text: "First task" }],
  });
  assert.equal(result.ok, true);
  const reminders = await call(2, "desktop_reminders_read", {});
  assert.equal(reminders.revision, 1);
  assert.deepEqual(pinnedTexts(reminders.items), pinnedDefaults);
});

test("first task add preserves an existing bootstrap receipt from before pinned defaults", async t => {
  const { ingress, connection, start, request } = ingressFixture(t);
  start();
  const call = async (id, tool, args) => payload(await ingress.handle(connection, request(id, tool, args)));
  const legacy = await call(1, "desktop_reminders_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "desktop-default-reminders-bootstrap-v1",
    operations: [{ type: "create", text: pinnedDefaults[0] }],
  });
  assert.equal(legacy.ok, true);
  const result = await call(2, "desktop_task_list_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "first-task-after-legacy-bootstrap",
    operations: [{ type: "add", text: "First task after upgrade" }],
  });
  assert.equal(result.ok, true);
  const reminders = await call(3, "desktop_reminders_read", {});
  assert.equal(reminders.revision, 1);
  assert.deepEqual(reminders.items.map(({ text }) => text), [pinnedDefaults[0]]);
  assert.deepEqual(pinnedTexts(reminders.items), []);
});

test("first task add keeps a reminder list initialized independently", async t => {
  const { ingress, connection, start, request } = ingressFixture(t);
  start();
  const call = async (id, tool, args) => payload(await ingress.handle(connection, request(id, tool, args)));
  assert.equal((await call(1, "desktop_reminders_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "custom-reminders",
    operations: [{ type: "create", text: "Custom reminder" }],
  })).ok, true);
  assert.equal((await call(2, "desktop_task_list_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "first-task-add",
    operations: [{ type: "add", text: "First task" }],
  })).ok, true);
  const reminders = await call(3, "desktop_reminders_read", {});
  assert.equal(reminders.revision, 1);
  assert.deepEqual(reminders.items.map(item => item.text), ["Custom reminder"]);
});

test("unconfirmed reminder initialization prevents the first task write", async t => {
  const { ingress, connection, start, request } = ingressFixture(t, null, {
    start: () => ({ result: Promise.resolve({ ok: false, code: "publication_uncertain", delivery: "unknown" }),
      retire() {} }),
  });
  start();
  const task = payload(await ingress.handle(connection, request(1, "desktop_task_list_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "first-task-add",
    operations: [{ type: "add", text: "First task" }],
  })));
  assert.equal(task.code, "default_reminders_unavailable");
  const snapshot = payload(await ingress.handle(connection, request(2, "desktop_task_list_read")));
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.revision, 0);
  assert.deepEqual(snapshot.items, []);
});

test("tool path stamps main, reads back, and replays identically", async t => {
  const { ingress, connection, start, request } = ingressFixture(t);
  const beforeTurn = await ingress.handle(connection, request(1, "desktop_reminders_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
    operations: [{ type: "create", text: "No turn yet" }] }));
  assert.equal(payload(beforeTurn).code, "inactive_origin");
  start();
  const created = await ingress.handle(connection, request(2, "desktop_reminders_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
    operations: [{ type: "create", text: "From Main" }] }));
  assert.equal(created.success, true);
  const read = await ingress.handle(connection, request(3, "desktop_reminders_read", {}));
  const body = payload(read);
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].text, "From Main");
  assert.equal(body.items[0].source, "main");
  const replay = await ingress.handle(connection, request(4, "desktop_reminders_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
    operations: [{ type: "create", text: "From Main" }] }));
  assert.equal(payload(replay).replayed, true);
  assert.equal(payload(replay).revision, payload(created).revision);
});

test("tool path refuses stale, cross-chat and forged-scope writes", async t => {
  const { ingress, connection, start, request } = ingressFixture(t);
  start();
  const created = await ingress.handle(connection, request(1, "desktop_reminders_update", {
    expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
    operations: [{ type: "create", text: "first" }] }));
  const stale = await ingress.handle(connection, request(2, "desktop_reminders_update", {
    expectedGeneration: payload(created).generation, expectedRevision: 0, operationId: "op-2",
    operations: [{ type: "create", text: "stale" }] }));
  assert.equal(payload(stale).code, "revision_conflict");
  const crossChat = await ingress.handle(connection, request(3, "desktop_reminders_read", {}, "root-b"));
  assert.equal(payload(crossChat).code, "inactive_origin");
  const forged = await ingress.handle(connection, request(4, "desktop_reminders_update", {
    expectedGeneration: payload(created).generation, expectedRevision: 1, operationId: "op-3",
    operations: [{ type: "create", text: "wrong chat" }], rootTask: "root-b" }));
  assert.equal(payload(forged).code, "invalid_request");
});

function ownerFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-reminders-owner-"));
  t.after(() => {
    assert.equal(path.dirname(base), os.tmpdir());
    fs.rmSync(base, { recursive: true, force: true });
  });
  const stateRoot = path.join(base, "state");
  const listeners = new Set();
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => { if (connection.disposed) throw Error("disconnected"); },
    registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    async readThread(threadId) {
      if (threadId !== "root" && threadId !== "root-b") return null;
      return { ...rootThread, id: threadId, sessionId: threadId };
    },
  };
  const installed = installTaskListHost({ root: stateRoot, profile: "desktop-profile",
    getConnection: () => connection });
  t.after(() => installed.uninstall());
  return { installed };
}

test("owner archive and restore stay scoped to the selected Desktop chat", async t => {
  const { installed } = ownerFixture(t);
  const create = async (threadId, text) => installed.mutateReminders({ threadId, input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "archive-create",
    operations: [{ type: "create", text }],
  } });
  const created = await create("root", "Reminder in the selected chat");
  await create("root-b", "Reminder in the other chat");
  await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: created.generation, expectedRevision: created.revision, operationId: "archive-move",
    operations: [{ type: "archive-all" }],
  } });
  const archived = await installed.readRemindersSnapshot({ threadId: "root" });
  assert.equal(archived.items.length, 0);
  assert.equal(archived.archivedItems[0].text, "Reminder in the selected chat");
  const other = await installed.readRemindersSnapshot({ threadId: "root-b" });
  assert.equal(other.items[0].text, "Reminder in the other chat");
  assert.equal(other.archivedItems, undefined);
  await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: archived.generation, expectedRevision: archived.revision, operationId: "archive-restore",
    operations: [{ type: "restore", itemId: archived.archivedItems[0].id }],
  } });
  const restored = await installed.readRemindersSnapshot({ threadId: "root" });
  assert.equal(restored.items[0].text, "Reminder in the selected chat");
  assert.equal(restored.archivedItems, undefined);
});

test("owner CRUD operates on the explicitly selected root across two chats", async t => {
  const { installed } = ownerFixture(t);
  const created = await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "owner-1",
    operations: [{ type: "create", text: "From owner" }] } });
  assert.equal(created.revision, 1);
  const other = await installed.mutateReminders({ threadId: "root-b", input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "owner-b",
    operations: [{ type: "create", text: "Other chat" }] } });
  assert.equal(other.revision, 1);
  const snap = await installed.readRemindersSnapshot({ threadId: "root" });
  assert.equal(snap.items[0].source, "owner");
  assert.equal(snap.items[0].text, "From owner");
  const edited = await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: snap.generation, expectedRevision: 1, operationId: "owner-edit",
    operations: [{ type: "update", itemId: snap.items[0].id, text: "Edited by owner" }] } });
  assert.equal(edited.revision, 2);
  assert.equal((await installed.readRemindersSnapshot({ threadId: "root" })).items[0].source, "owner");
  const reset = await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: edited.generation, expectedRevision: 2, operationId: "owner-reset",
    operations: [{ type: "reset" }] } });
  assert.equal(reset.revision, 3);
  assert.equal((await installed.readRemindersSnapshot({ threadId: "root" })).items.length, 0);
  // Reset clears only the selected chat; the other chat keeps its list.
  const kept = await installed.readRemindersSnapshot({ threadId: "root-b" });
  assert.equal(kept.items.length, 1);
  assert.equal(kept.items[0].text, "Other chat");
  assert.equal(kept.items[0].source, "owner");
});

test("per-chat revision guards refuse stale and wrong-chat writes", async t => {
  const { installed } = ownerFixture(t);
  const a = await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "guard-a",
    operations: [{ type: "create", text: "in A" }] } });
  const b = await installed.mutateReminders({ threadId: "root-b", input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "guard-b",
    operations: [{ type: "create", text: "in B" }] } });
  // Stale expected revision for the selected chat is refused.
  await assert.rejects(installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "guard-stale-a",
    operations: [{ type: "create", text: "stale" }] } }),
    error => error?.code === "revision_conflict");
  // A row id from root-b does not exist in root-a: item_not_found.
  const onlyId = (await installed.readRemindersSnapshot({ threadId: "root-b" })).items[0].id;
  await assert.rejects(installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: a.generation, expectedRevision: a.revision, operationId: "guard-cross",
    operations: [{ type: "delete", itemId: onlyId }] } }),
    error => error?.code === "item_not_found");
  // Forged attribution in the input is rejected outright.
  await assert.rejects(installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: a.generation, expectedRevision: a.revision, operationId: "guard-forge",
    operations: [{ type: "create", text: "hi", source: "main" }] } }),
    error => error?.code === "invalid_operations");
  assert.equal(b.revision, 1);
});

test("actual MCP dispatch carries both reminders tools through the peer witness", async t => {
  // Drives the real app-server MCP call path (handleMcp with an observed
  // item/started and a live peer lease), not a registration-only check.
  // Before VALUE_CODES listed the tools, the observed item threw inside the
  // replay index and every call was refused as mcp_source_unverified.
  const mcpFixture = (t) => ingressFixture(t, async (_request, peer) => {
    assert.equal(peer.hostId, "local");
    return { assertCurrent() {}, release() {} };
  });
  const started = (connection, input) => {
    const p = input.params;
    connection.emit({ method: "item/started", params: { threadId: p.threadId, turnId: p.turnId,
      item: { id: p.callId, type: "mcpToolCall", server: "codex_app", tool: p.tool,
        status: "inProgress", arguments: p.arguments } } });
  };
  const mcpRequest = input => ({ callerSource: "codex", hostId: "local", params: input.params });

  // desktop_reminders_update via MCP stamps main.
  {
    const { ingress, connection, start, request } = mcpFixture(t);
    start();
    const create = request(10, "desktop_reminders_update", {
      expectedGeneration: null, expectedRevision: 0, operationId: "mcp-create",
      operations: [{ type: "create", text: "Via MCP" }] });
    started(connection, create);
    const created = await ingress.handleMcp(() => connection, mcpRequest(create), new AbortController().signal);
    assert.equal(created.success, true);
    assert.equal(payload(created).ok, true);
    assert.equal(payload(created).revision, 1);
    // desktop_reminders_read via the same witnessed path reads it back.
    const read = request(11, "desktop_reminders_read", {});
    started(connection, read);
    const body = payload(await ingress.handleMcp(() => connection, mcpRequest(read), new AbortController().signal));
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0].text, "Via MCP");
    assert.equal(body.items[0].source, "main");
  }
  // An unwitnessed peer is still refused (witness required, not bypassed).
  {
    const { ingress, connection, start, request } = ingressFixture(t);
    start();
    const input = request(20, "desktop_reminders_read", {});
    started(connection, input);
    const refused = payload(await ingress.handleMcp(() => connection, mcpRequest(input), new AbortController().signal));
    assert.equal(refused.code, "mcp_peer_unverified");
  }
  // A forged argument after observation is refused as arguments_mismatch.
  {
    const { ingress, connection, start, request } = mcpFixture(t);
    start();
    const observed = request(21, "desktop_reminders_update", {
      expectedGeneration: null, expectedRevision: 0, operationId: "mcp-observed",
      operations: [{ type: "create", text: "Observed" }] });
    started(connection, observed);
    const forged = mcpRequest({ ...observed, params: { ...observed.params,
      arguments: { ...observed.params.arguments, operations: [{ type: "create", text: "Forged" }] } } });
    const refused = payload(await ingress.handleMcp(() => connection, forged, new AbortController().signal));
    assert.equal(refused.code, "mcp_source_unverified");
    assert.equal(refused.reason, "arguments_mismatch");
  }
});

test("owner routes refuse foreign connections and non-root threads", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-reminders-owner-refuse-"));
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); });
  const stateRoot = path.join(base, "state");
  const local = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    async readThread(threadId) { return { ...rootThread, id: threadId, sessionId: threadId }; },
  };
  const installed = installTaskListHost({ root: stateRoot, profile: "desktop-profile",
    getConnection: () => local });
  t.after(() => installed.uninstall());
  // Foreign (non-local) connection refuses even for a well-formed root id.
  const foreign = { ...local, hostId: "ssh-1", isLocalAppServerConnection: () => false };
  await assert.rejects(installed.readRemindersSnapshot({ threadId: "root", connection: foreign }),
    error => error?.code === "unsupported_origin");
  await assert.rejects(installed.mutateReminders({ threadId: "root", connection: foreign, input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "foreign",
    operations: [{ type: "create", text: "no" }] } }),
    error => error?.code === "unsupported_origin");
  // A non-root thread (child) refuses on both routes (root-shape proof).
  const childConnection = { ...local, async readThread(threadId) {
    return { ...rootThread, id: threadId, sessionId: threadId, parentThreadId: "root" };
  } };
  await assert.rejects(installed.readRemindersSnapshot({ threadId: "root", connection: childConnection }),
    error => error?.code === "unsupported_origin");
  await assert.rejects(installed.mutateReminders({ threadId: "root", connection: childConnection, input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "child",
    operations: [{ type: "create", text: "no" }] } }),
    error => error?.code === "unsupported_origin");
  // Disposed connection refuses too.
  const gone = { ...local, disposed: true };
  await assert.rejects(installed.readRemindersSnapshot({ threadId: "root", connection: gone }),
    error => error?.code === "unsupported_origin");
});

test("owner reads refuse unknown chats and stale revisions", async t => {
  const { installed } = ownerFixture(t);
  await assert.rejects(installed.readRemindersSnapshot({ threadId: "missing" }),
    error => error?.code === "unsupported_origin");
  const created = await installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "x-1",
    operations: [{ type: "create", text: "hello" }] } });
  assert.equal(created.revision, 1);
  await assert.rejects(installed.mutateReminders({ threadId: "root", input: {
    expectedGeneration: null, expectedRevision: 0, operationId: "x-2",
    operations: [{ type: "create", text: "stale" }] } }),
    error => error?.code === "revision_conflict");
});

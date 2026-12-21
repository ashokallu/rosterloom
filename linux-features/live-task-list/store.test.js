"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createTaskListStore } = require("./store.js");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-list-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^codex-task-list-test-/);
    fs.rmSync(root, { recursive: true, force: false });
  });
  return { root, store: createTaskListStore(root), scope: { profile: "profile-a", rootTask: "root-a" } };
}
const live = () => {};
const add = (operationId, text, expectedGeneration = null, expectedRevision = 0) => ({
  expectedGeneration, expectedRevision, operationId, operations: [{ type: "add", text }],
});
const code = expected => error => error?.code === expected;

test("an ACP task link survives task updates and can be replaced or cleared", t => {
  const { root, store, scope } = fixture(t);
  const childId = `ct_${"a".repeat(32)}`;
  const nextChildId = `ct_${"b".repeat(32)}`;
  const first = store.update(scope, live, add("linked-assignment", "Investigate the issue"));
  const [itemId] = first.addedIds;
  const reopened = createTaskListStore(root);
  const update = (expectedRevision, operationId, fields) => reopened.update(scope, live, {
    expectedGeneration: first.generation, expectedRevision, operationId,
    operations: [{ type: "update", itemId, ...fields }],
  });
  update(first.revision, "bind-session", { acpChildId: childId, acpAgent: "codex-acp", acpRole: "workhorse" });
  update(first.revision + 1, "record-progress", { status: "in_progress" });
  assert.equal(reopened.read(scope, live).items[0].acpChildId, childId);
  assert.equal(reopened.read(scope, live).items[0].acpRole, "workhorse");
  assert.throws(() => update(first.revision + 2, "invalid-link", { acpChildId: "provider-session" }),
    code("invalid_operations"));
  update(first.revision + 2, "replace-session", { acpChildId: nextChildId });
  const replacement = createTaskListStore(root).read(scope, live).items[0];
  assert.equal(replacement.acpChildId, nextChildId);
  assert.equal(replacement.acpRole, undefined);
  assert.equal(replacement.acpAgent, undefined);
  update(first.revision + 3, "clear-session", { acpChildId: null });
  assert.equal(reopened.read(scope, live).items[0].acpChildId, undefined);
});

test("Desktop task timestamps follow edits, completion, reopening and replay", t => {
  const { store, scope } = fixture(t);
  const first = store.update(scope, live, add("dated-task", "Record the result"));
  const get = () => store.read(scope, live).items[0];
  const initial = get();
  assert.equal(new Date(initial.createdAt).toISOString(), initial.createdAt);
  assert.equal(initial.createdAt, initial.updatedAt);
  assert.equal(initial.completedAt, undefined);

  const change = (revision, operationId, fields) => ({
    expectedGeneration: first.generation, expectedRevision: revision, operationId,
    operations: [{ type: "update", itemId: initial.id, ...fields }],
  });
  const completion = change(first.revision, "complete-dated-task", { status: "completed" });
  const second = store.update(scope, live, completion);
  const done = get();
  assert.equal(done.createdAt, initial.createdAt);
  assert.ok(done.updatedAt >= initial.updatedAt);
  assert.equal(done.completedAt, done.updatedAt);
  assert.equal(store.update(scope, live, completion).revision, second.revision);
  assert.deepEqual(get(), done);

  const third = store.update(scope, live, change(second.revision, "correct-completed-task", { text: "Record the verified result" }));
  assert.equal(get().completedAt, done.completedAt);
  const fourth = store.update(scope, live, change(third.revision, "reopen-dated-task", { status: "in_progress" }));
  assert.equal(get().completedAt, undefined);
  assert.equal(get().createdAt, initial.createdAt);
  assert.throws(() => store.update(scope, live, change(fourth.revision, "caller-timestamp", { completedAt: initial.createdAt })),
    code("invalid_operations"));
});

test("the Desktop task summary filters recorded roles before paginating and reads an exact item", t => {
  const { store, scope } = fixture(t);
  const output = store.update(scope, live, {
    expectedGeneration: null, expectedRevision: 0, operationId: "filter-role-tasks",
    operations: [
      { type: "add", text: "Workhorse mentioned in the task title", acpRole: "investigator",
        acpAgent: "claude-code", acpChildId: `ct_${"a".repeat(32)}` },
      { type: "add", text: "Resolve checkout issue " + "x".repeat(300), acpRole: "workhorse",
        acpAgent: "codex-acp", acpChildId: `ct_${"b".repeat(32)}` },
      { type: "add", text: "Review patch application", acpRole: "workhorse",
        acpAgent: "claude-code", acpChildId: `ct_${"c".repeat(32)}` },
    ],
  });
  const summary = { view: "summary", roles: ["workhorse"], limit: 1 };
  const first = store.read(scope, live, summary);
  assert.equal(first.totalMatching, 2);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.items[0].id, output.addedIds[1]);
  assert.equal(first.items[0].text.length, 180);
  assert.equal(first.items[0].textTruncated, true);
  const second = store.read(scope, live, { ...summary, offset: first.nextOffset });
  assert.equal(second.items[0].id, output.addedIds[2]);
  const combined = store.read(scope, live, { ...summary, statuses: ["pending"], agentKinds: ["codex-acp"],
    query: "checkout", updatedAfterMs: Date.parse(first.items[0].updatedAt) });
  assert.equal(combined.totalMatching, 1);
  const exact = store.read(scope, live, { itemId: first.items[0].id });
  assert.ok(exact.items[0].text.length > first.items[0].text.length);
});

test("owner handoffs and reported work location survive reopen and idempotent retries", t => {
  const { root, store, scope } = fixture(t);
  const first = store.update(scope, live, { expectedGeneration: null, expectedRevision: 0, operationId: "ownership-add",
    operations: [{ type: "add", text: "Implement", owner: "Claude Haiku", workLocation: "isolated-worktree" }] });
  const handoff = { expectedGeneration: first.generation, expectedRevision: 1, operationId: "ownership-handoff",
    operations: [{ type: "update", itemId: first.addedIds[0], owner: "Main", handoffKind: "takeover", workLocation: "main-checkout" }] };
  const second = store.update(scope, live, handoff);
  assert.equal(store.update(scope, live, handoff).revision, second.revision);
  const commit = "a".repeat(40);
  const third = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 2,
    operationId: "ownership-complete", operations: [{ type: "update", itemId: first.addedIds[0], status: "completed",
      workLocation: "committed", commit, completionOrigin: "after-handoff" }] });
  const item = createTaskListStore(root).read(scope, live).items[0];
  assert.equal(item.owner, "Main"); assert.equal(item.workLocation, "committed"); assert.equal(item.commit, commit);
  assert.equal(item.completionOrigin, "after-handoff");
  assert.deepEqual(item.handoffs, [{ from: "Claude Haiku", to: "Main", kind: "takeover" }]);
  assert.throws(() => store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: third.revision,
    operationId: "ownership-invalid", operations: [{ type: "update", itemId: item.id, workLocation: "main-checkout", commit }] }), code("invalid_operations"));
  assert.equal(store.read(scope, live).revision, third.revision);
});

test("durable rows retain their identity through edits, ordering, paging and reopening", t => {
  const { root, store, scope } = fixture(t);
  const first = store.update(scope, live, { ...add("one", "Prepare Δ\n日本語"),
    operations: [{ type: "add", text: "Prepare Δ\n日本語" }, { type: "add", text: "Review" }] });
  assert.equal(first.revision, 1);
  assert.equal(first.addedIds.length, 2);
  assert.notEqual(first.addedIds[0], first.addedIds[1]);
  const changed = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 1,
    operationId: "two", operations: [
      { type: "update", itemId: first.addedIds[0], text: "Prepare ✅", status: "in_progress" },
      { type: "move", itemId: first.addedIds[1], afterId: null },
    ] });
  assert.equal(changed.revision, 2);
  const reopened = createTaskListStore(root), page = reopened.read(scope, live, { limit: 1 });
  assert.equal(page.generation, first.generation);
  assert.equal(page.revision, 2);
  assert.equal(page.complete, false);
  assert.equal(page.nextOffset, 1);
  assert.deepEqual(page.items.map(({ createdAt, updatedAt, ...item }) => item),
    [{ id: first.addedIds[1], text: "Review", status: "pending" }]);
  const last = reopened.read(scope, live, { offset: page.nextOffset, limit: 1 });
  assert.equal(last.nextOffset, null);
  assert.equal(last.complete, false);
  assert.deepEqual(last.items.map(({ createdAt, updatedAt, ...item }) => item),
    [{ id: first.addedIds[0], text: "Prepare ✅", status: "in_progress" }]);
  assert.equal(reopened.read(scope, live).complete, true);
  assert.deepEqual(reopened.read({ profile: "profile-a", rootTask: "other-root" }, live).items, []);
  assert.deepEqual(reopened.read({ profile: "profile-b", rootTask: "root-a" }, live).items, []);
});

test("retries return the durable receipt while conflicting reuse and stale writes fail", t => {
  const { root, store, scope } = fixture(t), request = add("same-operation", "Keep this draft");
  const first = store.update(scope, live, request);
  const again = createTaskListStore(root).update(scope, live, request);
  assert.deepEqual(again, { ...first, replayed: true });
  assert.throws(() => store.update(scope, live, add("same-operation", "Different text")), code("operation_conflict"));
  assert.throws(() => store.update(scope, live, add("new-operation", "Stale")), code("revision_conflict"));
  assert.deepEqual(store.read(scope, live).items.map(item => item.text), ["Keep this draft"]);
});

test("history limits preserve reads and exact retries while refusing new writes", t => {
  const { root, scope } = fixture(t);
  const store = createTaskListStore(root, { maxHistory: 2 });
  const request = add("first", "Retained");
  const first = store.update(scope, live, request);
  const second = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 1,
    operationId: "second", operations: [{ type: "update", itemId: first.addedIds[0], status: "completed" }] });
  assert.equal(second.revision, 2);
  assert.deepEqual(store.update(scope, live, request), { ...first, replayed: true });
  assert.equal(store.read(scope, live).items[0].status, "completed");
  assert.throws(() => store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 2,
    operationId: "third", operations: [{ type: "update", itemId: first.addedIds[0], status: "pending" }] }), code("history_limit"));
  assert.equal(store.read(scope, live).revision, 2);
});

test("the archive byte budget refuses compaction without losing the current list", t => {
  const { root, scope } = fixture(t);
  const store = createTaskListStore(root, { maxArchiveBytes: 1 });
  const first = store.update(scope, live, add("first", "Retained"));
  const recordPath = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  for (let revision = 2; revision <= 4096; revision++) record.receipts.push({
    operationId: `earlier-${revision}`, fingerprint: "0".repeat(64), revision, addedIds: [],
  });
  record.revision = 4096;
  fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
  assert.throws(() => store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 4096,
    operationId: "next", operations: [{ type: "update", itemId: first.addedIds[0], status: "completed" }] }), code("history_limit"));
  assert.equal(store.read(scope, live).revision, 4096);
  assert.equal(store.read(scope, live).items[0].text, "Retained");
  assert.equal(fs.readdirSync(root).some(name => name.endsWith(".receipts")), false);
});

test("crash leftovers are reclaimed only for the current private scope", t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("first", "Retained"));
  const name = fs.readdirSync(root).find(entry => entry.endsWith(".json")).slice(0, -5);
  const stale = path.join(root, `${name}.${"a".repeat(32)}.tmp`);
  const unrelated = path.join(root, `${"b".repeat(64)}.${"c".repeat(32)}.tmp`);
  const lock = path.join(root, `${name}.lock`);
  const deadOwner = () => fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647 }), { mode: 0o600 });
  fs.writeFileSync(stale, "partial", { mode: 0o600 });
  fs.writeFileSync(unrelated, "keep", { mode: 0o600 });
  deadOwner();
  assert.equal(store.read(scope, live).items[0].text, "Retained");
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "keep");
  const receipt = path.join(root, `${name}.${"d".repeat(32)}.receipt-tmp`);
  const dead = path.join(root, `${name}.${"e".repeat(32)}.owner`);
  const alive = path.join(root, `${name}.${"f".repeat(32)}.owner`);
  fs.writeFileSync(stale, "unpublished", { mode: 0o600 });
  fs.writeFileSync(receipt, "unpublished page", { mode: 0o600 });
  fs.writeFileSync(dead, JSON.stringify({ pid: 2147483647, temporary: path.basename(dead) }), { mode: 0o600 });
  fs.writeFileSync(alive, JSON.stringify({ pid: process.pid, temporary: path.basename(alive) }), { mode: 0o600 });
  assert.equal(store.read(scope, live).items[0].text, "Retained");
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(receipt), false);
  assert.equal(fs.existsSync(dead), false);
  assert.equal(fs.existsSync(alive), true, "a potentially live unpublished owner is preserved");
  fs.symlinkSync(unrelated, stale);
  deadOwner();
  assert.throws(() => store.read(scope, live), code("unsafe_state"));
  assert.equal(fs.readFileSync(unrelated, "utf8"), "keep");
  assert.equal(fs.lstatSync(stale).isSymbolicLink(), true);
});

test("receipt compaction keeps old retries and continues after the original limit", t => {
  const { root, store, scope } = fixture(t), firstRequest = add("first", "Retained item");
  const first = store.update(scope, live, firstRequest);
  const recordPath = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  for (let revision = 2; revision <= 4096; revision++) record.receipts.push({
    operationId: `earlier-${revision}`, fingerprint: "0".repeat(64), revision, addedIds: [],
  });
  record.revision = 4096;
  fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
  const next = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 4096,
    operationId: "after-compaction", operations: [{ type: "update", itemId: first.addedIds[0], status: "completed" }] });
  assert.equal(next.revision, 4097);
  assert.deepEqual(store.update(scope, live, firstRequest), { ...first, replayed: true });
  assert.throws(() => store.update(scope, live, add("first", "Different")), code("operation_conflict"));
  assert.equal(createTaskListStore(root).read(scope, live).items[0].status, "completed");
  const compacted = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.equal(compacted.version, 2);
  assert.equal(compacted.receiptArchive.lastRevision, 4096);
  assert.equal(compacted.receipts.length, 1);
  for (let revision = 4098; revision <= 8192; revision++) compacted.receipts.push({
    operationId: `later-${revision}`, fingerprint: "1".repeat(64), revision, addedIds: [],
  });
  compacted.revision = 8192;
  fs.writeFileSync(recordPath, JSON.stringify(compacted), { mode: 0o600 });
  const afterSecondPage = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 8192,
    operationId: "after-second-compaction", operations: [{ type: "update", itemId: first.addedIds[0], status: "pending" }] });
  assert.equal(afterSecondPage.revision, 8193);
  assert.deepEqual(store.update(scope, live, firstRequest), { ...first, replayed: true });
  assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".receipts")).length, 2);
  const archive = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".receipts")));
  fs.writeFileSync(archive, "tampered", { mode: 0o600 });
  assert.throws(() => store.read(scope, live), code("corrupt_state"));
  assert.throws(() => store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 8193,
    operationId: "after-tamper", operations: [{ type: "update", itemId: first.addedIds[0], status: "completed" }] }),
  code("corrupt_state"));
  assert.equal(fs.readFileSync(archive, "utf8"), "tampered");
});

test("a crash during receipt-page publication permits a safe retry", async t => {
  const { root, store, scope } = fixture(t), first = store.update(scope, live, add("first", "Retained"));
  const recordPath = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  for (let revision = 2; revision <= 4096; revision++) record.receipts.push({
    operationId: `earlier-${revision}`, fingerprint: "0".repeat(64), revision, addedIds: [],
  });
  record.revision = 4096;
  fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
  const request = { expectedGeneration: first.generation, expectedRevision: 4096, operationId: "retry-after-crash",
    operations: [{ type: "update", itemId: first.addedIds[0], status: "completed" }] };
  const script = `
const fs = require("node:fs"), original = fs.linkSync;
fs.linkSync = (source, target) => {
  original(source, target);
  if (String(target).endsWith(".receipts")) {
    process.send("page-linked");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
};
const store = require(${JSON.stringify(path.join(__dirname, "store.js"))}).createTaskListStore(process.argv[1]);
store.update(JSON.parse(process.argv[2]), () => {}, JSON.parse(process.argv[3]));
`;
  const child = require("node:child_process").spawn(process.execPath,
    ["-e", script, root, JSON.stringify(scope), JSON.stringify(request)], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  await new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); });
  child.kill("SIGKILL");
  await new Promise(resolve => child.once("exit", resolve));
  assert.equal(store.read(scope, live).revision, 4096);
  assert.equal(store.update(scope, live, request).revision, 4097);
  assert.equal(store.read(scope, live).items[0].status, "completed");
  assert.deepEqual(store.update(scope, live, add("first", "Retained")), { ...first, replayed: true });
  assert.equal(fs.readdirSync(root).some(name => name.endsWith(".receipt-tmp")), false);
});

test("receipt compaction also prevents the byte limit from freezing updates", t => {
  const { root, store, scope } = fixture(t), first = store.update(scope, live, add("first", "Retained"));
  const recordPath = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  const threshold = 4 * 1024 * 1024 - 4096;
  let size = Buffer.byteLength(JSON.stringify(record));
  while (size <= threshold) {
    const revision = record.revision + 1;
    const receipt = { operationId: `large-${revision}`, fingerprint: "0".repeat(64), revision,
      addedIds: Array.from({ length: 64 }, (_, index) => (revision * 64 + index).toString(16).padStart(32, "0")) };
    size += 1 + Buffer.byteLength(JSON.stringify(receipt)) + String(revision).length - String(record.revision).length;
    record.revision = revision;
    record.receipts.push(receipt);
  }
  assert.ok(record.receipts.length < 4096);
  assert.equal(Buffer.byteLength(JSON.stringify(record)), size);
  assert.ok(size < 4 * 1024 * 1024);
  fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
  const result = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: record.revision,
    operationId: "after-byte-compaction", operations: [{ type: "update", itemId: first.addedIds[0], status: "completed" }] });
  assert.equal(result.revision, record.revision + 1);
  assert.equal(store.read(scope, live).items[0].status, "completed");
});

test("an invalid later operation rejects the entire batch", t => {
  const { store, scope } = fixture(t), first = store.update(scope, live, add("one", "Original"));
  assert.throws(() => store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 1,
    operationId: "bad-batch", operations: [
      { type: "update", itemId: first.addedIds[0], text: "Must not be published" },
      { type: "remove", itemId: "0".repeat(32) },
    ] }), code("item_not_found"));
  assert.equal(store.read(scope, live).revision, 1);
  assert.equal(store.read(scope, live).items[0].text, "Original");
  assert.throws(() => store.update(scope, live, { ...add("bad-unicode", "\ud800"),
    expectedGeneration: first.generation, expectedRevision: 1 }), code("invalid_operations"));
  assert.throws(() => store.update(scope, live, { ...add("empty", " "),
    expectedGeneration: first.generation, expectedRevision: 1 }), code("invalid_operations"));
});

test("item and state limits reject additions without partially changing the list", t => {
  const { store, scope } = fixture(t);
  const batch = (offset) => Array.from({ length: 64 }, (_, index) => ({ type: "add", text: `Item ${offset + index}` }));
  const first = store.update(scope, live, { expectedGeneration: null, expectedRevision: 0, operationId: "batch-1", operations: batch(0) });
  const second = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 1, operationId: "batch-2", operations: batch(64) });
  // 128 items (the previous cap) remain readable and updatable.
  assert.equal(store.read(scope, live, { limit: 128 }).items.length, 128);
  const third = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 2, operationId: "batch-3", operations: batch(128) });
  const fourth = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: 3, operationId: "batch-4", operations: batch(192) });
  let last = fourth;
  for (let revision = 4; revision < 8; revision++) {
    last = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: revision,
      operationId: "batch-" + (revision + 1), operations: batch(revision * 64) });
  }
  const firstPage = store.read(scope, live, { limit: 256 });
  assert.equal(firstPage.items.length, 256);
  assert.equal(firstPage.nextOffset, 256);
  assert.equal(firstPage.complete, false);
  const secondPage = store.read(scope, live, { offset: 256, limit: 256 });
  assert.equal(secondPage.items.length, 256);
  assert.equal(secondPage.nextOffset, null);
  assert.equal(secondPage.complete, false);
  assert.equal(store.read(scope, live, { offset: 128, limit: 128 }).items.length, 128);
  assert.equal(store.read(scope, live, { offset: 384, limit: 128 }).items.length, 128);
  assert.equal(firstPage.revision, last.revision);
  assert.equal(secondPage.revision, last.revision);
  // One beyond the 512 cap is refused without partially changing the list.
  assert.throws(() => store.update(scope, live, add("overflow", "One too many", first.generation, 8)), code("item_limit"));
  assert.equal(store.read(scope, live, { offset: 0, limit: 256 }).items.length, 256);
  assert.equal(store.read(scope, live).revision, last.revision);
  // The wire page cap stays at 256; a 512-row list is read through pages.
  assert.throws(() => store.read(scope, live, { limit: 257 }), code("invalid_page"));
  assert.throws(() => store.read(scope, live, { limit: 512 }), code("invalid_page"));
  assert.throws(() => store.read(scope, live, { limit: 0 }), code("invalid_page"));
  const other = { ...scope, rootTask: "large-text" };
  assert.throws(() => store.update(other, live, { expectedGeneration: null, expectedRevision: 0, operationId: "oversize",
    operations: Array.from({ length: 64 }, () => ({ type: "add", text: "x".repeat(1100) })) }), code("invalid_operations"));
  assert.equal(store.read(other, live).revision, 0);
});

test("the persisted item byte budget still rejects large rows below the request and count caps", t => {
  const { store, scope } = fixture(t);
  const operations = count => Array.from({ length: count }, () => ({ type: "add", text: "x".repeat(2048) }));
  let generation = null;
  for (let batch = 0; batch < 8; batch++) {
    const result = store.update(scope, live, { expectedGeneration: generation, expectedRevision: batch,
      operationId: `large-batch-${batch}`, operations: operations(30) });
    generation = result.generation;
  }
  assert.throws(() => store.update(scope, live, { expectedGeneration: generation, expectedRevision: 8,
    operationId: "large-batch-overflow", operations: operations(16) }), code("state_limit"));
  const snapshot = store.read(scope, live, { limit: 256 });
  assert.equal(snapshot.items.length, 240);
  assert.equal(snapshot.revision, 8);
  assert.equal(snapshot.complete, true);
  const itemContentBytes = Buffer.byteLength(JSON.stringify(snapshot.items
    .map(({ createdAt, updatedAt, completedAt, ...item }) => item)));
  assert.ok(itemContentBytes <= 512 * 1024);
});

test("assignment storage has a larger envelope without changing native list limits", t => {
  const { root, store, scope } = fixture(t);
  const text = "x".repeat(2049);
  assert.throws(() => store.update(scope, live, add("native-long", text)), code("invalid_operations"));
  const assignment = createTaskListStore(root, { kind: "assignment" });
  assert.throws(() => assignment.update(scope, live, add("wrong-scope", text)), code("invalid_authority"));
  const ownScope = { ...scope, rootTask: `acp-assignment:${"a".repeat(64)}` };
  assert.equal(assignment.update(ownScope, live, add("assignment-long", text)).revision, 1);
  assert.equal(assignment.read(ownScope, live).items[0].text, text);
  assert.throws(() => createTaskListStore(root, { kind: "unknown" }), code("invalid_store_kind"));
});

test("turn retirement immediately before publication leaves no mutation and permits a fresh request", t => {
  const { root, store, scope } = fixture(t);
  let checks = 0;
  assert.throws(() => store.update(scope, () => { if (++checks === 3) throw Error("retired"); }, add("one", "Sensitive")), /retired/);
  assert.equal(checks, 3);
  assert.deepEqual(fs.readdirSync(root).filter(name => !name.endsWith(".flock")), []);
  assert.equal(store.read(scope, live).revision, 0);
  assert.equal(store.update(scope, live, add("one", "Sensitive")).revision, 1);
});

test("an asynchronous lifetime check cannot authorize a synchronous commit", t => {
  const { root, store, scope } = fixture(t);
  assert.throws(() => store.update(scope, async () => true, add("one", "Must not publish")), code("invalid_authority"));
  assert.deepEqual(fs.readdirSync(root), []);
});

test("an ambiguous completed rename recovers its exact record and replays without a second update", t => {
  const { root, store, scope } = fixture(t), originalRename = fs.renameSync;
  fs.renameSync = (source, destination) => { originalRename(source, destination); throw Error("lost publication result"); };
  try { assert.throws(() => store.update(scope, live, add("one", "Once")), code("publication_uncertain")); }
  finally { fs.renameSync = originalRename; }
  assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".json")).length, 1);
  assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".lock")).length, 1);
  const recovered = store.read(scope, live);
  assert.equal(recovered.revision, 1);
  assert.equal(recovered.items.length, 1);
  const replay = store.update(scope, live, add("one", "Once"));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.addedIds, [recovered.items[0].id]);
});

test("a transient post-rename fsync failure recovers in the same live store", t => {
  const { root, store, scope } = fixture(t);
  const originalRename = fs.renameSync, originalFsync = fs.fsyncSync;
  let renamed = false, failDirectorySync = true;
  fs.renameSync = (...args) => { const result = originalRename(...args); renamed = true; return result; };
  fs.fsyncSync = fd => {
    if (renamed && failDirectorySync && fs.fstatSync(fd).isDirectory()) throw Object.assign(Error("disk busy"), { code: "EIO" });
    return originalFsync(fd);
  };
  try {
    assert.throws(() => store.update(scope, live, add("one", "Once")), code("publication_uncertain"));
    assert.throws(() => store.read(scope, live), code("reconciliation_required"));
    failDirectorySync = false;
    assert.throws(() => createTaskListStore(root).read(scope, live), code("reconciliation_required"),
      "another store cannot claim this live owner's in-memory proof");
    let checks = 0;
    assert.throws(() => store.read(scope, () => {
      if (++checks === 3) throw Error("authority retired");
    }), code("reconciliation_required"));
    assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".lock")).length, 1,
      "a retired caller cannot release the uncertain lock");
    const recovered = store.read(scope, live);
    assert.equal(recovered.revision, 1);
    assert.equal(recovered.items.length, 1);
    assert.equal(store.update(scope, live, add("one", "Once")).replayed, true);
    assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".lock")).length, 0);
  } finally { fs.renameSync = originalRename; fs.fsyncSync = originalFsync; }
});

test("same-store recovery verifies an uncertain publication after receipt compaction", t => {
  const { root, store, scope } = fixture(t), first = store.update(scope, live, add("first", "Retained"));
  const recordPath = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  for (let revision = 2; revision <= 4096; revision++) record.receipts.push({
    operationId: `prior-${revision}`, fingerprint: "0".repeat(64), revision, addedIds: [],
  });
  record.revision = 4096;
  fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
  const request = { expectedGeneration: first.generation, expectedRevision: 4096,
    operationId: "compacted-uncertain", operations: [{ type: "update", itemId: first.addedIds[0], status: "completed" }] };
  const rename = fs.renameSync;
  fs.renameSync = (source, destination) => {
    rename(source, destination);
    if (path.basename(destination) === path.basename(recordPath))
      throw Error("lost compacted publication result");
  };
  try { assert.throws(() => store.update(scope, live, request), code("publication_uncertain")); }
  finally { fs.renameSync = rename; }
  assert.equal(store.read(scope, live).revision, 4097);
  assert.equal(store.update(scope, live, request).replayed, true);
});

test("a transient lock unlink failure reconciles the published record on the next request", t => {
  const { root, store, scope } = fixture(t), originalUnlink = fs.unlinkSync;
  let failed = false;
  fs.unlinkSync = file => {
    if (!failed && typeof file === "string" && file.endsWith(".lock")) {
      failed = true;
      throw Object.assign(Error("disk busy"), { code: "EIO" });
    }
    return originalUnlink(file);
  };
  try { assert.throws(() => store.update(scope, live, add("one", "Once")), code("publication_uncertain")); }
  finally { fs.unlinkSync = originalUnlink; }
  assert.equal(failed, true);
  assert.equal(store.read(scope, live).revision, 1);
  assert.equal(store.update(scope, live, add("one", "Once")).replayed, true);
  assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".lock")).length, 0);
});

test("same-process recovery refuses changed publication or replacement lock evidence", t => {
  const { root, store, scope } = fixture(t), originalRename = fs.renameSync;
  fs.renameSync = (source, destination) => { originalRename(source, destination); throw Error("lost publication result"); };
  try { assert.throws(() => store.update(scope, live, add("one", "Once")), code("publication_uncertain")); }
  finally { fs.renameSync = originalRename; }
  const file = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, original.replace("Once", "Changed"));
  assert.throws(() => store.read(scope, live), code("reconciliation_required"));
  fs.writeFileSync(file, original);
  const lock = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".lock")));
  const copied = fs.readFileSync(lock);
  fs.renameSync(lock, `${lock}.replaced`);
  fs.writeFileSync(lock, copied, { mode: 0o600 });
  assert.throws(() => store.read(scope, live), code("reconciliation_required"));
});

test("a rename that never published remains held when the record cannot be proven", t => {
  const { store, scope } = fixture(t), originalRename = fs.renameSync;
  fs.renameSync = () => { throw Error("rename was refused"); };
  try { assert.throws(() => store.update(scope, live, add("one", "Never published")), code("publication_uncertain")); }
  finally { fs.renameSync = originalRename; }
  assert.throws(() => store.read(scope, live), code("reconciliation_required"));
});

test("failure to verify a newly created lock holds the task for reconciliation", t => {
  const { root, store, scope } = fixture(t), original = fs.lstatSync;
  fs.lstatSync = (...args) => {
    if (typeof args[0] === "string" && args[0].endsWith(".lock")) throw Error("lost lock identity");
    return original(...args);
  };
  try { assert.throws(() => store.update(scope, live, add("one", "Never written")), code("reconciliation_required")); }
  finally { fs.lstatSync = original; }
  assert.equal(fs.readdirSync(root).filter(name => name.endsWith(".lock")).length, 1);
  assert.throws(() => store.read(scope, live), code("reconciliation_required"));
});

test("corrupt or non-private state is not overwritten", t => {
  const { root, store, scope } = fixture(t), first = store.update(scope, live, add("one", "Original"));
  const file = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  fs.writeFileSync(file, "{not-json", { mode: 0o600 });
  assert.throws(() => store.read(scope, live), code("corrupt_state"));
  assert.throws(() => store.update(scope, live, add("two", "Replacement", first.generation, 1)), code("corrupt_state"));
  assert.equal(fs.readFileSync(file, "utf8"), "{not-json");
  fs.chmodSync(root, 0o755);
  assert.throws(() => createTaskListStore(root), code("unsafe_state"));
});

test("a symlinked record is reported as corrupt and never followed", t => {
  const { root, store, scope } = fixture(t);
  const name = require("node:crypto").createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const target = path.join(root, "unrelated");
  fs.writeFileSync(target, "untouched", { mode: 0o600 });
  fs.symlinkSync(target, path.join(root, name + ".json"));
  assert.throws(() => store.read(scope, live), code("corrupt_state"));
  assert.equal(fs.readFileSync(target, "utf8"), "untouched");
});

test("replacing the verified state directory does not redirect later updates", t => {
  const { root, scope } = fixture(t), stateDir = path.join(root, "state");
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const store = createTaskListStore(stateDir);
  fs.renameSync(stateDir, path.join(root, "original-state"));
  fs.mkdirSync(stateDir, { mode: 0o700 });
  assert.throws(() => store.update(scope, live, add("one", "Not redirected")), code("unsafe_state"));
  assert.deepEqual(fs.readdirSync(stateDir), []);
  assert.deepEqual(fs.readdirSync(path.join(root, "original-state")), []);
});

test("a state directory swapped at publication cannot redirect the write", t => {
  const { root, scope } = fixture(t), stateDir = path.join(root, "state"), originalDir = path.join(root, "original-state");
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const store = createTaskListStore(stateDir), originalRename = fs.renameSync;
  let swapped = false;
  fs.renameSync = (source, destination) => {
    if (!swapped && typeof source === "string" && source.endsWith(".tmp")) {
      swapped = true;
      originalRename(stateDir, originalDir);
      fs.mkdirSync(stateDir, { mode: 0o700 });
    }
    return originalRename(source, destination);
  };
  try { assert.throws(() => store.update(scope, live, add("one", "Not redirected")), code("publication_uncertain")); }
  finally { fs.renameSync = originalRename; }
  assert.equal(swapped, true);
  assert.deepEqual(fs.readdirSync(stateDir), []);
  assert.equal(fs.readdirSync(originalDir).filter(name => name.endsWith(".json")).length, 1);
  assert.equal(fs.readdirSync(originalDir).filter(name => name.endsWith(".lock")).length, 1);
});

test("a state directory swapped while releasing the lock makes the result uncertain", t => {
  const { root, scope } = fixture(t), stateDir = path.join(root, "state"), originalDir = path.join(root, "original-state");
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const store = createTaskListStore(stateDir), originalUnlink = fs.unlinkSync;
  let swapped = false;
  fs.unlinkSync = target => {
    if (!swapped && typeof target === "string" && target.endsWith(".lock")) {
      swapped = true;
      fs.renameSync(stateDir, originalDir);
      fs.mkdirSync(stateDir, { mode: 0o700 });
    }
    return originalUnlink(target);
  };
  try { assert.throws(() => store.update(scope, live, add("one", "Not redirected")), code("publication_uncertain")); }
  finally { fs.unlinkSync = originalUnlink; }
  assert.equal(swapped, true);
  assert.deepEqual(fs.readdirSync(stateDir), []);
  assert.equal(fs.readdirSync(originalDir).filter(name => name.endsWith(".json")).length, 1);
});

test("killed holder recovers on restart without manual removal", async t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Before crash"));
  const crypto = require("node:crypto");
  const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  const { spawn } = require("node:child_process");
  // Real killed holder: a child acquires the lock dir + owner, then exits
  // without releasing (crash). The parent proves the PID is dead, then a
  // fresh store instance (restart) recovers automatically.
  const holderScript = `
const fs = require("node:fs");
const lock = process.argv[1];
fs.mkdirSync(lock, { mode: 0o700 });
const stat = fs.readFileSync("/proc/" + process.pid + "/stat", "utf8");
const start = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19]);
fs.writeFileSync(lock + "/owner.json", JSON.stringify({ pid: process.pid, startTime: start ?? null }), { mode: 0o600 });
process.exit(1);
`;
  const child = spawn(process.execPath, ["-e", holderScript, lock], { stdio: ["ignore", "pipe", "pipe"] });
  const holderPid = child.pid;
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.ok(fs.existsSync(lock), "crashed holder left lock dir");
  const owner = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8"));
  assert.equal(owner.pid, holderPid);
  assert.throws(() => process.kill(holderPid, 0), /ESRCH/u);
  const fresh = createTaskListStore(root);
  const read = fresh.read(scope, live);
  assert.equal(read.items.length, 1);
  assert.equal(read.items[0].text, "Before crash");
  const updated = fresh.update(scope, live, add("two", "After crash", read.generation, read.revision));
  assert.equal(updated.revision, 2);
});

test("still-live holder is never stolen and fails closed", async t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Before live"));
  const crypto = require("node:crypto");
  const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  const { spawn } = require("node:child_process");
  const holderScript = `
const fs = require("node:fs");
const lock = process.argv[1];
fs.mkdirSync(lock, { mode: 0o700 });
const stat = fs.readFileSync("/proc/" + process.pid + "/stat", "utf8");
const start = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19]);
fs.writeFileSync(lock + "/owner.json", JSON.stringify({ pid: process.pid, startTime: start ?? null }), { mode: 0o600 });
process.stdout.write("READY\\n");
setTimeout(() => process.exit(0), 8000);
`;
  const child = spawn(process.execPath, ["-e", holderScript, lock], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("holder did not signal")), 5000);
    child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    child.once("error", reject);
  });
  const inodeBefore = fs.statSync(lock).ino;
  const fresh = createTaskListStore(root);
  assert.throws(() => fresh.read(scope, live), /reconciliation_required/u);
  assert.equal(fs.statSync(lock).ino, inodeBefore, "live lock inode untouched");
  assert.throws(() => fs.mkdirSync(lock, { mode: 0o700 }), /EEXIST/u);
  // Kill the live holder: the next restart recovers without manual removal.
  child.kill("SIGTERM");
  await new Promise(resolve => child.once("exit", resolve));
  const recovered = fresh.read(scope, live);
  assert.equal(recovered.items.length, 1);
});

test("malformed birth evidence for a live owner never releases its lock", t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Before held lock"));
  const name = require("node:crypto").createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  const owner = path.join(lock, "owner.json");
  for (const startTime of [null, "invalid", -1]) {
    fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, startTime }), { mode: 0o600 });
    assert.throws(() => createTaskListStore(root).read(scope, live), /reconciliation_required/u);
    assert.ok(fs.existsSync(lock));
  }
});

test("dead-owner recovery holds the lock until the directory can be synced", t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Durable"));
  const name = require("node:crypto").createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: 2147483647, startTime: 1 }), { mode: 0o600 });
  const original = fs.fsyncSync;
  fs.fsyncSync = fd => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(Error("disk unavailable"), { code: "EIO" });
    return original(fd);
  };
  try {
    assert.throws(() => createTaskListStore(root).read(scope, live), /reconciliation_required/u);
    assert.ok(fs.existsSync(lock), "the dead-owner lock stays held while the durability barrier fails");
  } finally { fs.fsyncSync = original; }
  assert.equal(createTaskListStore(root).read(scope, live).revision, 1);
});

test("a later worker refuses a replaced record after an uncertain publication", t => {
  const { root, scope } = fixture(t);
  const script = `
const fs = require('node:fs');
const { createTaskListStore } = require(process.argv[1]);
const store = createTaskListStore(process.argv[2]);
const scope = JSON.parse(process.argv[3]);
const rename = fs.renameSync;
fs.renameSync = (...args) => { rename(...args); process.exit(71); };
store.update(scope, () => {}, JSON.parse(process.argv[4]));
`;
  const child = require("node:child_process").spawnSync(process.execPath,
    ["-e", script, require.resolve("./store.js"), root, JSON.stringify(scope), JSON.stringify(add("one", "Original"))],
    { encoding: "utf8" });
  assert.equal(child.status, 71, child.stderr);
  const file = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".json")));
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, original.replace("Original", "Changed"));
  assert.throws(() => createTaskListStore(root).read(scope, live), /reconciliation_required/u);
  fs.writeFileSync(file, original);
  const reopened = createTaskListStore(root);
  assert.equal(reopened.read(scope, live).items[0].text, "Original");
  assert.equal(reopened.update(scope, live, add("one", "Original")).replayed, true);
});

test("owner metadata unavailable holds with reconciliation_required and does not age-recover", t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Before crash"));
  const crypto = require("node:crypto");
  const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  // No owner.json (crash before write). An ownerless directory holds:
  // age does not prove a pre-gate writer stopped.
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const fresh = createTaskListStore(root);
  assert.throws(() => fresh.read(scope, live), /reconciliation_required/u);
  // Manual removal allows recovery.
  fs.rmSync(lock, { recursive: true, force: true });
  const read = fresh.read(scope, live);
  assert.equal(read.items.length, 1);
});

test("live legacy holder with an artificially old directory is never removed", async t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Before live legacy"));
  const crypto = require("node:crypto");
  const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  const { spawn } = require("node:child_process");
  // A pre-gate writer that holds an empty ownerless directory and never
  // acquires the kernel gate. Its staleness cannot be proven from age.
  const holderScript = `
const fs = require("node:fs");
fs.mkdirSync(process.argv[1], { mode: 0o700 });
process.stdout.write("READY\\n");
setTimeout(() => process.exit(0), 8000);
`;
  const child = spawn(process.execPath, ["-e", holderScript, lock], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { try { child.kill("SIGTERM"); } catch {} });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("holder did not signal")), 5000);
    child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    child.once("error", reject);
  });
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const inodeBefore = fs.statSync(lock).ino;
  const fresh = createTaskListStore(root);
  assert.throws(() => fresh.read(scope, live), /reconciliation_required/u);
  assert.equal(fs.statSync(lock).ino, inodeBefore, "live legacy lock inode untouched");
  assert.deepEqual(fs.readdirSync(lock), [], "live legacy directory untouched");
  child.kill("SIGTERM");
  await new Promise(resolve => child.once("exit", resolve));
  // Even after the holder exits, an ownerless directory has no stopped-owner
  // proof, so it still holds until removed manually.
  assert.throws(() => fresh.read(scope, live), /reconciliation_required/u);
  fs.rmSync(lock, { recursive: true, force: true });
  assert.equal(fresh.read(scope, live).items.length, 1);
});

test("stale non-empty legacy directory is never deleted", t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Before non-empty"));
  const crypto = require("node:crypto");
  const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, "stray.txt"), "not owner", { mode: 0o600 });
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  const fresh = createTaskListStore(root);
  assert.throws(() => fresh.read(scope, live), /reconciliation_required/u);
  assert.equal(fs.readFileSync(path.join(lock, "stray.txt"), "utf8"), "not owner");
});

test("concurrent recoverers of a dead lock produce one winner and no two writers", async t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Concurrent"));
  const crypto = require("node:crypto");
  const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  const deadPid = 2147483647;
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: deadPid, startTime: 1 }), { mode: 0o600 });
  const { spawn } = require("node:child_process");
  const recoverScript = `
const { createTaskListStore } = require(${JSON.stringify(path.join(__dirname, "store.js"))});
const root = process.argv[1];
const scope = JSON.parse(process.argv[2]);
try {
  const store = createTaskListStore(root);
  const read = store.read(scope, () => {});
  process.stdout.write(JSON.stringify({ ok: true, revision: read.revision, items: read.items.length }) + "\\n");
  process.exit(0);
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, code: e.code || String(e) }) + "\\n");
  process.exit(0);
}
`;
  const scopeJson = JSON.stringify(scope);
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", recoverScript, root, scopeJson], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    child.once("error", reject);
    child.once("exit", code => resolve({ code, out: out.trim() }));
  });
  const [a, b] = await Promise.all([run(), run()]);
  const results = [a.out, b.out].map(s => JSON.parse(s.trim().split("\n").at(-1)));
  // Both recoverers see the dead lock; one may win recovery and read while
  // holding the lock, the other fails closed with reconciliation_required,
  // or both succeed sequentially after release. Either is single-writer:
  // at least one succeeds, none corrupts, and the final state is intact.
  const successes = results.filter(r => r.ok);
  assert.ok(successes.length >= 1, "at least one concurrent recoverer succeeds");
  assert.ok(results.every(r => r.ok || r.code === "reconciliation_required" || r.code === "lock_busy"), "failures are only lock contention");
  const fresh = createTaskListStore(root);
  const final = fresh.read(scope, live);
  assert.equal(final.items.length, 1);
  assert.equal(final.revision, 1);
  // Concurrent live acquisition: two writers racing on a free lock commit
  // exactly once each without double-apply (unique operationIds).
});

test("a second recoverer cannot remove a lock while the first is reclaiming it", async t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Retained"));
  const name = require("node:crypto").createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: 2147483647, startTime: 1 }), { mode: 0o600 });
  const script = `
const fs = require("node:fs");
const original = fs.unlinkSync;
fs.unlinkSync = file => {
  if (String(file).endsWith(".lock/owner.json")) {
    process.send("reclaiming");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
  }
  return original(file);
};
const store = require(${JSON.stringify(path.join(__dirname, "store.js"))}).createTaskListStore(process.argv[1]);
store.read(JSON.parse(process.argv[2]), () => {});
`;
  const child = require("node:child_process").spawn(process.execPath, ["-e", script, root, JSON.stringify(scope)],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  await new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); });
  assert.throws(() => store.read(scope, live), code("lock_busy"));
  assert.equal(fs.existsSync(path.join(lock, "owner.json")), true);
  const exitCode = await new Promise(resolve => child.once("exit", resolve));
  assert.equal(exitCode, 0);
  assert.equal(store.read(scope, live).items[0].text, "Retained");
});

test("a killed writer releases its kernel gate and its next retry recovers", async t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Retained"));
  const script = `
const store = require(${JSON.stringify(path.join(__dirname, "store.js"))}).createTaskListStore(process.argv[1]);
let checks = 0;
store.read(JSON.parse(process.argv[2]), () => {
  if (++checks === 2) { process.send("locked"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
});
`;
  const child = require("node:child_process").spawn(process.execPath, ["-e", script, root, JSON.stringify(scope)],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  await new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); });
  assert.throws(() => store.read(scope, live), code("lock_busy"));
  child.kill("SIGKILL");
  await new Promise(resolve => child.once("exit", resolve));
  assert.equal(store.read(scope, live).items[0].text, "Retained");
});

test("a crash immediately after publishing the lock retains its owner and is recovered", async t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Retained"));
  const script = `
const fs = require("node:fs");
const original = fs.linkSync;
fs.linkSync = (source, target) => {
  original(source, target);
  if (String(target).endsWith(".lock")) {
    process.send("linked");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
};
const store = require(${JSON.stringify(path.join(__dirname, "store.js"))}).createTaskListStore(process.argv[1]);
store.read(JSON.parse(process.argv[2]), () => {});
`;
  const child = require("node:child_process").spawn(process.execPath, ["-e", script, root, JSON.stringify(scope)],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  await new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); });
  const lock = path.join(root, fs.readdirSync(root).find(name => name.endsWith(".lock")));
  const owner = JSON.parse(fs.readFileSync(lock, "utf8"));
  assert.equal(owner.pid, child.pid);
  assert.equal(fs.statSync(lock).nlink, 2, "the crash window has both names for the owner inode");
  assert.throws(() => store.read(scope, live), code("lock_busy"));
  child.kill("SIGKILL");
  await new Promise(resolve => child.once("exit", resolve));
  assert.equal(store.read(scope, live).items[0].text, "Retained");
  assert.equal(fs.readdirSync(root).some(name => name.endsWith(".owner")), false);
});

test("a crash before publishing the owner lock reclaims its dead owner's staging file", async t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Retained"));
  const script = `
const fs = require("node:fs");
const original = fs.linkSync;
fs.linkSync = (source, target) => {
  if (String(target).endsWith(".lock")) {
    process.send("before-link");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  return original(source, target);
};
const store = require(${JSON.stringify(path.join(__dirname, "store.js"))}).createTaskListStore(process.argv[1]);
store.read(JSON.parse(process.argv[2]), () => {});
`;
  const child = require("node:child_process").spawn(process.execPath, ["-e", script, root, JSON.stringify(scope)],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  await new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); });
  assert.ok(fs.readdirSync(root).some(name => name.endsWith(".owner")));
  assert.throws(() => store.read(scope, live), code("lock_busy"));
  child.kill("SIGKILL");
  await new Promise(resolve => child.once("exit", resolve));
  assert.equal(store.read(scope, live).items[0].text, "Retained");
  assert.equal(fs.readdirSync(root).some(name => name.endsWith(".owner")), false);
});

test("recovery never removes an unrelated second link to a lock", t => {
  const { root, store, scope } = fixture(t);
  store.update(scope, live, add("one", "Retained"));
  const name = require("node:crypto").createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock"), other = path.join(root, "unrelated");
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, startTime: 1, temporary: "unrelated" }), { mode: 0o600 });
  fs.linkSync(lock, other);
  assert.throws(() => store.read(scope, live), code("reconciliation_required"));
  assert.equal(fs.statSync(lock).ino, fs.statSync(other).ino);
});

test("concurrent live acquisition serializes writes", async t => {
  const { root, store, scope } = fixture(t);
  const crypto = require("node:crypto");
  const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const lock = path.join(root, name + ".lock");
  const { spawn } = require("node:child_process");
  // Two children race to hold the lock dir while doing a store update with
  // distinct operationIds. Exactly one holds the lock at a time; the other
  // gets EEXIST/reconciliation_required and retries after release.
  const updateScript = `
const { createTaskListStore } = require(${JSON.stringify(path.join(__dirname, "store.js"))});
const root = process.argv[1];
const scope = JSON.parse(process.argv[2]);
const operationId = process.argv[3];
const text = process.argv[4];
function attempt() {
  try {
    const store = createTaskListStore(root);
    const cur = store.read(scope, () => {});
    const result = store.update(scope, () => {}, {
      expectedGeneration: cur.generation, expectedRevision: cur.revision,
      operationId, operations: [{ type: "add", text }],
    });
    process.stdout.write(JSON.stringify({ ok: true, revision: result.revision }) + "\\n");
    process.exit(0);
  } catch (e) {
    if (["reconciliation_required", "lock_busy", "revision_conflict"].includes(e.code)) {
      setTimeout(attempt, 20);
      return;
    }
    process.stdout.write(JSON.stringify({ ok: false, error: String(e.message || e) }) + "\\n");
    process.exit(1);
  }
}
attempt();
`;
  const scopeJson = JSON.stringify(scope);
  const run = (operationId, text) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", updateScript, root, scopeJson, operationId, text], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("concurrent writer timed out")); }, 15000);
    child.once("error", e => { clearTimeout(timer); reject(e); });
    child.once("exit", code => { clearTimeout(timer); resolve({ code, out: out.trim() }); });
  });
  const [a, b] = await Promise.all([run("conc-a", "A"), run("conc-b", "B")]);
  assert.equal(a.code, 0, a.out);
  assert.equal(b.code, 0, b.out);
  const final = store.read(scope, live);
  assert.equal(final.revision, 2, "both concurrent writers commit serially, no loss");
  assert.deepEqual(new Set(final.items.map(i => i.text)), new Set(["A", "B"]));
});

test("task-list capacity rejects a new row without evicting history or blocking updates", t => {
  const { store, scope } = fixture(t);
  let snapshot = store.read(scope, live, { view: "summary" });
  assert.deepEqual(snapshot.capacity, { used: 0, limit: 512 });
  const ids = [];
  let lastInput, lastReceipt;
  for (let start = 0; start < 512; start += 16) {
    lastInput = {
      expectedGeneration: snapshot.generation, expectedRevision: snapshot.revision,
      operationId: "fixture-capacity-" + start,
      operations: Array.from({ length: 16 }, (_, index) => ({
        type: "add", text: "capacity fixture " + (start + index), status: "pending",
      })),
    };
    lastReceipt = store.update(scope, live, lastInput);
    ids.push(...lastReceipt.addedIds);
    snapshot = store.read(scope, live, { view: "summary", limit: 1, query: "no match" });
  }
  assert.deepEqual(snapshot.capacity, { used: 512, limit: 512 });
  assert.equal(snapshot.items.length, 0);
  assert.equal(snapshot.totalMatching, 0);
  const extra = add("fixture-capacity-overflow", "one more", snapshot.generation, snapshot.revision);
  assert.throws(() => store.update(scope, live, extra), code("item_limit"));
  assert.equal(store.read(scope, live, { view: "summary" }).revision, snapshot.revision);
  const replay = store.update(scope, live, lastInput);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.addedIds, lastReceipt.addedIds);
  const update = {
    expectedGeneration: snapshot.generation, expectedRevision: snapshot.revision,
    operationId: "fixture-capacity-update",
    operations: [{ type: "update", itemId: ids[0], status: "completed" }],
  };
  store.update(scope, live, update);
  const readBack = store.read(scope, live, { view: "summary", limit: 2 });
  assert.deepEqual(readBack.capacity, { used: 512, limit: 512 });
  assert.deepEqual(readBack.items.map(row => row.id), ids.slice(0, 2));
  assert.equal(readBack.items[0].status, "completed");
});

test("a pre-change 256-row ledger accepts 257 and 512, reopens and paginates, and refuses 513 atomically", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-list-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^codex-task-list-test-/);
    fs.rmSync(root, { recursive: true, force: false });
  });
  const crypto = require("node:crypto");
  const scope = { profile: "profile-a", rootTask: "root-a" };
  const generation = "a".repeat(32);
  const key = "b".repeat(64);
  const ids = Array.from({ length: 256 }, (_, index) => (index + 1).toString(16).padStart(32, "0"));
  const legacyOperations = ids.map((_, index) => ({ type: "add", text: "Legacy task " + (index + 1) }));
  const receipts = Array.from({ length: 4 }, (_, batch) => {
    const normalized = legacyOperations.slice(batch * 64, (batch + 1) * 64)
      .map(({ type, text }) => ({ type, text, status: "pending" }));
    const canonical = JSON.stringify({ expectedGeneration: batch === 0 ? null : generation,
      expectedRevision: batch, operations: normalized });
    return { operationId: "legacy-batch-" + batch,
      fingerprint: crypto.createHmac("sha256", Buffer.from(key, "hex")).update(canonical).digest("hex"),
      revision: batch + 1, addedIds: ids.slice(batch * 64, (batch + 1) * 64) };
  });
  const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
  const ledger = path.join(root, name + ".json");
  fs.writeFileSync(ledger, JSON.stringify({ version: 1, generation, revision: 4,
    items: ids.map((id, index) => ({ id, text: "Legacy task " + (index + 1),
      status: index % 2 === 0 ? "in_progress" : "pending" })), key, receipts }), { mode: 0o600 });
  const store = createTaskListStore(root);
  const legacyReplay = store.update(scope, live, { expectedGeneration: null, expectedRevision: 0,
    operationId: "legacy-batch-0", operations: legacyOperations.slice(0, 64) });
  assert.equal(legacyReplay.replayed, true);
  assert.equal(legacyReplay.generation, generation);
  assert.equal(legacyReplay.revision, 1);
  assert.deepEqual(legacyReplay.addedIds, ids.slice(0, 64));
  const page = store.read(scope, live, { limit: 50 });
  assert.equal(page.generation, generation);
  assert.equal(page.revision, 4);
  assert.deepEqual(page.capacity, { used: 256, limit: 512 });
  assert.equal(page.items.length, 50);
  assert.equal(page.nextOffset, 50);
  assert.equal(page.complete, false);
  assert.deepEqual(page.items.map(item => item.id), ids.slice(0, 50));
  const legacyFull = store.read(scope, live, { limit: 256 });
  assert.equal(legacyFull.generation, generation);
  assert.equal(legacyFull.revision, 4);
  assert.equal(legacyFull.items.length, 256);
  assert.equal(legacyFull.nextOffset, null);
  assert.equal(legacyFull.complete, true);
  assert.deepEqual(legacyFull.capacity, { used: 256, limit: 512 });
  assert.ok(Buffer.byteLength(JSON.stringify(legacyFull.items)) <= 512 * 1024);
  assert.throws(() => store.read(scope, live, { limit: 257 }), code("invalid_page"));
  const added257 = store.update(scope, live, { expectedGeneration: generation, expectedRevision: 4,
    operationId: "extend-257", operations: [{ type: "add", text: "Task 257" }] });
  assert.equal(added257.generation, generation);
  assert.equal(added257.revision, 5);
  assert.equal(added257.addedIds.length, 1);
  const addedIds = [added257.addedIds[0]];
  let revision = 5;
  for (let start = 0; start < 255; start += 64) {
    const count = Math.min(64, 255 - start);
    const operations = Array.from({ length: count }, (_, index) => ({ type: "add",
      text: "Task " + (258 + start + index) }));
    const result = store.update(scope, live, { expectedGeneration: generation, expectedRevision: revision,
      operationId: "extend-" + start, operations });
    addedIds.push(...result.addedIds);
    revision = result.revision;
  }
  assert.equal(addedIds.length, 256);
  assert.equal(revision, 9);
  const expectedIds = [...ids, ...addedIds];
  assert.equal(new Set(expectedIds).size, 512);
  const reopened = createTaskListStore(root);
  const seen = [];
  let cursor = reopened.read(scope, live, { limit: 50 });
  assert.equal(cursor.generation, generation);
  assert.equal(cursor.revision, revision);
  assert.deepEqual(cursor.capacity, { used: 512, limit: 512 });
  while (true) {
    seen.push(...cursor.items.map(item => item.id));
    if (cursor.nextOffset === null) break;
    cursor = reopened.read(scope, live, { offset: cursor.nextOffset, limit: 50 });
  }
  assert.equal(cursor.nextOffset, null);
  assert.deepEqual(seen, expectedIds);
  const readAll = storeToRead => {
    const first = storeToRead.read(scope, live, { limit: 256 });
    assert.equal(first.items.length, 256);
    assert.equal(first.nextOffset, 256);
    assert.equal(first.complete, false);
    const second = storeToRead.read(scope, live, { offset: 256, limit: 256 });
    assert.equal(second.items.length, 256);
    assert.equal(second.nextOffset, null);
    assert.equal(second.complete, false);
    return { first, second, items: [...first.items, ...second.items] };
  };
  const full = readAll(reopened);
  assert.equal(full.first.generation, generation);
  assert.equal(full.first.revision, revision);
  assert.deepEqual(full.first.capacity, { used: 512, limit: 512 });
  assert.deepEqual(full.items.map(item => item.id), expectedIds);
  assert.throws(() => reopened.read(scope, live, { limit: 257 }), code("invalid_page"));
  assert.throws(() => reopened.read(scope, live, { limit: 512 }), code("invalid_page"));
  const replayed = reopened.update(scope, live, { expectedGeneration: generation, expectedRevision: 4,
    operationId: "extend-257", operations: [{ type: "add", text: "Task 257" }] });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.revision, 5);
  assert.deepEqual(replayed.addedIds, [addedIds[0]]);
  const beforeOverflow = readAll(reopened);
  assert.throws(() => reopened.update(scope, live, { expectedGeneration: generation, expectedRevision: revision,
    operationId: "overflow-513", operations: [
      { type: "update", itemId: ids[0], status: "completed" },
      { type: "add", text: "Task 513" }] }), code("item_limit"));
  const afterOverflow = readAll(reopened);
  assert.equal(afterOverflow.first.generation, generation);
  assert.equal(afterOverflow.first.revision, revision);
  assert.equal(afterOverflow.second.revision, revision);
  assert.deepEqual(afterOverflow.items, beforeOverflow.items);
  assert.deepEqual(afterOverflow.first.capacity, { used: 512, limit: 512 });
  const persisted = JSON.parse(fs.readFileSync(ledger, "utf8"));
  assert.equal(persisted.version, 1);
  assert.equal(persisted.generation, generation);
  assert.equal(persisted.revision, revision);
  assert.equal(persisted.receipts.length, revision);
  assert.equal(persisted.items.length, 512);
  const finalReopen = createTaskListStore(root);
  const finalRead = readAll(finalReopen);
  assert.equal(finalRead.first.revision, revision);
  assert.equal(finalRead.second.revision, revision);
  assert.deepEqual(finalRead.items.map(item => item.id), expectedIds);
});

test("a status reason follows its waiting, blocked or cancelled state", t => {
  const { root, store, scope } = fixture(t);
  const first = store.update(scope, live, add("reason-rows", "Older row"));
  let revision = first.revision, serial = 0;
  const apply = operations => {
    const result = store.update(scope, live, { expectedGeneration: first.generation, expectedRevision: revision,
      operationId: `reason-${serial += 1}`, operations });
    revision = result.revision;
    return result;
  };
  const [older] = first.addedIds;
  const [itemId] = apply([{ type: "add", text: "Ship it", status: "blocked", statusReason: "Needs a signing key" }]).addedIds;
  const row = () => createTaskListStore(root).read(scope, live).items.find(item => item.id === itemId);
  const update = fields => apply([{ type: "update", itemId, ...fields }]);
  assert.equal(row().statusReason, "Needs a signing key", "the reason is persisted");
  assert.equal(store.read(scope, live, { view: "summary" }).items.find(item => item.id === itemId).statusReason,
    "Needs a signing key");
  assert.equal(store.read(scope, live).items.find(item => item.id === older).statusReason, undefined,
    "rows without a reason stay valid");

  update({ statusReason: "Key requested from the owner" });
  assert.equal(row().statusReason, "Key requested from the owner");
  update({ status: "blocked", text: "Ship the release" });
  assert.equal(row().statusReason, "Key requested from the owner", "the same state keeps its reason");
  update({ status: "pending" });
  assert.equal(row().statusReason, undefined, "a transition drops the previous reason");
  update({ status: "cancelled", statusReason: "Superseded by the new plan" });
  assert.equal(row().statusReason, "Superseded by the new plan");
  update({ statusReason: null });
  assert.equal(row().statusReason, undefined, "null clears");
  update({ statusReason: null });
  update({ status: "blocked", statusReason: "é".repeat(140) });
  update({ status: "completed" });
  assert.equal(row().statusReason, undefined);

  const rejected = fields => assert.throws(() => update(fields), code("invalid_operations"));
  rejected({ statusReason: "Done is not a waiting state" });
  rejected({ status: "in_progress", statusReason: "Neither is in progress" });
  for (const statusReason of ["", "  ", "two\nlines", "é".repeat(141), 7,
    `waiting on ct_${"a".repeat(32)}`, "waiting on 12345678-1234-1234-1234-123456789abc"]) {
    rejected({ status: "pending", statusReason });
  }
  assert.throws(() => apply([{ type: "add", text: "Started", status: "in_progress", statusReason: "no" }]),
    code("invalid_operations"));
  assert.equal(row().status, "completed", "rejected updates change nothing");
});

// Status reasons live in a sidecar beside the ledger. Older readers enumerate
// ledger row keys strictly, so a reason inside a row would make a rolled-back
// task list unreadable; these tests pin the on-disk contract and the ways an
// older build or a damaged sidecar can disagree with it.
const crypto = require("node:crypto");
const LEGACY_ROW_KEYS = ["id", "text", "status", "owner", "workLocation", "commit", "completionOrigin", "handoffs",
  "acpChildId", "acpRole", "acpAgent", "createdAt", "updatedAt", "completedAt"];
const LEGACY_LEDGER_KEYS = ["version", "generation", "revision", "items", "key", "receipts", "receiptArchive", "manualReminderOrder"];
const ledgerName = scope => crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
const ledgerPath = (root, scope) => path.join(root, ledgerName(scope) + ".json");
const sidecarPath = (root, scope) => path.join(root, ledgerName(scope) + ".reasons");
const readLedger = (root, scope) => JSON.parse(fs.readFileSync(ledgerPath(root, scope), "utf8"));
// Stand-in for an older build: the same row semantics, but it neither reads nor
// writes the reason sidecar, so whatever it leaves behind is what a rollback sees.
function olderBuildUpdate(root, scope, operations) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  const sidecar = sidecarPath(root, scope);
  const kept = fs.existsSync(sidecar) ? fs.readFileSync(sidecar) : null;
  const snapshot = createTaskListStore(root).read(scope, live, { limit: 1 });
  createTaskListStore(root).update(scope, live, { expectedGeneration: snapshot.generation, expectedRevision: snapshot.revision,
    operationId: `older-${crypto.randomBytes(8).toString("hex")}`, operations });
  if (kept === null) fs.rmSync(sidecar, { force: true }); else fs.writeFileSync(sidecar, kept, { mode: 0o600 });
}
function reasonFixture(t, ...rows) {
  const context = fixture(t);
  const { store, scope } = context;
  const first = store.update(scope, live, { expectedGeneration: null, expectedRevision: 0, operationId: "seed",
    operations: rows.map(([text, status, statusReason]) => ({ type: "add", text, status, ...(statusReason ? { statusReason } : {}) })) });
  const ids = Object.fromEntries(store.read(scope, live).items.map(item => [item.text, item.id]));
  let serial = 0;
  const revision = () => store.read(scope, live, { limit: 1 }).revision;
  const apply = (operations, options = store) => options.update(scope, live, { expectedGeneration: first.generation,
    expectedRevision: revision(), operationId: `reason-fixture-${serial += 1}`, operations });
  const reasons = (reader = store) => Object.fromEntries(reader.read(scope, live).items.map(item => [item.text, item.statusReason]));
  return { ...context, ids, apply, reasons, generation: first.generation, revision };
}

test("a status reason never enters the ledger an older reader enumerates", t => {
  const { root, scope, reasons, ids } = reasonFixture(t, ["Blocked row", "blocked", "Needs the signing key"],
    ["Waiting row", "pending", "Queued behind the review"], ["Cancelled row", "cancelled", "Replaced by the new plan"], ["Plain row", "in_progress"]);
  assert.deepEqual(reasons(), { "Blocked row": "Needs the signing key", "Waiting row": "Queued behind the review",
    "Cancelled row": "Replaced by the new plan", "Plain row": undefined });
  const ledger = readLedger(root, scope);
  assert.ok(Object.keys(ledger).every(key => LEGACY_LEDGER_KEYS.includes(key)));
  for (const row of ledger.items) assert.ok(Object.keys(row).every(key => LEGACY_ROW_KEYS.includes(key)), "no row carries a reason");
  assert.ok(!JSON.stringify(ledger).includes("signing key"), "the ledger text holds no reason");
  assert.equal((fs.statSync(sidecarPath(root, scope)).mode & 0o777), 0o600);
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath(root, scope), "utf8"));
  assert.equal(sidecar.generation, ledger.generation);
  assert.ok(sidecar.entries.every(entry => ids[Object.keys(ids).find(text => ids[text] === entry.id)] === entry.id));
  assert.deepEqual(fs.readdirSync(root).filter(entry => entry.startsWith(ledgerName(scope))).map(entry => entry.slice(64)).sort()
    .filter(suffix => ![".json", ".lock", ".flock", ".reasons"].includes(suffix)), [], "no stray files beside the ledger");
});

test("a reason is dropped when an older build changes its row, state or generation, and never returns", t => {
  const { root, store, scope, reasons, ids, apply } = reasonFixture(t, ["Edited", "blocked", "Waiting on the key"],
    ["Flipped", "pending", "Queued behind the review"], ["Removed", "cancelled", "Superseded"], ["Untouched", "blocked", "Waiting on the owner"]);
  olderBuildUpdate(root, scope, [
    { type: "update", itemId: ids.Edited, text: "Edited by an older build" },
    { type: "update", itemId: ids.Flipped, status: "completed" },
    { type: "remove", itemId: ids.Removed },
    { type: "add", text: "Added by an older build", status: "blocked" }]);
  assert.deepEqual(reasons(), { "Edited by an older build": undefined, Flipped: undefined, Untouched: "Waiting on the owner",
    "Added by an older build": undefined }, "only the untouched row keeps its reason");
  olderBuildUpdate(root, scope, [{ type: "update", itemId: ids.Flipped, status: "pending" }]);
  assert.equal(reasons().Flipped, undefined, "returning to the earlier state does not revive the reason");
  // the new build still works, and rewriting prunes what no longer applies
  apply([{ type: "update", itemId: ids.Flipped, statusReason: "Queued again" }]);
  assert.equal(reasons().Flipped, "Queued again");
  const pruned = JSON.parse(fs.readFileSync(sidecarPath(root, scope), "utf8")).entries;
  assert.ok(!pruned.some(entry => entry.id === ids.Removed || entry.id === ids.Edited));
  // A sidecar from another ledger generation never applies.
  const forged = JSON.parse(fs.readFileSync(sidecarPath(root, scope), "utf8"));
  fs.writeFileSync(sidecarPath(root, scope), JSON.stringify({ ...forged, generation: "c".repeat(32) }), { mode: 0o600 });
  assert.equal(reasons().Flipped, undefined);
  assert.equal(reasons().Untouched, undefined);
  assert.equal(store.read(scope, live).items.length, 4, "no task is lost");
});

test("an invalid or hostile reason sidecar never makes the task list unreadable", t => {
  const { root, store, scope, ids, apply, generation } = reasonFixture(t, ["Row", "blocked", "A genuine reason"], ["Other", "pending"]);
  const genuine = fs.readFileSync(sidecarPath(root, scope));
  const entry = (over = {}) => ({ id: ids.Row, status: "blocked", row: "0".repeat(64), reason: "x", ...over });
  const document = over => Buffer.from(JSON.stringify({ version: 1, generation, entries: [], ...over }));
  const damaged = {
    garbage: Buffer.from("not json {{{"), truncated: genuine.subarray(0, 20), empty: Buffer.alloc(0), nullJson: Buffer.from("null"),
    wrongVersion: document({ version: 2 }), wrongGeneration: document({ generation: "a".repeat(32), entries: [entry()] }),
    extraKey: document({ note: "x" }), notArray: document({ entries: "nope" }),
    foreignRow: document({ entries: [entry({ id: "f".repeat(32), reason: "Not here" })] }),
    badDigest: document({ entries: [entry({ row: "xyz" })] }),
    ineligibleState: document({ entries: [entry({ status: "completed" })] }),
    identifier: document({ entries: [entry({ reason: `see ct_${"a".repeat(32)}` })] }),
    control: document({ entries: [entry({ reason: "two\nlines" })] }), long: document({ entries: [entry({ reason: "é".repeat(200) })] }),
    many: document({ entries: Array.from({ length: 1200 }, () => entry()) }), oversized: Buffer.alloc(800 * 1024, 0x20),
  };
  for (const [label, bytes] of Object.entries(damaged)) {
    fs.writeFileSync(sidecarPath(root, scope), bytes, { mode: 0o600 });
    assert.deepEqual(store.read(scope, live).items.map(item => [item.text, item.statusReason]), [["Row", undefined], ["Other", undefined]], label);
    assert.deepEqual(createTaskListStore(root).read(scope, live, { view: "summary" }).items.map(item => item.statusReason), [undefined, undefined], label);
    apply([{ type: "update", itemId: ids.Other, text: "Other" }]);
  }
  // permissions, links and a directory in the sidecar slot
  fs.writeFileSync(sidecarPath(root, scope), genuine, { mode: 0o600 });
  fs.chmodSync(sidecarPath(root, scope), 0o644);
  assert.equal(store.read(scope, live).items[0].statusReason, undefined, "a sidecar others can write is not trusted");
  fs.rmSync(sidecarPath(root, scope));
  fs.symlinkSync(path.join(root, "elsewhere"), sidecarPath(root, scope));
  assert.equal(store.read(scope, live).items[0].statusReason, undefined);
  fs.rmSync(sidecarPath(root, scope));
  fs.mkdirSync(sidecarPath(root, scope), { mode: 0o700 });
  assert.equal(store.read(scope, live).items[0].statusReason, undefined);
  apply([{ type: "update", itemId: ids.Other, text: "Plain update still works" }]);
  assert.equal(store.read(scope, live).items.length, 2);
});

test("an unwritable sidecar fails only a requested reason, leaving the list untouched", t => {
  const { root, store, scope, ids, apply, revision } = reasonFixture(t, ["Row", "blocked", "A genuine reason"]);
  fs.rmSync(sidecarPath(root, scope));
  fs.mkdirSync(path.join(sidecarPath(root, scope), "occupied"), { recursive: true, mode: 0o700 });
  const before = JSON.stringify(readLedger(root, scope));
  assert.throws(() => apply([{ type: "update", itemId: ids.Row, statusReason: "Cannot be stored" }]), code("reason_unavailable"));
  assert.throws(() => apply([{ type: "add", text: "New", status: "pending", statusReason: "Cannot be stored either" }]), code("reason_unavailable"));
  assert.equal(JSON.stringify(readLedger(root, scope)), before, "a failed reason changes no ledger byte");
  assert.equal(store.read(scope, live).items.length, 1);
  apply([{ type: "update", itemId: ids.Row, text: "A plain edit is not blocked" }]);
  assert.equal(store.read(scope, live).items[0].text, "A plain edit is not blocked");
  assert.ok(revision() > 1);
});

test("an unreadable FIFO reason sidecar cannot block the task list", { skip: process.platform !== "linux" }, t => {
  const { root, scope } = reasonFixture(t, ["Row", "blocked", "First reason"]);
  const sidecar = sidecarPath(root, scope);
  fs.unlinkSync(sidecar);
  execFileSync("mkfifo", ["-m", "600", sidecar], { timeout: 2_000, stdio: "ignore" });
  assert.ok(fs.lstatSync(sidecar).isFIFO());
  const result = spawnSync(process.execPath, ["-e", `
    const { createTaskListStore } = require("./store.js");
    const items = createTaskListStore(process.argv[1]).read(JSON.parse(process.argv[2]), () => {}).items;
    if (items.length !== 1 || items[0].statusReason !== undefined) process.exitCode = 1;
  `, root, JSON.stringify(scope)], { cwd: __dirname, timeout: 3_000, killSignal: "SIGKILL", stdio: "ignore" });
  assert.equal(result.error?.code, undefined, "the Task list read must finish with no FIFO writer");
  assert.equal(result.status, 0);
});

test("same-tick reason replacement and clear publish only with the ledger", t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2030-10-02T00:00:00Z") });
  const { store, scope, ids, revision, generation } = reasonFixture(t, ["Row", "blocked", "First reason"]);
  const read = () => store.read(scope, live).items[0];
  const before = read().updatedAt;
  const setReason = (operationId, statusReason, authority = live) => store.update(scope, authority, {
    expectedGeneration: generation, expectedRevision: revision(), operationId,
    operations: [{ type: "update", itemId: ids.Row, statusReason }],
  });
  const refusePublish = phase => phase === "before_publish" ? false : undefined;
  assert.throws(() => setReason("refused-replacement", "Second reason", refusePublish), code("invalid_authority"));
  assert.equal(read().statusReason, "First reason");
  assert.equal(read().updatedAt, before);

  setReason("published-replacement", "Second reason");
  const replaced = read();
  assert.equal(replaced.statusReason, "Second reason");
  assert.ok(replaced.updatedAt > before);
  assert.throws(() => setReason("refused-clear", null, refusePublish), code("invalid_authority"));
  assert.equal(read().statusReason, "Second reason");
  assert.equal(read().updatedAt, replaced.updatedAt);

  setReason("published-clear", null);
  assert.equal(read().statusReason, undefined);
  assert.ok(read().updatedAt > replaced.updatedAt);
});

test("a ledger write that fails after a reason was staged leaves every current reason valid", t => {
  const { root, store, scope, ids, revision, generation } = reasonFixture(t, ["Row", "blocked", "First reason"]);
  const expectedRevision = revision();
  const stage = (operationId, operations) => store.update(scope, phase => (phase === "before_publish" ? false : undefined),
    { expectedGeneration: generation, expectedRevision, operationId, operations });
  assert.throws(() => stage("never-lands", [{ type: "update", itemId: ids.Row, text: "Edited", statusReason: "Second reason" }]),
    code("invalid_authority"));
  assert.deepEqual(store.read(scope, live).items.map(item => [item.text, item.statusReason]), [["Row", "First reason"]],
    "the unchanged row keeps its reason and the failed edit left no trace");
  const retry = store.update(scope, live, { expectedGeneration: generation, expectedRevision, operationId: "never-lands",
    operations: [{ type: "update", itemId: ids.Row, text: "Edited", statusReason: "Second reason" }] });
  assert.equal(retry.replayed, false);
  assert.deepEqual(store.read(scope, live).items.map(item => [item.text, item.statusReason]), [["Edited", "Second reason"]]);
  const replay = store.update(scope, live, { expectedGeneration: generation, expectedRevision, operationId: "never-lands",
    operations: [{ type: "update", itemId: ids.Row, text: "Edited", statusReason: "Second reason" }] });
  assert.equal(replay.replayed, true, "an idempotent retry is replayed, not reapplied");
  const sidecarBefore = fs.readFileSync(sidecarPath(root, scope), "utf8");
  store.read(scope, live);
  assert.equal(fs.readFileSync(sidecarPath(root, scope), "utf8"), sidecarBefore, "reads never rewrite the sidecar");
});

test("an abandoned sidecar staging file is reclaimed for its own scope only", t => {
  const { root, scope, ids, apply } = reasonFixture(t, ["Row", "blocked", "A genuine reason"]);
  const ours = path.join(root, `${ledgerName(scope)}.${"a".repeat(32)}.reasons-tmp`);
  const other = path.join(root, `${ledgerName({ profile: "profile-b", rootTask: "root-b" })}.${"a".repeat(32)}.reasons-tmp`);
  fs.writeFileSync(ours, "{}", { mode: 0o600 });
  fs.writeFileSync(other, "{}", { mode: 0o600 });
  apply([{ type: "update", itemId: ids.Row, text: "Row" }]);
  assert.equal(fs.existsSync(ours), false, "the abandoned staging file is reclaimed");
  assert.equal(fs.existsSync(other), true, "another scope's file is left alone");
});

test("an interrupted update of a full board of escape-heavy reasons keeps every prior reason and revision", t => {
  // 512 blocked rows, each with a longest reason made only of characters JSON doubles.
  const reasonFor = index => '"'.repeat(270) + String(index).padStart(10, "0");
  const rowFor = index => ({ type: "add", text: `row-${index}`, status: "blocked", statusReason: reasonFor(index) });
  const context = reasonFixture(t, ["row-0", "blocked", reasonFor(0)]);
  const { store, scope, apply, generation, revision, root } = context;
  for (let start = 1; start < 512; start += 64) {
    apply(Array.from({ length: Math.min(64, 512 - start) }, (_, offset) => rowFor(start + offset)));
  }
  const readAll = reader => {
    const rows = [];
    let page = reader.read(scope, live, { limit: 256 });
    for (;;) {
      rows.push(...page.items);
      if (page.nextOffset === null) break;
      page = reader.read(scope, live, { offset: page.nextOffset, limit: 256 });
    }
    return rows;
  };
  const before = readAll(store);
  assert.equal(before.length, 512);
  assert.ok(before.every((item, index) => item.statusReason === reasonFor(Number(item.text.slice(4)))), "every reason is stored");
  const sidecarSteady = fs.statSync(sidecarPath(root, scope)).size;
  assert.ok(sidecarSteady > 300 * 1024, "the steady sidecar is large");
  const expectedRevision = revision();
  // Change the text of 64 rows, so each digest moves, and fail the ledger write after the
  // sidecar was staged. The sidecar then holds 512 new and 64 prior entries.
  const edits = before.slice(0, 64).map(item => ({ type: "update", itemId: item.id, text: item.text + "!" }));
  assert.throws(() => store.update(scope, phase => (phase === "before_publish" ? false : undefined),
    { expectedGeneration: generation, expectedRevision, operationId: "interrupted-large", operations: edits }),
  code("invalid_authority"));
  assert.ok(fs.statSync(sidecarPath(root, scope)).size > 384 * 1024, "the staged union exceeds the old limit");
  const reopened = createTaskListStore(root);
  const after = readAll(reopened);
  assert.deepEqual(after.map(item => [item.id, item.text, item.revision ?? null, item.statusReason]),
    before.map(item => [item.id, item.text, item.revision ?? null, item.statusReason]),
    "every prior row, revision and reason survives the interrupted update");
  assert.equal(reopened.read(scope, live, { limit: 1 }).revision, expectedRevision);
  // The retry lands, and every reason follows its edited row.
  reopened.update(scope, live, { expectedGeneration: generation, expectedRevision, operationId: "interrupted-large", operations: edits });
  const landed = readAll(reopened);
  assert.equal(landed.length, 512);
  assert.ok(landed.every(item => item.statusReason === reasonFor(Number(item.text.replace("!", "").slice(4)))));
});

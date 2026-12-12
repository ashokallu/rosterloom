"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const { createTaskListStore } = require("./store.js");
const { createTaskListCoordinator } = require("./coordinator.js");
const { createTaskListIngress, createRootTaskScopeResolver } = require("./ingress.js");

test("task-list ingress refuses a missing or relative replay root at construction", () => {
  const dependencies = { coordinator: { start() {} }, resolveScope() {} };
  for (const replayRoot of [undefined, "relative", "/tmp/../relative"]) {
    assert.throws(() => createTaskListIngress({ ...dependencies, replayRoot }), /invalid task-list ingress dependencies/);
  }
});

function fixture(t, resolver, authenticateMcp = null, authorizePolicy = async () => ({ assertCurrent() {} }), workerFactory = null,
  memoryReader = null, withReminders = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-ingress-test-"));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^codex-task-ingress-test-/);
    fs.rmSync(root, { recursive: true, force: false });
  });
  const store = createTaskListStore(root);
  const coordinator = createTaskListCoordinator({ root, ...(workerFactory ? { workerFactory } : {}) });
  const remindersRoot = path.join(root, "reminders");
  if (withReminders) fs.mkdirSync(remindersRoot, { mode: 0o700 });
  const remindersCoordinator = withReminders
    ? createTaskListCoordinator({ root: remindersRoot, storeKind: "reminders" }) : null;
  const ingress = createTaskListIngress({ coordinator, replayRoot: root, resolveScope: resolver ??
    (origin => ({ profile: "profile", rootTask: origin.threadId })), authenticateMcp, authorizePolicy, memoryReader, remindersCoordinator });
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
  return { root, store, ingress, connection, sent, start, request };
}
const payload = result => JSON.parse(result.contentItems[0].text);
const update = text => ({ expectedGeneration: null, expectedRevision: 0, operationId: "op-1",
  operations: [{ type: "add", text }] });

test("Desktop work intake requires a full reminder read and a recorded active task in each turn", async t => {
  const { ingress, connection, request, start } = fixture(t, undefined, null, undefined, null, null, true);
  let sequence = 0;
  const call = async (name, args, turn) => ingress.handle(connection, request(++sequence, name, args, undefined, turn));
  const gate = () => call("desktop_work_preflight");
  start();
  assert.equal(payload(await gate()).code, "desktop_work_intake_required");
  assert.equal((await call("desktop_task_list_read")).success, true);
  assert.equal(payload(await call("desktop_reminders_read", { limit: 1 })).complete, false);
  assert.equal(payload(await gate()).code, "desktop_work_intake_required");
  assert.equal((await call("desktop_reminders_read")).success, true);
  assert.equal(payload(await gate()).code, "desktop_work_intake_required");
  assert.equal((await call("desktop_task_list_read")).success, true);
  assert.equal(payload(await gate()).code, "desktop_work_intake_required");
  const state = update("Reorganize project files");
  state.operations[0].status = "in_progress";
  assert.equal((await call("desktop_task_list_update", state)).success, true);
  assert.equal((await gate()).success, true);
  const nextTurn = "next-intake";
  start(undefined, nextTurn);
  assert.equal(payload(await call("desktop_work_preflight", {}, nextTurn)).code, "desktop_work_intake_required");
});

test("memory tools use the same live origin and are absent when the feature is disabled", async t => {
  let calls = 0;
  const memoryReader = { async call(_tool, _args, check) { calls++; check(); return { hits: [{ text: "bounded" }] }; } };
  const enabled = fixture(t, undefined, null, undefined, null, memoryReader);
  assert.equal(payload(await enabled.ingress.handle(enabled.connection,
    enabled.request(1, "desktop_memory_search", { query: "bounded" }))).code, "inactive_origin");
  assert.equal(calls, 0);
  enabled.start();
  const accepted = await enabled.ingress.handle(enabled.connection,
    enabled.request(2, "desktop_memory_search", { query: "bounded" }));
  assert.equal(accepted.success, true);
  assert.equal(payload(accepted).hits[0].text, "bounded");
  assert.equal(calls, 1);
  const disabled = fixture(t);
  disabled.start();
  assert.equal(disabled.ingress.handle(disabled.connection,
    disabled.request(3, "desktop_memory_search", { query: "bounded" })), null);
});

test("an excess active turn remains rejected after capacity frees", async t => {
  const { ingress, connection, start, request } = fixture(t);
  start();
  for (let i = 0; i < 512; i++) start(`other-${i}`, `turn-${i}`);
  connection.emit({ method: "turn/completed", params: { threadId: "root-a", turn: { id: "turn-a" } } });
  start("other-511", "turn-511");
  const refused = await ingress.handle(connection, request(1, "desktop_task_list_read", {}, "other-511", "turn-511"));
  assert.equal(payload(refused).code, "inactive_origin");
  start("other-511", "fresh-turn");
  const accepted = await ingress.handle(connection, request(2, "desktop_task_list_read", {}, "other-511", "fresh-turn"));
  assert.equal(accepted.success, true);
});

test("only a live local core request reaches its host-resolved task scope", async t => {
  const { store, ingress, connection, start, request } = fixture(t);
  const unrelated = request(1, "unrelated");
  assert.equal(ingress.handle(connection, unrelated), null);
  const beforeTurn = await ingress.handle(connection, request(2, "desktop_task_list_update", update("No")));
  assert.equal(payload(beforeTurn).code, "inactive_origin");
  start();
  const accepted = await ingress.handle(connection, request(3, "desktop_task_list_update", update("Private task")));
  assert.equal(accepted.success, true);
  assert.equal(payload(accepted).revision, 1);
  assert.equal(accepted.contentItems[0].text.includes("Private task"), false);
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).items[0].text, "Private task");
  const other = await ingress.handle(connection, request(4, "desktop_task_list_read", {}, "root-b"));
  assert.equal(payload(other).code, "inactive_origin");
  const forged = await ingress.handle(connection, request(5, "desktop_task_list_update", { ...update("Wrong"), rootTask: "root-b" }));
  assert.equal(payload(forged).code, "invalid_request");
  assert.deepEqual(store.read({ profile: "profile", rootTask: "root-b" }, () => {}).items, []);
});

test("a renderer cannot answer an owned request or make a duplicate core response", async t => {
  const { ingress, connection, sent, start, request } = fixture(t);
  start();
  const input = request(10, "desktop_task_list_update", update("Once")), transport = connection.connection;
  const pending = ingress.handle(connection, input);
  assert.equal(ingress.allowResponse(connection, { id: 10, result: { success: true } }), false);
  const result = await pending;
  ingress.sendResponse(connection, input, result, transport);
  assert.equal(sent.length, 1);
  assert.equal(ingress.allowResponse(connection, sent[0]), false);
  assert.equal(await ingress.handle(connection, input), undefined);
  ingress.sendResponse(connection, input, undefined, transport);
  assert.equal(sent.length, 1);
});

test("retirement while host scope resolution is pending prevents publication", async t => {
  let resolve;
  const scopeReady = new Promise(done => { resolve = done; });
  const { store, ingress, connection, start, request } = fixture(t, () => scopeReady);
  start();
  const pending = ingress.handle(connection, request(20, "desktop_task_list_update", update("Must remain absent")));
  await new Promise(done => setImmediate(done));
  connection.emit({ method: "turn/completed", params: { threadId: "root-a", turn: { id: "turn-a" } } });
  resolve({ profile: "profile", rootTask: "root-a" });
  assert.equal(payload(await pending).delivery, "not_applied");
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
});

test("a notification observation failure retires task-list work without blocking other responses", async t => {
  let resolve;
  const scopeReady = new Promise(done => { resolve = done; });
  const { store, ingress, connection, start, request } = fixture(t, () => scopeReady);
  start();
  const pending = ingress.handle(connection, request(22, "desktop_task_list_update", update("Must remain absent")));
  await new Promise(done => setImmediate(done));
  const brokenEvent = Object.defineProperty({}, "params", { get() { throw Error("broken event"); } });
  assert.doesNotThrow(() => ingress.observe(connection, brokenEvent));
  resolve({ profile: "profile", rootTask: "root-a" });
  assert.equal(payload(await pending).delivery, "not_applied");
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
  assert.equal(ingress.allowResponse(connection, { id: "unrelated" }), true);
  connection.emit({ method: "account/updated", params: {} });
  start("root-a", "fresh-turn");
  assert.equal(payload(await ingress.handle(connection, request(23, "desktop_task_list_read", {}, "root-a", "fresh-turn"))).code,
    "request_unavailable", "an account event must not revive a failed observer");
});

test("more than 8192 turns retain replay protection without saturating the connection", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-task-replay-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: false }));
  let operations = 0;
  const coordinator = { start() { operations++; return { result: Promise.resolve({ ok: true,
    value: { revision: operations }, delivery: "read" }), retire() {} }; } };
  const ingress = createTaskListIngress({ coordinator, replayRoot: root,
    resolveScope: origin => ({ profile: "profile", rootTask: origin.threadId }) });
  const listeners = new Set();
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    emit: event => { ingress.observe(connection, event); for (const listener of listeners) listener(event); } };
  const start = turnId => connection.emit({ method: "turn/started", params: { threadId: "root", turn: { id: turnId, status: "inProgress" } } });
  const finish = turnId => connection.emit({ method: "turn/completed", params: { threadId: "root", turn: { id: turnId } } });
  const request = (id, turnId) => ({ id, method: "item/tool/call", params: { namespace: "codex_app",
    tool: "desktop_task_list_read", threadId: "root", turnId, callId: `call-${id}`, arguments: {} } });
  for (let index = 0; index < 8200; index++) {
    const turn = `turn-${index}`;
    start(turn);
    const item = { id: `call-${index}`, type: "mcpToolCall", server: "codex_app",
      tool: "desktop_task_list_read", status: "inProgress", arguments: {} };
    connection.emit({ method: "item/started", params: { threadId: "root", turnId: turn, item } });
    const result = await ingress.handle(connection, request(index, turn));
    assert.equal(result.success, true, `operation ${index}`);
    connection.emit({ method: "item/completed", params: { threadId: "root", turnId: turn, item } });
    finish(turn);
  }
  assert.equal(operations, 8200);
  assert.equal(await ingress.handle(connection, request(0, "turn-0")), undefined, "an old transport request stays consumed");
  start("turn-0");
  assert.equal(payload(await ingress.handle(connection, request("late", "turn-0"))).code, "inactive_origin",
    "a stale turn-start event cannot revive an old turn");
  assert.equal(operations, 8200);
  assert.equal(ingress.allowResponse(connection, { id: 0 }), false, "an old task-list response remains fenced");
  assert.equal(ingress.allowResponse(connection, { id: "unrelated" }), true);
  connection.connection = {};
  start("turn-0");
  const staleItem = { id: "replacement-call", type: "mcpToolCall", server: "codex_app",
    tool: "desktop_task_list_read", status: "inProgress", arguments: {} };
  connection.emit({ method: "item/started", params: { threadId: "root", turnId: "turn-0", item: staleItem } });
  const staleRequest = request("replacement", "turn-0");
  staleRequest.params.callId = staleItem.id;
  assert.equal(payload(await ingress.handle(connection, staleRequest)).code, "inactive_origin");
  assert.equal(operations, 8200, "a replacement transport cannot revive a completed turn");
  start("fresh-transport-turn");
  assert.equal(await ingress.handle(connection, request(0, "fresh-transport-turn")), undefined,
    "a replacement transport cannot reuse an old task-list request ID");
  assert.equal((await ingress.handle(connection, request("fresh", "fresh-transport-turn"))).success, true);
  assert.equal(operations, 8201);
});

test("a full replay-index disk refuses task-list calls without disrupting unrelated responses", async t => {
  const { root, ingress, connection, sent, start, request } = fixture(t);
  start();
  assert.equal((await ingress.handle(connection, request(1, "desktop_task_list_read"))).success, true);
  const descriptor = fs.readdirSync('/proc/self/fd').find(name => {
    try { return fs.readlinkSync(`/proc/self/fd/${name}`).startsWith(path.join(root, '.replay-')); }
    catch { return false; }
  });
  assert.ok(descriptor, 'the connection owns an unlinked private replay index');
  const indexFd = Number(descriptor), write = fs.writeSync;
  fs.writeSync = (fd, ...args) => {
    if (fd === indexFd) throw Object.assign(Error('fixture disk full'), { code: 'ENOSPC' });
    return write(fd, ...args);
  };
  const rejected = request(2, "desktop_task_list_read");
  try {
    const result = await ingress.handle(connection, rejected);
    assert.equal(payload(result).code, "request_unavailable");
    assert.equal(ingress.allowResponse(connection, { id: 2 }), false);
    ingress.sendResponse(connection, rejected, result, connection.connection);
    assert.equal(sent.length, 1);
    assert.equal(await ingress.handle(connection, rejected), undefined);
  }
  finally { fs.writeSync = write; }
  assert.equal(ingress.allowResponse(connection, { id: 1 }), false, 'old owned responses remain fenced');
  assert.equal(ingress.allowResponse(connection, { id: "unrelated" }), true);
  assert.equal(ingress.handle(connection, request(3, "unrelated")), null);
});

test("a corrupt replay read refuses the owned request and fences unrelated responses", async t => {
  const { root, ingress, connection, sent, start, request } = fixture(t);
  start();
  assert.equal((await ingress.handle(connection, request(1, "desktop_task_list_read"))).success, true);
  const descriptor = fs.readdirSync('/proc/self/fd').find(name => {
    try { return fs.readlinkSync(`/proc/self/fd/${name}`).startsWith(path.join(root, '.replay-')); }
    catch { return false; }
  });
  assert.ok(descriptor);
  const indexFd = Number(descriptor), read = fs.readSync;
  fs.readSync = (fd, buffer, ...args) => {
    const count = read(fd, buffer, ...args);
    if (fd === indexFd && count) buffer[0] ^= 1;
    return count;
  };
  const rejected = request(1, "desktop_task_list_read");
  try {
    const result = await ingress.handle(connection, rejected);
    assert.equal(payload(result).code, "request_unavailable");
    ingress.sendResponse(connection, rejected, result, connection.connection);
    assert.equal(sent.length, 1);
    assert.equal(ingress.allowResponse(connection, { id: 1 }), false);
  } finally { fs.readSync = read; }
});

test("turn retirement orders worker publication at the host admission boundary", async t => {
  for (const retireBeforeAdmission of [true, false]) {
    const workers = [];
    class FakeWorker extends EventEmitter {
      postMessage(message) { this.control = new Int32Array(message.control); }
      terminate() { queueMicrotask(() => this.emit("exit", 1)); return Promise.resolve(1); }
    }
    const { ingress, connection, start, request } = fixture(t, undefined, null, undefined,
      () => { const worker = new FakeWorker(); workers.push(worker); return worker; });
    start();
    const pending = ingress.handle(connection, request(21, "desktop_task_list_update", update("Boundary")));
    await new Promise(done => setImmediate(done));
    assert.equal(workers.length, 1);
    const complete = () => connection.emit({ method: "turn/completed", params: { threadId: "root-a", turn: { id: "turn-a" } } });
    if (retireBeforeAdmission) complete();
    workers[0].emit("message", { type: "commit-ready" });
    if (!retireBeforeAdmission) complete();
    assert.equal(Atomics.load(workers[0].control, 0), retireBeforeAdmission ? 2 : 1);
    workers[0].emit("message", { type: "result", result: retireBeforeAdmission
      ? { ok: false, code: "origin_retired", delivery: "not_applied" }
      : { ok: true, value: { revision: 1, replayed: false }, delivery: "committed" } });
    workers[0].emit("exit", 0);
    assert.equal(payload(await pending).delivery, retireBeforeAdmission ? "not_applied" : "unknown");
  }
});

test("a transport replacement fences pending work and late responses", async t => {
  let resolve;
  const scopeReady = new Promise(done => { resolve = done; });
  const { store, ingress, connection, sent, start, request } = fixture(t, () => scopeReady);
  start();
  const input = request(30, "desktop_task_list_update", update("No late update")), oldTransport = connection.connection;
  const pending = ingress.handle(connection, input);
  await new Promise(done => setImmediate(done));
  connection.connection = {};
  start("root-a", "turn-b");
  resolve({ profile: "profile", rootTask: "root-a" });
  const result = await pending;
  assert.equal(payload(result).delivery, "not_applied");
  ingress.sendResponse(connection, input, result, oldTransport);
  assert.equal(sent.length, 0);
  assert.equal(ingress.allowResponse(connection, { id: 30, result: { success: true } }), false);
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
});

test("an account change retires pending work and permits only a fresh observed turn", async t => {
  let resolve;
  const scopeReady = new Promise(done => { resolve = done; });
  const { store, ingress, connection, start, request } = fixture(t, () => scopeReady);
  start();
  const pending = ingress.handle(connection, request(31, "desktop_task_list_update", update("Do not publish")));
  await new Promise(done => setImmediate(done));
  connection.emit({ method: "account/updated", params: {} });
  resolve({ profile: "profile", rootTask: "root-a" });
  assert.equal(payload(await pending).delivery, "not_applied");
  start("root-a", "turn-a");
  const stale = await ingress.handle(connection, request(32, "desktop_task_list_read", {}, "root-a", "turn-a"));
  assert.equal(payload(stale).code, "inactive_origin", "the old turn stays retired");
  start("root-a", "turn-b");
  const fresh = await ingress.handle(connection, request(33, "desktop_task_list_read", {}, "root-a", "turn-b"));
  assert.equal(fresh.success, true);
  assert.equal(await ingress.handle(connection, request(31, "desktop_task_list_update", update("Replay"))), undefined,
    "the old request ID stays fenced across the account change");
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
});

test("absent managed policy proceeds on origin; a retired refining check blocks mutation", async t => {
  {
    const { store, ingress, connection, start, request } = fixture(t, undefined, null, null);
    start();
    const result = await ingress.handle(connection, request(33, "desktop_task_list_update", update("Allowed")));
    assert.equal(result.success, true);
    assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 1);
  }
  {
    let checks = 0;
    const policy = async () => ({ assertCurrent() { if (++checks === 3) throw Error("policy changed"); } });
    const { store, ingress, connection, start, request } = fixture(t, undefined, null, policy);
    start();
    const result = await ingress.handle(connection, request(33, "desktop_task_list_update", update("No policy bypass")));
    assert.equal(payload(result).delivery, "not_applied");
    assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
  }
});

test("malformed calls are consumed even when they cannot identify a task", async t => {
  const { ingress, connection, start, request } = fixture(t);
  start();
  const input = request(40, "desktop_task_list_read"); delete input.params.threadId;
  assert.equal(payload(await ingress.handle(connection, input)).code, "invalid_origin");
  assert.equal(ingress.allowResponse(connection, { id: 40, result: { success: true } }), false);
  assert.equal(await ingress.handle(connection, input), undefined);
});

test("scope resolution requires the observed root shape and rejects subagent or ambiguous metadata", async () => {
  const origin = { hostId: "local", threadId: "root-a" };
  const root = { id: "root-a", sessionId: "root-a", parentThreadId: null, source: "vscode", threadSource: null };
  let calls = 0;
  const resolve = thread => createRootTaskScopeResolver({ profile: "profile", readThread: async (id, options) => {
    assert.equal(id, "root-a"); assert.deepEqual(options, { includeTurns: false }); return thread;
  } });
  assert.deepEqual(await resolve(root)(origin, () => { calls++; }), { profile: "profile", rootTask: "root-a" });
  assert.equal(calls, 2);
  const missingParent = { ...root }; delete missingParent.parentThreadId;
  for (const thread of [null, missingParent, { ...root, id: "other" }, { ...root, sessionId: "parent" },
    { ...root, parentThreadId: "parent" }, { ...root, source: { subAgent: {} } },
    { ...root, source: "unknown" }, { ...root, threadSource: "subagent" }]) {
    await assert.rejects(resolve(thread)(origin, () => {}), error => error.code === "unsupported_origin");
  }
});

function mcpRequest(input) { return { callerSource: "codex", hostId: "local", params: input.params }; }
function started(connection, input, argumentsValue = input.params.arguments) {
  const p = input.params;
  connection.emit({ method: "item/started", params: { threadId: p.threadId, turnId: p.turnId,
    item: { id: p.callId, type: "mcpToolCall", server: "codex_app", tool: p.tool,
      status: "inProgress", arguments: argumentsValue } } });
}

test("MCP task-list calls recover on the first observed turn after an account event", async t => {
  for (const method of ["account/updated", "account/login/completed"]) {
    const { ingress, connection, start, request } = fixture(t, undefined,
      async () => ({ assertCurrent() {}, release() {} }));
    connection.emit({ method, params: {} });
    const retired = request(54, "desktop_task_list_read");
    const before = await ingress.handleMcp(() => connection, mcpRequest(retired), new AbortController().signal);
    assert.equal(payload(before).reason, "connection_retired");
    start();
    const input = request(55, "desktop_task_list_read");
    started(connection, input);
    const result = await ingress.handleMcp(() => connection, mcpRequest(input), new AbortController().signal);
    assert.equal(result.success, true, `${method} must not permanently disable the connection`);
  }
});

test("a fresh MCP epoch cannot revive a pending call from before an account change", async t => {
  let resolveOld;
  const oldScope = new Promise(resolve => { resolveOld = resolve; });
  const { store, ingress, connection, start, request } = fixture(t,
    origin => origin.turnId === "turn-a" ? oldScope : { profile: "profile", rootTask: "root-a" },
    async () => ({ assertCurrent() {}, release() {} }));
  start();
  const old = request(56, "desktop_task_list_update", update("Must not publish"));
  started(connection, old);
  const pending = ingress.handleMcp(() => connection, mcpRequest(old), new AbortController().signal);
  await new Promise(done => setImmediate(done));
  connection.emit({ method: "account/updated", params: {} });
  start("root-a", "turn-b");
  const fresh = request(57, "desktop_task_list_read", {}, "root-a", "turn-b");
  started(connection, fresh);
  assert.equal((await ingress.handleMcp(() => connection, mcpRequest(fresh), new AbortController().signal)).success, true);
  resolveOld({ profile: "profile", rootTask: "root-a" });
  assert.equal(payload(await pending).delivery, "not_applied");
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
});

test("a matching MCP event alone cannot authenticate a same-user pipe peer", async t => {
  const { ingress, connection, start, request } = fixture(t);
  start();
  const input = request(50, "desktop_task_list_read"); started(connection, input);
  const result = await ingress.handleMcp(() => connection, mcpRequest(input), new AbortController().signal);
  assert.equal(payload(result).code, "mcp_peer_unverified");
});

test("an asynchronous peer lifetime check cannot authorize an MCP mutation", async t => {
  const { store, ingress, connection, start, request } = fixture(t, undefined,
    async () => ({ async assertCurrent() { return true; } }));
  start();
  const input = request(54, "desktop_task_list_update", update("Must not publish")); started(connection, input);
  const refused = payload(await ingress.handleMcp(() => connection, mcpRequest(input), new AbortController().signal));
  assert.equal(refused.code, "mcp_source_unverified");
  assert.equal(refused.reason, "peer_retired");
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
});

test("a witnessed MCP call also needs the exact observed tool item and arguments", async t => {
  let releases = 0;
  const { store, ingress, connection, start, request } = fixture(t, undefined,
    async (_request, peer) => { assert.equal(peer, connection); return { assertCurrent() {}, release() { releases++; } }; });
  start();
  const mismatch = request(51, "desktop_task_list_update", update("Observed"));
  started(connection, mismatch);
  const forged = mcpRequest({ ...mismatch, params: { ...mismatch.params, arguments: update("Forged") } });
  const refused = payload(await ingress.handleMcp(() => connection, forged, new AbortController().signal));
  assert.equal(refused.code, "mcp_source_unverified");
  assert.equal(refused.reason, "arguments_mismatch");
  assert.equal(releases, 1, "a rejected witness is released");
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
  const input = request(52, "desktop_task_list_update", update("Permitted"));
  const pending = ingress.handleMcp(() => connection, mcpRequest(input), new AbortController().signal);
  await new Promise(done => setImmediate(done));
  started(connection, input);
  const result = await pending;
  assert.equal(result.success, true);
  assert.equal(releases, 2, "a successful witness is released");
  assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).items[0].text, "Permitted");
  assert.equal(payload(await ingress.handleMcp(() => connection, mcpRequest(input), new AbortController().signal)).code,
    "request_unavailable");
});

test("peer retirement or completed MCP item wins while scope resolution is pending", async t => {
  for (const retire of ["peer", "item"]) {
    let resolve, active = true;
    const scopeReady = new Promise(done => { resolve = done; });
    const { store, ingress, connection, start, request } = fixture(t, () => scopeReady,
      async () => ({ assertCurrent() { if (!active) throw Error("retired peer"); } }));
    start();
    const input = request(53, "desktop_task_list_update", update("Must not publish"));
    started(connection, input);
    const pending = ingress.handleMcp(() => connection, mcpRequest(input), new AbortController().signal);
    await new Promise(done => setImmediate(done));
    if (retire === "peer") active = false;
    else connection.emit({ method: "item/completed", params: { threadId: input.params.threadId,
      turnId: input.params.turnId, item: { id: input.params.callId, tool: input.params.tool } } });
    resolve({ profile: "profile", rootTask: "root-a" });
    assert.equal(payload(await pending).delivery, "not_applied");
    assert.equal(store.read({ profile: "profile", rootTask: "root-a" }, () => {}).revision, 0);
  }
});

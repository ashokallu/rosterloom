"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
const vm = require("node:vm");
const { createAcpNativeMainRelay, createAcpNativeUtilityRelay } = require("./host-native-relay.js");
const { createTaskListIngress } = require("../live-task-list/ingress.js");
const { createTaskListCoordinator } = require("../live-task-list/coordinator.js");
const { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { observePlanApproval, checkPlanApproval, explainPlanApproval, coreIngress, mcpIngress,
  observeMcpSource, applyCoreIngressSource } = require("./host-native-origin.js");

class RelayPort extends EventEmitter {
  start() {}
  postMessage(data) {
    const other = this.other;
    if (!other) throw Error("closed test port");
    const message = structuredClone(data);
    queueMicrotask(() => { if (this.other) other.emit("message", { data: message }); });
  }
  close() {
    const other = this.other;
    if (!other) return;
    this.other = null;
    other.other = null;
    this.emit("close");
    other.emit("close");
  }
}

class RelayChannel {
  constructor() {
    this.port1 = new RelayPort();
    this.port2 = new RelayPort();
    this.port1.other = this.port2;
    this.port2.other = this.port1;
  }
}

test("Task List reads use the observed utility connection", async t => {
  const replayRoot = mkdtempSync(path.join(tmpdir(), "task-list-relay-"));
  const signal = new AbortController();
  t.after(() => {
    signal.abort();
    rmSync(replayRoot, { recursive: true, force: true });
  });
  const mainContext = { Buffer };
  const createMain = vm.runInNewContext("(" + createAcpNativeMainRelay.toString() + ")", mainContext);
  const createUtility = vm.runInNewContext("(" + createAcpNativeUtilityRelay.toString() + ")", { Buffer });
  const main = createMain(() => {}, () => {}, () => {}, RelayChannel);
  const utility = createUtility(() => {});
  const [port] = main.createPort("local", signal.signal, new EventEmitter());
  const facade = {
    hostId: "local",
    getConnectionState: () => "connected",
    captureRequestLifetime: () => () => {},
    getLocalProcessId: () => process.pid,
  };
  const raw = {
    hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
  };
  main.bind(facade);
  utility.bind(port, () => raw, new EventEmitter());
  const bridged = main.connection(facade);
  let reads = 0;
  const ingress = createTaskListIngress({
    replayRoot,
    authenticateMcp: async (_request, connection) => {
      assert.equal(connection, bridged);
      assert.equal(connection.getLocalProcessId(), process.pid);
      return { assertCurrent() {} };
    },
    resolveScope: async () => "test-scope",
    coordinator: { start({ kind }) {
      assert.equal(kind, "read");
      reads++;
      return { result: Promise.resolve({ ok: true, delivery: "read", value: { rows: [] } }) };
    } },
  });
  mainContext.__codexLinuxLiveTaskListIngressV1 = ingress;
  const params = {
    namespace: "codex_app", tool: "desktop_task_list_read",
    threadId: "fixture-thread", turnId: "fixture-turn", callId: "fixture-call", arguments: { limit: 1 },
  };
  const request = { callerSource: "codex", hostId: "local", params };
  utility.observe(raw, { method: "turn/started", params: {
    threadId: params.threadId, turn: { id: params.turnId, status: "inProgress" },
  } }, "notification");
  utility.observe(raw, { method: "item/started", params: {
    threadId: params.threadId, turnId: params.turnId, item: {
      id: params.callId, type: "mcpToolCall", server: "codex_app", tool: params.tool,
      status: "inProgress", arguments: params.arguments,
    },
  } }, "notification");
  const rejected = await ingress.handleMcp(() => facade, request, signal.signal);
  assert.equal(JSON.parse(rejected.contentItems[0].text).reason, "local_connection_unavailable");
  const result = await ingress.handleMcp(() => main.connection(facade), request, signal.signal);
  assert.equal(result.success, true);
  assert.equal(reads, 1);
});

test("reminders tools cross the utility relay into the observed task-list ingress", async t => {
  // The utility process sees the app-server's item/started event; Main's
  // task-list ingress needs that exact item before it can accept the native
  // MCP call. This is the production seam that regressed as
  // mcp_source_unverified/item_not_observed for reminders while the task-list
  // tools already crossed it. The real coordinator/worker/store backs the
  // create and readback, so this is a provider-free end-to-end path rather
  // than a registration-only check.
  const base = mkdtempSync(path.join(tmpdir(), "task-list-relay-reminders-"));
  const replayRoot = path.join(base, "task-list");
  const remindersRoot = path.join(base, "reminders");
  mkdirSync(replayRoot, { mode: 0o700 });
  mkdirSync(remindersRoot, { mode: 0o700 });
  const signal = new AbortController();
  t.after(() => {
    signal.abort();
    rmSync(base, { recursive: true, force: true });
  });
  const mainContext = { Buffer };
  const createMain = vm.runInNewContext("(" + createAcpNativeMainRelay.toString() + ")", mainContext);
  const createUtility = vm.runInNewContext("(" + createAcpNativeUtilityRelay.toString() + ")", { Buffer });
  const main = createMain(() => {}, () => {}, () => {}, RelayChannel);
  const utility = createUtility(() => {});
  const [port] = main.createPort("local", signal.signal, new EventEmitter());
  const facade = {
    hostId: "local",
    getConnectionState: () => "connected",
    captureRequestLifetime: () => () => {},
    getLocalProcessId: () => process.pid,
  };
  const raw = {
    hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
  };
  main.bind(facade);
  utility.bind(port, () => raw, new EventEmitter());
  const ingress = createTaskListIngress({
    replayRoot,
    authenticateMcp: async () => ({ assertCurrent() {} }),
    resolveScope: async () => ({ profile: "fixture-profile", rootTask: "fixture-root" }),
    coordinator: createTaskListCoordinator({ root: replayRoot, storeKind: "task-list" }),
    remindersCoordinator: createTaskListCoordinator({ root: remindersRoot, storeKind: "reminders" }),
  });
  mainContext.__codexLinuxLiveTaskListIngressV1 = ingress;
  const threadId = "fixture-thread", turnId = "fixture-turn";
  const payload = result => JSON.parse(result.contentItems[0].text);
  const notify = event => utility.observe(raw, event, "notification");
  const flush = () => new Promise(setImmediate);
  const call = async (tool, callId, args) => {
    const params = { namespace: "codex_app", tool, threadId, turnId, callId, arguments: args };
    notify({ method: "item/started", params: { threadId, turnId, item: {
      id: callId, type: "mcpToolCall", server: "codex_app", tool,
      status: "inProgress", arguments: args,
    } } });
    await flush();
    return ingress.handleMcp(() => main.connection(facade),
      { callerSource: "codex", hostId: "local", params }, signal.signal);
  };
  notify({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
  const created = payload(await call("desktop_reminders_update", "fixture-call-create", {
    expectedGeneration: null, expectedRevision: 0, operationId: "fixture-op",
    operations: [{ type: "create", text: "fixture reminder" }],
  }));
  assert.equal(created.ok, true);
  assert.equal(created.revision, 1);
  const read = payload(await call("desktop_reminders_read", "fixture-call-read", { offset: 0, limit: 64 }));
  assert.equal(read.ok, true);
  assert.equal(read.items.length, 1);
  assert.equal(read.items[0].text, "fixture reminder");
  assert.equal(read.items[0].source, "main");
});

test("the utility relay forwards only allowlisted codex_app task and reminder items", () => {
  // The relay is a trust boundary. Adding reminders must not turn it into a
  // pass-through for arbitrary codex_app tools or for another server's item
  // that happens to reuse a reminder tool name.
  class CapturePort extends EventEmitter {
    constructor() { super(); this.sent = []; }
    start() {}
    postMessage(data) { this.sent.push(structuredClone(data)); }
    close() {}
  }
  const utility = createAcpNativeUtilityRelay(() => {});
  const port = new CapturePort();
  const raw = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true };
  utility.bind(port, () => raw, new EventEmitter());
  const params = { threadId: "fixture-thread", turnId: "fixture-turn" };
  utility.observe(raw, { method: "turn/started", params: {
    threadId: params.threadId, turn: { id: params.turnId, status: "inProgress" },
  } }, "notification");
  const item = (overrides) => ({ method: "item/started", params: { ...params, item: {
    id: "fixture-call", type: "mcpToolCall", server: "codex_app", tool: "desktop_reminders_read",
    status: "inProgress", arguments: { limit: 64 }, ...overrides,
  } } });
  utility.observe(raw, item({}), "notification");
  utility.observe(raw, item({ id: "other-server", server: "other_app" }), "notification");
  utility.observe(raw, item({ id: "unknown-tool", tool: "desktop_unknown_read" }), "notification");
  utility.observe(raw, item({ id: "wrong-type", type: "commandExecution", tool: undefined }), "notification");
  const forwarded = port.sent.filter(message => message?.type === "notification" &&
    message.event?.method === "item/started");
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].event.params.item.tool, "desktop_reminders_read");
  assert.equal(forwarded[0].event.params.item.server, "codex_app");
});

test("the private native relay preserves exact approval and tool origin across the utility split", async () => {
  const source = { threadId: "test-thread", turnId: "test-turn", callId: "test-call" };
  const signal = new AbortController();
  const main = createAcpNativeMainRelay(observePlanApproval, observeMcpSource, coreIngress, RelayChannel);
  const utilityObserver = vm.runInNewContext("(" + observePlanApproval.toString() + ")", { require, Buffer });
  const utility = createAcpNativeUtilityRelay(utilityObserver);
  const ownerPort = new EventEmitter();
  const utilityOwnerPort = new EventEmitter();
  const [port] = main.createPort("local", signal.signal, ownerPort);
  const raw = { hostId: "local", isLocalAppServerConnection: () => true, connection: {},
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {} };
  let lifetimeEpoch = 1, connectionState = "connecting";
  const stateChanges = new EventEmitter();
  const facade = {
    hostId: "local",
    getConnectionState: () => connectionState,
    registerInternalConnectionStateHandler(handler) {
      stateChanges.on("state", handler);
      return () => stateChanges.off("state", handler);
    },
    captureRequestLifetime() {
      const expected = lifetimeEpoch;
      return () => {
        if (lifetimeEpoch !== expected) throw Error("connection retired");
      };
    }
  };
  main.bind(facade);
  utility.bind(port, () => raw, utilityOwnerPort);
  const flush = () => new Promise(setImmediate);
  const notify = (method, params) => utility.observe(raw, { method, params }, "notification");
  const authorizes = () => checkPlanApproval(source, undefined, { autoApprove: true });
  const activeTurn = () => notify("turn/started", { threadId: source.threadId,
    turn: { id: source.turnId, status: "inProgress" } });
  const requester = { ...source, namespace: "codex_app", tool: "acp_send_child_task",
    arguments: { target_mode: "read-only", completion: "dispatch", message: "fixture message" } };
  const attempt = (params, dispatch) => mcpIngress(() => main.connection(facade),
    { hostId: "local", callerSource: "codex", params }, signal.signal, dispatch, coreIngress);
  const oldDispatcher = globalThis.__codexLinuxAcpCoreDispatchV1;
  try {
    activeTurn();
    notify("item/started", { ...source, item: { type: "mcpToolCall", server: "codex_app", status: "inProgress",
      id: source.callId, tool: requester.tool, arguments: requester.arguments } });
    await flush();
    assert.equal(authorizes(), false);
    connectionState = "connected";
    stateChanges.emit("state", connectionState);
    assert.ok(authorizes());
    assert.equal(checkPlanApproval(source), false);
    assert.equal(checkPlanApproval({ ...source, turnId: "different" }, undefined, { autoApprove: true }), false);

    let invoked = 0;
    const dispatch = async (origin) => {
      origin.assertCurrent();
      assert.equal(origin.turnId, source.turnId);
      invoked++;
      return { ok: true };
    };
    const changed = { ...requester, arguments: { ...requester.arguments, message: "modified" } };
    assert.equal((await attempt(changed, dispatch)).success, false);
    assert.equal(invoked, 0);
    assert.equal((await attempt(requester, dispatch)).success, true);

    globalThis.__codexLinuxAcpCoreDispatchV1 = dispatch;
    const request = { id: 42, method: "item/tool/call", params: { ...requester, callId: "another-call" } };
    const direct = await coreIngress(raw, request, () => utility.dispatch(raw, request));
    assert.equal(direct.success, true);
    assert.equal(invoked, 2);

    utility.observe(raw, {
      id: 1, method: "item/tool/requestUserInput", params: { ...source,
        questions: [{ id: "decision", header: "Approval", options: [{ label: "Approve" }, { label: "Decline" },
          { label: "Give feedback" }] }] }
    }, "request");
    await flush();
    assert.equal(authorizes(), false);
    assert.equal(explainPlanApproval(source), "input-pending");
    utility.observe(raw, { id: 1, result: { answers: { decision: { answers: ["Decline"] } } } }, "response");
    await flush();
    assert.equal(authorizes(), false);
    assert.equal(explainPlanApproval(source), "explicit-refusal");

    // The old synchronous lease and its plan proof do not follow a replacement.
    lifetimeEpoch++;
    assert.equal(authorizes(), false);
    raw.connection = {};
    const nextTurn = { ...source, turnId: "another-turn" };
    notify("turn/started", { threadId: nextTurn.threadId, turn: { id: nextTurn.turnId, status: "inProgress" } });
    await flush();
    assert.equal(authorizes(), false);
    assert.equal(checkPlanApproval(nextTurn, undefined, { autoApprove: true }), true);
    utilityOwnerPort.emit("close");
    assert.equal(checkPlanApproval(nextTurn, undefined, { autoApprove: true }), false);
  } finally {
    globalThis.__codexLinuxAcpCoreDispatchV1 = oldDispatcher;
    signal.abort();
  }
});

test("the private native relay forwards pending metadata for trusted-journal verification", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "acp-relay-input-resolution-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const source = { threadId: "relay-thread", turnId: "relay-turn", callId: "call_layout_relay" };
  const signal = new AbortController();
  t.after(() => signal.abort());
  const main = createAcpNativeMainRelay(observePlanApproval, observeMcpSource, coreIngress, RelayChannel);
  const utilityObserver = vm.runInNewContext("(" + observePlanApproval.toString() + ")", { require, Buffer });
  const utility = createAcpNativeUtilityRelay(utilityObserver);
  const ownerPort = new EventEmitter();
  const utilityOwnerPort = new EventEmitter();
  const [port] = main.createPort("local", signal.signal, ownerPort);
  const raw = { hostId: "local", isLocalAppServerConnection: () => true, connection: {},
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {} };
  const facade = {
    hostId: "local",
    getConnectionState: () => "connected",
    registerInternalConnectionStateHandler: () => () => {},
    captureRequestLifetime: () => () => {},
  };
  main.bind(facade);
  utility.bind(port, () => raw, utilityOwnerPort);
  const flush = () => new Promise(setImmediate);

  utility.observe(raw, { method: "turn/started", params: { threadId: source.threadId,
    turn: { id: source.turnId, status: "inProgress" } } }, "notification");
  utility.observe(raw, {
    id: 21,
    method: "item/tool/requestUserInput",
    params: {
      threadId: source.threadId,
      turnId: source.turnId,
      itemId: source.callId,
      questions: [{
        id: "decision",
        header: "Approval",
        question: "Approve layout?",
        isOther: false,
        isSecret: false,
        options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })),
      }],
    },
  }, "request");
  await flush();
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "input-pending");

  utility.observe(raw, { method: "serverRequest/resolved", params: { requestId: 21 } }, "notification");
  await flush();
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "input-answer-unverified");

  const profile = "e".repeat(64);
  const root = path.join(home, "structured-user-decisions");
  const dir = path.join(root, profile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  chmodSync(dir, 0o700);
  const writeRecord = ({ callId = source.callId, disposition = "approved", answers = ["Approve"] } = {}) => {
    const file = path.join(dir, "journal.json");
    writeFileSync(file, JSON.stringify({
      schema_version: 2,
      records: [{
        key: "fixture",
        binding: {
          schema_version: 1,
          namespace: "codex_app",
          tool: "request_user_decision",
          mode: "approval",
          profile_id: profile,
          auth_mode: "fixture",
          auth_revision: 1,
          host_id: "fixture-host",
          thread_id: source.threadId,
          turn_id: source.turnId,
          call_id: callId,
          decision_id: "layout-approval",
          version: "1",
          artifact_digest: "sha256:" + createHash("sha256").update("Relay layout").digest("hex"),
          request_digest: "sha256:" + "f".repeat(64),
        },
        state: { status: "resolved", disposition, answers, resolved_at_ms: Date.now() },
      }],
    }), { mode: 0o600 });
    chmodSync(file, 0o600);
  };

  writeRecord({ callId: "wrong-call" });
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "input-answer-unverified");

  writeRecord();
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), true);
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), false);
  assert.equal(explainPlanApproval(source, home), "plan-not-observed");

  writeRecord({ disposition: "declined", answers: ["Decline"] });
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "explicit-refusal");

  // Patched authoritySource includes both journal helpers so VM bundles never throw ReferenceError.
  const bundle = 'class Connection{request(e){this.requestUserInputAutoResolution.observeServerRequest(e);for(let{methods:t,handler:n}of this.internalServerRequestHandlers){n(e)}}' +
    'notify(e){this.requestUserInputAutoResolution.observeServerNotification(e)}' +
    'async handleClientResponse(e,t,n){this.userVerification.remove(e.id)}}';
  const patched = applyCoreIngressSource(bundle);
  const ctx = { exports: {}, require, Buffer, process };
  vm.runInNewContext(patched + ";exports.Connection=Connection;", ctx);
  assert.equal(ctx.__codexLinuxAcpExplainPlanApprovalV1({ threadId: "missing", turnId: "missing" }), "observer-not-active");
  const vmConn = new ctx.exports.Connection();
  Object.assign(vmConn, {
    hostId: "local",
    connection: {},
    isLocalAppServerConnection: () => true,
    internalServerRequestHandlers: [],
    requestUserInputAutoResolution: { observeServerRequest: () => {}, observeServerNotification: () => {} },
    userVerification: { remove: () => {} },
  });
  vmConn.notify({ method: "turn/started", params: { threadId: source.threadId, turn: { id: source.turnId, status: "inProgress" } } });
  vmConn.request({
    id: 22,
    method: "item/tool/requestUserInput",
    params: {
      threadId: source.threadId,
      turnId: source.turnId,
      itemId: source.callId,
      questions: [{ id: "decision", header: "Approval", isOther: false, isSecret: false,
        options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })) }],
    },
  });
  vmConn.notify({ method: "serverRequest/resolved", params: { requestId: 22 } });
  writeRecord();
  assert.equal(ctx.__codexLinuxAcpCheckPlanApprovalV1(source, home, { autoApprove: true }), true);
  assert.equal(ctx.__codexLinuxAcpExplainPlanApprovalV1(source, home), "plan-not-observed");
});

test("the private native relay supports sequential remotely resolved inputs without inputConflict while preserving refusal and unverified guards", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "acp-relay-seq-input-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const source = { threadId: "relay-seq-thread", turnId: "relay-seq-turn" };
  const call1 = "call_relay_seq_1", call2 = "call_relay_seq_2";
  const signal = new AbortController();
  t.after(() => signal.abort());
  const main = createAcpNativeMainRelay(observePlanApproval, observeMcpSource, coreIngress, RelayChannel);
  const utilityObserver = vm.runInNewContext("(" + observePlanApproval.toString() + ")", { require, Buffer });
  const utility = createAcpNativeUtilityRelay(utilityObserver);
  const ownerPort = new EventEmitter();
  const utilityOwnerPort = new EventEmitter();
  const [port] = main.createPort("local", signal.signal, ownerPort);
  const raw = { hostId: "local", isLocalAppServerConnection: () => true, connection: {},
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {} };
  const facade = {
    hostId: "local",
    getConnectionState: () => "connected",
    registerInternalConnectionStateHandler: () => () => {},
    captureRequestLifetime: () => () => {},
  };
  main.bind(facade);
  utility.bind(port, () => raw, utilityOwnerPort);
  const flush = () => new Promise(setImmediate);

  const profile = "e".repeat(64);
  const root = path.join(home, "structured-user-decisions");
  const dir = path.join(root, profile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  chmodSync(dir, 0o700);
  const makeRecord = ({ callId, mode, disposition, answers }) => ({
    key: callId,
    binding: {
      schema_version: 1,
      namespace: "codex_app",
      tool: "request_user_decision",
      mode,
      profile_id: profile,
      auth_mode: "fixture",
      auth_revision: 1,
      host_id: "fixture-host",
      thread_id: source.threadId,
      turn_id: source.turnId,
      call_id: callId,
      decision_id: "seq-decision",
      version: "1",
      artifact_digest: "sha256:" + createHash("sha256").update(callId).digest("hex"),
      request_digest: "sha256:" + "f".repeat(64),
    },
    state: { status: "resolved", disposition, answers, resolved_at_ms: Date.now() },
  });
  const writeRecords = (records) => {
    const file = path.join(dir, "journal.json");
    writeFileSync(file, JSON.stringify({ schema_version: 2, records }), { mode: 0o600 });
    chmodSync(file, 0o600);
  };

  utility.observe(raw, { method: "turn/started", params: { threadId: source.threadId,
    turn: { id: source.turnId, status: "inProgress" } } }, "notification");
  utility.observe(raw, {
    id: 31,
    method: "item/tool/requestUserInput",
    params: {
      ...source,
      itemId: call1,
      questions: [{ id: "decision", header: "Input", question: "Which session?", isOther: false, isSecret: false,
        options: ["Reuse session", "Cancel", "Give feedback"].map(label => ({ label })) }],
    },
  }, "request");
  utility.observe(raw, { method: "serverRequest/resolved", params: { requestId: 31 } }, "notification");
  await flush();

  const rec1 = makeRecord({ callId: call1, mode: "blocking_input", disposition: "answered", answers: ["Reuse session"] });
  writeRecords([rec1]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), true);

  utility.observe(raw, {
    id: 32,
    method: "item/tool/requestUserInput",
    params: {
      ...source,
      itemId: call2,
      questions: [{ id: "decision", header: "Approval", question: "Approve layout?", isOther: false, isSecret: false,
        options: ["Approve", "Decline", "Give feedback"].map(label => ({ label })) }],
    },
  }, "request");
  await flush();
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "input-pending");

  utility.observe(raw, { method: "serverRequest/resolved", params: { requestId: 32 } }, "notification");
  await flush();
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "input-answer-unverified");

  const rec2 = makeRecord({ callId: call2, mode: "approval", disposition: "approved", answers: ["Approve"] });
  writeRecords([rec1, rec2]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), true);
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), false);

  // Answering question 2 locally still requires earlier retired question 1 to remain verified and non-refused.
  utility.observe(raw, { id: 32, result: { answers: { decision: { answers: ["Approve"] } } } }, "response");
  await flush();
  writeRecords([rec2]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "input-answer-unverified");

  writeRecords([makeRecord({ callId: call1, mode: "blocking_input", disposition: "feedback", answers: ["Feedback received"] }), rec2]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "explicit-refusal");

  writeRecords([rec1, rec2]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), true);

  // A late local refusal on retired question 1 propagates through the relay and holds the turn.
  utility.observe(raw, { id: 31, result: { answers: { decision: { answers: ["Give feedback"] } } } }, "response");
  await flush();
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);
  assert.equal(explainPlanApproval(source, home), "explicit-refusal");
});

test("the private native relay preserves retired and responded approval state across a revised plan", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "acp-relay-retired-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let source = { threadId: "relay-retired-thread", turnId: "relay-retired-turn" };
  const signal = new AbortController();
  t.after(() => signal.abort());
  const main = createAcpNativeMainRelay(observePlanApproval, observeMcpSource, coreIngress, RelayChannel);
  const utilityObserver = vm.runInNewContext("(" + observePlanApproval.toString() + ")", { require, Buffer });
  const utility = createAcpNativeUtilityRelay(utilityObserver);
  const ownerPort = new EventEmitter();
  const utilityOwnerPort = new EventEmitter();
  const [port] = main.createPort("local", signal.signal, ownerPort);
  const raw = { hostId: "local", isLocalAppServerConnection: () => true, connection: {},
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler: () => () => {} };
  const facade = {
    hostId: "local",
    getConnectionState: () => "connected",
    registerInternalConnectionStateHandler: () => () => {},
    captureRequestLifetime: () => () => {},
  };
  main.bind(facade);
  utility.bind(port, () => raw, utilityOwnerPort);
  const flush = () => new Promise(setImmediate);

  const profile = "d".repeat(64);
  const root = path.join(home, "structured-user-decisions");
  const dir = path.join(root, profile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  chmodSync(dir, 0o700);
  const digestOf = text => "sha256:" + createHash("sha256").update(text).digest("hex");
  const plan1 = [
    "ACP round plan:", "",
    "- Objective: Verify a retired approval through the relay.",
    "- Council this turn: test-agent / test-model / high; Investigator.",
    "- Who gets what, and why: One Investigator verifies the retired approval.",
    "- Access: Read-only, the affected module.",
    "- Bounds: Maximum 1 prompt, 1 concurrent call. Stop after verification; cost is unknown.",
  ].join("\n");
  const plan2 = plan1 + "\n- Revision: updated.";
  const makeRecord = (callId, artifactText) => ({
    key: callId,
    binding: {
      schema_version: 1,
      namespace: "codex_app",
      tool: "request_user_decision",
      mode: "approval",
      profile_id: profile,
      auth_mode: "fixture",
      auth_revision: 1,
      host_id: "fixture-host",
      thread_id: source.threadId,
      turn_id: source.turnId,
      call_id: callId,
      decision_id: "retired-decision",
      version: "1",
      artifact_digest: digestOf(artifactText),
      request_digest: "sha256:" + "f".repeat(64),
    },
    state: { status: "resolved", disposition: "approved", answers: ["Approve"], resolved_at_ms: Date.now() },
  });
  const writeRecords = (records) => {
    const file = path.join(dir, "journal.json");
    writeFileSync(file, JSON.stringify({ schema_version: 2, records }), { mode: 0o600 });
    chmodSync(file, 0o600);
  };
  const post = (id, text) => utility.observe(raw, { method: "item/completed",
    params: { ...source, item: { type: "agentMessage", id, text } } }, "notification");
  const ask = (id, callId, header, labels) => utility.observe(raw, {
    id,
    method: "item/tool/requestUserInput",
    params: { ...source, itemId: callId, questions: [{ id: "decision", header, question: "Choose?",
      isOther: false, isSecret: false, options: labels.map(label => ({ label })) }] },
  }, "request");
  const answer = (id, label) => utility.observe(raw,
    { id, result: { answers: { decision: { answers: [label] } } } }, "response");

  utility.observe(raw, { method: "turn/started", params: { threadId: source.threadId,
    turn: { id: source.turnId, status: "inProgress" } } }, "notification");
  post("plan-1", plan1);
  ask(41, "call_retired_1", "Approval", ["Approve", "Decline", "Give feedback"]);
  // A remote approval resolves the request without a local response; a later input retires it.
  utility.observe(raw, { method: "serverRequest/resolved", params: { requestId: 41 } }, "notification");
  ask(42, "call_retired_2", "Input", ["Reuse session", "Cancel", "Give feedback"]);
  answer(42, "Reuse session");
  post("plan-2", plan2);
  await flush();

  writeRecords([makeRecord("call_retired_1", plan1)]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), true,
    "the relayed retired approval is superseded, not a refusal of the revised plan");
  assert.notEqual(explainPlanApproval(source, home), "explicit-refusal");
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), false,
    "and it never authorizes the revised plan");

  ask(43, "call_retired_3", "Approval", ["Approve", "Decline", "Give feedback"]);
  answer(43, "Approve");
  await flush();
  writeRecords([makeRecord("call_retired_1", plan1), makeRecord("call_retired_3", plan2)]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), true, "the replacement approval verifies");

  // The delayed positive response of the retired predecessor must not revoke the replacement.
  answer(41, "Approve");
  await flush();
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), true);
  assert.notEqual(explainPlanApproval(source, home), "explicit-refusal");

  // An unverifiable record for the superseded request keeps the hold.
  writeRecords([makeRecord("call_retired_3", plan2)]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), false);

  // A second turn, plan unchanged: the retired request awaits its response until the late local
  // approval arrives, and the relayed `responded` state is what clears that wait.
  source = { threadId: "relay-retired-thread", turnId: "relay-retired-turn-b" };
  utility.observe(raw, { method: "turn/started", params: { threadId: source.threadId,
    turn: { id: source.turnId, status: "inProgress" } } }, "notification");
  post("plan-b1", plan1);
  ask(51, "call_retired_b1", "Approval", ["Approve", "Decline", "Give feedback"]);
  utility.observe(raw, { method: "serverRequest/resolved", params: { requestId: 51 } }, "notification");
  ask(52, "call_retired_b2", "Input", ["Reuse session", "Cancel", "Give feedback"]);
  answer(52, "Reuse session");
  await flush();
  writeRecords([makeRecord("call_retired_b1", plan1)]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), false, "no manual approval was observed");
  assert.equal(explainPlanApproval(source, home), "approval-response-pending");
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), true);
  answer(51, "Approve");
  await flush();
  assert.notEqual(explainPlanApproval(source, home), "approval-response-pending",
    "the relayed responded state clears the wait");
  // The plan is unchanged and the record verifies, but a retired request never becomes the turn's approval.
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), false,
    "a late response to a retired request grants no manual approval");
  assert.equal(checkPlanApproval(source, home, { autoApprove: true }), true);

  // Only a fresh, separately verified approval of the same plan authorizes manually.
  ask(53, "call_retired_b3", "Approval", ["Approve", "Decline", "Give feedback"]);
  answer(53, "Approve");
  await flush();
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), false, "the fresh approval is not yet recorded");
  writeRecords([makeRecord("call_retired_b1", plan1), makeRecord("call_retired_b3", plan1)]);
  assert.equal(checkPlanApproval(source, home, { autoApprove: false }), true);
});

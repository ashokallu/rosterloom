const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { coreIngress, allowCoreResponse, sendCoreResponse, applyCoreIngressSource, descriptors } = require("./host-native-origin.js");
function fixture() {
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: (handler) => { connection.notify = handler; return () => {}; },
    readThread: async () => ({ id: "thread", cwd: "/workspace" }) };
  const request = { id: 12, method: "item/tool/call", params: { namespace: "codex_app",
    tool: "acp_send_child_task", threadId: "thread", turnId: "turn", callId: "call",
    arguments: { target_mode: "isolated-worktree", intent_id: "fixture-send", message: "work" } } };
  return { connection, request };
}
const failureBody = (result) => JSON.parse(result.contentItems[0].text);
test("an unassigned writer can omit its intent while the host still verifies its grant and scope", async () => {
  const { connection, request } = fixture(); delete request.params.arguments.intent_id;
  request.params.arguments.write_scope = { prefixes: ["tmp/acp-agent-capabilities/"] };
  let dispatched = 0;
  const corrected = await coreIngress(connection, request, () => {
    dispatched++; return { ok: false, error: "Host still verifies grant, approval, admission and write scope" };
  });
  assert.equal(corrected.success, false); assert.equal(dispatched, 1);
});
const COUNCIL_ROLES = ["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"];

test("every role's isolated send reaches the host without a caller intent, once per core call", async () => {
  for (const role of COUNCIL_ROLES) {
    const { connection, request } = fixture();
    delete request.params.arguments.intent_id;
    request.params.arguments.council_role = role;
    request.params.arguments.write_scope = { prefixes: ["src"] };
    const seen = [];
    const dispatch = (bound, args) => {
      seen.push(args);
      return { ok: false, error: "Host still verifies grant and scope" };
    };
    const first = await coreIngress(connection, request, dispatch);
    assert.equal(first.success, false, role);
    assert.equal(seen.length, 1, role);
    assert.equal(seen[0].intent_id, undefined, `${role}: the transport invents no intent`);
    assert.deepEqual(seen[0].write_scope, { prefixes: ["src"] }, role);
    const replay = failureBody(await coreIngress(connection, { ...request, id: "replayed-request" }, dispatch));
    assert.equal(replay.code, "core_request_consumed", role);
    assert.equal(seen.length, 1, `${role}: a replayed call is not dispatched again`);
  }
});

test("every role's current-branch send still requires a valid bound intent", async () => {
  for (const role of COUNCIL_ROLES) for (const intent of [undefined, "bad/intent"]) {
    const { connection, request } = fixture();
    Object.assign(request.params.arguments, { target_mode: "current-branch", council_role: role,
      write_scope: { prefixes: ["src"] }, intent_id: intent });
    if (intent === undefined) delete request.params.arguments.intent_id;
    let dispatched = 0;
    const dispatch = () => { dispatched++; return { ok: false, error: "Host still verifies grant and scope" }; };
    const body = failureBody(await coreIngress(connection, request, dispatch));
    assert.equal(body.code, "intent_id_required", role);
    assert.equal(body.delivery, "not-dispatched", role);
    assert.equal(dispatched, 0, role);
    request.params.arguments.intent_id = "role-fix-1";
    await coreIngress(connection, request, dispatch);
    assert.equal(dispatched, 1, role);
  }
});

test("a current-branch role resume without a message reaches the host without an intent", async () => {
  const attempt = async args => {
    const { connection, request } = fixture();
    request.params.arguments = { target_mode: "current-branch", council_role: "workhorse", resume_child_id: "saved", ...args };
    const seen = [];
    const result = await coreIngress(connection, request, (_bound, sent) => {
      seen.push(sent);
      return { ok: false, error: "Host still verifies grant, checkout and saved scope" };
    });
    assert.equal(result.success, false);
    return { seen, code: failureBody(result).code };
  };
  for (const args of [{}, { message: "" }, { message: "  " }]) {
    const { seen } = await attempt(args);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].resume_child_id, "saved");
    assert.equal(seen[0].intent_id, undefined, "the transport invents no intent");
  }
  // Anything that could send a prompt, or names a bad intent, is still refused.
  for (const args of [{ message: "work" }, { message: 7 }, { intent_id: "not valid" },
    { resume_child_id: undefined }, { resume_child_id: undefined, child_id: "live", message: "" }]) {
    const { seen, code } = await attempt(args);
    assert.equal(seen.length, 0);
    assert.equal(code, "intent_id_required");
  }
});

test("child-bound omitted-mode follow-ups enter native origin without trusting the child argument", async () => {
  for (const field of ['child_id', 'reopen_child_id', 'resume_child_id']) for (const mode of [undefined, 'read-only']) {
    const { connection, request } = fixture();
    request.params.arguments = { [field]: 'bound-child', message: 'follow up' };
    if (mode !== undefined) request.params.arguments.target_mode = mode;
    let calls = 0;
    const result = await coreIngress(connection, request, (origin, args) => {
      origin.assertCurrent(); calls++;
      assert.equal(args.target_mode, mode);
      assert.equal(args[field], 'bound-child');
      return { ok: false, error: 'host must resolve exact child and current write grant' };
    });
    assert.equal(result.success, false); assert.equal(calls, 1);
  }
  for (const args of [{ message: 'new reader' }, { message: 'new reader', target_mode: 'read-only' }]) {
    const { connection, request } = fixture(); request.params.arguments = args;
    assert.equal(await coreIngress(connection, request, () => assert.fail()), null);
  }
});
test("a queued native lease survives ordinary turn settlement on the original connection", async () => {
  const { connection, request } = fixture();
  const listeners = new Set();
  connection.registerInternalNotificationHandler = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const publish = (method, turnId) => {
    for (const listener of listeners) listener({
      method, params: { threadId: request.params.threadId, turn: { id: turnId } },
    });
  };
  let lease;
  const result = await coreIngress(connection, request, (origin) => {
    lease = origin.acquireFollowUpTurnLease();
    return { ok: true };
  });
  assert.equal(result.success, true);

  publish("turn/completed", request.params.turnId);
  assert.throws(() => lease.assertCurrent(), /turn lease retired/);
  const completed = lease.forQueuedFollowUpTurn(request.params.turnId);
  completed.assertCurrent();
  const nextTurn = "next-turn";
  assert.throws(() => lease.forQueuedFollowUpTurn(nextTurn), /turn lease retired/);
  publish("turn/started", nextTurn);
  // A later parent turn is settlement, not revocation: the accepted view
  // stays current so the host's grant state alone decides delivery.
  completed.assertCurrent();
  assert.doesNotThrow(() => lease.forQueuedFollowUpTurn(request.params.turnId));
  assert.throws(() => lease.forQueuedFollowUpTurn("unobserved-turn"), /turn lease retired/);
  const rebound = lease.forQueuedFollowUpTurn(nextTurn);
  const expected = await connection.readThread(request.params.threadId, { includeTurns: false });
  assert.deepEqual(await rebound.readThread(request.params.threadId, { includeTurns: false }),
    { thread: expected });
  connection.connection = {};
  assert.throws(() => rebound.assertCurrent(), /connection retired/);
  lease.release();
  assert.equal(listeners.size, 0);
});

test("retained MCP views recheck the selected connection before and after thread reads", async () => {
  const { mcpIngress, observeMcpSource } = require("./host-native-origin.js");
  for (const queued of [false, true]) {
    const { connection, request } = fixture();
    let selected = connection;
    const { threadId, turnId, callId, tool } = request.params;
    observeMcpSource(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
    observeMcpSource(connection, { method: "item/started", params: { threadId, turnId,
      item: { id: callId, type: "mcpToolCall", server: "codex_app", tool, arguments: request.params.arguments, status: "inProgress" } } });
    let direct, lease;
    const getConnection = () => {
      if (selected === null) throw Error("selected connection unavailable");
      return selected;
    };
    const result = await mcpIngress(getConnection, { ...request, callerSource: "codex", hostId: "local" },
      new AbortController().signal, (origin) => {
        direct = origin;
        lease = origin.acquireFollowUpTurnLease();
        return { ok: true };
      }, coreIngress);
    assert.equal(result.success, true);
    assert.throws(() => direct.assertCurrent(), /retired/);
    const view = queued ? lease.forQueuedFollowUpTurn(turnId) : lease;
    view.assertCurrent();
    let reads = 0;
    connection.readThread = async () => { reads++; selected = queued ? { ...connection } : null; return {}; };
    await assert.rejects(view.readThread("unrelated-parent", {}), /thread mismatch/);
    await assert.rejects(view.readThread(threadId, {}), /retired|unavailable/);
    await assert.rejects(view.readThread(threadId, {}), /retired/);
    selected = connection;
    assert.throws(view.assertCurrent, /retired/);
    assert.equal(reads, 1);
    lease.release();
  }
});

test("checkout-bound native dispatch rejects a connection replaced during a retained checkout read", async () => {
  const { mcpIngress, observeMcpSource } = require("./host-native-origin.js");
  const { dispatchNative } = await import("./host-native-dispatch.mjs");
  const { connection, request } = fixture();
  const threadId = "00000000-0000-4000-8000-000000000001";
  request.params.threadId = threadId;
  const { turnId, callId, tool } = request.params;
  const thread = { id: threadId, cwd: path.resolve(__dirname, "../..") };
  connection.readThread = async () => thread;
  observeMcpSource(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
  observeMcpSource(connection, { method: "item/started", params: { threadId, turnId,
    item: { id: callId, type: "mcpToolCall", server: "codex_app", tool, arguments: request.params.arguments, status: "inProgress" } } });
  let selected = connection, lease;
  const host = { nativeSend: async (_params, origin) => {
    lease = await origin.retainFollowUpTurn();
    return { ok: true };
  } };
  const frame = await mcpIngress(() => selected, { ...request, callerSource: "codex", hostId: "local" },
    new AbortController().signal, (origin, args, witnesses) => dispatchNative(host, origin, args, witnesses), coreIngress);
  assert.equal(frame.success, true);
  const queued = lease.forQueuedFollowUpTurn(turnId);
  await queued.assertCheckout();
  let reads = 0;
  connection.readThread = async () => { reads++; selected = { ...connection }; return thread; };
  await assert.rejects(queued.assertCheckout());
  await assert.rejects(queued.assertCheckout());
  assert.equal(reads, 1);
  lease.release();
});

test("native sandbox read-only checkout proof tolerates HEAD changes on the same project", async (t) => {
  const { mcpIngress, observeMcpSource } = require("./host-native-origin.js");
  const { dispatchNative } = await import("./host-native-dispatch.mjs");
  const { connection, request } = fixture();
  const threadId = "00000000-0000-4000-8000-000000000001";
  request.params.threadId = threadId;
  const { turnId, callId, tool } = request.params;
  const { execFileSync } = require("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-branch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, "project");
  const otherCheckout = path.join(root, "other");
  const git = (cwd, ...args) => execFileSync("git", [
    "-C", cwd, "-c", "user.name=ACP Test", "-c", "user.email=acp@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { stdio: "ignore" });
  for (const directory of [checkout, otherCheckout]) {
    fs.mkdirSync(directory);
    git(directory, "init", "--quiet");
    git(directory, "commit", "--allow-empty", "-m", "Initial");
  }
  const thread = { id: threadId, cwd: checkout };
  request.params.arguments = { target_mode: "read-only", read_only_branch: "review-topic" };
  connection.readThread = async () => thread;
  observeMcpSource(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
  observeMcpSource(connection, { method: "item/started", params: { threadId, turnId,
    item: { id: callId, type: "mcpToolCall", server: "codex_app", tool, arguments: request.params.arguments, status: "inProgress" } } });
  let lease;
  const host = { nativeSend: async (params, origin) => {
    assert.equal(params.readOnlyBranch, "review-topic");
    lease = await origin.retainFollowUpTurn();
    git(checkout, "commit", "--allow-empty", "-m", "Moved HEAD");
    await assert.rejects(origin.assertCheckout(), /native source checkout changed/);
    await origin.assertCheckout({ allowHeadChange: true });
    return { ok: true };
  } };
  const frame = await mcpIngress(() => connection, { ...request, callerSource: "codex", hostId: "local" },
    new AbortController().signal, (origin, args, witnesses) => dispatchNative(host, origin, args, witnesses), coreIngress);
  assert.equal(frame.success, true);
  const queued = lease.forQueuedFollowUpTurn(turnId);
  await assert.rejects(queued.assertCheckout(), /native source checkout changed/);
  await queued.assertCheckout({ allowHeadChange: true });
  fs.renameSync(checkout, path.join(root, "original"));
  fs.renameSync(otherCheckout, checkout);
  await assert.rejects(queued.assertCheckout({ allowHeadChange: true }), /native source checkout changed/);
  fs.renameSync(checkout, otherCheckout);
  fs.renameSync(path.join(root, "original"), checkout);
  thread.cwd = otherCheckout;
  await assert.rejects(queued.assertCheckout({ allowHeadChange: true }), /native source checkout changed/);
});

test("core origin wraps the main connection Thread result for checkout resolution", async () => {
  const { connection, request } = fixture();
  const expected = await connection.readThread("thread", { includeTurns: false });
  const result = await coreIngress(connection, request, async (origin) => {
    assert.deepEqual(await origin.readThread("thread", { includeTurns: false }), { thread: expected });
    return { ok: true };
  });
  assert.equal(result.success, true);
});
test("a trusted Codex provider thread can inherit the validated parent's local project", async () => {
  const { connection, request } = fixture();
  const providerThread = "00000000-0000-4000-8000-000000000001";
  const project = { projectKind: "local", projectId: "fixture-project" };
  const assignments = new Map([[request.params.threadId, project]]);
  const publications = [];
  connection.getThreadProjectAssignment = async (thread) => assignments.get(thread) ?? null;
  connection.threadWorkspaceStorage = { threadProjectAssignments: { assignIfUnassigned: async (entries) => {
    for (const entry of entries) {
      if (assignments.has(entry.threadId)) continue;
      publications.push(entry);
      assignments.set(entry.threadId, entry.assignment);
    }
  } } };
  const result = await coreIngress(connection, request, async (origin) => {
    await origin.inheritCodexProject("invalid-provider-thread");
    assert.equal(publications.length, 0);
    await origin.inheritCodexProject(providerThread);
    assert.deepEqual(publications, [{ threadId: providerThread, assignment: project, projectless: false }]);
    const explicit = { projectKind: "local", projectId: "fixture-other-project" };
    assignments.set(providerThread, explicit);
    await origin.inheritCodexProject(providerThread);
    assert.equal(assignments.get(providerThread), explicit);
    assignments.delete(providerThread);
    assignments.delete(request.params.threadId);
    await origin.inheritCodexProject(providerThread);
    assert.equal(publications.length, 1);
    return { ok: true };
  });
  assert.equal(result.success, true);
});

test("inheritCodexProject survives call settlement on the same connection but refuses across fresh connection boundaries", async () => {
  const providerThread = "00000000-0000-4000-8000-000000000002";
  const project = { projectKind: "local", projectId: "fixture-project" };

  // 1. Call retirement while project lookup is in flight succeeds on the same connection.
  {
    const { connection, request } = fixture();
    const publications = [];
    const lookup = Promise.withResolvers();
    connection.getThreadProjectAssignment = () => lookup.promise;
    connection.threadWorkspaceStorage = { threadProjectAssignments: { assignIfUnassigned: async (entries) => {
      publications.push(...entries);
    } } };
    await coreIngress(connection, request, async (origin) => {
      const pending = origin.inheritCodexProject(providerThread);
      connection.notify({ method: "serverRequest/resolved", params: { requestId: request.id } });
      lookup.resolve(project);
      await pending;
      return { ok: true };
    });
    assert.deepEqual(publications, [{ threadId: providerThread, assignment: project, projectless: false }]);
  }

  // 2. Pre-entry retirement is still refused.
  {
    const { connection, request } = fixture();
    const publications = [];
    connection.getThreadProjectAssignment = async () => project;
    connection.threadWorkspaceStorage = { threadProjectAssignments: { assignIfUnassigned: async (entries) => {
      publications.push(...entries);
    } } };
    await coreIngress(connection, request, async (origin) => {
      connection.notify({ method: "turn/completed", params: { threadId: request.params.threadId, turn: { id: request.params.turnId } } });
      await assert.rejects(origin.inheritCodexProject(providerThread), /retired/);
      return { ok: true };
    });
    assert.equal(publications.length, 0);
  }

  // 3. Transport swap, connection disposal, lifetime revocation, and membership replacement all refuse.
  for (const mutate of [
    (conn) => { conn.connection = {}; },
    (conn) => { conn.disposed = true; },
    (conn) => { conn.__revokeLifetime(); },
    (conn) => { conn.threadWorkspaceStorage = { threadProjectAssignments: { assignIfUnassigned: async () => assert.fail() } }; },
  ]) {
    const { connection, request } = fixture();
    let alive = true;
    connection.captureRequestLifetime = () => () => { if (!alive) throw Error("lifetime retired"); };
    connection.__revokeLifetime = () => { alive = false; };
    const publications = [];
    const lookup = Promise.withResolvers();
    connection.getThreadProjectAssignment = () => lookup.promise;
    connection.threadWorkspaceStorage = { threadProjectAssignments: { assignIfUnassigned: async (entries) => {
      publications.push(...entries);
    } } };
    await coreIngress(connection, request, async (origin) => {
      const pending = origin.inheritCodexProject(providerThread);
      mutate(connection);
      lookup.resolve(project);
      await assert.rejects(pending, /retired/);
      return { ok: true };
    });
    assert.equal(publications.length, 0);
  }
});

test("a missing main connection thread remains missing in the resolver envelope", async () => {
  const { connection, request } = fixture();
  connection.readThread = async () => null;
  const result = await coreIngress(connection, request, async (origin) => {
    assert.deepEqual(await origin.readThread("thread"), { thread: null });
    return { ok: true };
  });
  assert.equal(result.success, true);
});
test("projectless read-only follow-ups use the host grant without fabricating a checkout", async () => {
  const { dispatchNative } = await import("./host-native-dispatch.mjs");
  const origin = { tool: 'acp_send_child_task', threadId: '11111111-1111-4111-8111-111111111111',
    turnId: 'turn', callId: 'call', hostId: 'local', assertCurrent() {},
    readThread: async () => ({ thread: null }) };
  let sends = 0;
  const host = { codexGrant: async () => ({ ok: true, json: { projectRoot: null } }),
    nativeSend: async (_params, source) => {
      sends++;
      assert.equal(source.checkout, null);
      await assert.rejects(source.assertCheckout(), /no project checkout/);
      return { ok: true };
    } };
  assert.equal((await dispatchNative(host, origin, { child_id: 'child', message: 'continue' })).ok, true);
  assert.equal(sends, 1);
  assert.equal((await dispatchNative(host, origin, { target_mode: 'current-branch', message: 'write' })).code, 'native_source_unresolved');
  host.codexGrant = async () => ({ ok: true, json: { projectRoot: '/some/project' } });
  assert.equal((await dispatchNative(host, origin, { child_id: 'child', message: 'continue' })).code, 'native_source_unresolved');
  assert.equal(sends, 1);
});
test("transfer dispatch enters through authenticated native origin and resolves the task checkout", async () => {
  const { dispatchNative } = await import("./host-native-dispatch.mjs");
  const { connection, request } = fixture();
  const threadId = "11111111-1111-4111-8111-111111111111";
  const root = path.resolve(__dirname, "../..");
  connection.readThread = async () => ({ id: threadId, cwd: root });
  request.params.threadId = threadId;
  request.params.tool = "acp_dispatch_child_transfer";
  request.params.arguments = { transfer_id: "transfer", intent_id: "intent",
    write_scope: { prefixes: ["src"] } };
  let calls = 0;
  const host = { nativeDispatchTransfer: async (params, origin) => {
    calls++;
    assert.equal(params.transferId, "transfer");
    assert.equal(params.intentId, "intent");
    assert.deepEqual(params.writeScope, { prefixes: ["src"] });
    assert.equal(origin.checkout.checkoutRoot, root);
    await origin.assertCheckout();
    return { ok: true };
  } };
  const result = await coreIngress(connection, request, (origin, args) => dispatchNative(host, origin, args));
  assert.equal(result.success, true);
  assert.equal(calls, 1);
});
test("native resume preserves the exact prior child and rejects conflicting child routes", async () => {
  const { dispatchNative } = await import("./host-native-dispatch.mjs");
  const { connection, request } = fixture();
  const threadId = "11111111-1111-4111-8111-111111111111";
  const root = path.resolve(__dirname, "../..");
  connection.readThread = async () => ({ id: threadId, cwd: root });
  request.params.threadId = threadId;
  request.params.arguments = { resume_child_id: "prior-child", message: "Continue" };
  let calls = 0;
  const host = { nativeSend: async params => {
    calls++;
    assert.equal(params.resumeChildId, "prior-child");
    return { ok: true };
  } };
  const result = await coreIngress(connection, request, (origin, args) => dispatchNative(host, origin, args));
  assert.equal(result.success, true);
  assert.equal(calls, 1);
  const conflictFixture = fixture();
  conflictFixture.connection.readThread = connection.readThread;
  conflictFixture.request.params.threadId = threadId;
  conflictFixture.request.params.arguments = { resume_child_id: "prior-child", child_id: "other-child", message: "Continue" };
  const conflict = await coreIngress(conflictFixture.connection, conflictFixture.request,
    (origin, args) => dispatchNative(host, origin, args));
  assert.equal(conflict.success, false);
  assert.equal(failureBody(conflict).code, "native_argument_invalid");
  assert.equal(calls, 1);
});
test("production dispatcher argument refusals retain validated origin with no send or cancel effects", async () => {
  const { dispatchNative } = await import("./host-native-dispatch.mjs");
  for (const tool of ["acp_send_child_task", "acp_cancel_child_task"]) {
    const { connection, request } = fixture();
    request.params.tool = tool;
    request.params.arguments = { child_id: "unverified-child", extra: "PRIVATE-UNKNOWN-ARGUMENT".repeat(1000),
      ...(tool === "acp_send_child_task" ? { target_mode: "isolated-worktree", message: "work" } : {}) };
    let calls = 0;
    const host = { nativeSend: () => { calls++; }, nativeCancel: () => { calls++; } };
    const result = await coreIngress(connection, request, (origin, args) => dispatchNative(host, origin, args));
    const body = failureBody(result);
    assert.equal(result.success, false);
    assert.equal(body.code, "native_argument_invalid");
    assert.equal(body.operation, tool);
    assert.equal(body.projection, "compact-failure");
    assert.deepEqual(body.source, { threadId: "thread", turnId: "turn", callId: "call" });
    assert.equal(body.delivery, "not-dispatched");
    assert.equal(body.childId, undefined);
    assert.equal(body.errorTextComplete, true);
    assert.equal(body.diagnosticTextOmitted, false);
    assert.match(body.nextAction, /valid arguments/i);
    assert.equal(calls, 0);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 2048);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE-UNKNOWN-ARGUMENT/);
  }
});
test("production dispatcher discloses the exceptional serialized identity floor", async () => {
  const { dispatchNative } = await import("./host-native-dispatch.mjs");
  const { connection, request } = fixture(), longId = "\\".repeat(256);
  Object.assign(request.params, { threadId: longId, turnId: longId, callId: longId });
  request.params.tool = "acp_cancel_child_task";
  request.params.arguments = { child_id: "unverified-child", extra: true };
  const result = await coreIngress(connection, request, (origin, args) => dispatchNative({
    nativeCancel: () => assert.fail("unknown arguments cannot reach the host"),
  }, origin, args));
  const body = failureBody(result);
  assert.deepEqual(body.source, { threadId: longId, turnId: longId, callId: longId });
  assert.equal(body.delivery, "not-dispatched");
  assert.equal(body.budgetFloorExceeded, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) > 2048);
});
test("ingress refusals retain validated source and distinguish no dispatch from uncertain effects", async () => {
  const { connection, request } = fixture(); let calls = 0;
  const pending = coreIngress(connection, request, () => { calls++; });
  connection.connection = {};
  const retired = failureBody(await pending);
  assert.equal(calls, 0);
  assert.equal(retired.code, "core_request_retired");
  assert.deepEqual(retired.source, { threadId: "thread", turnId: "turn", callId: "call" });
  assert.equal(retired.delivery, "not-dispatched");
  assert.match(retired.nextAction, /current local core request/);

  const active = fixture();
  active.request.params.arguments.child_id = "unverified-child";
  const rejected = await coreIngress(active.connection, active.request, () => {
    calls++; throw Error('Provider private detail 🔥 中文 "escaped"\\\n'.repeat(3000));
  });
  const body = failureBody(rejected);
  assert.equal(calls, 1);
  assert.equal(body.code, "core_dispatch_failed");
  assert.equal(body.operation, "acp_send_child_task");
  assert.equal(body.projection, "compact-failure");
  assert.deepEqual(body.source, retired.source);
  assert.equal(body.delivery, "uncertain");
  assert.equal(body.childId, undefined, 'input child ID is not verified diagnostic ownership');
  assert.match(body.nextAction, /reconcile delivery and effects/i);
  assert.ok(Buffer.byteLength(JSON.stringify(rejected)) <= 2048);
  assert.doesNotMatch(JSON.stringify(rejected), /Provider private detail/);
  const cancellation = fixture(); cancellation.request.params.tool = "acp_cancel_child_task";
  const cancelBody = failureBody(await coreIngress(cancellation.connection, cancellation.request,
    () => Promise.reject(Error("cancel dispatcher failed"))));
  assert.equal(cancelBody.operation, "acp_cancel_child_task");
  assert.equal(cancelBody.delivery, "uncertain");
});
test("origin, malformed, consumed and replay-index refusals have bounded codes without fabricated effects", async () => {
  const foreign = fixture(); foreign.connection.hostId = "remote";
  const badOrigin = failureBody(await coreIngress(foreign.connection, foreign.request, () => assert.fail()));
  assert.equal(badOrigin.code, "core_origin_invalid");
  assert.deepEqual(badOrigin.source, {}, 'foreign origin does not bind caller-supplied identities');
  assert.equal(badOrigin.delivery, "not-dispatched");

  const malformed = fixture(); malformed.request.params.arguments.message = "x".repeat(129 * 1024);
  const badArgs = failureBody(await coreIngress(malformed.connection, malformed.request, () => assert.fail()));
  assert.equal(badArgs.code, "core_request_retired_or_malformed");
  assert.deepEqual(badArgs.source, { threadId: "thread", turnId: "turn", callId: "call" });
  assert.equal(badArgs.delivery, "not-dispatched");

  const consumed = fixture();
  await coreIngress(consumed.connection, consumed.request, () => ({ ok: true }));
  const duplicate = failureBody(await coreIngress(consumed.connection,
    { ...consumed.request, id: 13 }, () => assert.fail()));
  assert.equal(duplicate.code, "core_request_consumed");
  assert.equal(duplicate.delivery, "not-dispatched");
  const unavailable = fixture();
  coreIngress.connections.set(unavailable.connection, { has() { throw Error("index unavailable"); } });
  const refused = failureBody(await coreIngress(unavailable.connection, unavailable.request, () => assert.fail()));
  assert.equal(refused.code, "core_replay_unavailable");
  assert.equal(refused.delivery, "not-dispatched");
  assert.match(refused.nextAction, /storage space and Desktop cache permissions/);
});
test("native ACP remains usable after 8200 calls and keeps old calls fenced", async () => {
  const { connection, request } = fixture();
  let effects = 0;
  for (let index = 0; index < 8200; index++) {
    const current = { ...request, id: index, params: { ...request.params, callId: `call-${index}` } };
    assert.equal((await coreIngress(connection, current, () => { effects++; return { ok: true }; })).success, true);
  }
  assert.equal(effects, 8200);
  const original = { ...request, id: 0, params: { ...request.params, callId: "call-0" } };
  assert.equal(await coreIngress(connection, original, () => assert.fail()), undefined);
  assert.equal(failureBody(await coreIngress(connection, { ...original, id: "new-id" }, () => assert.fail())).code,
    "core_request_consumed");
  assert.equal(allowCoreResponse(connection, { id: 0 }), false);
  assert.equal(allowCoreResponse(connection, { id: "unrelated" }), true);
});
test("an exceptional ingress identity floor stays exact and discloses its measured overage", async () => {
  const { connection, request } = fixture(), longId = "\\".repeat(256);
  Object.assign(request.params, { threadId: longId, turnId: longId, callId: longId });
  request.params.arguments.message = "x".repeat(129 * 1024);
  const result = await coreIngress(connection, request, () => assert.fail());
  const body = failureBody(result);
  assert.deepEqual(body.source, { threadId: longId, turnId: longId, callId: longId });
  assert.equal(body.budgetFloorExceeded, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) > 2048);
});
test("main ingress snapshots arguments and consumes a call only once", async () => {
  const { connection, request } = fixture(); let calls = 0;
  const pending = coreIngress(connection, request, async (origin, args) => {
    calls++; assert.equal(args.message, "work"); assert.equal(origin.hostId, "local");
    return { ok: true, json: { childId: "child" } };
  });
  request.params.arguments.message = "changed";
  assert.equal(await coreIngress(connection, request, () => calls++), undefined);
  assert.equal((await pending).success, true); assert.equal(calls, 1);
  assert.equal((await coreIngress(connection, { ...request, id: 13 }, () => calls++)).success, false);
  assert.equal(calls, 1);
});
test("retired connection cannot dispatch after asynchronous scheduling", async () => {
  const { connection, request } = fixture(); let called = false;
  const pending = coreIngress(connection, request, () => { called = true; });
  connection.connection = {};
  assert.equal((await pending).success, false); assert.equal(called, false);
});
test("remote requests refuse and unrelated tools preserve upstream routing", async () => {
  const { connection, request } = fixture();
  connection.hostId = "remote";
  assert.equal((await coreIngress(connection, request, () => assert.fail())).success, false);
  request.params.namespace = "foreign";
  assert.equal(coreIngress(connection, request, () => assert.fail()), null);
});
test("turn completion and server resolution retire a waiting call", async () => {
  for (const event of [{ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn" } } },
    { method: "serverRequest/resolved", params: { requestId: 12 } }]) {
    const { connection, request } = fixture(); let called = false;
    const pending = coreIngress(connection, request, () => { called = true; });
    connection.notify(event);
    assert.equal((await pending).success, false); assert.equal(called, false);
  }
});
test("renderer response forgery and response replay are rejected", async () => {
  const { connection, request } = fixture();
  await coreIngress(connection, request, () => ({ ok: false }));
  assert.equal(allowCoreResponse(connection, { id: request.id, result: {} }), false);
  let delivered = 0;
  connection.handleClientResponse = async (response, current) => {
    assert.equal(allowCoreResponse(connection, response), true);
    assert.equal(allowCoreResponse(connection, response), false);
    if (current()) delivered++;
  };
  await sendCoreResponse(connection, request, { success: true }, connection.connection);
  await sendCoreResponse(connection, request, undefined, connection.connection);
  assert.equal(delivered, 1);
});
test("an unavailable replay index allows a host-minted failure but rejects forged responses", async () => {
  const { connection, request } = fixture();
  coreIngress.connections ??= new WeakMap();
  coreIngress.connections.set(connection, { has() { throw Error("index unavailable"); } });
  const result = await coreIngress(connection, request, () => assert.fail("must not dispatch"));
  assert.equal(failureBody(result).code, "core_replay_unavailable");
  assert.equal(allowCoreResponse(connection, { id: request.id, result: {} }), false);
  let delivered = 0;
  connection.handleClientResponse = async (response, current) => {
    assert.equal(allowCoreResponse(connection, response), true);
    assert.equal(allowCoreResponse(connection, response), false);
    if (current()) delivered++;
  };
  await sendCoreResponse(connection, request, result, connection.connection);
  assert.equal(delivered, 1);
});
test("patch requires unique receive and response anchors together", () => {
  const source = "this.requestUserInputAutoResolution.observeServerNotification(e);this.requestUserInputAutoResolution.observeServerRequest(e);for(let{methods:t,handler:n}of this.internalServerRequestHandlers){} async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}";
  const patched = applyCoreIngressSource(source);
  assert.notEqual(patched, source);
  assert.match(patched, /allowCoreResponse\(this,e\)/);
  assert.equal(applyCoreIngressSource(patched), patched);
  for (const version of [1, 2]) {
    assert.throws(() => applyCoreIngressSource(`${source}\n/*codexLinuxAcpCoreIngressV${version}*/`),
      /stale ACP core ingress injection/);
    assert.throws(() => applyCoreIngressSource(`${patched}\n/*codexLinuxAcpCoreIngressV${version}*/`),
      /stale ACP core ingress injection/);
  }
  assert.equal(applyCoreIngressSource(source + source), source + source);
  assert.equal(applyCoreIngressSource(source.split(" async ")[0]), source.split(" async ")[0]);
  for (const bad of [source.replace("this.requestUserInputAutoResolution.observeServerNotification(e);", ""),
    source + " this.requestUserInputAutoResolution.observeServerNotification(e);"])
    assert.equal(applyCoreIngressSource(bad), bad, "notification proof anchor must be unique");
});
test("patch accepts the three-parameter response shape in the current signed bundle", () => {
  // Upstream 26.1002 removed the getBackendResponseRouting prelude (no
  // occurrence left in the bundle) and added a third handler parameter.
  const source = "this.requestUserInputAutoResolution.observeServerNotification(e);this.requestUserInputAutoResolution.observeServerRequest(e);for(let{methods:t,handler:n}of this.internalServerRequestHandlers){} async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}";
  const patched = applyCoreIngressSource(source);
  assert.notEqual(patched, source);
  assert.match(patched, /allowCoreResponse\(this,e\)/);
  assert.match(patched, /\{if\(!allowCoreResponse\(this,e\)\)return;observePlanApproval\(this,e,true\);this\.userVerification\.remove\(e\.id\)/);
  assert.equal(applyCoreIngressSource(patched), patched);
  assert.equal(applyCoreIngressSource(source + source), source + source);
});
test("rspack decoder preserves the upstream request observations before the handler loop", () => {
  const source = 'class Connection{request(e){for(let{methods:t,handler:n}of(this.note(e),this.requestUserInputAutoResolution.observeServerRequest(e),this.internalServerRequestHandlers)){n(e)}return "upstream"}' +
    'notify(e){this.requestUserInputAutoResolution.observeServerNotification(e)}' +
    'async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}}';
  const patched = applyCoreIngressSource(source);
  assert.notEqual(patched, source);
  assert.equal(applyCoreIngressSource(patched), patched);
  const context = { exports: {}, require, Buffer };
  vm.runInNewContext(patched + ';exports.Connection=Connection;', context);
  const calls = [], connection = new context.exports.Connection();
  Object.assign(connection, { hostId: "remote", note: () => calls.push("note"),
    requestUserInputAutoResolution: { observeServerRequest: () => calls.push("observe") },
    internalServerRequestHandlers: [{ methods: new Set(), handler: () => calls.push("handler") }] });
  assert.equal(connection.request({ method: "other" }), "upstream");
  assert.deepEqual(calls, ["note", "observe", "handler"]);
});
test("core ingress discovers its main chunk by anchor and fails closed on ambiguity", (t) => {
  const source = "this.requestUserInputAutoResolution.observeServerNotification(e);this.requestUserInputAutoResolution.observeServerRequest(e);for(let{methods:t,handler:n}of this.internalServerRequestHandlers){} async handleClientResponse(e,t,n){this.userVerification.remove(e.id),this.turnCwds.observeClientResponse(e)}";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-core-ingress-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, ".vite", "build");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "bootstrap-signed.js"), source);
  fs.writeFileSync(path.join(dir, "src-other.js"), "const unrelated=true;");
  const [{ apply, status }] = descriptors;
  const first = apply(root);
  assert.deepEqual(first, { matched: 1, changed: 1 });
  assert.equal(status(first).status, "applied");
  assert.match(fs.readFileSync(path.join(dir, "bootstrap-signed.js"), "utf8"), /allowCoreResponse\(this,e\)/);
  const second = apply(root);
  assert.equal(status(second).status, "already-applied");
  fs.writeFileSync(path.join(dir, "src-duplicate.js"), source);
  const ambiguous = apply(root);
  assert.equal(ambiguous.reason, "core ingress asset not unique");
  assert.equal(status(ambiguous).status, "skipped-optional");
});

test("recovery-first reopen reaches native dispatch with the exact child and flag", async () => {
  const { connection, request } = fixture();
  request.params.arguments = { reopen_child_id: 'bound-child', recovery_first: true };
  let calls = 0;
  const result = await coreIngress(connection, request, (origin, args) => {
    origin.assertCurrent(); calls++;
    assert.equal(args.reopen_child_id, 'bound-child');
    assert.equal(args.recovery_first, true);
    assert.equal(args.message, undefined);
    return { ok: false, error: 'host must apply recovery-first admission' };
  });
  assert.equal(result.success, false);
  assert.equal(calls, 1);
});

"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const { createReplayIndex } = require("./replay-index.js");
const INITIAL_REMINDERS = {
  expectedGeneration: null,
  expectedRevision: 0,
  // Use a new receipt key so an existing bootstrap receipt has no conflict
  // with the new operation. The pristine revision check preserves that list.
  operationId: "desktop-default-reminders-bootstrap-v2",
  operations: [{ type: "load-defaults" }],
};
function assertSynchronous(check) {
  const result = check();
  if (result !== undefined && result !== true) {
    if (result && typeof result.then === "function") Promise.resolve(result).catch(() => {});
    throw Error("lifetime check must be synchronous");
  }
}
function releaseLease(lease) {
  try {
    const result = lease?.release?.();
    if (result && typeof result.then === "function") Promise.resolve(result).catch(() => {});
  } catch {}
}

// Main-process adapter for the task-list store. This helper is deliberately
// not registered by itself. The host must observe real app-server events and
// resolve the calling task's scope from host-owned identity evidence; a thread
// ID, renderer request, or model argument alone does not establish that scope.
function createTaskListIngress({ coordinator, resolveScope, replayRoot, authorizePolicy = null, authenticateMcp = null,
  memoryReader = null, remindersCoordinator = null }) {
  if (!coordinator || typeof coordinator.start !== "function" ||
      typeof resolveScope !== "function" || authorizePolicy !== null && typeof authorizePolicy !== "function" ||
      authenticateMcp !== null && typeof authenticateMcp !== "function" ||
      memoryReader !== null && typeof memoryReader?.call !== "function" ||
      remindersCoordinator !== null && typeof remindersCoordinator?.start !== "function" ||
      typeof replayRoot !== "string" || !path.isAbsolute(replayRoot) || path.normalize(replayRoot) !== replayRoot)
    throw Error("invalid task-list ingress dependencies");
  const states = new WeakMap(), unavailableConnections = new WeakMap(), permittedResponses = new WeakMap();
  const finalizer = new FinalizationRegistry(index => { try { index.close(); } catch {} });
  const names = new Set(["desktop_task_list_read", "desktop_task_list_update"]);
  if (remindersCoordinator !== null) {
    names.add("desktop_reminders_read");
    names.add("desktop_reminders_update");
    names.add("desktop_work_preflight");
  }
  if (memoryReader !== null) {
    names.add("desktop_memory_search");
    names.add("desktop_memory_read");
  }
  const id = value => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value);
  const requestId = value => typeof value === "string" && value.length > 0 && value.length <= 256 || Number.isSafeInteger(value);
  const response = (ok, value) => ({ success: ok, contentItems: [{ type: "inputText", text: JSON.stringify(value) }] });
  const failure = (code, delivery = "not_applied", reason = null) => response(false, { ok: false, code, delivery,
    ...(reason === null ? {} : { reason }),
    ...(code === "history_limit" ? { error: "Task-list history is full. You can still read it and retry earlier operations; start a new chat to continue updating a list." } : {}),
    ...(code === "request_unavailable" ? { error: "Task-list replay protection is unavailable or full. Restart the app; if it persists, check storage space and permissions." } : {}) });
  const local = connection => connection && connection.hostId === "local" &&
    typeof connection.isLocalAppServerConnection === "function" && connection.isLocalAppServerConnection() === true &&
    !connection.disposed && !!connection.connection;

  function stateFor(connection, recoverAccountEpoch = false) {
    let state = states.get(connection);
    if (!state || state.transport !== connection.connection ||
        (recoverAccountEpoch && !state.valid && state.accountRetired)) {
      if (state) {
        state.valid = false;
        state.accountRetired = false;
        for (const wake of [...state.waiters]) wake();
      }
      const index = state?.index ?? createReplayIndex(replayRoot);
      if (!state) finalizer.register(connection, index);
      const generation = crypto.randomBytes(16).toString("hex");
      const set = namespace => ({ has: key => index.get(namespace, key) !== undefined,
        add: key => index.set(namespace, key) });
      const map = namespace => ({ get: key => index.get(namespace, key),
        set: (key, value) => index.set(namespace, key, value) });
      state = { transport: connection.connection, valid: true, accountRetired: false,
        saturated: state?.saturated ?? false, turns: new Map(), intake: new Map(),
        refused: state?.refused ?? new Set(),
        index, closed: set("closed"),
        // IDs remain fenced across transport replacement on this connection.
        callIds: set("calls"), requestIds: set("requests"), items: map(`items:${generation}`), waiters: new Set() };
      states.set(connection, state);
    }
    return state;
  }

  function invalidate(connection) {
    const state = states.get(connection);
    if (!state) return;
    state.valid = false;
    state.accountRetired = false;
    for (const wake of [...state.waiters]) { try { wake(); } catch {} }
  }

  function observe(connection, event) {
    try { observeEvent(connection, event); } catch { invalidate(connection); }
  }
  function observeEvent(connection, event) {
    if (!local(connection)) return;
    let state = stateFor(connection);
    const p = event?.params;
    // An account change retires the current epoch, including every active
    // turn. A later wire-observed turn can establish a new epoch on the same
    // connection, but an old turn must never be revived.
    if (event?.method === "account/updated" || event?.method === "account/login/completed") {
      if (!state.valid) return;
      for (const [threadId, turnId] of state.turns)
        state.closed.add(JSON.stringify([threadId, turnId]));
      state.valid = false; state.accountRetired = true; state.turns.clear(); state.intake.clear();
      for (const wake of [...state.waiters]) wake();
      return;
    }
    if (!state.valid && state.accountRetired && event.method === "turn/started" &&
        id(p?.threadId) && id(p.turn?.id) && p.turn.status === "inProgress")
      state = stateFor(connection, true);
    if (!id(p?.threadId) || !state.valid) return;
    if (event.method === "turn/started") {
      if (!id(p.turn?.id) || p.turn.status !== "inProgress") return;
      const key = JSON.stringify([p.threadId, p.turn.id]);
      if (state.closed.has(key)) return;
      const prior = state.turns.get(p.threadId);
      if (prior && prior !== p.turn.id) {
        state.closed.add(JSON.stringify([p.threadId, prior]));
        state.intake.delete(p.threadId);
      }
      if (!state.turns.has(p.threadId) && state.turns.size >= 512) {
        // Retire the untracked turn permanently, even if a slot frees up.
        state.closed.add(key);
        return;
      }
      state.turns.set(p.threadId, p.turn.id);
    } else if (event.method === "turn/completed" && id(p.turn?.id) && state.turns.get(p.threadId) === p.turn.id) {
      state.closed.add(JSON.stringify([p.threadId, p.turn.id]));
      state.turns.delete(p.threadId);
      state.intake.delete(p.threadId);
    } else if (["item/started", "item/completed"].includes(event.method) && id(p.turnId) &&
        state.turns.get(p.threadId) === p.turnId && id(p.item?.id)) {
      const item = p.item, key = JSON.stringify([p.threadId, p.turnId, item.id]);
      const previous = state.items.get(key);
      // Only this feature's items or a waiting exact call occupy the ledger.
      if (!previous && !names.has(item.tool) && ![...state.waiters].some(wake => wake.key === key)) return;
      if (event.method === "item/completed") state.items.set(key, { retired: true });
      else if (!previous?.retired && !previous?.ambiguous) {
        let fingerprint;
        try {
          if (item.type !== "mcpToolCall" || item.server !== "codex_app" || !names.has(item.tool) ||
              item.status !== "inProgress" || !item.arguments || typeof item.arguments !== "object" ||
              Array.isArray(item.arguments)) throw Error("invalid event");
          const serialized = canonical(item.arguments);
          if (Buffer.byteLength(serialized) > 128 * 1024) throw Error("oversize event");
          fingerprint = crypto.createHash("sha256").update(serialized).digest("hex");
          if (previous && (previous.tool !== item.tool || previous.fingerprint !== fingerprint)) throw Error("conflicting event");
          state.items.set(key, { tool: item.tool, fingerprint });
        } catch { state.items.set(key, { ambiguous: true }); }
      }
    }
    for (const wake of [...state.waiters]) wake();
  }

  function canonical(value) {
    return JSON.stringify(value, (_key, entry) => entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
  }

  // Returns null for a different tool, otherwise one promise for the exact
  // core request. A duplicate transport request has already been consumed and
  // returns undefined rather than sending a second response.
  function handle(connection, request, additionalCheck = () => {}, signal = null) {
    const p = request?.params;
    if (request?.method !== "item/tool/call" || p?.namespace !== "codex_app" || !names.has(p?.tool)) return null;
    if (!local(connection) || !requestId(request.id)) return Promise.resolve(failure("invalid_origin"));
    const reqKey = JSON.stringify([typeof request.id, request.id]);
    const priorRefusals = unavailableConnections.get(connection);
    if (priorRefusals?.transport === connection.connection && priorRefusals.ids.has(reqKey))
      return Promise.resolve(undefined);
    let state;
    try { state = stateFor(connection); } catch {
      let unavailable = unavailableConnections.get(connection);
      if (!unavailable || unavailable.transport !== connection.connection) {
        unavailable = { transport: connection.connection, ids: new Set() };
        unavailableConnections.set(connection, unavailable);
      }
      if (unavailable.ids.has(reqKey)) return Promise.resolve(undefined);
      if (unavailable.ids.size >= 4096) return null;
      unavailable.ids.add(reqKey);
      return Promise.resolve(failure("request_unavailable"));
    }
    const unavailable = () => {
      state.valid = false; state.saturated = true;
      if (state.refused.has(reqKey)) return Promise.resolve(undefined);
      // Preserve duplicate-response fencing without allowing failure tracking
      // itself to grow without limit after the disk index becomes unavailable.
      if (state.refused.size >= 4096) return null;
      state.refused.add(reqKey);
      return Promise.resolve(failure("request_unavailable"));
    };
    try {
      if (state.refused.has(reqKey)) return Promise.resolve(undefined);
      if (state.requestIds.has(reqKey)) return Promise.resolve(undefined);
      if (state.saturated) return unavailable();
      state.requestIds.add(reqKey);
    } catch { return unavailable(); }
    if (!id(p.threadId) || !id(p.turnId) || !id(p.callId)) return Promise.resolve(failure("invalid_origin"));
    const callKey = JSON.stringify([p.threadId, p.turnId, p.callId]);
    let duplicate;
    try { duplicate = state.callIds.has(callKey); } catch { state.valid = false; state.saturated = true; return Promise.resolve(failure("request_unavailable")); }
    if (!state.valid || duplicate) {
      state.valid = false;
      return Promise.resolve(failure("request_unavailable"));
    }
    try { state.callIds.add(callKey); } catch { state.valid = false; state.saturated = true; return Promise.resolve(failure("request_unavailable")); }
    let unobserve = () => {}, retired = false, lifetime, scopeLease = null, policyLease = null, operation = null;
    const retire = () => { retired = true; operation?.retire(); };
    const cleanup = () => {
      try { if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", retire); } catch {}
      try { unobserve(); } catch {}
      releaseLease(scopeLease);
      releaseLease(policyLease);
    };
    try {
      if (state.turns.get(p.threadId) !== p.turnId || typeof connection.captureRequestLifetime !== "function" ||
          typeof connection.registerInternalNotificationHandler !== "function") throw Error("inactive turn");
      lifetime = connection.captureRequestLifetime();
      if (typeof lifetime !== "function") throw Error("invalid lifetime");
      const remove = connection.registerInternalNotificationHandler(event => {
        const params = event?.params;
        if (event.method === "account/updated" || event.method === "account/login/completed" ||
            event.method === "serverRequest/resolved" && params?.requestId === request.id ||
            params?.threadId === p.threadId && (event.method === "turn/completed" && params?.turn?.id === p.turnId ||
              event.method === "turn/started" && params?.turn?.id !== p.turnId ||
              event.method === "item/completed" && params?.turnId === p.turnId && params?.item?.id === p.callId)) retire();
      });
      if (typeof remove !== "function") throw Error("invalid observer");
      unobserve = remove;
      if (signal) {
        if (typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function") throw Error("invalid signal");
        signal.addEventListener("abort", retire, { once: true });
        if (signal.aborted) retire();
      }
    } catch { cleanup(); return Promise.resolve(failure("inactive_origin")); }
    const assertCurrent = () => {
      assertSynchronous(lifetime);
      if (retired || !state.valid || !local(connection) || connection.connection !== state.transport ||
          state.turns.get(p.threadId) !== p.turnId) throw Error("task-list origin retired");
      assertSynchronous(additionalCheck);
      if (scopeLease) assertSynchronous(() => scopeLease.assertCurrent());
      if (policyLease) assertSynchronous(() => policyLease.assertCurrent());
    };
    const origin = Object.freeze({ hostId: "local", threadId: p.threadId, turnId: p.turnId, callId: p.callId });
    let args;
    try {
      args = JSON.parse(JSON.stringify(p.arguments));
      if (!args || typeof args !== "object" || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) > 128 * 1024)
        throw Error("invalid arguments");
      assertCurrent();
    } catch { cleanup(); return Promise.resolve(failure("invalid_request")); }
    return Promise.resolve().then(async () => {
      assertCurrent();
      // resolveScope is owned by the host. It must not infer a root actor from
      // the model's arguments or merely from this thread ID.
      const resolved = await resolveScope(origin, assertCurrent, connection);
      let scope = resolved;
      if (resolved && typeof resolved === "object" && Object.hasOwn(resolved, "scope")) {
        scopeLease = resolved;
        if (typeof scopeLease.assertCurrent !== "function" || typeof scopeLease.release !== "function")
          throw Error("invalid task-list scope lease");
        scope = resolved.scope;
      }
      assertCurrent();
      // Authority is feature enablement (this ingress is installed only when
      // the feature is enabled) plus the authenticated origin above. No
      // task-list-specific managed restriction is enforced by an existing
      // Desktop surface, so this route requires no invented witness. If a
      // future managed surface exists and Main supplies a real check, it is
      // enforced as an additional restriction here.
      if (authorizePolicy !== null) {
        policyLease = await authorizePolicy(origin, connection, assertCurrent);
        if (!policyLease || typeof policyLease.assertCurrent !== "function") return failure("policy_unavailable");
        assertCurrent();
      }
      if (p.tool === "desktop_work_preflight") {
        if (Object.keys(args).length !== 0) return failure("invalid_request");
        const intake = state.intake.get(p.threadId);
        return intake?.remindersRead && intake.taskRead && intake.workRecorded
          ? response(true, { ok: true })
          : failure("desktop_work_intake_required");
      }
      if (p.tool === "desktop_memory_search" || p.tool === "desktop_memory_read") {
        const value = await memoryReader.call(p.tool, args, assertCurrent);
        assertCurrent();
        return response(true, { ok: true, ...value });
      }
      // The authenticated tool path always acts as "main": attribution comes
      // from this origin proof, never from arguments or reminder text.
      const isReminders = p.tool === "desktop_reminders_read" || p.tool === "desktop_reminders_update";
      const addsTask = p.tool === "desktop_task_list_update" &&
        Array.isArray(args.operations) && args.operations.some(item => item?.type === "add");
      const initializeReminders = async () => {
        operation = remindersCoordinator.start({ kind: "update", scope, input: INITIAL_REMINDERS,
          assertCurrent, actor: "bootstrap" });
        if (retired) operation.retire();
        const initialized = await operation.result;
        assertCurrent();
        // The pristine-revision check also protects owner edits, explicit
        // resets, and another caller's concurrent initialization.
        return initialized?.ok || initialized?.code === "revision_conflict";
      };
      if (remindersCoordinator !== null && addsTask && !await initializeReminders())
        return failure("default_reminders_unavailable");
      operation = isReminders
        ? remindersCoordinator.start({ kind: p.tool === "desktop_reminders_read" ? "read" : "update",
            scope, input: p.tool === "desktop_reminders_read" ? { ...args, includeArchived: false } : args,
            assertCurrent, actor: p.tool === "desktop_reminders_update" ? "main" : null })
        : coordinator.start({ kind: p.tool === "desktop_task_list_read" ? "read" : "update",
            scope, input: args, assertCurrent });
      if (retired) operation.retire();
      let result = await operation.result;
      if (p.tool === "desktop_reminders_read" && result?.ok && result.value.revision === 0) {
        if (!await initializeReminders()) return failure("default_reminders_unavailable");
        operation = remindersCoordinator.start({ kind: "read", scope, input: { ...args, includeArchived: false }, assertCurrent, actor: null });
        if (retired) operation.retire();
        result = await operation.result;
      }
      if (!result?.ok) return failure(result?.code ?? "request_unavailable", result?.delivery ?? "not_applied");
      try { assertCurrent(); }
      catch { return result.delivery === "read" ? failure("origin_retired") : failure("publication_uncertain", "unknown"); }
      if (remindersCoordinator !== null) {
        let intake = state.intake.get(p.threadId);
        if (p.tool === "desktop_reminders_read" && result.value.complete === true) {
          intake ??= { remindersRead: true, taskRead: false, workRecorded: false };
          state.intake.set(p.threadId, intake);
        } else if (intake?.remindersRead && p.tool === "desktop_task_list_read") {
          intake.taskRead = true;
        } else if (intake?.taskRead && p.tool === "desktop_task_list_update" && result.delivery === "committed" &&
            Array.isArray(args.operations) && args.operations.some(item =>
              (item?.type === "add" || item?.type === "update") && item.status === "in_progress")) {
          intake.workRecorded = true;
        }
      }
      return response(true, { ok: true, ...result.value });
    }).catch(error => {
      const code = typeof error?.code === "string" && /^[a-z_]{1,64}$/.test(error.code) ? error.code : "request_unavailable";
      return failure(code, code === "publication_uncertain" ? "unknown" : "not_applied");
    }).finally(cleanup);
  }

  // A matching event prevents argument substitution, but does not authenticate
  // a same-user pipe peer. The host must also provide a non-forgeable, live
  // transport witness for this exact caller; without one the MCP route is held.
  function handleMcp(getConnection, request, signal) {
    const p = request?.params;
    if (p?.namespace !== "codex_app" || !names.has(p?.tool)) return null;
    if (typeof getConnection !== "function" || request.callerSource !== "codex" || request.hostId !== "local" ||
        !id(p.threadId) || !id(p.turnId) || !id(p.callId) || !signal ||
        typeof signal.aborted !== "boolean" || typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function")
      return Promise.resolve(failure("invalid_origin", "not_applied", "invalid_call_metadata"));
    if (authenticateMcp === null) return Promise.resolve(failure("mcp_peer_unverified"));
    let connection, state, transport, params, fingerprint;
    try {
      connection = getConnection();
      if (!local(connection)) return Promise.resolve(failure("invalid_origin", "not_applied", "local_connection_unavailable"));
      state = states.get(connection); transport = connection.connection;
    } catch { return Promise.resolve(failure("invalid_origin", "not_applied", "local_connection_unavailable")); }
    try {
      params = JSON.parse(JSON.stringify(p));
      if (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments)) throw Error("invalid arguments");
      const encoded = canonical(params.arguments);
      if (Buffer.byteLength(encoded) > 128 * 1024) throw Error("oversize arguments");
      fingerprint = crypto.createHash("sha256").update(encoded).digest("hex");
    } catch { return Promise.resolve(failure("invalid_origin", "not_applied", "invalid_tool_arguments")); }
    const key = JSON.stringify([params.threadId, params.turnId, params.callId]);
    let peerLease;
    const refused = reason => { throw Object.assign(Error("task-list source unverified"), { reason }); };
    const check = () => {
      if (!peerLease || typeof peerLease.assertCurrent !== "function") refused("peer_retired");
      try { assertSynchronous(() => peerLease.assertCurrent()); } catch { refused("peer_retired"); }
      if (signal.aborted || !local(connection) || connection.connection !== transport ||
          getConnection() !== connection || state && state.transport !== transport) refused("connection_retired");
      if (!state) refused("connection_not_observed");
      if (!state.valid) refused("connection_retired");
      if (state.turns.get(params.threadId) !== params.turnId) refused("turn_not_active");
      const item = state.items.get(key);
      if (!item) refused("item_not_observed");
      if (item.retired) refused("item_retired");
      if (item.ambiguous) refused("item_ambiguous");
      if (item.tool !== params.tool) refused("tool_mismatch");
      if (item.fingerprint !== fingerprint) refused("arguments_mismatch");
    };
    const waitForItem = () => {
      try { check(); return Promise.resolve(); }
      catch (error) { if (error.reason !== "item_not_observed") return Promise.reject(error); }
      if (state.waiters.size >= 64) return Promise.reject(Object.assign(Error("waiter capacity"), { reason: "waiter_capacity" }));
      const deadline = performance.now() + 1000;
      return new Promise((resolve, reject) => {
        let timer, finished = false;
        const finish = error => {
          if (finished) return;
          finished = true; clearTimeout(timer); state.waiters.delete(wake); signal.removeEventListener("abort", wake);
          if (error) reject(error); else resolve();
        };
        const wake = () => {
          try { check(); finish(); }
          catch (error) {
            if (error.reason !== "item_not_observed" || performance.now() >= deadline) finish(error);
          }
        };
        wake.key = key;
        state.waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
        timer = setTimeout(() => finish(Object.assign(Error("registration deadline"), { reason: "item_not_observed" })), 1000);
        wake();
      });
    };
    return Promise.resolve().then(async () => {
      try {
        try {
          peerLease = await authenticateMcp(request, connection, signal);
          if (!peerLease || typeof peerLease.assertCurrent !== "function") return failure("mcp_peer_unverified");
        } catch { return failure("mcp_peer_unverified"); }
        try { await waitForItem(); check(); } catch (error) {
          const reasons = new Set(["peer_retired", "connection_not_observed", "connection_retired", "turn_not_active",
            "item_not_observed", "item_retired", "item_ambiguous", "tool_mismatch", "arguments_mismatch", "waiter_capacity"]);
          return failure("mcp_source_unverified", "not_applied", reasons.has(error?.reason) ? error.reason : "source_unavailable");
        }
        const synthetic = "task-list-mcp:" + crypto.createHash("sha256").update(key).digest("hex");
        return await handle(connection, { id: synthetic, method: "item/tool/call", params }, check, signal) ?? failure("request_unavailable");
      } finally { releaseLease(peerLease); }
    });
  }

  function allowResponse(connection, value) {
    const state = states.get(connection), key = JSON.stringify([typeof value?.id, value?.id]);
    const unavailable = unavailableConnections.get(connection);
    const transport = permittedResponses.get(value);
    if (transport) {
      permittedResponses.delete(value);
      return transport === connection.connection && (!state || state.transport === transport || unavailable?.transport === transport);
    }
    if (unavailable?.transport === connection.connection && unavailable.ids.has(key)) return false;
    if (!state) return true;
    if (state.refused.has(key)) return false;
    try { if (!state.requestIds.has(key)) return true; } catch { return false; }
    return false;
  }

  function sendResponse(connection, request, result, transport) {
    if (result === undefined) return;
    if (!local(connection) || connection.connection !== transport || typeof connection.handleClientResponse !== "function") return;
    const value = { id: request.id, result };
    permittedResponses.set(value, transport);
    return connection.handleClientResponse(value, () => connection.connection === transport);
  }

  return Object.freeze({ observe, invalidate, handle, handleMcp, allowResponse, sendResponse });
}

// The callback must read the exact thread through the same captured local
// app-server connection, and the host must retire this resolver on an account
// or profile change. These checks intentionally recognize only the observed
// root Desktop shape. Unknown or older metadata is unavailable, not a root.
function createRootTaskScopeResolver({ profile, readThread }) {
  if (typeof profile !== "string" || !profile || profile.length > 512 || typeof readThread !== "function")
    throw Error("invalid task-list scope resolver");
  return async (origin, assertCurrent) => {
    const refuse = () => { const error = Error("unverified task-list root"); error.code = "unsupported_origin"; throw error; };
    if (origin?.hostId !== "local" || typeof origin.threadId !== "string" || !origin.threadId ||
        typeof assertCurrent !== "function") return refuse();
    assertSynchronous(assertCurrent);
    const thread = await readThread(origin.threadId, { includeTurns: false });
    assertSynchronous(assertCurrent);
    if (!thread || typeof thread !== "object" || Array.isArray(thread) || thread.id !== origin.threadId ||
        !Object.hasOwn(thread, "parentThreadId") || thread.parentThreadId !== null ||
        thread.sessionId !== thread.id || thread.source !== "vscode" ||
        thread.threadSource != null && thread.threadSource !== "user") return refuse();
    return Object.freeze({ profile, rootTask: thread.id });
  };
}

module.exports = { createTaskListIngress, createRootTaskScopeResolver };

"use strict";

// Electron's signed app-server-host utility owns the authenticated decoder.
// Transfer this port alongside its existing local connection port. Renderer
// IPC and tool arguments have no access to it.
function createAcpNativeUtilityRelay(approvalObserver) {
  // Only these codex_app item families cross the utility boundary. Main's
  // ingress still proves the exact active turn, call id, tool and arguments.
  const taskListMcpTools = new Set([
    "desktop_task_list_read", "desktop_task_list_update", "desktop_memory_search", "desktop_memory_read",
    "desktop_reminders_read", "desktop_reminders_update",
  ]);
  let peer = null;
  function retire() {
    if (!peer) return;
    const old = peer;
    peer = null;
    for (const request of old.requests.values()) request.reject(Error("ACP native connection retired"));
    old.port.close();
  }
  function bind(port, lookup, ownerPort) {
    if (!port) return;
    retire();
    const session = peer = { port, lookup, raw: null, transport: null, plans: new Map(), requests: new Map(), sequence: 0 };
    port.on("message", ({ data }) => {
      if (peer !== session || data?.type !== "result") return;
      const request = session.requests.get(data.sequence);
      if (!request) return;
      session.requests.delete(data.sequence);
      if (session.raw !== lookup() || request.transport !== session.raw?.connection) {
        request.reject(Error("ACP native connection retired"));
        return;
      }
      try {
        const body = JSON.parse(data.result.contentItems[0].text);
        request.resolve({ ok: data.result.success === true, json: body });
      } catch { request.reject(Error("ACP main dispatch unavailable")); }
    });
    ownerPort.once("close", () => { if (peer === session) retire(); });
    port.once("close", () => { if (peer === session) retire(); });
    port.start();
  }
  function sessionFor(connection) {
    if (!peer || peer.lookup() !== connection || connection.hostId !== "local" ||
      connection.isLocalAppServerConnection() !== true || connection.disposed || !connection.connection) return null;
    if (peer.raw !== connection || peer.transport !== connection.connection) {
      const state = peer;
      for (const request of state.requests.values()) request.reject(Error("ACP native transport replaced"));
      state.requests.clear();
      state.raw = connection;
      state.transport = connection.connection;
      state.plans.clear();
      state.port.postMessage({ type: "reset" });
    }
    return peer;
  }
  function observe(connection, event, source) {
    // Inspect the pending request before the response consumes it. Approval
    // facts contain only metadata, never the plan text or native answers.
    const saved = approvalObserver.connections?.get(connection);
    const threadId = source === "response" ? saved?.requests.get(event?.id)?.threadId :
      event?.method === "serverRequest/resolved" ? saved?.requests.get(event?.params?.requestId)?.threadId :
      event?.params?.threadId;
    approvalObserver(connection, event, source === "response");
    const state = sessionFor(connection);
    if (!state) return;
    const planState = approvalObserver.connections?.get(connection);
    if (!planState?.valid) {
      if (state.plans.size) {
        state.plans.clear();
        state.port.postMessage({ type: "clear-plans" });
      }
    } else if (typeof threadId === "string" && threadId.length <= 256) {
      const turn = planState.turns.get(threadId);
      const projectPending = entry => entry ? {
        callId: typeof entry.callId === "string" && entry.callId.length > 0 && entry.callId.length <= 256
          ? entry.callId : null,
        planItemId: typeof entry.planItemId === "string" && entry.planItemId.length <= 256
          ? entry.planItemId : null,
        digest: typeof entry.digest === "string" && entry.digest.length <= 128
          ? entry.digest : null,
        approvalRequest: entry.approvalRequest === true,
        approvalLike: entry.approvalLike === true,
        // The verifier distinguishes a request a later input retired, and one whose response has
        // arrived, from the still-current request. Dropping either would judge a superseded approval
        // as a current one against the revised plan.
        retired: entry.retired === true,
        responded: entry.responded === true,
        choiceLabels: Array.isArray(entry.choiceLabels) && entry.choiceLabels.length <= 32 &&
          entry.choiceLabels.every(label => typeof label === "string" && label.length <= 256)
          ? [...entry.choiceLabels] : null,
      } : null;
      const pending = projectPending(turn?.pending);
      const resolvedPending = Array.isArray(turn?.resolvedPending) && turn.resolvedPending.length <= 16
        ? turn.resolvedPending.map(projectPending).filter(Boolean) : [];
      const plan = turn ? { id: turn.id, plan: turn.plan, approval: turn.approval,
        pending, resolvedWithoutAnswer: !!pending && turn.resolvedWithoutAnswer === true,
        resolvedPending, inputConflict: turn.inputConflict, explicitRefusal: turn.explicitRefusal } : null;
      const fingerprint = JSON.stringify(plan);
      if (plan ? state.plans.get(threadId) !== fingerprint : state.plans.has(threadId)) {
        if (plan) state.plans.set(threadId, fingerprint);
        else state.plans.delete(threadId);
        state.port.postMessage({ type: "plan", threadId, plan });
      }
    }
    if (source !== "notification") return;
    const p = event.params, method = event.method;
    if (method === "turn/started" || method === "turn/completed") {
      state.port.postMessage({ type: "notification", event: { method, params: {
        threadId: p?.threadId, turn: { id: p?.turn?.id, status: p?.turn?.status } } } });
    } else if (method === "account/updated" || method === "account/login/completed") {
      state.port.postMessage({ type: "notification", event: { method } });
    } else if (method === "serverRequest/resolved") {
      state.port.postMessage({ type: "notification", event: { method, params: { requestId: p?.requestId } } });
    } else if ((method === "item/started" || method === "item/completed") && p?.item && (
      typeof p.item.type !== "string" || p.item.type === "mcpToolCall" && (
        typeof p.item.server !== "string" || typeof p.item.tool !== "string" ||
        ["acp_send_child_task", "acp_cancel_child_task", "acp_dispatch_child_transfer", "acp_autopilot"].includes(p.item.tool) ||
        (p.item.server === "codex_app" && taskListMcpTools.has(p.item.tool))
      )
    )) {
      const argumentsSize = p.item.arguments == null ? 0 : Buffer.byteLength(JSON.stringify(p.item.arguments));
      state.port.postMessage({ type: "notification", event: { method, params: {
        threadId: p.threadId, turnId: p.turnId, item: {
          id: p.item.id, type: p.item.type, server: p.item.server, tool: p.item.tool,
          status: p.item.status, arguments: argumentsSize <= 128 * 1024 ? p.item.arguments : null
        } } } });
    }
  }
  function dispatch(connection, request) {
    const state = sessionFor(connection);
    if (!state || state.requests.size >= 64) return Promise.reject(Error("ACP native dispatch unavailable"));
    const sequence = ++state.sequence;
    return new Promise((resolve, reject) => {
      state.requests.set(sequence, { resolve, reject, transport: state.transport });
      try { state.port.postMessage({ type: "call", sequence, request }); }
      catch (error) { state.requests.delete(sequence); reject(error); }
    });
  }
  return { bind, observe, dispatch };
}

function createAcpNativeMainRelay(approvalObserver, observeMcpSource, coreIngress,
  MessageChannelMain = require("electron").MessageChannelMain) {
  let peer = null;
  function createPort(hostId, signal, ownerPort) {
    if (hostId !== "local") return [];
    if (peer) peer.close();
    const { port1, port2 } = new MessageChannelMain();
    let facade = null, transport = null, lifetime = null, unobserve = null;
    const listeners = new Set(), plans = new Map();
    let deferred = [], deferredBytes = 0;
    const clearPlans = () => {
      for (const [threadId, proof] of plans) {
        if (approvalObserver.checks?.get(threadId) === proof) approvalObserver.checks.delete(threadId);
      }
      plans.clear();
    };
    const current = () => {
      if (peer !== session || signal.aborted || !facade || !transport || facade.getConnectionState() !== "connected")
        throw Error("ACP native connection retired");
      lifetime ??= facade.captureRequestLifetime();
      const result = lifetime();
      if (result !== undefined && result !== true) throw Error("ACP native connection retired");
    };
    const connection = {
      hostId,
      isLocalAppServerConnection: () => facade !== null,
      get connection() { try { current(); return transport; } catch { return null; } },
      get disposed() { return this.connection === null; },
      captureRequestLifetime() {
        current();
        const activeTransport = transport;
        return () => { current(); if (activeTransport !== transport) throw Error("ACP native transport replaced"); };
      },
      registerInternalNotificationHandler(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      readThread: (...args) => facade.readThread(...args),
      getLocalProcessId: () => facade?.getLocalProcessId?.() ?? null,
      getThreadProjectAssignment: (...args) => facade.getThreadProjectAssignment?.(...args),
      get threadWorkspaceStorage() { return facade?.threadWorkspaceStorage; }
    };
    const session = {
      connection,
      get facade() { return facade; },
      bind(value) {
        if (value?.hostId !== hostId || typeof value.captureRequestLifetime !== "function") return;
        unobserve?.();
        facade = value;
        unobserve = facade.registerInternalConnectionStateHandler?.(drain);
        drain();
      },
      close() {
        if (peer !== session) return;
        peer = null;
        clearPlans();
        deferred = [];
        listeners.clear();
        unobserve?.();
        port1.close();
        signal.removeEventListener("abort", session.close);
        ownerPort.removeListener("close", session.close);
      }
    };
    peer = session;
    signal.addEventListener("abort", session.close, { once: true });
    ownerPort.once("close", session.close);
    port1.once("close", session.close);
    const sendResult = (sequence, result) => {
      if (peer === session) port1.postMessage({ type: "result", sequence, result });
    };
    function project(data) {
      if (data.type === "notification") {
        observeMcpSource(connection, data.event);
        globalThis.__codexLinuxLiveTaskListIngressV1?.observe(connection, data.event);
        for (const handler of listeners) handler(data.event);
      } else if (data.type === "call") {
        const result = coreIngress(connection, data.request, (origin, args, witnesses) =>
          globalThis.__codexLinuxAcpCoreDispatchV1?.(origin, args, witnesses) ??
            Promise.reject(Error("ACP main dispatch unavailable")));
        Promise.resolve(result).then(result => sendResult(data.sequence, result)).catch(() => {});
      }
    }
    function drain() {
      try { current(); } catch { return false; }
      const frames = deferred;
      deferred = [];
      deferredBytes = 0;
      for (const frame of frames) project(frame);
      return true;
    }
    port1.on("message", ({ data }) => {
      if (peer !== session) return;
      if (data?.type === "reset") {
        clearPlans();
        deferred = [];
        deferredBytes = 0;
        transport = {};
        lifetime = null;
        return;
      }
      if (data?.type === "clear-plans") { clearPlans(); return; }
      if (!transport) return;
      // The upstream facade publishes connection readiness on a separate port.
      // Keep the newest raw plan projection even before that publication; its
      // linked connection cannot authorize a check until the facade is ready.
      if (data?.type === "plan") {
        const checks = approvalObserver.checks ??= new Map();
        if (data.plan === null) {
          if (checks.get(data.threadId) === plans.get(data.threadId)) checks.delete(data.threadId);
          plans.delete(data.threadId);
        } else if (checks.has(data.threadId) || checks.size < 512) {
          const proof = { connection, state: { valid: true, transport }, turn: data.plan };
          plans.set(data.threadId, proof);
          checks.set(data.threadId, proof);
        }
      } else if (data?.type === "notification" || data?.type === "call") {
        if (drain()) project(data);
        else if (lifetime) {
          // A captured lifetime already retired. New authority requires an
          // authenticated reset, not re-capture on an old transport.
          if (data.type === "call") sendResult(data.sequence, null);
        } else {
          deferredBytes += Buffer.byteLength(JSON.stringify(data));
          if (deferred.length >= 512 || deferredBytes > 1024 * 1024) session.close();
          else deferred.push(data);
        }
      }
    });
    port1.start();
    return [port2];
  }
  return {
    createPort,
    bind: facade => peer?.bind(facade),
    connection: original => peer && peer.facade === original ? peer.connection : original
  };
}

module.exports = { createAcpNativeMainRelay, createAcpNativeUtilityRelay };

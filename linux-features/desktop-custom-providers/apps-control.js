"use strict";

// Serialized into the renderer. Keep dependencies and credentials out of this
// function; Apps is a task override, never a write to shared CLI configuration.
function createDesktopAppsControl({ storage = null, document: doc = globalThis.document, deferUnknownTasks = false, channel = undefined } = {}) {
  const prefix = "codex-linux-desktop-apps-v1:";
  const applied = new Map(), requestedOnLoad = new Map(), requests = new WeakMap(), clients = new WeakSet();
  const listeners = new Set();
  const channelState = { seq: 0, pending: new Map(), listening: false, cooldownUntil: 0, failures: 0 }, lastSync = new Map();
  let error = null, lastStamp = 0, saveSequence = 0, clockSequence = 0;
  const instance = globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const validId = id => typeof id === "string" && id.length > 0 && id.length <= 256;
  const key = id => prefix + (id == null ? "default" : "thread:" + encodeURIComponent(id));
  const requestKey = id => key(id) + ":latest-request";
  const seenKey = id => prefix + "seen:" + (id == null ? "default" : encodeURIComponent(id));
  const seenRevisions = new Set(), seenWriters = new Map();
  function parseRevision(rev) {
    if (typeof rev !== "string") return null;
    const idx = rev.lastIndexOf(":");
    if (idx <= 0 || idx >= rev.length - 1) return null;
    const count = Number(rev.slice(idx + 1));
    if (!Number.isSafeInteger(count) || count <= 0) return null;
    return { writer: rev.slice(0, idx), count };
  }
  function commitSeen(id, history) {
    if (!history || typeof history !== "object") return;
    const taskPrefix = id ?? "default";
    if (Array.isArray(history.revisions)) {
      for (const rev of history.revisions) {
        if (typeof rev === "string" && rev.length > 0) {
          const scoped = `${taskPrefix}:${rev}`;
          if (!seenRevisions.has(scoped)) {
            if (seenRevisions.size >= 512) {
              const oldest = seenRevisions.keys().next().value;
              seenRevisions.delete(oldest);
            }
            seenRevisions.add(scoped);
          }
          const p = parseRevision(rev);
          if (p) {
            const writerKey = `${taskPrefix}:${p.writer}`;
            seenWriters.set(writerKey, Math.max(seenWriters.get(writerKey) ?? 0, p.count));
          }
        }
      }
    }
    if (history.writers && typeof history.writers === "object") {
      for (const [writer, count] of Object.entries(history.writers)) {
        if (Number.isSafeInteger(count) && count > 0) {
          const writerKey = `${taskPrefix}:${writer}`;
          seenWriters.set(writerKey, Math.max(seenWriters.get(writerKey) ?? 0, count));
        }
      }
    }
  }
  function loadSeen(id) {
    try {
      const rec = record(id);
      if (rec?.history) {
        commitSeen(id, rec.history);
      } else if (rec?.revision && rec.revision !== "legacy") {
        commitSeen(id, { revisions: [rec.revision, rec.base].filter(Boolean), writers: {} });
      }
      const raw = store().getItem(seenKey(id));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed) commitSeen(id, parsed);
      }
    } catch {}
  }
  function nextHistory(id, rec, previousHistory = null) {
    const taskPrefix = id ?? "default";
    const prefixStr = `${taskPrefix}:`;
    const revSet = new Set();
    const writers = {};

    if (Array.isArray(previousHistory?.revisions)) {
      for (const r of previousHistory.revisions) {
        if (typeof r === "string" && r.length > 0) revSet.add(r);
      }
    }
    if (previousHistory?.writers && typeof previousHistory.writers === "object") {
      for (const [w, c] of Object.entries(previousHistory.writers)) {
        if (Number.isSafeInteger(c) && c > 0) writers[w] = Math.max(writers[w] ?? 0, c);
      }
    }

    for (const item of seenRevisions) {
      if (item.startsWith(prefixStr)) {
        revSet.add(item.slice(prefixStr.length));
      }
    }
    for (const [k, count] of seenWriters.entries()) {
      if (k.startsWith(prefixStr)) {
        const w = k.slice(prefixStr.length);
        writers[w] = Math.max(writers[w] ?? 0, count);
      }
    }

    if (typeof rec?.revision === "string" && rec.revision.length > 0 && rec.revision !== "legacy") {
      revSet.add(rec.revision);
      const parsed = parseRevision(rec.revision);
      if (parsed) {
        writers[parsed.writer] = Math.max(writers[parsed.writer] ?? 0, parsed.count);
      }
    }
    if (typeof rec?.base === "string" && rec.base.length > 0) {
      revSet.add(rec.base);
    }

    const revisions = Array.from(revSet).slice(-128);
    return { revisions, writers };
  }
  // Renderer choices reach the main process on a read request that carries them
  // in a field the main route removes before the app-server sees the request.
  // The main process owns the persisted choice. The renderer keeps a mirror of it,
  // plus its own undelivered changes, and reaches the main process over its fetch route.
  const CHANNEL_URL = "vscode://codex/codex-linux-desktop-apps", CHANNEL_TIMEOUT_MS = 4000;
  const CHANNEL_COOLDOWN_MS = 60000, CHANNEL_MAX_COOLDOWN_MS = 900000;
  const SYNC_MS = 2000, PENDING_LIMIT = 64;
  // Retain timestamps for compatibility with choices saved by older builds.
  function stamp() {
    const now = Date.now();
    lastStamp = now > lastStamp ? now : lastStamp + 1;
    return lastStamp;
  }
  // Sequence numbers order Apps choices instead of the wall clock. A choice
  // advances past the record its writer observed and past anything this control
  // has issued, so clock steps and same-millisecond writes cannot reorder it.
  function nextSequence(observed) {
    clockSequence = Math.max(clockSequence, observed?.seq ?? 0) + 1;
    return clockSequence;
  }
  function store() {
    const result = storage ?? globalThis.localStorage;
    if (!result) throw Error("Cannot read or save the Desktop Apps setting.");
    return result;
  }
  // The saved record for a task: the choice and the moment it was made. A
  // value saved before the record format existed carries no moment, so it is
  // the oldest record and any newer choice replaces it.
  function record(id) {
    const raw = store().getItem(key(id));
    return raw === null || raw === "" ? null : parseRecord(raw);
  }
  // A stored value: a legacy boolean, or the versioned choice with its moment,
  // its revision, and whether a main-process route has been sent it.
  function parseRecord(raw) {
    if (raw === "true" || raw === "false") return { enabled: raw === "true", at: 0, seq: 0, revision: "legacy", delivered: false, raw, origin: "user", base: null, source: "save", history: null };
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw Error("Cannot read the Desktop Apps setting."); }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
        parsed.version !== 1 || typeof parsed.enabled !== "boolean" || !Number.isSafeInteger(parsed.at) ||
        (parsed.seq !== undefined && !(Number.isSafeInteger(parsed.seq) && parsed.seq >= 0)) ||
        (parsed.delivered !== undefined && typeof parsed.delivered !== "boolean") ||
        (parsed.origin !== undefined && parsed.origin !== "user" && parsed.origin !== "default") ||
        (parsed.base !== undefined && parsed.base !== null && (typeof parsed.base !== "string" || parsed.base.length === 0 || parsed.base.length > 256)) ||
        (parsed.history !== undefined && parsed.history !== null && (typeof parsed.history !== "object" || Array.isArray(parsed.history))))
      throw Error("Cannot read the Desktop Apps setting.");
    return { enabled: parsed.enabled, at: parsed.at, seq: parsed.seq ?? 0, raw,
      revision: typeof parsed.revision === "string" ? parsed.revision : "legacy", delivered: parsed.delivered === true,
      origin: parsed.origin === "default" ? "default" : "user",
      base: typeof parsed.base === "string" ? parsed.base : (parsed.base === null ? null : undefined), source: parsed.source === "applied" ? "applied" : "save",
      history: parsed.history && typeof parsed.history === "object" ? parsed.history : null };
  }
  // The saved choice for a task, or null when the task has no saved choice.
  function saved(id) {
    const found = record(id);
    return found === null ? null : found.enabled;
  }
  // The effective state this control knows for a task, or undefined when the
  // task was not configured here. A cold resume states what was requested, not
  // what a loaded task runs, so it is kept apart from the proven state.
  function effective(id) {
    if (id == null) return undefined;
    if (applied.has(id)) return applied.get(id);
    return requestedOnLoad.get(id);
  }
  function desired(id = null) {
    if (id != null && !validId(id)) throw Error("Invalid task for the Desktop Apps setting.");
    const persisted = saved(id);
    if (persisted !== null) return persisted;
    // A task this session configured runs with a known state. Report it
    // instead of the upstream-parity fallback, or the menu would offer an
    // action for a state the task is not in.
    const known = id == null ? undefined : applied.get(id);
    if (known !== undefined) return known;
    // Existing tasks retain Apps until the owner explicitly chooses otherwise.
    return id != null;
  }
  function choicePayload(choice) {
    const payload = { version: 1, at: choice.at, enabled: choice.enabled, revision: choice.revision };
    // Absence means a user choice, so records written by older builds stay valid.
    if (choice.origin === "default") payload.origin = "default";
    if (choice.base === null) payload.base = null;
    else if (typeof choice.base === "string" && choice.base.length > 0) payload.base = choice.base;
    if (Number.isSafeInteger(choice.seq) && choice.seq > 0) payload.seq = choice.seq;
    if (choice.source === "applied") payload.source = "applied";
    if (choice.history && typeof choice.history === "object" && !Array.isArray(choice.history)) payload.history = choice.history;
    return payload;
  }
  // A user choice beats a synthesized default. A choice that names the stored
  // revision as the state it observed beats that record regardless of wall
  // clock. Otherwise the later sequence wins. Writers that did not observe each other
  // can share a sequence; then a save outranks an applied record. No wall clock takes
  // part in the order.
  function supersedes(incoming, stored, id = null) {
    if (stored == null) return true;
    loadSeen(id);
    const incomingUser = incoming.origin !== "default";
    const storedUser = stored.origin !== "default";
    if (incomingUser && !storedUser) return true;
    if (!incomingUser && storedUser) return false;

    if (typeof incoming.base === "string") {
      return incoming.base === stored.revision;
    }

    if (incoming.base === null && incoming.source !== "applied" && incomingUser) {
      if (incoming.revision === stored.revision) return false;
      if (stored.base != null && incoming.revision === stored.base) return false;
      const taskPrefix = id ?? "default";
      if (seenRevisions.has(`${taskPrefix}:${incoming.revision}`)) return false;
      const inParsed = parseRevision(incoming.revision);
      const stParsed = parseRevision(stored.revision);
      if (inParsed && stParsed && inParsed.writer === stParsed.writer && inParsed.count <= stParsed.count) {
        return false;
      }
      if (inParsed && inParsed.count <= (seenWriters.get(`${taskPrefix}:${inParsed.writer}`) ?? 0)) {
        return false;
      }
      return true;
    }

    const incomingSeq = incoming.seq ?? 0, storedSeq = stored.seq ?? 0;
    if (incomingSeq !== storedSeq) return incomingSeq > storedSeq;

    return incoming.source !== "applied" && stored.source === "applied";
  }
  function writeApplied(id, choice) {
    loadSeen(id);
    const stored = record(id);
    if (stored !== null && !supersedes(choice, stored, id)) return;
    const history = nextHistory(id, choice, stored?.history);
    const value = JSON.stringify(choicePayload({ ...choice, history }));
    store().setItem(key(id), value);
    if (store().getItem(key(id)) === value) {
      commitSeen(id, history);
    }
  }
  function save(id, enabled) {
    if (typeof enabled !== "boolean" || (id != null && !validId(id))) throw Error("Invalid Desktop Apps setting.");
    // A revision distinguishes even repeated identical choices made in the
    // same millisecond, including choices from another control instance.
    // base is the revision this choice observed, so a clock step backwards
    // still supersedes the record the owner was looking at.
    const previous = record(id);
    const payload = choicePayload({ enabled, at: stamp(), revision: `${instance}:${++saveSequence}`,
      base: previous?.revision ?? null, seq: nextSequence(previous) });
    const target = store(), value = JSON.stringify(payload);
    target.setItem(key(id), value);
    if (target.getItem(key(id)) !== value) throw Error("Cannot save the Desktop Apps setting.");
    error = null;
    void deliver(id);
    refresh();
  }

  function requestSender(client) {
    return typeof client?.sendRequest === "function"
      ? (method, p) => client.sendRequest(method, p)
      : typeof client?.send === "function" && typeof client?.createRequest === "function"
        ? (method, p) => client.send(client.createRequest(method, p))
        : typeof client?.enqueueRequest === "function"
          ? (method, p) => client.enqueueRequest(method, p)
          : null;
  }
  // ---- The main process's record, reached over the channel. ----
  // The bridge sender is the default. A host may pass its own sender, or false to
  // run without a channel, in which case the renderer behaves as it did before.
  function channelSend() {
    if (channel === false || Date.now() < channelState.cooldownUntil) return null;
    if (typeof channel === "function") return channel;
    const bridge = globalThis.electronBridge;
    return bridge && typeof bridge.sendMessageFromView === "function" && typeof window !== "undefined" ? bridgeSend : null;
  }
  function bridgeSend(body) {
    return new Promise((resolve, reject) => {
      const requestId = `apps-${instance}-${++channelState.seq}`;
      const timer = setTimeout(() => {
        channelState.pending.delete(requestId);
        reject(Error("Desktop Apps request timed out."));
      }, CHANNEL_TIMEOUT_MS);
      channelState.pending.set(requestId, { resolve, reject, timer });
      if (!channelState.listening) {
        window.addEventListener("message", onChannelMessage);
        channelState.listening = true;
      }
      const payload = { type: "codex-linux-host-request", requestId, method: "POST", url: CHANNEL_URL, body: JSON.stringify(body) };
      try {
        const CustomEventClass = typeof CustomEvent === "function"
          ? CustomEvent
          : (typeof window !== "undefined" && typeof window.CustomEvent === "function" ? window.CustomEvent : null);
        const event = CustomEventClass
          ? new CustomEventClass("codex-message-from-view", { detail: payload })
          : { type: "codex-message-from-view", detail: payload };
        event.__codexForwardedViaBridge = true;
        globalThis.electronBridge?.sendMessageFromView?.(payload)?.catch?.(() => {});
        if (typeof window?.dispatchEvent === "function") {
          window.dispatchEvent(event);
        }
      } catch (error) {
        clearTimeout(timer);
        channelState.pending.delete(requestId);
        reject(error);
      }
    });
  }
  function onChannelMessage(event) {
    const data = event?.data;
    if (data?.type !== "codex-linux-host-response") return;
    const waiting = channelState.pending.get(data.requestId);
    if (!waiting) return;
    channelState.pending.delete(data.requestId);
    clearTimeout(waiting.timer);
    if (data.responseType !== "success") {
      waiting.reject(Error(typeof data.error === "string" ? data.error : "Desktop Apps request failed."));
      return;
    }
    try { waiting.resolve(JSON.parse(String(data.bodyJsonString ?? "null"))); }
    catch { waiting.reject(Error("Desktop Apps response is invalid.")); }
  }
  // Resolves with the body, or null when there is no channel. Each consecutive failure
  // doubles the cooldown, up to a maximum; while it lasts, the renderer behaves as it
  // did before the channel existed, and a success resets it.
  async function channelRequest(body) {
    const send = channelSend();
    if (send === null) return null;
    try {
      const reply = await send(body);
      channelState.failures = 0;
      return reply;
    } catch (error) {
      channelState.failures += 1;
      const wait = CHANNEL_COOLDOWN_MS * 2 ** Math.min(channelState.failures - 1, 10);
      channelState.cooldownUntil = Date.now() + Math.min(wait, CHANNEL_MAX_COOLDOWN_MS);
      throw error;
    }
  }
  function validRecord(item) {
    return item !== null && typeof item === "object" && typeof item.enabled === "boolean" &&
      Number.isSafeInteger(item.at) && item.at >= 0 && typeof item.revision === "string" &&
      (item.seq === undefined || (Number.isSafeInteger(item.seq) && item.seq >= 0)) &&
      (item.source === undefined || item.source === "applied" || item.source === "save") &&
      item.revision.length > 0 && item.revision.length <= 256 &&
      (item.origin === undefined || item.origin === "user" || item.origin === "default") &&
      (item.base === undefined || item.base === null || (typeof item.base === "string" && item.base.length > 0 && item.base.length <= 256));
  }
  function publicRecord(id) {
    const item = record(id);
    return item === null ? null : { enabled: item.enabled, at: item.at, seq: item.seq, revision: item.revision,
      source: item.source === "applied" ? "applied" : "save" };
  }
  // The main process's side. A read returns its record. A write stores the incoming
  // choice when it supersedes the stored one; otherwise the stored choice is kept
  // and returned so the sender adopts it. Anything else is refused.
  function serve(request) {
    if (request === null || typeof request !== "object") throw Error("Invalid Desktop Apps request.");
    const id = request.task ?? null;
    if (id !== null && !validId(id)) throw Error("Invalid Desktop Apps request.");
    if (request.op === "get") return { record: publicRecord(id) };
    if (request.op !== "put" || !validRecord(request.record)) throw Error("Invalid Desktop Apps request.");
    loadSeen(id);
    const storedFull = record(id);
    const stored = publicRecord(id);
    if (storedFull !== null && !supersedes(request.record, storedFull, id)) return { status: "kept", record: stored };
    const seq = Math.max(nextSequence(storedFull), request.record.seq ?? 0);
    const history = nextHistory(id, request.record, storedFull?.history);
    const toStore = { ...request.record, seq, history };
    const value = JSON.stringify(choicePayload(toStore));
    store().setItem(key(id), value);
    if (store().getItem(key(id)) !== value) throw Error("Cannot save the Desktop Apps setting.");
    commitSeen(id, history);
    return { status: "stored", record: publicRecord(id) };
  }
  // The renderer's undelivered choice for a key, or null when none is pending.
  function pendingItem(id) {
    try {
      const item = record(id);
      return item !== null && !item.delivered ? item : null;
    } catch { return null; }
  }
  // Undelivered choices in this renderer's store, bounded, for a flush.
  function pendingChoices() {
    const found = new Map();
    const target = store(), count = Math.min(Number(target.length) || 0, 10000);
    for (let index = 0; index < count && found.size < PENDING_LIMIT; index++) {
      const name = typeof target.key === "function" ? target.key(index) : null;
      if (typeof name !== "string" || !name.startsWith(prefix) || name.endsWith(":latest-request")) continue;
      const suffix = name.slice(prefix.length);
      let id = null;
      if (suffix === "default") id = null;
      else if (suffix.startsWith("thread:")) {
        try { id = decodeURIComponent(suffix.slice("thread:".length)); }
        catch { continue; }
        if (!validId(id)) continue;
      } else continue;
      const item = pendingItem(id);
      if (item !== null) found.set(id, item);
    }
    return found;
  }
  // Puts the mirror into the state the main process returned, unless a newer local
  // choice was written while the request was in flight. A cleared record is removed
  // from the mirror only when it was a copy of the main process's record.
  function adopt(id, before, authoritative) {
    if (store().getItem(key(id)) !== before) return;
    if (validRecord(authoritative)) {
      let prevHistory = undefined;
      try {
        const parsedBefore = before ? JSON.parse(before) : null;
        if (parsedBefore?.history && typeof parsedBefore.history === "object") {
          prevHistory = parsedBefore.history;
        }
      } catch {}
      const value = JSON.stringify({ version: 1, at: authoritative.at, enabled: authoritative.enabled,
        revision: authoritative.revision, delivered: true,
        ...(authoritative.seq > 0 ? { seq: authoritative.seq } : {}),
        ...(authoritative.source === "applied" ? { source: "applied" } : {}),
        ...(prevHistory ? { history: prevHistory } : {}) });
      if (value !== before) {
        store().setItem(key(id), value);
        refresh();
      }
      return;
    }
    let held = null;
    try { held = before === null || before === "" ? null : parseRecord(before); } catch { held = null; }
    if (held !== null && held.delivered) {
      store().setItem(key(id), "");
      refresh();
    }
  }
  // Stores an undelivered choice in the main process, which keeps its own record
  // when that one is newer. The mirror then takes the record the main process holds.
  async function deliver(id) {
    const item = pendingItem(id);
    if (item === null || channel === false) return true;
    const before = store().getItem(key(id));
    try {
      const reply = await channelRequest({ op: "put", task: id, record: choicePayload(item) });
      if (reply === null) return false;
      if (reply.status === "kept") {
        error = "Desktop Apps choice was superseded by another window.";
        adopt(id, before, reply.record ?? null);
        refresh();
        return false;
      }
      adopt(id, before, reply.record ?? null);
      return true;
    } catch { refresh(); return false; }
  }
  // Reads the main process's record for a task, or for the new-chat default (null).
  // An undelivered choice is stored first, so the main process decides between it
  // and its own record. Resolves false only when the channel exists and failed.
  async function syncRecord(id) {
    if (channelSend() === null) return channel === false || channelState.failures === 0;
    if (pendingItem(id) !== null) {
      await deliver(id);
      return channelState.failures === 0;
    }
    const before = store().getItem(key(id));
    try {
      const reply = await channelRequest({ op: "get", task: id });
      if (reply !== null) adopt(id, before, reply.record ?? null);
      return true;
    } catch { return false; }
  }
  // Delivers every undelivered local choice. Each is decided by the main process on
  // its own timestamp, so a choice made before the channel existed still arrives.
  async function flush() {
    for (const id of pendingChoices().keys()) {
      if (!(await deliver(id))) break;
    }
  }
  // Refreshes a task's record, or the default, at most once per interval, from the
  // render paths, so the menu shows choices the main process made since the last read.
  function scheduleSync(id) {
    if (id !== null && !validId(id)) return;
    if (channelSend() === null) return;
    const slot = id ?? "default", now = Date.now();
    if (now - (lastSync.get(slot) ?? -Infinity) < SYNC_MS) return;
    lastSync.set(slot, now);
    void flush().then(() => syncRecord(id)).catch(() => {});
  }

  function state(id = null) {
    const enabled = desired(id), active = id == null ? null : applied.get(id);
    // Only a known effective state can disagree with the saved choice. An
    // unknown state is not a pending difference and must not be reported as
    // one, or a restarted app would claim every task needs a restart.
    const known = active ?? (id == null ? undefined : requestedOnLoad.get(id));
    const pending = id != null && known !== undefined && known !== enabled;
    return { enabled, active, pending };
  }
  function syncNotice(id) {
    if (channel === false) return null;
    const pending = pendingItem(id) !== null;
    const outage = channelState.failures > 0;
    // A delivered record still reports an outage. The pending notice clears
    // only after main has stored this choice and the channel is healthy.
    if (!pending && !outage) return null;
    if (outage || channelSend() === null) return "Not saved yet · reopen to retry";
    return "Saving Apps setting…";
  }
  function recordResult(method, params, result) {
    const request = params && typeof params === "object" ? requests.get(params) : null;
    if (request && validId(result?.thread?.id)) {
      const id = result.thread.id;
      if (method === "thread/resume") {
        // Loaded-list and resume are not atomic across windows. A successful
        // resume response contains no effective Apps flag, so keep it unknown.
        applied.delete(id);
        requestedOnLoad.set(id, request.enabled);
      } else applied.set(id, request.enabled);
      // Persistence failure must not turn a successful task creation into a
      // failed request (which could create a second task on retry).
      try {
        // Record the choice the task runs with, using the ordering token
        // captured when it was applied. A fresh stamp here would outrank an
        // undelivered user choice. A synthesized Apps-on parity default for
        // an existing task is not stored, so it cannot beat that choice.
        // A new task's Off default is stored: without a record the task id
        // would fall back to Apps on. Only write when the saved choice is
        // still the one observed when the request was routed.
        const stored = record(id);
        const latest = request.priorId === null || (request.priorId === id &&
          request.routeToken !== undefined && store().getItem(requestKey(id)) === request.routeToken);
        const unchanged = request.priorRaw !== undefined && (request.priorId === id
          ? (stored?.raw ?? null) === request.priorRaw : stored === null);
        if ((request.explicit || stored === null) && latest && unchanged && request.persist !== false && request.choice)
          writeApplied(id, request.choice);
      } catch { error = "Cannot save the Desktop Apps setting."; }
      refresh();
    }
  }

  function bind(client) {
    if (clients.has(client)) return;
    const hasEnqueue = typeof client?.enqueueRequest === "function";
    const hasSend = typeof client?.send === "function";
    const hasSendRequest = typeof client?.sendRequest === "function";
    if (!hasEnqueue && !hasSend && !hasSendRequest) {
      throw Error("Desktop Apps request dispatch is unavailable.");
    }
    if (hasEnqueue) {
      const enqueue = client.enqueueRequest;
      client.enqueueRequest = async function(method, params, ...rest) {
        const result = await enqueue.call(this, method, params, ...rest);
        recordResult(method, params, result);
        return result;
      };
    } else if (hasSend) {
      const send = client.send;
      client.send = async function(req, ...rest) {
        const result = await send.call(this, req, ...rest);
        if (req && typeof req === "object") {
          recordResult(req.method, req.params, result);
        }
        return result;
      };
    } else if (hasSendRequest) {
      const sendReq = client.sendRequest;
      client.sendRequest = async function(method, params, ...rest) {
        const result = await sendReq.call(this, method, params, ...rest);
        recordResult(method, params, result);
        return result;
      };
    }
    clients.add(client);
  }
  // The runtime owns the list of methods that configure a task and passes the
  // kind it resolved: "create" for a new task, "resume" or "fork" for an
  // existing one. A creation path the runtime does not know must not reach
  // this control: the task would keep upstream's own Apps configuration and
  // would have no recorded choice.
  async function route(kind, params, hostId, client) {
    if (hostId !== "local") return params;
    if (kind !== "create" && kind !== "resume" && kind !== "fork") return params;
    if (params == null || typeof params !== "object") return params;
    // The main process's record is read first, so the capture below is the choice this
    // request is based on. When that read fails, only an undelivered local choice is
    // forwarded; otherwise the request defers to the main process.
    const taskId = kind === "create" ? null : (validId(params.threadId) ? params.threadId : undefined);
    if (taskId !== undefined && !(await syncRecord(taskId)) && pendingItem(taskId) === null) return params;
    // Capture the choice this request is based on, after the read above.
    // New and forked tasks have no known destination until their response.
    const explicit = typeof params.config?.features?.apps === "boolean" ? params.config.features.apps : null;
    let enabled;

    if (kind === "create") {
      // No bridge yet: the renderer's empty mirror would inject Apps off over
      // a default the main process already holds. Leave the create to main.
      if (explicit === null && saved(null) === null && channel !== false && channelSend() === null) return params;
      enabled = explicit !== null ? explicit : desired();
    } else {
      if (!validId(params.threadId)) return params;
      // A renderer with no saved or applied choice for this task cannot tell what
      // the task runs with. It leaves the decision to the host, which holds the
      // task's own choice; forwarding the renderer's parity default as an explicit
      // value would overwrite that choice.
      if (deferUnknownTasks && explicit === null && saved(params.threadId) === null && !applied.has(params.threadId)) return params;
      enabled = explicit !== null ? explicit : desired(params.threadId);
    }

    const priorId = kind === "resume" && validId(params.threadId) ? params.threadId : null;
    let priorRaw = null;
    let routeToken;
    if (priorId !== null) {
      try {
        priorRaw = record(priorId)?.raw ?? null;
        routeToken = `${instance}:${++saveSequence}`;
        store().setItem(requestKey(priorId), routeToken);
      }
      catch { priorRaw = undefined; }
    }
    bind(client);

    if (kind === "resume") {
      const sendReq = requestSender(client);
      if (!sendReq) throw Error("Cannot verify whether the task can apply its Desktop Apps setting.");
      const loaded = await sendReq("thread/loaded/list", {});
      if (!Array.isArray(loaded?.data) || loaded.data.some(id => !validId(id)) || loaded.nextCursor != null) {
        throw Error("Cannot verify whether the task can apply its Desktop Apps setting.");
      }
      // Upstream ignores config overrides on loaded tasks. Never claim a
      // choice has taken effect on the strength of that successful resume.
      if (loaded.data.includes(params.threadId)) {
        if (priorId !== null) {
          try { store().removeItem(requestKey(priorId)); } catch {}
        }
        return params;
      }
    }
    const result = { ...params, config: { ...params.config,
      features: { ...params.config?.features, apps: enabled } } };
    let choiceBase = null, choiceSeqBase = 0;
    if (priorId !== null) {
      try {
        const observed = record(priorId);
        choiceBase = observed?.revision ?? null;
        choiceSeqBase = observed?.seq ?? 0;
      } catch { choiceBase = null; choiceSeqBase = 0; }
    }
    // Token from the moment the choice was applied, not from when the reply arrives.
    const taskKey = kind === "create" ? null : params.threadId;
    const inherited = taskKey !== null && (saved(taskKey) !== null || applied.has(taskKey));
    const choice = { enabled, at: stamp(), seq: nextSequence({ seq: choiceSeqBase }), source: "applied",
      revision: `${instance}:${++saveSequence}`,
      ...(choiceBase ? { base: choiceBase } : {}),
      ...(explicit === null && !inherited ? { origin: "default" } : {}) };
    // Resume or fork of a task with no saved or applied choice forwards Apps
    // parity for this request only. Persisting that fallback would be a
    // synthesized default and could outrank an undelivered user choice.
    // A fork that inherits a saved source choice is that choice, so it is stored.
    const synthesizedParity = explicit === null && kind !== "create" && !inherited;
    requests.set(result, { enabled, explicit: explicit !== null, priorId, priorRaw, routeToken, choice,
      persist: !synthesizedParity });
    return result;
  }
  function refresh() {
    for (const listener of listeners) listener();
  }
  function toggle(id) {
    const active = effective(id);
    let enabled;
    try { enabled = desired(id); }
    catch { error = "Cannot read the Desktop Apps setting."; refresh(); throw Error(error); }
    // A change that is still pending is cancelled by returning to the state
    // the task runs. Otherwise the action flips the state the task is in.
    const next = active !== undefined && active !== enabled ? active : !enabled;
    try { save(id, next); }
    catch { error = "Cannot save the Desktop Apps setting."; refresh(); throw Error(error); }
  }
  function Setup({ react, jsx, supported, disabled }) {
    const [, update] = react.useState(0);
    react.useEffect(() => {
      const listener = () => update(value => value + 1);
      listeners.add(listener);
      return () => listeners.delete(listener);
    }, []);
    let enabled = false, unavailable = false;
    try { enabled = desired(); } catch { unavailable = true; }
    const label = unavailable ? "Apps unavailable" : "Apps " + (enabled ? "On" : "Off");
    const detail = error ?? syncNotice(null) ?? (unavailable ? "Cannot read the Desktop Apps setting." :
      supported ? "Default for new local chats" : "Apps control is available for local chats");
    return jsx("button", { type: "button", "data-codex-desktop-apps-setup": "",
      "aria-pressed": enabled, "aria-label": label + ". " + detail, title: detail,
      disabled: disabled || !supported || unavailable,
      className: "shrink-0 rounded-md px-2 py-1 text-sm hover:bg-white/5 focus-visible:outline focus-visible:outline-2 disabled:opacity-50",
      style: { color: "inherit", background: "transparent", border: 0, borderRadius: "6px",
        padding: "3px 4px", font: "inherit", cursor: "pointer",
        display: "inline-flex", alignItems: "center", gap: "7px" },
      onClick: () => { try { toggle(null); } catch {} }, children: [
        jsx("svg", { viewBox: "0 0 20 20", width: 16, height: 16, fill: "none", stroke: "currentColor",
          strokeWidth: 1.4, "aria-hidden": true, children: [
            jsx("path", { d: "M3 3h5v5H3zM12 3h5v5h-5zM3 12h5v5H3zM12 12h5v5h-5z" })] }),
        jsx("span", { children: label })] });
  }
  function setupElement(element, { react, jsx, selection, presentation, disabled, hidden = false }) {
    scheduleSync(null);
    // These native selectors own only the new-chat location controls. Existing
    // chat controls use a separate path and the task menu below.
    if (hidden || presentation === "menu") return element;
    return [element, jsx(Setup, { react, jsx, supported: selection?.kind === "local", disabled }, "desktop-apps-setup")];
  }
  function menuItems(items, { id, hostId, surface, jsx }) {
    scheduleSync(id);
    if (hostId !== "local" || surface !== "header" || !validId(id)) return items;
    const index = items.findIndex(item => item.id === "archive-thread");
    if (index < 0) return items;
    let current, unavailable = false;
    try { current = state(id); } catch { unavailable = true; }
    const action = unavailable ? "Apps unavailable" : current?.pending ?
      "Cancel " + (current.enabled ? "enabling" : "disabling") + " apps" :
      current?.enabled ? "Disable apps" : "Enable apps";
    const status = error ?? syncNotice(id) ?? (unavailable ? "Cannot read the Desktop Apps setting." :
      current?.pending ? "Restart required" : "Applies after restart");
    const item = { id: "desktop-apps-toggle", enabled: !unavailable,
      message: { id: "desktop.apps.toggle", defaultMessage: "{action}<note>{status}</note>",
        description: "Per-chat Apps action and when it takes effect" },
      messageValues: { action, status, note: children => jsx("span", {
        style: { display: "block", fontSize: "10px", opacity: 0.7, lineHeight: "15px" }, children }) },
      onSelect: () => { try { toggle(id); } catch {} } };
    return [...items.slice(0, index + 1), { id: "desktop-apps-separator", type: "separator" }, item, ...items.slice(index + 1)];
  }
  if (doc && typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("storage", event => { if (event.key == null || event.key.startsWith(prefix)) refresh(); });
  }
  if (channelSend() !== null) void flush().catch(() => {});
  return { route, desired, save, state, setupElement, menuItems, serve, flush, syncRecord };
}

module.exports = { createDesktopAppsControl };

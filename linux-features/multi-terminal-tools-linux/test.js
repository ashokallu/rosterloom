"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");

const manifest = require("./feature.json");
const { patchTerminalHost, TERMINAL_LIST_METHOD } = require("./host-terminal.js");
const {
  PATCH_MARKER,
  applyMultiTerminalToolsLinuxPatch,
  descriptors,
  preserveWorkbenchTerminalAttachment,
  runtimeSource,
} = require("./patch.js");

test("Workbench remapping preserves a started terminal's attachment and keyboard delivery", () => {
  const source = `class Manager {
    startedSessionIds = new Set();
    attachedSessionIds = new Set();
    screens = new Map();
    sessionConversations = new Map();
    listeners = new Map();
    pendingSessionActions = new Map();
    setSessionMapping(id, key) { this.sessionConversations.set(id, key); }
    addSessionForConversation(e,t=this.makeId(),n){return this.setSessionMapping(t,e,n),this.attachedSessionIds.delete(t),this.screens.delete(t),t}
    write(id, data) {
      if (this.attachedSessionIds.has(id) && this.listeners.has(id)) {
        this.listeners.get(id)(data);
      } else {
        this.pendingSessionActions.set(id, data);
      }
    }
  } Manager;`;
  const patched = preserveWorkbenchTerminalAttachment(source);
  assert.ok(patched);
  assert.equal(preserveWorkbenchTerminalAttachment(patched), patched);
  assert.equal(preserveWorkbenchTerminalAttachment(source + source), null);
  assert.equal(preserveWorkbenchTerminalAttachment(source.replace("this.attachedSessionIds.delete(t)", "this.detach(t)")), null);

  const Manager = vm.runInNewContext(patched);
  const manager = new Manager();
  const seen = [];
  manager.addSessionForConversation("original", "started");
  manager.startedSessionIds.add("started");
  manager.attachedSessionIds.add("started");
  manager.screens.set("started", true);
  manager.listeners.set("started", data => seen.push(data));
  manager.addSessionForConversation("workbench", "started", { activate: true });
  manager.write("started", "input\r");
  assert.equal(manager.sessionConversations.get("started"), "workbench");
  assert.deepEqual(seen, ["input\r"]);
  assert.equal(manager.pendingSessionActions.has("started"), false);
  assert.equal(manager.screens.get("started"), true);

  manager.attachedSessionIds.add("unstarted");
  manager.screens.set("unstarted", true);
  manager.addSessionForConversation("workbench", "unstarted");
  assert.equal(manager.attachedSessionIds.has("unstarted"), false);
  assert.equal(manager.screens.has("unstarted"), false);
});

test("host inventory and keyboard input retain the exact terminal through a local write failure", async () => {
  const source = `class Manager {
    flushInit(s,f=!1){let x=s.scrollback.read();return x}
    transfer(w,c,h,s,n){
      this.deleteConversationMapping(w.id,String(c),h),s.conversationId=n,this.sessionsByWindowConversation.set(n,s);
    }
    async performSessionAction({session,action}) {
      try { return await action(); } catch { this.sessions.delete(session.id); }
    }
    write(o,t,r){let n=this.sessions.get(t),i=n.backend;
      return this.performSessionAction({session:n,action:async()=>{let e=null;
        try{await i.write(r)}catch(t){if(null==n.environmentId)throw t;e=(0,errors.format)(t)}this.sessions.get(n.id)===n&&n.backend===i&&n.inputError!==e&&(n.inputError=e,this.send(o,{type:"input-status",error:e}));
      }});
    }
  }
  class Service {
    write(s,d){this.flushOutput(),this.terminalManager.write(this.origin,s,d)}
    flushOutput(){}
  }
  ({ Manager, Service });`;
  const patched = patchTerminalHost(source);
  assert.ok(patched);
  assert.equal(patchTerminalHost(patched), patched);
  const { Manager, Service } = vm.runInNewContext(patched, {
    crypto: globalThis.crypto, errors: { format: error => error.message },
  });
  const origin = { id: 1, isDestroyed: () => false };
  const host = new Manager();
  const session = {
    id: "live", owner: origin, ownerId: origin.id, conversationId: "own",
    attached: true, controller: new AbortController(), backend: {}, cwd: "/project", hostId: "local",
  };
  const aborted = new AbortController();
  aborted.abort();
  host.pendingCreates = new Map();
  host.actionRestartPromises = new Map();
  host.sessions = new Map([
    [session.id, session],
    ["retained", { ...session, id: "retained", attached: false }],
    ["other-chat", { ...session, id: "other-chat", conversationId: "other" }],
    ["other-window", { ...session, id: "other-window", owner: { ...origin } }],
    ["aborted", { ...session, id: "aborted", controller: aborted }],
  ]);
  const service = Object.assign(new Service(), { terminalManager: host, origin });
  const rows = service[TERMINAL_LIST_METHOD]("own");
  assert.equal(rows.length, 2);
  assert.ok(rows.some(row => row.terminal_id === "live" && row.attached));
  assert.ok(rows.some(row => row.terminal_id === "retained" && !row.attached));
  const statuses = [];
  host.send = (_origin, event) => statuses.push(event.error);
  let writes = 0;
  session.backend.write = async () => {
    if (++writes === 1) throw new Error("PTY write failed");
  };
  await host.write(origin, session.id, "test input");
  assert.equal(host.sessions.get(session.id), session);
  assert.deepEqual(statuses, ["Terminal input could not be delivered."]);
  assert.equal(writes, 1);
  await host.write(origin, session.id, "manual retry");
  assert.deepEqual(statuses, ["Terminal input could not be delivered.", null]);
  assert.equal(writes, 2);
  service.origin = { ...origin };
  assert.equal(service[TERMINAL_LIST_METHOD]("own").length, 0);
});

const upstream = [
  "var $Hr,eUr,tUr=n((()=>{$Hr=`read_thread_terminal`,eUr={name:$Hr,description:`Read the current app terminal output for this desktop thread.`,inputSchema:{type:`object`,properties:{},additionalProperties:!1}}}));",
  "var Ap={getConversationSnapshot(){},getSnapshot(){},getSnapshotForConversation(){},addSessionForConversation(){},closeSessionForConversation(){},create(){},write(){},setTitle(){},subscribeToSessionSnapshot(){},isSessionStarted(){},hasUserInteraction(){},getWorkspaceBinding(){},getPreservedAlternateScreenMode(){}};",
  // Mirrors the official copied-output contract: the truncation helper, the
  // tail-replace guard, and the append guard all reference one limit.
  "var H7e=16e3;function truncateSnapshot(e){if(e.length<=H7e)return e;let t=e.slice(-16e3);return e.length<=H7e*2?t:structuredClone(t)}function terminalBuffer(t,n){return t.length>=H7e?t:n.buffer+t}function appendSnapshotBuffer(t,n){return{truncated:n.buffer.length+t.length>H7e}};",
  "async function Ltr({hostId:e,threadId:t}){let{window:n}=ztr.parse(await Ftr({type:`app.get_summary`},{sourceHostId:e,sourceThreadId:t}))}",
  "function iqo(a,t){return Ap.getSnapshotForConversation(Ul(t))}",
  "function lb(e){let n={conversationId:`server-id`};switch(n.routeKind){case`local-thread`:{let t=e(xy,n.conversationId);return Dy(t!=null&&e(vy,t)===n.conversationId?t:n.conversationId)}}}",
  "async function JKo(){let L=[NAr,eUr,...k&&P?[QUn]:[]].map(e=>({type:`function`,...e}));return L}",
  "async function ZZo(e,o,s,h){let m;switch(o.tool){case $Hr:{let t=Ul(s);m=await iqo(o.arguments,e.get(xy,t)??t);break}case MAr:m=await jAr({scope:e,argumentsValue:o.arguments,hostId:h,threadId:s});break;default:m=mv(`Unsupported dynamic tool`)}return m}",
  "var lQo=new Set([h6n,$Hr,uv]);",
  "function asl(e,t){return`background-terminal:${e}:${t}`}",
  "function rHo(e){switch(e.value.routeKind){case`home`:return{conversationId:e.value.clientThreadId};case`local-thread`:return{conversationId:e.value.conversationId};default:return null}}",
  "thread terminal-generated init-log attached sessionSnapshots conversationSessions activeSessionId sessionIds tabTitlesBySessionId cwdBySessionId terminal:",
].join("");

test("multi-terminal-tools-linux is opt-in and owns one enforced descriptor", () => {
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(descriptors.map(({ id }) => id), ["multi-terminal-app-tools"]);
  assert.equal(descriptors[0].enforceWhenEnabled ?? true, true);
});

test("multi-terminal patch injects the complete tool surface once", () => {
  const patched = applyMultiTerminalToolsLinuxPatch(upstream);
  assert.notEqual(patched, upstream);
  assert.equal(patched.split(PATCH_MARKER).length - 1, 1);
  for (const name of [
    "list_thread_terminals",
    "create_thread_terminal",
    "show_thread_terminal",
    "read_thread_terminal_by_id",
    "wait_thread_terminal",
    "stage_thread_terminal_input",
    "submit_thread_terminal_input",
    "close_thread_terminal",
    "get_desktop_context",
  ]) {
    assert.match(patched, new RegExp(name, "g"));
  }
  assert.match(patched, /codexLinuxTerminalToolDefinitions\(\)/);
  assert.match(patched, /codexLinuxListThreadTerminals/);
  assert.match(patched, /codexLinuxSubmitThreadTerminalInput/);
  assert.match(patched, /getHostService\(\)\.write/);
  assert.match(patched, /delivered:!0/);
  assert.match(patched, /H7e=131072/);
  assert.doesNotMatch(patched, /H7e=16e3/);
  assert.match(patched, /maximum:131072/);
  for (const name of [
    "list_thread_terminals",
    "create_thread_terminal",
    "show_thread_terminal",
    "read_thread_terminal_by_id",
    "wait_thread_terminal",
    "stage_thread_terminal_input",
    "submit_thread_terminal_input",
    "close_thread_terminal",
    "get_desktop_context",
  ]) {
    const key = ["create_thread_terminal", "list_thread_terminals", "get_desktop_context"].includes(name)
      ? "codexLinuxTerminalKey"
      : `await codexLinuxResolveTerminalKey\\("${name}",o\\.arguments,codexLinuxTerminalKey,t\\)`;
    assert.match(
      patched,
      new RegExp(`case \`${name}\`:\\{let t=Ul\\(s\\),codexLinuxTerminalCandidate=e\\.get\\(xy,t\\),codexLinuxTerminalKey=codexLinuxTerminalCandidate!=null&&e\\.get\\(vy,codexLinuxTerminalCandidate\\)===t\\?codexLinuxTerminalCandidate:t;m=await codexLinux\\w+\\(o\\.arguments,${key}[,)]`),
    );
  }
  assert.doesNotMatch(patched, /o\.arguments,e\.get\(vy,/);
  assert.match(patched, /a=typeof t\?\.get==="function"\?t\.get\(vy,e\)\?\?null:null/);
});

test("an unrelated 16e3 constant cannot be mistaken for the copied-output limit", () => {
  // Official 26.915 introduced a dictation path whose minified audio sample
  // rate is also 16e3; the old filter accepted it and skipped the feature.
  const audio = "function startDictation(){let n=new MediaStreamTrackGenerator({kind:`audio`}),a=16e3,o=!1;" +
    "return{rate:a,ready:e=>e.length>=a&&e.length<=a)return,stop:()=>o=!0}}";
  const patched = applyMultiTerminalToolsLinuxPatch(upstream + audio);
  assert.equal(patched.split(PATCH_MARKER).length - 1, 1);
  assert.match(patched, /H7e=131072/);
  assert.doesNotMatch(patched, /H7e=16e3/);
  // The unrelated constant is untouched.
  assert.match(patched, /a=16e3/);
});

test("multi-terminal patch skips a bundle without the exact copied-output contract", () => {
  for (const weakened of [
    upstream.replace("if(e.length<=H7e)return e;", ""),
    upstream.replace("return e.length<=H7e*2?t:structuredClone(t)", "return t"),
    upstream.replace("truncated:n.buffer.length+t.length>H7e", "truncated:!1"),
  ]) {
    assert.equal(applyMultiTerminalToolsLinuxPatch(weakened), weakened);
  }
});

test("multi-terminal patch is idempotent", () => {
  const once = applyMultiTerminalToolsLinuxPatch(upstream);
  assert.equal(applyMultiTerminalToolsLinuxPatch(once), once);
});

test("multi-terminal patch fails closed on incomplete upstream contracts", () => {
  for (const missing of [
    "read_thread_terminal",
    "getConversationSnapshot",
    "addSessionForConversation",
    "subscribeToSessionSnapshot",
    "appendSnapshotBuffer",
    "background-terminal:",
    "case MAr",
  ]) {
    const fixture = upstream.replaceAll(missing, "contract-removed");
    assert.equal(
      applyMultiTerminalToolsLinuxPatch(fixture),
      fixture,
      `patch should reject contract without ${missing}`,
    );
  }
});

test("multi-terminal patch rejects duplicate candidate anchors", () => {
  const definition = upstream.slice(0, upstream.indexOf(";var Ap="));
  const duplicated = `${definition};${upstream}`;
  assert.equal(applyMultiTerminalToolsLinuxPatch(duplicated), duplicated);
});

test("multi-terminal patch rejects duplicate snapshot-capacity anchors", () => {
  const duplicated = `${upstream};var H7e=16e3`;
  assert.equal(applyMultiTerminalToolsLinuxPatch(duplicated), duplicated);
});

function runtimeHarness({ exactHost = false } = {}) {
  const snapshots = new Map([
    ["terminal-a", { cwd: "/work/a", shell: "zsh", title: "A", buffer: "ready-a", truncated: false }],
    ["terminal-b", { cwd: "/work/a", shell: "zsh", title: "B", buffer: "ready-b", truncated: false }],
  ]);
  const conversations = new Map([
    [
      "thread-a",
      {
        activeSessionId: "terminal-a",
        sessionIds: ["terminal-a", "terminal-b"],
        tabTitlesBySessionId: { "terminal-a": "A", "terminal-b": "B" },
        cwdBySessionId: { "terminal-a": "/work/a", "terminal-b": "/work/a" },
      },
    ],
  ]);
  const started = new Set(["terminal-a", "terminal-b"]);
  const attached = new Set(["terminal-a", "terminal-b"]);
  const alternateModes = new Map();
  const listeners = new Map();
  const writes = [];
  const hostWrites = [];
  const opened = [];
  let sequence = 2;
  const refreshConversation = (threadId) => {
    const conversation = conversations.get(threadId);
    if (conversation == null) return;
    conversation.tabTitlesBySessionId = Object.fromEntries(
      conversation.sessionIds.map((id) => [id, snapshots.get(id)?.title ?? null]),
    );
    conversation.cwdBySessionId = Object.fromEntries(
      conversation.sessionIds.map((id) => [id, snapshots.get(id)?.cwd ?? ""]),
    );
  };
  const Ap = {
    attachedSessionIds: attached,
    getConversationSnapshot: (id) => conversations.get(id) ?? null,
    getSnapshotForConversation: (id) => {
      const conversation = conversations.get(id);
      return conversation == null ? null : snapshots.get(conversation.activeSessionId) ?? null;
    },
    getSnapshot: (id) => snapshots.get(id) ?? null,
    getWorkspaceBinding: () => ({ hostId: null, workspaceRoot: "/work/a" }),
    getPreservedAlternateScreenMode: (id) => alternateModes.get(id) ?? null,
    isSessionStarted: (id) => started.has(id),
    hasUserInteraction: () => true,
    addSessionForConversation: (threadId) => {
      const id = `terminal-${++sequence}`;
      const conversation = conversations.get(threadId) ?? {
        activeSessionId: id,
        sessionIds: [],
        tabTitlesBySessionId: {},
        cwdBySessionId: {},
      };
      conversation.sessionIds.push(id);
      conversation.activeSessionId = id;
      conversations.set(threadId, conversation);
      snapshots.set(id, { cwd: "", shell: "unknown", title: null, buffer: "", truncated: false });
      refreshConversation(threadId);
      return id;
    },
    setActiveSessionForConversation: (threadId, sessionId) => {
      const conversation = conversations.get(threadId);
      if (conversation?.sessionIds.includes(sessionId)) {
        conversation.activeSessionId = sessionId;
      }
    },
    create: ({ conversationId, cwd, sessionId }) => {
      started.add(sessionId);
      attached.add(sessionId);
      snapshots.set(sessionId, { cwd, shell: "zsh", title: null, buffer: "", truncated: false });
      refreshConversation(conversationId);
      return sessionId;
    },
    setTitle: (id, title) => {
      snapshots.get(id).title = title;
      refreshConversation("thread-a");
    },
    write: (id, data, source) => writes.push({ id, data, source }),
    getHostService: () => ({
      write: async (id, data) => hostWrites.push({ id, data }),
    }),
    recordUserInteraction: () => {},
    subscribeToSessionSnapshot: (id, callback) => {
      listeners.set(id, callback);
      return () => listeners.delete(id);
    },
    closeSessionForConversation: (threadId, id) => {
      conversations.get(threadId).sessionIds = conversations
        .get(threadId)
        .sessionIds.filter((candidate) => candidate !== id);
      snapshots.delete(id);
      started.delete(id);
      attached.delete(id);
      listeners.get(id)?.();
    },
  };
  const context = {
    Ap,
    Ftr: async (action, { sourceThreadId }) => {
      if (action.type === "windows.tabs.open") {
        opened.push(action);
        return {
          threadId: action.threadId,
          type: "terminal",
          placement: action.placement,
          status: "opened",
          tabId: `terminal:${action.target.sessionId}`,
        };
      }
      return {
        window: {
          route: {
            kind: "client-local-thread",
            pathname: `/work/conversation/${encodeURIComponent(sourceThreadId)}`,
          },
          thread: null,
        },
      };
    },
    vy: {},
    crypto: { randomUUID: () => `stage-${writes.length}-${Date.now()}` },
    Date,
    JSON,
    Math,
    Map,
    Promise,
    Array,
    Number,
    String,
    setTimeout,
    clearTimeout,
  };
  context.TextEncoder = TextEncoder;
  vm.runInNewContext(
    runtimeSource({ managerVar: "Ap", reverseMappingVar: "vy", summaryRunner: "Ftr", exactHost }),
    context,
  );
  return { context, snapshots, conversations, listeners, writes, hostWrites, opened, alternateModes, started };
}

function resultBody(result) {
  return JSON.parse(result.contentItems[0].text);
}

test("Workbench terminal handoff recovers only the recorded shell across conversation keys", async () => {
  const { context, snapshots, conversations, started } = runtimeHarness({ exactHost: true });
  const canonical = "thread-a";
  const mapped = "mapped-a";
  const workbenchKey = "workbench-a";
  const id = "manual-terminal";
  const foreign = "foreign-terminal";
  conversations.set(mapped, { sessionIds: ["stale-terminal"], activeSessionId: "stale-terminal" });
  conversations.set(workbenchKey, { sessionIds: [foreign], activeSessionId: foreign });
  context.Ap.codexLinuxWorkbenchTerminals = (key) => key === canonical ? [{ key: workbenchKey, id }] : [];
  let attached = false;
  const delivered = [];
  const host = {
    codexLinuxListTerminalSessions: async (key) => key === workbenchKey
      ? [
        { terminal_id: id, cwd: "/work/a", host_id: null, attached },
        { terminal_id: foreign, cwd: "/work/a", host_id: null, attached: true },
      ] : [],
    codexLinuxGetTerminalBinding: async (key, terminal) =>
      attached && key === workbenchKey && terminal === id ? "original-pty" : null,
    codexLinuxWriteTerminalInput: async (key, terminal, generation, data) => {
      delivered.push({ key, terminal, generation, data });
      snapshots.get(id).buffer += "agent smoke output\n";
      return "delivered";
    },
  };
  context.Ap.getHostService = () => host;
  context.Ap.attachExistingForConversation = async (key, terminal) => {
    assert.equal(key, workbenchKey);
    assert.equal(terminal, id);
    conversations.get(key).sessionIds.push(terminal);
    started.add(terminal);
    snapshots.set(terminal, { cwd: "/work/a", buffer: "human smoke output\n" });
    attached = true;
    return true;
  };
  const listed = resultBody(await context.codexLinuxListThreadTerminals({}, mapped, canonical));
  assert.ok(listed.terminals.some(row => row.terminal_id === id && !row.created_by_tool));
  assert.ok(!listed.terminals.some(row => row.terminal_id === foreign));
  assert.equal(attached, false, "inventory must be read-only");
  assert.equal(await context.codexLinuxResolveTerminalKey(
    "read_thread_terminal_by_id", { terminal_id: foreign }, mapped, canonical), mapped);
  const args = { terminal_id: id, data: "printf 'agent smoke output\\n'", append_newline: true };
  const key = await context.codexLinuxResolveTerminalKey("stage_thread_terminal_input", args, mapped, canonical);
  assert.equal(key, workbenchKey);
  assert.ok(attached);
  const read = resultBody(await context.codexLinuxReadThreadTerminalById(args, key));
  assert.match(read.output, /human smoke output/);
  const wrongThreadStage = resultBody(await context.codexLinuxStageThreadTerminalInput(args, key, canonical));
  assert.equal(resultBody(await context.codexLinuxSubmitThreadTerminalInput(
    { stage_token: wrongThreadStage.stage_token }, key, "other-thread")).code, "thread_changed");
  const staged = resultBody(await context.codexLinuxStageThreadTerminalInput(args, key, canonical));
  assert.ok(staged.ok);
  const submit = { stage_token: staged.stage_token };
  assert.equal(await context.codexLinuxResolveTerminalKey(
    "submit_thread_terminal_input", submit, "other-thread", "other-thread"), "other-thread");
  const submitKey = await context.codexLinuxResolveTerminalKey("submit_thread_terminal_input", submit, mapped, canonical);
  assert.equal(submitKey, workbenchKey);
  assert.ok(resultBody(await context.codexLinuxSubmitThreadTerminalInput(submit, submitKey, canonical)).delivered);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].generation, "original-pty");
  assert.match(resultBody(await context.codexLinuxReadThreadTerminalById(args, key)).output, /agent smoke output/);
  assert.equal(resultBody(await context.codexLinuxSubmitThreadTerminalInput(submit, submitKey, canonical)).code, "stage_missing");
});

test("runtime lists only the invoking thread terminals and rejects cross-thread ids", async () => {
  const { context } = runtimeHarness();
  const listed = resultBody(await context.codexLinuxListThreadTerminals({}, "thread-a"));
  assert.deepEqual(
    listed.terminals.map(({ terminal_id }) => terminal_id),
    ["terminal-a", "terminal-b"],
  );
  assert.deepEqual(listed.created_terminal_ids, []);
  assert.equal(listed.terminals.every(({ created_by_tool }) => created_by_tool === false), true);
  const rejected = await context.codexLinuxReadThreadTerminalById(
    { terminal_id: "terminal-from-another-thread" },
    "thread-a",
  );
  assert.equal(rejected.success, false);
  assert.equal(resultBody(rejected).code, "terminal_not_owned");
});

test("runtime keeps default reads bounded and permits one explicit deep TUI read", async () => {
  const { context, snapshots } = runtimeHarness();
  const prefix = "GROK-DEEP-REPLY";
  snapshots.get("terminal-a").buffer = prefix + "x".repeat(70000);

  const ordinary = resultBody(
    await context.codexLinuxReadThreadTerminalById(
      { terminal_id: "terminal-a" },
      "thread-a",
    ),
  );
  assert.equal(ordinary.output.length, 16000);
  assert.equal(ordinary.output.includes(prefix), false);
  assert.equal(ordinary.truncated, true);

  const deep = resultBody(
    await context.codexLinuxReadThreadTerminalById(
      { terminal_id: "terminal-a", max_chars: 131072 },
      "thread-a",
    ),
  );
  assert.equal(deep.output.includes(prefix), true);
  assert.equal(deep.output.length, 70000 + prefix.length);
  assert.equal(deep.truncated, false);
});

test("runtime creates a background terminal without opening another visible thread", async () => {
  const { context, opened } = runtimeHarness();
  context.Ftr = async () => ({
    window: {
      route: {
        kind: "client-local-thread",
        pathname: "/work/conversation/thread-b",
      },
      thread: null,
    },
  });
  const created = resultBody(
    await context.codexLinuxCreateThreadTerminal(
      { cwd: "/work/a", title: "worker", panel: "right" },
      "thread-a",
      { value: { routeKind: "local-thread", conversationId: "thread-b" } },
    ),
  );
  assert.equal(created.ok, true);
  assert.equal(created.terminal.started, true);
  assert.equal(created.terminal.title, "worker");
  assert.equal(created.visible_thread, false);
  assert.equal(opened.length, 0);
});

test("runtime matches the invoking client thread while its server conversation is provisioning", async () => {
  const { context, opened } = runtimeHarness();
  const clientThreadId = "client-new-thread:test-task";
  const route = {
    value: {
      routeKind: "client-local-thread",
      clientThreadId,
      conversationId: "server-conversation-id",
    },
  };
  const desktop = resultBody(
    await context.codexLinuxGetDesktopContext({}, clientThreadId, route),
  );
  assert.equal(desktop.current_thread_id, clientThreadId);
  assert.equal(desktop.visible_thread_id, clientThreadId);
  assert.equal(desktop.matches, true);
  assert.equal(desktop.route_kind, "client-local-thread");

  const created = resultBody(
    await context.codexLinuxCreateThreadTerminal(
      { cwd: "/work/a", panel: "right", activate: true },
      clientThreadId,
      route,
    ),
  );
  assert.equal(created.visible_thread, true);
  assert.equal(created.terminal_panel_route, false);
  assert.equal(created.activated, false);
  assert.equal(created.terminal.started, true);
  assert.equal(created.terminal.created_by_tool, true);
  assert.equal(opened.length, 0);
  const listed = resultBody(await context.codexLinuxListThreadTerminals({}, clientThreadId));
  assert.deepEqual(listed.created_terminal_ids, [created.terminal.terminal_id]);
  const shown = await context.codexLinuxShowThreadTerminal(
    { terminal_id: created.terminal.terminal_id, panel: "right" },
    clientThreadId,
    route,
  );
  assert.equal(shown.success, false);
  assert.equal(resultBody(shown).code, "terminal_panel_unavailable");
  assert.equal(opened.length, 0);
});

test("runtime activates a created terminal on a terminal-capable visible route", async () => {
  const { context, opened } = runtimeHarness();
  context.Ftr = async (action) => {
    if (action.type === "windows.tabs.open") {
      opened.push(action);
      return {
        threadId: action.threadId,
        type: "terminal",
        placement: action.placement,
        status: "opened",
        tabId: `terminal:${action.target.sessionId}`,
      };
    }
    return {
      window: {
        route: { kind: "local-thread", pathname: "/work/conversation/thread-a" },
        thread: { id: "thread-a" },
      },
    };
  };
  const created = resultBody(
    await context.codexLinuxCreateThreadTerminal(
      { cwd: "/work/a", panel: "bottom", activate: true },
      "thread-a",
      { get: () => null },
    ),
  );
  assert.equal(created.visible_thread, true);
  assert.equal(created.terminal_panel_route, true);
  assert.equal(created.activated, true);
  assert.equal(created.open_status.tabId, `terminal:${created.terminal.terminal_id}`);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].placement, "bottom");
  const shown = resultBody(
    await context.codexLinuxShowThreadTerminal(
      { terminal_id: created.terminal.terminal_id, panel: "bottom" },
      "thread-a",
      { get: () => null },
    ),
  );
  assert.equal(shown.activated, true);
  assert.equal(opened.length, 2);
});

test("runtime matches a provisioned conversation through the authoritative client mapping", async () => {
  const { context } = runtimeHarness();
  const clientThreadId = "client-new-thread:test-task";
  const serverThreadId = "server-conversation-id";
  context.Ftr = async () => ({
    window: {
      route: { kind: "local-thread", pathname: `/work/conversation/${serverThreadId}` },
      thread: { id: serverThreadId },
    },
  });
  const scope = {
    get: (atom, id) => atom === context.vy && id === clientThreadId ? serverThreadId : null,
  };
  const desktop = resultBody(
    await context.codexLinuxGetDesktopContext({}, clientThreadId, scope),
  );
  assert.equal(desktop.current_thread_id, clientThreadId);
  assert.equal(desktop.mapped_thread_id, serverThreadId);
  assert.equal(desktop.visible_thread_id, serverThreadId);
  assert.equal(desktop.matches, true);
  assert.equal(desktop.route_kind, "local-thread");
});

test("injected context dispatcher retains canonical caller when reverse mapping is absent", async () => {
  const { context } = runtimeHarness();
  const canonical = "canonical-task";
  const provisional = "client-new-thread:terminal-key";
  let visible = canonical;
  let observedCaller;
  Object.assign(context, { xy: {}, $Hr: "read_thread_terminal", MAr: "other", Ul: id => id });
  context.Ftr = async (_action, options) => {
    observedCaller = options.sourceThreadId;
    return { window: { route: { kind: "local-thread" }, thread: { id: visible } } };
  };
  const dispatcher = applyMultiTerminalToolsLinuxPatch(upstream).match(/async function ZZo\([^]*?return m\}/)?.[0];
  assert.ok(dispatcher, "exercise the actual injected dispatcher");
  vm.runInNewContext(dispatcher, context);
  const scope = { get: (atom, id) => atom === context.xy && id === canonical ? provisional : null };
  const call = { tool: "get_desktop_context", arguments: {} };
  const result = resultBody(await context.ZZo(scope, call, canonical, null));
  assert.equal(result.current_thread_id, canonical);
  assert.equal(observedCaller, canonical);
  assert.equal(result.matches, true);
  visible = "different-task";
  assert.equal(resultBody(await context.ZZo(scope, call, canonical, null)).matches, false);
  visible = canonical;
  assert.equal(resultBody(await context.ZZo(scope, call, provisional, null)).matches, false);
});

test("terminal tabs use only a round-trip-verified session key and the visible caller", async () => {
  const canonical = "canonical-task", provisional = "client-new-thread:terminal-key";
  for (const reverse of [null, canonical, "other-task"]) {
    const { context, conversations, opened, hostWrites } = runtimeHarness();
    const expectedKey = reverse === canonical ? provisional : canonical;
    let visible = canonical;
    const calls = [];
    Object.assign(context, { xy: {}, $Hr: "read_thread_terminal", MAr: "other", Ul: id => id });
    context.Ftr = async (action, options) => {
      if (action.type === "windows.tabs.open") {
        assert.ok(conversations.get(expectedKey)?.sessionIds.includes(action.target.sessionId), "tab and terminal manager use the same conversation key");
        opened.push(action); calls.push(options);
        return { threadId: action.threadId, type: "terminal", placement: action.placement,
          status: "opened", tabId: `terminal:${action.target.sessionId}` };
      }
      return { window: { route: { kind: "local-thread" }, thread: { id: visible } } };
    };
    const dispatcher = applyMultiTerminalToolsLinuxPatch(upstream).match(/async function ZZo\([^]*?return m\}/)?.[0];
    assert.ok(dispatcher); vm.runInNewContext(dispatcher, context);
    const scope = { get: (atom, id) => atom === context.xy && id === canonical ? provisional :
      atom === context.vy && id === provisional ? reverse : null };
    const call = async (tool, args = {}) => resultBody(await context.ZZo(scope, { tool, arguments: args }, canonical, null));
    const created = await call("create_thread_terminal", { cwd: "/work/a" });
    assert.equal(created.ok, true); assert.equal(created.visible_thread, true); assert.equal(created.activated, true);
    assert.equal(opened[0].threadId, canonical); assert.equal(calls[0].sourceThreadId, canonical);
    assert.ok(conversations.get(expectedKey).sessionIds.includes(created.terminal.terminal_id));
    assert.equal(conversations.has(expectedKey === canonical ? provisional : canonical), false);
    const listed = await call("list_thread_terminals");
    assert.equal(listed.thread_id, expectedKey); assert.ok(listed.created_terminal_ids.includes(created.terminal.terminal_id));
    const shown = await call("show_thread_terminal", { terminal_id: created.terminal.terminal_id });
    assert.equal(shown.activated, true); assert.equal(opened[1].threadId, canonical); assert.equal(calls[1].sourceThreadId, canonical);
    const staged = await call("stage_thread_terminal_input", { terminal_id: created.terminal.terminal_id, data: "echo ok" });
    assert.equal((await call("submit_thread_terminal_input", { stage_token: staged.stage_token })).delivered, true);
    assert.equal(hostWrites.length, 1);
    visible = "other-task";
    const denied = await call("show_thread_terminal", { terminal_id: created.terminal.terminal_id });
    assert.equal(denied.code, "thread_not_visible"); assert.equal(opened.length, 2);
  }
});

test("runtime rejects a visible-terminal claim when native tab open is unconfirmed", async () => {
  const { context, conversations } = runtimeHarness();
  context.Ftr = async (action) => {
    if (action.type === "windows.tabs.open") {
      return { status: "queued", type: "terminal", placement: action.placement };
    }
    return {
      window: {
        route: { kind: "local-thread", pathname: "/work/conversation/thread-a" },
        thread: { id: "thread-a" },
      },
    };
  };
  const created = await context.codexLinuxCreateThreadTerminal(
    { cwd: "/work/a", panel: "right", activate: true },
    "thread-a",
    { get: () => null },
  );
  assert.equal(created.success, false);
  assert.equal(resultBody(created).code, "create_failed");
  assert.equal(conversations.get("thread-a").sessionIds.length, 2);
});

test("runtime stages exact input, rejects stale output, and submits once", async () => {
  const { context, snapshots, writes, hostWrites } = runtimeHarness();
  const firstStage = resultBody(
    await context.codexLinuxStageThreadTerminalInput(
      { terminal_id: "terminal-a", data: "echo first", append_newline: true },
      "thread-a",
    ),
  );
  snapshots.get("terminal-a").buffer += "changed";
  const stale = await context.codexLinuxSubmitThreadTerminalInput(
    { stage_token: firstStage.stage_token },
    "thread-a",
  );
  assert.equal(stale.success, false);
  assert.equal(resultBody(stale).code, "terminal_changed");
  assert.equal(writes.length, 0);
  assert.equal(hostWrites.length, 0);

  const secondStage = resultBody(
    await context.codexLinuxStageThreadTerminalInput(
      { terminal_id: "terminal-a", data: "echo second", append_newline: true },
      "thread-a",
    ),
  );
  const submitted = await context.codexLinuxSubmitThreadTerminalInput(
    { stage_token: secondStage.stage_token },
    "thread-a",
  );
  assert.equal(submitted.success, true);
  assert.equal(resultBody(submitted).delivered, true);
  assert.deepEqual(hostWrites, [
    { id: "terminal-a", data: "echo second\r" },
  ]);
  assert.equal(writes.length, 0);
  const replay = await context.codexLinuxSubmitThreadTerminalInput(
    { stage_token: secondStage.stage_token },
    "thread-a",
  );
  assert.equal(resultBody(replay).code, "stage_missing");
});

test("runtime permits repainting only for the same alternate-screen identity", async () => {
  const { context, snapshots, hostWrites, alternateModes } = runtimeHarness();
  alternateModes.set("terminal-a", 1049);
  const staged = resultBody(
    await context.codexLinuxStageThreadTerminalInput(
      {
        terminal_id: "terminal-a",
        data: "live prompt",
        append_newline: true,
        allow_output_change: true,
      },
      "thread-a",
    ),
  );
  assert.equal(staged.allow_output_change, true);
  assert.equal(staged.alternate_screen, 1049);
  snapshots.get("terminal-a").buffer += "repaint";
  const submitted = resultBody(
    await context.codexLinuxSubmitThreadTerminalInput(
      { stage_token: staged.stage_token },
      "thread-a",
    ),
  );
  assert.equal(submitted.delivered, true);
  assert.equal(submitted.output_changed_during_stage, true);
  assert.deepEqual(hostWrites.at(-1), { id: "terminal-a", data: "live prompt\r" });

  const changedMode = resultBody(
    await context.codexLinuxStageThreadTerminalInput(
      {
        terminal_id: "terminal-a",
        data: "second prompt",
        allow_output_change: true,
      },
      "thread-a",
    ),
  );
  alternateModes.set("terminal-a", 47);
  const rejected = await context.codexLinuxSubmitThreadTerminalInput(
    { stage_token: changedMode.stage_token },
    "thread-a",
  );
  assert.equal(rejected.success, false);
  assert.equal(resultBody(rejected).code, "terminal_mode_changed");

  const noAlternateScreen = await context.codexLinuxStageThreadTerminalInput(
    {
      terminal_id: "terminal-b",
      data: "not a TUI",
      allow_output_change: true,
    },
    "thread-a",
  );
  assert.equal(noAlternateScreen.success, false);
  assert.equal(resultBody(noAlternateScreen).code, "alternate_screen_required");
});

test("a created terminal defaults to visible in the side panel", async () => {
  // The owner's default is a terminal they can watch, in the side panel. Both
  // defaults live in code rather than in prose, because an instruction is a
  // suggestion and a default is not.
  const { context, opened } = runtimeHarness();
  context.Ftr = async (action) => {
    if (action.type === "windows.tabs.open") {
      opened.push(action);
      return {
        threadId: action.threadId,
        type: "terminal",
        placement: action.placement,
        status: "opened",
        tabId: `terminal:${action.target.sessionId}`,
      };
    }
    return {
      window: {
        route: { kind: "local-thread", pathname: "/work/conversation/thread-a" },
        thread: { id: "thread-a" },
      },
    };
  };
  // Neither panel nor activate is supplied.
  const created = resultBody(
    await context.codexLinuxCreateThreadTerminal({ cwd: "/work/a" }, "thread-a", { get: () => null }),
  );
  assert.equal(created.activated, true, "an unqualified terminal is shown, not backgrounded");
  assert.equal(opened.length, 1);
  assert.equal(opened[0].placement, "right", "an unqualified terminal opens in the side panel");

  // A background terminal remains available, but only on an explicit request.
  const background = resultBody(
    await context.codexLinuxCreateThreadTerminal(
      { cwd: "/work/b", activate: false }, "thread-a", { get: () => null }),
  );
  assert.equal(background.activated, false);
  assert.equal(opened.length, 1);
});

test("terminal tool descriptions name the side panel as the default and the bottom panel as opt-in", () => {
  const source = runtimeSource({ managerVar: "Ap", reverseMappingVar: "vy", summaryRunner: "Ftr" });
  const definitions = [...source.matchAll(/name:"(create_thread_terminal|show_thread_terminal)",description:"([^"]+)"/g)];
  assert.equal(definitions.length, 2);
  for (const [, name, description] of definitions) {
    assert.match(description, /right is the side panel and is the default/, name);
    assert.match(description, /bottom only when the owner asked for the bottom panel by name/, name);
  }
  const create = definitions.find(([, name]) => name === "create_thread_terminal")[2];
  assert.match(create, /shown and activated whenever this thread is visible/);
  assert.match(create, /activate false only when the owner asked for a background terminal/);
  assert.match(create, /Keep it open for the rest of the task/);
});

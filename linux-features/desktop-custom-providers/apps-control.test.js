"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const example = require("./desktop-model-providers.example.json");
const { createDesktopAppsControl } = require("./apps-control.js");

test("Apps choices made by another controller survive stale responses and clock changes", async () => {
  const realNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    const values = new Map();
    const storage = {
      getItem: key => values.has(key) ? values.get(key) : null,
      setItem: (key, value) => values.set(key, String(value)),
    };
    const makeClient = () => ({
      sendRequest: async method => method === "thread/loaded/list"
        ? { data: [], nextCursor: null }
        : { thread: { id: "example-task" } },
    });
    const first = createDesktopAppsControl({ storage, document: null });
    const second = createDesktopAppsControl({ storage, document: null });
    const client = makeClient();
    const params = { threadId: "example-task", config: { features: { apps: true } } };

    const pending = await first.route("resume", params, "local", client);
    second.save("example-task", false);
    await client.sendRequest("thread/resume", pending);
    assert.equal(second.desired("example-task"), false, "a later choice must win even in the same millisecond");

    const repeated = await first.route("resume", params, "local", client);
    second.save("example-task", false);
    await client.sendRequest("thread/resume", repeated);
    assert.equal(second.desired("example-task"), false, "repeating a choice must still invalidate an older response");

    now = 100;
    // The stored choice has a later wall clock. The renderer observed that
    // revision, then saved again after the clock stepped backwards. serve,
    // not a shared local store, has to accept the new choice.
    const clockValues = new Map();
    const clockStorage = {
      get length() { return clockValues.size; },
      key: index => [...clockValues.keys()][index] ?? null,
      getItem: key => clockValues.has(key) ? clockValues.get(key) : null,
      setItem: (key, value) => clockValues.set(key, String(value)),
    };
    const clockRendererValues = new Map();
    const clockRendererStorage = {
      get length() { return clockRendererValues.size; },
      key: index => [...clockRendererValues.keys()][index] ?? null,
      getItem: key => clockRendererValues.has(key) ? clockRendererValues.get(key) : null,
      setItem: (key, value) => clockRendererValues.set(key, String(value)),
    };
    const clockKey = "codex-linux-desktop-apps-v1:thread:clock-task";
    clockStorage.setItem(clockKey, JSON.stringify({ version: 1, at: 2000, enabled: false, revision: "stored:1" }));
    clockRendererStorage.setItem(clockKey, JSON.stringify({ version: 1, at: 2000, enabled: false, revision: "stored:1", delivered: true }));
    const clockMain = createDesktopAppsControl({ storage: clockStorage, document: null, channel: false });
    const clockRenderer = createDesktopAppsControl({ storage: clockRendererStorage, document: null,
      channel: async body => clockMain.serve(body) });
    clockRenderer.save("clock-task", true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clockMain.serve({ op: "get", task: "clock-task" }).record.enabled, true, "a clock rollback must not suppress a new request");
    assert.equal(clockMain.desired("clock-task"), true);

    const earlierClient = makeClient(), laterClient = makeClient();
    const earlier = await first.route("resume", params, "local", earlierClient);
    const later = await second.route("resume", {
      threadId: "example-task", config: { features: { apps: false } },
    }, "local", laterClient);
    await earlierClient.sendRequest("thread/resume", earlier);
    await laterClient.sendRequest("thread/resume", later);
    assert.equal(second.desired("example-task"), false, "the later explicit request must win when the earlier reply arrives first");

    const slowClient = makeClient(), fastClient = makeClient();
    const slow = await first.route("resume", params, "local", slowClient);
    const fast = await second.route("resume", {
      threadId: "example-task", config: { features: { apps: false } },
    }, "local", fastClient);
    await fastClient.sendRequest("thread/resume", fast);
    await slowClient.sendRequest("thread/resume", slow);
    assert.equal(second.desired("example-task"), false, "the later explicit request must win when the earlier reply arrives last");
  } finally {
    Date.now = realNow;
  }
});
const { createDesktopProviderRuntime } = require("./runtime.js");
const { SESSION_CACHE_PROVIDERS } = require("./session-cache-profiles.js");

function harness({ storage = null, deferUnknownTasks = false } = {}) {
  const values = new Map();
  storage ??= { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const apps = createDesktopAppsControl({ storage, deferUnknownTasks, channel: false });
  // The runtime owns the task-method list, so the harness resolves the kind
  // the same way the patched renderer does.
  const runtime = createDesktopProviderRuntime({ rpc: async () => ({ contents: "{}" }), appsControl: apps, storage });
  const calls = [];
  let loaded = [], fail = false, responseId = "created";
  const client = {
    enqueueRequest: async (method, params) => {
      calls.push([method, params]);
      if (method === "thread/loaded/list") return { data: loaded, nextCursor: null };
      if (fail) throw Error("request failed");
      return { thread: { id: method === "thread/resume" ? params.threadId : responseId } };
    },
    sendRequest: async (method, params, host = "local") => {
      const taskKind = runtime.kind(method);
      const routed = taskKind ? await apps.route(taskKind, params, host, client) : params;
      return client.enqueueRequest(method, routed);
    },
  };
  return { apps, calls, client, values, storage, runtime,
    loaded: value => { loaded = value; }, fail: value => { fail = value; }, id: value => { responseId = value; } };
}

// The header menu entry the owner reads: its action text and its note.
function menu(apps, id, { hostId = "local", surface = "header" } = {}) {
  const jsx = (type, props) => ({ type, props });
  const items = apps.menuItems([{ id: "archive-thread" }, { id: "lifecycle" }],
    { id, hostId, surface, jsx });
  const item = items.find(entry => entry.id === "desktop-apps-toggle");
  return { item, items, action: item?.messageValues?.action, status: item?.messageValues?.status };
}

test("new tasks default Off for every model and preserve independent configuration", async () => {
  for (const model of ["gpt-6.1-sol", "mimo-v2.6-pro", "MiniMax-M3.1-Flash"]) {
    const h = harness();
    const input = { model, config: { features: { code_mode_host: true }, apps: { connector: { enabled: true } },
      mcp_servers: { local: { command: "local-mcp" } } } };
    const before = structuredClone(input);
    await h.client.sendRequest("thread/start", input);
    const output = h.calls[0][1];
    assert.equal(output.config.features.apps, false);
    assert.equal(output.config.features.code_mode_host, true);
    assert.deepEqual(output.config.mcp_servers, input.config.mcp_servers);
    assert.deepEqual(output.config.apps, input.config.apps);
    assert.deepEqual(input, before);
    assert.deepEqual(h.apps.state("created"), { enabled: false, active: false, pending: false });
    h.apps.save(null, true);
    h.id("enabled");
    await h.client.sendRequest("thread/start", input);
    assert.equal(h.calls[1][1].config.features.apps, true);
    assert.deepEqual(h.apps.state("enabled"), { enabled: true, active: true, pending: false });
    assert.equal(h.apps.desired("created"), false, "new default never rewrites existing tasks");
  }
});

test("loaded changes stay pending; cold resume requests the saved choice without inventing active-state proof", async () => {
  const h = harness();
  await h.client.sendRequest("thread/start", {});
  h.apps.save("created", true);
  h.loaded(["created"]);
  const inherited = { threadId: "created", config: { features: { code_mode_host: true } } };
  await h.client.sendRequest("thread/resume", inherited);
  assert.equal(h.calls.at(-1)[1], inherited, "loaded tasks do not receive an ineffective Apps override");
  assert.deepEqual(h.apps.state("created"), { enabled: true, active: false, pending: true });
  h.loaded([]);
  await h.client.sendRequest("thread/resume", { threadId: "created" });
  assert.equal(h.calls.at(-1)[1].config.features.apps, true);
  assert.deepEqual(h.apps.state("created"), { enabled: true, active: undefined, pending: false });
  h.apps.save("created", false);
  assert.deepEqual(h.apps.state("created"), { enabled: false, active: undefined, pending: true });
});

test("existing unknown tasks retain Apps; fork inherits the source task, not the new-task default", async () => {
  const h = harness();
  // An unknown task keeps the upstream-parity fallback. Its running state is
  // unknown, so nothing is pending: a restarted app must not claim that every
  // task needs a restart.
  assert.deepEqual(h.apps.state("old"), { enabled: true, active: undefined, pending: false });
  await h.client.sendRequest("thread/fork", { threadId: "old" });
  assert.equal(h.calls.at(-1)[1].config.features.apps, true);
  h.apps.save("old", false);
  h.id("fork-off");
  await h.client.sendRequest("thread/fork", { threadId: "old" });
  assert.deepEqual(h.apps.state("fork-off"), { enabled: false, active: false, pending: false });
  assert.equal(h.apps.desired(), false);
});

test("a task started with Apps disabled offers to enable them, not to disable them", async () => {
  const h = harness();
  await h.client.sendRequest("thread/start", {});
  // The task runs with Apps off and that state is recorded for the task.
  assert.equal(h.apps.desired("created"), false);
  assert.deepEqual(h.apps.state("created"), { enabled: false, active: false, pending: false });
  const entry = menu(h.apps, "created");
  assert.equal(entry.action, "Enable apps", "the action must describe the state the task runs with");
  assert.equal(entry.status, "Applies after restart");
});

test("renderer creation methods carry the Apps override and record the running state", async () => {
  const h = harness();
  for (const method of ["thread/start", "thread/startAeon"]) {
    h.id(method);
    await h.client.sendRequest(method, {});
    assert.equal(h.calls.at(-1)[1].config.features.apps, false, method + " must carry the Apps override");
    assert.equal(h.apps.desired(method), false, method + " must record the running state");
    assert.equal(menu(h.apps, method).action, "Enable apps");
  }
});

test("the toggle flips the state the task runs with, persists it, and reports a pending change", async () => {
  const h = harness();
  await h.client.sendRequest("thread/start", {});
  const entry = menu(h.apps, "created");
  assert.equal(entry.action, "Enable apps");
  entry.item.onSelect();
  assert.equal(h.apps.desired("created"), true, "the choice is saved for the task");
  const changed = menu(h.apps, "created");
  assert.equal(changed.action, "Cancel enabling apps", "a running task cannot change in place");
  assert.equal(changed.status, "Restart required");
  // A pending change is cancelled by returning to the state the task runs.
  changed.item.onSelect();
  assert.equal(h.apps.desired("created"), false);
  assert.equal(menu(h.apps, "created").action, "Enable apps");
});

test("each task keeps its own choice", async () => {
  const h = harness();
  h.id("a");
  await h.client.sendRequest("thread/start", {});
  h.id("b");
  await h.client.sendRequest("thread/start", {});
  menu(h.apps, "a").item.onSelect();
  assert.equal(h.apps.desired("a"), true);
  assert.equal(h.apps.desired("b"), false, "one task's choice never touches another task");
  assert.equal(menu(h.apps, "a").action, "Cancel enabling apps");
  assert.equal(menu(h.apps, "b").action, "Enable apps");
});

test("a restarted app restores the saved choice without inventing a pending change", async () => {
  const h = harness();
  await h.client.sendRequest("thread/start", {});
  menu(h.apps, "created").item.onSelect();
  const restarted = createDesktopAppsControl({ storage: h.storage, channel: false });
  assert.equal(restarted.desired("created"), true, "the saved choice survives a restart");
  assert.deepEqual(restarted.state("created"), { enabled: true, active: undefined, pending: false },
    "an unknown running state is not a pending difference");
  const entry = menu(restarted, "created");
  assert.equal(entry.action, "Disable apps");
  assert.equal(entry.status, "Applies after restart");
});

test("a failed save is reported and never claimed as a change", async () => {
  const h = harness({ storage: { getItem: () => null, setItem: () => { throw Error("denied"); } } });
  await h.client.sendRequest("thread/start", {});
  const entry = menu(h.apps, "created");
  assert.equal(entry.action, "Enable apps", "the running state is still reported");
  assert.equal(entry.status, "Cannot save the Desktop Apps setting.");
  entry.item.onSelect();
  assert.equal(menu(h.apps, "created").action, "Enable apps", "a failed save never changes the reported state");
});

test("the injected renderer form is self-contained and records the running state", async () => {
  // The control is injected into the renderer as source text, so it must not
  // depend on the module scope it was written in.
  const values = new Map();
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const sandbox = { localStorage: storage, addEventListener: () => {} };
  sandbox.globalThis = sandbox;
  const factory = new Function("globalThis", `return (${createDesktopAppsControl.toString()});`)(sandbox);
  const bare = factory();
  const bareClient = {
    enqueueRequest: async () => ({ thread: { id: "created" } }),
    sendRequest: async () => ({ data: [], nextCursor: null }),
  };
  const deferred = await bare.route("create", {}, "local", bareClient);
  assert.equal(deferred.config?.features?.apps, undefined, "no bridge defers an unknown create");
  const mainValues = new Map();
  const main = factory({
    storage: { getItem: key => mainValues.get(key) ?? null, setItem: (key, value) => mainValues.set(key, value) },
    document: null,
    channel: false,
  });
  main.save(null, false);
  const rendererValues = new Map();
  const control = factory({
    storage: { getItem: key => rendererValues.get(key) ?? null, setItem: (key, value) => rendererValues.set(key, value) },
    document: null,
    channel: async body => main.serve(body),
  });
  const client = {
    enqueueRequest: async () => ({ thread: { id: "created" } }),
    sendRequest: async () => ({ data: [], nextCursor: null }),
  };
  const routed = await control.route("create", {}, "local", client);
  assert.equal(routed.config.features.apps, false);
  await client.enqueueRequest("thread/start", routed);
  assert.equal(control.desired("created"), false, "the injected control records the running state");
  const entry = menu(control, "created");
  assert.equal(entry.action, "Enable apps");
});

test("failed requests and loaded-list failures never become applied settings", async () => {
  const h = harness();
  h.fail(true);
  await assert.rejects(h.client.sendRequest("thread/start", {}), /request failed/);
  assert.equal(h.apps.state("created").active, undefined);
  h.fail(false);
  h.loaded([null]);
  await assert.rejects(h.client.sendRequest("thread/resume", { threadId: "old" }), /Cannot verify/);
  assert.equal(h.calls.filter(([method]) => method === "thread/resume").length, 0);
});

test("preferences survive renderer recreation and cross-window edits without clobbering other tasks", () => {
  const h = harness(), other = createDesktopAppsControl({ storage: h.storage });
  h.apps.save(null, true);
  h.apps.save("a", false);
  other.save("b", false);
  assert.equal(other.desired(), true);
  assert.equal(other.desired("a"), false);
  assert.equal(h.apps.desired("b"), false);
  assert.equal(other.state("a").active, undefined, "persisted preference is not evidence of active runtime config");
});

test("storage failures are explicit and cannot cause a successful task to be retried", async () => {
  const h = harness({ storage: { getItem: () => null, setItem: () => { throw Error("denied"); } } });
  assert.throws(() => h.apps.save(null, true), /denied/);
  assert.equal((await h.client.sendRequest("thread/start", {})).thread.id, "created");
  assert.equal(h.apps.state("created").active, false);
  const invalid = harness({ storage: { getItem: () => "malformed" } });
  await assert.rejects(invalid.client.sendRequest("thread/start", {}), /Cannot read/);
  assert.equal(invalid.calls.length, 0);
  const dropped = harness({ storage: { getItem: () => null, setItem: () => {} } });
  assert.throws(() => dropped.apps.save(null, false), /Cannot save/);
});

test("a choice the owner makes after a request was routed is not overwritten by that response", async () => {
  const h = harness();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let routed = false;
  const client = {
    sendRequest: async (method, params, host = "local") => {
      const taskKind = h.runtime.kind(method);
      const routedParams = taskKind ? await h.apps.route(taskKind, params, host, client) : params;
      routed = true;
      await gate;
      return { thread: { id: "created" } };
    },
    enqueueRequest: async () => ({ thread: { id: "created" } }),
  };
  const request = client.sendRequest("thread/start", { config: { features: { apps: true } } });
  while (!routed) await new Promise(resolve => setImmediate(resolve));
  // The owner turns Apps off while the request is still in flight.
  h.apps.save("created", false);
  release();
  await request;
  assert.equal(h.apps.state("created").enabled, false,
    "the newer choice must survive the older response");
});

test("remote tasks, ordinary requests and unrelated task settings remain untouched", async () => {
  const h = harness(), params = { model: "mimo-v2.6-pro" }, original = h.client.enqueueRequest;
  assert.equal(await h.apps.route("thread/start", params, "remote", h.client), params);
  assert.equal(h.client.enqueueRequest, original);
  assert.equal(await h.apps.route("thread/settings/update", params, "local", h.client), params);
  assert.equal(await h.apps.route("turn/start", params, "local", h.client), params);
});

test("the provider wrapper applies Apps to explicit and implicit OpenAI routes", async () => {
  const h = harness();
  const runtime = createDesktopProviderRuntime({ appsControl: h.apps, sessionCacheProviders: SESSION_CACHE_PROVIDERS, rpc: async method => {
    if (method === "codex-home") return { codexHome: "/owner/.codex" };
    return { contents: JSON.stringify(example) };
  } });
  const output = await runtime.route("thread/start", { model: "gpt-6.1-sol", modelProvider: "openai" }, "local", h.client);
  assert.equal(output.config.features.apps, false);
  const implicit = await runtime.route("thread/start", { model: "gpt-6.1-sol" }, "local", h.client);
  assert.equal(implicit.modelProvider, "openai");
  assert.equal(implicit.config.features.apps, false);
});

test("apps control binds to clients using send or sendRequest dispatch", async () => {
  const h = harness();
  let sendCalled = false;
  const sendClient = {
    createRequest: (method, params) => ({ method, params }),
    send: async req => {
      sendCalled = true;
      if (req.method === "thread/loaded/list") return { data: [], nextCursor: null };
      return { thread: { id: "send-id-1" } };
    },
  };
  const routed = await h.apps.route("create", { config: {} }, "local", sendClient);
  assert.equal(routed.config.features.apps, false);
  const result = await sendClient.send(sendClient.createRequest("thread/start", routed));
  assert.equal(sendCalled, true);
  assert.equal(result.thread.id, "send-id-1");
  assert.equal(h.apps.state("send-id-1").enabled, false);
  assert.equal(h.apps.state("send-id-1").active, false);

  let sendReqCalled = false;
  const sendReqClient = {
    sendRequest: async (method, params) => {
      sendReqCalled = true;
      if (method === "thread/loaded/list") return { data: [], nextCursor: null };
      return { thread: { id: "sendreq-id-1" } };
    },
  };
  const routed2 = await h.apps.route("create", { config: {} }, "local", sendReqClient);
  const result2 = await sendReqClient.sendRequest("thread/start", routed2);
  assert.equal(sendReqCalled, true);
  assert.equal(result2.thread.id, "sendreq-id-1");
  assert.equal(h.apps.state("sendreq-id-1").enabled, false);

  const invalidClient = {};
  await assert.rejects(
    async () => h.apps.route("create", { config: {} }, "local", invalidClient),
    /Desktop Apps request dispatch is unavailable/
  );
});

test("apps control respects explicit boolean feature flags in route", async () => {
  const h = harness();
  // Explicit true override on create
  const explicitTrue = await h.apps.route("create", { config: { features: { apps: true } } }, "local", h.client);
  assert.equal(explicitTrue.config.features.apps, true);
  await h.client.enqueueRequest("thread/start", explicitTrue);
  assert.equal(h.apps.state("created").enabled, true);

  // Explicit false override on create when default is true
  h.apps.save(null, true);
  const explicitFalse = await h.apps.route("create", { config: { features: { apps: false } } }, "local", h.client);
  assert.equal(explicitFalse.config.features.apps, false);

  // Explicit true override on resume of a disabled task
  h.apps.save("saved-disabled", false);
  h.loaded([]);
  const explicitResume = await h.apps.route("resume", { threadId: "saved-disabled", config: { features: { apps: true } } }, "local", h.client);
  assert.equal(explicitResume.config.features.apps, true);
});

// A renderer has no record of a task the host configured. Forwarding its parity
// default as an explicit choice would make the host record that default over the
// host's own choice, so the renderer leaves those tasks to the host.
test("a renderer that defers unknown tasks forwards no Apps value on resume or fork", async () => {
  const renderer = harness({ deferUnknownTasks: true });
  await renderer.client.sendRequest("thread/resume", { threadId: "host-owned" });
  assert.equal(renderer.calls.at(-1)[1].config?.features?.apps, undefined);
  await renderer.client.sendRequest("thread/fork", { threadId: "host-owned" });
  assert.equal(renderer.calls.at(-1)[1].config?.features?.apps, undefined);
  assert.equal(renderer.apps.state("host-owned").pending, false);
  // A choice the renderer has recorded for the task is still forwarded.
  renderer.apps.save("host-owned", false);
  await renderer.client.sendRequest("thread/resume", { threadId: "host-owned" });
  assert.equal(renderer.calls.at(-1)[1].config.features.apps, false);
});

test("a task the host turned Off stays Off when the renderer resumes it", async () => {
  const host = harness();
  host.apps.save("host-off", false);
  const renderer = harness({ deferUnknownTasks: true });
  await renderer.client.sendRequest("thread/resume", { threadId: "host-off" });
  await host.client.sendRequest("thread/resume", renderer.calls.at(-1)[1]);
  assert.equal(host.calls.at(-1)[1].config.features.apps, false);
});

// A storage that can be enumerated, as the renderer's localStorage can.
function enumerableStorage(values = new Map()) {
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
  };
}

const SETTLE = () => new Promise(resolve => setImmediate(resolve));

// The main process's side of the channel is a control in main mode over its own store.
function mainChannel(storage) {
  const main = createDesktopAppsControl({ storage, document: null, channel: false });
  return { main, send: async body => main.serve(body) };
}
const CHOICE_KEY = "codex-linux-desktop-apps-v1:thread:example-task";

test("a toggle is stored in the main process at once and the renderer marks its copy delivered", async () => {
  const mainStorage = enumerableStorage(), rendererStorage = enumerableStorage();
  const { main, send } = mainChannel(mainStorage);
  const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel: send });
  renderer.save("example-task", false);
  await SETTLE();
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, false);
  assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).delivered, true);
});

test("a stale renderer choice does not overwrite a newer main-process choice", async () => {
  const mainStorage = enumerableStorage(), rendererStorage = enumerableStorage();
  const { main, send } = mainChannel(mainStorage);
  mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 9000, seq: 2, enabled: true, revision: "host:1" }));
  rendererStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, seq: 1, enabled: false, revision: "renderer:1" }));
  const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel: send });
  assert.equal(await renderer.syncRecord("example-task"), true);
  assert.equal(renderer.desired("example-task"), true);
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);
});

test("a route forwards the main process's record rather than a stale renderer copy", async () => {
  const mainStorage = enumerableStorage(), rendererStorage = enumerableStorage();
  const { send } = mainChannel(mainStorage);
  mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 9000, enabled: false, revision: "host:2" }));
  rendererStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, enabled: true, revision: "renderer:2", delivered: true }));
  const client = { sendRequest: async method => method === "thread/loaded/list"
    ? { data: [], nextCursor: null } : { thread: { id: "example-task" } } };
  const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel: send });
  const routed = await renderer.route("resume", { threadId: "example-task", config: {} }, "local", client);
  assert.equal(routed.config.features.apps, false);
});

test("a choice saved before the channel existed is delivered once the renderer can reach the main process", async () => {
  const mainStorage = enumerableStorage(), rendererStorage = enumerableStorage();
  const { main, send } = mainChannel(mainStorage);
  createDesktopAppsControl({ storage: rendererStorage, document: null, channel: false }).save("example-task", true);
  const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel: send });
  await renderer.flush();
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);
});

test("a failed delivery stays pending, and the next sync after the cooldown delivers it", async () => {
  const realNow = Date.now;
  let now = 1000000;
  Date.now = () => now;
  try {
    const mainStorage = enumerableStorage(), rendererStorage = enumerableStorage();
    const { main, send } = mainChannel(mainStorage);
    let failing = true;
    const channel = async body => {
      if (failing) throw Error("unavailable");
      return send(body);
    };
    const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel });
    renderer.save("example-task", false);
    await SETTLE();
    assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).delivered, undefined);
    failing = false;
    now += 61000;
    await renderer.flush();
    assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, false);
  } finally {
    Date.now = realNow;
  }
});

test("a failed sync defers a delivered record to the main process instead of forwarding it", async () => {
  const rendererStorage = enumerableStorage();
  rendererStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, enabled: true, revision: "renderer:3", delivered: true }));
  const calls = [];
  const client = { sendRequest: async (method, params) => {
    calls.push({ method, params });
    return method === "thread/loaded/list" ? { data: [], nextCursor: null } : { thread: { id: "example-task" } };
  } };
  const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null,
    channel: async () => { throw Error("unavailable"); } });
  const routed = await renderer.route("resume", { threadId: "example-task", config: {} }, "local", client);
  assert.equal(routed.config?.features?.apps, undefined);
  const duringCooldown = await renderer.route("resume", { threadId: "example-task", config: {} }, "local", client);
  assert.equal(duringCooldown.config?.features?.apps, undefined, 'cooldown does not forward a stale choice');

});

test("the main process serves its record and keeps the newest one", () => {
  const main = createDesktopAppsControl({ storage: enumerableStorage(), document: null, channel: false });
  assert.equal(main.serve({ op: "get", task: "example-task" }).record, null);
  assert.equal(main.serve({ op: "put", task: "example-task", record: { enabled: false, at: 5, seq: 2, revision: "a" } }).status, "stored");
  assert.equal(main.serve({ op: "put", task: "example-task", record: { enabled: true, at: 4, seq: 1, revision: "b" } }).status, "kept");
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, false);
  for (const bad of [null, { op: "delete" }, { op: "get", task: "" },
    { op: "put", task: "example-task", record: { enabled: "no", at: 1, revision: "r" } }]) {
    assert.throws(() => main.serve(bad), /Invalid Desktop Apps request/);
  }
});

test("the default bridge sends a host request to the Apps route and stores the answer", async () => {
  const listeners = [], sent = [];
  const realWindow = globalThis.window, realBridge = globalThis.electronBridge;
  globalThis.window = { addEventListener: (type, listener) => listeners.push(listener), dispatchEvent: () => true };
  globalThis.electronBridge = { sendMessageFromView: async payload => {
    sent.push(payload);
    const put = JSON.parse(payload.body);
    for (const listener of listeners) {
      listener({ data: { type: "codex-linux-host-response", responseType: "success", requestId: payload.requestId, status: 200,
        bodyJsonString: JSON.stringify({ status: "stored", record: put.record }) } });
    }
  } };
  try {
    const storage = enumerableStorage();
    createDesktopAppsControl({ storage, document: null }).save("example-task", false);
    await SETTLE();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "codex-linux-host-request");
    assert.equal(sent[0].method, "POST");
    assert.equal(sent[0].url, "vscode://codex/codex-linux-desktop-apps");
    assert.equal(JSON.parse(storage.getItem(CHOICE_KEY)).delivered, true);
  } finally {
    globalThis.window = realWindow;
    globalThis.electronBridge = realBridge;
  }
});

test("a failing channel backs off instead of being tried again on every request", async () => {
  const realNow = Date.now;
  let now = 1000000;
  Date.now = () => now;
  try {
    let calls = 0;
    const renderer = createDesktopAppsControl({ storage: enumerableStorage(), document: null,
      channel: async () => { calls += 1; throw Error("unavailable"); } });
    assert.equal(await renderer.syncRecord("example-task"), false);
    assert.equal(calls, 1);
    assert.equal(await renderer.syncRecord("example-task"), false);
    assert.equal(calls, 1);
    now += 61000;
    assert.equal(await renderer.syncRecord("example-task"), false);
    assert.equal(calls, 2);
    now += 61000;
    assert.equal(await renderer.syncRecord("example-task"), false);
    assert.equal(calls, 2);
    now += 60000;
    assert.equal(await renderer.syncRecord("example-task"), false);
    assert.equal(calls, 3);
  } finally {
    Date.now = realNow;
  }
});

test("an unsynced Apps choice is visible and the notice clears after retry", async () => {
  const originalNow = Date.now;
  let now = 1000000;
  Date.now = () => now;
  try {
    const main = createDesktopAppsControl({ storage: enumerableStorage(), document: null, channel: false });
    let failing = true;
    const channel = async body => {
      if (failing) throw Error("bridge unavailable");
      return main.serve(body);
    };
    const renderer = createDesktopAppsControl({ storage: enumerableStorage(), document: null, channel });
    renderer.save("example-task", false);
    await new Promise(resolve => setImmediate(resolve));
    const status = () => renderer.menuItems([{ id: "archive-thread" }], {
      id: "example-task", hostId: "local", surface: "header", jsx: (_tag, props) => props,
    }).find(item => item.id === "desktop-apps-toggle").messageValues.status;
    assert.match(status(), /Not saved yet/);
    failing = false;
    now += 61000;
    await renderer.flush();
    assert.doesNotMatch(status(), /Not saved yet/);
    assert.equal(main.desired("example-task"), false);
  } finally {
    Date.now = originalNow;
  }
});

function menuStatus(apps, id) {
  return apps.menuItems([{ id: "archive-thread" }], {
    id, hostId: "local", surface: "header", jsx: (_tag, props) => props,
  }).find(item => item.id === "desktop-apps-toggle").messageValues.status;
}

test("an undelivered renderer off survives a main-only cold resume", async () => {
  const realNow = Date.now;
  let now = 5000;
  Date.now = () => now;
  try {
    const mainStorage = enumerableStorage();
    const rendererStorage = enumerableStorage();
    const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
    let deliver = false;
    const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel: async body => {
      if (!deliver) throw Error("route absent");
      return main.serve(body);
    } });
    renderer.save("example-task", false);
    await SETTLE();
    assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).delivered, undefined);
    const client = { sendRequest: async method => method === "thread/loaded/list"
      ? { data: [], nextCursor: null } : { thread: { id: "example-task" } } };
    now = 9000;
    const resumed = await main.route("resume", { threadId: "example-task", config: {} }, "local", client);
    assert.equal(resumed.config.features.apps, true, "the live resume still uses Apps parity");
    await client.sendRequest("thread/resume", resumed);
    assert.equal(main.serve({ op: "get", task: "example-task" }).record, null, "parity is not stored");
    deliver = true;
    now += 61000;
    await renderer.flush();
    assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, false);
    assert.equal(main.desired("example-task"), false);
    const again = await main.route("resume", { threadId: "example-task", config: {} }, "local", client);
    assert.equal(again.config.features.apps, false);
    assert.doesNotMatch(menuStatus(renderer, "example-task"), /Not saved yet/);
  } finally {
    Date.now = realNow;
  }
});

test("an in-flight renderer off wins when an older resume records Apps on", async () => {
  const realNow = Date.now;
  let now = 1000;
  Date.now = () => now;
  try {
    const mainStorage = enumerableStorage();
    const rendererStorage = enumerableStorage();
    const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
    mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, enabled: true, revision: "host:1" }));
    let release = () => {};
    let arrived;
    const gate = new Promise(resolve => { arrived = resolve; });
    const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel: async body => {
      if (body.op === "put") {
        arrived();
        await new Promise(resolve => { release = resolve; });
      }
      return main.serve(body);
    } });
    const client = { sendRequest: async method => method === "thread/loaded/list"
      ? { data: [], nextCursor: null } : { thread: { id: "example-task" } } };
    const resumed = await main.route("resume", { threadId: "example-task", config: { features: { apps: true } } }, "local", client);
    now = 3000;
    renderer.save("example-task", false);
    await gate;
    now = 9000;
    await client.sendRequest("thread/resume", resumed);
    assert.equal(main.desired("example-task"), true);
    release();
    await SETTLE();
    assert.equal(main.desired("example-task"), false);
    assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, false);
  } finally {
    Date.now = realNow;
  }
});

test("a renderer that observed the stored revision wins after a clock rollback", async () => {
  const mainStorage = enumerableStorage();
  const rendererStorage = enumerableStorage();
  const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
  mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 2000, enabled: true, revision: "host:9" }));
  rendererStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 2000, enabled: true, revision: "host:9", delivered: true }));
  const realNow = Date.now;
  Date.now = () => 1000;
  try {
    const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel: async body => main.serve(body) });
    renderer.save("example-task", false);
    await SETTLE();
    const stored = main.serve({ op: "get", task: "example-task" }).record;
    assert.equal(stored.enabled, false);
    assert.equal(stored.at, 1000);
    assert.equal(renderer.desired("example-task"), false);
  } finally {
    Date.now = realNow;
  }
});

test("two controllers in the same millisecond have the later choice stored and the earlier adopts it on sync", async () => {
  const realNow = Date.now;
  Date.now = () => 4000;
  try {
    const mainStorage = enumerableStorage();
    const firstStorage = enumerableStorage();
    const secondStorage = enumerableStorage();
    const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
    const channel = async body => main.serve(body);
    const first = createDesktopAppsControl({ storage: firstStorage, document: null, channel });
    const second = createDesktopAppsControl({ storage: secondStorage, document: null, channel });
    first.save("example-task", false);
    second.save("example-task", true);
    await SETTLE();
    const stored = main.serve({ op: "get", task: "example-task" }).record;
    assert.equal(stored.enabled, true);
    assert.equal(second.desired("example-task"), true);
    assert.equal(JSON.parse(secondStorage.getItem(CHOICE_KEY)).delivered, true);
    assert.doesNotMatch(menuStatus(second, "example-task"), /Not saved yet/);
    await first.syncRecord("example-task");
    assert.equal(first.desired("example-task"), true);
  } finally {
    Date.now = realNow;
  }
});

test("legacy version 1 Apps records load unchanged", () => {
  const storage = enumerableStorage();
  storage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 42, enabled: false, revision: "legacy:1" }));
  storage.setItem("codex-linux-desktop-apps-v1:default", "false");
  const apps = createDesktopAppsControl({ storage, document: null, channel: false });
  assert.equal(apps.desired("example-task"), false);
  assert.equal(apps.desired(), false);
  assert.equal(apps.serve({ op: "get", task: "example-task" }).record.revision, "legacy:1");
  const legacy = JSON.parse(storage.getItem(CHOICE_KEY));
  assert.equal(legacy.version, 1);
  assert.equal(legacy.at, 42);
  assert.equal(legacy.enabled, false);
  assert.equal(legacy.revision, "legacy:1");
  assert.equal(legacy.origin, undefined);
  assert.equal(apps.serve({ op: "put", task: "example-task", record: { enabled: true, at: 41, revision: "older" } }).status, "kept");
  assert.equal(apps.desired("example-task"), false);
});

test("startup with no bridge defers an unknown create default", async () => {
  const previousBridge = globalThis.electronBridge;
  const previousWindow = globalThis.window;
  delete globalThis.electronBridge;
  delete globalThis.window;
  try {
    const storage = enumerableStorage();
    const apps = createDesktopAppsControl({ storage, document: null });
    const client = { sendRequest: async () => ({ thread: { id: "created" } }) };
    const routed = await apps.route("create", { config: {} }, "local", client);
    assert.equal(routed.config?.features?.apps, undefined);
    assert.equal(storage.getItem("codex-linux-desktop-apps-v1:default"), null);
  } finally {
    globalThis.electronBridge = previousBridge;
    globalThis.window = previousWindow;
  }
});

test("a delivered Apps choice reports a sync outage", async () => {
  const realNow = Date.now;
  let now = 1000000;
  Date.now = () => now;
  try {
    const main = createDesktopAppsControl({ storage: enumerableStorage(), document: null, channel: false });
    const rendererStorage = enumerableStorage();
    let failing = false;
    const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel: async body => {
      if (failing) throw Error("bridge unavailable");
      return main.serve(body);
    } });
    renderer.save("example-task", false);
    await SETTLE();
    assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).delivered, true);
    assert.doesNotMatch(menuStatus(renderer, "example-task"), /Not saved yet/);
    failing = true;
    assert.equal(await renderer.syncRecord("example-task"), false);
    assert.match(menuStatus(renderer, "example-task"), /Not saved yet/);
    assert.match(menuStatus(renderer, "example-task"), /reopen to retry/);
  } finally {
    Date.now = realNow;
  }
});

test("Apps choices order by sequence, so equal and backwards timestamps cannot reorder them", () => {
  const storage = enumerableStorage();
  const main = createDesktopAppsControl({ storage, document: null, channel: false });
  const put = (enabled, at, seq, revision) => main.serve({ op: "put", task: "example-task", record: { enabled, at, seq, revision } });
  assert.equal(put(false, 9000, 3, "a").status, "stored");
  // A later sequence wins even though its clock reads earlier.
  assert.equal(put(true, 100, 4, "b").status, "stored");
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);
  // An earlier sequence loses even though its clock reads later.
  assert.equal(put(false, 999999, 2, "c").status, "kept");
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);
  // An equal sequence in the same millisecond keeps the stored choice.
  assert.equal(put(false, 100, 4, "d").status, "kept");
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);
});

test("a local choice advances past the record it observed, even after the clock steps back", () => {
  const realNow = Date.now;
  let now = 5000;
  Date.now = () => now;
  try {
    const storage = enumerableStorage();
    storage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1, seq: 7, enabled: false, revision: "observed:7" }));
    const apps = createDesktopAppsControl({ storage, document: null, channel: false });
    apps.save("example-task", true);
    assert.equal(JSON.parse(storage.getItem(CHOICE_KEY)).seq, 8);
    now = 10;
    apps.save("example-task", false);
    const stored = JSON.parse(storage.getItem(CHOICE_KEY));
    assert.equal(stored.seq, 9, "the next choice must outrank the earlier one despite the clock step");
    assert.equal(stored.enabled, false);
  } finally {
    Date.now = realNow;
  }
});

test("an applied record yields to a save it did not observe, and a save keeps an equal sequence", () => {
  const main = createDesktopAppsControl({ storage: enumerableStorage(), document: null, channel: false });
  const put = record => main.serve({ op: "put", task: "example-task", record });
  assert.equal(put({ enabled: true, at: 1, seq: 1, source: "applied", revision: "applied:1" }).status, "stored");
  assert.equal(put({ enabled: false, at: 1, seq: 1, revision: "save:1" }).status, "stored", "a save outranks an applied record of the same sequence");
  assert.equal(put({ enabled: true, at: 9, seq: 1, source: "applied", revision: "applied:2" }).status, "kept");
  assert.equal(put({ enabled: true, at: 9, seq: 1, revision: "save:2" }).status, "kept", "an equal save keeps the stored save");
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, false);
});

test("a fresh renderer mirror saving Apps off supersedes a stored record with a higher sequence", async () => {
  const mainStorage = enumerableStorage();
  const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
  mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, seq: 5, enabled: true, revision: "host:5" }));

  const rendererStorage = enumerableStorage();
  const channel = async body => main.serve(body);
  const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel });

  renderer.save("example-task", false);
  await SETTLE();

  const stored = main.serve({ op: "get", task: "example-task" }).record;
  assert.equal(stored.enabled, false);
  assert.equal(stored.seq, 6, "main must advance past stored seq 5 to seq 6");

  assert.equal(renderer.desired("example-task"), false);
  assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).delivered, true);
  assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).seq, 6);
});

test("a write rejected by main with kept reports a lost write error in the renderer", async () => {
  const mainStorage = enumerableStorage(), rendererStorage = enumerableStorage();
  const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
  mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 9000, seq: 5, enabled: true, revision: "host:5" }));

  rendererStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, seq: 4, enabled: false, revision: "renderer:1", base: "host:4" }));
  const channel = async body => main.serve(body);
  const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel });

  assert.equal(await renderer.syncRecord("example-task"), true);
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);
  assert.equal(renderer.desired("example-task"), true);
  assert.equal(menuStatus(renderer, "example-task"), "Desktop Apps choice was superseded by another window.");
});

test("a fresh renderer mirror saving Apps supersedes a stored higher sequence in the same millisecond", async () => {
  const realNow = Date.now;
  Date.now = () => 1000;
  try {
    const mainStorage = enumerableStorage();
    const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
    mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, seq: 5, enabled: true, revision: "host:5" }));

    const rendererStorage = enumerableStorage();
    const channel = async body => main.serve(body);
    const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel });

    renderer.save("example-task", false);
    await SETTLE();

    const stored = main.serve({ op: "get", task: "example-task" }).record;
    assert.equal(stored.enabled, false);
    assert.equal(stored.seq, 6, "main must advance stored seq 5 to seq 6");

    assert.equal(renderer.desired("example-task"), false);
    assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).delivered, true);
    assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).seq, 6);
    assert.equal(menuStatus(renderer, "example-task"), "Applies after restart");
  } finally {
    Date.now = realNow;
  }
});

test("a fresh renderer mirror saving Apps supersedes a stored higher sequence after a clock rollback", async () => {
  const realNow = Date.now;
  Date.now = () => 900;
  try {
    const mainStorage = enumerableStorage();
    const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
    mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, seq: 5, enabled: true, revision: "host:5" }));

    const rendererStorage = enumerableStorage();
    const channel = async body => main.serve(body);
    const renderer = createDesktopAppsControl({ storage: rendererStorage, document: null, channel });

    renderer.save("example-task", false);
    await SETTLE();

    const stored = main.serve({ op: "get", task: "example-task" }).record;
    assert.equal(stored.enabled, false);
    assert.equal(stored.seq, 6, "main must advance past stored seq 5 to seq 6 despite clock rollback");

    assert.equal(renderer.desired("example-task"), false);
    assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).delivered, true);
    assert.equal(JSON.parse(rendererStorage.getItem(CHOICE_KEY)).seq, 6);
    assert.equal(menuStatus(renderer, "example-task"), "Applies after restart");
  } finally {
    Date.now = realNow;
  }
});

test("main rejects duplicate replays and stale earlier writes of uncoordinated saves", () => {
  const mainStorage = enumerableStorage();
  const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });
  mainStorage.setItem(CHOICE_KEY, JSON.stringify({ version: 1, at: 1000, seq: 5, enabled: true, revision: "host:5" }));

  // 1. Fresh mirror save arrives with base: null in the same millisecond
  const first = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "renderer:1" },
  });
  assert.equal(first.status, "stored");
  assert.equal(first.record.seq, 6);
  assert.equal(first.record.enabled, false);

  // 2. Duplicate replay of the exact same revision returns kept
  const dup = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "renderer:1" },
  });
  assert.equal(dup.status, "kept");
  assert.equal(dup.record.seq, 6);

  // 3. Stale write with an earlier or equal counter from the same writer returns kept
  const staleWriter = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: true, at: 1000, seq: 1, base: null, revision: "renderer:1" },
  });
  assert.equal(staleWriter.status, "kept");

  // 4. Newer causal choice advances state
  const second = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: true, at: 1000, seq: 6, base: "renderer:1", revision: "host:6" },
  });
  assert.equal(second.status, "stored");
  assert.equal(second.record.seq, 7);

  // 5. Replay of earlier seen revision with base: null is rejected with kept
  const replayedSeen = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "renderer:1" },
  });
  assert.equal(replayedSeen.status, "kept");
  assert.equal(replayedSeen.record.seq, 7);
  assert.equal(replayedSeen.record.enabled, true);
});

test("two independent writers each using seq 1 and base null at the same timestamp keep the later choice", () => {
  const mainStorage = enumerableStorage();
  const main = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });

  // 1. First writer saves with seq 1 and base null
  const first = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  assert.equal(first.status, "stored");
  assert.equal(first.record.enabled, false);
  assert.equal(first.record.seq, 1);

  // 2. Second independent writer saves with seq 1 and base null at the exact same timestamp
  const second = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: true, at: 1000, seq: 1, base: null, revision: "writer-b:1" },
  });
  assert.equal(second.status, "stored", "the second independent writer must be stored, not kept");
  assert.equal(second.record.enabled, true);
  assert.equal(second.record.seq, 2, "main must advance monotonic sequence to 2");
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);

  // 3. Stale replay of the first writer's choice is rejected with kept and cannot overwrite newer choice
  const replayFirst = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  assert.equal(replayFirst.status, "kept");
  assert.equal(replayFirst.record.enabled, true);
  assert.equal(replayFirst.record.seq, 2);
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);

  // 4. Duplicate replay of the second writer's choice is rejected with kept
  const replaySecond = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: true, at: 1000, seq: 1, base: null, revision: "writer-b:1" },
  });
  assert.equal(replaySecond.status, "kept");
  assert.equal(replaySecond.record.enabled, true);
  assert.equal(replaySecond.record.seq, 2);
});

test("a stale replay of an earlier writer is rejected even after the authority restarts", () => {
  const mainStorage = enumerableStorage();
  const main1 = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });

  // 1. Save writer A
  const resA = main1.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  assert.equal(resA.status, "stored");
  assert.equal(resA.record.enabled, false);
  assert.equal(resA.record.seq, 1);

  // 2. Save writer B
  const resB = main1.serve({
    op: "put",
    task: "example-task",
    record: { enabled: true, at: 1000, seq: 1, base: null, revision: "writer-b:1" },
  });
  assert.equal(resB.status, "stored");
  assert.equal(resB.record.enabled, true);
  assert.equal(resB.record.seq, 2);

  // 3. Recreate the controller with the same storage (authority restart)
  const main2 = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });

  // 4. Stale replay of writer A: must be rejected with kept and leave writer B's choice intact
  const replayA = main2.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  assert.equal(replayA.status, "kept");
  assert.equal(replayA.record.enabled, true);
  assert.equal(replayA.record.seq, 2);
  assert.equal(main2.serve({ op: "get", task: "example-task" }).record.enabled, true);

  // 5. Valid new choice after restart (writer C) is accepted and advances sequence
  const newC = main2.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 2000, seq: 1, base: null, revision: "writer-c:1" },
  });
  assert.equal(newC.status, "stored");
  assert.equal(newC.record.enabled, false);
  assert.equal(newC.record.seq, 3);
  assert.equal(main2.serve({ op: "get", task: "example-task" }).record.enabled, false);

  // 6. Stale replay of writer B after writer C is also rejected with kept
  const replayB = main2.serve({
    op: "put",
    task: "example-task",
    record: { enabled: true, at: 1000, seq: 1, base: null, revision: "writer-b:1" },
  });
  assert.equal(replayB.status, "kept");
  assert.equal(replayB.record.enabled, false);
  assert.equal(replayB.record.seq, 3);
});

test("stale replay across authority restart is rejected for the default task as well", () => {
  const mainStorage = enumerableStorage();
  const main1 = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });

  main1.serve({
    op: "put",
    task: null,
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  main1.serve({
    op: "put",
    task: null,
    record: { enabled: true, at: 1000, seq: 1, base: null, revision: "writer-b:1" },
  });

  const main2 = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });

  const replayA = main2.serve({
    op: "put",
    task: null,
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  assert.equal(replayA.status, "kept");
  assert.equal(replayA.record.enabled, true);
  assert.equal(replayA.record.seq, 2);

  const newC = main2.serve({
    op: "put",
    task: null,
    record: { enabled: false, at: 2000, seq: 1, base: null, revision: "writer-c:1" },
  });
  assert.equal(newC.status, "stored");
  assert.equal(newC.record.enabled, false);
  assert.equal(newC.record.seq, 3);
});

test("if choice write fails due to storage error, retrying the choice is stored and not rejected as seen", () => {
  let failWrites = false;
  const values = new Map();
  const storage = {
    getItem: k => (values.has(k) ? values.get(k) : null),
    setItem: (k, v) => {
      if (failWrites) throw new Error("Storage quota exceeded");
      values.set(k, String(v));
    },
    removeItem: k => values.delete(k),
    clear: () => values.clear(),
    key: i => Array.from(values.keys())[i] ?? null,
    get length() { return values.size; },
  };

  const main = createDesktopAppsControl({ storage, document: null, channel: false });

  // 1. Initial choice saved (writer A)
  const resA = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  assert.equal(resA.status, "stored");
  assert.equal(resA.record.enabled, false);

  // 2. Storage write fails when writer B is saved
  failWrites = true;
  assert.throws(() => {
    main.serve({
      op: "put",
      task: "example-task",
      record: { enabled: true, at: 1000, seq: 1, base: null, revision: "writer-b:1" },
    });
  }, /Storage quota exceeded/);

  // Storage still holds writer A because writer B failed
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, false);

  // 3. Storage recovers; retrying writer B must succeed and store, not be rejected as already seen
  failWrites = false;
  const retryB = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: true, at: 1000, seq: 1, base: null, revision: "writer-b:1" },
  });
  assert.equal(retryB.status, "stored", "retrying the choice must be stored, not rejected with kept");
  assert.equal(retryB.record.enabled, true);
  assert.equal(main.serve({ op: "get", task: "example-task" }).record.enabled, true);

  // 4. Stale replay of writer A is rejected as kept
  const replayA = main.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  assert.equal(replayA.status, "kept");
  assert.equal(replayA.record.enabled, true);
});

test("choice and replay protection persist atomically and survive authority restart", () => {
  const mainStorage = enumerableStorage();
  const main1 = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });

  main1.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  main1.serve({
    op: "put",
    task: "example-task",
    record: { enabled: true, at: 1000, seq: 1, base: null, revision: "writer-b:1" },
  });

  // Verify stored record at CHOICE_KEY contains the atomic history
  const raw = mainStorage.getItem(CHOICE_KEY);
  assert.ok(raw, "choice record must exist in storage");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.enabled, true);
  assert.ok(parsed.history, "history must be persisted atomically inside the choice record");
  assert.ok(parsed.history.revisions.includes("writer-a:1"), "history must include writer-a:1");
  assert.ok(parsed.history.revisions.includes("writer-b:1"), "history must include writer-b:1");

  // Recreate controller
  const main2 = createDesktopAppsControl({ storage: mainStorage, document: null, channel: false });

  // Stale replay of writer A is rejected across restart
  const replayA = main2.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 1000, seq: 1, base: null, revision: "writer-a:1" },
  });
  assert.equal(replayA.status, "kept");
  assert.equal(replayA.record.enabled, true);

  // Valid new choice writer C is stored
  const resC = main2.serve({
    op: "put",
    task: "example-task",
    record: { enabled: false, at: 2000, seq: 1, base: null, revision: "writer-c:1" },
  });
  assert.equal(resC.status, "stored");
  assert.equal(resC.record.enabled, false);
  assert.equal(resC.record.seq, 3);
});

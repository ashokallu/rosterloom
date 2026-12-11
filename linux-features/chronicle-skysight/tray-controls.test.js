"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const trayUsage = require("../tray-usage/patch.js");
const skysight = require("./patch.js");
const { skysightTrayContract } = require("./tray-controls.js");

const BRIDGE = skysight.recordReplayRuntimeHelperSource({
  childProcessVar: 'require("node:child_process")',
  fsVar: 'require("node:fs")',
  pathVar: 'require("node:path")',
});

const NEW_CHAT = '{label:this.nativeIntl.formatMessage({messageId:"trayMenu.newChat",defaultMessage:"New Chat"}),click:()=>{}}';

// The shape of the upstream native tray class around every anchor in use.
function trayFixture() {
  return [
    BRIDGE,
    "class Tray{constructor(e){this.tray=e,this.pendingLinuxMenuUpdate=null,",
    'this.nativeIntl={formatMessage:({defaultMessage:e})=>e},this.trayMenuThreads={pinnedThreads:[],recentThreads:[],runningThreads:[],unreadThreads:[]},this.refreshMenu()}',
    "destroy(){null!=this.pendingLinuxMenuUpdate&&clearImmediate(this.pendingLinuxMenuUpdate),this.tray.destroy()}",
    'setThreads(e){this.trayMenuThreads=e.trayMenuThreads,this.refreshMenu()}',
    'refreshMenu(){"linux"===process.platform&&(this.cachedMenu={menu:this.getNativeTrayMenuItems()},"linux"===process.platform&&this.tray.setContextMenu(this.cachedMenu.menu))}',
    "getNativeTrayMenuItems(){let{pinnedThreads:e,recentThreads:t,runningThreads:r,unreadThreads:n}=this.trayMenuThreads,",
    'o=[[{label:"Example section",enabled:!1}]].filter(e=>e.length>0).flatMap((e,t)=>0===t?e:[{type:"separator"},...e]);',
    `return[...o,...o.length>0?[{type:"separator"}]:[],${NEW_CHAT},{type:"separator"},{label:"Quit"}]}}`,
    'function badgeOwner(a){return{setBadgeCount:b=>{this.windowManager.setAppBadgeCount(a,b.count)}}}',
    "globalThis.Tray=Tray;",
  ].join("");
}

const skysightTray = skysight.descriptors.find(({ id }) => id === "linux-chronicle-skysight-tray-controls");
const trayUsageMain = trayUsage.descriptors.filter(({ phase }) => phase === "main-bundle");

function applyInOrder(descriptors, source) {
  return [...descriptors]
    .sort((left, right) => left.order - right.order)
    .reduce((current, descriptor) => descriptor.apply(current), source);
}

function fakeBackend(initial = {}) {
  const backend = {
    status: { state: "stopped", is_running: false, paused: false, summary_agent_enabled: false, ...initial },
    calls: [],
    failures: new Set(),
    ignored: new Set(),
    held: null,
    execFile(_file, args, _options, callback) {
      const command = args[1];
      backend.calls.push([...args]);
      // A status reply describes the moment it was requested.
      const asked = command === "status" ? JSON.stringify(backend.status) : null;
      const finish = () => {
        if (backend.failures.has(command)) {
          const error = Object.assign(new Error("synthetic detail that must stay private"), { code: 7 });
          callback(error, "", "synthetic stderr that must stay private");
          return;
        }
        const current = backend.status;
        if (!backend.ignored.has(command)) {
          if (command === "start" && !current.is_running) {
            Object.assign(current, { state: "running", is_running: true, paused: false, owner: "manual-continuous", source: "cli" });
          }
          if (command === "pause") Object.assign(current, { state: "paused", paused: true });
          if (command === "resume") Object.assign(current, { state: current.is_running ? "running" : "stopped", paused: false });
          if (command === "stop") Object.assign(current, { state: "stopped", is_running: false, paused: false, source: "skysight_stop" });
        }
        callback(null, asked ?? JSON.stringify(current), "");
      };
      if (backend.held?.command === command) backend.held.release = finish;
      else setImmediate(finish);
    },
  };
  return backend;
}

async function settle() {
  for (let turn = 0; turn < 20; turn += 1) await new Promise(setImmediate);
}

async function mount(initial, { source, platform = "linux" } = {}) {
  const backend = fakeBackend(initial);
  const warnings = [];
  const intervals = new Map();
  let nextInterval = 0;
  const context = vm.createContext({
    process: { platform, env: { CODEX_RECORD_REPLAY_LINUX_BIN: "synthetic-skysight" } },
    require: (name) => (name === "node:child_process" ? { execFile: backend.execFile } : require(name)),
    console: { warn: (message) => warnings.push(String(message)) },
    setImmediate,
    clearImmediate,
    setInterval: (callback, delay) => {
      intervals.set(++nextInterval, { callback, delay });
      return nextInterval;
    },
    clearInterval: (id) => intervals.delete(id),
  });
  new vm.Script(source ?? applyInOrder([skysightTray, ...trayUsageMain], trayFixture())).runInContext(context);
  const surface = { menus: [], destroyed: false };
  const tray = new context.Tray({
    setContextMenu: (menu) => surface.menus.push(menu),
    destroy: () => { surface.destroyed = true; },
  });
  await settle();
  const menu = () => surface.menus.at(-1);
  const entry = () => menu().find((item) => item.label?.startsWith("Skysight: "));
  const item = (label) => entry().submenu.find((candidate) => candidate.label === label);
  return {
    backend,
    warnings,
    intervals,
    surface,
    tray,
    menu,
    entry,
    item,
    title: () => entry().label,
    enabled: () => ["Start", "Pause", "Resume", "Stop"].filter((label) => item(label).enabled),
    notes: () => Array.from(entry().submenu, (candidate) => candidate.label ?? "-"),
    async click(label) {
      item(label).click();
      await settle();
    },
    async poll() {
      for (const { callback } of intervals.values()) callback();
      await settle();
    },
    mutations: () => backend.calls.filter((args) => args[1] !== "status"),
  };
}

function labels(menu) {
  return Array.from(menu, (item) => item.label ?? item.type);
}

test("tray controls compose with tray usage in production order and without it", async () => {
  assert.ok(skysightTray.order > 151 && trayUsageMain.every(({ order }) => order > skysightTray.order));
  const alone = applyInOrder([skysightTray], trayFixture());
  const composed = applyInOrder([skysightTray, ...trayUsageMain], trayFixture());
  const reversed = skysightTray.apply(applyInOrder(trayUsageMain, trayFixture()));
  for (const source of [alone, composed, reversed]) {
    assert.equal(skysightTrayContract(source), "patched");
    assert.equal(skysightTray.apply(source), source);
  }
  for (const source of [composed, reversed]) {
    assert.equal(trayUsage.trayUsageMainContract(source), "patched");
    assert.equal(trayUsage.trayActivityMainContract(source), "patched");
  }

  const upstream = await mount({}, { source: trayFixture() });
  const standalone = await mount({}, { source: alone });
  const withUsage = await mount({}, { source: composed });
  const baseline = await mount({}, { source: applyInOrder(trayUsageMain, trayFixture()) });
  const without = (menu) => {
    const all = labels(menu);
    const at = all.findIndex((label) => label.startsWith("Skysight: "));
    assert.equal(all[at + 1], "separator");
    assert.equal(all[at + 2], "New Chat");
    return [...all.slice(0, at), ...all.slice(at + 2)];
  };
  assert.deepEqual(without(standalone.menu()), labels(upstream.menu()));
  assert.deepEqual(without(withUsage.menu()), labels(baseline.menu()));
});

test("changed tray anchors and a missing bridge leave the bundle untouched", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const fixture = trayFixture();
  const patched = skysightTray.apply(fixture);
  const drifted = [
    fixture.replace("trayMenu.newChat", "trayMenu.changed"),
    fixture.replace(NEW_CHAT, `${NEW_CHAT},${NEW_CHAT}`),
    fixture.replace("this.tray.destroy()}", "this.tray.remove()}"),
    fixture.replace("this.tray.setContextMenu(this.cachedMenu.menu)", "this.tray.update()"),
    fixture.replace("getNativeTrayMenuItems(){let{", "getNativeTrayMenuItems(){const{"),
    fixture.replace("function codexLinuxRecordReplayRun(", "function renamedRunner("),
    patched.replace("...codexLinuxSkysightTrayItems(this),", ""),
    patched.replace("codexLinuxSkysightTrayDispose(this),", ""),
  ];
  for (const source of drifted) {
    assert.equal(skysightTrayContract(source), "drifted");
    assert.equal(skysightTray.apply(source), source);
  }
  assert.equal(warn.mock.callCount(), drifted.length);
});

test("start, pause, resume and stop follow live state without choosing provider access", async () => {
  for (const summary of [false, true]) {
    const view = await mount({ summary_agent_enabled: summary });
    assert.equal(view.title(), "Skysight: Stopped");
    assert.deepEqual(view.enabled(), ["Start"]);
    assert.equal(view.item("Capturing").checked, false);
    assert.ok(view.item(`Summary agent: ${summary ? "On" : "Off"}`));
    assert.deepEqual(view.mutations(), []);

    await view.click("Start");
    assert.equal(view.title(), "Skysight: Running");
    assert.deepEqual(view.enabled(), ["Pause", "Stop"]);
    assert.equal(view.item("Capturing").checked, true);

    await view.click("Pause");
    assert.equal(view.title(), "Skysight: Paused");
    assert.deepEqual(view.enabled(), ["Resume", "Stop"]);
    assert.equal(view.item("Capturing").checked, false);

    await view.click("Resume");
    assert.equal(view.title(), "Skysight: Running");

    await view.click("Stop");
    assert.equal(view.title(), "Skysight: Stopped");
    assert.deepEqual(view.mutations(), [
      ["skysight", "start"],
      ["skysight", "pause", "--require-manual-owner", "--reason", "chronicle-tray"],
      ["skysight", "resume", "--require-manual-owner"],
      ["skysight", "stop", "--require-manual-owner"],
    ]);
    assert.ok(view.backend.calls.every((args) => !args.includes("--summary-agent")));
    assert.deepEqual(view.warnings, []);
  }
});

test("sessions owned by a recording or another source stay locked", async () => {
  const cases = [
    [{ owner: "recording-session:synthetic", source: "cli" }, "Skysight: In use by a recording"],
    [{ owner: "synthetic-owner", source: "cli" }, "Skysight: In use by another source"],
    [{ owner: "manual-continuous", source: "synthetic-source" }, "Skysight: In use by another source"],
    [{}, "Skysight: In use by another source"],
  ];
  for (const [ownership, title] of cases) {
    for (const paused of [false, true]) {
      const view = await mount({ state: paused ? "paused" : "running", is_running: true, paused, ...ownership });
      assert.equal(view.title(), title);
      assert.deepEqual(view.enabled(), []);
      assert.equal(view.item("Capturing").checked, !paused);
      for (const label of ["Start", "Pause", "Resume", "Stop"]) await view.click(label);
      assert.deepEqual(view.mutations(), []);
    }
  }
});

test("manual sessions from the known surfaces remain controllable", async () => {
  for (const source of ["cli", "chronicle-desktop", "chronicle-tray"]) {
    const view = await mount({ state: "running", is_running: true, owner: "manual-continuous", source });
    assert.deepEqual(view.enabled(), ["Pause", "Stop"]);
  }
});

test("a stale menu click is rechecked and does not interrupt a new recording", async () => {
  for (const [initial, label] of [
    [{}, "Start"],
    [{ state: "running", is_running: true, owner: "manual-continuous", source: "cli" }, "Pause"],
    [{ state: "paused", is_running: true, paused: true, owner: "manual-continuous", source: "cli" }, "Resume"],
    [{ state: "running", is_running: true, owner: "manual-continuous", source: "cli" }, "Stop"],
  ]) {
    const view = await mount(initial);
    Object.assign(view.backend.status, { state: "running", is_running: true, paused: false, owner: "recording-session:synthetic" });
    await view.click(label);
    assert.deepEqual(view.mutations(), []);
    assert.equal(view.title(), "Skysight: In use by a recording");
    assert.ok(view.notes().includes(`${label} not sent: Skysight state changed`));
    assert.equal(view.warnings.length, 1);
  }
});

test("failures and unconfirmed actions are visible without backend detail", async () => {
  const view = await mount({});
  view.backend.failures.add("start");
  await view.click("Start");
  assert.ok(view.notes().includes("Start failed"));
  assert.deepEqual(view.enabled(), ["Start"]);

  view.backend.failures.clear();
  view.backend.ignored.add("start");
  await view.click("Start");
  assert.ok(view.notes().includes("Start was not confirmed"));

  view.backend.failures.add("status");
  await view.poll();
  assert.equal(view.title(), "Skysight: Status unavailable");
  assert.deepEqual(view.enabled(), []);
  await view.poll();
  assert.equal(view.warnings.length, 3);
  assert.ok(view.warnings.every((warning) => !warning.includes("private")));

  view.backend.failures.clear();
  await view.poll();
  assert.equal(view.title(), "Skysight: Stopped");
});

test("actions are serialized and an overlapping poll cannot restore stale state", async () => {
  const view = await mount({});
  view.backend.held = { command: "start" };
  view.item("Start").click();
  await settle();
  assert.deepEqual(view.enabled(), []);
  assert.ok(view.notes().includes("Working…"));
  view.item("Start").click();
  view.item("Stop").click();
  await view.poll();
  assert.deepEqual(view.mutations(), [["skysight", "start"]]);
  view.backend.held.release();
  await settle();
  assert.equal(view.title(), "Skysight: Running");

  view.backend.held = { command: "status" };
  for (const { callback } of view.intervals.values()) callback();
  const stale = view.backend.held.release;
  view.backend.held = null;
  await view.click("Stop");
  stale();
  await settle();
  assert.equal(view.title(), "Skysight: Stopped");
});

test("polling rebuilds only on change and stops when the tray is destroyed", async () => {
  const view = await mount({});
  assert.equal(view.intervals.size, 1);
  const rebuilds = view.surface.menus.length;
  await view.poll();
  assert.equal(view.surface.menus.length, rebuilds);
  Object.assign(view.backend.status, { state: "running", is_running: true, owner: "manual-continuous", source: "chronicle-desktop" });
  await view.poll();
  assert.equal(view.surface.menus.length, rebuilds + 1);
  assert.equal(view.title(), "Skysight: Running");

  const stop = view.item("Stop").click;
  view.tray.destroy();
  assert.equal(view.surface.destroyed, true);
  assert.equal(view.intervals.size, 0);
  const calls = view.backend.calls.length;
  stop();
  await settle();
  assert.equal(view.backend.calls.length, calls);
});

test("other platforms get no Skysight entry and no polling", async () => {
  const view = await mount({}, { source: applyInOrder([skysightTray], trayFixture()), platform: "win32" });
  assert.equal(view.surface.menus.length, 0);
  assert.deepEqual(labels(view.tray.getNativeTrayMenuItems()).filter((label) => label.startsWith("Skysight")), []);
  assert.equal(view.intervals.size, 0);
  assert.deepEqual(view.backend.calls, []);
});

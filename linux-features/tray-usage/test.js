#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const {
  applyTrayActivityMainPatch,
  applyTrayUsageMainPatch,
  codexLinuxTrayActiveCountItem,
  codexLinuxTrayActivityUpdate,
  descriptors,
  trayActivityMainContract,
  trayUsageMainContract,
} = require("./patch.js");

function officialMainFixture(alias = "i") {
  return [
    "getNativeTrayMenuItems(){let{pinnedThreads:e,recentThreads:t,runningThreads:r,unreadThreads:n,usageLimits:",
    `${alias}}=this.trayMenuThreads,s=this.nativeIntl.formatMessage({messageId:l6,defaultMessage:l5}),o=[e_C({label:a}),`,
    `"darwin"!==process.platform||0===${alias}.length?[]:[{label:this.nativeIntl.formatMessage({messageId:"trayMenu.usage",defaultMessage:"Usage"}),enabled:!1},...${alias}.map(({label:e})=>({label:e,enabled:!1}))]`,
    '].filter(e=>e.length>0).flatMap((e,t)=>0===t?e:[{type:"separator"},...e]);return[...o]}',
  ].join("");
}

// The signed 26.1201 tray builder: threads only, New Chat inside the return.
function countOnlyFixture(runningAlias = "r") {
  return [
    "getNativeTrayMenuItems(){let{pinnedThreads:e,recentThreads:t,runningThreads:" + runningAlias + ",unreadThreads:n}=this.trayMenuThreads,",
    "i=this.nativeIntl.formatMessage({messageId:cw,defaultMessage:\"Chats\"}),a=cc({sections:[{label:this.nativeIntl.formatMessage({messageId:ch,defaultMessage:cp}),threads:" + runningAlias + "}],moreLabel:i});",
    "return[...a,...a.length>0?[{type:\"separator\"}]:[],{label:this.nativeIntl.formatMessage({messageId:\"trayMenu.newChat\",defaultMessage:\"New Chat\"}),click:()=>{this.onTrayMenuOpenNewThread()}}]}",
  ].join("");
}

// The signed 26.1209 main process updates tray threads through the native tray
// manager's setThreads method and routes badge requests through a setBadgeCount
// handler entry. Aliases are parameters so renamed minifiers stay covered.
function officialActivityFixture({
  badgeFirst = true,
  message = "e",
  badge = "t",
  contents = "e",
} = {}) {
  const badgeEntry =
    `var H={setBadgeCount:${badge}=>{this.windowManager.setAppBadgeCount(${contents},${badge}.count)}};`;
  const handler =
    `var C=class{setThreads(${message}){this.trayMenuThreads=${message}.trayMenuThreads,this.refreshMenu()}` +
    "refreshMenu(){}};";
  return (badgeFirst ? [badgeEntry, handler] : [handler, badgeEntry]).join("");
}

function rspackChunk(body) {
  return `"use strict";exports.ids=[916],exports.modules={35575(e,t,r){"use strict";r.d(t,{x:()=>a});class a{${body}}}};`;
}

function captureWarnings(callback) {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  try {
    return { value: callback(), warnings };
  } finally {
    console.warn = originalWarn;
  }
}

function withFeatureConfig(enabled, callback) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tray-usage-feature-"));
  const configPath = path.join(tempDir, "features.json");
  const previous = process.env.CODEX_LINUX_FEATURES_CONFIG;
  fs.writeFileSync(configPath, `${JSON.stringify({ enabled })}\n`);
  process.env.CODEX_LINUX_FEATURES_CONFIG = configPath;
  try {
    return callback(path.resolve(__dirname, ".."));
  } finally {
    if (previous == null) delete process.env.CODEX_LINUX_FEATURES_CONFIG;
    else process.env.CODEX_LINUX_FEATURES_CONFIG = previous;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

test("tray-usage is disabled by default and exposes its optional descriptors", () => {
  withFeatureConfig([], (featuresRoot) => {
    assert.deepEqual(loadLinuxFeaturePatchDescriptors({ featuresRoot }), []);
  });

  withFeatureConfig(["tray-usage"], (featuresRoot) => {
    const loaded = loadLinuxFeaturePatchDescriptors({ featuresRoot });
    assert.deepEqual(
      loaded.map(({ id, phase, ciPolicy }) => [id, phase, ciPolicy]),
      [
        ["feature:tray-usage:linux-tray-desktop-identity", "extracted-app:pre-webview", "optional"],
        ["feature:tray-usage:linux-tray-usage-main-process", "main-bundle", "optional"],
        ["feature:tray-usage:linux-tray-task-activity", "main-bundle", "optional"],
      ],
    );
  });

  assert.deepEqual(
    descriptors.map(({ id, phase, ciPolicy }) => [id, phase, ciPolicy]),
    [
      ["linux-tray-desktop-identity", "extracted-app:pre-webview", "optional"],
      ["linux-tray-usage-main-process", "main-bundle", "optional"],
      ["linux-tray-task-activity", "main-bundle", "optional"],
    ],
  );
});

test("task-activity patch binds the tray update and preserves syntax in either anchor order", () => {
  for (const source of [
    officialActivityFixture(),
    officialActivityFixture({ badgeFirst: false }),
  ]) {
    assert.equal(trayActivityMainContract(source), "current");
    const patched = applyTrayActivityMainPatch(source);
    assert.notEqual(patched, source);
    assert.equal(trayActivityMainContract(patched), "patched");
    assert.match(patched, /codexLinuxTrayActivityUpdate\(this,e\)/);
    assert.match(
      patched,
      /setBadgeCount:t=>\{process\.platform!==`linux`&&this\.windowManager\.setAppBadgeCount\(e,t\.count\)\}/,
    );
    assert.doesNotThrow(() => new vm.Script(patched));
    assert.equal(applyTrayActivityMainPatch(patched), patched);
  }
});

test("task-activity patch recognizes renamed Rspack tray and badge aliases", () => {
  const source = officialActivityFixture({ message: "r", badge: "n", contents: "i" });
  assert.equal(trayActivityMainContract(source), "current");
  const patched = applyTrayActivityMainPatch(source);
  assert.equal(trayActivityMainContract(patched), "patched");
  assert.match(patched, /codexLinuxTrayActivityUpdate\(this,r\)/);
  assert.match(
    patched,
    /setBadgeCount:n=>\{process\.platform!==`linux`&&this\.windowManager\.setAppBadgeCount\(i,n\.count\)\}/,
  );
  assert.equal(applyTrayActivityMainPatch(patched), patched);
});

test("task-activity runtime baselines, counts, focuses, and notifies without task content", () => {
  const tooltips = [];
  const badges = [];
  const notifications = [];
  let focused = false;
  let opened = 0;
  class Notification {
    constructor(options) {
      this.options = options;
      this.listeners = new Map();
      notifications.push(this);
    }
    on(name, callback) {
      this.listeners.set(name, callback);
    }
    show() {
      this.shown = true;
      this.listeners.get("show")?.();
    }
    close() {
      this.closed = true;
      this.listeners.get("close")?.();
    }
  }
  const runtime = {
    app: { setBadgeCount: (count) => badges.push(count) },
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, isFocused: () => focused }],
    },
    Notification,
  };
  const manager = {
    tray: { setToolTip: (value) => tooltips.push(value) },
    onOpenMainWindow: () => { opened += 1; },
  };
  const message = (runningThreads) => ({ trayMenuThreads: { runningThreads } });

  assert.deepEqual(
    codexLinuxTrayActivityUpdate(manager, message([{ title: "PRIVATE" }]), runtime),
    { updated: true, count: 1, notified: false, reason: "baseline" },
  );
  assert.deepEqual(
    codexLinuxTrayActivityUpdate(
      manager,
      message([{ title: "PRIVATE" }, { title: "SECRET" }]),
      runtime,
    ),
    { updated: true, count: 2, notified: true, reason: "increased-background" },
  );
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0].options, {
    title: "Codex task activity",
    body: "2 Codex tasks running.",
    silent: true,
    urgency: "normal",
    timeoutType: "default",
  });
  assert.doesNotMatch(JSON.stringify(notifications[0].options), /PRIVATE|SECRET/);
  notifications[0].listeners.get("click")();
  assert.equal(opened, 1);

  assert.equal(
    codexLinuxTrayActivityUpdate(
      manager,
      message([{ title: "PRIVATE" }, { title: "SECRET" }]),
      runtime,
    ).reason,
    "not-increased",
  );
  focused = true;
  assert.equal(
    codexLinuxTrayActivityUpdate(
      manager,
      message([{ title: "A" }, { title: "B" }, { title: "C" }]),
      runtime,
    ).reason,
    "focused",
  );
  assert.equal(notifications.length, 1);
  assert.deepEqual(tooltips, [
    "Codex: 1 active task",
    "Codex: 2 active tasks",
    "Codex: 2 active tasks",
    "Codex: 3 active tasks",
  ]);
  assert.deepEqual(badges, [1, 2, 2, 3]);
});

test("task-activity snapshot is the sole Linux active-task badge owner", () => {
  const source = officialActivityFixture();
  const patched = applyTrayActivityMainPatch(source);
  assert.match(
    patched,
    /setBadgeCount:t=>\{process\.platform!==`linux`&&this\.windowManager\.setAppBadgeCount\(e,t\.count\)\}/,
  );
  assert.equal((patched.match(/this\.windowManager\.setAppBadgeCount/g) ?? []).length, 1);
  assert.equal((patched.match(/codexLinuxTrayActivityUpdate\(this,/g) ?? []).length, 1);
  assert.match(codexLinuxTrayActivityUpdate.toString(), /setBadgeCount/);
});

test("task-activity badge reconciles every live zero-to-running-to-zero transition", () => {
  const badges = [];
  const runtime = {
    app: { setBadgeCount: (count) => badges.push(count) },
    BrowserWindow: { getAllWindows: () => [] },
    Notification: class {
      on() {}
      show() {}
      close() {}
    },
  };
  const manager = { tray: { setToolTip() {} } };
  const message = (count) => ({
    trayMenuThreads: { runningThreads: Array.from({ length: count }, () => ({})) },
  });

  for (const count of [0, 1, 2, 1, 0])
    codexLinuxTrayActivityUpdate(manager, message(count), runtime);

  assert.deepEqual(badges, [0, 1, 2, 1, 0]);
});

test("task-activity notification waits for show, closes on decrease, and replaces one pending object", () => {
  const notifications = [];
  class Notification {
    constructor(options) {
      this.options = options;
      this.listeners = new Map();
      notifications.push(this);
    }
    on(name, callback) {
      this.listeners.set(name, callback);
    }
    show() {}
    close() {
      this.closed = true;
      this.listeners.get("close")?.();
    }
  }
  const runtime = {
    app: { setBadgeCount() {} },
    BrowserWindow: { getAllWindows: () => [] },
    Notification,
  };
  const manager = { tray: { setToolTip() {} } };
  const message = (count) => ({
    trayMenuThreads: { runningThreads: Array.from({ length: count }, () => ({})) },
  });

  codexLinuxTrayActivityUpdate(manager, message(1), runtime);
  assert.deepEqual(
    codexLinuxTrayActivityUpdate(manager, message(2), runtime),
    { updated: true, count: 2, notified: false, reason: "notification-pending" },
  );
  assert.equal(notifications[0].closed, undefined);
  assert.deepEqual(
    codexLinuxTrayActivityUpdate(manager, message(3), runtime),
    { updated: true, count: 3, notified: false, reason: "notification-pending" },
  );
  assert.equal(notifications[0].closed, true);
  notifications[1].listeners.get("show")();
  assert.equal(notifications[1].closed, undefined);

  assert.deepEqual(
    codexLinuxTrayActivityUpdate(manager, message(2), runtime),
    { updated: true, count: 2, notified: false, reason: "not-increased" },
  );
  assert.equal(notifications[1].closed, true);

  assert.deepEqual(
    codexLinuxTrayActivityUpdate(manager, message(4), runtime),
    { updated: true, count: 4, notified: false, reason: "notification-pending" },
  );
  assert.equal(notifications[1].closed, true);
  assert.equal(notifications[2].closed, undefined);
});

test("task-activity closes a pending stale increase when count decreases", () => {
  const notifications = [];
  class Notification {
    constructor() {
      this.listeners = new Map();
      notifications.push(this);
    }
    on(name, callback) {
      this.listeners.set(name, callback);
    }
    show() {}
    close() {
      this.closed = true;
      this.listeners.get("close")?.();
    }
  }
  const runtime = {
    app: { setBadgeCount() {} },
    BrowserWindow: { getAllWindows: () => [] },
    Notification,
  };
  const manager = { tray: { setToolTip() {} } };
  const message = (count) => ({
    trayMenuThreads: { runningThreads: Array.from({ length: count }, () => ({})) },
  });

  codexLinuxTrayActivityUpdate(manager, message(1), runtime);
  codexLinuxTrayActivityUpdate(manager, message(3), runtime);
  assert.equal(notifications[0].closed, undefined);
  assert.deepEqual(
    codexLinuxTrayActivityUpdate(manager, message(2), runtime),
    { updated: true, count: 2, notified: false, reason: "not-increased" },
  );
  assert.equal(notifications[0].closed, true);
  notifications[0].listeners.get("show")?.();
});

test("portable active-count menu item contains no task content", () => {
  assert.deepEqual(codexLinuxTrayActiveCountItem([{}, {}]), {
    label: "Codex: 2 active tasks",
    enabled: false,
  });
  assert.deepEqual(codexLinuxTrayActiveCountItem([{}]), {
    label: "Codex: 1 active task",
    enabled: false,
  });
});

test("task-activity patch rejects missing, duplicate, and mixed contracts byte-identically", () => {
  const current = officialActivityFixture();
  const patched = applyTrayActivityMainPatch(current);
  for (const source of ["unrelated", current + current, patched + current, patched + patched]) {
    const result = captureWarnings(() => applyTrayActivityMainPatch(source));
    assert.equal(result.value, source);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /tray-activity contracts/);
  }
});

test("task-activity patch rejects a syntactically invalid current bundle byte-identically", () => {
  const source = `${officialActivityFixture()}:`;
  assert.equal(trayActivityMainContract(source), "current");
  const result = captureWarnings(() => applyTrayActivityMainPatch(source));
  assert.equal(result.value, source);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /invalid JavaScript/);
});

test("main-process patch adds the count row and stays idempotent", () => {
  const source = countOnlyFixture();
  assert.equal(trayUsageMainContract(source), "current");
  const patched = applyTrayUsageMainPatch(source);
  assert.notEqual(patched, source);
  assert.equal(trayUsageMainContract(patched), "patched");
  assert.match(patched, /return\[codexLinuxTrayActiveCountItem\(r\),\.\.\.a,/);
  assert.doesNotMatch(patched, /trayMenu\.usage/);
  assert.equal(applyTrayUsageMainPatch(patched), patched);
});

test("main-process patch rejects a sibling return and a nested return", () => {
  // The return lives in a sibling method, not in getNativeTrayMenuItems.
  const sibling =
    "class Tray{getNativeTrayMenuItems(){let{pinnedThreads:e,recentThreads:t,runningThreads:r,unreadThreads:n}=this.trayMenuThreads,x=1}" +
    "other(){let q;return[{label:this.nativeIntl.formatMessage({messageId:\"trayMenu.newChat\",defaultMessage:\"New Chat\"})}];}}";
  // The return is nested inside a callback, so the running-thread alias is
  // out of scope at the splice point.
  const nested =
    "class Tray{getNativeTrayMenuItems(){let{pinnedThreads:e,recentThreads:t,runningThreads:r,unreadThreads:n}=this.trayMenuThreads," +
    "h=()=>{;return[{label:this.nativeIntl.formatMessage({messageId:\"trayMenu.newChat\",defaultMessage:\"New Chat\"})}]}}}";
  // New Chat sits after the returned array, not inside it.
  const afterArray =
    "class Tray{getNativeTrayMenuItems(){let{pinnedThreads:e,recentThreads:t,runningThreads:r,unreadThreads:n}=this.trayMenuThreads," +
    "x=[{label:\"a\"}];return[...x];liveAgain=1;storeRef({messageId:\"trayMenu.newChat\"});}}";
  for (const source of [sibling, nested, afterArray]) {
    assert.equal(trayUsageMainContract(source), "drifted", source.slice(0, 60));
    const result = captureWarnings(() => applyTrayUsageMainPatch(source));
    assert.equal(result.value, source);
    assert.equal(result.warnings.length, 1);
  }
});

test("main-process patch rejects the retired usage-bearing tray shape", () => {
  for (const source of [officialMainFixture(), officialMainFixture("usage")]) {
    assert.equal(trayUsageMainContract(source), "drifted");
    const result = captureWarnings(() => applyTrayUsageMainPatch(source));
    assert.equal(result.value, source);
    assert.equal(result.warnings.length, 1);
  }
});

test("main-process count-only patch fails closed for lookalikes", () => {
  const unrelated =
    "function other(){let{pinnedThreads:e,recentThreads:t,runningThreads:r,unreadThreads:n}=this.trayMenuThreads;return[...r]}";
  const result = captureWarnings(() => applyTrayUsageMainPatch(unrelated));
  assert.equal(result.value, unrelated);
  assert.match(result.warnings[0], /current Linux tray-usage main-process contract/);
});

test("main-process patch preserves minified aliases", () => {
  const patched = applyTrayUsageMainPatch(countOnlyFixture("usage"));
  assert.equal(trayUsageMainContract(patched), "patched");
  assert.match(patched, /return\[codexLinuxTrayActiveCountItem\(usage\),/);
  assert.equal(applyTrayUsageMainPatch(patched), patched);
});

test("drifted, duplicate, and mixed contracts remain byte-identical", () => {
  const current = countOnlyFixture();
  const patched = applyTrayUsageMainPatch(current);
  const unrelatedChunk = rspackChunk("getTrayIcon(){return null}");
  const sources = [
    officialMainFixture(),
    unrelatedChunk,
    current + current,
    patched + patched,
    current + patched,
  ];

  for (const source of sources) {
    const result = captureWarnings(() => applyTrayUsageMainPatch(source));
    assert.equal(result.value, source);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /current Linux tray-usage main-process contract/);
  }
});

test("the tray activity patch leaves the retired message-dispatched handler alone", () => {
  // The signed 26.1209 main process has no tray-menu-threads-changed message
  // and no switch/if badge case; a bundle that still carries only those
  // retired forms must not be patched.
  const retired =
    "var C=class{async handleMessage(e){switch(e.type){case`tray-menu-threads-changed`:" +
    "this.trayMenuThreads=e.trayMenuThreads,this.refreshMenu();return}}refreshMenu(){}};" +
    "switch(t.type){case`electron-set-badge-count`:this.windowManager.setAppBadgeCount(e,t.count);break}";
  assert.equal(trayActivityMainContract(retired), "drifted");
  const { value, warnings } = captureWarnings(() => applyTrayActivityMainPatch(retired));
  assert.equal(value, retired);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /tray-activity contracts/);
});

test("the tray activity patch does not touch the macOS status-item thread setter", () => {
  const source = officialActivityFixture() +
    "var M=class{setThreads(e){this.trayMenuThreads=e.trayMenuThreads," +
    "this.displayedThreadPaths=new Set([...e.trayMenuThreads.pinnedThreads]),this.refreshMenu()}};";
  assert.equal(trayActivityMainContract(source), "current");
  const patched = applyTrayActivityMainPatch(source);
  assert.equal(trayActivityMainContract(patched), "patched");
  assert.equal((patched.match(/codexLinuxTrayActivityUpdate\(this,/g) ?? []).length, 1);
  assert.doesNotMatch(patched, /displayedThreadPaths=new Set\([^)]*\),codexLinuxTrayActivityUpdate/);
});

test("main-process patch applies only to the rspack chunk that owns the tray menu", () => {
  const owner = rspackChunk(countOnlyFixture());
  const patched = applyTrayUsageMainPatch(owner);
  assert.notEqual(patched, owner);
  assert.equal(trayUsageMainContract(patched), "patched");
  assert.equal(captureWarnings(() => applyTrayUsageMainPatch(patched)).warnings.length, 0);
});

test(
  "main-process patch matches exactly one current signed main-process chunk",
  { skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null },
  () => {
    const buildDir = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, ".vite", "build");
    const chunks = fs.readdirSync(buildDir).filter((name) => /^early-bootstrap(?:-\d+-[0-9a-f]{16})?\.js$/.test(name));
    assert.ok(chunks.length > 0);
    const owners = chunks.filter((name) => {
      const source = fs.readFileSync(path.join(buildDir, name), "utf8");
      return trayUsageMainContract(source) === "current";
    });
    assert.equal(owners.length, 1);
    const source = fs.readFileSync(path.join(buildDir, owners[0]), "utf8");
    const patched = captureWarnings(() => applyTrayUsageMainPatch(source));
    assert.deepEqual(patched.warnings, []);
    assert.equal(trayUsageMainContract(patched.value), "patched");
    assert.equal(applyTrayUsageMainPatch(patched.value), patched.value);
  },
);

test(
  "task-activity patch matches exactly one current signed main-process chunk",
  { skip: process.env.CODEX_SIGNED_EXTRACTED_APP == null },
  () => {
    const buildDir = path.join(process.env.CODEX_SIGNED_EXTRACTED_APP, ".vite", "build");
    const chunks = fs.readdirSync(buildDir).filter((name) => /^early-bootstrap(?:-\d+-[0-9a-f]{16})?\.js$/.test(name));
    assert.ok(chunks.length > 0);
    const owners = chunks.filter((name) => {
      const source = fs.readFileSync(path.join(buildDir, name), "utf8");
      return trayActivityMainContract(source) === "current";
    });
    assert.equal(owners.length, 1);
    const source = fs.readFileSync(path.join(buildDir, owners[0]), "utf8");
    const patched = captureWarnings(() => applyTrayActivityMainPatch(source));
    assert.deepEqual(patched.warnings, []);
    assert.equal(trayActivityMainContract(patched.value), "patched");
    assert.doesNotThrow(() => new vm.Script(patched.value));
    assert.equal(applyTrayActivityMainPatch(patched.value), patched.value);
  },
);

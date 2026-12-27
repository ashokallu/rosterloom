#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const { loadLinuxFeaturePatchDescriptors } = require("../../scripts/lib/linux-features.js");
const manifest = require("./feature.json");
const {
  applyModernTaskOutcomeProducerPatch,
  isModernProducerSource,
  MARKER: MODERN_PRODUCER_MARKER,
  COMPACTION_HELPER,
} = require("./modern-producer.js");
const {
  ATTENTION_SOUND_HELPER,
  applyAttentionNotificationSoundPatch,
  applyAttentionUserInputAutoResolutionPatch,
  applyTaskOutcomeStatusPatch,
  autoResolutionContract,
  descriptors,
  normalizeUserInputAutoResolveMs,
  notificationSoundContract,
  patchAttentionAutoResolutionAssets,
  taskOutcomeStatusContract,
} = require("./patch.js");

test("compaction outcomes stay silent while a subsequent final answer remains an outcome", () => {
  const compactionOnly = vm.runInNewContext(`(${COMPACTION_HELPER})`);
  const compact = { type: "contextCompaction", id: "compact" };
  const answer = { type: "agentMessage", phase: "final_answer", text: "Done" };
  for (const items of [[compact], [answer, compact],
    [compact, { ...answer, phase: "commentary" }], [compact, { ...answer, text: " " }]]) {
    assert.equal(compactionOnly({ status: "ready", turn: { items } }), true);
  }
  for (const items of [[answer], [compact, answer], [compact, { ...answer, phase: null }]]) {
    assert.equal(compactionOnly({ status: "ready", turn: { items } }), false);
  }
  assert.equal(compactionOnly({ status: "missing" }), false);
  assert.equal(compactionOnly({ status: "incomplete", turn: { items: [compact] } }), true);
  assert.equal(compactionOnly(null), false);
});

test("signed notification producer patches atomically and rejects drift", {
  skip: !process.env.CODEX_ATTENTION_SIGNED_APP_INITIAL,
}, () => {
  const source = fs.readFileSync(process.env.CODEX_ATTENTION_SIGNED_APP_INITIAL, "utf8");
  const patched = applyModernTaskOutcomeProducerPatch(source);
  assert.notEqual(patched, source);
  assert.equal(patched.split(MODERN_PRODUCER_MARKER).length - 1, 1);
  assert.equal(applyModernTaskOutcomeProducerPatch(patched), patched);
  assert.match(patched, /codex-linux-task-outcome/u);
  assert.match(patched, /codex-linux-attention-event/u);
  assert.equal(isModernProducerSource(source), true);
  for (const [name, drifted] of [
    ["missing service anchor", source.replace("[desktop-notifications] service starting", "[desktop-notifications] started")],
    ["missing remote producer", source.replace("!(e||!i||o)&&", "!(e||!i)&&")],
    ["duplicated question service", `${source};function codexDup({scope:e,hostId:t,shouldSuppress:n,getNavigation:r,showNotification:i}){}`],
    ["partial producer residue", `/*codexLinuxAttentionDispatchMessage*/${source}`],
  ]) {
    assert.notEqual(drifted, source, name);
    assert.equal(applyModernTaskOutcomeProducerPatch(drifted), drifted, name);
  }
});

test("signed modern task-outcome readback rejects legacy async-question producer residue", {
  skip: !process.env.CODEX_ATTENTION_SIGNED_APP_INITIAL,
}, () => {
  const source = fs.readFileSync(process.env.CODEX_ATTENTION_SIGNED_APP_INITIAL, "utf8");
  const patched = applyTaskOutcomeStatusPatch(source);
  assert.equal(taskOutcomeStatusContract(patched), "patched");
  assert.equal(applyTaskOutcomeStatusPatch(patched), patched);
  // The modern producer owns question suppression itself; a legacy async
  // producer marker or predicate binding means two producers are present.
  for (const residue of [
    "/*codexLinuxAsyncQuestionProducerPatchV2*/",
    "let codexLinuxResidue={codexLinuxAsyncQuestionRequestSuppressed:codexLinuxAttentionRequestSuppressed,};",
  ]) {
    assert.equal(taskOutcomeStatusContract(`${residue}${patched}`), "drifted", residue);
  }
});

function runSoundHelper({
  kind,
  mode,
  now = 1_000,
  players = ["/usr/bin/paplay"],
  status,
  taskMode,
  transitionId = "test-transition",
  // Questions and approvals hold their first pulse for a grace period, so the
  // harness has to be able to let that timer fire, and to resolve the request
  // before it does.
  resolveBeforeGrace = false,
  // A request travels over two independent paths: the request event that opens
  // the episode and the resolution that withdraws it. The resolution can be
  // handled first.
  resolveBeforeStart = false,
}) {
  const spawned = [];
  let beepCount = 0;
  const child = { on() { return child; }, unref() {} };
  const timers = [];
  const context = {
    __codexLinuxAcpTaskAttentionAlertsEnabled: task => task === "alert-test-task",
    Date: { now: () => now },
    performance: { now: () => now },
    clearTimeout(id) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index !== -1) timers.splice(index, 1);
    },
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms });
      return id;
    },
    process: {
      platform: "linux",
      env: {
        ...(mode == null ? {} : { CODEX_LINUX_ATTENTION_ALERT_SOUND: mode }),
        ...(taskMode == null ? {} : { CODEX_LINUX_TASK_ALERT_SOUND: taskMode }),
      },
      resourcesPath: "/resources",
    },
    require(name) {
      if (name === "node:fs") {
        return { existsSync: (candidate) => candidate === "/resources/codex-notification.wav" || players.includes(candidate) };
      }
      if (name === "node:path") return path.posix;
      if (name === "node:child_process") {
        return { spawn: (command, args, options) => { spawned.push({ command, args, options }); return child; } };
      }
      if (name === "electron") return { shell: { beep: () => { beepCount += 1; } } };
      throw new Error(`unexpected require: ${name}`);
    },
  };
  vm.runInNewContext(
    `${ATTENTION_SOUND_HELPER};` +
      (resolveBeforeStart
        ? `codexLinuxAttentionAlertStop(${JSON.stringify(transitionId)});`
        : "") +
      `codexLinuxAttentionAlertPlay(` +
      `${JSON.stringify(kind)},${JSON.stringify(status)},${JSON.stringify(transitionId)},"alert-test-task");` +
      (resolveBeforeGrace
        ? `codexLinuxAttentionAlertStop(${JSON.stringify(transitionId)});`
        : ""),
    context,
  );
  // Let the grace timer elapse. Nothing has sounded yet in exactly that case,
  // so this never runs the one-second pulse loop an immediate first pulse
  // re-arms; the harness measures the first pulse, not the thirty after it.
  const graceMs = timers.length === 0 ? null : timers[0].ms;
  if (spawned.length === 0 && beepCount === 0) {
    for (const timer of timers.splice(0)) timer.fn();
  }
  return { beepCount, spawned, graceMs };
}

function runTaskSoundSequence({ events, taskMode, players = ["/usr/bin/paplay"] }) {
  const spawned = [];
  const clock = { now: 0 };
  const child = { on() { return child; }, unref() {} };
  const context = {
    __codexLinuxAcpTaskAttentionAlertsEnabled: task => task === "alert-test-task",
    clock,
    Date: { now: () => clock.now },
    performance: { now: () => clock.now },
    clearTimeout() {},
    setTimeout() { return 1; },
    process: {
      platform: "linux",
      env: taskMode == null ? {} : { CODEX_LINUX_TASK_ALERT_SOUND: taskMode },
      resourcesPath: "/resources",
    },
    require(name) {
      if (name === "node:fs") {
        return { existsSync: (candidate) => candidate === "/resources/codex-notification.wav" || players.includes(candidate) };
      }
      if (name === "node:path") return path.posix;
      if (name === "node:child_process") {
        return { spawn: (command, args, options) => { spawned.push({ command, args, options }); return child; } };
      }
      if (name === "electron") return { shell: { beep() {} } };
      throw new Error(`unexpected require: ${name}`);
    },
  };
  const calls = events.map(({ now, status, transitionId }) =>
    `clock.now=${Number(now)};codexLinuxAttentionAlertPlay(` +
      `\`turn-complete\`,${JSON.stringify(status)},${JSON.stringify(transitionId)},"alert-test-task");` +
      `codexLinuxAttentionAlertStop(${JSON.stringify(transitionId)});`,
  ).join("");
  vm.runInNewContext(`${ATTENTION_SOUND_HELPER};${calls}`, context);
  return spawned;
}

function runInputAcknowledgementSequence({
  createAfterInstall = false,
  eventName = "before-input-event",
  inputType = "keyDown",
  pendingQuestion = false,
}) {
  const appHandlers = new Map();
  const inputHandlers = new Map();
  const windows = [];
  const allWebContents = [];
  let clearCount = 0;
  let killCount = 0;
  const child = {
    kill() { killCount += 1; },
    on() { return child; },
    unref() {},
  };
  const contents = {
    on(name, handler) { inputHandlers.set(name, handler); },
  };
  if (!createAfterInstall) {
    allWebContents.push(contents);
    windows.push({ webContents: contents });
  }
  const context = {
    __codexLinuxAcpTaskAttentionAlertsEnabled: task => task === "alert-test-task",
    performance,
    clearTimeout() { clearCount += 1; },
    setTimeout() { return 1; },
    process: {
      platform: "linux",
      env: {},
      resourcesPath: "/resources",
    },
    require(name) {
      if (name === "node:fs") {
        return { existsSync: (candidate) => candidate === "/resources/codex-notification.wav" || candidate === "/usr/bin/paplay" };
      }
      if (name === "node:path") return path.posix;
      if (name === "node:child_process") return { spawn: () => child };
      if (name === "electron") {
        return {
          app: {
            on(name, handler) { appHandlers.set(name, handler); },
            whenReady() {
              return { then(handler) { handler(); return { catch() {} }; } };
            },
          },
          BrowserWindow: { getAllWindows: () => windows },
          shell: { beep() {} },
          webContents: { getAllWebContents: () => allWebContents },
        };
      }
      throw new Error(`unexpected require: ${name}`);
    },
  };
  vm.runInNewContext(
    `${ATTENTION_SOUND_HELPER};` +
      `${pendingQuestion ? "codexLinuxAttentionAlertPlay(`question`,null,`question-1`,`alert-test-task`);" : ""}` +
      "codexLinuxAttentionAlertPlay(`turn-complete`,`completed`,`turn-1`,`alert-test-task`);",
    context,
  );
  if (createAfterInstall) {
    appHandlers.get("browser-window-created")?.({}, { webContents: contents });
  }
  inputHandlers.get(eventName)?.({}, { type: inputType });
  vm.runInNewContext(
    "globalThis.attentionState={" +
      "activeCount:codexLinuxAttentionAlertActiveEvents.size," +
      "activeKinds:[...codexLinuxAttentionAlertActiveEvents.values()].map(e=>e.kind)," +
      "timer:codexLinuxAttentionAlertTimer};",
    context,
  );
  return { ...context.attentionState, clearCount, killCount };
}

function officialNotificationFixture() {
  return '"use strict";var H=class{async handleMessage(e,t){switch(t.type){case"log-message":case"set-telemetry-user":case"view-focused":break;case"persisted-atom-reset":break}}};var N=class{removeNotification(e){let t=this.notifications.get(e);}showNotification(e,t,n,r){if(!this.isSupported()){return}let a=this.notifications.get(e.id);a!=null&&(this.removeNotification(a.id),a.notification.close?.());let i=new Notification(e);i.on(`click`,()=>{let a=n({notificationId:e.id,type:`click`});});i.on(`action`,(t,r)=>{let a=o[r??-1];});i.on(`reply`,(t,r)=>{n({notificationId:e.id,type:`reply`,reply:r});});i.show()}}';
}

function officialAutoResolutionFixture() {
  return '"use strict";var y=9e4,x=class{observeServerRequest(e){if(e.method===`item/tool/requestUserInput`){let t=$h(e.params.threadId);if(e.params.isBlocking===!0){this.removePendingRequest(t);return}this.trackRequest(t,Qh(e.id),`empty-user-input`);return}if(e.method===`other`)return}trackRequest(){}}';
}

test("notification sound patch preserves the fifth upstream notification argument", () => {
  const source = officialNotificationFixture().replace("showNotification(e,t,n,r)", "showNotification(e,t,n,r,options)");
  const patched = applyAttentionNotificationSoundPatch(source);
  assert.notEqual(patched, source);
  assert.match(patched, /showNotification\(e,t,n,r,options\)\{if\(e.kind/);
  assert.equal(notificationSoundContract(patched), "patched");
  assert.equal(applyAttentionNotificationSoundPatch(patched), patched);
});

test("notification sound patch recognizes the current Rspack notification handler", () => {
  const source = officialNotificationFixture()
    .replace('showNotification(e,t,n,r){', 'showNotification(e,t,n,r,i,s){"use owl ic1:123456";let a,o,l=!1,c=!1,d=e=>{l||c||(c=!0,s?.(e))};')
    .replace('a!=null&&', 'null!=a&&')
    .replace('this.removeNotification(a.id)', 'this.removeNotification(e.id)')
    .replaceAll('`click`', '"click"').replaceAll('`action`', '"action"').replaceAll('`reply`', '"reply"');
  assert.equal(notificationSoundContract(source), "current");
  const patched = applyAttentionNotificationSoundPatch(source);
  assert.equal(notificationSoundContract(patched), "patched");
  assert.equal(applyAttentionNotificationSoundPatch(patched), patched);
});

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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "attention-alerts-feature-"));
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

test("attention-alerts is opt-in and owns three fail-closed patches", () => {
  assert.equal(manifest.defaultEnabled, false);
  assert.deepEqual(
    descriptors.map(({ id, phase, ciPolicy }) => [id, phase, ciPolicy]),
    [
      ["attention-notification-sound", "main-bundle", "optional"],
      ["task-outcome-status", "extracted-app:post-webview", "optional"],
      ["attention-user-input-timeout", "extracted-app:post-webview", "optional"],
    ],
  );
  withFeatureConfig([], (featuresRoot) => {
    assert.deepEqual(loadLinuxFeaturePatchDescriptors({ featuresRoot }), []);
  });
  withFeatureConfig(["attention-alerts"], (featuresRoot) => {
    assert.deepEqual(
      loadLinuxFeaturePatchDescriptors({ featuresRoot }).map(({ id }) => id),
      [
        "feature:attention-alerts:attention-notification-sound",
        "feature:attention-alerts:task-outcome-status",
        "feature:attention-alerts:attention-user-input-timeout",
      ],
    );
  });
});

test("notification patch plays the bundled sound for questions and approvals", () => {
  const source = officialNotificationFixture();
  assert.equal(notificationSoundContract(source), "current");
  const patched = applyAttentionNotificationSoundPatch(source);
  assert.notEqual(patched, source);
  assert.equal(notificationSoundContract(patched), "patched");
  assert.match(
    patched,
    /e\.kind!==`turn-complete`&&codexLinuxAttentionAlertPlay\(e\.kind,e\.codexLinuxTaskStatus,e\.id,e\.conversationId\)/,
  );
  assert.match(patched, /case`codex-linux-task-outcome`/);
  assert.match(patched, /CODEX_LINUX_ATTENTION_ALERT_SOUND/);
  assert.match(patched, /codex-notification\.wav/);
  for (const player of ["paplay", "pw-play", "canberra-gtk-play", "aplay"]) {
    assert.match(patched, new RegExp(player.replace("-", "\\-")));
  }
  assert.match(patched, /require\(`electron`\)/);
  assert.doesNotMatch(patched, /shell\s*:/);
  assert.equal(applyAttentionNotificationSoundPatch(patched), patched);
});

test("attention messages follow the signed handler's ignored types and leave the badge owner alone", async () => {
  const badge = ";var B={setBadgeCount:t=>{this.windowManager.setAppBadgeCount(e,t.count)}};";
  const patched = applyAttentionNotificationSoundPatch(officialNotificationFixture() + badge);
  assert.equal(notificationSoundContract(patched), "patched");
  assert.ok(patched.includes(badge));
  assert.match(patched, /case"view-focused":break;case`codex-linux-attention-event`:\{/u);

  const calls = [];
  const context = vm.createContext({ calls, process: { platform: "linux" } });
  vm.runInContext(`${patched};codexLinuxAttentionAlertPlay=(...a)=>calls.push(["play",...a]);` +
    'codexLinuxAttentionAlertStop=a=>calls.push(["stop",a]);globalThis.handler=new H;', context);
  for (const message of [
    { type: "codex-linux-attention-event", action: "start", kind: "question", transitionId: "q-1", conversationId: "c" },
    { type: "codex-linux-attention-event", action: "stop", transitionId: "q-1" },
    { type: "codex-linux-task-outcome", status: "completed", transitionId: "t-1", conversationId: "c" },
    { type: "codex-linux-task-outcome", status: "completed", transitionId: "x".repeat(257) },
    { type: "codex-linux-attention-event", action: "start", transitionId: "" },
    { type: "view-focused" },
  ]) await context.handler.handleMessage({}, message);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["play", "question", null, "q-1", "c"],
    ["stop", "q-1"],
    ["play", "turn-complete", "completed", "t-1", "c"],
  ]);
});

test("attention message cases coexist with the shared host request bridge", () => {
  const { applyHostBridge } = require("../../scripts/patches/lib/rspack-host-bridge.js");
  const owner = officialNotificationFixture().replace("var H=class{",
    "var H=class H{globalState;chunkedMessageSender;");
  const bridged = applyHostBridge(owner);
  assert.ok(bridged);
  const patched = applyAttentionNotificationSoundPatch(bridged);
  assert.equal(notificationSoundContract(patched), "patched");
  assert.equal(applyHostBridge(patched), patched);
  const attentionFirst = applyHostBridge(applyAttentionNotificationSoundPatch(owner));
  assert.ok(attentionFirst);
  assert.equal(notificationSoundContract(attentionFirst), "patched");
});

test("attention message cases compose with opt-in Linux route cases at the switch head", () => {
  const { applyHostBridge } = require("../../scripts/patches/lib/rspack-host-bridge.js");
  // The shape opt-in features (start minimized to tray, agent workspaces) add.
  const routeCase = '/*codex-linux-optin-feature-route*/case"codex-linux-optin-feature-request":' +
    "globalThis.optin(t,m=>this.chunkedMessageSender.sendInlineMessageForView(e,m));break;";
  const withRoute = source => source.replace("switch(t.type){", "switch(t.type){" + routeCase);
  const owner = officialNotificationFixture().replace("var H=class{",
    "var H=class H{globalState;chunkedMessageSender;");
  for (const [name, source] of [
    ["route before both", applyHostBridge(withRoute(owner))],
    ["route after both", withRoute(applyAttentionNotificationSoundPatch(applyHostBridge(owner)))],
  ]) {
    const patched = applyAttentionNotificationSoundPatch(source);
    assert.equal(notificationSoundContract(patched), "patched", name);
    assert.equal(applyAttentionNotificationSoundPatch(patched), patched, name);
    assert.equal(applyHostBridge(patched), patched, name);
  }
  const upstreamCase = owner.replace("switch(t.type){", 'switch(t.type){case"upstream-new":break;');
  assert.equal(applyAttentionNotificationSoundPatch(upstreamCase), upstreamCase,
    "an upstream case at the switch head still reads as drift");
});

test("notification patch rejects drifted duplicate and mixed contracts", () => {
  const current = officialNotificationFixture();
  const patched = applyAttentionNotificationSoundPatch(current);
  for (const source of [
    current + current,
    patched + patched,
    current + patched,
    current.replace("!this.isSupported()", "!this.supported()"),
    current.replace('case"log-message":', 'case"other-message":'),
    current.replace('showNotification(e,t,n,r){', 'showNotification(e,t,n,r){"use owl ic1:123456";')
      .replace('if(!this.isSupported())', 'if(!this.isSupported())')
      .replace('a!=null&&', 'null!=a&&').replace('this.removeNotification(a.id)', 'this.removeNotification(e.id)')
      .replace('"use owl ic1:123456";', 'otherStatement();'),
    current.replace('a!=null&&(this.removeNotification(a.id)', 'null!=a&&(this.removeNotification(e.id)')
      .replace('this.removeNotification(e.id),a.notification.close', 'this.removeNotification(e.other),a.notification.close'),
  ]) {
    const result = captureWarnings(() => applyAttentionNotificationSoundPatch(source));
    assert.equal(result.value, source);
    assert.equal(result.warnings.length, 1);
  }
});

test("sound helper respects alert mode and uses a no-shell player fallback", () => {
  const question = runSoundHelper({ kind: "question" });
  assert.equal(question.spawned.length, 1);
  assert.deepEqual(question.spawned[0].command, "/usr/bin/paplay");
  assert.deepEqual(Array.from(question.spawned[0].args), ["/resources/codex-notification.wav"]);
  assert.equal(question.spawned[0].options.detached, true);
  assert.equal(question.spawned[0].options.shell, undefined);

  assert.equal(runSoundHelper({ kind: "turn-complete", status: "malformed" }).spawned.length, 0);
  assert.equal(runSoundHelper({ kind: "permission", mode: "questions" }).spawned.length, 0);
  assert.equal(runSoundHelper({ kind: "question", mode: "off" }).spawned.length, 0);

  const beep = runSoundHelper({ kind: "question", players: [] });
  assert.equal(beep.spawned.length, 0);
  assert.equal(beep.beepCount, 1);
});

test("a request that resolves itself before the grace period never sounds", () => {
  // The false positive: a question or approval is announced the moment the
  // request exists, and withdrawn again on serverRequest/resolved. A request
  // the client resolves by itself -- a remembered "always allow", a superseded
  // or cancelled request -- needs the user for no part of that, but an
  // immediate first pulse still played one beep with nothing pending and
  // nothing to acknowledge. Attention that arrives and leaves inside half a
  // second was never attention.
  const resolved = runSoundHelper({ kind: "question", resolveBeforeGrace: true });
  assert.equal(resolved.spawned.length, 0, "a self-resolved question must stay silent");
  assert.equal(resolved.beepCount, 0);
  const approval = runSoundHelper({ kind: "permission", resolveBeforeGrace: true });
  assert.equal(approval.spawned.length, 0, "a self-resolved approval must stay silent");

  // A request that is still pending when the grace elapses sounds as before.
  const pending = runSoundHelper({ kind: "question" });
  assert.equal(pending.spawned.length, 1);
  assert.ok(pending.graceMs > 0 && pending.graceMs <= 1000,
    "the grace must be short enough to be imperceptible for a real question");

  // A turn outcome has no resolve path to lose the race against, so it keeps
  // its immediate first pulse.
  const outcome = runSoundHelper({ kind: "turn-complete", status: "completed" });
  assert.equal(outcome.spawned.length, 1);
  assert.equal(outcome.graceMs, 1000, "turn-complete goes straight into the pulse loop");
  const outcomeResolved = runSoundHelper({
    kind: "turn-complete", status: "completed", resolveBeforeGrace: true });
  assert.equal(outcomeResolved.spawned.length, 1);
});

test("a request that resolves before it is announced never sounds", () => {
  // The request event and the resolution travel over separate paths, so the
  // resolution can be handled first. The grace period only covers a
  // resolution that arrives after the request, so a resolution that arrived
  // first used to be lost and the already-resolved request opened an
  // episode: a beep with nothing pending and nothing to acknowledge.
  for (const kind of ["question", "permission"]) {
    const resolved = runSoundHelper({ kind, resolveBeforeStart: true });
    assert.equal(resolved.spawned.length, 0, `a resolved ${kind} must stay silent`);
    assert.equal(resolved.beepCount, 0);
  }

  // A request that is still pending when it is announced sounds as before.
  const pending = runSoundHelper({ kind: "question" });
  assert.equal(pending.spawned.length, 1);

  // The withdrawal only applies to the request it names.
  const other = runSoundHelper({ kind: "question", resolveBeforeStart: true, transitionId: "request-a" });
  assert.equal(other.spawned.length, 0);
  const fresh = runSoundHelper({ kind: "question", transitionId: "request-b" });
  assert.equal(fresh.spawned.length, 1, "a different request still sounds");
});

test("an abandoned request cannot keep an episode alive", () => {
  // A request whose resolution never arrives used to stay in the active set
  // forever, so the episode could never end and the pulse loop kept running
  // with nothing pending.
  let now = 1_000;
  const spawned = [];
  const child = { on() { return child; }, unref() {} };
  const timers = [];
  const context = {
    __codexLinuxAcpTaskAttentionAlertsEnabled: task => task === "alert-test-task",
    Date: { now: () => now },
    performance: { now: () => now },
    clearTimeout(id) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index !== -1) timers.splice(index, 1);
    },
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms });
      return id;
    },
    process: { platform: "linux", env: {}, resourcesPath: "/resources" },
    require(name) {
      if (name === "node:fs") {
        return { existsSync: (candidate) => candidate === "/resources/codex-notification.wav" || candidate === "/usr/bin/paplay" };
      }
      if (name === "node:path") return path.posix;
      if (name === "node:child_process") {
        return { spawn: (command, args, options) => { spawned.push({ command, args, options }); return child; } };
      }
      if (name === "electron") return { shell: { beep() {} } };
      throw new Error(`unexpected require: ${name}`);
    },
  };
  vm.runInNewContext(`${ATTENTION_SOUND_HELPER};`, context);
  vm.runInNewContext(
    "codexLinuxAttentionAlertPlay(`question`,null,`question-orphan`,`alert-test-task`);",
    context,
  );
  for (const timer of timers.splice(0)) timer.fn();
  assert.equal(spawned.length, 1, "the pending request sounds");

  // Far past the episode's own pulse budget the abandoned request is gone,
  // so a later completion can end the episode instead of joining it.
  now = 1_000 + 120_000;
  vm.runInNewContext(
    "codexLinuxAttentionAlertPlay(`turn-complete`,`completed`,`turn-after-orphan`,`alert-test-task`);" +
      "codexLinuxAttentionAlertStop(`turn-after-orphan`);",
    context,
  );
  vm.runInNewContext(
    "globalThis.attentionState={activeCount:codexLinuxAttentionAlertActiveEvents.size};",
    context,
  );
  assert.equal(context.attentionState.activeCount, 0, "an abandoned request must not keep the episode alive");
});

test("Community input acknowledges task outcomes across existing and newly created windows", () => {
  for (const input of [
    { eventName: "before-input-event", inputType: "keyDown" },
    { createAfterInstall: true, eventName: "input-event", inputType: "rawKeyDown" },
  ]) {
    const result = runInputAcknowledgementSequence(input);
    assert.equal(result.activeCount, 0);
    assert.equal(result.timer, null);
    assert.ok(result.clearCount >= 1);
    assert.ok(result.killCount >= 1);
  }
});

test("Community input leaves pending questions active and ignores non-key-down events", () => {
  const question = runInputAcknowledgementSequence({ pendingQuestion: true });
  assert.equal(question.activeCount, 1);
  assert.deepEqual(Array.from(question.activeKinds), ["question"]);
  assert.notEqual(question.timer, null);

  const keyUp = runInputAcknowledgementSequence({ inputType: "keyUp" });
  assert.equal(keyUp.activeCount, 1);
  assert.deepEqual(Array.from(keyUp.activeKinds), ["turn-complete"]);
  assert.notEqual(keyUp.timer, null);
});

test("task sound modes are independent and invalid values fail closed", () => {
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: undefined,
    transitionId: "turn-status-absent",
  }).spawned.length, 1);
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: "malformed",
    transitionId: "turn-status-malformed",
  }).spawned.length, 0);
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: undefined,
    taskMode: "completion",
    transitionId: "turn-status-absent-category",
  }).spawned.length, 0);
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: "completed",
    transitionId: "turn-one",
  }).spawned.length, 1);
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: "completed",
    taskMode: "failure",
    transitionId: "turn-two",
  }).spawned.length, 0);
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: "failed",
    taskMode: "failure",
    transitionId: "turn-three",
  }).spawned.length, 1);
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: "interrupted",
    taskMode: "cancellation",
    transitionId: "turn-four",
  }).spawned.length, 1);
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: "cancelled",
    taskMode: "cancellation",
    transitionId: "turn-five",
  }).spawned.length, 1);
  assert.equal(runSoundHelper({
    kind: "turn-complete",
    status: "failed",
    taskMode: "invalid",
    transitionId: "turn-six",
  }).spawned.length, 0);
});

test("task transition dedupe distinguishes simultaneous ids and rejects conflicting reuse", () => {
  const spawned = runTaskSoundSequence({
    events: [
      { now: 1_000, status: "completed", transitionId: "same" },
      { now: 1_001, status: "completed", transitionId: "same" },
      { now: 1_002, status: "failed", transitionId: "same" },
      { now: 1_003, status: "completed", transitionId: "distinct-a" },
      { now: 1_003, status: "completed", transitionId: "distinct-b" },
    ],
  });
  assert.equal(spawned.length, 3);
  assert.doesNotMatch(JSON.stringify(spawned), /same|distinct-a|distinct-b/);
});

test("task transition dedupe has bounded in-memory expiry and capacity", () => {
  const expiry = runTaskSoundSequence({
    events: [
      { now: 1_000, status: "completed", transitionId: "expires" },
      { now: 1_801_001, status: "completed", transitionId: "expires" },
    ],
  });
  assert.equal(expiry.length, 2);

  const events = Array.from({ length: 513 }, (_, index) => ({
    now: 10_000 + index,
    status: "completed",
    transitionId: `bounded-${index}`,
  }));
  events.push({ now: 20_000, status: "completed", transitionId: "bounded-0" });
  assert.equal(runTaskSoundSequence({ events }).length, 514);
});

test("user-input patch defaults to waiting indefinitely and remains configurable", () => {
  const source = officialAutoResolutionFixture();
  assert.equal(autoResolutionContract(source), "current");
  const patched = applyAttentionUserInputAutoResolutionPatch(source);
  assert.notEqual(patched, source);
  assert.equal(autoResolutionContract(patched), "patched");
  assert.match(patched, /CODEX_LINUX_USER_INPUT_AUTO_RESOLVE_MS/);
  assert.match(patched, /codexLinuxAttentionAutoResolveMs===null/);
  assert.match(patched, /empty-user-input`,codexLinuxAttentionAutoResolveMs===void 0/);
  assert.equal(applyAttentionUserInputAutoResolutionPatch(patched), patched);

  assert.equal(normalizeUserInputAutoResolveMs(undefined), null);
  assert.equal(normalizeUserInputAutoResolveMs("never"), null);
  assert.equal(normalizeUserInputAutoResolveMs("off"), null);
  assert.equal(normalizeUserInputAutoResolveMs("current"), undefined);
  assert.equal(normalizeUserInputAutoResolveMs("1000"), 5_000);
  assert.equal(normalizeUserInputAutoResolveMs("300000"), 300_000);
  assert.equal(normalizeUserInputAutoResolveMs("9999999"), 1_800_000);
  assert.equal(normalizeUserInputAutoResolveMs("invalid"), null);
});

test("current Rspack user-input handler preserves configurable timeout behavior", () => {
  const source = 'var V={JXB:e=>e,DDP:e=>e};class X{observeServerRequest(e){if("item/tool/requestUserInput"===e.method){let t=V.JXB(e.params.threadId);return!0===e.params.isBlocking?void this.removePendingRequest(t):void this.trackRequest(t,V.DDP(e.id),"empty-user-input")}}removePendingRequest(e){this.last=["remove",e]}trackRequest(...e){this.last=e}}';
  const patched = applyAttentionUserInputAutoResolutionPatch(source);
  assert.equal(autoResolutionContract(patched), "patched");
  assert.equal(applyAttentionUserInputAutoResolutionPatch(patched), patched);
  const context = { process: { env: {} } };
  vm.runInNewContext(`${patched};globalThis.instance=new X()`, context);
  const request = { method: "item/tool/requestUserInput", id: "r", params: { threadId: "t" } };
  context.instance.observeServerRequest(request);
  assert.deepEqual(Array.from(context.instance.last), ["remove", "t"]);
  context.process.env.CODEX_LINUX_USER_INPUT_AUTO_RESOLVE_MS = "10000";
  context.instance.observeServerRequest(request);
  assert.deepEqual(Array.from(context.instance.last), ["t", "r", "empty-user-input", 10000]);
});

test("extracted-app patch changes exactly one auto-resolution bundle", (t) => {
  const extractedDir = fs.mkdtempSync(path.join(os.tmpdir(), "attention-alerts-extracted-"));
  t.after(() => fs.rmSync(extractedDir, { recursive: true, force: true }));
  const buildDir = path.join(extractedDir, ".vite", "build");
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(path.join(buildDir, "main-fixture.js"), "unrelated");
  const targetPath = path.join(buildDir, "src-fixture.js");
  fs.writeFileSync(targetPath, officialAutoResolutionFixture());

  const first = patchAttentionAutoResolutionAssets(extractedDir);
  assert.deepEqual(first, { matched: 1, changed: 1 });
  assert.equal(autoResolutionContract(fs.readFileSync(targetPath, "utf8")), "patched");
  const second = patchAttentionAutoResolutionAssets(extractedDir);
  assert.deepEqual(second, { matched: 1, changed: 0 });
});

test("extracted-app patch fails closed for missing and duplicate bundles", (t) => {
  const missingDir = fs.mkdtempSync(path.join(os.tmpdir(), "attention-alerts-missing-"));
  const duplicateDir = fs.mkdtempSync(path.join(os.tmpdir(), "attention-alerts-duplicate-"));
  t.after(() => fs.rmSync(missingDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(duplicateDir, { recursive: true, force: true }));

  const missing = captureWarnings(() => patchAttentionAutoResolutionAssets(missingDir));
  assert.equal(missing.value.matched, 0);
  assert.equal(missing.value.changed, 0);
  assert.equal(missing.warnings.length, 1);

  const buildDir = path.join(duplicateDir, ".vite", "build");
  fs.mkdirSync(buildDir, { recursive: true });
  const duplicateSource = officialAutoResolutionFixture();
  const sourceA = path.join(buildDir, "src-a.js");
  const sourceB = path.join(buildDir, "src-b.js");
  fs.writeFileSync(sourceA, duplicateSource);
  fs.writeFileSync(sourceB, duplicateSource);
  const duplicate = captureWarnings(() => patchAttentionAutoResolutionAssets(duplicateDir));
  assert.equal(duplicate.value.matched, 2);
  assert.equal(duplicate.value.changed, 0);
  assert.equal(duplicate.warnings.length, 1);
  assert.equal(fs.readFileSync(sourceA, "utf8"), duplicateSource);
  assert.equal(fs.readFileSync(sourceB, "utf8"), duplicateSource);
});

test("Neon host input timeout forwards the numeric timeout and refuses a drifted request id", () => {
  const source = 'class Host{observeServerRequest(e){if("item/tool/requestUserInput"===e.method)' +
    '{let t=e.params.threadId;return!0===e.params.isBlocking?void this.removePendingRequest(t):void this.trackRequest(t,e.id,"empty-user-input")}}}';
  const patched = applyAttentionUserInputAutoResolutionPatch(source);
  assert.notEqual(patched, source);
  assert.equal(applyAttentionUserInputAutoResolutionPatch(patched), patched);
  const calls = [];
  const env = {};
  const Host = vm.runInNewContext(patched + ";Host", { process: { env } });
  const host = new Host();
  host.removePendingRequest = (...args) => calls.push(["remove", ...args]);
  host.trackRequest = (...args) => calls.push(["track", ...args]);
  const request = { method: "item/tool/requestUserInput", params: { threadId: "fixture" }, id: 1 };
  host.observeServerRequest(request);
  assert.deepEqual(calls.pop(), ["remove", "fixture"]);
  env.CODEX_LINUX_USER_INPUT_AUTO_RESOLVE_MS = "15000";
  host.observeServerRequest(request);
  assert.deepEqual(calls.pop(), ["track", "fixture", 1, "empty-user-input", 15000]);
  const drifted = source.replace("trackRequest(t,e.id", "trackRequest(t,e.other");
  assert.equal(applyAttentionUserInputAutoResolutionPatch(drifted), drifted);
});

test("signed main process and webview take both attention patches once",
  { skip: !process.env.CODEX_SIGNED_EXTRACTED_APP }, (t) => {
    const app = process.env.CODEX_SIGNED_EXTRACTED_APP;
    const build = path.join(app, ".vite", "build");
    const changed = fs.readdirSync(build)
      .filter((name) => /^early-bootstrap(?:-\d+-[0-9a-f]{16})?\.js$/.test(name))
      .filter((name) => {
        const source = fs.readFileSync(path.join(build, name), "utf8");
        const patched = captureWarnings(() => applyAttentionNotificationSoundPatch(source)).value;
        if (patched === source) return false;
        assert.equal(notificationSoundContract(patched), "patched", name);
        assert.equal(applyAttentionNotificationSoundPatch(patched), patched, name);
        assert.doesNotThrow(() => new vm.Script(patched, { filename: name }), name);
        return true;
      });
    assert.equal(changed.length, 1, changed.join(","));

    // Only the notification owners are copied; the producer step ignores the rest.
    const assets = path.join(app, "webview", "assets", "async");
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "attention-signed-"));
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const target = path.join(scratch, "webview", "assets", "async");
    fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(assets).filter((name) => name.endsWith(".js"))) {
      const source = fs.readFileSync(path.join(assets, name), "utf8");
      if (source.includes("[desktop-notifications] service starting") ||
          source.includes("notifications.asyncQuestion") && source.includes("shouldSuppress:")) {
        fs.writeFileSync(path.join(target, name), source);
      }
    }
    const outcome = descriptors.find(({ id }) => id === "task-outcome-status");
    const first = outcome.apply(scratch);
    assert.equal(outcome.status(first).status, "applied", first.reason);
    assert.equal(outcome.status(outcome.apply(scratch)).status, "already-applied");
  });

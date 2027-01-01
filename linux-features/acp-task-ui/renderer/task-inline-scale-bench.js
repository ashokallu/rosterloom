"use strict";

// Provider-free scale benchmark of the production inline activity renderer.
//
//   node renderer/task-inline-scale-bench.js [--renderer path/to/task-inline.js]
//
// It drives the renderer with the DOM stub and fixture host of
// activity-panel.test.js. All chats of a scenario are mounted in one window and
// refresh on the same poll. Every shown session is expanded and working, so one
// list change asks for every card's detail again, and every timing walk runs
// again because the fixture host never completes one. Pass --renderer with a copy of an
// older renderer to compare. CPU and wall times measure a DOM stub, not Chromium layout; compare the counts.

const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const feature = path.resolve(__dirname, "..");
const flag = process.argv.indexOf("--renderer");
const renderer = flag === -1 ? path.join(__dirname, "task-inline.js") : path.resolve(process.argv[flag + 1]);
const work = { renders: 0, signatures: 0 };
globalThis.__acpScaleBenchWork = work;

function loadFixture() {
  const source = fs.readFileSync(path.join(feature, "activity-panel.test.js"), "utf8");
  const end = source.indexOf("const sessionGroups =");
  const original = require(renderer).acpTaskInlineFactory.toString();
  const counted = original
    .replace("function renderPage(state, forceDetails, refreshOpenCards, options) {",
      "$&globalThis.__acpScaleBenchWork.renders++;")
    .replace("function cardRenderSignature(state, item, viewSignature) {",
      "$&globalThis.__acpScaleBenchWork.signatures++;");
  if (end < 0 || counted === original) throw new Error("the fixture or renderer anchors moved");
  globalThis.__acpScaleBenchSource = counted;
  // The fixture runs the factory's source in its own VM context.
  const prefix = source.slice(0, end)
    .replace('const { acpTaskInlineFactory, acpTaskUiFactory } = require("./patch.js");',
      'const { acpTaskUiFactory } = require("./patch.js");\n' +
      'const acpTaskInlineFactory = { toString: () => globalThis.__acpScaleBenchSource };')
    .replace("const factory = vm.runInNewContext(",
      "context.__acpScaleBenchWork = globalThis.__acpScaleBenchWork;\n" +
      "  // The app coalesces redraws per frame.\n" +
      "  context.requestAnimationFrame = (callback) => setTimeout(callback, 16);\n" +
      "  const factory = vm.runInNewContext(");
  if (!prefix.includes("__acpScaleBenchSource") || !prefix.includes("context.requestAnimationFrame"))
    throw new Error("the fixture no longer builds the renderer this way");
  const filename = path.join(feature, "activity-panel-scale-bench-fixture.js");
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(feature);
  loaded._compile(prefix + "\nmodule.exports = { fixture, flush, sessionCards, mountedPanels, childRecord, TURN };", filename);
  return loaded.exports;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const READ_LATENCY_MS = 5;

async function scenario(harness, chatCount, sessions, cycles) {
  const { fixture, flush, sessionCards, mountedPanels, childRecord, TURN } = harness;
  // The fixture's own panel stays empty; each chat is mounted separately.
  const f = fixture({ childCount: 1 });
  await flush();
  const chats = Array.from({ length: chatCount }, (_, index) => "task-bench-" + index);
  const rows = new Map(chats.map((chat) => [chat, Array.from({ length: sessions }, (_, index) => ({
    ...childRecord(index + 1, TURN), parentTaskId: chat, childId: chat + "-" + String(index + 1).padStart(2, "0"),
    totalMessages: 6 }))]));
  const active = { detail: 0, timing: 0 }, peak = { detail: 0, timing: 0, total: 0 }, reads = { detail: 0, timing: 0 };
  let lastDetailAt = 0;
  f.bridge.list = async ({ conversationId }) => ({ storedOnly: false,
    children: (rows.get(conversationId) || []).map((row) => ({ ...row })) });
  f.bridge.read = async (params) => {
    const kind = params.historyView === "timing" ? "timing" : "detail";
    reads[kind]++; active[kind]++;
    peak[kind] = Math.max(peak[kind], active[kind]);
    peak.total = Math.max(peak.total, active.detail + active.timing);
    await sleep(READ_LATENCY_MS);
    active[kind]--;
    if (kind === "detail") lastDetailAt = performance.now();
    const row = (rows.get(params.conversationId) || []).find((item) => item.childId === params.childId);
    if (!row) return { error: "unknown child" };
    const messages = Array.from({ length: row.totalMessages }, (_, index) => ({
      messageId: row.childId + "-m" + index, actor: index % 2 ? "agent" : "codex", text: "message " + index,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() }));
    return { child: { ...row, messages, activity: [], historyTruncated: false, accessMode: "trusted-full-host" } };
  };
  const idle = async () => {
    for (let quiet = 0, waited = 0; quiet < 8 && waited < 600; waited++) {
      await sleep(5);
      quiet = active.detail || active.timing ? 0 : quiet + 1;
    }
  };
  const panels = chats.map((chat) => {
    const mount = f.createElement("div");
    f.body.appendChild(mount);
    return { chat, mount, release: f.factory.mount(mount, chat, [], () => {}) };
  });
  await flush(20);
  const cards = panels.flatMap((panel) => sessionCards(panel.mount));
  for (const card of cards) { card.open = true; card.fire("toggle"); }
  await idle();

  reads.detail = reads.timing = 0;
  peak.detail = peak.timing = peak.total = 0;
  work.renders = 0; work.signatures = 0;
  let messagesMs = 0;
  const started = process.cpuUsage();
  for (let cycle = 1; cycle <= cycles; cycle++) {
    for (const list of rows.values()) for (const row of list) row.totalMessages = 6 + cycle;
    const changed = performance.now();
    // Idle surfaces poll every fourth tick.
    for (let tick = 0; tick < 4; tick++) { f.advanceClock(3000); f.fireTimer(); await flush(3); }
    await idle();
    messagesMs += lastDetailAt - changed;
  }
  const spent = process.cpuUsage(started);
  const result = { shown: cards.length, detail: reads.detail / cycles, timing: reads.timing / cycles,
    peakDetail: peak.detail, peakTiming: peak.timing, peak: peak.total,
    renders: work.renders / cycles, signatures: work.signatures / cycles,
    cpuMs: (spent.user + spent.system) / 1000 / cycles, messagesMs: messagesMs / cycles };

  // A parent redraw while typing hands one panel a new preview callback.
  const typed = panels[0];
  const typing = process.hrtime.bigint();
  for (let redraw = 0; redraw < 50; redraw++) f.factory.mount(typed.mount, typed.chat, [], () => {});
  result.redrawMs = Number(process.hrtime.bigint() - typing) / 1e6 / 50;
  for (const panel of panels) { panel.release(); panel.mount.remove(); }
  for (const dispose of mountedPanels) dispose();
  mountedPanels.clear();
  return result;
}

async function main() {
  const harness = loadFixture();
  const scenarios = [["baseline 1x1", 1, 1], ["1x20", 1, 20], ["1x40", 1, 40], ["4x10", 4, 10]];
  const columns = [["scenario", 13], ["open", 4], ["detail", 6], ["timing", 6], ["peak-detail", 11],
    ["peak-timing", 11], ["peak-all", 8], ["renders", 7], ["signatures", 10], ["cpu-ms", 6],
    ["messages-ms", 11], ["redraw-ms", 9]];
  const line = (values) => console.log(values.map((value, index) =>
    index ? String(value).padStart(columns[index][1]) : String(value).padEnd(columns[index][1])).join(" "));
  line(columns.map(([name]) => name));
  for (const [name, chats, sessions] of scenarios) {
    const r = await scenario(harness, chats, sessions, 3);
    line([name, r.shown, r.detail.toFixed(0), r.timing.toFixed(0), r.peakDetail, r.peakTiming, r.peak,
      r.renders.toFixed(1), r.signatures.toFixed(0), r.cpuMs.toFixed(0), r.messagesMs.toFixed(0),
      r.redrawMs.toFixed(3)]);
  }
  process.exit(0);
}

main().catch((error) => { console.error(error.message); process.exit(1); });

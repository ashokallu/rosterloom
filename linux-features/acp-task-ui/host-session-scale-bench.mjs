#!/usr/bin/env node
// Provider-free scale bench for many simultaneously working ACP sessions.
//
// Every session belongs to the production host service and the production v2
// store and holds one follow-up turn open. While the turns run, the fixture
// adapter reports tool progress and streams reply text through the same
// callbacks a real adapter uses. The bench then polls the panel's list and
// read routes and reports how the routes behave under that write load.
//
// unsavedMs is how long streamed text waits before its journal write is
// confirmed: text a sudden process death at that moment would lose from the
// store. unsavedChars is the most any one session had waiting.
//
// No provider, network, model or credential is involved.
//
// Usage:
//   node linux-features/acp-task-ui/host-session-scale-bench.mjs \
//     [--scenarios 1x1,1x20,1x40,4x10] [--seconds 8] [--json true]
//
// A scenario is <chats>x<working sessions per chat>. Scratch lives on disk
// under $XDG_CACHE_HOME/codex-desktop-dev/tmp because /tmp on the maintainer
// machine is a RAM-backed tmpfs.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const options = { scenarios: "1x1,1x20,1x40,4x10", seconds: 8, json: false };
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index].replace(/^--/, "");
  const value = process.argv[index + 1];
  if (!(key in options)) throw new Error(`unknown option --${key}`);
  options[key] = key === "json" ? value !== "false" : key === "seconds" ? Number(value) : value;
}
const scenarios = String(options.scenarios).split(",").map((entry) => {
  const match = /^([1-9][0-9]?)x([1-9][0-9]?)$/.exec(entry.trim());
  if (!match) throw new Error(`invalid scenario ${entry}`);
  return { name: entry.trim(), chats: Number(match[1]), sessions: Number(match[2]) };
});
if (!Number.isFinite(options.seconds) || options.seconds <= 0 || options.seconds > 60)
  throw new Error("--seconds must be between 0 and 60");

// A tool-heavy turn: a tool update every 200 ms and a text chunk every 100 ms.
const HELD_PROMPT = "bench held turn";
const PROGRESS_MS = 200, CHUNK_MS = 100, LIST_MS = 1000, READ_MS = 250;
const scratchRoot = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
  "codex-desktop-dev", "tmp");
await fs.mkdir(scratchRoot, { recursive: true });

const modelOptions = [{ id: "bench-model", label: "Bench", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "bench-agent", modelId: "bench-model", effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "a".repeat(64) };
const role = { admittedBy: "bench", roleId: "bench-readonly", evidence: "bench fixture" };

function fixtureAdapter(state) {
  return {
    kind: "bench-agent", label: "Bench", admission: role, readOnlyRole: role,
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async (request) => {
      state.callbacks.set(request.childId, request);
      return { sessionId: `session-${request.childId}`, connectionId: `connection-${request.childId}`,
        jobId: `job-${request.childId}`, provider: "bench-agent", model: "bench-model" };
    },
    sendMessage: async (request) => {
      await request.onLocalWrite?.({ method: "session/prompt", completed: true, requestId: 1,
        observedAt: new Date().toISOString() });
      if (!request.text.includes(HELD_PROMPT)) return {
        messages: [{ messageId: `reply-${request.jobId}`, actor: "agent", text: "seeded" }],
        turnComplete: true, sessionClosed: false, nextJobId: `${request.jobId}-next` };
      const turn = { childId: request.childId, jobId: request.jobId, text: "" };
      const finished = new Promise((resolve) => { turn.finish = resolve; });
      state.turns.set(request.childId, turn);
      await finished;
      return { messages: [{ messageId: `reply-${request.jobId}`, actor: "agent", text: turn.text }],
        turnComplete: true, sessionClosed: false, nextJobId: `${request.jobId}-next` };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: null, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
}

const percentile = (values, fraction) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))].toFixed(1));
};
// CPU of this process plus its reaped children, which covers flock.
function cpuSeconds() {
  const fields = readFileSync("/proc/self/stat", "utf8").split(") ")[1].split(" ");
  return fields.slice(11, 15).reduce((total, value) => total + Number(value), 0) / 100;
}

async function run({ name, chats, sessions }) {
  const rootDir = await fs.mkdtemp(path.join(scratchRoot, "acp-scale-"));
  const state = { callbacks: new Map(), turns: new Map() };
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  const timers = new Set();
  const every = (ms, fn) => { const timer = setInterval(fn, ms); timers.add(timer); };
  const failures = [];
  // Host timers are unreferenced, so the bench keeps its own loop alive.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    host.registerAgentAdapter(fixtureAdapter(state));
    const seedOne = async (chat) => {
      const base = { conversationId: `bench-chat-${chat}`, agentKind: "bench-agent", targetMode: "read-only",
        agentConfig, acknowledgedDirectBranch: false };
      const send = async (extra) => {
        const granted = await host.commitOwnerDirectSend({ ...base, ...extra });
        if (!granted.ok) throw new Error(`grant failed: ${granted.error}`);
        const sent = await host.send({ ...base, ...extra,
          ownerDirectToken: granted.json.ownerDirectToken });
        if (!sent.ok) throw new Error(`send failed: ${sent.error}`);
        return sent.json.childId;
      };
      const childId = await send({ message: "bench seed" });
      await send({ childId, message: HELD_PROMPT, completion: "accepted" });
      return { childId, conversationId: base.conversationId };
    };
    const chatOf = Array.from({ length: chats * sessions }, (_, index) => index % chats);
    const children = [];
    for (let from = 0; from < chatOf.length; from += 8)
      children.push(...await Promise.all(chatOf.slice(from, from + 8).map(seedOne)));
    const seqs = async () => {
      const store = createChildTaskStore({ rootDir });
      let total = 0;
      for (const { childId } of children) total += (await store.read({ childId })).child.historyHead.seq;
      return total;
    };
    const before = await seqs();
    const loop = monitorEventLoopDelay({ resolution: 5 });
    const cpuBefore = cpuSeconds(), startedAt = performance.now();
    loop.enable();
    let tick = 0, unsavedChars = 0;
    const lists = [], reads = [], unsavedMs = [];
    every(PROGRESS_MS, () => { tick += 1;
      for (const { childId } of children) state.callbacks.get(childId).onProgress({ kind: "tool-call",
        title: `Bench tool ${tick}`, status: tick % 2 ? "in_progress" : "completed",
        observedAt: new Date().toISOString() });
    });
    every(CHUNK_MS, () => {
      for (const turn of state.turns.values()) {
        const text = `chunk ${tick} ${"x".repeat(120)}\n`;
        turn.text += text;
        turn.unsaved = (turn.unsaved ?? 0) + text.length;
        unsavedChars = Math.max(unsavedChars, turn.unsaved);
        const receivedAt = performance.now();
        Promise.resolve(state.callbacks.get(turn.childId).onOutputChunk(text, turn.jobId))
          .then(() => { turn.unsaved -= text.length; unsavedMs.push(performance.now() - receivedAt); })
          .catch((error) => failures.push(error?.code ?? "OUTPUT_FAILED"));
      }
    });
    let busy = 0;
    const inFlight = new Set();
    const measure = (into, call) => {
      const from = performance.now();
      const work = call().then((result) => {
        into.push(performance.now() - from);
        if (result.ok !== true) busy += 1;
      }, (error) => failures.push(error?.code ?? "ROUTE_FAILED")).finally(() => inFlight.delete(work));
      inFlight.add(work);
    };
    every(LIST_MS, () => { for (let chat = 0; chat < chats; chat += 1)
      measure(lists, () => host.list({ conversationId: `bench-chat-${chat}` })); });
    let cursor = 0;
    every(READ_MS, () => { measure(reads, () => host.read(children[cursor++ % children.length])); });
    await sleep(options.seconds * 1000);
    for (const timer of timers) clearInterval(timer);
    timers.clear();
    await Promise.all(inFlight);
    const elapsed = (performance.now() - startedAt) / 1000;
    loop.disable();
    const cpu = cpuSeconds() - cpuBefore;
    const settleFrom = performance.now();
    const frames = await seqs() - before;
    for (const turn of state.turns.values()) turn.finish();
    // The turn boundary must leave every streamed byte durable.
    const store = createChildTaskStore({ rootDir });
    let complete = 0;
    for (const { childId } of children) {
      const expected = state.turns.get(childId).text;
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const child = (await store.read({ childId })).child;
        if (child.messages.some((message) => message.actor === "agent" && message.text === expected)) {
          complete += 1; break;
        }
        await sleep(25);
      }
    }
    return { scenario: name, working: children.length,
      framesPerSecond: Number((frames / elapsed).toFixed(1)),
      listP50: percentile(lists, 0.5), listP95: percentile(lists, 0.95),
      readP50: percentile(reads, 0.5), readP95: percentile(reads, 0.95),
      unsavedP50: percentile(unsavedMs, 0.5), unsavedP95: percentile(unsavedMs, 0.95),
      unsavedMax: percentile(unsavedMs, 1), unsavedChars,
      reads: reads.length, lists: lists.length, busy,
      loopP99: Number((loop.percentile(99) / 1e6).toFixed(1)), loopMax: Number((loop.max / 1e6).toFixed(1)),
      cpuCores: Number((cpu / elapsed).toFixed(2)), rssMiB: Math.round(process.memoryUsage().rss / 1048576),
      settleMs: Math.round(performance.now() - settleFrom), completeReplies: complete,
      failures: failures.length };
  } finally {
    clearInterval(keepAlive);
    for (const timer of timers) clearInterval(timer);
    for (const turn of state.turns.values()) turn.finish();
    await host.shutdown();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
}

const results = [];
for (const scenario of scenarios) results.push(await run(scenario));
if (options.json) process.stdout.write(`${JSON.stringify({ seconds: options.seconds, results }, null, 1)}\n`);
else console.table(results);

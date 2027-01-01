#!/usr/bin/env node
// Provider-free retention bench for open but idle ACP sessions.
//
// Every session belongs to the production host service and the production v2
// store. It finishes one large streamed turn and stays open. The bench then
// views every session again and again, as an open panel does, and reports how
// much heap the host keeps after a forced collection at each step. It closes
// no session, and at the end it sends every session one more follow-up. With
// --turns, every session also answers that many more large turns, each one
// viewed while it streams and after it ends.
//
// No provider, network, model or credential is involved.
//
// Usage:
//   node linux-features/acp-task-ui/host-idle-retention-bench.mjs \
//     [--sessions 40] [--reply-kib 256] [--views 20] [--turns 0] [--json true]

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";

const options = { sessions: 40, "reply-kib": 256, views: 20, turns: 0, json: false };
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index].replace(/^--/, "");
  if (!(key in options)) throw new Error(`unknown option --${key}`);
  options[key] = key === "json" ? process.argv[index + 1] !== "false" : Number(process.argv[index + 1]);
}
for (const [key, max] of [["sessions", 200], ["reply-kib", 4096], ["views", 200], ["turns", 200]])
  if (!Number.isSafeInteger(options[key]) || options[key] < (key === "turns" ? 0 : 1) || options[key] > max)
    throw new Error(`--${key} must be a whole number up to ${max}`);

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc");
async function heapMiB() {
  for (let round = 0; round < 4; round += 1) { collect(); await sleep(20); }
  return Number((process.memoryUsage().heapUsed / 2 ** 20).toFixed(1));
}

const modelOptions = [{ id: "bench-model", label: "Bench", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "bench-agent", modelId: "bench-model", effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "a".repeat(64) };
const role = { admittedBy: "bench", roleId: "bench-readonly", evidence: "bench fixture" };
const scratchRoot = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
  "codex-desktop-dev", "tmp");
await fs.mkdir(scratchRoot, { recursive: true });
const rootDir = await fs.mkdtemp(path.join(scratchRoot, "acp-idle-"));
const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
const keepAlive = setInterval(() => {}, 1000);
const callbacks = new Map();
const replies = new Map();
const chunkBytes = 8 * 1024;
let onStream = null;
host.registerAgentAdapter({
  kind: "bench-agent", label: "Bench", admission: role, readOnlyRole: role,
  readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
    expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
    runtimeRevision: agentConfig.runtimeRevision, modelOptions,
    modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
  discoverModelOptions: async () => ({ refreshed: false }),
  resolveTarget: async () => ({ target: "/workspace" }),
  createSession: async request => {
    callbacks.set(request.childId, request);
    return { sessionId: `session-${request.childId}`, connectionId: `connection-${request.childId}`,
      jobId: `job-${request.childId}`, provider: "bench-agent", model: "bench-model" };
  },
  sendMessage: async request => {
    await request.onLocalWrite?.({ method: "session/prompt", completed: true, requestId: 1,
      observedAt: new Date().toISOString() });
    const turns = (replies.get(request.childId) ?? 0) + 1;
    replies.set(request.childId, turns);
    const { onProgress, onOutputChunk } = callbacks.get(request.childId);
    let text = "", last = null;
    const wanted = request.text.includes("large") ? options["reply-kib"] * 1024 : 16;
    while (text.length < wanted) {
      const chunk = `${request.childId.slice(-6)} ${text.length} ${"x".repeat(chunkBytes)}`.slice(0, Math.min(chunkBytes, wanted - text.length));
      text += chunk;
      last = onOutputChunk(chunk, request.jobId);
      if (onStream !== null && text.length % (64 * 1024) === 0) { await last; onStream(request.childId); }
      onProgress({ kind: "tool-call", title: `Bench tool ${text.length}`, status: "in_progress",
        toolCallId: `tool-${text.length}`, toolCallEvent: "tool_call", observedAt: new Date().toISOString() });
    }
    await last;
    return { messages: [{ messageId: `reply-${request.jobId}`, actor: "agent", text }],
      turnComplete: true, sessionClosed: false, nextJobId: `${request.jobId}-next` };
  },
  cancel: async () => ({ cancelled: true, reconciled: true, jobId: null, descendants: [] }),
  shutdown: async () => ({ confirmedEmpty: true }),
});
const base = { conversationId: "bench-chat", agentKind: "bench-agent", targetMode: "read-only",
  agentConfig, acknowledgedDirectBranch: false };
async function send(extra) {
  const granted = await host.commitOwnerDirectSend({ ...base, ...extra });
  if (!granted.ok) throw new Error(`grant failed: ${granted.error}`);
  const sent = await host.send({ ...base, ...extra, ownerDirectToken: granted.json.ownerDirectToken });
  if (!sent.ok) throw new Error(`send failed: ${sent.error}`);
  return sent.json.childId;
}
const inBatches = async (items, run) => {
  const done = [];
  for (let from = 0; from < items.length; from += 8) done.push(...await Promise.all(items.slice(from, from + 8).map(run)));
  return done;
};
try {
  const result = { sessions: options.sessions, replyKiB: options["reply-kib"], views: options.views };
  result.emptyMiB = await heapMiB();
  const children = await inBatches(Array.from({ length: options.sessions }), () => send({ message: "bench large turn" }));
  result.settledMiB = await heapMiB();
  const view = async () => {
    const listed = await host.list({ conversationId: base.conversationId, sessionState: "all" });
    if (!listed.ok) throw new Error(listed.error);
    await inBatches(children, async childId => {
      for (const extra of [{}, { includeHistory: true, historyView: "messages" }, { includeHistory: true, historyView: "timing" }]) {
        const read = await host.read({ conversationId: base.conversationId, childId, ...extra });
        if (!read.ok) throw new Error(read.error);
      }
    });
  };
  await view();
  result.firstViewMiB = await heapMiB();
  for (let index = 1; index < options.views; index += 1) await view();
  result.repeatedViewsMiB = await heapMiB();
  const viewsDuringTurns = [];
  onStream = childId => viewsDuringTurns.push(host.read({ conversationId: base.conversationId, childId }));
  for (let turn = 0; turn < options.turns; turn += 1) {
    await inBatches(children, childId => send({ childId, message: "bench large turn", completion: "settled" }));
    await Promise.all(viewsDuringTurns.splice(0));
    await view();
  }
  onStream = null;
  if (options.turns) result.workedTurnsMiB = await heapMiB();
  await sleep(6_000);
  result.idleMiB = await heapMiB();
  result.idlePerSessionKiB = Math.round((result.idleMiB - result.emptyMiB) * 1024 / options.sessions);
  await inBatches(children, childId => send({ childId, message: "bench small follow-up" }));
  result.followUpsAnswered = children.filter(childId => replies.get(childId) === options.turns + 2).length;
  result.afterFollowUpsMiB = await heapMiB();
  if (process.env.BENCH_HEAP_SNAPSHOT) (await import("node:v8")).writeHeapSnapshot(process.env.BENCH_HEAP_SNAPSHOT);
  if (options.json) console.log(JSON.stringify(result)); else console.table([result]);
} finally {
  clearInterval(keepAlive);
  await host.shutdown().catch(() => {});
  await fs.rm(rootDir, { recursive: true, force: true });
}

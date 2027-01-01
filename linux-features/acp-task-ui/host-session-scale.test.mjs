import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createOutputSink, OUTPUT_FLUSH_MAX_MS, OUTPUT_FLUSH_MIN_MS, outputFlushIntervalMs } from "./host-output-sink.mjs";

const modelOptions = [{ id: "scale-model", label: "Scale", effortOptions: [{ id: "high", label: "High" }] }];
const agentConfig = { kind: "scale-agent", modelId: "scale-model", effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "a".repeat(64) };
const role = { admittedBy: "scale", roleId: "scale-readonly", evidence: "scale fixture" };

async function until(predicate, message) {
  const deadline = Date.now() + 10_000;
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail(message);
    await sleep(20);
  }
}

async function fixture(t, hostOptions = {}, wrap = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-session-scale-"));
  const calls = { list: 0, setProgress: [] };
  let store = null;
  const host = createAcpChildTaskHost({ rootDir, ...hostOptions, storeFactory: options => {
    const real = createChildTaskStore(options);
    store = { ...real,
      list: (...args) => { calls.list += 1; return real.list(...args); },
      setProgress: params => { calls.setProgress.push(params.progress ?? params); return (wrap.setProgress ?? real.setProgress)(params, real); } };
    return store;
  } });
  const turns = new Map();
  const callbacks = new Map();
  t.after(async () => {
    for (const turn of turns.values()) turn.finish();
    await host.shutdown().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  host.registerAgentAdapter({
    kind: "scale-agent", label: "Scale", admission: role, readOnlyRole: role,
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: agentConfig.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async request => {
      callbacks.set(request.childId, request);
      return { sessionId: `session-${request.childId}`, connectionId: `connection-${request.childId}`,
        jobId: `job-${request.childId}`, provider: "scale-agent", model: "scale-model" };
    },
    sendMessage: async request => {
      await request.onLocalWrite?.({ method: "session/prompt", completed: true, requestId: 1,
        observedAt: new Date().toISOString() });
      const text = request.text.includes("held turn") ? await new Promise(finish => turns.set(request.childId, { finish, jobId: request.jobId })) : undefined;
      return { messages: [{ messageId: `reply-${request.jobId}`, actor: "agent", text: text ?? "done" }],
        turnComplete: true, sessionClosed: false, nextJobId: `${request.jobId}-next` };
    },
    cancel: async () => ({ cancelled: true, reconciled: true, jobId: null, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const base = { conversationId: "scale-chat", agentKind: "scale-agent", targetMode: "read-only", agentConfig,
    acknowledgedDirectBranch: false };
  const send = async extra => {
    const granted = await host.commitOwnerDirectSend({ ...base, ...extra });
    assert.equal(granted.ok, true, granted.error);
    const sent = await host.send({ ...base, ...extra, ownerDirectToken: granted.json.ownerDirectToken });
    assert.equal(sent.ok, true, sent.error);
    return sent.json.childId;
  };
  const startHeldTurn = async () => {
    const childId = await send({ message: "seed" });
    await send({ childId, message: "held turn", completion: "accepted" });
    await until(() => turns.has(childId), "the held turn did not start");
    return childId;
  };
  return { host, calls, turns, callbacks, send, startHeldTurn, rootDir,
    durable: async childId => (await store.read({ childId })).child,
    read: (childId, extra = {}) => host.read({ conversationId: base.conversationId, childId, ...extra }) };
}

const tool = index => ({ kind: "tool-call", title: `tool ${index}`, status: "in_progress",
  observedAt: new Date().toISOString() });

test("tool progress is written once, shown from memory, and settled at the turn boundary", async t => {
  const f = await fixture(t);
  const childId = await f.startHeldTurn();
  const before = f.calls.setProgress.length;
  const { onProgress } = f.callbacks.get(childId);
  for (let index = 1; index <= 20; index += 1) { onProgress(tool(index)); await sleep(100); }
  const writes = f.calls.setProgress.length - before;
  assert.equal(writes, 1, "every tool update took the shared root lock");
  const shown = await f.read(childId);
  assert.equal(shown.ok, true, shown.error);
  assert.match(JSON.stringify(shown.json.child), /tool 20/, "the panel lagged behind the newest tool");
  assert.notEqual((await f.durable(childId)).progress?.status, "idle", "a running turn must not look idle on disk");
  f.turns.get(childId).finish();
  await until(async () => (await f.durable(childId)).progress?.status === "idle", "the turn did not settle");
  await sleep(700);
  assert.equal((await f.durable(childId)).progress.status, "idle", "a late progress write reopened the turn");
});

test("a refused extension request is written without waiting for the heartbeat", async t => {
  const f = await fixture(t);
  const childId = await f.startHeldTurn();
  const { onProgress } = f.callbacks.get(childId);
  onProgress(tool(1));
  await until(async () => /tool 1/.test(JSON.stringify((await f.durable(childId)).progress)), "no first write");
  onProgress({ ...tool(2), kind: "extension-rejected", title: "refused request" });
  await sleep(1500);
  assert.equal((await f.durable(childId)).progress.kind, "extension-rejected");
});

test("a refused extension request survives an earlier write in flight and the turn boundary", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const written = [];
  const f = await fixture(t, {}, { setProgress: async (params, real) => {
    const result = await real.setProgress(params);
    written.push(params.progress?.title);
    if (params.progress?.title === "tool 1") await gate;
    return result;
  } });
  const childId = await f.startHeldTurn();
  const { onProgress } = f.callbacks.get(childId);
  onProgress(tool(1));
  await until(() => written.includes("tool 1"), "no first write");
  onProgress({ ...tool(2), kind: "extension-rejected", title: "refused request" });
  // Later updates must not take the refusal's place before it is written.
  onProgress(tool(3));
  onProgress({ ...tool(4), kind: "extension-rejected", title: "second refused request" });
  onProgress(tool(5));
  release();
  await sleep(50);
  f.turns.get(childId).finish();
  await until(async () => (await f.durable(childId)).progress?.status === "idle", "the turn did not settle");
  assert.ok(written.includes("refused request"), "settlement dropped the refused request");
  assert.ok(written.includes("second refused request"), "a later update replaced a refused request");
});

test("failing progress writes never lose streamed text, a queued message or the end of a long turn", async t => {
  let failures = 0, failing = false;
  const f = await fixture(t, { progressPersistMs: 500 }, { setProgress: async (params, real) => {
    if (failing && params.progress?.kind === "tool-call") {
      failures += 1;
      throw Object.assign(new Error("injected"), { code: "EIO" });
    }
    return real.setProgress(params);
  } });
  const childId = await f.startHeldTurn();
  const { onProgress, onOutputChunk } = f.callbacks.get(childId);
  const jobId = f.turns.get(childId).jobId;
  failing = true;
  let text = "";
  const acknowledged = [];
  for (let index = 0; index < 600; index += 1) {
    const piece = `line ${index} \u{1f642}\n`;
    text += piece;
    acknowledged.push(Promise.resolve(onOutputChunk(piece, jobId)));
    if (index % 20 === 0) onProgress(tool(index));
    if (index === 300) await f.send({ childId, message: "queued while streaming", completion: "accepted" });
    await sleep(5);
  }
  await Promise.all(acknowledged);
  assert.ok(failures >= 2, "the progress failure was not exercised");
  f.turns.get(childId).finish(text);
  await until(async () => {
    const child = await f.durable(childId);
    return child.progress?.status === "idle" && child.messages.filter(entry => entry.actor === "agent").length === 3;
  }, "the turn or its queued message did not finish");
  const child = await f.durable(childId);
  const at = child.messages.findIndex(entry => entry.text === "queued while streaming");
  assert.ok(at > 0 && child.messages.slice(at).some(entry => entry.actor === "agent"), "the queued message was not answered");
  const stored = (await createChildTaskStore({ rootDir: f.rootDir }).readHistory({ childId, limit: 128 })).entries
    .flatMap(entry => entry.body.kind === "chunk" && entry.body.jobId === jobId ? entry.body.fragments : []).map(fragment => fragment.text).join("");
  assert.equal(stored, text, "the stored stream differs from the received one");
});

test("the progress heartbeat still writes the newest update of a long turn", async t => {
  const f = await fixture(t, { progressPersistMs: 1000 });
  const childId = await f.startHeldTurn();
  const { onProgress } = f.callbacks.get(childId);
  onProgress(tool(1));
  await until(async () => /tool 1/.test(JSON.stringify((await f.durable(childId)).progress)), "no first write");
  onProgress(tool(2)); onProgress(tool(3));
  await until(async () => /tool 3/.test(JSON.stringify((await f.durable(childId)).progress)), "no heartbeat write");
});

test("repeated display reads share one sibling list and resume checks list again", async t => {
  const f = await fixture(t);
  const childId = await f.send({ message: "seed" });
  const count = async run => { const before = f.calls.list; await run(); return f.calls.list - before; };
  await f.read(childId);
  assert.equal(await count(async () => { for (let index = 0; index < 8; index += 1) await f.read(childId); }), 0);
  assert.ok(await count(() => f.read(childId, { resumePreflight: true })) >= 1, "a resume check reused old siblings");
  // A new session in the chat makes the next display read list again.
  await f.send({ message: "another" });
  assert.ok(await count(() => f.read(childId)) >= 1);
});

test("the output flush interval grows with concurrent streams and stays bounded", () => {
  assert.equal(outputFlushIntervalMs(1), OUTPUT_FLUSH_MIN_MS);
  assert.equal(outputFlushIntervalMs(20), 1000);
  assert.equal(outputFlushIntervalMs(500), OUTPUT_FLUSH_MAX_MS);
});

test("a steady stream batches for longer and a paused one is written promptly", async () => {
  const writes = [];
  const sink = createOutputSink({ childId: "child", promptMessageId: "prompt", jobId: "job",
    flushIntervalMs: () => 1500,
    persist: async event => { writes.push(performance.now()); return { durable: true, seq: writes.length,
      hash: "a".repeat(64), evidenceId: `evidence-${writes.length}`, kind: event.kind }; } });
  const startedAt = performance.now();
  let last = null;
  for (let index = 0; index < 10; index += 1) {
    last = sink.push(`part ${index};`, "job");
    last.catch(() => {});
    await sleep(100);
  }
  assert.equal(writes.length, 0, "a steady stream did not batch");
  await last.catch(() => {});
  assert.ok(writes.length >= 1);
  const waited = writes[0] - startedAt;
  assert.ok(waited < 1450, "text that paused waited for the whole stream interval");
});

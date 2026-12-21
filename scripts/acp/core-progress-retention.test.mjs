// Long tool use must not close a healthy session: verbose tool output and
// repeated progress reports are delivered but not retained, while everything
// that is retained stays bounded. Provider-free.
import assert from "node:assert/strict";
import test from "node:test";
import { AcpControlCore, appendSessionUpdate } from "./core.mjs";
import { createInMemoryTransportPair } from "./in-memory-transport.mjs";
import { ManualClock } from "./lab/manual-clock.mjs";
import { ScriptedAgent } from "./lab/scripted-agent.mjs";

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_COUNT = 65_536;
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const chunk = text => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

// Mirrors the Claude host: compacted events and one append per update.
async function fixture() {
  const pair = createInMemoryTransportPair();
  const clock = new ManualClock();
  const buffer = [];
  const delivered = { count: 0, last: null };
  let request;
  const agent = new ScriptedAgent(pair.agent, { handlers: {
    "session/prompt"(frame) { request = frame; },
  } });
  const core = new AcpControlCore({ transport: pair.client, clock, connectionId: "retention",
    coreInstanceId: "retention", promptRequestTimeoutMs: 300_000, promptIdleTimeoutMs: 90_000,
    maxEventsPerJob: 1024, compactDiagnosticEvents: true,
    onSessionUpdate(update, owner) {
      delivered.count += 1;
      delivered.last = update;
      appendSessionUpdate(buffer, { update, jobId: owner.jobId, at: "2026-12-20T00:00:00Z" });
    } });
  await core.initialize();
  const job = await core.createSession({ cwd: "/workspace" });
  const pending = core.prompt(job.jobId, "test");
  await flush();
  return { core, job, pending, buffer, delivered,
    send(update) { agent.sendNotification("session/update", { sessionId: job.sessionId, update }); },
    async finish(result) {
      agent.sendResult(request.id, { stopReason: "end_turn" });
      return result;
    } };
}

const text = buffer => buffer.filter(({ update }) => update.sessionUpdate === "agent_message_chunk")
  .map(({ update }) => update.content.text).join("");
const verboseResult = (toolCallId, output) => ({
  sessionUpdate: "tool_call_update", toolCallId, status: "completed",
  content: [{ type: "content", content: { type: "text", text: output } }],
  rawOutput: output,
  _meta: { claudeCode: { toolName: "Bash", toolResponse: { stdout: output } } },
});

test("verbose tool output past the old byte bound keeps the turn and the session usable", async () => {
  const f = await fixture();
  const output = "o".repeat(64 * 1024);
  const calls = 120;
  for (let i = 0; i < calls; i++) {
    const toolCallId = `tool-${i}`;
    f.send({ sessionUpdate: "tool_call", toolCallId, title: "run", kind: "execute", status: "pending",
      rawInput: { command: `step ${i}` } });
    f.send(verboseResult(toolCallId, output));
    f.send({ sessionUpdate: "usage_update", used: i + 1, size: 200_000,
      ...(i === 0 ? { cost: { amount: 0.5, currency: "USD" } } : {}) });
    f.send(chunk(`${i};`));
  }
  const result = await f.finish(f.pending);
  assert.equal(result.outcome, "SUCCEEDED");

  const observed = f.core.observe(f.job.jobId);
  assert.ok(observed.updateBytes > MAX_BYTES, "fixture must cross the old bound");
  assert.ok(observed.retainedUpdateBytes < 256 * 1024);
  assert.equal(observed.updateCount, calls * 4);
  assert.equal(observed.updateBound, undefined);
  // The observer received the output; only the turn buffer leaves it out.
  assert.equal(f.delivered.count, calls * 4);

  const tools = f.buffer.filter(({ update }) => update.toolCallId !== undefined);
  assert.equal(tools.length, calls);
  assert.equal(tools[7].update.sessionUpdate, "tool_call");
  assert.equal(tools[7].update.status, "completed");
  assert.equal(tools[7].update.kind, "execute");
  assert.deepEqual(tools[7].update.rawInput, { command: "step 7" });
  assert.equal(tools[7].update.content, undefined);
  assert.equal(tools[7].update.rawOutput, undefined);
  assert.deepEqual(tools[7].update._meta, { claudeCode: { toolName: "Bash" } });
  assert.ok(tools[7].omittedOutputBytes > 3 * output.length, "omission must be recorded, not silent");

  // The cost stays the record it was reported in, and the latest report is its own record.
  const usage = f.buffer.filter(({ update }) => update.sessionUpdate === "usage_update");
  assert.equal(usage.length, 2);
  assert.equal(usage[0].update.used, 1);
  assert.deepEqual(usage[0].update.cost, { amount: 0.5, currency: "USD" });
  assert.equal(usage[1].update.used, calls);
  assert.equal(usage[1].update.cost, undefined);
  assert.equal(text(f.buffer), Array.from({ length: calls }, (_, i) => `${i};`).join(""));

  f.buffer.length = 0;
  const next = f.core.continueSession(f.job.jobId);
  assert.equal(next.sessionId, f.job.sessionId);
  const second = f.core.prompt(next.jobId, "again");
  await flush();
  f.send(verboseResult("tool-next", output));
  f.send(chunk("second answer"));
  assert.equal((await f.finish(second)).outcome, "SUCCEEDED");
  assert.equal(text(f.buffer), "second answer");
  assert.equal(f.core.observe(next.jobId).updateCount, 2);
  await f.core.release(next.jobId);
  f.core.shutdown();
});

test("repeated progress past the old count bound shares one retained record", async () => {
  const f = await fixture();
  const repeats = MAX_COUNT + 100;
  f.send({ sessionUpdate: "tool_call", toolCallId: "long", title: "run", status: "pending" });
  for (let i = 0; i < repeats; i++) {
    f.send({ sessionUpdate: "tool_call_update", toolCallId: "long", status: "in_progress" });
  }
  f.send(chunk("done"));
  assert.equal((await f.finish(f.pending)).outcome, "SUCCEEDED");
  const observed = f.core.observe(f.job.jobId);
  assert.equal(observed.updateCount, repeats + 2);
  assert.equal(observed.retainedUpdateCount, 2);
  assert.equal(f.buffer.length, 2);
  assert.equal(f.buffer[0].update.status, "in_progress");
  assert.equal(f.buffer[0].update.title, "run");
  assert.equal(f.buffer[0].update.sessionUpdate, "tool_call");
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("a text run split by a repeated progress slot charges the next text update as its own retained record", async () => {
  const f = await fixture();
  const second = chunk("second");
  f.send({ sessionUpdate: "tool_call", toolCallId: "t", title: "run", status: "pending" });
  f.send(chunk("first"));
  f.send({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "in_progress" });
  await flush();
  const before = f.core.observe(f.job.jobId);
  f.send(second);
  await flush();
  const after = f.core.observe(f.job.jobId);
  // The recorder appends the second text next to the progress event, not to the first run.
  assert.equal(after.retainedUpdateCount, before.retainedUpdateCount + 1);
  assert.equal(after.retainedUpdateBytes - before.retainedUpdateBytes, Buffer.byteLength(JSON.stringify(second)));
  // Adjacent text of the same kind still merges, so an ordinary stream is not charged per chunk.
  f.send(chunk("third"));
  f.send(chunk("fourth"));
  await flush();
  assert.equal(f.core.observe(f.job.jobId).retainedUpdateCount, after.retainedUpdateCount);
  assert.equal((await f.finish(f.pending)).outcome, "SUCCEEDED");
  await f.core.release(f.job.jobId);
  f.core.shutdown();
});

test("alternating text and repeated progress cannot slip past the count bound", async () => {
  const f = await fixture();
  f.send({ sessionUpdate: "tool_call", toolCallId: "t", title: "run", status: "pending" });
  for (let i = 0; i <= MAX_COUNT; i++) {
    f.send(chunk("x"));
    f.send({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "in_progress" });
  }
  assert.equal((await f.pending).reason, "UPDATE_BOUND_EXCEEDED");
  assert.equal(f.core.state, "FAULTED");
  assert.equal(f.core.observe(f.job.jobId).updateBound, "count");
});

test("distinct tool calls still hit the count bound and report it", async () => {
  const f = await fixture();
  for (let i = 0; i <= MAX_COUNT; i++) {
    f.send({ sessionUpdate: "tool_call_update", toolCallId: `call-${i}` });
  }
  assert.equal((await f.pending).reason, "UPDATE_BOUND_EXCEEDED");
  assert.equal(f.core.state, "FAULTED");
  assert.equal(f.core.observe(f.job.jobId).updateBound, "count");
  assert.equal(f.buffer.length, MAX_COUNT);
});

test("retained tool input still hits the byte bound and reports it", async () => {
  const f = await fixture();
  const command = "i".repeat(1024 * 1024);
  for (let i = 0; i < 17; i++) {
    f.send({ sessionUpdate: "tool_call_update", toolCallId: "same", rawInput: { command } });
  }
  assert.equal((await f.pending).reason, "UPDATE_BOUND_EXCEEDED");
  assert.equal(f.core.state, "FAULTED");
  assert.equal(f.core.observe(f.job.jobId).updateBound, "bytes");
});

test("the turn buffer merges only within a turn and names the exceeded bound", () => {
  const buffer = [];
  const tool = fields => ({ sessionUpdate: "tool_call_update", toolCallId: "t", ...fields });
  const original = tool({ rawInput: { server: "s" }, rawOutput: "secret",
    _meta: { is_mcp_tool_call: true, terminal_output: { data: "x" } } });
  appendSessionUpdate(buffer, { jobId: "one", update: chunk("a") });
  appendSessionUpdate(buffer, { jobId: "one", update: original });
  appendSessionUpdate(buffer, { jobId: "one", update: chunk("b") });
  appendSessionUpdate(buffer, { jobId: "one", update: tool({ status: "completed" }) });
  appendSessionUpdate(buffer, { jobId: "one", update: chunk("c") });
  // Updating the earlier tool record does not split the adjacent text stream.
  assert.deepEqual(buffer.map(({ update }) => update.content?.text ?? update.toolCallId), ["a", "t", "bc"]);
  assert.deepEqual(buffer[1].update.rawInput, { server: "s" });
  assert.equal(buffer[1].update.status, "completed");
  assert.equal(buffer[1].update.sessionUpdate, "tool_call_update");
  assert.deepEqual(buffer[1].update._meta, { is_mcp_tool_call: true });
  assert.equal(original.rawOutput, "secret", "the delivered update must not be mutated");
  assert.deepEqual(original._meta.terminal_output, { data: "x" });

  appendSessionUpdate(buffer, { jobId: "two", update: tool({}) });
  assert.equal(buffer.length, 4);

  const large = { jobId: "two", update: tool({ rawInput: "x".repeat(MAX_BYTES) }) };
  assert.throws(() => appendSessionUpdate(buffer, large),
    { code: "UPDATE_BOUND_EXCEEDED", bound: "bytes", message: /byte bound/ });
  assert.equal(buffer[3].update.rawInput, undefined, "a rejected update leaves the record unchanged");

  const full = [];
  for (let i = 0; i < MAX_COUNT; i++) appendSessionUpdate(full, { n: i });
  assert.throws(() => appendSessionUpdate(full, { n: MAX_COUNT }),
    { code: "UPDATE_BOUND_EXCEEDED", bound: "count", message: /count bound/ });
});

// Mirrors how the Claude and Antigravity hosts read a turn buffer: the last usable USD report
// with its own time, and the latest usage report for its token sample.
function consumeUsage(buffer, jobId) {
  const own = buffer.filter(entry => entry.jobId === jobId && entry.update?.sessionUpdate === "usage_update");
  const cost = own.filter(({ update }) => update.cost?.currency === "USD" && typeof update.cost.amount === "number"
    && Number.isFinite(update.cost.amount) && update.cost.amount >= 0).at(-1);
  return { cost, latest: own.at(-1) };
}

test("a later usage report without a cost keeps the last cost at its own observation time and never crosses jobs", () => {
  const buffer = [];
  const usage = (jobId, at, fields) => appendSessionUpdate(buffer, { jobId, at, observedAt: at,
    update: { sessionUpdate: "usage_update", size: 200_000, ...fields } });
  usage("one", "2026-01-01T00:00:01Z", { used: 10, cost: { amount: 0.25, currency: "USD" } });
  usage("one", "2026-01-01T00:00:09Z", { used: 20 });
  usage("one", "2026-01-01T00:00:10Z", { used: 30, cost: { amount: 1, currency: "EUR" } });
  usage("one", "2026-01-01T00:00:11Z", { used: 40 });
  let seen = consumeUsage(buffer, "one");
  assert.equal(seen.cost.at, "2026-01-01T00:00:01Z", "the cost keeps the time it was reported");
  assert.deepEqual(seen.cost.update.cost, { amount: 0.25, currency: "USD" });
  assert.equal(seen.latest.at, "2026-01-01T00:00:11Z");
  assert.equal(seen.latest.update.used, 40, "the token sample is the latest report");
  assert.equal(buffer.filter(({ jobId }) => jobId === "one").length, 2, "at most two usage records per job");

  // An artifact cost observed between the two reports can still be told apart by time.
  const artifactAt = "2026-01-01T00:00:05Z";
  assert.ok(artifactAt > seen.cost.at && artifactAt < seen.latest.at);

  // Another job neither receives this cost nor loses its own.
  usage("two", "2026-01-01T00:00:12Z", { used: 5 });
  seen = consumeUsage(buffer, "two");
  assert.equal(seen.cost, undefined, "no cost carries across jobs");
  assert.equal(seen.latest.update.used, 5);
  assert.equal(consumeUsage(buffer, "one").cost.at, "2026-01-01T00:00:01Z");

  // A newer usable cost replaces the earlier one and takes its own time.
  usage("one", "2026-01-01T00:00:20Z", { used: 50, cost: { amount: 0.75, currency: "USD" } });
  seen = consumeUsage(buffer, "one");
  assert.equal(seen.cost.at, "2026-01-01T00:00:20Z");
  assert.deepEqual(seen.cost.update.cost, { amount: 0.75, currency: "USD" });
  usage("one", "2026-01-01T00:00:21Z", { used: 60 });
  assert.equal(consumeUsage(buffer, "one").cost.at, "2026-01-01T00:00:20Z");
  assert.equal(consumeUsage(buffer, "one").latest.update.used, 60);
  assert.equal(buffer.filter(({ jobId }) => jobId === "one").length, 2, "superseded costs do not accumulate");
});

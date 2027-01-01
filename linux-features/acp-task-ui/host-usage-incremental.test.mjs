import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createUsageCaptureLimiter, readAgentUsageArtifact, readRecordsFromCursor, releaseUsageCursor,
  runBoundedUsageCapture } from "./host-usage-tokens.mjs";

const at = index => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
const claudeRow = (index, body = "text") => [
  { type: "api-request", id: `request-${index}`, timestamp: at(index * 10) },
  { type: "assistant", requestRef: `request-${index}`, timestamp: at(index * 10 + 2),
    message: { id: `message-${index}`, role: "assistant", content: [{ type: "text", text: body }],
      usage: { input_tokens: 10 + index, output_tokens: 20 + index, cache_read_input_tokens: 5,
        cache_creation_input_tokens: 1 } } },
].map(row => JSON.stringify(row) + "\n").join("");
const qwenRow = index => [
  { type: "system", subtype: "ui_telemetry", systemPayload: { uiEvent: { "event.name": "qwen-code.api_response",
    response_id: `response-${index}`, status_code: 200, input_token_count: 100 + index, output_token_count: 20,
    thoughts_token_count: 5, total_token_count: 120 + index, duration_ms: 2000 } } },
  { type: "assistant", timestamp: at(index), contextWindowSize: 1000, usageMetadata: { promptTokenCount: 100 + index,
    cachedContentTokenCount: 80, candidatesTokenCount: 20, thoughtsTokenCount: 5, totalTokenCount: 120 + index } },
].map(row => JSON.stringify(row) + "\n").join("");
const piRow = index => JSON.stringify({ type: "message", timestamp: at(index), message: { role: "assistant",
  content: [{ type: "text", text: "y".repeat(3000) }], duration: 500,
  usage: { input: 7 + index, output: 9, cacheRead: 1, cacheWrite: 0, totalTokens: 17 + index } } }) + "\n";

async function fixture(t, agentKind) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acp-usage-cursor-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const artifactPath = path.join(root, "session.jsonl");
  const cursor = {};
  const read = extra => readAgentUsageArtifact({ agentKind, artifactPath, root, offload: true, ...extra });
  return { root, artifactPath, cursor, full: () => read(), live: (signal) => read({ cursor, signal }) };
}

for (const [agentKind, row] of [["claude", claudeRow], ["qwen", qwenRow], ["pi", piRow]])
  test(`appended ${agentKind} usage equals a complete read after every append`, async t => {
    const f = await fixture(t, agentKind);
    await fs.writeFile(f.artifactPath, row(1));
    for (let index = 2; index < 7; index += 1) {
      const live = await f.live();
      assert.ok(live, "the fixture must carry usage");
      assert.deepEqual(live, await f.full());
      await fs.appendFile(f.artifactPath, row(index));
    }
    assert.deepEqual(await f.live(), await f.full());
  });

test("a partly written last line is read again once it is complete", async t => {
  const f = await fixture(t, "claude");
  const next = claudeRow(2);
  await fs.writeFile(f.artifactPath, claudeRow(1) + next.slice(0, -40));
  const before = await f.live();
  assert.deepEqual(before, await f.full());
  await fs.appendFile(f.artifactPath, next.slice(-40));
  const after = await f.live();
  assert.deepEqual(after, await f.full());
  assert.notDeepEqual(after, before);
});

test("rotation, truncation and a rewrite restart the incremental read", async t => {
  const f = await fixture(t, "claude");
  await fs.writeFile(f.artifactPath, claudeRow(1) + claudeRow(2) + claudeRow(3));
  await f.live();
  // Truncated to a shorter transcript.
  await fs.writeFile(f.artifactPath, claudeRow(4));
  assert.deepEqual(await f.live(), await f.full());
  // Replaced by a longer file under the same name.
  await fs.writeFile(f.artifactPath + ".next", claudeRow(5) + claudeRow(6) + claudeRow(7));
  await fs.rename(f.artifactPath + ".next", f.artifactPath);
  assert.deepEqual(await f.live(), await f.full());
  // Rewritten in place and longer, so neither size nor inode shows it.
  await fs.writeFile(f.artifactPath, claudeRow(8) + claudeRow(9) + claudeRow(10) + claudeRow(11));
  assert.deepEqual(await f.live(), await f.full());
});

test("a rewritten record in the middle of the file is noticed, with or without a later append", async t => {
  const f = await fixture(t, "claude");
  const rows = Array.from({ length: 60 }, (_, index) => claudeRow(index + 1, "z".repeat(200)));
  await fs.writeFile(f.artifactPath, rows.join(""));
  const before = await f.live();
  const row = rows[30], changed = row.replace('"output_tokens":51', '"output_tokens":99');
  assert.ok(changed !== row && changed.length === row.length, "the rewrite keeps the size");
  const offset = Buffer.byteLength(rows.slice(0, 30).join(""));
  const rewrite = async text => {
    const handle = await fs.open(f.artifactPath, "r+");
    try { await handle.write(Buffer.from(text), 0, Buffer.byteLength(text), offset); } finally { await handle.close(); }
  };
  // Same size, same inode, and both ends of the file unchanged.
  await rewrite(changed);
  const rewritten = await f.live();
  assert.deepEqual(rewritten, await f.full());
  assert.equal(rewritten.outputTokens - before.outputTokens, 48);
  await rewrite(row);
  await fs.appendFile(f.artifactPath, claudeRow(61));
  assert.deepEqual(await f.live(), await f.full());
  // An old file whose result was kept is checked again once it changes.
  await sleep(2_200);
  const kept = await f.live();
  assert.deepEqual(await f.live(), kept);
  await rewrite(changed);
  assert.deepEqual(await f.live(), await f.full());
});

test("the cursor keeps no message text and parses only added lines", async t => {
  const f = await fixture(t, "claude");
  const body = "private body ".repeat(20_000), cursor = {};
  const rows = Array.from({ length: 12 }, (_, index) => claudeRow(index + 1, body));
  await fs.writeFile(f.artifactPath, rows.join(""));
  const records = await readRecordsFromCursor(f.root, f.artifactPath, cursor);
  assert.equal(cursor.offset, (await fs.stat(f.artifactPath)).size);
  const retained = JSON.stringify(records);
  assert.equal(retained.includes("private body"), false);
  assert.ok(retained.length < 10_000);
  const first = records[0];
  await fs.appendFile(f.artifactPath, claudeRow(13));
  const next = await readRecordsFromCursor(f.root, f.artifactPath, cursor);
  assert.equal(next.length, 26);
  assert.equal(next[0], first, "earlier lines were parsed again");
});

test("an aborted read settles, and a later or a released cursor reads everything", async t => {
  const f = await fixture(t, "claude");
  const body = "private body ".repeat(20_000);
  await fs.writeFile(f.artifactPath, Array.from({ length: 40 }, (_, index) => claudeRow(index + 1, body)).join(""));
  const controller = new AbortController();
  const aborted = f.live(controller.signal);
  setTimeout(() => controller.abort(), 5);
  await aborted;
  assert.deepEqual(await f.live(), await f.full());
  releaseUsageCursor(f.cursor);
  assert.deepEqual(await f.live(), await f.full());
});

test("a very long record does not hold the host while it is sampled", async t => {
  const f = await fixture(t, "claude");
  await f.live();
  const long = claudeRow(1, "\\n\"".repeat(6 * 1024 * 1024));
  // No newline at the end: every sample has to read and parse the record again.
  await fs.writeFile(f.artifactPath, long.trimEnd());
  const parseFrom = performance.now();
  for (const line of long.split("\n")) if (line) JSON.parse(line);
  const parseMs = performance.now() - parseFrom;
  const loop = monitorEventLoopDelay({ resolution: 2 });
  loop.enable();
  await sleep(20);
  loop.reset();
  const sampled = await f.live();
  loop.disable();
  assert.ok(sampled, "the record carries usage");
  const heldMs = loop.max / 1e6;
  t.diagnostic(`host held for ${heldMs.toFixed(1)} ms, parsing takes ${parseMs.toFixed(1)} ms`);
  assert.ok(heldMs < parseMs / 2, "the host thread parsed the record");
});

test("every one of forty live captures gets its turn", async () => {
  const limiter = createUsageCaptureLimiter({ concurrency: 1, maxQueued: 256 });
  const turns = Array.from({ length: 40 }, () => 0);
  let active = 0, peak = 0, spread = 0;
  await Promise.all(turns.map(async (_, index) => {
    for (let round = 0; round < 3; round += 1) await runBoundedUsageCapture(limiter, async () => {
      active += 1; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active -= 1; turns[index] += 1;
      spread = Math.max(spread, Math.max(...turns) - Math.min(...turns));
    }, { workDeadlineMs: 1_500, queueDeadlineMs: 60_000 });
  }));
  assert.equal(peak, 1);
  assert.equal(spread, 1, "one session ran ahead of a waiting one");
  assert.deepEqual([...new Set(turns)], [3]);
});

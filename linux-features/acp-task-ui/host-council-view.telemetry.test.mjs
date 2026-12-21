// The stored telemetry the Council activity view needs.
//
// A stored session must be able to say what it really reported: a count the
// provider did not report stays missing, a reported zero stays zero, and
// nothing is summed across sessions. The file is a proposed focused test for
// `host-council-view.mjs`; it runs against the proposed copy beside it.
import assert from "node:assert/strict";
import test from "node:test";

import { buildStoredCouncilFacts } from "./host-council-view.mjs";

const child = extra => ({
  childId: "ct_fixture",
  status: "running",
  modelId: "minimax/MiniMax-M3.1-Flash",
  council: { version: 1, assignments: [{ role: "workhorse", current: true }] },
  ...extra,
});

const recorded = children => buildStoredCouncilFacts({ children })
  .assignments.roles.filter(entry => entry.recorded === true);

test("a stored session keeps the status the host stored", () => {
  const facts = buildStoredCouncilFacts({ children: [
    child({ status: "running" }),
    child({ status: "waiting", childId: "ct_waiting" }),
  ] });
  const rows = facts.assignments.roles;
  assert.equal(rows[0].status, "running");
  assert.equal(rows[1].status, "waiting");
  // The settled reason keeps the meaning it always had.
  assert.equal(rows[0].reason, "recorded");
});

test("complete telemetry is projected with the basis of the average", () => {
  const [row] = recorded([child({
    usageTokens: { inputTokens: 18432, outputTokens: 6144, cacheReadTokens: 131072, source: "acp-usage-update" },
    usageSpeed: { meanTokensPerSecond: 62, requestCount: 9, source: "agent-artifact" },
  })]);
  assert.equal(row.telemetry.presence, "none");
  assert.equal(row.telemetry.inputTokens, 18432);
  assert.equal(row.telemetry.outputTokens, 6144);
  assert.equal(row.telemetry.cacheReadTokens, 131072);
  assert.equal(row.telemetry.meanTokensPerSecond, 62);
  assert.equal(row.telemetry.requestCount, 9);
});

test("a missing value, a reported zero and an absent usage stay different", () => {
  const [partial] = recorded([child({
    usageTokens: { inputTokens: 20480, outputTokens: null, cacheReadTokens: 0 },
  })]);
  assert.equal(partial.telemetry.presence, "none");
  assert.equal(partial.telemetry.inputTokens, 20480);
  assert.equal(partial.telemetry.outputTokens, null);
  assert.equal(partial.telemetry.cacheReadTokens, 0);

  const [none] = recorded([child({})]);
  assert.equal(none.telemetry.presence, "unavailable");
  assert.equal(none.telemetry.inputTokens, null);
  assert.equal(none.telemetry.outputTokens, null);
  assert.equal(none.telemetry.cacheWriteTokens, null);
  assert.equal(none.telemetry.meanTokensPerSecond, null);
  assert.equal(none.telemetry.requestCount, null);
});

test("no total is projected, so nothing can be counted twice", () => {
  const rows = recorded([
    child({ usageTokens: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 } }),
    child({ childId: "ct_second", usageTokens: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 0 } }),
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].telemetry.inputTokens, 100);
  assert.equal(rows[1].telemetry.inputTokens, 200);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(),
      ["live", "model", "ownerType", "reason", "recorded", "role", "selfReviewFlag", "status", "telemetry"]);
  }
});

test("the projection carries no prompt text", () => {
  const [row] = recorded([child({
    lastMessage: "a private prompt",
    hostMessages: ["a private prompt"],
  })]);
  assert.equal(JSON.stringify(row).includes("private prompt"), false);
});

test("a newer live measurement replaces only its own field and keeps settled ones", () => {
  const [row] = recorded([child({
    usageTokens: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, observedAt: "2026-12-20T15:00:00Z" },
    usageSpeed: { meanTokensPerSecond: 62.8, requestCount: 4, observedAt: "2026-12-20T15:00:00Z" },
    usageLive: {
      tokens: { inputTokens: 150, outputTokens: 30, cacheReadTokens: 0, observedAt: "2026-12-20T15:05:00Z" },
      speed: { meanTokensPerSecond: 60, requestCount: 3, observedAt: "2026-12-20T14:59:00Z" },
      observedAt: "2026-12-20T15:05:00Z",
    },
  })]);
  assert.equal(row.telemetry.tokensLive, true);
  assert.equal(row.telemetry.speedLive, false);
  assert.equal(row.telemetry.inputTokens, 150);
  assert.equal(row.telemetry.outputTokens, 30);
  assert.equal(row.telemetry.cacheReadTokens, 0);
  assert.equal(row.telemetry.meanTokensPerSecond, 62.8);
  assert.equal(row.telemetry.requestCount, 4);
});

test("live speed uses its own recency and a tie or stale live value stays settled", () => {
  const [liveRate] = recorded([child({
    usageTokens: { inputTokens: 80, outputTokens: 8, cacheReadTokens: 0, observedAt: "2026-12-20T15:00:00Z" },
    usageSpeed: { meanTokensPerSecond: 40, requestCount: 1, observedAt: "2026-12-20T15:00:00Z" },
    usageLive: {
      speed: { meanTokensPerSecond: 68.7, requestCount: 2, observedAt: "2026-12-20T15:01:00Z" },
      observedAt: "2026-12-20T15:01:00Z",
    },
  })]);
  assert.equal(liveRate.telemetry.tokensLive, false);
  assert.equal(liveRate.telemetry.speedLive, true);
  assert.equal(liveRate.telemetry.inputTokens, 80);
  assert.equal(liveRate.telemetry.meanTokensPerSecond, 68.7);
  assert.equal(liveRate.telemetry.requestCount, 2);

  const [settled] = recorded([child({
    usageTokens: { inputTokens: 80, outputTokens: 8, cacheReadTokens: 0, observedAt: "2026-12-20T15:00:00Z" },
    usageSpeed: { meanTokensPerSecond: 40, requestCount: 1, observedAt: "2026-12-20T15:00:00Z" },
    usageLive: {
      tokens: { inputTokens: 999, outputTokens: 999, cacheReadTokens: 999, observedAt: "2026-12-20T15:00:00Z" },
      speed: { meanTokensPerSecond: 99, requestCount: 9, observedAt: "2026-12-20T14:59:00Z" },
      observedAt: "2026-12-20T15:10:00Z",
    },
  })]);
  assert.equal(settled.telemetry.tokensLive, false);
  assert.equal(settled.telemetry.speedLive, false);
  assert.equal(settled.telemetry.inputTokens, 80);
  assert.equal(settled.telemetry.meanTokensPerSecond, 40);
});

test("a partial live token sample keeps missing and zero distinct", () => {
  const [row] = recorded([child({
    usageTokens: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1, observedAt: "2026-12-20T15:00:00Z" },
    usageLive: {
      tokens: { inputTokens: null, outputTokens: 0, cacheReadTokens: 7, observedAt: "2026-12-20T15:01:00Z" },
      observedAt: "2026-12-20T15:01:00Z",
    },
  })]);
  assert.equal(row.telemetry.tokensLive, true);
  assert.equal(row.telemetry.speedLive, false);
  assert.equal(row.telemetry.inputTokens, null);
  assert.equal(row.telemetry.outputTokens, 0);
  assert.equal(row.telemetry.cacheReadTokens, 7);
  assert.equal(row.telemetry.meanTokensPerSecond, null);
});

test("same-model children keep their own live sample and no identity crosses the view", () => {
  const rows = recorded([
    child({
      childId: "ct_first_fixture",
      modelId: "minimax/MiniMax-M3.1-Flash",
      usageTokens: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, observedAt: "2026-12-20T15:00:00Z" },
    }),
    child({
      childId: "ct_second_fixture",
      modelId: "minimax/MiniMax-M3.1-Flash",
      usageTokens: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 0, observedAt: "2026-12-20T15:00:00Z" },
      usageLive: {
        tokens: { inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, observedAt: "2026-12-20T15:02:00Z" },
        observedAt: "2026-12-20T15:02:00Z",
      },
    }),
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].telemetry.inputTokens, 10);
  assert.equal(rows[0].telemetry.tokensLive, false);
  assert.equal(rows[1].telemetry.inputTokens, 30);
  assert.equal(rows[1].telemetry.tokensLive, true);
  assert.equal(JSON.stringify(rows).includes("ct_first_fixture"), false);
  assert.equal(JSON.stringify(rows).includes("ct_second_fixture"), false);
  assert.equal(JSON.stringify(rows).includes("/home/"), false);
});

test("only a host-observed open activity proves a row live", () => {
  const [active, stale, unknown, closed] = recorded([
    child({ status: "running", activityState: "working", activityObservedAt: "2026-12-20T15:05:00Z" }),
    child({ childId: "ct_stale_fixture", status: "running" }),
    child({ childId: "ct_unknown_fixture", status: "running", activityState: "unknown",
      activityObservedAt: "2026-12-20T15:05:00Z" }),
    child({ childId: "ct_closed_fixture", status: "completed", activityState: "closed",
      activityObservedAt: "2026-12-20T15:05:00Z" }),
  ]);
  assert.equal(active.live, true);
  assert.equal(stale.live, false);
  assert.equal(unknown.live, false);
  assert.equal(closed.live, false);
});

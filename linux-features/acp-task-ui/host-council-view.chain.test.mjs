// The full production chain for the stored activity rows.
//
// Stored children -> buildStoredCouncilFacts -> the filtered dimensions ->
// the final view the renderer receives. The new fields must survive that
// chain, only allowlisted statuses may cross it, and no child metadata may.
import assert from "node:assert/strict";
import test from "node:test";

import {
  buildStoredCouncilFacts, councilSessionKey, createStoredCouncilActivityView, createStoredCouncilFactsAdapter,
} from "./host-council-view.mjs";

const child = extra => ({
  childId: "ct_fixture", status: "running", modelId: "minimax/MiniMax-M3.1-Flash",
  council: { version: 1, assignments: [{ role: "workhorse", turnId: "turn-1", current: true }] },
  ...extra,
});

const view = async children => {
  const reader = createStoredCouncilActivityView({
    readStoredFacts: async () => buildStoredCouncilFacts({ children }),
    workspaceTrust: { readTrust: async () => ({ trustState: "trusted", authorizedTrustEpochs: ["epoch-1"] }) },
    now: () => 1760000000000,
  });
  const result = await reader.readStoredView({
    conversationId: "fixture-task",
    viewerContext: { principalDigest: "preview000000001", authorizedProjects: [] },
  });
  assert.equal(result.ok, true);
  return result.json;
};

test("the final view keeps the allowlisted status and the validated telemetry", async () => {
  const final = await view([child({
    usageTokens: { inputTokens: 18432, outputTokens: 6144, cacheReadTokens: 131072 },
    usageSpeed: { meanTokensPerSecond: 62.5, requestCount: 9 },
  })]);
  const row = final.assignments.roles[0];
  assert.equal(row.status, "running");
  assert.equal(row.telemetry.presence, "none");
  assert.equal(row.telemetry.inputTokens, 18432);
  assert.equal(row.telemetry.outputTokens, 6144);
  assert.equal(row.telemetry.cacheReadTokens, 131072);
  // The rate keeps its fraction.
  assert.equal(row.telemetry.meanTokensPerSecond, 62.5);
  assert.equal(row.telemetry.requestCount, 9);
});

test("newer live usage and liveness reach the final view without timestamps or identity", async () => {
  const final = await view([child({
    childId: "ct_live_fixture",
    activityState: "working",
    activityObservedAt: "2026-12-20T15:05:00Z",
    usageTokens: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, observedAt: "2026-12-20T15:00:00Z" },
    usageSpeed: { meanTokensPerSecond: 50, requestCount: 1, observedAt: "2026-12-20T15:00:00Z" },
    usageLive: {
      tokens: { inputTokens: 120, outputTokens: 24, cacheReadTokens: 0, observedAt: "2026-12-20T15:05:00Z" },
      speed: { meanTokensPerSecond: 68.7, requestCount: 2, observedAt: "2026-12-20T15:05:00Z" },
      observedAt: "2026-12-20T15:05:00Z",
    },
  })]);
  const row = final.assignments.roles[0];
  assert.equal(row.live, true);
  assert.equal(row.telemetry.tokensLive, true);
  assert.equal(row.telemetry.speedLive, true);
  assert.equal(row.telemetry.inputTokens, 120);
  assert.equal(row.telemetry.meanTokensPerSecond, 68.7);
  assert.equal(JSON.stringify(row).includes("ct_live_fixture"), false);
  assert.equal(JSON.stringify(row).includes("observedAt"), false);
});

test("an open session and a closed one stay distinct", async () => {
  const final = await view([
    child({ childId: "ct_a", status: "running" }),
    child({ childId: "ct_b", status: "waiting" }),
    child({ childId: "ct_c", status: "completed" }),
    child({ childId: "ct_d", status: "failed" }),
  ]);
  const statuses = final.assignments.roles.map((row) => row.status);
  assert.deepEqual(statuses, ["running", "waiting", "completed", "failed"]);
});

test("a status outside the allowlist is absent, never passed through", async () => {
  const final = await view([child({ status: "/etc/passwd" })]);
  assert.equal(final.assignments.roles[0].status, null);
});

test("a missing value, a reported zero and an absent usage stay different", async () => {
  const partial = await view([child({ usageTokens: { inputTokens: 20480, outputTokens: null, cacheReadTokens: 0 },
    usageSpeed: { meanTokensPerSecond: null, requestCount: 3 } })]);
  const partialRow = partial.assignments.roles[0].telemetry;
  assert.equal(partialRow.presence, "none");
  assert.equal(partialRow.inputTokens, 20480);
  assert.equal(partialRow.outputTokens, null);
  assert.equal(partialRow.cacheReadTokens, 0);
  assert.equal(partialRow.meanTokensPerSecond, null);
  const none = await view([child({})]);
  assert.equal(none.assignments.roles[0].telemetry.presence, "unavailable");
  assert.equal(none.assignments.roles[0].telemetry.inputTokens, null);
});

test("no child metadata or source crosses the boundary", async () => {
  const final = await view([child({
    usageTokens: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, source: "agent-artifact", observedAt: "2026-10-10T11:56:00Z" },
    usageSpeed: { meanTokensPerSecond: 3.25, requestCount: 1, source: "agent-artifact", method: "claude-request-ref-v1" },
    lastMessage: "a private prompt", hostMessages: ["a private prompt"],
  })]);
  const row = final.assignments.roles[0];
  assert.deepEqual(Object.keys(row.telemetry).sort(),
    ["cacheReadTokens", "cacheWriteTokens", "inputTokens", "meanTokensPerSecond", "outputTokens", "presence", "requestCount", "speedLive", "tokensLive"]);
  assert.equal(JSON.stringify(row).includes("private prompt"), false);
  assert.equal(JSON.stringify(row).includes("agent-artifact"), false);
  assert.equal(JSON.stringify(row).includes("claude-request-ref-v1"), false);
});

test("the measured records are the only numbers, so nothing is counted twice", async () => {
  const final = await view([
    child({ childId: "ct_a", usageTokens: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0 } }),
    child({ childId: "ct_b", usageTokens: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 0 } }),
  ]);
  const rows = final.assignments.roles;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].telemetry.inputTokens, 100);
  assert.equal(rows[1].telemetry.inputTokens, 200);
  assert.equal(JSON.stringify(final).includes("\"total\""), false);
});

test("the cache write count follows the selected token sample to the final view", async () => {
  const at = minute => `2026-12-20T15:0${minute}:00Z`;
  const tokens = (cacheWriteTokens, minute) => ({
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens, observedAt: at(minute),
  });
  const write = async (settled, live) => (await view([child({
    usageTokens: settled, ...(live ? { usageLive: { tokens: live } } : {}),
  })])).assignments.roles[0].telemetry.cacheWriteTokens;

  assert.equal(await write(tokens(40, 0)), 40);
  assert.equal(await write(tokens(0, 0)), 0);
  assert.equal(await write(tokens(undefined, 0)), null);
  assert.equal(await write(tokens(40, 0), tokens(60, 5)), 60);
  // A newer sample without the count must not borrow the settled one.
  assert.equal(await write(tokens(40, 0), tokens(null, 5)), null);
  // A stale or tied live sample leaves the settled count in place.
  assert.equal(await write(tokens(40, 5), tokens(60, 0)), 40);
  assert.equal(await write(tokens(40, 5), tokens(60, 5)), 40);
  for (const invalid of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "40", Number.NaN]) {
    assert.equal(await write(tokens(invalid, 0)), null);
  }
});

test("a cache write count alone does not make a sample reported", async () => {
  const final = await view([child({ usageTokens: { cacheWriteTokens: 40 } })]);
  const { telemetry } = final.assignments.roles[0];
  assert.equal(telemetry.presence, "unavailable");
  assert.equal(telemetry.cacheWriteTokens, null);
});

test("the evidence policy decides whether the cache write count crosses", async () => {
  const seen = [];
  const reader = createStoredCouncilActivityView({
    readStoredFacts: async () => buildStoredCouncilFacts({ children: [child({
      usageTokens: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300, cacheWriteTokens: 40 },
    })] }),
    workspaceTrust: { readTrust: async () => ({ trustState: "trusted", authorizedTrustEpochs: ["epoch-1"] }) },
    evidencePolicy: { filter: (_viewer, field, value) => {
      seen.push(field);
      return field === "assignments.telemetry.cacheWriteTokens" ? "[redacted]" : value;
    } },
    now: () => 1760000000000,
  });
  const result = await reader.readStoredView({
    conversationId: "fixture-task",
    viewerContext: { principalDigest: "preview000000001", authorizedProjects: [] },
  });
  assert.equal(result.ok, true);
  const { telemetry } = result.json.assignments.roles[0];
  assert.equal(seen.includes("assignments.telemetry.cacheWriteTokens"), true);
  assert.equal(telemetry.cacheWriteTokens, null);
  assert.equal(telemetry.cacheReadTokens, 300);
});

// Shaped like the host list rows the Sessions cards read.
const listRow = (childId, extra = {}) => child({
  childId, status: "running", modelId: "sonnet", turnStatus: null, needsAttention: false,
  progress: { status: "working", observedAt: new Date().toISOString() },
  activityState: "working", activityObservedAt: new Date().toISOString(), ...extra,
});
const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
const idle = (at = new Date().toISOString()) => ({
  activityState: "idle", activityObservedAt: at, progress: { status: "idle", observedAt: at },
});

test("an idle open session is waiting for follow-up until its next turn runs", async () => {
  const stored = async extra => {
    const result = await view([listRow("ct_private_turns", extra)]);
    return { row: result.assignments.roles[0], progress: result.progress, result };
  };
  for (const at of [new Date().toISOString(), ago(42)]) {
    const { row, progress } = await stored(idle(at));
    assert.equal(row.displayState, "waiting-follow-up");
    assert.equal(row.status, "running", "the stored status is preserved");
    assert.equal(progress.active, 0);
  }
  // Only the progress record says idle, as after a restart of the observer.
  const bare = await stored({ activityState: undefined, activityObservedAt: undefined,
    progress: { status: "idle" } });
  assert.equal(bare.row.displayState, "waiting-follow-up");

  const working = await stored({});
  assert.equal(working.row.displayState, undefined);
  assert.equal(working.row.live, true);
  assert.equal(working.progress.active, 1);
  assert.equal(JSON.stringify(working.result).includes("ct_private_turns"), false);
});

test("stale, saved, recovering and failed sessions stay distinct from running ones", async () => {
  const children = [
    listRow("ct_stale", { activityObservedAt: ago(10) }),
    listRow("ct_saved", { ...idle(), recoveryPending: true }),
    listRow("ct_fallback", { savedFallback: true }),
    listRow("ct_recovering", { automaticResume: { status: "attempting" } }),
    listRow("ct_failed_open", { ...idle(), phase: "failed", phaseScope: "prompt",
      phaseTerminalCause: "prompt-failure" }),
    listRow("ct_failed_closed", { status: "cancelled", turnStatus: "failed", ...idle() }),
    listRow("ct_cancelled", { status: "cancelled", ...idle() }),
    listRow("ct_succeeded", { status: "succeeded", ...idle() }),
    listRow("ct_cancelling", { activityState: "cancelling" }),
    listRow("ct_working"),
  ];
  const result = await view(children);
  assert.deepEqual(result.assignments.roles.map(row => row.displayState ?? null),
    ["stale", "saved", "saved", "recovering", "failed", "failed", null, null, "cancelling", null]);
  assert.equal(result.progress.active, 2, "the cancelling and the working session");
  for (const { childId } of children) assert.equal(JSON.stringify(result).includes(childId), false);
});

test("a stored-only list never presents an open session as running or waiting", () => {
  const facts = buildStoredCouncilFacts({ storedOnly: true,
    children: [listRow("ct_open"), listRow("ct_idle", idle()), listRow("ct_done", { status: "succeeded" })] });
  assert.deepEqual(facts.assignments.roles.map(row => row.displayState ?? null), ["saved", "saved", null]);
  assert.equal(facts.progress.active, 0);
});

const keyedView = async (children, evidencePolicy) => {
  const reader = createStoredCouncilActivityView({
    readStoredFacts: createStoredCouncilFactsAdapter({
      readActivity: async () => ({ ok: true, json: { children } }),
    }),
    workspaceTrust: { readTrust: async () => ({ trustState: "trusted", authorizedTrustEpochs: ["epoch-1"] }) },
    evidencePolicy,
  });
  const result = await reader.readStoredView({
    conversationId: "fixture-task",
    viewerContext: { principalDigest: "preview000000001", authorizedProjects: [] },
  });
  assert.equal(result.ok, true);
  return result.json;
};

// The recipe a surface uses to find the card behind a row.
const webCryptoKey = async (conversationId, childId) => Array.from(
  new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(JSON.stringify([conversationId, childId])))),
  byte => byte.toString(16).padStart(2, "0")).join("");

test("each stored session gets its own opaque key that web crypto reproduces", async () => {
  const final = await keyedView([listRow("ct_private_one"), listRow("ct_private_two")]);
  const keys = final.assignments.roles.map(row => row.sessionKey);
  assert.deepEqual(keys, [await webCryptoKey("fixture-task", "ct_private_one"),
    await webCryptoKey("fixture-task", "ct_private_two")], "one model, two exact targets");
  assert.notEqual(councilSessionKey("other-task", "ct_private_one"), keys[0], "scoped to the conversation");
  assert.equal(JSON.stringify(final).includes("ct_private"), false);
});

test("a repeated or missing identifier is never linked", async () => {
  const final = await keyedView([listRow("ct_twice"), listRow("ct_twice"), listRow(undefined),
    listRow(""), listRow("ct_once")]);
  assert.deepEqual(final.assignments.roles.map(row => "sessionKey" in row), [false, false, false, false, true]);
});

test("the evidence policy withholds the key with a redacted model or a refused field", async () => {
  for (const refused of ["assignments.sessionKey", "assignments.model"]) {
    const final = await keyedView([listRow("ct_once")], {
      filter: (_viewer, field, value) => field === refused ? "redacted" : value,
    });
    assert.equal("sessionKey" in final.assignments.roles[0], false, refused);
  }
});

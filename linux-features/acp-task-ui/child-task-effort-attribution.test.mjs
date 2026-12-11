import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore as createStoreV1 } from "./child-task-store.mjs";
import { createChildTaskStore as createStoreV2 } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createStoredAcpActivityReader } from "./host-runtime.mjs";

const PARENT = "thread-effort";

async function withRoot(run) {
  const cache = path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "codex-desktop-dev", "tmp");
  await fs.mkdir(cache, { recursive: true });
  const rootDir = await fs.mkdtemp(path.join(cache, "effort-"));
  try { await run(rootDir); } finally { await fs.rm(rootDir, { recursive: true, force: true }); }
}

async function createChild(store) {
  return store.create({ parentTaskId: PARENT, agentKind: "muse", targetMode: "read-only", target: "/workspace",
    text: "first request", actor: "codex", modelId: "model", effortId: "low",
    catalogRevision: "a".repeat(64), runtimeRevision: "b".repeat(64) });
}

const written = { transportRequestId: 1, transportObservedAt: "2026-12-10T00:00:00.000Z" };

// One delivered turn: dispatch, local write, a reply split in two, response.
async function deliver(store, childId, messageId, effortId) {
  await store.recordActivity({ childId, messageId, stage: "adapter-invoked", effortId, effortSource: "confirmed" });
  await store.recordActivity({ childId, messageId, stage: "local-write-complete", ...written });
  for (const part of [0, 1]) {
    await store.appendMessage({ childId, messageId: `${messageId}_reply_${part}`, actor: "agent",
      text: `reply ${part}`, replyToMessageId: messageId });
  }
  await store.recordActivity({ childId, messageId, stage: "response-observed" });
}

const prompt = (store, childId, messageId) =>
  store.appendMessage({ childId, messageId, actor: "codex", text: messageId });

for (const [name, createStore] of [["v1", createStoreV1], ["v2", createStoreV2]]) {
  test(`${name}: effort stays bound to its prompt and reply, and counts once`, () => withRoot(async (rootDir) => {
    const store = createStore({ rootDir });
    const { childId, messageId: first } = await createChild(store);
    await deliver(store, childId, first, "low");
    await prompt(store, childId, "m_second");
    await deliver(store, childId, "m_second", "medium");

    // Never dispatched, and refused before the prompt write: no usage.
    await prompt(store, childId, "m_unsent");
    await store.recordActivity({ childId, messageId: "m_unsent", stage: "failed-unconfirmed" });
    await prompt(store, childId, "m_refused");
    await store.recordActivity({ childId, messageId: "m_refused", stage: "adapter-invoked",
      effortId: "low", effortSource: "confirmed" });
    await store.recordActivity({ childId, messageId: "m_refused", stage: "failed-unconfirmed" });

    const { child } = await createStore({ rootDir }).read({ childId });
    assert.deepEqual(child.effortCounts, { low: 1, medium: 1 });
    assert.equal(child.effortId, "low");
    const replies = child.messages.filter((message) => message.actor === "agent");
    assert.deepEqual(replies.map((message) => [message.replyToMessageId, message.effortId]),
      [[first, "low"], [first, "low"], ["m_second", "medium"], ["m_second", "medium"]]);
    const delivered = child.activity.filter((row) => row.effortDelivered && row.stage === "response-observed");
    assert.deepEqual(delivered.map((row) => [row.messageId, row.effortId]), [[first, "low"], ["m_second", "medium"]]);
    const [listed] = (await store.list({ parentTaskId: PARENT })).children;
    assert.deepEqual(listed.effortCounts, { low: 1, medium: 1 });
  }));

  test(`${name}: a prompt without recorded effort stays unlabeled`, () => withRoot(async (rootDir) => {
    const store = createStore({ rootDir });
    const { childId, messageId } = await createChild(store);
    await store.recordActivity({ childId, messageId, stage: "adapter-invoked" });
    await store.appendMessage({ childId, messageId: "m_old_reply", actor: "agent", text: "old",
      replyToMessageId: messageId });
    await store.recordActivity({ childId, messageId, stage: "response-observed" });
    const { child } = await store.read({ childId });
    assert.equal(child.effortCounts, undefined);
    assert.equal(child.currentEffortId, undefined);
    assert.equal(child.messages.at(-1).effortId, undefined);
  }));

  test(`${name}: a requested effort is not reported as verified, and a steer takes its turn's effort`,
    () => withRoot(async (rootDir) => {
      const store = createStore({ rootDir });
      const { childId, messageId } = await createChild(store);
      await store.recordActivity({ childId, messageId, stage: "adapter-invoked",
        effortId: "low", effortSource: "requested" });
      await prompt(store, childId, "m_steer");
      await store.recordActivity({ childId, messageId: "m_steer", stage: "steered", steeredTurnMessageId: messageId });
      const { child } = await store.read({ childId });
      assert.deepEqual(child.effortCounts, { low: 1 });
      assert.equal(child.currentEffortId, undefined);
    }));
}

test("legacy reply-inclusive totals are replaced by counts of sent prompts", () => withRoot(async (rootDir) => {
  const store = createStoreV1({ rootDir });
  const { childId, messageId } = await createChild(store);
  await deliver(store, childId, messageId, "low");
  await prompt(store, childId, "m_legacy_second");
  await deliver(store, childId, "m_legacy_second", "low");
  const file = path.join(rootDir, "children", `${childId}.json`);
  const legacy = JSON.parse(await fs.readFile(file, "utf8"));
  for (const entry of legacy.activity) {
    delete entry.promptEffortCounts;
  }
  legacy.activity.at(-1).effortCounts = { low: 4 };
  await fs.writeFile(file, JSON.stringify(legacy));

  const reopened = createStoreV1({ rootDir });
  assert.deepEqual((await reopened.read({ childId })).child.effortCounts, { low: 2 });
  await prompt(reopened, childId, "m_legacy_third");
  await deliver(reopened, childId, "m_legacy_third", "low");
  const { child } = await reopened.read({ childId });
  assert.deepEqual(child.effortCounts, { low: 3 });
  assert.equal(child.effortCountsLowerBound, undefined, "complete legacy history stays exact");
}));

// Writes a single-file record whose rows carry only the old reply-inclusive
// totals, as a host before sent-prompt counting saved it.
async function legacyRecord(rootDir, prompts, activityRows = 0) {
  const store = createStoreV1({ rootDir });
  const { childId, messageId } = await createChild(store);
  await deliver(store, childId, messageId, "low");
  for (let turn = 1; turn < prompts; turn += 1) {
    await prompt(store, childId, `m_legacy_${turn}`);
    await deliver(store, childId, `m_legacy_${turn}`, "low");
  }
  const file = path.join(rootDir, "children", `${childId}.json`);
  const legacy = JSON.parse(await fs.readFile(file, "utf8"));
  for (const entry of legacy.activity) {
    delete entry.promptEffortCounts;
    if (entry.effortDelivered) entry.effortCounts = { low: prompts * 3 };
  }
  // Older rows left at the activity cap: the record no longer holds them all.
  const filler = { messageId, stage: "recorded", at: legacy.activity[0].at };
  legacy.activity.unshift(...Array.from({ length: Math.max(0, activityRows - legacy.activity.length) },
    () => ({ ...filler })));
  await fs.writeFile(file, JSON.stringify(legacy));
  return childId;
}

test("legacy counts recovered from pruned history stay a lower bound in later prompt counts", () => withRoot(async (rootDir) => {
  // Single-file record at the activity cap.
  const capped = await legacyRecord(path.join(rootDir, "v1"), 2, 8192);
  const v1 = createStoreV1({ rootDir: path.join(rootDir, "v1") });
  let { child } = await v1.read({ childId: capped });
  assert.deepEqual([child.effortCounts, child.effortCountsLowerBound], [{ low: 2 }, true]);
  const [listed] = (await v1.list({ parentTaskId: PARENT })).children;
  assert.deepEqual([listed.effortCounts, listed.effortCountsLowerBound], [{ low: 2 }, true]);
  await prompt(v1, capped, "m_after_cap");
  await deliver(v1, capped, "m_after_cap", "low");
  ({ child } = await createStoreV1({ rootDir: path.join(rootDir, "v1") }).read({ childId: capped }));
  assert.deepEqual([child.effortCounts, child.effortCountsLowerBound], [{ low: 3 }, true],
    "a later sent prompt keeps the lower-bound status");

  // Journal projection of a migrated legacy record that no longer holds every
  // delivered prompt; and a small one that does, which stays exact.
  const projected = await legacyRecord(path.join(rootDir, "v2"), 18);
  const complete = await legacyRecord(path.join(rootDir, "v2-small"), 2);
  const v2 = createStoreV2({ rootDir: path.join(rootDir, "v2") });
  ({ child } = await v2.read({ childId: projected }));
  assert.equal(child.effortCountsLowerBound, true);
  const recovered = child.effortCounts.low;
  assert.ok(recovered > 0 && recovered < 18, `recovered ${recovered} of 18 sent prompts`);
  await prompt(v2, projected, "m_after_projection");
  await deliver(v2, projected, "m_after_projection", "low");
  ({ child } = await createStoreV2({ rootDir: path.join(rootDir, "v2") }).read({ childId: projected }));
  assert.deepEqual([child.effortCounts, child.effortCountsLowerBound], [{ low: recovered + 1 }, true]);
  const [summary] = (await v2.list({ parentTaskId: PARENT })).children;
  assert.deepEqual([summary.effortCounts, summary.effortCountsLowerBound], [{ low: recovered + 1 }, true]);

  ({ child } = await createStoreV2({ rootDir: path.join(rootDir, "v2-small") }).read({ childId: complete }));
  assert.deepEqual([child.effortCounts, child.effortCountsLowerBound], [{ low: 2 }, undefined]);
}));

test("v2: counts and attribution survive messages leaving the projection", () => withRoot(async (rootDir) => {
  const store = createStoreV2({ rootDir });
  const { childId, messageId: first } = await createChild(store);
  await deliver(store, childId, first, "low");
  for (let turn = 0; turn < 12; turn += 1) {
    await prompt(store, childId, `m_turn_${turn}`);
    await deliver(store, childId, `m_turn_${turn}`, turn % 2 ? "low" : "medium");
  }
  const reopened = createStoreV2({ rootDir });
  const { child } = await reopened.read({ childId });
  assert.ok(!child.messages.some((message) => message.messageId === first), "the first prompt was paged out");
  assert.deepEqual(child.effortCounts, { low: 7, medium: 6 });
  assert.equal(child.currentEffortId, "low");

  // The durable history pages still carry the old exchange's attribution.
  const rows = [], messages = [];
  let beforeSeq;
  do {
    const page = await reopened.readHistory({ childId, beforeSeq, limit: 16 });
    const entries = page.entries ?? page.page?.entries;
    for (const entry of entries) {
      rows.push(...(entry.body?.activity ?? []));
      messages.push(...(entry.body?.messages ?? []));
    }
    beforeSeq = page.nextBeforeSeq ?? page.page?.nextBeforeSeq;
  } while (beforeSeq != null);
  assert.ok(rows.some((row) => row.messageId === first && row.effortDelivered && row.effortId === "low"));
  assert.ok(messages.some((message) => message.replyToMessageId === first && message.effortId === "low"));
}));

// A minimal host with one synthetic adapter that can switch effort in session.
test("service: two delivered turns at different efforts show Low (1) and Medium (1)", () => withRoot(async (rootDir) => {
  const modelOptions = [{ id: "test-model", label: "Test model",
    effortOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }] }];
  const config = { kind: "test-agent", modelId: "test-model", effortId: "low",
    catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
    runtimeRevision: "a".repeat(64), allowedReasoningEfforts: ["medium"] };
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createStoreV2 });
  let replies = 0;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test agent", resumeNeedsSessionHome: false, toolNetworkIsolation: false,
    readOnlyRole: { roleId: "readonly" }, worktreeRole: { roleId: "worktree" },
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1", installedVersion: "1",
      expectedCliVersion: "1", installedCliVersion: "1", runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async ({ childId }) => ({ sessionId: `session-${childId}`, connectionId: `conn-${childId}`,
      jobId: `job-${childId}`, provider: "test-agent", model: "test-model", observedModelId: "test-model",
      observedEffortId: "low", observedConfigSource: "acp-session-config-echo",
      observedConfigAt: new Date().toISOString() }),
    setSessionEffort: async ({ sessionId, jobId, effortId }) =>
      ({ outcome: "confirmed", sessionId, jobId, observedEffortId: effortId ?? "low" }),
    sendMessage: async ({ jobId }) => {
      replies += 1;
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: jobId,
        messages: [{ messageId: `reply-${replies}`, actor: "agent", text: "answer" }] };
    },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  try {
    const request = { conversationId: "parent", agentKind: "test-agent", targetMode: "read-only",
      agentConfig: config, message: "First request" };
    const direct = await host.commitOwnerDirectSend(request);
    assert.equal(direct.ok, true, direct.error);
    const started = await host.send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
    assert.equal(started.ok, true, started.error);
    const scope = { conversationId: "parent", childId: started.json.childId };
    // Keep the production reader open across an independent writer's effort change.
    const storedReader = await createStoredAcpActivityReader({ rootDir });
    const beforeStored = await storedReader.list({ conversationId: scope.conversationId });
    assert.equal(beforeStored.ok, true);
    const beforeSummary = beforeStored.json.children.find(item => item.childId === scope.childId);
    assert.ok(beforeSummary);
    const choice = { conversationId: "parent", agentKinds: ["test-agent"], agentConfigs: [config] };
    const prepared = await host.prepareGrant(choice);
    assert.equal(prepared.ok, true, prepared.error);
    const granted = await host.grantCommit({ ...choice, threadId: "parent", turnId: "effort-turn",
      intentId: prepared.json.intentId });
    assert.equal(granted.ok, true, granted.error);
    const changed = await host.sendGrantedFollowUp({ ...scope, message: "Second request",
      sessionEffortId: "medium", idempotencyKey: "set-medium" });
    assert.equal(changed.ok, true, changed.error);

    const read = async () => (await createStoreV2({ rootDir }).read({ childId: scope.childId })).child;
    let child = await read();
    assert.deepEqual(child.effortCounts, { low: 1, medium: 1 });
    assert.equal(child.currentEffortId, "medium");
    const listed = await host.list({ conversationId: scope.conversationId });
    const summary = listed.json.children.find((item) => item.childId === scope.childId);
    assert.deepEqual(summary.effortCounts, { low: 1, medium: 1 });
    assert.equal(summary.currentEffortId, "medium");
    const stored = await storedReader.list({ conversationId: scope.conversationId, freshStored: true });
    const savedSummary = stored.json.children.find((item) => item.childId === scope.childId);
    assert.notEqual(savedSummary.currentEffortId, beforeSummary.currentEffortId);
    assert.deepEqual(savedSummary.effortCounts, { low: 1, medium: 1 });
    assert.equal(savedSummary.currentEffortId, "medium");
    assert.equal(savedSummary.observedModelId, child.observedModelId);
    assert.deepEqual(child.messages.map((message) => message.actor === "agent" ? message.effortId
      : child.activity.findLast((row) => row.messageId === message.messageId && row.effortDelivered)?.effortId),
    ["low", "low", "medium", "medium"]);
    assert.ok(child.activity.every((row) => row.effortSource === undefined || row.effortSource === "confirmed"));

    // Omitting the effort restores the saved one, and the earlier labels stay.
    const restored = await host.sendGrantedFollowUp({ ...scope, message: "Third request", idempotencyKey: "restore" });
    assert.equal(restored.ok, true, restored.error);
    child = await read();
    assert.deepEqual(child.effortCounts, { low: 2, medium: 1 });
    assert.equal(child.currentEffortId, "low");
    assert.equal(child.messages.filter((message) => message.effortId === "medium").length, 1);
  } finally {
    await host.shutdown();
  }
}));

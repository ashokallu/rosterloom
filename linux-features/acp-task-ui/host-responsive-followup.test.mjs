import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChildTaskStore } from "./child-task-store.mjs";
import { createChildTaskStore as createJournalChildTaskStore } from "./child-task-store-v2.mjs";
import { createAcpChildTaskHost, settleFailedSendIntent, settleRefusedAdmissionIntent,
  holdRefusedPreparedIntent, replayContactedSendIntent, resumeScopeBindingAccepted } from "./host-child-task-service.mjs";
import { transitionSendIntent, publicView, intentKey } from './host-send-intent.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';

test('a no-contact refusal cannot settle an intent after contact becomes possible', () => {
  const base = { schema: 1, state: 'preparing', contactPossible: false };
  const receipt = { ok: false, code: 'follow_up_queue_full', delivery: 'not-dispatched' };
  const patch = { settled: true, requireNoContact: true, receipt };
  assert.equal(transitionSendIntent(base, patch).state, 'settled');
  assert.throws(() => transitionSendIntent({ ...base, state: 'contact-possible', contactPossible: true }, patch),
    { code: 'CONFLICT' });
});
import { dispatchNative } from "./host-native-dispatch.mjs";
import { digest as journalDigest } from "./child-task-journal.mjs";

const { coreIngress, mcpIngress, observeMcpSource } = createRequire(import.meta.url)("./host-native-origin.js");

// Responsive same-child follow-ups are provider-free host behavior:
//   - while a child turn is in flight, a second message is either steered by
//     an adapter that actually provides the seam or queued in arrival order;
//   - the in-flight call can return accepted/queued without waiting for the
//     provider turn;
//   - authority, child, session, target and message identity are rechecked
//     before dispatch and a queued message is never replayed.

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] }];
const config = { kind: "test-agent", modelId: "test-model", effortId: "high",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "d".repeat(64) };

async function stripJournalLocks(directory) {
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.name.startsWith("writer.lock")) await fs.rm(target, { force: true });
    else if (entry.isDirectory()) await stripJournalLocks(target);
  }
}

async function copyStableState(source, target) {
  await fs.cp(source, target, { recursive: true, filter: entry => {
    const name = path.basename(entry);
    return !name.endsWith(".tmp") && !name.startsWith(".pending-");
  } });
}

async function waitFor(predicate, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

async function fixture(t, { steering = false, journal = false, localWriteFirst = false,
  defaultFollowUpCompletion = undefined, readinessDelayMs = 0, pausePolicy = null,
  diagnostics = null, ackTimeoutMs = null, failTexts = [], instantTexts = [], localWriteDelayMs = 0,
  rejectTranscriptText = null, automaticResumeClock = null, recoverableFailTexts = [], preWriteRefuseTexts = [],
  readAcpControlState = undefined, sharedRoot = null, steeringGate = null, wrapStore = null,
  afterContinueMessageAppended = undefined, grantConfig = config, effortChanges = null } = {}) {
  const rootDir = sharedRoot ?? await fs.mkdtemp(path.join(os.tmpdir(), "acp-responsive-followup-"));
  const baseStoreFactory = journal ? createJournalChildTaskStore : createChildTaskStore;
  let capturedStore = null;
  // The focused tests below need the exact store the host uses (history
  // budget, transcript refusal). The factory is the only seam the service
  // offers, so capture and optionally wrap its one store instance.
  const storeFactory = options => {
    let created = baseStoreFactory(options);
    if (typeof wrapStore === "function") created = wrapStore(created);
    if (rejectTranscriptText !== null) {
      const previous = created;
      created = { ...previous, appendMessage: async params => {
        if (params.text === rejectTranscriptText) throw new Error("fixture transcript write failed");
        return previous.appendMessage(params);
      } };
    }
    capturedStore = created;
    return created;
  };
  const heldReadinessReleases = new Set();
  const host = createAcpChildTaskHost({ rootDir, readAcpControlState, storeFactory, afterContinueMessageAppended,
    ...(defaultFollowUpCompletion === undefined ? {} : { defaultFollowUpCompletion }),
    ...(pausePolicy === null ? {} : { readRoutePausePolicy: pausePolicy }),
    ...(automaticResumeClock === null ? {} : { automaticResumeClock }),
    ...(ackTimeoutMs === null ? {} : { dispatchAckTimeoutMs: ackTimeoutMs }) });
  t.after(async () => {
    for (const turn of turns) turn.release?.();
    for (const release of heldReadinessReleases) release();
    await host.shutdown().catch(() => {});
    if (sharedRoot === null) await fs.rm(rootDir, { recursive: true, force: true });
  });
  const turns = [];
  const steerCalls = [];
  let sessions = 0;
  let replySeq = 0;
  let readinessCalls = 0;
  let promptCalls = 0;
  let admitted = true;
  let discoveryRequired = false;
  let nextReadinessGate = null;
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test Agent",
    admission: { admittedBy: "responsive follow-up test", roleId: "test-readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "responsive follow-up test", roleId: "test-readonly", evidence: "fixture" },
    readinessCheck: async () => {
      readinessCalls += 1;
      const observedAdmission = admitted;
      const observedDiscoveryRequired = discoveryRequired;
      const gate = nextReadinessGate;
      nextReadinessGate = null;
      if (gate) { gate.entered(); await gate.promise; }
      if (readinessDelayMs > 0) await new Promise(resolve => setTimeout(resolve, readinessDelayMs));
      return { eligible: observedAdmission && !observedDiscoveryRequired,
      status: !observedAdmission ? "revoked" : observedDiscoveryRequired ? "model-discovery-required" : "ready",
      reason: !observedAdmission ? "fixture admission revoked" : observedDiscoveryRequired ? "refresh models" : null,
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
    },
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => {
      sessions += 1;
      return { sessionId: `session-${sessions}`, connectionId: `connection-${sessions}`,
        jobId: `job-${sessions}-0`, provider: "test-agent", model: "test-model" };
    },
    ...(automaticResumeClock === null ? {} : {
      resumeSession: async ({ sessionId }) => {
        sessions += 1;
        return { sessionId, connectionId: `connection-${sessions}`, jobId: `job-${sessions}-0`,
          provider: "test-agent", model: "test-model", resumed: true, resumedFromSessionId: sessionId };
      },
    }),
    sendMessage: async (request) => {
      const { text } = request;
      promptCalls += 1;
      const turn = { text, release: null };
      turn.gate = new Promise(resolve => { turn.release = resolve; });
      turns.push(turn);
      if (instantTexts.includes(text)) return {
        messages: [{ messageId: `agent-${++replySeq}`, actor: "agent", text: `reply:${text}` }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false,
        nextJobId: `job-${sessions}-${replySeq}`,
      };
      if (localWriteFirst && typeof request.onLocalWrite === "function") {
        if (localWriteDelayMs) await new Promise(resolve => setTimeout(resolve, localWriteDelayMs));
        await request.assertPromptRouteNotPaused?.();
        await request.onLocalWrite({ method: "session/prompt", completed: true,
          requestId: promptCalls, observedAt: new Date().toISOString() });
      }
      await turn.gate;
      if (preWriteRefuseTexts.includes(text)) return { messages: [], turnComplete: false,
        sessionClosed: false, sessionRetained: true, nextJobId: request.jobId,
        terminalSummary: { outcome: "BLOCKED", completeness: "COMPLETE", reason: "PROMPT_PRE_WRITE_REFUSED",
          failure: { code: "PROMPT_PRE_WRITE_REFUSED", method: "session/prompt", updatesObserved: 0,
            replaySafe: false, transportCause: "trusted-host-authority-changed" } } };
      if (failTexts.includes(text)) throw new Error("fixture transport failed after invocation");
      if (recoverableFailTexts.includes(text)) return { messages: [], turnComplete: false,
        sessionClosed: true, cleanupComplete: true,
        terminalSummary: { outcome: "FAILED", completeness: "COMPLETE", reason: "REMOTE_ERROR" } };
      return { messages: [{ messageId: `agent-${++replySeq}`, actor: "agent", text: `reply:${text}` }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false,
        nextJobId: `job-${sessions}-${replySeq}` };
    },
    ...(steering ? {
      turnControls: () => ({ steer: true }),
      steerMessage: async (request) => {
        steerCalls.push(request);
        if (steeringGate) { steeringGate.entered(); await steeringGate.wait; }
        return { steered: true };
      },
    } : {}),
    cancel: async (request) => ({ cancelled: true, reconciled: true,
      jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
    ...(effortChanges === null ? {} : {
      setSessionEffort: async ({ sessionId, jobId, effortId, authorize }) => {
        if (!authorize()) return { outcome: "authority-changed" };
        effortChanges.push({ sessionId, effortId, promptsBefore: promptCalls });
        return { outcome: "confirmed", sessionId, jobId, observedEffortId: effortId ?? config.effortId };
      },
    }),
  });
  const threadId = "parent-thread";
  const selection = { conversationId: threadId, agentKinds: ["test-agent"], agentConfigs: [grantConfig],
    ...(diagnostics === null ? {} : { diagnostics }) };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId, turnId: "turn-1",
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  let callSeq = 0;
  const source = (extra = {}) => ({ conversationId: threadId, sourceThreadId: threadId,
    sourceTurnId: "turn-1", sourceHostId: "local", sourceCallId: `call-${++callSeq}`, ...extra });
  const send = (extra = {}) => host.codexSend(source({
    agentKind: "test-agent", targetMode: "read-only", actor: "codex",
    message: `initial ${randomUUID().slice(0, 8)}`, ...extra,
  }));
  const release = (index = 0) => {
    const turn = turns[index];
    assert.ok(turn, `prompt ${index} was not observed`);
    turn.release();
  };
  const read = (childId) => host.read({ conversationId: threadId, childId });
  const commitNextGrant = async (overrides = {}, turnId = 'turn-rollover') => {
    const next = { ...selection, ...overrides };
    const prepared = await host.prepareGrant(next);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...next, threadId, turnId,
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    return turnId;
  };
  return { host, rootDir, store: capturedStore, turns, steerCalls, source, send, release, read, threadId,
    commitNextGrant,
    readinessCalls: () => readinessCalls, promptCalls: () => promptCalls,
    setAdmitted: (value) => { admitted = value; },
    setDiscoveryRequired: (value) => { discoveryRequired = value; },
    holdNextReadiness: () => {
      let entered, release;
      const started = new Promise(resolve => { entered = resolve; });
      const promise = new Promise(resolve => { release = () => { heldReadinessReleases.delete(release); resolve(); }; });
      nextReadinessGate = { entered, promise };
      heldReadinessReleases.add(release);
      return { started, release };
    } };
}

test('two hosts cannot settle a steering intent as not dispatched after contact', async t => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const steeringGate = { entered, wait: new Promise(resolve => { release = resolve; }) };
  t.after(() => release());
  const owner = await fixture(t, { journal: true, steering: true, steeringGate });
  const retrying = await fixture(t, { journal: true, steering: true, sharedRoot: owner.rootDir });
  const first = owner.send({ message: 'active turn' });
  await waitFor(() => owner.turns.length === 1, 'the active prompt did not start');
  const childId = (await owner.host.list({ conversationId: owner.threadId, sessionState: 'current' })).json.children[0].childId;
  const request = { childId, intentId: 'steering-retry', sourceCallId: 'steering-call', message: 'steer once' };
  const steering = owner.send(request);
  await started;
  const concurrent = await retrying.send(request);
  assert.equal(concurrent.ok, false);
  assert.notEqual(concurrent.delivery, 'not-dispatched');
  const during = await owner.host.codexRead(owner.source({ intentId: request.intentId }));
  assert.equal(during.json.intent.contactPossible, true);
  assert.notEqual(during.json.intent.state, 'settled');
  release();
  const delivered = await steering;
  assert.equal(delivered.ok, true, delivered.error);
  assert.equal(delivered.json.delivery, 'delivered');
  const replay = await retrying.send(request);
  assert.equal(replay.ok, true, replay.error);
  assert.equal(replay.json.messageId, delivered.json.messageId);
  assert.equal(replay.json.delivery, 'delivered');
  assert.equal(owner.steerCalls.length, 1);
  owner.release(0);
  await first;
});


test('steering failure settles an uncertain intent without replay', async t => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const steeringGate = { entered, wait: new Promise((resolve, reject) => { release = reject; }) };
  t.after(() => release());
  const owner = await fixture(t, { journal: true, steering: true, steeringGate });
  const retrying = await fixture(t, { journal: true, steering: true, sharedRoot: owner.rootDir });
  const first = owner.send({ message: 'active turn' });
  await waitFor(() => owner.turns.length === 1, 'the active prompt did not start');
  const childId = (await owner.host.list({ conversationId: owner.threadId, sessionState: 'current' })).json.children[0].childId;
  const request = { childId, intentId: 'steering-retry', sourceCallId: 'steering-call', message: 'steer once' };
  const steering = owner.send(request);
  await started;
  release(new Error('synthetic steering failure'));
  const failure = await steering;
  assert.equal(failure.ok, false);
  assert.equal(failure.delivery, 'uncertain');
  assert.equal(failure.code, 'follow_up_steering_failed');
  const saved = await owner.host.codexRead(owner.source({ intentId: request.intentId }));
  assert.equal(saved.ok, true);
  assert.equal(saved.json.intent.state, 'settled');
  assert.equal(saved.json.intent.receipt.delivery, 'uncertain');
  assert.equal(saved.json.intent.receipt.code, 'follow_up_steering_failed');
  const replay = await retrying.send(request);
  assert.equal(replay.ok, false);
  assert.equal(replay.delivery, 'uncertain');
  assert.equal(owner.steerCalls.length, 1);
  owner.release(0);
  await first;
});

test('queue publication and no-contact settlement fence stale host generations', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-queued-intent-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const first = createChildTransferLedger({ rootDir });
  const second = createChildTransferLedger({ rootDir });
  const claim = { parentTaskId: 'parent', intentId: 'queue-fence', childId: 'child',
    requestDigest: 'a'.repeat(64), fieldDigests: { message: 'b'.repeat(64) } };
  assert.equal((await first.reserveSendIntent(claim)).role, 'owner');
  assert.equal((await second.reserveSendIntent(claim)).role, 'owner');
  let published = false;
  await assert.rejects(first.publishQueuedSendIntent(claim.parentTaskId, claim.intentId, async () => {
    published = true;
  }), { code: 'CONFLICT' });
  assert.equal(published, false);
  const refusal = { ok: false, code: 'follow_up_queue_full', delivery: 'not-dispatched' };
  await second.updateSendIntent(claim.parentTaskId, claim.intentId,
    { settled: true, requireNoContact: true, requireCurrentDispatcher: true, receipt: refusal });
  await assert.rejects(first.updateSendIntent(claim.parentTaskId, claim.intentId,
    { contactPossible: true, requireCurrentDispatcher: true }), { code: 'CONFLICT' });
  assert.deepEqual((await first.reserveSendIntent(claim)).receipt, refusal);

  const queued = { ...claim, intentId: 'queue-published' };
  assert.equal((await first.reserveSendIntent(queued)).role, 'owner');
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const publication = first.publishQueuedSendIntent(queued.parentTaskId, queued.intentId, async () => {
    enter();
    await gate;
    await fs.writeFile(path.join(rootDir, 'published'), 'queued');
  });
  await entered;
  const concurrent = second.reserveSendIntent(queued);
  release();
  await publication;
  assert.equal((await concurrent).role, 'follower');
  await assert.rejects(second.updateSendIntent(queued.parentTaskId, queued.intentId,
    { settled: true, requireNoContact: true, requireCurrentDispatcher: true, receipt: refusal }), { code: 'CONFLICT' });
  assert.equal(await fs.readFile(path.join(rootDir, 'published'), 'utf8'), 'queued');
});

test("a queued follow-up waits for automatic recovery and is delivered exactly once", async t => {
  const timers = [];
  const clock = { now: () => Date.now(), random: () => 0,
    schedule(fn, delay) { const item = { fn, delay }; timers.push(item); return item; },
    cancel(item) { const index = timers.indexOf(item); if (index >= 0) timers.splice(index, 1); } };
  const f = await fixture(t, { journal: true, automaticResumeClock: clock, recoverableFailTexts: ["first turn"] });
  const first = f.send({ message: "first turn" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "follow-up after recovery" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  f.release(0);
  const failed = await first;
  assert.equal(failed.ok, false);
  assert.equal(failed.automaticResume?.status, "waiting");
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 30_000);
  const { followUps: waiting, child: beforeResume } = (await f.read(childId)).json;
  assert.equal(waiting.queueLength, 1, "the accepted follow-up is retained while recovery waits");
  assert.equal(waiting.items[0].state, "queued");
  assert.deepEqual(f.turns.map(turn => turn.text), ["first turn"], "neither prompt has been replayed");
  await timers.shift().fn();
  await waitFor(() => f.turns.length === 2, "the queued follow-up did not reach the reopened session");
  const { binding: afterResume } = (await f.read(childId)).json.child;
  assert.equal(afterResume.sessionId, beforeResume.binding.sessionId);
  assert.notEqual(afterResume.connectionId, beforeResume.binding.connectionId);
  assert.equal(f.turns[1].text, "follow-up after recovery");
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps.recent?.some(item =>
    item.messageId === queued.json.messageId && item.state === "delivered"), "the follow-up did not settle");
  assert.deepEqual(f.turns.map(turn => turn.text), ["first turn", "follow-up after recovery"]);
});

test("cancelling automatic recovery retires a queued follow-up without dispatching it", async t => {
  const timers = [];
  const clock = { now: () => Date.now(), random: () => 0,
    schedule(fn, delay) { const item = { fn, delay }; timers.push(item); return item; },
    cancel(item) { const index = timers.indexOf(item); if (index >= 0) timers.splice(index, 1); } };
  const f = await fixture(t, { journal: true, automaticResumeClock: clock, recoverableFailTexts: ["first turn"] });
  const first = f.send({ message: "first turn" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "do not dispatch after cancellation" });
  assert.equal(queued.ok, true, queued.error);
  f.release(0);
  assert.equal((await first).automaticResume?.status, "waiting");
  const cancelled = await f.host.cancel({ conversationId: f.threadId, childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  assert.equal(timers.length, 0);
  await waitFor(async () => (await f.read(childId)).json.followUps.recent?.some(item =>
    item.messageId === queued.json.messageId && item.state === "failed" && item.delivery === "not-dispatched"),
  "the cancelled follow-up was not retired");
  assert.deepEqual(f.turns.map(turn => turn.text), ["first turn"]);
});

test("busy follow-ups are queued in arrival order and returned before the turn settles", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "first turn" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");

  const listed = await f.host.list({ conversationId: f.threadId, sessionState: "all" });
  const childId = listed.json.children[0].childId;
  const second = await f.send({ childId, message: "second turn" });
  const third = await f.send({ childId, message: "third turn" });
  assert.equal(second.ok, true, second.error);
  assert.equal(third.ok, true, third.error);
  assert.equal(second.json.queued, true);
  assert.equal(third.json.queued, true);
  assert.equal(second.json.delivery, "queued");
  assert.equal(third.json.delivery, "queued");
  assert.equal(second.json.queuePosition, 1);
  assert.equal(third.json.queuePosition, 2);
  assert.equal(second.json.completion, "queued");
  assert.equal(second.json.localWriteConfirmed, false);
  assert.equal(second.json.uncertain, false);
  assert.equal(second.json.providerReceipt, false);
  assert.deepEqual(second.json.queueMessageIds, [second.json.messageId]);
  assert.deepEqual(third.json.queueMessageIds, [second.json.messageId, third.json.messageId]);
  assert.deepEqual(f.turns.map(turn => turn.text), ["first turn"],
    "a queued follow-up must not reach the adapter while the turn is in flight");

  // The first call is still pending; the child identity is bound before the
  // prompt and is available from the non-blocking list route.
  const queuedView = (await f.read(childId)).json.followUps;
  assert.equal(queuedView.queueLength, 2);
  assert.deepEqual(queuedView.items.map(item => item.text), ["second turn", "third turn"]);
  assert.deepEqual(queuedView.items.map(item => item.state), ["queued", "queued"]);
  assert.deepEqual(queuedView.items.map(item => item.delivery), ["queued", "queued"]);
  assert.deepEqual(queuedView.messageIds, [second.json.messageId, third.json.messageId]);
  assert.deepEqual(queuedView.recentMessageIds, []);
  const listedDuring = await f.host.list({ conversationId: f.threadId, sessionState: "all" });
  assert.equal(listedDuring.json.children[0].followUps.queueLength, 2);
  assert.equal(listedDuring.json.children[0].followUps.state, "queued");

  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, "the first queued prompt was not dispatched");
  assert.equal(f.turns[1].text, "second turn");
  f.release(1);
  await waitFor(() => f.turns.length === 3, "the second queued prompt was not dispatched");
  assert.equal(f.turns[2].text, "third turn");
  f.release(2);

  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.filter(item => item.state === "delivered").length === 2;
  }, "queued follow-ups did not converge to delivered");
  const after = (await f.read(childId)).json;
  const promptMessages = after.child.messages.filter(message => message.actor !== "agent");
  assert.deepEqual(promptMessages.slice(1).map(message => message.text), ["second turn", "third turn"]);
  assert.deepEqual(promptMessages.slice(1).map(message => message.messageId),
    [second.json.messageId, third.json.messageId]);
  assert.equal(new Set(promptMessages.map(message => message.messageId)).size, promptMessages.length,
    "queue delivery must not duplicate a message identity");
});

test("a queued follow-up reports that it was not sent and names the turn it waits on", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "first turn" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "nudge the running turn" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);

  // A queued follow-up was never handed to the provider. Its delivery is
  // known, and the view names the turn the queue waits on.
  const view = (await f.read(childId)).json.followUps;
  assert.equal(view.queueLength, 1);
  const item = view.items[0];
  assert.equal(item.state, "queued");
  assert.equal(item.delivery, "queued", "a queued follow-up was never dispatched");
  assert.equal(item.position, 1);
  assert.equal(item.queueLength, 1);
  assert.equal(item.waitingFor.kind, "active-prompt");
  assert.equal(view.blocked.kind, "active-prompt", "the queue names what it waits on");
  assert.equal(view.blocked.messageId, item.waitingFor.messageId);
  assert.ok(view.blocked.since, "the blocker carries the time the blocking turn started");

  // The list route carries the same blocker, so the panel can explain the
  // wait before the exact-child read resolves.
  const listed = await f.host.list({ conversationId: f.threadId, sessionState: "all" });
  assert.equal(listed.json.children[0].followUps.blocked.kind, "active-prompt");

  // The agent-facing read is the same delivery proof for this exact message.
  const read = await f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: "turn-1", sourceHostId: "local", sourceCallId: "call-queued-delivery-read",
    childId, messageId: queued.json.messageId, action: "read" });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.json.state, "queued");
  assert.equal(read.json.delivery, "queued");
  assert.equal(read.json.position, 1);
  assert.equal(read.json.queueLength, 1);
  assert.equal(read.json.waitingFor.kind, "active-prompt");
  assert.equal(read.json.startedAt, null, "a queued follow-up never started a dispatch");
  assert.equal(read.json.settledAt, null);

  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, "the queued follow-up was not dispatched");
  f.release(1);
});

test("disabling Autopilot retires its queued follow-up without cancelling the running turn", async t => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: 'running work' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId })).json.children[0].childId;
  const previous = f.host.readAutopilotMode({ conversationId: f.threadId }).json;
  const enabled = f.host.setAutopilotMode({ conversationId: f.threadId, enabled: true, allowAll: true,
    choices: [], expectedRevision: previous.revision });
  assert.equal(enabled.ok, true, enabled.error);
  const connection = { hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {}, readThread: async () => null };
  const frame = await coreIngress(connection, { id: 'autopilot-queued', method: 'item/tool/call', params: {
    namespace: 'codex_app', tool: 'acp_autopilot', threadId: f.threadId, turnId: 'turn-1',
    callId: 'autopilot-queued', arguments: { action: 'send', child_id: childId, message: 'queued work' },
  } }, (origin, value, witnesses) => dispatchNative(f.host, origin, value, witnesses));
  const queued = JSON.parse(frame.contentItems[0].text);
  assert.equal(frame.success, true, queued.error);
  assert.equal(queued.queued, true);
  assert.equal(f.host.setAutopilotMode({ conversationId: f.threadId, enabled: false, allowAll: true,
    choices: [], expectedRevision: enabled.json.revision }).ok, true);
  f.release(0);
  assert.equal((await first).ok, true, 'the already-running work can finish');
  await waitFor(async () => (await f.read(childId)).json.followUps.recent?.some(item =>
    item.messageId === queued.messageId && item.state === 'failed' && item.delivery === 'not-dispatched'),
  'the queued follow-up did not retire');
  assert.deepEqual(f.turns.map(turn => turn.text), ['running work']);
});

test("turning ACP off retires an Autopilot follow-up without cancelling running work", async t => {
  const state = { enabled: true, generation: 0 };
  const f = await fixture(t, { journal: true, readAcpControlState: () => ({ ...state }) });
  const first = f.send({ message: 'running work' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId })).json.children[0].childId;
  const previous = f.host.readAutopilotMode({ conversationId: f.threadId }).json;
  assert.equal(f.host.setAutopilotMode({ conversationId: f.threadId, enabled: true, allowAll: true,
    choices: [], expectedRevision: previous.revision }).ok, true);
  const connection = { hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {}, readThread: async () => null };
  const frame = await coreIngress(connection, { id: 'autopilot-acp-off', method: 'item/tool/call', params: {
    namespace: 'codex_app', tool: 'acp_autopilot', threadId: f.threadId, turnId: 'turn-1',
    callId: 'autopilot-acp-off', arguments: { action: 'send', child_id: childId, message: 'queued work' },
  } }, (origin, value, witnesses) => dispatchNative(f.host, origin, value, witnesses));
  const queued = JSON.parse(frame.contentItems[0].text);
  assert.equal(frame.success, true, queued.error);
  assert.equal(queued.queued, true);
  state.enabled = false; state.generation++;
  f.host.disableAutopilotForAcpOff(state.generation);
  state.enabled = true;
  f.release(0);
  assert.equal((await first).ok, true, 'the running work can finish');
  await waitFor(async () => (await f.read(childId)).json.followUps.recent?.some(item =>
    item.messageId === queued.messageId && item.state === 'failed' && item.delivery === 'not-dispatched'),
  'the queued follow-up did not retire');
  assert.deepEqual(f.turns.map(turn => turn.text), ['running work']);
});

test("an Autopilot follow-up stays queued across ordinary grant revocation", async t => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: 'running work' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId })).json.children[0].childId;
  const previous = f.host.readAutopilotMode({ conversationId: f.threadId }).json;
  assert.equal(f.host.setAutopilotMode({ conversationId: f.threadId, enabled: true, allowAll: true,
    choices: [], expectedRevision: previous.revision }).ok, true);
  const connection = { hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {}, readThread: async () => null };
  const frame = await coreIngress(connection, { id: 'autopilot-retained', method: 'item/tool/call', params: {
    namespace: 'codex_app', tool: 'acp_autopilot', threadId: f.threadId, turnId: 'turn-1',
    callId: 'autopilot-retained', arguments: { action: 'send', child_id: childId, message: 'continue queued work' },
  } }, (origin, value, witnesses) => dispatchNative(f.host, origin, value, witnesses));
  const queued = JSON.parse(frame.contentItems[0].text);
  assert.equal(frame.success, true, queued.error);
  assert.equal(queued.queued, true);
  assert.equal((await f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId, turnId: 'turn-1' })).ok, true);
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, 'the retained Autopilot follow-up did not dispatch');
  assert.equal(f.turns[1].text, 'continue queued work');
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps.recent?.some(item =>
    item.messageId === queued.messageId && item.state === 'delivered'), 'the retained follow-up did not settle');
});

test("an empty committed grant retires a queued Autopilot follow-up", async t => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: 'running work' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId })).json.children[0].childId;
  const previous = f.host.readAutopilotMode({ conversationId: f.threadId }).json;
  assert.equal(f.host.setAutopilotMode({ conversationId: f.threadId, enabled: true, allowAll: true,
    choices: [], expectedRevision: previous.revision }).ok, true);
  const connection = { hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {}, readThread: async () => null };
  const frame = await coreIngress(connection, { id: 'autopilot-empty-grant', method: 'item/tool/call', params: {
    namespace: 'codex_app', tool: 'acp_autopilot', threadId: f.threadId, turnId: 'turn-1',
    callId: 'autopilot-empty-grant', arguments: { action: 'send', child_id: childId, message: 'must not dispatch' },
  } }, (origin, value, witnesses) => dispatchNative(f.host, origin, value, witnesses));
  const queued = JSON.parse(frame.contentItems[0].text);
  assert.equal(frame.success, true, queued.error);
  assert.equal(queued.queued, true);
  const empty = { conversationId: f.threadId, agentKinds: [], agentConfigs: [] };
  const prepared = await f.host.prepareGrant(empty);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await f.host.grantCommit({ ...empty, threadId: f.threadId, turnId: 'turn-2',
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  f.release(0);
  assert.equal((await first).ok, true, 'already-running work can finish');
  await waitFor(async () => (await f.read(childId)).json.followUps.recent?.some(item =>
    item.messageId === queued.messageId && item.state === 'failed' && item.delivery === 'not-dispatched'),
  'the queued follow-up did not retire');
  assert.deepEqual(f.turns.map(turn => turn.text), ['running work']);
});

test("simultaneous follow-ups preserve order and enforce the queue limit", async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: "held turn" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const messages = Array.from({ length: 33 }, (_, index) => `queued-${index}`);
  const results = await Promise.all(messages.map(message => f.send({ childId, message })));
  assert.ok(results.slice(0, 32).every(result => result.ok && result.json.queued));
  assert.equal(results[32].ok, false);
  assert.equal(results[32].code, "follow_up_queue_full");
  const view = (await f.read(childId)).json.followUps;
  assert.equal(view.queueLength, 32);
  assert.deepEqual(view.items.map(item => item.text), messages.slice(0, 32));
  assert.equal(new Set(view.messageIds).size, 32);
  const rejectedIntentId = 'queue-rejection-check';
  const denied = await f.send({ childId, intentId: rejectedIntentId, message: 'extra follow-up' });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'follow_up_queue_full');
  assert.match(denied.error, /too many follow-ups are queued/);
  const rejectedIntent = await f.host.codexRead(f.source({ intentId: rejectedIntentId }));
  assert.equal(rejectedIntent.ok, true);
  assert.equal(rejectedIntent.json.intent.state, 'settled');
  assert.equal(rejectedIntent.json.intent.contactPossible, false);
  assert.equal(rejectedIntent.json.intent.receipt.code, 'follow_up_queue_full');
  const replayedRefusal = await f.send({ childId, intentId: rejectedIntentId, message: 'extra follow-up' });
  assert.equal(replayedRefusal.ok, false);
  assert.equal(replayedRefusal.code, 'follow_up_queue_full');
  f.release(0);
  await first;
});

test("a recent follow-up retains the original text length when truncated", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "held for long text" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const text = "a".repeat(3999) + "😀" + "tail";
  const queued = await f.send({ childId, message: text });
  assert.equal(queued.ok, true, queued.error);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the long follow-up did not start");
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === "delivered"), "follow-up did not settle");
  const row = (await f.read(childId)).json.followUps.recent.find(item => item.messageId === queued.json.messageId);
  assert.equal(row.text, "a".repeat(3999) + "😀");
  assert.equal(row.textBytes, Buffer.byteLength(text));
  assert.equal(row.textComplete, false);
});

test("recent follow-up history keeps only the latest sixteen items", async (t) => {
  const messages = Array.from({ length: 17 }, (_, index) => `recent-${index}`);
  const f = await fixture(t, { instantTexts: messages });
  const first = f.send({ message: "held before recent history" });
  await waitFor(() => f.turns.length === 1, "the initial prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const accepted = [];
  for (const message of messages) accepted.push(await f.send({ childId, message }));
  f.release(0);
  await first;
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return f.turns.length === 18 && view?.recent?.length === 16 &&
      view.recent.some(row => row.messageId === accepted[16].json.messageId && row.state === "delivered");
  }, "recent history did not settle");
  const recent = (await f.read(childId)).json.followUps.recent;
  assert.equal(recent.length, 16);
  assert.equal(recent.some(row => row.messageId === accepted[0].json.messageId), false);
  assert.equal(recent.some(row => row.messageId === accepted[16].json.messageId), true);
});

test("explicit settled completion waits for a busy queued follow-up to finish", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "settled first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const follow = f.send({ childId, message: "settled queued", completion: "settled" });
  await waitFor(async () => (await f.read(childId)).json.followUps?.queueLength === 1,
    "the follow-up was not queued");
  const pending = () => Promise.race([follow.then(() => false), new Promise(resolve => setTimeout(() => resolve(true), 20))]);
  assert.equal(await pending(), true, "the queued request must not return before its turn starts");
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued prompt did not start");
  assert.equal(await pending(), true, "settled completion waits for the queued provider turn");
  f.release(1);
  assert.equal((await follow).ok, true);
});

test("explicit dispatch completion waits for the queued prompt's local write", async (t) => {
  const f = await fixture(t, { journal: true, localWriteFirst: true });
  const first = f.send({ message: "dispatch first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const follow = f.send({ childId, message: "dispatch queued", completion: "dispatch", intentId: "queued_dispatch" });
  await waitFor(async () => (await f.read(childId)).json.followUps?.queueLength === 1, "the dispatch was not queued");
  assert.equal(await Promise.race([follow.then(() => false), new Promise(resolve => setTimeout(() => resolve(true), 20))]), true);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued dispatch did not start");
  const receipt = await follow;
  assert.equal(receipt.ok, true, receipt.error);
  assert.equal(receipt.json.delivery, "local-write-complete");
  assert.match(receipt.json.report, /provider receipt is unconfirmed/);
  assert.equal(receipt.json.display.title, "Message written for Test Agent");
  f.release(1);
});

test("accepted completion promptly reports an unconfirmed write without claiming delivery", async (t) => {
  const f = await fixture(t, { localWriteFirst: true, localWriteDelayMs: 600, ackTimeoutMs: 5000 });
  const first = f.send({ message: "slow writer initial" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  f.release(0);
  const initial = await first;
  const started = Date.now();
  const accepted = await f.send({ childId: initial.json.childId, message: "slow local write", completion: "accepted" });
  assert.equal(accepted.ok, true, accepted.error);
  assert.equal(accepted.json.delivery, "invoked-unconfirmed");
  assert.equal(accepted.json.localWriteConfirmed, false);
  assert.equal(accepted.json.uncertain, true);
  assert.match(accepted.json.report, /delivery is unconfirmed/);
  assert.equal(accepted.json.display.title, "Delivery unconfirmed for Test Agent");
  assert.ok(Date.now() - started < 1000, "accepted receipt must not wait for the long adapter timeout");
  await waitFor(async () => (await f.read(initial.json.childId)).json.child.activity.some(row =>
    row.messageId === accepted.json.messageId && row.stage === "local-write-complete"),
    "the retained follow-up never reached its local write");
  f.release(1);
});

test("an immediately completed accepted intent publishes invocation before settlement", async (t) => {
  const f = await fixture(t, { journal: true, instantTexts: ["instant follow-up"] });
  const first = f.send({ message: "before instant" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  f.release(0);
  const initial = await first;
  const followed = await f.send({ childId: initial.json.childId, intentId: "instant_followup",
    message: "instant follow-up", completion: "accepted" });
  assert.equal(followed.ok, true, followed.error);
  // Publication may take longer than the bounded acknowledgement window even
  // when the adapter returns immediately; an uncertain receipt is truthful.
  assert.ok(["response-observed", "invoked-unconfirmed"].includes(followed.json.delivery));
  assert.equal(followed.json.uncertain, followed.json.delivery === "invoked-unconfirmed");
  await waitFor(async () => (await f.read(initial.json.childId)).json.child.activity.some(row =>
    row.messageId === followed.json.messageId && row.stage === "complete"), "the instant follow-up did not settle");
  await waitFor(async () => (await f.read(initial.json.childId)).json.followUps?.recent?.some(row =>
    row.messageId === followed.json.messageId && row.state === "delivered"),
    "the accepted overlay did not reflect the completed follow-up");
  const replay = await f.send({ childId: initial.json.childId, intentId: "instant_followup",
    message: "instant follow-up", completion: "accepted" });
  assert.equal(replay.ok, true, replay.error);
  assert.equal(f.promptCalls(), 2, "retrying the settled intent must not invoke the provider again");
});

test("a failed queued invocation retains uncertain delivery across restart", async (t) => {
  const f = await fixture(t, { failTexts: ["may-have-run"] });
  const first = f.send({ message: "before failure" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "may-have-run" });
  assert.equal(queued.ok, true);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued prompt did not start");
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent?.some(row =>
    row.messageId === queued.json.messageId && row.state === "failed" && row.delivery === "uncertain"),
    "the failed invocation was not reported as uncertain");
  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-followup-failure-restart-"));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  const recovered = (await restarted.read({ conversationId: f.threadId, childId })).json.followUps.recent
    .find(row => row.messageId === queued.json.messageId);
  assert.equal(recovered.delivery, "uncertain");
  assert.equal(recovered.text, "may-have-run");
});

test("a proven pre-write refusal is reported as not dispatched for an accepted follow-up", async t => {
  const f = await fixture(t, { journal: true, preWriteRefuseTexts: ["not sent"] });
  const first = f.send({ message: "first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  f.release(0);
  const initial = await first;
  const childId = initial.json.childId;
  const followed = await f.send({ childId, message: "not sent", completion: "accepted" });
  assert.equal(followed.ok, true);
  await waitFor(() => f.turns.length === 2, "the follow-up did not start");
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent?.some(row =>
    row.messageId === followed.json.messageId && row.state === "failed" && row.delivery === "not-dispatched"),
  "the proven pre-write refusal was not reported");
  const child = (await f.read(childId)).json.child;
  assert.equal(child.status, "running");
  assert.equal(child.lastFailure.diagnostic.reason, "PROMPT_PRE_WRITE_REFUSED");
  assert.equal(f.promptCalls(), 2, "the refused follow-up is not replayed");
});

test("a queue failure retains its text if the transcript write also fails", async (t) => {
  let paused = false;
  const f = await fixture(t, { rejectTranscriptText: "preserve failed message", pausePolicy: () => ({ ok: true,
    present: true, policy: { schemaVersion: 1, pausedKinds: paused ? ["test-agent"] : [], allowedTuples: {} } }) });
  const first = f.send({ message: "before transcript failure" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "preserve failed message" });
  assert.equal(queued.ok, true, queued.error);
  paused = true;
  f.release(0);
  await first;
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent?.some(row =>
    row.messageId === queued.json.messageId && row.state === "failed"), "the failed queue item was not exposed");
  const recordPath = path.join(f.rootDir, "follow-up-queues", childId, `${queued.json.messageId}.json`);
  assert.equal(JSON.parse(await fs.readFile(recordPath, "utf8")).text, "preserve failed message");
  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-followup-transcript-restart-"));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  const read = await restarted.read({ conversationId: f.threadId, childId });
  // A refused prompt is recovered as a retained draft, never as a transcript prompt.
  assert.equal(read.json.child.messages.some((row) => row.messageId === queued.json.messageId), false);
  assert.equal(read.json.followUps.recent.find((row) => row.messageId === queued.json.messageId)?.text, "preserve failed message");
  assert.equal(read.json.followUps.recent.find(row => row.messageId === queued.json.messageId).delivery, "not-dispatched");
});

test("an idle follow-up keeps the settled path and never enters the queue", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "idle first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  f.release(0);
  const made = await first;
  assert.equal(made.ok, true, made.error);
  assert.equal(made.json.queued, undefined);

  const follow = f.send({ childId: made.json.childId, message: "idle follow-up" });
  await waitFor(() => f.turns.length === 2, "the idle follow-up did not reach the adapter");
  const beforeRelease = await Promise.race([
    follow.then(() => "settled"),
    new Promise(resolve => setTimeout(() => resolve("pending"), 20)),
  ]);
  assert.equal(beforeRelease, "pending", "an idle follow-up must remain settled until its reply");
  f.release(1);
  const result = await follow;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.queued, undefined);
  const child = (await f.read(made.json.childId)).json;
  assert.equal(child.followUps, undefined);
  assert.equal(child.child.lastActivity.stage, "complete");
});

test("a revoked turn grant fails the queued tail without a provider prompt or replay", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "authority first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "must not dispatch" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);

  const revoked = await f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId,
    turnId: "turn-1" });
  assert.equal(revoked.ok, true, revoked.error);
  f.release(0);
  const firstResult = await first;
  assert.equal(firstResult.ok, true);

  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(item => item.messageId === queued.json.messageId && item.state === "failed");
  }, "the queued follow-up was not failed after grant revocation");
  assert.equal(f.turns.length, 1, "a revoked queued follow-up must never reach the adapter");
  const { child, followUps } = (await f.read(childId)).json;
  assert.ok(!child.messages.some(message => message.messageId === queued.json.messageId),
    "the refused draft stays out of the provider transcript");
  const refusal = followUps.recent.find(item => item.messageId === queued.json.messageId);
  assert.equal(refusal?.state, "failed");
  assert.equal(refusal?.delivery, "not-dispatched");
  assert.ok(!child.activity.some(event => event.messageId === queued.json.messageId &&
    ["adapter-invoked", "local-write-complete", "failed-unconfirmed"].includes(event.stage)),
    "a refused queue item does not create an adapter invocation or a failed provider turn");
});

test("cancelling the child retires queued follow-ups", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "cancel first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "must be cancelled" });
  assert.equal(queued.ok, true, queued.error);
  const cancelling = f.host.cancel({ conversationId: f.threadId, childId });
  f.release(0);
  const cancelled = await cancelling;
  assert.equal(cancelled.ok, true, cancelled.error);
  await first;
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(item => item.messageId === queued.json.messageId && item.state === "failed");
  }, "cancellation did not retire the queued follow-up");
  assert.equal(f.turns.length, 1, "a cancelled queued follow-up must never reach the adapter");
});

test("a failed queued turn prevents later queued messages from overtaking", async (t) => {
  const f = await fixture(t, { failTexts: ["first queued failure"] });
  const first = f.send({ message: "initial" });
  await waitFor(() => f.turns.length === 1, "the initial prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "first queued failure" });
  const later = await f.send({ childId, message: "must not overtake" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(later.ok, true, later.error);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued turn did not start");
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === later.json.messageId && row.state === "failed"), "the queued tail was not failed");
  assert.equal(f.turns.some(turn => turn.text === "must not overtake"), false);
});

test("an adapter that provides steering receives the exact live turn", async (t) => {
  const f = await fixture(t, { steering: true });
  const first = f.send({ message: "steer first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const active = (await f.read(childId)).json.child.messages.findLast(message => message.actor !== "agent");
  const steer = { conversationId: f.threadId, childId, steerTurnMessageId: active.messageId,
    idempotencyKey: "fixture-owner-steering", message: "steer this turn" };
  const steered = await f.host.sendGrantedFollowUp(steer);
  assert.equal(steered.ok, true, steered.error);
  assert.equal(steered.json.promptMessageId, active.messageId);
  assert.equal(steered.json.steered, true);
  assert.equal(steered.json.delivery, "delivered");
  assert.equal(f.turns.length, 1, "steering must not start a second prompt");
  assert.equal(f.steerCalls.length, 1);
  assert.equal(f.steerCalls[0].childId, childId);
  assert.equal(f.steerCalls[0].sessionId, "session-1");
  assert.equal(f.steerCalls[0].jobId, "job-1-0");
  assert.equal(f.steerCalls[0].text, "steer this turn");
  const child = (await f.read(childId)).json.child;
  assert.ok(child.messages.some(message => message.messageId === steered.json.messageId));
  assert.equal(child.activity.filter(event => event.messageId === steered.json.messageId).at(-1).stage,
    "steered");
  const grant = await f.host.codexGrant(f.source({ message: "read capability" }));
  assert.equal(grant.ok, true, grant.error);
  assert.equal(grant.json.dispatchCapabilities.followUps.queue, true);
  assert.deepEqual(grant.json.dispatchCapabilities.followUps.states,
    ["queued", "dispatching", "sending", "sent", "delivered", "failed",
      "interrupted-not-dispatched", "interrupted-uncertain"]);
  assert.equal(grant.json.dispatchCapabilities.followUps.idleCompletion, "settled");
  assert.equal(grant.json.dispatchCapabilities.followUps.steering, true);
  assert.deepEqual(grant.json.dispatchCapabilities.followUps.steeringKinds, ["test-agent"]);
  f.release(0);
  assert.equal((await first).ok, true);
});


test("a queued intent keeps the message identity its receipt advertised", async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ intentId: "queue_intent_first", message: "intent first" });
  await waitFor(() => f.turns.length === 1, "the intent first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, intentId: "queue_intent_second", message: "intent second" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, "the intent queued follow-up was not dispatched");
  f.release(1);
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(item => item.messageId === queued.json.messageId && item.state === "delivered");
  }, "the intent queued follow-up did not settle");
  const child = (await f.read(childId)).json.child;
  assert.ok(child.messages.some(message => message.messageId === queued.json.messageId &&
    message.text === "intent second"), "the advertised messageId is the durable prompt identity");
  const intent = await f.host.codexRead(f.source({ intentId: "queue_intent_second" }));
  assert.equal(intent.ok, true, intent.error);
  assert.equal(intent.json.intent.promptMessageId, queued.json.messageId);
});


test("an owner follow-up returns a local accepted receipt before the model turn settles", async (t) => {
  const f = await fixture(t, { localWriteFirst: true, defaultFollowUpCompletion: "accepted" });
  const base = { conversationId: f.threadId, agentKind: "test-agent", agentConfig: config,
    targetMode: "read-only", acknowledgedDirectBranch: false };
  const initialGrant = await f.host.commitOwnerDirectSend({ ...base, message: "owner initial" });
  assert.equal(initialGrant.ok, true, initialGrant.error);
  const initialPending = f.host.send({ ...base, message: "owner initial",
    ownerDirectToken: initialGrant.json.ownerDirectToken });
  await waitFor(() => f.turns.length === 1, "the owner initial prompt did not reach the adapter");
  f.release(0);
  const initial = await initialPending;
  assert.equal(initial.ok, true, initial.error);
  const childId = initial.json.childId;
  const readinessBefore = f.readinessCalls();
  const follow = { ...base, childId, message: "owner accepted follow-up" };
  const followGrant = await f.host.commitOwnerDirectSend(follow);
  assert.equal(followGrant.ok, true, followGrant.error);
  const startedAt = Date.now();
  const accepted = await f.host.send({ ...follow, ownerDirectToken: followGrant.json.ownerDirectToken });
  const elapsed = Date.now() - startedAt;
  assert.equal(accepted.ok, true, accepted.error);
  assert.equal(accepted.json.completion, "accepted");
  assert.equal(accepted.json.settled, undefined);
  assert.equal(accepted.json.accepted, true);
  assert.equal(accepted.json.delivery, "local-write-complete");
  assert.equal(accepted.json.status, "running");
  assert.ok(elapsed < 500, `owner accepted follow-up blocked for ${elapsed}ms`);
  assert.equal(f.readinessCalls(), readinessBefore, "the live session readiness was reused");
  assert.equal(f.turns.length, 2, "the follow-up turn is still held by the fixture");
  f.release(1);
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(item => item.messageId === accepted.json.messageId && item.state === "delivered");
  }, "the accepted owner follow-up did not settle");
});

test("an accepted owner follow-up is recoverable when interrupted before its receipt", async (t) => {
  const f = await fixture(t, { defaultFollowUpCompletion: "accepted", ackTimeoutMs: 5000 });
  const base = { conversationId: f.threadId, agentKind: "test-agent", agentConfig: config,
    targetMode: "read-only", acknowledgedDirectBranch: false };
  const initialGrant = await f.host.commitOwnerDirectSend({ ...base, message: "owner initial" });
  assert.equal(initialGrant.ok, true, initialGrant.error);
  const initialPending = f.host.send({ ...base, message: "owner initial",
    ownerDirectToken: initialGrant.json.ownerDirectToken });
  await waitFor(() => f.turns.length === 1, "the owner initial prompt did not reach the adapter");
  f.release(0);
  const initial = await initialPending;
  assert.equal(initial.ok, true, initial.error);
  const childId = initial.json.childId;
  const pending = f.host.sendGrantedFollowUp({ conversationId: f.threadId, childId,
    message: "accepted owner restart message" });
  await waitFor(() => f.turns.length === 2, "the accepted owner follow-up did not reach the adapter");
  const queueDir = path.join(f.rootDir, "follow-up-queues", childId);
  await waitFor(async () => (await fs.readdir(queueDir).catch(() => []))
    .some((entry) => entry.endsWith(".json")), "the pre-receipt owner intent was not journaled");
  const messageFile = (await fs.readdir(queueDir)).find((entry) => entry.endsWith(".json"));
  const messageId = messageFile.slice(0, -".json".length);
  const journaled = JSON.parse(await fs.readFile(path.join(queueDir, messageFile), "utf8"));
  assert.equal(journaled.text, "accepted owner restart message",
    "the journal holds the exact owner intent before provider contact");
  assert.equal(journaled.state, "dispatching");
  assert.equal(await fs.stat(path.join(queueDir, messageFile)).then(() => true, () => false), true,
    "the exact owner intent is durable before the accepted receipt");
  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-owner-accepted-restart-"));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir,
    storeFactory: options => createChildTaskStore(options) });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  let view = null;
  await waitFor(async () => {
    const result = await restarted.read({ conversationId: f.threadId, childId });
    view = result.json?.followUps ?? null;
    return view !== null && view.recoveryPending !== true;
  }, "restart follow-up recovery did not settle");
  assert.equal(view.queueLength, 0, "the accepted row is not queued for provider dispatch");
  const row = view.recent.find((entry) => entry.messageId === messageId);
  assert.ok(row, "restart recovery keeps the interrupted accepted owner row instead of reporting no items");
  assert.equal(row.state, "interrupted-uncertain");
  assert.equal(row.delivery, "uncertain");
  f.release(1);
  const queued = await pending;
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.messageId, messageId, "the durable row keeps the exact owner message identity");
  await waitFor(() => f.turns.some((turn) => turn.text === "accepted owner restart message"),
    "the accepted owner message reached the original exact session");
});

test("an accepted owner failure settles its admission row instead of leaving it dispatching", async (t) => {
  const f = await fixture(t, { defaultFollowUpCompletion: "accepted", ackTimeoutMs: 100,
    failTexts: ["accepted owner failure"] });
  const base = { conversationId: f.threadId, agentKind: "test-agent", agentConfig: config,
    targetMode: "read-only", acknowledgedDirectBranch: false };
  const initialGrant = await f.host.commitOwnerDirectSend({ ...base, message: "owner initial" });
  assert.equal(initialGrant.ok, true, initialGrant.error);
  const initialPending = f.host.send({ ...base, message: "owner initial",
    ownerDirectToken: initialGrant.json.ownerDirectToken });
  await waitFor(() => f.turns.length === 1, "the owner initial prompt did not reach the adapter");
  f.release(0);
  const initial = await initialPending;
  assert.equal(initial.ok, true, initial.error);
  const childId = initial.json.childId;
  const failed = f.host.sendGrantedFollowUp({ conversationId: f.threadId, childId,
    message: "accepted owner failure" });
  await waitFor(() => f.turns.length === 2, "the failing owner follow-up did not reach the adapter");
  f.release(1);
  const failureReceipt = await failed;
  assert.equal(failureReceipt.ok, false);
  await waitFor(async () => {
    const view = (await f.read(childId)).json?.followUps;
    const row = view?.recent?.find((entry) => entry.text === "accepted owner failure");
    return row?.state === "failed" && row?.delivery === "uncertain";
  }, "the unconfirmed accepted failure did not settle its admission row as uncertain");
  const view = (await f.read(childId)).json.followUps;
  const row = view.recent.find((entry) => entry.text === "accepted owner failure");
  assert.notEqual(row.state, "dispatching", "a failed accepted admission cannot remain dispatching");
  const retry = await f.host.sendGrantedFollowUp({ conversationId: f.threadId, childId,
    message: "retry after unconfirmed failure" });
  assert.equal(retry.ok, false, "an unconfirmed admission preserves the retry fence");
  assert.notEqual(retry.code, "intent-conflict");
});

test("an accepted codex follow-up reuses live readiness and records prompt timing", async (t) => {
  const f = await fixture(t, { localWriteFirst: true, defaultFollowUpCompletion: "accepted",
    readinessDelayMs: 120 });
  const first = f.send({ message: "timing initial" });
  await waitFor(() => f.turns.length === 1, "the initial prompt did not reach the adapter");
  f.release(0);
  assert.equal((await first).ok, true);
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const readinessBefore = f.readinessCalls();
  const startedAt = Date.now();
  const accepted = await f.send({ childId, message: "timing follow-up" });
  const elapsed = Date.now() - startedAt;
  assert.equal(accepted.ok, true, accepted.error);
  assert.equal(accepted.json.completion, "accepted");
  assert.equal(accepted.json.accepted, true);
  assert.equal(accepted.json.delivery, "local-write-complete");
  assert.ok(elapsed < 100, `accepted follow-up took ${elapsed}ms with a ${120}ms readiness probe`);
  assert.equal(f.readinessCalls(), readinessBefore, "no fresh adapter readiness ran");
  const timings = (await fs.readFile(path.join(f.rootDir, "route-timings.jsonl"), "utf8"))
    .trim().split("\n").map(JSON.parse);
  assert.ok(timings.some(row => row.stage === "admission-readiness-reused"));
  assert.ok(timings.some(row => row.stage === "prompt-write"));
  assert.ok(timings.some(row => row.stage === "admission-child-read"));
  assert.ok(timings.some(row => row.stage === "admission-target"));
  const freshRows = timings.filter(row => row.stage === "admission-readiness");
  assert.equal(freshRows.length, 1, "only the initial session paid the fresh readiness probe");
  const acceptedTiming = timings.filter(row => row.stage === "admission");
  t.diagnostic(`provider-free timing: accepted follow-up ${elapsed}ms; ` +
    `fresh readiness ${freshRows[0]?.elapsedMs ?? "n/a"}ms; ` +
    `last admission ${acceptedTiming.at(-1)?.elapsedMs ?? "n/a"}ms`);
  f.release(1);
});

test("an observed admission revocation prevents new queued follow-ups", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "active turn" });
  await waitFor(() => f.turns.length === 1, "the initial prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  f.setAdmitted(false);
  const inventory = await f.host.eligibleAgents({ kind: "test-agent" });
  assert.equal(inventory.json.agents.find(row => row.kind === "test-agent").eligible, false);
  const queued = await f.send({ childId, message: "do not queue after revocation" });
  assert.equal(queued.ok, false);
  assert.match(queued.error, /fixture admission revoked/);
  assert.equal(f.promptCalls(), 1, "no new message reached the adapter");
  f.release(0);
  await first;
});

test("a follow-up queued before an observed revocation is not dispatched afterward", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "active turn" });
  await waitFor(() => f.turns.length === 1, "the initial prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "queued before revocation" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  f.setAdmitted(false);
  assert.equal((await f.host.eligibleAgents({ kind: "test-agent" })).json.agents[0].eligible, false);
  f.release(0);
  await first;
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(item => item.messageId === queued.json.messageId &&
      item.state === "failed" && item.delivery === "not-dispatched");
  }, "the queued follow-up did not report its admission refusal");
  assert.equal(f.promptCalls(), 1, "the queued message never reached the adapter");
});

test("an owner follow-up honors an observed admission revocation", async (t) => {
  const f = await fixture(t);
  const base = { conversationId: f.threadId, agentKind: "test-agent", agentConfig: config,
    targetMode: "read-only", acknowledgedDirectBranch: false };
  const initialGrant = await f.host.commitOwnerDirectSend({ ...base, message: "owner initial" });
  assert.equal(initialGrant.ok, true, initialGrant.error);
  const pending = f.host.send({ ...base, message: "owner initial", ownerDirectToken: initialGrant.json.ownerDirectToken });
  await waitFor(() => f.turns.length === 1, "the owner initial prompt did not reach the adapter");
  f.release(0);
  const initial = await pending;
  f.setAdmitted(false);
  await f.host.eligibleAgents({ kind: "test-agent" });
  const follow = await f.host.commitOwnerDirectSend({ ...base, childId: initial.json.childId, message: "owner follow-up" });
  assert.equal(follow.ok, false);
  assert.match(follow.error, /fixture admission revoked/);
  assert.equal(f.promptCalls(), 1);
});

test("a stale successful readiness check cannot erase a newer observed revocation", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "initial turn" });
  await waitFor(() => f.turns.length === 1, "the initial prompt did not reach the adapter");
  f.release(0);
  const initial = await first;
  const held = f.holdNextReadiness();
  const olderCheck = f.host.eligibleAgents({ kind: "test-agent" });
  await held.started;
  f.setAdmitted(false);
  const newerCheck = await f.host.commitOwnerDirectSend({ conversationId: f.threadId,
    agentKind: "test-agent", agentConfig: config, targetMode: "read-only",
    acknowledgedDirectBranch: false, message: "new session probe" });
  assert.equal(newerCheck.ok, false);
  held.release();
  await olderCheck;
  const follow = await f.send({ childId: initial.json.childId, message: "follow-up after revocation" });
  assert.equal(follow.ok, false);
  assert.match(follow.error, /fixture admission revoked/);
  assert.equal(f.promptCalls(), 1);
});

test("catalog refresh alone does not block a session whose runtime is still verified", async (t) => {
  const f = await fixture(t, { defaultFollowUpCompletion: "accepted", localWriteFirst: true });
  const first = f.send({ message: "initial turn" });
  await waitFor(() => f.turns.length === 1, "the initial prompt did not reach the adapter");
  f.release(0);
  const initial = await first;
  f.setDiscoveryRequired(true);
  await f.host.eligibleAgents({ kind: "test-agent" });
  const beforeFollowUp = f.readinessCalls();
  const follow = await f.send({ childId: initial.json.childId, message: "continue existing session" });
  assert.equal(follow.ok, true, follow.error);
  assert.equal(f.readinessCalls(), beforeFollowUp, "the live session does not repeat discovery");
  f.release(1);
});

test("a queued record survives restart as interrupted, not-dispatched text", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "restart first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "preserve this text after restart" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);

  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-responsive-restart-"));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  const read = await restarted.read({ conversationId: f.threadId, childId });
  assert.equal(read.ok, true, read.error);
  const item = read.json.followUps?.recent?.find(row => row.messageId === queued.json.messageId);
  assert.ok(item, "the restarted host reports the accepted queue item");
  assert.equal(item.state, "interrupted-not-dispatched");
  assert.equal(item.delivery, "not-dispatched");
  assert.equal(item.text, "preserve this text after restart");
  assert.equal(item.messageId, queued.json.messageId);
  assert.deepEqual(read.json.followUps.recentMessageIds, [queued.json.messageId]);
  assert.ok(read.json.child.messages.some(message => message.messageId === queued.json.messageId &&
    message.text === "preserve this text after restart"));
  assert.equal(read.json.child.activity.filter(event => event.messageId === queued.json.messageId).at(-1).stage,
    "failed-unconfirmed");
  const listed = await restarted.list({ conversationId: f.threadId, sessionState: "all" });
  const listedChild = listed.json.children.find(child => child.childId === childId);
  assert.equal(listedChild.followUps.state, "interrupted-not-dispatched");
  assert.ok(listedChild.followUps.recent >= 1);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the original host did not dispatch after release");
  f.release(1);
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(item => item.messageId === queued.json.messageId && item.state === "delivered");
  }, "the original host queue did not settle");
});

test("a second live host cannot recover or overwrite the first host's queued message", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "owner host first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "owned queued message" });
  assert.equal(queued.ok, true, queued.error);
  const recordPath = path.join(f.rootDir, "follow-up-queues", childId, `${queued.json.messageId}.json`);
  const original = await fs.readFile(recordPath);
  const other = createAcpChildTaskHost({ rootDir: f.rootDir, storeFactory: createChildTaskStore });
  try {
    const read = await other.read({ conversationId: f.threadId, childId });
    assert.equal(read.ok, true, read.error);
    assert.equal(read.json.followUps.journalError, "follow-up-queue-owned-by-another-host");
    assert.deepEqual(await fs.readFile(recordPath), original, "the live owner's queue record stays unchanged");
    assert.equal(read.json.child.status, "running", "the other host must not fence the live session as an orphan");
  } finally { await other.shutdown().catch(() => {}); }
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, "the owning host did not dispatch its queue");
  f.release(1);
});

test("a recycled PID does not keep a stale queue owner alive", async (t) => {
  const f = await fixture(t);
  const stat = await fs.lstat(f.rootDir);
  const systemBootId = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  await fs.writeFile(path.join(f.rootDir, "follow-up-queue-owner.json"), JSON.stringify({
    schema: 1, pid: process.pid, bootId: "old-host", rootIdentity: `${stat.dev}:${stat.ino}`,
    processStart: "0", systemBootId, startedAt: new Date().toISOString(),
  }));
  const first = f.send({ message: "take over stale owner" });
  await waitFor(() => f.turns.length === 1, "a reused PID blocked the new host");
  f.release(0);
  assert.equal((await first).ok, true);
});

test("the first session creates a missing private host state root", async (t) => {
  const f = await fixture(t);
  await fs.rm(f.rootDir, { recursive: true, force: true });
  const first = f.send({ message: "first session in a new state root" });
  await waitFor(() => f.turns.length === 1, "the first session did not start");
  f.release(0);
  assert.equal((await first).ok, true);
  assert.ok((await fs.lstat(f.rootDir)).isDirectory());
});

test("a failed queue persistence is never acknowledged as queued", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "persistence first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queueDir = path.join(f.rootDir, "follow-up-queues");
  await fs.mkdir(queueDir, { recursive: true });
  await fs.writeFile(path.join(queueDir, childId), "not a directory");
  const promptsBefore = f.promptCalls();
  const refused = await f.send({ childId, message: "must not be acknowledged" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "follow_up_queue_persistence_failed");
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(f.promptCalls(), promptsBefore, "a persistence failure never reached the adapter");
  f.release(0);
  await first;
});

test("a queue identity appearing during publication is never overwritten or dispatched", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "active before identity collision" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId })).json.children[0].childId;
  const directory = path.join(f.rootDir, "follow-up-queues", childId);
  const originalLink = fs.link;
  const existing = Buffer.from("existing durable record");
  let collidedPath = null;
  fs.link = async (source, target) => {
    if (path.dirname(target) === directory && target.endsWith(".json") && collidedPath === null) {
      collidedPath = target;
      await fs.writeFile(target, existing, { flag: "wx" });
    }
    return originalLink(source, target);
  };
  try {
    const refused = await f.send({ childId, message: "must not overwrite the record" });
    assert.equal(refused.ok, false);
    assert.equal(refused.delivery, "not-dispatched");
    assert.ok(collidedPath);
    assert.deepEqual(await fs.readFile(collidedPath), existing);
    assert.equal(f.turns.length, 1, "the conflicting follow-up did not reach the adapter");
  } finally {
    fs.link = originalLink;
    f.release(0);
    await first;
  }
});

test("shutdown retains queue ownership when a queued retirement cannot be persisted", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "active during shutdown" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "must retire durably" });
  assert.equal(queued.ok, true, queued.error);
  const record = path.join(f.rootDir, "follow-up-queues", childId, `${queued.json.messageId}.json`);
  await fs.writeFile(record, "broken queue record");
  const stopping = f.host.shutdown({ deadlineMs: 5000 });
  f.release(0);
  await first;
  const outcome = await stopping;
  assert.equal(outcome.confirmedEmpty, false);
  assert.equal(outcome.queueOwnershipReleased, false);
});

test("an ordinary drain retains ownership when retirement fails", async (t) => {
  let paused = false;
  const f = await fixture(t, { pausePolicy: () => ({ ok: true, present: true,
    policy: { schemaVersion: 1, pausedKinds: paused ? ["test-agent"] : [], allowedTuples: {} } }) });
  const first = f.send({ message: "active before ordinary drain" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId })).json.children[0].childId;
  const queued = await f.send({ childId, message: "first queued message" });
  const tail = await f.send({ childId, message: "tail with unreadable retirement" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(tail.ok, true, tail.error);
  const record = path.join(f.rootDir, "follow-up-queues", childId, `${tail.json.messageId}.json`);
  const originalRecord = await fs.readFile(record);
  await fs.writeFile(record, "broken queue record");
  paused = true;
  f.release(0);
  await first;
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent?.some(
    item => item.messageId === tail.json.messageId && item.state === "failed"),
  "the queue tail was not retired in memory");
  const outcome = await f.host.shutdown({ deadlineMs: 5000 });
  assert.equal(outcome.confirmedEmpty, false);
  assert.equal(outcome.queueOwnershipReleased, false);
  assert.equal(f.turns.length, 1, "the paused messages were not dispatched");
  await fs.writeFile(record, originalRecord);
  const retried = await f.host.shutdown({ deadlineMs: 5000 });
  assert.equal(retried.confirmedEmpty, true, "retirement is retried after the durable record is available");
  assert.equal(retried.queueOwnershipReleased, true);
});

test("shutdown retires queued follow-ups without dispatching them", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "active before shutdown" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "queued during shutdown" });
  assert.equal(queued.ok, true, queued.error);
  const stopping = f.host.shutdown({ deadlineMs: 5000 });
  f.release(0);
  await first;
  const outcome = await stopping;
  assert.equal(outcome.confirmedEmpty, true);
  const view = (await f.host.read({ conversationId: f.threadId, childId })).json.followUps;
  const retired = view.recent.find(row => row.messageId === queued.json.messageId);
  assert.equal(retired.delivery, "not-dispatched");
  assert.equal(f.turns.some(turn => turn.text === "queued during shutdown"), false);
});

test("concurrent same-intent queue retries share one identity and one provider prompt", async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: "idempotent first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const [left, right] = await Promise.all([
    f.send({ childId, intentId: "same_queue_intent", message: "same queued message" }),
    f.send({ childId, intentId: "same_queue_intent", message: "same queued message" }),
  ]);
  assert.equal(left.ok, true, left.error);
  assert.equal(right.ok, true, right.error);
  assert.equal(left.json.messageId, right.json.messageId);
  assert.equal(left.json.intentId, "same_queue_intent");
  assert.equal(right.json.intentId, "same_queue_intent");
  const record = path.join(f.rootDir, "follow-up-queues", childId, `${left.json.messageId}.json`);
  const originalRecord = await fs.readFile(record);
  const conflict = await f.send({ childId, intentId: "same_queue_intent", message: "different payload" });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "intent-conflict");
  assert.deepEqual(await fs.readFile(record), originalRecord, "a replay or conflict must not overwrite the queued record");
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, "the queued intent was not dispatched");
  assert.equal(f.turns.filter(turn => turn.text === "same queued message").length, 1);
  f.release(1);
});


function registerRestartAdapter(host, { onPrompt = () => {} } = {}) {
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test Agent restart",
    admission: { admittedBy: "restart test", roleId: "test-readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "restart test", roleId: "test-readonly", evidence: "fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => ({ sessionId: "restart-session", connectionId: "restart-connection",
      jobId: "restart-job", provider: "test-agent", model: "test-model" }),
    sendMessage: async ({ text }) => {
      onPrompt(text);
      return { messages: [{ messageId: `restart-reply-${text.length}`, actor: "agent", text: "restart reply" }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false, nextJobId: "restart-next" };
    },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
}

test("a restarted host retries a queued intent without a new dispatch", async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: "restart intent first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, intentId: "restart_intent", message: "restart intent message" });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);

  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-responsive-intent-restart-"));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createJournalChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  const restartedPrompts = [];
  registerRestartAdapter(restarted, { onPrompt: text => restartedPrompts.push(text) });
  const selection = { conversationId: f.threadId, agentKinds: ["test-agent"], agentConfigs: [config] };
  const prepared = await restarted.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await restarted.grantCommit({ ...selection, threadId: f.threadId,
    turnId: "turn-1", intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const restartedRead = await restarted.read({ conversationId: f.threadId, childId });
  assert.equal(restartedRead.ok, true, "restarted read: " + restartedRead.error);
  const retried = await restarted.codexSend({
    conversationId: f.threadId, sourceThreadId: f.threadId, sourceTurnId: "turn-1",
    sourceHostId: "local", sourceCallId: "restart-retry", childId,
    intentId: "restart_intent", message: "restart intent message",
  });
  assert.equal(retried.ok, true, retried.error);
  assert.equal(retried.json.messageId, queued.json.messageId);
  assert.equal(retried.json.replay, true);
  assert.equal(retried.json.delivery, "not-dispatched");
  assert.equal(restartedPrompts.length, 0, "a queued intent retry never contacts the provider");
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the original host did not dispatch its queue");
  f.release(1);
});

test("a restarted host reports an in-flight queued dispatch as uncertain without replay", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "uncertain first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "uncertain queued message" });
  assert.equal(queued.ok, true, queued.error);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued dispatch did not start");
  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-responsive-uncertain-restart-"));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  const read = await restarted.read({ conversationId: f.threadId, childId });
  assert.equal(read.ok, true, read.error);
  const item = read.json.followUps?.recent?.find(row => row.messageId === queued.json.messageId);
  assert.ok(item, "the in-flight queue record remains visible");
  assert.equal(item.state, "interrupted-uncertain");
  assert.equal(item.delivery, "uncertain");
  assert.equal(item.text, "uncertain queued message");
  assert.ok(read.json.child.messages.some(message => message.messageId === queued.json.messageId &&
    message.text === "uncertain queued message"));
  f.release(1);
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(row => row.messageId === queued.json.messageId && row.state === "delivered");
  }, "the original host did not settle the uncertain turn");
});

test("a settled queued item leaves no restart replay record", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "settled first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "settled queued message" });
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued dispatch did not start");
  f.release(1);
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(row => row.messageId === queued.json.messageId && row.state === "delivered");
  }, "the queued item did not deliver");
  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-responsive-settled-restart-"));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  const read = await restarted.read({ conversationId: f.threadId, childId });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.json.followUps, undefined, "a settled queue item never reappears as interrupted");
  assert.ok(read.json.child.messages.some(message => message.messageId === queued.json.messageId &&
    message.text === "settled queued message"));
});


test("the real native tool path returns accepted for an idle follow-up", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-responsive-native-"));
  execFileSync("git", ["-C", root, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", "fixture"]);
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: createChildTaskStore,
    defaultFollowUpCompletion: "accepted" });
  t.after(async () => { await host.shutdown().catch(() => {}); await fs.rm(root, { recursive: true, force: true }); });
  const turns = [];
  host.registerAgentAdapter({
    kind: "test-agent", label: "Native Test Agent",
    admission: { admittedBy: "native test", roleId: "test-readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "native test", roleId: "test-readonly", evidence: "fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async () => ({ sessionId: "native-session", connectionId: "native-connection",
      jobId: "native-job-0", provider: "test-agent", model: "test-model" }),
    sendMessage: async request => {
      const turn = { text: request.text, release: null };
      turn.gate = new Promise(resolve => { turn.release = resolve; });
      turns.push(turn);
      await request.onLocalWrite({ method: "session/prompt", completed: true,
        requestId: turns.length, observedAt: new Date().toISOString() });
      await turn.gate;
      return { messages: [{ messageId: `native-reply-${turns.length}`, actor: "agent", text: "native reply" }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false,
        nextJobId: `native-job-${turns.length}` };
    },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const threadId = "01a00000-0000-7000-8000-000000000099";
  const selection = { conversationId: threadId, agentKinds: ["test-agent"], agentConfigs: [config],
    projectRoot: root };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId, turnId: "turn-1",
    intentId: prepared.json.intentId })).ok, true);
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    readThread: async () => ({ id: threadId, cwd: root }), getConversation: () => null, getTurn: () => null };
  let sequence = 0;
  const nativeSend = async argumentsValue => {
    const callId = `native-follow-up-${++sequence}`;
    const frame = await coreIngress(connection, { id: callId, method: "item/tool/call",
      params: { namespace: "codex_app", tool: "acp_send_child_task", threadId, turnId: "turn-1",
        callId, arguments: argumentsValue } }, (origin, value) => dispatchNative(host, origin, value));
    return { frame, body: JSON.parse(frame.contentItems[0].text) };
  };
  const initialPromise = host.codexSend({ conversationId: threadId, sourceThreadId: threadId,
    sourceTurnId: "turn-1", sourceHostId: "local", sourceCallId: "native-initial",
    agentKind: "test-agent", message: "native initial", targetMode: "read-only" });
  await waitFor(() => turns.length === 1, "the native initial prompt did not reach the adapter");
  turns[0].release();
  const initial = await initialPromise;
  assert.equal(initial.ok, true, initial.error);
  const childId = initial.json.childId;
  const follow = await nativeSend({ message: "native accepted follow-up", child_id: childId,
    target_mode: "read-only" });
  assert.equal(follow.frame.success, true, follow.body.error);
  assert.equal(follow.body.completion, "accepted");
  assert.equal(follow.body.accepted, true);
  assert.equal(follow.body.delivery, "local-write-complete");
  assert.ok(follow.body.messageId, "the native receipt carries the durable message identity");
  assert.equal(turns.length, 2, "the native follow-up returned before its turn settled");
  turns[1].release();
  await waitFor(async () => {
    const read = await host.read({ conversationId: threadId, childId });
    return read.json?.child?.lastActivity?.stage === "complete";
  }, "the native follow-up did not settle");
});


test("a writable current-branch follow-up after a commit keeps the same session and its fence", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-responsive-writer-"));
  execFileSync("git", ["-C", root, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", "fixture"]);
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: createChildTaskStore,
    defaultFollowUpCompletion: "accepted" });
  t.after(async () => { await host.shutdown().catch(() => {}); await fs.rm(root, { recursive: true, force: true }); });
  const turns = [];
  const writerRole = { admittedBy: "writer test", roleId: "test-writer", evidence: "fixture" };
  host.registerAgentAdapter({
    kind: "test-agent", label: "Writer Test Agent",
    admission: writerRole, readOnlyRole: writerRole, directBranchRole: writerRole,
    nativeCurrentBranchRole: writerRole,
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async () => ({ sessionId: "writer-session", connectionId: "writer-connection",
      jobId: "writer-job-0", provider: "test-agent", model: "test-model" }),
    sendMessage: async request => {
      const turn = { text: request.text, release: null };
      turn.gate = new Promise(resolve => { turn.release = resolve; });
      assert.equal((await request.verifyCurrentCheckout()).headCommit, head);
      turns.push(turn);
      await request.onLocalWrite({ method: "session/prompt", completed: true,
        requestId: turns.length, observedAt: new Date().toISOString() });
      await turn.gate;
      return { messages: [{ messageId: `writer-reply-${turns.length}`, actor: "agent", text: "writer reply" }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false,
        nextJobId: `writer-job-${turns.length}` };
    },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  host.registerCheckoutWriterProver("test-agent", async ({ checkout }) => ({ verified: true,
    writerId: "fixture-writer", checkoutPath: root, headCommit: checkout.head }));
  const threadId = "writer-parent";
  const writerConfig = { ...config, targetMode: "current-branch" };
  const selection = { conversationId: threadId, agentKinds: ["test-agent"],
    agentConfigs: [writerConfig], projectRoot: root };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId, turnId: "writer-turn",
    intentId: prepared.json.intentId })).ok, true);
  const base = { conversationId: threadId, agentKind: "test-agent", agentConfig: writerConfig,
    targetMode: "current-branch", acknowledgedDirectBranch: true, sourceCheckout: root };
  const initialGrant = await host.commitOwnerDirectSend({ ...base, message: "writer initial" });
  assert.equal(initialGrant.ok, true, initialGrant.error);
  let initialResult;
  const initialPending = host.send({ ...base, message: "writer initial",
    ownerDirectToken: initialGrant.json.ownerDirectToken }).then(result => { initialResult = result; return result; });
  await waitFor(() => turns.length === 1 || initialResult !== undefined,
    "the writable initial prompt did not reach the adapter");
  if (initialResult !== undefined) assert.equal(initialResult.ok, true, initialResult.error);
  turns[0].release();
  const initial = await initialPending;
  assert.equal(initial.ok, true, initial.error);
  const childId = initial.json.childId;
  assert.equal(initial.json.status, "running");
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com",
    "commit", "--allow-empty", "-m", "Advance current branch"], { cwd: root, stdio: "ignore" });
  assert.notEqual(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), head);
  const follow = { ...base, childId, message: "writer accepted follow-up" };
  const followGrant = await host.commitOwnerDirectSend(follow);
  assert.equal(followGrant.ok, true, followGrant.error);
  const accepted = await host.send({ ...follow, ownerDirectToken: followGrant.json.ownerDirectToken });
  assert.equal(accepted.ok, true, accepted.error);
  assert.equal(accepted.json.completion, "accepted");
  assert.equal(accepted.json.accepted, true);
  assert.equal(accepted.json.delivery, "local-write-complete");
  assert.equal(turns.length, 2, "the writable accepted follow-up returned before its turn settled");
  const during = (await host.list({ conversationId: threadId })).json.children
    .find(child => child.childId === childId);
  assert.equal(during.activityState, "working", "the writer operation fence remains held");
  turns[1].release();
  await waitFor(async () => {
    const read = await host.read({ conversationId: threadId, childId });
    return read.json?.child?.lastActivity?.stage === "complete";
  }, "the writable accepted follow-up did not settle");
  execFileSync("git", ["switch", "-c", "different-branch"], { cwd: root, stdio: "ignore" });
  const switched = { ...follow, message: "Follow-up on a different branch" };
  const switchedGrant = await host.commitOwnerDirectSend(switched);
  assert.equal(switchedGrant.ok, true, switchedGrant.error);
  const callsBeforeRefusal = turns.length;
  const refused = await host.send({ ...switched, ownerDirectToken: switchedGrant.json.ownerDirectToken });
  assert.equal(refused.ok, false);
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(turns.length, callsBeforeRefusal);

});


test("native queued follow-ups survive ordinary completion and a later parent turn but not explicit revocation", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-native-revoke-"));
  execFileSync("git", ["-C", root, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", "fixture"]);
  const host = createAcpChildTaskHost({ rootDir: root, storeFactory: createChildTaskStore });
  t.after(async () => { await host.shutdown().catch(() => {}); await fs.rm(root, { recursive: true, force: true }); });
  const turns = [];
  host.registerAgentAdapter({
    kind: "test-agent", label: "Native Revoke Agent",
    admission: { admittedBy: "native revoke", roleId: "test-readonly", evidence: "fixture" },
    readOnlyRole: { admittedBy: "native revoke", roleId: "test-readonly", evidence: "fixture" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async () => ({ sessionId: "native-revoke-session", connectionId: "native-revoke-connection",
      jobId: "native-revoke-job-0", provider: "test-agent", model: "test-model" }),
    sendMessage: async request => {
      const turn = { text: request.text, release: null };
      turn.gate = new Promise(resolve => { turn.release = resolve; });
      turns.push(turn);
      await turn.gate;
      return { messages: [{ messageId: `native-revoke-reply-${turns.length}`, actor: "agent", text: "reply" }],
        turnComplete: true, sessionClosed: false, cleanupComplete: false,
        nextJobId: `native-revoke-job-${turns.length}` };
    },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const threadId = "01a00000-0000-7000-8000-000000000098";
  const selection = { conversationId: threadId, agentKinds: ["test-agent"], agentConfigs: [config],
    projectRoot: root };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId, turnId: "turn-1",
    intentId: prepared.json.intentId })).ok, true);
  const first = host.codexSend({ conversationId: threadId, sourceThreadId: threadId,
    sourceTurnId: "turn-1", sourceHostId: "local", sourceCallId: "native-revoke-first",
    agentKind: "test-agent", message: "native revoke first", targetMode: "read-only" });
  await waitFor(() => turns.length === 1, "the native revoke initial prompt did not start");
  const childId = (await host.list({ conversationId: threadId, sessionState: "all" })).json.children[0].childId;
  const handlers = new Set();
  const connection = { hostId: "local", connection: {}, disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler(handler) { handlers.add(handler); return () => handlers.delete(handler); },
    readThread: async () => ({ id: threadId, cwd: root }), getConversation: () => null, getTurn: () => null };
  const queue = async (callId, message) => {
    const frame = await coreIngress(connection, { id: callId, method: "item/tool/call",
      params: { namespace: "codex_app", tool: "acp_send_child_task", threadId, turnId: "turn-1",
        callId, arguments: { message, child_id: childId } } },
    (origin, value) => dispatchNative(host, origin, value));
    const body = JSON.parse(frame.contentItems[0].text);
    assert.equal(frame.success, true, body.error);
    assert.equal(body.queued, true);
    return body;
  };
  await queue("native-queued-first", "native queued first");
  const later = await queue("native-queued-later", "native queued later");
  for (const handler of handlers) handler({ method: "serverRequest/resolved", params: { requestId: "native-queued-first" } });
  turns[0].release();
  await first;
  await waitFor(() => turns.length === 2, "the queued message did not survive its tool response");
  assert.equal(turns[1].text, "native queued first");
  const settled = await queue("settled-call", "queued before the parent turn settled");
  const revokedItem = await queue("revoked-call", "queued before explicit revocation");
  for (const handler of handlers) handler({ method: "turn/completed", params: { threadId, turn: { id: "turn-1" } } });
  turns[1].release();
  await waitFor(() => turns.length === 3, "ordinary turn completion did not drain the accepted follow-up");
  // The parent moves on to a turn that commits no new ACP selection. That is
  // ordinary settlement: the accepted message keeps its original authority
  // on the same session and scope instead of being refused before contact.
  for (const handler of handlers) handler({ method: "turn/started",
    params: { threadId, turn: { id: "later-parent-turn" } } });
  turns[2].release();
  await waitFor(() => turns.length === 4, "a later parent turn refused the accepted queued follow-up");
  assert.equal(turns[3].text, "queued before the parent turn settled");
  // Explicit revocation still fences a message accepted under the same grant.
  assert.equal(host.revokeGrant({ conversationId: threadId, threadId, turnId: "turn-1" }).ok, true);
  turns[3].release();
  await waitFor(async () => {
    const read = await host.read({ conversationId: threadId, childId });
    const recent = read.json?.followUps?.recent ?? [];
    return recent.some(item => item.messageId === later.messageId && item.state === "delivered") &&
      recent.some(item => item.messageId === settled.messageId && item.state === "delivered") &&
      recent.some(item => item.messageId === revokedItem.messageId &&
        item.state === "failed" && item.delivery === "not-dispatched");
  }, "settlement did not deliver, or explicit revocation did not refuse, the queued items");
  assert.equal(turns.length, 4, "each accepted message is sent once and the revoked one never");
  assert.equal(handlers.size, 0, "turn leases release their notification observers");
});


test("a route paused after queueing fails the queued message without a provider call", async (t) => {
  let paused = false;
  const f = await fixture(t, { pausePolicy: () => ({ ok: true, present: true,
    policy: { schemaVersion: 1, pausedKinds: paused ? ["test-agent"] : [], allowedTuples: {} } }) });
  const first = f.send({ message: "pause first" });
  await waitFor(() => f.turns.length === 1, "the pause first prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message: "paused queued message" });
  assert.equal(queued.ok, true, queued.error);
  paused = true;
  f.release(0);
  await first;
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(item => item.messageId === queued.json.messageId && item.state === "failed");
  }, "the paused queued item was silently dropped");
  assert.equal(f.turns.length, 1, "a route paused after queueing must not reach the adapter");
});


test("the installed host runtime opts follow-ups into accepted completion", async () => {
  const source = await fs.readFile(new URL("./host-runtime.mjs", import.meta.url), "utf8");
  assert.match(source, /defaultFollowUpCompletion:\s*"accepted"/);
});


test("a failed queue persistence with a reserved intent is not acknowledged or replayed", async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: "intent persistence first" });
  await waitFor(() => f.turns.length === 1, "the intent persistence first prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queueDir = path.join(f.rootDir, "follow-up-queues");
  await fs.mkdir(queueDir, { recursive: true });
  await fs.writeFile(path.join(queueDir, childId), "not a directory");
  const promptsBefore = f.promptCalls();
  const refused = await f.send({ childId, intentId: "persist_fail_intent",
    message: "intent must not be acknowledged" });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "follow_up_queue_persistence_failed");
  assert.equal(refused.delivery, "not-dispatched");
  assert.equal(f.promptCalls(), promptsBefore);
  const intent = await f.host.codexRead(f.source({ intentId: "persist_fail_intent" }));
  assert.equal(intent.ok, true, intent.error);
  assert.notEqual(intent.json.intent.state, "settled");
  f.release(0);
  await first;
});

test("a refused queue publication leaves no durable record behind", async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: "orphan record first" });
  await waitFor(() => f.turns.length === 1, "the orphan record first prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queueDir = path.join(f.rootDir, "follow-up-queues", childId);
  const intentDir = path.join(f.rootDir, "send-intents");
  const originalLink = fs.link;
  const originalRename = fs.rename;
  let durableRecord = false;
  let refusedIntentWrite = false;
  // The durable queue record is written before the intent records the
  // publication. A failure in that second write must not leave the first one
  // behind as a record the owner was told was never queued.
  fs.link = async (source, target) => {
    const result = await originalLink(source, target);
    if (path.dirname(target) === queueDir) durableRecord = true;
    return result;
  };
  fs.rename = async (source, target) => {
    if (durableRecord && !refusedIntentWrite && path.dirname(target) === intentDir) {
      refusedIntentWrite = true;
      throw new Error("fixture intent publication failure");
    }
    return originalRename(source, target);
  };
  try {
    const refused = await f.send({ childId, intentId: "orphan_record_intent",
      message: "the orphan record must not survive" });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "follow_up_queue_persistence_failed");
    assert.equal(refused.delivery, "not-dispatched");
    assert.ok(durableRecord, "the fixture did not observe the durable queue record");
    assert.ok(refusedIntentWrite, "the fixture did not interrupt the intent publication");
    const records = await fs.readdir(queueDir).catch(() => []);
    assert.deepEqual(records.filter(entry => entry.endsWith(".json")), [],
      "a refused publication left a durable queue record behind");
    const intent = await f.host.codexRead(f.source({ intentId: "orphan_record_intent" }));
    assert.equal(intent.ok, true, intent.error);
    assert.notEqual(intent.json.intent.state, "settled");
  } finally {
    fs.link = originalLink;
    fs.rename = originalRename;
  }
  f.release(0);
  await first;
});


test("lifecycle timing attributes follow-up spans per child without leaking identifiers", async (t) => {
  const f = await fixture(t, { diagnostics: ["lifecycle-timing"], localWriteFirst: true });
  const makeChild = async (label) => {
    const pending = f.send({ message: label });
    await waitFor(() => f.turns.some(turn => turn.text === label), `the ${label} prompt did not start`);
    f.turns.find(turn => turn.text === label).release();
    const result = await pending;
    assert.equal(result.ok, true, result.error);
    return result.json.childId;
  };
  const firstChild = await makeChild("diagnostic first child");
  const secondChild = await makeChild("diagnostic second child");
  const follow = async (childId, message) => {
    const pending = f.send({ childId, message });
    await waitFor(() => f.turns.some(turn => turn.text === message), `the ${message} prompt did not start`);
    f.turns.find(turn => turn.text === message).release();
    return pending;
  };
  assert.equal((await follow(firstChild, "diagnostic first follow")).ok, true);
  assert.equal((await follow(secondChild, "diagnostic second follow")).ok, true);
  const timing = async childId => {
    const result = await f.host.codexHostDiagnostics(f.source({
      childId, operation: "lifecycle-timing", filters: { key: childId },
    }));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.json.ok, true, result.json.reason);
    return result.json.data.routeStages ?? [];
  };
  const firstStages = await timing(firstChild);
  const secondStages = await timing(secondChild);
  for (const stages of [firstStages, secondStages]) {
    assert.ok(stages.some(stage => stage.stage === "admission-child-read"));
    assert.ok(stages.some(stage => stage.stage === "admission" || stage.stage === "attempt-child-bound"));
    assert.ok(stages.some(stage => stage.stage === "follow-up-binding"));
    assert.ok(stages.some(stage => stage.stage === "prompt-write"), JSON.stringify(stages));
    for (const stage of stages) {
      assert.deepEqual(Object.keys(stage).filter(key => ![
        "at", "stage", "elapsedMs", "attemptId", "agentKind", "adapterPhase",
        "hostCpuMs", "hostEventLoopActiveMs",
      ].includes(key)), []);
      assert.equal(Object.hasOwn(stage, "childRef"), false);
      assert.equal(Object.hasOwn(stage, "childId"), false);
    }
  }
  const firstAttempts = new Set(firstStages.map(stage => stage.attemptId).filter(Boolean));
  const secondAttempts = new Set(secondStages.map(stage => stage.attemptId).filter(Boolean));
  assert.ok(firstAttempts.size > 0 && secondAttempts.size > 0);
  assert.deepEqual([...firstAttempts].filter(id => secondAttempts.has(id)), [],
    "one child's lifecycle timing must not include the other child's attempt");
});


test("child read and list expose truthful per-session follow-up capabilities", async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: "capability child" });
  await waitFor(() => f.turns.length === 1, "the capability child prompt did not start");
  f.release(0);
  const made = await first;
  assert.equal(made.ok, true, made.error);
  const childId = made.json.childId;
  const read = await f.read(childId);
  assert.equal(read.ok, true, read.error);
  assert.deepEqual(read.json.child.followUpCapabilities, {
    schema: 1, queue: true, steering: false,
    states: ["queued", "sending", "sent", "delivered", "failed",
      "interrupted-not-dispatched", "interrupted-uncertain"],
    idleCompletion: "settled", busyCompletion: "accepted",
  });
  const listed = await f.host.list({ conversationId: f.threadId, sessionState: "all" });
  const row = listed.json.children.find(child => child.childId === childId);
  assert.deepEqual(row.followUpCapabilities, read.json.child.followUpCapabilities);
  const inventory = await f.host.eligibleAgents({});
  const agent = inventory.json.agents.find(entry => entry.kind === "test-agent");
  assert.equal(agent.capabilities.followUpQueue, true);
  assert.equal(agent.capabilities.followUpSteering, false);

  const steeringFixture = await fixture(t, { steering: true });
  const steeringFirst = steeringFixture.send({ message: "steering capability child" });
  await waitFor(() => steeringFixture.turns.length === 1,
    "the steering capability child prompt did not start");
  steeringFixture.release(0);
  const steeringMade = await steeringFirst;
  assert.equal(steeringMade.ok, true, steeringMade.error);
  const steeringRead = await steeringFixture.read(steeringMade.json.childId);
  assert.equal(steeringRead.json.child.followUpCapabilities.steering, true);
  const steeringInventory = await steeringFixture.host.eligibleAgents({});
  const steeringAgent = steeringInventory.json.agents.find(entry => entry.kind === "test-agent");
  assert.equal(steeringAgent.capabilities.followUpSteering, true);
});


test("an unconfirmed accepted response is distinguishable from confirmed local write", async (t) => {
  const f = await fixture(t, { defaultFollowUpCompletion: "accepted", ackTimeoutMs: 100 });
  const first = f.send({ message: "unconfirmed first" });
  await waitFor(() => f.turns.length === 1, "the unconfirmed first prompt did not start");
  f.release(0);
  const made = await first;
  assert.equal(made.ok, true, made.error);
  const follow = await f.send({ childId: made.json.childId, message: "unconfirmed follow-up" });
  assert.equal(follow.ok, true, follow.error);
  assert.equal(follow.json.completion, "accepted");
  assert.equal(follow.json.delivery, "invoked-unconfirmed");
  assert.equal(follow.json.uncertain, true);
  assert.equal(follow.json.localWriteConfirmed, false);
  assert.equal(follow.json.providerReceipt, false);
  assert.equal(follow.json.providerAcceptance, false);
  assert.equal(follow.json.messageState, "accepted-unconfirmed");
  assert.equal(typeof follow.json.messageId, "string");
  f.release(1);
  await waitFor(async () => {
    const read = await f.read(made.json.childId);
    return read.json?.followUps?.recent?.some(row => row.messageId === follow.json.messageId &&
      row.state === "delivered");
  }, "the unconfirmed accepted follow-up did not settle");
});

test("the owner-panel route queues against the same exact child", async (t) => {
  const f = await fixture(t);
  const exact = { conversationId: f.threadId, agentKind: "test-agent", agentConfig: config,
    targetMode: "read-only", acknowledgedDirectBranch: false, message: "owner first" };
  const ownerGrant = await f.host.commitOwnerDirectSend(exact);
  assert.equal(ownerGrant.ok, true, ownerGrant.error);
  const first = f.host.send({ ...exact, ownerDirectToken: ownerGrant.json.ownerDirectToken });
  await waitFor(() => f.turns.length === 1, "the owner prompt did not reach the adapter");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;

  const follow = { ...exact, childId, message: "owner follow-up" };
  const followGrant = await f.host.commitOwnerDirectSend(follow);
  assert.equal(followGrant.ok, true, followGrant.error);
  const queued = await f.host.send({ ...follow, ownerDirectToken: followGrant.json.ownerDirectToken });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  assert.equal(f.turns.length, 1);

  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, "the owner queued follow-up was not dispatched");
  assert.equal(f.turns[1].text, "owner follow-up");
  f.release(1);
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(item => item.messageId === queued.json.messageId && item.state === "delivered");
  }, "the owner queued follow-up did not settle");
});

// ---------------------------------------------------------------------------
// Settlement-fence negative controls (C05, C06, C07, C45, C46, C49) and the
// queue-publication crash windows (D04). These drive the real transfer ledger,
// with two ledger boots standing in for two hosts.
// ---------------------------------------------------------------------------
function intentClaim(intentId, overrides = {}) {
  return { parentTaskId: 'parent-task', intentId, childId: `ct_${intentId.replace(/[^A-Za-z0-9]/g, '')}`,
    requestDigest: 'a'.repeat(64), fieldDigests: { message: 'b'.repeat(64) }, ...overrides };
}

async function rewriteIntentFile(rootDir, parentTaskId, intentId, mutate) {
  const file = path.join(rootDir, 'send-intents', `${intentKey(parentTaskId, intentId)}.json`);
  const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  const { integrity, ...body } = parsed;
  mutate(body);
  const digest = value => createHash('sha256').update(value).digest('hex');
  await fs.writeFile(file, JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) }));
}

test('a legacy contact-possible intent never presents a definite non-delivery', () => {
  // An older record can pair contactPossible with delivery "not-dispatched"
  // before the ledger raised its delivery rank. publicView must normalize the
  // pair, and a held receipt must name the only safe next step.
  const view = publicView({ schema: 1, intentId: 'legacy_intent', parentTaskId: 'parent-task',
    state: 'held', delivery: 'not-dispatched', contactPossible: true, dispatcherBootId: 'boot-a',
    receipt: { ok: false, error: 'refused', delivery: 'not-dispatched',
      code: 'follow_up_admission_unavailable' } }, 'held');
  assert.equal(view.delivery, 'uncertain');
  assert.equal(view.receipt.newIntentIdRequired, true);
  assert.equal(view.receipt.delivery, 'not-dispatched');
  // A pre-contact record keeps its exact delivery.
  assert.equal(publicView({ schema: 1, intentId: 'fresh', state: 'preparing',
    delivery: 'not-dispatched', contactPossible: false }, 'read').delivery, 'not-dispatched');
});

test('a lane refusal after a takeover is uncertain and never settles the new dispatcher', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-lane-fence-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const ownerBoot = createChildTransferLedger({ rootDir });
  const newBoot = createChildTransferLedger({ rootDir });
  const claim = intentClaim('lane_takeover');
  assert.equal((await ownerBoot.reserveSendIntent(claim)).role, 'owner');
  assert.equal((await newBoot.reserveSendIntent(claim)).role, 'owner');
  const refusal = { ok: false, error: 'council lane belongs to another child', delivery: 'not-dispatched' };
  const refused = await settleRefusedAdmissionIntent({ transferLedger: ownerBoot,
    parentTaskId: claim.parentTaskId, intentId: claim.intentId, receipt: refusal });
  assert.equal(refused.delivery, 'uncertain');
  assert.equal(refused.intentPersistenceUncertain, true);
  const saved = await newBoot.readSendIntent(claim.parentTaskId, claim.intentId);
  assert.notEqual(saved.state, 'settled', 'a stale host never writes the settlement');
  assert.equal(saved.dispatcherCurrent, true);
  // The real dispatcher can still contact and settle this intent.
  await newBoot.updateSendIntent(claim.parentTaskId, claim.intentId,
    { contactPossible: true, requireCurrentDispatcher: true });
  const delivered = await newBoot.updateSendIntent(claim.parentTaskId, claim.intentId,
    { settled: true, requireCurrentDispatcher: true,
      receipt: { ok: true, delivery: 'response-observed' } });
  assert.equal(delivered.state, 'settled');

  // The same refusal from the current dispatcher settles not-dispatched under
  // the no-contact fence.
  const soloClaim = intentClaim('lane_current');
  await newBoot.reserveSendIntent(soloClaim);
  const soloReceipt = { ok: false, error: 'council lane belongs to another child', delivery: 'not-dispatched' };
  const settledReceipt = await settleRefusedAdmissionIntent({ transferLedger: newBoot,
    parentTaskId: soloClaim.parentTaskId, intentId: soloClaim.intentId, receipt: soloReceipt });
  assert.equal(settledReceipt.delivery, 'not-dispatched');
  const settled = await newBoot.readSendIntent(soloClaim.parentTaskId, soloClaim.intentId);
  assert.equal(settled.state, 'settled');
  assert.equal(settled.receipt.delivery, 'not-dispatched');

  // A concurrent contact marker makes the fenced no-contact settlement a
  // CONFLICT; the refusal becomes uncertain and the intent stays open.
  const contactClaim = intentClaim('lane_contacted');
  await newBoot.reserveSendIntent(contactClaim);
  await newBoot.updateSendIntent(contactClaim.parentTaskId, contactClaim.intentId,
    { contactPossible: true, requireCurrentDispatcher: true });
  const contactedReceipt = { ok: false, error: 'council lane belongs to another child', delivery: 'not-dispatched' };
  const mapped = await settleRefusedAdmissionIntent({ transferLedger: newBoot,
    parentTaskId: contactClaim.parentTaskId, intentId: contactClaim.intentId, receipt: contactedReceipt });
  assert.equal(mapped.delivery, 'uncertain');
  assert.equal(mapped.intentPersistenceUncertain, true);
  const stillOpen = await newBoot.readSendIntent(contactClaim.parentTaskId, contactClaim.intentId);
  assert.notEqual(stillOpen.state, 'settled');
});

test('a lost dispatcher mirrors the durable settlement and never stamps not-dispatched', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-finally-fence-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const ownerBoot = createChildTransferLedger({ rootDir });
  const newBoot = createChildTransferLedger({ rootDir });
  const claim = intentClaim('finally_takeover');
  await ownerBoot.reserveSendIntent(claim);
  await newBoot.reserveSendIntent(claim);
  await newBoot.updateSendIntent(claim.parentTaskId, claim.intentId,
    { contactPossible: true, requireCurrentDispatcher: true });
  const durable = { ok: false, error: 'the agent refused the message', delivery: 'uncertain',
    code: 'follow_up_admission_unavailable' };
  await newBoot.updateSendIntent(claim.parentTaskId, claim.intentId,
    { settled: true, requireCurrentDispatcher: true, receipt: durable });
  const local = { ok: false, error: 'this host lost the lane', delivery: 'not-dispatched' };
  await settleFailedSendIntent({ transferLedger: ownerBoot, parentTaskId: claim.parentTaskId,
    intentId: claim.intentId, sendResult: local, attempted: false });
  assert.equal(local.ok, false);
  assert.equal(local.delivery, 'uncertain');
  assert.equal(local.code, 'follow_up_admission_unavailable');
  assert.equal(local.intentReplay, true);
  const untouched = await newBoot.readSendIntent(claim.parentTaskId, claim.intentId);
  assert.equal(untouched.receipt.code, 'follow_up_admission_unavailable');

  // Current dispatcher without contact: settled not-dispatched under the fence.
  const soloClaim = intentClaim('finally_current');
  await newBoot.reserveSendIntent(soloClaim);
  const soloResult = { ok: false, error: 'send preparation failed', delivery: 'not-dispatched' };
  await settleFailedSendIntent({ transferLedger: newBoot, parentTaskId: soloClaim.parentTaskId,
    intentId: soloClaim.intentId, sendResult: soloResult, attempted: false });
  assert.equal(soloResult.delivery, 'not-dispatched');
  assert.notEqual(soloResult.uncertain, true);
  const solo = await newBoot.readSendIntent(soloClaim.parentTaskId, soloClaim.intentId);
  assert.equal(solo.state, 'settled');
  assert.equal(solo.receipt.delivery, 'not-dispatched');

  // Current dispatcher with a possible contact: held and uncertain, with the
  // receipt naming a new intentId because the old rank cannot be lowered.
  const heldClaim = intentClaim('finally_contacted');
  await newBoot.reserveSendIntent(heldClaim);
  await newBoot.updateSendIntent(heldClaim.parentTaskId, heldClaim.intentId,
    { contactPossible: true, requireCurrentDispatcher: true });
  const heldResult = { ok: false, error: 'proven no-contact locally', delivery: 'not-dispatched' };
  await settleFailedSendIntent({ transferLedger: newBoot, parentTaskId: heldClaim.parentTaskId,
    intentId: heldClaim.intentId, sendResult: heldResult, attempted: false });
  assert.equal(heldResult.delivery, 'uncertain');
  assert.equal(heldResult.uncertain, true);
  assert.equal(heldResult.intentPersistenceUncertain, true);
  const held = await newBoot.readSendIntent(heldClaim.parentTaskId, heldClaim.intentId);
  assert.equal(held.state, 'held');
  assert.equal(held.receipt.newIntentIdRequired, true);
});

test('a stale held write during preparation is refused instead of held under the new dispatcher', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-prepare-fence-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const ownerBoot = createChildTransferLedger({ rootDir });
  const newBoot = createChildTransferLedger({ rootDir });
  const claim = intentClaim('prepare_takeover');
  await ownerBoot.reserveSendIntent(claim);
  await newBoot.reserveSendIntent(claim);
  const receipt = { ok: false, error: 'frozen intent input custody is unavailable',
    delivery: 'not-dispatched', code: 'custody-unavailable' };
  const refusal = await holdRefusedPreparedIntent({ transferLedger: ownerBoot,
    parentTaskId: claim.parentTaskId, intentId: claim.intentId, receipt });
  assert.equal(refusal.ok, false);
  assert.equal(refusal.code, 'intent-settlement-unavailable');
  assert.equal(refusal.delivery, 'uncertain');
  const saved = await newBoot.readSendIntent(claim.parentTaskId, claim.intentId);
  assert.equal(saved.state, 'preparing');
  assert.notEqual(saved.held, true);
  // The current dispatcher still records the hold with the fence in place.
  const soloClaim = intentClaim('prepare_current');
  await newBoot.reserveSendIntent(soloClaim);
  const soloReceipt = { ok: false, error: 'interrupted child publication is retained',
    delivery: 'not-dispatched', code: 'intent-preparation-held' };
  assert.equal(await holdRefusedPreparedIntent({ transferLedger: newBoot,
    parentTaskId: soloClaim.parentTaskId, intentId: soloClaim.intentId, receipt: soloReceipt }), soloReceipt);
  const held = await newBoot.readSendIntent(soloClaim.parentTaskId, soloClaim.intentId);
  assert.equal(held.state, 'held');
  assert.equal(held.receipt.code, 'intent-preparation-held');
});

test('a contacted intent replays before input re-validation and never reports not-dispatched', () => {
  const declared = { message: 'b'.repeat(64), targetMode: 'c'.repeat(64) };
  const contacted = { schema: 1, intentId: 'contacted_replay', childId: 'ct_replay',
    promptMessageId: 'm-replay', state: 'contact-possible', contactPossible: true,
    delivery: 'invoked-unconfirmed', fieldDigests: { message: 'b'.repeat(64), targetMode: 'c'.repeat(64) },
    receipt: null };
  const uncertain = replayContactedSendIntent(contacted, declared);
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.delivery, 'uncertain');
  assert.equal(uncertain.code, 'intent-contact-uncertain');
  // A durable hold is a readable reconciliation state, not an unreadable
  // contact: it replays as intent-held with an unresolved delivery.
  const heldRecord = { ...contacted, state: 'held', held: true };
  const heldReplay = replayContactedSendIntent(heldRecord, declared);
  assert.equal(heldReplay.ok, false);
  assert.equal(heldReplay.code, 'intent-held');
  assert.equal(heldReplay.held, true);
  assert.equal(heldReplay.contactPossible, true);
  assert.equal(heldReplay.uncertain, true);
  assert.notEqual(heldReplay.delivery, 'not-dispatched');
  // A legacy hold that still pairs contactPossible with not-dispatched is
  // normalized, never presented as a safe retry.
  const legacyHeld = replayContactedSendIntent({ ...heldRecord, delivery: 'not-dispatched' }, declared);
  assert.equal(legacyHeld.code, 'intent-held');
  assert.equal(legacyHeld.delivery, 'uncertain');
  // A hold with a durable receipt still replays that receipt.
  const heldReceipt = { ok: false, error: 'the send intent is held', delivery: 'uncertain' };
  assert.deepEqual(replayContactedSendIntent({ ...heldRecord, receipt: heldReceipt }, declared), heldReceipt);
  const settled = { ...contacted, state: 'settled',
    receipt: { ok: true, delivery: 'response-observed', messageId: 'm-replay' } };
  assert.deepEqual(replayContactedSendIntent(settled, declared), settled.receipt);
  const conflict = replayContactedSendIntent(contacted, { ...declared, message: 'd'.repeat(64) });
  assert.equal(conflict.code, 'intent-conflict');
  assert.deepEqual(conflict.fields, ['message']);
  assert.equal(replayContactedSendIntent({ ...contacted, contactPossible: false,
    state: 'preparing' }, declared), null);
});

test('a contacted staged-input intent replays its durable result after the source disappeared', async t => {
  // End-to-end C17: the first owner send stages an input, reserves the intent,
  // and is contacted by the host before the adapter fails to create a session.
  // The staging source is then removed. A replay-only retry must return the
  // durable contacted result instead of refusing the missing input as
  // "not-dispatched", which would invite a duplicate send for a message the
  // host may already have delivered.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acp-staged-input-replay-"));
  const source = path.join(root, "source");
  await fs.mkdir(source);
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await fs.writeFile(path.join(source, "seed.txt"), "baseline input\n");
  await fs.writeFile(path.join(source, "README.md"), "# Fixture\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const stateDir = path.join(root, "state");
  const host = createAcpChildTaskHost({ rootDir: stateDir, storeFactory: createJournalChildTaskStore });
  t.after(async () => {
    await host.shutdown().catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });
  let sessionCreations = 0;
  let promptCalls = 0;
  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fake adapter" };
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test Agent", admission: role, readOnlyRole: role,
    worktreeRole: role, preparedInputs: true,
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1",
      installedVersion: "1", expectedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: config.runtimeRevision,
      catalogRevision: config.catalogRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { sessionCreations += 1; throw new Error("fixture session creation failure"); },
    sendMessage: async () => { promptCalls += 1; throw new Error("no prompt may be sent"); },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const writerConfig = { ...config, targetMode: "isolated-worktree" };
  const base = {
    conversationId: "staged-input-replay-parent",
    agentKind: "test-agent",
    agentConfig: writerConfig,
    targetMode: "isolated-worktree",
    sourceCheckout: source,
    writeScope: { prefixes: ["."] },
    intentId: "staged_input_replay_intent",
    inputs: [{ source: "seed.txt", destination: "seed.txt", purpose: "working-baseline" }],
    message: "Apply the prepared baseline",
  };
  const firstGrant = await host.commitOwnerDirectSend(base);
  assert.equal(firstGrant.ok, true, firstGrant.error);
  const first = await host.send({ ...base, ownerDirectToken: firstGrant.json.ownerDirectToken });
  assert.equal(first.ok, false, "the injected session failure is reported");
  assert.equal(sessionCreations, 1, "the failing session creation was reached");
  assert.equal(promptCalls, 0, "no prompt was written");
  const probe = createChildTransferLedger({ rootDir: stateDir });
  const saved = await probe.readSendIntent(base.conversationId, base.intentId);
  assert.ok(saved, "the intent is durably reserved");
  assert.equal(saved.contactPossible, true, "the host marked the intent contacted before the failure");
  // The staged source is gone; a re-freeze would refuse it.
  await fs.rm(path.join(source, "seed.txt"));
  const retryRequest = { ...base, replayOnly: true };
  const retryGrant = await host.commitOwnerDirectSend(retryRequest);
  assert.equal(retryGrant.ok, true, retryGrant.error);
  const retried = await host.send({ ...retryRequest, ownerDirectToken: retryGrant.json.ownerDirectToken });
  assert.equal(retried.ok, false, "the contacted intent still reports its failure");
  assert.notEqual(retried.delivery, "not-dispatched",
    "a contacted intent is never replayed as a definite non-delivery");
  assert.doesNotMatch(String(retried.error ?? ""), /input preparation failed/,
    "replay happens before input re-validation");
  assert.equal(promptCalls, 0, "the replay never wrote a prompt");
  assert.equal(sessionCreations, 1, "the replay never created a second session");
});

test('a lane conflict during send admission settles the reserved intent without fencing the child', async t => {
  // C05: the lane reservation runs after the intent reserve. A deterministic
  // conflicting lane (another live child holds it) makes reserveOrdinarySend
  // throw in the admission catch; that catch must settle through the fenced
  // helper instead of leaving a reserved intent or touching the child.
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-lane-conflict-"));
  let store = null;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: options => {
    store = createJournalChildTaskStore(options);
    return store;
  } });
  t.after(async () => {
    await host.shutdown().catch(() => {});
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  let promptCalls = 0;
  const role = { admittedBy: "fixture", roleId: "fixture", evidence: "fixture" };
  host.registerAgentAdapter({
    kind: "test-agent", label: "Test Agent", admission: role, readOnlyRole: role,
    readinessCheck: async () => ({ eligible: true, status: "ready", expectedVersion: "1",
      installedVersion: "1", expectedCliVersion: "1", runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision: config.runtimeRevision,
      catalogRevision: config.catalogRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("no session may be created"); },
    sendMessage: async () => { promptCalls += 1; throw new Error("no prompt may be sent"); },
    cancel: async request => ({ cancelled: true, reconciled: true, jobId: request.jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  const parentTaskId = "lane_conflict_parent";
  const seedChild = async (childId, text, extra = {}) => {
    await store.create({ parentTaskId, agentKind: "test-agent", targetMode: "read-only",
      target: "/workspace", modelId: config.modelId, effortId: config.effortId,
      catalogRevision: config.catalogRevision, runtimeRevision: config.runtimeRevision,
      actor: "codex", text, reservedChildId: childId, ...extra });
    await store.setStatus({ childId, status: "running" });
    return (await store.read({ childId })).child;
  };
  const subject = await seedChild("ct_lane_subject", "Continue the investigation", {
    councilAssignment: { role: "investigator", phaseId: "scan", sourceRevision: "rev-one" },
    originTurnId: "turn-lane-seed",
  });
  assert.ok(subject.continuity, "the seeded child carries council continuity");
  // A second child shares the subject's council lineage but is not its
  // ancestor. The lane reservation reads the lineage and refuses it, which is
  // deterministic and leaves the subject's own lane empty beforehand.
  const sibling = await seedChild("ct_lane_sibling", "Parallel investigation", {
    priorContinuity: subject.continuity,
    councilAssignment: { role: "investigator", phaseId: "scan", sourceRevision: "rev-one" },
    originTurnId: "turn-lane-sibling",
  });
  assert.equal(sibling.continuity.lineageId, subject.continuity.lineageId,
    "both seeded children share one lineage");
  const base = { conversationId: parentTaskId, agentKind: "test-agent", agentConfig: config,
    targetMode: "read-only", childId: subject.childId, intentId: "lane_conflict_intent",
    message: "Continue the investigation" };
  const grant = await host.commitOwnerDirectSend(base);
  assert.equal(grant.ok, true, grant.error);
  const result = await host.send({ ...base, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(result.ok, false, "the conflicting lane refuses the send");
  assert.match(String(result.error ?? ""), /lineage/i, "the refusal is the admission lane conflict");
  assert.equal(promptCalls, 0, "the refused send never reached a prompt");
  const after = (await store.read({ childId: subject.childId })).child;
  assert.equal(after.status, "running", "the refused send did not fence or retire the child");
  const probe = createChildTransferLedger({ rootDir });
  const intent = await probe.readSendIntent(parentTaskId, base.intentId);
  assert.ok(intent, "the reserved intent remains for the retry");
  assert.equal(intent.state, "settled", "the admission catch settled the intent");
  assert.ok(intent.receipt, "the settled intent carries the refusal receipt");
  assert.equal(intent.contactPossible, false, "the settlement kept its no-contact proof");
  assert.equal(intent.receipt.intentReplay === true, false, "the first refusal is not a replay");
});

test('queue-publication crash windows resolve exactly once and never replay a published record', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-publish-crash-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const ledger = createChildTransferLedger({ rootDir });
  const writeOnce = async file => fs.writeFile(file, 'queued', { flag: 'wx' });

  // Crash before the marker: nothing durable, the first publisher creates the
  // record and the published mark, and a retry refuses to publish again.
  const first = intentClaim('publish_before_marker');
  await ledger.reserveSendIntent(first);
  const firstRecord = path.join(rootDir, 'queue-record-1.json');
  await ledger.publishQueuedSendIntent(first.parentTaskId, first.intentId, () => writeOnce(firstRecord));
  assert.equal(await fs.readFile(firstRecord, 'utf8'), 'queued');
  let replays = 0;
  await assert.rejects(ledger.publishQueuedSendIntent(first.parentTaskId, first.intentId,
    async () => { replays += 1; }), { code: 'CONFLICT' });
  assert.equal(replays, 0);
  const published = await ledger.readSendIntent(first.parentTaskId, first.intentId);
  assert.equal(published.followUpPublished, true);
  assert.equal(published.publishing, false);

  // Crash after the marker, before the record: recovery clears the marker so a
  // retry publishes exactly once.
  const second = intentClaim('publish_after_marker');
  await ledger.reserveSendIntent(second);
  await rewriteIntentFile(rootDir, second.parentTaskId, second.intentId,
    body => { body.publishing = true; body.publishingAt = new Date().toISOString(); });
  const recoveredMissing = await ledger.recoverQueuedSendIntent(second.parentTaskId, second.intentId,
    { recordExists: false });
  assert.equal(recoveredMissing.publishing, false);
  assert.equal(recoveredMissing.followUpPublished, false);
  const secondRecord = path.join(rootDir, 'queue-record-2.json');
  await ledger.publishQueuedSendIntent(second.parentTaskId, second.intentId, () => writeOnce(secondRecord));
  assert.equal(await fs.readFile(secondRecord, 'utf8'), 'queued');

  // Crash after the record, before the published mark: the record is the
  // publication proof. Recovery marks the phase published and a retry neither
  // rewrites nor dispatches it.
  const third = intentClaim('publish_after_record');
  await ledger.reserveSendIntent(third);
  await rewriteIntentFile(rootDir, third.parentTaskId, third.intentId,
    body => { body.publishing = true; body.publishingAt = new Date().toISOString(); });
  const thirdRecord = path.join(rootDir, 'queue-record-3.json');
  await fs.writeFile(thirdRecord, 'queued');
  const recoveredExisting = await ledger.recoverQueuedSendIntent(third.parentTaskId, third.intentId,
    { recordExists: true });
  assert.equal(recoveredExisting.followUpPublished, true);
  let thirdReplays = 0;
  await assert.rejects(ledger.publishQueuedSendIntent(third.parentTaskId, third.intentId,
    async () => { thirdReplays += 1; }), { code: 'CONFLICT' });
  assert.equal(thirdReplays, 0);
  assert.equal(await fs.readFile(thirdRecord, 'utf8'), 'queued');

  // Re-publication after a crash whose createOnly link already survived is
  // recognized as the same publication (EEXIST), never as a second record.
  const fourth = intentClaim('publish_eexist');
  await ledger.reserveSendIntent(fourth);
  await rewriteIntentFile(rootDir, fourth.parentTaskId, fourth.intentId,
    body => { body.publishing = true; body.publishingAt = new Date().toISOString(); });
  const fourthRecord = path.join(rootDir, 'queue-record-4.json');
  await fs.writeFile(fourthRecord, 'queued');
  const recovered = await ledger.publishQueuedSendIntent(fourth.parentTaskId, fourth.intentId,
    () => writeOnce(fourthRecord));
  assert.equal(recovered.recovered, 'already-published');
  assert.deepEqual(await fs.readFile(fourthRecord), Buffer.from('queued'));
  assert.equal((await ledger.readSendIntent(fourth.parentTaskId, fourth.intentId)).followUpPublished, true);

  // Two concurrent publishers hold the journal lock in turn: one record, one
  // publisher mark, and a single published phase.
  const fifth = intentClaim('publish_concurrent');
  await ledger.reserveSendIntent(fifth);
  const fifthRecord = path.join(rootDir, 'queue-record-5.json');
  let fifthWrites = 0;
  const publisher = async () => {
    await ledger.publishQueuedSendIntent(fifth.parentTaskId, fifth.intentId, async () => {
      fifthWrites += 1;
      await writeOnce(fifthRecord);
    });
  };
  const outcomes = await Promise.allSettled([publisher(), publisher()]);
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  assert.equal(fifthWrites, 1);
  assert.equal(await fs.readFile(fifthRecord, 'utf8'), 'queued');
});

test('a restarted host retries a held no-contact intent without fencing its child', async t => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: 'held retry first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  // Break queue publication for this child: the intent is reserved, the
  // createOnly queue record cannot be written, and the refusal holds the
  // intent without contact. That is exactly the pre-restart state of a held
  // no-contact intent. A private unwritable directory makes both the publish
  // and its cleanup removal fail locally.
  const queueDir = path.join(f.rootDir, 'follow-up-queues');
  await fs.mkdir(queueDir, { recursive: true });
  const blockedQueue = path.join(queueDir, childId);
  await fs.mkdir(blockedQueue, { mode: 0o500 });
  t.after(() => fs.chmod(blockedQueue, 0o700).catch(() => {}));
  const queued = await f.send({ childId, intentId: 'held_retry_intent', message: 'held retry message' });
  assert.equal(queued.ok, false, queued.error);
  assert.equal(queued.code, 'follow_up_queue_persistence_failed');
  assert.equal(queued.delivery, 'not-dispatched');
  const before = await f.host.codexRead(f.source({ intentId: 'held_retry_intent' }));
  assert.equal(before.ok, true, before.error);
  assert.equal(before.json.intent.state, 'held');
  assert.equal(before.json.intent.contactPossible, false);
  const heldReceipt = before.json.intent.receipt;
  assert.equal(heldReceipt.delivery, 'not-dispatched');
  await fs.chmod(blockedQueue, 0o700);

  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-held-intent-restart-'));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createJournalChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  const restartedPrompts = [];
  registerRestartAdapter(restarted, { onPrompt: text => restartedPrompts.push(text) });
  const selection = { conversationId: f.threadId, agentKinds: ['test-agent'], agentConfigs: [config] };
  const prepared = await restarted.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await restarted.grantCommit({ ...selection, threadId: f.threadId, turnId: 'turn-1',
    intentId: prepared.json.intentId })).ok, true);
  const retried = await restarted.codexSend({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'held-retry',
    childId, intentId: 'held_retry_intent', message: 'held retry message' });
  assert.equal(retried.ok, false);
  assert.equal(retried.delivery, 'not-dispatched');
  assert.equal(retried.code, 'follow_up_queue_persistence_failed');
  // The host adds its own refusal report envelope, but the durable result is
  // the original held receipt: same code, proof and delivery.
  assert.equal(retried.ok, heldReceipt.ok);
  assert.equal(retried.code, heldReceipt.code);
  assert.equal(retried.delivery, heldReceipt.delivery);
  assert.equal(retried.childId, heldReceipt.childId);
  assert.equal(retried.error, heldReceipt.error);
  assert.equal(restartedPrompts.length, 0, 'a held intent is never dispatched by a restart');
  // The healthy child is not fenced by the retry.
  const restartedStore = createJournalChildTaskStore({ rootDir: copyDir });
  const child = (await restartedStore.read({ childId })).child;
  assert.equal(child.status, 'running');
  assert.notEqual(child.status, 'reconciliation-required');
  f.release(0);
  await first;
});

test('a steering failure before contact settles not-dispatched under the no-contact fence', async t => {
  const f = await fixture(t, { journal: true, steering: true,
    rejectTranscriptText: 'steer before contact' });
  const first = f.send({ message: 'active turn before pre-contact steering' });
  await waitFor(() => f.turns.length === 1, 'the active prompt did not start');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const active = (await f.read(childId)).json.child.messages.findLast(message => message.actor !== "agent");
  const steer = { conversationId: f.threadId, childId, steerTurnMessageId: active.messageId,
    idempotencyKey: "fixture-precontact-steering", message: 'steer before contact' };
  const failed = await f.host.sendGrantedFollowUp(steer);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'follow_up_steering_failed');
  assert.equal(failed.delivery, 'not-dispatched');
  assert.equal(failed.uncertain, undefined, 'a proven pre-contact failure is not uncertain');
  assert.equal(f.steerCalls.length, 0);
  assert.equal(f.turns.length, 1);
  f.release(0);
  await first;
});

test('a queue publication that fails after its durable link reports cleanup uncertainty', async t => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: 'cleanup first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queueRoot = path.join(f.rootDir, 'follow-up-queues');
  await fs.mkdir(queueRoot, { recursive: true });
  const childQueue = path.join(queueRoot, childId);
  await fs.mkdir(childQueue, { mode: 0o700 });
  const originalLink = fs.link;
  let linkedPath = null;
  // Fail the publication after the durable queue link exists (a directory-sync
  // failure looks exactly like this) and make the cleanup removal unprovable by
  // taking write permission away from the record directory.
  fs.link = async (source, target) => {
    const created = await originalLink(source, target);
    if (linkedPath === null && path.dirname(target) === childQueue && target.endsWith('.json')) {
      linkedPath = target;
      await fs.chmod(childQueue, 0o500);
      throw Object.assign(new Error('synthetic directory-sync failure after the durable link'), { code: 'EIO' });
    }
    return created;
  };
  try {
    const refused = await f.send({ childId, intentId: 'cleanup_intent', message: 'cleanup message' });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'follow_up_queue_persistence_failed');
    assert.equal(refused.cleanupUncertain, true, 'an unprovable removal is reported, not hidden');
    assert.ok(linkedPath, 'the failure happened after the durable link');
    const saved = await f.host.codexRead(f.source({ intentId: 'cleanup_intent' }));
    assert.equal(saved.ok, true, saved.error);
    assert.equal(saved.json.intent.state, 'held');
    assert.equal(saved.json.intent.receipt.cleanupUncertain, true);
    assert.equal(f.turns.length, 1, 'the failed publication never reached the adapter');
  } finally {
    fs.link = originalLink;
    await fs.chmod(childQueue, 0o700).catch(() => {});
  }
  // The unremovable record is retained as an orphan for recovery; it is never
  // presented as queued or re-dispatched by this live host.
  const names = await fs.readdir(childQueue);
  // publishFile deliberately retains its un-promoted temporary file on failure.
  assert.deepEqual(names.filter(name => !name.startsWith('.pending-')), [path.basename(linkedPath)]);
  const record = JSON.parse(await fs.readFile(linkedPath, 'utf8'));
  assert.equal(record.state, 'queued');
  const view = (await f.read(childId)).json.followUps;
  assert.equal(view?.queueLength ?? 0, 0);
  f.release(0);
  await first;
});

test('activity message reads stop at the total scan-byte budget', async t => {
  const f = await fixture(t, { journal: true, wrapStore: store => ({ ...store,
    async readHistory(bounds) {
      const page = await store.readHistory(bounds);
      // Report a full page in the walk's byte accounting; the frames themselves
      // stay small so the test remains provider-free and fast.
      return { ...page, bytes: 9 * 1024 * 1024 };
    } }) });
  const first = f.send({ message: 'history budget first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  for (let i = 0; i < 140; i++)
    await f.store.appendMessage({ childId, messageId: `budget-filler-${i}`, actor: 'codex', text: 'Follow up' });
  const read = await f.host.read({ conversationId: f.threadId, childId,
    historyView: 'messages', historyLimit: 1, messageActor: 'agent' });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.json.history.scanBudgetExceeded, true);
  assert.equal(read.json.history.scanComplete, false, 'a budget-truncated scan is not complete');
  assert.ok(read.json.history.scannedFrames > 0);
  assert.ok(read.json.history.scannedBytes >= read.json.history.scanBudgetBytes);
  assert.equal(read.json.history.messages.length, 0);
  f.release(0);
  await first;
});

test('a queued follow-up can be edited before dispatch and the edit is what delivers', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'edit first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'original queued words' });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  const p2RevisionReadForEdit = await f.host.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  const edited = await f.host.editQueuedFollowUp({ expectedRevision: p2RevisionReadForEdit.json.revision, conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: 'edited queued words' });
  assert.equal(edited.ok, true, edited.error);
  assert.equal(edited.json.edited, true);
  assert.equal(edited.json.text, 'edited queued words');
  const view = (await f.read(childId)).json.followUps;
  const item = view.items.find(row => row.messageId === queued.json.messageId);
  assert.equal(item.text, 'edited queued words', 'the queue view shows the edited text');
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, 'the edited queued turn did not dispatch');
  assert.equal(f.turns[1].text, 'edited queued words', 'the provider receives the edited text');
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'delivered'),
    'the edited follow-up did not settle as delivered');
  const child = (await f.read(childId)).json.child;
  assert.equal(child.messages.filter(m => m.messageId === queued.json.messageId).length, 1);
});

test('a queued follow-up can be deleted before dispatch and never dispatches', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'delete first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'must be deleted' });
  assert.equal(queued.ok, true, queued.error);
  const deleted = await f.host.deleteQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(deleted.ok, true, deleted.error);
  assert.equal(deleted.json.deleted, true);
  const view = (await f.read(childId)).json.followUps;
  assert.equal(view.queueLength, 0, 'the deleted item leaves the live queue');
  f.release(0);
  assert.equal((await first).ok, true);
  // Give the drain a chance to run; the deleted message must stay undispatched.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(f.turns.length, 1, 'the deleted message never reaches the provider');
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'failed' && row.delivery === 'not-dispatched'),
    'the deleted follow-up did not retire as failed/not-dispatched');
});

test('edit and delete refuse a message that is already sending without replay', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'race first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'race queued words' });
  assert.equal(queued.ok, true, queued.error);
  f.release(0);
  await waitFor(() => f.turns.length === 2, 'the queued dispatch did not start');
  // The queue handler is inside the adapter turn; mutation must now refuse.
  const edited = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: 'too late' });
  assert.equal(edited.ok, false, 'an in-flight edit must not succeed');
  assert.equal(edited.code, 'follow_up_not_queued');
  const removed = await f.host.deleteQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(removed.ok, false, 'an in-flight delete must not succeed');
  assert.equal(removed.code, 'follow_up_not_queued');
  assert.equal(f.turns[1].text, 'race queued words', 'the in-flight text is unchanged');
  f.release(1);
  assert.equal((await first).ok, true);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'delivered'),
    'the in-flight follow-up did not deliver exactly once');
  assert.equal(f.turns.length, 2, 'must not replay the in-flight message');
});

for (const rollover of ['completion', 'matching grant', 'prompt fork']) {
test(`a completed reply and queued follow-up survive ordinary native turn rollover: ${rollover}`, async (t) => {
  const f = await fixture(t);
  let activeTurn = f.source().sourceTurnId;
  if (rollover === 'prompt fork')
    activeTurn = await f.commitNextGrant({ councilSelectionScope: 'prompt' }, 'turn-prompt-origin');
  const originFor = (params, capability = {}) => ({ hostId: 'local', threadId: params.sourceThreadId,
    turnId: params.sourceTurnId, callId: params.sourceCallId, tool: 'acp_send_child_task',
    assertCurrent() {}, ...capability });
  const firstParams = f.source({ sourceTurnId: activeTurn, message: 'original work' });
  const first = f.host.nativeSend(firstParams, originFor(firstParams));
  await waitFor(() => f.turns.length === 1, 'the original prompt did not start');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  let retired = false;
  const assertCurrent = () => { if (retired) throw Error('follow-up turn lease retired'); };
  const plainGrant = { agentKinds: [], agentConfigs: [] };
  if (rollover === 'prompt fork') activeTurn = await f.commitNextGrant(plainGrant, 'turn-fork');
  const queuedParams = f.source({ sourceTurnId: activeTurn, childId, message: 'supplemental work' });
  const queued = await f.host.nativeSend(queuedParams, originFor(queuedParams, {
    assertCurrent,
    retainFollowUpTurn: async () => ({
      assertCurrent,
      forQueuedFollowUpTurn: (turnId) => ({
        assertCurrent: () => assert.equal(turnId, activeTurn),
      }),
      release() {},
    }),
  }));
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  retired = true;
  if (rollover === 'matching grant') activeTurn = await f.commitNextGrant();
  if (rollover === 'prompt fork') activeTurn = await f.commitNextGrant(plainGrant);
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(async () => f.turns.length === 2 || (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'failed'),
  'the queued follow-up did not settle or dispatch');
  assert.equal(f.turns.length, 2);
  assert.equal(f.turns[1].text, 'supplemental work');
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.child.messages
    .filter(message => message.actor === 'agent').length === 2, 'both replies were not recorded');
  assert.equal(f.promptCalls(), 2);
});
}

for (const scenario of ['current', 'replaced at dispatch', 'retired during churn', 'unobserved grant', 'revoked']) {
test(`retained MCP queue after long native turn churn: ${scenario}`, async (t) => {
  const listeners = new Set();
  const connection = { hostId: 'local', connection: {}, isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {}, registerInternalNotificationHandler(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } };
  let selected = connection;
  let reachedDispatch = false;
  const f = await fixture(t, { afterContinueMessageAppended() {
    reachedDispatch = true;
    if (scenario === 'replaced at dispatch') selected = { ...connection };
  } });
  const first = f.send({ message: 'busy' });
  await waitFor(() => f.turns.length === 1, 'busy child');
  const childId = (await f.host.list({ conversationId: f.threadId })).json.children[0].childId;
  const originTurn = f.source().sourceTurnId;
  function publish(method, params) {
    const event = { method, params: { threadId: f.threadId, ...params } };
    observeMcpSource(connection, event);
    for (const listener of listeners) listener(event);
  }
  const start = (id, threadId = f.threadId) => publish('turn/started', { threadId, turn: { id, status: 'inProgress' } });
  start(originTurn);
  const messages = ['queued head', 'queued tail'];
  const receipts = [];
  for (const message of messages) {
    const callId = f.source().sourceCallId;
    const args = { child_id: childId, message };
    const tool = 'acp_send_child_task';
    const item = { type: 'mcpToolCall', server: 'codex_app', tool, id: callId, status: 'inProgress', arguments: args };
    publish('item/started', { turnId: originTurn, item });
    const signal = new AbortController();
    const frame = await mcpIngress(() => selected, { callerSource: 'codex', hostId: 'local',
      params: { namespace: 'codex_app', tool, threadId: f.threadId, turnId: originTurn, callId, arguments: args } },
      signal.signal, (origin, value, witnesses) => dispatchNative(f.host, origin, value, witnesses), coreIngress);
    assert.equal(frame.success, true);
    const receipt = JSON.parse(frame.contentItems[0].text);
    assert.equal(receipt.queued, true);
    receipts.push(receipt.messageId);
    publish('item/completed', { turnId: originTurn, item });
    signal.abort();
  }
  const successor = 'committed-successor';
  start(successor, scenario === 'unobserved grant' ? 'unrelated-parent' : f.threadId);
  await f.commitNextGrant({}, successor);
  if (scenario === 'retired during churn') selected = { ...connection };
  for (let i = 0; i < 80; i++) start('later-turn-' + i);
  if (scenario === 'retired during churn') selected = connection;
  if (scenario === 'revoked')
    assert.ok(f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId, turnId: successor }).ok);
  f.release(0);
  assert.ok((await first).ok);
  if (scenario === 'current') {
    for (const [i, message] of messages.entries()) {
      await waitFor(() => f.turns.length === i + 2, 'accepted queue dispatch');
      assert.equal(f.turns[i + 1].text, message);
      f.release(i + 1);
    }
  }
  await waitFor(async () => {
    const recent = (await f.read(childId)).json.followUps?.recent ?? [];
    return receipts.every(id => recent.some(row => row.messageId === id &&
      (scenario === 'current' ? row.state === 'delivered' : row.delivery === 'not-dispatched')));
  }, 'both queue receipts settled');
  assert.equal(f.promptCalls(), scenario === 'current' ? 3 : 1);
  assert.equal(reachedDispatch, ['current', 'replaced at dispatch'].includes(scenario));
});
}

test('a queued follow-up refused on explicit revocation leaves the completed provider turn current', async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: 'original work' });
  await waitFor(() => f.turns.length === 1, 'the original prompt did not start');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'supplemental work' });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  const { sourceTurnId: turnId } = f.source();
  assert.equal(f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId, turnId }).ok, true);
  await f.commitNextGrant();
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'failed'),
  'the refused follow-up did not settle');
  const { json } = await f.read(childId);
  const refusal = json.followUps.recent.find(row => row.messageId === queued.json.messageId);
  assert.equal(refusal.delivery, 'not-dispatched');
  assert.match(refusal.reason, /authorization is no longer current/);
  assert.equal(json.child.messages.some(message => message.messageId === queued.json.messageId), false);
  assert.equal(json.child.messages.some(message => message.actor === 'agent'), true);
  const listed = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0];
  assert.notEqual(listed.turnStatus, 'failed');
  assert.notEqual(listed.needsAttention, true);
  assert.equal(f.promptCalls(), 1);
});

test('an intervening owner change fences a queued follow-up after the original grant returns', async (t) => {
  for (const ownerChange of ['revoke', 'reselect']) {
    await t.test(ownerChange, async (t) => {
      const f = await fixture(t);
      const first = f.send({ message: 'original work' });
      await waitFor(() => f.turns.length === 1, 'the original prompt did not start');
      const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
      const queued = await f.send({ childId, message: 'supplemental work' });
      assert.equal(queued.ok, true, queued.error);
      assert.equal(queued.json.queued, true);
      if (ownerChange === 'revoke') {
        const turnId = await f.commitNextGrant({}, 'turn-intervening');
        assert.equal(f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId, turnId }).ok, true);
      } else {
        await f.commitNextGrant({ agentKinds: [], agentConfigs: [] }, 'turn-intervening');
      }
      await f.commitNextGrant();
      f.release(0);
      assert.equal((await first).ok, true);
      await waitFor(async () => (await f.read(childId)).json.followUps?.recent
        ?.some(row => row.messageId === queued.json.messageId && row.delivery === 'not-dispatched'),
      'the refused follow-up did not settle');
      assert.equal(f.promptCalls(), 1);
    });
  }
});

test('revocation at the last queued dispatch boundary preserves the earlier reply', async (t) => {
  const f = await fixture(t, { journal: true, afterContinueMessageAppended: () => {
    const { sourceTurnId: turnId } = f.source();
    assert.equal(f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId, turnId }).ok, true);
  } });
  const first = f.send({ message: 'original work' });
  await waitFor(() => f.turns.length === 1, 'the original prompt did not start');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'supplemental work' });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.delivery === 'not-dispatched'),
  'the refused follow-up did not settle');
  const { json } = await f.read(childId);
  assert.equal(json.child.activity.some(event => event.messageId === queued.json.messageId &&
    event.prelaunchInterrupted === true), true);
  assert.equal(json.child.messages.some(message => message.actor === 'agent'), true);
  const originalPrompt = json.child.messages.find(message => message.actor === 'codex');
  assert.ok(originalPrompt);
  const originalCompletion = json.child.activity.findLast(event =>
    event.messageId === originalPrompt.messageId && event.stage === 'complete');
  assert.ok(originalCompletion);
  const observed = await f.host.codexRead(f.source({ childId, mode: 'observe' }));
  assert.equal(observed.ok, true, observed.error);
  const { observation } = observed.json;
  assert.equal(observation.status, 'running');
  assert.equal(observation.promptMessageId, originalPrompt.messageId);
  assert.equal(observation.promptIdentity?.promptMessageId, originalPrompt.messageId);
  assert.equal(observation.promptState, 'complete');
  assert.equal(observation.completion?.complete, true);
  assert.equal(observation.completion?.completedAt, originalCompletion.at);
  assert.equal(observation.ready, true);
  const listed = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0];
  assert.notEqual(listed.turnStatus, 'failed');
  assert.notEqual(listed.needsAttention, true);
  assert.equal(f.promptCalls(), 1);
});

test('a matching rollover grant cannot send a queued follow-up to a changed session binding', async (t) => {
  let bindingChanged = false;
  const f = await fixture(t, { wrapStore: (store) => ({
    ...store,
    read: async (params) => {
      const result = await store.read(params);
      if (!bindingChanged || !result.child?.binding) return result;
      return { ...result, child: { ...result.child,
        binding: { ...result.child.binding, connectionId: 'replacement-connection' } } };
    },
  }) });
  const first = f.send({ message: 'original work' });
  await waitFor(() => f.turns.length === 1, 'the original prompt did not start');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'supplemental work' });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  await f.commitNextGrant();
  bindingChanged = true;
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.delivery === 'not-dispatched'),
  'the refused follow-up did not settle');
  assert.equal(f.promptCalls(), 1);
});

test('the orchestrator tool path edits a queued follow-up and the edit delivers', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'tool edit first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'tool original words' });
  assert.equal(queued.ok, true, queued.error);
  // Orchestrator path: codex action with the live source turn. The host
  // requires the current grant to authorize this child session.
  const p2RevisionReadForEdit = await f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-manage-1',
    childId, messageId: queued.json.messageId, action: 'read', message: 'tool edited words' });
  const edited = await f.host.codexManageQueued({ expectedRevision: p2RevisionReadForEdit.json.revision, conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-manage-1',
    childId, messageId: queued.json.messageId, action: 'edit', message: 'tool edited words' });
  assert.equal(edited.ok, true, edited.error);
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, 'the edited queued turn did not dispatch');
  assert.equal(f.turns[1].text, 'tool edited words');
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'delivered'),
    'the tool-edited follow-up did not settle as delivered');
});

test('the orchestrator tool path deletes a queued follow-up and it never dispatches', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'tool delete first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'must be tool deleted' });
  assert.equal(queued.ok, true, queued.error);
  const deleted = await f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-manage-2',
    childId, messageId: queued.json.messageId, action: 'delete' });
  assert.equal(deleted.ok, true, deleted.error);
  f.release(0);
  assert.equal((await first).ok, true);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(f.turns.length, 1, 'the tool-deleted message never reaches the provider');
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'failed' && row.delivery === 'not-dispatched'),
    'the tool-deleted follow-up did not retire as failed/not-dispatched');
});

test('the orchestrator tool path refuses after the turn grant is revoked', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'tool revoke first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'must stay queued' });
  assert.equal(queued.ok, true, queued.error);
  const revoked = await f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId, turnId: 'turn-1' });
  assert.equal(revoked.ok, true, revoked.error);
  const edited = await f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-manage-3',
    childId, messageId: queued.json.messageId, action: 'edit', message: 'must not apply' });
  assert.equal(edited.ok, false, 'a revoked grant must not authorize a queued edit');
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'failed'),
    'the revoked queued follow-up did not retire');
  assert.equal(f.turns.length, 1, 'the revoked queued message never dispatches');
});

test('an edit whose persistence fails leaves the original text queued and dispatching', async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.rootDir, '.gitignore'), '');
  const first = f.send({ message: 'persist first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'original persist words' });
  assert.equal(queued.ok, true, queued.error);
  // Block the queue record publish: replace the record file with a
  // non-empty directory so the atomic rename fails.
  const recordPath = path.join(f.rootDir, 'follow-up-queues', childId, `${queued.json.messageId}.json`);
  await fs.rm(recordPath, { force: true });
  await fs.mkdir(recordPath);
  await fs.writeFile(path.join(recordPath, 'blocker'), 'x');
  t.after(async () => {
    await fs.rm(recordPath, { recursive: true, force: true }).catch(() => {});
  });
  const edited = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: 'unsaved persist words' });
  assert.equal(edited.ok, false, 'an unpersistable edit must not succeed');
  assert.equal(edited.delivery, 'not-dispatched');
  const view = (await f.read(childId)).json.followUps;
  const item = view.items.find(row => row.messageId === queued.json.messageId);
  assert.equal(item.text, 'original persist words', 'the in-memory text is not the unsaved edit');
  // Restore durability, then dispatch: the original must deliver, not the
  // unsaved edit.
  await fs.rm(recordPath, { recursive: true, force: true });
  const record = await fs.readFile(recordPath, 'utf8').catch(() => null);
  assert.equal(record, null, 'no replacement record was published for the failed edit');
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, 'the queued dispatch did not start');
  assert.equal(f.turns[1].text, 'original persist words', 'the unsaved edit must not dispatch later');
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'delivered'),
    'the original follow-up did not deliver exactly once');
  assert.equal(f.turns.length, 2);
});

test('a delete whose durable retirement is unconfirmed reports uncertain, not success', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'retire first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'must not claim deleted' });
  assert.equal(queued.ok, true, queued.error);
  const recordPath = path.join(f.rootDir, 'follow-up-queues', childId, `${queued.json.messageId}.json`);
  await fs.rm(recordPath, { force: true });
  await fs.mkdir(recordPath);
  await fs.writeFile(path.join(recordPath, 'blocker'), 'x');
  t.after(async () => {
    await fs.rm(recordPath, { recursive: true, force: true }).catch(() => {});
  });
  const deleted = await f.host.deleteQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(deleted.ok, false, 'an unconfirmed delete must not report success');
  assert.equal(deleted.code, 'FOLLOW_UP_RETIREMENT_PENDING');
  assert.equal(deleted.delivery, 'uncertain');
  const editAfterUnconfirmedRetirement = await f.host.editQueuedFollowUp({
    conversationId: f.threadId, childId, messageId: queued.json.messageId,
    message: 'must not dispatch', expectedRevision: 'stale',
  });
  assert.equal(editAfterUnconfirmedRetirement.ok, false);
  assert.equal(editAfterUnconfirmedRetirement.code, 'follow_up_not_queued');
  f.release(0);
  assert.equal((await first).ok, true);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(f.turns.length, 1, 'the delete-intended message never dispatches from the live queue');
});

test('a long queued message loads in full on demand and a truncated edit cannot overwrite it', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'long first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  // Mix of plain and multi-byte code points past the 4,000-code-point preview.
  const full = 'a'.repeat(3999) + '😀😀😀' + '字'.repeat(500) + 'tail Fin.';
  const queued = await f.send({ childId, message: full });
  assert.equal(queued.ok, true, queued.error);
  const preview = (await f.read(childId)).json.followUps.items
    .find(row => row.messageId === queued.json.messageId);
  assert.equal(preview.textComplete, false, 'the bulk view stays truncated');
  assert.equal(Array.from(preview.text).length, 4000, 'the preview is 4,000 code points');
  assert.equal(preview.textBytes, Buffer.byteLength(full), 'the preview keeps the full byte length');
  // On-demand full load returns the complete bounded message intact.
  const loaded = await f.host.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(loaded.ok, true, loaded.error);
  assert.equal(loaded.json.text, full, 'the full load is byte-exact across Unicode');
  assert.equal(loaded.json.textComplete, true);
  // Saving the truncated preview back must refuse without changing anything.
  const truncatedEdit = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: preview.text });
  assert.equal(truncatedEdit.ok, false, 'a preview-only edit must not overwrite the full text');
  assert.equal(truncatedEdit.code, 'follow_up_revision_required');
  // A full-text edit (same words plus a suffix) delivers in full.
  const editedFull = full + ' updated.';
  const edited = await f.host.editQueuedFollowUp({ expectedRevision: loaded.json.revision, conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: editedFull });
  assert.equal(edited.ok, true, edited.error);
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, 'the edited queued turn did not dispatch');
  assert.equal(f.turns[1].text, editedFull, 'the provider receives the full edited message');
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'delivered'),
    'the long follow-up did not settle as delivered');
});

test('a settled long follow-up reads its full text, not the cached preview', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'settled long first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const full = 'b'.repeat(3999) + '😀😀' + '字'.repeat(600) + ' end.';
  const queued = await f.send({ childId, message: full });
  assert.equal(queued.ok, true, queued.error);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, 'the long follow-up did not start');
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'delivered'),
    'the long follow-up did not settle');
  const cached = (await f.read(childId)).json.followUps.recent
    .find(row => row.messageId === queued.json.messageId);
  assert.equal(cached.textComplete, false, 'the cached recent row is truncated');
  assert.notEqual(cached.text, full, 'the cached preview is only a prefix');
  const loaded = await f.host.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(loaded.ok, true, loaded.error);
  assert.equal(loaded.json.text, full, 'the settled read returns the full persisted text exactly');
  assert.equal(loaded.json.textComplete, true);
  assert.equal(loaded.json.textBytes, Buffer.byteLength(full));
});

test('the orchestrator tool path reads the full long queued text before editing', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'tool read first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const full = 'c'.repeat(3999) + '😀😀' + '字'.repeat(500) + ' tool end.';
  const queued = await f.send({ childId, message: full });
  assert.equal(queued.ok, true, queued.error);
  // Bulk view is truncated; the managed read returns the complete text
  // under the same child and turn authorization as edit and delete.
  const preview = (await f.read(childId)).json.followUps.items
    .find(row => row.messageId === queued.json.messageId);
  assert.equal(preview.textComplete, false);
  const read = await f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-manage-read',
    childId, messageId: queued.json.messageId, action: 'read' });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.json.text, full, 'the read action returns the full exact text');
  // A truncated save is refused; the full text edits and delivers.
  const refused = await f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-manage-edit-2',
    childId, messageId: queued.json.messageId, action: 'edit', message: preview.text });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'follow_up_revision_required');
  const edited = await f.host.codexManageQueued({ expectedRevision: read.json.revision, conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-manage-edit-3',
    childId, messageId: queued.json.messageId, action: 'edit', message: full + ' updated.' });
  assert.equal(edited.ok, true, edited.error);
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, 'the edited queued turn did not dispatch');
  assert.equal(f.turns[1].text, full + ' updated.');
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent
    ?.some(row => row.messageId === queued.json.messageId && row.state === 'delivered'),
    'the tool-edited follow-up did not settle as delivered');
});

test('the orchestrator tool read refuses after the turn grant is revoked', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'tool read revoke first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'must stay unread' });
  assert.equal(queued.ok, true, queued.error);
  await f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId, turnId: 'turn-1' });
  const read = await f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-manage-read-revoked',
    childId, messageId: queued.json.messageId, action: 'read' });
  assert.equal(read.ok, false, 'a revoked grant must not authorize a queued read');
  f.release(0);
  assert.equal((await first).ok, true);
});

// --- P2-09: delete racing an enqueue never resurrects or drops items --------
test('a delete racing an enqueue deletes only the deleted item and delivers the new one', async (t) => {
  let reads = 0, gateAt = 0, gateEntered = false, releaseGate = null;
  const f = await fixture(t, { wrapStore: (store) => ({ ...store,
    read: async (...args) => {
      reads += 1;
      if (reads === gateAt) { gateEntered = true; await new Promise((resolve) => { releaseGate = resolve; }); }
      if (reads >= gateAt) { await new Promise((resolve) => setTimeout(resolve, 0)); }
      return store.read(...args);
    } }) });
  const first = f.send({ message: 'race delete first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const doomed = await f.send({ childId, message: 'race A must never dispatch' });
  assert.equal(doomed.ok, true, doomed.error);
  assert.equal(doomed.json.queued, true);
  // Hold the delete inside the item-level authorization step (after it
  // captured the queue and while it holds the per-child lock), then publish
  // a new queued item. With publication under the lock, the enqueue waits
  // for the delete; without it, the delete splices a stale array and the
  // deleted item resurfaces for dispatch.
  reads = 0;
  gateAt = 6;
  const deletePromise = f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-delete-race',
    childId, messageId: doomed.json.messageId, action: 'delete' });
  await waitFor(() => gateEntered, 'the delete did not reach the held authorization step');
  // Publish B while the delete is held inside its item authorization (it
  // holds the per-child lock there). Under the real lock, B's publication
  // waits for the delete; a passthrough lock lets it publish during the
  // held step instead, resurrecting the deleted item. The enqueue is
  // therefore fired — not awaited — while the gate holds the delete.
  const freshPromise = f.send({ childId, message: 'race B must dispatch' });
  releaseGate();
  const fresh = await freshPromise;
  assert.equal(fresh.ok, true, fresh.error);
  assert.equal(fresh.json.queued, true);
  const beforeDispatch = await deletePromise;
  assert.equal(beforeDispatch.ok, true, beforeDispatch.error);
  assert.equal(beforeDispatch.json.deleted, true);
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, 'the new queued item did not dispatch');
  assert.equal(f.turns[1].text, 'race B must dispatch', 'the new item is delivered');
  f.release(1);
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(row => row.messageId === fresh.json.messageId && row.state === 'delivered');
  }, 'the new item did not settle as delivered');
  assert.ok(!f.turns.some(turn => turn.text === 'race A must never dispatch'),
    'the deleted item never reaches the provider');
});

// --- P2-09: exactly one side wins an edit racing the drain -------------------
test('an edit racing a drain delivers exactly one side', async (t) => {
  let armed = false, reads = 0, gateReached = false, releaseGate, rawStore;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  t.after(() => releaseGate());
  const f = await fixture(t, { wrapStore: store => { rawStore = store; return { ...store,
    async read(...args) {
      const result = await store.read(...args);
      if (armed && new Error().stack?.includes('authorizeQueuedFollowUpMutation') && ++reads === 3) {
        gateReached = true; await gate;
      }
      return result;
    },
  }; } });
  const first = f.send({ message: 'race edit first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'race original words' });
  assert.equal(queued.ok, true, queued.error);
  const full = await f.host.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(full.ok, true);
  armed = true;
  const pendingEdit = f.host.codexManageQueued({ expectedRevision: full.json.revision, conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-edit-race',
    childId, messageId: queued.json.messageId, action: 'edit', message: 'race edited words' });
  await waitFor(() => gateReached);
  f.release(0);
  await first;
  await waitFor(async () => (await rawStore.read({ childId })).child?.activity?.some(row => row.stage === 'complete'));
  await new Promise(resolve => setTimeout(resolve, 100));
  releaseGate();
  const edited = await pendingEdit;
  await waitFor(() => f.turns.length === 2);
  const newDelivered = edited.ok === true && f.turns[1].text === 'race edited words';
  const refusedAndOriginal = edited.ok === false && f.turns[1].text === 'race original words';
  assert.equal(newDelivered !== refusedAndOriginal, true);
  f.release(1);
});

// --- P2-10: a retried delete is an idempotent success -------------------------
test('a retried delete reports alreadyDeleted instead of a refusal', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'retry delete first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'delete me twice' });
  assert.equal(queued.ok, true, queued.error);
  const deleted = await f.host.deleteQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(deleted.ok, true, deleted.error);
  assert.equal(deleted.json.deleted, true);
  assert.equal(deleted.json.alreadyDeleted !== true, true, 'the first delete is not a retry');
  const retried = await f.host.deleteQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(retried.ok, true, retried.error);
  assert.equal(retried.json.deleted, true, 'a retried delete still confirms deletion');
  assert.equal(retried.json.alreadyDeleted, true, 'a retried delete reports alreadyDeleted');
  f.release(0);
  assert.equal((await first).ok, true);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.turns.length, 1, 'the deleted message never dispatches');
});

// --- P2-11: the timing view carries queued follow-up text ----------------------
test('the timing view carries a bounded queued preview with completeness flags', async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ message: 'timing first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const full = 'timing long queued words'.repeat(200);
  const queued = await f.send({ childId, message: full });
  assert.equal(queued.ok, true, queued.error);
  const read = await f.host.read({ conversationId: f.threadId, childId, historyView: 'timing' });
  assert.equal(read.ok, true, read.error);
  const item = read.json.followUps.items.find(row => row.messageId === queued.json.messageId);
  assert.ok(item, 'the timing view lists the queued item');
  assert.equal(typeof item.text, 'string', 'the timing view carries preview text');
  assert.equal(Array.from(item.text).length, 4000, 'the preview is the bounded 4,000-code-point slice');
  assert.equal(item.textComplete, false, 'a truncated preview does not claim completeness');
  assert.equal(item.textBytes, Buffer.byteLength(full), 'the preview keeps the full byte length');
  f.release(0);
  assert.equal((await first).ok, true);
});

// --- P2-12: queued-text reads recheck authorization inside the lock ------------
test('a queued-text read whose grant is revoked while awaiting the lock returns no text', async (t) => {
  let reads = 0, gateAt = 0, gateEntered = false, releaseGate = null;
  const f = await fixture(t, { wrapStore: (store) => ({ ...store,
    read: async (...args) => {
      reads += 1;
      if (reads === gateAt) { gateEntered = true; await new Promise((resolve) => { releaseGate = resolve; }); }
      if (reads >= gateAt) { await new Promise((resolve) => setTimeout(resolve, 0)); }
      return store.read(...args);
    } }) });
  const first = f.send({ message: 'read lock first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'text behind a revoked read lock' });
  assert.equal(queued.ok, true, queued.error);
  reads = 0;
  gateAt = 4;
  const readPromise = f.host.codexManageQueued({ conversationId: f.threadId, sourceThreadId: f.threadId,
    sourceTurnId: 'turn-1', sourceHostId: 'local', sourceCallId: 'call-read-lock-race',
    childId, messageId: queued.json.messageId, action: 'read' });
  await waitFor(() => gateEntered, 'the read did not reach its in-lock check');
  await f.host.revokeGrant({ conversationId: f.threadId, threadId: f.threadId, turnId: 'turn-1' });
  releaseGate();
  const read = await readPromise;
  assert.equal(read.ok, false, 'a read revoked while awaiting the lock returns no text');
  assert.equal(read.code, 'follow_up_authority_revoked');
  f.release(0);
  assert.equal((await first).ok, true);
});


// --- P2-13: queued edits bind to the full-text revision ----------------------
test('a revision-bound edit accepts a deliberate prefix replacement and refuses stale revisions', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'revision first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const full = 'word '.repeat(1200) + 'tail Fin.';
  const queued = await f.send({ childId, message: full });
  assert.equal(queued.ok, true, queued.error);
  const loaded = await f.host.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(loaded.ok, true, loaded.error);
  assert.equal(loaded.json.text, full);
  // A hash over the truncated preview is not a valid revision.
  const preview = Array.from(full).slice(0, 4000).join('');
  const hashForRevision = createHash;
  const previewRevision = hashForRevision('sha256').update(preview).digest('hex');
  const refusedPreview = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: full, expectedRevision: previewRevision });
  assert.equal(refusedPreview.ok, false, 'a preview-only revision must refuse');
  assert.equal(refusedPreview.code, 'follow_up_revision_conflict');
  // A deliberate prefix replacement carrying the full-text revision succeeds.
  const edited = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: preview, expectedRevision: loaded.json.revision });
  assert.equal(edited.ok, true, edited.error);
  assert.equal(edited.json.revision, hashForRevision('sha256').update(preview).digest('hex'));
  // A concurrent stale editor carrying the first revision now refuses: the
  // full text no longer hashes to it.
  const stale = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: full + ' updated.', expectedRevision: loaded.json.revision });
  assert.equal(stale.ok, false, 'the second editor must be refused');
  assert.equal(stale.code, 'follow_up_revision_conflict');
  f.release(0);
  assert.equal((await first).ok, true);
});

test('two concurrent revision-bound editors: exactly one wins', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'revision race first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'revision race original words' });
  assert.equal(queued.ok, true, queued.error);
  const loaded = await f.host.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(loaded.ok, true, loaded.error);
  const [one, two] = await Promise.all([
    f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
      messageId: queued.json.messageId, message: 'revision race win one',
      expectedRevision: loaded.json.revision }),
    f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
      messageId: queued.json.messageId, message: 'revision race win two',
      expectedRevision: loaded.json.revision }),
  ]);
  assert.equal((one.ok === true) !== (two.ok === true), true, 'exactly one editor wins');
  const loser = one.ok ? two : one;
  assert.equal(loser.code, 'follow_up_revision_conflict', 'the losing editor is refused');
  f.release(0);
  assert.equal((await first).ok, true);
});

// --- P2-10: the stored fallback reports the durable activity stage ------------
test('a stored fallback text read reports the message activity stage', async (t) => {
  const f = await fixture(t);
  const first = f.send({ message: 'fallback first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, message: 'fallback settled words' });
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, 'the queued dispatch did not start');
  f.release(1);
  await waitFor(async () => {
    const view = (await f.read(childId)).json.followUps;
    return view?.recent?.some(row => row.messageId === queued.json.messageId && row.state === 'delivered');
  }, 'the queued item did not deliver');
  // Restart on a copy: the post-restart host has no live queue row and no
  // queue record for the settled item, so the text read must fall back to
  // the durable transcript and report its activity stage.
  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-responsive-fallback-restart-'));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  const stored = await restarted.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(stored.ok, true, stored.error);
  assert.equal(stored.json.text, 'fallback settled words', 'the transcript text is exact');
  assert.equal(stored.json.delivery, 'stored', 'the fallback is reported as stored');
  assert.equal(typeof stored.json.state, 'string', 'the fallback state names the activity stage');
  assert.ok(stored.json.state.length > 0, 'the fallback state is never the always-null message field');
  assert.equal(stored.json.revision !== null && typeof stored.json.revision === 'string', true,
    'the fallback carries a text revision');
});

// --- P2-14: intent-backed queued edits are sealed ------------------------------
test('an intent-backed queued follow-up edits and deletes before dispatch and refuses late changes', async (t) => {
  const f = await fixture(t, { journal: true });
  const first = f.send({ intentId: 'intent_seal_first', message: 'seal first' });
  await waitFor(() => f.turns.length === 1, 'the first prompt did not reach the adapter');
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: 'all' })).json.children[0].childId;
  const queued = await f.send({ childId, intentId: 'intent_seal_second', message: 'sealed intent words' });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  const deleteQueued = await f.send({ childId, intentId: 'intent_seal_delete', message: 'delete intent words' });
  assert.equal(deleteQueued.ok, true, deleteQueued.error);
  assert.equal(deleteQueued.json.queued, true);
  const read = await f.host.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(read.ok, true, read.error);
  const unauthorized = await f.host.editQueuedFollowUp({ conversationId: 'other-thread', childId,
    messageId: queued.json.messageId, message: 'unauthorized', expectedRevision: read.json.revision });
  assert.equal(unauthorized.ok, false, 'an edit from another conversation is refused');
  const noRevision = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: 'no revision' });
  assert.equal(noRevision.ok, false);
  assert.equal(noRevision.code, 'follow_up_revision_required');
  const edited = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: 'legitimately edited intent words',
    expectedRevision: read.json.revision });
  assert.equal(edited.ok, true, edited.error);
  // The original caller's same-key retry still resolves the original operation;
  // the intent digest is not overwritten by the owner edit.
  const replay = await f.send({ childId, intentId: 'intent_seal_second', message: 'sealed intent words' });
  assert.notEqual(replay.code, 'intent-conflict');
  const queuedView = await f.host.read({ conversationId: f.threadId, childId });
  assert.equal(queuedView.json.followUps.items.length, 2, 'the same-key retry did not add a queue entry');
  const restartDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-intent-edit-restart-'));
  await copyStableState(f.rootDir, restartDir);
  await stripJournalLocks(restartDir);
  const restarted = createAcpChildTaskHost({ rootDir: restartDir, storeFactory: createJournalChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(restartDir, { recursive: true, force: true }); });
  const afterRestart = await restarted.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(afterRestart.ok, true, afterRestart.error);
  assert.equal(afterRestart.json.text, 'legitimately edited intent words',
    'the edited queue record is the durable source across restart');
  const deleteRead = await f.host.readQueuedFollowUpText({ conversationId: f.threadId, childId,
    messageId: deleteQueued.json.messageId });
  assert.equal(deleteRead.ok, true, deleteRead.error);
  const removed = await f.host.deleteQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: deleteQueued.json.messageId });
  assert.equal(removed.ok, true, removed.error);
  const afterDelete = await f.host.read({ conversationId: f.threadId, childId });
  assert.deepEqual(afterDelete.json.followUps.items.map(item => item.messageId), [queued.json.messageId],
    'delete removes exactly the intent-backed queued item');
  f.release(0);
  assert.equal((await first).ok, true);
  await waitFor(() => f.turns.length === 2, 'the edited intent queued follow-up did not dispatch');
  assert.equal(f.turns[1].text, 'legitimately edited intent words',
    'dispatch uses the effective edited queue text');
  const replayAfterDispatch = await f.send({ childId, intentId: 'intent_seal_second', message: 'sealed intent words' });
  assert.notEqual(replayAfterDispatch.code, 'intent-conflict',
    'the original same-key replay still resolves after dispatch');
  const lateEdit = await f.host.editQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId, message: 'too late', expectedRevision: read.json.revision });
  assert.equal(lateEdit.ok, false);
  assert.equal(lateEdit.code, 'follow_up_not_queued');
  const lateDelete = await f.host.deleteQueuedFollowUp({ conversationId: f.threadId, childId,
    messageId: queued.json.messageId });
  assert.equal(lateDelete.ok, false);
  assert.equal(lateDelete.code, 'follow_up_not_queued');
  f.release(1);
});

async function idleEffortSession(t, options = {}) {
  const effortChanges = [];
  const f = await fixture(t, { ...options, effortChanges,
    grantConfig: { ...config, allowedReasoningEfforts: ["low"] } });
  const first = f.send({ message: "initial" });
  await waitFor(() => f.turns.length === 1, "the initial prompt was not observed");
  f.release(0);
  const started = await first;
  assert.equal(started.ok, true, started.error);
  const { childId } = started.json;
  const { binding } = (await f.store.read({ childId })).child;
  return { f, effortChanges, childId, binding };
}

test("an idle accepted follow-up changes effort past its own admission and prompts once", async t => {
  const { f, effortChanges, childId, binding } = await idleEffortSession(t);
  const send = () => f.send({ childId, message: "lower effort", completion: "accepted",
    sessionEffortId: "low", sourceCallId: "effort-follow-up" });
  const followed = await send();
  assert.equal(followed.ok, true, followed.code);
  assert.equal(followed.json.completion, "accepted");
  await waitFor(() => f.turns.length === 2, "the follow-up prompt was not dispatched");
  assert.deepEqual(effortChanges,
    [{ sessionId: binding.sessionId, effortId: "low", promptsBefore: 1 }]);
  const current = (await f.store.read({ childId })).child.binding;
  assert.equal(current.sessionId, binding.sessionId);
  assert.equal(current.connectionId, binding.connectionId);
  // A second effort change while this one is in flight is competing work.
  assert.equal((await send()).code, "session_effort_busy");
  f.release(1);
  await waitFor(async () => (await f.read(childId)).json.followUps?.recent?.some(row =>
    row.messageId === followed.json.messageId && row.state === "delivered"),
  "the follow-up turn did not settle");
  assert.equal(effortChanges.length, 1);
  assert.deepEqual(f.turns.map(turn => turn.text), ["initial", "lower effort"]);
});

for (const competitor of ["a queued sibling", "another unsettled durable row"]) {
  test(`an accepted effort change still yields to ${competitor}`, async t => {
    let compete = null;
    const { f, effortChanges, childId } = await idleEffortSession(t, {
      afterContinueMessageAppended: async event => {
        const run = compete;
        compete = null;
        await run?.(event);
      },
    });
    let sibling = null;
    compete = competitor === "a queued sibling"
      ? async () => {
        sibling = await f.send({ childId, message: "sibling", completion: "accepted" });
      }
      : async ({ messageId }) => {
        const directory = path.join(f.rootDir, "follow-up-queues", childId);
        const { integrity, ...own } = JSON.parse(
          await fs.readFile(path.join(directory, `${messageId}.json`), "utf8"));
        const body = { ...own, messageId: "foreign-row", intentId: null };
        await fs.writeFile(path.join(directory, "foreign-row.json"),
          JSON.stringify({ ...body, integrity: journalDigest(JSON.stringify(body)) }));
      };
    const send = () => f.send({ childId, message: "lower effort", completion: "accepted",
      sessionEffortId: "low", sourceCallId: "effort-follow-up" });
    const refused = await send();
    assert.equal(compete, null, "the competitor was not introduced");
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "session_effort_busy");
    assert.equal(refused.delivery, "not-dispatched");
    // Proven pre-contact refusal leaves no admission for recovery to replay.
    await assert.rejects(fs.access(path.join(f.rootDir, "follow-up-queues", childId,
      `${refused.messageId}.json`)), { code: "ENOENT" });
    assert.equal((await send()).code, "session_effort_busy");
    if (sibling !== null) {
      assert.equal(sibling.ok, true, sibling.json?.code);
      await waitFor(() => f.turns.length === 2, "the sibling was not dispatched");
      f.release(1);
    }
    assert.deepEqual(effortChanges, []);
    assert.deepEqual(f.turns.map(turn => turn.text),
      sibling === null ? ["initial"] : ["initial", "sibling"]);
  });
}

async function queuedBehindFirst(f, message, extra = {}) {
  const first = f.send({ message: "delivery first" });
  await waitFor(() => f.turns.length === 1, "the first prompt did not start");
  const childId = (await f.host.list({ conversationId: f.threadId, sessionState: "all" })).json.children[0].childId;
  const queued = await f.send({ childId, message, ...extra });
  assert.equal(queued.ok, true, queued.error);
  assert.equal(queued.json.queued, true);
  assert.equal(queued.json.delivery, "queued");
  return { childId, first, messageId: queued.json.messageId };
}
const recentRow = async (f, childId, messageId) =>
  (await f.read(childId)).json.followUps?.recent?.find(row => row.messageId === messageId);

test("a written queued follow-up reads as sent while its turn is still running", async (t) => {
  const f = await fixture(t, { journal: true, localWriteFirst: true });
  const extra = { intentId: "delivery_written" };
  const { childId, first, messageId } = await queuedBehindFirst(f, "long queued turn", extra);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued prompt did not start");
  await waitFor(async () => (await recentRow(f, childId, messageId))?.state === "sent",
    "the written prompt never stopped reading as unsent");
  const view = (await f.read(childId)).json.followUps;
  assert.equal(view.queueLength, 0);
  assert.equal(view.recent.find(row => row.messageId === messageId).delivery, "local-write-complete");
  const replay = await f.send({ childId, message: "long queued turn", ...extra });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "intent-contact-uncertain", "a retry of a contacted intent is never sent or called queued");
  assert.equal(f.promptCalls(), 2);
  f.release(1);
  await waitFor(async () => (await recentRow(f, childId, messageId))?.state === "delivered",
    "the finished turn did not settle its message");
});

test("a claimed follow-up without a completed write reads as sending and never as queued or sent", async (t) => {
  const f = await fixture(t, { journal: true });
  const extra = { intentId: "delivery_unwritten" };
  const { childId, first, messageId } = await queuedBehindFirst(f, "unwritten queued turn", extra);
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued prompt did not start");
  const row = await recentRow(f, childId, messageId);
  assert.equal(row.state, "sending");
  assert.equal(row.delivery, "dispatching");
  const replay = await f.send({ childId, message: "unwritten queued turn", ...extra });
  assert.equal(replay.code, "intent-contact-uncertain");
  assert.equal(f.promptCalls(), 2);
  f.release(1);
});

test("turning ACP chat off after a prompt was written never queues it for a second send", async (t) => {
  let enabled = true;
  const f = await fixture(t, { journal: true, localWriteFirst: true, failTexts: ["contacted then off"],
    readAcpControlState: () => ({ enabled, generation: 1 }) });
  const { childId, first, messageId } = await queuedBehindFirst(f, "contacted then off");
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued prompt did not start");
  await waitFor(async () => (await recentRow(f, childId, messageId))?.state === "sent", "the prompt was not written");
  enabled = false;
  f.release(1);
  await waitFor(async () => (await recentRow(f, childId, messageId))?.state === "failed",
    "the contacted prompt did not settle");
  assert.equal((await recentRow(f, childId, messageId)).delivery, "uncertain");
  enabled = true;
  assert.equal((await f.read(childId)).json.followUps?.queueLength ?? 0, 0);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.promptCalls(), 2, "the contacted prompt was sent twice");
});

test("recovery trusts a recorded prompt write over an older queued record", async (t) => {
  const f = await fixture(t, { journal: true, localWriteFirst: true });
  const { childId, first, messageId } = await queuedBehindFirst(f, "written before crash");
  f.release(0);
  await first;
  await waitFor(() => f.turns.length === 2, "the queued prompt did not start");
  await waitFor(async () => (await recentRow(f, childId, messageId))?.state === "sent", "the prompt was not written");
  const copyDir = await fs.mkdtemp(path.join(os.tmpdir(), "acp-responsive-written-restart-"));
  await copyStableState(f.rootDir, copyDir);
  await stripJournalLocks(copyDir);
  const files = (await fs.readdir(copyDir, { recursive: true })).filter(name => path.basename(name) === `${messageId}.json`);
  const rewritten = [];
  for (const name of files) {
    const { integrity: _integrity, ...record } = JSON.parse(await fs.readFile(path.join(copyDir, name), "utf8"));
    if (record.state !== "dispatching") continue;
    const body = { ...record, state: "queued", delivery: "queued" };
    await fs.writeFile(path.join(copyDir, name),
      JSON.stringify({ ...body, integrity: journalDigest(JSON.stringify(body)) }));
    rewritten.push(name);
  }
  assert.equal(rewritten.length, 1, "the durable queue record was not found");
  const restarted = createAcpChildTaskHost({ rootDir: copyDir, storeFactory: createJournalChildTaskStore });
  t.after(async () => { await restarted.shutdown().catch(() => {}); await fs.rm(copyDir, { recursive: true, force: true }); });
  let view = null;
  await waitFor(async () => {
    view = (await restarted.read({ conversationId: f.threadId, childId })).json?.followUps;
    return view?.recent?.some(entry => entry.messageId === messageId);
  }, "the restarted host did not recover the queue record");
  const row = view.recent.find(entry => entry.messageId === messageId);
  assert.equal(row.state, "interrupted-uncertain");
  assert.equal(row.delivery, "uncertain");
  assert.equal(view.queueLength, 0);
  f.release(1);
});

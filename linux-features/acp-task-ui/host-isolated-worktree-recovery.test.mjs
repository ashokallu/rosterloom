// Provider-free host lifecycle and confinement tests for P0 same-checkout isolated worktree reuse
// and read-only main checkout reviewer window stability.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink, truncate } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { loadProjectCouncilDefaults } from './host-council-defaults.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { removeRecordedIsolatedWorktree } from './host-isolated-worktree.mjs';
import { captureRetainedWorktreeStateDigest, createReviewWindowTracker } from './host-checkout-reuse.mjs';
import { captureBaseline, inventoryCheckout } from './host-output-inventory.mjs';
import { DISPATCH_CAPABILITIES } from './host-release-contracts.mjs';
import { createProcReader, writerBindingFingerprint } from './host-writer-release-producer.mjs';
import { createWriterJobRegistry, writerScopeGenerationDigest } from './host-writer-scope.mjs';
import { canRetryResumeRefusal } from './host-auto-resume.mjs';
import { assertReusedMountBeforeSpawn } from '../../scripts/acp/stdio-transport.mjs';

const { coreIngress } = createRequire(import.meta.url)('./host-native-origin.js');
const transferPending = DISPATCH_CAPABILITIES.targetTransfer === true ? false
  : 'same-checkout transfer awaits release, scope and stability proof';
const testWithTransfer = (name, fn) => test(name, { skip: transferPending }, fn);

import { createReuseFixture, fixtureWriterSession } from './host-isolated-worktree-reuse.fixture.mjs';

// Real adapters report the prompt's transport write for writer sessions too.
// Without it the host must treat delivery as uncertain and refuses any handoff
// before the output, release and hold checks below are ever reached.
const reportPromptWritten = req => req.onLocalWrite?.({ method: 'session/prompt', requestId: 1,
  observedAt: new Date().toISOString(), completed: true });

// Adapters return a provider failure as a terminal result after closing the
// session. A thrown error is uncertain delivery instead and keeps the checkout
// held, which has its own case below.
const failedWriterTurn = ({ text = 'Preserved partial reply', cleanupComplete = true } = {}) => ({
  turnComplete: false, sessionClosed: true, cleanupComplete,
  // The terminal carries the streamed text; anything else is an output mismatch.
  messages: text ? [{ actor: 'agent', text, messageId: 'm_fixture_failed_reply' }] : [], terminalSummary: { outcome: 'FAILED', completeness: 'PARTIAL',
    reason: 'REMOTE_ERROR', stopReason: null, cleanup: cleanupComplete ? 'CONFIRMED_EMPTY' : 'UNPROVEN' } });

// Positive control for the holds below: the same failed turn with no late
// output, hold or unclean cleanup does hand its checkout over. Each refusal
// below is therefore caused by the condition it names.
for (const { name, turn, handsOff } of [
  { name: 'a cleanly failed writer hands its checkout to a successor', turn: () => failedWriterTurn(), handsOff: true },
  { name: 'a thrown adapter error leaves delivery uncertain and keeps the checkout held', handsOff: false,
    turn: () => { throw Object.assign(new Error('fixture adapter failure'),
      { code: 'REMOTE_ERROR', sessionClosed: true, cleanupComplete: true }); } },
]) {
  test(name, async (t) => {
    const bootId = await createProcReader().bootId();
    const proc = { async bootId() { return bootId; }, async list() { return []; },
      async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
    const fx = await createReuseFixture(t, { writerReleaseProc: proc });
    fx.sessionHooks.piCreate = async req => fixtureWriterSession(req, bootId, 'wg_failed_control_fixture');
    fx.sessionHooks.piSend = async req => {
      await reportPromptWritten(req);
      return turn();
    };
    const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
      writeScope: { prefixes: ['src'] }, message: 'Fail after the prompt is written' });
    assert.equal(first.ok, false);
    const sessions = fx.observedSessions.length;
    const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
      agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
      message: 'Attempt to continue', preRecordRelease: false });
    assert.equal(successor.ok, handsOff, successor.body.code);
    if (handsOff) assert.ok(fx.observedSessions.length > sessions);
    else {
      assert.equal(successor.body.code, 'WRITE_SCOPE_UNVERIFIED');
      assert.equal(fx.observedSessions.length, sessions);
    }
  });
}

test('a persisted output reconciliation hold overrides an earlier clean writer observation', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  let store;
  const fx = await createReuseFixture(t, { writerReleaseProc: proc,
    storeFactory: options => (store = createChildTaskStore(options)) });
  let emitChunk;
  fx.sessionHooks.piCreate = async req => {
    emitChunk = req.onOutputChunk;
    return fixtureWriterSession(req, bootId, 'wg_persisted_hold_fixture');
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    const { jobId } = req;
    await emitChunk('Preserved partial reply', jobId);
    return failedWriterTurn();
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail after a cleanly preserved reply' });
  assert.equal(first.ok, false);
  await store.holdUnexpectedOutput({ childId: first.body.childId });
  const held = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.equal(held.outputReconciliation?.reason, 'OUTPUT_IDENTITY_MISMATCH');

  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'prior_writer_unreconciled');
  assert.equal(fx.observedSessions.length, sessions, 'the earlier observation must not authorize a successor');
});

test('an unverified output history cannot authorize a writer handoff', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  let outputUnverified = false;
  const fx = await createReuseFixture(t, { writerReleaseProc: proc, storeFactory: options => {
    const store = createChildTaskStore(options);
    return { ...store, async read(args) {
      const result = await store.read(args);
      if (!outputUnverified) return result;
      return { ...result, child: { ...result.child, durableOutput: {
        ...result.child.durableOutput, partial: true, invalidationUnverified: true,
      } } };
    } };
  } });
  let emitChunk;
  fx.sessionHooks.piCreate = async req => {
    emitChunk = req.onOutputChunk;
    return fixtureWriterSession(req, bootId, 'wg_unverified_output_fixture');
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    const { jobId } = req;
    await emitChunk('Preserved partial reply', jobId);
    return failedWriterTurn();
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail after a cleanly preserved reply' });
  assert.equal(first.ok, false);
  outputUnverified = true;
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'prior_writer_unreconciled');
  assert.equal(fx.observedSessions.length, sessions, 'an incomplete history scan must not authorize a successor');
});

test('late output after release prevents a successor from mounting the checkout', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  let emitChunk, writerJobId;
  fx.sessionHooks.piCreate = async req => {
    emitChunk = req.onOutputChunk;
    return fixtureWriterSession(req, bootId, 'wg_late_after_release_fixture');
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    const { jobId } = req;
    writerJobId = jobId;
    await emitChunk('Preserved partial reply', jobId);
    return failedWriterTurn();
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail before handoff' });
  assert.equal(first.ok, false);
  const prior = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  let lateObserved = false;
  fx.inventoryHooks.before = async () => {
    const lock = await ledger.readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: prior.worktree.creatorChildId ?? first.body.childId, worktreePath: prior.worktree.path });
    if (lock?.state !== 'released') return;
    fx.inventoryHooks.before = null;
    await assert.rejects(() => emitChunk('Late reply', writerJobId),
      error => ['OUTPUT_LATE', 'OUTPUT_IDENTITY_MISMATCH'].includes(error.code));
    lateObserved = true;
  };
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(lateObserved, true, 'the late output must arrive after the release was recorded');
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'prior_writer_unreconciled');
  assert.equal(fx.observedSessions.length, sessions, 'no successor may start after output is invalidated');
  const retry = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Retry the held handoff', preRecordRelease: false });
  assert.equal(retry.ok, false, 'a later retry must not bypass the durable output hold');
  assert.equal(retry.body.code, 'prior_writer_unreconciled');
  assert.equal(fx.observedSessions.length, sessions, 'retry must not start a successor');
});

test('late output blocks a released worktree while its durable hold is pending', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  let releaseHold, signalHold;
  const holdGate = new Promise(resolve => { releaseHold = resolve; });
  const holdEntered = new Promise(resolve => { signalHold = resolve; });
  t.after(() => releaseHold());
  const fx = await createReuseFixture(t, { writerReleaseProc: proc, storeFactory: options => {
    const store = createChildTaskStore(options);
    return { ...store, holdUnexpectedOutput: async args => {
      signalHold();
      await holdGate;
      return store.holdUnexpectedOutput(args);
    } };
  } });
  let emitChunk, writerJobId;
  fx.sessionHooks.piCreate = async request => {
    emitChunk = request.onOutputChunk;
    return fixtureWriterSession(request, bootId, 'wg_pending_output_hold_fixture');
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    const { jobId } = req;
    writerJobId = jobId;
    await emitChunk('Preserved partial reply', jobId);
    return failedWriterTurn();
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail before handoff' });
  assert.equal(first.ok, false);
  const prior = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  let latePromise;
  fx.inventoryHooks.before = async () => {
    const lock = await ledger.readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: prior.worktree.creatorChildId ?? first.body.childId, worktreePath: prior.worktree.path });
    if (lock?.state !== 'released') return;
    fx.inventoryHooks.before = null;
    latePromise = Promise.resolve().then(() => emitChunk('Late reply', writerJobId));
    void latePromise.catch(() => {});
    await holdEntered;
  };
  const mounts = fx.observedMounts.length;
  try {
    const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
      agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
      message: 'Attempt to continue', preRecordRelease: false });
    assert.ok(latePromise, 'the late output must arrive after release');
    assert.equal(successor.ok, false);
    assert.equal(successor.body.code, 'prior_writer_unreconciled');
    assert.equal(fx.observedMounts.length, mounts, 'no successor may mount before the output hold is durable');
  } finally {
    releaseHold();
    if (latePromise) await assert.rejects(latePromise, error =>
      ['OUTPUT_LATE', 'OUTPUT_IDENTITY_MISMATCH'].includes(error.code));
  }
});

test('late output during successor startup prevents the reused checkout mount', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  let emitChunk, writerJobId;
  fx.sessionHooks.piCreate = async req => {
    emitChunk = req.onOutputChunk;
    return fixtureWriterSession(req, bootId, 'wg_late_before_mount_fixture');
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    const { jobId } = req;
    writerJobId = jobId;
    await emitChunk('Preserved partial reply', jobId);
    return failedWriterTurn();
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail before handoff' });
  assert.equal(first.ok, false);
  let lateObserved = false;
  fx.sessionHooks.museCreate = async () => {
    await assert.rejects(() => emitChunk('Late reply', writerJobId),
      error => ['OUTPUT_LATE', 'OUTPUT_IDENTITY_MISMATCH'].includes(error.code));
    lateObserved = true;
  };
  const mounts = fx.observedMounts.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(lateObserved, true, 'the output must arrive during successor startup');
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'session_create_failed');
  assert.equal(fx.observedMounts.length, mounts, 'the source hold must prevent the guarded mount');
  assert.equal(fx.observedSessions.filter(item => item.kind === 'muse' && item.phase === 'sendMessage').length, 0);
});

test('a writer with unconfirmed cleanup keeps its checkout held', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  // Neither the adapter nor the host's own scope observation confirms the drain.
  // A host-observed closed, empty scope would release the writer regardless of
  // the adapter's report.
  fx.sessionHooks.piCreate = async req => {
    const session = fixtureWriterSession(req, bootId, 'wg_unclean_fixture');
    return { ...session, observeWriterScope: async () => ({
      ...await session.observeWriterScope(), closed: false, membershipComplete: false }) };
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    return failedWriterTurn({ cleanupComplete: false });
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail without confirmed cleanup' });
  assert.equal(first.ok, false);
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'prior_writer_unreconciled');
  assert.equal(fx.observedSessions.length, sessions);
});

test('a partial output character cannot be classified as preserved', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  let emitChunk;
  fx.sessionHooks.piCreate = async req => {
    emitChunk = req.onOutputChunk;
    return fixtureWriterSession(req, bootId, 'wg_partial_character_fixture');
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    const { jobId } = req;
    await emitChunk('\ud83d', jobId);
    return failedWriterTurn({ text: '\ud83d' });
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail with an incomplete output character' });
  assert.equal(first.ok, false);
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'prior_writer_unreconciled');
  assert.equal(successor.body.releaseNextAction, 'retain-and-inspect');
  assert.match(successor.body.releaseRecovery, /verify the named writer, scope, output or effect/iu);
  assert.equal(canRetryResumeRefusal({
    status: 'failed',
    delivery: 'not-dispatched',
    hasRecoveryHold: false,
    code: successor.body.code,
    releaseNextAction: successor.body.releaseNextAction,
  }), false, 'terminal OUTPUT_INVALID must schedule no automatic resume retry');
  assert.equal(fx.observedSessions.length, sessions);
});

test('a positively never-spawned registered job does not block a clean writer handoff', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  let generation;
  fx.sessionHooks.piCreate = async req => {
    const session = fixtureWriterSession(req, bootId, 'wg_never_spawned_fixture');
    generation = session.writerScopeGeneration;
    return session;
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    const { target } = req;
    await writeFile(path.join(target, 'src/app.js'), 'export const retainedJobWork = true;\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' } };
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Retain work after a refused job' });
  assert.equal(first.ok, false);
  const registry = createWriterJobRegistry({ rootDir: fx.rootDir, childId: first.body.childId,
    parentTaskId: 'parent', proc: createProcReader() });
  registry.bind(generation);
  await registry.replay();
  const registration = await registry.intent({ jobKind: 'shell', jobId: 'never_job', callerSessionId: 'fixture_session',
    callerCallId: 'fixture_call', commandDigest: '8'.repeat(64), timeoutMs: 5000 });
  await registry.failed(registration, 'pre-spawn-refused');
  registry.close();
  const prior = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  fx.sessionHooks.museSend = async ({ target }) => {
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'export const retainedJobWork = true;\n');
  };
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Continue the retained work', preRecordRelease: false });
  assert.equal(successor.ok, true, successor.body.error);
  assert.equal(successor.body.worktreePath, prior.worktree.path);
});

test('a started-then-failed registered job without closed namespace proof keeps the checkout held', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  let generation, runningChild;
  fx.sessionHooks.piCreate = async req => {
    const session = fixtureWriterSession(req, bootId, 'wg_failed_job_fixture');
    generation = session.writerScopeGeneration;
    return session;
  };
  fx.sessionHooks.piSend = async req => await reportPromptWritten(req) ?? ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' } });
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail after a job started' });
  assert.equal(first.ok, false);
  const registry = createWriterJobRegistry({ rootDir: fx.rootDir, childId: first.body.childId,
    parentTaskId: 'parent', proc: createProcReader() });
  registry.bind(generation);
  await registry.replay();
  const registration = await registry.intent({ jobKind: 'shell', jobId: 'started_job', callerSessionId: 'fixture_session',
    callerCallId: 'fixture_call', commandDigest: '8'.repeat(64), timeoutMs: 5000 });
  runningChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const closed = new Promise(resolve => runningChild.once('close', resolve));
  t.after(async () => { if (runningChild.exitCode === null && runningChild.signalCode === null) runningChild.kill('SIGKILL'); await closed; });
  await registry.started(registration, runningChild, {
    childPid: runningChild.pid, mountNamespace: 11, networkNamespace: 12, pidNamespace: 13,
  });
  await registry.failed(registration, 'gate-release-failed');
  registry.close();
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'prior_writer_unreconciled');
  assert.equal(successor.body.releaseFirstHold, 'writer-job-scope-unproven',
    `hold code: ${successor.body.code ?? 'missing'}; reason: ${successor.body.releaseReason ?? 'missing'}`);
  assert.equal(fx.observedSessions.length, sessions);
});

test('a cancelled DeepSeek writer hands its retained checkout to a Pi successor', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = {
    async bootId() { return bootId; },
    async list() { return []; },
    async cgroupProcs() { return new Set(); },
    async cgroup() { return null; },
  };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc }, { includeDeepSeek: true });
  fx.sessionHooks.deepseekCreate = async req => fixtureWriterSession(req, bootId, 'wg_ds_cancel_fixture');
  fx.sessionHooks.deepseekSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const cancelledWork = true;\n');
    return {
      turnComplete: false,
      sessionClosed: true,
      cleanupComplete: true,
      sessionRetained: false,
      cancelled: true,
      terminalSummary: { outcome: 'CANCELLED', completeness: 'INCOMPLETE', reason: 'CANCEL_REQUESTED' },
    };
  };
  const cancelled = await fx.invokeNativeSend({
    agentKind: 'deepseek', modelId: fx.deepSeekSeat.model, effortId: 'max',
    writeScope: { prefixes: ['src'] }, message: 'Produce retained work before cancellation',
  });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.status, 'cancelled', JSON.stringify(cancelled.body));
  const worktreePath = (await fx.host.read({
    conversationId: 'parent', childId: cancelled.body.childId })).json.child.worktree.path;
  let successorSawWork = false;
  fx.sessionHooks.piSend = async ({ target }) => {
    assert.equal(target, worktreePath);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'),
      'export const cancelledWork = true;\n');
    successorSawWork = true;
    return null;
  };
  const successor = await fx.invokeNativeSend({
    reopenChildId: cancelled.body.childId,
    agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Continue cancelled writer work',
    preRecordRelease: false,
  });
  assert.equal(successor.ok, true, JSON.stringify(successor.body));
  assert.equal(successor.body.worktreeReused, true);
  assert.equal(successor.body.worktreePath, worktreePath);
  assert.equal(successor.body.reusedFromChildId, cancelled.body.childId);
  assert.equal(successorSawWork, true);
  // The retained checkout survives the handoff with ownership advanced once.
  assert.equal(await readFile(path.join(worktreePath, 'src/app.js'), 'utf8'),
    'export const cancelledWork = true;\n');
});

test('a running registered job keeps the Codex writer and checkout held', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = {
    async bootId() { return bootId; },
    async list() { return []; },
    async cgroupProcs() { return new Set(); },
    async cgroup() { return null; },
  };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  let generation = null;
  fx.sessionHooks.codexCreate = async req => {
    generation = {
      schema: 1, childId: req.childId, creatorChildId: req.worktree.creatorChildId,
      parentTaskId: 'parent', ownerEpoch: req.worktree.ownerEpoch, targetMode: 'isolated-worktree',
      targetPath: req.worktree.path, targetRootIdentity: req.worktree.rootIdentity,
      targetGitIdentity: req.worktree.gitIdentity, targetObjectsIdentity: req.worktree.objectsIdentity,
      gateId: 'wg_running_fixture', grantGenerationId: req.writerScopeAuthority.generationId,
      controllerGeneration: req.writerScopeAuthority.generationId, helperSha256: '3'.repeat(64),
      helperPid: 4242, helperStartTicks: 900, helperNamespacePid: 3,
      namespaceDevice: '4', namespaceInode: '5', namespaceInitPid: 4243,
      namespaceInitStartTicks: 901, leaderPid: 4244, leaderStartTicks: 902,
      leaderSessionId: 4245, leaderProcessGroupId: 4246, bootId,
      observedAt: '2026-11-05T00:00:00.000Z',
    };
    const digest = writerScopeGenerationDigest(generation);
    generation.scopeId = `scope_${digest.slice(0, 32)}`;
    generation.scopeDigest = digest;
    return {
      writerScopeGeneration: generation,
      observeWriterScope: async () => ({ schema: 1, scopeId: generation.scopeId,
        scopeDigest: generation.scopeDigest, closed: false, members: [], membershipComplete: true,
        namespaceInitPresent: true, scopeContinuityProven: true,
        completeScope: false, authoritative: false }),
      releaseWriterScopeObservation: async () => ({ ok: false, blockers: ['fixture'],
        lifecycle: { closed: false, completeScope: false, authoritative: false } }),
    };
  };
  const first = await fx.invokeNativeSend({
    agentKind: 'codex-acp', modelId: fx.codexSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Create a Codex writer with a running job',
  });
  assert.equal(first.ok, true, first.body.error);
  const registry = createWriterJobRegistry({
    rootDir: fx.rootDir, childId: first.body.childId, parentTaskId: 'parent',
    proc: createProcReader(),
  });
  registry.bind(generation);
  await registry.replay();
  const runningChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
    { stdio: 'ignore' });
  const runningClosed = new Promise(resolve => runningChild.once('close', resolve));
  t.after(async () => {
    if (runningChild.exitCode === null && runningChild.signalCode === null) runningChild.kill('SIGKILL');
    await runningClosed;
    registry.close();
  });
  const registration = await registry.intent({
    jobKind: 'shell', jobId: 'running_job', callerSessionId: 'session_running',
    callerCallId: 'call_running', commandDigest: '8'.repeat(64), timeoutMs: 5000,
  });
  await registry.started(registration, runningChild, {
    childPid: runningChild.pid, mountNamespace: 11, networkNamespace: 12, pidNamespace: 13,
  });
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({
    reopenChildId: first.body.childId,
    agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Attempt handoff with a running job',
    preRecordRelease: false,
  });
  assert.equal(successor.ok, false);
  assert.equal(successor.body.delivery, 'not-dispatched');
  assert.match(successor.body.error, /release|reconciliation|job/i);
  assert.ok(successor.body.releaseFirstHold, 'the direct send names the first hold');
  assert.ok(successor.body.releaseNextAction, 'the direct send gives the next action');
  assert.ok(successor.body.releaseRecovery, 'the direct send explains the recovery');
  assert.equal(fx.observedSessions.length, sessions);
  const child = (await fx.host.read({ conversationId: 'parent',
    childId: first.body.childId, complete: true })).json.child;
  const prepared = await fx.host.codexPrepareTransfer({
    conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'held-job-prepare', sourceChildId: first.body.childId,
    idempotencyKey: 'held-job-prepare', expectedHistoryHead: child.historyHead,
    councilRole: 'workhorse', phaseId: 'source', sourceRevision: fx.head,
    objective: 'Continue the retained work', acceptance: 'Preserve the checkout',
    writeScope: { prefixes: ['src'] },
  });
  assert.equal(prepared.ok, false);
  assert.ok(prepared.releaseFirstHold, 'prepared transfer names the first hold');
  assert.ok(prepared.releaseNextAction, 'prepared transfer gives the next action');
  assert.ok(prepared.releaseRecovery, 'prepared transfer explains the recovery');
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir })
    .readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: child.worktree.creatorChildId, worktreePath: child.worktree.path });
  assert.equal(lock.state, 'active');
  assert.equal(lock.activeChildId, first.body.childId);
});

test('a previously released lock cannot launch a successor while same-path transfer is held', async (t) => {
  const fx = await createReuseFixture(t);
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    message: 'Create the prior isolated writer' });
  assert.equal(first.ok, true, first.body.error);
  // invokeNativeSend records a synthetically released lock for this child,
  // matching the legacy-record path without claiming a real release proof.
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'pi', modelId: fx.piSeat.model, message: 'Attempt successor' });
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'checkout_transfer_unavailable');
  assert.equal(successor.body.delivery, 'not-dispatched');
  assert.deepEqual(successor.body.missingHostInputs,
    ['target-transfer-authorization', 'checkout-stability-witness']);
  assert.equal(fx.observedSessions.length, sessions, 'the successor adapter must not start');
  assert.equal(fx.observedMounts.length, 0, 'the retained checkout must not be mounted for a successor');
});

test('a prepared writer transfer stays prepared while same-path transfer is held', async (t) => {
  const fx = await createReuseFixture(t);
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Create scoped work' });
  assert.equal(first.ok, true, first.body.error);
  const child = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId, complete: true })).json.child;
  await fx.recordFixtureRelease(child.childId);
  const prepared = await fx.host.codexPrepareTransfer({ conversationId: 'parent', sourceThreadId: 'parent',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'held-transfer-prep', sourceChildId: child.childId,
    idempotencyKey: 'held-transfer', expectedHistoryHead: child.historyHead, councilRole: 'workhorse',
    phaseId: 'source', sourceRevision: fx.head, objective: 'Continue work', acceptance: 'Keep scope',
    writeScope: { prefixes: ['src'] } });
  assert.equal(prepared.ok, true, prepared.error);
  const sessions = fx.observedSessions.length;
  const dispatched = await fx.invokeNativeTransfer(prepared.json.transferId, { intentId: 'held-transfer-intent' });
  assert.equal(dispatched.ok, false);
  assert.equal(dispatched.body.code, 'checkout_transfer_unavailable');
  assert.equal(dispatched.body.delivery, 'not-dispatched');
  const record = await createChildTransferLedger({ rootDir: fx.rootDir }).read(prepared.json.transferId);
  assert.equal(record.state, 'prepared', 'a held transfer must not reserve or consume dispatch');
  assert.equal(fx.observedSessions.length, sessions, 'the successor adapter must not start');
  assert.equal(fx.observedMounts.length, 0);
});

testWithTransfer('AC1 & AC2: cross-agent and same-agent isolated worktree reuse preserves tracked, staged, untracked, and ignored files across A -> B -> C with full lineage', async (t) => {
  const fx = await createReuseFixture(t);

  // Workhorse A (muse) creates tracked edits, staged edits, untracked files, and ignored files.
  fx.sessionHooks.museSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 1;\n');
    await writeFile(path.join(target, 'src/staged.js'), 'export const staged = true;\n');
    execFileSync('/usr/bin/git', ['-C', target, 'add', 'src/staged.js']);
    await writeFile(path.join(target, 'src/untracked.txt'), 'created-by-A\n');
    await mkdir(path.join(target, 'node_modules'), { recursive: true });
    await writeFile(path.join(target, 'node_modules/cache.txt'), 'ignored-cache-A\n');
    await writeFile(path.join(target, 'local.ignored'), 'ignored-file-A\n');
    return null;
  };

  const first = await fx.invokeNativeSend({
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    message: 'Workhorse A initial changes'
  });
  assert.equal(first.ok, true, JSON.stringify(first.body));
  const childAId = first.body.childId;
  const childA = (await fx.host.read({ conversationId: 'parent', childId: childAId, complete: true })).json.child;
  const checkoutPath = childA.worktree.path;
  const statBefore = await stat(checkoutPath);

  assert.equal(childA.worktree.creatorChildId, childAId);
  assert.equal(childA.worktree.reusedByChildId, undefined);
  assert.equal(childA.worktree.ownerEpoch, 1);

  // Workhorse B (pi) reuses the exact same checkout via reopenChildId (deliberate cross-agent handoff).
  let bSawFiles = false;
  fx.sessionHooks.piSend = async ({ target }) => {
    assert.equal(target, checkoutPath, 'Workhorse B must execute in the exact same checkout path');
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'export const step = 1;\n');
    assert.equal(await readFile(path.join(target, 'src/staged.js'), 'utf8'), 'export const staged = true;\n');
    assert.equal(await readFile(path.join(target, 'src/untracked.txt'), 'utf8'), 'created-by-A\n');
    assert.equal(await readFile(path.join(target, 'node_modules/cache.txt'), 'utf8'), 'ignored-cache-A\n');
    assert.equal(await readFile(path.join(target, 'local.ignored'), 'utf8'), 'ignored-file-A\n');
    const stagedStatus = execFileSync('/usr/bin/git', ['-C', target, 'diff', '--cached', '--name-only'], {
      encoding: 'utf8'
    }).trim();
    assert.equal(stagedStatus, 'src/staged.js', 'staged index state must remain intact without reset');
    bSawFiles = true;
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 2;\n');
    await writeFile(path.join(target, 'src/from-b.txt'), 'created-by-B\n');
    return null;
  };

  const second = await fx.invokeNativeSend({
    reopenChildId: childAId,
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    message: 'Workhorse B continue in same checkout'
  });
  assert.equal(second.ok, true, JSON.stringify(second.body));
  assert.equal(bSawFiles, true);
  assert.equal(second.body.worktreeReused, true);
  assert.equal(second.body.worktreePath, checkoutPath);
  assert.equal(second.body.creatorChildId, childAId);
  assert.equal(second.body.reusedFromChildId, childAId);
  assert.equal(second.body.ownerEpoch, 2);
  assert.equal(typeof second.body.retainedStateDigest, 'string');

  const statAfterB = await stat(checkoutPath);
  assert.equal(statAfterB.ino, statBefore.ino, 'physical directory inode must be unchanged (no recreate/clone)');

  // Verify A's record reflects handoff to B and B's record preserves lineage.
  const childAAfterB = (await fx.host.read({ conversationId: 'parent', childId: childAId, complete: true })).json.child;
  const childBId = second.body.childId;
  const childB = (await fx.host.read({ conversationId: 'parent', childId: childBId, complete: true })).json.child;
  assert.equal(childAAfterB.worktree.reusedByChildId, childBId);
  const handoffHistory = await createChildTaskStore({ rootDir: fx.rootDir }).readHistory({ childId: childAId });
  const handoffEvent = handoffHistory.entries.find(entry => entry.body.kind === 'handoff-attempt');
  assert.equal(handoffEvent?.body.successorChildId, childBId);
  assert.equal(handoffEvent?.body.releaseCommit, undefined);
  assert.equal(handoffHistory.entries.some(entry => entry.body.kind === 'release-record'), false);
  assert.equal(childB.worktree.creatorChildId, childAId);
  assert.equal(childB.worktree.reusedFromChildId, childAId);
  assert.equal(childB.worktree.ownerEpoch, 2);
  await assert.rejects(() => removeRecordedIsolatedWorktree({ ...childB,
    worktree: { ...childB.worktree, cleanupEligible: true } }, { rootDir: fx.rootDir }), /successor alias/);
  assert.equal(await readFile(path.join(checkoutPath, 'src/from-b.txt'), 'utf8'), 'created-by-B\n');

  // Workhorse C (muse again — same-agent recovery / sequential handoff A -> B -> C) via council transfer ledger!
  fx.sessionHooks.museSend = async ({ target }) => {
    assert.equal(target, checkoutPath);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'export const step = 2;\n');
    assert.equal(await readFile(path.join(target, 'src/from-b.txt'), 'utf8'), 'created-by-B\n');
    assert.equal(await readFile(path.join(target, 'src/untracked.txt'), 'utf8'), 'created-by-A\n');
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 3;\n');
    return null;
  };

  await fx.recordFixtureRelease(childBId);
  const prep = await fx.host.codexPrepareTransfer({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'prep-b-to-c',
    sourceChildId: childBId,
    idempotencyKey: 'xfer-b-to-c',
    expectedHistoryHead: childB.historyHead,
    councilRole: 'workhorse',
    phaseId: 'source',
    sourceRevision: fx.head,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    effortId: 'high',
    writeScope: { prefixes: ['.'] },
    objective: 'Finish step 3 in retained checkout',
    acceptance: 'All files from A and B preserved'
  });
  assert.equal(prep.ok, true, prep.error);
  assert.equal(prep.json.handoff.creatorChildId, childAId);
  assert.equal(prep.json.handoff.worktreePath, checkoutPath);

  // Duplicate prepare with same idempotencyKey returns the exact prepared transfer without creating a second transfer.
  const prepDup = await fx.host.codexPrepareTransfer({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'prep-b-to-c-dup',
    sourceChildId: childBId,
    idempotencyKey: 'xfer-b-to-c',
    expectedHistoryHead: childB.historyHead,
    councilRole: 'workhorse',
    phaseId: 'source',
    sourceRevision: fx.head,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    effortId: 'high',
    writeScope: { prefixes: ['.'] },
    objective: 'Finish step 3 in retained checkout',
    acceptance: 'All files from A and B preserved'
  });
  assert.equal(prepDup.ok, true, prepDup.error);
  assert.equal(prepDup.json.transferId, prep.json.transferId);

  const dispCallId = 'disp-b-to-c';
  const untrusted = await fx.host.codexDispatchTransfer({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: dispCallId,
    transferId: prep.json.transferId
  });
  assert.equal(untrusted.ok, false);
  assert.equal(untrusted.code, 'native_origin_required');
  const disp = await fx.invokeNativeTransfer(prep.json.transferId,
    { intentId: 'transfer-b-c', writeScope: { prefixes: ['.'] } });
  assert.equal(disp.ok, true, disp.body.error);
  const childCId = disp.body.childId;
  assert.equal(disp.body.worktreeReused, true);
  assert.equal(disp.body.worktreePath, checkoutPath);
  assert.equal(disp.body.creatorChildId, childAId);
  assert.equal(disp.body.reusedFromChildId, childBId);
  assert.equal(disp.body.ownerEpoch, 3);

  const childC = (await fx.host.read({ conversationId: 'parent', childId: childCId, complete: true })).json.child;
  assert.equal(childC.worktree.creatorChildId, childAId);
  assert.equal(childC.worktree.reusedFromChildId, childBId);
  assert.equal(childC.worktree.ownerEpoch, 3);
  assert.equal(childC.worktree.transferId, prep.json.transferId);
  assert.equal(await readFile(path.join(checkoutPath, 'src/app.js'), 'utf8'), 'export const step = 3;\n');
});



testWithTransfer('a scoped retained checkout transfers through the authenticated route', async (t) => {
  const fx = await createReuseFixture(t);
  fx.sessionHooks.museSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 1;\n');
    await writeFile(path.join(target, 'src/from-a.txt'), 'prior work\n');
    return null;
  };
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Create scoped work' });
  assert.equal(first.ok, true, first.body.error);
  const child = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId, complete: true })).json.child;
  const params = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'scoped-prep', sourceChildId: child.childId,
    idempotencyKey: 'scoped-transfer', expectedHistoryHead: child.historyHead, councilRole: 'workhorse',
    phaseId: 'source', sourceRevision: fx.head, objective: 'Continue scoped work', acceptance: 'Keep scope',
    writeScope: { prefixes: ['src'] } };
  const noScope = await fx.host.codexPrepareTransfer({ ...params, sourceCallId: 'without-scope',
    idempotencyKey: 'without-scope', writeScope: undefined });
  assert.equal(noScope.ok, false);
  assert.equal(noScope.code, 'writer_transfer_scope_required');
  await fx.recordFixtureRelease(child.childId);
  const prepared = await fx.host.codexPrepareTransfer(params);
  assert.equal(prepared.ok, true, prepared.error);
  const changed = await fx.host.codexPrepareTransfer({ ...params, sourceCallId: 'scope-changed',
    writeScope: { prefixes: ['docs'] } });
  assert.equal(changed.ok, false);
  fx.sessionHooks.piSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 0;\n');
    await rm(path.join(target, 'src/from-a.txt'));
    await writeFile(path.join(target, 'src/from-b.txt'), 'successor work\n');
    return null;
  };
  const dispatched = await fx.invokeNativeTransfer(prepared.json.transferId, { intentId: 'scoped-transfer-intent' });
  assert.equal(dispatched.ok, true, dispatched.body.error);
  assert.equal(dispatched.body.worktreeReused, true);
  const inventory = await fx.host.read({ conversationId: 'parent', childId: dispatched.body.childId,
    intentId: 'scoped-transfer-intent', inventory: true });
  assert.equal(inventory.ok, true, inventory.error);
  assert.equal(inventory.json.inventory.acceptanceSnapshot, true);
  const artifact = inventory.json.inventory.artifact;
  const inventoryPage = await fx.host.read({ conversationId: 'parent', childId: dispatched.body.childId,
    artifactSha256: artifact.sha256, artifactBytes: artifact.bytes });
  const changes = JSON.parse(inventoryPage.json.artifact.text).changes;
  assert.deepEqual(changes.map(change => change.path).sort(), ['src/app.js', 'src/from-a.txt', 'src/from-b.txt']);
  const withoutIntent = await fx.host.codexSettleTransfer({ conversationId: 'parent', sourceThreadId: 'parent',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'settle-no-intent',
    transferId: prepared.json.transferId, disposition: 'accepted' });
  assert.equal(withoutIntent.ok, false);
  const settled = await fx.host.codexSettleTransfer({ conversationId: 'parent', sourceThreadId: 'parent',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'settle-intent',
    transferId: prepared.json.transferId, intentId: 'scoped-transfer-intent', disposition: 'accepted' });
  assert.equal(settled.ok, true, settled.error);
  assert.equal(settled.json.state, 'settled');
  assert.equal(settled.json.effectEvidence.intentId, 'scoped-transfer-intent');
  const next = await fx.invokeNativeSend({ reopenChildId: dispatched.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Continue after verified transfer settlement' });
  assert.equal(next.ok, true, next.body.error);
});

testWithTransfer('writer transfer cannot settle while its session remains live', async (t) => {
  const fx = await createReuseFixture(t);
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Create scoped work' });
  assert.equal(first.ok, true, first.body.error);
  const child = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId, complete: true })).json.child;
  await fx.recordFixtureRelease(child.childId);
  const prepared = await fx.host.codexPrepareTransfer({ conversationId: 'parent', sourceThreadId: 'parent',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'live-prep', sourceChildId: child.childId,
    idempotencyKey: 'live-transfer', expectedHistoryHead: child.historyHead, councilRole: 'workhorse',
    phaseId: 'source', sourceRevision: fx.head, objective: 'Continue work', acceptance: 'Keep scope',
    writeScope: { prefixes: ['src'] } });
  assert.equal(prepared.ok, true, prepared.error);
  fx.sessionHooks.piSend = async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: 'live-job', messages: [{ actor: 'agent', messageId: 'live-message', text: 'done for now' }] });
  const dispatched = await fx.invokeNativeTransfer(prepared.json.transferId, { intentId: 'live-transfer-intent' });
  assert.equal(dispatched.ok, true, dispatched.body.error);
  const settled = await fx.host.codexSettleTransfer({ conversationId: 'parent', sourceThreadId: 'parent',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'live-settle',
    transferId: prepared.json.transferId, intentId: 'live-transfer-intent', disposition: 'accepted' });
  assert.equal(settled.ok, false);
  assert.equal(settled.code, 'writer_settlement_evidence_required');
  const stopped = await fx.host.cancel({ conversationId: 'parent', childId: dispatched.body.childId });
  assert.equal(stopped.ok, true, stopped.error);
  const afterClose = await fx.host.codexSettleTransfer({ conversationId: 'parent', sourceThreadId: 'parent',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'closed-settle',
    transferId: prepared.json.transferId, intentId: 'live-transfer-intent', disposition: 'accepted' });
  assert.equal(afterClose.ok, true, afterClose.error);
  assert.equal(afterClose.json.state, 'settled');
});

testWithTransfer('a live reused-session follow-up inventories retained working and index changes', async (t) => {
  const fx = await createReuseFixture(t);
  fx.sessionHooks.museSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 1;\n');
    await writeFile(path.join(target, 'src/from-a.txt'), 'retained\n');
    await writeFile(path.join(target, 'src/staged.js'), 'staged\n');
    execFileSync('/usr/bin/git', ['-C', target, 'add', 'src/staged.js']);
    return null;
  };
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Create retained work' });
  assert.equal(first.ok, true, first.body.error);
  fx.sessionHooks.piSend = async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: 'followup-job', messages: [{ actor: 'agent', messageId: 'followup-first', text: 'ready' }] });
  const second = await fx.invokeNativeSend({ reopenChildId: first.body.childId, agentKind: 'pi',
    modelId: fx.piSeat.model, writeScope: { prefixes: ['src'] }, message: 'Open reused session' });
  assert.equal(second.ok, true, second.body.error);
  fx.sessionHooks.piSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 0;\n');
    await rm(path.join(target, 'src/from-a.txt'));
    execFileSync('/usr/bin/git', ['-C', target, 'reset', '-q', 'HEAD', '--', 'src/staged.js']);
    return { turnComplete: true, sessionClosed: true, cleanupComplete: true,
      nextJobId: 'followup-done', messages: [{ actor: 'agent', messageId: 'followup-last', text: 'done' }] };
  };
  const follow = await fx.invokeNativeSend({ childId: second.body.childId, agentKind: 'pi',
    modelId: fx.piSeat.model, intentId: 'reused-followup', writeScope: { prefixes: ['src'] },
    message: 'Revert and unstage retained work' });
  assert.equal(follow.ok, true, follow.body.error);
  const result = await fx.host.read({ conversationId: 'parent', childId: second.body.childId,
    intentId: 'reused-followup', inventory: true });
  assert.equal(result.json.inventory.acceptanceSnapshot, true);
  const artifact = result.json.inventory.artifact;
  const page = await fx.host.read({ conversationId: 'parent', childId: second.body.childId,
    artifactSha256: artifact.sha256, artifactBytes: artifact.bytes });
  assert.deepEqual(JSON.parse(page.json.artifact.text).changes.map(c => c.path).sort(),
    ['src/app.js', 'src/from-a.txt', 'src/staged.js']);
});

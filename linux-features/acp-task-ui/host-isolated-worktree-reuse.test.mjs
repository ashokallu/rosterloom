// Provider-free host lifecycle and confinement tests for P0 same-checkout isolated worktree reuse
// and read-only main checkout reviewer window stability.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat, symlink, truncate } from 'node:fs/promises';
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
import { assertReusedMountBeforeSpawn } from '../../scripts/acp/stdio-transport.mjs';

const { coreIngress } = createRequire(import.meta.url)('./host-native-origin.js');
const transferPending = DISPATCH_CAPABILITIES.targetTransfer === true ? false
  : 'same-checkout transfer awaits release, scope and stability proof';
const testWithTransfer = (name, fn) => test(name, { skip: transferPending }, fn);

import { createReuseFixture, fixtureWriterSession } from './host-isolated-worktree-reuse.fixture.mjs';

// Adapters report the prompt's transport write, stream the reply, then return a
// provider failure as a terminal result carrying that same text. A thrown error
// or a turn with no observed reply is uncertain delivery, which stays held.
const reportPromptWritten = req => req.onLocalWrite?.({ method: 'session/prompt', requestId: 1,
  observedAt: new Date().toISOString(), completed: true });
const failedWriterTurn = (text, { reason = 'REMOTE_ERROR', cleanupComplete = true } = {}) => ({
  turnComplete: false, sessionClosed: true, cleanupComplete, sessionRetained: false,
  messages: text ? [{ actor: 'agent', text, messageId: 'm_fixture_failed_reply' }] : [],
  terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason },
});

test('reuse fixture removes its root when setup fails', async (t) => {
  let root;
  t.after(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  await t.test('setup throws after the root is created', async (t) => {
    const setupFailure = new Error('injected fixture setup failure');
    await assert.rejects(createReuseFixture(t, {
      storeFactory({ rootDir }) {
        root = path.dirname(rootDir);
        throw setupFailure;
      }
    }), (error) => error === setupFailure);
  });

  assert.ok(root);
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

test('reuse fixture removes its root after a late shutdown write', async (t) => {
  let root;
  let wroteDuringShutdown = false;
  t.after(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  await t.test('shutdown writes into the fixture root', async (t) => {
    const fixture = await createReuseFixture(t, {
      councilRoutes: {
        connect() {},
        async flush() {
          await mkdir(root, { recursive: true });
          await writeFile(path.join(root, 'shutdown-marker'), 'flushed');
          wroteDuringShutdown = true;
        }
      }
    });
    root = fixture.root;
  });

  assert.equal(wroteDuringShutdown, true);
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

test('reuse fixture keeps its root until later hooks finish', async (t) => {
  let root;
  let presentForLaterHook = false;
  await t.test('a hook registered after the fixture still uses its state', async (t) => {
    const fixture = await createReuseFixture(t);
    root = fixture.root;
    // A second host on the same state shuts down here in the restart tests.
    t.after(async () => {
      presentForLaterHook = (await stat(root).catch(() => null))?.isDirectory() === true;
      await mkdir(path.join(fixture.rootDir, 'late-shutdown'), { recursive: true });
    });
  });
  assert.equal(presentForLaterHook, true);
  await assert.rejects(stat(root), { code: 'ENOENT' });
});

test('reuse fixture leaves no root behind when hooks cannot remove it', async (t) => {
  const allowedRoot = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), 'tmp/worktrees');
  await mkdir(allowedRoot, { recursive: true });
  const scratch = await mkdtemp(path.join(allowedRoot, 'reuse-fixture-exit-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const fixtureUrl = new URL('./host-isolated-worktree-reuse.fixture.mjs', import.meta.url).href;
  const cases = {
    // The failure skips every later hook, including the fixture's own.
    'an earlier hook fails': { code: 1, body: `
      t.after(() => { throw new Error('injected hook failure'); });
      await createReuseFixture(t);` },
    'a write lands after removal': { code: 0, body: `
      const fixture = await createReuseFixture(t);
      process.once('beforeExit', () => mkdirSync(fixture.rootDir, { recursive: true }));` },
    'the run is terminated': { signal: 'SIGTERM', body: `
      await createReuseFixture(t);
      process.kill(process.pid, 'SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 30_000));` },
  };
  // Assert only after every child exits, so none can write to removed scratch.
  const results = await Promise.allSettled(Object.entries(cases).map(async ([name, { code = null, signal = null, body }], index) => {
    const fixtureRoot = path.join(scratch, String(index));
    const env = { ...process.env, ACP_REUSE_TEST_ROOT: fixtureRoot };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import test from 'node:test';
      import { mkdirSync } from 'node:fs';
      const { createReuseFixture } = await import(${JSON.stringify(fixtureUrl)});
      test('leak case', async (t) => {${body}
      });`], { env, stdio: 'ignore' });
    const outcome = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
    });
    assert.deepEqual(outcome, { code, signal }, name);
    // The directory itself proves that setup ran; it must hold no fixture root.
    assert.equal((await readdir(fixtureRoot)).length, 0, name);
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
});

test('a released isolated writer cannot receive a follow-up prompt', async (t) => {
  const fx = await createReuseFixture(t);
  fx.sessionHooks.museSend = async () => ({ turnComplete: true, sessionClosed: false,
    cleanupComplete: true, nextJobId: 'idle-job',
    messages: [{ actor: 'agent', messageId: 'idle-message', text: 'ready' }] });
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    message: 'Create the prior isolated writer' });
  assert.equal(first.ok, true, first.body.error);
  await fx.recordFixtureRelease(first.body.childId);
  const callsBefore = fx.observedSessions.length;
  const followUp = await fx.invokeNativeSend({ childId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, message: 'Attempt a follow-up after release' });
  assert.equal(followUp.ok, false);
  assert.equal(followUp.body.code, 'checkout_writer_released');
  assert.equal(followUp.body.delivery, 'not-dispatched');
  assert.equal(fx.observedSessions.length, callsBefore, 'the released writer must not receive another prompt');
});

test('an idle workhorse refreshes its workspace before a follow-up without creating a session', async t => {
  const fx = await createReuseFixture(t);
  let sends = 0;
  fx.sessionHooks.museSend = async ({ target }) => {
    sends++;
    if (sends === 1) {
      await writeFile(path.join(target, 'src/app.js'), 'export const step = 1;\n');
      await writeFile(path.join(target, 'src/feature.js'), 'export const feature = true;\n');
      await writeFile(path.join(target, 'local-note.txt'), 'keep this file\n');
    } else {
      assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'export const step = 1;\n');
      assert.equal(await readFile(path.join(target, 'src/feature.js'), 'utf8'), 'export const feature = true;\n');
      assert.equal(await readFile(path.join(target, 'README.md'), 'utf8'), '# Updated fixture\n');
      assert.equal(await readFile(path.join(target, 'local-note.txt'), 'utf8'), 'keep this file\n');
    }
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'idle-job',
      messages: [{ actor: 'agent', messageId: 'refresh-reply-' + sends, text: 'ready' }] };
  };
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    message: 'Do the first assignment' });
  assert.equal(first.ok, true, first.body.error);
  const before = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  await writeFile(path.join(fx.source, 'src/app.js'), 'export const step = 1;\n');
  await writeFile(path.join(fx.source, 'src/feature.js'), 'export const feature = true;\n');
  await writeFile(path.join(fx.source, 'README.md'), '# Updated fixture\n');
  fx.git('add', 'src/app.js', 'src/feature.js', 'README.md');
  fx.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'integrate');
  const nextHead = fx.git('rev-parse', 'HEAD');
  const follow = await fx.invokeNativeSend({ childId: first.body.childId, agentKind: 'muse', modelId: fx.museSeat.model,
    originHead: nextHead, sourceRevision: nextHead,
    intentId: 'refresh-follow-up', writeScope: { prefixes: ['src/app.js'] },
    message: 'Continue on the integrated project revision' });
  assert.equal(follow.ok, true, follow.body.error);
  const after = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.equal(after.binding.sessionId, before.binding.sessionId);
  assert.equal(after.target, before.target);
  const refreshLock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: before.worktree.creatorChildId ?? before.childId, worktreePath: before.target });
  assert.equal(refreshLock.baseHead, before.worktree.baseHead, 'the original checkout identity remains unchanged');
  assert.equal(refreshLock.inventoryBaseHead, nextHead, 'recovery compares changes against the authorized refreshed snapshot');
  assert.equal(fx.observedSessions.filter(row => row.phase === 'createSession').length, 1);
  assert.equal(sends, 2);

  // After a refresh, a follow-up that omits the scope recovers the exact saved
  // scope on the same session; the refreshed snapshot is not rewritten.
  fx.sessionHooks.museSend = async () => {
    sends++;
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'idle-job',
      messages: [{ actor: 'agent', messageId: 'omitted-reply', text: 'ready' }] };
  };
  const omitted = await fx.invokeNativeSend({ childId: first.body.childId, agentKind: 'muse', modelId: fx.museSeat.model,
    originHead: nextHead, sourceRevision: nextHead, intentId: 'omitted-scope-after-refresh', message: 'Carry on' });
  assert.equal(omitted.ok, true, omitted.body.error);
  assert.equal(sends, 3);
  assert.equal(fx.observedSessions.filter(row => row.phase === 'createSession').length, 1);
  const stable = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: before.worktree.creatorChildId ?? before.childId, worktreePath: before.target });
  assert.equal(stable.inventoryBaseHead, nextHead);

  let started, release;
  const running = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  fx.sessionHooks.museSend = async () => {
    sends++;
    started(); await gate;
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'idle-job',
      messages: [{ actor: 'agent', messageId: 'busy-reply', text: 'ready' }] };
  };
  const pending = fx.invokeNativeSend({ childId: first.body.childId, agentKind: 'muse', modelId: fx.museSeat.model,
    originHead: nextHead, sourceRevision: nextHead, intentId: 'busy-follow-up',
    writeScope: { prefixes: ['src/app.js'] }, message: 'Keep working' });
  fx.beforeShutdown(async () => {
    release();
    await pending;
  });
  const admission = await Promise.race([running.then(() => ({ started: true })),
    pending.then(result => ({ started: false, code: result.body.code, error: result.body.error }))]);
  assert.equal(admission.started, true, JSON.stringify(admission));
  try {
    const replay = await fx.invokeNativeSend({ childId: first.body.childId, agentKind: 'muse', modelId: fx.museSeat.model,
      originHead: nextHead, sourceRevision: nextHead,
      intentId: 'refresh-follow-up', writeScope: { prefixes: ['src/app.js'] },
      message: 'Continue on the integrated project revision' });
    assert.equal(replay.ok, true, replay.body.error);
    const busyRefresh = await fx.invokeNativeSend({ childId: first.body.childId, agentKind: 'muse', modelId: fx.museSeat.model,
      originHead: nextHead, sourceRevision: nextHead, refreshWorkspace: true,
      intentId: 'different-refresh', writeScope: { prefixes: ['src/app.js'] }, message: 'Wait to refresh' });
    assert.equal(busyRefresh.ok, false);
    assert.match(busyRefresh.body.error, /healthy idle session|requires an idle session/);
    assert.equal(sends, 4);
  } finally { release(); }
  assert.equal((await pending).ok, true);
});

test('ignored scratch with a nested repository does not block a same-session refresh', async t => {
  const fx = await createReuseFixture(t);
  let sends = 0;
  const nestedGit = (target, ...args) => execFileSync('git', ['-C', path.join(target, 'tmp/nested'),
    '-c', 'user.name=Nested', '-c', 'user.email=nested@example.invalid', ...args], { encoding: 'utf8' }).trim();
  fx.sessionHooks.museSend = async ({ target }) => {
    sends++;
    if (sends === 1) {
      await writeFile(path.join(target, '.git/info/exclude'), 'tmp\n');
      await mkdir(path.join(target, 'tmp/nested'), { recursive: true });
      nestedGit(target, 'init', '-q');
      nestedGit(target, 'commit', '--allow-empty', '-qm', 'independent');
    }
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'idle-job',
      messages: [{ actor: 'agent', messageId: 'scratch-reply-' + sends, text: 'ready' }] };
  };
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model, message: 'Do the first assignment' });
  assert.equal(first.ok, true, first.body.error);
  const child = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  const nestedHead = nestedGit(child.target, 'rev-parse', 'HEAD');
  await writeFile(path.join(fx.source, 'README.md'), '# Updated fixture\n');
  fx.git('add', 'README.md');
  fx.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'advance');
  const nextHead = fx.git('rev-parse', 'HEAD');
  const follow = await fx.invokeNativeSend({ childId: first.body.childId, agentKind: 'muse', modelId: fx.museSeat.model,
    originHead: nextHead, sourceRevision: nextHead, intentId: 'scratch-follow-up',
    writeScope: { prefixes: ['src/app.js'] }, message: 'Continue on the advanced revision' });
  assert.equal(follow.ok, true, follow.body.code);
  assert.equal(sends, 2);
  assert.equal(await readFile(path.join(child.target, 'README.md'), 'utf8'), '# Updated fixture\n');
  assert.equal(nestedGit(child.target, 'rev-parse', 'HEAD'), nestedHead);
});

test('a project revision changing after refresh is reported without sending the follow-up', async t => {
  const fx = await createReuseFixture(t);
  let sends = 0;
  fx.sessionHooks.museSend = async () => {
    sends++;
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'idle-job',
      messages: [{ actor: 'agent', messageId: 'source-drift-' + sends, text: 'ready' }] };
  };
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model });
  assert.equal(first.ok, true, first.body.error);
  const child = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  await writeFile(path.join(fx.source, 'README.md'), '# Revision one\n');
  fx.git('add', 'README.md');
  fx.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'first revision');
  const nextHead = fx.git('rev-parse', 'HEAD');
  let drifted = false;
  const follow = await fx.invokeNativeSend({ childId: first.body.childId, agentKind: 'muse', modelId: fx.museSeat.model,
    originHead: nextHead, sourceRevision: nextHead, refreshWorkspace: true,
    intentId: 'refresh-before-drift', writeScope: { prefixes: ['src/app.js'] }, message: 'Continue',
    assertCheckoutHook: async () => {
      if (drifted || fx.git('-C', child.target, 'rev-parse', 'HEAD') !== nextHead) return;
      drifted = true;
      await writeFile(path.join(fx.source, 'README.md'), '# Revision two\n');
      fx.git('add', 'README.md');
      fx.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'second revision');
    } });
  assert.equal(drifted, true);
  assert.equal(follow.ok, false);
  assert.match(follow.body.error, /workspace was refreshed, but the project changed/);
  assert.equal(follow.body.delivery, 'not-dispatched');
  assert.equal(fx.git('-C', child.target, 'rev-parse', 'HEAD'), nextHead);
  assert.equal(sends, 1);
  const latest = fx.git('rev-parse', 'HEAD');
  const retry = await fx.invokeNativeSend({ childId: first.body.childId, agentKind: 'muse', modelId: fx.museSeat.model,
    originHead: latest, sourceRevision: latest, refreshWorkspace: true,
    intentId: 'refresh-after-drift', writeScope: { prefixes: ['src/app.js'] }, message: 'Continue' });
  assert.equal(retry.ok, true, retry.body.error);
  assert.equal(sends, 2);
});

test('an owner-panel writer failure with confirmed cleanup remains failed and keeps its checkout', async (t) => {
  const fx = await createReuseFixture(t);
  const bootId = await createProcReader().bootId();
  fx.sessionHooks.codexCreate = async req => fixtureWriterSession(req, bootId, 'wg_owner_failed_fixture');
  fx.sessionHooks.codexSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 1;\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true,
      messages: [{ actor: 'agent', messageId: 'partial-owner-writer', text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' } };
  };
  const request = { conversationId: 'parent', agentKind: 'codex-acp', agentConfig: fx.codexTuple,
    targetMode: 'isolated-worktree', sourceCheckout: fx.source, message: 'Work in the checkout' };
  const grant = await fx.host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const result = await fx.host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed', result.error);
  const read = await fx.host.read({ conversationId: 'parent', childId: result.childId });
  assert.equal(read.ok, true, read.error);
  assert.equal(read.json.child.status, 'failed');
  assert.equal(await readFile(path.join(read.json.child.worktree.path, 'src/app.js'), 'utf8'), 'export const step = 1;\n');
});

test('an ordinary isolated writer binds provider identity and reports the exact release hold', async (t) => {
  const fx = await createReuseFixture(t);
  const grant = await fx.host.codexGrant({ conversationId:'parent', sourceThreadId:'parent',
    sourceTurnId:'turn', sourceHostId:'local', sourceCallId:'fresh-writer-grant' });
  assert.equal(grant.ok, true, grant.error);
  assert.ok(grant.json.dispatchCapabilities.dispatchTargets.includes('isolated-worktree'));
  assert.equal(grant.json.dispatchCapabilities.releaseCommit, false);
  assert.equal(grant.json.dispatchCapabilities.targetTransfer, false);
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    message: 'Create an ordinary release-bound writer' });
  assert.equal(first.ok, true, first.body.error);
  const child = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId,
    complete: true })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: 'parent',
    creatorChildId: child.worktree.creatorChildId ?? child.childId,
    worktreePath: child.worktree.path });
  assert.equal(lock.writerBinding.provider.sessionId, child.binding.sessionId);
  assert.equal(lock.writerBinding.provider.connectionId, child.binding.connectionId);
  assert.match(lock.writerBinding.controllerGeneration, /^[a-f0-9]{16}$/u);
  assert.equal(lock.writerBinding.hostScope, null);

  const held = await fx.host.reconcileCheckout({
    conversationId: 'parent',
    childId: child.childId,
    reason: 'Attempt release after the writer settled',
  });
  assert.equal(held.ok, false);
  assert.equal(held.code, 'checkout_reconciliation_evidence_required');
  assert.ok(held.missingHostInputs.includes('writer-scope'));
  assert.ok(held.missingHostInputs.includes('source:provider'));
  assert.ok(held.missingHostInputs.includes('release-commit-authorization'));
  assert.match(held.releaseReason, /missing host inputs/u);
});

test('an ordinary Codex writer binds a real pre-exec scope generation before prompts', async (t) => {
  const fx = await createReuseFixture(t);
  let authority = null;
  let currentAtLaunch = null;
  fx.sessionHooks.codexCreate = async req => {
    authority = req.writerScopeAuthority;
    currentAtLaunch = authority.isCurrent();
    const generation = {
      schema: 1,
      scopeId: `scope_${'1'.repeat(32)}`,
      scopeDigest: '2'.repeat(64),
      childId: req.childId,
      creatorChildId: req.worktree.creatorChildId,
      parentTaskId: 'parent',
      ownerEpoch: req.worktree.ownerEpoch,
      targetMode: 'isolated-worktree',
      targetPath: req.worktree.path,
      targetRootIdentity: req.worktree.rootIdentity,
      targetGitIdentity: req.worktree.gitIdentity,
      targetObjectsIdentity: req.worktree.objectsIdentity,
      gateId: 'wg_fixture',
      grantGenerationId: req.writerScopeAuthority.generationId,
      controllerGeneration: req.writerScopeAuthority.generationId,
      helperSha256: '3'.repeat(64),
      helperPid: 4242,
      helperStartTicks: 900,
      helperNamespacePid: 3,
      namespaceDevice: '4',
      namespaceInode: '5',
      namespaceInitPid: 4243,
      namespaceInitStartTicks: 901,
      leaderPid: 4244,
      leaderStartTicks: 902,
      leaderSessionId: 4245,
      leaderProcessGroupId: 4246,
      bootId: 'b007-7f3a',
      observedAt: '2026-11-05T00:00:00.000Z',
    };
    const scopeDigest = writerScopeGenerationDigest(generation);
    generation.scopeId = `scope_${scopeDigest.slice(0, 32)}`;
    generation.scopeDigest = scopeDigest;
    return {
      writerScopeGeneration: generation,
      observeWriterScope: async () => ({ schema: 1, scopeId: generation.scopeId,
        scopeDigest: generation.scopeDigest, closed: true, completeScope: false,
        authoritative: false }),
      releaseWriterScopeObservation: async () => ({ ok: false,
        blockers: ["job-effect-inventory-incomplete", "release-authority-unqualified"],
        lifecycle: { closed: true, completeScope: false, authoritative: false },
        jobDecision: { ok: false, reason: "job-effect-inventory-incomplete" } }),
    };
  };
  const sent = await fx.invokeNativeSend({
    agentKind: 'codex-acp',
    modelId: fx.codexSeat.model,
    message: 'Create an ordinary scoped Codex writer',
  });
  assert.equal(sent.ok, true, sent.body.error);
  assert.equal(authority.schema, 1);
  assert.match(authority.generationId, /^grant_[a-f0-9]{32}$/u);
  // Current while the writer starts; retired once its authorizing call ends.
  assert.equal(currentAtLaunch, true);
  assert.equal(authority.isCurrent(), false);
  const child = (await fx.host.read({ conversationId: 'parent', childId: sent.body.childId,
    complete: true })).json.child;
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent',
    creatorChildId: child.worktree.creatorChildId,
    worktreePath: child.worktree.path,
  });
  assert.equal(lock.writerScopeGeneration.childId, child.childId);
  assert.equal(lock.writerScopeGeneration.ownerEpoch, child.worktree.ownerEpoch);
  assert.equal(lock.writerScopeGeneration.targetPath, child.worktree.path);
  assert.equal(lock.writerScopeGeneration.targetRootIdentity, child.worktree.rootIdentity);
  assert.equal(lock.writerScopeGeneration.grantGenerationId, authority.generationId);
  const held = await fx.host.reconcileCheckout({
    conversationId: "parent",
    childId: child.childId,
    reason: "Inspect scoped writer release observation",
  });
  assert.equal(held.ok, false);
  assert.ok(held.missingHostInputs.includes("writer-scope:job-effect-inventory-incomplete"));
  assert.equal(held.writerScopeObservation.ok, false);
  assert.equal(held.writerScopeObservation.lifecycle.authoritative, false);
  const restarted = createAcpChildTaskHost({
    rootDir: fx.rootDir,
    storeFactory: createChildTaskStore,
  });
  try {
    const replayed = await restarted.reconcileCheckout({
      conversationId: "parent",
      childId: child.childId,
      reason: "Inspect replayed writer jobs after restart",
    });
    assert.equal(replayed.ok, false);
    assert.equal(replayed.writerScopeObservation.restartReplay, true);
    assert.ok(replayed.writerScopeObservation.blockers.includes("live-writer-scope-unobserved"));
    assert.ok(replayed.missingHostInputs.includes("writer-scope:job-effect-inventory-incomplete"));
  } finally {
    await restarted.shutdown();
  }
});

test('a completed Codex writer dynamically hands preserved checkout state to a cross-agent successor', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = {
    async bootId() { return bootId; },
    async list() { return []; },
    async cgroupProcs() { return new Set(); },
    async cgroup() { return '/fixture/acp-writer-release'; },
  };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  fx.sessionHooks.codexSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 1;\n');
    await writeFile(path.join(target, 'src/staged.js'), 'export const staged = true;\n');
    execFileSync('/usr/bin/git', ['-C', target, 'add', 'src/staged.js']);
    await writeFile(path.join(target, 'src/untracked.txt'), 'created-by-codex\n');
    await mkdir(path.join(target, 'node_modules'), { recursive: true });
    await writeFile(path.join(target, 'node_modules/cache.txt'), 'ignored-cache-codex\n');
    return null;
  };
  let generation = null;
  fx.sessionHooks.codexCreate = async req => {
    generation = {
      schema: 1,
      scopeId: `scope_${'1'.repeat(32)}`,
      scopeDigest: '2'.repeat(64),
      childId: req.childId,
      creatorChildId: req.worktree.creatorChildId,
      parentTaskId: 'parent',
      ownerEpoch: req.worktree.ownerEpoch,
      targetMode: 'isolated-worktree',
      targetPath: req.worktree.path,
      targetRootIdentity: req.worktree.rootIdentity,
      targetGitIdentity: req.worktree.gitIdentity,
      targetObjectsIdentity: req.worktree.objectsIdentity,
      gateId: 'wg_fixture',
      grantGenerationId: req.writerScopeAuthority.generationId,
      controllerGeneration: req.writerScopeAuthority.generationId,
      helperSha256: '3'.repeat(64),
      helperPid: 4242,
      helperStartTicks: 900,
      helperNamespacePid: 3,
      namespaceDevice: '4',
      namespaceInode: '5',
      namespaceInitPid: 4243,
      namespaceInitStartTicks: 901,
      leaderPid: 4244,
      leaderStartTicks: 902,
      leaderSessionId: 4245,
      leaderProcessGroupId: 4246,
      bootId,
      observedAt: '2026-11-05T00:00:00.000Z',
    };
    const scopeDigest = writerScopeGenerationDigest(generation);
    generation.scopeId = `scope_${scopeDigest.slice(0, 32)}`;
    generation.scopeDigest = scopeDigest;
    return {
      writerScopeGeneration: generation,
      observeWriterScope: async () => ({
        schema: 1,
        scopeId: generation.scopeId,
        scopeDigest: generation.scopeDigest,
        closed: true,
        members: [],
        membershipComplete: true,
        namespaceInitPresent: false,
        scopeContinuityProven: true,
        completeScope: false,
        authoritative: false,
      }),
      releaseWriterScopeObservation: async () => ({
        ok: false,
        blockers: ["release-observation-fixture"],
        lifecycle: { closed: true, completeScope: false, authoritative: false },
      }),
    };
  };
  const first = await fx.invokeNativeSend({
    agentKind: 'codex-acp', modelId: fx.codexSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Complete the prior Codex writer',
  });
  assert.equal(first.ok, true, first.body.error);
  const prior = (await fx.host.read({
    conversationId: 'parent', childId: first.body.childId, complete: true,
  })).json.child;
  assert.equal(await readFile(path.join(prior.worktree.path, 'src/app.js'), 'utf8'),
    'export const step = 1;\n');
  assert.equal(await readFile(path.join(prior.worktree.path, 'src/untracked.txt'), 'utf8'),
    'created-by-codex\n');
  assert.equal(await readFile(path.join(prior.worktree.path, 'node_modules/cache.txt'), 'utf8'),
    'ignored-cache-codex\n');
  const settledJobs = createWriterJobRegistry({
    rootDir: fx.rootDir, childId: first.body.childId, parentTaskId: 'parent',
    proc: createProcReader(),
  });
  settledJobs.bind(generation);
  await settledJobs.replay();
  const jobChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
    { stdio: 'ignore' });
  const jobClosed = new Promise(resolve => jobChild.once('close', resolve));
  fx.beforeShutdown(async () => {
    if (jobChild.exitCode === null && jobChild.signalCode === null) jobChild.kill('SIGKILL');
    await jobClosed;
    settledJobs.close();
  });
  const jobRegistration = await settledJobs.intent({
    jobKind: 'shell', jobId: 'settled_job', callerSessionId: 'session_settled',
    callerCallId: 'call_settled', commandDigest: '7'.repeat(64), timeoutMs: 5000,
  });
  await settledJobs.started(jobRegistration, jobChild, {
    childPid: jobChild.pid, mountNamespace: 21, networkNamespace: 22, pidNamespace: 23,
  });
  jobChild.kill('SIGKILL');
  await jobClosed;
  await settledJobs.settled(jobRegistration, { exitCode: null, terminationSignal: 'SIGKILL' });
  const replayedJobs = createWriterJobRegistry({
    rootDir: fx.rootDir, childId: first.body.childId, parentTaskId: 'parent',
    proc: createProcReader(),
  });
  replayedJobs.bind(generation);
  await replayedJobs.replay();
  const replayedJob = replayedJobs.snapshot().jobs[0];
  assert.equal(replayedJob.sandbox.namespaceClosed, true);
  replayedJobs.close();
  const granted = await fx.host.codexGrant({
    conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'release-route-grant',
  });
  assert.equal(granted.ok, true, granted.error);
  assert.equal(DISPATCH_CAPABILITIES.targetTransfer, false);
  assert.equal(granted.json.dispatchCapabilities.releaseCommit, true);
  assert.equal(granted.json.dispatchCapabilities.targetTransfer, true);
  assert.ok(granted.json.dispatchCapabilities.dispatchTargets.includes('isolated-worktree'));
  const priorLock = await createChildTransferLedger({ rootDir: fx.rootDir })
    .readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: prior.worktree.creatorChildId, worktreePath: prior.worktree.path });
  assert.equal(priorLock.state, 'released');
  assert.match(priorLock.releaseEvidenceDigest, /^[a-f0-9]{64}$/);
  assert.equal(priorLock.writerBinding.bootId, bootId);
  assert.equal(priorLock.writerBinding.hostScope.confinement, 'pid-namespace');
  assert.equal(priorLock.writerBinding.hostScope.namespaceDevice, '4');
  assert.equal(priorLock.writerBinding.hostScope.namespaceInode, '5');
  let successorSawState = false;
  fx.sessionHooks.piSend = async ({ target }) => {
    assert.equal(target, prior.worktree.path);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'export const step = 1;\n');
    assert.equal(await readFile(path.join(target, 'src/staged.js'), 'utf8'),
      'export const staged = true;\n');
    assert.equal(await readFile(path.join(target, 'src/untracked.txt'), 'utf8'),
      'created-by-codex\n');
    assert.equal(await readFile(path.join(target, 'node_modules/cache.txt'), 'utf8'),
      'ignored-cache-codex\n');
    assert.equal(execFileSync('/usr/bin/git', ['-C', target, 'diff', '--cached', '--name-only'], {
      encoding: 'utf8',
    }).trim(), 'src/staged.js');
    successorSawState = true;
    return null;
  };
  const successor = await fx.invokeNativeSend({
    reopenChildId: first.body.childId,
    agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Reuse the released checkout',
    preRecordRelease: false,
  });
  assert.equal(successor.ok, true, JSON.stringify(successor.body));
  assert.equal(successorSawState, true);
  assert.equal(successor.body.reusedFromChildId, first.body.childId);
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir })
    .readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: prior.worktree.creatorChildId, worktreePath: prior.worktree.path });
  assert.equal(lock.state, 'active');
  assert.equal(lock.activeChildId, successor.body.childId);
  assert.equal(lock.ownerEpoch, 2);
});

test('a completed DeepSeek writer dynamically hands preserved checkout state to a cross-agent successor', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = {
    async bootId() { return bootId; },
    async list() { return []; },
    async cgroupProcs() { return new Set(); },
    async cgroup() { return null; },
  };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc }, { includeDeepSeek: true });
  fx.sessionHooks.deepseekSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const deepseek = true;\n');
    await writeFile(path.join(target, 'src/staged.js'), 'export const deepseekStaged = true;\n');
    execFileSync('/usr/bin/git', ['-C', target, 'add', 'src/staged.js']);
    await writeFile(path.join(target, 'src/untracked.txt'), 'created-by-deepseek\n');
    await mkdir(path.join(target, 'node_modules'), { recursive: true });
    await writeFile(path.join(target, 'node_modules/cache.txt'), 'ignored-cache-deepseek\n');
    return null;
  };
  fx.sessionHooks.deepseekCreate = async req => {
    assert.match(req.writerScopeAuthority.generationId, /^grant_[a-f0-9]{32}$/u);
    return fixtureWriterSession(req, bootId, 'wg_deepseek_fixture');
  };
  const first = await fx.invokeNativeSend({
    agentKind: 'deepseek',
    modelId: fx.deepSeekSeat.model,
    effortId: 'max',
    writeScope: { prefixes: ['src'] },
    message: 'Complete the prior DeepSeek writer',
  });
  assert.equal(first.ok, true, first.body.error);
  const prior = (await fx.host.read({
    conversationId: 'parent', childId: first.body.childId, complete: true,
  })).json.child;
  assert.equal(await readFile(path.join(prior.worktree.path, 'src/app.js'), 'utf8'),
    'export const deepseek = true;\n');
  assert.equal(await readFile(path.join(prior.worktree.path, 'src/untracked.txt'), 'utf8'),
    'created-by-deepseek\n');
  const granted = await fx.host.codexGrant({
    conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'deepseek-release-route-grant',
  });
  assert.equal(granted.ok, true, granted.error);
  assert.equal(DISPATCH_CAPABILITIES.targetTransfer, false);
  assert.equal(granted.json.dispatchCapabilities.releaseCommit, true);
  assert.equal(granted.json.dispatchCapabilities.targetTransfer, true);
  assert.ok(granted.json.dispatchCapabilities.dispatchTargets.includes('isolated-worktree'));
  const priorLock = await createChildTransferLedger({ rootDir: fx.rootDir })
    .readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: prior.worktree.creatorChildId, worktreePath: prior.worktree.path });
  assert.equal(priorLock.state, 'released');
  assert.match(priorLock.releaseEvidenceDigest, /^[a-f0-9]{64}$/);
  assert.equal(priorLock.writerBinding.hostScope.confinement, 'pid-namespace');
  let successorSawState = false;
  fx.sessionHooks.piSend = async ({ target }) => {
    assert.equal(target, prior.worktree.path);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'),
      'export const deepseek = true;\n');
    assert.equal(await readFile(path.join(target, 'src/staged.js'), 'utf8'),
      'export const deepseekStaged = true;\n');
    assert.equal(await readFile(path.join(target, 'src/untracked.txt'), 'utf8'),
      'created-by-deepseek\n');
    assert.equal(await readFile(path.join(target, 'node_modules/cache.txt'), 'utf8'),
      'ignored-cache-deepseek\n');
    assert.equal(execFileSync('/usr/bin/git', ['-C', target, 'diff', '--cached', '--name-only'], {
      encoding: 'utf8',
    }).trim(), 'src/staged.js');
    successorSawState = true;
    return null;
  };
  const successor = await fx.invokeNativeSend({
    reopenChildId: first.body.childId,
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'Reuse the released DeepSeek checkout',
    preRecordRelease: false,
  });
  assert.equal(successor.ok, true, JSON.stringify(successor.body));
  assert.equal(successorSawState, true);
  assert.equal(successor.body.reusedFromChildId, first.body.childId);
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir })
    .readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: prior.worktree.creatorChildId, worktreePath: prior.worktree.path });
  assert.equal(lock.state, 'active');
  assert.equal(lock.activeChildId, successor.body.childId);
  assert.equal(lock.ownerEpoch, 2);
});

test('a completed Pi writer dynamically hands preserved checkout state to a cross-agent successor', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = {
    async bootId() { return bootId; },
    async list() { return []; },
    async cgroupProcs() { return new Set(); },
    async cgroup() { return null; },
  };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  fx.sessionHooks.piSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const pi = true;\n');
    await writeFile(path.join(target, 'src/staged.js'), 'export const piStaged = true;\n');
    execFileSync('/usr/bin/git', ['-C', target, 'add', 'src/staged.js']);
    await writeFile(path.join(target, 'src/untracked.txt'), 'created-by-pi\n');
    await mkdir(path.join(target, 'node_modules'), { recursive: true });
    await writeFile(path.join(target, 'node_modules/cache.txt'), 'ignored-cache-pi\n');
    return null;
  };
  fx.sessionHooks.piCreate = async req => {
    assert.match(req.writerScopeAuthority.generationId, /^grant_[a-f0-9]{32}$/u);
    return fixtureWriterSession(req, bootId, 'wg_pi_fixture');
  };
  const first = await fx.invokeNativeSend({
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'Complete the prior Pi writer',
  });
  assert.equal(first.ok, true, first.body.error);
  const prior = (await fx.host.read({
    conversationId: 'parent', childId: first.body.childId, complete: true,
  })).json.child;
  const granted = await fx.host.codexGrant({
    conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'pi-release-route-grant',
  });
  assert.equal(granted.ok, true, granted.error);
  assert.equal(DISPATCH_CAPABILITIES.targetTransfer, false);
  assert.equal(granted.json.dispatchCapabilities.releaseCommit, true);
  assert.equal(granted.json.dispatchCapabilities.targetTransfer, true);
  const priorLock = await createChildTransferLedger({ rootDir: fx.rootDir })
    .readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: prior.worktree.creatorChildId, worktreePath: prior.worktree.path });
  assert.equal(priorLock.state, 'released');
  assert.match(priorLock.releaseEvidenceDigest, /^[a-f0-9]{64}$/);
  assert.equal(priorLock.writerBinding.hostScope.confinement, 'pid-namespace');
  let successorSawState = false;
  fx.sessionHooks.museSend = async ({ target }) => {
    assert.equal(target, prior.worktree.path);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'),
      'export const pi = true;\n');
    assert.equal(await readFile(path.join(target, 'src/staged.js'), 'utf8'),
      'export const piStaged = true;\n');
    assert.equal(await readFile(path.join(target, 'src/untracked.txt'), 'utf8'),
      'created-by-pi\n');
    assert.equal(await readFile(path.join(target, 'node_modules/cache.txt'), 'utf8'),
      'ignored-cache-pi\n');
    assert.equal(execFileSync('/usr/bin/git', ['-C', target, 'diff', '--cached', '--name-only'], {
      encoding: 'utf8',
    }).trim(), 'src/staged.js');
    successorSawState = true;
    return null;
  };
  const successor = await fx.invokeNativeSend({
    reopenChildId: first.body.childId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'Reuse the released Pi checkout',
    preRecordRelease: false,
  });
  assert.equal(successor.ok, true, JSON.stringify(successor.body));
  assert.equal(successorSawState, true);
  assert.equal(successor.body.reusedFromChildId, first.body.childId);
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir })
    .readCheckoutOwnership({ parentTaskId: 'parent',
      creatorChildId: prior.worktree.creatorChildId, worktreePath: prior.worktree.path });
  assert.equal(lock.state, 'active');
  assert.equal(lock.activeChildId, successor.body.childId);
  assert.equal(lock.ownerEpoch, 2);
});

for (const cleanupComplete of [true, false]) test(
  `a failed MiniMax writer hands the same checkout to DeepSeek (${cleanupComplete ? 'closed' : 'reconciliation required'})`, async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = {
    async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; },
  };
  // A cleanly closed session schedules its own prompt-free recovery. Hold that
  // timer so the replacement always arrives while recovery is still pending.
  const recoveryTimers = new Set();
  const automaticResumeClock = {
    schedule: run => { const timer = { run }; recoveryTimers.add(timer); return timer; },
    cancel: timer => { recoveryTimers.delete(timer); },
  };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc, automaticResumeClock },
    { includeMcode: true, includeDeepSeek: true });
  let emitChunk;
  fx.sessionHooks.mcodeCreate = async req => {
    emitChunk = req.onOutputChunk;
    return fixtureWriterSession(req, bootId, 'wg_mcode_fixture');
  };
  fx.sessionHooks.mcodeSend = async req => {
    const { target, jobId } = req;
    await reportPromptWritten(req);
    await emitChunk('Partial MiniMax reply', jobId);
    await writeFile(path.join(target, 'src/app.js'), 'modified by minimax\n');
    await writeFile(path.join(target, 'src/staged.js'), 'staged by minimax\n');
    execFileSync('/usr/bin/git', ['-C', target, 'add', 'src/staged.js']);
    await writeFile(path.join(target, 'src/untracked.txt'), 'untracked by minimax\n');
    await mkdir(path.join(target, 'node_modules'), { recursive: true });
    await writeFile(path.join(target, 'node_modules/kept.txt'), 'ignored by git\n');
    return failedWriterTurn('Partial MiniMax reply', { reason: 'EVIDENCE_BOUND_EXCEEDED', cleanupComplete });
  };
  const failed = await fx.invokeNativeSend({ agentKind: 'mcode', modelId: fx.mcodeSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Work before an interrupted session' });
  assert.equal(failed.ok, false);
  assert.equal(failed.body.status, cleanupComplete ? 'failed' : 'reconciliation-required', JSON.stringify(failed.body));
  const prior = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  if (!cleanupComplete)
    assert.equal(prior.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION',
      'the interrupted session retains a protocol-resume hold');
  assert.equal(recoveryTimers.size, cleanupComplete ? 1 : 0);
  const target = prior.worktree.path;
  let observed = false;
  fx.sessionHooks.deepseekSend = async request => {
    assert.equal(request.target, target);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'modified by minimax\n');
    assert.equal(await readFile(path.join(target, 'src/staged.js'), 'utf8'), 'staged by minimax\n');
    assert.equal(await readFile(path.join(target, 'src/untracked.txt'), 'utf8'), 'untracked by minimax\n');
    assert.equal(await readFile(path.join(target, 'node_modules/kept.txt'), 'utf8'), 'ignored by git\n');
    assert.equal(execFileSync('/usr/bin/git', ['-C', target, 'diff', '--cached', '--name-only'],
      { encoding: 'utf8' }).trim(), 'src/staged.js');
    observed = true;
    return null;
  };
  const successor = await fx.invokeNativeSend({ reopenChildId: failed.body.childId,
    agentKind: 'deepseek', modelId: fx.deepSeekSeat.model, effortId: 'max',
    writeScope: { prefixes: ['src'] }, message: 'Continue the retained MiniMax work', preRecordRelease: false });
  assert.equal(successor.ok, true, JSON.stringify(successor.body));
  assert.equal(successor.body.reusedFromChildId, failed.body.childId);
  assert.equal(observed, true);
  assert.equal(recoveryTimers.size, 0, 'the replacement retires the predecessor recovery');
  if (!cleanupComplete) {
    const released = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
    assert.equal(released.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION',
      'verified checkout transfer must not erase the independent resume hold');
  }
});

test('a normal ACP end turn without text records an observed failed reply', async t => {
  const fx = await createReuseFixture(t);
  fx.sessionHooks.museSend = async () => ({
    messages: [], turnComplete: false, sessionClosed: false, sessionRetained: true, nextJobId: "after-empty",
    terminalSummary: {
      outcome: "FAILED", completeness: "COMPLETE", reason: "EMPTY_RESULT", stopReason: "NORMAL_COMPLETION",
    },
  });
  const sent = await fx.invokeNativeSend({ message: "Review the project", writeScope: { prefixes: ["src"] } });
  assert.equal(sent.ok, false);
  assert.equal(sent.body.delivery, "response-observed");
  const child = (await fx.host.read({ conversationId: "parent", childId: sent.body.childId })).json.child;
  assert.ok(child.activity.some(event => event.stage === "failed-after-response"));
  assert.equal(child.messages.some(message => message.actor === "agent"), false);
});

test('a closed failed Workhorse hands its retained checkout and missing-intent effects to a successor', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = {
    async bootId() { return bootId; },
    async list() { return []; },
    async cgroupProcs() { return new Set(); },
    async cgroup() { return null; },
  };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  fx.sessionHooks.piCreate = async req => fixtureWriterSession(req, bootId, 'wg_pi_failed_fixture');
  fx.sessionHooks.piSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const recovered = true;\n');
    await writeFile(path.join(target, 'src/first.js'), 'export const first = true;\n');
    await writeFile(path.join(target, 'src/second.js'), 'export const second = true;\n');
    return {
      turnComplete: false,
      sessionClosed: true,
      cleanupComplete: true,
      sessionRetained: false,
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'MAX_TURN_REQUESTS' },
    };
  };

  // A scoped council Writer need not invent optional intent bookkeeping. The
  // native call identity gives the host a stable durable intent instead.
  const failed = await fx.invokeNativeSend({
    agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Produce retained changes before the bound failure',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.body.status, 'failed', JSON.stringify(failed.body));
  assert.match(failed.body.intentId, /^native_[a-f0-9]{64}$/u);
  const failedId = failed.body.childId;
  const failedRead = await fx.host.read({ conversationId: 'parent', childId: failedId });
  assert.equal(failedRead.json.child.status, 'failed');
  assert.equal(failedRead.json.child.lastFailure.diagnostic.sessionClosed, true);
  assert.equal(failedRead.json.child.lastFailure.diagnostic.cleanupComplete, true);
  const worktreePath = failedRead.json.child.worktree.path;

  // Stopping the pending automatic recovery leaves the closed writer failed.
  const stopped = await fx.host.cancel({ conversationId: 'parent', childId: failedId });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.json?.automaticResumeStopped, true);
  // There is no live job left to cancel. That refusal is terminal evidence,
  // not a reason to fence the already closed writer again.
  const noLiveJob = await fx.host.cancel({ conversationId: 'parent', childId: failedId });
  assert.equal(noLiveJob.ok, false);
  assert.match(noLiveJob.error, /already ended/);
  assert.equal((await fx.host.read({ conversationId: 'parent', childId: failedId })).json.child.status, 'failed');

  const inventory = await fx.host.read({ conversationId: 'parent', childId: failedId,
    intentId: failed.body.intentId, inventory: true });
  assert.equal(inventory.ok, true, inventory.error);
  assert.equal(inventory.json.inventory.acceptanceSnapshot, true);
  assert.equal(inventory.json.inventory.changedFiles, 3);

  const transferParams = {
    conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'failed-writer-recovery', sourceChildId: failedId,
    expectedHistoryHead: failedRead.json.child.historyHead, councilRole: 'workhorse',
    phaseId: 'source', sourceRevision: fx.head, objective: 'Recover the failed writer responsibility',
    acceptance: 'Preserve and inspect all retained source changes', writeScope: { prefixes: ['src'] },
  };
  const staleScope = await fx.host.codexPrepareTransfer({ ...transferParams,
    sourceCallId: 'failed-writer-stale-scope', idempotencyKey: 'failed-writer-stale-scope',
    writeScope: { prefixes: ['docs'] } });
  assert.equal(staleScope.ok, false);
  assert.equal(staleScope.code, 'scope_changed');

  const prepared = await fx.host.codexPrepareTransfer({ ...transferParams,
    idempotencyKey: 'failed-writer-recovery' });
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(prepared.json.destination.agentKind, 'muse');
  const released = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: failedRead.json.child.worktree.creatorChildId,
    worktreePath,
  });
  assert.equal(released.state, 'released');
  assert.equal(released.reconciledByChildId, failedId);

  let successorSawRetainedWork = false;
  fx.sessionHooks.museSend = async ({ target }) => {
    assert.equal(target, worktreePath);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'export const recovered = true;\n');
    assert.equal(await readFile(path.join(target, 'src/first.js'), 'utf8'), 'export const first = true;\n');
    assert.equal(await readFile(path.join(target, 'src/second.js'), 'utf8'), 'export const second = true;\n');
    successorSawRetainedWork = true;
    return null;
  };
  const dispatched = await fx.invokeNativeTransfer(prepared.json.transferId, {
    intentId: 'failed-writer-successor', preRecordRelease: false,
  });
  assert.equal(dispatched.ok, true, dispatched.body.error);
  assert.equal(dispatched.body.worktreeReused, true);
  assert.equal(dispatched.body.worktreePath, worktreePath);
  assert.equal(successorSawRetainedWork, true);

  const sessions = fx.observedSessions.length;
  const replay = await fx.invokeNativeTransfer(prepared.json.transferId, {
    intentId: 'failed-writer-successor', preRecordRelease: false,
  });
  assert.equal(replay.ok, true, replay.body.error);
  assert.equal(replay.body.destinationChildId, dispatched.body.childId);
  assert.equal(fx.observedSessions.length, sessions, 'an exact transfer replay must not contact another writer');
});

test('a failed, cleanly closed writer preserves partial output and hands its checkout to a successor', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  let emitChunk;
  fx.sessionHooks.piCreate = async req => {
    emitChunk = req.onOutputChunk;
    return fixtureWriterSession(req, bootId, 'wg_throw_fixture');
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    await writeFile(path.join(req.target, 'src/app.js'), 'export const partialWork = true;\n');
    await emitChunk('Retained partial reply', req.jobId);
    return failedWriterTurn('Retained partial reply');
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Write before a clean adapter failure' });
  assert.equal(first.ok, false);
  const prior = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.equal(prior.lastFailure.diagnostic.sessionClosed, true);
  assert.equal(prior.lastFailure.diagnostic.cleanupComplete, true);
  assert.equal(prior.durableOutput.partial, true);
  let successorSawWork = false;
  fx.sessionHooks.museSend = async ({ target }) => {
    assert.equal(target, prior.worktree.path);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'export const partialWork = true;\n');
    successorSawWork = true;
  };
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Continue the retained work', preRecordRelease: false });
  assert.equal(successor.ok, true, successor.body.error);
  assert.equal(successor.body.worktreeReused, true);
  assert.equal(successorSawWork, true);
});

test('a thrown adapter error stays uncertain and keeps its checkout from a successor', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  fx.sessionHooks.piCreate = async req => fixtureWriterSession(req, bootId, 'wg_uncertain_fixture');
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    await writeFile(path.join(req.target, 'src/app.js'), 'export const partialWork = true;\n');
    throw Object.assign(new Error('fixture adapter failure'),
      { code: 'REMOTE_ERROR', sessionClosed: true, cleanupComplete: true });
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Throw after the prompt is written' });
  assert.equal(first.ok, false);
  const prior = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(successor.ok, false);
  assert.equal(successor.body.code, 'WRITE_SCOPE_UNVERIFIED');
  assert.equal(successor.body.delivery, 'not-dispatched');
  assert.equal(fx.observedSessions.length, sessions, 'no successor starts');
  assert.equal(await readFile(path.join(prior.worktree.path, 'src/app.js'), 'utf8'), 'export const partialWork = true;\n');
});

test('late output during a failed writer handoff keeps its checkout held', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  let emitChunk, writerJobId;
  fx.sessionHooks.piCreate = async req => {
    emitChunk = req.onOutputChunk;
    return fixtureWriterSession(req, bootId, 'wg_late_fixture');
  };
  fx.sessionHooks.piSend = async req => {
    await reportPromptWritten(req);
    writerJobId = req.jobId;
    await emitChunk('Partial reply', req.jobId);
    return failedWriterTurn('Partial reply');
  };
  const first = await fx.invokeNativeSend({ agentKind: 'pi', modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Fail after output' });
  assert.equal(first.ok, false);
  let lateObserved = false;
  fx.inventoryHooks.before = async () => {
    fx.inventoryHooks.before = null;
    await assert.rejects(() => emitChunk('Late reply', writerJobId),
      error => ['OUTPUT_LATE', 'OUTPUT_IDENTITY_MISMATCH'].includes(error.code));
    lateObserved = true;
  };
  const sessions = fx.observedSessions.length;
  const successor = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'muse', modelId: fx.museSeat.model, writeScope: { prefixes: ['src'] },
    message: 'Attempt to continue', preRecordRelease: false });
  assert.equal(successor.ok, false);
  assert.equal(lateObserved, true, 'the output must arrive while the handoff is being inspected');
  const prior = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.ok(prior.outputReconciliation || prior.durableOutput?.invalidated,
    'late output must leave a durable output hold');
  assert.equal(fx.observedSessions.length, sessions, 'no successor may start while output is unresolved');
});

for (const mode of ['idle', 'integrated', 'integrated retry', 'integrated staged',
  'queued', 'failed verification', 'source drift', 'cancelled repair']) {
  test('retained workspace conflict holds the original until repair verification for ' + mode, async t => {
    const fx = await createReuseFixture(t);
    const integrated = mode.startsWith('integrated');
    // Only the overlap and its retained copy are writable. The source
    // absorbs an already present README edit outside the repair scope.
    const scope = { prefixes: integrated ? ['p00-overlap.txt', 'p00-retained.txt'] : ['.'] };
    const prompts = [];
    let worktree;
    let settleBusy;
    let signalBusy;
    const busy = new Promise(resolve => { signalBusy = resolve; });
    const busyGate = new Promise(resolve => { settleBusy = resolve; });
    let sourceHead;
    const original = 'Continue the authorized work after preparation.';
    const tail = 'Continue after the earlier queued task.';
    const remainsHeld = ['integrated staged', 'failed verification', 'source drift', 'cancelled repair'].includes(mode);
    const gitInTarget = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' }).trim();
    fx.sessionHooks.museSend = async req => {
      worktree = req.target;
      prompts.push({ text: req.text, sessionId: req.sessionId, connectionId: req.connectionId });
      if (prompts.length === 1) await writeFile(path.join(worktree, 'p00-overlap.txt'), 'retained local work\n');
      if (prompts.length === 1 && mode === 'integrated staged') {
        await writeFile(path.join(worktree, 'README.md'), 'distinct staged input');
        gitInTarget('add', 'README.md');
      }
      if (prompts.length === 1 && integrated)
        await writeFile(path.join(worktree, 'README.md'), 'unrelated source change');
      if (req.text === 'Occupy the retained session.') {
        signalBusy();
        await busyGate;
      }
      if (req.text.startsWith('Workspace repair only.') && mode === 'cancelled repair')
        return { turnComplete: false, sessionClosed: true, cancelled: true, cleanupComplete: true, messages: [] };
      if (req.text.startsWith('Workspace repair only.') && mode !== 'failed verification') {
        assert.ok(req.text.includes(sourceHead));
        assert.ok(!req.text.includes(original));
        await writeFile(path.join(worktree, 'p00-retained.txt'), await readFile(path.join(worktree, 'p00-overlap.txt')));
        await rm(path.join(worktree, 'p00-overlap.txt'));
        if (integrated) gitInTarget('restore', '--staged', '--worktree', 'README.md');
        gitInTarget('merge', '--ff-only', sourceHead);
        if (mode === 'integrated retry')
          await writeFile(path.join(worktree, 'README.md'), 'unexpected edit');
        if (mode === 'source drift') {
          await writeFile(path.join(fx.source, 'p00-drift.txt'), 'later source revision\n');
          fx.git('add', 'p00-drift.txt');
          fx.git('commit', '-qm', 'drift during repair');
        }
      }
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: req.jobId,
        messages: [{ actor: 'agent', messageId: 'p00-agent-' + prompts.length, text: 'Fixture turn complete.' }] };
    };

    const start = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
      intentId: 'p00-start', writeScope: scope, message: 'Establish the retained writer.' });
    assert.equal(start.ok, true, start.body?.code);
    const childId = start.body.childId;
    const continuing = { childId, agentKind: 'muse', modelId: fx.museSeat.model, writeScope: scope };
    let busySend;
    fx.beforeShutdown(async () => {
      settleBusy();
      await busySend;
    });
    try {
      if (mode === 'queued') {
        busySend = fx.invokeNativeSend({ ...continuing, intentId: 'p00-busy', message: 'Occupy the retained session.' });
        await busy;
      }
      await writeFile(path.join(fx.source, 'p00-overlap.txt'), 'updated source work\n');
      fx.git('add', 'p00-overlap.txt');
      if (integrated) {
        await writeFile(path.join(fx.source, 'README.md'), 'unrelated source change');
        fx.git('add', 'README.md');
      }
      fx.git('commit', '-qm', 'advance source into an untracked collision');
      sourceHead = fx.git('rev-parse', 'HEAD');
      const originalRequest = { ...continuing, originHead: sourceHead, sourceRevision: mode === 'queued' ? fx.head : sourceHead,
        intentId: 'p00-original', message: original };
      const originalSend = fx.invokeNativeSend({ ...originalRequest, ...(mode === 'queued' ? { completion: 'accepted' } : {}) });
      if (mode === 'queued') {
        const receipt = await Promise.race([originalSend, new Promise(resolve => {
          const timer = setTimeout(() => resolve({ body: { code: 'fixture_queue_admission_timeout' } }), 3500);
          timer.unref();
        })]);
        if (receipt.body.queued !== true) {
          settleBusy();
          assert.fail(receipt.body.error ?? receipt.body.code ?? 'fixture_queue_ack_missing');
        }
        const tailReceipt = await fx.invokeNativeSend({ ...originalRequest, intentId: 'p00-tail', message: tail, completion: 'accepted' });
        assert.equal(tailReceipt.body.queued, true);
        assert.equal(prompts.length, 2);
        settleBusy();
        await busySend;
        const deadline = Date.now() + 16000;
        let delivered = false;
        let queue;
        while (!delivered && Date.now() < deadline) {
          const snapshot = await fx.host.read({ conversationId: fx.selection.conversationId, childId });
          queue = snapshot.json?.followUps;
          delivered = queue?.draining === false && [receipt.body.messageId, tailReceipt.body.messageId].every(messageId =>
            queue.recent.some(item => item.messageId === messageId && item.state === 'delivered'));
          if (!delivered) await new Promise(resolve => setTimeout(resolve, 40));
        }
        if (!delivered) {
          const kinds = prompts.map(({ text }) => text === original ? 'original' : text === tail ? 'tail' :
            text.startsWith('Workspace repair only.') ? 'repair' : 'other');
          const states = [receipt.body.messageId, tailReceipt.body.messageId].map(id => {
            const row = [...(queue?.items ?? []), ...(queue?.recent ?? [])].find(entry => entry.messageId === id);
            const reason = row?.reason ?? '';
            return [row?.state ?? 'missing', row?.delivery ?? 'missing', /authoriz|grant|revok/.test(reason),
              /scope/.test(reason), /session|binding/.test(reason), /workspace|repair/.test(reason)].join('/');
          });
          assert.fail(['queued_repair_unreleased', ...kinds, ...states].join(' '));
        }
        assert.ok(prompts.findIndex(prompt => prompt.text === original) < prompts.findIndex(prompt => prompt.text === tail));
      } else {
        let result = await originalSend;
        if (mode === 'integrated staged') {
          assert.equal(result.body.repairReadback, 'workspace-effects-unverified');
          assert.equal(result.body.beforeContact, true);
        }
        if (mode === 'integrated retry') {
          assert.equal(result.body.code, 'workspace_repair_held');
          assert.equal(result.body.beforeContact, true);
          assert.equal(result.body.repairStage, 'readback');
          assert.equal(result.body.repairReadback, 'workspace-effects-unverified');
          assert.equal(gitInTarget('rev-parse', 'HEAD'), sourceHead);
          assert.equal(prompts.length, 2);
          assert.equal(await readFile(path.join(worktree, 'README.md'), 'utf8'), 'unexpected edit');
          gitInTarget('restore', 'README.md');
          result = await fx.invokeNativeSend({ ...originalRequest, intentId: 'retry-integrated-edit' });
        }
        assert.equal(result.ok, !remainsHeld, result.body?.code ?? 'fixture_send_receipt_missing');
      }

      const repairs = prompts.filter(prompt => prompt.text.startsWith('Workspace repair only.'));
      assert.equal(repairs.length, 1);
      assert.equal(repairs[0].sessionId, prompts[0].sessionId);
      assert.equal(repairs[0].connectionId, prompts[0].connectionId);
      assert.equal(gitInTarget('show', 'stash@{0}^3:p00-overlap.txt'), 'retained local work');
      if (remainsHeld) {
        assert.equal(prompts.filter(prompt => prompt.text === original).length, 0);
        const retained = mode === 'source drift' || mode === 'integrated staged' ? 'p00-retained.txt' : 'p00-overlap.txt';
        assert.equal(await readFile(path.join(worktree, retained), 'utf8'), 'retained local work\n');
      } else {
        assert.equal(prompts.filter(prompt => prompt.text === original).length, 1);
        assert.ok(prompts.findIndex(prompt => prompt.text === original) > prompts.indexOf(repairs[0]));
        assert.equal(gitInTarget('rev-parse', 'HEAD'), sourceHead);
        assert.equal(await readFile(path.join(worktree, 'p00-retained.txt'), 'utf8'), 'retained local work\n');
      }
      await fx.invokeNativeSend({ ...originalRequest, ...(mode === 'queued' ? { completion: 'accepted' } : {}) });
      assert.equal(prompts.filter(prompt => prompt.text.startsWith('Workspace repair only.')).length, 1);
      assert.equal(prompts.filter(prompt => prompt.text === original).length, remainsHeld ? 0 : 1);
    } finally {
      settleBusy();
      if (busySend) await busySend.catch(() => {});
      if (mode === 'queued') await fx.host.shutdown();
    }
  });
}

test('owner follow-up and Compact now refresh the retained granted checkout', async t => {
  const fx = await createReuseFixture(t);
  const conversationId = fx.selection.conversationId;
  const prompts = [];
  let expectedHead = fx.head;
  fx.sessionHooks.museSend = async request => {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: request.target, encoding: 'utf8' }).trim();
    assert.equal(head, expectedHead);
    prompts.push(request.text);
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
      messages: [{ actor: 'agent', messageId: 'owner-freshness-' + prompts.length, text: 'Fixture turn complete.' }] };
  };
  const start = await fx.host.startGrantedChild({ conversationId, agentKind: 'muse', message: 'Start from the owner panel.' });
  assert.equal(start.ok, true, start.code);
  const childId = start.json.childId;
  const before = (await fx.host.read({ conversationId, childId })).json.child;
  assert.equal(before.projectRoot ?? null, null);
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const key = { parentTaskId: conversationId, creatorChildId: childId, worktreePath: before.target };
  const oldLock = await ledger.readCheckoutOwnership(key);
  await ledger.setCheckoutRefreshFence({ ...key, childId, id: 'interrupted-pre-marker', acquire: true,
    expectedEpoch: oldLock.ownerEpoch, expectedWriterBindingDigest: writerBindingFingerprint(oldLock.writerBinding) });
  const advance = async name => {
    await writeFile(path.join(fx.source, name), 'source update\n');
    fx.git('add', name);
    fx.git('commit', '-qm', 'advance the owner project');
    expectedHead = fx.git('rev-parse', 'HEAD');
  };
  await advance('owner-follow-up.txt');
  const follow = await fx.host.sendGrantedFollowUp({ conversationId, childId, message: 'Continue from the owner panel.' });
  assert.equal(follow.ok, true, follow.code);
  assert.equal((await ledger.readCheckoutOwnership(key)).workspaceRefreshId, null);
  await advance('owner-compact.txt');
  const compact = await fx.host.sendGrantedFollowUp({ conversationId, childId, message: '/compact', compactNow: true });
  assert.equal(compact.ok, true, compact.code);
  assert.deepEqual(prompts.slice(1), ['Continue from the owner panel.', '/compact']);
  const after = (await fx.host.read({ conversationId, childId })).json.child;
  assert.equal(after.binding.sessionId, before.binding.sessionId);
  assert.equal(after.worktree.ownerEpoch, before.worktree.ownerEpoch);
});

for (const fault of ['none', 'backup', 'outside scope']) {
  test('narrow repair verifies upstream delta and host backup custody with ' + fault, async t => {
    const fx = await createReuseFixture(t);
    const scope = { prefixes: ['p00'] };
    const prompts = [];
    let targetHead;
    let checkout;
    const bundleRoot = path.join(fx.rootDir, 'workspace-repair-backups');
    const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();
    fx.sessionHooks.museSend = async request => {
      checkout = request.target;
      prompts.push(request.text);
      if (prompts.length === 1) {
        await mkdir(path.join(checkout, 'p00'));
        await writeFile(path.join(checkout, 'p00', 'overlap.txt'), 'saved user work\n');
      } else if (request.text.startsWith('Workspace repair only.')) {
        git('stash', 'drop');
        await rm(path.join(checkout, 'p00', 'overlap.txt'));
        git('merge', '--ff-only', targetHead);
        if (fault === 'backup') {
          const [folder] = await readdir(bundleRoot);
          await truncate(path.join(bundleRoot, folder, 'saved.bundle'), 16);
        } else if (fault === 'outside scope') {
          await writeFile(path.join(checkout, 'outside-p00.txt'), 'writer edit outside the scope\n');
        }
      }
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
        messages: [{ actor: 'agent', messageId: 'narrow-repair-' + prompts.length, text: 'Fixture turn complete.' }] };
    };
    const start = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
      intentId: 'narrow-start', writeScope: scope, message: 'Start a narrow writer.' });
    assert.equal(start.ok, true);
    await mkdir(path.join(fx.source, 'p00'));
    await writeFile(path.join(fx.source, 'p00', 'overlap.txt'), 'committed incoming work\n');
    await writeFile(path.join(fx.source, 'outside-p00.txt'), 'committed outside prefix\n');
    fx.git('add', 'p00', 'outside-p00.txt');
    fx.git('commit', '-qm', 'incoming scope and outside prefix');
    targetHead = fx.git('rev-parse', 'HEAD');
    const params = { childId: start.body.childId, agentKind: 'muse', modelId: fx.museSeat.model, writeScope: scope,
      originHead: targetHead, sourceRevision: targetHead, intentId: 'narrow-follow', message: 'Original scoped follow-up.' };
    const result = await fx.invokeNativeSend(params);
    assert.equal(result.ok, fault === 'none', result.body?.code);
    assert.equal(prompts.filter(prompt => prompt.startsWith('Workspace repair only.')).length, 1);
    assert.equal(prompts.includes(params.message), fault === 'none');
    await fx.invokeNativeSend(params);
    assert.equal(prompts.filter(prompt => prompt === params.message).length, fault === 'none' ? 1 : 0);
    if (fault === 'none') {
      const [folder] = await readdir(bundleRoot);
      const file = path.join(bundleRoot, folder, 'saved.bundle');
      const [head, ref] = git('bundle', 'list-heads', file).split(' ');
      git('fetch', '--no-write-fetch-head', file, ref);
      assert.equal(git('show', head + '^3:p00/overlap.txt'), 'saved user work');
    }
  });
}

async function prepareRepairCollision(t, afterMerge) {
  const fx = await createReuseFixture(t);
  const counts = { sends: 0, repairTurns: 0 };
  let checkout;
  let sourceHead;
  fx.sessionHooks.museSend = async request => {
    checkout = request.target;
    counts.sends++;
    if (counts.sends === 1) await writeFile(path.join(checkout, 'backup-collision.txt'), 'retained before backup\n');
    if (request.text.startsWith('Workspace repair only.')) {
      counts.repairTurns++;
      await rm(path.join(checkout, 'backup-collision.txt'));
      execFileSync('git', ['merge', '--ff-only', sourceHead], { cwd: checkout, stdio: 'ignore' });
      await afterMerge?.(fx, checkout);
    }
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
      messages: [{ actor: 'agent', messageId: 'backup-fixture-' + counts.sends, text: 'Fixture turn complete.' }] };
  };
  const scope = { prefixes: ['.'] };
  const start = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    intentId: 'backup-start', writeScope: scope, message: 'Start the retained checkout.' });
  assert.equal(start.ok, true);
  await writeFile(path.join(fx.source, 'backup-collision.txt'), 'incoming source\n');
  fx.git('add', 'backup-collision.txt');
  fx.git('commit', '-qm', 'advance into a collision');
  sourceHead = fx.git('rev-parse', 'HEAD');
  const childId = start.body.childId;
  const params = { childId, agentKind: 'muse', modelId: fx.museSeat.model, writeScope: scope,
    originHead: sourceHead, sourceRevision: sourceHead, intentId: 'backup-follow', message: 'Continue the task.' };
  return { fx, checkout, childId, params, counts };
}

test('failed backup publishes no repair lease and allows an authorized retry', async t => {
  const { fx, checkout, childId, params, counts } = await prepareRepairCollision(t);
  const unavailable = path.join(fx.rootDir, 'workspace-repair-backups');
  await writeFile(unavailable, 'fixture blocks the host backup directory');
  const failed = await fx.invokeNativeSend(params);
  assert.equal(failed.ok, false);
  assert.equal(counts.sends, 1);
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: fx.selection.conversationId,
    creatorChildId: childId, worktreePath: checkout });
  assert.equal(lock.workspaceRepair ?? null, null);
  assert.equal(await readFile(path.join(checkout, 'backup-collision.txt'), 'utf8'), 'retained before backup\n');

  await rm(unavailable);
  assert.equal((await fx.invokeNativeSend({ ...params, intentId: 'backup-follow-retry' })).ok, true);
  assert.equal(counts.repairTurns, 1);
  assert.equal(counts.sends, 3);
  assert.equal((await fx.invokeNativeSend(params)).ok, false);
  assert.equal(counts.sends, 3);
});

test('a settled repair refreshes an advanced source before sending one authorized follow-up', async t => {
  const edits = Array.from({ length: 4 }, (_, i) => 'retained-' + i + '.txt');
  const { fx, checkout, childId, params, counts } = await prepareRepairCollision(t, async fixture => {
    await writeFile(path.join(fixture.source, 'latest.txt'), 'new source');
    fixture.git('add', 'latest.txt');
    fixture.git('commit', '-m', 'advance while repairing');
  });
  for (const name of edits) await writeFile(path.join(checkout, name), name);
  const held = await fx.invokeNativeSend(params);
  assert.equal(held.ok, false);
  assert.deepEqual(counts, { sends: 2, repairTurns: 1 });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: fx.selection.conversationId,
    creatorChildId: childId, worktreePath: checkout });
  assert.equal(lock.workspaceRepair.state, 'held');
  assert.equal(lock.workspaceRepair.settled, true);
  assert.equal(lock.workspaceRepair.evidence.target, params.originHead);
  const latest = fx.git('rev-parse', 'HEAD');
  assert.notEqual(latest, params.originHead);
  const retry = { ...params, intentId: 'retry-after-advance', originHead: latest, sourceRevision: latest };
  const stale = await fx.invokeNativeSend({ ...params, intentId: 'stale-after-advance', message: 'check stale authority' });
  assert.equal(stale.ok, false);
  const sequencer = path.join(checkout, '.git', 'sequencer');
  await mkdir(sequencer);
  const unfinished = await fx.invokeNativeSend({ ...retry, intentId: 'unfinished-after-advance', message: 'check while Git is busy' });
  assert.equal(unfinished.ok, false);
  assert.deepEqual(counts, { sends: 2, repairTurns: 1 });
  await rm(sequencer, { recursive: true });

  const send = fx.sessionHooks.museSend;
  let headAtSend;
  fx.sessionHooks.museSend = async request => {
    headAtSend = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
    return send(request);
  };
  const result = await fx.invokeNativeSend(retry);
  assert.equal(result.ok, true);
  assert.deepEqual(counts, { sends: 3, repairTurns: 1 });
  assert.ok(headAtSend);
  assert.equal(headAtSend, latest);
  assert.equal(await readFile(path.join(checkout, 'latest.txt'), 'utf8'), 'new source');
  for (const name of edits) assert.equal(await readFile(path.join(checkout, name), 'utf8'), name);
  assert.equal((await fx.invokeNativeSend(retry)).ok, true);
  assert.deepEqual(counts, { sends: 3, repairTurns: 1 });
});

for (const mode of ['directly', 'after one refused refresh']) {
  test('an owner message held by its repair is released once at an advanced source ' + mode, async t => {
    const fx = await createReuseFixture(t);
    const conversationId = fx.selection.conversationId;
    const prompts = [];
    let checkout, sourceHead, signalBusy, settleBusy, busySend;
    const busy = new Promise(resolve => { signalBusy = resolve; });
    const gate = new Promise(resolve => { settleBusy = resolve; });
    const headOf = cwd => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    const advance = async (name, text) => {
      await writeFile(path.join(fx.source, name), text);
      fx.git('add', name);
      fx.git('commit', '-qm', 'advance the owner project');
      return fx.git('rev-parse', 'HEAD');
    };
    fx.sessionHooks.museSend = async request => {
      checkout = request.target;
      const repair = request.text.startsWith('Workspace repair only.');
      prompts.push({ text: repair ? 'repair' : request.text, head: headOf(checkout) });
      if (prompts.length === 1) await writeFile(path.join(checkout, 'owner-collision.txt'), 'retained local work\n');
      if (request.text === 'Keep the session occupied.') {
        signalBusy();
        await gate;
      }
      if (repair) {
        await rm(path.join(checkout, 'owner-collision.txt'));
        execFileSync('git', ['merge', '--ff-only', sourceHead], { cwd: checkout, stdio: 'ignore' });
        await advance('owner-latest.txt', 'advanced during repair\n');
      }
      return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
        messages: [{ actor: 'agent', messageId: 'owner-held-' + prompts.length, text: 'Fixture turn complete.' }] };
    };
    fx.beforeShutdown(async () => {
      settleBusy();
      await busySend?.catch(() => {});
    });
    // Only a writer with a recorded scope can be repaired. The owner then
    // continues that same session from the panel.
    const start = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
      intentId: 'owner-held-start', writeScope: { prefixes: ['.'] }, message: 'Start the retained checkout.' });
    assert.equal(start.ok, true, start.body?.code);
    const childId = start.body.childId;
    const followUp = message => fx.host.sendGrantedFollowUp({ conversationId, childId, message });
    const waitFor = async (label, predicate) => {
      const deadline = Date.now() + 20000;
      do {
        const queue = (await fx.host.read({ conversationId, childId })).json?.followUps;
        if (queue && predicate(queue)) return;
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      assert.fail(label);
    };
    const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
    const repairRecord = async () => (await ledger.readCheckoutOwnership({ parentTaskId: conversationId,
      creatorChildId: childId, worktreePath: checkout })).workspaceRepair;
    const isHeld = messageId => queue => queue.draining === false &&
      queue.items[0]?.messageId === messageId && queue.items[0].state === 'held';

    busySend = followUp('Keep the session occupied.');
    await busy;
    sourceHead = await advance('owner-collision.txt', 'incoming source\n');
    const original = await followUp('Original held task.');
    assert.equal(original.json.queued, true);
    settleBusy();
    await busySend;
    await waitFor('repair_did_not_hold_the_message', isHeld(original.json.messageId));
    const repaired = await repairRecord();
    assert.equal(repaired.state, 'held');
    assert.equal(repaired.settled, true);

    const triggers = ['First later task.'];
    if (mode !== 'directly') {
      // Git's own lock lets every read pass and stops only the merge, so the
      // repair proof is saved before the refresh is refused.
      const indexLock = path.join(checkout, '.git', 'index.lock');
      await writeFile(indexLock, '');
      assert.equal((await followUp(triggers[0])).json.queued, true);
      const deadline = Date.now() + 20000;
      while ((await repairRecord()).state !== 'verified' && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal((await repairRecord()).state, 'verified');
      await waitFor('refused_refresh_did_not_keep_the_hold', isHeld(original.json.messageId));
      assert.equal(prompts.length, 3);
      await rm(indexLock);
      await advance('owner-later.txt', 'advanced while held\n');
      triggers.push('Second later task.');
    }
    const last = await followUp(triggers.at(-1));
    assert.equal(last.json.queued, true);
    await waitFor('held_message_not_released', queue => queue.draining === false && queue.items.length === 0 &&
      queue.recent.some(row => row.messageId === last.json.messageId && row.state === 'delivered'));
    const latest = fx.git('rev-parse', 'HEAD');
    assert.deepEqual(prompts.slice(2).map(prompt => prompt.text), ['repair', 'Original held task.', ...triggers]);
    assert.ok(prompts.slice(3).every(prompt => prompt.head === latest));
  });
}

test('a transient branch hold re-arms the exact queued task ahead of later work', async t => {
  const fx = await createReuseFixture(t);
  const prompts = [];
  let signalBusy, settleBusy, busySend;
  const busy = new Promise(resolve => { signalBusy = resolve; });
  const gate = new Promise(resolve => { settleBusy = resolve; });
  const scope = { prefixes: ['.'] };
  fx.sessionHooks.museSend = async request => {
    prompts.push(request.text);
    if (request.text === 'Keep the session occupied.') {
      signalBusy();
      await gate;
    }
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
      messages: [{ actor: 'agent', messageId: 'branch-hold-' + prompts.length, text: 'Fixture turn complete.' }] };
  };
  const start = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    intentId: 'branch-start', writeScope: scope, message: 'Start the retained checkout.' });
  assert.equal(start.ok, true);
  const childId = start.body.childId;
  const base = { childId, agentKind: 'muse', modelId: fx.museSeat.model, writeScope: scope };
  const conversationId = fx.selection.conversationId;
  const waitFor = async predicate => {
    const deadline = Date.now() + 20000;
    do {
      const snapshot = await fx.host.read({ conversationId, childId });
      if (predicate(snapshot.json?.followUps)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    assert.fail('workspace_queue_state_not_observed');
  };
  try {
    busySend = fx.invokeNativeSend({ ...base, intentId: 'branch-busy', message: 'Keep the session occupied.' });
    await busy;
    const branch = fx.git('symbolic-ref', '--short', 'HEAD');
    await writeFile(path.join(fx.source, 'branch-update.txt'), 'committed source\n');
    fx.git('add', 'branch-update.txt');
    fx.git('commit', '-qm', 'advance the recorded source branch');
    const originHead = fx.git('rev-parse', 'HEAD');
    const queued = { ...base, originHead, sourceRevision: fx.head, completion: 'accepted' };
    const original = { ...queued, intentId: 'branch-held', message: 'First queued task.' };
    const first = await fx.invokeNativeSend(original);
    const tail = await fx.invokeNativeSend({ ...queued, intentId: 'branch-tail', message: 'Later queued task.' });
    assert.equal(first.body.queued, true);
    assert.equal(tail.body.queued, true);
    fx.git('switch', '-c', 'temporarily-selected');
    settleBusy();
    await busySend;
    await waitFor(queue => queue?.items?.[0]?.messageId === first.body.messageId && queue.items[0].state === 'held');
    assert.equal(prompts.length, 2);
    fx.git('switch', branch);
    const trigger = await fx.invokeNativeSend({ ...queued, intentId: 'branch-trigger', message: 'Trigger after returning to the source branch.' });
    assert.equal(trigger.body.queued, true);
    await waitFor(queue => queue?.draining === false && [first.body.messageId, tail.body.messageId, trigger.body.messageId]
      .every(messageId => queue.recent.some(row => row.messageId === messageId && row.state === 'delivered')));
    assert.deepEqual(prompts.slice(2), [original.message, 'Later queued task.', 'Trigger after returning to the source branch.']);
    await fx.invokeNativeSend(original);
    assert.equal(prompts.filter(prompt => prompt === original.message).length, 1);
  } finally {
    settleBusy();
    if (busySend) await busySend.catch(() => {});
    await fx.host.shutdown();
  }
});

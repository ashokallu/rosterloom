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
import { assertReusedMountBeforeSpawn } from '../../scripts/acp/stdio-transport.mjs';

const { coreIngress } = createRequire(import.meta.url)('./host-native-origin.js');
const transferPending = DISPATCH_CAPABILITIES.targetTransfer === true ? false
  : 'same-checkout transfer awaits release, scope and stability proof';
const testWithTransfer = (name, fn) => test(name, { skip: transferPending }, fn);

import { createReuseFixture, fixtureWriterSession } from './host-isolated-worktree-reuse.fixture.mjs';

test('ignored changes outside declared prefixes are held and oversized coverage is refused', async (t) => {
  const fx = await createReuseFixture(t);
  const ignored = path.join(fx.source, 'outside.ignored');
  await writeFile(ignored, 'before');
  const baseline = await captureBaseline(fx.source);
  await writeFile(ignored, 'after');
  const result = await inventoryCheckout(fx.source, baseline, { scopePrefixes: ['src'] });
  assert.equal(result.acceptanceSnapshot, false);
  assert.ok(result.outsideScope.includes('outside.ignored'));
  await truncate(ignored, 8 * 1024 * 1024 + 1);
  await assert.rejects(captureBaseline(fx.source), /unsupported or oversized/);
});

test('an ignored nested repository leaves tracked changes inspectable but not accepted', async (t) => {
  const fx = await createReuseFixture(t);
  const baseline = await captureBaseline(fx.source);
  await writeFile(path.join(fx.source, 'src/app.js'), 'export const step = 1;\n');
  const nested = path.join(fx.source, 'tmp', 'nested-repository');
  await mkdir(nested, { recursive: true });
  execFileSync('git', ['init', '-q', nested]);
  await writeFile(path.join(nested, 'fixture.txt'), 'fixture\n');

  const result = await inventoryCheckout(fx.source, baseline, { scopePrefixes: ['src'] });
  assert.equal(result.ok, true);
  assert.equal(result.complete, false);
  assert.equal(result.acceptanceSnapshot, false);
  assert.ok(result.changes.some(row => row.path === 'src/app.js'));
  assert.ok(result.unsupported.some(row => row.path === 'tmp/nested-repository' &&
    row.kind === 'unsupported' && row.reason === 'special-file'));
  assert.ok(result.outsideScope.includes('tmp/nested-repository'));
  const retained = await captureBaseline(fx.source);
  assert.equal(retained.states['tmp/nested-repository'].kind, 'unsupported');
  const unchanged = await inventoryCheckout(fx.source, retained, { scopePrefixes: ['src'] });
  assert.equal(unchanged.acceptanceSnapshot, false);
  assert.ok(unchanged.unsupported.some(row => row.path === 'tmp/nested-repository'));
  await rm(nested, { recursive: true });
  const removed = await inventoryCheckout(fx.source, retained, { scopePrefixes: ['.'] });
  assert.equal(removed.acceptanceSnapshot, false);
  assert.ok(removed.unsupported.some(row => row.path === 'tmp/nested-repository' && row.kind === 'baseline-unsupported'));
});

test('the retained checkout digest changes when an ignored file becomes executable', async (t) => {
  const fx = await createReuseFixture(t);
  const ignored = path.join(fx.source, 'mode.ignored');
  await writeFile(ignored, 'ignored executable\n', { mode: 0o644 });
  await chmod(ignored, 0o644);
  const info = await stat(fx.source);
  const worktree = { baseHead: fx.head, rootIdentity: `${info.dev}:${info.ino}` };
  const before = await captureRetainedWorktreeStateDigest(fx.source, worktree, inventoryCheckout);
  await chmod(ignored, 0o755);
  const after = await captureRetainedWorktreeStateDigest(fx.source, worktree, inventoryCheckout);
  assert.notEqual(after, before);
});



test('AC2 (clean checkout) & AC3: fencing prior writers, rejecting concurrent successor races, incompatible writeScope, and symlink replacement', async (t) => {
  const fx = await createReuseFixture(t);

  // Start Workhorse A on a clean checkout (no modifications).
  const first = await fx.invokeNativeSend({
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'Inspect clean checkout'
  });
  assert.equal(first.ok, true, JSON.stringify(first.body));
  const childAId = first.body.childId;
  const childA = (await fx.host.read({ conversationId: 'parent', childId: childAId, complete: true })).json.child;
  const checkoutPath = childA.worktree.path;

  // 1. Incompatible writeScope on successor is rejected without mutating ownership.
  const badScope = await fx.invokeNativeSend({
    reopenChildId: childAId,
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    writeScope: { prefixes: ['docs'] },
    message: 'Attempt incompatible writeScope'
  });
  assert.equal(badScope.ok, false);
  assert.equal(badScope.body.code, 'scope_changed');

  const sessionsBeforeInputs = fx.observedSessions.length;
  const withInputs = await fx.invokeNativeSend({ reopenChildId: childAId, agentKind: 'pi',
    modelId: fx.piSeat.model, writeScope: { prefixes: ['src'] },
    intentId: 'reuse-with-inputs',
    inputs: [{ source: 'README.md', destination: 'src/evidence.md', purpose: 'evidence' }],
    message: 'Attempt reuse with prepared input' });
  assert.equal(withInputs.ok, false);
  assert.equal(withInputs.body.code, transferPending ? 'checkout_transfer_unavailable' : 'reused_checkout_inputs_unsupported');
  assert.equal(fx.observedSessions.length, sessionsBeforeInputs);

  // 3. Forged caller identity / wrong conversationId is rejected.
  const forged = await fx.host.codexSend({
    conversationId: 'other-parent',
    sourceThreadId: 'other-parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'forged-1',
    reopenChildId: childAId,
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    effortId: 'high',
    targetMode: 'isolated-worktree',
    councilRole: 'workhorse',
    phaseId: 'source',
    sourceRevision: fx.head,
    message: 'Forged caller'
  });
  assert.equal(forged.ok, false);

  await t.test('successor race, prior-writer fencing and symlink replacement after handoff',
    { skip: transferPending }, async () => {
  // 4. Concurrent race between two successors (B1 and B2) attempting to claim A's checkout simultaneously.
  let enteredFirstCreate;
  let releaseFirstCreate;
  const firstCreateEntered = new Promise((r) => {
    enteredFirstCreate = r;
  });
  const firstCreateGate = new Promise((r) => {
    releaseFirstCreate = r;
  });
  let piCreates = 0;
  fx.sessionHooks.piCreate = async (req) => {
    piCreates += 1;
    if (piCreates === 1) {
      const recorded = await fx.host.loadRecordedWriteTarget(req.childId);
      assert.equal(recorded.worktreePath, checkoutPath);
      assert.equal(recorded.ownerEpoch, 2);
      const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
      await assert.rejects(() => ledger.assertCheckoutWritable({ parentTaskId: 'parent',
        creatorChildId: childAId, worktreePath: checkoutPath, childId: childAId, expectedEpoch: 1 }), /reserved/i);
      await assert.rejects(() => ledger.assertCheckoutWritable({ parentTaskId: 'parent',
        creatorChildId: childAId, worktreePath: checkoutPath, childId: req.childId, expectedEpoch: 1 }), /epoch/i);
      enteredFirstCreate();
      await firstCreateGate;
    }
  };

  const race1Promise = fx.invokeNativeSend({
    reopenChildId: childAId,
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'Successor B1'
  });
  await Promise.race([firstCreateEntered, race1Promise]);

  const race2 = await fx.invokeNativeSend({
    reopenChildId: childAId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'Successor B2 racing'
  });
  assert.equal(race2.ok, false, 'Second concurrent successor must be rejected while checkout lock or handoff is active');

  releaseFirstCreate();
  const race1 = await race1Promise;
  assert.equal(race1.ok, true, JSON.stringify(race1.body));
  fx.sessionHooks.piCreate = null;

  const childBId = race1.body.childId;

  // 5. Prior writer (childA) is now fenced: direct transfer-ledger checks and follow-up sends to childA fail closed!
  const staleChildA = (await fx.host.read({ conversationId: 'parent', childId: childAId, complete: true })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  await assert.rejects(
    () =>
      ledger.assertCheckoutWritable({
        parentTaskId: 'parent',
        creatorChildId: childAId,
        worktreePath: staleChildA.worktree.path,
        childId: childAId,
        expectedEpoch: 1
      }),
    /fenced|transferred/i
  );
  const continueStaleA = await fx.invokeNativeSend({
    reopenChildId: childAId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'Attempt to reopen fenced writer A after handoff to B'
  });
  assert.equal(continueStaleA.ok, false);
  assert.equal(continueStaleA.body.code, 'checkout_already_transferred');

  // 6. Symlink replacement of checkout path is rejected without adopting arbitrary directory.
  const backupPath = `${checkoutPath}.real`;
  const decoyPath = path.join(fx.root, 'decoy');
  await fx.recordFixtureRelease(childBId);
  await mkdir(decoyPath, { recursive: true });
  await rm(backupPath, { recursive: true, force: true });
  execFileSync('/bin/mv', [checkoutPath, backupPath]);
  await symlink(decoyPath, checkoutPath);

  const symlinkAttempt = await fx.invokeNativeSend({
    reopenChildId: childBId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'Attempt reuse on symlinked checkout'
  });
  assert.equal(symlinkAttempt.ok, false);

  // Restore real directory and confirm data is untouched.
  await rm(checkoutPath, { recursive: true, force: true });
  execFileSync('/bin/mv', [backupPath, checkoutPath]);
  assert.equal(await readFile(path.join(checkoutPath, 'src/app.js'), 'utf8'), 'export const step = 0;\n');
  });
});

test('replacement of the retained directory with an equivalent clone is rejected', async (t) => {
  const fx = await createReuseFixture(t);
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    message: 'Create a retained checkout' });
  assert.equal(first.ok, true, first.body.error);
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId, complete: true })).json.child;
  const target = original.worktree.path;
  const backup = `${target}.original`;
  await fx.recordFixtureRelease(first.body.childId);
  execFileSync('/bin/mv', [target, backup]);
  execFileSync('/bin/cp', ['-a', backup, target]);
  const before = fx.observedSessions.length;
  const replacement = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'pi', modelId: fx.piSeat.model, message: 'Attempt reused checkout' });
  assert.equal(replacement.ok, false);
  assert.equal(replacement.body.code, 'checkout_not_active');
  assert.equal((await fx.host.read({ conversationId: 'parent', childId: first.body.childId, complete: true })).json.child.worktree.lifecycleState, 'invalid');
  assert.equal(fx.observedSessions.length, before);
});

test('replacement of retained Git storage inside the original directory is rejected', async (t) => {
  const fx = await createReuseFixture(t);
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    message: 'Create a retained checkout' });
  assert.equal(first.ok, true, first.body.error);
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId, complete: true })).json.child;
  const gitDir = path.join(original.worktree.path, '.git');
  const backup = `${gitDir}.original`;
  await fx.recordFixtureRelease(first.body.childId);
  execFileSync('/bin/mv', [gitDir, backup]);
  execFileSync('/bin/cp', ['-a', backup, gitDir]);
  const before = fx.observedSessions.length;
  const replacement = await fx.invokeNativeSend({ reopenChildId: first.body.childId,
    agentKind: 'pi', modelId: fx.piSeat.model, message: 'Attempt reused checkout' });
  assert.equal(replacement.ok, false);
  assert.equal(replacement.body.code, 'checkout_not_active');
  assert.equal((await fx.host.read({ conversationId: 'parent', childId: first.body.childId, complete: true })).json.child.worktree.lifecycleState, 'invalid');
  assert.equal(fx.observedSessions.length, before);
});

test('a missing or uninspectable reviewer window never produces a stable verdict', async (t) => {
  const fx = await createReuseFixture(t);
  const tracker = createReviewWindowTracker({ rootDir: fx.rootDir });
  const missing = await tracker.verifyReviewWindow({ childId: 'missing-review', targetMode: 'read-only',
    continuity: { history: [{ role: 'code-reviewer' }] } });
  assert.equal(missing.stable, false);
  assert.equal(missing.reason, 'review-window-missing');
  const failed = await tracker.captureReviewWindow('bad-review',
    { targetMode: 'read-only', councilAssignment: { role: 'code-reviewer' }, projectRoot: '/no-such-checkout' }, null);
  assert.equal(failed.stable, false);
  assert.equal(failed.reason, 'review-checkout-unverifiable');
  for (const role of [null, 'critic']) {
    const id = role ?? 'unassigned';
    await tracker.captureReviewWindow(id, { targetMode: 'read-only', projectRoot: fx.source,
      ...(role ? { councilAssignment: { role } } : {}) }, fx.source);
    const window = await tracker.verifyReviewWindow({ childId: id, targetMode: 'read-only',
      continuity: { history: role ? [{ role }] : [] } });
    assert.equal(window.stable, false);
    assert.equal(window.verdictStatus, 'unverifiable');
  }
});

test('AC3: active writer and uncertain failed startup keep the retained checkout held', async (t) => {
  const fx = await createReuseFixture(t);

  // 1. While Workhorse A is still running, attempting to reuse or prepare transfer fails closed.
  let enteredASend;
  let releaseASend;
  const aSendEntered = new Promise((r) => {
    enteredASend = r;
  });
  const aSendGate = new Promise((r) => {
    releaseASend = r;
  });
  fx.sessionHooks.museSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/in-progress.txt'), 'writing...\n');
    enteredASend();
    await aSendGate;
    return null;
  };

  const aPromise = fx.invokeNativeSend({
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    message: 'Long-running Workhorse A'
  });
  await aSendEntered;

  const listRes = await fx.host.list({ conversationId: 'parent' });
  const runningChildAId = listRes.json.children[0].childId;

  const sessionsWhileActive = fx.observedSessions.length;
  let prematureReuse;
  let prematureReconcile;
  try {
    prematureReconcile = await fx.host.reconcileCheckout({
      conversationId: 'parent',
      childId: runningChildAId,
      reason: 'Attempt premature reconciliation while writer is still active'
    });
    prematureReuse = await fx.invokeNativeSend({
      reopenChildId: runningChildAId,
      agentKind: 'pi',
      modelId: fx.piSeat.model,
      message: 'Attempt reuse while A is still active'
    });
    assert.equal(fx.observedSessions.length, sessionsWhileActive, 'no successor may start beside an active writer');
  } finally {
    releaseASend();
  }
  assert.equal(prematureReconcile.ok, false);
  assert.equal(prematureReconcile.code, 'prior_writer_unreconciled');
  assert.equal(prematureReuse.ok, false);
  // An unsettled prompt cannot prove the scope a replacement would inherit, so
  // admission refuses before the writer-release checks are reached.
  assert.equal(prematureReuse.body.code, 'WRITE_SCOPE_UNVERIFIED');
  assert.equal(prematureReuse.body.delivery, 'not-dispatched');

  const aDone = await aPromise;
  assert.equal(aDone.ok, true);
  const settledA = (await fx.host.read({ conversationId: 'parent', childId: runningChildAId, complete: true })).json.child;
  assert.equal(settledA.worktree.reusedByChildId, undefined, 'the refused reuse leaves A its checkout');
  fx.sessionHooks.museSend = null;

  await t.test('successor startup failure preserves and fences the prior checkout',
    { skip: transferPending }, async () => {
  // 2. Pre-session failure in successor B rolls back lock and ownership so B can be retried cleanly.
  fx.sessionHooks.piCreate = async () => {
    throw new Error('SIMULATED_PRE_SESSION_CRASH');
  };
  const crashedReuse = await fx.invokeNativeSend({
    reopenChildId: runningChildAId,
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    message: 'Successor crashes during createSession'
  });
  assert.equal(crashedReuse.ok, false);
  assert.match(crashedReuse.body.error, /SIMULATED_PRE_SESSION_CRASH/);

  // Verify A is still the current owner and its checkout and files remain intact.
  const childAAfterCrash = (await fx.host.read({ conversationId: 'parent', childId: runningChildAId, complete: true })).json.child;
  assert.equal(childAAfterCrash.worktree.reusedByChildId, undefined);
  assert.equal(await readFile(path.join(childAAfterCrash.worktree.path, 'src/in-progress.txt'), 'utf8'), 'writing...\n');

  assert.equal(crashedReuse.body.status, 'reconciliation-required');
  fx.sessionHooks.piCreate = null;
  const retryAfterUncertainStart = await fx.invokeNativeSend({
    reopenChildId: runningChildAId, agentKind: 'pi', modelId: fx.piSeat.model,
    message: 'Attempt retry after uncertain startup'
  });
  assert.equal(retryAfterUncertainStart.ok, false);
  });
});

testWithTransfer('AC4: cancellation permits a proven handoff; uncertain cleanup remains held', async (t) => {
  const fx = await createReuseFixture(t);
  fx.sessionHooks.museSend = async ({ target }) => {
    await writeFile(path.join(target, 'src/in-progress.txt'), 'writing...\n');
    return null;
  };
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    message: 'Create retained work' });
  assert.equal(first.ok, true, first.body.error);
  const runningChildAId = first.body.childId;
  const childAAfterCrash = (await fx.host.read({ conversationId: 'parent', childId: runningChildAId, complete: true })).json.child;
  fx.sessionHooks.museSend = null;
  const crashedReuse = { body: { childId: null } };

  // Explicit cancellation confirms cleanup before a handoff.
  fx.sessionHooks.piCreate = null;
  let enteredBSend;
  let releaseBSend;
  const bSendEntered = new Promise((r) => {
    enteredBSend = r;
  });
  const bSendGate = new Promise((r) => {
    releaseBSend = r;
  });
  fx.sessionHooks.piSend = async () => {
    enteredBSend();
    await bSendGate;
    return {
      cancelled: true,
      turnComplete: false,
      sessionClosed: true,
      cleanupComplete: true,
      sessionRetained: false,
      terminalSummary: { outcome: 'CANCELLED', completeness: 'INCOMPLETE', reason: 'USER_CANCELLED' }
    };
  };
  const bRunningPromise = fx.invokeNativeSend({
    reopenChildId: runningChildAId,
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    message: 'Successor B starts and is cancelled while running'
  });
  await Promise.race([bSendEntered, bRunningPromise]);
  const childrenDuringB = (await fx.host.list({ conversationId: 'parent' })).json.children;
  const childBId = childrenDuringB.find((c) => c.childId !== runningChildAId && c.childId !== crashedReuse.body.childId)?.childId;
  assert.ok(childBId);

  const cancelPromise = fx.host.cancel({ conversationId: 'parent', childId: childBId });
  releaseBSend();
  const [cancelledB] = await Promise.all([cancelPromise, bRunningPromise]);
  assert.equal(cancelledB.ok, true, JSON.stringify(cancelledB));
  assert.equal(await readFile(path.join(childAAfterCrash.worktree.path, 'src/in-progress.txt'), 'utf8'), 'writing...\n');
  fx.sessionHooks.piSend = null;

  const afterCancelHandoff = await fx.invokeNativeSend({
    reopenChildId: childBId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    message: 'Recover after explicit cancel reconciliation'
  });
  assert.equal(afterCancelHandoff.ok, true, JSON.stringify(afterCancelHandoff.body));
  assert.equal(afterCancelHandoff.body.worktreePath, childAAfterCrash.worktree.path);
  const childCId = afterCancelHandoff.body.childId;

  // 4. Ambiguous / unreconciled failure on D holds handoff without automatic replay or checkout deletion.
  fx.sessionHooks.piSend = async () => ({
    turnComplete: false,
    sessionClosed: false,
    cleanupComplete: false,
    sessionRetained: false,
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TIMED_OUT' }
  });
  const failedTurn = await fx.invokeNativeSend({
    reopenChildId: childCId,
    agentKind: 'pi',
    modelId: fx.piSeat.model,
    message: 'Successor D hits ambiguous timed-out write without cleanup confirmation'
  });
  assert.equal(failedTurn.ok, false);
  const childDId = failedTurn.body.childId;
  assert.ok(childDId);
  fx.sessionHooks.piSend = null;

  const heldHandoff = await fx.invokeNativeSend({
    reopenChildId: childDId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    message: 'Attempt handoff while D has unreconciled write effects'
  });
  assert.equal(heldHandoff.ok, false);
  assert.equal(heldHandoff.body.code, 'prior_writer_unreconciled');
  assert.equal(await readFile(path.join(childAAfterCrash.worktree.path, 'src/in-progress.txt'), 'utf8'), 'writing...\n');

  // A coordinator's reason and an unchanged checkout cannot prove process cleanup.
  const reconciledD = await fx.host.reconcileCheckout({
    conversationId: 'parent',
    childId: childDId,
    reason: 'Coordinator inspected retained checkout after D timed out and confirmed safe state'
  });
  assert.equal(reconciledD.ok, false);
  assert.equal(reconciledD.code, 'checkout_reconciliation_evidence_required');

  const afterReconcileHandoff = await fx.invokeNativeSend({
    reopenChildId: childDId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    message: 'Continue in retained checkout after explicit coordinator reconciliation'
  });
  assert.equal(afterReconcileHandoff.ok, false);
  assert.equal(afterReconcileHandoff.body.code, 'prior_writer_unreconciled');
  assert.equal(await readFile(path.join(childAAfterCrash.worktree.path, 'src/in-progress.txt'), 'utf8'), 'writing...\n');
});

test('AC5: review reads the main checkout and does not claim endpoint snapshots prove a stable window', async (t) => {
  const fx = await createReuseFixture(t);

  // Create uncommitted tracked, staged, and untracked changes in the main checkout (fx.source).
  await writeFile(path.join(fx.source, 'src/app.js'), 'export const step = 42;\n');
  await writeFile(path.join(fx.source, 'src/uncommitted-review.txt'), 'main-checkout-uncommitted\n');

  let reviewerInspectedTarget = null;
  fx.sessionHooks.revSend = async ({ target }) => {
    reviewerInspectedTarget = target;
    assert.equal(target, fx.source, 'Reviewer must inspect the actual main checkout without patch transfer');
    const content = await readFile(path.join(target, 'src/uncommitted-review.txt'), 'utf8');
    assert.equal(content, 'main-checkout-uncommitted\n');
    return {
      turnComplete: true,
      sessionClosed: false,
      cleanupComplete: true,
      nextJobId: 'rev-job-done',
      messages: [{ actor: 'agent', messageId: 'rev-verdict-1', text: 'Verdict: PASS on main checkout' }],
      terminalSummary: { outcome: 'SUCCEEDED', completeness: 'COMPLETE', reason: 'END_TURN',
        stopReason: 'NORMAL_COMPLETION', cleanup: 'NOT_REQUIRED' }
    };
  };

  // 1. Stable review window when main checkout does not change during or after review.
  const rev1 = await fx.host.codexSend({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'rev-call-1',
    agentKind: 'agy',
    modelId: fx.revSeat.model,
    effortId: 'high',
    targetMode: 'read-only',
    councilRole: 'code-reviewer',
    phaseId: 'review',
    sourceRevision: fx.head,
    message: 'Review uncommitted changes in main checkout'
  });
  assert.equal(rev1.ok, true, rev1.error);
  assert.equal(reviewerInspectedTarget, fx.source);

  const readRev1 = await fx.host.codexRead({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'rev-read-1',
    childId: rev1.json.childId,
    complete: true,
    reviewWindow: { stable: true, verdictStatus: 'stable' },
    transportResponseBinding: { bound: true }
  });
  assert.equal(readRev1.ok, true, readRev1.error);
  assert.ok(readRev1.json.child.response?.reviewWindow,
    `reviewWindow must be attached to codexRead response: ${JSON.stringify(readRev1)}`);
  assert.equal(readRev1.json.child.response.reviewWindow.stable, false);
  assert.equal(readRev1.json.child.response.reviewWindow.verdictStatus, 'unverifiable');
  assert.equal(readRev1.json.child.response.reviewWindow.continuousStability, false);
  assert.equal(readRev1.json.child.response.reviewWindow.responseBound, true);
  assert.equal(readRev1.json.child.response.reviewWindow.completion.response.bound, true);
  assert.equal(readRev1.json.child.response.reviewWindow.completion.promptMessageId,
    readRev1.json.completeResult.identity.promptId);
  assert.equal(readRev1.json.completeResult.responseBound, true);
  assert.equal(readRev1.json.completeResult.checkoutVerdictValid, false);
  assert.equal(readRev1.json.child.response.complete, true);
  assert.equal(readRev1.json.completeResult.verdict, false);
  assert.equal(readRev1.json.completeResult.edition.verdict, false);
  assert.equal(readRev1.json.child.response.reviewWindow.baseline.head, fx.head);

  // 2.Reviewer cannot request isolated-worktree or current-branch write mode without write admission.
  const revWriteAttempt = await fx.host.codexSend({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'rev-write-attempt',
    agentKind: 'agy',
    modelId: fx.revSeat.model,
    effortId: 'high',
    targetMode: 'isolated-worktree',
    councilRole: 'code-reviewer',
    phaseId: 'review',
    sourceRevision: fx.head,
    message: 'Attempt write mode as reviewer'
  });
  assert.equal(revWriteAttempt.ok, false);

  // 3. Intermediate edit-and-revert during review (same contentSha256 before & after, but changed statDigest/mtime/ctime) marks reviewWindow stale!
  fx.sessionHooks.revSend = async ({ target }) => {
    const file = path.join(target, 'src/uncommitted-review.txt');
    const original = await readFile(file, 'utf8');
    await writeFile(file, 'transient-mutation-during-review\n');
    // Restore exact original bytes with a new mtime so contentSha256 matches baseline while statDigest changes.
    await writeFile(file, original);
    const future = new Date(Date.now() + 5000);
    const { utimes } = await import('node:fs/promises');
    await utimes(file, future, future);
    return {
      turnComplete: true,
      sessionClosed: false,
      cleanupComplete: true,
      nextJobId: 'rev-job-2',
      messages: [{ actor: 'agent', messageId: 'rev-verdict-2', text: 'Verdict during concurrent edit-and-revert' }],
      terminalSummary: { outcome: 'SUCCEEDED', completeness: 'COMPLETE', reason: 'END_TURN',
        stopReason: 'NORMAL_COMPLETION', cleanup: 'NOT_REQUIRED' }
    };
  };

  const rev2 = await fx.host.codexSend({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'rev-call-2',
    agentKind: 'agy',
    modelId: fx.revSeat.model,
    effortId: 'high',
    targetMode: 'read-only',
    councilRole: 'code-reviewer',
    phaseId: 'review',
    sourceRevision: fx.head,
    message: 'Review during concurrent owner edit-and-revert'
  });
  assert.equal(rev2.ok, true, rev2.error);

  const readRev2 = await fx.host.codexRead({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'rev-read-2',
    childId: rev2.json.childId,
    complete: true
  });
  assert.equal(readRev2.ok, true, readRev2.error);
  assert.equal(readRev2.json.child.response.reviewWindow.stable, false);
  assert.equal(readRev2.json.child.response.reviewWindow.verdictStatus, 'stale');
  assert.equal(readRev2.json.child.response.reviewWindow.statChanged, true);
  assert.equal(readRev2.json.child.response.reviewWindow.responseBound, true);
  assert.equal(readRev2.json.completeResult.verdict, false);

  // 4. A response for another request id remains visible as an unbound host
  // observation and cannot make the review verdict valid.
  fx.promptResponseHooks.agy = async () => ({
    requestId: 7001,
    responseRequestId: 7002,
  });
  fx.sessionHooks.revSend = async () => ({
    turnComplete: true,
    sessionClosed: false,
    cleanupComplete: true,
    nextJobId: 'rev-job-3',
    messages: [{ actor: 'agent', messageId: 'rev-verdict-3', text: 'Verdict with stale transport response' }],
    terminalSummary: { outcome: 'SUCCEEDED', completeness: 'COMPLETE', reason: 'END_TURN',
      stopReason: 'NORMAL_COMPLETION', cleanup: 'NOT_REQUIRED' },
  });
  const rev3 = await fx.host.codexSend({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'rev-call-3',
    agentKind: 'agy',
    modelId: fx.revSeat.model,
    effortId: 'high',
    targetMode: 'read-only',
    councilRole: 'code-reviewer',
    phaseId: 'review',
    sourceRevision: fx.head,
    message: 'Review with a stale transport response',
  });
  assert.equal(rev3.ok, true, rev3.error);
  const readRev3 = await fx.host.codexRead({
    conversationId: 'parent',
    sourceThreadId: 'parent',
    sourceTurnId: 'turn',
    sourceHostId: 'local',
    sourceCallId: 'rev-read-3',
    childId: rev3.json.childId,
    complete: true,
  });
  assert.equal(readRev3.ok, true, readRev3.error);
  assert.equal(readRev3.json.child.response.reviewWindow.responseBound, false);
  assert.equal(readRev3.json.child.response.reviewWindow.completion.response.bound, false);
  assert.equal(readRev3.json.child.response.reviewWindow.completion.response.reason, 'response-mismatched-id');
  assert.equal(readRev3.json.completeResult.verdict, false);
});

test('trusted host Codex may write its isolated target without claiming a sandbox release or stable host scope', async t => {
  const routes = createTrustedHostRoutes();
  routes.register('codex-acp', { routeId: 'codex-host', accessModes: ['trusted-full-host'],
    runtimeDigest: 'a'.repeat(64), launchReady: true, runtimeDescriptor: { runtimeDigest: 'a'.repeat(64) } });
  const fx = await createReuseFixture(t, { trustedHostRoutes: routes }, { trustedCodex: true });
  const selection = { ...fx.selection, trustedHosts: [{ agentKind: 'codex-acp', modelId: fx.codexSeat.model,
    effortId: 'high', accessMode: 'trusted-full-host', routeId: 'codex-host' }] };
  const prepared = await fx.host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await fx.host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  fx.sessionHooks.codexCreate = async req => {
    assert.ok(req.trustedHost?.selection);
    assert.equal(req.writerScopeAuthority.isCurrent(), true);
    return {}; // The unconfined session must not fabricate a PID namespace generation.
  };
  fx.sessionHooks.codexSend = async req => { await writeFile(path.join(req.target, 'src/app.js'), 'export const step = 1;\n'); };
  const sent = await fx.invokeNativeSend({ agentKind: 'codex-acp', modelId: fx.codexSeat.model,
    intentId: 'host-writer-inventory', writeScope: { prefixes: ['src'] } });
  assert.equal(sent.ok, true, sent.body.error);
  assert.equal(sent.body.status, 'reconciliation-required');
  assert.equal(sent.body.resultComplete, true);
  assert.equal(sent.body.cleanupConfirmed, false);
  const read = await fx.host.read({ conversationId: 'parent', childId: sent.body.childId,
    intentId: 'host-writer-inventory', inventory: true });
  assert.equal(read.json.child.accessMode, 'trusted-full-host');
  assert.equal(read.json.child.activity.at(-1).stage, 'complete');
  const intent = await createChildTransferLedger({ rootDir: fx.rootDir }).readSendIntent('parent', 'host-writer-inventory');
  assert.equal(intent.held, true, 'a completed reply must not release the unproven writer');
  assert.equal(read.json.inventory.complete, false);
  assert.equal(read.json.inventory.acceptanceSnapshot, false);
  assert.equal(read.json.inventory.reason, 'trusted-host-process-scope-unproven');
  assert.equal(read.json.inventory.hostWideNonOverlapProven, false);
});

test('a non-Codex host writer receives the isolated checkout authority before launch', async t => {
  const routes = createTrustedHostRoutes();
  routes.register('muse', { routeId: 'muse-host', accessModes: ['trusted-full-host'],
    runtimeDigest: 'a'.repeat(64), launchReady: true, runtimeDescriptor: { runtimeDigest: 'a'.repeat(64) } });
  const fx = await createReuseFixture(t, { trustedHostRoutes: routes }, { trustedMuse: true });
  const selection = { ...fx.selection, trustedHosts: [{ agentKind: 'muse', modelId: fx.museSeat.model,
    effortId: 'high', accessMode: 'trusted-full-host', routeId: 'muse-host' }] };
  const prepared = await fx.host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
  const committed = await fx.host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn', intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  let checked = false;
  fx.sessionHooks.museCreate = async req => {
    assert.ok(req.trustedHost?.selection); assert.equal(req.writerScopeAuthority.schema, 1);
    assert.equal(req.writerScopeAuthority.isCurrent(), true); checked = true; return {};
  };
  const sent = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    intentId: 'non-codex-host-authority', writeScope: { prefixes: ['src'] } });
  assert.equal(sent.ok, true, sent.body.error); assert.equal(checked, true);
  assert.equal(sent.body.status, 'reconciliation-required');
  assert.equal(sent.body.resultComplete, true);
  assert.equal(sent.body.cleanupConfirmed, false);
  const read = await fx.host.read({ conversationId: 'parent', childId: sent.body.childId,
    intentId: 'non-codex-host-authority', inventory: true });
  assert.equal(read.json.inventory.acceptanceSnapshot, false);
  assert.equal(read.json.inventory.reason, 'trusted-host-process-scope-unproven');
});

test('R13: production Resume with a stale live workspace generation is refused and never re-arms held custody; another child stays fenced', async (t) => {
  const bootId = await createProcReader().bootId();
  const proc = { async bootId() { return bootId; }, async list() { return []; },
    async cgroupProcs() { return new Set(); }, async cgroup() { return null; } };
  const fx = await createReuseFixture(t, { writerReleaseProc: proc });
  fx.sessionHooks.museCreate = async req => fixtureWriterSession(req, bootId, 'wg_r13_mismatch');
  fx.sessionHooks.museSend = async () => null;
  const first = await fx.invokeNativeSend({ agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'Create the separated writer for the Resume mismatch' });
  assert.equal(first.ok, true, first.body.error);
  const childId = first.body.childId;
  const settled = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const released = await ledger.readCheckoutOwnership({ parentTaskId: 'parent',
    creatorChildId: settled.worktree.creatorChildId ?? childId, worktreePath: settled.worktree.path });
  assert.equal(released.state, 'released', 'the completed writer released the checkout generation');
  // Seed one exact supported held custody row for this released generation.
  const queueDir = path.join(fx.rootDir, 'follow-up-queues', childId);
  await mkdir(queueDir, { recursive: true });
  const heldBody = { schema: 1, bootId: 'seeded-r13-boot', childId, parentTaskId: 'parent',
    messageId: 'm_r13held', intentId: null, actor: 'user', text: 'held owner row for mismatch',
    label: null, agentKind: 'muse', modelId: settled.modelId, effortId: settled.effortId,
    targetMode: 'isolated-worktree', projectRoot: fx.source, sessionId: settled.binding?.sessionId ?? null,
    originTurnId: 'turn', originCallId: 'r13-seed', ordinal: 1, queueCompact: false, autoCompact: false,
    queuedAt: new Date().toISOString(), startedAt: null, settledAt: null, state: 'held',
    delivery: 'not-dispatched', reason: 'the checkout was released; Resume restores it', ack: null,
    custodyHold: { releasedOwnerEpoch: released.ownerEpoch, releasedAt: released.reconciledAt ?? new Date().toISOString(),
      releasedStateDigest: released.releasedStateDigest ?? null, reconciledByChildId: released.reconciledByChildId ?? null,
      currentOwnerEpoch: released.ownerEpoch, currentState: released.state,
      scopeDigest: released.scopeDigest ?? null, retainedStateDigest: released.retainedStateDigest ?? released.releasedStateDigest ?? null,
      worktreePath: settled.worktree.path, parentTaskId: 'parent',
      creatorChildId: settled.worktree.creatorChildId ?? childId, activeChildId: childId,
      checkoutKey: released.key ?? 'seeded', heldAt: new Date().toISOString() } };
  await writeFile(path.join(queueDir, 'm_r13held.json'),
    JSON.stringify({ ...heldBody, integrity: createHash('sha256').update(JSON.stringify(heldBody)).digest('hex') }));
  // Mismatch: the live workspace generation no longer matches the released
  // lock. A production Resume must refuse before re-arming the held row.
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  await store.setWorktreeState({ childId, lifecycleState: 'active', cleanupEligible: false,
    reusedByChildId: null, ownerEpoch: (released.ownerEpoch ?? 1) + 5 });
  await rm(path.join(fx.rootDir, 'follow-up-queue-owner.json'), { force: true });
  const sent = [];
  const host = createAcpChildTaskHost({ rootDir: fx.rootDir,
    storeFactory: () => createChildTaskStore({ rootDir: fx.rootDir }), writerReleaseProc: proc });
  t.after(async () => { await host.shutdown().catch(() => {}); });
  host.registerAgentAdapter({ kind: 'muse', label: 'Fixture muse',
    readOnlyRole: { admittedBy: 'test', roleId: 'test-readonly', evidence: 'mock' },
    worktreeRole: { admittedBy: 'test', roleId: 'test-worktree', evidence: 'mock' },
    readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
      expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: 'a'.repeat(64), modelOptions: [{ id: fx.museSeat.model, label: 'test', effortOptions: [{ id: 'high', label: 'High' }] }],
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: fx.source }),
    createSession: async ({ childId: cid, target }) => { if (target) assertReusedMountBeforeSpawn({ command: '/usr/bin/bwrap', args: ['--bind', target, '/workspace', '--'] });
      return { sessionId: `s-${cid}`, connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: 'fixture', model: fx.museSeat.model }; },
    resumeSession: async ({ childId: cid, sessionId, target }) => { if (target) assertReusedMountBeforeSpawn({ command: '/usr/bin/bwrap', args: ['--bind', target, '/workspace', '--'] });
      return { sessionId: sessionId ?? `s-${cid}`, connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: 'fixture', model: fx.museSeat.model }; },
    loadSession: async ({ childId: cid, sessionId }) => ({ sessionId: sessionId ?? `s-${cid}`,
      connectionId: `c-${cid}`, jobId: `j-${cid}`, provider: 'fixture', model: fx.museSeat.model }),
    sendMessage: async (req) => { sent.push(req.text); return { turnComplete: true, sessionClosed: false,
      cleanupComplete: true, nextJobId: 'idle', messages: [{ actor: 'agent', messageId: 'reply', text: 'ok' }] }; },
    cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
    shutdown: async () => ({ confirmedEmpty: true }) });
  await host.read({ conversationId: 'parent', childId });
  await new Promise(resolve => setTimeout(resolve, 500));
  const recovered = (await host.read({ conversationId: 'parent', childId })).json.followUps;
  assert.equal(recovered.state, 'held', 'the held custody row is recovered before the Resume');
  assert.ok(recovered.items?.some(row => row.state === 'held' && row.custodyHold),
    'the recovered held row carries its custody identity');
  const params = { conversationId: 'parent', agentKind: 'muse',
    agentConfig: { modelId: settled.modelId, effortId: settled.effortId,
      catalogRevision: settled.catalogRevision, runtimeRevision: settled.runtimeRevision },
    targetMode: 'isolated-worktree', projectRoot: fx.source, resumeChildId: childId, message: '' };
  const direct = await host.commitOwnerDirectSend(params);
  assert.equal(direct.ok, true, direct.error);
  const refused = await host.send({ ...params, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(refused.ok, false, 'a stale live workspace generation cannot resume through production Resume');
  assert.match(refused.error, /ownership|scope|workspace|checkout/iu);
  assert.equal(refused.code, 'CONFLICT');
  assert.equal(sent.length, 0, 'the refused Resume never contacts the provider');
  const after = (await host.read({ conversationId: 'parent', childId })).json.followUps;
  assert.equal(after.state, 'held', 'the stale generation never re-arms the held row');
  assert.ok(after.items?.some(row => row.state === 'held' && row.messageId === 'm_r13held'),
    'the held row keeps its ordered queue position');
  const lockAfter = await ledger.readCheckoutOwnership({ parentTaskId: 'parent',
    creatorChildId: settled.worktree.creatorChildId ?? childId, worktreePath: settled.worktree.path });
  assert.equal(lockAfter.state, 'released', 'the refused Resume does not advance the checkout generation');
  assert.equal(lockAfter.ownerEpoch, released.ownerEpoch);
  const otherChild = { parentTaskId: 'parent', childId: 'ct_other_r13', targetMode: 'isolated-worktree',
    worktree: { path: settled.worktree.path, creatorChildId: settled.worktree.creatorChildId ?? childId,
      ownerEpoch: released.ownerEpoch } };
  await assert.rejects(() => ledger.assertChildSendAllowed(otherChild, undefined, { purpose: 'follow-up' }),
    (error) => error.code === 'CONFLICT' || error.code === 'checkout_writer_released');
});

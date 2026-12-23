import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  checkoutOwnershipKey,
  createChildTransferLedger,
  matchesLegacyCheckoutActivation,
  transferLaneKey,
} from './host-child-transfer-ledger.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { digest, publishFile } from './child-task-journal.mjs';
import { checkoutTargetId, transferableWriterBindingProblem, writerBindingFingerprint } from './host-writer-release-producer.mjs';
import { writerScopeGenerationDigest } from './host-writer-scope.mjs';
import { trustedHostBindingDigest } from './host-trusted-host-scopes.mjs';

const head = { seq: 7, hash: 'a'.repeat(64) };
const manifest = { schema: 1, parentTaskId: 'task-1', sourceChildId: 'ct_source',
  role: 'investigator', phaseId: 'phase-1', logicalSeatId: 'ct_source',
  targetMode: 'read-only',
  sourceHead: head, destination: { agentKind: 'claude-code', modelId: 'opus', effortId: 'high' },
  objective: 'Diagnose the next failure', executionAuthorized: false, automaticReplay: false };
const source = { parentTaskId: 'task-1', childId: 'ct_source',
  continuity: { lineageId: 'ct_source', history: [{ role: 'investigator', phaseId: 'phase-1' }] } };
const destinationChild = (childId, status = 'succeeded') => ({ ...source,
  childId, agentKind: 'claude-code', modelId: 'opus', effortId: 'high',
  targetMode: 'read-only', status, lastActivity: { stage: 'complete', messageId: 'm_prompt' },
  messages: [{ actor: 'codex', messageId: 'm_prompt', text: 'next task' },
    { actor: 'agent', messageId: 'm_reply', text: 'evidence-backed result' }] });
const requestDigest = createHash('sha256').update('request').digest('hex');
const readLineage = async () => [source];
const childReader = (child = null) => async () => child;
const HASH_B = 'b'.repeat(64);
const HASH_BIND = 'c'.repeat(64);
const HASH_RELEASE = 'd'.repeat(64);
const HASH_EVIDENCE = 'e'.repeat(64);
const CHECKOUT_PATH = '/tmp/guarded-checkout';
const CHECKOUT_SOURCE_PATH = '/tmp/source';
const CHECKOUT_BRANCH = 'acp/ct_writer';
const CHECKOUT_BASE_HEAD = 'c'.repeat(40);
const CHECKOUT_PARENT = 'task-1';
const CHECKOUT_CREATOR = 'ct_writer';
const CHECKOUT_SOURCE = 'ct_writer';
const CHECKOUT_DESTINATION = 'ct_successor';

const isolatedWriter = {
  parentTaskId: 'task-1', childId: 'ct_writer', targetMode: 'isolated-worktree',
  worktree: { path: '/tmp/guarded-checkout', creatorChildId: 'ct_writer', ownerEpoch: 1 },
};

async function withCheckoutLedger(fn) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-checkout-guard-'));
  try { return await fn(createChildTransferLedger({ rootDir }), rootDir); }
  finally { await rm(rootDir, { recursive: true, force: true }); }
}

async function bindCheckout(ledger) {
  return ledger.bindInitialCheckout({ parentTaskId: CHECKOUT_PARENT, childId: CHECKOUT_CREATOR,
    worktreePath: CHECKOUT_PATH, sourcePath: CHECKOUT_SOURCE_PATH,
    sourceBranch: 'main', baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH });
}

const writerScope = {
  scopeId: 'scope-1', leaderPid: 4242, leaderStartTicks: 900,
  sessionId: 4242, processGroupId: 4242,
  cgroupPath: '/user.slice/acp-child', bootId: 'b007-f1c7-0001',
};

function bindWriter(ledger, overrides = {}) {
  return ledger.bindCheckoutWriter({
    parentTaskId: CHECKOUT_PARENT,
    creatorChildId: CHECKOUT_CREATOR,
    worktreePath: CHECKOUT_PATH,
    childId: CHECKOUT_SOURCE,
    sessionId: 'session-1',
    jobId: 'job-1',
    connectionId: 'connection-1',
    controllerGeneration: 'controller-1',
    bootId: 'b007-f1c7-0001',
    hostScope: writerScope,
    ...overrides,
  });
}

function handoffRequest(overrides = {}) {
  return {
    parentTaskId: CHECKOUT_PARENT,
    creatorChildId: CHECKOUT_CREATOR,
    worktreePath: CHECKOUT_PATH,
    sourcePath: CHECKOUT_SOURCE_PATH,
    sourceBranch: 'main',
    baseHead: CHECKOUT_BASE_HEAD,
    branch: CHECKOUT_BRANCH,
    sourceChildId: CHECKOUT_SOURCE,
    destinationChildId: CHECKOUT_DESTINATION,
    expectedEpoch: 1,
    retainedStateDigest: HASH_RELEASE,
    transferId: 'transfer-1',
    intentId: 'intent-1',
    ...overrides,
  };
}

function writerScopeGeneration(overrides = {}) {
  const base = {
    schema: 1,
    childId: CHECKOUT_SOURCE,
    creatorChildId: CHECKOUT_CREATOR,
    parentTaskId: CHECKOUT_PARENT,
    ownerEpoch: 1,
    targetMode: 'isolated-worktree',
    targetPath: CHECKOUT_PATH,
    targetRootIdentity: '1:2',
    targetGitIdentity: '1:3',
    targetObjectsIdentity: '1:4',
    gateId: 'wg_fixture',
    grantGenerationId: 'grant_fixture',
    controllerGeneration: 'grant_fixture',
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
    bootId: writerScope.bootId,
    observedAt: '2026-11-05T00:00:00.000Z',
    ...overrides,
  };
  const scopeDigest = writerScopeGenerationDigest(base);
  return { ...base, scopeId: `scope_${scopeDigest.slice(0, 32)}`, scopeDigest };
}

function readCheckout(ledger) {
  return ledger.readCheckoutOwnership({
    parentTaskId: CHECKOUT_PARENT,
    creatorChildId: CHECKOUT_CREATOR,
    worktreePath: CHECKOUT_PATH,
  });
}

test('same-child reservation binds one stopped writer and one exact resume attempt', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    const args = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: HASH_RELEASE, writerBindingDigest: writerBindingFingerprint(bound.writerBinding),
      resumeAttemptId: 'resume-1', intentId: 'intent-resume', verifyStopped: async () => ({ ok: true }) };
    await assert.rejects(() => ledger.reserveSameChildResume({ ...args, sourceBranch: 'other' }), /identity or ownership changed/);
    await assert.rejects(() => ledger.reserveSameChildResume({ ...args, writerBindingDigest: 'f'.repeat(64) }), /binding changed/);
    await assert.rejects(() => ledger.reserveSameChildResume({ ...args, verifyStopped: async () => ({ ok: false, reason: 'live' }) }), /not confirmed stopped/);
    assert.equal((await readCheckout(ledger)).state, 'active');
    await ledger.reserveSameChildResume(args);
    const held = { childId: CHECKOUT_SOURCE, parentTaskId: CHECKOUT_PARENT, targetMode: 'isolated-worktree',
      worktree: { path: CHECKOUT_PATH, creatorChildId: CHECKOUT_CREATOR, ownerEpoch: 1 },
      resumeState: { attemptId: args.resumeAttemptId, phase: 'starting', promptFree: true, contactPossible: true } };
    const inspection = { purpose: 'successor-inspection', resumeAttemptId: args.resumeAttemptId };
    await assert.doesNotReject(() => ledger.assertChildSendAllowed(held, async () => held, inspection));
    await assert.rejects(() => ledger.assertChildSendAllowed(held, async () => held,
      { ...inspection, resumeAttemptId: 'stale' }), /reserved for a handoff/);
    await assert.rejects(() => ledger.assertChildSendAllowed(held, async () => held,
      { ...inspection, purpose: 'follow-up' }), /reserved for a handoff/);
    await assert.rejects(() => ledger.assertChildSendAllowed({ ...held, childId: CHECKOUT_DESTINATION },
      async () => held, inspection), /ownership was transferred/);
    assert.equal((await readCheckout(ledger)).state, 'reserved', 'inspection grants no checkout custody');
    const guard = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE,
      expectedEpoch: 2, retainedStateDigest: HASH_RELEASE, resumeAttemptId: 'resume-1' };
    assert.equal(ledger.assertCheckoutReservationCurrent(guard), true);
    assert.throws(() => ledger.assertCheckoutReservationCurrent({ ...guard, resumeAttemptId: 'stale' }), /changed before mount/);
    assert.throws(() => ledger.assertCheckoutReservationCurrent({ ...guard, destinationChildId: CHECKOUT_DESTINATION }), /changed before mount/);
    await assert.rejects(() => ledger.reserveSameChildResume({ ...args, resumeAttemptId: 'other-attempt' }), /binding changed/);
    await assert.rejects(() => ledger.releaseCheckoutHandoffReservation({ ...guard, resumeAttemptId: 'stale' }), /another attempt/);
    await assert.rejects(() => ledger.reserveCheckoutHandoff(handoffRequest()), /reserved/);
    const restored = await ledger.releaseCheckoutHandoffReservation(guard);
    assert.equal(restored.state, 'active'); assert.equal(restored.ownerEpoch, 1);
    assert.equal(restored.sameChildResume, undefined);
    assert.deepEqual(restored.writerBinding, bound.writerBinding);
    await ledger.reserveSameChildResume({ ...args, resumeAttemptId: 'resume-2' });
    assert.throws(() => ledger.assertCheckoutReservationCurrent(guard), /changed before mount/);
    await assert.rejects(() => ledger.activateCheckoutHandoff({ ...guard, resumeAttemptId: 'stale' }), /resume attempt or child changed/);
    const activated = await ledger.activateCheckoutHandoff({ ...guard, resumeAttemptId: 'resume-2' });
    assert.equal(activated.state, 'active'); assert.equal(activated.ownerEpoch, 2);
    assert.equal(activated.sameChildResume, undefined);
    assert.equal(activated.releaseEvidenceDigest ?? null, null, 'a resume does not invent a transfer release');
    await assert.rejects(() => ledger.assertCheckoutWritable({ parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, expectedEpoch: 1 }), /stale/);
    const activation = { ownerEpoch: 2, retainedStateDigest: HASH_RELEASE };
    assert.equal(matchesLegacyCheckoutActivation(activated, CHECKOUT_SOURCE, activation), true);
    assert.equal(matchesLegacyCheckoutActivation(activated, CHECKOUT_SOURCE,
      { ...activation, retainedStateDigest: 'e'.repeat(64) }), false);

    // The reopened writer changed the checkout before the actual ledger
    // release transition. Its release digest differs from the journal's
    // immutable activation digest.
    const released = await releaseCheckout(ledger, 'f'.repeat(64));
    assert.notEqual(released.history.at(-1).retainedStateDigest, activation.retainedStateDigest);
    assert.equal(matchesLegacyCheckoutActivation(await readCheckout(ledger), CHECKOUT_SOURCE, activation), true);
    assert.equal(matchesLegacyCheckoutActivation({ ...released, releasedStateDigest: HASH_RELEASE },
      CHECKOUT_SOURCE, activation), false);
    assert.equal(matchesLegacyCheckoutActivation({ ...released, releaseWriterBindingDigest: null },
      CHECKOUT_SOURCE, activation), false);
  });
});

test('same-child resume accepts a stopped trusted-host writer without a sandbox scope', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger, { hostScope: null });
    const args = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH,
      sourceBranch: 'main', baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH,
      expectedEpoch: 1, retainedStateDigest: HASH_RELEASE,
      writerBindingDigest: writerBindingFingerprint(bound.writerBinding),
      resumeAttemptId: 'trusted-resume', intentId: 'trusted-intent' };
    await assert.rejects(() => ledger.reserveSameChildResume({ ...args,
      verifyStopped: async () => ({ ok: false, reason: 'trusted host still running' }) }), /not confirmed stopped/);
    assert.equal((await readCheckout(ledger)).state, 'active');
    await ledger.reserveSameChildResume({ ...args, verifyStopped: async () => ({ ok: true }) });
    const reserved = await readCheckout(ledger);
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.writerBinding.hostScope, null);
    assert.throws(() => ledger.assertCheckoutReservationCurrent({ parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH, sourceChildId: CHECKOUT_SOURCE,
      destinationChildId: CHECKOUT_SOURCE, expectedEpoch: 2, retainedStateDigest: HASH_RELEASE,
      resumeAttemptId: 'different-attempt' }), /changed before mount/);
    await assert.rejects(() => ledger.reserveCheckoutHandoff(handoffRequest()), /reserved/);
  });
});

test('manual as-is same-child reservation permits no prior content digest', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    // No prior retained digest exists (fresh binding). Manual as-is must
    // still activate with the exact writer/owner/epoch and stopped proof.
    // Any historical digest is preserved as metadata, not re-certified.
    const expectedEpoch = 1;
    assert.equal((await readCheckout(ledger)).retainedStateDigest, null);
    await ledger.reserveSameChildResume({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch,
      retainedStateDigest: null, writerBindingDigest: writerBindingFingerprint(bound.writerBinding),
      resumeAttemptId: 'manual-as-is-1', intentId: null, verifyStopped: async () => ({ ok: true }), manualAsIs: true,
    });
    const reserved = await readCheckout(ledger);
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.sameChildResume.manualAsIs, true);
    assert.equal(reserved.sameChildResume.retainedStateDigest, null);
    assert.equal(reserved.retainedStateDigest, null);
    // Mount-time check accepts the no-content activation.
    assert.equal(ledger.assertCheckoutReservationCurrent({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE, expectedEpoch: 2,
      retainedStateDigest: null, resumeAttemptId: 'manual-as-is-1',
    }), true);
    // Ordinary non-manual reservation still requires a content digest.
    await withCheckoutLedger(async led2 => {
      await bindCheckout(led2);
      const b2 = await bindWriter(led2);
      await assert.rejects(() => led2.reserveSameChildResume({
        parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
        worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
        baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
        retainedStateDigest: null, writerBindingDigest: writerBindingFingerprint(b2.writerBinding),
        resumeAttemptId: 'normal-no-digest', verifyStopped: async () => ({ ok: true }),
      }), /Invalid same-child resume/);
    });
  });
});

test('manual as-is activation carries null digest through and retains attempt/writer/epoch', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    const writerDigest = writerBindingFingerprint(bound.writerBinding);
    await ledger.reserveSameChildResume({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: null, writerBindingDigest: writerDigest,
      resumeAttemptId: 'manual-activate-1', intentId: null, verifyStopped: async () => ({ ok: true }), manualAsIs: true,
    });
    const activated = await ledger.activateCheckoutHandoff({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE, expectedEpoch: 2,
      agentKind: 'claude-code', modelId: 'opus', effortId: 'high',
      retainedStateDigest: null, resumeAttemptId: 'manual-activate-1',
    });
    assert.equal(activated.state, 'active');
    assert.equal(activated.ownerEpoch, 2);
    assert.equal(activated.activeChildId, CHECKOUT_SOURCE);
    assert.equal(activated.retainedStateDigest, null);
    assert.equal(activated.history.at(-1).retainedStateDigest, null);
    assert.equal(activated.history.at(-1).ownerEpoch, 2);
    // Writer binding is re-established for the new epoch (host binds it after activation).
    const rebound = await ledger.bindCheckoutWriter({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, sessionId: 'session-resumed', jobId: 'job-resumed', connectionId: 'conn-resumed',
      controllerGeneration: 'controller-1', bootId: 'b007-f1c7-0001', hostScope: writerScope,
    });
    assert.equal(rebound.writerBinding.childId, CHECKOUT_SOURCE);
    assert.equal(rebound.ownerEpoch, 2);
  });
});

test('normal reservation repeat is idempotent when manualAsIs is absent', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    const args = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: HASH_RELEASE, writerBindingDigest: writerBindingFingerprint(bound.writerBinding),
      resumeAttemptId: 'idem-1', intentId: 'intent-idem', verifyStopped: async () => ({ ok: true }) };
    await ledger.reserveSameChildResume(args);
    const again = await ledger.reserveSameChildResume({ ...args });
    assert.equal(again.idempotent, true);
    assert.equal(again.sameChildResume.manualAsIs, undefined);
    // Manual retry of a normal reservation must still conflict.
    await assert.rejects(() => ledger.reserveSameChildResume({ ...args, resumeAttemptId: 'idem-1', manualAsIs: true, retainedStateDigest: HASH_RELEASE }),
      /binding changed|identity or ownership changed|remains|reserved/);
  });
});

test('manual retry with requested null over prior digest is idempotent on effective state', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    const writerDigest = writerBindingFingerprint(bound.writerBinding);
    // Simulate prior durable digest H already in lock by setting it via reconcile then active.
    // Use a released lock with H, then manual reserve with requested null should carry H as effective.
    // Instead drive via active with prior H: first create active lock with H via release cycle is complex;
    // simpler: reserve with manual null when prior is null, then manually set lock to have H.
    // Use two-step: reserve manual with H, then retry with null should be idempotent on effective H.
    await ledger.reserveSameChildResume({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: HASH_RELEASE, writerBindingDigest: writerDigest,
      resumeAttemptId: 'manual-prior-h', intentId: null, verifyStopped: async () => ({ ok: true }), manualAsIs: true });
    const reserved = await readCheckout(ledger);
    assert.equal(reserved.sameChildResume.retainedStateDigest, HASH_RELEASE);
    assert.equal(reserved.sameChildResume.previousRetainedStateDigest, null);
    // Retry with null should compare effective H and be idempotent.
    const again = await ledger.reserveSameChildResume({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: null, writerBindingDigest: writerDigest,
      resumeAttemptId: 'manual-prior-h', intentId: null, verifyStopped: async () => ({ ok: true }), manualAsIs: true });
    assert.equal(again.idempotent, true);
    assert.equal(again.sameChildResume.retainedStateDigest, HASH_RELEASE);
    // Changed attempt still refuses.
    await assert.rejects(() => ledger.reserveSameChildResume({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: null, writerBindingDigest: writerDigest,
      resumeAttemptId: 'other-attempt', verifyStopped: async () => ({ ok: true }), manualAsIs: true }), /binding changed/);
  });
});

test('manual same-child from released lock carries manual marker without fresh verification', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    const writerDigest = writerBindingFingerprint(bound.writerBinding);
    // Release the writer to get a qualifying released lock with H.
    await ledger.reconcileCheckoutLock({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, reason: 'fixture release',
      retainedStateDigest: HASH_RELEASE, releaseEvidenceDigest: HASH_EVIDENCE, writerBindingDigest: writerDigest });
    const released = await readCheckout(ledger);
    assert.equal(released.state, 'released');
    // Manual as-is from released must reserve with effective H but flagged manual and not fresh.
    const reserved = await ledger.reserveSameChildResume({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: null, writerBindingDigest: writerDigest,
      resumeAttemptId: 'manual-released-1', intentId: null, verifyStopped: async () => ({ ok: true }), manualAsIs: true });
    assert.equal(reserved.sameChildResume.manualAsIs, true);
    assert.equal(reserved.sameChildResume.retainedStateDigest, HASH_RELEASE);
    assert.equal(reserved.state, 'reserved');
  });
});

test('an attempted same-child writer remains fenced instead of restoring the old owner', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    await ledger.reserveSameChildResume({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: HASH_RELEASE, writerBindingDigest: writerBindingFingerprint(bound.writerBinding),
      resumeAttemptId: 'resume-uncertain', verifyStopped: async () => ({ ok: true }) });
    const held = await ledger.releaseCheckoutHandoffReservation({ parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH, sourceChildId: CHECKOUT_SOURCE,
      destinationChildId: CHECKOUT_SOURCE, resumeAttemptId: 'resume-uncertain', writerSessionAttempted: true });
    assert.equal(held.state, 'reconciliation-required');
    assert.equal(held.sameChildResume, undefined);
    await assert.rejects(() => ledger.assertCheckoutWritable({ parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, expectedEpoch: 1 }), /reconciliation/);
  });
});

test('second same-child resume from an unreleased active epoch rotates prior fields without inheriting epoch N-2 release digests', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const epoch1 = await bindWriter(ledger);
    const released = await releaseCheckout(ledger);
    assert.equal(released.state, 'released');

    const baseReserve = {
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE,
      sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH,
      retainedStateDigest: HASH_RELEASE, verifyStopped: async () => ({ ok: true }),
      manualAsIs: true,
    };
    await ledger.reserveSameChildResume({
      ...baseReserve, expectedEpoch: 1,
      writerBindingDigest: writerBindingFingerprint(epoch1.writerBinding),
      resumeAttemptId: 'resume-epoch-2',
    });
    await ledger.activateCheckoutHandoff({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE,
      expectedEpoch: 2, retainedStateDigest: HASH_RELEASE, resumeAttemptId: 'resume-epoch-2',
    });
    const epoch2 = await bindWriter(ledger, { jobId: 'job-2', connectionId: 'connection-2' });
    assert.equal(epoch2.state, 'active');
    assert.equal(epoch2.releaseWriterBindingDigest ?? null, null);
    assert.equal(epoch2.priorReleaseWriterBindingDigest, released.releaseWriterBindingDigest);

    await ledger.reserveSameChildResume({
      ...baseReserve, expectedEpoch: 2, retainedStateDigest: null,
      writerBindingDigest: writerBindingFingerprint(epoch2.writerBinding),
      resumeAttemptId: 'resume-epoch-3',
    });
    await ledger.activateCheckoutHandoff({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE,
      expectedEpoch: 3, retainedStateDigest: HASH_RELEASE, resumeAttemptId: 'resume-epoch-3',
    });
    const epoch3 = await bindWriter(ledger, { jobId: 'job-3', connectionId: 'connection-3' });
    assert.equal(epoch3.ownerEpoch, 3);
    assert.equal(epoch3.priorReleaseEpoch, 2);
    assert.equal(epoch3.priorReleaseWriterBindingDigest, null);
    assert.equal(epoch3.priorReleaseEvidenceDigest, null);
    assert.equal(epoch3.priorWriterBinding.ownerEpoch, 2);
    assert.equal(writerBindingFingerprint(epoch3.priorWriterBinding), writerBindingFingerprint(epoch2.writerBinding));
    assert.equal(epoch3.priorTrustedHostRelease, undefined);
    const reloaded = await readCheckout(ledger);
    assert.equal(reloaded.ownerEpoch, 3);
  });
});

async function releaseCheckout(ledger, retainedStateDigest = HASH_RELEASE) {
  const bound = await readCheckout(ledger);
  const writerBinding = bound.writerBinding ?? (await bindWriter(ledger)).writerBinding;
  return ledger.reconcileCheckoutLock({
    parentTaskId: CHECKOUT_PARENT,
    creatorChildId: CHECKOUT_CREATOR,
    worktreePath: CHECKOUT_PATH,
    childId: CHECKOUT_SOURCE,
    reason: 'fixture release',
    retainedStateDigest,
    releaseEvidenceDigest: HASH_EVIDENCE,
    writerBindingDigest: writerBindingFingerprint(writerBinding),
  });
}

// The public transition cannot create a lock whose bind-time and release-time
// digests differ. This fixture represents a persisted legacy record so rollback
// can be tested against the fields the ledger actually reads.
async function writeSyntheticReleasedLock(rootDir, retainedStateDigest, releasedStateDigest) {
  const key = checkoutOwnershipKey({
    parentTaskId: CHECKOUT_PARENT,
    creatorChildId: CHECKOUT_CREATOR,
    worktreePath: CHECKOUT_PATH,
  });
  const now = new Date().toISOString();
  const writerBinding = {
    schema: 1,
    childId: CHECKOUT_SOURCE,
    creatorChildId: CHECKOUT_CREATOR,
    targetId: checkoutTargetId(CHECKOUT_PATH),
    ownerEpoch: 1,
    bootId: writerScope.bootId,
    controllerGeneration: 'controller-1',
    provider: { sessionId: 'session-1', jobId: 'job-1', connectionId: 'connection-1' },
    hostScope: writerScope,
    boundAt: now,
  };
  const body = {
    schema: 1,
    key,
    parentTaskId: CHECKOUT_PARENT,
    creatorChildId: CHECKOUT_CREATOR,
    worktreePath: CHECKOUT_PATH,
    sourcePath: CHECKOUT_SOURCE_PATH,
    sourceBranch: 'main',
    baseHead: CHECKOUT_BASE_HEAD,
    branch: CHECKOUT_BRANCH,
    ownerEpoch: 1,
    activeChildId: CHECKOUT_SOURCE,
    previousChildId: null,
    state: 'released',
    releaseEvidenceDigest: HASH_EVIDENCE,
    releaseWriterBindingDigest: writerBindingFingerprint(writerBinding),
    writerBinding,
    reconciledByChildId: CHECKOUT_SOURCE,
    reconciledAt: now,
    reconciledReason: 'synthetic legacy release',
    reservedForChildId: null,
    reservedEpoch: null,
    transferId: null,
    intentId: null,
    scopeDigest: null,
    retainedStateDigest,
    releasedStateDigest,
    bootId: 'boot-synthetic',
    updatedAt: now,
    history: [{
      childId: CHECKOUT_SOURCE,
      ownerEpoch: 1,
      agentKind: null,
      modelId: null,
      effortId: null,
      reusedFromChildId: null,
      scopeDigest: null,
      retainedStateDigest,
      acquiredAt: now,
      reconciledAt: now,
      reconciledReason: 'synthetic legacy release',
    }],
  };
  const encoded = JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) });
  await publishFile(path.join(rootDir, 'checkout-locks', `${key}.json`), encoded, { replace: true });
}

test('isolated follow-up requires a durable checkout ownership record', async () => {
  await withCheckoutLedger(async (ledger) => {
    await assert.rejects(ledger.assertChildSendAllowed(isolatedWriter), { code: 'CONFLICT' });
  });
});

test('isolated follow-up accepts its active owner and rejects a stale owner', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await ledger.assertChildSendAllowed(isolatedWriter);
    await assert.rejects(ledger.assertChildSendAllowed({ ...isolatedWriter,
      worktree: { ...isolatedWriter.worktree, ownerEpoch: 2 } }), { code: 'CONFLICT' });
    await assert.rejects(ledger.assertChildSendAllowed({ ...isolatedWriter,
      childId: 'ct_other' }), { code: 'CONFLICT' });
  });
});

test('a checkout refresh baseline is durable and bound to the current writer generation', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    const update = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, expectedEpoch: 1,
      expectedBaseHead: CHECKOUT_BASE_HEAD, expectedWriterBindingDigest: writerBindingFingerprint(bound.writerBinding),
      head: 'd'.repeat(40) };
    for (const changed of [{ childId: 'ct_other' }, { expectedEpoch: 2 },
      { expectedBaseHead: 'e'.repeat(40) }, { expectedWriterBindingDigest: HASH_B }])
      await assert.rejects(() => ledger.recordCheckoutRefresh({ ...update, ...changed }), { code: 'CONFLICT' });
    await assert.rejects(() => ledger.recordCheckoutRefresh({ ...update, head: [update.head] }), { code: 'INVALID_INPUT' });
    await ledger.recordCheckoutRefresh(update);
    const after = await createChildTransferLedger({ rootDir }).readCheckoutOwnership(update);
    assert.equal(after.baseHead, CHECKOUT_BASE_HEAD, 'the original checkout identity is retained');
    assert.equal(after.inventoryBaseHead, update.head);
    await assert.rejects(() => ledger.recordCheckoutRefresh(update), { code: 'CONFLICT' },
      'a stale refresh cannot replace a newer baseline');
  });
});

test('checkout writer identity persists, advances jobs, and cannot change generation', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await bindCheckout(ledger);
    const first = await bindWriter(ledger);
    assert.equal(first.writerBinding.provider.jobId, 'job-1');
    assert.equal(first.writerBinding.controllerGeneration, 'controller-1');
    assert.deepEqual(first.writerBinding.hostScope, writerScope);

    const advanced = await bindWriter(ledger, { jobId: 'job-2' });
    assert.equal(advanced.writerBinding.provider.jobId, 'job-2');
    assert.equal(advanced.writerBinding.boundAt, first.writerBinding.boundAt);

    const restarted = createChildTransferLedger({ rootDir });
    const persisted = await restarted.readCheckoutOwnership({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
    });
    assert.equal(persisted.writerBinding.provider.jobId, 'job-2');
    assert.deepEqual(persisted.writerBinding.hostScope, writerScope);

    for (const overrides of [
      { sessionId: 'session-2' },
      { connectionId: 'connection-2' },
      { controllerGeneration: 'controller-2' },
      { bootId: 'b007-f1c7-0002', hostScope: { ...writerScope, bootId: 'b007-f1c7-0002' } },
    ]) {
      await assert.rejects(() => bindWriter(restarted, overrides),
        /writer identity changed/u);
    }
  });
});

test('checkout writer identity can add missing boot and scope evidence but cannot replace it', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    const initial = await bindWriter(ledger, { bootId: null, hostScope: null });
    assert.equal(initial.writerBinding.bootId, null);
    assert.equal(initial.writerBinding.hostScope, null);

    const completed = await bindWriter(ledger, { hostScope: writerScope });
    assert.equal(completed.writerBinding.bootId, writerScope.bootId);
    assert.deepEqual(completed.writerBinding.hostScope, writerScope);

    const preserved = await bindWriter(ledger, { jobId: 'job-2', bootId: null, hostScope: null });
    assert.equal(preserved.writerBinding.bootId, writerScope.bootId);
    assert.deepEqual(preserved.writerBinding.hostScope, writerScope);

    await assert.rejects(() => bindWriter(ledger, {
      hostScope: { ...writerScope, scopeId: 'scope-2' },
    }), /writer identity changed/u);
  });
});

test('checkout writer scope is durable and immutable within one generation', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    const scope = writerScopeGeneration();
    const bound = await ledger.bindCheckoutScopeGeneration({
      parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE,
      generation: scope,
    });
    assert.deepEqual(bound.writerScopeGeneration, scope);
    const replay = await ledger.bindCheckoutScopeGeneration({
      parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE,
      generation: scope,
    });
    assert.deepEqual(replay.writerScopeGeneration, scope);
    await assert.rejects(() => ledger.bindCheckoutScopeGeneration({
      parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE,
      generation: writerScopeGeneration({ gateId: 'wg_other' }),
    }), /scope changed/u);
  });
});

test('handoff activation rotates the writer binding and rollback restores it', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await bindWriter(ledger);
    await releaseCheckout(ledger);
    const handoff = handoffRequest();
    await ledger.reserveCheckoutHandoff(handoff);
    const activated = await ledger.activateCheckoutHandoff({ ...handoff, expectedEpoch: 2 });
    assert.equal(activated.writerBinding, undefined);
    assert.equal(activated.priorWriterBinding.provider.sessionId, 'session-1');

    await ledger.bindCheckoutWriter({
      ...handoff,
      childId: CHECKOUT_DESTINATION,
      sessionId: 'session-2',
      jobId: 'job-2',
      connectionId: 'connection-2',
      controllerGeneration: 'controller-2',
      bootId: 'b007-f1c7-0001',
      hostScope: writerScope,
    });
    const restored = await ledger.releaseCheckoutHandoffReservation({
      ...handoff,
      writerSessionAttempted: false,
    });
    assert.equal(restored.writerBinding.provider.sessionId, 'session-1');
    assert.equal(restored.writerBinding.childId, CHECKOUT_SOURCE);
  });
});

test('isolated follow-up refuses an owner after its checkout was released', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    const released = await ledger.reconcileCheckoutLock({ parentTaskId: 'task-1', creatorChildId: 'ct_writer',
      worktreePath: '/tmp/guarded-checkout', childId: 'ct_writer', reason: 'fixture release',
      writerBindingDigest: writerBindingFingerprint(bound.writerBinding) });
    assert.equal(released.state, 'released');
    assert.equal(released.ownerEpoch, 1);
    await assert.rejects(ledger.assertChildSendAllowed(isolatedWriter), (err) => {
      assert.equal(err.code, 'checkout_writer_released');
      assert.equal(err.releasedOwnerEpoch, 1);
      assert.equal(err.currentOwnerEpoch, 1);
      assert.equal(err.currentState, 'released');
      assert.equal(err.delivery, 'not-dispatched');
      assert.match(err.message, /previous writer generation 1/);
      assert.match(err.message, /Resume restores it/u);
      assert.equal(err.reconciledByChildId, 'ct_writer');
      return true;
    });
    await ledger.assertChildSendAllowed(isolatedWriter, undefined, { purpose: 'successor-inspection' });
    await assert.rejects(ledger.assertChildSendAllowed({ ...isolatedWriter, childId: 'ct_other' },
      undefined, { purpose: 'successor-inspection' }), { code: 'CONFLICT' });
    await assert.rejects(ledger.assertChildSendAllowed(isolatedWriter, undefined,
      { purpose: 'unknown' }), { code: 'INVALID_INPUT' });
  });
});

test('checkout_writer_released refusal is generation-scoped and preserves delivery', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    await ledger.reconcileCheckoutLock({ parentTaskId: 'task-1', creatorChildId: 'ct_writer',
      worktreePath: '/tmp/guarded-checkout', childId: 'ct_writer', reason: 'Trusted-host scope stopped; retained checkout verified',
      writerBindingDigest: writerBindingFingerprint(bound.writerBinding) });
    try {
      await ledger.assertChildSendAllowed(isolatedWriter);
      assert.fail('should have thrown checkout_writer_released');
    } catch (err) {
      assert.equal(err.code, 'checkout_writer_released');
      assert.match(err.message, /generation 1/);
      assert.match(err.message, /custody is not currently held/u);
      assert.equal(err.releasedOwnerEpoch, 1);
      assert.equal(err.currentState, 'released');
      assert.equal(err.releasedAt != null, true);
      assert.match(err.releasedAt, /^\d{4}-\d{2}-\d{2}/);
    }
    // assertCheckoutWritable carries the same typed code for the writer side.
    try {
      await ledger.assertCheckoutWritable({ parentTaskId: 'task-1', creatorChildId: 'ct_writer',
        worktreePath: '/tmp/guarded-checkout', childId: 'ct_writer' });
      assert.fail('writer side should have thrown');
    } catch (err) {
      assert.equal(err.code, 'checkout_writer_released');
      assert.match(err.message, /Resume restores it/u);
    }
  });
});

test('handoff refuses a release without a complete writer scope', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await bindWriter(ledger, { hostScope: null });
    await releaseCheckout(ledger);
    await assert.rejects(() => ledger.reserveCheckoutHandoff(handoffRequest()),
      /complete writer-generation binding/u);
  });
});

test('a caller cannot forge a trusted-host scope receipt to release a checkout', async () => {
  await withCheckoutLedger(async ledger => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger, { hostScope: null });
    const fake = { childId: CHECKOUT_SOURCE, scope: 'systemd-user-scope', scopeEmpty: true,
      hostWideNonOverlapProven: false, bootId: bound.writerBinding.bootId,
      unit: `codex-acp-${'a'.repeat(32)}.scope`, invocationId: 'b'.repeat(32),
      controlGroup: `/user.slice/codex-acp-${'a'.repeat(32)}.scope`,
      bindingDigest: trustedHostBindingDigest(bound.writerBinding.provider) };
    assert.equal(transferableWriterBindingProblem(bound.writerBinding, fake), null);
    await assert.rejects(() => ledger.reconcileCheckoutLock({ parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE,
      reason: 'forged receipt', retainedStateDigest: HASH_RELEASE, releaseEvidenceDigest: HASH_EVIDENCE,
      writerBindingDigest: writerBindingFingerprint(bound.writerBinding), trustedHostProof: fake }), /exact stopped scope/);
    assert.equal((await readCheckout(ledger)).state, 'active');
  });
});

test('transfer lane persists one idempotent reservation, one child and one epoch across restart', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    let ledger = createChildTransferLedger({ rootDir });
    const args = { key: 'request-1', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ historyHead: head }), readLineage };
    const [first, duplicate] = await Promise.all([ledger.prepare(args), ledger.prepare(args)]);
    assert.deepEqual(first, duplicate);
    assert.equal(first.state, 'prepared');
    await assert.rejects(ledger.prepare({ ...args, requestDigest: 'b'.repeat(64),
      manifest: { ...manifest, objective: 'different' } }),
      { code: 'CONFLICT' });
    await assert.rejects(ledger.assertChildSendAllowed(source), { code: 'CONFLICT' });
    const reserved = await ledger.reserveDispatch(first.transferId);
    assert.equal(reserved.firstDispatch, true);
    ledger = createChildTransferLedger({ rootDir });
    const retry = await ledger.reserveDispatch(first.transferId);
    assert.equal(retry.firstDispatch, false);
    assert.equal(retry.destinationChildId, reserved.destinationChildId);
    assert.equal(retry.epoch, first.epoch + 1);
    const finished = await ledger.finishDispatch(first.transferId,
      { ok: true, json: { childId: reserved.destinationChildId } }, true);
    assert.equal(finished.state, 'dispatched');
    await assert.rejects(ledger.settle(first.transferId, { disposition: 'accepted',
      readChild: childReader() }), { code: 'CONFLICT' });
    await assert.rejects(ledger.settle(first.transferId, { disposition: 'accepted', readChild: childReader({
      ...destinationChild(reserved.destinationChildId), messages: [
        { actor: 'codex', messageId: 'm_prompt', text: 'next task' }] }) }), { code: 'CONFLICT' });
    await assert.rejects(ledger.settle(first.transferId, { disposition: 'accepted', readChild: childReader({
      ...destinationChild(reserved.destinationChildId),
      continuity: { lineageId: 'other', history: source.continuity.history } }) }), { code: 'CONFLICT' });
    const staleCompletedSnapshot = destinationChild(reserved.destinationChildId);
    const currentAfterCancellation = { ...staleCompletedSnapshot,
      status: 'reconciliation-required', lastActivity: { stage: 'failed-unconfirmed', messageId: 'm_prompt' } };
    await assert.rejects(ledger.settle(first.transferId, { disposition: 'accepted',
      readChild: childReader(currentAfterCancellation) }), { code: 'CONFLICT' });
    const settled = await ledger.settle(first.transferId, { disposition: 'accepted',
      readChild: childReader(destinationChild(reserved.destinationChildId)) });
    assert.equal(settled.state, 'settled');
    await assert.rejects(ledger.assertChildSendAllowed(source), { code: 'CONFLICT' });
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('failed or ambiguous dispatch cannot be silently replayed or accepted', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const prep = await ledger.prepare({ key: 'request-2', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ historyHead: head }), readLineage });
    const reservation = await ledger.reserveDispatch(prep.transferId);
    const ambiguous = await ledger.finishDispatch(prep.transferId,
      { ok: false, error: 'connection lost' }, true);
    assert.equal(ambiguous.state, 'reconciliation-required');
    assert.equal((await ledger.reserveDispatch(prep.transferId)).firstDispatch, false);
    await assert.rejects(ledger.settle(prep.transferId, { disposition: 'abandoned',
      readChild: childReader() }), { code: 'CONFLICT' });
    assert.equal((await ledger.read(prep.transferId)).destinationChildId, reservation.destinationChildId);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('ordinary reopen reserves the lineage before a transfer can prepare', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const ordinary = await ledger.reserveOrdinarySend({ child: source, childId: 'ct_reopened',
      parentTaskId: 'task-1', readLineage });
    await assert.rejects(ledger.prepare({ key: 'race', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ historyHead: head }), readLineage }), { code: 'CONFLICT' });
    await ledger.finishOrdinarySend(ordinary, true);
    await assert.rejects(ledger.prepare({ key: 'race', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ historyHead: head }), readLineage }), { code: 'CONFLICT' });
    await assert.rejects(ledger.assertChildSendAllowed(source), { code: 'CONFLICT' });
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('partially published prepare repairs only an unchanged, uncontested lane', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const args = { key: 'partial-prepare', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ ...source, status: 'succeeded', historyHead: head }), readLineage };
    const prepared = await ledger.prepare(args);
    const file = path.join(rootDir, 'transfer-lanes', `${prepared.laneKey}.json`);
    await rm(file);
    assert.equal((await ledger.prepare(args)).transferId, prepared.transferId);
    await rm(file);
    await assert.rejects(ledger.prepare({ ...args,
      readLineage: async () => [source, { ...source, childId: 'ct_competitor' }] }), { code: 'CONFLICT' });
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('blocked no-contact cannot be accepted; settled lane repair survives a crash window', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const receipt = await ledger.prepare({ key: 'repair', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ historyHead: head }), readLineage });
    const reserved = await ledger.reserveDispatch(receipt.transferId);
    await ledger.finishDispatch(receipt.transferId,
      { ok: false, error: 'grant revoked', noContactProven: true }, false);
    await assert.rejects(ledger.settle(receipt.transferId, { disposition: 'accepted',
      readChild: childReader() }), { code: 'CONFLICT' });
    const laneFile = path.join(rootDir, 'transfer-lanes', `${receipt.laneKey}.json`);
    const oldLane = await readFile(laneFile);
    await ledger.settle(receipt.transferId, { disposition: 'abandoned', readChild: childReader() });
    await writeFile(laneFile, oldLane);
    await ledger.settle(receipt.transferId, { disposition: 'abandoned', readChild: childReader() });
    const repaired = JSON.parse(await readFile(laneFile, 'utf8'));
    assert.equal(repaired.state, 'idle');
    assert.equal(repaired.activeChildId, manifest.sourceChildId);
    assert.equal(reserved.epoch, receipt.epoch + 1);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('dispatch record published before its lane is recoverable without replay', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const prepared = await ledger.prepare({ key: 'partial-dispatch', manifest, requestDigest,
      sourceHead: head, readSource: async () => ({ historyHead: head }), readLineage });
    const file = path.join(rootDir, 'transfer-lanes', `${prepared.laneKey}.json`);
    const oldLane = await readFile(file);
    const reserved = await ledger.reserveDispatch(prepared.transferId);
    await writeFile(file, oldLane);
    const blocked = await ledger.reconcilePrecontactGap(prepared.transferId, async () => null);
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.delivery, 'not-attempted');
    assert.equal((await ledger.reserveDispatch(prepared.transferId)).firstDispatch, false);
    assert.equal((await ledger.settle(prepared.transferId, { disposition: 'abandoned',
      readChild: childReader() })).state, 'settled');
    assert.equal(reserved.destinationChildId, blocked.destinationChildId);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('restart proves a reserved read-only transfer made no prompt when no child was recorded', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const first = createChildTransferLedger({ rootDir });
    const prepared = await first.prepare({ key: 'crash-before-child', manifest, requestDigest,
      sourceHead: head, readSource: async () => ({ historyHead: head }), readLineage });
    await first.reserveDispatch(prepared.transferId);
    const restarted = createChildTransferLedger({ rootDir });
    const blocked = await restarted.reconcilePrecontactGap(prepared.transferId, async () => null);
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.delivery, 'not-attempted');
    let created = false;
    await assert.rejects(first.createReservedChild({ transferId: prepared.transferId,
      create: async () => { created = true; } }), { code: 'CONFLICT' });
    assert.equal(created, false);
    assert.equal((await restarted.reserveDispatch(prepared.transferId)).firstDispatch, false);
    assert.equal((await restarted.settle(prepared.transferId,
      { disposition: 'abandoned', readChild: childReader() })).state, 'settled');
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('reconciliation reads child presence under the lock after a competing host creates it', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const first = createChildTransferLedger({ rootDir });
    const prepared = await first.prepare({ key: 'competing-host', manifest, requestDigest,
      sourceHead: head, readSource: async () => ({ historyHead: head }), readLineage });
    const reservation = await first.reserveDispatch(prepared.transferId);
    const second = createChildTransferLedger({ rootDir });
    const staleOutsideRead = null;
    assert.equal(staleOutsideRead, null);
    let child = null;
    await first.createReservedChild({ transferId: prepared.transferId,
      create: async () => { child = { childId: reservation.destinationChildId }; } });
    const result = await second.reconcilePrecontactGap(prepared.transferId, async () => child);
    assert.equal(result.state, 'dispatching');
    assert.equal((await second.read(prepared.transferId)).state, 'dispatching');
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('reserved child creation and another journal mutation complete without lock inversion',
  { timeout: 10000 }, async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const store = createChildTaskStore({ rootDir });
    const other = await store.create({ parentTaskId: 'task-1', agentKind: 'agy',
      targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Other task' });
    const reservation = await ledger.reserveOrdinarySend({ child: source,
      childId: 'ct_new', parentTaskId: 'task-1', readLineage });
    const [created] = await Promise.all([
      ledger.createReservedChild({ ordinaryReservation: reservation,
        create: () => store.create({ parentTaskId: 'task-1', agentKind: 'agy',
          targetMode: 'read-only', target: '/workspace', actor: 'codex',
          text: 'New task', reservedChildId: 'ct_new' }) }),
      store.setStatus({ childId: other.childId, status: 'running' }),
    ]);
    assert.equal(created.childId, 'ct_new');
    await ledger.finishOrdinarySend(reservation, true);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('settled retry and idempotency lookup cannot reclaim a later ordinary child', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const args = { key: 'later-owner', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ ...source, status: 'succeeded', historyHead: head }), readLineage };
    const prepared = await ledger.prepare(args);
    const destination = await ledger.reserveDispatch(prepared.transferId);
    await ledger.finishDispatch(prepared.transferId,
      { ok: true, json: { childId: destination.destinationChildId } }, true);
    await assert.rejects(ledger.assertChildSendAllowed({ ...source,
      childId: destination.destinationChildId }), { code: 'CONFLICT' });
    const completed = { ...destinationChild(destination.destinationChildId),
      reopenedFromChildId: source.childId };
    await ledger.settle(prepared.transferId, { disposition: 'accepted',
      readChild: childReader(completed) });
    const ordinary = await ledger.reserveOrdinarySend({ child: completed, childId: 'ct_later',
      parentTaskId: 'task-1', readLineage: async () => [source, completed] });
    await ledger.finishOrdinarySend(ordinary, true);
    assert.equal((await ledger.readByKey('task-1', 'later-owner')).state, 'settled');
    assert.equal((await ledger.prepare(args)).state, 'settled');
    assert.equal((await ledger.settle(prepared.transferId, { disposition: 'accepted',
      readChild: childReader(completed) })).state, 'settled');
    const lane = JSON.parse(await readFile(path.join(rootDir, 'transfer-lanes',
      `${prepared.laneKey}.json`), 'utf8'));
    assert.equal(lane.activeChildId, 'ct_later');
    assert.equal(lane.transferId, null);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('terminal ancestors do not block a linked council child from reserving its lane', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const linked = { ...source, childId: 'ct_linked', reopenedFromChildId: source.childId };
    const reservation = await ledger.reserveOrdinarySend({ child: linked,
      childId: linked.childId, parentTaskId: 'task-1',
      readLineage: async () => [source, linked] });
    assert.ok(reservation);
    await ledger.finishOrdinarySend(reservation, true);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('restart recovers an ordinary read-only reservation with no durable child', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const first = createChildTransferLedger({ rootDir });
    const reserved = await first.reserveOrdinarySend({ child: source, childId: 'ct_not_created',
      parentTaskId: 'task-1', readLineage });
    const restarted = createChildTransferLedger({ rootDir });
    const absent = async () => { const error = new Error('missing'); error.code = 'NOT_FOUND'; throw error; };
    await restarted.assertChildSendAllowed(source, absent);
    const lane = JSON.parse(await readFile(path.join(rootDir, 'transfer-lanes',
      `${reserved.laneKey}.json`), 'utf8'));
    assert.equal(lane.state, 'idle');
    assert.equal(lane.activeChildId, source.childId);
    assert.equal(lane.previousChildId, source.childId);
    let created = false;
    await assert.rejects(first.createReservedChild({ ordinaryReservation: reserved,
      create: async () => { created = true; } }), { code: 'CONFLICT' });
    assert.equal(created, false);
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('restart releases an ordinary lane only after its recorded read-only child is terminal', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const first = createChildTransferLedger({ rootDir });
    const reserved = await first.reserveOrdinarySend({ child: source, childId: 'ct_terminal',
      parentTaskId: 'task-1', readLineage });
    const restarted = createChildTransferLedger({ rootDir });
    await restarted.assertChildSendAllowed({ ...source, childId: 'ct_terminal' },
      async () => ({ ...source, childId: 'ct_terminal', targetMode: 'read-only', status: 'succeeded' }));
    const lane = JSON.parse(await readFile(path.join(rootDir, 'transfer-lanes',
      `${reserved.laneKey}.json`), 'utf8'));
    assert.equal(lane.state, 'idle');
    assert.equal(lane.activeChildId, 'ct_terminal');
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('an ambiguous terminal failure can be settled without inventing approval', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const receipt = await ledger.prepare({ key: 'terminal-failure', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ historyHead: head }), readLineage });
    const reserved = await ledger.reserveDispatch(receipt.transferId);
    await ledger.finishDispatch(receipt.transferId, { ok: false, error: 'provider failed' }, true);
    const failed = { ...destinationChild(reserved.destinationChildId, 'failed'),
      lastActivity: { stage: 'failed-unconfirmed', messageId: 'm_prompt' } };
    await assert.rejects(ledger.settle(receipt.transferId, { disposition: 'accepted',
      readChild: childReader(failed) }), { code: 'CONFLICT' });
    const result = await ledger.settle(receipt.transferId, { disposition: 'failed',
      readChild: childReader(failed) });
    assert.equal(result.state, 'settled');
    assert.equal(result.disposition, 'failed');
    await assert.rejects(ledger.settle(receipt.transferId,
      { disposition: 'accepted', readChild: childReader(failed) }), { code: 'CONFLICT' });
    assert.equal((await ledger.settle(receipt.transferId,
      { disposition: 'failed', readChild: childReader(failed) })).disposition, 'failed');
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('ordinary writable sends do not claim a read-only transfer lane', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    const writer = { ...source, targetMode: 'isolated-worktree' };
    const reservation = await ledger.reserveOrdinarySend({ child: writer, childId: 'ct_writer',
      parentTaskId: 'task-1', targetMode: writer.targetMode, readLineage });
    assert.equal(reservation, null);
    await ledger.assertChildSendAllowed(writer);
    await ledger.prepare({ key: 'writer-fork', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ historyHead: head }), readLineage });
    await assert.rejects(ledger.reserveOrdinarySend({ child: writer, childId: 'ct_writer',
      parentTaskId: 'task-1', targetMode: writer.targetMode, readLineage }), { code: 'CONFLICT' });
    await assert.rejects(ledger.assertChildSendAllowed(writer), { code: 'CONFLICT' });
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('stale source and separate parallel seat identities remain distinct', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-transfer-ledger-'));
  try {
    const ledger = createChildTransferLedger({ rootDir });
    await assert.rejects(ledger.prepare({ key: 'stale', manifest, requestDigest, sourceHead: head,
      readSource: async () => ({ historyHead: { seq: 8, hash: 'b'.repeat(64) } }), readLineage }),
    { code: 'STALE' });
    const prepared = await ledger.prepare({ key: 'fresh-then-stale', manifest, requestDigest,
      sourceHead: head, readSource: async () => ({ historyHead: head }), readLineage });
    await assert.rejects(ledger.reserveDispatch(prepared.transferId, async () => ({
      status: 'succeeded', historyHead: { seq: 8, hash: 'b'.repeat(64) } })), { code: 'STALE' });
    assert.equal((await ledger.read(prepared.transferId)).state, 'prepared');
    assert.notEqual(transferLaneKey(manifest), transferLaneKey({ ...manifest, logicalSeatId: 'ct_other' }));
    assert.equal(transferLaneKey(manifest), transferLaneKey({ ...manifest,
      role: 'planner', phaseId: 'phase-2' }));
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('activation rejects a conflicting retained-state digest and preserves the reservation', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    const request = handoffRequest();
    await ledger.reserveCheckoutHandoff(request);

    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      retainedStateDigest: HASH_B,
    }), /retained state does not match/u);

    const reserved = await readCheckout(ledger);
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.retainedStateDigest, HASH_RELEASE);
    assert.equal(reserved.transferId, 'transfer-1');
    assert.equal(reserved.intentId, 'intent-1');

    const activated = await ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      retainedStateDigest: null,
      transferId: null,
      intentId: null,
    });
    assert.equal(activated.state, 'active');
    assert.equal(activated.retainedStateDigest, HASH_RELEASE);
    assert.equal(activated.transferId, 'transfer-1');
    assert.equal(activated.intentId, 'intent-1');
  });
});

test('activation rejects conflicting transfer and intent bindings without changing the reservation', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    const request = handoffRequest();
    await ledger.reserveCheckoutHandoff(request);

    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      transferId: 'transfer-2',
    }), /transfer binding does not match/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      intentId: 'intent-2',
    }), /intent binding does not match/u);

    const reserved = await readCheckout(ledger);
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.transferId, 'transfer-1');
    assert.equal(reserved.intentId, 'intent-1');
  });
});

test('activation cannot invent an optional binding absent from the reservation', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    const request = handoffRequest({ transferId: null, intentId: null });
    await ledger.reserveCheckoutHandoff(request);

    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      transferId: 'transfer-1',
    }), /transfer binding does not match/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      intentId: 'intent-1',
    }), /intent binding does not match/u);

    const activated = await ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      transferId: null,
      intentId: null,
    });
    assert.equal(activated.state, 'active');
    assert.equal(activated.transferId, null);
    assert.equal(activated.intentId, null);
  });
});

test('activation retry is idempotent only for the exact reserved binding', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    const request = handoffRequest();
    await ledger.reserveCheckoutHandoff(request);
    const activated = await ledger.activateCheckoutHandoff({ ...request, expectedEpoch: 2 });
    const historyLength = activated.history.length;

    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      retainedStateDigest: HASH_B,
    }), /retained state does not match/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      transferId: 'transfer-2',
    }), /transfer binding does not match/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 2,
      intentId: 'intent-2',
    }), /intent binding does not match/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      sourceChildId: 'ct_other',
      expectedEpoch: 2,
    }), /superseded/u);

    const unchanged = await readCheckout(ledger);
    assert.equal(unchanged.state, 'active');
    assert.equal(unchanged.activeChildId, CHECKOUT_DESTINATION);
    assert.equal(unchanged.previousChildId, CHECKOUT_SOURCE);
    assert.equal(unchanged.retainedStateDigest, HASH_RELEASE);
    assert.equal(unchanged.transferId, 'transfer-1');
    assert.equal(unchanged.intentId, 'intent-1');
    assert.equal(unchanged.history.length, historyLength);

    const exactRetry = await ledger.activateCheckoutHandoff({ ...request, expectedEpoch: 2 });
    assert.equal(exactRetry.state, 'active');
    assert.equal(exactRetry.history.length, historyLength);
    const omittedRetry = await ledger.activateCheckoutHandoff({
      parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH,
      sourceChildId: CHECKOUT_SOURCE,
      destinationChildId: CHECKOUT_DESTINATION,
      expectedEpoch: 2,
    });
    assert.equal(omittedRetry.retainedStateDigest, HASH_RELEASE);
    assert.equal(omittedRetry.transferId, 'transfer-1');
    assert.equal(omittedRetry.intentId, 'intent-1');
  });
});

test('activation requires the exact reserved destination and epoch', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    const request = handoffRequest();
    await ledger.reserveCheckoutHandoff(request);

    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      destinationChildId: 'ct_other',
      expectedEpoch: 2,
    }), /superseded/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      expectedEpoch: 3,
    }), /superseded/u);

    const reserved = await readCheckout(ledger);
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.reservedForChildId, CHECKOUT_DESTINATION);
    assert.equal(reserved.reservedEpoch, 2);
  });
});

test('activation refuses to choose a destination that was not reserved', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    const request = handoffRequest({ destinationChildId: null });
    await ledger.reserveCheckoutHandoff(request);

    await assert.rejects(() => ledger.activateCheckoutHandoff({
      ...request,
      destinationChildId: CHECKOUT_DESTINATION,
      expectedEpoch: 2,
    }), /superseded/u);

    const reserved = await readCheckout(ledger);
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.reservedForChildId, null);
  });
});

test('pre-session rollback restores the released-state digest, not the bind-time digest', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await writeSyntheticReleasedLock(rootDir, HASH_BIND, HASH_RELEASE);
    const request = handoffRequest();
    const reserved = await ledger.reserveCheckoutHandoff(request);
    assert.equal(reserved.priorRetainedStateDigest, HASH_RELEASE);

    const restored = await ledger.releaseCheckoutHandoffReservation({
      ...request,
      writerSessionAttempted: false,
    });
    assert.equal(restored.state, 'released');
    assert.equal(restored.retainedStateDigest, HASH_RELEASE);
    assert.equal(restored.releasedStateDigest, HASH_RELEASE);
    assert.equal(restored.releaseEvidenceDigest, HASH_EVIDENCE);
    assert.equal(restored.reconciledByChildId, CHECKOUT_SOURCE);
  });
});

test('a successor retired before it reserved the handoff is recorded as abandoned', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await writeSyntheticReleasedLock(rootDir, HASH_BIND, HASH_RELEASE);
    const ownership = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH };
    const before = await ledger.readCheckoutOwnership(ownership);
    assert.equal(before.state, 'released');
    assert.equal(before.activeChildId, CHECKOUT_SOURCE);
    assert.equal(before.abandonedPrecontactChildIds, undefined);

    const recorded = await ledger.recordAbandonedPrecontactSuccessor({ ...ownership,
      sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_DESTINATION });
    assert.deepEqual(recorded.abandonedPrecontactChildIds, [CHECKOUT_DESTINATION]);
    assert.deepEqual((await ledger.readCheckoutOwnership(ownership)).abandonedPrecontactChildIds,
      [CHECKOUT_DESTINATION]);

    // A repeated rollback must not grow the list.
    await ledger.recordAbandonedPrecontactSuccessor({ ...ownership,
      sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_DESTINATION });
    assert.deepEqual((await ledger.readCheckoutOwnership(ownership)).abandonedPrecontactChildIds,
      [CHECKOUT_DESTINATION]);
  });
});

test('an abandoned successor is never recorded over a live reservation or another source', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await writeSyntheticReleasedLock(rootDir, HASH_BIND, HASH_RELEASE);
    const ownership = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH };
    assert.equal(await ledger.recordAbandonedPrecontactSuccessor({ ...ownership,
      sourceChildId: 'ct_other', destinationChildId: CHECKOUT_DESTINATION }), null);
    await assert.rejects(() => ledger.recordAbandonedPrecontactSuccessor({ ...ownership,
      sourceChildId: CHECKOUT_DESTINATION, destinationChildId: CHECKOUT_DESTINATION }),
    /identity is invalid/u);
    assert.equal((await ledger.readCheckoutOwnership(ownership)).abandonedPrecontactChildIds, undefined);

    await ledger.reserveCheckoutHandoff(handoffRequest());
    assert.equal(await ledger.recordAbandonedPrecontactSuccessor({ ...ownership,
      sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_DESTINATION }), null);
    assert.equal((await ledger.readCheckoutOwnership(ownership)).abandonedPrecontactChildIds, undefined);
  });
});

test('a reserved successor retired before contact rolls back and is recorded as abandoned', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await writeSyntheticReleasedLock(rootDir, HASH_BIND, HASH_RELEASE);
    const request = handoffRequest();
    const reserved = await ledger.reserveCheckoutHandoff(request);
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.handoffContactPossible, false, 'the reservation precedes any successor contact');
    assert.equal(reserved.reservedForChildId, CHECKOUT_DESTINATION);

    const restored = await ledger.releaseCheckoutHandoffReservation({
      ...request, writerSessionAttempted: false, freshSuccessor: true });
    assert.equal(restored.state, 'released');
    assert.equal(restored.handoffContactPossible, undefined, 'the pre-contact marker is cleared');
    assert.deepEqual(restored.abandonedPrecontactChildIds, [CHECKOUT_DESTINATION]);
    assert.deepEqual((await readCheckout(ledger)).abandonedPrecontactChildIds, [CHECKOUT_DESTINATION]);
  });
});

test('a reserved rollback records nothing once successor contact became possible', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await writeSyntheticReleasedLock(rootDir, HASH_BIND, HASH_RELEASE);
    const request = handoffRequest({ transferId: null, intentId: null });
    const reserved = await ledger.reserveCheckoutHandoff(request);
    const contacted = await ledger.markCheckoutHandoffContactPossible({
      ...request, expectedEpoch: reserved.reservedEpoch });
    assert.equal(contacted.handoffContactPossible, true);

    const restored = await ledger.releaseCheckoutHandoffReservation({
      ...request, writerSessionAttempted: false, freshSuccessor: true });
    assert.equal(restored.state, 'released');
    assert.equal(restored.abandonedPrecontactChildIds, undefined,
      'a successor that could already contact the writer is never an abandoned pre-contact successor');
    assert.equal((await readCheckout(ledger)).abandonedPrecontactChildIds, undefined);
  });
});

test('a reserved rollback records nothing for a successor that is not fresh', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await writeSyntheticReleasedLock(rootDir, HASH_BIND, HASH_RELEASE);
    const request = handoffRequest();
    await ledger.reserveCheckoutHandoff(request);

    const restored = await ledger.releaseCheckoutHandoffReservation({
      ...request, writerSessionAttempted: false });
    assert.equal(restored.state, 'released');
    assert.equal(restored.abandonedPrecontactChildIds, undefined,
      'only a fresh replacement successor is recorded as abandoned before contact');
    assert.equal((await readCheckout(ledger)).abandonedPrecontactChildIds, undefined);
  });
});

test('a reserved rollback fences instead of recording when a writer session was attempted', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await writeSyntheticReleasedLock(rootDir, HASH_BIND, HASH_RELEASE);
    const request = handoffRequest();
    await ledger.reserveCheckoutHandoff(request);

    const fenced = await ledger.releaseCheckoutHandoffReservation({
      ...request, writerSessionAttempted: true, freshSuccessor: true });
    assert.equal(fenced.state, 'reconciliation-required');
    assert.equal(fenced.abandonedPrecontactChildIds, undefined,
      'an attempted writer session is reconciled, never retired as pre-contact');
    assert.equal((await readCheckout(ledger)).abandonedPrecontactChildIds, undefined);
  });
});
test('an absent checkout lock records nothing', async () => {
  await withCheckoutLedger(async (ledger) => {
    assert.equal(await ledger.recordAbandonedPrecontactSuccessor({ parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_DESTINATION }), null);
  });
});

test('post-activation rollback restores the released-state digest, not the bind-time digest', async () => {
  await withCheckoutLedger(async (ledger, rootDir) => {
    await writeSyntheticReleasedLock(rootDir, HASH_BIND, HASH_RELEASE);
    const request = handoffRequest();
    await ledger.reserveCheckoutHandoff(request);
    await ledger.activateCheckoutHandoff({ ...request, expectedEpoch: 2 });

    const restored = await ledger.releaseCheckoutHandoffReservation({
      ...request,
      writerSessionAttempted: false,
    });
    assert.equal(restored.state, 'released');
    assert.equal(restored.retainedStateDigest, HASH_RELEASE);
    assert.equal(restored.releasedStateDigest, HASH_RELEASE);
    assert.equal(restored.releaseEvidenceDigest, HASH_EVIDENCE);
    assert.equal(restored.reconciledByChildId, CHECKOUT_SOURCE);
  });
});

test('an idempotent release retry preserves the released-state digest', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);

    const retried = await ledger.reconcileCheckoutLock({
      parentTaskId: CHECKOUT_PARENT,
      creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE,
      reason: 'fixture release',
      releaseEvidenceDigest: HASH_EVIDENCE,
    });
    assert.equal(retried.state, 'released');
    assert.equal(retried.retainedStateDigest, HASH_RELEASE);
    assert.equal(retried.releasedStateDigest, HASH_RELEASE);
  });
});

test('a release retry cannot change the state bound to existing release evidence', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    for (const releaseEvidenceDigest of [HASH_EVIDENCE, null]) {
      await assert.rejects(() => ledger.reconcileCheckoutLock({
        parentTaskId: CHECKOUT_PARENT,
        creatorChildId: CHECKOUT_CREATOR,
        worktreePath: CHECKOUT_PATH,
        childId: CHECKOUT_SOURCE,
        reason: 'conflicting retry',
        retainedStateDigest: HASH_B,
        releaseEvidenceDigest,
      }), /released state.*does not match/u);
    }
    const lock = await readCheckout(ledger);
    assert.equal(lock.state, 'released');
    assert.equal(lock.releasedStateDigest, HASH_RELEASE);
    assert.equal(lock.releaseEvidenceDigest, HASH_EVIDENCE);
  });
});

test('a release cannot clear an existing successor reservation', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    await ledger.reserveCheckoutHandoff(handoffRequest());
    for (const childId of [CHECKOUT_SOURCE, CHECKOUT_DESTINATION]) {
      await assert.rejects(() => ledger.reconcileCheckoutLock({
        parentTaskId: CHECKOUT_PARENT,
        creatorChildId: CHECKOUT_CREATOR,
        worktreePath: CHECKOUT_PATH,
        childId,
        reason: 'stale release',
        retainedStateDigest: HASH_RELEASE,
        releaseEvidenceDigest: HASH_EVIDENCE,
      }), /reserved/u);
    }
    const lock = await readCheckout(ledger);
    assert.equal(lock.state, 'reserved');
    assert.equal(lock.reservedForChildId, CHECKOUT_DESTINATION);
  });
});

test('a second successor cannot reserve over a live successor reservation', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    await releaseCheckout(ledger);
    const first = await ledger.reserveCheckoutHandoff(handoffRequest());
    assert.equal(first.state, 'reserved');
    assert.equal(first.reservedForChildId, CHECKOUT_DESTINATION);
    // A competing successor for the same retained state is refused while the
    // first reservation stands; the lock is never left between owners.
    await assert.rejects(() => ledger.reserveCheckoutHandoff({
      ...handoffRequest(), destinationChildId: 'child-301',
    }), /reserved|already|conflict/iu);
    const lock = await readCheckout(ledger);
    assert.equal(lock.state, 'reserved');
    assert.equal(lock.reservedForChildId, CHECKOUT_DESTINATION);
    assert.equal(lock.priorReleaseChildId, CHECKOUT_SOURCE);
  });
});

test('live-scope contract: missing or mismatched reopening scope is rejected for every handoff booking', async () => {
  const HASH_SCOPE = 'a'.repeat(64);
  const HASH_OTHER = 'b'.repeat(64);
  await withCheckoutLedger(async ledger => {
    await ledger.bindInitialCheckout({ parentTaskId: CHECKOUT_PARENT, childId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, scopeDigest: HASH_SCOPE });
    const bound = await bindWriter(ledger);
    const args = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH,
      sourceBranch: 'main', baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: HASH_RELEASE, writerBindingDigest: writerBindingFingerprint(bound.writerBinding),
      resumeAttemptId: 'scope-resume', intentId: 'scope-intent', verifyStopped: async () => ({ ok: true }) };
    // Missing live scope is rejected when the lock retains one.
    await assert.rejects(() => ledger.reserveSameChildResume(args), /Live reopened scope/u);
    await assert.rejects(() => ledger.reserveSameChildResume({ ...args, scopeDigest: HASH_OTHER }),
      /Live reopened scope/u);
    assert.equal((await readCheckout(ledger)).state, 'active', 'rejected bookings leave the generation untouched');
    const reserved = await ledger.reserveSameChildResume({ ...args, scopeDigest: HASH_SCOPE });
    assert.equal(reserved.state, 'reserved');
    // Activation repeats the contract: missing and mismatched live scope fail.
    const guard = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE,
      expectedEpoch: 2, retainedStateDigest: HASH_RELEASE, resumeAttemptId: 'scope-resume' };
    await assert.rejects(() => ledger.activateCheckoutHandoff(guard), /Live reopened scope/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({ ...guard, scopeDigest: HASH_OTHER }),
      /Live reopened scope/u);
    const activated = await ledger.activateCheckoutHandoff({ ...guard, scopeDigest: HASH_SCOPE });
    assert.equal(activated.ownerEpoch, 2);
  });
  // Cross-child handoff: the same retained-scope contract applies.
  await withCheckoutLedger(async ledger => {
    await ledger.bindInitialCheckout({ parentTaskId: CHECKOUT_PARENT, childId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, scopeDigest: HASH_SCOPE });
    const bound = await bindWriter(ledger);
    const writerDigest = writerBindingFingerprint(bound.writerBinding);
    await ledger.reconcileCheckoutLock({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, reason: 'fixture release',
      retainedStateDigest: HASH_RELEASE, releaseEvidenceDigest: HASH_EVIDENCE, writerBindingDigest: writerDigest });
    const handoff = handoffRequest();
    await assert.rejects(() => ledger.reserveCheckoutHandoff(handoff), /Live reopened scope/u);
    await assert.rejects(() => ledger.reserveCheckoutHandoff({ ...handoff, scopeDigest: HASH_OTHER }),
      /Live reopened scope/u);
    const reserved = await ledger.reserveCheckoutHandoff({ ...handoff, scopeDigest: HASH_SCOPE });
    assert.equal(reserved.state, 'reserved');
    await assert.rejects(() => ledger.activateCheckoutHandoff({ ...handoff, expectedEpoch: 2 }),
      /Live reopened scope/u);
    const activated = await ledger.activateCheckoutHandoff({ ...handoff, expectedEpoch: 2, scopeDigest: HASH_SCOPE });
    assert.equal(activated.ownerEpoch, 2);
  });
});

test('R17: generation-1 release evidence is preserved after same-child re-acquisition', async () => {
  await withCheckoutLedger(async (ledger) => {
    await bindCheckout(ledger);
    const bound = await bindWriter(ledger);
    const writerDigest = writerBindingFingerprint(bound.writerBinding);
    const release = await ledger.reconcileCheckoutLock({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, reason: 'Trusted-host scope stopped; retained checkout verified',
      retainedStateDigest: HASH_RELEASE, releaseEvidenceDigest: HASH_EVIDENCE, writerBindingDigest: writerDigest });
    assert.equal(release.releaseEvidenceDigest, HASH_EVIDENCE);
    assert.equal(release.releaseWriterBindingDigest, writerDigest);
    // Prompt-free same-child reopen with the same scope/retained state and newer epoch.
    const reserved = await ledger.reserveSameChildResume({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: HASH_RELEASE, writerBindingDigest: writerDigest,
      resumeAttemptId: 'r17-resume', intentId: 'r17-intent', verifyStopped: async () => ({ ok: true }), manualAsIs: true });
    assert.equal(reserved.ownerEpoch, 2);
    await ledger.activateCheckoutHandoff({ parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE,
      expectedEpoch: 2, retainedStateDigest: HASH_RELEASE, intentId: 'r17-intent', resumeAttemptId: 'r17-resume' });
    const reactivated = await readCheckout(ledger);
    assert.equal(reactivated.state, 'active');
    assert.equal(reactivated.ownerEpoch, 2);
    assert.equal(reactivated.activeChildId, CHECKOUT_SOURCE);
    // Release evidence history is not rewritten: prior generation fields remain auditable.
    assert.ok(Array.isArray(reactivated.history));
    const gen1 = reactivated.history.find((entry) => entry.ownerEpoch === 1);
    assert.ok(gen1, 'history retains generation 1');
    assert.equal(gen1.releaseEvidenceDigest, HASH_EVIDENCE);
    assert.equal(gen1.releaseWriterBindingDigest, writerDigest);
    assert.equal(gen1.retainedStateDigest, HASH_RELEASE);
    assert.equal(gen1.reconciledReason, 'Trusted-host scope stopped; retained checkout verified');
    const gen2 = reactivated.history.find((entry) => entry.ownerEpoch === 2);
    assert.ok(gen2, 'history records generation 2 acquisition');
    assert.equal(gen2.childId, CHECKOUT_SOURCE);
    assert.equal(gen2.reusedFromChildId, CHECKOUT_SOURCE);
  });
});

test('rebindCheckoutScope recovers custody across active/released/reconciliation-required for exact operation and epoch, and refuses stale or reserved states', async () => {
  const HASH_SCOPE_A = 'a'.repeat(64);
  const HASH_SCOPE_B = 'b'.repeat(64);
  const HASH_SCOPE_C = 'c'.repeat(64);
  const HASH_SCOPE_D = 'd'.repeat(64);
  const op = (n) => ({
    intentId: `rebind-intent-${n}`,
    operationId: `rebind-op-${n}`,
    promptMessageId: `rebind-msg-${n}`,
    requestDigest: String(n).repeat(64),
  });
  await withCheckoutLedger(async (ledger) => {
    await ledger.bindInitialCheckout({
      parentTaskId: CHECKOUT_PARENT, childId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main', baseHead: CHECKOUT_BASE_HEAD,
      branch: CHECKOUT_BRANCH, scopeDigest: HASH_SCOPE_A,
    });
    const bound = await bindWriter(ledger);
    const writerDigest = writerBindingFingerprint(bound.writerBinding);

    await assert.rejects(() => ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: 'other-child', expectedEpoch: 1, scopeDigest: HASH_SCOPE_B,
      scopeOperation: op(1), targetBindingSeq: 2,
    }), /current writer generation/u);
    await assert.rejects(() => ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 2, scopeDigest: HASH_SCOPE_B,
      scopeOperation: op(1), targetBindingSeq: 2,
    }), /current writer generation/u);

    const activeRebound = await ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 1, scopeDigest: HASH_SCOPE_B,
      scopeOperation: op(1), targetBindingSeq: 3,
    });
    assert.equal(activeRebound.scopeDigest, HASH_SCOPE_B);
    assert.equal(activeRebound.scopeRebind.targetBindingSeq, 3);

    // Exact operation replay is idempotent; conflicting digest for same operation is rejected.
    const replayed = await ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 1, scopeDigest: HASH_SCOPE_B,
      scopeOperation: op(1), targetBindingSeq: 3,
    });
    assert.equal(replayed.scopeDigest, HASH_SCOPE_B);
    await assert.rejects(() => ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 1, scopeDigest: HASH_SCOPE_C,
      scopeOperation: op(1), targetBindingSeq: 3,
    }), /conflicts with recorded operation scope/u);

    // Monotonic binding sequence refuses rewinding to an older binding.
    await assert.rejects(() => ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 1, scopeDigest: HASH_SCOPE_A,
      scopeOperation: op(0), targetBindingSeq: 2,
    }), /older than the recorded checkout scope/u);

    // Released lock keeps its release state while recovering custody for the exact writer epoch.
    await ledger.reconcileCheckoutLock({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, reason: 'released with stale scope',
      retainedStateDigest: HASH_RELEASE, releaseEvidenceDigest: HASH_EVIDENCE, writerBindingDigest: writerDigest,
    });
    const releasedRebound = await ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 1, scopeDigest: HASH_SCOPE_C,
      scopeOperation: op(2), targetBindingSeq: 4,
    });
    assert.equal(releasedRebound.state, 'released');
    assert.equal(releasedRebound.scopeDigest, HASH_SCOPE_C);
    assert.equal(releasedRebound.releaseEvidenceDigest, HASH_EVIDENCE);

    const reserved = await ledger.reserveSameChildResume({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: HASH_RELEASE, writerBindingDigest: writerDigest,
      scopeDigest: HASH_SCOPE_C, resumeAttemptId: 'rebind-resume', intentId: 'rebind-resume-intent',
      manualAsIs: true,
      verifyStopped: async () => ({ ok: true }),
    });
    assert.equal(reserved.state, 'reserved');

    // A reserved lock refuses custody rebinding.
    await assert.rejects(() => ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 2, scopeDigest: HASH_SCOPE_D,
      scopeOperation: op(3), targetBindingSeq: 5,
    }), /current writer generation/u);

    // Releasing an attempted reservation keeps the original writer epoch
    // fenced until reconciliation. The uncommitted reservation epoch is stale.
    await ledger.releaseCheckoutHandoffReservation({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE,
      writerSessionAttempted: true, resumeAttemptId: 'rebind-resume',
    });
    await assert.rejects(() => ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 2, scopeDigest: HASH_SCOPE_D,
      scopeOperation: op(3), targetBindingSeq: 5,
    }), /current writer generation/u);
    const reconciledRebound = await ledger.rebindCheckoutScope({
      parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR, worktreePath: CHECKOUT_PATH,
      childId: CHECKOUT_SOURCE, expectedEpoch: 1, scopeDigest: HASH_SCOPE_D,
      scopeOperation: op(3), targetBindingSeq: 5,
    });
    assert.equal(reconciledRebound.state, 'reconciliation-required');
    assert.equal(reconciledRebound.scopeDigest, HASH_SCOPE_D);
  });
});

test('manual as-is resume leaves retained scope intact without asserting live scope', async () => {
  const scopeDigest = 'a'.repeat(64);
  await withCheckoutLedger(async ledger => {
    await ledger.bindInitialCheckout({ parentTaskId: CHECKOUT_PARENT, childId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourcePath: CHECKOUT_SOURCE_PATH, sourceBranch: 'main',
      baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, scopeDigest });
    const bound = await bindWriter(ledger);
    const booking = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, childId: CHECKOUT_SOURCE, sourcePath: CHECKOUT_SOURCE_PATH,
      sourceBranch: 'main', baseHead: CHECKOUT_BASE_HEAD, branch: CHECKOUT_BRANCH, expectedEpoch: 1,
      retainedStateDigest: HASH_RELEASE, writerBindingDigest: writerBindingFingerprint(bound.writerBinding),
      resumeAttemptId: 'manual-resume', manualAsIs: true, verifyStopped: async () => ({ ok: true }) };
    await assert.rejects(() => ledger.reserveSameChildResume({ ...booking, expectedEpoch: 2 }),
      /identity or ownership changed/u);
    await assert.rejects(() => ledger.reserveSameChildResume({ ...booking, writerBindingDigest: 'c'.repeat(64) }),
      /writer binding changed/u);
    await assert.rejects(() => ledger.reserveSameChildResume({ ...booking,
      verifyStopped: async () => ({ ok: false, reason: 'scope still active' }) }), /not confirmed stopped/u);
    await assert.rejects(() => ledger.reserveSameChildResume({ ...booking, scopeDigest: 'b'.repeat(64) }),
      /Live reopened scope/u);
    assert.equal((await readCheckout(ledger)).state, 'active');
    assert.equal((await ledger.reserveSameChildResume(booking)).scopeDigest, scopeDigest);
    const activation = { parentTaskId: CHECKOUT_PARENT, creatorChildId: CHECKOUT_CREATOR,
      worktreePath: CHECKOUT_PATH, sourceChildId: CHECKOUT_SOURCE, destinationChildId: CHECKOUT_SOURCE,
      expectedEpoch: 2, retainedStateDigest: HASH_RELEASE, resumeAttemptId: booking.resumeAttemptId };
    await assert.rejects(() => ledger.activateCheckoutHandoff({ ...activation, resumeAttemptId: 'different' }),
      /Live reopened scope/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({ ...activation, scopeDigest: 'b'.repeat(64) }),
      /Live reopened scope/u);
    await assert.rejects(() => ledger.activateCheckoutHandoff({ ...activation, expectedEpoch: 3 }),
      /reservation was superseded/u);
    assert.equal((await ledger.activateCheckoutHandoff(activation)).scopeDigest, scopeDigest);
  });
});

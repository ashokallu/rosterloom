// Provider-free recovery tests for the checkout-reuse helper.
//
// The failure under repair: an ACP Workhorse can end in `reconciliation-
// required` even though its transport has already closed. The helper held
// such a writer on `isChildUnsettled` BEFORE it attempted the host-owned
// release, so the only thing that could reconcile the writer was unreachable:
// a circular hold.
//
// These tests drive the real helper, the real durable ownership ledger, the
// real writer-release producer and the real release engine. Only the host's
// Git executable is replaced (see the host stub below), because the host gate
// accepts only a root-owned Git binary and this environment has none. No
// provider, model, network or install is involved.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { checkoutTargetId, produceWriterRelease } from './host-writer-release-producer.mjs';
import { summarizeReleaseDecision } from './host-writer-release.mjs';
import { canRetryResumeRefusal, createAutoResumeSupervisor } from './host-auto-resume.mjs';

const BOOT = 'b007-7f3a';
const GENERATION = 'ctrl-gen-12';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HEAD_SHA = 'c'.repeat(40);
const PARENT_TASK = 'task-1';
const PRIOR_ID = 'child-100';
const SUCCESSOR_ID = 'child-200';
const LEADER_PID = 4242;
const LEADER_TICKS = 900;
const SCOPE_ID = 'scope-1';
const CGROUP_PATH = '/user.slice/acp-child-100';

// --- the host Git seam ------------------------------------------------------
//
// `host-checkout-reuse.mjs` reaches the host Git through
// `host-isolated-worktree.mjs`, whose executable gate accepts only a
// root-owned Git binary (`/usr/bin/git` or a Nix store path). This
// environment has neither, so the fixture replaces that single seam with a
// deterministic stand-in that keeps the recorded-identity and
// child-root-path invariants the real module enforces. Everything else in
// this file is the real production module.

const HOST_STUB = Symbol.for('acp.checkout-reuse.host-stub');
globalThis[HOST_STUB] = { head: HEAD_SHA, porcelain: '', ignored: '' };

const stubDir = await mkdtemp(path.join(tmpdir(), 'checkout-reuse-stub-'));
const stubFile = path.join(stubDir, 'host-isolated-worktree.stub.mjs');
const loaderFile = path.join(stubDir, 'host-stub-loader.mjs');
await writeFile(stubFile, `import path from 'node:path';
import { lstat } from 'node:fs/promises';

const state = globalThis[Symbol.for('acp.checkout-reuse.host-stub')];

export async function isolatedGit(cwd, args) {
  const key = args.join(' ');
  if (key.startsWith('rev-parse')) return { stdout: state.head + '\\n' };
  if (key.startsWith('status')) return { stdout: state.porcelain ?? '' };
  if (key.startsWith('ls-files')) return { stdout: state.ignored ?? '' };
  return { stdout: '' };
}

export async function verifyRecordedScopedIsolatedWorktree() {
  throw new Error('scoped-isolated verification is not part of this fixture');
}
export async function verifyRecordedIsolatedWorktree(params) {
  const owner = params.creatorChildId ?? params.childId;
  const expected = path.join(params.rootDir, 'worktrees', owner);
  if (path.resolve(params.worktreePath) !== expected) {
    throw new Error('recorded isolated worktree path is not its child-root path');
  }
  const info = await lstat(params.worktreePath, { bigint: true });
  if (params.expectedRootIdentity !== null && params.expectedRootIdentity !== undefined &&
      \`\${info.dev}:\${info.ino}\` !== params.expectedRootIdentity) {
    throw new Error('recorded isolated checkout directory was replaced');
  }
  return { path: params.worktreePath, head: state.head };
}
`);
await writeFile(loaderFile, `export async function resolve(specifier, context, next) {
  if (specifier === './host-isolated-worktree.mjs' &&
      (context.parentURL ?? '').endsWith('/host-checkout-reuse.mjs')) {
    return { url: ${JSON.stringify(pathToFileURL(stubFile).href)}, shortCircuit: true, format: 'module' };
  }
  return next(specifier, context);
}
`);
register(pathToFileURL(loaderFile).href, import.meta.url);

const { computeRetainedWorktreeStateDigest, createCheckoutReuseInspector } =
  await import('./host-checkout-reuse.mjs');

// --- fixtures ---------------------------------------------------------------

function fakeProc({ rows = [], bootId = BOOT, cgroupPids = new Set() } = {}) {
  return {
    async bootId() { return bootId; },
    async list() { return rows; },
    async cgroup() { return CGROUP_PATH; },
    async cgroupProcs() { return cgroupPids; },
  };
}

function hostScope() {
  return {
    scopeId: SCOPE_ID,
    leaderPid: LEADER_PID,
    leaderStartTicks: LEADER_TICKS,
    sessionId: LEADER_PID,
    processGroupId: LEADER_PID,
    cgroupPath: CGROUP_PATH,
    bootId: BOOT,
  };
}

// The stopped-writer evidence a qualified host route observes: the provider
// session is terminated, the execution scope is closed and drained, the
// journal is flushed, the effect inventory is stable and the epoch still owns
// the target.
function hostSources(overrides = {}, observed = { worktreePath: null, retainedStateDigest: HASH_A }) {
  return {
    provider: {
      async observe() {
        return {
          sessionId: 'session-1', jobId: 'job-1', connectionId: 'conn-1',
          terminated: true, durablyUnableToDispatch: false, reconnectable: false,
          evidence: 'authenticated-host', observedBootId: BOOT,
          observedControllerGeneration: GENERATION,
        };
      },
    },
    scope: {
      async observe() {
        return {
          ...hostScope(),
          closed: true,
          drained: true,
          continuityProven: true,
          restartObserved: false,
          jobs: [],
          confinedPids: [],
          leaderExit: { observed: true, pid: LEADER_PID, startTicks: LEADER_TICKS, bootId: BOOT },
        };
      },
    },
    journal: {
      async observe() {
        return { pendingWrites: 0, acceptedThrough: 12, flushedThrough: 12, classified: true,
          partial: false, partialPreserved: false };
      },
    },
    effects: {
      async observe() {
        return { inventoryDigest: HASH_A, inventoryStable: true,
          actions: [{ id: 'action-1', disposition: 'completed-recoverable', consequential: true }] };
      },
    },
    ownership: {
      async observe() {
        return { currentOwnerEpoch: 1, newerContact: false, continuation: false, transfer: false,
          contradictions: [] };
      },
    },
    checkout: {
      async observe() {
        return { targetId: checkoutTargetId(observed.worktreePath),
          retainedStateDigest: observed.retainedStateDigest, sourceHistoryHead: HASH_B };
      },
    },
    ...overrides,
  };
}

async function createFixture(t, {
  status = 'reconciliation-required',
  unsettled = true,
  live = false,
  autoRelease = true,
  sourceOverrides = null,
  proc = null,
  ownerEpoch = 1,
  raceReservation = false,
  accessMode = null,
  writerHostScope = undefined,
  proveSameChildStopped = null,
  hasUnresolvedRecoveryEvidence = undefined,
  storeRead = undefined,
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'checkout-reuse-recovery-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const projectRoot = path.join(root, 'project');
  const worktreePath = path.join(projectRoot, 'worktrees', PRIOR_ID);
  await mkdir(path.join(worktreePath, '.git', 'objects'), { recursive: true });
  await mkdir(path.join(worktreePath, 'src'), { recursive: true });
  await writeFile(path.join(worktreePath, 'src', 'in-progress.txt'), 'retained work\n');
  const rootStat = await stat(worktreePath, { bigint: true });
  const gitStat = await stat(path.join(worktreePath, '.git'), { bigint: true });
  const objectsStat = await stat(path.join(worktreePath, '.git', 'objects'), { bigint: true });
  const worktree = {
    path: worktreePath,
    creatorChildId: PRIOR_ID,
    lifecycleState: 'active',
    cleanupEligible: false,
    sourcePath: worktreePath,
    sourceBranch: 'main',
    baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`,
    ownerEpoch,
    rootIdentity: `${rootStat.dev}:${rootStat.ino}`,
    gitIdentity: `${gitStat.dev}:${gitStat.ino}`,
    objectsIdentity: `${objectsStat.dev}:${objectsStat.ino}`,
    reusedByChildId: null,
  };
  // What the host sources observed for this fixture: the checkout identity and
  // the retained state the release is bound to.
  const observed = { worktreePath, retainedStateDigest: HASH_A };

  const ledgerRoot = path.join(root, 'state');
  const ledger = createChildTransferLedger({ rootDir: ledgerRoot });
  await ledger.bindInitialCheckout({
    parentTaskId: PARENT_TASK, childId: PRIOR_ID, worktreePath,
    sourcePath: worktreePath, sourceBranch: 'main', baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`,
  });
  await ledger.bindCheckoutWriter({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath, childId: PRIOR_ID,
    sessionId: 'session-1', jobId: 'job-1', connectionId: 'conn-1',
    controllerGeneration: GENERATION, bootId: BOOT,
    hostScope: writerHostScope === undefined ? hostScope() : writerHostScope,
    boundAt: '2026-11-05T00:00:00.000Z',
  });

  let releaseAttempts = 0;
  let raceArmed = false;
  // The ledger view the commit boundary reads. A reservation that lands
  // between the release decision and the durable write is a conflict, not a
  // release.
  const ledgerProxy = {
    ...ledger,
    async readCheckoutOwnership(request) {
      const lock = await ledger.readCheckoutOwnership(request);
      if (lock === null || !raceArmed) return lock;
      return { ...lock, state: 'reserved', reservedForChildId: 'child-999' };
    },
    async reconcileCheckoutLock(request) {
      if (raceArmed) throw Object.assign(new Error('Checkout state changed: reserved for a successor'),
        { code: 'CONFLICT' });
      return ledger.reconcileCheckoutLock(request);
    },
  };

  const acquireReleaseAuthority = async ({ child, lock, captureRetainedStateDigest }) => {
    releaseAttempts += 1;
    const retainedStateDigest = await captureRetainedStateDigest();
    observed.retainedStateDigest = retainedStateDigest;
    const produced = await produceWriterRelease({
      childId: child.childId,
      creatorChildId: child.worktree.creatorChildId ?? child.childId,
      target: { targetId: checkoutTargetId(child.worktree.path), ownerEpoch: lock.ownerEpoch },
      retainedStateDigest,
      sourceHistoryHead: HASH_B,
      writerBinding: lock.writerBinding,
      sources: hostSources(sourceOverrides ?? {}, observed),
      proc: proc ?? fakeProc(),
      now: () => new Date().toISOString(),
      producerId: 'acp-child-task-host',
    });
    if (!produced.ok) {
      return {
        ok: false,
        code: 'checkout_reconciliation_evidence_required',
        error: 'host writer release is held',
        releaseReason: produced.reason,
        releaseInspection: produced.inspection ? summarizeReleaseDecision(produced.inspection) : null,
      };
    }
    if (raceReservation) raceArmed = true;
    return { ok: true, authority: produced.authority, inspection: produced.inspection, retainedStateDigest };
  };

  const worktreeStateWrites = [];
  const inspector = createCheckoutReuseInspector({
    store: {
      async setWorktreeState(request) { worktreeStateWrites.push(request); },
      ...(typeof storeRead === 'function' ? { read: storeRead } : {}),
    },
    transferLedger: ledgerProxy,
    collectInventory: async (checkoutPath, baseline) => ({
      ok: true,
      complete: true,
      unstable: false,
      head: HEAD_SHA,
      baseHead: baseline.head,
      changes: [{ path: 'src/in-progress.txt', kind: 'changed',
        index: [{ mode: '100644', oid: 'a'.repeat(40), stage: 0 }] }],
      commits: [],
      unsupported: [],
      outsideScope: [],
      nonempty: true,
      // The digest observes the checkout bytes, so a write after the release
      // moves it and the successor's reservation can refuse the stale state.
      digest: await checkoutDigest(checkoutPath),
    }),
    recordedCloneRoot: () => projectRoot,
    isChildUnsettled: () => unsettled,
    isChildLive: () => live,
    clearReconciliationFlag: async () => {},
    acquireReleaseAuthority,
    autoReleaseWriter: () => autoRelease,
    proveSameChildStopped,
    ...(typeof hasUnresolvedRecoveryEvidence === 'function' ? { hasUnresolvedRecoveryEvidence } : {}),
  });

  const priorChild = {
    childId: PRIOR_ID,
    parentTaskId: PARENT_TASK,
    targetMode: 'isolated-worktree',
    ...(accessMode === null ? {} : { accessMode }),
    status,
    historyHead: { seq: 1, hash: HASH_B },
    messages: [{ actor: 'owner', messageId: 'msg-1' }],
    lastActivity: { messageId: 'msg-1', stage: 'invoked-unconfirmed' },
    worktree,
  };

  return {
    root, ledger, ledgerProxy, inspector, priorChild, worktree, worktreePath, projectRoot,
    releaseAttempts: () => releaseAttempts,
    worktreeStateWrites,
    lock: () => ledger.readCheckoutOwnership({
      parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath,
    }),
  };
}

// --- the recovery -----------------------------------------------------------

test('a stopped writer is reconciled and the SAME retained checkout is reused', async (t) => {
  const fixture = await createFixture(t);
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});

  assert.equal(result.ok, true, result.error);
  // The successor continues in the prior writer's checkout, not a fresh copy.
  assert.equal(result.handoff.worktree.path, fixture.worktreePath);
  assert.equal(result.handoff.sourceChildId, PRIOR_ID);
  assert.equal(result.handoff.creatorChildId, PRIOR_ID);
  assert.equal(result.handoff.worktree.path, fixture.worktree.path);
  // The release is durable, bound to this writer generation and to the state
  // the successor is about to inherit.
  const lock = await fixture.lock();
  assert.equal(lock.state, 'released');
  assert.equal(lock.reconciledByChildId, PRIOR_ID);
  assert.equal(lock.releasedStateDigest, result.handoff.retainedStateDigest);
  assert.match(lock.releaseEvidenceDigest, /^[a-f0-9]{64}$/);
  // The receipt tells the service that the host, not the caller, released the
  // writer.
  assert.equal(result.writerRelease.released, true);
  assert.equal(result.writerRelease.source, 'host-writer-release');
  assert.equal(result.writerRelease.lockState, 'released');
  assert.equal(result.writerRelease.evidenceDigest, lock.releaseEvidenceDigest);
  // The checkout itself was never invalidated or replaced.
  assert.deepEqual(fixture.worktreeStateWrites, []);
  assert.equal(await readRetained(fixture.worktreePath), 'retained work\n');
});

test('a malformed successor write scope is reported as scope_invalid, not a scope change', async (t) => {
  const fixture = await createFixture(t);
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, { writeScope: { prefixes: ['../escape'] } });
  assert.notEqual(result.ok, true);
  assert.equal(result.code, 'scope_invalid',
    'a normalization failure is diagnosable as invalid input, not as a changed scope');
  assert.match(result.error, /write_scope requires/i);
});

test('a clean failed writer with preserved partial output is reconciled and reused', async (t) => {
  // A failed turn whose session closed with confirmed cleanup and whose
  // partial output is preserved releases through the same positive
  // dimensions as a completion. Terminal-job namespace proof for this shape
  // is covered by the producer regression tests alongside this helper.
  const fixture = await createFixture(t, {
    status: 'failed', unsettled: false,
    sourceOverrides: {
      journal: { async observe() {
        return { pendingWrites: 0, acceptedThrough: 12, flushedThrough: 12, classified: true,
          partial: true, partialPreserved: true };
      } },
    },
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.ok, true, result.error);
  assert.equal(result.writerRelease.source, 'host-writer-release');
  assert.equal((await fixture.lock()).state, 'released');
  assert.equal(await readRetained(fixture.worktreePath), 'retained work\n');
});

test('a clean cancelled writer is reconciled and reused', async (t) => {
  const fixture = await createFixture(t, {
      status: 'cancelled', unsettled: false,
      sourceOverrides: {
        journal: { async observe() {
          return { pendingWrites: 0, acceptedThrough: 12, flushedThrough: 12, classified: true,
            partial: true, partialPreserved: true };
        } },
      },
    });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.ok, true, result.error);
  assert.equal((await fixture.lock()).state, 'released');
});

test('incomplete output cleanup stays held and names the recovery', async (t) => {
  const fixture = await createFixture(t, {
    status: 'failed', unsettled: false,
    sourceOverrides: {
      journal: { async observe() {
        return { pendingWrites: 0, acceptedThrough: 12, flushedThrough: 12, classified: false,
          partial: true, partialPreserved: false };
      } },
    },
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'checkout_reconciliation_evidence_required');
  assert.equal(result.releaseInspection.verdict, 'held');
  assert.equal(result.releaseNextAction, 'await-output-drain');
  assert.match(result.releaseRecovery, /output to flush/iu);
  assert.ok(result.releaseFirstHold.startsWith('output-'));
  assert.equal((await fixture.lock()).state, 'active');
});

test('an unproven host job names the hold even when no release inspection exists', async (t) => {
  const fixture = await createFixture(t, { status: 'failed', unsettled: false,
    sourceOverrides: { scope: { async observe() {
      return { ...hostScope(), closed: true, drained: false, continuityProven: true,
        restartObserved: false, jobs: [{ id: 'job-running', state: 'running' }],
        confinedPids: [], leaderExit: { observed: true, pid: LEADER_PID, startTicks: LEADER_TICKS, bootId: BOOT } };
    } } },
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.releaseReason, 'host-job-scope-unproven');
  assert.equal(result.releaseFirstHold, 'host-job-scope-unproven');
  assert.equal(result.releaseNextAction, 'retain-and-inspect');
  assert.match(result.releaseRecovery, /writer, scope, output or effect/iu);
  assert.equal((await fixture.lock()).state, 'active');
});

test('a closed host job with missing effect evidence explains the hold', async (t) => {
  const fixture = await createFixture(t, { status: 'failed', unsettled: false,
    sourceOverrides: { scope: { async observe() {
      return { ...hostScope(), closed: true, drained: true, continuityProven: true,
        restartObserved: false, jobs: [{ id: 'job-closed', state: 'failed', confinement: 'pid-namespace',
          namespaceInitObserved: true, namespaceClosed: true, namespaceInitPid: 5001, namespaceInitStartTicks: 950 }],
        confinedPids: [], leaderExit: { observed: true, pid: LEADER_PID, startTicks: LEADER_TICKS, bootId: BOOT } };
    } } },
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.releaseReason, 'host-job-effect-unproven');
  assert.equal(result.releaseFirstHold, 'host-job-effect-unproven');
  assert.equal(result.releaseNextAction, 'retain-and-inspect');
  assert.match(result.releaseRecovery, /output or effect/iu);
  assert.equal((await fixture.lock()).state, 'active');
});

test('concurrent successor inspections commit one durable release', async (t) => {
  const fixture = await createFixture(t, { status: 'failed', unsettled: false });
  const [first, second] = await Promise.all([
    fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {}),
    fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {}),
  ]);
  // The compare-and-set serializes the race: at most one inspector installs
  // the durable release, the other is fenced or reads the durable release.
  // Either way exactly one ownerEpoch advance is possible and the retained
  // state is identical.
  const winners = [first, second].filter((entry) => entry.ok === true);
  assert.ok(winners.length >= 1 && winners.length <= 2);
  const winnersDigest = new Set(winners.map((entry) => entry.handoff.retainedStateDigest));
  assert.equal(winnersDigest.size, 1);
  assert.ok(fixture.releaseAttempts() >= 1);
  const lock = await fixture.lock();
  assert.equal(lock.state, 'released');
  assert.equal(lock.reconciledByChildId, PRIOR_ID);
  // A follow-up inspection reads the durable release without a new authority.
  const attemptsAfterRace = fixture.releaseAttempts();
  const after = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(after.ok, true, after.error);
  assert.equal(after.writerRelease.source, 'durable-checkout-lock');
  assert.equal(fixture.releaseAttempts(), attemptsAfterRace);
  // Only one successor reservation fits: a second distinct destination is
  // refused while the first stands (covered at ledger level, re-asserted
  // here against the raced release).
  const reserved = await fixture.ledger.reserveCheckoutHandoff({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: fixture.worktreePath,
    sourcePath: fixture.worktreePath, sourceBranch: 'main', baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`, sourceChildId: PRIOR_ID, destinationChildId: SUCCESSOR_ID,
    expectedEpoch: after.handoff.priorEpoch, retainedStateDigest: after.handoff.retainedStateDigest,
  });
  assert.equal(reserved.state, 'reserved');
  await assert.rejects(() => fixture.ledger.reserveCheckoutHandoff({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: fixture.worktreePath,
    sourcePath: fixture.worktreePath, sourceBranch: 'main', baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`, sourceChildId: PRIOR_ID, destinationChildId: 'child-301',
    expectedEpoch: reserved.ownerEpoch, retainedStateDigest: after.handoff.retainedStateDigest,
  }), /reserved|already|conflict/iu);
});

test('a replaced checkout directory identity stays held', async (t) => {
  // Without an automatic release the verification hold is the decision: the
  // inspection cannot hand over a directory that is not the recorded one.
  const fixture = await createFixture(t, { status: 'failed', unsettled: false, autoRelease: false });
  const replaced = { ...fixture.priorChild,
    lastActivity: { messageId: 'msg-1', stage: 'complete' },
    worktree: { ...fixture.priorChild.worktree, rootIdentity: '999999:999999' } };
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(replaced, {});
  assert.equal(result.ok, undefined);
  assert.equal(result.code, 'checkout_verification_failed');
  assert.equal((await fixture.lock()).state, 'active');
  assert.equal(await readRetained(fixture.worktreePath), 'retained work\n');
});

test('the released checkout is consumable by the successor reservation', async (t) => {
  const fixture = await createFixture(t);
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.ok, true, result.error);
  // The durable release, the retained state digest and the writer binding are
  // exactly what the successor's reservation consumes.
  const reserved = await fixture.ledger.reserveCheckoutHandoff({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: fixture.worktreePath,
    sourcePath: fixture.worktreePath, sourceBranch: 'main', baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`, sourceChildId: PRIOR_ID, destinationChildId: SUCCESSOR_ID,
    expectedEpoch: result.handoff.priorEpoch, retainedStateDigest: result.handoff.retainedStateDigest,
  });
  assert.equal(reserved.state, 'reserved');
  assert.equal(reserved.reservedForChildId, SUCCESSOR_ID);
  assert.equal(reserved.ownerEpoch, result.handoff.nextEpoch);
  assert.equal(fixture.ledger.assertCheckoutReservationCurrent({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: fixture.worktreePath,
    sourceChildId: PRIOR_ID, destinationChildId: SUCCESSOR_ID,
    expectedEpoch: result.handoff.nextEpoch, retainedStateDigest: result.handoff.retainedStateDigest,
  }), true);
});

test('an unsettled writer without a release route stays held', async (t) => {
  const fixture = await createFixture(t, { autoRelease: false });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.ok, undefined);
  assert.equal(result.code, 'prior_writer_unreconciled');
  assert.equal(fixture.releaseAttempts(), 0);
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active');
  assert.equal(lock.reconciledByChildId, null);
});

test('a live writer is held and nothing is released', async (t) => {
  const fixture = await createFixture(t, { live: true });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'prior_writer_unreconciled');
  // The live writer is the reason it stays held, and the reason says so.
  assert.match(String(result.releaseReason), /live/iu);
  // A live writer is refused before any release authority is gathered, so no
  // release is even attempted.
  assert.equal(fixture.releaseAttempts(), 0);
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active');
  assert.equal(lock.reconciledByChildId, null);
});

test('an unknown descendant keeps the writer held', async (t) => {
  // A scope member that is not a descendant of the leader left the tree; the
  // host cannot claim the scope is drained.
  const proc = fakeProc({
    rows: [{ pid: 5000, state: 'S', ppid: 1, pgrp: LEADER_PID, session: LEADER_PID, startTicks: 950 }],
    cgroupPids: new Set(),
  });
  const fixture = await createFixture(t, { proc });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'prior_writer_unreconciled');
  assert.equal(result.releaseInspection.verdict, 'held');
  assert.ok(result.releaseInspection.holds.some((hold) => hold.startsWith('escaped-writer-unaccounted')),
    result.releaseInspection.holds.join(', '));
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active');
});

test('an unknown writer job keeps the writer held', async (t) => {
  const sourceOverrides = {
    scope: {
      async observe() {
        return {
          ...hostScope(), closed: true, drained: false, continuityProven: true,
          restartObserved: false, confinedPids: [],
          leaderExit: { observed: true, pid: LEADER_PID, startTicks: LEADER_TICKS, bootId: BOOT },
          jobs: [{ id: 'job-9', state: 'running', confinement: 'pid-namespace',
            namespaceInitObserved: true, namespaceClosed: false,
            namespaceInitPid: 5001, namespaceInitStartTicks: 10 }],
        };
      },
    },
  };
  const fixture = await createFixture(t, { sourceOverrides });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'prior_writer_unreconciled');
  // A job whose state the host cannot prove is not a drained scope.
  assert.match(String(result.releaseReason), /job/iu);
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active');
  assert.equal(lock.reconciledByChildId, null);
});

test('an unreadable descendant keeps the writer held', async (t) => {
  // The cgroup lists a member the process table could not be read for: an
  // observation gap, not an absence.
  const proc = fakeProc({ rows: [], cgroupPids: new Set([LEADER_PID + 1]) });
  const fixture = await createFixture(t, { proc });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'prior_writer_unreconciled');
  assert.ok(result.releaseInspection.holds.some((hold) => hold.startsWith('writer-observation-incomplete')),
    result.releaseInspection.holds.join(', '));
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active');
});

test('stale boot evidence keeps the writer held', async (t) => {
  // The writer was bound under an earlier boot: its identity is stale.
  const proc = fakeProc({ bootId: 'later-boot-1' });
  const fixture = await createFixture(t, { proc });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'prior_writer_unreconciled');
  assert.equal(result.releaseReason, 'writer-binding-boot-changed');
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active');
});

test('a stale writer generation keeps the checkout fenced', async (t) => {
  const fixture = await createFixture(t, { ownerEpoch: 2 });
  // The recorded checkout belongs to an older epoch than the durable lock.
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'checkout_ownership_fenced');
  assert.equal(result.ok, undefined);
  assert.equal(result.handoff, undefined);
  // The stale identity cannot hand the checkout over: the reservation at the
  // stale epoch is refused.
  await assert.rejects(() => fixture.ledger.reserveCheckoutHandoff({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: fixture.worktreePath,
    sourcePath: fixture.worktreePath, sourceBranch: 'main', baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`, sourceChildId: PRIOR_ID, destinationChildId: SUCCESSOR_ID,
    expectedEpoch: 2, retainedStateDigest: HASH_A,
  }), /epoch/iu);
});

test('a checkout that changed after the release is refused at the handoff boundary', async (t) => {
  const fixture = await createFixture(t);
  const first = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(first.ok, true, first.error);
  // The retained state moved after the release was recorded.
  await writeFile(path.join(fixture.worktreePath, 'src', 'late.txt'), 'late write\n');
  const second = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(second.ok, true, second.error);
  assert.notEqual(second.handoff.retainedStateDigest, first.handoff.retainedStateDigest);
  // The successor's reservation refuses the stale release: the checkout is
  // never silently substituted or handed over on stale evidence.
  await assert.rejects(() => fixture.ledger.reserveCheckoutHandoff({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: fixture.worktreePath,
    sourcePath: fixture.worktreePath, sourceBranch: 'main', baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`, sourceChildId: PRIOR_ID, destinationChildId: SUCCESSOR_ID,
    expectedEpoch: second.handoff.priorEpoch, retainedStateDigest: second.handoff.retainedStateDigest,
  }), /retained state changed/iu);
  const lock = await fixture.lock();
  assert.equal(lock.state, 'released');
  assert.equal(lock.releasedStateDigest, first.handoff.retainedStateDigest);
});

test('a replayed inspection does not release the writer twice', async (t) => {
  const fixture = await createFixture(t);
  const first = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(first.ok, true, first.error);
  const second = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(second.ok, true, second.error);
  // The durable release is consumed once; the second inspection reads it.
  assert.equal(fixture.releaseAttempts(), 1);
  assert.equal(second.writerRelease.source, 'durable-checkout-lock');
  assert.equal(second.handoff.retainedStateDigest, first.handoff.retainedStateDigest);
  const lock = await fixture.lock();
  assert.equal(lock.state, 'released');
  assert.equal(lock.reconciledByChildId, PRIOR_ID);
});

test('a successor reservation that lands during the release fences the writer', async (t) => {
  const fixture = await createFixture(t, { raceReservation: true });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'checkout_ownership_fenced');
  assert.equal(result.ok, undefined);
  // The competing reservation survives: a stale release never clears it.
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active');
  assert.equal(lock.reconciledByChildId, null);
});

test('a held writer never asks for manual cleanup and never substitutes a checkout', async (t) => {
  const fixture = await createFixture(t, { live: true });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'prior_writer_unreconciled');
  assert.doesNotMatch(result.error, /manually|by hand|please clean|delete the|remove the worktree/iu);
  assert.equal(result.handoff, undefined);
  assert.equal(result.worktreePath, undefined);
  // The prior checkout is untouched: no fresh copy, no removal.
  assert.equal(await readRetained(fixture.worktreePath), 'retained work\n');
  const entries = await readdirNames(path.join(fixture.projectRoot, 'worktrees'));
  assert.deepEqual(entries, [PRIOR_ID]);
});

// --- helpers ----------------------------------------------------------------

async function readRetained(worktreePath) {
  const { readFile } = await import('node:fs/promises');
  return readFile(path.join(worktreePath, 'src', 'in-progress.txt'), 'utf8');
}

async function readdirNames(directory) {
  const { readdir } = await import('node:fs/promises');
  return (await readdir(directory)).sort();
}

// A content digest over the retained checkout bytes. The fixture observes the
// real files so a write after the release moves the retained state.
async function checkoutDigest(checkoutPath) {
  const { createHash } = await import('node:crypto');
  const { readdir, readFile } = await import('node:fs/promises');
  const hash = createHash('sha256');
  const walk = async (directory, prefix) => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) { await walk(path.join(directory, entry.name), relative); continue; }
      hash.update(relative);
      hash.update(await readFile(path.join(directory, entry.name)));
    }
  };
  await walk(checkoutPath, '');
  return hash.digest('hex');
}

test('same-child recovery proceeds without a durable release when the old transport is stopped', async (t) => {
  // Trusted full host: the successor IS the prior writer. Reconnecting the
  // exact same session needs proof the old transport stopped, not a
  // cross-owner handoff release; the inspection below re-observes state.
  const fixture = await createFixture(t, {
    status: 'failed', unsettled: false, autoRelease: false,
    accessMode: 'trusted-full-host',
    proveSameChildStopped: async ({ child, lock }) => {
      assert.equal(child.childId, PRIOR_ID);
      assert.ok(lock);
      return { ok: true, ownedProcessEmpty: true, cleanupVerified: true };
    },
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, {}, { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.ok, true, result.error);
  // The same retained checkout is reused; the lock is never manufactured
  // into 'released' and the writer identity is untouched.
  assert.equal(result.handoff.worktree.path, fixture.worktreePath);
  assert.equal(result.handoff.sourceChildId, PRIOR_ID);
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active', 'no durable release was manufactured');
  assert.equal(lock.reconciledByChildId, null);
  assert.equal(await readRetained(fixture.worktreePath), 'retained work\n');
  assert.equal(fixture.releaseAttempts(), 0, 'no release engine ran for same-child recovery');
});

test('trusted same-child recovery rechecks a scope-less reservation and retained files', async (t) => {
  let stopped = true;
  const fixture = await createFixture(t, {
    status: 'failed', unsettled: false, autoRelease: false,
    accessMode: 'trusted-full-host', writerHostScope: null,
    proveSameChildStopped: async () => stopped ? { ok: true, cleanupVerified: true } :
      { ok: false, reason: 'trusted writer is still live' },
  });
  const before = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, {}, { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(before.ok, true, before.error);
  assert.equal(before.handoff.sameChildRecovery, true);
  await fixture.ledger.reserveSameChildResume({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: fixture.worktreePath,
    childId: PRIOR_ID, sourcePath: fixture.worktree.sourcePath, sourceBranch: fixture.worktree.sourceBranch,
    baseHead: fixture.worktree.baseHead, branch: fixture.worktree.branch,
    expectedEpoch: before.handoff.priorEpoch, retainedStateDigest: before.handoff.retainedStateDigest,
    writerBindingDigest: before.handoff.sameChildWriterBindingDigest, resumeAttemptId: 'resume-trusted',
    verifyStopped: async () => ({ ok: true, cleanupVerified: true }),
  });
  const request = { resumeAttemptId: 'resume-trusted' };
  const options = { allowSelfReservationForChildId: PRIOR_ID };
  const reserved = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, request, options);
  assert.equal(reserved.ok, true, reserved.error);
  stopped = false;
  const live = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, request, options);
  assert.equal(live.code, 'prior_writer_unreconciled');
  stopped = true;
  await writeFile(path.join(fixture.worktreePath, 'src', 'in-progress.txt'), 'changed after reservation\n');
  const changed = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, request, options);
  assert.equal(changed.code, 'retained_work_invalid');
});

test('same-child recovery stays held while the old transport is live', async (t) => {
  const fixture = await createFixture(t, {
    status: 'failed', unsettled: false, autoRelease: false,
    accessMode: 'trusted-full-host',
    proveSameChildStopped: async () => ({ ok: false, reason: 'writer session is still live' }),
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, {}, { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.ok, undefined);
  assert.equal(result.code, 'prior_writer_unreconciled');
  assert.match(String(result.error), /still live/);
  assert.equal((await fixture.lock()).state, 'active');
});

test('the same-child proof never helps a successor writer', async (t) => {
  const fixture = await createFixture(t, {
    status: 'failed', unsettled: false, autoRelease: false,
    accessMode: 'trusted-full-host',
    proveSameChildStopped: async () => ({ ok: true, ownedProcessEmpty: true, cleanupVerified: true }),
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, {}, { allowSelfReservationForChildId: SUCCESSOR_ID });
  assert.equal(result.ok, undefined);
  assert.equal(result.code, 'prior_writer_unreconciled');
  const lock = await fixture.lock();
  assert.equal(lock.state, 'active');
  assert.equal(lock.reconciledByChildId, null);
});

test('the same-child path defers effect evidence to re-observation for confined writers', async (t) => {
  // Ordinary (confined) child: stopped proof (idle + no live session)
  // is sufficient; fresh inventory below still surfaces any drift.
  const fixture = await createFixture(t, {
    status: 'failed', unsettled: false, autoRelease: false,
    proveSameChildStopped: async () => ({ ok: true, cleanupVerified: true }),
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, {}, { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.ok, true, result.error);
  assert.equal((await fixture.lock()).state, 'active');
  assert.equal(fixture.releaseAttempts(), 0);
});

test('the same-child path delegates to the host stopped proof for any mode', async (t) => {
  // The reuse module never guesses liveness: whatever the host proves
  // (trusted registry-empty, confined idle) decides. Successors still
  // require the durable release (covered above).
  const fixture = await createFixture(t, {
    status: 'failed', unsettled: false, autoRelease: false,
    accessMode: 'trusted-full-host',
    proveSameChildStopped: async () => ({ ok: true, cleanupVerified: true }),
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, {}, { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.ok, true, result.error);
});

// The retained handoff digest must cover an ignored tree of any size. The
// ignored set is enumerated with collapsed directories and each ignored
// directory is covered by a metadata digest, so a checkout with a large
// ignored tree no longer refuses the handoff.
test('a retained checkout with a large ignored tree keeps a handoff digest', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'checkout-reuse-ignored-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = globalThis[HOST_STUB];
  const previousIgnored = host.ignored, previousPorcelain = host.porcelain;
  t.after(() => { host.ignored = previousIgnored; host.porcelain = previousPorcelain; });
  const inventory = { baseHead: HEAD_SHA, digest: HASH_A };
  // A wholly ignored directory with more entries than the old limit allowed.
  const ignored = path.join(root, 'node_modules');
  await mkdir(ignored);
  const names = [];
  for (let index = 0; index < 1500; index++) {
    const name = `package-${index}`;
    names.push(name);
    await writeFile(path.join(ignored, name), 'fixture');
  }
  host.ignored = 'node_modules/\0';
  host.porcelain = '!! node_modules/\0';
  const before = await computeRetainedWorktreeStateDigest(root, inventory);
  assert.match(before, /^[a-f0-9]{64}$/u);
  // A write inside the ignored directory changes the retained digest.
  await writeFile(path.join(ignored, 'package-0'), 'changed');
  const after = await computeRetainedWorktreeStateDigest(root, inventory);
  assert.notEqual(after, before);
  // Individually ignored files are still covered, past the old entry limit.
  host.ignored = `${names.map(name => `ignored/${name}`).join('\0')}\0`;
  host.porcelain = names.map(name => `!! ignored/${name}`).join('\0') + '\0';
  await mkdir(path.join(root, 'ignored'));
  for (const name of names) await writeFile(path.join(root, 'ignored', name), 'fixture');
  const many = await computeRetainedWorktreeStateDigest(root, inventory);
  assert.match(many, /^[a-f0-9]{64}$/u);
});

test('terminal OUTPUT_INVALID returns retain-and-inspect with no retry while verified pending writes emit await-output-drain', async (t) => {
  const invalidFixture = await createFixture(t, {
    status: 'reconciliation-required',
    unsettled: true,
    hasUnresolvedRecoveryEvidence: (child) => child?.durableOutput?.invalidated === true ||
      child?.lastFailure?.diagnostic?.reason === 'OUTPUT_INVALID',
  });
  const invalidPrior = {
    ...invalidFixture.priorChild,
    durableOutput: { promptMessageId: 'p1', jobId: 'job-1', partial: true, invalidated: true, pendingCharacter: true },
    lastFailure: {
      promptMessageId: 'p1',
      jobId: 'job-1',
      diagnostic: {
        outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'OUTPUT_INVALID',
        sessionClosed: false, cleanupComplete: false, detail: '',
      },
    },
  };
  const invalidHold = await invalidFixture.inspector.reconcileAndInspectPriorIsolatedWorktree(invalidPrior, {});
  assert.equal(invalidHold.code, 'prior_writer_unreconciled');
  assert.equal(invalidHold.releaseNextAction, 'retain-and-inspect');
  assert.match(invalidHold.releaseRecovery, /verify the named writer, scope, output or effect/iu);
  assert.equal((await invalidFixture.lock()).state, 'active');
  assert.equal(canRetryResumeRefusal({
    status: 'failed',
    delivery: 'not-dispatched',
    hasRecoveryHold: false,
    code: invalidHold.code,
    releaseNextAction: invalidHold.releaseNextAction,
  }), false);

  const scheduled = [];
  let attempts = 0;
  const supervisor = createAutoResumeSupervisor({
    clock: {
      now: () => 1000,
      random: () => 0,
      schedule: (fn, ms) => { const entry = { fn, ms }; scheduled.push(entry); return entry; },
      cancel: (entry) => { const idx = scheduled.indexOf(entry); if (idx >= 0) scheduled.splice(idx, 1); },
    },
  });
  const started = supervisor.start({
    childId: SUCCESSOR_ID,
    immediate: true,
    attempt: async () => {
      attempts += 1;
      const retryable = canRetryResumeRefusal({
        status: 'failed',
        delivery: 'not-dispatched',
        hasRecoveryHold: false,
        code: invalidHold.code,
        releaseNextAction: invalidHold.releaseNextAction,
      });
      return { outcome: retryable ? 'retry' : 'held', reason: invalidHold.code };
    },
  });
  assert.equal(started, true);
  assert.equal(scheduled.length, 1);
  await scheduled.shift().fn();
  assert.equal(attempts, 1);
  assert.equal(scheduled.length, 0, 'terminal OUTPUT_INVALID must schedule zero retries');
  assert.equal(supervisor.status(SUCCESSOR_ID)?.status, 'held');

  const pendingFixture = await createFixture(t, {
    status: 'failed',
    unsettled: false,
    sourceOverrides: {
      journal: {
        async observe() {
          return {
            pendingWrites: 2, acceptedThrough: 12, flushedThrough: 10,
            classified: false, partial: true, partialPreserved: false,
          };
        },
      },
    },
  });
  const pendingHold = await pendingFixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    pendingFixture.priorChild, {},
  );
  assert.equal(pendingHold.code, 'checkout_reconciliation_evidence_required');
  assert.equal(pendingHold.releaseFirstHold, 'output-pending:2');
  assert.equal(pendingHold.releaseNextAction, 'await-output-drain');
  assert.match(pendingHold.releaseRecovery, /output to flush/iu);
  assert.equal(canRetryResumeRefusal({
    status: 'failed',
    delivery: 'not-dispatched',
    hasRecoveryHold: false,
    code: 'prior_writer_unreconciled',
    releaseNextAction: pendingHold.releaseNextAction,
  }), true, 'verified pending writes allow bounded local drain rechecks');
});

test('mismatched childId on post-inspection re-read does not inspect another child failure', async (t) => {
  const fixture = await createFixture(t, {
    status: 'failed',
    unsettled: false,
    hasUnresolvedRecoveryEvidence: () => false,
    storeRead: async () => ({
      child: {
        childId: 'different-child-id',
        lastFailure: { diagnostic: { reason: 'OUTPUT_INVALID', outputInvalidated: true } },
      },
    }),
  });
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(fixture.priorChild, {});
  assert.equal(result.code, 'prior_writer_unreconciled');
  assert.equal(result.releaseNextAction, undefined);
  assert.equal(result.releaseRecovery, undefined);
});

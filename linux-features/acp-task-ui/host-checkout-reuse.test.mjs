// Reconciled reproduction for "Continue exact ACP resume regression patch".
//
// Exact retained association (checkout matched by retained record, no store
// raw IDs in report): retained checkout has tracked modifications entirely
// inside the task area, zero untracked, with 33 files outside the last
// single-file test-fix prompt scope. Owner-panel resume after restart
// refused with outside-scope via the handoff gate.
//
// Trace:
//  - original checkout binding captured broad owned changes (multi-file
//    regression patch across the task area) and bound them in the checkout
//    ownership lock at creation;
//  - last targeted prompt narrowed scope to a single test file;
//  - owner-panel resume derivation in host-child-task-service validates
//    requested scope against the verified effective scope and then calls
//    reconcileAndInspectPriorIsolatedWorktree, whose inventory is evaluated
//    with the successor (narrow) prefixes; with no prior digest available
//    for the initial check, the 33 broad retained files are outside the
//    narrow successor prefixes and the gate correctly reports
//    outside-scope rather than widening a corrective follow-up.
//
// This test drives the real helper with a stubbed inventory that mirrors
// host-output-inventory outside behaviour. It does not mutate retained
// state and does not widen successor authority. Public errors stay
// concise: no raw paths, digests, or scope JSON.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';

const HEAD_SHA = 'c'.repeat(40);
const PARENT_TASK = 'task-reconciled-resume';
const PRIOR_ID = 'child-reconciled';

const HOST_STUB = Symbol.for('acp.checkout-reuse.test.host-stub');
globalThis[HOST_STUB] = { head: HEAD_SHA, scopedVerifications: [] };

const stubDir = await mkdtemp(path.join(tmpdir(), 'checkout-reuse-recon-stub-'));
const stubFile = path.join(stubDir, 'host-isolated-worktree.stub.mjs');
const loaderFile = path.join(stubDir, 'host-stub-loader.mjs');
await writeFile(stubFile, `import { lstat } from 'node:fs/promises';
import path from 'node:path';
const state = globalThis[Symbol.for('acp.checkout-reuse.test.host-stub')];
export async function isolatedGit(cwd, args) {
  const key = args.join(' ');
  if (key.startsWith('rev-parse')) return { stdout: state.head + '\\n' };
  if (key.startsWith('status')) return { stdout: '' };
  if (key.startsWith('ls-files')) return { stdout: '' };
  return { stdout: '' };
}
export async function verifyRecordedIsolatedWorktree(params) {
  const owner = params.creatorChildId ?? params.childId;
  const expected = path.join(params.rootDir, 'worktrees', owner);
  if (path.resolve(params.worktreePath) !== expected) throw new Error('path mismatch');
  const info = await lstat(params.worktreePath, { bigint: true });
  if (params.expectedRootIdentity != null && params.expectedRootIdentity !== undefined &&
      \`\${info.dev}:\${info.ino}\` !== params.expectedRootIdentity) throw new Error('identity mismatch');
  return { path: params.worktreePath, head: state.head };
}
export async function verifyRecordedScopedIsolatedWorktree(params) {
  state.scopedVerifications.push(params);
  return verifyRecordedIsolatedWorktree(params);
}`);
await writeFile(loaderFile, `export async function resolve(specifier, context, next) {
  if (specifier === './host-isolated-worktree.mjs' &&
      (context.parentURL ?? '').endsWith('/host-checkout-reuse.mjs')) {
    return { url: ${JSON.stringify(pathToFileURL(stubFile).href)}, shortCircuit: true, format: 'module' };
  }
  return next(specifier, context);
}`);
register(pathToFileURL(loaderFile).href, import.meta.url);
const { createCheckoutReuseInspector } = await import('./host-checkout-reuse.mjs');

async function makeFixture(t, { narrowSingleFile = 'linux-features/acp-task-ui/host-codex-adapter.test.mjs', outsideCount = 33 } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'recon-outside-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const projectRoot = path.join(root, 'project');
  const worktreePath = path.join(projectRoot, 'worktrees', PRIOR_ID);
  await mkdir(path.join(worktreePath, '.git', 'objects'), { recursive: true });
  await mkdir(path.join(worktreePath, 'linux-features/acp-task-ui'), { recursive: true });
  await writeFile(path.join(worktreePath, 'linux-features/acp-task-ui/a.txt'), 'a\n');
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
    ownerEpoch: 1,
    rootIdentity: `${rootStat.dev}:${rootStat.ino}`,
    gitIdentity: `${gitStat.dev}:${gitStat.ino}`,
    objectsIdentity: `${objectsStat.dev}:${objectsStat.ino}`,
    reusedByChildId: null,
  };
  const ledger = createChildTransferLedger({ rootDir: path.join(root, 'state') });
  await ledger.bindInitialCheckout({
    parentTaskId: PARENT_TASK, childId: PRIOR_ID, worktreePath,
    sourcePath: worktreePath, sourceBranch: 'main', baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`,
  });
  await ledger.bindCheckoutWriter({
    parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath, childId: PRIOR_ID,
    sessionId: 'sess-1', jobId: 'job-1', connectionId: 'conn-1',
    controllerGeneration: 'ctrl-gen-1', bootId: null, hostScope: null,
    boundAt: new Date().toISOString(),
  });

  const outsideScope = Array.from({ length: outsideCount }, (_, i) => `f-${i}.txt`);
  const collectInventory = async (checkoutPath, baseline, opts) => {
    const prefixes = opts.scopePrefixes;
    const isSingle = prefixes && prefixes.length === 1 && prefixes[0] === narrowSingleFile;
    if (isSingle) {
      return {
        ok: true, complete: false, unstable: false,
        head: HEAD_SHA, baseHead: baseline.head,
        changes: outsideScope.map(p => ({ path: p, kind: 'changed', index: [{ stage: 0 }] })),
        commits: [], unsupported: [], outsideScope, outsideEffectCeiling: [],
        nonempty: true, digest: null,
      };
    }
    return {
      ok: true, complete: true, unstable: false,
      head: HEAD_SHA, baseHead: baseline.head,
      changes: [], commits: [], unsupported: [], outsideScope: [], outsideEffectCeiling: [],
      nonempty: false, digest: 'd'.repeat(64),
    };
  };

  const inspector = createCheckoutReuseInspector({
    store: { async setWorktreeState() {} },
    transferLedger: ledger,
    collectInventory,
    recordedCloneRoot: () => projectRoot,
    isChildUnsettled: () => false,
    isChildLive: () => false,
    clearReconciliationFlag: async () => {},
    autoReleaseWriter: false,
    proveSameChildStopped: async () => ({ ok: true }),
  });

  const priorChild = {
    childId: PRIOR_ID,
    parentTaskId: PARENT_TASK,
    targetMode: 'isolated-worktree',
    status: 'failed',
    historyHead: { seq: 1, hash: 'b'.repeat(64) },
    messages: [{ actor: 'owner', messageId: 'msg-1' }],
    lastActivity: { messageId: 'msg-1', stage: 'complete' },
    worktree,
    releaseContracts: {},
  };

  return { inspector, priorChild, narrowSingleFile, outsideScope };
}

test('original broad retained work vs last single-file prompt scope is outside-scope with concise error', async (t) => {
  const fixture = await makeFixture(t);
  const narrow = { prefixes: [fixture.narrowSingleFile] };
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, { writeScope: narrow }, { allowSelfReservationForChildId: PRIOR_ID });

  assert.equal(result.code, 'retained_work_outside_scope');
  assert.equal(result.error, 'retained checkout work could not be verified cleanly (outside-scope)');
  // No raw paths, digests, or scope JSON in the public error.
  assert.doesNotMatch(result.error, /\/|\.js|\.mjs|digest|scope=/);
  assert.equal(result.handoff, undefined);
  // Ownership ceiling remains enforced: no handoff is created.
});

test('owner manual no-prompt reopen opens dirty/outside checkout as-is', async (t) => {
  const fixture = await makeFixture(t);
  const narrow = { prefixes: [fixture.narrowSingleFile] };
  const manualReq = {
    actor: 'user',
    resumeWithoutPrompt: true,
    resumeChildId: PRIOR_ID,
    writeScope: narrow,
  };
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, manualReq, { allowSelfReservationForChildId: PRIOR_ID });
  // Even though inventory would report outside, manual no-prompt must succeed.
  assert.equal(result.ok, true, result.error);
  assert.ok(result.handoff);
  assert.equal(result.handoff.sourceChildId, PRIOR_ID);
  assert.equal(result.handoff.worktree.path, fixture.priorChild.worktree.path);
  // No redirect to a different checkout; exact retained path is preserved.
  assert.equal(result.handoff.worktree.path, fixture.priorChild.worktree.path);
  // No write authority granted: handoff retains prior scope digest, not expanded.
  // Subsequent prompts still enforce writeScope checks (verified by next tests).
});

test('a scoped record reopens only through the scoped verifier with its recorded scope proof', async (t) => {
  const { scopedVerifications } = globalThis[HOST_STUB];
  const request = { actor: 'user', resumeWithoutPrompt: true, resumeChildId: PRIOR_ID };
  const options = { allowSelfReservationForChildId: PRIOR_ID };
  const plain = await makeFixture(t);
  scopedVerifications.length = 0;
  const opened = await plain.inspector.reconcileAndInspectPriorIsolatedWorktree(plain.priorChild, request, options);
  assert.equal(opened.ok, true, opened.error);
  assert.equal(scopedVerifications.length, 0, 'a full clone never uses the scoped verifier');

  const scoped = await makeFixture(t);
  const projectFolder = { relativePath: 'sub' };
  Object.assign(scoped.priorChild.worktree, { scopeKind: 'scoped-isolated', projectFolder,
    scopedHead: 'e'.repeat(40), subtreeOid: 'f'.repeat(40) });
  const reopened = await scoped.inspector.reconcileAndInspectPriorIsolatedWorktree(scoped.priorChild, request, options);
  assert.equal(reopened.ok, true, reopened.error);
  assert.ok(scopedVerifications.length > 0);
  for (const params of scopedVerifications) {
    assert.deepEqual(params.projectFolder, projectFolder);
    assert.equal(params.expectedScopedHead, 'e'.repeat(40));
    assert.equal(params.expectedSubtreeOid, 'f'.repeat(40));
  }

  // The scoped proof still fails closed when the checkout was replaced.
  scoped.priorChild.worktree.rootIdentity = '0:0';
  const replaced = await scoped.inspector.reconcileAndInspectPriorIsolatedWorktree(scoped.priorChild, request, options);
  assert.notEqual(replaced.ok, true);
  assert.equal(replaced.handoff, undefined);
});

test('manual same-child as-is never invokes content inventory', async (t) => {
  const fixture = await makeFixture(t);
  // Replace inspector's collectInventory with a thrower to prove no content
  // inventory/hash/snapshot is called for manual same-child as-is. The
  // prior durable binding and writer fencing are preserved, but content is
  // never hashed; no fresh digest is claimed.
  const { createChildTransferLedger } = await import('./host-child-transfer-ledger.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'manual-noinv-'));
  const proj = path.join(root, 'proj');
  const wt = path.join(proj, 'worktrees', PRIOR_ID);
  await mkdir(path.join(wt, '.git', 'objects'), { recursive: true });
  const rs = await stat(wt, { bigint: true }); const gs = await stat(path.join(wt, '.git'), { bigint: true }); const os = await stat(path.join(wt, '.git', 'objects'), { bigint: true });
  const w = { path: wt, creatorChildId: PRIOR_ID, lifecycleState: 'active', cleanupEligible: false,
    sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}`, ownerEpoch: 1,
    rootIdentity: `${rs.dev}:${rs.ino}`, gitIdentity: `${gs.dev}:${gs.ino}`, objectsIdentity: `${os.dev}:${os.ino}`, reusedByChildId: null };
  const led = createChildTransferLedger({ rootDir: path.join(root, 'state') });
  await led.bindInitialCheckout({ parentTaskId: PARENT_TASK, childId: PRIOR_ID, worktreePath: wt, sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}` });
  await led.bindCheckoutWriter({ parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: wt, childId: PRIOR_ID, sessionId: 's', jobId: 'j', connectionId: 'c', controllerGeneration: 'gen', bootId: null, hostScope: null, boundAt: new Date().toISOString() });
  let calls = 0;
  const throwingInventory = async () => { calls++; throw new Error('must not inventory for manual as-is'); };
  const { createCheckoutReuseInspector: makeInspector } = await import('./host-checkout-reuse.mjs');
  const inspector = makeInspector({
    store: { async setWorktreeState() {} }, transferLedger: led,
    collectInventory: throwingInventory,
    recordedCloneRoot: () => proj, isChildUnsettled: () => false, isChildLive: () => false,
    clearReconciliationFlag: async () => {}, autoReleaseWriter: false, proveSameChildStopped: async () => ({ ok: true }),
  });
  const prior = { childId: PRIOR_ID, parentTaskId: PARENT_TASK, targetMode: 'isolated-worktree', status: 'failed',
    messages: [{ actor: 'owner', messageId: 'm' }], lastActivity: { messageId: 'm', stage: 'complete' }, worktree: w, releaseContracts: {} };
  const result = await inspector.reconcileAndInspectPriorIsolatedWorktree(
    prior, { actor: 'user', resumeWithoutPrompt: true, resumeChildId: PRIOR_ID },
    { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls, 0, 'collectInventory must not be invoked for manual same-child as-is');
  assert.ok(result.handoff);
  // No fresh digest claimed: manual as-is carries prior durable binding
  // metadata but never a fresh content hash; inventorySummary is null (none ran).
  assert.equal(result.handoff.manualAsIs, true);
  assert.equal(result.handoff.retainedStateDigestFresh, false);
  assert.equal(result.handoff.retainedStateDigest, null);
  assert.equal(result.handoff.inventorySummary, null);
});

test('automatic resume guard excludes manual as-is bypass', async (t) => {
  const fixture = await makeFixture(t);
  const narrow = { prefixes: [fixture.narrowSingleFile] };
  const autoReq = {
    actor: 'user',
    resumeWithoutPrompt: true,
    resumeChildId: PRIOR_ID,
    writeScope: narrow,
    automaticResumeGuard: { reason: 'auto' },
  };
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, autoReq, { allowSelfReservationForChildId: PRIOR_ID });
  // Automatic must still be guarded: outside-scope blocks.
  assert.equal(result.code, 'retained_work_outside_scope');
});

test('owner manual no-prompt still refuses missing workspace', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'recon-missing-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const projectRoot = path.join(root, 'project');
  const missingPath = path.join(projectRoot, 'worktrees', PRIOR_ID, 'missing');
  await mkdir(projectRoot, { recursive: true });
  const ledger = createChildTransferLedger({ rootDir: path.join(root, 'state') });
  await ledger.bindInitialCheckout({
    parentTaskId: PARENT_TASK, childId: PRIOR_ID, worktreePath: missingPath,
    sourcePath: missingPath, sourceBranch: 'main', baseHead: HEAD_SHA,
    branch: `acp/child/${PRIOR_ID}`,
  });
  const worktree = {
    path: missingPath, creatorChildId: PRIOR_ID, lifecycleState: 'active', cleanupEligible: false,
    sourcePath: missingPath, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}`,
    ownerEpoch: 1, rootIdentity: '1:1', gitIdentity: '1:1', objectsIdentity: '1:1', reusedByChildId: null,
  };
  const inspector = createCheckoutReuseInspector({
    store: { async setWorktreeState() {} },
    transferLedger: ledger,
    collectInventory: async (_p, b) => ({ ok: true, complete: true, unstable: false, head: HEAD_SHA, baseHead: b.head, changes: [], commits: [], unsupported: [], outsideScope: [], outsideEffectCeiling: [], nonempty: false, digest: 'd'.repeat(64) }),
    recordedCloneRoot: () => projectRoot,
    isChildUnsettled: () => false, isChildLive: () => false,
    clearReconciliationFlag: async () => {}, autoReleaseWriter: false,
    proveSameChildStopped: async () => ({ ok: true }),
  });
  const priorChild = { childId: PRIOR_ID, parentTaskId: PARENT_TASK, targetMode: 'isolated-worktree', status: 'failed',
    messages: [{ actor: 'owner', messageId: 'm' }], lastActivity: { messageId: 'm', stage: 'complete' }, worktree, releaseContracts: {} };
  const result = await inspector.reconcileAndInspectPriorIsolatedWorktree(
    priorChild, { actor: 'user', resumeWithoutPrompt: true, resumeChildId: PRIOR_ID },
    { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.code, 'checkout_verification_failed');
});

test('owner manual no-prompt still refuses mismatched workspace identity', async (t) => {
  const fixture = await makeFixture(t);
  // Mutate identity so verification fails.
  fixture.priorChild.worktree.rootIdentity = '999:999';
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, { actor: 'user', resumeWithoutPrompt: true, resumeChildId: PRIOR_ID },
    { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.code, 'checkout_verification_failed');
});

test('scope checks still apply to actual writes: narrow mismatch remains scope_changed when not manual', async (t) => {
  const fixture = await makeFixture(t);
  // Non-manual request with mismatched prior dispatch scope should still be blocked.
  // prior is single-file digest unknown (null) but we test the reuse-level scope_changed
  // by providing a prior with a known digest and a different requested digest.
  // Construct a prior with a known scope digest.
  const { createCheckoutReuseInspector: makeInspector } = await import('./host-checkout-reuse.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'scope-'));
  const proj = path.join(root, 'proj');
  const wt = path.join(proj, 'worktrees', PRIOR_ID);
  await mkdir(path.join(wt, '.git', 'objects'), { recursive: true });
  const rs = await stat(wt, { bigint: true }); const gs = await stat(path.join(wt, '.git'), { bigint: true }); const os = await stat(path.join(wt, '.git', 'objects'), { bigint: true });
  const w = { path: wt, creatorChildId: PRIOR_ID, lifecycleState: 'active', cleanupEligible: false,
    sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}`, ownerEpoch: 1,
    rootIdentity: `${rs.dev}:${rs.ino}`, gitIdentity: `${gs.dev}:${gs.ino}`, objectsIdentity: `${os.dev}:${os.ino}`, reusedByChildId: null };
  const led = createChildTransferLedger({ rootDir: path.join(root, 'state') });
  await led.bindInitialCheckout({ parentTaskId: PARENT_TASK, childId: PRIOR_ID, worktreePath: wt, sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}` });
  const { normalizeWriteScope, sha256 } = await import('./host-release-contracts.mjs');
  const priorDigest = sha256(JSON.stringify({ prefixes: ['a'], ignoredPrefixes: [] }));
  const inspector2 = makeInspector({
    store: { async setWorktreeState() {} }, transferLedger: led,
    collectInventory: async (_p, b) => ({ ok: true, complete: true, unstable: false, head: HEAD_SHA, baseHead: b.head, changes: [], commits: [], unsupported: [], outsideScope: [], outsideEffectCeiling: [], nonempty: false, digest: 'd'.repeat(64) }),
    recordedCloneRoot: () => proj, isChildUnsettled: () => false, isChildLive: () => false,
    clearReconciliationFlag: async () => {}, autoReleaseWriter: false, proveSameChildStopped: async () => ({ ok: true }),
  });
  const prior = { childId: PRIOR_ID, parentTaskId: PARENT_TASK, targetMode: 'isolated-worktree', status: 'failed',
    messages: [{ actor: 'owner', messageId: 'm' }], lastActivity: { messageId: 'm', stage: 'complete' },
    worktree: w, releaseContracts: { 'target-binding': { scopeDigest: priorDigest } } };
  // Request with different scope should be scope_changed, even though inventory would otherwise pass.
  const result = await inspector2.reconcileAndInspectPriorIsolatedWorktree(
    prior, { actor: 'user', resumeWithoutPrompt: false, writeScope: { prefixes: ['b'] }, resumeChildId: PRIOR_ID },
    { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.code, 'scope_changed');
});

test('unsupported content stays distinct from outside-scope', async (t) => {
  const root2 = await mkdtemp(path.join(tmpdir(), 'u2-'));
  const proj = path.join(root2, 'project');
  const wt = path.join(proj, 'worktrees', PRIOR_ID);
  await mkdir(path.join(wt, '.git', 'objects'), { recursive: true });
  const rs = await stat(wt, { bigint: true });
  const gs = await stat(path.join(wt, '.git'), { bigint: true });
  const os = await stat(path.join(wt, '.git', 'objects'), { bigint: true });
  const w = { path: wt, creatorChildId: PRIOR_ID, lifecycleState: 'active', cleanupEligible: false,
    sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}`, ownerEpoch: 1,
    rootIdentity: `${rs.dev}:${rs.ino}`, gitIdentity: `${gs.dev}:${gs.ino}`, objectsIdentity: `${os.dev}:${os.ino}`, reusedByChildId: null };
  const led = createChildTransferLedger({ rootDir: path.join(root2, 'state') });
  await led.bindInitialCheckout({ parentTaskId: PARENT_TASK, childId: PRIOR_ID, worktreePath: wt,
    sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}` });
  const insp = createCheckoutReuseInspector({
    store: { async setWorktreeState() {} },
    transferLedger: led,
    collectInventory: async (_p, b) => ({
      ok: false, complete: false, unstable: false,
      head: HEAD_SHA, baseHead: b.head, changes: [], commits: [],
      unsupported: [{ path: 'x' }], outsideScope: [], outsideEffectCeiling: [],
      nonempty: false, digest: null,
    }),
    recordedCloneRoot: () => proj,
    isChildUnsettled: () => false, isChildLive: () => false,
    clearReconciliationFlag: async () => {}, autoReleaseWriter: false,
    proveSameChildStopped: async () => ({ ok: true }),
  });
  const result = await insp.reconcileAndInspectPriorIsolatedWorktree(
    { childId: PRIOR_ID, parentTaskId: PARENT_TASK, targetMode: 'isolated-worktree', status: 'failed',
      messages: [{ actor: 'owner', messageId: 'm' }], lastActivity: { messageId: 'm', stage: 'complete' }, worktree: w, releaseContracts: {} },
    {}, { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.code, 'retained_work_invalid');
  assert.equal(result.error, 'retained checkout work could not be verified cleanly (unsupported-content)');
});

test('own manual reservation with null digest is recognised without SHA-256', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'manual-own-'));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const proj = path.join(root, 'proj');
  const wt = path.join(proj, 'worktrees', PRIOR_ID);
  await mkdir(path.join(wt, '.git', 'objects'), { recursive: true });
  const rs = await stat(wt, { bigint: true }); const gs = await stat(path.join(wt, '.git'), { bigint: true }); const os = await stat(path.join(wt, '.git', 'objects'), { bigint: true });
  const w = { path: wt, creatorChildId: PRIOR_ID, lifecycleState: 'active', cleanupEligible: false,
    sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}`, ownerEpoch: 1,
    rootIdentity: `${rs.dev}:${rs.ino}`, gitIdentity: `${gs.dev}:${gs.ino}`, objectsIdentity: `${os.dev}:${os.ino}`, reusedByChildId: null };
  const led = createChildTransferLedger({ rootDir: path.join(root, 'state') });
  await led.bindInitialCheckout({ parentTaskId: PARENT_TASK, childId: PRIOR_ID, worktreePath: wt, sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}` });
  const writerScope = { scopeId: 'scope-1', leaderPid: 4242, leaderStartTicks: 900, sessionId: 4242, processGroupId: 4242, cgroupPath: '/user.slice/acp-child', bootId: 'b007-f1c7-0001' };
  const bound = await led.bindCheckoutWriter({ parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: wt, childId: PRIOR_ID, sessionId: 's', jobId: 'j', connectionId: 'c', controllerGeneration: 'gen', bootId: 'b007-f1c7-0001', hostScope: writerScope, boundAt: new Date().toISOString() });
  const { writerBindingFingerprint } = await import('./host-writer-release-producer.mjs');
  await led.reserveSameChildResume({ parentTaskId: PARENT_TASK, creatorChildId: PRIOR_ID, worktreePath: wt, childId: PRIOR_ID,
    sourcePath: wt, sourceBranch: 'main', baseHead: HEAD_SHA, branch: `acp/child/${PRIOR_ID}`, expectedEpoch: 1,
    retainedStateDigest: null, writerBindingDigest: writerBindingFingerprint(bound.writerBinding),
    resumeAttemptId: 'manual-own-1', intentId: null, verifyStopped: async () => ({ ok: true }), manualAsIs: true });
  const { createCheckoutReuseInspector: makeInspector } = await import('./host-checkout-reuse.mjs');
  const inspector = makeInspector({
    store: { async setWorktreeState() {} }, transferLedger: led,
    collectInventory: async () => { throw new Error('must not inventory for manual own reservation'); },
    recordedCloneRoot: () => proj, isChildUnsettled: () => false, isChildLive: () => false,
    clearReconciliationFlag: async () => {}, autoReleaseWriter: false, proveSameChildStopped: async () => ({ ok: true }),
  });
  const prior = { childId: PRIOR_ID, parentTaskId: PARENT_TASK, targetMode: 'isolated-worktree', status: 'failed',
    messages: [{ actor: 'owner', messageId: 'm' }], lastActivity: { messageId: 'm', stage: 'complete' }, worktree: w, releaseContracts: {} };
  const result = await inspector.reconcileAndInspectPriorIsolatedWorktree(
    prior, { actor: 'user', resumeWithoutPrompt: true, resumeChildId: PRIOR_ID, resumeAttemptId: 'manual-own-1' },
    { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.handoff.manualAsIs, true);
  assert.equal(result.handoff.retainedStateDigest, null);
  assert.equal(result.handoff.retainedStateDigestFresh, false);
});

test('cross-owner manual does not bypass: prior differs from checkout owner', async (t) => {
  const fixture = await makeFixture(t);
  // Same child ID must also be the current checkout owner. A request that names
  // a different child than the prior's same-child identity is cross-owner even
  // with user actor and empty message, so content policy still applies.
  const otherId = 'child-other-owner';
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, { actor: 'user', resumeWithoutPrompt: true, resumeChildId: otherId, writeScope: { prefixes: [fixture.narrowSingleFile] } },
    { allowSelfReservationForChildId: PRIOR_ID });
  // otherId != priorId, so isManualSameChildAsIsReopen is false and outside-scope blocks.
  assert.equal(result.code, 'retained_work_outside_scope');
});

test('automatic retry with user actor and empty message does not bypass', async (t) => {
  const fixture = await makeFixture(t);
  const narrow = { prefixes: [fixture.narrowSingleFile] };
  // Automatic retry mimics user actor + empty message but has guard: must enforce.
  const autoReq = {
    actor: 'user',
    resumeWithoutPrompt: true,
    resumeChildId: PRIOR_ID,
    writeScope: narrow,
    automaticResumeGuard: { reason: 'auto' },
  };
  const result = await fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, autoReq, { allowSelfReservationForChildId: PRIOR_ID });
  assert.equal(result.code, 'retained_work_outside_scope');
});

// A retained trusted-host writer is bound to scope A by its last settled turn.
// A Codex follow-up with scope B was dispatched and failed (REMOTE_ERROR), so
// it never settled and never rebound the checkout; its effective scope cannot
// be proven. The service admits the exact-session prompt-free resume as-is and
// names the child; checkout reuse must honour that decision without letting a
// supplied scope rebind the checkout.
async function boundToScopeA(t) {
  const fixture = await makeFixture(t);
  const { sha256 } = await import('./host-release-contracts.mjs');
  const scopeA = { prefixes: ['docs'], ignoredPrefixes: [] };
  const scopeB = { prefixes: ['linux-features/acp-task-ui'], ignoredPrefixes: [] };
  fixture.priorChild.releaseContracts = { 'target-binding': { scopeDigest: sha256(JSON.stringify(scopeA)) } };
  const codexResume = (extra = {}) => fixture.inspector.reconcileAndInspectPriorIsolatedWorktree(
    fixture.priorChild, { actor: 'codex', resumeWithoutPrompt: true, resumeChildId: PRIOR_ID, writeScope: null, ...extra },
    { allowSelfReservationForChildId: PRIOR_ID });
  return { ...fixture, scopeA, scopeB, codexResume };
}

test('host-admitted Codex exact-session resume reopens a retained checkout as-is without a scope', async (t) => {
  const f = await boundToScopeA(t);
  const result = await f.codexResume({ asIsReopenChildId: PRIOR_ID });
  assert.equal(result.ok, true, result.code);
  assert.equal(result.handoff.worktree.path, f.priorChild.worktree.path);
  assert.equal(result.handoff.manualAsIs, true, 'as-is reopen grants no new write authority');
});

test('a Codex resume the host did not admit as-is still needs the bound scope, with a recovery path', async (t) => {
  const f = await boundToScopeA(t);
  for (const asIsReopenChildId of [undefined, null, 'another-child']) {
    const result = await f.codexResume(asIsReopenChildId === undefined ? {} : { asIsReopenChildId });
    assert.equal(result.code, 'scope_changed');
    assert.match(result.error, /without write_scope to reopen it as-is.*intent_id and the new write_scope/);
  }
  const exact = await f.codexResume({ writeScope: f.scopeA });
  assert.equal(exact.ok, true, 'supplying exactly the bound scope resumes');
});

test('an as-is reopen cannot rebind the checkout to the unsettled follow-up scope', async (t) => {
  const f = await boundToScopeA(t);
  for (const extra of [{ asIsReopenChildId: PRIOR_ID }, {}, { actor: 'user' }]) {
    const result = await f.codexResume({ ...extra, writeScope: f.scopeB });
    assert.equal(result.code, 'scope_changed');
    assert.equal(result.handoff, undefined);
    assert.match(result.error, /a follow-up that did not settle never rebinds it/);
  }
  // A scope the host recovered from the session's own proof keeps the as-is
  // exemption, as before; only a caller-supplied scope is refused.
  const recovered = await f.codexResume({ asIsReopenChildId: PRIOR_ID, writeScope: f.scopeB, resumeScopeRecovered: true });
  assert.equal(recovered.ok, true, recovered.code);
});

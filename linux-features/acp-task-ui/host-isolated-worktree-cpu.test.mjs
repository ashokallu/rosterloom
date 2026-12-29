import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';

// Observe real child_process.execFile invocations (including util.promisify.custom
// used by host-isolated-worktree.mjs) without adding test seams to production code.
const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const originalExecFile = cp.execFile;
const originalCustomPromisify = originalExecFile[util.promisify.custom];
const execFileCalls = [];

function recordExecFile(file, args) {
  execFileCalls.push({
    file,
    args: Array.isArray(args) ? [...args] : [],
  });
}

function observedExecFile(file, args, options, callback) {
  recordExecFile(file, args);
  return originalExecFile.call(this, file, args, options, callback);
}
if (typeof originalCustomPromisify === 'function') {
  observedExecFile[util.promisify.custom] = function observedExecFileAsync(file, args, options) {
    recordExecFile(file, args);
    return originalCustomPromisify.call(this, file, args, options);
  };
}
cp.execFile = observedExecFile;
syncBuiltinESMExports();

const {
  createIsolatedWorktree,
  createScopedIsolatedWorktree,
  inspectIsolatedWorktreeFreshness,
  isolatedGit,
  refreshRecordedIsolatedWorktree,
  verifyRecordedCheckout,
} = await import('./host-isolated-worktree.mjs');
const { bindProjectFolder } = await import('./host-project-folder.mjs');

const execFileAsync = util.promisify(originalExecFile);

async function runGit(cwd, args) {
  const { stdout } = await execFileAsync('/usr/bin/git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      HOME: '/nonexistent',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'committer@example.invalid',
    },
  });
  return stdout.trim();
}

function resetGitCalls() {
  execFileCalls.length = 0;
}

function countMergeBaseCalls() {
  return execFileCalls.filter((entry) => entry.args.includes('merge-base')).length;
}

async function createTempEnv() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-worktree-cpu-'));
  const sourcePath = path.join(base, 'source');
  const rootDir = path.join(base, 'state');
  await fs.mkdir(sourcePath, { recursive: true, mode: 0o700 });
  await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
  await runGit(sourcePath, ['init', '-b', 'main']);
  await fs.mkdir(path.join(sourcePath, 'sub'), { recursive: true });
  await fs.writeFile(path.join(sourcePath, 'README.md'), 'v1\n');
  await fs.writeFile(path.join(sourcePath, 'sub', 'item.txt'), 's1\n');
  await runGit(sourcePath, ['add', '.']);
  await runGit(sourcePath, ['commit', '-m', 'c1']);
  const c1 = await runGit(sourcePath, ['rev-parse', 'HEAD']);
  return { base, sourcePath, rootDir, c1 };
}

function checkoutProof(rootDir, created) {
  return {
    rootDir,
    childId: created.childId,
    sourcePath: created.sourcePath,
    sourceBranch: created.sourceBranch,
    baseHead: created.baseHead,
    branch: created.branch,
    worktreePath: created.worktreePath,
    expectedRootIdentity: created.rootIdentity,
    expectedGitIdentity: created.gitIdentity,
    expectedObjectsIdentity: created.objectsIdentity,
  };
}

test('same-ID reflexive verification, freshness, and idempotent refresh invoke zero git merge-base checks (loose and packed)', async () => {
  const { base, sourcePath, rootDir, c1 } = await createTempEnv();
  try {
    const created = await createIsolatedWorktree({
      rootDir,
      childId: 'child-reflexive',
      sourcePath,
      baseHead: c1,
      branch: 'acp/child/child-reflexive',
    });
    const proof = checkoutProof(rootDir, created);

    // Loose objects in source, packed objects in clone.
    resetGitCalls();
    const verified = await verifyRecordedCheckout(proof);
    assert.equal(verified.head, c1);

    const freshness = await inspectIsolatedWorktreeFreshness({ ...proof, inventoryBaseHead: c1 });
    assert.equal(freshness.current, true);
    assert.equal(freshness.sourceHead, c1);
    assert.equal(freshness.checkoutHead, c1);

    const refreshed = await refreshRecordedIsolatedWorktree({
      rootDir,
      childId: created.childId,
      sourcePath: created.sourcePath,
      sourceBranch: created.sourceBranch,
      baseHead: created.baseHead,
      branch: created.branch,
      worktreePath: created.worktreePath,
      rootIdentity: created.rootIdentity,
      gitIdentity: created.gitIdentity,
      objectsIdentity: created.objectsIdentity,
      targetHead: c1,
    });
    assert.equal(refreshed.changed, false);
    assert.equal(refreshed.head, c1);
    assert.equal(countMergeBaseCalls(), 0);

    // Pack source objects via git gc and repeat: still zero merge-base calls without pack scanning.
    await runGit(sourcePath, ['gc', '--prune=now']);
    resetGitCalls();
    assert.equal((await verifyRecordedCheckout(proof)).head, c1);
    assert.equal((await inspectIsolatedWorktreeFreshness({ ...proof, inventoryBaseHead: c1 })).current, true);
    assert.equal(countMergeBaseCalls(), 0);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('scoped worktree reflexive verification and freshness invoke zero merge-base checks', async () => {
  const { base, sourcePath, rootDir, c1 } = await createTempEnv();
  try {
    const projectRoot = await fs.realpath(sourcePath);
    const projectFolder = await bindProjectFolder({ projectRoot, relativePath: 'sub' });
    const created = await createScopedIsolatedWorktree({
      rootDir,
      childId: 'child-scoped',
      sourcePath,
      baseHead: c1,
      branch: 'acp/child/child-scoped',
      projectFolder,
    });

    const scopedProof = {
      ...checkoutProof(rootDir, created),
      scopeKind: created.scopeKind,
      scopedHead: created.scopedHead,
      subtreeOid: created.subtreeOid,
      projectFolder: created.projectFolder,
    };

    resetGitCalls();
    for (let i = 0; i < 3; i++) {
      const verified = await verifyRecordedCheckout(scopedProof);
      assert.equal(verified.head, created.scopedHead);
      const poll = await inspectIsolatedWorktreeFreshness(scopedProof);
      assert.equal(poll.current, true);
    }
    assert.equal(countMergeBaseCalls(), 0);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('distinct endpoints always revalidate merge-base and fail closed after intermediate loose commit removal', async () => {
  const { base, sourcePath, rootDir, c1 } = await createTempEnv();
  try {
    const created = await createIsolatedWorktree({
      rootDir,
      childId: 'child-intermediate',
      sourcePath,
      baseHead: c1,
      branch: 'acp/child/child-intermediate',
    });

    // Build a 3-commit chain in source: c1 -> c2 -> c3 (c2 is intermediate loose commit).
    await fs.writeFile(path.join(sourcePath, 'README.md'), 'v2\n');
    await runGit(sourcePath, ['add', 'README.md']);
    await runGit(sourcePath, ['commit', '-m', 'c2']);
    const c2 = await runGit(sourcePath, ['rev-parse', 'HEAD']);

    await fs.writeFile(path.join(sourcePath, 'README.md'), 'v3\n');
    await runGit(sourcePath, ['add', 'README.md']);
    await runGit(sourcePath, ['commit', '-m', 'c3']);
    const c3 = await runGit(sourcePath, ['rev-parse', 'HEAD']);

    // Build a 3-commit chain in clone: c1 -> w2 -> w3 (w2 is intermediate loose commit).
    await fs.writeFile(path.join(created.worktreePath, 'child.txt'), 'w2\n');
    await runGit(created.worktreePath, ['add', 'child.txt']);
    await runGit(created.worktreePath, ['commit', '-m', 'w2']);
    const w2 = await runGit(created.worktreePath, ['rev-parse', 'HEAD']);

    await fs.writeFile(path.join(created.worktreePath, 'child.txt'), 'w3\n');
    await runGit(created.worktreePath, ['add', 'child.txt']);
    await runGit(created.worktreePath, ['commit', '-m', 'w3']);
    const w3 = await runGit(created.worktreePath, ['rev-parse', 'HEAD']);

    const proof = checkoutProof(rootDir, created);

    // First and second verifications both succeed and both revalidate distinct endpoints.
    resetGitCalls();
    assert.equal((await verifyRecordedCheckout(proof)).head, w3);
    const afterFirst = countMergeBaseCalls();
    assert.equal(afterFirst, 2);

    assert.equal((await verifyRecordedCheckout(proof)).head, w3);
    const afterSecond = countMergeBaseCalls();
    assert.equal(afterSecond, 4);

    // Remove ONLY the intermediate loose commit c2 in source while leaving endpoints c1 and c3 intact.
    const looseC2 = path.join(sourcePath, '.git', 'objects', c2.slice(0, 2), c2.slice(2));
    const savedC2 = await fs.readFile(looseC2);
    await fs.unlink(looseC2);
    const beforeSourceIntermediate = countMergeBaseCalls();
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'SOURCE_IDENTITY',
    );
    assert.ok(countMergeBaseCalls() > beforeSourceIntermediate, 'expected merge-base revalidation after source intermediate commit removal');

    // Restore c2 and verify recovery, then remove ONLY intermediate loose commit w2 in clone while leaving c1 and w3 intact.
    await fs.writeFile(looseC2, savedC2, { mode: 0o444 });
    assert.equal((await verifyRecordedCheckout(proof)).head, w3);

    const looseW2 = path.join(created.worktreePath, '.git', 'objects', w2.slice(0, 2), w2.slice(2));
    const savedW2 = await fs.readFile(looseW2);
    await fs.unlink(looseW2);
    const beforeCloneIntermediate = countMergeBaseCalls();
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'BASE_NOT_ANCESTOR',
    );
    assert.ok(countMergeBaseCalls() > beforeCloneIntermediate, 'expected merge-base revalidation after clone intermediate commit removal');

    // Restore w2 and verify freshness still reports expected endpoints.
    await fs.writeFile(looseW2, savedW2, { mode: 0o444 });
    const freshness = await inspectIsolatedWorktreeFreshness({ ...proof, inventoryBaseHead: c1 });
    assert.equal(freshness.sourceHead, c3);
    assert.equal(freshness.checkoutHead, w3);
    assert.equal(freshness.current, false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('missing branch ref, corrupt commit ref, non-commit ref, and diverged source still fail closed', async () => {
  const { base, sourcePath, rootDir, c1 } = await createTempEnv();
  try {
    const created = await createIsolatedWorktree({
      rootDir,
      childId: 'child-refs',
      sourcePath,
      baseHead: c1,
      branch: 'acp/child/child-refs',
    });
    const proof = checkoutProof(rootDir, created);

    await verifyRecordedCheckout(proof);

    // 1. Missing source branch ref fails closed.
    await runGit(sourcePath, ['checkout', '-b', 'other']);
    await runGit(sourcePath, ['branch', '-D', 'main']);
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'GIT_FAILED',
    );

    // 2. Source branch pointing to a missing commit OID equal to baseHead fails closed.
    const missingSha = '1'.repeat(40);
    await fs.writeFile(path.join(sourcePath, '.git', 'refs', 'heads', 'main'), `${missingSha}\n`);
    await assert.rejects(
      () => verifyRecordedCheckout({ ...proof, baseHead: missingSha }),
      (error) => error?.code === 'SOURCE_IDENTITY',
    );

    // 3. Source branch pointing to a tree object (non-commit) fails closed.
    const treeOid = await runGit(sourcePath, ['rev-parse', `${c1}^{tree}`]);
    await fs.writeFile(path.join(sourcePath, '.git', 'refs', 'heads', 'main'), `${treeOid}\n`);
    await assert.rejects(
      () => verifyRecordedCheckout({ ...proof, baseHead: treeOid }),
      (error) => error?.code === 'SOURCE_IDENTITY' || error?.code === 'GIT_FAILED',
    );

    // 4. Unrelated orphan commit (non-ancestor of baseHead) fails closed.
    await runGit(sourcePath, ['checkout', '--orphan', 'orphan-main']);
    await fs.writeFile(path.join(sourcePath, 'orphan.txt'), 'orphan\n');
    await runGit(sourcePath, ['add', 'orphan.txt']);
    await runGit(sourcePath, ['commit', '-m', 'orphan']);
    const orphanSha = await runGit(sourcePath, ['rev-parse', 'HEAD']);
    await fs.writeFile(path.join(sourcePath, '.git', 'refs', 'heads', 'main'), `${orphanSha}\n`);
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'SOURCE_IDENTITY',
    );

    // 5. Corrupt clone branch ref pointing to a tree object fails closed.
    await fs.writeFile(path.join(sourcePath, '.git', 'refs', 'heads', 'main'), `${c1}\n`);
    const cloneTreeOid = await runGit(created.worktreePath, ['rev-parse', `${c1}^{tree}`]);
    await fs.writeFile(path.join(created.worktreePath, '.git', 'refs', 'heads', 'acp', 'child', 'child-refs'), `${cloneTreeOid}\n`);
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'GIT_FAILED',
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('unsafe git config, alternates, deleted loose endpoint, and replaced repo fail closed', async () => {
  const { base, sourcePath, rootDir, c1 } = await createTempEnv();
  try {
    const created = await createIsolatedWorktree({
      rootDir,
      childId: 'child-authority',
      sourcePath,
      baseHead: c1,
      branch: 'acp/child/child-authority',
    });
    const proof = checkoutProof(rootDir, created);

    await verifyRecordedCheckout(proof);

    // 1. Mutating .git/config to an unsafe key fails closed.
    const cloneConfigPath = path.join(created.worktreePath, '.git', 'config');
    const originalCloneConfig = await fs.readFile(cloneConfigPath, 'utf8');
    await fs.writeFile(cloneConfigPath, `${originalCloneConfig}\n[filter "evil"]\n\tclean = /bin/true\n`);
    await assert.rejects(
      () => isolatedGit(created.worktreePath, ['merge-base', '--is-ancestor', c1, c1]),
      (error) => error?.code === 'UNSAFE_GIT_CONFIG',
    );
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'GIT_FAILED' && /executable filters|unsafe/i.test(error?.message ?? ''),
    );
    await fs.writeFile(cloneConfigPath, originalCloneConfig);
    await verifyRecordedCheckout(proof);

    // 2. Adding info/alternates on clone fails closed with ALTERNATES.
    const alternatesPath = path.join(created.worktreePath, '.git', 'objects', 'info', 'alternates');
    await fs.mkdir(path.dirname(alternatesPath), { recursive: true });
    await fs.writeFile(alternatesPath, `${path.join(sourcePath, '.git', 'objects')}\n`);
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'ALTERNATES',
    );
    await fs.unlink(alternatesPath);
    await verifyRecordedCheckout(proof);

    // 3. Deleting loose commit object c1 from source fails closed even when baseHead === sourceHead.
    const looseC1 = path.join(sourcePath, '.git', 'objects', c1.slice(0, 2), c1.slice(2));
    await fs.unlink(looseC1);
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'SOURCE_IDENTITY',
    );

    // 4. Replacing the source repository at the exact same path fails closed.
    await fs.rm(sourcePath, { recursive: true, force: true });
    await fs.mkdir(sourcePath, { recursive: true, mode: 0o700 });
    await runGit(sourcePath, ['init', '-b', 'main']);
    await fs.writeFile(path.join(sourcePath, 'fresh.txt'), 'replaced\n');
    await runGit(sourcePath, ['add', 'fresh.txt']);
    await runGit(sourcePath, ['commit', '-m', 'replaced-repo']);
    await assert.rejects(
      () => verifyRecordedCheckout(proof),
      (error) => error?.code === 'SOURCE_IDENTITY',
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

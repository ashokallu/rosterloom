import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureRetainedWorktreeStateDigest, captureWorkspaceRefreshStateDigest,
  workspaceRefreshStateMatches } from './host-checkout-reuse.mjs';
import { createIsolatedWorktree, createScopedIsolatedWorktree, inspectIsolatedWorktreeFreshness,
  refreshRecordedIsolatedWorktree, reconcileIsolatedRefresh, backUpIsolatedWorktreeForRepair } from './host-isolated-worktree.mjs';
import { bindProjectFolder } from './host-project-folder.mjs';
import { inventoryCheckout } from './host-output-inventory.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-refresh-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await mkdir(source);
  git(source, 'init', '-q');
  git(source, 'config', 'user.name', 'ACP fixture');
  git(source, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(source, 'owned.txt'), 'before\n');
  await writeFile(path.join(source, 'other.txt'), 'before\n');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'base');
  const baseHead = git(source, 'rev-parse', 'HEAD');
  const checkout = await createIsolatedWorktree({ rootDir: root, childId: 'child-refresh',
    sourcePath: source, baseHead, branch: 'acp/child/child-refresh' });
  const commit = async (files) => {
    for (const [name, contents] of Object.entries(files)) await writeFile(path.join(source, name), contents);
    git(source, 'add', '.'); git(source, 'commit', '-qm', 'integrated work');
    return git(source, 'rev-parse', 'HEAD');
  };
  const refresh = (targetHead, options = {}) => refreshRecordedIsolatedWorktree({ ...checkout, rootDir: root, targetHead, ...options });
  return { root, source, checkout, baseHead, commit, refresh };
}

test('refresh keeps an idle workspace path and already integrated edits while preserving other untracked files', async t => {
  const f = await fixture(t);
  git(f.checkout.worktreePath, 'config', 'user.name', 'ACP fixture');
  git(f.checkout.worktreePath, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(path.join(f.checkout.worktreePath, 'other.txt'), 'previous stash\n');
  git(f.checkout.worktreePath, 'stash', 'push', '-qm', 'pre-existing backup');
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'integrated\n');
  await writeFile(path.join(f.checkout.worktreePath, 'local-only.txt'), 'keep me\n');
  const target = await f.commit({ 'owned.txt': 'integrated\n', 'other.txt': 'updated\n' });
  const result = await f.refresh(target);
  assert.equal(result.head, target);
  assert.equal(result.rootIdentity, f.checkout.rootIdentity);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'integrated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'other.txt'), 'utf8'), 'updated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'local-only.txt'), 'utf8'), 'keep me\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), target);
  const stashes = git(f.checkout.worktreePath, 'stash', 'list');
  assert.match(stashes, /ACP workspace refresh/);
  assert.match(stashes, /pre-existing backup/);
});

test('refresh preserves disjoint staged and unstaged changes on the same path', async t => {
  const f = await fixture(t);
  const cwd = f.checkout.worktreePath;
  const ownFile = path.join(cwd, 'owned.txt');
  await writeFile(ownFile, 'staged edit\n');
  git(cwd, 'add', '--', 'owned.txt');
  await writeFile(ownFile, 'working edit\n');
  const target = await f.commit({ 'upstream.txt': 'upstream edit\n' });
  await f.refresh(target);
  assert.equal(git(cwd, 'rev-parse', 'HEAD'), target);
  assert.equal(git(cwd, 'show', ':owned.txt'), 'staged edit');
  assert.equal(await readFile(ownFile, 'utf8'), 'working edit\n');
  assert.equal(await readFile(path.join(cwd, 'upstream.txt'), 'utf8'), 'upstream edit\n');
});

test('refresh refuses unique edits without altering the workspace', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'not integrated\n');
  const target = await f.commit({ 'owned.txt': 'different\n' });
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_UNMERGED_CHANGES');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'not integrated\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('refresh keeps a distinct staged version even when the working file landed', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'unique staged version\n');
  git(f.checkout.worktreePath, 'add', 'owned.txt');
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'integrated\n');
  const target = await f.commit({ 'owned.txt': 'integrated\n' });
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_UNMERGED_CHANGES');
  assert.equal(git(f.checkout.worktreePath, 'show', ':owned.txt'), 'unique staged version');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'integrated\n');
});

test('refresh does not overwrite edits hidden by an assume-unchanged index flag', async t => {
  const f = await fixture(t);
  git(f.checkout.worktreePath, 'update-index', '--assume-unchanged', 'owned.txt');
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'unique hidden work\n');
  const target = await f.commit({ 'owned.txt': 'project version\n' });
  await assert.rejects(f.refresh(target));
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'unique hidden work\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('a revoked grant after backup restores tracked and untracked work before refusing', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'integrated\n');
  await writeFile(path.join(f.checkout.worktreePath, 'new.txt'), 'integrated new\n');
  const target = await f.commit({ 'owned.txt': 'integrated\n', 'new.txt': 'integrated new\n' });
  let checks = 0;
  await assert.rejects(f.refresh(target, { assertCurrent: () => {
    if (++checks === 3) throw Error('grant revoked');
  } }), /grant revoked/);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'integrated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'new.txt'), 'utf8'), 'integrated new\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
  await f.refresh(target);
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), target);
});

test('a pending refresh marker fences later reuse', async t => {
  const f = await fixture(t);
  const target = await f.commit({ 'other.txt': 'updated\n' });
  await writeFile(path.join(f.checkout.gitDir, 'codex-acp-workspace-refresh.pending'), '{}');
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_PENDING');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('a refresh whose baseline cannot be recorded remains fenced', async t => {
  const f = await fixture(t);
  const target = await f.commit({ 'other.txt': 'updated\n' });
  await assert.rejects(f.refresh(target, { recordRefresh: async () => { throw Error('ledger unavailable'); } }),
    error => error.code === 'REFRESH_UNCERTAIN');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), target);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'other.txt'), 'utf8'), 'updated\n');
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_PENDING');
});

test('an explicitly refreshed workspace records its baseline even when already at the target', async t => {
  const f = await fixture(t);
  let recorded = null;
  const result = await f.refresh(f.baseHead, { recordRefresh: async value => { recorded = value; } });
  assert.equal(result.changed, false);
  assert.deepEqual(recorded, { previousHead: f.baseHead, head: f.baseHead });
});

test('an untracked collision restores integrated dirty files and keeps the old revision', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'integrated\n');
  await writeFile(path.join(f.checkout.worktreePath, 'new.txt'), 'local untracked\n');
  const target = await f.commit({ 'owned.txt': 'integrated\n', 'new.txt': 'upstream file\n' });
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_CONFLICT');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'integrated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'new.txt'), 'utf8'), 'local untracked\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('refresh accepts an untracked new file already integrated unchanged in the project', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'new.txt'), 'integrated new file\n');
  const target = await f.commit({ 'new.txt': 'integrated new file\n' });
  await f.refresh(target);
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), target);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'new.txt'), 'utf8'), 'integrated new file\n');
});

test('a conflicting new file restores other integrated untracked files from backup', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'same.txt'), 'integrated\n');
  await writeFile(path.join(f.checkout.worktreePath, 'different.txt'), 'unique local\n');
  const target = await f.commit({ 'same.txt': 'integrated\n', 'different.txt': 'project version\n' });
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_CONFLICT');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'same.txt'), 'utf8'), 'integrated\n');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'different.txt'), 'utf8'), 'unique local\n');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('refresh preserves an integrated untracked symlink and unrelated untracked files', async t => {
  const f = await fixture(t);
  await symlink('owned.txt', path.join(f.checkout.worktreePath, 'shortcut'));
  await writeFile(path.join(f.checkout.worktreePath, 'local-only.txt'), 'keep me\n');
  await symlink('owned.txt', path.join(f.source, 'shortcut'));
  git(f.source, 'add', 'shortcut'); git(f.source, 'commit', '-qm', 'integrate symlink');
  const target = git(f.source, 'rev-parse', 'HEAD');
  await f.refresh(target);
  assert.equal(await readlink(path.join(f.checkout.worktreePath, 'shortcut')), 'owned.txt');
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'local-only.txt'), 'utf8'), 'keep me\n');
});

test('refresh is a no-op when the workspace is already at the selected revision', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'work still in progress\n');
  const result = await f.refresh(f.baseHead);
  assert.equal(result.changed, false);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'owned.txt'), 'utf8'), 'work still in progress\n');
});

test('refresh refuses a source revision that is no longer current', async t => {
  const f = await fixture(t);
  await f.commit({ 'other.txt': 'newer\n' });
  await assert.rejects(f.refresh(f.baseHead), error => error.code === 'SOURCE_IDENTITY');
  assert.equal(git(f.checkout.worktreePath, 'rev-parse', 'HEAD'), f.baseHead);
});

test('scoped refresh imports only the pinned subtree and treats sibling changes as fresh', async t => {
  const f = await fixture(t);
  const folder = path.join(f.source, 'selected');
  await mkdir(folder);
  await mkdir(path.join(folder, 'nested'));
  await writeFile(path.join(folder, 'nested', 'source.txt'), 'original subtree\n');
  await writeFile(path.join(folder, 'local.txt'), 'base local\n');
  git(f.source, 'add', '.');
  git(f.source, 'commit', '-qm', 'scoped baseline');
  const baseHead = git(f.source, 'rev-parse', 'HEAD');
  const projectFolder = await bindProjectFolder({ projectRoot: f.source, relativePath: 'selected' });
  const checkout = await createScopedIsolatedWorktree({ rootDir: f.root, childId: 'scoped-refresh',
    sourcePath: f.source, baseHead, branch: 'acp/child/scoped-refresh', projectFolder });
  const proof = { ...checkout, rootDir: f.root, expectedRootIdentity: checkout.rootIdentity,
    expectedGitIdentity: checkout.gitIdentity, expectedObjectsIdentity: checkout.objectsIdentity };
  await writeFile(path.join(checkout.worktreePath, 'local.txt'), 'staged work\n');
  git(checkout.worktreePath, 'add', 'local.txt');
  await writeFile(path.join(checkout.worktreePath, 'local.txt'), 'unstaged work\n');

  const siblingHead = await f.commit({ 'sibling.txt': 'private sibling object\n' });
  assert.equal((await inspectIsolatedWorktreeFreshness(proof)).current, true);
  await writeFile(path.join(folder, 'nested', 'source.txt'), 'updated subtree\n');
  git(f.source, 'add', 'selected');
  git(f.source, 'commit', '-qm', 'scoped update');
  const targetHead = git(f.source, 'rev-parse', 'HEAD');
  let scopedRefresh;
  await refreshRecordedIsolatedWorktree({ ...proof, targetHead, recordRefresh: receipt => {
    scopedRefresh = receipt.scopedRefresh;
  } });
  assert.equal((await inspectIsolatedWorktreeFreshness({ ...proof, scopedRefresh })).current, true);
  assert.equal(await readFile(path.join(checkout.worktreePath, 'nested', 'source.txt'), 'utf8'), 'updated subtree\n');
  assert.equal(git(checkout.worktreePath, 'show', ':local.txt'), 'staged work');
  assert.equal(await readFile(path.join(checkout.worktreePath, 'local.txt'), 'utf8'), 'unstaged work\n');
  assert.equal(git(checkout.worktreePath, 'remote'), '');
  await assert.rejects(readFile(path.join(checkout.worktreePath, 'sibling.txt')), { code: 'ENOENT' });
  const siblingBlob = git(f.source, 'rev-parse', siblingHead + ':sibling.txt');
  for (const object of [siblingBlob, targetHead]) {
    assert.throws(() => execFileSync('git', ['cat-file', '-e', object], {
      cwd: checkout.worktreePath, stdio: 'ignore',
    }));
  }

  await writeFile(path.join(checkout.worktreePath, 'nested', 'source.txt'), 'retained edit\n');
  await writeFile(path.join(folder, 'nested', 'source.txt'), 'overlapping source change\n');
  git(f.source, 'add', 'selected');
  git(f.source, 'commit', '-qm', 'scoped conflict');
  const conflictHead = git(f.source, 'rev-parse', 'HEAD');
  await assert.rejects(refreshRecordedIsolatedWorktree({ ...proof, scopedRefresh, targetHead: conflictHead }), error => {
    assert.equal(error.code, 'REFRESH_UNMERGED_CHANGES');
    assert.equal(git(checkout.worktreePath, 'show', error.repairTarget + ':nested/source.txt'), 'overlapping source change');
    assert.equal(git(checkout.worktreePath, 'rev-parse', error.repairTarget + '^'), scopedRefresh.head);
    return true;
  });
  assert.equal(await readFile(path.join(checkout.worktreePath, 'nested', 'source.txt'), 'utf8'), 'retained edit\n');
});

test('interrupted refresh retires the marker only for its published Git baseline', async t => {
  const f = await fixture(t);
  const sourceHead = await f.commit({ 'new-source.txt': 'incoming content\n' });
  const id = 'refresh-interrupted';
  await assert.rejects(f.refresh(sourceHead, { refreshId: id, recordRefresh: async () => {
    throw new Error('fixture interrupted before ledger publication');
  } }), { code: 'REFRESH_UNCERTAIN' });
  const proof = { ...f.checkout, rootDir: f.root, expectedRootIdentity: f.checkout.rootIdentity,
    expectedGitIdentity: f.checkout.gitIdentity, expectedObjectsIdentity: f.checkout.objectsIdentity };
  assert.equal(await reconcileIsolatedRefresh(proof, { id, beforeHead: f.baseHead, recordedHead: f.baseHead }), false);
  await assert.rejects(inspectIsolatedWorktreeFreshness(proof), { code: 'REFRESH_PENDING' });
  assert.equal(await reconcileIsolatedRefresh(proof, { id: 'other-refresh', beforeHead: f.baseHead, recordedHead: sourceHead }), false);
  assert.equal(await reconcileIsolatedRefresh(proof, { id, beforeHead: f.baseHead, recordedHead: sourceHead }), true);
  assert.equal((await inspectIsolatedWorktreeFreshness(proof)).current, true);
});

test('an unmerged index is left intact before the host can publish a repair lease', async t => {
  const f = await fixture(t);
  const target = f.checkout.worktreePath;
  const filename = 'conflict.txt';
  const incoming = await f.commit({ [filename]: 'new upstream file\n' });
  await writeFile(path.join(target, filename), 'local committed file\n');
  git(target, 'add', filename);
  git(target, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'local commit');
  const local = git(target, 'rev-parse', 'HEAD');
  git(target, 'fetch', f.source, incoming);
  assert.throws(() => execFileSync('git', ['merge', '--no-edit', incoming], { cwd: target, stdio: 'ignore' }));
  const before = git(target, 'ls-files', '--unmerged');
  const proof = { ...f.checkout, rootDir: f.root, expectedRootIdentity: f.checkout.rootIdentity,
    expectedGitIdentity: f.checkout.gitIdentity, expectedObjectsIdentity: f.checkout.objectsIdentity };
  const backupRoot = path.join(f.root, 'host-backups');
  await assert.rejects(backUpIsolatedWorktreeForRepair(proof, local, backupRoot, () => {}), { code: 'REFRESH_CHANGED' });
  assert.equal(git(target, 'ls-files', '--unmerged'), before);
  await assert.rejects(readFile(path.join(backupRoot, 'saved.bundle')), { code: 'ENOENT' });
  git(target, 'merge', '--abort');
  assert.equal(git(target, 'rev-parse', 'HEAD'), local);
  const backup = await backUpIsolatedWorktreeForRepair(proof, local, backupRoot, () => {});
  assert.ok(backup);
  assert.equal(backup.commit, local);
});

async function ignoredScratchFixture(t) {
  const f = await fixture(t);
  const root = f.checkout.worktreePath;
  const worktree = { path: root, baseHead: f.baseHead, rootIdentity: f.checkout.rootIdentity };
  await writeFile(path.join(root, '.git/info/exclude'), 'tmp\n*.log\n');
  const nested = path.join(root, 'tmp/nested');
  await mkdir(nested, { recursive: true });
  git(nested, 'init', '-q');
  await writeFile(path.join(nested, 'work.txt'), 'independent work\n');
  git(nested, 'add', '.');
  git(nested, '-c', 'user.name=Nested', '-c', 'user.email=nested@example.invalid', 'commit', '-qm', 'nested');
  // Files force-added upstream can land below a path this checkout ignores.
  const commit = async (files) => {
    for (const [name, contents] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(f.source, name)), { recursive: true });
      await writeFile(path.join(f.source, name), contents);
    }
    git(f.source, 'add', '-f', '.'); git(f.source, 'commit', '-qm', 'incoming');
    return git(f.source, 'rev-parse', 'HEAD');
  };
  return { ...f, root, worktree, nested, commit,
    refreshDigest: () => captureWorkspaceRefreshStateDigest(root, worktree, inventoryCheckout),
    retainedDigest: () => captureRetainedWorktreeStateDigest(root, worktree, inventoryCheckout),
    nestedState: () => [git(nested, 'rev-parse', 'HEAD'), git(nested, 'status', '--porcelain', '--ignored')] };
}

test('ignored scratch with a nested repository does not block a refresh or weaken handoff evidence', async t => {
  const f = await ignoredScratchFixture(t);
  const target = await f.commit({ 'owned.txt': 'incoming\n' });
  const before = await f.refreshDigest(), nested = f.nestedState();
  assert.match(before, /^[a-f0-9]{64}$/);
  await assert.rejects(f.retainedDigest(), /ignored-file handoff contains unsupported/);
  await writeFile(path.join(f.root, 'tmp/note.txt'), 'scratch\n');
  assert.equal(await f.refreshDigest(), before);
  assert.equal((await f.refresh(target)).head, target);
  assert.deepEqual(f.nestedState(), nested);
  assert.equal(await readFile(path.join(f.root, 'tmp/note.txt'), 'utf8'), 'scratch\n');
  assert.notEqual(await f.refreshDigest(), before, 'the proof binds the checkout HEAD');
});

test('the refresh proof binds tracked, index, untracked and newly unignored content', async t => {
  const f = await ignoredScratchFixture(t);
  const seen = new Set([await f.refreshDigest()]);
  const changed = async () => {
    const digest = await f.refreshDigest();
    assert.equal(seen.has(digest), false); seen.add(digest);
  };
  await writeFile(path.join(f.root, 'owned.txt'), 'edited\n'); await changed();
  git(f.root, 'add', 'owned.txt'); await changed();
  await writeFile(path.join(f.root, 'new.txt'), 'one\n'); await changed();
  await writeFile(path.join(f.root, 'new.txt'), 'two\n'); await changed();
  await writeFile(path.join(f.root, 'run.log'), 'ignored\n');
  assert.equal(seen.has(await f.refreshDigest()), true);
  await writeFile(path.join(f.root, '.git/info/exclude'), 'tmp\n'); await changed();
});

test('refresh recovery accepts its own proof or the stronger retained proof', async t => {
  const f = await ignoredScratchFixture(t);
  const matches = expected => workspaceRefreshStateMatches(f.root, f.worktree, inventoryCheckout, expected);
  assert.equal(await matches(await f.refreshDigest()), true);
  // Scratch that has no retained digest is a mismatch, not a handoff error.
  assert.equal(await matches('0'.repeat(64)), false);
  const failure = Object.assign(new Error('inventory failed'), { code: 'INVENTORY_FAILED' });
  await assert.rejects(workspaceRefreshStateMatches(f.root, f.worktree, async () => { throw failure; }, '0'.repeat(64)), failure);
  await rm(f.nested, { recursive: true });
  const retained = await f.retainedDigest();
  assert.notEqual(retained, await f.refreshDigest());
  assert.equal(await matches(retained), true);
  assert.equal(await matches('0'.repeat(64)), false);
});

for (const [label, files, code] of [
  ['write inside an ignored nested repository', { 'tmp/nested/added.txt': 'incoming\n' }, 'REFRESH_NESTED_REPOSITORY'],
  ['write inside an ignored bare repository', { 'tmp/bare/added.txt': 'incoming\n' }, 'REFRESH_NESTED_REPOSITORY'],
  ['replace an ignored nested repository', { 'tmp/nested': 'incoming\n' }, 'REFRESH_NESTED_REPOSITORY'],
  ['overwrite an ignored file', { 'tmp/note.txt': 'incoming\n' }, 'REFRESH_CONFLICT'],
  ['write through an ignored symlink', { 'tmp/link/added.txt': 'incoming\n' }, 'REFRESH_CONFLICT'],
]) test(`refresh refuses to ${label}`, async t => {
  const f = await ignoredScratchFixture(t);
  git(f.root, 'init', '-q', '--bare', 'tmp/bare');
  await writeFile(path.join(f.root, 'tmp/note.txt'), 'scratch\n');
  await mkdir(path.join(f.root, 'tmp/linked'));
  await symlink('linked', path.join(f.root, 'tmp/link'));
  const target = await f.commit({ 'owned.txt': 'incoming\n', ...files });
  const nested = f.nestedState(), before = await f.refreshDigest();
  await assert.rejects(f.refresh(target), error => error.code === code);
  assert.equal(await f.refreshDigest(), before);
  assert.deepEqual(f.nestedState(), nested);
  assert.equal(await readFile(path.join(f.root, 'tmp/note.txt'), 'utf8'), 'scratch\n');
  for (const name of ['bare', 'linked', 'nested'])
    await assert.rejects(readFile(path.join(f.root, 'tmp', name, 'added.txt')), { code: 'ENOENT' });
});

// Files this checkout tracks in a directory do not make a repository that was
// created there later its own.
for (const [label, create, incoming] of [
  ['a repository', (git, dir) => git(dir, 'init', '-q'), 'added.txt'],
  ['a repository, updating a tracked file', (git, dir) => git(dir, 'init', '-q'), 'README.md'],
  ['a bare repository', (git, dir) => git(dir, 'init', '-q', '--bare', '.'), 'added.txt'],
  ['a repository file link', (git, dir) => writeFile(path.join(dir, '.git'), 'gitdir: ../elsewhere\n'), 'added.txt'],
]) test(`refresh refuses to write where ${label} was created inside a tracked directory`, async t => {
  const f = await fixture(t), root = f.checkout.worktreePath, scratch = path.join(root, 'scratch');
  const commit = async (name, contents) => {
    await mkdir(path.dirname(path.join(f.source, name)), { recursive: true });
    await writeFile(path.join(f.source, name), contents);
    git(f.source, 'add', '.'); git(f.source, '-c', 'user.name=Source', '-c', 'user.email=source@example.invalid', 'commit', '-qm', name);
    return git(f.source, 'rev-parse', 'HEAD');
  };
  const first = await commit('scratch/README.md', 'tracked\n');
  assert.equal((await f.refresh(first)).head, first);
  await create(git, scratch);
  const entries = async () => (await readdir(scratch, { recursive: true })).sort();
  const before = await entries();
  const target = await commit('scratch/' + incoming, 'incoming\n');
  await assert.rejects(f.refresh(target), error => error.code === 'REFRESH_NESTED_REPOSITORY');
  assert.equal(git(root, 'rev-parse', 'HEAD'), first);
  assert.deepEqual(await entries(), before);
  assert.equal(await readFile(path.join(scratch, 'README.md'), 'utf8'), 'tracked\n');
});

test('refresh moves a tracked gitlink without touching the repository inside it', async t => {
  const f = await fixture(t), root = f.checkout.worktreePath, nested = path.join(root, 'module');
  const link = async oid => {
    git(f.source, 'update-index', '--add', '--cacheinfo', `160000,${oid},module`);
    git(f.source, '-c', 'user.name=Source', '-c', 'user.email=source@example.invalid', 'commit', '-qm', 'link');
    return git(f.source, 'rev-parse', 'HEAD');
  };
  const module = path.join(path.dirname(f.source), 'module-origin');
  await mkdir(module);
  git(module, 'init', '-q');
  const moduleCommit = async contents => {
    await writeFile(path.join(module, 'work.txt'), contents);
    git(module, 'add', '.'); git(module, '-c', 'user.name=Module', '-c', 'user.email=module@example.invalid', 'commit', '-qm', 'work');
    return git(module, 'rev-parse', 'HEAD');
  };
  const checkedOut = await moduleCommit('independent work\n');
  const first = await link(checkedOut);
  assert.equal((await f.refresh(first)).head, first);
  await rm(nested, { recursive: true, force: true });
  git(root, 'clone', '-q', module, nested);
  const target = await link(await moduleCommit('newer work\n'));
  assert.equal((await f.refresh(target)).head, target);
  assert.equal(git(nested, 'rev-parse', 'HEAD'), checkedOut);
  assert.equal(await readFile(path.join(nested, 'work.txt'), 'utf8'), 'independent work\n');
  git(nested, 'fetch', '-q'); git(nested, 'checkout', '-q', git(module, 'rev-parse', 'HEAD'));
  // Replacing the gitlink with files would write into that repository.
  git(f.source, 'rm', '-q', '--cached', 'module');
  await rm(path.join(f.source, 'module'), { recursive: true, force: true });
  await mkdir(path.join(f.source, 'module')); await writeFile(path.join(f.source, 'module/added.txt'), 'incoming\n');
  git(f.source, 'add', '.'); git(f.source, '-c', 'user.name=Source', '-c', 'user.email=source@example.invalid', 'commit', '-qm', 'replace');
  const head = git(root, 'rev-parse', 'HEAD');
  await assert.rejects(f.refresh(git(f.source, 'rev-parse', 'HEAD')), error => error.code === 'REFRESH_NESTED_REPOSITORY');
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  await assert.rejects(readFile(path.join(nested, 'added.txt')), { code: 'ENOENT' });
});

test('refresh refuses to rename a tracked file out of a directory that became a separate repository', async t => {
  const f = await fixture(t), root = f.checkout.worktreePath, scratch = path.join(root, 'scratch');
  await mkdir(path.join(f.source, 'scratch'));
  const first = await f.commit({ 'scratch/tracked.txt': 'tracked content\n' });
  assert.equal((await f.refresh(first)).head, first);
  git(scratch, 'init', '-q');
  const entries = async () => (await readdir(scratch, { recursive: true })).sort();
  const before = await entries();
  git(f.source, 'mv', 'scratch/tracked.txt', 'moved.txt');
  const target = await f.commit({});
  assert.match(git(f.source, 'diff', '--name-status', first, target), /^R100\t/, 'the fixture must be a detected rename');
  const error = await f.refresh(target).then(() => null, caught => caught);
  assert.deepEqual(await entries(), before, 'the file beside the separate repository must survive');
  assert.equal(error?.code, 'REFRESH_NESTED_REPOSITORY');
  assert.equal(git(root, 'rev-parse', 'HEAD'), first);
  assert.equal(git(root, 'status', '--porcelain'), '');
  await assert.rejects(readFile(path.join(root, 'moved.txt')), { code: 'ENOENT' });
});

test('refresh accepts a renamed gitlink and leaves its populated repository in place', async t => {
  const f = await fixture(t), root = f.checkout.worktreePath, module = path.join(root, 'module');
  const commit = () => {
    git(f.source, 'commit', '-qm', 'link');
    return git(f.source, 'rev-parse', 'HEAD');
  };
  git(f.source, 'update-index', '--add', '--cacheinfo', `160000,${f.baseHead},module`);
  const first = commit();
  assert.equal((await f.refresh(first)).head, first);
  // The populated repository sits at the recorded commit, so the gitlink is clean.
  execFileSync('git', ['clone', '-q', '--no-hardlinks', f.source, module]);
  git(module, 'checkout', '-q', '--detach', f.baseHead);
  assert.equal(git(root, 'status', '--porcelain'), '');
  git(f.source, 'update-index', '--force-remove', 'module');
  git(f.source, 'update-index', '--add', '--cacheinfo', `160000,${f.baseHead},renamed-module`);
  const target = commit();
  assert.equal((await f.refresh(target)).head, target);
  assert.equal(git(module, 'rev-parse', 'HEAD'), f.baseHead);
  assert.equal(git(module, 'status', '--porcelain'), '');
});

test('refresh adds a tracked file beside an ignored nested repository', async t => {
  const f = await ignoredScratchFixture(t);
  const target = await f.commit({ 'tmp/shared/added.txt': 'incoming\n' }), nested = f.nestedState();
  assert.equal((await f.refresh(target)).head, target);
  assert.equal(await readFile(path.join(f.root, 'tmp/shared/added.txt'), 'utf8'), 'incoming\n');
  assert.deepEqual(f.nestedState(), nested);
});

test('refresh updates a tracked bare repository fixture', async t => {
  const f = await fixture(t);
  const write = async (root, contents) => {
    for (const name of ['HEAD', 'objects/keep', 'refs/keep']) {
      await mkdir(path.dirname(path.join(root, 'sample.git', name)), { recursive: true });
      await writeFile(path.join(root, 'sample.git', name), contents);
    }
    git(root, 'add', '.');
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', contents.trim());
    return git(root, 'rev-parse', 'HEAD');
  };
  await f.refresh(await write(f.source, 'first\n'));
  const target = await write(f.source, 'second\n');
  assert.equal((await f.refresh(target)).head, target);
  assert.equal(await readFile(path.join(f.checkout.worktreePath, 'sample.git/HEAD'), 'utf8'), 'second\n');
  // Used as a repository, the fixture holds local state of its own.
  const local = path.join(f.checkout.worktreePath, 'sample.git/refs/local');
  await writeFile(local, 'local\n');
  await assert.rejects(f.refresh(await write(f.source, 'third\n')), error => error.code === 'REFRESH_NESTED_REPOSITORY');
  assert.equal(await readFile(local, 'utf8'), 'local\n');
});

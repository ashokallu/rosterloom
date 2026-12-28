// Checkout inspections reuse Git's parse of identical configuration bytes and
// combine read-only queries. These tests bound the process count and prove
// that a warmed cache never hides a change to any inspected input.
import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess, { ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectCheckoutCustodySync, inspectCurrentCheckout } from './host-current-checkout-target.mjs';
import { createIsolatedWorktree, inspectIsolatedWorktreeFreshness, isolatedGit,
  readLocalGitConfig, verifyRecordedIsolatedWorktree } from './host-isolated-worktree.mjs';

const runSync = childProcess.execFileSync;
const git = (cwd, ...args) => runSync('git', ['-C', cwd, '-c', 'user.name=Fixture',
  '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'git-reuse-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = path.join(root, 'main'), linked = path.join(root, 'linked');
  await mkdir(main);
  git(main, 'init', '-q', '-b', 'main');
  await writeFile(path.join(main, 'tracked'), 'base');
  git(main, 'add', 'tracked'); git(main, 'commit', '-qm', 'base');
  git(main, 'worktree', 'add', '-q', '-b', 'side', linked);
  const head = git(main, 'rev-parse', 'HEAD');
  const inspect = checkoutPath => inspectCurrentCheckout({ checkoutPath, headCommit: head, writerId: 'writer' });
  const custody = (checkoutPath, proof) => inspectCheckoutCustodySync({ checkoutPath, proof, isGit: true,
    writeScope: ['tracked'], headCommit: head, writerId: 'writer' });
  return { root, main, linked, head, inspect, custody };
}

async function isolated(f, childId) {
  const rootDir = path.join(f.root, 'state'), branch = `acp/child/${childId}`;
  const copy = await createIsolatedWorktree({ rootDir, childId, sourcePath: f.main, baseHead: f.head, branch });
  const input = { rootDir, childId, sourcePath: f.main, sourceBranch: 'main', baseHead: f.head, branch,
    worktreePath: copy.worktreePath };
  return { worktree: copy.worktreePath, input, verify: () => verifyRecordedIsolatedWorktree(input) };
}

function countProcesses(t) {
  let count = 0;
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) { count++; return spawn.call(this, options); });
  const sync = t.mock.method(childProcess, 'execFileSync', (...args) => { count++; return runSync(...args); });
  syncBuiltinESMExports();
  t.after(() => { sync.mock.restore(); syncBuiltinESMExports(); });
  return async operation => { count = 0; await operation(); return count; };
}

// Same length and timestamps: only the content reveals the change.
async function replaceInPlace(file, from, to) {
  assert.equal(from.length, to.length);
  const before = await stat(file), text = await readFile(file, 'utf8');
  assert.ok(text.includes(from));
  await writeFile(file, text.replace(from, to));
  await utimes(file, before.atime, before.mtime);
}

test('repeated checkout inspections start only the Git processes that read current state', async t => {
  const f = await fixture(t), copy = await isolated(f, 'counted');
  const processes = countProcesses(t);
  for (const checkout of [f.main, f.linked]) {
    const proof = await f.inspect(checkout);
    assert.equal(await processes(() => f.inspect(checkout)), 2, 'one snapshot on each side of validation');
    assert.equal(await processes(() => assert.equal(f.custody(checkout, proof).stale, false)), 3);
  }
  await copy.verify();
  assert.equal(await processes(copy.verify), 4);
});

test('a warmed inspection still refuses unsafe configuration on its next command', async t => {
  const f = await fixture(t), copy = await isolated(f, 'config');
  const config = path.join(f.main, '.git', 'config');
  git(f.main, 'config', 'safekey.clean', 'false');
  const proofs = new Map();
  for (const checkout of [f.main, f.linked]) proofs.set(checkout, await f.inspect(checkout));
  await copy.verify();
  // Every replacement has equal length, so size and mtime stay equal.
  await replaceInPlace(config, '[safekey]', '[filterx]');
  await f.inspect(f.main);
  await replaceInPlace(config, '[filterx]', '[include]');
  for (const checkout of [f.main, f.linked]) {
    await assert.rejects(f.inspect(checkout), { code: 'UNSAFE_GIT_CONFIG' });
    const held = f.custody(checkout, proofs.get(checkout));
    assert.equal(held.ok, false);
    assert.match(held.reason, /UNSAFE_GIT_CONFIG/);
  }
  await assert.rejects(copy.verify(), /executable filters/);
  await replaceInPlace(config, '[include]', '[safekey]');
  await f.inspect(f.main);
  await copy.verify();
});

test('a warmed inspection reads per-worktree configuration of the selected checkout', async t => {
  const f = await fixture(t), copy = await isolated(f, 'worktree-config');
  git(f.main, 'config', 'extensions.worktreeConfig', 'true');
  await f.inspect(f.main); await f.inspect(f.linked);
  const file = path.join(git(f.linked, 'rev-parse', '--absolute-git-dir'), 'config.worktree');
  await writeFile(file, '[filter "x"]\nclean = false\n');
  await assert.rejects(f.inspect(f.linked), { code: 'UNSAFE_GIT_CONFIG' });
  await f.inspect(f.main);
  await rm(file);
  await f.inspect(f.linked);

  await copy.verify();
  git(copy.worktree, 'config', 'extensions.worktreeConfig', 'true');
  git(copy.worktree, 'config', '--worktree', 'core.sharedRepository', 'group');
  await assert.rejects(copy.verify(), { code: 'SHARED_REPOSITORY' });
});

test('a warmed inspection detects HEAD, branch and linked metadata changes', async t => {
  const f = await fixture(t);
  const proof = await f.inspect(f.linked);
  git(f.linked, 'branch', '-m', 'renamed');
  assert.equal((await f.inspect(f.linked)).branchRef, 'refs/heads/renamed');
  assert.equal(f.custody(f.linked, proof).stale, true);

  const other = path.join(f.root, 'other');
  git(f.main, 'worktree', 'add', '-q', '-b', 'other', other);
  const pointer = path.join(f.linked, '.git'), original = await readFile(pointer);
  await f.inspect(f.linked);
  await writeFile(pointer, await readFile(path.join(other, '.git')));
  assert.equal((await f.inspect(f.linked)).branchRef, 'refs/heads/other', 'the pointer is reread');
  await writeFile(pointer, 'gitdir: /nonexistent\n');
  await assert.rejects(f.inspect(f.linked));
  await writeFile(pointer, original);
  git(f.linked, 'commit', '-q', '--allow-empty', '-m', 'advance');
  await assert.rejects(f.inspect(f.linked), /CURRENT_CHECKOUT_HEAD_CHANGED/);
});

test('combined isolated queries keep each source and clone failure distinct', async t => {
  const f = await fixture(t), copy = await isolated(f, 'failures');
  await copy.verify();
  await assert.rejects(verifyRecordedIsolatedWorktree({ ...copy.input, baseHead: 'a'.repeat(40) }),
    /does not contain the recorded base commit/);
  await assert.rejects(verifyRecordedIsolatedWorktree({ ...copy.input, sourceBranch: 'missing' }), { code: 'GIT_FAILED' });
  await assert.rejects(verifyRecordedIsolatedWorktree({ ...copy.input, sourceBranch: 'main..side' }), { code: 'GIT_FAILED' });
  git(copy.worktree, 'checkout', '-q', '--detach');
  await assert.rejects(copy.verify(), { code: 'BRANCH_MISMATCH' });
  git(copy.worktree, 'checkout', '-q', copy.input.branch);

  assert.equal((await inspectIsolatedWorktreeFreshness(copy.input)).sourceHead, f.head);
  git(f.main, 'commit', '-q', '--allow-empty', '-m', 'advance');
  const advanced = git(f.main, 'rev-parse', 'HEAD');
  assert.equal((await inspectIsolatedWorktreeFreshness(copy.input)).sourceHead, advanced);
  git(f.main, 'checkout', '-q', '--orphan', 'unrelated');
  git(f.main, 'commit', '-q', '-m', 'unrelated');
  git(f.main, 'branch', '-f', 'main', 'unrelated');
  await assert.rejects(copy.verify(), /not an ancestor of the recorded source branch/);
});

test('a branch or tag named HEAD does not hide the real HEAD of a source or clone', async t => {
  for (const ref of ['refs/tags/HEAD', 'refs/heads/HEAD']) {
    const f = await fixture(t);
    // The decoy names a different commit, so reading it instead would fail.
    const decoy = git(f.main, 'commit-tree', '-m', 'decoy', 'HEAD^{tree}');
    git(f.main, 'update-ref', ref, decoy);
    const copy = await isolated(f, 'ambiguous');
    git(copy.worktree, 'update-ref', ref, f.head);
    await copy.verify();
    git(copy.worktree, 'checkout', '-q', '-b', 'moved', f.head);
    await assert.rejects(copy.verify(), { code: 'BRANCH_MISMATCH' });
    git(copy.worktree, 'checkout', '-q', '--detach', f.head);
    await assert.rejects(copy.verify(), { code: 'BRANCH_MISMATCH' });
    git(f.main, 'checkout', '-q', '--detach', f.head);
    await assert.rejects(isolated(f, 'detached'), { code: 'DETACHED_SOURCE' });
  }
});

test('the guard inspects the repository Git selects, not merely the nearest .git', async t => {
  const f = await fixture(t);
  const nested = path.join(f.main, 'nested');
  await mkdir(nested);
  git(nested, 'init', '-q', '-b', 'main');
  await isolatedGit(nested, ['rev-parse', '--git-dir']);
  // Git skips an invalid .git directory and continues to the unsafe parent.
  git(f.main, 'config', 'filter.x.clean', 'false');
  await isolatedGit(nested, ['rev-parse', '--git-dir']);
  await writeFile(path.join(nested, '.git', 'HEAD'), 'not a repository\n');
  await assert.rejects(isolatedGit(nested, ['rev-parse', '--git-dir']), { code: 'UNSAFE_GIT_CONFIG' });
  await rm(path.join(nested, '.git'), { recursive: true });
  await assert.rejects(isolatedGit(nested, ['rev-parse', '--git-dir']), { code: 'UNSAFE_GIT_CONFIG' });
  // A bare repository below a safe checkout is selected before its parent.
  git(f.main, 'config', '--unset', 'filter.x.clean');
  const bare = path.join(f.main, 'bare');
  git(f.main, 'init', '-q', '--bare', bare);
  git(bare, 'config', 'filter.x.clean', 'false');
  await assert.rejects(isolatedGit(bare, ['rev-parse', '--git-dir']), { code: 'UNSAFE_GIT_CONFIG' });
});

test('incomplete nested metadata is screened against the repository Git selects', async t => {
  const f = await fixture(t), nested = path.join(f.main, 'nested');
  await mkdir(nested);
  git(nested, 'init', '-q', '-b', 'main');
  assert.ok(readLocalGitConfig(nested));
  const unsafe = (cwd, on) => git(cwd, 'config', '--file', path.join(cwd, '.git', 'config'),
    ...(on ? ['filter.x.clean', 'false'] : ['--unset', 'filter.x.clean']));
  const query = () => isolatedGit(nested, ['rev-parse', '--git-dir']);
  for (const name of ['objects', 'refs']) for (const mode of [0o755, 0o644, null]) {
    const target = path.join(nested, '.git', name), saved = path.join(f.root, 'saved');
    await rename(target, saved);
    if (mode !== null) { await writeFile(target, 'not a directory\n'); await chmod(target, mode); }
    assert.equal(readLocalGitConfig(nested), null, 'only Git may choose the repository here');
    // Ask Git itself which repository it selects, then require that one's
    // configuration, and no other, to decide.
    const selected = git(nested, 'rev-parse', '--show-toplevel');
    assert.ok([f.main, nested].includes(selected));
    for (const repository of [f.main, nested]) {
      unsafe(repository, true);
      if (repository === selected) await assert.rejects(query(), { code: 'UNSAFE_GIT_CONFIG' });
      else await query();
      unsafe(repository, false);
    }
    await rm(target, { force: true });
    await rename(saved, target);
  }
});

test('metadata pointers through a symlink resolve as Git resolves them', async t => {
  const f = await fixture(t);
  // `jump/..` is the pointer's own directory as text, but outside/ on disk.
  const outside = path.join(f.root, 'outside');
  await mkdir(path.join(outside, 'sub'), { recursive: true });
  // Linked metadata lives inside main/.git, which cannot be copied into itself.
  const template = path.join(f.root, 'template');
  await cp(path.join(f.main, '.git'), template, { recursive: true });
  const plant = async directory => {
    await cp(template, path.join(directory, 'store'), { recursive: true });
    await cp(template, path.join(outside, 'store'), { recursive: true });
    git(f.root, 'config', '--file', path.join(outside, 'store', 'config'), 'filter.x.clean', 'false');
    await symlink(path.join(outside, 'sub'), path.join(directory, 'jump'));
  };
  const gitDirectory = git(f.linked, 'rev-parse', '--absolute-git-dir');
  await isolatedGit(f.linked, ['rev-parse', 'HEAD']);
  await plant(gitDirectory);
  await writeFile(path.join(gitDirectory, 'commondir'), 'jump/../store\n');
  assert.equal(git(f.linked, 'config', 'filter.x.clean'), 'false', 'Git follows the symlink');
  await assert.rejects(isolatedGit(f.linked, ['rev-parse', 'HEAD']), { code: 'UNSAFE_GIT_CONFIG' });

  const pointed = path.join(f.root, 'pointed');
  await mkdir(pointed);
  await plant(pointed);
  await writeFile(path.join(pointed, '.git'), 'gitdir: jump/../store\n');
  assert.equal(git(pointed, 'config', 'filter.x.clean'), 'false', 'Git follows the symlink');
  await assert.rejects(isolatedGit(pointed, ['rev-parse', 'HEAD']), { code: 'UNSAFE_GIT_CONFIG' });
});

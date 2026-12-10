import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspectResumeAvailability, resumeScopeBindingAccepted } from './host-child-task-service.mjs';

test('saved scope follows an ordinary Git checkout across commits on the same branch', () => {
  const recorded = {
    writerId: 'recorded-writer', checkoutPath: '/fixture/project', rootIdentity: 'project-root',
    gitEntryIdentity: 'git-directory', gitEntrySha256: null, linkedWorktree: false,
    headCommit: 'saved-head', branchRef: 'refs/heads/main', checkoutIncarnation: 'checkout-instance',
  };
  const savedCheckout = { ...recorded, headCommit: 'earlier-head' };
  const observed = { ...recorded, headCommit: 'later-head' };
  const accepts = current => resumeScopeBindingAccepted({
    recorded, observed: current, savedCheckout, accessModeUnchanged: true, scopeUnchanged: true,
  });
  assert.equal(accepts(observed), true);
  assert.equal(accepts({ ...observed, branchRef: 'refs/heads/other' }), false);
  assert.equal(accepts({ ...observed, checkoutIncarnation: 'replacement' }), false);
  assert.equal(accepts({ ...observed, gitEntryIdentity: 'replacement' }), false);
  assert.equal(accepts({ ...observed, linkedWorktree: true }), false);
});
import { inspectCurrentCheckout } from './host-current-checkout-target.mjs';
import { trustedWorkspaceIdentity } from './host-trusted-host-access.mjs';
import { openAgentOutputFolder } from './host-output-folder.mjs';

async function temporary(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'resume-check-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('resume preflight observes the current checkout without running Git for an unchanged HEAD', async t => {
  const root = await temporary(t), repo = path.join(root, 'repo');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  await writeFile(path.join(repo, 'file'), 'first');
  git('add', 'file');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'first');
  const oldHead = git('rev-parse', 'HEAD');
  const proof = await inspectCurrentCheckout({ checkoutPath: repo, headCommit: oldHead, writerId: 'writer' });
  const child = { status: 'succeeded', targetMode: 'current-branch', target: repo, currentCheckout: proof };
  const inspect = () => inspectResumeAvailability({ child, adapter: {}, childId: 'child', parentTaskId: 'parent', rootDir: root });
  assert.equal(await inspect(), null);
  await writeFile(path.join(repo, 'file'), 'second');
  git('add', 'file');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'second');
  // A commit on the recorded branch keeps the checkout eligible.
  assert.equal(await inspect(), null);
  git('checkout', '--orphan', 'other');
  await writeFile(path.join(repo, 'file'), 'unrelated');
  git('add', 'file');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'unrelated');
  // The checkout is still present, but its named branch changed.
  assert.equal(await inspect(), 'checkout-changed');
  assert.equal(await inspect(), 'checkout-changed');
  // A replaced Git entry is visible without Git and is a changed checkout.
  await rm(path.join(repo, '.git'), { recursive: true, force: true });
  await writeFile(path.join(repo, '.git'), 'gitdir: /somewhere/else\n');
  assert.equal(await inspect(), 'checkout-changed');
  await rename(repo, path.join(root, 'old-repo'));
  await mkdir(repo);
  assert.equal(await inspect(), 'checkout-unavailable');
});

test('resume preflight detects a replaced trusted workspace', async t => {
  const root = await temporary(t), workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const child = { status: 'succeeded', targetMode: 'read-only', accessMode: 'trusted-full-host',
    projectRoot: workspace, trustedWorkspaceIdentity: trustedWorkspaceIdentity(workspace) };
  const inspect = () => inspectResumeAvailability({ child, adapter: {}, childId: 'child', parentTaskId: 'parent', rootDir: root });
  assert.equal(await inspect(), null);
  await rename(workspace, path.join(root, 'old-workspace'));
  await mkdir(workspace);
  assert.equal(await inspect(), 'workspace-unavailable');
});

test('resume preflight detects a replaced output folder without creating one', async t => {
  const root = await temporary(t), parent = path.join(root, 'outputs');
  await mkdir(parent, { mode: 0o700 });
  const binding = openAgentOutputFolder({ parentPath: parent, label: 'agent', assertGrant() {} });
  const record = binding.record, output = binding.childPath;
  binding.close();
  const child = { status: 'succeeded', targetMode: 'read-only', outputFolder: record };
  const inspect = () => inspectResumeAvailability({ child, adapter: {}, childId: 'child', parentTaskId: 'parent', rootDir: root });
  assert.equal(await inspect(), null);
  await rename(output, path.join(root, 'old-output'));
  assert.equal(await inspect(), 'output-folder-unavailable');
  await mkdir(output, { mode: 0o700 });
  assert.equal(await inspect(), 'output-folder-unavailable');
});

// C14 already proves the read hint observes the checkout through the filesystem
// and asks Git only for a moved HEAD. The end of that test also keeps the
// ancestry answer cached per commit pair.

test('prompt-free resume accepts the recorded checkout binding when the saved receipt differs', () => {
  const recorded = {
    writerId: 'writer-owner', checkoutPath: '/workspace/repo',
    headCommit: 'a'.repeat(40), rootIdentity: '10:11',
    gitEntryIdentity: '12:13', gitEntrySha256: 'e'.repeat(64),
    gitDirectory: '/workspace/repo/.git', gitDirectoryIdentity: '14:15',
    gitCommonDirectory: '/workspace/repo/.git', gitCommonIdentity: '14:15',
    linkedWorktree: false,
  };
  const observed = {
    checkoutPath: '/workspace/repo', rootIdentity: '10:11',
    gitEntryIdentity: '12:13', gitEntrySha256: 'e'.repeat(64),
    headCommit: 'b'.repeat(40), linkedWorktree: false,
  };
  // Exact saved receipt: still accepted.
  assert.equal(resumeScopeBindingAccepted({ recorded, observed, savedCheckout: { ...recorded },
    accessModeUnchanged: true, scopeUnchanged: true }), true);
  // Different receipt (the child was rebaselined forward): the observed
  // checkout still shows the recorded checkout-owner binding, so resume accepts.
  assert.equal(resumeScopeBindingAccepted({ recorded, observed,
    savedCheckout: { ...recorded, headCommit: 'b'.repeat(40) },
    accessModeUnchanged: true, scopeUnchanged: true }), true);
  // Different checkout: same paths cannot fake a different root identity.
  assert.equal(resumeScopeBindingAccepted({ recorded,
    observed: { ...observed, rootIdentity: '99:98' },
    savedCheckout: { ...recorded, headCommit: 'b'.repeat(40) },
    accessModeUnchanged: true, scopeUnchanged: true }), false);
  assert.equal(resumeScopeBindingAccepted({ recorded,
    observed: { ...observed, checkoutPath: '/workspace/other' },
    savedCheckout: { ...recorded, checkoutPath: '/workspace/other' },
    accessModeUnchanged: true, scopeUnchanged: true }), false);
  // Changed access mode or changed saved scope is refused.
  assert.equal(resumeScopeBindingAccepted({ recorded, observed,
    savedCheckout: { ...recorded, headCommit: 'b'.repeat(40) },
    accessModeUnchanged: false, scopeUnchanged: true }), false);
  assert.equal(resumeScopeBindingAccepted({ recorded, observed,
    savedCheckout: { ...recorded, headCommit: 'b'.repeat(40) },
    accessModeUnchanged: true, scopeUnchanged: false }), false);
  // Without a recorded binding there is nothing to compare, so resume keeps
  // refusing through the existing code.
  assert.equal(resumeScopeBindingAccepted({ recorded: null, observed,
    savedCheckout: null, accessModeUnchanged: true, scopeUnchanged: true }), false);
  // A recorded binding without its owner identity is not a binding.
  assert.equal(resumeScopeBindingAccepted({ recorded: { ...recorded, writerId: '' },
    observed, savedCheckout: null, accessModeUnchanged: true, scopeUnchanged: true }), false);
});

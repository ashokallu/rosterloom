import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFile, chmod, copyFile, mkdtemp, mkdir, open, readFile, rm, writeFile, link, symlink, rename } from 'node:fs/promises';
import { ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectCheckoutCustody, inspectCheckoutCustodySync, inspectCurrentCheckout, inspectPlainCheckout } from './host-current-checkout-target.mjs';
import { currentCheckoutMountArgs, verifyCurrentCheckoutForLaunch, attestProjectMount } from './host-project-context.mjs';
import { codexSandboxArgs } from './host-codex-runtime.mjs';
import { agyWriteTargetArgs } from './host-agy-runtime.mjs';
import { composeClaudeSandboxArgs } from './host-claude-runtime.mjs';
import { deepSeekSandboxArgs } from './host-deepseek-runtime.mjs';
import { mcodeSandboxArgs } from './host-mcode-runtime.mjs';
import { qwenSandboxArgs } from './host-qwen-runtime.mjs';
import { mimoSandboxArgs } from './host-mimo-runtime.mjs';
import { sandboxArgs as piSandboxArgs, PI_ROLES } from './host-pi-runtime.mjs';
import { sandboxArgs as museSandboxArgs } from './host-muse-runtime.mjs';
import { composeGrokSandboxArgs, grokAcpConfig } from './host-grok-runtime.mjs';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const common = path.resolve(sourceRoot, execFileSync('git', ['-C', sourceRoot, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim());
const fixtures = path.join(path.dirname(common), 'tmp/worktrees');

async function fixture(t) {
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, 'current checkout fixture '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = path.join(root, 'main'), linked = path.join(root, 'linked');
  await mkdir(main);
  const git = (...args) => execFileSync('git', ['-C', main, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(path.join(main, 'tracked'), 'base');
  git('add', 'tracked'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  git('worktree', 'add', '-q', '-b', 'fixture-linked', linked);
  await writeFile(path.join(linked, 'tracked'), 'existing dirty content');
  return { root, main, linked, head: git('rev-parse', 'HEAD') };
}

test('checkout reads one Git snapshot on each side of validation and detects same-commit branch drift', async t => {
  const { main, head } = await fixture(t);
  const inspect = () => inspectCurrentCheckout({ checkoutPath: main, headCommit: head, writerId: 'probe' });
  const original = ChildProcess.prototype.spawn;
  let snapshots = 0, renameAfterRead = false;
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    const result = original.call(this, options);
    // Exclude isolatedGit's separate config.worktree location check.
    if (options.args.includes('rev-parse') && !options.args.includes('--git-path')) {
      snapshots++;
      if (renameAfterRead) {
        renameAfterRead = false;
        this.once('exit', () => execFileSync('git', ['-C', main, 'branch', '-m', 'renamed']));
      }
    }
    return result;
  });
  const proof = await inspect();
  assert.equal(snapshots, 2);
  renameAfterRead = true;
  await assert.rejects(inspect(), /CURRENT_CHECKOUT_IDENTITY_CHANGED/);
  assert.equal((await inspect()).branchRef, 'refs/heads/renamed');
  assert.notEqual(proof.branchRef, 'refs/heads/renamed');
  execFileSync('git', ['-C', main, 'checkout', '-q', '--detach']);
  assert.equal((await inspect()).branchRef, null);
});

test('checkout metadata growth is refused without an unbounded read', async t => {
  const f = await fixture(t);
  const gitFile = path.join(f.linked, '.git');
  const probe = await open(gitFile, 'r');
  const expected = await probe.stat({ bigint: true });
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const originalRead = prototype.read, originalReadFile = prototype.readFile;
  let injected = false, totalRead = 0;
  const grow = async handle => {
    const info = await handle.stat({ bigint: true });
    if (info.dev !== expected.dev || info.ino !== expected.ino) return false;
    if (!injected) {
      injected = true;
      await appendFile(gitFile, Buffer.alloc(2 * 1024 * 1024, 0x61));
    }
    return true;
  };
  prototype.read = async function(...args) {
    const target = await grow(this);
    const result = await originalRead.apply(this, args);
    if (target) totalRead += result.bytesRead;
    return result;
  };
  prototype.readFile = async function(...args) {
    const target = await grow(this);
    const result = await originalReadFile.apply(this, args);
    if (target) totalRead += Buffer.byteLength(result);
    return result;
  };
  try {
    await assert.rejects(inspectCurrentCheckout({ checkoutPath: f.linked, headCommit: f.head, writerId: 'fixture' }),
      /CURRENT_CHECKOUT_GIT_ENTRY_CHANGED/u);
    assert.equal(injected, true);
    assert.ok(totalRead <= 16385, `read ${totalRead} bytes from growing metadata`);
  } finally {
    prototype.read = originalRead;
    prototype.readFile = originalReadFile;
  }
});

test('checkout metadata replaced by a FIFO is rejected without blocking', async t => {
  const f = await fixture(t);
  const moduleUrl = new URL('./host-current-checkout-target.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { spawnSync } from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const [checkoutPath, headCommit] = process.argv.slice(1);
    const gitFile = path.join(checkoutPath, '.git'), saved = gitFile + '.fixture-saved';
    const originalOpen = fs.promises.open;
    let swapped = false;
    fs.promises.open = async function(file, ...args) {
      if (!swapped && file === gitFile) {
        swapped = true;
        fs.renameSync(gitFile, saved);
        const made = spawnSync('/usr/bin/mkfifo', [gitFile]);
        assert.equal(made.status, 0, String(made.stderr));
      }
      return originalOpen.call(this, file, ...args);
    };
    syncBuiltinESMExports();
    try {
      const { inspectCurrentCheckout } = await import(${JSON.stringify(moduleUrl)});
      await assert.rejects(inspectCurrentCheckout({ checkoutPath, headCommit, writerId: 'fixture' }),
        /CURRENT_CHECKOUT_GIT_ENTRY_CHANGED/u);
      assert.equal(swapped, true);
      process.stdout.write('rejected\\n');
    } finally {
      if (swapped) { fs.unlinkSync(gitFile); fs.renameSync(saved, gitFile); }
    }
  `;
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.linked, f.head],
    { encoding: 'utf8', timeout: 4000, maxBuffer: 64 * 1024 });
  assert.equal(probe.status, 0, `checkout metadata probe failed: ${probe.error?.code ?? probe.stderr}`);
  assert.equal(probe.stdout, 'rejected\n');
});

test('physical checkout observations share a key across path aliases without granting authority', async t => {
  const f = await fixture(t);
  const alias = path.join(f.root, 'linked-alias');
  await symlink(f.linked, alias);
  const { openPhysicalCheckoutObservation } = await import('./host-current-checkout-target.mjs');
  assert.equal(typeof openPhysicalCheckoutObservation, 'function');
  const first = await openPhysicalCheckoutObservation({ checkoutPath: f.linked, headCommit: f.head, writerId: 'fixture' });
  const second = await openPhysicalCheckoutObservation({ checkoutPath: alias, headCommit: f.head, writerId: 'fixture' });
  const main = await openPhysicalCheckoutObservation({ checkoutPath: f.main, headCommit: f.head, writerId: 'fixture' });
  try {
    assert.equal(first.observation.physicalKey, second.observation.physicalKey);
    assert.notEqual(first.observation.physicalKey, main.observation.physicalKey,
      'different worktrees sharing Git metadata must not share a physical target key');
    assert.equal(first.observation.git.commonDirectoryIdentity, main.observation.git.commonDirectoryIdentity);
    assert.equal(first.observation.git.commonDirectoryMountId, main.observation.git.commonDirectoryMountId);
    assert.match(first.observation.git.directoryMountId, /^[0-9]+$/u);
    assert.equal(first.observation.authority, false);
    assert.equal(first.observation.continuousStability, false);
    await first.revalidate(); await second.revalidate(); await main.revalidate();
  } finally { await Promise.all([first.close(), second.close(), main.close()]); }
  await assert.rejects(first.revalidate(), /CURRENT_CHECKOUT_OBSERVATION_CLOSED/u);
});

test('physical checkout observations refuse target or Git metadata replacement', async t => {
  const f = await fixture(t);
  const { openPhysicalCheckoutObservation } = await import('./host-current-checkout-target.mjs');
  assert.equal(typeof openPhysicalCheckoutObservation, 'function');
  let lease = await openPhysicalCheckoutObservation({ checkoutPath: f.linked, headCommit: f.head, writerId: 'fixture' });
  try {
    const gitFile = path.join(f.linked, '.git'), savedGitFile = path.join(f.linked, '.git-saved');
    const content = await readFile(gitFile);
    await rename(gitFile, savedGitFile); await writeFile(gitFile, content);
    await assert.rejects(lease.revalidate(), /CURRENT_CHECKOUT_PHYSICAL_VIEW_CHANGED/u);
    await rm(gitFile); await rename(savedGitFile, gitFile);
    await assert.rejects(lease.revalidate(), /CURRENT_CHECKOUT_PHYSICAL_VIEW_CHANGED/u);
    await lease.close();
    lease = await openPhysicalCheckoutObservation({ checkoutPath: f.linked, headCommit: f.head, writerId: 'fixture' });
    await lease.revalidate();
    const moved = path.join(f.root, 'linked-moved');
    await rename(f.linked, moved); await mkdir(f.linked);
    try { await assert.rejects(lease.revalidate(), /CURRENT_CHECKOUT_PHYSICAL_VIEW_CHANGED/u); }
    finally { await rm(f.linked, { recursive: true }); await rename(moved, f.linked); }
  } finally { await lease.close(); }
});

test('physical checkout observations do not claim continuous stability after rename and restore', async t => {
  const f = await fixture(t);
  const { openPhysicalCheckoutObservation } = await import('./host-current-checkout-target.mjs');
  const lease = await openPhysicalCheckoutObservation({ checkoutPath: f.main, headCommit: f.head, writerId: 'fixture' });
  try {
    const moved = path.join(f.root, 'main-moved');
    await rename(f.main, moved); await rename(moved, f.main);
    assert.equal((await lease.revalidate()).continuousStability, false,
      'matching endpoint identities are not evidence of an unchanged interval');
  } finally { await lease.close(); }
});

test('physical checkout observations match distinct bind aliases in one mount view', async t => {
  const f = await fixture(t);
  // User-namespace root maps to this fixture owner. The private Git copy lets
  // the real host-Git ownership check run in that namespace without granting
  // host root or modifying the installed Git executable.
  const git = path.join(f.root, 'fixture-git');
  await copyFile('/usr/bin/git', git); await chmod(git, 0o555);
  const script = `import {openPhysicalCheckoutObservation as open} from '/repo/linux-features/acp-task-ui/host-current-checkout-target.mjs';
    const [a,b]=await Promise.all(['/first','/second'].map(checkoutPath=>open({checkoutPath,headCommit:process.argv[1],writerId:'fixture'})));
    try { await a.revalidate();await b.revalidate();console.log(JSON.stringify({sameKey:a.observation.physicalKey===b.observation.physicalKey,
      sameRoot:a.observation.rootIdentity===b.observation.rootIdentity,
      distinctMounts:a.observation.context.mountId!==b.observation.context.mountId,
      distinctGitMounts:a.observation.git.directoryMountId!==b.observation.git.directoryMountId,
      sameNamespace:a.observation.context.mountNamespaceIdentity===b.observation.context.mountNamespaceIdentity})); }
    finally {await Promise.all([a.close(),b.close()]);}`;
  const output = execFileSync('/usr/bin/bwrap', ['--die-with-parent', '--unshare-user', '--uid', '0', '--gid', '0',
    '--unshare-pid', '--unshare-net', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
    '--ro-bind', git, '/usr/bin/git', '--ro-bind', sourceRoot, '/repo',
    '--bind', f.main, '/first', '--bind', f.main, '/second', '--setenv', 'HOME', '/', '--chdir', '/', '--',
    '/usr/bin/node', '--input-type=module', '-e', script, f.head],
  { encoding: 'utf8', timeout: 30000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  assert.deepEqual(JSON.parse(output), { sameKey: true, sameRoot: true, distinctMounts: true,
    distinctGitMounts: true, sameNamespace: true });
});

test('current checkout refuses writable hard-link and metadata symlink aliases', async t => {
  const f = await fixture(t);
  for (const checkoutPath of [f.main, f.linked]) {
    const alias = path.join(checkoutPath, 'config-alias');
    await link(path.join(f.main, '.git', 'config'), alias);
    await assert.rejects(inspectCurrentCheckout({ checkoutPath, headCommit: f.head, writerId: 'fixture' }),
      /WRITABLE_ALIAS_UNSAFE/);
    await rm(alias);
  }
  const config = path.join(f.main, '.git', 'config'), moved = path.join(f.main, 'config-alias');
  await rename(config, moved);
  await symlink('../config-alias', config);
  await assert.rejects(inspectCurrentCheckout({ checkoutPath: f.main, headCommit: f.head, writerId: 'fixture' }),
    /GIT_ALIAS_UNSAFE/);
});

test('checkout inspection rejects an alias introduced after an earlier proof', async t => {
  const f = await fixture(t);
  const input = { checkoutPath: f.linked, headCommit: f.head, writerId: 'fixture' };
  await inspectCurrentCheckout(input);
  await link(path.join(f.main, '.git', 'config'), path.join(f.linked, 'new-config-alias'));
  await assert.rejects(inspectCurrentCheckout(input), /WRITABLE_ALIAS_UNSAFE/);
});

test('sandboxed checkout permits all-local hard links and refuses links outside the writable tree', async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.main, 'target'));
  await link(path.join(f.main, 'tracked'), path.join(f.main, 'target', 'cache-entry'));
  const input = { checkoutPath: f.main, headCommit: f.head, writerId: 'fixture' };
  await inspectCurrentCheckout(input);
  await link(path.join(f.main, 'tracked'), path.join(f.root, 'outside-cache-entry'));
  await assert.rejects(inspectCurrentCheckout(input), /WRITABLE_ALIAS_UNSAFE/);
  const trusted = await inspectCurrentCheckout(input, { trustedFullHost: true });
  assert.equal(trusted.headCommit, f.head);
  await assert.rejects(inspectCurrentCheckout({ ...input, headCommit: '0'.repeat(40) },
    { trustedFullHost: true }), /HEAD_CHANGED/);
});

test('current checkout distinguishes ordinary and linked Git metadata and refuses changed bindings', async t => {
  const f = await fixture(t);
  const main = await inspectCurrentCheckout({ checkoutPath: f.main, headCommit: f.head, writerId: 'fixture' });
  const linked = await inspectCurrentCheckout({ checkoutPath: f.linked, headCommit: f.head, writerId: 'fixture' });
  assert.equal(main.linkedWorktree, false); assert.equal(linked.linkedWorktree, true);
  assert.equal(linked.gitCommonDirectory, path.join(f.main, '.git'));
  assert.match(linked.gitEntrySha256, /^[a-f0-9]{64}$/);
  const args = currentCheckoutMountArgs({ target: f.linked, projectRoot: f.linked, checkoutWriterProof: linked });
  assert.ok(args.some((value, index) => value === '--ro-bind' && args[index + 1] === linked.gitCommonDirectory && args[index + 2] === linked.gitCommonDirectory));
  assert.deepEqual(agyWriteTargetArgs({ targetMode: 'current-branch', target: f.linked, projectRoot: f.linked, checkoutWriterProof: linked }), args);
  const codex = codexSandboxArgs({ root: '/cli', node: '/node', auth: '/auth' }, ['/bin/true'], null,
    { targetMode: 'current-branch', target: f.linked, projectRoot: f.linked, checkoutWriterProof: linked });
  assert.ok(codex.some((value, index) => value === '--ro-bind' && codex[index + 1] === linked.gitCommonDirectory && codex[index + 2] === linked.gitCommonDirectory));
  const claude = composeClaudeSandboxArgs({ root: '/cli', node: '/node', cli: '/claude', credential: '/auth' }, ['/bin/true'],
    { targetMode: 'current-branch', target: f.linked, projectRoot: f.linked, checkoutWriterProof: linked });
  assert.ok(claude.some((value, index) => value === '--ro-bind' && claude[index + 1] === linked.gitCommonDirectory && claude[index + 2] === linked.gitCommonDirectory));
  const direct = { targetMode: 'current-branch', target: f.linked, projectRoot: f.linked, checkoutWriterProof: linked };
  const pi = piSandboxArgs({ adapterRoot: '/a', piRoot: '/p', node: '/n', launcher: '/l/pi-rpc-launcher.mjs' },
    '/run', PI_ROLES.xai, f.linked, true, false, direct);
  assert.ok(pi.some((value, index) => value === '--ro-bind' && pi[index + 1] === linked.gitCommonDirectory && pi[index + 2] === linked.gitCommonDirectory));
  assert.throws(() => piSandboxArgs({}, '/run', PI_ROLES.xai, f.linked, false, false, direct), /TARGET_INVALID/);
  const muse = museSandboxArgs({ museBin: '/muse', node: '/node', agent: '/acp/muse-acp-agent.mjs', sdkDir: '/sdk' },
    '/run', f.linked, { museSha256: 'a'.repeat(64), effort: 'high', writable: true, directOptions: direct });
  assert.ok(muse.some((value, index) => value === '--ro-bind' && muse[index + 1] === linked.gitCommonDirectory && muse[index + 2] === linked.gitCommonDirectory));
  assert.ok(muse.some((value, index) => value === 'MUSE_ACP_TARGET_MODE' && muse[index + 1] === 'current-branch'));
  assert.throws(() => museSandboxArgs({}, '/run', f.linked, { writable: false, directOptions: direct }), /TARGET_INVALID/);
  const grok = composeGrokSandboxArgs({ cli: '/grok' }, 'grok-4.7', 'high', '/run', direct);
  assert.ok(grok.some((value, index) => value === '--ro-bind' && grok[index + 1] === linked.gitCommonDirectory && grok[index + 2] === linked.gitCommonDirectory));
  assert.match(grokAcpConfig('grok-4.7', 'current-branch'), /ask = .*Bash/);
  for (const other of [deepSeekSandboxArgs({ cliRoot: '/cli', node: '/node', socat: '/usr/bin/socat' }, '/run', direct),
    mcodeSandboxArgs({ cliRoot: '/cli', node: '/node', socat: '/usr/bin/socat' }, '/run', direct),
    qwenSandboxArgs({ cliRoot: '/cli', node: '/node' }, '/run', { ...direct, guestToken: 'a'.repeat(64) }),
    mimoSandboxArgs('/cli', '/run', f.linked, direct)])
    assert.ok(other.some((value, index) => value === '--ro-bind' && other[index + 1] === linked.gitCommonDirectory && other[index + 2] === linked.gitCommonDirectory));
  assert.throws(() => currentCheckoutMountArgs({ target: f.main, projectRoot: f.main, checkoutWriterProof: linked }), /TARGET_INVALID/);
  for (const reserved of ['/opt', '/agy-bridge', '/config', '/data', '/state', '/cache', '/run', '/sys']) {
    const common = path.join(reserved, 'repo.git');
    assert.throws(() => currentCheckoutMountArgs({ ...direct, checkoutWriterProof: { ...linked,
      gitCommonDirectory: common, gitDirectory: path.join(common, 'worktrees', 'checkout') } }), /LAYOUT_UNSUPPORTED/);
  }
  for (const common of [path.join(f.linked, 'nested.git'), path.dirname(f.linked)])
    assert.throws(() => currentCheckoutMountArgs({ ...direct, checkoutWriterProof: { ...linked,
      gitCommonDirectory: common, gitDirectory: path.join(common, 'worktrees', 'checkout') } }), /LAYOUT_UNSUPPORTED/);
  await assert.rejects(verifyCurrentCheckoutForLaunch(direct), /AUTHORIZATION_CHANGED/);
  await assert.rejects(verifyCurrentCheckoutForLaunch({ ...direct, verifyCurrentCheckout: async () => ({ ...linked, headCommit: '0'.repeat(40) }) }), /AUTHORIZATION_CHANGED/);
  await verifyCurrentCheckoutForLaunch({ ...direct, verifyCurrentCheckout: async () => linked });
  await assert.rejects(inspectCurrentCheckout({ checkoutPath: f.linked, headCommit: '0'.repeat(40), writerId: 'fixture' }), /HEAD_CHANGED/);
  await writeFile(path.join(f.linked, '.git'), 'gitdir: /outside\n');
  await assert.rejects(inspectCurrentCheckout({ checkoutPath: f.linked, headCommit: f.head, writerId: 'fixture' }));
});

test('linked checkout mount preserves dirty work, exposes Git metadata read-only, and attests the exact source', async t => {
  const f = await fixture(t);
  const proof = await inspectCurrentCheckout({ checkoutPath: f.linked, headCommit: f.head, writerId: 'fixture' });
  const workspace = currentCheckoutMountArgs({ target: f.linked, projectRoot: f.linked, checkoutWriterProof: proof });
  const script = 'set -eu; GIT_OPTIONAL_LOCKS=0 git -c safe.directory=/workspace rev-parse HEAD; printf work > added; ' +
    'if (printf forbidden > .git) 2>/dev/null; then exit 42; fi; ' +
    'if (mkdir "$1/forbidden") 2>/dev/null; then exit 43; fi; echo READY; read finish';
  const child = spawn('bwrap', ['--die-with-parent', '--unshare-user', '--unshare-pid', '--unshare-net',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', ...workspace,
    '--chdir', '/workspace', '/bin/sh', '-c', script, 'fixture', proof.gitCommonDirectory],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'exit'); let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { errors += chunk; });
  try {
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('sandbox readiness timed out: ' + errors)), 5000);
      child.stdout.on('data', () => { if (output.includes('READY')) { clearTimeout(timer); resolve(); } });
      child.once('exit', code => { clearTimeout(timer); reject(Error(`sandbox exited ${code}: ${errors}`)); });
    });
    await ready;
    await attestProjectMount(child.pid, f.linked, { writable: true, currentCheckout: proof });
    assert.match(output, new RegExp(f.head));
    assert.equal(await readFile(path.join(f.linked, 'tracked'), 'utf8'), 'existing dirty content');
    assert.equal(await readFile(path.join(f.linked, 'added'), 'utf8'), 'work');
  } finally {
    child.stdin.end('done\n'); const [code] = await done; assert.equal(code, 0, errors);
  }
});

test('inspectCheckoutCustody proves clean, scope-separated, conflicting dirty, stale HEAD, and plain assigned folders', async t => {
  const dir = await mkdtemp(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tmp-custody-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
  await writeFile(path.join(repo, 'other.txt'), 'initial\n');
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  const head = git('rev-parse', 'HEAD');
  const proof = await inspectCurrentCheckout({ checkoutPath: repo, headCommit: head, writerId: 'writer-1' });

  // 1. Clean Git checkout -> dirty: [], reversible: true, scopeIsolated: true.
  const clean = await inspectCheckoutCustody({ checkoutPath: repo, proof });
  assert.equal(clean.ok, true);
  assert.equal(clean.stale, false);
  assert.deepEqual(clean.dirty, []);
  assert.equal(clean.recovery.reversible, true);
  assert.equal(clean.recovery.headCommit, head);

  // 2. Dirty file outside explicit writeScope -> separated: true, reversible: true.
  await writeFile(path.join(repo, 'other.txt'), 'owner dirty outside scope\n');
  const separated = await inspectCheckoutCustody({ checkoutPath: repo, proof, writeScope: { prefixes: ['src/'] } });
  assert.equal(separated.ok, true);
  assert.equal(separated.dirty.length, 1);
  assert.equal(separated.dirty[0].path, 'other.txt');
  assert.equal(separated.dirty[0].attribution, 'owner_baseline');
  assert.equal(separated.dirty[0].separated, true);
  assert.equal(separated.recovery.reversible, true);
  assert.equal(separated.recovery.scopeIsolated, true);

  // 3. Same dirty checkout without writeScope (unscoped) -> separated: false, reversible: false.
  const unscoped = await inspectCheckoutCustody({ checkoutPath: repo, proof });
  assert.equal(unscoped.ok, true);
  assert.equal(unscoped.dirty[0].separated, false);
  assert.equal(unscoped.recovery.reversible, false);

  // 4. Dirty file inside writeScope -> separated: false, reversible: false.
  await writeFile(path.join(repo, 'src', 'a.js'), 'owner dirty in scope\n');
  const conflict = await inspectCheckoutCustody({ checkoutPath: repo, proof, writeScope: { prefixes: ['src/'] } });
  assert.equal(conflict.ok, true);
  const inScope = conflict.dirty.find(item => item.path === 'src/a.js');
  assert.equal(inScope.separated, false);
  assert.equal(conflict.recovery.reversible, false);

  // 5. Moved HEAD makes proof stale -> ok: false, stale: true.
  git('add', 'other.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'advance');
  const stale = await inspectCheckoutCustody({ checkoutPath: repo, proof });
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);

  // 6. Plain assigned folder: empty is clean/reversible; non-empty unbacked is reversible: false.
  const plain = path.join(dir, 'plain');
  await mkdir(plain);
  const plainProof = await inspectPlainCheckout({ checkoutPath: plain, writerId: 'folder-writer-1' });
  const emptyPlain = await inspectCheckoutCustody({ checkoutPath: plain, proof: plainProof });
  assert.equal(emptyPlain.ok, true);
  assert.deepEqual(emptyPlain.dirty, []);
  assert.equal(emptyPlain.recovery.kind, 'empty_folder_baseline');
  assert.equal(emptyPlain.recovery.reversible, true);

  await writeFile(path.join(plain, 'notes.txt'), 'unbacked content\n');
  const nonEmptyPlain = await inspectCheckoutCustody({ checkoutPath: plain, proof: plainProof });
  assert.equal(nonEmptyPlain.ok, true);
  assert.equal(nonEmptyPlain.dirty.length, 1);
  assert.equal(nonEmptyPlain.dirty[0].separated, false);
  assert.equal(nonEmptyPlain.recovery.kind, 'plain_folder_unbacked');
  assert.equal(nonEmptyPlain.recovery.reversible, false);

  // 7. Missing/mismatched proof fails closed.
  const mismatched = await inspectCheckoutCustody({ checkoutPath: plain, proof });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.stale, true);
});

test('inspectCheckoutCustodySync revalidates proof identity, dirty scope, content, and stale HEAD without trusting a prior snapshot', async t => {
  const dir = await mkdtemp(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tmp-custody-sync-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
  await writeFile(path.join(repo, 'other.txt'), 'initial\n');
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  const head = git('rev-parse', 'HEAD');
  const proof = await inspectCurrentCheckout({ checkoutPath: repo, headCommit: head, writerId: 'sync-writer' });

  const clean = inspectCheckoutCustodySync({ checkoutPath: repo, proof });
  assert.equal(clean.ok, true);
  assert.equal(clean.stale, false);
  assert.deepEqual(clean.dirty, []);
  assert.equal(clean.recovery.reversible, true);

  // Scope separation is derived from live dirty files, not a cached list.
  await writeFile(path.join(repo, 'other.txt'), 'owner dirty outside scope\n');
  const separated = inspectCheckoutCustodySync({ checkoutPath: repo, proof, writeScope: { prefixes: ['src/'] } });
  assert.equal(separated.ok, true);
  assert.equal(separated.dirty.length, 1);
  assert.equal(separated.dirty[0].path, 'other.txt');
  assert.equal(separated.dirty[0].separated, true);
  assert.equal(separated.recovery.reversible, true);
  const unscoped = inspectCheckoutCustodySync({ checkoutPath: repo, proof });
  assert.equal(unscoped.dirty[0].separated, false);
  assert.equal(unscoped.recovery.reversible, false);

  // A file inside the declared scope conflicts; a malformed scope never proves separation.
  await writeFile(path.join(repo, 'src', 'a.js'), 'owner dirty inside scope\n');
  const conflict = inspectCheckoutCustodySync({ checkoutPath: repo, proof, writeScope: { prefixes: ['src/'] } });
  assert.equal(conflict.ok, true);
  assert.equal(conflict.dirty.find(item => item.path === 'src/a.js')?.separated, false);
  assert.equal(conflict.recovery.reversible, false);
  const malformed = inspectCheckoutCustodySync({ checkoutPath: repo, proof, writeScope: { prefixes: ['../escape'] } });
  assert.equal(malformed.ok, true);
  assert.equal(malformed.dirty.every(item => item.separated === false), true);
  assert.equal(malformed.recovery.reversible, false);

  // A proof for a different HEAD or checkout path fails closed before reading state.
  const forgedHead = inspectCheckoutCustodySync({ checkoutPath: repo, proof: { ...proof, headCommit: 'f'.repeat(head.length) } });
  assert.equal(forgedHead.ok, false);
  assert.equal(forgedHead.stale, true);
  const wrongPath = inspectCheckoutCustodySync({ checkoutPath: dir, proof });
  assert.equal(wrongPath.ok, false);
  assert.equal(wrongPath.stale, true);

  // HEAD drift makes the recorded proof stale.
  git('add', 'other.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'advance');
  const drifted = inspectCheckoutCustodySync({ checkoutPath: repo, proof });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.stale, true);
  assert.match(drifted.reason, /HEAD_CHANGED/u);

  // Plain assigned folder: empty is clean; unbacked files and empty directories are dirty.
  const plain = path.join(dir, 'plain');
  await mkdir(plain);
  const plainProof = await inspectPlainCheckout({ checkoutPath: plain, writerId: 'sync-folder-writer' });
  const emptyPlain = inspectCheckoutCustodySync({ checkoutPath: plain, proof: plainProof });
  assert.equal(emptyPlain.ok, true);
  assert.deepEqual(emptyPlain.dirty, []);
  assert.equal(emptyPlain.recovery.reversible, true);
  await writeFile(path.join(plain, 'notes.txt'), 'unbacked\n');
  await mkdir(path.join(plain, 'empty-dir'));
  const nonEmptyPlain = inspectCheckoutCustodySync({ checkoutPath: plain, proof: plainProof });
  assert.equal(nonEmptyPlain.ok, true);
  assert.equal(nonEmptyPlain.dirty.some(item => item.path === 'notes.txt'), true);
  assert.equal(nonEmptyPlain.dirty.some(item => item.path.startsWith('empty-dir')), true);
  assert.equal(nonEmptyPlain.recovery.reversible, false);
});

async function ignoredFixture(t, label) {
  const dir = await mkdtemp(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', `tmp-custody-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
  await writeFile(path.join(repo, '.gitignore'), '*.local\n');
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  const head = git('rev-parse', 'HEAD');
  const proof = await inspectCurrentCheckout({ checkoutPath: repo, headCommit: head, writerId: `writer-${label}` });
  return { repo, git, proof };
}

test('an ignored file the write scope covers is unbacked owner data, in both the async and the sync inspection', async t => {
  const { repo, git, proof } = await ignoredFixture(t, 'ignored');
  const scope = { prefixes: ['src'], ignoredPrefixes: ['src'] };
  const both = async writeScope => [
    await inspectCheckoutCustody({ checkoutPath: repo, proof, writeScope }),
    inspectCheckoutCustodySync({ checkoutPath: repo, proof, writeScope }),
  ];

  // Nothing ignored yet: the covered scope reads clean and reversible.
  for (const result of await both(scope)) {
    assert.equal(result.ok, true);
    assert.deepEqual(result.dirty, []);
    assert.equal(result.recovery.reversible, true);
  }

  // Git reports a clean status while an ignored owner file sits inside the covered scope.
  await writeFile(path.join(repo, 'src', 'owner.local'), 'unbacked\n');
  assert.equal(git('status', '--porcelain'), '');
  for (const result of await both(scope)) {
    assert.equal(result.ok, true);
    const entry = result.dirty.find(item => item.path === 'src/owner.local');
    assert.ok(entry, 'the ignored file is part of the custody inventory');
    assert.equal(entry.separated, false);
    assert.equal(result.recovery.reversible, false);
  }

  // The same file with a scope that does not cover ignored paths, or lies elsewhere, is not counted.
  for (const result of await both({ prefixes: ['src'] })) {
    assert.deepEqual(result.dirty, []);
    assert.equal(result.recovery.reversible, true);
  }
  for (const result of await both({ prefixes: ['docs'], ignoredPrefixes: ['docs'] })) {
    assert.deepEqual(result.dirty, []);
    assert.equal(result.recovery.reversible, true);
  }

  // An ignored path outside the covered scope never conflicts; an unreadable coverage list holds.
  await writeFile(path.join(repo, 'outside.local'), 'owner data elsewhere\n');
  await rm(path.join(repo, 'src', 'owner.local'));
  for (const result of await both(scope)) assert.deepEqual(result.dirty, []);
  for (const bad of [{ prefixes: ['src'], ignoredPrefixes: ['../escape'] }, { prefixes: ['src'], ignoredPrefixes: 'src' }]) {
    for (const result of await both(bad)) {
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'ignored_scope_invalid');
    }
  }
});

test('custody reads file content only where a baseline compares it and stops when the aggregate budget is spent', async t => {
  const { repo, proof } = await ignoredFixture(t, 'budget');
  await writeFile(path.join(repo, 'src', 'a.js'), 'owner dirty content that is larger than the budget\n');

  // With no baseline there is nothing to compare a digest to, so a zero budget still succeeds.
  const unbaselined = await inspectCheckoutCustody({ checkoutPath: repo, proof, maxDigestBytes: 0 });
  assert.equal(unbaselined.ok, true);
  const unbaselinedSync = inspectCheckoutCustodySync({ checkoutPath: repo, proof, maxDigestBytes: 0 });
  assert.equal(unbaselinedSync.ok, true);

  // A baseline needs the digests, and an exhausted budget is an incomplete inventory that holds.
  const baselineEntries = [];
  const bounded = await inspectCheckoutCustody({ checkoutPath: repo, proof, baselineEntries, maxDigestBytes: 8 });
  assert.equal(bounded.ok, false);
  assert.equal(bounded.reason, 'dirty_inventory_work_exceeded');
  assert.equal(bounded.stale, false);
  const boundedSync = inspectCheckoutCustodySync({ checkoutPath: repo, proof, baselineEntries, maxDigestBytes: 8 });
  assert.equal(boundedSync.ok, false);
  assert.equal(boundedSync.reason, 'dirty_inventory_work_exceeded');

  // The default budget is ample for ordinary content.
  const ample = await inspectCheckoutCustody({ checkoutPath: repo, proof, baselineEntries });
  assert.equal(ample.ok, true);
});

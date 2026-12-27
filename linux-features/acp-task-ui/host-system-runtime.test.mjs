import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertSandboxRootExcludesHome, isTrustedSystemBubblewrap, isTrustedSystemBubblewrapSync, resolveSystemExecutable, systemFileDigest } from './host-system-runtime.mjs';
import { inspectSystemClaude } from './host-claude-system.mjs';
import { inspectSystemCodex } from './host-codex-system.mjs';
import { describeOpenCodeCandidate } from './host-opencode-candidate.mjs';
import { describeMimoCandidate } from './host-mimo-candidate.mjs';
import { resolveProjectSocat } from '../../scripts/acp/opencode-shell-broker.mjs';

test('OpenCode npm launcher wins over Desktop system directories but respects an explicit CLI', async t => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'opencode-desktop-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const prefix = path.join(home, '.local/share/opencode-cli/npm');
  const cli = path.join(prefix, 'lib/node_modules/@opencode/cli/bin/opencode.exe');
  const bin = path.join(prefix, 'bin/opencode');
  const alias = path.join(home, '.local/bin/opencode');
  const custom = path.join(home, 'custom/opencode');
  for (const file of [cli, bin, alias, custom]) await mkdir(path.dirname(file), { recursive: true });
  for (const file of [cli, custom]) await writeFile(file, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await symlink(cli, bin);
  await symlink(bin, alias);
  const resolve = PATH => resolveSystemExecutable('opencode', { home, env: { PATH } });
  assert.equal(await resolve('/usr/bin:/bin'), cli);
  assert.equal(await resolve('/bin:/usr/bin'), cli);
  assert.equal(await resolve(path.dirname(custom) + ':/usr/bin'), custom);
});

test('system executable resolution follows a user installation and observes upgrades', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'system-acp-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'); await mkdir(bin);
  const first = path.join(bin, 'tool-v1'), second = path.join(bin, 'tool-v2'), link = path.join(bin, 'fixture-acp-tool');
  await writeFile(first, 'first', { mode: 0o755 }); await writeFile(second, 'second', { mode: 0o755 });
  await symlink(first, link);
  const options = { home, env: { PATH: bin } };
  assert.equal(await resolveSystemExecutable('fixture-acp-tool', options), first);
  const digest = await systemFileDigest(first);
  assert.match(digest, /^[a-f0-9]{64}$/);
  await rm(link); await symlink(second, link);
  assert.equal(await resolveSystemExecutable('fixture-acp-tool', options), second);
  const secondDigest = await systemFileDigest(second);
  assert.notEqual(secondDigest, digest);
  await writeFile(second, 'modified', { mode: 0o755 });
  assert.notEqual(await systemFileDigest(second), secondDigest);
  assert.equal(await readFile(first, 'utf8'), 'first');
  await chmod(second, 0o644);
  await assert.rejects(resolveSystemExecutable('fixture-acp-tool', options), /not found/);
});

test('system digests reject FIFOs without waiting for a writer', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'system-fifo-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fifo = path.join(root, 'pipe');
  execFileSync('/usr/bin/mkfifo', [fifo]);
  await assert.rejects(systemFileDigest(fifo), /SYSTEM_EXECUTABLE_NOT_REGULAR/);
});

test('system digests preserve binary content across buffered and streamed reads', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'system-digest-bytes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all([
    ['empty', Buffer.alloc(0)], ['small', Buffer.from([0, 255, 17, 0, 128])],
    ['medium', Buffer.alloc(256 * 1024 + 17, 0x3c)],
    ['large', Buffer.alloc(1024 * 1024 + 1, 0xa5)],
  ].map(async ([name, content]) => {
    const file = path.join(root, name);
    await writeFile(file, content);
    const expected = createHash('sha256').update(content).digest('hex');
    assert.equal(await systemFileDigest(file, { snapshot: await lstat(file) }), expected);
    assert.equal(await systemFileDigest(file), expected);
  }));
});

test('system executable discovery does not execute a writable mise shim', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'system-acp-mise-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'); await mkdir(bin);
  const marker = path.join(home, 'executed');
  const mise = path.join(bin, 'mise'); await writeFile(mise, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  await symlink(mise, path.join(bin, 'fixture-mise-tool'));
  await assert.rejects(resolveSystemExecutable('fixture-mise-tool', { home, env: { PATH: bin } }), /not found/);
  await assert.rejects(access(marker), { code: 'ENOENT' });
  const installed = path.join(home, '.local/share/mise/installs/fixture/1.0/bin');
  await mkdir(installed, { recursive: true });
  const executable = path.join(installed, 'fixture-mise-tool');
  await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(await resolveSystemExecutable('fixture-mise-tool', { home, env: { PATH: bin } }), executable);
  await assert.rejects(access(marker), { code: 'ENOENT' });
  const other = path.join(home, '.local/share/mise/installs/fixture/2.0/bin');
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, 'fixture-mise-tool'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await assert.rejects(resolveSystemExecutable('fixture-mise-tool', { home, env: { PATH: bin } }),
    { code: 'SYSTEM_EXECUTABLE_AMBIGUOUS' });
});

test('OpenCode discovers an unambiguous mise Node npm binary without a shim on Desktop PATH', async t => {
  const arch = { x64: 'x64', arm64: 'arm64' }[process.arch];
  if (!arch) return t.skip('OpenCode native package fixture requires a supported architecture');
  const home = await mkdtemp(path.join(os.tmpdir(), 'system-opencode-mise-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin' };
  const resolve = () => resolveSystemExecutable('opencode', { home, env });
  if (await resolve().catch(() => null)) return t.skip('A system OpenCode launcher takes precedence');
  const shim = path.join(home, '.local/share/mise/shims/opencode');
  await mkdir(path.dirname(shim), { recursive: true });
  await writeFile(shim, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(resolve(), /not found/);
  await rm(shim);
  const installs = path.join(home, '.local/share/mise/installs/node');
  const packageName = '@opencode/cli-linux-' + arch;
  async function install(version) {
    const prefix = path.join(installs, version);
    const packageDir = path.join(prefix, 'lib/node_modules', packageName);
    const executable = path.join(packageDir, 'bin/opencode');
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: packageName, version: '2.4.4' }));
    await writeFile(executable, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await mkdir(path.join(prefix, 'bin'));
    await symlink(executable, path.join(prefix, 'bin/opencode'));
    return executable;
  }

  const otherPrefix = path.join(installs, '22.12.0');
  const unrelated = path.join(otherPrefix, 'bin/opencode');
  await mkdir(path.dirname(unrelated), { recursive: true });
  await writeFile(unrelated, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(resolve(), /not found/);
  const first = await install('24.18.0');
  await symlink('24.18.0', path.join(installs, 'latest'));
  assert.equal(await resolve(), first);
  assert.equal((await describeOpenCodeCandidate({ home, env })).cliInstalledVersion, '2.4.4');

  const second = await install('25.0.0');
  await assert.rejects(resolve(), { code: 'SYSTEM_EXECUTABLE_AMBIGUOUS' });
  assert.match((await describeOpenCodeCandidate({ home, env })).reason, /Multiple OpenCode installations match/);
  const localBin = path.join(home, '.local/bin');
  await mkdir(localBin, { recursive: true });
  await symlink(second, path.join(localBin, 'opencode'));
  assert.equal(await resolve(), second);
});

test('confined adapter roots cannot expose the home directory, including through symlinks', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'system-home-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), alias = path.join(root, 'alias');
  await mkdir(home); await symlink(home, alias);
  await assert.rejects(assertSandboxRootExcludesHome(root, alias, 'Agent'), /contains the home directory/);
  await assert.rejects(assertSandboxRootExcludesHome(home, alias, 'Agent'), /contains the home directory/);
  const safe = path.join(home, 'dedicated'); await mkdir(safe);
  await assertSandboxRootExcludesHome(safe, alias, 'Agent');
});

test('Claude and Codex can locate home-rooted installations while mounting only their modules', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'system-home-adapter-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), marker = path.join(home, 'executed'); await mkdir(bin);
  for (const [name, pkg, cli] of [['claude-agent-acp', 'claude-agent-acp', 'claude'],
    ['codex-acp', 'codex-acp', 'codex']]) {
    const directory = path.join(home, 'node_modules', '@agentclientprotocol', pkg);
    await mkdir(path.join(directory, 'dist'), { recursive: true });
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({name:`@agentclientprotocol/${pkg}`}));
    const entry = path.join(directory, 'dist/index.js');
    await writeFile(entry, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await symlink(entry, path.join(bin, name));
    if (cli === 'codex') {
      const platformName = process.arch === 'arm64' ? 'codex-linux-arm64' : 'codex-linux-x64';
      const target = process.arch === 'arm64' ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl';
      const pkg = path.join(home, 'node_modules/@openai/codex'), platform = path.join(home, 'node_modules/@openai', platformName);
      await mkdir(path.join(pkg, 'bin'), { recursive: true });
      await mkdir(path.join(platform, 'vendor', target, 'bin'), { recursive: true });
      await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '1.2.3' }));
      await writeFile(path.join(platform, 'package.json'), JSON.stringify({ name: '@openai/' + platformName }));
      await writeFile(path.join(pkg, 'bin/codex.js'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      await symlink('/usr/bin/true', path.join(platform, 'vendor', target, 'bin/codex'));
      await symlink(path.join(pkg, 'bin/codex.js'), path.join(bin, cli));
    } else await writeFile(path.join(bin, cli), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  }
  const options = { home, env: { PATH: `${bin}:/usr/bin:/bin` } };
  for (const inspect of [inspectSystemClaude, inspectSystemCodex])
    assert.equal((await inspect(options)).root, home);
  await assert.rejects(access(marker), { code: 'ENOENT' }, 'inventory must not execute either system CLI');
});

test('MiMo presence discovery never executes the installed binary', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mimo-presence-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), marker = path.join(home, 'executed'); await mkdir(bin);
  await writeFile(path.join(bin, 'mimo'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  const result = await describeMimoCandidate({ home, env: { PATH: bin } });
  assert.equal(result.status, 'not-ready');
  assert.equal(result.cliInstalledVersion, null);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('a writable PATH entry cannot impersonate the system sandbox', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'system-bwrap-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'); await mkdir(bin);
  const fake = path.join(bin, 'bwrap');
  await writeFile(fake, '#!/bin/sh\nprintf isolated\n', { mode: 0o755 });
  assert.equal(await isTrustedSystemBubblewrap(fake), false);
  assert.equal(isTrustedSystemBubblewrapSync(fake), false);
  const system = await realpath('/usr/bin/bwrap').catch(() => null);
  if (!system || !await isTrustedSystemBubblewrap(system)) {
    await assert.rejects(resolveSystemExecutable('bwrap', { home, env: { PATH: bin } }), /not found/);
    return;
  }
  assert.equal(await resolveSystemExecutable('bwrap', { home, env: { PATH: bin } }), system);
  assert.equal(isTrustedSystemBubblewrapSync(system), true);
  await rm(fake); await symlink(system, fake);
  assert.equal(await resolveSystemExecutable('bwrap', { home, env: { PATH: bin } }), system);
});

test('a writable socat cannot replace the system bridge helper', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'system-socat-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'); await mkdir(bin);
  const fake = path.join(bin, 'socat'); await writeFile(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.notEqual(await resolveSystemExecutable('socat', { home, env: { PATH: bin } }), fake);
  await assert.rejects(resolveProjectSocat(fake), /ACP_PROJECT_SOCAT_UNAVAILABLE/);
});

test('trusted system helpers never execute a writable mise shim during resolution', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'system-helper-mise-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), marker = path.join(home, 'executed');
  await mkdir(bin);
  const shim = path.join(bin, 'mise');
  await writeFile(shim, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  await symlink(shim, path.join(bin, 'bwrap'));
  await symlink(shim, path.join(bin, 'sqlite3'));
  const options = { home, env: { PATH: bin } };
  await resolveSystemExecutable('bwrap', options).catch(() => {});
  await resolveSystemExecutable('sqlite3', { ...options, trustedSystem: true }).catch(() => {});
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('OpenCode version drift is reported without preventing runtime startup', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'system-opencode-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin'), pkg = path.join(home, 'package'), marker = path.join(home, 'executed');
  await mkdir(bin); await mkdir(pkg);
  await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@opencode/cli', version: '9.2.0' }));
  await writeFile(path.join(pkg, 'opencode'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  await symlink(path.join(pkg, 'opencode'), path.join(bin, 'opencode'));
  const result = await describeOpenCodeCandidate({ home, env: { PATH: bin } });
  assert.equal(result.cliInstalledVersion, '9.2.0');
  assert.equal(result.status, 'not-ready');
  assert.match(result.reason, /differs from the tested version/);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

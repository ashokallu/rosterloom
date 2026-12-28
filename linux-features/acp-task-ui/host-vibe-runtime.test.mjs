import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, chown, copyFile, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { VIBE_ACP_CLI_VERSION } from './host-vibe-catalog.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createProjectToolsTransport } from '../../scripts/acp/project-tools-transport.mjs';
import { inspectProjectToolDependencies } from '../../scripts/acp/project-tools.mjs';
import { inspectSystemVibe } from './host-vibe-system.mjs';
import {
  VIBE_CONNECT_AUTHORITIES, prepareVibeSessionHome, prepareVibeSessionHomeAt, removeVibeRunRoot, vibeSessionHomePath, vibeSessionHomesRoot, VIBE_READ_ROLE, VIBE_SOURCE_FILES, boundedFileOwnershipAllowed, captureVibeNamespace, createVibeRuntime,
  extractVibeSessionCatalog, openVibeSystemMounts,
  readBoundedJson, readLiveVibeSessionCatalog,
  settleVibeShutdown, startVibeNetworkBridge, trackVibeTransport,
  validateVibeCatalogSnapshot, vibeNetworkCommand, vibeRuntimeDigest, vibeSandboxArgs, vibeSourceDigest,
} from './host-vibe-runtime.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const hash = value => value.repeat(64);
const execFileAsync = promisify(execFile);

test('a user-installed Vibe mounts its entry and packages without exposing the shared user prefix', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-user-prefix-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const prefix = path.join(home, '.local'), bin = path.join(prefix, 'bin');
  const { stdout } = await execFileAsync('/usr/bin/python3', ['-c', 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")']);
  const site = path.join(prefix, 'lib', `python${stdout.trim()}`, 'site-packages');
  const secret = path.join(prefix, 'share', 'private', 'secret');
  await mkdir(bin, { recursive: true }); await mkdir(site, { recursive: true });
  await mkdir(path.dirname(secret), { recursive: true });
  await writeFile(secret, 'must not enter the sandbox');
  await writeFile(path.join(site, 'fixture_vibe.py'), 'value = "ready"\n');
  const entry = path.join(bin, 'vibe-acp');
  await writeFile(entry, `#!/usr/bin/python3\nimport os, fixture_vibe\nassert not os.path.exists(${JSON.stringify(secret)})\nprint(fixture_vibe.value)\n`, { mode: 0o755 });
  const system = await inspectSystemVibe({ home, env: { PATH: `${bin}:/usr/bin:/bin` } });
  assert.equal(system.root, prefix);
  assert.equal(system.mountPaths.includes(prefix), false);
  assert.ok(system.mountPaths.includes(site));
  const args = vibeSandboxArgs({ closureRoot: system.root, pythonRoot: system.pythonRoot,
    systemMounts: system.mountPaths, siteDirectories: system.siteDirectories,
    interpreterLinks: system.interpreterLinks, command: [entry] });
  const result = await execFileAsync('/usr/bin/bwrap', args, { timeout: 5000 });
  assert.equal(result.stdout.trim(), 'ready');
});

test('Vibe rejects a site-packages symlink to the owner home', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-site-symlink-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = path.join(home, '.local/bin'), lib = path.join(home, '.local/lib/python3.11');
  await mkdir(bin, { recursive: true }); await mkdir(lib, { recursive: true });
  await writeFile(path.join(bin, 'vibe-acp'), '#!/usr/bin/python3\n', { mode: 0o755 });
  await symlink(home, path.join(lib, 'site-packages'));
  await assert.rejects(inspectSystemVibe({ home, env: { PATH: bin } }), /VIBE_SYSTEM_MOUNT_NOT_CANONICAL/);
});

test('Vibe mounts the opened package directory even if its path is swapped', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-pinned-mount-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const site = path.join(home, 'site-packages'), moved = path.join(home, 'previous-site');
  await mkdir(site); await writeFile(path.join(site, 'fixture'), 'safe package');
  await writeFile(path.join(home, 'private'), 'must remain hidden');
  const mounts = await openVibeSystemMounts([site], home);
  try {
    await rename(site, moved); await symlink(home, site);
    const args = vibeSandboxArgs({ closureRoot: site, systemMounts: [site], pinnedSystemMounts: mounts.paths,
      command: ['/bin/sh', '-c', `cat '${site}/fixture'; test ! -e '${site}/private'`] });
    const result = spawnSync('/usr/bin/bwrap', args, { stdio: ['ignore', 'pipe', 'pipe', ...mounts.fds],
      encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'safe package');
  } finally { await mounts.close(); }
});

function proof() {
  return {
    runtimeDigest: hash('a'),
    sourceDigest: hash('b'),
    bwrapSha256: hash('d'),
    platform: 'linux-amd64',
    closureSha256: hash('e'),
    version: VIBE_ACP_CLI_VERSION,
  };
}

// These fixtures supply their own home. Do not inherit a real Desktop state
// root, which could put synthetic session homes in the user's state directory.
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test('a session catalog must come from the projected credential and current launch', () => {
  const key = 'a'.repeat(32), now = Date.now(), startedAt = now - 2000;
  const cache = { [key]: { stored_at_timestamp: Math.floor(now / 1000),
    payload: { models: [{ id: 'mistral-large-4', label: 'fixture' }] } } };
  const options = { matchesCredentialKey: value => value === key, runtimeDigest: hash('b'),
    accountBindingDigest: hash('c'), startedAt, now };
  const result = extractVibeSessionCatalog(cache, options);
  assert.equal(result.payload.models[0].id, 'mistral-large-4');
  assert.equal(JSON.stringify(result).includes(key), false);
  assert.throws(() => extractVibeSessionCatalog(cache, { ...options, matchesCredentialKey: () => false }),
    /VIBE_CATALOG_ACCOUNT_MISMATCH/u);
  assert.throws(() => extractVibeSessionCatalog(cache, { ...options, startedAt: now + 2000 }),
    /VIBE_CATALOG_INVALID/u);
  assert.throws(() => extractVibeSessionCatalog({ ...cache, ['b'.repeat(32)]: cache[key] }, options),
    /VIBE_CATALOG_ACCOUNT_MISMATCH/u);
});

test('a caller-created transport cannot supply a live Vibe session catalog', async () => {
  await assert.rejects(readLiveVibeSessionCatalog({ transport: {}, matchesCredentialKey: () => true }),
    /VIBE_CATALOG_SESSION_UNAVAILABLE/u);
});

test('the production runtime reports a missing system Vibe installation', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-runtime-home-'));
  const runtime = createVibeRuntime({ featureDir, coreDir, home, env: { PATH: '/usr/bin:/bin' } });
  try {
    const held = await runtime.verifyRuntime({ fresh: true });
    assert.equal(held.eligible, false);
    assert.match(held.reason, /System executable not found: vibe-acp/u);
    await assert.rejects(runtime.createConfinedTransport({ targetMode: 'read-only', target: '/workspace' }),
      /System executable not found: vibe-acp/u);
    await assert.rejects(runtime.readCatalog(), /System executable not found: vibe-acp/u);
    assert.equal((await runtime.shutdown()).confirmedEmpty, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('Vibe configures its confined proxy and closes its bridge with the transport', async () => {
  const bridge = await startVibeNetworkBridge();
  const connect = authority => new Promise((resolve, reject) => {
    const req = request({ socketPath: bridge.socketPath, method: 'CONNECT', path: authority,
      headers: { Host: authority } });
    req.once('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    req.once('error', reject);
    req.end();
  });
  try {
    const args = vibeSandboxArgs({ closureRoot: '/private/vibe', bridgeRoot: bridge.root,
      command: ['/bin/sh', '-c', 'exec /private/vibe/bin/vibe-acp'] });
    assert.ok(args.includes('--unshare-net'));
    assert.deepEqual(args.slice(args.indexOf('--ro-bind', args.indexOf('/bridge')),
      args.indexOf('--ro-bind', args.indexOf('/bridge')) + 3), ['--ro-bind', bridge.root, '/bridge']);
    assert.equal(args[args.indexOf('HTTPS_PROXY') + 1], 'http://127.0.0.1:18935');
    assert.ok(VIBE_CONNECT_AUTHORITIES.includes('api.mistral.ai:443'));
    assert.equal(await connect('api.mistral.ai:443'), 200);
    assert.equal(await connect('unrelated.example:443'), 403);

    const transports = new Set();
    const transport = { async reap() { return { status: 'CONFIRMED_EMPTY', remainingMembers: 0 }; } };
    trackVibeTransport({ transport, transports, runRoot: bridge.root, cleanupNetwork: bridge.close });
    const cleanup = await transport.reap();
    assert.equal(cleanup.networkClosed, true);
    assert.equal(cleanup.runRootRemoved, true);
    assert.equal(cleanup.status, 'UNPROVEN');
  } finally {
    await bridge.close();
  }
});

test('Ubuntu Vibe sandbox writes only in the recorded isolated worktree', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-worktree-'));
  const target = path.join(root, 'checkout');
  const closureRoot = path.join(root, 'closure');
  try {
    await mkdir(path.join(target, '.git'), { recursive: true });
    await mkdir(closureRoot);
    await writeFile(path.join(target, '.git', 'config'), 'original');
    const worktree = { path: target, lifecycleState: 'active' };
    const command = ['/bin/sh', '-c',
      'printf written >/workspace/result; if (printf changed >/workspace/.git/config) 2>/dev/null; then exit 1; fi'];
    const args = vibeSandboxArgs({ closureRoot, targetMode: 'isolated-worktree', target, worktree, command });
    await execFileAsync('/usr/bin/bwrap', args,
      { timeout: 10_000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    assert.equal(await readFile(path.join(target, 'result'), 'utf8'), 'written');
    assert.equal(await readFile(path.join(target, '.git', 'config'), 'utf8'), 'original');
    assert.throws(() => vibeSandboxArgs({ closureRoot, targetMode: 'isolated-worktree',
      target, worktree: { ...worktree, path: path.join(root, 'other') }, command }), /VIBE_TARGET_MODE_UNSUPPORTED/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Vibe project diagnostics use the managed MCP session transport', async (t) => {
  if (process.env.ACP_PROJECT_TOOL_TEST_HOME) {
    const previousHome = process.env.HOME;
    process.env.HOME = process.env.ACP_PROJECT_TOOL_TEST_HOME;
    t.after(() => { if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; });
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-project-tools-'));
  const workspace = path.join(root, 'workspace');
  const frames = [];
  let diagnosticsClosed = false;
  let transport, client;
  class CaptureTransport {
    constructor(options) { this.options = options; }
    assertSendReady() {}
    send(frame) { frames.push(structuredClone(frame)); }
    async reap() { return { status: 'CONFIRMED_EMPTY' }; }
  }
  try {
    await mkdir(workspace);
    const diagnostics = {
      request: async () => ({ ok: true, result: { fixture: true } }),
      close: async () => { diagnosticsClosed = true; return { closed: true }; },
    };
    transport = await createProjectToolsTransport(CaptureTransport, {
      command: '/usr/bin/bwrap',
      args: vibeSandboxArgs({ closureRoot: path.join(root, 'closure'), projectRoot: workspace,
        command: ['/bin/echo'] }),
      cwd: root,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    }, { enabled: true, diagnostics, node: process.execPath }); // still checked against the pinned digests
    assert.equal(transport.projectToolsEnabled, true);
    assert.equal(transport.projectToolsDiagnosticsEnabled, true);
    transport.send({ jsonrpc: '2.0', id: 1, method: 'session/new',
      params: { cwd: '/workspace', mcpServers: [] } });
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0].params.mcpServers.map(server => server.name), ['codex-project-tools']);
    const args = transport.options.args;
    const socketMount = args.indexOf('/opt/acp-project-tools/socket');
    assert.equal(args[socketMount - 2], '--ro-bind');
    const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
    const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
    const socket = net.createConnection(args[socketMount - 1]);
    socket.setEncoding('utf8');
    let buffer = '';
    const wire = { start: () => new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(JSON.stringify({ token: transport.options.env.ACP_PROJECT_TOOLS_TOKEN }) + '\n');
        resolve();
      });
    }), send: async frame => socket.write(JSON.stringify(frame) + '\n'), close: async () => socket.destroy() };
    socket.on('data', chunk => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        wire.onmessage?.(JSON.parse(line));
      }
    });
    socket.on('error', error => wire.onerror?.(error));
    socket.once('close', () => wire.onclose?.());
    client = new Client({ name: 'vibe-project-tools-fixture', version: '1' });
    await client.connect(wire);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['shell', 'web_search', 'host_diagnostics']);
    transport.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt',
      params: { sessionId: 'vibe-diagnostics-fixture' } });
    const allowed = await client.callTool({ name: 'host_diagnostics',
      arguments: { operation: 'host-resource-summary' } });
    assert.deepEqual(JSON.parse(allowed.content[0].text), { fixture: true });
    const shell = await client.callTool({ name: 'shell', arguments: { command: 'pwd' } });
    assert.equal(shell.isError, undefined);
    assert.equal(JSON.parse(shell.content[0].text).exitCode, 0);
    const search = await client.callTool({ name: 'web_search', arguments: { query: '' } });
    assert.equal(search.isError, true);
  } finally {
    await client?.close();
    // Without a transport there is nothing to reap; let the startup error surface.
    if (transport) {
      assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
      assert.equal(diagnosticsClosed, true);
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('Ubuntu Vibe discovery reaches its connection bridge and writes a safe catalog', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-relay-'));
  let bridge;
  try {
    bridge = await startVibeNetworkBridge();
    await mkdir(path.join(root, 'bin'));
    const credentialFile = path.join(root, 'synthetic.env');
    await writeFile(credentialFile, "MISTRAL_API_KEY='synthetic-value'\n", { mode: 0o600 });
    const entry = path.join(root, 'bin/vibe-acp');
    await writeFile(entry, `#!/usr/bin/python3
import os, socket, stat, time
from urllib.parse import urlsplit
assert os.environ.get('VIBE_EXPERIMENTAL_ENABLE_MODEL_CATALOG') == 'true'
catalog = '/sandbox-home/.vibe/model_catalog_cache.json'
with open(catalog, 'w') as cache:
    cache.write('{}')
assert stat.S_IMODE(os.stat(catalog).st_mode) == 0o644
assert open('/sandbox-home/.vibe/.env').read() == "MISTRAL_API_KEY='synthetic-value'\\n"
try:
    open('/sandbox-home/.vibe/.env', 'a')
except OSError:
    pass
else:
    raise RuntimeError('credential projection was writable')
proxy = urlsplit(os.environ['HTTPS_PROXY'])
for attempt in range(40):
    try:
        peer = socket.create_connection((proxy.hostname, proxy.port), timeout=0.25)
        break
    except OSError:
        time.sleep(0.05)
else:
    raise RuntimeError('Vibe proxy relay did not start')
peer.sendall(b'CONNECT unrelated.example:443 HTTP/1.1\\r\\nHost: unrelated.example:443\\r\\n\\r\\n')
response = peer.recv(512)
peer.close()
assert b' 403 ' in response, response
print('bridge-ok')
`, { mode: 0o755 });
    const args = vibeSandboxArgs({ closureRoot: root, bridgeRoot: bridge.root, credentialFile,
      socat: await realpath('/usr/bin/socat'), command: vibeNetworkCommand(entry, { discovery: true }) });
    const { stdout } = await execFileAsync('/bin/sh', ['-c', 'umask 0002; exec "$@"', 'vibe-test', '/usr/bin/bwrap', ...args],
      { timeout: 10_000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
    assert.equal(stdout.trim(), 'bridge-ok');
  } finally {
    await bridge?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Ubuntu Vibe cleanup confirms the sandbox and bridge are empty', { timeout: 15_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-cleanup-'));
  let bridge, transport;
  try {
    await mkdir(path.join(root, 'bin'));
    await writeFile(path.join(root, 'bin/vibe-acp'), `#!/usr/bin/python3
import json, os, sys, time
ready_read, ready_write = os.pipe()
if os.fork() == 0:
    os.close(ready_read)
    os.setsid()
    os.write(ready_write, b'1')
    os.close(ready_write)
    for fd in (0, 1, 2):
        os.close(fd)
    time.sleep(30)
    os._exit(0)
os.close(ready_write)
assert os.read(ready_read, 1) == b'1'
os.close(ready_read)
print(json.dumps({'jsonrpc': '2.0', 'method': 'fixture/ready'}), flush=True)
sys.stdin.read()
`, { mode: 0o755 });
    bridge = await startVibeNetworkBridge();
    transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap',
      args: vibeSandboxArgs({ closureRoot: root, bridgeRoot: bridge.root, socat: await realpath('/usr/bin/socat'), command: vibeNetworkCommand(path.join(root, 'bin/vibe-acp')) }),
      cwd: root, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      expectedExecutables: ['/usr/bin/bwrap'], captureBubblewrapInfo: true });
    const transports = new Set();
    let credentialCleanup = false;
    trackVibeTransport({ transport, transports, runRoot: bridge.root, cleanupNetwork: bridge.close,
      cleanupCredential: async () => { credentialCleanup = true; return true; } });
    const ready = new Promise(resolve => transport.onMessage(resolve));
    await transport.ready();
    assert.equal((await captureVibeNamespace({ transport, coreDir })).namespaceBound, true);
    assert.equal((await ready).method, 'fixture/ready');
    transport.close();
    const cleanup = await transport.reap();
    assert.equal(cleanup.status, 'CONFIRMED_EMPTY');
    assert.equal(cleanup.namespaceEmpty, true);
    assert.equal(cleanup.credentialRemoved, true);
    assert.equal(credentialCleanup, true);
    assert.equal(cleanup.networkClosed, true);
    assert.equal(cleanup.runRootRemoved, true);
    assert.equal(transports.size, 0);
  } finally {
    if (transport) { transport.close(); await transport.reap(); }
    if (bridge) await bridge.close();
    await rm(root, { recursive: true, force: true });
  }
});

// Another app's sandbox, as this user, that hides its PID namespace from us.
// An execute-only file whose group its namespace does not map leaves the
// process readable only to the initial namespace. The caller checks for a spare group.
async function startHiddenSandbox(root) {
  const group = process.getgroups().find(id => id !== process.getgid());
  const file = path.join(root, 'hidden-cat');
  await copyFile('/bin/cat', file); await chown(file, process.getuid(), group); await chmod(file, 0o111);
  const child = spawn('/usr/bin/bwrap', ['--unshare-user', '--unshare-pid', '--die-with-parent', '--ro-bind', '/', '/',
    '--proc', '/proc', '--dev', '/dev', file],
  { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.stdin.on('error', () => {});
  const stop = async () => { child.stdin.end(); await exited; };
  try {
    child.stdin.write('ready');
    await Promise.race([new Promise(resolve => child.stdout.once('data', resolve)),
      exited.then(() => { throw Error('hidden sandbox did not start'); })]);
    let hidden = 0;
    for (const name of await readdir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const command = await readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '');
      if (command.split('\0')[0] !== file) continue;
      await assert.rejects(readlink(`/proc/${name}/ns/pid`), { code: 'EACCES' });
      hidden++;
    }
    assert.equal(hidden, 1, 'the decoy must hide its PID namespace');
    return stop;
  } catch (error) { child.kill('SIGKILL'); await exited; throw error; }
}

test('Vibe cleanup ignores an older hidden sandbox but stays unproven for a newer one', { timeout: 15_000 }, async t => {
  if (!process.getgroups().some(id => id !== process.getgid())) { t.skip('a supplementary group is required'); return; }
  for (const [order, status] of [['older', 'CONFIRMED_EMPTY'], ['newer', 'UNPROVEN']]) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-hidden-'));
    let stopHidden = null, transport = null;
    try {
      if (order === 'older') {
        stopHidden = await startHiddenSandbox(root);
        // Process start times are recorded in clock ticks.
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap',
        args: vibeSandboxArgs({ closureRoot: root, command: ['/bin/sh', '-c', 'read value || :'] }), cwd: root,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        expectedExecutables: ['/usr/bin/bwrap'], captureBubblewrapInfo: true });
      trackVibeTransport({ transport, transports: new Set() });
      await transport.ready();
      assert.equal((await captureVibeNamespace({ transport, coreDir })).namespaceBound, true);
      if (order === 'newer') {
        await new Promise(resolve => setTimeout(resolve, 50));
        stopHidden = await startHiddenSandbox(root);
      }
      transport.close();
      const cleanup = await transport.reap();
      assert.equal(cleanup.namespaceEmpty, order === 'older', order);
      assert.equal(cleanup.status, status, order);
    } finally {
      if (transport) { transport.close(); await transport.reap(); }
      await stopHidden?.();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('a caller-supplied object cannot establish a Vibe namespace', async () => {
  await assert.rejects(captureVibeNamespace({ transport: { hasExactLiveIdentity: () => true }, coreDir }),
    /VIBE_SCOPE_UNVERIFIED/u);
});

test('Vibe does not confirm a sandbox missing the namespace restriction', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-unrestricted-'));
  const args = vibeSandboxArgs({ closureRoot: root, command: ['/bin/sh', '-c', 'read value || :'] })
    .filter(value => value !== '--disable-userns');
  const transport = new StdioJsonRpcTransport({ command: '/usr/bin/bwrap', args, cwd: root,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    expectedExecutables: ['/usr/bin/bwrap'], captureBubblewrapInfo: true });
  try {
    await transport.ready();
    await assert.rejects(captureVibeNamespace({ transport, coreDir }), /VIBE_SCOPE_UNVERIFIED/u);
  } finally {
    transport.close();
    await transport.reap();
    await rm(root, { recursive: true, force: true });
  }
});

test('bounded JSON reads use descriptors and reject growth, symlinks and unsafe modes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-bounded-'));
  const file = path.join(root, 'record.json');
  try {
    await writeFile(file, '{"ok":true}', { mode: 0o600 });
    const probe = await open(file, 'r');
    const proto = Object.getPrototypeOf(probe);
    await probe.close();
    const originalRead = proto.read;
    const originalReadFile = proto.readFile;
    let readFileCalled = false;
    proto.readFile = async () => { readFileCalled = true; throw Error('unbounded readFile'); };
    proto.read = async function(buffer, offset, length) {
      const count = Math.min(length, 65 * 1024 + 1);
      buffer.fill(0x78, offset, offset + count);
      return { bytesRead: count, buffer };
    };
    try {
      await assert.rejects(readBoundedJson(file, 64 * 1024, 'VIBE_ADMISSION_INVALID'), /VIBE_ADMISSION_INVALID/u);
      assert.equal(readFileCalled, false);
    } finally {
      proto.read = originalRead;
      proto.readFile = originalReadFile;
    }
    const oversized = path.join(root, 'oversized.json');
    await writeFile(oversized, 'x'.repeat(64 * 1024 + 1), { mode: 0o600 });
    await assert.rejects(readBoundedJson(oversized, 64 * 1024, 'VIBE_ADMISSION_INVALID'), /VIBE_ADMISSION_INVALID/u);
    const link = path.join(root, 'link.json');
    await symlink(file, link);
    await assert.rejects(readBoundedJson(link, 64 * 1024, 'VIBE_ADMISSION_INVALID'), /VIBE_ADMISSION_INVALID/u);
    await chmod(file, 0o660);
    await assert.rejects(readBoundedJson(file, 64 * 1024, 'VIBE_ADMISSION_INVALID'), /VIBE_ADMISSION_INVALID/u);
    await chmod(file, 0o644);
    const staged = await readBoundedJson(file, 64 * 1024, 'VIBE_ADMISSION_INVALID',
      { privateMode: false, allowRootOwned: true });
    assert.deepEqual(staged.value, { ok: true });
    await assert.rejects(readBoundedJson(file, 64 * 1024, 'VIBE_ADMISSION_INVALID'), /VIBE_ADMISSION_INVALID/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('bounded ownership allows a root-owned staged file but not a private owner file', () => {
  const ownerUid = BigInt(process.getuid());
  const mode = permissions => 0o100000n | BigInt(permissions);
  assert.equal(boundedFileOwnershipAllowed({ uid: 0n, mode: mode(0o644) },
    { privateMode: false, allowRootOwned: true }), true);
  assert.equal(boundedFileOwnershipAllowed({ uid: 0n, mode: mode(0o644) },
    { privateMode: false, allowRootOwned: false }), false);
  assert.equal(boundedFileOwnershipAllowed({ uid: 0n, mode: mode(0o600) },
    { privateMode: true, allowRootOwned: true }), false);
  assert.equal(boundedFileOwnershipAllowed({ uid: ownerUid, mode: mode(0o600) },
    { privateMode: true, allowRootOwned: false }), true);
  assert.equal(boundedFileOwnershipAllowed({ uid: ownerUid, mode: mode(0o640) },
    { privateMode: true, allowRootOwned: false }), false);
  assert.equal(boundedFileOwnershipAllowed({ uid: ownerUid, mode: mode(0o664) },
    { privateMode: false, allowRootOwned: true }), false);
  assert.equal(boundedFileOwnershipAllowed({ uid: ownerUid, mode: mode(0o4755) },
    { privateMode: false, allowRootOwned: true }), false);
});

test('shutdown deadline bounds a stalled reap and keeps late confirmation visible', async () => {
  const pendingLaunches = new Set();
  const transports = new Set();
  const stalled = Object.freeze({});
  transports.add(stalled);
  let release;
  let stalledPending = true;
  const reapTransport = (transport, { removeOnConfirmed = true } = {}) => {
    if (transport === stalled && stalledPending) {
      return new Promise(resolve => {
        release = () => {
          if (removeOnConfirmed) transports.delete(transport);
          resolve({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
        };
      });
    }
    if (removeOnConfirmed) transports.delete(transport);
    return Promise.resolve({ status: 'CONFIRMED_EMPTY', runRootRemoved: true });
  };
  const first = await settleVibeShutdown({ pendingLaunches, transports, reapTransport, deadlineMs: 1000 });
  assert.equal(first.confirmedEmpty, false);
  assert.equal(first.unreconciledTransportCount, 1);
  assert.equal(transports.has(stalled), true);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transports.has(stalled), true, 'a timed-out reap must not remove a transport later');
  stalledPending = false;
  const second = await settleVibeShutdown({ pendingLaunches, transports, reapTransport, deadlineMs: 1000 });
  assert.equal(second.confirmedEmpty, true);
  assert.equal(transports.has(stalled), false);
});

test('shutdown deadline does not report a timed-out pending launch as empty', async () => {
  const pendingLaunches = new Set([new Promise(() => {})]);
  const transports = new Set();
  const result = await settleVibeShutdown({ pendingLaunches, transports,
    reapTransport: async () => ({ status: 'CONFIRMED_EMPTY', runRootRemoved: true }), deadlineMs: 1000 });
  assert.equal(result.confirmedEmpty, false);
  assert.equal(result.pendingLaunchTimedOut, true);
  assert.equal(result.pendingLaunchCount, 1);
});

test('tracked transport survives failed readiness with a real unconfirmed reap shape', async () => {
  const transports = new Set();
  let reapResult = { status: 'UNPROVEN', remainingMembers: 1, escalated: false,
    terminationSignal: null, designedStopSignal: null, scopeVerified: true, descendantsVerified: true };
  const transport = {
    async ready() { throw Error('fixture readiness failed'); },
    async reap() { return reapResult; },
  };
  trackVibeTransport({ transport, transports });
  assert.equal(transports.has(transport), true, 'transport is tracked before readiness');
  await assert.rejects(transport.ready(), /fixture readiness failed/u);
  const cleanup = await transport.reap({ allowEscalated: true });
  assert.equal(cleanup.status, 'UNPROVEN');
  assert.equal(cleanup.remainingMembers, 1);
  assert.equal(cleanup.runRootRemoved, true);
  assert.equal('scopeVerified' in cleanup, false);
  assert.equal('descendantsVerified' in cleanup, false);
  assert.equal(transports.has(transport), true);
  const reapTransport = (item, { removeOnConfirmed = true } = {}) =>
    item.reap({ allowEscalated: true, retainOnConfirmed: !removeOnConfirmed });
  const first = await settleVibeShutdown({ pendingLaunches: new Set(), transports, reapTransport, deadlineMs: 1000 });
  assert.equal(first.confirmedEmpty, false);
  assert.equal(first.unreconciledTransportCount, 1);
  reapResult = { status: 'CONFIRMED_EMPTY', remainingMembers: 0, escalated: false,
    terminationSignal: null, designedStopSignal: null };
  const second = await settleVibeShutdown({ pendingLaunches: new Set(), transports, reapTransport, deadlineMs: 1000 });
  assert.equal(second.confirmedEmpty, false);
  assert.equal(transports.size, 1);
});

test('tracked transport keeps an unconfirmed reap tracked when cleanup throws', async () => {
  const transports = new Set();
  const transport = { async reap() { throw Error('fixture reap failed'); } };
  trackVibeTransport({ transport, transports });
  const cleanup = await transport.reap({ allowEscalated: true });
  assert.equal(cleanup.status, 'UNCONFIRMED');
  assert.equal(cleanup.remainingMembers, null);
  assert.equal(cleanup.runRootRemoved, true);
  assert.equal(transports.has(transport), true);

  const held = new Set();
  const heldTransport = { async reap() { return { status: 'CONFIRMED_EMPTY', remainingMembers: 0 }; } };
  trackVibeTransport({ transport: heldTransport, transports: held, runRoot: '/unproved-run-root' });
  const heldCleanup = await heldTransport.reap();
  assert.equal(heldCleanup.status, 'UNPROVEN');
  assert.equal(heldCleanup.groupStatus, 'CONFIRMED_EMPTY');
  assert.equal(heldCleanup.runRootRemoved, false);
  assert.equal(held.has(heldTransport), true);
});

test('an empty process group alone cannot prove the Vibe descendant scope is empty', async () => {
  const transports = new Set();
  const transport = { async reap() { return { status: 'CONFIRMED_EMPTY', remainingMembers: 0 }; } };
  trackVibeTransport({ transport, transports });
  const cleanup = await transport.reap();
  assert.equal(cleanup.status, 'UNPROVEN');
  assert.equal(cleanup.groupStatus, 'CONFIRMED_EMPTY');
  assert.equal(transports.has(transport), true);
});

test('an unconfirmed scope retains its credential projection for later cleanup', async () => {
  const transports = new Set();
  let cleanupCalled = false;
  const transport = { async reap() { return { status: 'CONFIRMED_EMPTY', remainingMembers: 0 }; } };
  trackVibeTransport({ transport, transports, cleanupCredential: async () => { cleanupCalled = true; return true; } });
  const cleanup = await transport.reap();
  assert.equal(cleanup.status, 'UNPROVEN');
  assert.equal(cleanup.credentialRemoved, false);
  assert.equal(cleanupCalled, false);
  assert.equal(transports.has(transport), true);
});

test('source and runtime digests are deterministic and bind changed bytes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-source-'));
  const sourceFeature = path.join(root, 'feature');
  const sourceCore = path.join(root, 'core');
  try {
    await mkdir(sourceFeature, { recursive: true });
    await mkdir(path.join(sourceCore, 'schema/v1'), { recursive: true });
    for (const name of VIBE_SOURCE_FILES.feature)
      await writeFile(path.join(sourceFeature, name), `fixture:${name}\n`);
    for (const name of VIBE_SOURCE_FILES.core)
      await writeFile(path.join(sourceCore, name), `fixture:${name}\n`);
    const first = await vibeSourceDigest({ featureDir: sourceFeature, coreDir: sourceCore });
    assert.match(first, /^[a-f0-9]{64}$/u);
    assert.equal(await vibeSourceDigest({ featureDir: sourceFeature, coreDir: sourceCore }), first);
    await writeFile(path.join(sourceFeature, 'host-vibe-adapter.mjs'), 'changed fixture\n');
    const changed = await vibeSourceDigest({ featureDir: sourceFeature, coreDir: sourceCore });
    assert.notEqual(changed, first);

    const closure = { version: VIBE_ACP_CLI_VERSION, nativeArchitecture: 'linux-amd64', sha256: hash('a') };
    const runtime = vibeRuntimeDigest({ closure, bwrapSha256: hash('b'), socatSha256: hash('d'), sourceDigest: first });
    assert.match(runtime, /^[a-f0-9]{64}$/u);
    assert.equal(vibeRuntimeDigest({ closure, bwrapSha256: hash('b'), socatSha256: hash('d'), sourceDigest: first }), runtime);
    assert.notEqual(vibeRuntimeDigest({ closure, bwrapSha256: hash('c'), socatSha256: hash('d'), sourceDigest: first }), runtime);
    assert.notEqual(vibeRuntimeDigest({ closure, bwrapSha256: hash('b'), socatSha256: hash('e'), sourceDigest: first }), runtime);
    assert.notEqual(vibeRuntimeDigest({ closure, bwrapSha256: hash('b'), socatSha256: hash('d'), sourceDigest: changed }), runtime);
    assert.throws(() => vibeRuntimeDigest({ closure: { ...closure, nativeArchitecture: 'linux-unknown' },
      bwrapSha256: hash('b'), sourceDigest: first }), /VIBE_RUNTIME_IDENTITY_INVALID/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('catalog observations must name the exact runtime and account', () => {
  const current = { ...proof(), accountBindingDigest: hash('c') };
  const snapshot = {
    schema: 1,
    source: 'vibe-account-catalog',
    runtimeDigest: current.runtimeDigest,
    accountBindingDigest: current.accountBindingDigest,
    observedAt: new Date().toISOString(),
    payload: { models: [] },
  };
  assert.equal(validateVibeCatalogSnapshot(snapshot, current), snapshot);
  for (const mutate of [
    value => { value.schema = 2; },
    value => { value.source = 'another-source'; },
    value => { value.runtimeDigest = hash('1'); },
    value => { value.accountBindingDigest = hash('2'); },
    value => { value.observedAt = 'not-a-time'; },
    value => { delete value.payload; },
  ]) {
    const value = structuredClone(snapshot);
    mutate(value);
    assert.throws(() => validateVibeCatalogSnapshot(value, current), /VIBE_CATALOG_UNAVAILABLE/u);
  }
});

test('durable home is per-child under acp-child-tasks and validates childId', () => {
  const home = '/owner-home';
  assert.equal(
    vibeSessionHomesRoot(home),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes'),
  );
  assert.equal(
    vibeSessionHomePath(home, 'ct_abc123'),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes/ct_abc123'),
  );
  assert.equal(
    vibeSessionHomePath(home, 'resume-source'),
    path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes/resume-source'),
  );
  for (const bad of ['../escape', 'a/b', '', '/absolute', 'a\\b', '.', '..', 'a'.repeat(200), 42, null, undefined]) {
    assert.throws(() => vibeSessionHomePath(home, bad), /VIBE_SESSION_HOME_INVALID/);
  }
});

test('reap removes the ephemeral runRoot but retains .vibe session data for relaunch', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-home-'));
  try {
    const childId = 'ct_durable01';
    const sessionHome = await prepareVibeSessionHome(home, childId);
    assert.equal(sessionHome, path.join(
      home, '.local/state/codex-desktop/acp-child-tasks/session-homes', childId));
    for (const dir of [vibeSessionHomesRoot(home), sessionHome, path.join(sessionHome, '.vibe')]) {
      assert.equal((await import('node:fs/promises').then(m => m.lstat(dir))).mode & 0o777, 0o700, dir);
    }
    // Simulate the agent session store and the catalog cache under .vibe.
    const marker = path.join(sessionHome, '.vibe', 'model_catalog_cache.json');
    await writeFile(marker, '{"sessionId":"durable-session-bytes"}', { mode: 0o600 });
    const runRoot = await mkdtemp(path.join(home, 'run-'));
    await writeFile(path.join(runRoot, 'socket'), 'bridge-placeholder');
    const removed = await removeVibeRunRoot(runRoot, { sessionHome });
    assert.equal(removed.runRootRemoved, true);
    assert.equal(removed.sessionHomeRetained, true);
    assert.equal(removed.sessionHome, sessionHome);
    await assert.rejects(import('node:fs/promises').then(m => m.lstat(runRoot)));
    assert.equal(await readFile(marker, 'utf8'), '{"sessionId":"durable-session-bytes"}');
    // Relaunch for the same childId reuses the same home; prepare is idempotent.
    const relaunched = await prepareVibeSessionHome(home, childId);
    assert.equal(relaunched, sessionHome);
    assert.equal(await readFile(marker, 'utf8'), '{"sessionId":"durable-session-bytes"}');
    // The relaunched mount still binds the same durable home at /sandbox-home.
    const args = vibeSandboxArgs({ closureRoot: '/private/vibe', command: vibeNetworkCommand('/private/vibe/bin/vibe-acp'), sessionHome: relaunched });
    assert.ok(args.some((v, i) => v === '--bind' && args[i + 1] === relaunched && args[i + 2] === '/sandbox-home'));
    assert.equal(args.some((v, i) => v === '--bind' && args[i + 1] === relaunched && args[i + 2] === '/bridge'), false);
    // Sandbox args stay fail-closed without a durable home shape.
    const legacy = vibeSandboxArgs({ closureRoot: '/private/vibe', command: vibeNetworkCommand('/private/vibe/bin/vibe-acp') });
    assert.ok(legacy.includes('--dir'));
    assert.ok(legacy.includes('/sandbox-home'));
    assert.throws(() => vibeSandboxArgs({ closureRoot: '/private/vibe', command: vibeNetworkCommand('/private/vibe/bin/vibe-acp'), sessionHome: 'relative/home' }), /VIBE_SESSION_HOME_INVALID/);
    // Explicit prior-home reuse stays within the session-homes root.
    const viaAt = await prepareVibeSessionHomeAt(home, sessionHome);
    assert.equal(viaAt, sessionHome);
    await assert.rejects(prepareVibeSessionHomeAt(home, '/etc/escape'), /VIBE_SESSION_HOME_INVALID/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { ChildProcess, execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PROJECT_TOOLS_PIN, startProjectTools, inspectProjectToolDependencies } from './project-tools.mjs';
import { inspectProjectClient } from './project-tools-provision.mjs';
import { createLocalHostDiagnosticsBroker, startHostDiagnosticsBroker } from '../../linux-features/acp-task-ui/host-diagnostics-broker.mjs';
import { createWriterJobGateFacility } from '../../linux-features/acp-task-ui/host-writer-scope.mjs';
import { resolveCodexDesktopAppRoot } from '../../linux-features/acp-task-ui/host-codex-runtime.mjs';
import { inspectSystemPi } from '../../linux-features/acp-task-ui/host-pi-system.mjs';
import { createAcpMemoryAccess, withAcpMemoryAccess } from '../../linux-features/acp-task-ui/host-memory-access.mjs';
import memoryReaderModule from '../../linux-features/memory-access/memory-reader.js';

const deps = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
async function connect(tools) {
  const socket = net.createConnection(tools.socketPath); let buffer = '';
  socket.setEncoding('utf8');
  const wire = { start: () => new Promise((resolve, reject) => {
    socket.once('error', reject); socket.once('connect', () => { socket.write(JSON.stringify({ token: tools.token }) + '\n'); resolve(); });
  }), send: async frame => { socket.write(JSON.stringify(frame) + '\n'); }, close: async () => socket.destroy() };
  socket.on('data', chunk => {
    buffer += chunk;
    for (;;) { const end = buffer.indexOf('\n'); if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); wire.onmessage?.(JSON.parse(line)); }
  });
  socket.on('error', error => wire.onerror?.(error)); socket.once('close', () => wire.onclose?.());
  const client = new Client({ name: 'project-tools-fixture', version: '1' }); await client.connect(wire);
  return client;
}
async function fixture(t, writable, diagnostics = null, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tools-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace); await fs.writeFile(path.join(workspace, 'data.txt'), 'original\n');
  execFileSync('/usr/bin/git', ['init', '-q', workspace]);
  await fs.writeFile(path.join(workspace, '.git', 'sentinel'), 'immutable\n');
  const tools = await startProjectTools({ workspace, writable, gitPlaceholder: writable ? path.join(workspace, '.git') : null, dependencies: deps, diagnostics, ...options });
  t.after(() => tools.close()); const client = await connect(tools); t.after(() => client.close());
  return { root, workspace, tools, client };
}
test('project tools accept the exact packaged Desktop Node identity without changing the legacy pin', async t => {
  const desktopNode = '/opt/codex-desktop/resources/cua_node/bin/node';
  try { await fs.access(desktopNode); }
  catch { t.skip('the packaged Desktop CUA Node runtime is unavailable'); return; }
  assert.deepEqual(PROJECT_TOOLS_PIN.nodeIdentities.map(identity => [identity.version, identity.arch, identity.sha256]), [
    ['24.18.0', 'x64', '41a74efb34cbde5c7632cdac0cf8bd1a14d0b8d73dc1e82755014d9a9ce70f5c'],
    ['24.22.1', 'x64', '61ab14cd750fc24d5db53490ec5fc40f756e4b6e136b78cf7004265471d9bd1d'],
    ['24.22.1', 'arm64', '7ccbfb95bef5fc5ecc1d9dca7aff4d355176ea6eb7419c0c99193ea8b1274391'],
  ]);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tools-desktop-node-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const candidateRoot = path.join(root, 'candidate');
  const candidateFeatureDir = path.join(candidateRoot, '.codex-linux/features/acp-task-ui');
  assert.equal(resolveCodexDesktopAppRoot(candidateFeatureDir), candidateRoot);
  assert.notEqual(resolveCodexDesktopAppRoot(candidateFeatureDir), '/opt/codex-desktop');
  assert.throws(() => resolveCodexDesktopAppRoot(candidateFeatureDir, '/opt/codex-desktop'),
    /CODEX_APP_ROOT_MISMATCH/u);
  const routerSource = await fs.readFile('linux-features/acp-task-ui/host-runtime.mjs', 'utf8');
  assert.match(routerSource, /createCodexRuntime\(\{ featureDir,[\s\S]{0,120}appRoot:/u);
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  await assert.rejects(startProjectTools({ workspace, dependencies: deps, node: desktopNode,
    expectedNodeSha256: '0'.repeat(64), coreDir: path.resolve('scripts/acp') }), /ACP_PROJECT_TOOLS_NODE_CHANGED/,
  'a different manifest-bound Node digest is refused');
  const tools = await startProjectTools({
    workspace,
    dependencies: deps,
    node: desktopNode,
    coreDir: path.resolve('scripts/acp'),
  });
  const cleanup = await tools.close();
  assert.equal(cleanup.closed, true);
  assert.equal(cleanup.socketRemoved, true);
});
const payload = reply => JSON.parse(reply.content[0].text);
test('the ordinary project shell can reach a mounted Unix socket', { timeout: 30_000 }, async t => {
  const { tools, client, workspace } = await fixture(t, false);
  const server = net.createServer(socket => { socket.on('error', () => {}); socket.end('connected'); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path.join(workspace, 'host.sock'), resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  tools.activate('ordinary-session');
  const command = `python3 -c 'import socket\ns=socket.socket(socket.AF_UNIX); s.connect("/workspace/host.sock"); print("CONNECTED")'`;
  const result = payload(await client.callTool({ name: 'shell', arguments: { command } }));
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /^CONNECTED\n$/);
  await tools.revoke();
});
for (const writable of [false, true]) test(`network-disabled project tools block socket escape with writable=${writable}`, { timeout: 30_000 }, async t => {
  const { tools, client, workspace } = await fixture(t, writable, null, { toolNetworkDisabled: true });
  const socketPath = path.join(workspace, 'host.sock');
  const server = net.createServer(socket => { socket.on('error', () => {}); socket.end('connected'); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const parent = net.createConnection(socketPath);
  await new Promise((resolve, reject) => { parent.resume(); parent.once('end', resolve); parent.once('error', reject); });
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['shell']);
  tools.activate('offline-session');
  const command = `python3 -c 'import socket\ntry:\n s=socket.socket(socket.AF_UNIX); s.connect("/workspace/host.sock"); print("CONNECTED")\nexcept OSError as e: print("DENIED:"+str(e.errno))'`;
  const result = payload(await client.callTool({ name: 'shell', arguments: { command } }));
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /^DENIED:1\n$/);
  assert.equal((await client.callTool({ name: 'web_search', arguments: { query: 'test' } })).isError, true);
  await tools.revoke();
});
test('network-disabled writer uses the real scope gate and can write without reaching a host socket', { timeout: 30_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-offline-gate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const gateBinary = path.join(root, 'scope-gate');
  const compiled = spawnSync('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-static',
    fileURLToPath(new URL('../../linux-features/acp-task-ui/host-scope-gate/gate.c', import.meta.url)),
    '-o', gateBinary], { encoding: 'utf8', timeout: 15000 });
  assert.equal(compiled.status, 0, `${compiled.stdout}\n${compiled.stderr}`.slice(-5000));
  await fs.chmod(gateBinary, 0o555);
  const writerJobGate = await createWriterJobGateFacility({ helperPath: gateBinary,
    expectedSha256: createHash('sha256').update(await fs.readFile(gateBinary)).digest('hex') });
  t.after(() => writerJobGate.close());
  const events = [];
  const writerJobRegistry = {
    async intent() { events.push('intent'); return Object.freeze({ writerJobId: 'fixture' }); },
    async started(_registration, _child, sandbox) {
      assert.ok(Number.isSafeInteger(sandbox.childPid) && sandbox.childPid > 1);
      events.push('started');
    },
    async settled() { events.push('settled'); },
    async failed(_registration, reason) { events.push(`failed:${reason}`); },
  };
  const { tools, client, workspace } = await fixture(t, true, null,
    { toolNetworkDisabled: true, writerJobGate, writerJobRegistry });
  const server = net.createServer(socket => { socket.on('error', () => {}); socket.end('connected'); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path.join(workspace, 'host.sock'), resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  tools.activate('offline-writer-session');
  const command = `printf ok > /workspace/offline.txt; python3 -c 'import socket\ntry:\n s=socket.socket(socket.AF_UNIX); s.connect("/workspace/host.sock"); print("CONNECTED")\nexcept OSError as e: print("DENIED:"+str(e.errno))'`;
  const result = payload(await client.callTool({ name: 'shell', arguments: { command } }));
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /^DENIED:1\n$/);
  assert.equal(await fs.readFile(path.join(workspace, 'offline.txt'), 'utf8'), 'ok');
  assert.deepEqual(events, ['intent', 'started', 'settled']);
  await tools.revoke();
});
test('writer web search enters the scope gate before the worker executes', { timeout: 30_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-search-gate-'));
  const workspace = path.join(root, 'workspace'), coreDir = path.join(root, 'core');
  await fs.mkdir(workspace); await fs.mkdir(coreDir);
  await fs.writeFile(path.join(coreDir, 'project-search-worker.mjs'),
    "console.log(JSON.stringify([{title:'fixture',url:'https://example.invalid',snippet:process.argv[2]}]));\n");
  const gateBinary = path.join(root, 'scope-gate');
  const compiled = spawnSync('cc', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-static',
    fileURLToPath(new URL('../../linux-features/acp-task-ui/host-scope-gate/gate.c', import.meta.url)),
    '-o', gateBinary], { encoding: 'utf8', timeout: 15000 });
  assert.equal(compiled.status, 0, `${compiled.stdout}\n${compiled.stderr}`.slice(-5000));
  await fs.chmod(gateBinary, 0o555);
  const writerJobGate = await createWriterJobGateFacility({
    helperPath: gateBinary,
    expectedSha256: createHash('sha256').update(await fs.readFile(gateBinary)).digest('hex'),
  });
  t.after(() => writerJobGate.close());
  let allowStart, startedResolve;
  const allowStartPromise = new Promise(resolve => { allowStart = resolve; });
  const started = new Promise(resolve => { startedResolve = resolve; });
  const events = [];
  const writerJobRegistry = {
    async intent() { events.push('intent'); return Object.freeze({ writerJobId: 'fixture' }); },
    async started(_registration, _child, sandbox) {
      assert.ok(Number.isSafeInteger(sandbox.childPid) && sandbox.childPid > 1);
      assert.ok(Number.isSafeInteger(sandbox.mountNamespace) && sandbox.mountNamespace > 0);
      assert.ok(Number.isSafeInteger(sandbox.pidNamespace) && sandbox.pidNamespace > 0);
      assert.equal(sandbox.networkNamespace, null);
      events.push('spawned'); startedResolve(); await allowStartPromise; events.push('started');
    },
    async settled() { events.push('settled'); },
    async failed(_registration, reason) { events.push(`failed:${reason}`); },
  };
  let tools, client;
  try {
    tools = await startProjectTools({ workspace, dependencies: deps, coreDir, writerJobRegistry, writerJobGate });
    client = await connect(tools);
    tools.activate('search-session');
    const call = client.callTool({ name: 'web_search', arguments: { query: 'bounded fixture' } });
    await Promise.race([
      started,
      call.then(() => { throw Error('web search completed before its writer job started'); }),
    ]);
    assert.deepEqual(events, ['intent', 'spawned']);
    allowStart();
    const result = payload(await call);
    assert.equal(result[0].snippet, 'bounded fixture');
    assert.deepEqual(events, ['intent', 'spawned', 'started', 'settled']);
  } finally {
    allowStart();
    await client?.close();
    await tools?.close();
    await writerJobGate.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
test('Pi extension preserves failed tool calls and uses the real host shell', async t => {
  const diagnostics = { request: async () => ({ ok: false, reason: 'category-not-granted' }),
    close: async () => ({ closed: true }) };
  const { tools } = await fixture(t, false, diagnostics);
  const run = async failed => {
    const code = `import assert from 'node:assert/strict';
      import register from '/opt/pi-tools.mjs';
      const definitions = []; register({registerTool: tool => definitions.push(tool)});
      assert.deepEqual(definitions.map(t => t.name), ['shell', 'web_search', 'host_diagnostics']);
      const call = definitions[0].execute('probe', {command:'pwd'}, new AbortController().signal);
      ${failed ? "await assert.rejects(call, /Host project tool failed/);" :
        "assert.equal(JSON.parse((await call).content[0].text).exitCode, 0); await assert.rejects(definitions[2].execute('probe', {operation:'network-health'}, new AbortController().signal), /category-not-granted/);"}`;
    await promisify(execFile)('/usr/bin/bwrap', [
      '--die-with-parent', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--dir', '/opt',
      '--dir', '/opt/acp-project-tools', '--ro-bind', tools.socketPath, '/opt/acp-project-tools/socket',
      '--ro-bind', deps.root, '/opt/acp-tool-deps', '--ro-bind', process.execPath, '/opt/node',
      '--ro-bind', path.resolve('scripts/acp/pi-project-tools.mjs'), '/opt/pi-tools.mjs',
      '--', '/opt/node', '--input-type=module', '-e', code], {
      timeout: 15000, maxBuffer: 4096,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ACP_PROJECT_TOOLS_ENABLED: '1', ACP_PROJECT_DIAGNOSTICS_ENABLED: '1', ACP_PROJECT_TOOLS_TOKEN: tools.token } });
  };
  await run(true);
  tools.activate('pi-extension');
  await run(false);
  await tools.revoke();
});
test('concurrent project-tool calls wait their turn and do not run after revocation', async t => {
  let release, started;
  let gate = new Promise(resolve => { release = resolve; });
  let firstStarted = new Promise(resolve => { started = resolve; });
  const calls = [];
  let abortOnStart = false;
  const diagnostics = { request: async ({ operation, signal }) => {
    calls.push(operation);
    if (operation === 'host-resource-summary') {
      started();
      if (abortOnStart) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('retired')), { once: true }));
      else await gate;
    }
    return { ok: true, result: { operation } };
  }, close: async () => ({ closed: true }) };
  const { tools, client } = await fixture(t, false, diagnostics);
  tools.activate('queued-tools');
  const first = client.callTool({ name: 'host_diagnostics', arguments: { operation: 'host-resource-summary' } });
  await firstStarted;
  const second = client.callTool({ name: 'host_diagnostics', arguments: { operation: 'network-health' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['host-resource-summary']);
  release();
  assert.deepEqual(payload(await first), { operation: 'host-resource-summary' });
  assert.deepEqual(payload(await second), { operation: 'network-health' });
  await tools.revoke();

  abortOnStart = true;
  firstStarted = new Promise(resolve => { started = resolve; });
  tools.activate('retired-tools');
  const pending = client.callTool({ name: 'host_diagnostics', arguments: { operation: 'host-resource-summary' } });
  await firstStarted;
  const queued = client.callTool({ name: 'host_diagnostics', arguments: { operation: 'network-health' } });
  await new Promise(resolve => setImmediate(resolve));
  await tools.revoke();
  assert.equal((await pending).isError, true);
  assert.equal((await queued).isError, true);
  assert.deepEqual(calls, ['host-resource-summary', 'network-health', 'host-resource-summary']);
});
test('Pi launcher exposes project tools to the real CLI in both project modes', async t => {
  let piRoot;
  try { piRoot = (await inspectSystemPi()).piRoot; }
  catch { t.skip('a supported system Pi installation is unavailable'); return; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-tool-list-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const shim = path.join(root, 'shim/dist/bundle');
  await fs.mkdir(shim, { recursive: true });
  await fs.writeFile(path.join(shim, 'cli.js'),
    "process.argv.push('--extension','/observer.mjs'); await import('file:///real-pi/dist/bundle/cli.js');\n");
  await fs.writeFile(path.join(root, 'observer.mjs'),
    'export default function(pi){pi.on("session_start",async()=>{process.stderr.write("ACTIVE="+JSON.stringify(pi.getActiveTools())+"\\n")})}');
  for (const [mode, enabled, diagnostics, expected, memory] of [
    ['project-readonly', true, false, ['read', 'ls', 'shell', 'web_search']],
    ['project-readonly', true, true, ['read', 'ls', 'shell', 'web_search', 'host_diagnostics']],
    ['project-worktree', true, false, ['read', 'ls', 'write', 'edit', 'shell', 'web_search']],
    ['project-readonly', false, false, ['read', 'ls']],
    // A project-free session keeps no Pi tool and no project tool. It carries
    // the bounded memory tools only, and nothing else when the host grants no
    // memory route.
    ['memory-only', true, false, ['memory_search', 'memory_read'], true],
    ['memory-only', false, false, [], false],
  ]) {
    const home = path.join(root, `${mode}-${enabled}-${diagnostics}-${memory === true}`); await fs.mkdir(home);
    const result = spawnSync('/usr/bin/bwrap', [
      '--die-with-parent', '--unshare-user', '--unshare-net', '--clearenv',
      '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
      '--ro-bind', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/opt',
      '--ro-bind', path.join(root, 'shim'), '/opt/pi-code', '--ro-bind', piRoot, '/real-pi',
      '--ro-bind', deps.root, '/opt/acp-tool-deps', '--dir', '/opt/acp-project-tools',
      '--ro-bind', path.resolve('scripts/acp/pi-project-tools.mjs'), '/opt/acp-project-tools/pi-extension.mjs',
      '--ro-bind', path.resolve('scripts/acp/pi-project-readonly.mjs'), '/opt/pi-project-readonly.mjs',
      '--ro-bind', path.resolve('scripts/acp/pi-project-worktree.mjs'), '/opt/pi-project-worktree.mjs',
      '--ro-bind', path.resolve('scripts/acp/pi-rpc-launcher.mjs'), '/launcher.mjs',
      '--ro-bind', path.join(root, 'observer.mjs'), '/observer.mjs', '--ro-bind', process.execPath, '/opt/node',
      '--bind', home, '/sandbox-home', '--setenv', 'HOME', '/sandbox-home',
      '--setenv', 'PI_CODING_AGENT_DIR', '/sandbox-home/agent', '--setenv', 'PI_ACP_TOOL_MODE', mode,
      '--setenv', 'ACP_PROJECT_TOOLS_ENABLED', enabled ? '1' : '0', '--setenv', 'PI_OFFLINE', '1',
      '--setenv', 'ACP_PROJECT_DIAGNOSTICS_ENABLED', diagnostics ? '1' : '0',
      '--setenv', 'ACP_PROJECT_MEMORY_ONLY', memory === true ? '1' : '0',
      '--setenv', 'ACP_PROJECT_MEMORY_TOOLS', memory === true ? 'memory_search,memory_read' : '',
      '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
      '--', '/opt/node', '/launcher.mjs', '--mode', 'rpc', '--no-themes',
    ], { input: '{"type":"get_state"}\n', encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    const line = result.stderr.split('\n').find(value => value.startsWith('ACTIVE='));
    assert.ok(line, 'the actual Pi CLI must report its active tool list');
    assert.deepEqual(JSON.parse(line.slice('ACTIVE='.length)), expected);
  }
});
test('real MCP catalog, active-turn lease and credential-free read-only shell', async t => {
  const { tools, client, workspace } = await fixture(t, false);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['shell', 'web_search']);
  assert.equal((await client.callTool({ name: 'shell', arguments: { command: 'pwd' } })).isError, true);
  tools.activate('session');
  const run = command => client.callTool({ name: 'shell', arguments: { command } }).then(payload);
  const good = await run('pwd; wc -c data.txt; git status --short; printf scratch > /tmp/scratch; cat /tmp/scratch');
  assert.equal(good.exitCode, 0); assert.match(good.output, /\/workspace/); assert.match(good.output, /9 data.txt/); assert.match(good.output, /scratch/);
  const denied = await run('printf changed > data.txt; printf changed > .git/sentinel; test ! -e /sandbox-home; test ! -e /home/sandbox/.claude/.credentials.json');
  assert.match(denied.output, /Read-only file system/);
  assert.equal(await fs.readFile(path.join(workspace, 'data.txt'), 'utf8'), 'original\n');
  assert.equal(await fs.readFile(path.join(workspace, '.git/sentinel'), 'utf8'), 'immutable\n');
  const noNetwork = await run('/usr/bin/curl --connect-timeout 2 --max-time 3 --noproxy "*" -I https://1.1.1.1');
  assert.notEqual(noNetwork.exitCode, 0);
  await tools.revoke();
  assert.equal((await client.callTool({ name: 'shell', arguments: { command: 'pwd' } })).isError, true);
});
test('memory MCP tools require both a live turn lease and a current ACP grant', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'MEMORY.md'), '# Project memory\nA bounded example\n');
  let granted = true;
  const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root }), isGranted: () => granted });
  const { tools, client } = await withAcpMemoryAccess(access, () => fixture(t, false, null, { toolNetworkDisabled: true }));
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['shell', 'memory_search', 'memory_read']);
  assert.equal((await client.callTool({ name: 'memory_search', arguments: { query: 'bounded' } })).isError, true);
  tools.activate('memory-test');
  const found = payload(await client.callTool({ name: 'memory_search', arguments: { query: 'bounded' } }));
  assert.equal(found.hits[0].text, 'A bounded example');
  granted = false;
  assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } })).isError, true);
  granted = true;
  await tools.revoke();
  assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } })).isError, true);
});

test('Pi exposes the granted memory tools through its sandbox extension', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-memory-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'MEMORY.md'), 'Pi memory example\n');
  const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root }), isGranted: () => true });
  const { tools } = await withAcpMemoryAccess(access, () => fixture(t, false));
  tools.activate('pi-memory-test');
  const code = `import assert from 'node:assert/strict';
    import register from '/opt/pi-tools.mjs';
    const definitions=[]; register({registerTool: tool => definitions.push(tool)});
    assert.deepEqual(definitions.map(t=>t.name), ['shell','web_search','memory_search','memory_read']);
    const result=await definitions[2].execute('probe',{query:'Pi memory'},new AbortController().signal);
    assert.equal(JSON.parse(result.content[0].text).hits[0].text,'Pi memory example');`;
  await promisify(execFile)('/usr/bin/bwrap', [
    '--die-with-parent', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--dir', '/opt',
    '--dir', '/opt/acp-project-tools', '--ro-bind', tools.socketPath, '/opt/acp-project-tools/socket',
    '--ro-bind', deps.root, '/opt/acp-tool-deps', '--ro-bind', process.execPath, '/opt/node',
    '--ro-bind', path.resolve('scripts/acp/pi-project-tools.mjs'), '/opt/pi-tools.mjs',
    '--', '/opt/node', '--input-type=module', '-e', code], {
    timeout: 15000, maxBuffer: 4096,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ACP_PROJECT_TOOLS_ENABLED: '1',
      ACP_PROJECT_MEMORY_TOOLS: tools.memoryToolNames.join(','), ACP_PROJECT_TOOLS_TOKEN: tools.token } });
});
test('writer shell changes only its clone while Git metadata remains read-only', async t => {
  const { tools, client, workspace } = await fixture(t, true); tools.activate('writer');
  const result = payload(await client.callTool({ name: 'shell', arguments: {
    command: 'printf updated > data.txt; printf forbidden > .git/sentinel' } }));
  assert.notEqual(result.exitCode, 0);
  assert.equal(await fs.readFile(path.join(workspace, 'data.txt'), 'utf8'), 'updated');
  assert.equal(await fs.readFile(path.join(workspace, '.git/sentinel'), 'utf8'), 'immutable\n');
  await tools.revoke();
});
test('project shell keeps private temporary files across commands and follow-ups', async t => {
  const { tools, client } = await fixture(t, false);
  const run = async command => payload(await client.callTool({ name: 'shell', arguments: { command } }));
  tools.activate('scratch-session');
  assert.equal((await run('printf retained > /tmp/acp-scratch-check')).exitCode, 0);
  assert.equal((await run('cat /tmp/acp-scratch-check')).output, 'retained');
  await tools.revoke();
  tools.activate('scratch-session');
  assert.equal((await run('cat /tmp/acp-scratch-check')).output, 'retained');
  assert.equal((await run('rm /tmp/acp-scratch-check')).exitCode, 0);
  await tools.revoke();
});
test('project shell runs in its /tmp scratch, names a refused cwd, and reports only a revoked turn as ended', async t => {
  const { tools, client } = await fixture(t, false);
  const run = args => client.callTool({ name: 'shell', arguments: args }).then(reply => ({ isError: reply.isError === true, body: payload(reply) }));
  tools.activate('cwd-session');
  const made = await run({ command: 'mkdir work && cd work && pwd', cwd: '/tmp' });
  assert.equal(made.isError, false);
  assert.equal(made.body.output, '/tmp/work\n');
  assert.equal((await run({ command: 'pwd', cwd: '/tmp/work' })).body.output, '/tmp/work\n');
  for (const [cwd, reason] of [['/tmp/../workspace', 'shell-cwd-invalid'], ['/tmp/absent', 'shell-cwd-missing']]) {
    const refused = await run({ command: 'pwd', cwd });
    assert.equal(refused.isError, true);
    assert.equal(refused.body.reason, reason);
    assert.doesNotMatch(refused.body.error, /lease/u);
  }
  const running = client.callTool({ name: 'shell', arguments: { command: 'sleep 90' } });
  await new Promise(resolve => setTimeout(resolve, 250));
  await tools.revoke();
  const revoked = await running;
  assert.equal(revoked.isError, true);
  assert.match(payload(revoked).error, /turn lease ended/u);
});
test('revocation joins running commands and permits a fresh later turn without replay', async t => {
  const { tools, client } = await fixture(t, false); tools.activate('session');
  const command = client.callTool({ name: 'shell', arguments: { command: 'sleep 90' } });
  await new Promise(resolve => setTimeout(resolve, 250));
  const began = performance.now(); await tools.revoke();
  assert.equal((await command).isError, true); assert.ok(performance.now() - began < 5000);
  tools.activate('session');
  assert.equal(payload(await client.callTool({ name: 'shell', arguments: { command: 'pwd' } })).exitCode, 0);
  await tools.revoke();
  const closed = await tools.close(); assert.equal(closed.workers, 0); assert.equal(closed.peers, 0);
  await assert.rejects(fs.stat(tools.root), { code: 'ENOENT' });
});
test('overlapping revocations share cleanup and block a new turn until it settles', async t => {
  const { tools, client } = await fixture(t, false); tools.activate('session');
  const command = client.callTool({ name: 'shell', arguments: { command: 'sleep 90' } });
  await new Promise(resolve => setTimeout(resolve, 250));
  const first = tools.revoke(), second = tools.revoke();
  assert.equal(second, first, 'prompt settlement must join the cancellation already in flight');
  assert.throws(() => tools.activate('next'), /ACP_TOOL_PROMPT_OVERLAP/);
  await Promise.all([first, second]);
  assert.equal((await command).isError, true);
  tools.activate('next');
  assert.equal(payload(await client.callTool({ name: 'shell', arguments: { command: 'pwd' } })).exitCode, 0);
  await tools.revoke();
});
test('failed shell cleanup keeps the prior lease fenced until a retry joins it', async t => {
  const { tools, client } = await fixture(t, false); tools.activate('session');
  const command = client.callTool({ name: 'shell', arguments: { command: 'sleep 90' } });
  command.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 250));
  const originalKill = ChildProcess.prototype.kill;
  let refused = 0;
  ChildProcess.prototype.kill = function(signal) {
    if (this.spawnfile === '/usr/bin/bwrap' && signal === 'SIGKILL') { refused++; return false; }
    return originalKill.call(this, signal);
  };
  try {
    await assert.rejects(tools.revoke(), /OPENCODE_SHELL_CLEANUP_UNCONFIRMED/);
    assert.ok(refused > 0, 'the fixture must keep the shell alive during cleanup');
    assert.throws(() => tools.activate('next'), /ACP_TOOL_PROMPT_OVERLAP/);
  } finally {
    ChildProcess.prototype.kill = originalKill;
    await tools.revoke().catch(() => {});
    await command.catch(() => {});
  }
  tools.activate('next');
  assert.equal(payload(await client.callTool({ name: 'shell', arguments: { command: 'pwd' } })).exitCode, 0);
  await tools.revoke();
});
test('a worker signal error does not finish retirement before the worker closes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-worker-close-'));
  const workspace = path.join(root, 'workspace'), coreDir = path.join(root, 'core');
  await fs.mkdir(workspace); await fs.mkdir(coreDir);
  // This test-owned worker does not make any network request.
  await fs.writeFile(path.join(coreDir, 'project-search-worker.mjs'), 'setInterval(() => {}, 1000);\n');
  let tools, client, worker;
  const originalKill = ChildProcess.prototype.kill;
  t.after(async () => {
    ChildProcess.prototype.kill = originalKill;
    if (worker?.exitCode === null && worker?.signalCode === null) worker.kill('SIGKILL');
    await client?.close(); await tools?.close(); await fs.rm(root, { recursive: true, force: true });
  });
  tools = await startProjectTools({ workspace, dependencies: deps, coreDir });
  client = await connect(tools); tools.activate('worker-session');
  const call = client.callTool({ name: 'web_search', arguments: { query: 'inert fixture' } });
  call.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 250));
  let injected = false;
  ChildProcess.prototype.kill = function(signal) {
    if (this.spawnfile === '/usr/bin/bwrap' && signal === 'SIGKILL') {
      worker = this;
      if (!injected) { injected = true; this.emit('error', Object.assign(new Error('fixture signal failure'), { code: 'EPERM' })); }
      return false;
    }
    return originalKill.call(this, signal);
  };
  const attempt = tools.revoke();
  const outcome = await Promise.race([attempt.then(() => 'confirmed', () => 'held'),
    new Promise(resolve => setTimeout(() => resolve('pending'), 300))]);
  let fenced = false;
  try { tools.activate('next'); } catch (error) { fenced = /ACP_TOOL_PROMPT_OVERLAP/.test(error.message); }
  ChildProcess.prototype.kill = originalKill;
  if (worker?.exitCode === null && worker?.signalCode === null) worker.kill('SIGKILL');
  await attempt.catch(() => {}); await call.catch(() => {});
  assert.equal(injected, true, 'the fixture must deliver the synthetic signal error');
  assert.equal(outcome, 'pending');
  assert.equal(fenced, true);
});

test('a synchronous worker signal failure keeps retirement fenced', { timeout: 25_000 }, async t => {
  // Keep an uncaught failure in the uncorrected implementation inside a
  // disposable test process; the worker is inert and makes no network request.
  if (process.env.ACP_SYNC_SIGNAL_FIXTURE !== '1') {
    const nestedEnv = { ...process.env, ACP_SYNC_SIGNAL_FIXTURE: '1' };
    delete nestedEnv.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--test',
      '--test-name-pattern=^a synchronous worker signal failure keeps retirement fenced$',
      fileURLToPath(import.meta.url)], { encoding: 'utf8', timeout: 20_000,
      env: nestedEnv });
    assert.match(child.stdout, /worker-signal-fixture-executed/, 'the nested test must actually run');
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`.slice(-5000));
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-worker-sync-signal-'));
  const workspace = path.join(root, 'workspace'), coreDir = path.join(root, 'core');
  await fs.mkdir(workspace); await fs.mkdir(coreDir);
  await fs.writeFile(path.join(coreDir, 'project-search-worker.mjs'), 'setInterval(() => {}, 1000);\n');
  let tools, client, worker;
  const originalKill = ChildProcess.prototype.kill;
  t.after(async () => {
    ChildProcess.prototype.kill = originalKill;
    if (worker?.exitCode === null && worker?.signalCode === null) worker.kill('SIGKILL');
    await client?.close(); await tools?.close(); await fs.rm(root, { recursive: true, force: true });
  });
  tools = await startProjectTools({ workspace, dependencies: deps, coreDir });
  client = await connect(tools); tools.activate('worker-session');
  const call = client.callTool({ name: 'web_search', arguments: { query: 'inert fixture' } });
  call.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 250));
  t.diagnostic('worker-signal-fixture-executed');
  let injected = false;
  ChildProcess.prototype.kill = function(signal) {
    if (this.spawnfile === '/usr/bin/bwrap' && signal === 'SIGKILL') {
      worker = this; injected = true;
      throw Object.assign(new Error('fixture synchronous signal failure'), { code: 'EPERM' });
    }
    return originalKill.call(this, signal);
  };
  const attempt = tools.revoke();
  const outcome = await Promise.race([attempt.then(() => 'confirmed', () => 'held'),
    new Promise(resolve => setTimeout(() => resolve('pending'), 300))]);
  let fenced = false;
  try { tools.activate('next'); } catch (error) { fenced = /ACP_TOOL_PROMPT_OVERLAP/.test(error.message); }
  ChildProcess.prototype.kill = originalKill;
  if (worker?.exitCode === null && worker?.signalCode === null) worker.kill('SIGKILL');
  await attempt.catch(() => {}); await call.catch(() => {});
  assert.equal(injected, true, 'the fixture must reach the worker signal');
  assert.equal(outcome, 'pending');
  assert.equal(fenced, true);
});

test('a synchronous shell signal failure cannot escape socket cleanup', { timeout: 25_000 }, async t => {
  if (process.env.ACP_SYNC_SHELL_FIXTURE !== '1') {
    const nestedEnv = { ...process.env, ACP_SYNC_SHELL_FIXTURE: '1' };
    delete nestedEnv.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--test',
      '--test-name-pattern=^a synchronous shell signal failure cannot escape socket cleanup$',
      fileURLToPath(import.meta.url)], { encoding: 'utf8', timeout: 20_000, env: nestedEnv });
    assert.match(child.stdout, /shell-signal-fixture-executed/, 'the nested test must actually run');
    assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`.slice(-5000));
    return;
  }
  const originalKill = ChildProcess.prototype.kill;
  let shell;
  t.after(async () => {
    ChildProcess.prototype.kill = originalKill;
    if (shell?.exitCode === null && shell?.signalCode === null) shell.kill('SIGKILL');
  });
  const { tools, client } = await fixture(t, false);
  tools.activate('shell-session');
  const call = client.callTool({ name: 'shell', arguments: { command: 'sleep 90' } });
  call.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 250));
  t.diagnostic('shell-signal-fixture-executed');
  let injected = 0;
  ChildProcess.prototype.kill = function(signal) {
    if (this.spawnfile === '/usr/bin/bwrap' && signal === 'SIGKILL') {
      shell = this; injected++;
      throw Object.assign(new Error('fixture synchronous shell signal failure'), { code: 'EPERM' });
    }
    return originalKill.call(this, signal);
  };
  await assert.rejects(tools.revoke(), /fixture synchronous shell signal failure/);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.throws(() => tools.activate('next'), /ACP_TOOL_PROMPT_OVERLAP/);
  assert.ok(injected >= 2, 'revoke and socket cleanup must both try to signal the shell');
  ChildProcess.prototype.kill = originalKill;
  await tools.revoke(); await call.catch(() => {});
  tools.activate('next'); await tools.revoke();
});
test('malformed or unauthenticated peers cannot call tools', async t => {
  const { tools } = await fixture(t, false);
  const socket = net.createConnection(tools.socketPath);
  socket.once('connect', () => socket.write(JSON.stringify({ token: 'x'.repeat(64) }) + '\n'));
  socket.on('error', () => {});
  await new Promise(resolve => socket.once('close', resolve));
});
test('failed startup removes its private sockets and policy files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tools-startup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const link = path.join(root, 'workspace-link'); await fs.symlink(root, link);
  const before = (await fs.readdir(root)).filter(name => name.startsWith('acp-project-tools-')).sort();
  await assert.rejects(startProjectTools({ workspace: link, grok: true, dependencies: deps, temporaryRoot: root }), /ROOT_INVALID/);
  const after = (await fs.readdir(root)).filter(name => name.startsWith('acp-project-tools-')).sort();
  assert.deepEqual(after, before);
});
test('static client forwards real MCP stdio and ignores loader/Node environment', async t => {
  const { tools } = await fixture(t, false);
  const clientFile = (await inspectProjectClient(deps.root)).file;
  const { StdioClientTransport } = deps.require('@modelcontextprotocol/sdk/client/stdio.js');
  const wire = new StdioClientTransport({ command: '/usr/bin/bwrap', args: [
    '--die-with-parent', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
    '--proc', '/proc', '--dev', '/dev', '--dir', '/opt', '--dir', '/opt/acp-project-tools',
    '--ro-bind', tools.socketPath, '/opt/acp-project-tools/socket', '--ro-bind', clientFile, '/opt/acp-project-tools/client',
    '--setenv', 'LD_PRELOAD', '/missing-project-preload.so', '--setenv', 'NODE_OPTIONS', '--import=/missing-project-import.mjs',
    '--', '/opt/acp-project-tools/client'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ACP_PROJECT_TOOLS_TOKEN: tools.token } });
  const client = new Client({ name: 'static-client-fixture', version: '1' });
  try {
    await client.connect(wire);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['shell', 'web_search']);
    tools.activate('static-client-session');
    assert.equal(payload(await client.callTool({ name: 'shell', arguments: { command: 'pwd' } })).exitCode, 0);
    await tools.revoke();
  } finally { await client.close(); }
});

test('the tool list applies endpoint and per-session allowlist gates', async () => {
  const source = await fs.readFile(new URL('./project-tools.mjs', import.meta.url), 'utf8');
  const piSource = await fs.readFile(new URL('./pi-project-tools.mjs', import.meta.url), 'utf8');
  for (const toolSource of [source, piSource]) {
    assert.match(toolSource, /Read-only host evidence for owner-selected categories/);
    assert.match(toolSource, /Use this tool when the task requests the granted diagnostics/);
    assert.match(toolSource, /without exposing secrets or session identifiers/);
    assert.match(toolSource, /Denials include a reason/);
  }
  // The tool definition and the call handler are gated on the same options, so a
  // sandbox without an endpoint never sees a tool it cannot use.
  assert.match(source, /allowed === null \|\| allowed\.has\('shell'\)/u);
  assert.match(source, /allowed === null \|\| allowed\.has\('web_search'\)/u);
  assert.match(source, /diagnostics === null \|\| allowed !== null && !allowed\.has\('host_diagnostics'\)/u);
  assert.match(source, /if \(allowed !== null && !allowed\.has\(request\.params\.name\)\)/u);
  assert.match(source, /name: 'host_diagnostics'/u);
  assert.match(source, /if \(request\.params\.name === 'host_diagnostics' && diagnostics !== null\)/u);
  // The broker socket is not mounted into the sandbox: the host process makes
  // the call, so a compromised sandbox cannot reach the broker.
  assert.doesNotMatch(source, /--ro-bind', diagnostics\.socketPath/u);
  assert.doesNotMatch(source, /textResult\(\{[^}]*token/u);
  // The sandbox sends only the operation and filters; the host re-authorizes.
  assert.match(source, /const allowed = \['operation', 'filters'\];/u);
});

async function diagnosticsClientFixture(t, onOperation, handshake = { ok: true, ready: true }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-diagnostics-'));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  const socketPath = path.join(root, 'broker.sock');
  const token = 'd'.repeat(64), operations = [], sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '', authenticated = false;
    socket.setEncoding('utf8');
    socket.on('data', data => {
      buffer += data;
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) return;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        const frame = JSON.parse(line);
        if (!authenticated) {
          authenticated = true;
          assert.equal(frame.token, token);
          socket.write(JSON.stringify(handshake) + '\n');
        } else {
          operations.push(frame);
          onOperation(socket, frame);
        }
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  let tools, client;
  t.after(async () => {
    await client?.close();
    for (const socket of sockets) socket.destroy();
    await tools?.close();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });
  tools = await startProjectTools({ workspace, dependencies: deps, diagnostics: { socketPath, token } });
  client = await connect(tools);
  tools.activate('diagnostics-fixture');
  return { tools, client, operations };
}

test('host diagnostics client preserves UTF-8 split across broker chunks', async t => {
  const fx = await diagnosticsClientFixture(t, socket => {
    const bytes = Buffer.from(JSON.stringify({ ok: true, result: { value: 'host 🌟 evidence' } }) + '\n');
    const split = bytes.indexOf(Buffer.from('🌟')) + 1;
    socket.write(bytes.subarray(0, split));
    setTimeout(() => { if (!socket.destroyed) socket.write(bytes.subarray(split)); }, 20);
  });
  const reply = await fx.client.callTool({ name: 'host_diagnostics',
    arguments: { operation: 'host-resource-summary' } });
  assert.equal(reply.isError, undefined);
  assert.deepEqual(payload(reply), { value: 'host 🌟 evidence' });
  assert.equal(fx.operations.length, 1);
});

test('host diagnostics client accepts a near-limit reply fragmented across many chunks', async t => {
  const value = 'x'.repeat(250_000);
  const fx = await diagnosticsClientFixture(t, socket => {
    const bytes = Buffer.from(JSON.stringify({ ok: true, result: { value } }) + '\n');
    let offset = 0;
    const write = () => {
      if (offset >= bytes.length || socket.destroyed) return;
      const next = Math.min(offset + 1024, bytes.length);
      socket.write(bytes.subarray(offset, next));
      offset = next;
      setImmediate(write);
    };
    write();
  });
  const reply = await fx.client.callTool({ name: 'host_diagnostics',
    arguments: { operation: 'host-resource-summary' } });
  assert.equal(reply.isError, undefined);
  assert.equal(payload(reply).value, value);
});

test('host diagnostics client refuses an unsuccessful broker handshake', async t => {
  const fx = await diagnosticsClientFixture(t, socket => {
    socket.write(JSON.stringify({ ok: true, result: { shouldNotBeRead: true } }) + '\n');
  }, { ok: false, reason: 'not-authorized' });
  const reply = await fx.client.callTool({ name: 'host_diagnostics',
    arguments: { operation: 'host-resource-summary' } });
  assert.equal(reply.isError, true);
  assert.equal(fx.operations.length, 0, 'no operation follows a failed handshake');
});

test('host diagnostics client aborts a pending broker request when its turn is revoked', async t => {
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const fx = await diagnosticsClientFixture(t, () => entered());
  const call = fx.client.callTool({ name: 'host_diagnostics',
    arguments: { operation: 'host-resource-summary' } });
  await started;
  let timer;
  try {
    const completed = await Promise.race([fx.tools.revoke().then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 750); })]);
    assert.equal(completed, true, 'revocation must not wait for the broker timeout');
  } finally { clearTimeout(timer); }
  assert.equal((await call).isError, true);
});

test('host diagnostics client rejects malformed or unsolicited broker frames', async t => {
  for (const [name, bytes] of [
    ['invalid UTF-8', Buffer.concat([Buffer.from('{"ok":true,"result":{"value":"'),
      Buffer.from([0xff]), Buffer.from('"}}\n')])],
    ['extra frame', Buffer.from('{"ok":true,"result":{}}\n{"ok":true,"result":{}}\n')],
    ['invalid JSON', Buffer.from('{broken}\n')],
  ]) {
    await t.test(name, async subtest => {
      const fx = await diagnosticsClientFixture(subtest, socket => socket.write(bytes));
      const reply = await fx.client.callTool({ name: 'host_diagnostics',
        arguments: { operation: 'host-resource-summary' } });
      assert.equal(reply.isError, true);
    });
  }
});

test('host diagnostics client reports a closed broker without waiting for timeout', async t => {
  const fx = await diagnosticsClientFixture(t, socket => socket.end());
  let timer;
  try {
    const reply = await Promise.race([fx.client.callTool({ name: 'host_diagnostics',
      arguments: { operation: 'host-resource-summary' } }),
    new Promise(resolve => { timer = setTimeout(() => resolve(null), 750); })]);
    assert.ok(reply, 'a closed broker must finish the request promptly');
    assert.equal(reply.isError, true);
  } finally { clearTimeout(timer); }
});

test('host diagnostics client reports its own timeout as request-timeout', { timeout: 10_000 }, async t => {
  const fx = await diagnosticsClientFixture(t, () => {});
  const reply = await fx.client.callTool({ name: 'host_diagnostics',
    arguments: { operation: 'host-resource-summary' } });
  assert.equal(reply.isError, true);
  assert.equal(payload(reply).reason, 'request-timeout');
});

test('host diagnostics client exchanges results and denials with the local broker', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-real-broker-'));
  const workspace = path.join(root, 'workspace'), socketPath = path.join(root, 'broker.sock');
  await fs.mkdir(workspace);
  const token = 'e'.repeat(64);
  let broker, tools, client, permitted = true;
  t.after(async () => {
    await client?.close();
    await tools?.close();
    if (broker) assert.equal((await broker.close()).closed, true);
    await fs.rm(root, { recursive: true, force: true });
  });
  broker = await startHostDiagnosticsBroker({ socketPath, token,
    authorize: async () => permitted ? true : { reason: 'category-not-granted' },
    collect: async ({ operation }) => ({ operation, value: 'fixture 🌟' }),
    pendingCollections: () => 0 });
  tools = await startProjectTools({ workspace, dependencies: deps, diagnostics: { socketPath, token } });
  assert.ok(!JSON.stringify(tools.mounts).includes(socketPath));
  assert.ok(!JSON.stringify(tools.mounts).includes(token));
  assert.ok(!JSON.stringify(tools.config).includes(token));
  client = await connect(tools);
  const diagnosticsTool = (await client.listTools()).tools.find(tool => tool.name === 'host_diagnostics');
  assert.ok(diagnosticsTool);
  assert.equal(diagnosticsTool.annotations?.readOnlyHint, true);
  tools.activate('diagnostics-real-broker-fixture');
  const request = { name: 'host_diagnostics', arguments: { operation: 'host-resource-summary' } };
  assert.deepEqual(payload(await client.callTool(request)),
    { operation: 'host-resource-summary', value: 'fixture 🌟' });
  permitted = false;
  const denied = await client.callTool(request);
  assert.equal(denied.isError, true);
  assert.equal(payload(denied).reason, 'category-not-granted');
  await tools.revoke();
});

test('host-local diagnostics capability stays in the host and rechecks each MCP request', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-local-diagnostics-'));
  const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace);
  let allowed = true, tools, client;
  const broker = createLocalHostDiagnosticsBroker({
    authorize: ({ phase }) => allowed ? (phase === 'request' ? { ok: true, binding: {} } : true)
      : { reason: 'category-not-granted' },
    collect: ({ operation }) => ({ operation, scope: 'host', value: 'fixture' }),
    pendingCollections: () => 0,
  });
  t.after(async () => { await client?.close(); await tools?.close(); await fs.rm(root, { recursive: true, force: true }); });
  const capability = { request: broker.request, close: broker.close };
  tools = await startProjectTools({ workspace, dependencies: deps, diagnostics: capability });
  // Capturing the capability at startup prevents later caller mutation from
  // substituting another broker; no capability is serialized into the sandbox.
  capability.request = () => assert.fail('mutated capability was used');
  assert.ok(!JSON.stringify(tools.mounts).includes('host-diagnostics-broker'));
  assert.ok(!JSON.stringify(tools.config).includes('host-diagnostics-broker'));
  client = await connect(tools); tools.activate('local-diagnostics-session');
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'host_diagnostics'));
  const call = () => client.callTool({ name: 'host_diagnostics', arguments: { operation: 'network-health' } });
  assert.deepEqual(payload(await call()), { operation: 'network-health', scope: 'host', value: 'fixture' });
  allowed = false;
  const denied = await call(); assert.equal(denied.isError, true);
  assert.equal(payload(denied).reason, 'category-not-granted');
  await tools.revoke();
});

test('host-local diagnostics cleanup remains unconfirmed until timed-out work settles', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-local-diagnostics-held-'));
  const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace);
  let begin, release, tools, client;
  const entered = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const broker = createLocalHostDiagnosticsBroker({ limits: { shutdownTimeoutMs: 25 },
    authorize: ({ phase }) => phase === 'request' ? { ok: true, binding: {} } : true,
    collect: async () => { begin(); await held; return { late: true }; },
    pendingCollections: () => 0,
  });
  t.after(async () => { release(); await client?.close(); await tools?.close(); await fs.rm(root, { recursive: true, force: true }); });
  tools = await startProjectTools({ workspace, dependencies: deps, diagnostics: broker });
  client = await connect(tools); tools.activate('held-diagnostics-session');
  const call = client.callTool({ name: 'host_diagnostics', arguments: { operation: 'network-health' } });
  await entered; await tools.revoke();
  assert.equal((await call).isError, true, 'a retired prompt must not receive the late result');
  await client.close(); client = null;
  await assert.rejects(tools.close(), /ACP_DIAGNOSTICS_CLEANUP_UNCONFIRMED/);
  assert.ok((await fs.lstat(tools.socketPath)).isSocket(), 'failed cleanup is retryable and does not claim removal');
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal((await tools.close()).closed, true);
});

test('an unresponsive host-local worker keeps retirement fenced after the cleanup deadline', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-local-diagnostics-retire-'));
  const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace);
  let begin, release, tools, client;
  const entered = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const diagnostics = { request: async () => { begin(); await held; return { ok: true, result: {} }; },
    close: async () => ({ closed: true }) };
  t.after(async () => { release(); await client?.close(); await tools?.close(); await fs.rm(root, { recursive: true, force: true }); });
  tools = await startProjectTools({ workspace, dependencies: deps, diagnostics });
  client = await connect(tools); tools.activate('held-diagnostics-session');
  const call = client.callTool({ name: 'host_diagnostics', arguments: { operation: 'network-health' } });
  await entered;
  let timer;
  const outcome = await Promise.race([
    tools.revoke().then(() => 'confirmed', error => error.message),
    new Promise(resolve => { timer = setTimeout(() => resolve('test-deadline'), 7000); }),
  ]);
  clearTimeout(timer);
  let fenced = false;
  try { tools.activate('next'); } catch (error) { fenced = /ACP_TOOL_PROMPT_OVERLAP/.test(error.message); }
  release(); await call; await new Promise(resolve => setImmediate(resolve));
  assert.equal(outcome, 'ACP_PROJECT_TOOLS_CLEANUP_UNCONFIRMED');
  assert.equal(fenced, true);
  // A timed-out wait does not abandon the original drain. Once that drain
  // actually settles, a new lease need not perform a redundant retry.
  tools.activate('next'); await tools.revoke();
});

async function memoryOnlyFixture(t, { granted = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-only-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'MEMORY.md'), '# Project memory\nA bounded example\n');
  let current = granted;
  const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root }), isGranted: () => current });
  const tools = await withAcpMemoryAccess(access, () => startProjectTools({ workspace: null, dependencies: deps }));
  t.after(() => tools.close());
  const client = await connect(tools);
  t.after(() => client.close());
  return { root, tools, client, setGranted: value => { current = value; } };
}

test('a project-free agent gets the same bounded memory tools and nothing else', async t => {
  const { tools, client, setGranted } = await memoryOnlyFixture(t);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_search', 'memory_read']);
  assert.deepEqual(tools.memoryToolNames, ['memory_search', 'memory_read']);
  assert.equal(tools.config.name, 'codex-project-tools');
  // No turn lease: the route is closed.
  assert.equal((await client.callTool({ name: 'memory_search', arguments: { query: 'bounded' } })).isError, true);
  tools.activate('memory-only-test');
  const found = payload(await client.callTool({ name: 'memory_search', arguments: { query: 'bounded' } }));
  assert.equal(found.hits[0].text, 'A bounded example');
  // The project route's other tools stay out of reach without a project.
  assert.equal((await client.callTool({ name: 'shell', arguments: { command: 'id' } })).isError, true);
  assert.equal((await client.callTool({ name: 'web_search', arguments: { query: 'example' } })).isError, true);
  // A withdrawn grant closes the route again.
  setGranted(false);
  assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } })).isError, true);
  setGranted(true);
  await tools.revoke();
  assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } })).isError, true);
});

test('the project-free memory route keeps the bounded arguments and the store boundary', async t => {
  const { tools, client } = await memoryOnlyFixture(t);
  tools.activate('memory-only-bounds');
  assert.equal((await client.callTool({ name: 'memory_search', arguments: { query: 'bounded', limit: 9 } })).isError, true);
  assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md', max_lines: 101 } })).isError, true);
  assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md', unexpected: true } })).isError, true);
  assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: '../outside.md' } })).isError, true);
  assert.equal((await client.callTool({ name: 'memory_read', arguments: { file: '/etc/passwd' } })).isError, true);
  const read = payload(await client.callTool({ name: 'memory_read', arguments: { file: 'MEMORY.md' } }));
  assert.equal(read.content, '# Project memory\nA bounded example\n');
  assert.equal(read.file, 'MEMORY.md');
});

test('a writable plain workspace without a Git entry starts project tools while an unprotected .git is refused', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-tools-plain-writable-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  const tools = await startProjectTools({ workspace, writable: true, dependencies: deps });
  t.after(() => tools.close());
  const client = await connect(tools);
  t.after(() => client.close());
  tools.activate('plain-writer');
  const result = payload(await client.callTool({ name: 'shell', arguments: {
    command: 'printf updated > data.txt' } }));
  assert.equal(result.exitCode, 0);
  assert.equal(await fs.readFile(path.join(workspace, 'data.txt'), 'utf8'), 'updated');
  await assert.rejects(fs.access(path.join(workspace, '.git')), error => error?.code === 'ENOENT');
  // A Git entry that appears later has no read-only mount, so commands stop.
  await fs.mkdir(path.join(workspace, '.git'));
  const later = await client.callTool({ name: 'shell', arguments: { command: 'printf changed > data.txt' } });
  assert.equal(await fs.readFile(path.join(workspace, 'data.txt'), 'utf8'), 'updated');
  assert.notEqual(later.isError === true ? 1 : payload(later).exitCode, 0);
  const repository = path.join(root, 'repository');
  await fs.mkdir(path.join(repository, '.git'), { recursive: true });
  await assert.rejects(startProjectTools({ workspace: repository, writable: true, dependencies: deps }),
    /ACP_PROJECT_TOOLS_TARGET_INVALID/);
});

test('a project-free server starts only with the memory feature and the current grant', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-only-start-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'MEMORY.md'), 'example\n');
  // The memory feature is off and no diagnostics endpoint is granted: no route.
  await assert.rejects(startProjectTools({ workspace: null, dependencies: deps }), /ACP_PROJECT_TOOLS_TARGET_INVALID/);
  // The feature is on but the current grant does not permit the route. The
  // memory tools narrow away; the session still starts.
  const refused = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root }), isGranted: () => false });
  const narrowed = await withAcpMemoryAccess(refused, () => startProjectTools({ workspace: null, dependencies: deps }));
  t.after(() => narrowed.close());
  const narrowedClient = await connect(narrowed);
  t.after(() => narrowedClient.close());
  assert.deepEqual((await narrowedClient.listTools()).tools.map(tool => tool.name), [],
    'an unavailable grant narrows the memory route away');
  // A project-free server never carries a project tool.
  const allowed = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root }), isGranted: () => true });
  await assert.rejects(withAcpMemoryAccess(allowed, () => startProjectTools({ workspace: null, dependencies: deps, allowedTools: ['shell'] })),
    /ACP_PROJECT_TOOLS_ALLOWLIST_INVALID/);
});

test('a project-free server does not serve host diagnostics', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-only-diagnostics-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'MEMORY.md'), '# Project memory\nA bounded example\n');
  const calls = [];
  const diagnostics = { request: async ({ operation }) => {
    calls.push(operation);
    return { ok: true, result: { operation } };
  }, close: async () => ({ closed: true }) };
  const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root }), isGranted: () => true });
  const tools = await withAcpMemoryAccess(access, () => startProjectTools({ workspace: null, dependencies: deps, diagnostics }));
  t.after(() => tools.close());
  const client = await connect(tools);
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_search', 'memory_read']);
  tools.activate('memory-only-diagnostics');
  assert.equal((await client.callTool({ name: 'host_diagnostics', arguments: { operation: 'host-resource-summary' } })).isError, true);
  assert.deepEqual(calls, []);
  assert.equal((await client.callTool({ name: 'shell', arguments: { command: 'id' } })).isError, true);
  await assert.rejects(withAcpMemoryAccess(access, () => startProjectTools({ workspace: null, dependencies: deps,
    diagnostics, allowedTools: ['host_diagnostics'] })), /ACP_PROJECT_TOOLS_ALLOWLIST_INVALID/);
});

test('a project-free server without the memory feature has no diagnostics route', async () => {
  const calls = [];
  const diagnostics = { request: async ({ operation }) => {
    calls.push(operation);
    return { ok: true, result: { operation } };
  }, close: async () => ({ closed: true }) };
  await assert.rejects(startProjectTools({ workspace: null, dependencies: deps, diagnostics }),
    /ACP_PROJECT_TOOLS_TARGET_INVALID/);
  assert.deepEqual(calls, []);
});

test('the project-free memory route coexists with the offline tool network policy', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-memory-only-offline-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'MEMORY.md'), '# Project memory\nA bounded example\n');
  const calls = [];
  const diagnostics = { request: async ({ operation }) => {
    calls.push(operation);
    return { ok: true, result: { operation } };
  }, close: async () => ({ closed: true }) };
  const access = createAcpMemoryAccess({ reader: memoryReaderModule.createMemoryReader({ root }), isGranted: () => true });
  const tools = await withAcpMemoryAccess(access, () => startProjectTools({ workspace: null, dependencies: deps,
    diagnostics, toolNetworkDisabled: true }));
  t.after(() => tools.close());
  const client = await connect(tools);
  t.after(() => client.close());
  // The memory read is a host-local bounded read. The offline policy keeps the
  // network-capable services out of the route.
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['memory_search', 'memory_read']);
  tools.activate('memory-only-offline');
  const found = await client.callTool({ name: 'memory_search', arguments: { query: 'bounded' } });
  assert.equal(payload(found).hits[0].text, 'A bounded example');
  assert.equal((await client.callTool({ name: 'host_diagnostics', arguments: { operation: 'host-resource-summary' } })).isError, true);
  assert.deepEqual(calls, [], 'the offline policy never reaches the diagnostics endpoint');
});

test("offline project tools refuse a directly requested web search", async (t) => {
  const { tools, client } = await fixture(t, false, null, { toolNetworkDisabled: true });
  tools.activate("offline-check");
  const result = await client.callTool({ name: "web_search", arguments: { query: "example" } });
  assert.equal(result.isError, true);
  assert.equal(payload(result).reason, "tool-not-allowed");
  await tools.revoke();
});

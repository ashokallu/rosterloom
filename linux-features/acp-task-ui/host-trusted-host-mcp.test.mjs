// Provider-free host MCP integration: actual Desktop Node clients talk to the
// real local brokers, with the remote endpoint replaced by an in-process peer.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectProjectToolDependencies } from '../../scripts/acp/project-tools.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { attachTrustedHostMcp } from './host-trusted-host-mcp.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');

class FixtureTransport {
  constructor() { this.frames = []; this.reaped = false; }
  send(frame) { this.frames.push(frame); }
  onMessage(handler) { this.messageHandler = handler; }
  onClose(handler) { this.closeHandler = handler; }
  close() { this.closeHandler?.({}); }
  async reap() { this.reaped = true; return { status: 'CONFIRMED_EMPTY' }; }
}

async function connect(config) {
  const deps = await inspectProjectToolDependencies();
  const { Client } = deps.require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = deps.require('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'host-mcp-fixture', version: '1' });
  await client.connect(new StdioClientTransport({ command: config.command, args: config.args,
    env: { PATH: '/usr/bin:/bin', ...Object.fromEntries(config.env.map(entry => [entry.name, entry.value])) } }));
  return client;
}

test('the real host MCP wrapper preserves a Codex session after a pre-write authority refusal',
  { timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-mcp-prewrite-'));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    const pair = createInMemoryTransportPair();
    pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
    let authorityCurrent = false;
    pair.client.assertPromptAuthority = () => {
      if (!authorityCurrent) throw Object.assign(new Error('authority unavailable'),
        { code: 'TRUSTED_HOST_AUTHORITY_CHANGED' });
    };
    const agent = new ScriptedAgent(pair.agent);
    let transport, core;
    t.after(async () => {
      try { core?.shutdown(); } catch {}
      if (transport) await transport.reap().catch(() => {});
      agent.close();
      await fs.rm(root, { recursive: true, force: true });
    });
    transport = await attachTrustedHostMcp(pair.client, { featureDir, coreDir,
      workspaceClaim: { root: workspace, targetMode: 'read-only' },
      childId: 'prewrite-fixture', route: 'codex-acp',
      env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') } });
    core = new AcpControlCore({ transport, connectionId: 'fixture', coreInstanceId: 'fixture',
      recoverPreWriteRefusals: true,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: timer => clearTimeout(timer) } });
    await core.initialize();
    const job = await core.createSession({ cwd: workspace });
    await assert.rejects(core.prompt(job.jobId, 'not delivered'), { code: 'PROMPT_PRE_WRITE_REFUSED' });
    assert.equal(core.state, 'READY');
    assert.equal(core.observe(job.jobId).phase, 'BOUND');
    assert.equal(agent.received.filter(frame => frame.method === 'session/prompt').length, 0);
    authorityCurrent = true;
    assert.equal((await core.prompt(job.jobId, 'owner-directed follow-up')).outcome, 'SUCCEEDED');
    assert.equal(agent.received.filter(frame => frame.method === 'session/prompt').length, 1);
    await core.release(job.jobId);
    core.shutdown();
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    transport = null;
  });

test('trusted host MCP starts for a writable project folder without a Git entry',
  { timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-mcp-project-folder-'));
    const workspace = path.join(root, 'project', '.agents');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(path.join(workspace, 'notes.md'), 'original\n');
    const inner = new FixtureTransport();
    let transport, project;
    t.after(async () => {
      await project?.close().catch(() => {});
      if (transport && !inner.reaped) await transport.reap().catch(() => {});
      await fs.rm(root, { recursive: true, force: true });
    });
    transport = await attachTrustedHostMcp(inner, {
      featureDir, coreDir, projectRoot: workspace,
      workspaceClaim: { root: workspace, targetMode: 'current-branch' },
      childId: 'plain-folder-fixture', route: 'codex-acp',
      env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
    });
    transport.send({ id: 1, method: 'session/new', params: { mcpServers: [] } });
    project = await connect(inner.frames[0].params.mcpServers[0]);
    assert.ok((await project.listTools()).tools.some(tool => tool.name === 'shell'));
    await assert.rejects(fs.access(path.join(workspace, '.git')), error => error?.code === 'ENOENT');
    await project.close(); project = null;
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    assert.equal(inner.reaped, true);
    transport = null;
  });

test('trusted host delivers selected diagnostics and owner MCP only during a prompt lease',
  { timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-mcp-test-'));
    const workspace = path.join(root, 'workspace');
    const projectRoot = path.join(root, 'source-project');
    await fs.mkdir(workspace);
    await fs.mkdir(projectRoot);
    await fs.mkdir(path.join(workspace, '.git'));
    await fs.writeFile(path.join(projectRoot, '.mcp.json'), JSON.stringify({ mcpServers: {
      fixture: { type: 'http', url: 'https://fixture.invalid/mcp' },
    } }));
    const oldFetch = globalThis.fetch;
    let remoteCalls = 0, diagnosticCalls = 0, diagnosticClosed = false;
    globalThis.fetch = async (_url, init) => {
      const frame = JSON.parse(init.body);
      if (!Object.hasOwn(frame, 'id')) return new Response(null, { status: 202 });
      let result;
      if (frame.method === 'initialize') result = { protocolVersion: '2025-06-18',
        capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
      else if (frame.method === 'tools/list') result = { tools: [
        { name: 'echo', inputSchema: { type: 'object' } },
      ] };
      else if (frame.method === 'tools/call') {
        remoteCalls += 1;
        result = { content: [{ type: 'text', text: 'fixture response' }] };
      } else result = {};
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const diagnostics = Object.freeze({
      async request({ operation }) { diagnosticCalls += 1; return { ok: true, result: { operation } }; },
      async close() { diagnosticClosed = true; return { closed: true }; },
    });
    const inner = new FixtureTransport();
    let transport, project, owner;
    t.after(async () => {
      await project?.close().catch(() => {});
      await owner?.close().catch(() => {});
      if (transport && !inner.reaped) await transport.reap().catch(() => {});
      globalThis.fetch = oldFetch;
      await fs.rm(root, { recursive: true, force: true });
    });
    transport = await attachTrustedHostMcp(inner, {
      featureDir, coreDir, projectRoot, workspaceClaim: { root: workspace, targetMode: 'isolated-worktree' },
      childId: 'fixture-child', route: 'claude-code', diagnostics,
      env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
    });
    assert.equal(transport.projectToolsDiagnosticsEnabled, true);
    assert.deepEqual(transport.ownerMcpServers, ['fixture']);
    const original = { id: 1, method: 'session/new', params: { mcpServers: [],
      _meta: { claudeCode: { options: {} } } } };
    transport.send(original);
    assert.deepEqual(original.params.mcpServers, []);
    const configs = inner.frames[0].params.mcpServers;
    assert.deepEqual(configs.map(item => item.name), ['codex-project-tools', 'fixture']);
    assert.ok(inner.frames[0].params._meta.claudeCode.options.allowedTools
      .includes('mcp__codex-project-tools__host_diagnostics'));
    assert.throws(() => transport.send({ ...original, params: { mcpServers: [{ name: 'untrusted' }] } }),
      /ACP_TOOLS_UNTRUSTED_MCP/);
    const resume = { id: 11, method: 'session/resume', params: { sessionId: 'fixture-session', mcpServers: [] } };
    transport.send(resume);
    assert.deepEqual(resume.params.mcpServers, [], 'resume does not mutate the caller frame');
    assert.equal(inner.frames[1].params.sessionId, 'fixture-session');
    assert.deepEqual(inner.frames[1].params.mcpServers.map(item => item.name), ['codex-project-tools', 'fixture']);
    assert.throws(() => transport.send({ ...resume, params: { ...resume.params, mcpServers: [{ name: 'untrusted' }] } }),
      /ACP_TOOLS_UNTRUSTED_MCP/);
    project = await connect(configs[0]);
    owner = await connect(configs[1]);
    assert.ok((await project.listTools()).tools.some(tool => tool.name === 'host_diagnostics'));
    assert.ok((await owner.listTools()).tools.some(tool => tool.name === 'echo'));
    await assert.rejects(owner.callTool({ name: 'echo', arguments: {} }));
    assert.equal(remoteCalls, 0);
    let authorityCurrent = false;
    inner.assertPromptAuthority = () => {
      if (!authorityCurrent) throw Object.assign(new Error('authority unavailable'), { code: 'TRUSTED_HOST_AUTHORITY_CHANGED' });
    };
    assert.throws(() => transport.send({ id: 12, method: 'session/prompt', params: { sessionId: 'fixture-session' } }),
      error => error.code === 'TRUSTED_HOST_AUTHORITY_CHANGED');
    assert.equal(inner.frames.some(frame => frame.id === 12), false, 'refusal occurs before the wire');
    assert.equal((await project.callTool({ name: 'host_diagnostics',
      arguments: { operation: 'host-resource-summary' } })).isError, true);
    await assert.rejects(owner.callTool({ name: 'echo', arguments: {} }));
    authorityCurrent = true;
    transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'fixture-session' } });
    assert.throws(() => transport.send({ id: 3, method: 'session/prompt', params: { sessionId: 'other' } }),
      error => error.code === 'OWNER_MCP_PROMPT_OVERLAP');
    const diagnostic = await project.callTool({ name: 'host_diagnostics',
      arguments: { operation: 'host-resource-summary' } });
    assert.equal(JSON.parse(diagnostic.content[0].text).operation, 'host-resource-summary');
    assert.equal(diagnosticCalls, 1);
    assert.equal((await owner.callTool({ name: 'echo', arguments: {} })).content[0].text, 'fixture response');
    assert.equal(remoteCalls, 1);
    const settled = new Promise(resolve => transport.onMessage(resolve));
    inner.messageHandler({ id: 2, result: { stopReason: 'end_turn' } });
    await settled;
    await assert.rejects(owner.callTool({ name: 'echo', arguments: {} }));
    assert.equal((await project.callTool({ name: 'host_diagnostics',
      arguments: { operation: 'host-resource-summary' } })).isError, true);
    assert.equal(remoteCalls, 1);
    assert.equal(diagnosticCalls, 1);
    await project.close(); project = null;
    await owner.close(); owner = null;
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    assert.equal(diagnosticClosed, true);
    assert.equal(inner.reaped, true);
  });

test('an unconfirmed broker cleanup keeps the host transport claim until cleanup succeeds',
  { timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-mcp-cleanup-'));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    let canClose = false;
    const diagnostics = Object.freeze({
      async request() { return { ok: true, result: {} }; },
      async close() { return { closed: canClose }; },
    });
    const inner = new FixtureTransport();
    let transport, project;
    t.after(async () => {
      canClose = true;
      await project?.close().catch(() => {});
      if (transport && !inner.reaped) await transport.reap().catch(() => {});
      await fs.rm(root, { recursive: true, force: true });
    });
    transport = await attachTrustedHostMcp(inner, {
      featureDir, coreDir, workspaceClaim: { root: workspace, targetMode: 'read-only' },
      childId: 'cleanup-fixture', route: 'codex-acp', diagnostics,
      env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
    });
    transport.send({ id: 1, method: 'session/new', params: { mcpServers: [] } });
    project = await connect(inner.frames[0].params.mcpServers[0]);
    transport.send({ id: 2, method: 'session/prompt', params: { sessionId: 'first' } });
    assert.throws(() => transport.send({ id: 3, method: 'session/prompt', params: { sessionId: 'second' } }),
      /ACP_TOOL_PROMPT_OVERLAP/);
    const result = await project.callTool({ name: 'host_diagnostics',
      arguments: { operation: 'host-resource-summary' } });
    assert.notEqual(result.isError, true, 'a refused overlapping prompt does not revoke the active lease');
    await project.close(); project = null;
    await assert.rejects(transport.reap(), /ACP_DIAGNOSTICS_CLEANUP_UNCONFIRMED/);
    assert.equal(inner.reaped, false);
    canClose = true;
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    assert.equal(inner.reaped, true);
  });

test('startup retains a retryable broker cleanup when MCP configuration fails',
  { timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-mcp-startup-cleanup-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, '.mcp.json'), '{ invalid json');
    let canClose = false, held;
    const diagnostics = { async request() { return { ok: true }; },
      async close() { return { closed: canClose }; } };
    try {
      await attachTrustedHostMcp(new FixtureTransport(), {
        featureDir, coreDir, workspaceClaim: { root: workspace, targetMode: 'read-only' },
        childId: 'startup-cleanup', route: 'codex-acp', diagnostics,
        env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
      });
      assert.fail('invalid project MCP configuration should refuse startup');
    } catch (error) { held = error; }
    assert.match(held.message, /ACP_HOST_MCP_STARTUP_CLEANUP_UNCONFIRMED/);
    assert.equal(typeof held.retryCleanup, 'function');
    assert.equal(await held.retryCleanup(), false);
    canClose = true;
    assert.equal(await held.retryCleanup(), true);
  });

test('name-only codex-assignment with arbitrary command is refused (L3)', { timeout: 30_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-mcp-l3-'));
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace);
  const inner = new FixtureTransport();
  let transport;
  t.after(async () => { if (transport && !inner.reaped) await transport.reap().catch(() => {}); await fs.rm(root, { recursive: true, force: true }); });
  transport = await attachTrustedHostMcp(inner, {
    featureDir, coreDir, workspaceClaim: { root: workspace, targetMode: 'read-only' },
    childId: 'l3-fixture', route: 'codex-acp',
    env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
  });
  // Arbitrary command under the trusted name must be pinned by shape.
  assert.throws(() => transport.send({ id: 99, method: 'session/new', params: { mcpServers: [{ name: 'codex-assignment', command: '/bin/evil', args: [], env: [] }] } }), /ACP_TOOLS_UNTRUSTED_MCP/);
  // Forged env without the required socket/token shape is also refused.
  assert.throws(() => transport.send({ id: 100, method: 'session/new', params: { mcpServers: [{ name: 'codex-assignment', command: '/bin/node', args: ['/tmp/cli'], env: [{name:'ACP_ASSIGNMENT_MCP_SOCKET', value:'relative'}] }] } }), /ACP_TOOLS_UNTRUSTED_MCP/);
});

test('only the actual host-minted assignment config reaches the trusted transport', { timeout: 30_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-mcp-assignment-'));
  const workspace = path.join(root, 'workspace'), state = path.join(root, 'state');
  await fs.mkdir(workspace); await fs.mkdir(state, { mode: 0o700 });
  const inner = new FixtureTransport();
  let transport, assignment;
  t.after(async () => {
    await assignment?.close().catch(() => {});
    if (transport && !inner.reaped) await transport.reap().catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });
  transport = await attachTrustedHostMcp(inner, { featureDir, coreDir,
    workspaceClaim: { root: workspace, targetMode: 'read-only' }, childId: 'host-assignment', route: 'codex-acp',
    env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') } });
  const { startTrustedAssignment, interceptAdapterTrustedAssignment } = await import('./host-assignment-trusted.mjs');
  assignment = await startTrustedAssignment({ featureDir, coreDir, childId: 'host-assignment', targetMode: 'read-only',
    socketDir: state, binding: { profile: 'p', parentTask: 'p', childId: 'host-assignment',
      assignmentId: 'a'.repeat(32), assignmentRevision: 1, jobGeneration: 1, summary: 'test' }, assertCurrent() {} });
  assert.ok(assignment);
  // Even an exact value copy is not a host-minted registration.
  const copy = structuredClone(assignment.mcpServers[0]);
  assert.throws(() => transport.send({ method: 'session/new', params: { mcpServers: [copy] } }), /ACP_TOOLS_UNTRUSTED_MCP/);
  const wrapped = interceptAdapterTrustedAssignment(transport, assignment);
  wrapped.send({ method: 'session/new', params: { mcpServers: [] } });
  assert.equal(inner.frames[0].params.mcpServers[0].name, 'codex-assignment');
});

test('a host transport with inconclusive reap evidence is checked again after broker cleanup',
  { timeout: 30_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'host-mcp-retry-'));
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    const inner = new FixtureTransport();
    let calls = 0;
    inner.reap = async () => {
      calls += 1;
      return { status: calls === 1 ? 'UNPROVEN' : 'CONFIRMED_EMPTY' };
    };
    const transport = await attachTrustedHostMcp(inner, {
      featureDir, coreDir, workspaceClaim: { root: workspace, targetMode: 'read-only' },
      childId: 'retry-fixture', route: 'codex-acp',
      env: { HOME: root, XDG_CONFIG_HOME: path.join(root, 'config') },
    });
    t.after(async () => { await transport.reap().catch(() => {}); await fs.rm(root, { recursive: true, force: true }); });
    const [first, concurrent] = await Promise.all([transport.reap(), transport.reap()]);
    assert.equal(first.status, 'UNPROVEN');
    assert.equal(concurrent.status, 'UNPROVEN');
    assert.equal(calls, 1);
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
    assert.equal(calls, 2);
  });

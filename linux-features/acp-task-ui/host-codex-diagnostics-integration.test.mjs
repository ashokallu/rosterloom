import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store.mjs';
import { createCodexReadOnlyAdapter } from './host-codex-adapter.mjs';
import { prepareSessionHome } from './host-session-home.mjs';
import { CODEX_RUNTIME_VERSIONS } from './host-codex-runtime.mjs';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { inspectProjectToolDependencies } from '../../scripts/acp/project-tools.mjs';
import { createProjectToolsTransport } from '../../scripts/acp/project-tools-transport.mjs';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const coreDir = path.resolve(featureDir, '../../scripts/acp');
const require = createRequire(import.meta.url);
const { rendererBridgeSource } = require('./host-renderer-bridge.js');
const { ROUTES } = require('./host-main-bridge.js');
const { acpTurnPickerFactory } = require('./patch.js');
const revision = 'a'.repeat(64);
const origin = { conversationId: 'fixture-task', sourceThreadId: 'fixture-task', sourceTurnId: 'fixture-turn',
  sourceHostId: 'local', sourceCallId: 'fixture-send' };

function ownerPanelFixture({ hostBridge, workspace, catalogRevision }) {
  function findNode(root, predicate) {
    for (const child of root.children || []) {
      if (predicate(child)) return child;
      const match = findNode(child, predicate);
      if (match) return match;
    }
    return null;
  }
  class Element {
    constructor(tagName) { this.tagName = tagName; this.children = []; this.attributes = {};
      this.listeners = {}; this.isConnected = true; this._text = ''; this.value = ''; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; }
    getAttribute(name) { return this.attributes[name] ?? null; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    insertBefore(child, reference) {
      if (!reference) return this.appendChild(child);
      child.remove();
      const index = this.children.indexOf(reference);
      if (index < 0) throw Error('insertBefore reference is not a child');
      child.parentNode = this; this.children.splice(index, 0, child); return child;
    }
    append(...children) { children.forEach(child => this.appendChild(child)); }
    replaceChildren(...children) { this._text = ''; this.children = []; this.append(...children); }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); }
    querySelector(selector) {
      const attribute = /^\[([a-z0-9-]+)\]$/.exec(selector);
      return findNode(this, node => attribute ? node.attributes?.[attribute[1]] !== undefined : node.tagName === selector);
    }
    querySelectorAll(selector) {
      if (!['[data-acp-focus]', '[data-acp-role-controls] input, [data-acp-role-controls] select',
        '[data-acp-role-write-state]', '[data-acp-view-choice]'].includes(selector)) throw Error('unsupported fixture selector');
      const found = [];
      function visit(root, inRoles = false) {
        for (const child of root.children || []) {
          const inControls = inRoles || child.attributes?.['data-acp-role-controls'] !== undefined;
          if (selector === '[data-acp-focus]' && child.attributes?.['data-acp-focus'] ||
              selector === '[data-acp-role-write-state]' && child.attributes?.['data-acp-role-write-state'] !== undefined ||
              selector === '[data-acp-view-choice]' && child.attributes?.['data-acp-view-choice'] !== undefined ||
              selector === '[data-acp-role-controls] input, [data-acp-role-controls] select' &&
                inControls && ['input', 'select'].includes(child.tagName)) found.push(child);
          visit(child, inControls);
        }
      }
      visit(this); return found;
    }
    contains(target) { return this === target || this.children.some(child => child.contains?.(target)); }
    focus() { document.activeElement = this; }
    fire(name) { this.listeners[name]?.({ currentTarget: this, target: this }); }
  }
  const listeners = new Map();
  const document = { activeElement: null, visibilityState: 'visible',
    createElement: tag => new Element(tag), createTextNode: text => ({ textContent: text }),
    addEventListener: (name, callback) => listeners.set(name, callback),
    dispatchEvent: event => listeners.get(event.type)?.(event) };
  const agent = { kind: 'codex-acp', label: 'Codex', eligible: true, status: 'ready',
    catalogRevision, runtimeRevision: revision,
    modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    modelOptions: [{ id: 'fixture-model', label: 'Fixture', effortOptions: [{ id: 'low', label: 'Low' }] }] };
  const bridge = { agentInventoryReady: true, agentInventoryObservedAtMs: Date.now(),
    eligibleAgents: [{ kind: agent.kind, label: agent.label }], agents: [agent],
    prepareGrant: payload => hostBridge.prepareGrant(payload),
    grantCommit: payload => hostBridge.grantCommit(payload),
    abortGrant: payload => hostBridge.abortGrant(payload),
    readPlanAutoApproval: async () => ({ available: true, enabled: false,
      revision: '00000000-0000-4000-8000-000000000001' }) };
  let nextTimer = 0;
  const context = { document, __codexLinuxAcpTaskUiBridge: bridge, Date,
    setTimeout: () => ++nextTimer, clearTimeout: () => {},
    Event: class { constructor(type) { this.type = type; } },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options?.detail; } },
    Promise, Map, Set, WeakMap, crypto: webcrypto };
  context.globalThis = context;
  const picker = vm.runInNewContext(`(${acpTurnPickerFactory.toString()})()`, context);
  const mount = new Element('div');
  const entry = picker.Entry({ jsx: (_, props) => props, taskId: origin.conversationId,
    projectRoot: workspace, submitKey: () => {} });
  entry.ref(mount);
  return { picker, mount, findNode, detach() { mount.isConnected = false; entry.ref(null); } };
}

test('default host diagnostics reach the Codex managed transport', { timeout: 30_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-adapter-diagnostics-'));
  const workspace = path.join(root, 'workspace'), state = path.join(root, 'state');
  let host, adapter, sent, releaseRevoked, resolveFirst, rejectFirst, currentChild, panel;
  const firstCalls = new Promise((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
  firstCalls.catch(() => {});
  const afterRevocation = new Promise(resolve => { releaseRevoked = resolve; });
  const peers = [];
  t.after(async () => {
    releaseRevoked();
    panel?.detach();
    const errors = [];
    try { if (sent) await sent; } catch (error) { errors.push(error); }
    try {
      if (host) assert.equal((await host.shutdown({ deadlineMs: 3000 })).confirmedEmpty, true);
      else if (adapter) assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    } catch (error) { errors.push(error); }
    for (const peer of peers) try { peer.assertHealthy(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, `fixture cleanup unconfirmed; retained at ${root}`);
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(workspace); await fs.mkdir(state);
  const dependencies = await inspectProjectToolDependencies(process.env.ACP_PROJECT_TOOL_TEST_HOME ?? os.homedir());
  const { Client } = dependencies.require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = dependencies.require('@modelcontextprotocol/sdk/client/stdio.js');

  const config = () => [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: 'read-only', options: [{ value: 'read-only', name: 'Read only' }] },
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fixture-model',
      options: [{ value: 'fixture-model', name: 'Fixture' }] },
    { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }] },
  ];
  class SyntheticTransport {
    constructor(options = null, childId = null) {
      this.options = options; this.childId = childId; this.pair = createInMemoryTransportPair();
      const pending = new Map(), pair = this.pair;
      const wire = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
        onMessage: handler => pair.agent.onMessage(frame => {
          handler(frame);
          if (pending.has(frame.id) && typeof frame.method !== 'string') {
            pending.get(frame.id)(frame); pending.delete(frame.id);
          }
        }) };
      const peer = new ScriptedAgent(wire, { handlers: {
        'session/new'(frame, agent) {
          if (childId) assert.equal(frame.params.mcpServers[0]?.name, 'codex-project-tools');
          else assert.deepEqual(frame.params.mcpServers, []);
          agent.sendResult(frame.id, { sessionId: 'fixture-session', configOptions: config() });
        },
        'session/set_config_option'(frame, agent) { agent.sendResult(frame.id, { configOptions: config() }); },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
        'session/prompt': (frame, agent) => {
          void (async () => {
            assert.ok(childId && options, 'only the project session may receive the prompt');
            currentChild = childId;
            const timing = path.join(state, 'startup-timings.jsonl');
            const rows = (await fs.readFile(timing, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
            const expected = rows.find(row => row.key === childId && row.phase === 'child-created');
            assert.ok(expected, 'the host must have written this child timing');
            await fs.appendFile(timing, JSON.stringify({ at: expected.at, key: 'other-child', phase: 'foreign-fixture' }) + '\n');
            const args = options.args;
            const socketAt = args.indexOf('/opt/acp-project-tools/socket');
            const clientAt = args.indexOf('/opt/acp-project-tools/client');
            assert.equal(args[socketAt - 2], '--ro-bind');
            assert.equal(args[clientAt - 2], '--ro-bind');
            const client = new Client({ name: 'confined-codex-fixture', version: '1' });
            const transport = new StdioClientTransport({ command: '/usr/bin/bwrap', args: [
              '--die-with-parent', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session',
              '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
              '--ro-bind-try', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--dir', '/opt',
              '--dir', '/opt/acp-project-tools', '--ro-bind', args[socketAt - 1], '/opt/acp-project-tools/socket',
              '--ro-bind', args[clientAt - 1], '/opt/acp-project-tools/client', '--', '/bin/bash', '-c',
              'test ! -e "$1" || exit 73; exec /opt/acp-project-tools/client', 'fixture', timing,
            ], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8',
              ACP_PROJECT_TOOLS_TOKEN: options.env.ACP_PROJECT_TOOLS_TOKEN } });
            try {
              await client.connect(transport);
              const call = async (id, operation) => {
                const input = { server: 'codex-project-tools', tool: 'host_diagnostics', arguments: { operation } };
                agent.sendNotification('session/update', { sessionId: 'fixture-session', update: {
                  sessionUpdate: 'tool_call', toolCallId: id, title: 'Host diagnostics', kind: 'execute',
                  status: 'in_progress', _meta: { is_mcp_tool_call: true }, rawInput: input } });
                const approval = new Promise(resolve => pending.set(id, resolve));
                agent.sendRaw({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
                  sessionId: 'fixture-session', _meta: { is_mcp_tool_approval: true },
                  toolCall: { toolCallId: id, kind: 'execute', status: 'pending', rawInput: input },
                  options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }] } });
                assert.deepEqual((await approval).result.outcome, { outcome: 'selected', optionId: 'allow' });
                const reply = await client.callTool({ name: 'host_diagnostics', arguments: { operation } });
                agent.sendNotification('session/update', { sessionId: 'fixture-session', update: {
                  sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' } });
                return reply;
              };
              const selected = await call('fixture-selected', 'lifecycle-timing');
              const resources = await call('fixture-resources', 'host-resource-summary');
              resolveFirst({ expected, selected, resources });
              await afterRevocation;
              const revoked = await call('fixture-revoked', 'lifecycle-timing');
              assert.equal(revoked.isError, true);
              assert.equal(JSON.parse(revoked.content[0].text).reason, 'owner-grant-changed');
            } finally { await client.close(); }
            agent.sendNotification('session/update', { sessionId: 'fixture-session', update: {
              sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } });
            agent.sendResult(frame.id, { stopReason: 'end_turn' });
          })().catch(error => { peer.errors.push(error); rejectFirst(error); peer.close('synthetic peer failed'); });
        },
      } });
      peers.push(peer);
    }
    send(frame) { return this.pair.client.send(frame); }
    onMessage(handler) { return this.pair.client.onMessage(handler); }
    onClose(handler) { return this.pair.client.onClose(handler); }
    close(reason) { return this.pair.client.close(reason); }
    get closed() { return this.pair.client.closed; }
    async reap() {
      this.close('fixture reaped');
      return { status: 'CONFIRMED_EMPTY', remainingMembers: 0, networkAccepted: 0, networkDenied: 0,
        networkTotal: 0, networkAuthorities: [], networkDeniedAuthorities: [] };
    }
  }
  const proof = { prerequisitesVerified: true, runtimeRevision: revision,
    adapterVersion: CODEX_RUNTIME_VERSIONS.adapter, cliVersion: CODEX_RUNTIME_VERSIONS.cli };
  adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir,
    runtimeRole: { admittedBy: 'fixture', roleId: 'codex-readonly-contributor', evidence: 'synthetic', runtimeRevision: revision },
    verifyRuntime: async () => proof, resolveReadOnlyTarget: async () => '/workspace',
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    createConfinedTransport: async options => {
      if (!options?.projectRoot) return { confined: true, transport: new SyntheticTransport() };
      const homes = path.join(state, 'session-homes');
      await prepareSessionHome(homes, path.join(homes, options.childId), [], 'FIXTURE_SESSION_HOME_INVALID');
      class ProjectWire extends SyntheticTransport { constructor(raw) { super(raw, options.childId); } }
      const transport = await createProjectToolsTransport(ProjectWire, { command: '/usr/bin/bwrap',
        args: ['--ro-bind', workspace, '/workspace', '--', '/bin/true'],
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } },
      // This synthetic transport runs in the test process, not a packaged app.
      { diagnostics: options.diagnostics, node: process.execPath });
      return { confined: true, transport };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const readiness = await adapter.readinessCheck();
  assert.equal(readiness.eligible, true);
  host = createAcpChildTaskHost({ rootDir: state, storeFactory: createChildTaskStore });
  host.registerAgentAdapter(adapter);
  const posted = [];
  const post = async (route, payload) => {
    posted.push({ route, params: structuredClone(payload.params) });
    if (route === ROUTES.prepareGrant) return host.prepareGrant(payload.params);
    if (route === ROUTES.grantCommit) return host.grantCommit(payload.params);
    if (route === ROUTES.abortGrant) return host.abortGrant(payload.params);
    throw Error('unexpected renderer bridge route');
  };
  const source = rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post' })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})');
  const context = { post, setTimeout, clearTimeout };
  vm.runInNewContext(source, context);
  const bridge = context.__codexLinuxAcpTaskUiBridge;
  panel = ownerPanelFixture({ hostBridge: bridge, workspace, catalogRevision: readiness.catalogRevision });
  for (let index = 0; index < 6; index++) await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
  const input = panel.findNode(panel.mount, node => node.tagName === 'input' && node.value === 'codex-acp');
  assert.ok(input, 'the owner panel must offer the fixture agent');
  input.checked = true; input.fire('change');
  const model = panel.findNode(panel.mount, node => node.attributes?.['aria-label'] === 'Codex model');
  model.value = 'fixture-model'; model.fire('change');
  const effort = panel.findNode(panel.mount, node => node.attributes?.['aria-label'] === 'Codex reasoning effort');
  effort.value = 'low'; effort.fire('change');
  const sandboxed = panel.findNode(panel.mount, node => node.attributes?.['data-acp-trusted-host-choice'] === 'read-only');
  assert.ok(sandboxed, 'the owner must choose the process access');
  sandboxed.checked = true; sandboxed.fire('change');
  const readOnly = panel.findNode(panel.mount, node => node.attributes?.['data-acp-workspace-access'] === 'read-only');
  assert.ok(readOnly, 'the owner must choose the workspace');
  readOnly.checked = true; readOnly.fire('change');
  assert.equal(panel.findNode(panel.mount, node => node.attributes?.['data-acp-host-diagnostics'] !== undefined), null);
  await panel.picker.wrap(async () => ({ threadId: origin.conversationId, turnId: origin.sourceTurnId }),
    origin.conversationId)();
  const grantCalls = posted.filter(call => [ROUTES.prepareGrant, ROUTES.grantCommit].includes(call.route));
  assert.equal(grantCalls.length, 2);
  const allDiagnostics = ['host-resource-summary', 'process-inventory', 'lifecycle-timing', 'diagnostic-events', 'network-health'];
  assert.deepEqual(grantCalls.map(call => call.params.diagnostics), [allDiagnostics, allDiagnostics]);
  assert.ok(grantCalls.every(call => call.params.conversationId === origin.conversationId));
  sent = host.codexSend({ ...origin, agentKind: 'codex-acp', message: 'Inspect the fixture' });
  try {
    const { expected, selected, resources } = await Promise.race([firstCalls,
      sent.then(result => { throw Error(result.error ?? 'prompt ended before diagnostics'); })]);
    assert.equal(selected.isError, undefined);
    const observed = JSON.parse(selected.content[0].text);
    assert.equal(observed.ok, true);
    assert.ok(observed.data.stages.some(row => row.key === expected.key && row.phase === expected.phase && row.at === expected.at));
    assert.ok(observed.data.stages.every(row => row.key === currentChild));
    assert.equal(resources.isError, undefined);
    assert.equal(JSON.parse(resources.content[0].text).ok, true);
    assert.equal((await host.codexHostDiagnosticsRevoke({ ...origin, sourceCallId: 'fixture-revoke', childId: currentChild })).ok, true);
  } finally { releaseRevoked(); }
  assert.equal((await sent).ok, true);
});

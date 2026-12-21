import assert from 'node:assert/strict';
import { beforeTransportRefusal, isBeforeTransportRefusal } from './host-catalog-lease.mjs';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createAgyReadOnlyAdapter, probeAgyHostModelOptions } from './host-agy-adapter.mjs';
import { AGY_ROLE_ID } from './host-agy-runtime.mjs';
import { attestIsolatedWorkspaceClaim, createTrustedHostActiveRegistry, createTrustedHostRoutes,
  createTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createTrustedHostTransportForSelection, mintTrustedHostRuntimeDescriptor,
  registerTrustedHostRuntimeRoute } from './host-trusted-host-launch.mjs';
import { createTrustedHostScopeManager, isTrustedHostScopeReceipt } from './host-trusted-host-scopes.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';

test('AGY host adapter sends to the selected isolated copy through real stdio', async t => {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return t.skip('Linux host launcher required');
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agy-host-wire-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, 'retained-node');
  await copyFile(process.execPath, command); await chmod(command, 0o755);
  const project = path.join(root, 'project');
  const copy = path.join(project, 'tmp/worktrees/copy');
  await mkdir(copy, { recursive: true });
  const sentinel = path.join(root, 'sentinel.json');
  const promptLog = path.join(root, 'prompts.log');
  const script = String.raw`
    const fs = require('node:fs');
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    const send = value => process.stdout.write(JSON.stringify(value) + '\n');
    const state = { mode: 'default', model: 'gemini-4-argon', thinking_level: 'high' };
    const options = () => [
      { id: 'mode', name: 'Mode', type: 'select', category: 'mode', currentValue: state.mode,
        options: [{ value: 'default', name: 'Default' }] },
      { id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: state.model,
        options: [{ value: 'gemini-4-argon', name: 'Argon' }] },
      { id: 'thinking_level', name: 'Thinking', type: 'select', category: 'thought_level', currentValue: state.thinking_level,
        options: [{ value: 'high', name: 'High' }] },
    ];
    let session;
    rl.on('line', line => {
      const frame = JSON.parse(line);
      if (frame.method === 'initialize') send({ jsonrpc: '2.0', id: frame.id, result: {
        protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
        authMethods: [{ id: 'oauth-personal', type: 'agent', name: 'Personal OAuth' }] } });
      else if (frame.method === 'authenticate') send({ jsonrpc: '2.0', id: frame.id, result: {} });
      else if (frame.method === 'session/new') {
        session = frame.params;
        send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: 'agy-fixture', configOptions: options() } });
      } else if (frame.method === 'session/resume') {
        session = frame.params;
        send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === 'session/set_config_option') {
        state[frame.params.configId] = frame.params.value;
        send({ jsonrpc: '2.0', id: frame.id, result: { configOptions: options() } });
      } else if (frame.method === 'session/prompt') {
        if (JSON.stringify(frame.params).includes('fixture-drop-transport')) {
          fs.appendFileSync(process.env.AGY_FIXTURE_PROMPTS, 'drop\\n');
          process.exit(1);
        }
        if (JSON.stringify(frame.params).includes('fixture-large-frame')) {
          fs.appendFileSync(process.env.AGY_FIXTURE_PROMPTS, 'large\\n');
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-fixture',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'large frame delivered' },
              _meta: { fixturePadding: 'x'.repeat(1024 * 1024) } } } });
          send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
          return;
        }
        fs.appendFileSync(process.env.AGY_FIXTURE_PROMPTS, 'ok\\n');
        fs.writeFileSync(process.env.AGY_FIXTURE_SENTINEL, JSON.stringify({ cwd: session.cwd, uid: process.getuid(), state }));
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-fixture',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'agy host ok' } } } });
        send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } });
      } else if (frame.method === 'session/close') send({ jsonrpc: '2.0', id: frame.id, result: {} });
    });
    process.stdin.on('end', () => process.exit(0));
  `;
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'agy', command, args: ['-e', script], cwd: root,
    env: { PATH: '/usr/bin:/bin', AGY_FIXTURE_SENTINEL: sentinel, AGY_FIXTURE_PROMPTS: promptLog },
    executableSha256: createHash('sha256').update(await readFile(command)).digest('hex'),
    dependencyClosureDigest: 'a'.repeat(64) });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true, registered.reason);
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const config = { kind: 'agy', modelId: 'gemini-4-argon', effortId: 'high' };
  const select = turnId => {
    const selected = createTrustedHostSelection({ currentGrant: () => ({ active: true, taskId: 'task', turnId,
      ownerEpoch: 1, agentConfigs: [config] }), route: registered.route, agentConfig: config,
      osUid: process.getuid(), bootId });
    assert.equal(selected.ok, true, selected.reason); return selected.selection;
  };
  const registry = createTrustedHostActiveRegistry();
  const scopeManager = await createTrustedHostScopeManager({ rootDir: path.join(root, 'state') });
  const start = (sessionId, workspaceClaim, assertTargetCurrent = () => {}, useScope = false) => createTrustedHostTransportForSelection({
    selection: select('turn-' + sessionId), routes, sessionId, StdioJsonRpcTransport,
    activeRegistry: registry, workspaceClaim, assertSelectionCurrent: assertTargetCurrent, readyTimeoutMs: 10_000,
    scopeManager: useScope ? scopeManager : null });
  const proof = { eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    runtimeRevision: 'b'.repeat(64), serverVersion: 'fixture' };
  let hostLaunches = 0;
  let launchRefusal = null;
  const adapter = await createAgyReadOnlyAdapter({ featureDir: fileURLToPath(new URL('.', import.meta.url)),
    coreDir: fileURLToPath(new URL('../../scripts/acp/', import.meta.url)), verifyRuntime: async () => proof,
    createLeasedTransport: async () => assert.fail('Catalog discovery must not launch a lease'),
    discoverCatalog: () => probeAgyHostModelOptions(async () => ({
      stdout: 'gemini-4-argon-high  Gemini 4 Argon (High)\n',
      runtimeRevision: proof.runtimeRevision,
    })),
    createTrustedHostTransport: async ({ childId, workspaceClaim, worktree, projectRoot, assertTargetCurrent }) => {
      if (launchRefusal) return launchRefusal;
      hostLaunches++;
      const attested = attestIsolatedWorkspaceClaim({ claim: workspaceClaim, sourceRoot: projectRoot, worktree, assertTargetCurrent });
      assert.equal(attested.ok, true, attested.reason);
      return start(childId, attested.claim, assertTargetCurrent, true);
    }, shutdownRuntime: async () => ({ confirmedEmpty: true }), resolveReadOnlyTarget: async () => '/workspace',
    runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision: proof.runtimeRevision } });
  t.after(() => adapter.shutdown());
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const worktree = { path: copy, sourcePath: project, lifecycleState: 'active', creatorChildId: 'copy' };
  const createSession = () => adapter.createSession({ childId: 'agy-host-child', parentTaskId: 'task', projectRoot: project,
    targetMode: 'isolated-worktree', target: copy, worktree, trustedHost: { selection: {} },
    writerScopeAuthority: { schema: 1, isCurrent: () => true },
    selection: { modelId: config.modelId, effortId: config.effortId,
      catalogRevision: ready.catalogRevision, runtimeRevision: proof.runtimeRevision } });
  for (const [reason, expectedReason] of [
    ['command-digest-mismatch', 'command-digest-mismatch'],
    // Fixed host launch-seam codes must name their cause instead of leaving a bare refusal.
    ['agy-runtime-identity-unavailable', 'agy-runtime-identity-unavailable'],
    ['trusted-host-mcp-unavailable', 'trusted-host-mcp-unavailable'],
    ['workspace-claim-not-canonical', 'workspace-claim-not-canonical'],
    ['route-registry-unavailable', 'route-registry-unavailable'],
    ['private-launcher-data', null],
  ]) {
    launchRefusal = { ok: false, reason, detail: 'private launcher detail' };
    await assert.rejects(createSession, error => {
      assert.equal(error.code, 'AGY_TRUSTED_HOST_LAUNCH_REFUSED');
      assert.equal(error.launchReason, expectedReason);
      assert.match(error.message, /transport did not confirm trusted host access/);
      assert.equal(error.message.endsWith(expectedReason === null ? 'access' : `access: ${expectedReason}`), true);
      assert.doesNotMatch(error.message, /private[- ]launcher/);
      return true;
    });
  }
  const startupError = beforeTransportRefusal(Error('fixture overlapping workspace reservation'));
  launchRefusal = { ok: false, reason: 'concurrency-refused', plan: null, startupError };
  await assert.rejects(createSession, error => error === startupError && isBeforeTransportRefusal(error));
  launchRefusal = null;
  const created = await createSession();
  assert.equal(created.accessMode, 'trusted-full-host');
  const sent = await adapter.sendMessage({ childId: 'agy-host-child', sessionId: created.sessionId,
    jobId: created.jobId, text: 'return provider-free evidence' });
  assert.equal(sent.turnComplete, true);
  assert.equal(sent.messages[0].text, 'agy host ok');
  const large = await adapter.sendMessage({ childId: 'agy-host-child', sessionId: created.sessionId,
    jobId: sent.nextJobId, text: 'fixture-large-frame' });
  assert.equal(large.turnComplete, true, large.terminalSummary?.reason);
  assert.equal(large.messages[0].text, 'large frame delivered');
  assert.deepEqual(JSON.parse(await readFile(sentinel, 'utf8')), { cwd: copy, uid: process.getuid(),
    state: { mode: 'default', model: config.modelId, thinking_level: config.effortId } });
  const stopped = await adapter.cancel({ childId: 'agy-host-child', sessionId: created.sessionId, jobId: large.nextJobId });
  assert.equal(stopped.reconciled, true);
  if (scopeManager) assert.equal(isTrustedHostScopeReceipt(await scopeManager.recover('agy-host-child')), true);
  const reopened = await adapter.resumeSession({ childId: 'agy-host-child', sessionId: created.sessionId,
    parentTaskId: 'task', projectRoot: project, targetMode: 'isolated-worktree', target: copy, worktree,
    trustedHost: { selection: {} }, writerScopeAuthority: { schema: 1, isCurrent: () => true },
    selection: { modelId: config.modelId, effortId: config.effortId,
      catalogRevision: ready.catalogRevision, runtimeRevision: proof.runtimeRevision } });
  assert.equal(reopened.resumed, true);
  assert.equal(reopened.sessionId, created.sessionId);
  assert.equal(reopened.resumedFromSessionId, created.sessionId);
  const failed = await adapter.sendMessage({ childId: 'agy-host-child', sessionId: reopened.sessionId,
    jobId: reopened.jobId, text: 'fixture-drop-transport' });
  assert.equal(failed.turnComplete, false);
  assert.equal(failed.sessionClosed, true);
  assert.ok(['TRANSPORT_LOST', 'TRANSPORT_WRITE_FAILED'].includes(failed.terminalSummary.reason), failed.terminalSummary.reason);
  const reopenedAgain = await adapter.resumeSession({ childId: 'agy-host-child', sessionId: created.sessionId,
    parentTaskId: 'task', projectRoot: project, targetMode: 'isolated-worktree', target: copy, worktree,
    trustedHost: { selection: {} }, writerScopeAuthority: { schema: 1, isCurrent: () => true },
    selection: { modelId: config.modelId, effortId: config.effortId,
      catalogRevision: ready.catalogRevision, runtimeRevision: proof.runtimeRevision } });
  assert.equal(reopenedAgain.sessionId, created.sessionId);
  assert.equal(reopenedAgain.resumed, true);
  assert.equal(await readFile(promptLog, 'utf8'), String.raw`ok\nlarge\ndrop\n`, 'resume did not replay either prompt');
  assert.equal(hostLaunches, 3);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  if (scopeManager) assert.equal(isTrustedHostScopeReceipt(await scopeManager.recover('agy-host-child')), true);
});

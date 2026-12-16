import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';

async function exerciseTrustedHostSession(t, modelId, effortId) {
  const hasEffortControl = effortId !== 'default';
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-host-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const featureDir = path.join(root, 'feature');
  await cp(path.resolve('linux-features/acp-task-ui'), featureDir, { recursive: true });
  const entries = (await readFile(path.join(featureDir, 'acp-core-files.txt'), 'utf8')).split(/\n/)
    .map(value => value.trim()).filter(value => value && !value.startsWith('#'));
  for (const entry of entries) {
    await mkdir(path.dirname(path.join(featureDir, 'acp', entry)), { recursive: true });
    await cp(path.resolve('scripts/acp', entry), path.join(featureDir, 'acp', entry));
  }
  const { createOpenCodeReadOnlyAdapter } = await import(pathToFileURL(path.join(featureDir, 'host-opencode-adapter.mjs')).href);
  // The proof is module state, so it must come from the staged copy under test.
  const { beforeTransportRefusal, isBeforeTransportRefusal } =
    await import(pathToFileURL(path.join(featureDir, 'host-catalog-lease.mjs')).href);
  const { createTrustedHostSelection } = await import(pathToFileURL(path.join(featureDir, 'host-trusted-host-access.mjs')).href);
  const revision = 'a'.repeat(64), digest = 'b'.repeat(64);
  const config = { kind: 'opencode', modelId, effortId };
  const selected = createTrustedHostSelection({
    currentGrant: () => ({ active: true, taskId: 'task', turnId: 'turn', ownerEpoch: 1, agentConfigs: [config] }),
    route: { routeId: 'opencode-trusted-host', kind: 'opencode', accessModes: ['trusted-full-host'],
      launchReady: true, runtimeDigest: digest }, agentConfig: config, osUid: process.getuid(), bootId: 'boot',
  });
  assert.equal(selected.ok, true);
  const project = path.join(root, 'workspace'); await mkdir(project);
  let launches = 0, confined = 0, lastAgent, refuseLaunch = false, startupError, proofChecks = 0;
  const options = () => [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }] },
    { id: 'model', name: 'Model', type: 'select', currentValue: modelId, options: [{ value: modelId, name: modelId }] },
    { id: 'effort', name: 'Effort', type: 'select', currentValue: 'max', options: [{ value: 'max', name: 'Max' }, { value: 'default', name: 'Default' }] },
  ];
  const adapter = await createOpenCodeReadOnlyAdapter({ featureDir, modelId,
    connectAuthority: 'opencode.ai:443', runtimeRevision: revision,
    verifyRuntime: async () => { proofChecks++; return { eligible: true, adapterVersion: '2.2.5', cliVersion: '2.2.5',
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision };
    },
    probeModelOptions: async () => ({ runtimeRevision: revision, modelOptions: [{ id: modelId, label: modelId,
      effortOptions: [{ id: 'max', label: 'Max' }, { id: 'default', label: 'Default' }] }],
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    resolveReadOnlyTarget: async () => '/workspace', createConfinedInstance: async () => { confined++; throw Error('unexpected sandbox'); },
    createConfinedWriter: async () => { confined++; throw Error('unexpected sandbox'); },
    drainRetainedInstances: async () => ({ confirmedEmpty: true }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: { runtimeDigest: digest } }),
    createTrustedHostTransport: async ({ workspaceClaim, assertTargetCurrent }) => {
      launches++; assertTargetCurrent();
      if (refuseLaunch) return { ok: false, reason: 'fixture-refusal', startupError };
      const expectedWorkspace = workspaceClaim.root;
      const pair = createInMemoryTransportPair();
      lastAgent = new ScriptedAgent(pair.agent, { handlers: {
        'session/new'(frame, agent) { assert.equal(frame.params.cwd, expectedWorkspace); agent.sendResult(frame.id, { sessionId: 'native-session', configOptions: options() }); },
        'session/resume'(frame, agent) { assert.equal(frame.params.cwd, expectedWorkspace); agent.sendResult(frame.id, { configOptions: options() }); },
        'session/set_config_option'(frame, agent) { agent.sendResult(frame.id, { configOptions: options() }); },
        'session/prompt'(frame, agent) { agent.sendResult(frame.id, { stopReason: 'end_turn' }); },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', trustedHost: { confirmed: true } });
      return { ok: true, hostAccess: { runHostCommands: true, readHost: true, writeHost: true }, transport: pair.client };
    },
  });
  assert.equal(adapter.trustedHost, true);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  assert.deepEqual(ready.modelOptions[0].effortOptions, hasEffortControl
    ? [{ id: 'max', label: 'Max' }, { id: 'default', label: 'Default' }]
    : [{ id: 'default', label: 'Provider default (no ACP effort control)' }]);
  const selection = { modelId, effortId, catalogRevision: ready.catalogRevision, runtimeRevision: revision };
  if (!hasEffortControl) {
    await assert.rejects(adapter.createSession({ childId: 'unsupported-effort', projectRoot: project,
      targetMode: 'read-only', target: '/workspace', selection: { ...selection, effortId: 'max' },
      trustedHost: { selection: selected.selection } }), /runtime or model catalog changed/);
    assert.equal(launches, 0);
  }
  const opened = await adapter.createSession({ childId: 'child-one', parentTaskId: 'task', projectRoot: project,
    targetMode: 'read-only', target: '/workspace', selection, trustedHost: { selection: selected.selection } });
  assert.equal(launches, 1); assert.equal(confined, 0);
  assert.deepEqual(lastAgent.received.filter(frame => frame.method === 'session/set_config_option')
    .map(frame => frame.params.configId), hasEffortControl ? ['mode', 'model', 'effort'] : ['mode', 'model']);
  assert.equal(lastAgent.received.filter(frame => frame.method === 'session/prompt').length, 0);
  const checksAtOpen = proofChecks;
  const sent = await adapter.sendMessage({ childId: 'child-one', sessionId: opened.sessionId, jobId: opened.jobId, text: 'fixture' });
  assert.equal(sent.turnComplete, true);
  assert.equal(proofChecks, checksAtOpen, 'an existing host session does not rerun sandbox startup proof on follow-up');
  refuseLaunch = true;
  await assert.rejects(adapter.createSession({ childId: 'refused', parentTaskId: 'task', projectRoot: project,
    targetMode: 'read-only', target: '/workspace', selection, trustedHost: { selection: selected.selection } }), /fixture-refusal/);
  assert.equal(confined, 0, 'a refused host launch never falls back to a sandbox');
  startupError = beforeTransportRefusal(Error('fixture overlapping workspace reservation'));
  await assert.rejects(adapter.createSession({ childId: 'refused', parentTaskId: 'task', projectRoot: project,
    targetMode: 'read-only', target: '/workspace', selection, trustedHost: { selection: selected.selection } }),
  error => error === startupError && isBeforeTransportRefusal(error));
  refuseLaunch = false;
  const writer = path.join(root, 'writer'); await mkdir(writer); await mkdir(path.join(writer, '.git'));
  const writerSession = await adapter.createSession({ childId: 'child-writer', parentTaskId: 'task', projectRoot: project,
    targetMode: 'isolated-worktree', target: writer, worktree: { path: writer, lifecycleState: 'active' },
    writerScopeAuthority: { schema: 1, isCurrent: () => true }, selection, trustedHost: { selection: selected.selection } });
  assert.equal(writerSession.sessionId, 'native-session');
  assert.equal(confined, 0);
  const resumed = await adapter.resumeSession({ childId: 'child-resumed', parentTaskId: 'task', projectRoot: project,
    targetMode: 'read-only', target: '/workspace', sessionId: 'previous-session', selection, trustedHost: { selection: selected.selection } });
  assert.equal(resumed.resumedFromSessionId, 'previous-session');
  assert.equal(lastAgent.received.filter(frame => frame.method === 'session/prompt').length, 0, 'resume sends no prompt');
  await rename(project, project + '-original'); await mkdir(project);
  await assert.rejects(adapter.sendMessage({ childId: 'child-one', sessionId: opened.sessionId,
    jobId: sent.nextJobId, text: 'must not be sent' }), /workspace changed/);
  const result = await adapter.shutdown();
  assert.equal(result.confirmedEmpty, false, 'owned-group cleanup is not reported as whole-host cleanup');
  assert.deepEqual(new Set(result.unconfirmedChildIds), new Set(['child-one', 'child-writer', 'child-resumed']));
  const again = await adapter.shutdown();
  assert.equal(again.confirmedEmpty, false, 'a second drain cannot erase the unconfirmed host scope');
  assert.deepEqual(new Set(again.unconfirmedChildIds), new Set(['child-one', 'child-writer', 'child-resumed']));
}

test('OpenCode trusted-host sessions use the exact native route and retain honest cleanup scope', t =>
  exerciseTrustedHostSession(t, 'opencode-go/test-model', 'max'));

test('Step 5 trusted-host dispatch rejects cached variants and skips the effort write', t =>
  exerciseTrustedHostSession(t, 'opencode-go/step-5', 'default'));

test('a failed trusted-host OpenCode turn publishes the store its own session measured', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opencode-host-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const featureDir = path.join(root, 'feature');
  await cp(path.resolve('linux-features/acp-task-ui'), featureDir, { recursive: true });
  const entries = (await readFile(path.join(featureDir, 'acp-core-files.txt'), 'utf8')).split(/\n/)
    .map(value => value.trim()).filter(value => value && !value.startsWith('#'));
  for (const entry of entries) {
    await mkdir(path.dirname(path.join(featureDir, 'acp', entry)), { recursive: true });
    await cp(path.resolve('scripts/acp', entry), path.join(featureDir, 'acp', entry));
  }
  const { createOpenCodeReadOnlyAdapter } = await import(pathToFileURL(path.join(featureDir, 'host-opencode-adapter.mjs')).href);
  const { createTrustedHostSelection } = await import(pathToFileURL(path.join(featureDir, 'host-trusted-host-access.mjs')).href);
  const revision = 'a'.repeat(64), digest = 'b'.repeat(64), modelId = 'opencode-go/test-model';
  const config = { kind: 'opencode', modelId, effortId: 'max' };
  const selected = createTrustedHostSelection({
    currentGrant: () => ({ active: true, taskId: 'task', turnId: 'turn', ownerEpoch: 1, agentConfigs: [config] }),
    route: { routeId: 'opencode-trusted-host', kind: 'opencode', accessModes: ['trusted-full-host'],
      launchReady: true, runtimeDigest: digest }, agentConfig: config, osUid: process.getuid(), bootId: 'boot',
  });
  assert.equal(selected.ok, true);
  const project = path.join(root, 'workspace'); await mkdir(project);
  // The owner's home is where the trusted-host child's own store lives.
  const ownerHome = path.join(root, 'owner'); await mkdir(ownerHome);
  const options = () => [
    { id: 'mode', name: 'Mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }] },
    { id: 'model', name: 'Model', type: 'select', currentValue: modelId, options: [{ value: modelId, name: modelId }] },
    { id: 'effort', name: 'Effort', type: 'select', currentValue: 'max', options: [{ value: 'max', name: 'Max' }] },
  ];
  const adapter = await createOpenCodeReadOnlyAdapter({ featureDir, modelId, ownerHome,
    connectAuthority: 'opencode.ai:443', runtimeRevision: revision,
    verifyRuntime: async () => ({ eligible: true, adapterVersion: '2.2.7', cliVersion: '2.2.7',
      runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true, runtimeRevision: revision }),
    probeModelOptions: async () => ({ runtimeRevision: revision, modelOptions: [{ id: modelId, label: modelId,
      effortOptions: [{ id: 'max', label: 'Max' }] }], modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    resolveReadOnlyTarget: async () => '/workspace', createConfinedInstance: async () => { throw Error('unexpected sandbox'); },
    createConfinedWriter: async () => { throw Error('unexpected sandbox'); },
    drainRetainedInstances: async () => ({ confirmedEmpty: true }),
    trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: { runtimeDigest: digest } }),
    createTrustedHostTransport: async ({ workspaceClaim }) => {
      const pair = createInMemoryTransportPair();
      new ScriptedAgent(pair.agent, { handlers: {
        'session/new'(frame, agent) { agent.sendResult(frame.id, { sessionId: 'native-session', configOptions: options() }); },
        'session/set_config_option'(frame, agent) { agent.sendResult(frame.id, { configOptions: options() }); },
        // The turn answers with more than the child's message bound allows,
        // so the turn fails after the provider consumed tokens.
        'session/prompt'(frame, agent) { agent.sendNotification('session/update',
          { sessionId: 'native-session', update: { sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'x'.repeat(70 * 1024) } } });
          agent.sendResult(frame.id, { stopReason: 'end_turn' }); },
        'session/close'(frame, agent) { agent.sendResult(frame.id, {}); },
      } });
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY', trustedHost: { confirmed: true } });
      return { ok: true, hostAccess: { runHostCommands: true, readHost: true, writeHost: true }, transport: pair.client };
    },
  });
  await adapter.discoverModelOptions();
  const ready = await adapter.readinessCheck();
  const selection = { modelId, effortId: 'max', catalogRevision: ready.catalogRevision, runtimeRevision: revision };
  const opened = await adapter.createSession({ childId: 'child-usage', parentTaskId: 'task', projectRoot: project,
    targetMode: 'read-only', target: '/workspace', selection, trustedHost: { selection: selected.selection } });
  // A trusted-host child has no home of its own: its measurement lives in the
  // owner's shared store, and the session id names its own messages in it.
  assert.equal(opened.usageArtifact.store, 'shared');
  assert.equal(opened.usageArtifact.root, path.join(ownerHome, '.local/share/opencode'));
  const captured = [];
  await assert.rejects(adapter.sendMessage({ childId: 'child-usage', sessionId: opened.sessionId,
    jobId: opened.jobId, text: 'refused',
    captureUsageArtifact: async locator => { captured.push(locator); return { tokens: { inputTokens: 1 } }; } }),
  /exceeded the child message bound/);
  assert.deepEqual(captured, [opened.usageArtifact],
    'the failed turn captured the store its own session published');
  await adapter.shutdown();
});

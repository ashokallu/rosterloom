import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { beforeTransportRefusal } from './host-catalog-lease.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
const HASH = 'a'.repeat(64);
const MODELS = ['first', 'second'].map(id => ({ id, label: id, effortOptions: [{ id: 'high', label: 'High' }] }));
const config = modelId => ({ kind: 'test-agent', modelId, effortId: 'high', runtimeRevision: HASH,
  catalogRevision: createHash('sha256').update(JSON.stringify(MODELS)).digest('hex') });
for (const [name, models, sharedBrowser, covered] of [['covers the tuple', ['first', 'second'], false, true],
  ['drops the tuple', ['second'], false, false], ['changes browser access', ['first'], true, false]]) {
  test(`steering during session startup: replacement ${name}`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'regrant-'));
    execFileSync('git', ['init', '-q', root]);
    let steered = false, started = 0, state = null;
    const routes = createTrustedHostRoutes();
    routes.register('test-agent', { routeId: 'route', runtimeDigest: HASH, accessModes: ['trusted-full-host'],
      launchReady: true, runtimeDescriptor: { runtimeDigest: HASH } });
    const service = createAcpChildTaskHost({ rootDir: path.join(root, 'state'), trustedHostRoutes: routes, storeFactory: (...args) => { const store = createChildTaskStore(...args); return { ...store, create: async (...a) => { const made = await store.create(...a); if (!steered) { steered = true; await grant(models, sharedBrowser); } return made; } }; } });
    t.after(async () => { await service.shutdown(); await rm(root, { recursive: true, force: true }); });
    const grant = async (ids, browser = false) => {
      const choice = { conversationId: 'task', projectRoot: root, agentKinds: ['test-agent'], agentConfigs: ids.map(config),
        diagnostics: [], trustedHosts: ids.map(modelId => ({ agentKind: 'test-agent', modelId, effortId: 'high',
          accessMode: 'trusted-full-host', routeId: 'route', sharedBrowser: browser })) };
      const prepared = await service.prepareGrant(choice);
      assert.equal(prepared.ok, true, prepared.error);
      const done = await service.grantCommit({ ...choice, threadId: 'task', turnId: 'turn', intentId: prepared.json.intentId });
      assert.equal(done.ok, true, done.error);
    };
    service.registerAgentAdapter({ kind: 'test-agent', label: 'Test', trustedHost: true,
      admission: { admittedBy: 't', roleId: 'r', evidence: 'mock' }, readOnlyRole: { admittedBy: 't', roleId: 'r', evidence: 'mock' },
      readinessCheck: async () => ({ eligible: true, status: 'ready', expectedVersion: '1', installedVersion: '1',
        expectedCliVersion: '1', installedCliVersion: '1', runtimeIdentityVerified: true, confinementVerified: true,
        runtimeRevision: HASH, modelOptions: MODELS, modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: '/workspace' }),
      createSession: async ({ childId, trustedHost }) => {
        state = trustedHost.selection.snapshot().launchState;
        if (state !== 'ready') throw beforeTransportRefusal(Error('selection-not-ready'));
        trustedHost.resolveCurrentSelection().assertCurrent(); started++;
        return { sessionId: 's', connectionId: 'c', jobId: 'j', provider: 'test-agent', model: 'first' }; },
      sendMessage: async () => ({ messages: [{ messageId: 'm', actor: 'agent', text: 'ok' }], turnComplete: true, sessionClosed: false, nextJobId: 'j2' }),
      cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true }) });
    await grant(['first']);
    const sent = await service.codexSend({ conversationId: 'task', sourceThreadId: 'task', sourceTurnId: 'turn', sourceHostId: 'local',
      sourceCallId: 'call', agentKind: 'test-agent', targetMode: 'read-only', modelId: 'first', effortId: 'high', message: 'work' });
    assert.equal(steered, true);
    assert.equal(started, covered ? 1 : 0);
    assert.equal(sent.ok, covered, sent.error);
  });
}

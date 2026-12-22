import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { createPlanApprovalStore } from "./host-plan-approval-store.mjs";
import { createGrantDiagnosticsSink } from "./host-runtime.mjs";

const require = createRequire(import.meta.url);
const { rendererBridgeSource } = require('./host-renderer-bridge.js');
const { ROUTES } = require('./host-main-bridge.js');
const { observePlanApproval, checkPlanApproval, explainPlanApproval } = require('./host-native-origin.js');

// The grant record exists because a first-turn refusal used to be invisible:
// the renderer's accordion note lived on a draft nobody was looking at and the
// host kept no account of what it had been asked. Every decision the host
// makes about a turn grant is now one JSON line, identifiers only.

const modelOptions = [{ id: "test-model", label: "Test model",
  effortOptions: [{ id: "low", label: "Low" }] }];
const config = { kind: "test-agent", modelId: "test-model", effortId: "low",
  catalogRevision: createHash("sha256").update(JSON.stringify(modelOptions)).digest("hex"),
  runtimeRevision: "a".repeat(64) };

function fixture(diagnostics, child = null, hostDiagnosticsSources = undefined, extraOptions = {}) {
  const children = Array.isArray(child) ? child : child ? [child] : [];
  const service = createAcpChildTaskHost({ rootDir: "/unused-grant-diagnostics-state", diagnostics, hostDiagnosticsSources, ...extraOptions,
    storeFactory: () => ({ ...Object.fromEntries([
      "appendMessage", "setBinding", "setStatus", "setProgress", "read", "list",
    ].map((name) => [name, async () => ({})]).concat([["create", async () => ({})]])),
      ...(children.length ? { read: async ({ childId }) => ({ child: children.find((entry) => entry.childId === childId) ?? null }) } : {}) }) });
  service.registerAgentAdapter({ kind: "test-agent", label: "Test agent",
    admission: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readOnlyRole: { admittedBy: "provider-free test", roleId: "test-readonly", evidence: "mock" },
    readinessCheck: async () => ({ eligible: true, status: "ready",
      expectedVersion: "1", installedVersion: "1", expectedCliVersion: "1", installedCliVersion: "1",
      runtimeIdentityVerified: true, confinementVerified: true,
      runtimeRevision: config.runtimeRevision, modelOptions,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: "/workspace" }),
    createSession: async () => { throw new Error("unexpected provider start"); },
    sendMessage: async () => { throw new Error("unexpected provider send"); },
    cancel: async () => ({ cancelled: false }),
    shutdown: async () => ({ confirmedEmpty: true }),
  });
  return service;
}

test('the renderer and host preserve and confirm the exact diagnostics selection', async () => {
  const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
  const service = fixture(() => {}, child);
  const calls = [];
  let alterEcho = false;
  let stallAbort = false;
  const post = async (route, payload) => {
    if (route === ROUTES.eligibleAgents) return service.eligibleAgents();
    calls.push({ route, params: structuredClone(payload.params) });
    if (route === ROUTES.prepareGrant) {
      const result = await service.prepareGrant(payload.params);
      if (alterEcho && result.ok) result.json.diagnostics = [];
      return result;
    }
    if (route === ROUTES.grantCommit) return service.grantCommit(payload.params);
    if (route === ROUTES.abortGrant) {
      if (stallAbort) return new Promise(() => {});
      return service.abortGrant(payload.params);
    }
    throw Error('unexpected fixture route');
  };
  const source = rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post' })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})');
  const context = { post };
  vm.runInNewContext(source, context);
  const bridge = context.__codexLinuxAcpTaskUiBridge;
  const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
    diagnostics: ['host-resource-summary'] };
  const prepared = await bridge.prepareGrant(selection);
  assert.equal(prepared.prepared, true, prepared.error);
  assert.deepEqual(calls[0].params.diagnostics, selection.diagnostics);
  assert.deepEqual(Array.from(prepared.diagnostics), selection.diagnostics);
  const committed = await bridge.grantCommit({ ...selection, threadId: 'thread-1', turnId: 'turn-1',
    intentId: prepared.intentId });
  assert.equal(committed.committed, true, committed.error);
  assert.deepEqual(calls[1].params.diagnostics, selection.diagnostics);
  assert.deepEqual(Array.from(committed.diagnostics), selection.diagnostics);
  const result = await service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'bridge-read'),
    childId: 'child-1', operation: 'host-resource-summary' });
  assert.equal(result.json.ok, true);
  const denied = await service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'bridge-denied'),
    childId: 'child-1', operation: 'process-inventory' });
  assert.equal(denied.json.reason, 'category-not-granted');
  const empty = await bridge.prepareGrant({ ...selection, diagnostics: undefined });
  assert.equal(empty.prepared, true, empty.error);
  assert.deepEqual(Array.from(empty.diagnostics), []);
  assert.equal((await bridge.abortGrant({ intentId: empty.intentId })).aborted, true);
  const before = calls.length;
  assert.ok((await bridge.prepareGrant({ ...selection, diagnostics: ['host-resource-summary', 'host-resource-summary'] })).error);
  assert.ok((await bridge.prepareGrant({ ...selection, diagnostics: 'host-resource-summary' })).error);
  assert.equal(calls.length, before, 'a malformed selection must not reach the host');
  assert.ok((await bridge.prepareGrant({ ...selection, diagnostics: ['not-a-diagnostic'] })).error,
    'the host refuses a well-formed but unsupported category');
  alterEcho = true;
  assert.match((await bridge.prepareGrant(selection)).error, /did not confirm/u);
  assert.equal(calls.at(-1).route, ROUTES.abortGrant, 'a mismatched echo must retire its prepared intent');
  const previous = await service.codexGrant(tool('thread-1', 'turn-1', 'after-bad-echo'));
  assert.equal(previous.ok, true, 'the prior turn is not left paused by an orphaned intent');
  stallAbort = true;
  context.setTimeout = (callback) => { queueMicrotask(callback); return 1; };
  context.clearTimeout = () => {};
  assert.match((await bridge.prepareGrant(selection)).error, /intent cleanup was not confirmed/u);
});

test('the host refuses changed diagnostics before it commits a prepared grant', async () => {
  const service = fixture(() => {});
  const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
    diagnostics: ['host-resource-summary'] };
  const prior = await service.prepareGrant(selection);
  assert.equal(prior.ok, true);
  assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId: 'turn-0',
    intentId: prior.json.intentId })).ok, true);
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true);
  const changed = await service.grantCommit({ ...selection, diagnostics: ['process-inventory'],
    threadId: 'thread-1', turnId: 'turn-1', intentId: prepared.json.intentId });
  assert.equal(changed.ok, false);
  assert.deepEqual(prepared.json.diagnostics, selection.diagnostics);
  assert.equal((await service.codexGrant(tool('thread-1', 'turn-0', 'prior-grant'))).ok, true,
    'the refused selection must not retire the current turn');
  const absent = await service.codexGrant(tool('thread-1', 'turn-1', 'no-changed-grant'));
  assert.equal(absent.ok, false, 'a changed diagnostic selection must not install any grant');
});

test('current grant status reports the selected diagnostics without undoing child revocation', async () => {
  const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
  const service = fixture(() => {}, child);
  const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
    diagnostics: ['host-resource-summary', 'lifecycle-timing'] };
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true);
  assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId: 'turn-1',
    intentId: prepared.json.intentId })).ok, true);
  const post = async (route, payload) => {
    assert.equal(route, ROUTES.list);
    return service.list(payload.params);
  };
  const source = rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post' })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})');
  const context = { post }; vm.runInNewContext(source, context);
  const bridge = context.__codexLinuxAcpTaskUiBridge;
  assert.deepEqual(Array.from((await bridge.getGrantStatus({ conversationId: 'thread-1' })).diagnostics), selection.diagnostics);
  const params = { ...tool('thread-1', 'turn-1', 'revoke-child'), childId: child.childId };
  assert.equal((await service.codexHostDiagnosticsRevoke(params)).json.revoked, true);
  assert.deepEqual(Array.from((await bridge.getGrantStatus({ conversationId: 'thread-1' })).diagnostics), selection.diagnostics,
    'the status describes the selection, not every child\'s effective access');
  assert.equal((await service.codexHostDiagnostics({ ...params, sourceCallId: 'revoked-read',
    operation: 'host-resource-summary' })).json.status, 'revoked');
  assert.equal(service.revokeGrant({ conversationId: 'thread-1', threadId: 'thread-1', turnId: 'turn-1' }).ok, true);
  const revoked = await bridge.getGrantStatus({ conversationId: 'thread-1' });
  assert.deepEqual(Array.from(revoked.diagnostics), []);
  assert.equal(revoked.state, 'none');
  assert.equal(revoked.lastAgentGrant.agents[0].kind, 'test-agent', 'the previous selection stays visible after revocation');
  assert.deepEqual(Array.from(revoked.lastAgentGrant.diagnostics), selection.diagnostics);
  const plain = { conversationId: 'thread-1', agentKinds: [], agentConfigs: [], diagnostics: [] };
  const empty = await service.prepareGrant(plain);
  assert.equal(empty.ok, true);
  assert.equal((await service.grantCommit({ ...plain, threadId: 'thread-1', turnId: 'turn-2', intentId: empty.json.intentId })).ok, true);
  const afterPlain = await bridge.getGrantStatus({ conversationId: 'thread-1' });
  assert.equal(afterPlain.state, 'none');
  assert.equal(afterPlain.lastAgentGrant.agents[0].kind, 'test-agent', 'a plain prompt does not erase the comparison baseline');
});

test('a legacy or malformed diagnostics status is never presented as a confirmed empty selection', async () => {
  const status = { threadId: 'thread-1', turnId: 'turn-1', state: 'active', observedAt: new Date().toISOString(),
    agents: [{ kind: 'test-agent', modelId: 'test-model', effortId: 'low', targetMode: 'read-only' }] };
  const post = async () => ({ ok: true, json: status });
  const source = rendererBridgeSource({ initialEnabledForTests: true, requestAsset: 'fake.js', requestExportName: 'post' })
    .replace('import("./fake.js")', 'Promise.resolve({post:post})');
  const context = { post }; vm.runInNewContext(source, context);
  const bridge = context.__codexLinuxAcpTaskUiBridge;
  assert.equal((await bridge.getGrantStatus({ conversationId: 'thread-1' })).diagnostics, null);
  for (const value of ['process-inventory', ['not-a-category'], ['network-health', 'network-health']]) {
    status.diagnostics = value;
    assert.match((await bridge.getGrantStatus({ conversationId: 'thread-1' })).error, /did not confirm current diagnostics/u);
  }
});

test('diagnostics revocation blocks subsequent reads until a new owner selection', async () => {
  const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
  const service = fixture(() => {}, child);
  const select = async (turnId) => {
    const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
      diagnostics: ['host-resource-summary'] };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    const committed = await service.grantCommit({ ...selection, threadId: 'thread-1', turnId,
      intentId: prepared.json.intentId });
    assert.equal(committed.ok, true);
  };
  await select('turn-1');
  const params = { ...tool('thread-1', 'turn-1', 'diag-1'), childId: 'child-1', operation: 'host-resource-summary' };
  const before = await service.codexHostDiagnostics(params);
  assert.equal(before.json.ok, true);
  child.modelId = 'other-model';
  const foreign = await service.codexHostDiagnostics({ ...params, sourceCallId: 'foreign-tuple' });
  assert.equal(foreign.json.reason, 'agent-not-selected');
  child.modelId = config.modelId;
  const revoked = await service.codexHostDiagnosticsRevoke({ ...params, sourceCallId: 'revoke-1' });
  assert.equal(revoked.json.revoked, true);
  const after = await service.codexHostDiagnostics({ ...params, sourceCallId: 'diag-2' });
  assert.equal(after.json.status, 'revoked');
  assert.equal(after.json.reason, 'diagnostics-revoked');
  await select('turn-1');
  const sameTurnRenewed = await service.codexHostDiagnostics({ ...params, sourceCallId: 'diag-same-turn' });
  assert.equal(sameTurnRenewed.json.ok, true);
  await select('turn-2');
  const renewed = await service.codexHostDiagnostics({ ...params, sourceTurnId: 'turn-2', sourceCallId: 'diag-3' });
  assert.equal(renewed.json.ok, true);
});

test('owner and child revocation or committed reselection cancel the affected host collection', async (t) => {
  for (const action of ['owner-revoke', 'child-revoke', 'same-turn', 'new-turn']) {
    await t.test(action, async () => {
      let begin, release, sourceSignal;
      const started = new Promise((resolve) => { begin = resolve; });
      const blocked = new Promise((resolve) => { release = resolve; });
      const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
        agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
      const service = fixture(() => {}, child, { memory: (signal) => {
        sourceSignal = signal; begin(); return blocked;
      } });
      const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
        diagnostics: ['host-resource-summary'] };
      const select = async (turnId) => {
        const prepared = await service.prepareGrant(selection);
        assert.equal(prepared.ok, true);
        assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId,
          intentId: prepared.json.intentId })).ok, true);
      };
      await select('turn-1');
      const params = { ...tool('thread-1', 'turn-1', 'in-flight'), childId: 'child-1',
        operation: 'host-resource-summary' };
      const pending = service.codexHostDiagnostics(params);
      await started;
      try {
        if (action === 'owner-revoke') {
          assert.equal(service.revokeGrant({ conversationId: 'thread-1', threadId: 'thread-1',
            turnId: 'turn-1' }).ok, true);
        } else if (action === 'child-revoke') {
          assert.equal((await service.codexHostDiagnosticsRevoke({ ...params, sourceCallId: 'revoke' })).ok, true);
        } else {
          await select(action === 'same-turn' ? 'turn-1' : 'turn-2');
        }
        assert.equal(sourceSignal?.aborted, true, 'grant retirement must signal the in-flight collector');
        const result = await pending;
        assert.equal(result.json.ok, false);
        assert.equal(Object.hasOwn(result.json, 'data'), false);
      } finally {
        release({ totalBytes: 1 });
        await pending;
      }
    });
  }
});

test('revoking one task does not cancel another task\'s diagnostic collection', { timeout: 5_000 }, async () => {
  const children = ['1', '2'].map((id) => ({ childId: `child-${id}`, parentTaskId: `thread-${id}`,
    targetMode: 'read-only', agentKind: config.kind, modelId: config.modelId, effortId: config.effortId,
    status: 'succeeded' }));
  const pendingSources = [];
  let notifyFirst, notifySecond;
  const firstStarted = new Promise((resolve) => { notifyFirst = resolve; });
  const secondStarted = new Promise((resolve) => { notifySecond = resolve; });
  const service = fixture(() => {}, children, { memory: (signal) => new Promise((resolve) => {
    pendingSources.push({ signal, resolve });
    if (pendingSources.length === 1) notifyFirst();
    if (pendingSources.length === 2) notifySecond();
  }) });
  const select = async (id) => {
    const selection = { conversationId: `thread-${id}`, agentKinds: ['test-agent'], agentConfigs: [config],
      diagnostics: ['host-resource-summary'] };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    assert.equal((await service.grantCommit({ ...selection, threadId: `thread-${id}`, turnId: 'turn-1',
      intentId: prepared.json.intentId })).ok, true);
  };
  await select('1'); await select('2');
  const first = service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'read-1'),
    childId: 'child-1', operation: 'host-resource-summary' });
  await firstStarted;
  const second = service.codexHostDiagnostics({ ...tool('thread-2', 'turn-1', 'read-2'),
    childId: 'child-2', operation: 'host-resource-summary' });
  await secondStarted;
  try {
    assert.equal(service.revokeGrant({ conversationId: 'thread-1', threadId: 'thread-1', turnId: 'turn-1' }).ok, true);
    assert.equal(pendingSources[0].signal?.aborted, true);
    assert.equal(pendingSources[1].signal?.aborted, false);
    assert.equal((await first).json.ok, false);
    pendingSources[1].resolve({ totalBytes: 1 });
    assert.equal((await second).json.ok, true);
  } finally {
    for (const source of pendingSources) source.resolve({ totalBytes: 1 });
    await Promise.all([first, second]);
  }
});

test('shutdown reports unfinished diagnostic work and can be retried after it settles', async () => {
  let begin, release, sourceSignal;
  const started = new Promise((resolve) => { begin = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
  const service = fixture(() => {}, child, { memory: (signal) => {
    sourceSignal = signal; begin(); return blocked;
  } });
  const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
    diagnostics: ['host-resource-summary'] };
  const prepared = await service.prepareGrant(selection);
  assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId: 'turn-1',
    intentId: prepared.json.intentId })).ok, true);
  const pending = service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'read'),
    childId: 'child-1', operation: 'host-resource-summary' });
  await started;
  try {
    const first = await service.shutdown({ deadlineMs: 1_000 });
    assert.equal(sourceSignal?.aborted, true);
    assert.equal((await pending).json.ok, false);
    assert.equal(first.confirmedEmpty, false, 'a canceled response is not proof its source stopped');
    assert.equal(first.pendingDiagnostics, 1);
    release({ totalBytes: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    const second = await service.shutdown({ deadlineMs: 1_000 });
    assert.equal(second.pendingDiagnostics, 0);
    assert.equal(second.confirmedEmpty, true);
  } finally {
    release({ totalBytes: 1 });
    await pending;
  }
});

test('shutdown can confirm a cooperative diagnostic source has stopped', async () => {
  let begin;
  const started = new Promise((resolve) => { begin = resolve; });
  const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
  const service = fixture(() => {}, child, { memory: (signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({ totalBytes: 1 }), { once: true });
    begin();
  }) });
  const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
    diagnostics: ['host-resource-summary'] };
  const prepared = await service.prepareGrant(selection);
  assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId: 'turn-1',
    intentId: prepared.json.intentId })).ok, true);
  const pending = service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'read'),
    childId: 'child-1', operation: 'host-resource-summary' });
  await started;
  const result = await service.shutdown({ deadlineMs: 1_000 });
  assert.equal((await pending).json.ok, false);
  assert.equal(result.pendingDiagnostics, 0);
  assert.equal(result.confirmedEmpty, true);
});

test('a reentrant grant change before collection does not start a diagnostic source', async () => {
  let service, armed = false, collected = false;
  const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
    get agentKind() {
      if (armed) {
        armed = false;
        assert.equal(service.revokeGrant({ conversationId: 'thread-1', threadId: 'thread-1', turnId: 'turn-1' }).ok, true);
      }
      return config.kind;
    },
    modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
  service = fixture(() => {}, child, { memory: () => { collected = true; return { totalBytes: 1 }; } });
  const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
    diagnostics: ['host-resource-summary'] };
  const prepared = await service.prepareGrant(selection);
  assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId: 'turn-1',
    intentId: prepared.json.intentId })).ok, true);
  armed = true;
  const result = await service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'read'),
    childId: 'child-1', operation: 'host-resource-summary' });
  assert.equal(result.json.reason, 'owner-grant-changed-before-collection');
  assert.equal(collected, false);
});

test('same-turn owner reselection invalidates a diagnostic read already collecting', async () => {
  let begin;
  let release;
  const started = new Promise((resolve) => { begin = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
  const service = fixture(() => {}, child, { memory: () => { begin(); return blocked; } });
  const select = async () => {
    const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
      diagnostics: ['host-resource-summary'] };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId: 'turn-1',
      intentId: prepared.json.intentId })).ok, true);
  };
  await select();
  const pending = service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'in-flight'),
    childId: 'child-1', operation: 'host-resource-summary' });
  await started;
  await select();
  release({ totalBytes: 1, availableBytes: 1 });
  const result = await pending;
  assert.equal(result.json.status, 'revoked');
  assert.equal(result.json.reason, 'owner-grant-changed-during-collection');
});

test('a pending replacement selection pauses an in-flight diagnostic result', async () => {
  for (const abortBeforeResult of [false, true]) {
    let begin;
    let release;
    const started = new Promise((resolve) => { begin = resolve; });
    const blocked = new Promise((resolve) => { release = resolve; });
    const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
      agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
    const service = fixture(() => {}, child, { memory: () => { begin(); return blocked; } });
    const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
      diagnostics: ['host-resource-summary'] };
    const first = await service.prepareGrant(selection);
    assert.equal(first.ok, true);
    assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId: 'turn-1',
      intentId: first.json.intentId })).ok, true);
    const pending = service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'pending-read'),
      childId: 'child-1', operation: 'host-resource-summary' });
    await started;
    const replacement = await service.prepareGrant({ ...selection, diagnostics: [] });
    assert.equal(replacement.ok, true);
    if (abortBeforeResult) assert.equal(service.abortGrant({ intentId: replacement.json.intentId }).ok, true);
    release({ totalBytes: 1, availableBytes: 1 });
    const result = await pending;
    if (abortBeforeResult) {
      assert.equal(result.json.ok, true, 'an aborted replacement leaves the current selection usable');
    } else {
      assert.equal(result.json.ok, false);
      assert.equal(result.json.status, 'denied');
      assert.equal(result.json.reason, 'owner-selection-pending-during-collection');
      assert.equal(Object.hasOwn(result.json, 'data'), false);
      assert.equal(service.abortGrant({ intentId: replacement.json.intentId }).ok, true);
      const retry = await service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'after-abort'),
        childId: 'child-1', operation: 'host-resource-summary' });
      assert.equal(retry.json.ok, true, 'aborting the replacement resumes the prior selection');
    }
  }
});

test('a later turn cannot receive a diagnostic collected under the superseded turn', async () => {
  let begin;
  let release;
  const started = new Promise((resolve) => { begin = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  const child = { childId: 'child-1', parentTaskId: 'thread-1', targetMode: 'read-only',
    agentKind: config.kind, modelId: config.modelId, effortId: config.effortId, status: 'succeeded' };
  const service = fixture(() => {}, child, { memory: () => { begin(); return blocked; } });
  const select = async (turnId) => {
    const selection = { conversationId: 'thread-1', agentKinds: ['test-agent'], agentConfigs: [config],
      diagnostics: ['host-resource-summary'] };
    const prepared = await service.prepareGrant(selection);
    assert.equal(prepared.ok, true);
    assert.equal((await service.grantCommit({ ...selection, threadId: 'thread-1', turnId,
      intentId: prepared.json.intentId })).ok, true);
  };
  await select('turn-1');
  const pending = service.codexHostDiagnostics({ ...tool('thread-1', 'turn-1', 'old-turn-read'),
    childId: 'child-1', operation: 'host-resource-summary' });
  await started;
  await select('turn-2');
  release({ totalBytes: 1, availableBytes: 1 });
  const result = await pending;
  assert.equal(result.json.ok, false);
  assert.equal(result.json.status, 'revoked');
  assert.equal(result.json.reason, 'owner-grant-superseded-during-collection');
  assert.equal(Object.hasOwn(result.json, 'data'), false, 'the superseded result must not escape');
  const current = await service.codexHostDiagnostics({ ...tool('thread-1', 'turn-2', 'new-turn-read'),
    childId: 'child-1', operation: 'host-resource-summary' });
  assert.equal(current.json.ok, true, 'the current turn keeps its own selected access');
});

function tool(threadId, turnId, callId) {
  return { conversationId: threadId, sourceThreadId: threadId, sourceTurnId: turnId,
    sourceHostId: "local", sourceCallId: callId };
}

test("a new chat's grant leaves a prepare and a commit record naming the exact thread and turn", async () => {
  const events = [];
  const service = fixture((event) => ["grant-prepare", "grant-commit"].includes(event.type) && events.push(event));
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: ["test-agent"], agentConfigs: [config],
    rendererPreflightMs: 123 });
  assert.equal(prepared.ok, true);
  const committed = await service.grantCommit({ conversationId: "thread-1", threadId: "thread-1", turnId: "turn-1",
    intentId: prepared.json.intentId, agentKinds: ["test-agent"], agentConfigs: [config], rendererSubmitMs: 456 });
  assert.equal(committed.ok, true);
  const types = events.map((event) => event.type);
  assert.deepEqual(types, ["grant-prepare", "grant-commit"]);
  assert.equal(events[0].conversationId, null, "a new-chat draft prepares with no thread");
  assert.deepEqual(events[0].agentKinds, ["test-agent"]);
  assert.equal(events[0].intentId, prepared.json.intentId);
  assert.equal(events.find(event => event.type === "grant-prepare").rendererPreflightMs, 123);
  assert.equal(events[1].threadId, "thread-1");
  assert.equal(events[1].turnId, "turn-1");
  assert.equal(events[1].ok, true);
  assert.equal(events.find(event => event.type === "grant-commit").rendererSubmitMs, 456);
  assert.equal(events[1].activeTurnBefore, null);
  assert.equal(typeof events[1].intentRemainingMs, "number");
  assert.ok(events[1].intentRemainingMs > 0, "the commit record says how much renderer budget was left");
  for (const event of events) {
    assert.match(event.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(typeof event.durationMs, "number");
  }
  const granted = await service.codexGrant(tool("thread-1", "turn-1", "call-1"));
  assert.equal(granted.ok, true);
  assert.equal(events.length, 2, "a granted call is not a refusal and leaves no refusal record");
});

test("grant diagnostics discard invalid renderer timings instead of recording arbitrary data", async () => {
  const events = [];
  const service = fixture((event) => ["grant-prepare", "grant-commit"].includes(event.type) && events.push(event));
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: ["test-agent"], agentConfigs: [config],
    rendererPreflightMs: "not a duration" });
  assert.equal(prepared.ok, true);
  const committed = await service.grantCommit({ conversationId: "thread-1", threadId: "thread-1", turnId: "turn-1",
    intentId: prepared.json.intentId, agentKinds: ["test-agent"], agentConfigs: [config], rendererSubmitMs: -1 });
  assert.equal(committed.ok, true);
  assert.equal(events.find(event => event.type === "grant-prepare").rendererPreflightMs, null);
  assert.equal(events.find(event => event.type === "grant-commit").rendererSubmitMs, null);
  assert.doesNotMatch(JSON.stringify(events), /not a duration/);
});

test("a recorded empty council is not a diagnostic refusal, but absent or revoked grants still are", async () => {
  const events = [];
  const service = fixture((event) => ["grant-prepare", "grant-commit", "grant-refused"].includes(event.type) && events.push(event));
  const empty = { conversationId: "empty-thread", agentKinds: [], agentConfigs: [] };
  const prepared = await service.prepareGrant(empty);
  assert.equal(prepared.ok, true);
  assert.equal((await service.grantCommit({ ...empty, threadId: "empty-thread", turnId: "empty-turn",
    intentId: prepared.json.intentId })).ok, true);
  const queried = await service.codexGrant(tool("empty-thread", "empty-turn", "empty-query"));
  assert.equal(queried.ok, true);
  assert.deepEqual(queried.json.agents, []);
  assert.deepEqual(events.map((event) => event.type), ["grant-prepare", "grant-commit"]);
  assert.equal((await service.codexGrant(tool("empty-thread", "missing-turn", "wrong-turn"))).ok, false);
  assert.equal((await service.codexGrant(tool("missing-thread", "missing-turn", "missing-query"))).ok, false);
  service.revokeGrant({ conversationId: "empty-thread", threadId: "empty-thread", turnId: "empty-turn" });
  assert.equal((await service.codexGrant(tool("empty-thread", "empty-turn", "revoked-query"))).ok, false);
  const refused = events.filter((event) => event.type === "grant-refused");
  assert.equal(refused.length, 3);
  assert.equal(refused.at(-1).grantFound, true);
  assert.equal(refused.at(-1).grantRevoked, true);
});

test("a refused tool call records what the host knew about that thread", async () => {
  const events = [];
  const service = fixture((event) => events.push(event));
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: ["test-agent"], agentConfigs: [config] });
  await service.grantCommit({ conversationId: "thread-2", threadId: "thread-2", turnId: "turn-1",
    intentId: prepared.json.intentId, agentKinds: ["test-agent"], agentConfigs: [config] });
  // The model's tool call names a turn the owner never granted: the very
  // shape of the live first-turn failure.
  const refused = await service.codexGrant(tool("thread-2", "turn-2", "call-9"));
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "No council selection was recorded for this turn. Select a council and send a message to use ACP agents.");
  const record = events.find((event) => event.type === "grant-refused");
  assert.ok(record, "the refusal must leave a record");
  assert.equal(record.threadId, "thread-2");
  assert.equal(record.turnId, "turn-2");
  assert.equal(record.callId, "call-9");
  assert.equal(record.activeTurnId, "turn-1", "the record names which turn the host thought was active");
  assert.equal(record.grantFound, false);
  assert.deepEqual(record.grantsForThread, ["turn-1"]);
  assert.equal(record.pendingIntentForThread, false);
  assert.deepEqual(record.openIntents, []);
  assert.equal(typeof record.waitedMs, "number");
});

test("an abandoned selection records the renderer's bounded reason and never a grant", async () => {
  const events = [];
  const service = fixture((event) => events.push(event));
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: ["test-agent"], agentConfigs: [config] });
  const reason = "new-chat-draft; submit result thread=thread-3 turn=none;\n note=" + "x".repeat(400);
  const aborted = await service.abortGrant({ intentId: prepared.json.intentId, reason });
  assert.equal(aborted.ok, true);
  const record = events.find((event) => event.type === "grant-abort");
  assert.equal(record.intentId, prepared.json.intentId);
  assert.equal(record.known, true);
  assert.equal(record.reason.length, 240, "the reason is a bounded line");
  assert.equal(record.reason.includes("\n"), false);
  assert.ok(record.reason.startsWith("new-chat-draft; submit result thread=thread-3 turn=none; note="));
  const unknown = await service.abortGrant({ intentId: "never-prepared" });
  assert.equal(unknown.ok, false);
  const second = events.filter((event) => event.type === "grant-abort")[1];
  assert.equal(second.known, false);
  assert.equal(second.reason, null);
});

test("a throwing diagnostics sink never changes a grant decision", async () => {
  const service = fixture(() => { throw new Error("sink is broken"); });
  const prepared = await service.prepareGrant({ conversationId: null, agentKinds: ["test-agent"], agentConfigs: [config] });
  assert.equal(prepared.ok, true);
  const committed = await service.grantCommit({ conversationId: "thread-4", threadId: "thread-4", turnId: "turn-1",
    intentId: prepared.json.intentId, agentKinds: ["test-agent"], agentConfigs: [config] });
  assert.equal(committed.ok, true);
  assert.equal((await service.codexGrant(tool("thread-4", "turn-1", "call-1"))).ok, true);
});

test("the file sink appends one JSON line per event, keeps it private, and rotates once at the cap", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "acp-grant-diagnostics-"));
  try {
    const file = path.join(dir, "nested", "grant-diagnostics.jsonl");
    const record = createGrantDiagnosticsSink(file, { maxBytes: 200 });
    await record({ type: "grant-prepare", conversationId: null });
    await record({ type: "grant-commit", threadId: "thread-1", turnId: "turn-1" });
    const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => line.type), ["grant-prepare", "grant-commit"]);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await record({ type: "grant-refused", threadId: "thread-1", turnId: "turn-2", padding: "p".repeat(150) });
    const rotated = (await readFile(file + ".1", "utf8")).trim().split("\n");
    assert.equal(rotated.length, 2, "the full file moves aside once");
    const fresh = (await readFile(file, "utf8")).trim().split("\n");
    assert.equal(fresh.length, 1);
    assert.equal(JSON.parse(fresh[0]).type, "grant-refused");
    await record({ type: "ignored", padding: "q".repeat(9000) });
    assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 1, "an oversized event is dropped");
    await record("not an object");
    assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("grant status reports input-answer-unverified hold and clears it once verified", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "acp-grant-status-hold-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const threadId = "thread-input-hold", turnId = "turn-input-hold", callId = "call-layout-hold";
  const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
  observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
  t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));

  const stateDir = path.join(home, "state");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const service = fixture(() => {}, null, undefined, {
    planApprovalStore: createPlanApprovalStore({ rootDir: stateDir }),
    checkPlanApproval: (params, context) => checkPlanApproval(params, home, context),
    explainPlanApproval: (params) => explainPlanApproval(params, home),
  });
  const rev = service.readPlanAutoApproval({ conversationId: threadId }).json.revision;
  assert.equal(service.setPlanAutoApproval({
    conversationId: threadId, enabled: true, expectedRevision: rev, operationId: "b".repeat(32),
  }).ok, true);
  const selection = { conversationId: threadId, agentKinds: ["test-agent"], agentConfigs: [config], autoApprovePlans: true };
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true);
  assert.equal((await service.grantCommit({ ...selection, threadId, turnId, intentId: prepared.json.intentId })).ok, true);

  const hold = async () => (await service.list({ conversationId: threadId, grantOnly: true })).json.autoApproval;
  assert.deepEqual(await hold(), { selectedForTurn: true, hold: null });

  observePlanApproval(connection, {
    id: 17,
    method: "item/tool/requestUserInput",
    params: {
      threadId,
      turnId,
      itemId: callId,
      questions: [{
        id: "decision",
        header: "Approval",
        question: "Approve layout?",
        isOther: false,
        isSecret: false,
        options: ["Approve", "Decline", "Give feedback"].map((label) => ({ label })),
      }],
    },
  });
  assert.deepEqual(await hold(), { selectedForTurn: true, hold: "input-pending" });

  observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId: 17 } });
  assert.deepEqual(await hold(), { selectedForTurn: true, hold: "input-answer-unverified" });

  const profile = "c".repeat(64);
  const root = path.join(home, "structured-user-decisions");
  const profileDir = path.join(root, profile);
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  await chmod(profileDir, 0o700);
  const writeRecord = async (disposition, answers) => {
    const file = path.join(profileDir, "journal.json");
    await writeFile(file, JSON.stringify({
      schema_version: 2,
      records: [{
        key: "fixture",
        binding: {
          schema_version: 1,
          namespace: "codex_app",
          tool: "request_user_decision",
          mode: "approval",
          profile_id: profile,
          auth_mode: "fixture",
          auth_revision: 1,
          host_id: "fixture-host",
          thread_id: threadId,
          turn_id: turnId,
          call_id: callId,
          decision_id: "layout-approval",
          version: "1",
          artifact_digest: "sha256:" + createHash("sha256").update("Layout").digest("hex"),
          request_digest: "sha256:" + "d".repeat(64),
        },
        state: { status: "resolved", disposition, answers, resolved_at_ms: Date.now() },
      }],
    }), { mode: 0o600 });
    await chmod(file, 0o600);
  };

  await writeRecord("approved", ["Approve"]);
  assert.deepEqual(await hold(), { selectedForTurn: true, hold: null });

  await writeRecord("declined", ["Decline"]);
  assert.deepEqual(await hold(), { selectedForTurn: true, hold: "explicit-refusal" });

  observePlanApproval(connection, { id: 17, result: { answers: { decision: { answers: ["Approve"] } } } }, true);
  assert.equal(observePlanApproval.checks.get(threadId)?.turn?.resolvedWithoutAnswer, false);
  assert.deepEqual(await hold(), { selectedForTurn: true, hold: null });
});

test("manual plan approval resolved without local response reports approval-response-pending without holding active auto-approval", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "acp-manual-response-pending-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const threadId = "thread-manual-pending", turnId = "turn-manual-pending", callId = "call-plan-pending";
  const planText = [
    "ACP round plan:",
    "",
    "- Objective: Verify manual approval-response-pending boundary.",
    "- Council this turn: test-agent / test-model / high; Investigator.",
    "- Who gets what, and why: One Investigator checks the manual diagnostic.",
    "- Access: Read-only, the affected module.",
    "- Bounds: Maximum 1 prompt, 1 concurrent call. Stop after verification; cost is unknown.",
  ].join("\n");
  const planDigest = "sha256:" + createHash("sha256").update(planText).digest("hex");
  const connection = { hostId: "local", connection: {}, isLocalAppServerConnection: () => true };
  observePlanApproval(connection, { method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });
  t.after(() => observePlanApproval(connection, { method: "turn/completed", params: { threadId, turn: { id: turnId } } }));
  observePlanApproval(connection, { method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "plan-1", text: planText } } });
  observePlanApproval(connection, {
    id: 23,
    method: "item/tool/requestUserInput",
    params: {
      threadId,
      turnId,
      itemId: callId,
      questions: [{
        id: "decision",
        header: "Approval",
        question: "Approve plan?",
        isOther: false,
        isSecret: false,
        options: ["Approve", "Decline", "Give feedback"].map((label) => ({ label })),
      }],
    },
  });
  observePlanApproval(connection, { method: "serverRequest/resolved", params: { requestId: 23 } });

  const profile = "c".repeat(64);
  const root = path.join(home, "structured-user-decisions");
  const profileDir = path.join(root, profile);
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  await chmod(profileDir, 0o700);
  const file = path.join(profileDir, "journal.json");
  await writeFile(file, JSON.stringify({
    schema_version: 2,
    records: [{
      key: "fixture",
      binding: {
        schema_version: 1,
        namespace: "codex_app",
        tool: "request_user_decision",
        mode: "approval",
        profile_id: profile,
        auth_mode: "fixture",
        auth_revision: 1,
        host_id: "fixture-host",
        thread_id: threadId,
        turn_id: turnId,
        call_id: callId,
        decision_id: "plan-approval",
        version: "1",
        artifact_digest: planDigest,
        request_digest: "sha256:" + "d".repeat(64),
      },
      state: { status: "resolved", disposition: "approved", answers: ["Approve"], resolved_at_ms: Date.now() },
    }],
  }), { mode: 0o600 });
  await chmod(file, 0o600);

  const stateDir = path.join(home, "state");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const service = fixture(() => {}, null, undefined, {
    planApprovalStore: createPlanApprovalStore({ rootDir: stateDir }),
    checkPlanApproval: (params, context) => checkPlanApproval(params, home, context),
    explainPlanApproval: (params) => explainPlanApproval(params, home),
  });
  const selection = { conversationId: threadId, agentKinds: ["test-agent"], agentConfigs: [config] };
  const prepared = await service.prepareGrant(selection);
  assert.equal(prepared.ok, true);
  assert.equal((await service.grantCommit({ ...selection, threadId, turnId, intentId: prepared.json.intentId })).ok, true);

  const manualRefusal = await service.codexSend({
    sourceThreadId: threadId,
    sourceTurnId: turnId,
    sourceHostId: "local",
    sourceCallId: "manual-send-1",
    conversationId: threadId,
    agentKind: config.kind,
    modelId: config.modelId,
    effortId: config.effortId,
    targetMode: "read-only",
    message: "Manual dispatch check",
  });
  assert.equal(manualRefusal.ok, false);
  assert.equal(manualRefusal.code, "council_plan_approval_required");
  assert.equal(manualRefusal.planStatus, "approval-response-pending");
  assert.match(manualRefusal.nextAction, /Do not repeat an answered decision/);

  // Auto-approval status is not falsely held when autoApprove is active for the turn.
  const rev = service.readPlanAutoApproval({ conversationId: threadId }).json.revision;
  assert.equal(service.setPlanAutoApproval({
    conversationId: threadId, enabled: true, expectedRevision: rev, operationId: "e".repeat(32),
  }).ok, true);
  const autoSelection = { ...selection, autoApprovePlans: true };
  const autoPrepared = await service.prepareGrant(autoSelection);
  assert.equal(autoPrepared.ok, true);
  assert.equal((await service.grantCommit({ ...autoSelection, threadId, turnId, intentId: autoPrepared.json.intentId })).ok, true);
  const status = (await service.list({ conversationId: threadId, grantOnly: true })).json.autoApproval;
  assert.deepEqual(status, { selectedForTurn: true, hold: null });
});

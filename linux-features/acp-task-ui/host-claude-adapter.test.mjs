import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createInMemoryTransportPair } from "../../scripts/acp/in-memory-transport.mjs";
import { ScriptedAgent } from "../../scripts/acp/lab/scripted-agent.mjs";
import { rpcError } from "../../scripts/acp/protocol-v1.mjs";
import { claudeProjectToolPermission, createClaudeReadOnlyAdapter } from "./host-claude-adapter.mjs";
import { isBeforePromptWriteRefusal, isBeforeTransportRefusal, witnessResume } from "./host-catalog-lease.mjs";
import { openAgentOutputFolder, withAgentOutputFolder } from "./host-output-folder.mjs";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";

const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts");
const revision = "a".repeat(64);
const offered = [{ id: "opus[1m]", label: "Opus 5",
  effortOptions: [{ id: "high", label: "High" }] }];

function options(current) {
  return [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: current.mode,
      options: [{ value: "default", name: "Default" }] },
    { id: "model", name: "Model", category: "model", type: "select",
      currentValue: current.model, options: [{ value: "opus[1m]", name: "Opus 5" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select",
      currentValue: current.effort, options: [{ value: "high", name: "High" }] },
  ];
}

function writeOptions(current) {
  return options(current).map((entry) => entry.id === "mode"
    ? { ...entry, options: [...entry.options, { value: "acceptEdits", name: "Accept edits" }] }
    : entry);
}

test("Claude admits a broad provider-sourced model catalog without truncating it", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const catalog = Array.from({ length: 128 }, (_, index) => ({
    id: `provider/model-${index}`, label: `Model ${index}`,
    effortOptions: [{ id: "high", label: "High" }],
  }));
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: catalog, runtimeRevision: revision,
      availableModelCatalog: [{ id: "legacy-alias", label: "Legacy model" }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => { throw new Error("no transport is needed"); },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const readiness = await adapter.readinessCheck();
  assert.equal(readiness.eligible, true);
  assert.equal(readiness.modelOptions.length, 128);
  assert.deepEqual(readiness.modelOptions[127], catalog[127]);
  assert.equal(readiness.availableModelCatalog[0].id, "legacy-alias");
  assert.equal(readiness.modelOptions.some(model => model.id === "legacy-alias"), false);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test('Claude only permits managed web when tool networking is enabled', () => {
  const transport = { projectToolsEnabled: true };
  const permission = {
    toolCall: { _meta: { claudeCode: {
      mcpServer: { name: 'codex-project-tools' },
      toolName: 'mcp__codex-project-tools__web_search',
    } } },
    options: [{ kind: 'allow_once', optionId: 'once' }],
  };
  assert.equal(claudeProjectToolPermission(permission, transport), 'once');
  assert.equal(claudeProjectToolPermission(permission, transport, [], true), null);
  permission.toolCall._meta.claudeCode.toolName = 'WebFetch';
  assert.equal(claudeProjectToolPermission(permission, transport), null);
});

test('Claude permits host diagnostics only through a bound project-tools transport', async () => {
  for (const [projectToolsEnabled, diagnosticsEnabled] of [[true, false], [true, true], [false, true]]) {
    const pending = new Map(), decisions = [], launches = [];
    const diagnostics = Object.freeze({ request: async () => ({ ok: false }), close: async () => ({ closed: true }) });
    const current = { mode: 'default', model: 'opus[1m]', effort: 'high' };
    const proof = { eligible: true, adapterVersion: '0.100.0', cliVersion: '2.1.278',
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
    let agent;
    const adapter = await createClaudeReadOnlyAdapter({ featureDir: scriptsDir,
      shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
      runtimeRole: { roleId: 'claude-readonly-contributor', admittedBy: 'fixture', evidence: 'fixture' },
      verifyRuntime: async () => proof, resolveReadOnlyTarget: async () => '/workspace',
      probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
      createConfinedTransport: async params => {
        launches.push(params);
        const pair = createInMemoryTransportPair();
        pair.client.projectToolsEnabled = projectToolsEnabled;
        pair.client.projectToolsDiagnosticsEnabled = diagnosticsEnabled;
        pair.client.ownerMcpServers = ['context7_remote'];
        pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
        const wire = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
          onMessage: handler => pair.agent.onMessage(frame => {
            handler(frame);
            if (pending.has(frame.id)) { pending.get(frame.id)(frame); pending.delete(frame.id); }
          }) };
        agent = new ScriptedAgent(wire, { handlers: {
          'session/new'(frame, peer) { peer.sendResult(frame.id, { sessionId: 'claude-diag', configOptions: options(current) }); },
          'session/set_config_option'(frame, peer) {
            current[frame.params.configId] = frame.params.value;
            peer.sendResult(frame.id, { configOptions: options(current) });
          },
          'session/close'(frame, peer) { peer.sendResult(frame.id, {}); },
          'session/prompt'(frame, peer) {
            void (async () => {
              for (const item of [{ id: 'diagnostics', server: 'codex-project-tools', name: 'mcp__codex-project-tools__host_diagnostics' },
                { id: 'foreign', server: 'other', name: 'mcp__codex-project-tools__host_diagnostics' },
                { id: 'unknown', server: 'codex-project-tools', name: 'mcp__codex-project-tools__unknown' },
                { id: 'ambiguous', server: 'codex-project-tools', name: 'mcp__codex-project-tools__host_diagnostics', ambiguous: true },
                { id: 'owner', server: 'context7_remote', name: 'mcp__context7_remote__resolve-library-id' },
                { id: 'owner-foreign', server: 'other', name: 'mcp__context7_remote__resolve-library-id' },
                { id: 'owner-unknown', server: 'context7_remote', name: 'mcp__other__resolve' }]) {
                const response = new Promise(resolve => pending.set(item.id, resolve));
                peer.sendRaw({ jsonrpc: '2.0', id: item.id, method: 'session/request_permission', params: {
                  sessionId: 'claude-diag', toolCall: { toolCallId: item.id, kind: 'execute', status: 'pending',
                    _meta: { claudeCode: { mcpServer: { name: item.server }, toolName: item.name } } },
                  options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                    ...(item.ambiguous ? [{ optionId: 'also-allow', name: 'Allow once', kind: 'allow_once' }] : []),
                    { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }] } });
                decisions.push({ id: item.id, outcome: (await response).result.outcome });
              }
              peer.sendResult(frame.id, { stopReason: 'end_turn' });
            })().catch(error => { agent.errors.push(error); agent.close('synthetic permission failure'); });
          },
        } });
        return { confined: true, transport: pair.client };
      },
    });
    try {
      await adapter.discoverModelOptions();
      const beforeRefusals = launches.length;
      for (const change of [{ targetMode: 'isolated-worktree', projectRoot: null },
        { targetMode: 'read-only', projectRoot: null }]) {
        await assert.rejects(adapter.createSession({ childId: 'held-diagnostics', parentTaskId: 'fixture-parent',
          target: '/workspace', diagnostics, ...change }), /ACP_DIAGNOSTICS_PROJECT_REQUIRED/);
      }
      assert.equal(launches.length, beforeRefusals, 'unsupported diagnostic targets must not start a transport');
      const session = await adapter.createSession({ childId: 'claude-diag', parentTaskId: 'fixture-parent',
        targetMode: 'read-only', target: '/workspace', projectRoot: '/synthetic-project',
        ...(diagnosticsEnabled ? { diagnostics } : {}),
        selection: { modelId: 'opus[1m]', effortId: 'high', runtimeRevision: revision,
          catalogRevision: createHash('sha256').update(JSON.stringify(offered)).digest('hex') } });
      assert.equal(launches.at(-1).diagnostics, diagnosticsEnabled ? diagnostics : undefined);
      assert.equal((await adapter.sendMessage({ childId: 'claude-diag', sessionId: session.sessionId,
        jobId: session.jobId, text: 'fixture' })).turnComplete, true);
      assert.equal(decisions.length, 7);
      for (const row of decisions) assert.deepEqual(row.outcome, { outcome: 'selected', optionId:
        (row.id === 'diagnostics' && projectToolsEnabled && diagnosticsEnabled) || row.id === 'owner'
          ? 'allow' : 'reject' }, row.id);
      agent.assertHealthy();
    } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
  }
});

test("isolated-worktree sessions use the sandbox path and the admitted edit mode", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  let launch;
  let newSessionCwd = null;
  const selectedModes = [];
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async (params) => {
      launch = params;
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          newSessionCwd = frame.params.cwd;
          scripted.sendResult(frame.id, { sessionId: "write-session", configOptions: writeOptions(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          if (frame.params.configId === "mode") selectedModes.push(frame.params.value);
          scripted.sendResult(frame.id, { configOptions: writeOptions(current) });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const worktree = { path: "/host/state/worktrees/write-child", lifecycleState: "active" };
  const diagnostics = { request: async () => ({ ok: true }), close: async () => ({ closed: true }) };
  const session = await adapter.createSession({ childId: "write-child", parentTaskId: "write-parent",
    targetMode: "isolated-worktree", target: worktree.path, worktree, projectRoot: '/host/project', diagnostics,
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  assert.equal(launch.target, worktree.path);
  assert.equal(launch.diagnostics, diagnostics);
  assert.equal(newSessionCwd, "/workspace");
  assert.deepEqual(selectedModes, ["acceptEdits"]);
  assert.equal(current.mode, "acceptEdits");
  await adapter.cancel({ childId: "write-child", sessionId: session.sessionId, jobId: session.jobId });
  agent.assertHealthy();
  const target = '/host/current-checkout';
  const checkoutWriterProof = { checkoutPath: target }, verifyCurrentCheckout = async () => checkoutWriterProof;
  const direct = { childId: 'current-child', parentTaskId: 'write-parent', targetMode: 'current-branch',
    target, projectRoot: target, checkoutWriterProof, verifyCurrentCheckout,
    selection: { modelId: 'opus[1m]', effortId: 'high', runtimeRevision: revision,
      catalogRevision: createHash('sha256').update(JSON.stringify(offered)).digest('hex') } };
  await assert.rejects(adapter.createSession({ ...direct, verifyCurrentCheckout: null }), /invalid/);
  assert.deepEqual(await adapter.resolveTarget({ targetMode: 'current-branch', checkoutWriterProof }), { target });
  const currentChild = await adapter.createSession(direct);
  assert.equal(launch.target, target); assert.equal(launch.verifyCurrentCheckout, verifyCurrentCheckout);
  assert.equal(launch.modelId, direct.selection.modelId); assert.equal(launch.effortId, direct.selection.effortId);
  assert.equal(newSessionCwd, '/workspace'); assert.equal(current.mode, 'acceptEdits');
  await adapter.cancel({ childId: 'current-child', sessionId: currentChild.sessionId, jobId: currentChild.jobId });
  agent.assertHealthy();
});

test("cancellation during runtime verification cannot dispatch a Claude prompt", async () => {
  let releaseVerification;
  let delayPromptVerification = false;
  const verification = new Promise((resolve) => { releaseVerification = resolve; });
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.273",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  let agent;
  let reapCount = 0;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: () => delayPromptVerification ? verification : proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => { reapCount += 1; return { status: "CONFIRMED_EMPTY" }; };
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "fixture-session", configOptions: options(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const readiness = await adapter.readinessCheck();
  const session = await adapter.createSession({ childId: "race-child", parentTaskId: "race-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  assert.equal(readiness.eligible, true);
  delayPromptVerification = true;
  const pending = adapter.sendMessage({ childId: "race-child", sessionId: session.sessionId,
    jobId: session.jobId, text: "Must never be sent" });
  const cancellation = adapter.cancel({ childId: "race-child", sessionId: session.sessionId,
    jobId: session.jobId });
  releaseVerification(proof);
  const [result, cancelled] = await Promise.all([pending, cancellation]);
  assert.equal(agent.received.some((frame) => frame.method === "session/prompt"), false);
  assert.deepEqual({ turnComplete: result.turnComplete, sessionClosed: result.sessionClosed,
    cleanupComplete: result.cleanupComplete, cancelled: result.cancelled,
    reason: result.terminalSummary.reason },
  { turnComplete: false, sessionClosed: true, cleanupComplete: true, cancelled: true,
    reason: "CLOSED_WITHOUT_PROMPT" });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.reconciled, true);
  assert.equal(reapCount, 1);
  agent.assertHealthy();
});

test("idle close failure still reaps and retains an unproven cleanup handle", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.273",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  let reapCount = 0;
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      const send = pair.client.send.bind(pair.client);
      pair.client.send = (frame) => {
        if (frame.method === "session/close") throw new Error("injected close failure");
        send(frame);
      };
      pair.client.reap = async () => ({ status: ++reapCount === 1 ? "UNPROVEN" : "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "idle-session", configOptions: options(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const session = await adapter.createSession({ childId: "idle-child", parentTaskId: "idle-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  const params = { childId: "idle-child", sessionId: session.sessionId, jobId: session.jobId };
  const [first, concurrent] = await Promise.all([adapter.cancel(params), adapter.cancel(params)]);
  assert.deepEqual(first, concurrent);
  assert.equal(first.cancelled, false);
  assert.equal(first.reconciled, false);
  assert.equal(reapCount, 1);
  await assert.rejects(adapter.sendMessage({ ...params, text: "must not run" }));
  const closed = await adapter.shutdown();
  assert.deepEqual(closed, { confirmedEmpty: true,
    cleanedChildIds: ["idle-child"], unreconciledChildIds: [],
    unreconciledTransportCount: 0, pendingLaunchCount: 0,
    runtimePendingStartupCount: 0, runtimeActiveLeaseCount: 0 });
  assert.equal(reapCount, 2);
  assert.equal((await adapter.cancel(params)).reconciled, false);
  assert.equal(agent.received.some((frame) => frame.method === "session/prompt"), false);
  agent.assertHealthy();
});

test("Claude stays unselectable until an explicit fresh model discovery", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.273",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  let discoveryCalls = 0;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => { throw new Error("must not launch"); },
    probeModelOptions: async () => {
      discoveryCalls += 1;
      return { modelOptions: offered, runtimeRevision: revision,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } };
    },
  });
  const before = await adapter.readinessCheck();
  assert.equal(before.eligible, false);
  assert.equal(before.status, "model-discovery-required");
  assert.match(before.reason, /Refresh Claude model options/);
  assert.equal(discoveryCalls, 0);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal(discoveryCalls, 1);
  assert.equal((await adapter.readinessCheck()).eligible, true);
  proof.cliVersion = "2.1.274";
  const updated = await adapter.readinessCheck();
  assert.equal(updated.eligible, false);
  assert.equal(updated.status, "model-discovery-required");
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  assert.equal((await adapter.readinessCheck()).eligible, true);
  const originalNow = Date.now;
  try {
    const now = originalNow();
    Date.now = () => now + 23 * 60 * 60_000;
    assert.equal((await adapter.readinessCheck()).eligible, true);
    Date.now = () => now + 24 * 60 * 60_000 + 1_000;
    const stale = await adapter.readinessCheck();
    assert.equal(stale.eligible, false);
    assert.equal(stale.status, "model-discovery-required");
  } finally {
    Date.now = originalNow;
  }
});

test("failed Claude discovery keeps its transport leased for adapter shutdown", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.273",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  let reapCount = 0;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: ++reapCount >= 2 ? "CONFIRMED_EMPTY" : "UNPROVEN" });
      return { confined: true, transport: pair.client };
    },
    probeModelOptions: async ({ createTransport }) => {
      const launched = await createTransport();
      assert.equal((await launched.transport.reap()).status, "UNPROVEN");
      throw new Error("injected discovery failure");
    },
  });
  await assert.rejects(adapter.discoverModelOptions(), /injected discovery failure/);
  assert.deepEqual(await adapter.shutdown(), { confirmedEmpty: true,
    cleanedChildIds: [], unreconciledChildIds: [],
    unreconciledTransportCount: 0, pendingLaunchCount: 0,
    runtimePendingStartupCount: 0, runtimeActiveLeaseCount: 0 });
  assert.equal(reapCount, 2);
});

// A retained-controls session whose prompts and steers the test answers itself,
// so each control read happens at a chosen point in the turn.
async function retainedControlsFixture(t, { adapterVersion = "0.113.0", advertiseSteering = true,
  agentInfo = { name: "@agentclientprotocol/claude-agent-acp", version: adapterVersion } } = {}) {
  const proof = { eligible: true, adapterVersion, cliVersion: "2.1.333",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const sessionId = "fixture-conversation";
  const childId = "fixture-child";
  const config = options({ mode: "default", model: "opus[1m]", effort: "high" });
  const wire = { cancels: 0, closes: 0, steers: 0 };
  const inbox = () => {
    const frames = [];
    const waiters = [];
    return { push: (frame) => waiters.length ? waiters.shift()(frame) : frames.push(frame),
      next: () => frames.length ? Promise.resolve(frames.shift()) : new Promise((resolve) => waiters.push(resolve)) };
  };
  const prompts = inbox();
  const steers = inbox();
  let livePrompt;
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        initialize(frame, peer) {
          peer.sendResult(frame.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } },
            ...(agentInfo === null ? {} : { agentInfo }),
            ...(advertiseSteering ? { _meta: { steering: { supported: true } } } : {}) });
        },
        "session/new"(frame, peer) {
          peer.sendResult(frame.id, { sessionId, configOptions: config });
        },
        "session/set_config_option"(frame, peer) {
          peer.sendResult(frame.id, { configOptions: config });
        },
        "session/prompt"(frame) {
          assert.equal(frame.params.sessionId, sessionId);
          livePrompt = frame.id;
          prompts.push(frame);
        },
        "_session/steering"(frame) {
          assert.equal(frame.params.sessionId, sessionId);
          assert.equal(frame.params._meta.steering.idleBehavior, "promptRequired");
          wire.steers += 1;
          steers.push(frame);
        },
        "session/cancel"(frame, peer) {
          assert.equal(frame.params.sessionId, sessionId);
          wire.cancels += 1;
          peer.sendResult(livePrompt, { stopReason: "cancelled" });
        },
        "session/close"(frame, peer) {
          wire.closes += 1;
          peer.sendResult(frame.id, {});
        },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  t.after(async () => {
    await adapter.shutdown();
    agent?.assertHealthy();
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const session = await adapter.createSession({ childId, parentTaskId: "fixture-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  const first = { childId, sessionId, jobId: session.jobId };
  assert.equal(adapter.turnControls(first), null);
  async function start(jobId) {
    const request = { ...first, jobId };
    const settled = adapter.sendMessage({ ...request, text: "prompt" });
    await prompts.next();
    return { request, settled };
  }
  const steer = (request) => adapter.steerMessage({ ...request, text: "correction",
    assertPromptRouteNotPaused: async () => {} });
  function finish(stopReason = "end_turn") {
    agent.sendNotification("session/update", { sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } } });
    agent.sendNotification("session/update", { sessionId,
      update: { sessionUpdate: "usage_update", used: 10, size: 1000, cost: { amount: 0.01, currency: "USD" } } });
    agent.sendResult(livePrompt, { stopReason });
  }
  return { adapter, first, start, steer, steers, finish, wire, agent: () => agent };
}

const bothControls = { steer: true, interrupt: true };
const steerOnly = { steer: true, interrupt: false };

test("Claude keeps Interrupt withdrawn for the live session after a steered turn ends normally", async (t) => {
  const { adapter, first, start, steer, steers, finish, wire, agent } = await retainedControlsFixture(t);
  const turn1 = await start(first.jobId);
  assert.deepEqual(adapter.turnControls(turn1.request), bothControls);

  // A steer that injected nothing leaves Interrupt available.
  const refused = steer(turn1.request);
  agent().sendResult((await steers.next()).id, { outcome: "promptRequired", reason: "noRunningTurn" });
  assert.deepEqual(await refused, { notDispatched: true });
  assert.deepEqual(adapter.turnControls(turn1.request), bothControls);

  const injected = steer(turn1.request);
  const held = await steers.next();
  assert.deepEqual(adapter.turnControls(turn1.request), steerOnly);
  assert.deepEqual(await adapter.cancelTurn(turn1.request), { sent: false });
  agent().sendResult(held.id, { outcome: "injected" });
  assert.deepEqual(await injected, { steered: true });
  assert.deepEqual(adapter.turnControls(turn1.request), steerOnly);

  // A later refusal cannot undo the earlier injection.
  const later = steer(turn1.request);
  agent().sendResult((await steers.next()).id, { outcome: "promptRequired", reason: "noRunningTurn" });
  assert.deepEqual(await later, { notDispatched: true });
  assert.deepEqual(adapter.turnControls(turn1.request), steerOnly);
  finish();
  const ended = await turn1.settled;
  assert.equal(ended.turnComplete, true);

  // A new turn that was never steered keeps Steer but not Interrupt.
  const turn2 = await start(ended.nextJobId);
  assert.deepEqual(adapter.turnControls(turn2.request), steerOnly);
  assert.deepEqual(await adapter.cancelTurn(turn2.request), { sent: false });
  finish("max_tokens");
  const failed = await turn2.settled;
  assert.equal(failed.sessionRetained, true);

  // Recovering the same session after a failed turn does not restore it.
  const turn3 = await start(failed.nextJobId);
  assert.deepEqual(adapter.turnControls(turn3.request), steerOnly);
  assert.deepEqual(await adapter.cancelTurn(turn3.request), { sent: false });
  finish();
  assert.equal((await turn3.settled).turnComplete, true);
  assert.equal(wire.cancels, 0);
  assert.equal(wire.closes, 0);
});

test("Claude interrupts a never-steered session and continues it", async (t) => {
  const { adapter, first, start, finish, wire } = await retainedControlsFixture(t);
  const turn1 = await start(first.jobId);
  assert.deepEqual(adapter.turnControls(turn1.request), bothControls);
  assert.deepEqual(await adapter.cancelTurn(turn1.request), { sent: true, cancelled: true });
  const stopped = await turn1.settled;
  assert.equal(stopped.sessionRetained, true);
  assert.equal(stopped.terminalSummary.reason, "CANCELLED_BY_PARENT");

  const turn2 = await start(stopped.nextJobId);
  assert.deepEqual(adapter.turnControls(turn2.request), bothControls);
  finish();
  assert.equal((await turn2.settled).turnComplete, true);
  assert.equal(wire.cancels, 1);
  assert.equal(wire.closes, 0);
});

test("Claude withdraws Interrupt when a steer delivery is unconfirmed", async (t) => {
  const { adapter, first, start, steer, steers, finish, wire, agent } = await retainedControlsFixture(t);
  const turn1 = await start(first.jobId);
  const unconfirmed = assert.rejects(steer(turn1.request), { code: "STEERING_UNCONFIRMED" });
  agent().sendResult((await steers.next()).id, {});
  await unconfirmed;
  assert.deepEqual(adapter.turnControls(turn1.request), steerOnly);
  finish();
  const turn2 = await start((await turn1.settled).nextJobId);
  assert.deepEqual(adapter.turnControls(turn2.request), steerOnly);
  assert.deepEqual(await adapter.cancelTurn(turn2.request), { sent: false });
  finish();
  await turn2.settled;
  assert.equal(wire.cancels, 0);
});

test("Claude offers each turn control only on the evidence the running adapter supplies", async (t) => {
  const claude = (version) => ({ name: "@agentclientprotocol/claude-agent-acp", version });
  const cases = [
    ["advertises steering but predates the idle refusal", { adapterVersion: "0.63.0" }, false, false],
    ["first release with the idle refusal", { adapterVersion: "0.64.0" }, true, false],
    ["later release", { adapterVersion: "0.114.0" }, true, false],
    ["later major release", { adapterVersion: "1.0.0" }, true, false],
    ["prerelease", { adapterVersion: "0.114.0-preview.1" }, false, false],
    ["no steering extension", { advertiseSteering: false }, false, true],
    ["running adapter differs from the proof", { agentInfo: claude("0.63.0") }, false, false],
    ["running adapter is another package", { agentInfo: { name: "other-adapter", version: "0.113.0" } }, false, false],
    ["running adapter does not identify itself", { agentInfo: null }, false, false],
  ];
  for (const [name, evidence, steerable, interruptible] of cases) {
    await t.test(name, async (t) => {
      const { adapter, first, start, steer, steers, finish, wire, agent } =
        await retainedControlsFixture(t, evidence);
      // The session itself opens and completes turns in every case.
      const turn = await start(first.jobId);
      assert.deepEqual(adapter.turnControls(turn.request), { steer: steerable, interrupt: interruptible });
      const outcome = steer(turn.request);
      if (steerable) {
        agent().sendResult((await steers.next()).id, { outcome: "promptRequired", reason: "noRunningTurn" });
      }
      assert.deepEqual(await outcome, { notDispatched: true });
      assert.equal(wire.steers, steerable ? 1 : 0);
      if (!interruptible) assert.deepEqual(await adapter.cancelTurn(turn.request), { sent: false });
      finish();
      assert.equal((await turn.settled).turnComplete, true);
      assert.equal(wire.cancels, 0);
    });
  }
});

test("Claude continues the same child after a chunk-heavy first reply", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  let prompts = 0;
  let agent;
  let finishFirst;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "chunk-heavy-session", configOptions: options(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
        "session/prompt"(frame, scripted) {
          prompts += 1;
          if (prompts === 1) {
            for (let index = 0; index < 1200; index += 1) {
              scripted.sendNotification("session/update", { sessionId: "chunk-heavy-session",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } });
            }
          }
          scripted.sendNotification("session/update", { sessionId: "chunk-heavy-session",
            update: { sessionUpdate: "usage_update", used: 1, size: 100,
              cost: { currency: "USD", amount: 0.001 } } });
          if (prompts === 1) finishFirst = () => scripted.sendResult(frame.id, { stopReason: "end_turn" });
          else scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const session = await adapter.createSession({ childId: "chunk-heavy-child", parentTaskId: "chunk-heavy-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  const firstPending = adapter.sendMessage({ childId: "chunk-heavy-child", sessionId: session.sessionId,
    jobId: session.jobId, text: "first" });
  let live;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !(live = adapter.liveUsage({ childId: "chunk-heavy-child" }))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(live?.usageObservation?.update?.size, 100);
  assert.equal(live?.usageObservation?.update?.used, 1);
  assert.equal(live?.usageObservation?.update?.cost, undefined, "live sampling does not expose unrelated provider data");
  finishFirst();
  const first = await firstPending;
  assert.equal(first.turnComplete, true);
  assert.equal(first.sessionClosed, false);
  assert.equal(first.messages[0]?.text, "x".repeat(1200));
  assert.equal(first.usageUsd, 0.001);
  assert.equal(adapter.liveUsage({ childId: "chunk-heavy-child" }), null, "a settled turn does not publish a stale live observation");
  const second = await adapter.sendMessage({ childId: "chunk-heavy-child", sessionId: session.sessionId,
    jobId: first.nextJobId, text: "second" });
  assert.equal(second.turnComplete, true);
  assert.equal(second.sessionClosed, false);
  assert.equal(prompts, 2);
  await adapter.cancel({ childId: "chunk-heavy-child", sessionId: session.sessionId,
    jobId: second.nextJobId });
  agent.assertHealthy();
});

test("Claude drains pending output before recovering an incomplete turn", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  let agent, acknowledge, observed;
  const output = new Promise(resolve => { acknowledge = resolve; });
  const received = new Promise(resolve => { observed = resolve; });
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) { scripted.sendResult(frame.id, { sessionId: "drain-session", configOptions: options(current) }); },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "drain-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } } });
          scripted.sendResult(frame.id, { stopReason: "max_tokens" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  await adapter.discoverModelOptions();
  const session = await adapter.createSession({ childId: "drain-child", parentTaskId: "drain-parent",
    targetMode: "read-only", target: "/workspace", onOutputChunk: () => { observed(); return output; },
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  const pending = adapter.sendMessage({ childId: "drain-child", sessionId: session.sessionId,
    jobId: session.jobId, text: "first" });
  let settled = false; pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await received;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
  } finally { acknowledge(); }
  const result = await pending;
  assert.equal(result.turnComplete, false);
  assert.equal(result.terminalSummary.completeness, "INCOMPLETE");
  assert.equal(result.messages[0].text, "partial");
  assert.equal(result.sessionRetained, true);
  await adapter.cancel({ childId: "drain-child", sessionId: session.sessionId, jobId: result.nextJobId });
  agent.assertHealthy();
});

test("Claude waits for a delayed local write callback after a fast reply", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.273",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  let releaseFirstWrite;
  let releaseThirdWrite;
  let writes = 0;
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      const originalSend = pair.client.send.bind(pair.client);
      let observer = null;
      pair.client.onLocalWrite = (handler) => { observer = handler; };
      pair.client.send = (frame) => {
        const captured = observer;
        originalSend(frame);
        if (frame.method !== "session/prompt" || captured === null) return;
        const event = { method: "session/prompt", requestId: frame.id,
          observedAt: new Date().toISOString(), completed: true };
        if (++writes === 1) {
          releaseFirstWrite = () => captured(event);
          setTimeout(releaseFirstWrite, 25);
        } else if (writes === 3) releaseThirdWrite = () => captured(event);
        else queueMicrotask(() => captured(event));
      };
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "write-session", configOptions: options(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "write-session",
            update: { sessionUpdate: "usage_update", used: 1, size: 100,
              cost: { currency: "USD", amount: 0.001 } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const session = await adapter.createSession({ childId: "write-child", parentTaskId: "write-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  const first = [];
  const firstResult = await adapter.sendMessage({ childId: "write-child", sessionId: session.sessionId,
    jobId: session.jobId, text: "first", onLocalWrite: (event) => first.push(event.requestId) });
  assert.equal(firstResult.turnComplete, true);
  assert.equal(first.length, 1);
  const second = [];
  const secondResult = await adapter.sendMessage({ childId: "write-child", sessionId: session.sessionId,
    jobId: firstResult.nextJobId, text: "second", onLocalWrite: (event) => second.push(event.requestId) });
  assert.equal(secondResult.turnComplete, true);
  releaseFirstWrite();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.notEqual(first[0], second[0]);
  const third = [];
  const thirdResult = await adapter.sendMessage({ childId: "write-child", sessionId: session.sessionId,
    jobId: secondResult.nextJobId, text: "third", onLocalWrite: (event) => third.push(event) });
  assert.equal(thirdResult.turnComplete, true);
  assert.deepEqual({ completed: third[0]?.completed, timedOut: third[0]?.timedOut },
    { completed: false, timedOut: true });
  releaseThirdWrite();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(third.length, 1, "a late callback must not mutate a settled prompt");
  agent.assertHealthy();
});

function haikuOptions(current, { advertiseEffort = false } = {}) {
  const selections = [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: current.mode,
      options: [{ value: "default", name: "Default" }] },
    { id: "model", name: "Model", category: "model", type: "select",
      currentValue: current.model,
      options: [{ value: "opus[1m]", name: "Opus 5" }, { value: "haiku", name: "Haiku 4.5" }] },
  ];
  // The CLI drops the thought-level selector for a model that has no levels,
  // and restores it when a model that does is selected.
  if (current.model !== "haiku" || advertiseEffort) {
    selections.push({ id: "effort", name: "Effort", category: "thought_level", type: "select",
      currentValue: current.effort, options: [{ value: "high", name: "High" }] });
  }
  return selections;
}

async function haikuAdapter({ advertiseEffort = false } = {}) {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  const catalog = [
    { id: "opus[1m]", label: "Opus 5", effortOptions: [{ id: "high", label: "High" }] },
    { id: "haiku", label: "Haiku 4.5", effortOptions: [{ id: "none", label: "Not adjustable" }] },
  ];
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: catalog, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id,
            { sessionId: "haiku-session", configOptions: haikuOptions(current, { advertiseEffort }) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: haikuOptions(current, { advertiseEffort }) });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "haiku-session",
            update: { sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "ACP_ACCEPTANCE_OK" } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  return { adapter, catalog, current, agent: () => agent, proof };
}

test("a Claude model with no effort levels is selectable through the reserved option", async () => {
  const { adapter, catalog, current, agent } = await haikuAdapter();
  const readiness = await adapter.readinessCheck();
  assert.equal(readiness.eligible, true);
  assert.deepEqual(readiness.modelOptions.map((model) => model.id), ["opus[1m]", "haiku"]);
  const session = await adapter.createSession({ childId: "haiku-child", parentTaskId: "haiku-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "haiku", effortId: "none", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(catalog)).digest("hex") } });
  assert.equal(session.model, "haiku");
  assert.equal(session.observedModelId, "haiku");
  // The store binds a string effort id; the reserved `none` id states the
  // proven absence of a level. A null here was rejected at binding
  // persistence and settled every haiku start into reconciliation.
  assert.equal(session.observedEffortId, "none");
  await assertBindingPersists("claude-code", session);
  assert.equal(current.model, "haiku");
  // No effort level was invented for a model that advertises none.
  assert.equal(agent().received.some((frame) => frame.method === "session/set_config_option" &&
    frame.params.configId === "effort"), false);
  agent().assertHealthy();
});

test("a completed no-effort Claude turn returns its reply", async () => {
  const { adapter, catalog, agent } = await haikuAdapter();
  const responses = [];
  const session = await adapter.createSession({ childId: "haiku-turn", parentTaskId: "haiku-parent",
    targetMode: "read-only", target: "/workspace", onPromptResponse: value => responses.push(value),
    selection: { modelId: "haiku", effortId: "none", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(catalog)).digest("hex") } });
  // Regression: the post-turn grant check asked for a null effort config id,
  // which never matches an advertised control, so the reply was thrown away
  // as a changed selection on a model that has no level to change.
  const result = await adapter.sendMessage({ childId: "haiku-turn", sessionId: session.sessionId,
    jobId: session.jobId, text: "acceptance" });
  assert.equal(result.turnComplete, true);
  assert.deepEqual(result.messages.map(({ text }) => text), ["ACP_ACCEPTANCE_OK"]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].wireStopReason, "end_turn");
  agent().assertHealthy();
});

test("Claude refuses a no-effort selection when the session advertises levels", async () => {
  const { adapter, catalog } = await haikuAdapter({ advertiseEffort: true });
  await assert.rejects(adapter.createSession({ childId: "drift-child", parentTaskId: "drift-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "haiku", effortId: "none", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(catalog)).digest("hex") } }),
  /advertised an effort selector for a model admitted without one/);
});

test("the reserved no-effort id is rejected beside real Claude effort levels", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ runtimeRevision: revision,
      modelOptions: [{ id: "haiku", label: "Haiku 4.5",
        effortOptions: [{ id: "none", label: "Not adjustable" }, { id: "high", label: "High" }] }],
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => { throw new Error("no transport is needed"); },
  });
  const refreshed = await adapter.discoverModelOptions();
  assert.equal(refreshed.refreshed, false);
  assert.match(refreshed.reason, /fresh exact session-config catalog/);
});

function controlledOptions(current, extras = []) {
  return [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: current.mode,
      options: [{ value: "default", name: "Default" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: current.model,
      options: [{ value: "opus[1m]", name: "Opus 5" }, { value: "haiku", name: "Haiku 4.5" }] },
    { id: "fast", name: "Fast", category: "speed", type: "select", currentValue: current.fast,
      options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] },
    ...(current.model === "haiku" ? [] : [{ id: "effort", name: "Effort", category: "thought_level",
      type: "select", currentValue: current.effort, options: [{ value: "high", name: "High" }] }]),
    ...extras,
  ];
}

async function controlledAdapter({ extras = [], fast = "off", onSet = () => {}, onPrompt = () => {}, onNew = null, reap = null } = {}) {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high", fast };
  const stats = { reaps: 0, closes: 0 };
  const catalog = [
    { id: "opus[1m]", label: "Opus 5", effortOptions: [{ id: "high", label: "High" }] },
    { id: "haiku", label: "Haiku 4.5", effortOptions: [{ id: "none", label: "Not adjustable" }] },
  ];
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: catalog, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => {
        stats.reaps += 1;
        return reap === null ? { status: "CONFIRMED_EMPTY" } : reap();
      };
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          if (onNew) return onNew(frame, scripted);
          scripted.sendResult(frame.id,
            { sessionId: "controlled-session", configOptions: controlledOptions(current, extras) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          onSet(frame.params.configId, extras);
          scripted.sendResult(frame.id, { configOptions: controlledOptions(current, extras) });
        },
        "session/prompt"(frame, scripted) {
          onPrompt(scripted, current, extras);
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { stats.closes += 1; scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const catalogRevision = createHash("sha256").update(JSON.stringify(catalog)).digest("hex");
  return { adapter, current, stats, selection: (modelId, effortId) =>
    ({ modelId, effortId, runtimeRevision: revision, catalogRevision }) };
}

test("Claude pins fast mode off for the granted model", async () => {
  const { adapter, current, selection } = await controlledAdapter({ fast: "on" });
  const session = await adapter.createSession({ childId: "fast-child", parentTaskId: "fast-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("opus[1m]", "high") });
  assert.equal(session.model, "opus[1m]");
  assert.equal(current.fast, "off");
});

test("Claude preserves the native ultracode setting when opening a session", async () => {
  const { adapter, selection } = await controlledAdapter({
    extras: [{ id: "ultracode", name: "Ultracode", category: "model_config", type: "select",
      currentValue: "on", options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] }],
  });
  const session = await adapter.createSession({ childId: "ultracode-child", parentTaskId: "ultracode-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("opus[1m]", "high") });
  assert.equal(session.model, "opus[1m]");
});

test("Claude accepts and preserves the owner-configured main-agent persona", async () => {
  const persona = { id: "agent", name: "Agent", type: "select", currentValue: "custom",
    options: [{ value: "default", name: "Default" }, { value: "custom", name: "Custom" }] };
  const { adapter, selection } = await controlledAdapter({ extras: [persona] });
  const session = await adapter.createSession({ childId: "persona-child", parentTaskId: "persona-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("opus[1m]", "high") });
  assert.equal(session.model, "opus[1m]");
  assert.equal(persona.currentValue, "custom");
});

test("Claude rejects a main-agent persona change while opening a session", async () => {
  const persona = { id: "agent", name: "Agent", type: "select", currentValue: "custom",
    options: [{ value: "default", name: "Default" }, { value: "custom", name: "Custom" }] };
  const { adapter, selection } = await controlledAdapter({ extras: [persona],
    onSet(id) { if (id === "model") persona.currentValue = "default"; } });
  await assert.rejects(adapter.createSession({ childId: "persona-drift-child", parentTaskId: "persona-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("opus[1m]", "high") }),
  /did not preserve the requested model, effort, admitted mode, and session agent/);
});

test("Claude detects a main-agent persona change during a turn", async () => {
  const persona = { id: "agent", name: "Agent", type: "select", currentValue: "custom",
    options: [{ value: "default", name: "Default" }, { value: "custom", name: "Custom" }] };
  const { adapter, selection } = await controlledAdapter({ extras: [persona],
    onPrompt(scripted, current, extras) {
      persona.currentValue = "default";
      scripted.sendNotification("session/update", { sessionId: "controlled-session", update: {
        sessionUpdate: "config_option_update", configOptions: controlledOptions(current, extras) } });
    } });
  const childId = "persona-turn-child";
  const session = await adapter.createSession({ childId, parentTaskId: "persona-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("opus[1m]", "high") });
  await assert.rejects(adapter.sendMessage({ childId, sessionId: session.sessionId, jobId: session.jobId,
    text: "test" }), error => error.code === "CLAUDE_AGENT_SELECTION_CHANGED");
});

test("an unclassified Claude session control refuses the session", async () => {
  const { adapter, selection } = await controlledAdapter({
    extras: [{ id: "thought", name: "Thinking", category: "reasoning", type: "select",
      currentValue: "high", options: [{ value: "high", name: "High" }] }],
  });
  await assert.rejects(adapter.createSession({ childId: "drift-child", parentTaskId: "drift-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("haiku", "none") }),
  /unclassified session controls: thought\/reasoning/);
});

test("a renamed thought-level control cannot pass as a no-effort model", async () => {
  // The control keeps its live category but changes id, so the narrow
  // id === "effort" finder would call it absent and grant the model default.
  const { adapter, selection } = await controlledAdapter({
    extras: [{ id: "thought_level", name: "Thinking", category: "thought_level", type: "select",
      currentValue: "high", options: [{ value: "high", name: "High" }] }],
  });
  await assert.rejects(adapter.createSession({ childId: "renamed-child", parentTaskId: "renamed-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("haiku", "none") }),
  /unclassified session controls: thought_level\/thought_level/);
});

test("a Claude post-session refusal closes the session and reaps its transport", async () => {
  const extras = [{ id: "agent", name: "Agent", category: "persona", type: "select",
    currentValue: "default", options: [{ value: "default", name: "Default" }] }];
  const { adapter, stats, selection } = await controlledAdapter({ extras });
  const request = { childId: "startup-cleanup-child", parentTaskId: "startup-cleanup-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("haiku", "none") };
  let refusal;
  await assert.rejects(adapter.createSession(request), error => {
    refusal = error;
    return /unclassified session controls: agent\/persona/u.test(error.message);
  });
  assert.equal(stats.closes, 1);
  assert.equal(stats.reaps, 1);
  assert.equal(refusal.sessionClosed, true);
  assert.equal(refusal.cleanupComplete, true);
  assert.deepEqual(refusal.startupCleanup, { sessionReleased: true, sessionClosed: true,
    cleanupComplete: true, processStatus: "CONFIRMED_EMPTY" });
  extras.length = 0;
  const retried = await adapter.createSession(request);
  assert.equal(retried.sessionId, "controlled-session");
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("a failed Claude startup reap preserves the refusal and reports unproven cleanup", async () => {
  let reapAttempts = 0;
  const { adapter, stats, selection } = await controlledAdapter({
    extras: [{ id: "agent", name: "Agent", category: "persona", type: "select",
      currentValue: "default", options: [{ value: "default", name: "Default" }] }],
    reap: async () => {
      if (++reapAttempts === 1) throw Object.assign(new Error("fixture reap failed"), { code: "FIXTURE_REAP_FAILED" });
      return { status: "CONFIRMED_EMPTY" };
    },
  });
  let refusal;
  await assert.rejects(adapter.createSession({ childId: "reap-failed-child", parentTaskId: "reap-failed-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("haiku", "none") }), error => {
    refusal = error;
    return /unclassified session controls: agent\/persona/u.test(error.message);
  });
  assert.equal(stats.closes, 1);
  assert.equal(stats.reaps, 1);
  assert.equal(refusal.sessionClosed, true);
  assert.equal(refusal.cleanupComplete, false);
  assert.equal(refusal.startupCleanup.processStatus, "UNPROVEN");
  assert.equal(refusal.startupCleanup.error, "FIXTURE_REAP_FAILED");
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  assert.equal(stats.reaps, 2);
});

test("a failed Claude session/new does not claim the remote session was released", async () => {
  const { adapter, stats, selection } = await controlledAdapter({ onNew(frame, scripted) {
    scripted.sendRaw({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "fixture failure" } });
  } });
  let failure;
  await assert.rejects(adapter.createSession({ childId: "new-failure-child", parentTaskId: "new-failure-parent",
    targetMode: "read-only", target: "/workspace", selection: selection("haiku", "none") }), error => {
    failure = error; return true;
  });
  assert.equal(stats.closes, 0);
  assert.equal(stats.reaps, 1);
  assert.equal(failure.startupCleanup.sessionReleased, false);
  assert.equal(failure.cleanupComplete, false);
});

test("Claude keeps the child session after a provider error and the cost gate does not trip", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  let prompts = 0;
  let reaps = 0;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => { reaps += 1; return { status: "CONFIRMED_EMPTY" }; };
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "recover-session", configOptions: options(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
        "session/prompt"(frame, scripted) {
          prompts += 1;
          if (prompts === 1) {
            // A provider-side failure surfaces as a JSON-RPC error with no
            // usage report, exactly the case that used to end the child.
            scripted.sendRaw(rpcError(frame.id, -32000, "overloaded"));
            return;
          }
          scripted.sendNotification("session/update", { sessionId: "recover-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered" } } });
          scripted.sendNotification("session/update", { sessionId: "recover-session",
            update: { sessionUpdate: "usage_update", used: 1, size: 100,
              cost: { currency: "USD", amount: 0.002 } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const session = await adapter.createSession({ childId: "recover-child", parentTaskId: "recover-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  const failed = await adapter.sendMessage({ childId: "recover-child", sessionId: session.sessionId,
    jobId: session.jobId, text: "first" });
  assert.equal(failed.turnComplete, false);
  assert.equal(failed.sessionClosed, false);
  assert.equal(failed.sessionRetained, true);
  assert.equal(failed.terminalSummary.reason, "REMOTE_ERROR");
  assert.equal(JSON.parse(failed.originalTerminalJson).reason, "REMOTE_ERROR");
  assert.equal(JSON.parse(failed.originalTerminalJson).admissible, false);
  assert.equal(failed.usageUsd, undefined);
  assert.equal(reaps, 0);
  const next = await adapter.sendMessage({ childId: "recover-child", sessionId: session.sessionId,
    jobId: failed.nextJobId, text: "second" });
  assert.equal(next.turnComplete, true);
  assert.equal(next.messages[0]?.text, "recovered");
  assert.equal(JSON.parse(next.originalTerminalJson).admissible, true);
  assert.equal(next.usageUsd, 0.002);
  assert.equal(prompts, 2);
  const cancelled = await adapter.cancel({ childId: "recover-child", sessionId: session.sessionId,
    jobId: next.nextJobId });
  assert.equal(cancelled.reconciled, true);
  assert.equal((await adapter.shutdown()).confirmedEmpty, true);
});

test("Claude forces no fresh verification on the open path", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  const freshFlags = [];
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async (options) => { freshFlags.push(options?.fresh === true); return proof; },
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "fresh-pin-session", configOptions: options(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "fresh-pin-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pinned" } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  freshFlags.length = 0;
  const ready = await adapter.readinessCheck();
  assert.equal(ready.eligible, true);
  const session = await adapter.createSession({ childId: "fresh-pin-child", parentTaskId: "fresh-pin-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  const result = await adapter.sendMessage({ childId: "fresh-pin-child", sessionId: session.sessionId,
    jobId: session.jobId, text: "prove the path verified" });
  assert.equal(result.turnComplete, true);
  assert.ok(freshFlags.length >= 3, "admission, session creation, and launch checks must still verify");
  assert.equal(freshFlags.some(Boolean), false,
    "the open path must reuse the proof window, never force fresh");
  await adapter.cancel({ childId: "fresh-pin-child", sessionId: session.sessionId, jobId: result.nextJobId });
  agent.assertHealthy();
});

test("prepared inputs are declared, forwarded to the confined transport, and bound to the exact target", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  const selectedModes = [];
  let launch;
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async (params) => {
      launch = params;
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "prepared-session", configOptions: writeOptions(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          if (frame.params.configId === "mode") selectedModes.push(frame.params.value);
          scripted.sendResult(frame.id, { configOptions: writeOptions(current) });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  // The service gate reads this declaration before it stages any input.
  assert.equal(adapter.preparedInputs, true);
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const preparedInputs = { manifest: { entries: [{ destination: "owned/input.txt", sha256: "b".repeat(64) }] },
    staged: [{ destination: "owned/input.txt", sha256: "b".repeat(64) }] };
  const worktree = { path: "/host/state/worktrees/prepared-child", lifecycleState: "active" };
  const session = await adapter.createSession({ childId: "prepared-child", parentTaskId: "prepared-parent",
    targetMode: "isolated-worktree", target: worktree.path, worktree, preparedInputs,
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  // The staged view reaches the confined transport, where the runtime proves the
  // guest namespace before any prompt can use the staged bytes.
  assert.equal(launch.preparedInputs, preparedInputs);
  assert.equal(launch.target, worktree.path);
  assert.deepEqual(selectedModes, ["acceptEdits"]);
  await adapter.cancel({ childId: "prepared-child", sessionId: session.sessionId, jobId: session.jobId });
  agent.assertHealthy();
});

test("Claude names the child's own usage home and captures the token split and speed", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  const usageHome = "/host/usage-home";
  const order = [];
  let captured = null;
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "claude-usage-session", configOptions: options(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "claude-usage-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
          scripted.sendNotification("session/update", { sessionId: "claude-usage-session",
            update: { sessionUpdate: "usage_update", used: 1, size: 100,
              cost: { currency: "USD", amount: 0.001 } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client, usageHome };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const session = await adapter.createSession({ childId: "usage-child", parentTaskId: "usage-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  order.length = 0;
  const result = await adapter.sendMessage({ childId: "usage-child", sessionId: session.sessionId,
    jobId: session.jobId, text: "hello",
    captureUsageArtifact: async (locator) => { order.push("capture"); captured = locator;
      // The host's own capture contract: a normalized token record and the
      // request-rate summary derived from the same read.
      return { tokens: { inputTokens: 1200, outputTokens: 150, cacheReadTokens: 900,
          source: "agent-artifact", observedAt: "2026-10-30T22:41:25.912Z" },
        speed: { requestCount: 1, meanTokensPerSecond: 150, medianTokensPerSecond: 150,
          source: "agent-artifact", observedAt: "2026-10-30T22:41:25.912Z" } }; } });
  // The adapter names the child's own home and the child's own session; it
  // never reads the artifact itself.
  assert.deepEqual(captured, { agentKind: "claude", root: usageHome, sessionId: session.sessionId });
  assert.deepEqual(result.usageArtifact, captured);
  assert.equal(result.usageCaptured.tokens.inputTokens, 1200);
  assert.equal(result.usageCaptured.tokens.cacheReadTokens, 900);
  assert.equal(result.usageCaptured.speed.meanTokensPerSecond, 150);
  // The capture runs before the run is released, so the artifact is still
  // there when the host persists the result.
  assert.deepEqual(order, ["capture"]);
  const failedCaptures = [];
  await assert.rejects(adapter.sendMessage({ childId: "usage-child", sessionId: session.sessionId,
    jobId: result.nextJobId, text: "follow-up", captureUsageArtifact: async locator => {
      failedCaptures.push(locator);
      if (failedCaptures.length === 1) throw Error("capture failed");
      return { tokens: { inputTokens: 1 } };
    } }), error => {
    assert.deepEqual(error.usageArtifact, { agentKind: "claude", root: usageHome, sessionId: session.sessionId });
    return /capture failed/.test(error.message);
  });
  assert.equal(failedCaptures.length, 2);
  assert.deepEqual(failedCaptures[1], failedCaptures[0]);
  agent.assertHealthy();
});

test("Claude confirms a cancel that lands during the usage capture instead of latching the session", async () => {
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  const usageHome = "/host/usage-home";
  let agent;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => "/workspace",
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      agent = new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "claude-capture-session", configOptions: options(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options(current) });
        },
        "session/prompt"(frame, scripted) {
          scripted.sendNotification("session/update", { sessionId: "claude-capture-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client, usageHome };
    },
  });
  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const session = await adapter.createSession({ childId: "capture-cancel", parentTaskId: "capture-parent",
    targetMode: "read-only", target: "/workspace",
    selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
      catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
  let enteredCapture;
  const captureEntered = new Promise(resolve => { enteredCapture = resolve; });
  let releaseCapture;
  const captureReleased = new Promise(resolve => { releaseCapture = resolve; });
  const sending = adapter.sendMessage({ childId: "capture-cancel", sessionId: session.sessionId,
    jobId: session.jobId, text: "hello",
    captureUsageArtifact: async () => { enteredCapture(); await captureReleased;
      return { tokens: { inputTokens: 1200, outputTokens: 150, source: "agent-artifact" } }; } });
  await captureEntered;
  const cancelling = adapter.cancel({ childId: "capture-cancel", sessionId: session.sessionId,
    jobId: session.jobId });
  releaseCapture();
  const [result, cancellation] = await Promise.all([sending, cancelling]);
  // The turn is not continued and does not report a success the owner never
  // asked for.
  assert.equal(result.turnComplete, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.sessionClosed, true);
  assert.equal(result.cleanupComplete, true);
  // The cancel is confirmed against the exact job that was cancelled.
  assert.equal(cancellation.cancelled, true);
  assert.equal(cancellation.reconciled, true);
  assert.equal(cancellation.jobId, session.jobId);
  agent.assertHealthy();
});

test('Claude can resume a prior sessionId without a new session/new', async () => {
  const current = { mode: 'default', model: 'opus[1m]', effort: 'high' };
  const proof = { eligible: true, adapterVersion: '0.100.0', cliVersion: '2.1.278',
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const adapter = await createClaudeReadOnlyAdapter({ featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: 'claude-readonly-contributor', admittedBy: 'fixture', evidence: 'fixture' },
    verifyRuntime: async () => proof, resolveReadOnlyTarget: async () => '/workspace',
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
      const wire = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
        onMessage: handler => pair.agent.onMessage(frame => handler(frame)) };
      new ScriptedAgent(wire, { handlers: {
        'session/new'(frame, peer) { peer.sendResult(frame.id, { sessionId: 'claude-resume-fixture', configOptions: options(current) }); },
        'session/resume'(frame, peer) { peer.sendResult(frame.id, { configOptions: options(current) }); },
        'session/set_config_option'(frame, peer) {
          current[frame.params.configId] = frame.params.value;
          peer.sendResult(frame.id, { configOptions: options(current) });
        },
        'session/close'(frame, peer) { peer.sendResult(frame.id, {}); },
        'session/prompt'(frame, peer) { peer.sendResult(frame.id, { stopReason: 'end_turn' }); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  try {
    await adapter.discoverModelOptions();
    const selection = { modelId: 'opus[1m]', effortId: 'high', runtimeRevision: revision,
      catalogRevision: createHash('sha256').update(JSON.stringify(offered)).digest('hex') };
    const first = await adapter.createSession({ childId: 'claude-resume-source', parentTaskId: 'fixture-parent',
      targetMode: 'read-only', target: '/workspace', selection });
    const resumed = await adapter.resumeSession({ childId: 'claude-resume-target', sessionId: first.sessionId,
      parentTaskId: 'fixture-parent', targetMode: 'read-only', target: '/workspace', selection });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.sessionId, first.sessionId);
    const result = await adapter.sendMessage({ childId: 'claude-resume-target', ...resumed, text: 'follow-up' });
    assert.equal(result.turnComplete, true);
    await assert.rejects(adapter.resumeSession({ childId: 'claude-resume-bad', sessionId: '',
      parentTaskId: 'fixture-parent', targetMode: 'read-only', target: '/workspace', selection }), /prior sessionId/);
    const staleResume = { childId: 'claude-resume-stale', sessionId: 'saved-session', parentTaskId: 'fixture-parent', targetMode: 'read-only', target: '/workspace',
      selection: { ...selection, runtimeRevision: 'f'.repeat(64) } };
    // Refused before it asked for a transport, so the host may retry the claim.
    await assert.rejects(adapter.resumeSession(staleResume), error => /runtime identity or read-only confinement changed/.test(error.message) &&
      isBeforeTransportRefusal(error));
    // Once an accepted resume asks for its transport, a later failure is not such a refusal.
    await assert.rejects(witnessResume(async () => {
      await adapter.resumeSession({ ...staleResume, selection: selection });
      throw Error('after launch');
    })(), error => error.message === 'after launch' && !isBeforeTransportRefusal(error));
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test('Claude readinessCheck forwards fresh: true while defaulting to cached verification', async () => {
  const seenFresh = [];
  const proof = { eligible: true, adapterVersion: '0.100.0', cliVersion: '2.1.278',
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const adapter = await createClaudeReadOnlyAdapter({ featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: 'claude-readonly-contributor', admittedBy: 'fixture', evidence: 'fixture' },
    verifyRuntime: async (options) => {
      seenFresh.push(options?.fresh === true);
      return proof;
    },
    resolveReadOnlyTarget: async () => '/workspace',
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => ({ confined: true, transport: createInMemoryTransportPair().client }),
  });
  try {
    await adapter.discoverModelOptions();
    seenFresh.length = 0;
    await adapter.readinessCheck();
    await adapter.readinessCheck({ fresh: true });
    assert.deepEqual(seenFresh, [false, true]);
  } finally { assert.equal((await adapter.shutdown()).confirmedEmpty, true); }
});

test("Claude ACP native report write permission follows the active job and output lease", async (t) => {
  const parentPath = mkdtempSync(path.join(realpathSync(tmpdir()), "claude-report-permission-"));
  t.after(() => rmSync(parentPath, { recursive: true, force: true }));
  const file = "/agent-output/report.md";
  const content = "example";
  const options = [
    { optionId: "allow-once", name: "Yes", kind: "allow_once" },
    { optionId: "reject", name: "No", kind: "reject_once" },
  ];
  // Top-level Write from Claude Agent ACP 0.113.0 (v1, non-AIR).
  const write = (target) => ({
    name: "Write",
    title: `Write ${target}`,
    kind: "edit",
    status: "pending",
    rawInput: { file_path: target, content },
    locations: [{ path: target }],
    content: [{ type: "diff", path: target, oldText: null, newText: content }],
  });

  for (const state of ["mounted", "unmounted", "revoked"]) {
    await t.test(state, async () => {
      let grantCurrent = true;
      const output = openAgentOutputFolder({ parentPath, label: "report", assertGrant() {
        if (!grantCurrent) throw Error("output grant revoked");
      } });
      if (state !== "unmounted") output.markMounted();
      const allow = { outcome: "selected", optionId: "allow-once" };
      const reject = { outcome: "selected", optionId: "reject" };
      const cases = [{ call: write(file), outcome: state === "mounted" ? allow : reject }];
      if (state === "mounted") {
        cases.push(
          { call: { ...write(file), rawInput: { path: file, file_content: content } }, outcome: allow },
          { call: { ...write(file), rawInput: { file_path: file, path: "/workspace/report.md", content } }, outcome: reject },
          { call: { ...write(file), name: "Bash" }, outcome: reject },
          { call: { ...write(file), name: "Edit" }, outcome: reject },
          { call: { ...write(file), kind: "execute" }, outcome: reject },
          { call: { ...write(file), title: "Write /workspace/report.md" }, outcome: reject },
          { call: write("/agent-output/../report.md"), outcome: reject },
          { call: write("/agent-output-sibling/report.md"), outcome: reject },
          { call: write("/agent-output/subdir/report.md"), outcome: reject },
          { call: write("/agent-output"), outcome: reject },
          { call: write(file), otherSession: true, outcome: { outcome: "cancelled" } },
        );
      }
      let session;
      let peer;
      const { adapter, selection } = await controlledAdapter({
        onPrompt(scripted) {
          peer = scripted;
          for (const [index, { call, otherSession }] of cases.entries()) {
            scripted.sendRaw({
              jsonrpc: "2.0",
              id: `permission-${index}`,
              method: "session/request_permission",
              params: {
                sessionId: otherSession ? "another-session" : session.sessionId,
                toolCall: { ...call, toolCallId: `tool-${index}` },
                options,
              },
            });
          }
        },
      });
      try {
        const childId = "report-permission-child";
        session = await withAgentOutputFolder(output, () => adapter.createSession({
          childId, parentTaskId: "report-permission-parent", targetMode: "read-only",
          target: "/workspace", selection: selection("haiku", "none"),
        }));
        if (state === "revoked") grantCurrent = false;
        const result = await adapter.sendMessage({ childId, sessionId: session.sessionId,
          jobId: session.jobId, text: "Write the report." });
        assert.equal(result.turnComplete, true);
        assert.equal(peer.responses.length, cases.length);
        for (const [index, { outcome }] of cases.entries()) {
          assert.deepEqual(peer.responses[index].result?.outcome, outcome, `wire case ${index + 1}`);
        }
      } finally {
        output.close();
        await adapter.shutdown();
      }
    });
  }
});

test("Claude retries only the unrestricted built-in catalog and expires a repeated fallback", async () => {
  const model = (id, label) => ({ ...offered[0], id, label });
  const base = [model("default", "Default (recommended)"), model("opus", "Opus 5.5"),
    model("sonnet", "Sonnet 5.5"), model("haiku", "Haiku 5.5")];
  const pinned = [...base, model("claude-fable-5-1", "Fable 5.1")];
  const alias = [...base, model("fable", "Fable 5.1")];
  const expanded = [...pinned.slice(0, 2), model("fable", "Fable 5.2"), ...pinned.slice(2)];
  let probes = 0;
  let restricted = false;
  let runtimeRevision = revision;
  let rows = pinned;
  let next = expanded;
  let advertised = null;
  const observedAt = new Date().toISOString();
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    runtimeRole: { roleId: "claude-readonly-contributor" },
    verifyRuntime: async () => ({ eligible: true, adapterVersion: "1", cliVersion: "1",
      runtimeRevision, runtimeIdentityVerified: true, confinementVerified: true }),
    shutdownRuntime: async () => ({ confirmedEmpty: true }),
    resolveReadOnlyTarget: async () => null,
    createConfinedTransport: async () => assert.fail(),
    probeModelOptions: async () => {
      probes++;
      if (rows === null) throw new Error("probe failed");
      const modelOptions = rows;
      rows = next;
      return { modelOptions, availableModelCatalog: advertised ?? modelOptions, runtimeRevision: revision,
        modelDiscovery: { source: "acp-session-config", observedAt, restricted } };
    },
  });
  const refresh = async count => {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.equal(probes, count);
    return adapter.readinessCheck();
  };
  assert.deepEqual((await refresh(2)).modelOptions.map(row => row.id), expanded.map(row => row.id));
  rows = pinned;
  advertised = expanded;
  assert.equal((await refresh(3)).modelOptions.length, pinned.length);
  advertised = null;
  rows = next = pinned;
  restricted = true;
  assert.equal((await refresh(4)).eligible, true);
  restricted = false;
  rows = next = alias;
  assert.equal((await refresh(6)).eligible, true);
  rows = pinned;
  next = null;
  await assert.rejects(adapter.discoverModelOptions(), /probe failed/);
  assert.equal(probes, 8);
  const fallback = await adapter.readinessCheck({ fresh: true });
  assert.deepEqual(fallback.modelOptions.map(row => row.id), pinned.map(row => row.id));
  assert.equal(fallback.modelDiscovery.observedAt, observedAt);
  runtimeRevision = createHash("sha256").update(revision).digest("hex");
  const changed = await adapter.readinessCheck({ fresh: true });
  assert.equal(changed.eligible, false);
  assert.deepEqual(changed.modelOptions, []);
  runtimeRevision = revision;
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse(observedAt) + 5 * 60_000;
    assert.equal((await adapter.readinessCheck()).status, "model-discovery-required");
  } finally { Date.now = originalNow; }
});

test("Claude resumed Opus current-branch trusted-host session allows High follow-up without optional USD cost", async (t) => {
  const projectRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-resumed-missing-cost-")));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const multiEffort = [{ id: "opus[1m]", label: "Opus 5",
    effortOptions: [{ id: "medium", label: "Medium" }, { id: "high", label: "High" }] }];
  const catalogRev = createHash("sha256").update(JSON.stringify(multiEffort)).digest("hex");
  const checkoutProof = { checkoutPath: projectRoot, headCommit: "c".repeat(40) };
  const hostAccess = Object.freeze({ readHost: true, writeHost: true, runHostCommands: true, useHostNetwork: true });
  const current = { mode: "default", model: "opus[1m]", effort: "medium" };
  const hostOptions = () => [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: current.mode,
      options: [{ value: "default", name: "Default" }, { value: "acceptEdits", name: "Accept edits" },
        { value: "bypassPermissions", name: "Bypass permissions" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: current.model,
      options: [{ value: "opus[1m]", name: "Opus 5" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: current.effort,
      options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
  ];
  let prompts = 0;
  const adapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    ownerHome: projectRoot,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => proof,
    resolveReadOnlyTarget: async () => projectRoot,
    probeModelOptions: async () => ({ modelOptions: multiEffort, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => { throw new Error("unexpected confined launch"); },
    createTrustedHostTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/resume"(frame, scripted) {
          scripted.sendResult(frame.id, { configOptions: hostOptions() });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: hostOptions() });
        },
        "session/prompt"(frame, scripted) {
          prompts += 1;
          scripted.sendNotification("session/update", { sessionId: "resumed-opus-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply-${prompts}` } } });
          // Turn 1 emits token usage without optional USD cost; turn 2 omits usage_update entirely.
          if (prompts === 1) {
            scripted.sendNotification("session/update", { sessionId: "resumed-opus-session",
              update: { sessionUpdate: "usage_update", used: 42, size: 1000 } });
          }
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { ok: true, transport: pair.client, hostAccess };
    },
  });
  try {
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const resumed = await adapter.resumeSession({
      childId: "resumed-opus-child",
      parentTaskId: "resumed-opus-parent",
      sessionId: "resumed-opus-session",
      targetMode: "current-branch",
      target: projectRoot,
      projectRoot,
      checkoutWriterProof: checkoutProof,
      verifyCurrentCheckout: async () => checkoutProof,
      trustedHost: { selection: { routeId: "claude-trusted-host" } },
      selection: { modelId: "opus[1m]", effortId: "medium", runtimeRevision: revision, catalogRevision: catalogRev },
    });
    const elevated = await adapter.setSessionEffort({
      childId: "resumed-opus-child",
      sessionId: resumed.sessionId,
      jobId: resumed.jobId,
      effortId: "high",
      authorize: () => true,
    });
    assert.equal(elevated.outcome, "confirmed");
    assert.equal(elevated.observedEffortId, "high");

    const first = await adapter.sendMessage({
      childId: "resumed-opus-child",
      sessionId: resumed.sessionId,
      jobId: resumed.jobId,
      text: "first resumed high turn",
      verifyCurrentCheckout: async () => checkoutProof,
    });
    assert.equal(first.turnComplete, true);
    assert.equal(first.usageUsd, undefined);

    const followUp = await adapter.sendMessage({
      childId: "resumed-opus-child",
      sessionId: resumed.sessionId,
      jobId: first.nextJobId,
      text: "second resumed high follow-up",
      verifyCurrentCheckout: async () => checkoutProof,
    });
    assert.equal(followUp.turnComplete, true);
    assert.equal(followUp.messages[0]?.text, "reply-2");
    assert.equal(prompts, 2);
  } finally {
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
  }
});

test("Claude preserves the >100 USD post-request stop guard and classifies it as a pre-write refusal", async () => {
  for (const [amount, shouldBlock] of [[100, false], [100.01, true]]) {
    const proof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
    const current = { mode: "default", model: "opus[1m]", effort: "high" };
    let prompts = 0;
    let turn2Writes = 0;
    const adapter = await createClaudeReadOnlyAdapter({
      featureDir: scriptsDir,
      shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
      runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
      verifyRuntime: async () => proof,
      resolveReadOnlyTarget: async () => "/workspace",
      probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
      createConfinedTransport: async () => {
        const pair = createInMemoryTransportPair();
        pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
        new ScriptedAgent(pair.agent, { handlers: {
          "session/new"(frame, scripted) {
            scripted.sendResult(frame.id, { sessionId: `cost-${amount}`, configOptions: options(current) });
          },
          "session/set_config_option"(frame, scripted) {
            current[frame.params.configId] = frame.params.value;
            scripted.sendResult(frame.id, { configOptions: options(current) });
          },
          "session/prompt"(frame, scripted) {
            prompts += 1;
            scripted.sendNotification("session/update", { sessionId: `cost-${amount}`,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok-${prompts}` } } });
            scripted.sendNotification("session/update", { sessionId: `cost-${amount}`,
              update: { sessionUpdate: "usage_update", used: 10, size: 100,
                cost: { currency: "USD", amount } } });
            scripted.sendResult(frame.id, { stopReason: "end_turn" });
          },
          "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        } });
        return { confined: true, transport: pair.client };
      },
    });
    try {
      await adapter.discoverModelOptions();
      const session = await adapter.createSession({ childId: `cost-child-${amount}`, parentTaskId: "cost-parent",
        targetMode: "read-only", target: "/workspace",
        selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
          catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
      const first = await adapter.sendMessage({ childId: `cost-child-${amount}`, sessionId: session.sessionId,
        jobId: session.jobId, text: "first" });
      assert.equal(first.turnComplete, true);
      assert.equal(first.usageUsd, amount);

      if (!shouldBlock) {
        const second = await adapter.sendMessage({ childId: `cost-child-${amount}`, sessionId: session.sessionId,
          jobId: first.nextJobId, text: "second at boundary" });
        assert.equal(second.turnComplete, true);
        assert.equal(prompts, 2);
      } else {
        await assert.rejects(
          adapter.sendMessage({
            childId: `cost-child-${amount}`,
            sessionId: session.sessionId,
            jobId: first.nextJobId,
            text: "blocked over threshold",
            onLocalWrite: () => { turn2Writes += 1; },
          }),
          (error) => error?.code === "CLAUDE_COST_THRESHOLD_EXCEEDED" &&
            error.failure?.refusal === "claude-cost-limit" &&
            isBeforePromptWriteRefusal(error) === true &&
            error.sessionClosed === true &&
            error.cleanupComplete === true,
        );
        assert.equal(prompts, 1);
        assert.equal(turn2Writes, 0);
      }
    } finally {
      assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    }
  }
});

test("Claude classifies pre-prompt runtime/checkout proof failures as pre-write and never brands post-write failures", async (t) => {
  const projectRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-prewrite-proofs-")));
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));
  const baseProof = { eligible: true, adapterVersion: "0.100.0", cliVersion: "2.1.278",
    runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision: revision };
  const checkoutProof = { checkoutPath: projectRoot, headCommit: "d".repeat(40) };
  const hostAccess = Object.freeze({ readHost: true, writeHost: true, runHostCommands: true, useHostNetwork: true });
  const hostOptions = (current) => [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: current.mode,
      options: [{ value: "default", name: "Default" }, { value: "bypassPermissions", name: "Bypass" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: current.model,
      options: [{ value: "opus[1m]", name: "Opus 5" }, { value: "sonnet", name: "Sonnet" }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: current.effort,
      options: [{ value: "high", name: "High" }] },
  ];

  const cases = [
    { name: "runtime-proof-throw", expectedCode: "CLAUDE_RUNTIME_PROOF_FAILED", expectedRefusal: "claude-runtime-proof-failed",
      setup: (ctx) => { ctx.verifyRuntime = async () => { throw new Error("probe boom"); }; } },
    { name: "runtime-unproven", expectedCode: "CLAUDE_RUNTIME_UNPROVEN", expectedRefusal: "claude-runtime-unproven",
      setup: (ctx) => { ctx.verifyRuntime = async () => ({ ...baseProof, eligible: false, reason: "runtime unavailable" }); } },
    { name: "runtime-changed", expectedCode: "CLAUDE_RUNTIME_CHANGED", expectedRefusal: "claude-runtime-changed",
      setup: (ctx) => { ctx.verifyRuntime = async () => ({ ...baseProof, runtimeRevision: "b".repeat(64) }); } },
    { name: "checkout-changed", expectedCode: "CURRENT_CHECKOUT_PROMPT_AUTHORIZATION_CHANGED", expectedRefusal: "current-checkout-changed",
      setup: (ctx) => { ctx.verifyCurrentCheckout = async () => ({ ...checkoutProof, headCommit: "e".repeat(40) }); } },
    { name: "checkout-proof-throw", expectedCode: "CURRENT_CHECKOUT_PROOF_FAILED", expectedRefusal: "current-checkout-proof-failed",
      setup: (ctx) => { ctx.verifyCurrentCheckout = async () => { throw new Error("git head probe failed"); }; } },
  ];

  for (const scenario of cases) {
    const ctx = {
      verifyRuntime: async () => baseProof,
      verifyCurrentCheckout: async () => checkoutProof,
    };
    const current = { mode: "default", model: "opus[1m]", effort: "high" };
    let prompts = 0;
    const adapter = await createClaudeReadOnlyAdapter({
      featureDir: scriptsDir,
      ownerHome: projectRoot,
      shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
      runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
      verifyRuntime: async () => ctx.verifyRuntime(),
      resolveReadOnlyTarget: async () => projectRoot,
      probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
      createConfinedTransport: async () => { throw new Error("unexpected confined launch"); },
      createTrustedHostTransport: async () => {
        const pair = createInMemoryTransportPair();
        pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
        new ScriptedAgent(pair.agent, { handlers: {
          "session/new"(frame, scripted) {
            scripted.sendResult(frame.id, { sessionId: `pre-${scenario.name}`, configOptions: hostOptions(current) });
          },
          "session/set_config_option"(frame, scripted) {
            current[frame.params.configId] = frame.params.value;
            scripted.sendResult(frame.id, { configOptions: hostOptions(current) });
          },
          "session/prompt"(frame, scripted) {
            prompts += 1;
            scripted.sendResult(frame.id, { stopReason: "end_turn" });
          },
          "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
        } });
        return { ok: true, transport: pair.client, hostAccess };
      },
    });
    try {
      await adapter.discoverModelOptions();
      const session = await adapter.createSession({
        childId: `pre-${scenario.name}`,
        parentTaskId: "pre-parent",
        targetMode: "current-branch",
        target: projectRoot,
        projectRoot,
        checkoutWriterProof: checkoutProof,
        verifyCurrentCheckout: async () => ctx.verifyCurrentCheckout(),
        trustedHost: { selection: { routeId: "claude-trusted-host" } },
        selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
          catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") },
      });
      scenario.setup(ctx);
      await assert.rejects(
        adapter.sendMessage({
          childId: `pre-${scenario.name}`,
          sessionId: session.sessionId,
          jobId: session.jobId,
          text: "must fail before write",
          verifyCurrentCheckout: async () => ctx.verifyCurrentCheckout(),
          verifyRuntimeUpdate: async () => false,
        }),
        (error) => error?.code === scenario.expectedCode &&
          error.failure?.refusal === scenario.expectedRefusal &&
          isBeforePromptWriteRefusal(error) === true &&
          error.sessionClosed === true &&
          error.cleanupComplete === true,
        scenario.name,
      );
      assert.equal(prompts, 0, scenario.name);
    } finally {
      assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    }
  }

  // Post-write failure: model changes during session/prompt after write must NOT carry pre-write brand.
  const current = { mode: "default", model: "opus[1m]", effort: "high" };
  let postPrompts = 0;
  const postAdapter = await createClaudeReadOnlyAdapter({
    featureDir: scriptsDir,
    shutdownRuntime: async () => ({ confirmedEmpty: true, pendingStartupCount: 0, activeLeaseCount: 0 }),
    runtimeRole: { roleId: "claude-readonly-contributor", admittedBy: "fixture", evidence: "fixture" },
    verifyRuntime: async () => baseProof,
    resolveReadOnlyTarget: async () => projectRoot,
    probeModelOptions: async () => ({ modelOptions: offered, runtimeRevision: revision,
      modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString() } }),
    createConfinedTransport: async () => {
      const pair = createInMemoryTransportPair();
      pair.client.reap = async () => ({ status: "CONFIRMED_EMPTY" });
      new ScriptedAgent(pair.agent, { handlers: {
        "session/new"(frame, scripted) {
          scripted.sendResult(frame.id, { sessionId: "post-write-drift", configOptions: hostOptions(current) });
        },
        "session/set_config_option"(frame, scripted) {
          current[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: hostOptions(current) });
        },
        "session/prompt"(frame, scripted) {
          postPrompts += 1;
          current.model = "sonnet";
          scripted.sendNotification("session/update", { sessionId: "post-write-drift",
            update: { sessionUpdate: "config_option_update", configOptions: hostOptions(current) } });
          scripted.sendResult(frame.id, { stopReason: "end_turn" });
        },
        "session/close"(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { confined: true, transport: pair.client };
    },
  });
  try {
    await postAdapter.discoverModelOptions();
    const session = await postAdapter.createSession({ childId: "post-write-child", parentTaskId: "post-parent",
      targetMode: "read-only", target: projectRoot,
      selection: { modelId: "opus[1m]", effortId: "high", runtimeRevision: revision,
        catalogRevision: createHash("sha256").update(JSON.stringify(offered)).digest("hex") } });
    await assert.rejects(
      postAdapter.sendMessage({ childId: "post-write-child", sessionId: session.sessionId,
        jobId: session.jobId, text: "drifts after prompt write" }),
      (error) => error?.code === "CLAUDE_MODEL_SELECTION_CHANGED" &&
        isBeforePromptWriteRefusal(error) === false &&
        error.sessionClosed === true &&
        error.cleanupComplete === true,
    );
    assert.equal(postPrompts, 1);
  } finally {
    assert.equal((await postAdapter.shutdown()).confirmedEmpty, true);
  }
});

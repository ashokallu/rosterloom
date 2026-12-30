import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { createAcpChildTaskHost } from "./host-child-task-service.mjs";
import { retryPendingOpenCodeInventory } from "./host-opencode-extended-adapter.mjs";
import { assertBindingPersists } from "./child-task-binding.fixture.mjs";
import { createInMemoryTransportPair } from '../../scripts/acp/in-memory-transport.mjs';
import { ScriptedAgent } from '../../scripts/acp/lab/scripted-agent.mjs';
import { resolveSystemExecutable, TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';

const featureRoot = path.resolve("linux-features/acp-task-ui");
// The extended host must report the feature's single owning tested CLI version.
const OPENCODE_TESTED_CLI = TESTED_ACP_VERSIONS.opencode.cli;
const oauthBinary = await resolveSystemExecutable('opencode');
delete process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
delete process.env.XDG_STATE_HOME;

test("OpenCode inventory joins a pending proof before reporting availability", async () => {
  let attempts = 0;
  const result = await retryPendingOpenCodeInventory(async () => {
    attempts += 1;
    return attempts === 1
      ? { eligible: false, reason: "OpenCode route readiness check is pending" }
      : { eligible: true, modelOptions: [{ id: "verified-model" }] };
  });
  assert.equal(attempts, 2);
  assert.equal(result.eligible, true);
  assert.equal(result.modelOptions[0].id, "verified-model");
});

test("OpenCode pending retries stay bounded and preserve a settled refusal", async () => {
  for (const outcome of ["pending", "revoked"]) {
    let attempts = 0;
    const result = await retryPendingOpenCodeInventory(async () => {
      attempts += 1;
      if (outcome === "revoked" && attempts > 1)
        return { eligible: false, reason: "read admission revoked" };
      return { eligible: false, reason: "OpenCode route readiness check is pending" };
    });
    assert.equal(result.eligible, false);
    assert.equal(attempts, outcome === "pending" ? 3 : 2);
    if (outcome === "revoked") assert.match(result.reason, /revoked/);
  }
});

test("OpenCode dispatch does not retry a pending sibling inventory check", async () => {
  let attempts = 0;
  const result = await retryPendingOpenCodeInventory(async () => {
    attempts += 1;
    return { eligible: false, reason: "OpenCode route readiness check is pending" };
  }, { dispatch: true });
  assert.equal(attempts, 1);
  assert.equal(result.eligible, false);
});

function stageModules(stage) {
  const files = new Set();
  for (const runtimeFile of ["host-opencode-runtime.mjs",
    "host-opencode-oauth-runtime.mjs"]) {
    const source = readFileSync(path.join(featureRoot, runtimeFile), "utf8");
    const body = source.match(/const SOURCE_FILES = Object\.freeze\(\[([\s\S]*?)\]\);/)?.[1];
    assert.ok(body);
    for (const [, relative] of body.matchAll(/["']([^"']+)["']/g)) files.add(relative);
  }
  files.add("host-opencode-extended-adapter.mjs");
  for (const relative of files) {
    const original = relative.startsWith("acp/")
      ? path.resolve("scripts", relative) : path.join(featureRoot, relative);
    const destination = path.join(stage, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    copyFileSync(original, destination);
  }
  cpSync(path.resolve("scripts/acp/schema"), path.join(stage, "acp/schema"),
    { recursive: true, force: true });
  // The imports of these modules are wider than the runtime identity list.
  for (const file of ["host-project-folder.mjs", "host-project-folder-launch.mjs"])
    copyFileSync(path.join(featureRoot, file), path.join(stage, file));
  for (const line of readFileSync(path.join(featureRoot, "acp-core-files.txt"), "utf8").split("\n")) {
    const entry = line.trim();
    if (!entry || entry.startsWith("#")) continue;
    mkdirSync(path.dirname(path.join(stage, "acp", entry)), { recursive: true });
    copyFileSync(path.resolve("scripts/acp", entry), path.join(stage, "acp", entry));
  }
}

function addCredential(dbPath, providerId) {
  const value = { type: "oauth", access: `synthetic-${providerId}-access`,
    refresh: `synthetic-${providerId}-refresh-not-projected`,
    expires: Date.now() + 60 * 60_000,
    ...(providerId === "opencode" ? { methodID: "device", metadata: {
      server: "https://opencode.ai/console", accountID: "fixture", orgID: "fixture" } } : {}),
    ...(providerId === "openai" ?
      { metadata: { accountID: "account-fixture" } } : {}) };
  const encoded = Buffer.from(JSON.stringify(value)).toString("hex").toUpperCase();
  execFileSync("/usr/bin/sqlite3", [dbPath,
    `insert into credential(integration_id,active,value) values('${providerId}',1,cast(X'${encoded}' as text));`],
  { stdio: "ignore" });
}

test('OpenCode Console OAuth registers alongside a direct-key provider', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-console-registration-'));
  const stage = path.join(root, 'stage');
  mkdirSync(stage);
  let adapter;
  try {
    stageModules(stage);
    const oauth = await import(pathToFileURL(path.join(stage, 'host-opencode-oauth-runtime.mjs')).href);
    const extended = await import(pathToFileURL(path.join(stage, 'host-opencode-extended-adapter.mjs')).href);
    const modelId = 'opencode/beam-free', revision = 'a'.repeat(64);
    const consoleRuntime = oauth.createOpenCodeCurrentOauthRuntime({ featureDir: stage,
      providerId: 'opencode', modelId, dbPath: path.join(root, 'unused.db'), home: root,
      loadCliListing: async () => ({ models: [] }) });
    const goId = 'opencode-go/beam-free';
    const goRuntime = { prerequisite: { modelId: goId, connectAuthority: 'opencode.ai:443' },
      verifyRuntime: async () => ({}), probeModelOptions: async () => ({}),
      resolveReadOnlyTarget: async () => '/workspace', createConfinedInstance: async () => ({}),
      drainRetainedInstances: async () => ({ confirmedEmpty: true }) };
    const consoleRoute = { providerId: 'opencode', modelId, runtime: consoleRuntime,
      authority: 'opencode.ai:443', runtimeRevision: revision };
    const goRoute = { modelId: goId, runtime: goRuntime, authority: 'opencode.ai:443', runtimeRevision: revision };
    assert.equal(consoleRuntime.prerequisite.authority, 'opencode.ai:443');
    await assert.rejects(extended.createOpenCodeExtendedMultiReadOnlyAdapter({ featureDir: stage,
      oauthRoutes: [{ ...consoleRoute, authority: 'api.deepseek.com:443' }] }), /configured provider routes/);
    adapter = await extended.createOpenCodeExtendedMultiReadOnlyAdapter({ featureDir: stage,
      existingRoutes: [goRoute], oauthRoutes: [consoleRoute] });
    assert.equal(adapter.kind, 'opencode');
  } finally {
    if (adapter) await adapter.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

// Rewrites one synthetic credential's expiry in place, the way a token going
// stale (or being refreshed by the OpenCode CLI) changes the live store.
function setCredentialExpiry(dbPath, providerId, expires) {
  const hex = execFileSync("/usr/bin/sqlite3", [dbPath,
    `select hex(value) from credential where integration_id='${providerId}';`]).toString().trim();
  const value = { ...JSON.parse(Buffer.from(hex, "hex").toString("utf8")), expires };
  const encoded = Buffer.from(JSON.stringify(value)).toString("hex").toUpperCase();
  execFileSync("/usr/bin/sqlite3", [dbPath,
    `update credential set value = cast(X'${encoded}' as text) where integration_id='${providerId}';`],
  { stdio: "ignore" });
}

test('OpenCode composite maps only the admitted clone and approves native edits/shell on same-session follow-up', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'opencode-host-clone-test-'));
  const stage = path.join(root, 'stage'); mkdirSync(stage); stageModules(stage);
  const revision = 'a'.repeat(64), modelId = 'xai/grok-4.7';
  const worktree = { path: path.join(root, 'owned-clone'), childId: 'opencode-writer', lifecycleState: 'active' };
  mkdirSync(worktree.path);
  const selected = [], permits = [], pending = new Map(); let sequence = 0;
  let siblingVisible = true, installedRevision = revision;
  let proofCalls = 0, proofPendingOnce = false;
  const runtime = { providerId: 'xai', modelId, prerequisite: { authority: 'api.x.ai:443' },
    verifyRuntime: async () => {
      proofCalls += 1;
      if (proofPendingOnce) {
        proofPendingOnce = false;
        return { eligible: false, reason: 'OpenCode route readiness check is pending' };
      }
      return { eligible: true, providerId: 'xai', modelId,
        adapterVersion: 'current-oauth-v1', cliVersion: '2.2.5', runtimeIdentityVerified: true,
        confinementVerified: true, providerEgressVerified: true, runtimeRevision: installedRevision };
    },
    probeModelOptions: async () => ({ runtimeRevision: installedRevision,
      modelOptions: [modelId, ...(siblingVisible ? ['xai/catalog-sibling'] : [])].map(id =>
        ({ id, label: id, effortOptions: [{ id: 'high', label: 'High' }] })),
      modelDiscovery: { source: 'acp-session-config+current-cli-list', observedAt: new Date().toISOString() } }),
    allowSubscriptionWriter: async request => request.childId === worktree.childId && request.worktree === worktree,
    drainRetainedInstances: async () => ({ confirmedEmpty: true }),
    shutdown: async () => ({ confirmedEmpty: true }),
    createConfinedInstance: async request => {
      selected.push(request.target);
      const pair = createInMemoryTransportPair();
      const values = { mode: 'readonly-contributor', model: modelId, effort: 'high' };
      const options = () => Object.entries(values).map(([id, currentValue]) => ({ id, name: id,
        type: 'select', currentValue, options: (id === 'mode' ? ['readonly-contributor', 'isolated-worktree-contributor'] : [currentValue])
          .map(value => ({ value, name: value })) }));
      const transport = { send: frame => pair.agent.send(frame), close: reason => pair.agent.close(reason),
        onMessage: handler => pair.agent.onMessage(frame => {
          handler(frame);
          if (!frame.method && pending.has(frame.id)) { pending.get(frame.id)(frame); pending.delete(frame.id); }
        }) };
      const agent = new ScriptedAgent(transport, { handlers: {
        'session/new'(frame, scripted) { assert.equal(frame.params.cwd, '/workspace');
          scripted.sendResult(frame.id, { sessionId: 'writer-session', configOptions: options() }); },
        'session/set_config_option'(frame, scripted) { values[frame.params.configId] = frame.params.value;
          scripted.sendResult(frame.id, { configOptions: options() }); },
        'session/prompt'(frame, scripted) {
          (async () => {
            const first = ++sequence === 1;
            for (const [kind, rawInput] of [['edit', first ? { path: '/workspace/value.txt', content: 'first\n' } :
              { path: '/workspace/value.txt', oldString: 'first', newString: 'revised' }],
              ['execute', { command: 'node --test', cwd: '/workspace', background: false }]]) {
              const id = `${sequence}-${kind}`, toolCall = { sessionUpdate: 'tool_call', toolCallId: id,
                kind, title: `native ${kind}`, status: 'in_progress', rawInput, locations: [] };
              scripted.sendNotification('session/update', { sessionId: frame.params.sessionId, update: toolCall });
              const response = new Promise(resolve => pending.set(id, resolve));
              scripted.sendRaw({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
                sessionId: frame.params.sessionId,
                toolCall: kind === 'edit' ? { ...toolCall, rawInput: { ...rawInput, files: [{ file: rawInput.path }] } } : toolCall,
                options: [{ optionId: 'native-once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'native-reject', name: 'Reject', kind: 'reject_once' }] } });
              assert.deepEqual((await response).result.outcome, { outcome: 'selected', optionId: 'native-once' });
              scripted.sendNotification('session/update', { sessionId: frame.params.sessionId,
                update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed',
                  ...(kind === 'execute' ? { rawOutput: { metadata: { status: 'completed', exit: 0 } } } : {}) } });
            }
            scripted.sendResult(frame.id, { stopReason: 'end_turn' });
          })().catch(error => { agent.errors.push(error); agent.close('synthetic native contract failed'); });
        },
        'session/close'(frame, scripted) { scripted.sendResult(frame.id, {}); },
      } });
      return { version: '2.2.5', transport: pair.client,
        shellBroker: { allow: permit => { assert.equal(permit.check(), true); permits.push(permit); }, revoke() {}, revokeCall() {} },
        attestContainment: async () => ({ workspace: 'exact-working-tree-writable',
          repositoryMounted: true, directNetwork: 'unavailable', providerEgress: { connectAuthority: 'api.x.ai:443' },
          developmentShell: 'approved-broker-workspace-no-credentials-no-network',
          gitMetadata: 'hidden-run-owned-readonly-placeholder', parentCheckoutMounted: false, siblingWorktreesMounted: false }),
        cleanup: async () => { agent.assertHealthy(); return { status: 'CONFIRMED_EMPTY', remainingMembers: 0,
          runRootRemoved: true, credentialRemoved: true, providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 } }; } };
    } };
  const admission = { schemaVersion: 1, roleId: 'opencode-current-oauth-readonly-contributor',
    admitted: true, providerId: 'xai', runtimeRevision: revision, modelIds: [modelId], effortIds: ['high'],
    connectAuthority: 'api.x.ai:443', modelTurnConfirmed: true, resumedTurnConfirmed: true,
    activeCancelConfirmed: true, emptyWorkspaceConfirmed: true, networkEgressConfirmed: true,
    admittedBy: 'synthetic source test', evidence: 'no provider calls' };
  let adapter;
  try {
    const { createOpenCodeExtendedMultiReadOnlyAdapter } = await import(pathToFileURL(path.join(stage, 'host-opencode-extended-adapter.mjs')).href);
    adapter = await createOpenCodeExtendedMultiReadOnlyAdapter({ featureDir: stage, oauthRoutes: [{ providerId: 'xai', modelId, runtime, authority: 'api.x.ai:443', runtimeRevision: revision }] });
    await adapter.discoverModelOptions();
    let before = proofCalls;
    proofPendingOnce = true;
    assert.equal((await adapter.readinessCheck({ modelId })).eligible, false);
    assert.equal(proofCalls - before, 1, 'selected dispatch does not retry a pending proof');
    before = proofCalls;
    proofPendingOnce = true;
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true);
    assert.equal(proofCalls - before, 2, 'inventory waits for the fresh proof');
    assert.equal(ready.expectedCliVersionsByModel['xai/catalog-sibling'], OPENCODE_TESTED_CLI);
    assert.equal(ready.cliVersionsByModel['xai/catalog-sibling'], '2.2.5');
    installedRevision = 'b'.repeat(64);
    assert.equal((await adapter.readinessCheck({ modelId })).eligible, false);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const upgraded = await adapter.readinessCheck();
    assert.equal(upgraded.eligible, true);
    assert.notEqual(upgraded.runtimeRevision, ready.runtimeRevision);
    const request = { childId: worktree.childId, targetMode: 'isolated-worktree', target: worktree.path,
      worktree, selection: { modelId, effortId: 'high', runtimeRevision: upgraded.runtimeRevision, catalogRevision: upgraded.catalogRevision } };
    await assert.rejects(adapter.createSession({ ...request,
      selection: { ...request.selection, runtimeRevision: ready.runtimeRevision } }), /catalog changed/);
    await assert.rejects(adapter.createSession({ ...request, target: path.join(root, 'sibling') }), /target/);
    assert.deepEqual(selected, []);
    siblingVisible = false;
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    assert.notEqual((await adapter.readinessCheck()).catalogRevision, ready.catalogRevision);
    await assert.rejects(adapter.createSession({ ...request,
      selection: { ...request.selection, catalogRevision: 'd'.repeat(64) } }), /catalog changed/);
    assert.deepEqual(selected, [], 'unknown catalogs must not start the instance factory');
    const opened = await adapter.createSession(request); assert.deepEqual(selected, ['/workspace']);
    let jobId = opened.jobId;
    for (const action of ['write', 'edit']) {
      const result = await adapter.sendMessage({ childId: request.childId, sessionId: opened.sessionId, jobId, text: 'synthetic native contract' });
      assert.equal(result.turnComplete, true, JSON.stringify(result.terminalSummary)); assert.equal(result.sessionClosed, false);
      assert.equal(result.toolEvidence.find(t => t.operation === 'edit').nativeAction, action);
      assert.equal(result.toolEvidence.find(t => t.operation === 'execute').exitCode, 0);
      assert.ok(result.toolEvidence.every(t => t.jobId === jobId && t.sessionId === opened.sessionId));
      jobId = result.nextJobId;
    }
    assert.equal(permits.length, 2); assert.notEqual(permits[0].jobId, permits[1].jobId);
    // The composite's own revision covers every route; a session is judged by its route alone.
    const runtimeNow = await adapter.sessionRuntime(request.childId);
    assert.deepEqual(runtimeNow, { launched: installedRevision, installed: installedRevision });
    assert.notEqual(runtimeNow.launched, request.selection.runtimeRevision);
    assert.equal(await adapter.sessionRuntime('another-child'), null);
    installedRevision = 'c'.repeat(64);
    assert.deepEqual(await adapter.sessionRuntime(request.childId), { ...runtimeNow, installed: installedRevision });
    installedRevision = runtimeNow.launched;
    const cancelled = await adapter.cancel({ childId: request.childId, sessionId: opened.sessionId, jobId });
    assert.equal(cancelled.reconciled, true);
    assert.equal((await adapter.shutdown()).confirmedEmpty, true); adapter = null;
  } finally { if (adapter) await adapter.shutdown(); rmSync(root, { recursive: true, force: true }); }
});

test("one OpenCode extended host catalog dispatches old and OAuth models exactly without fallback", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "opencode-extended-test-"));
  const stage = path.join(root, "stage");
  const dbPath = path.join(root, ".local/share/opencode/opencode.db");
  mkdirSync(stage);
  mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  let adapter;
  let singleAdapter;
  let primaryFailure = null;
  try {
    stageModules(stage);
    execFileSync("/usr/bin/sqlite3", [dbPath,
      "create table credential(integration_id text, active integer, value text);"],
    { stdio: "ignore" });
    addCredential(dbPath, "xai");
    addCredential(dbPath, "openai");
    addCredential(dbPath, "opencode");
    const syntheticKey = Buffer.from(JSON.stringify({ type: 'key', key: 'synthetic-no-provider-key' })).toString('hex').toUpperCase();
    execFileSync('/usr/bin/sqlite3', [dbPath,
      `insert into credential(integration_id,active,value) values('deepseek',1,cast(X'${syntheticKey}' as text));`]);
    const oldModule = await import(pathToFileURL(path.join(stage,
      "host-opencode-runtime.mjs")).href);
    const oauthModule = await import(pathToFileURL(path.join(stage,
      "host-opencode-oauth-runtime.mjs")).href);
    const extendedModule = await import(pathToFileURL(path.join(stage,
      "host-opencode-extended-adapter.mjs")).href);
    const existingRoutes = [];
    let systemCliVersion = null;
    for (const [modelId, connectAuthority] of [
      ["deepseek/synthetic-fixture", "api.deepseek.com:443"]]) {
      const runtime = oldModule.createOpenCode2012RouteRuntime({ featureDir: stage,
        modelId, home: root });
      const proof = await runtime.verifyRuntime({ fresh: true });
      assert.equal(proof.eligible, true, proof.reason);
      systemCliVersion ??= proof.cliVersion;
      assert.equal(proof.cliVersion, systemCliVersion);
      existingRoutes.push({ modelId, runtime, authority: connectAuthority, runtimeRevision: proof.runtimeRevision });
    }
    const oauthRoutes = [];
    for (const [providerId, modelId, connectAuthority] of [
      ["xai", "xai/grok-4.7", "api.x.ai:443"],
      ["opencode", "opencode/big-pickle", "opencode.ai:443"]]) {
      const runtime = oauthModule.createOpenCodeCurrentOauthRuntime({ featureDir: stage,
        providerId, modelId, binaryPath: oauthBinary, dbPath, home: root,
        loadCliListing: async () => ({ observedAt: new Date().toISOString(),
          models: [{ id: modelId }] }) });
      const proof = await runtime.verifyRuntime({ fresh: true });
      assert.equal(proof.eligible, true, proof.reason);
      oauthRoutes.push({ providerId, modelId, runtime, authority: connectAuthority, runtimeRevision: proof.runtimeRevision });
    }
    await assert.rejects(() => extendedModule.createOpenCodeExtendedMultiReadOnlyAdapter({
      featureDir: stage, existingRoutes, oauthRoutes: [oauthRoutes[0],
        { ...oauthRoutes[0], modelId: oauthRoutes[0].modelId }] }), /routes are not unique/);
    adapter = await extendedModule.createOpenCodeExtendedMultiReadOnlyAdapter({
      featureDir: stage, existingRoutes, oauthRoutes });
    assert.equal(adapter.kind, "opencode");
    const discovery = await adapter.discoverModelOptions();
    assert.equal(discovery.refreshed, true, JSON.stringify(discovery));
    const ready = await adapter.readinessCheck();
    assert.equal(ready.eligible, true, ready.reason);
    assert.deepEqual(ready.modelOptions.map((entry) => entry.id).sort(),
      [...existingRoutes.map((route) => route.modelId),
        ...oauthRoutes.map((route) => route.modelId)].sort(), JSON.stringify(ready.routeGaps));
    assert.equal(ready.expectedVersion, "1.0.0");
    assert.equal(ready.installedVersion, "1.0.0");
    assert.equal(ready.expectedCliVersion, OPENCODE_TESTED_CLI);
    assert.equal(ready.installedCliVersion, systemCliVersion);
    assert.equal(ready.cliDriftWarning, systemCliVersion !== OPENCODE_TESTED_CLI);
    assert.deepEqual(ready.expectedCliVersionsByModel,
      Object.fromEntries([
        ...existingRoutes.map((route) => [route.modelId, OPENCODE_TESTED_CLI]),
        ...oauthRoutes.map((route) => [route.modelId, OPENCODE_TESTED_CLI]),
      ]));
    assert.deepEqual(ready.cliVersionsByModel, Object.fromEntries([
      ...existingRoutes.map(route => [route.modelId, systemCliVersion]),
      ...oauthRoutes.map(route => [route.modelId, systemCliVersion]),
    ]));
    assert.deepEqual(ready.routeGaps, []);
    // Regression: one provider's OAuth token going stale must drop only that
    // route, named in routeGaps, and never flip the whole OpenCode kind to
    // "runtime identity unverified" as the 2026-09-17 installed panel did.
    setCredentialExpiry(dbPath, "xai", Date.now() - 1_000);
    // A refresh re-proves every route fresh, as the panel's Refresh models
    // and the proof TTL do in the app; the stale xai token must fail alone.
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const degraded = await adapter.readinessCheck();
    assert.equal(degraded.eligible, true, degraded.reason);
    assert.equal(degraded.runtimeIdentityVerified, true);
    assert.equal(degraded.confinementVerified, true);
    assert.deepEqual(degraded.modelOptions.map((entry) => entry.id).sort(),
      [...existingRoutes.map((route) => route.modelId),
        ...oauthRoutes.filter((route) => route.providerId !== 'xai').map((route) => route.modelId)].sort());
    assert.equal(degraded.routeGaps.length, 1);
    assert.equal(degraded.routeGaps[0].modelId, "xai/grok-4.7");
    assert.match(degraded.routeGaps[0].reason, /absent or expires/);
    setCredentialExpiry(dbPath, "xai", Date.now() + 60 * 60_000);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
    const restored = await adapter.readinessCheck();
    assert.equal(restored.eligible, true, restored.reason);
    assert.deepEqual(restored.routeGaps, []);
    assert.equal(restored.modelOptions.length, ready.modelOptions.length);
    const service = createAcpChildTaskHost({ rootDir: path.join(root, "unused-host-state"),
      storeFactory: () => Object.fromEntries([
        "create", "appendMessage", "setBinding", "setStatus", "setProgress",
        "read", "list"].map((name) => [name, async () => ({})])) });
    service.registerAgentAdapter(adapter);
    const inventory = await service.eligibleAgents();
    assert.equal(inventory.ok, true, JSON.stringify(inventory));
    const hosted = inventory.json.agents.find((agent) => agent.kind === "opencode");
    assert.equal(hosted.eligible, true,
      "host baseAdmitted must accept adapter and observed CLI metadata");
    assert.equal(hosted.components.adapter.expectedVersion, "1.0.0");
    assert.equal(hosted.components.adapter.installedVersion, "1.0.0");
    assert.equal(hosted.components.cli.expectedVersion, OPENCODE_TESTED_CLI);
    assert.match(hosted.components.cli.installedVersion, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(hosted.modelOptions.map((entry) => entry.id).sort(),
      [...existingRoutes.map((route) => route.modelId),
        ...oauthRoutes.map((route) => route.modelId)].sort());
    const updatedCliHost = createAcpChildTaskHost({ rootDir: path.join(root,
      "unused-updated-cli-state"), storeFactory: () => Object.fromEntries([
        "create", "appendMessage", "setBinding", "setStatus", "setProgress",
        "read", "list"].map((name) => [name, async () => ({})])) });
    updatedCliHost.registerAgentAdapter({ ...adapter,
      readinessCheck: async () => ({ ...ready,
        installedCliVersion: "0.0.0-fixture", cliDriftWarning: true }) });
    const updatedInventory = await updatedCliHost.eligibleAgents();
    const updated = updatedInventory.json.agents.find((agent) =>
      agent.kind === "opencode");
    assert.equal(updated.eligible, true,
      "host CLI drift must remain informational after current adapter proof");
    assert.equal(updated.components.cli.expectedVersion, OPENCODE_TESTED_CLI);
    assert.equal(updated.components.cli.installedVersion, "0.0.0-fixture");
    const invalid = { childId: "invalid-child", parentTaskId: "parent-fixture",
      targetMode: "read-only", target: "/workspace", selection: {
        modelId: "openai/gpt-unknown", effortId: "low",
        runtimeRevision: ready.runtimeRevision,
        catalogRevision: ready.catalogRevision } };
    await assert.rejects(() => adapter.createSession(invalid),
      /selected model\/effort or combined catalog changed/);
    const { isBeforeTransportRefusal } = await import(pathToFileURL(path.join(stage, "host-catalog-lease.mjs")).href);
    await assert.rejects(() => adapter.resumeSession({ ...invalid, sessionId: "saved-session" }), error =>
      /selected model\/effort or combined catalog changed/.test(error.message) && isBeforeTransportRefusal(error));
    for (const model of ready.modelOptions) {
      const childId = `provider-free-${model.id.replaceAll("/", "-")}`;
      const opened = await adapter.createSession({ childId,
        parentTaskId: "parent-fixture", targetMode: "read-only",
        target: "/workspace", selection: { modelId: model.id,
          effortId: model.effortOptions[0].id,
          runtimeRevision: ready.runtimeRevision,
          catalogRevision: ready.catalogRevision } });
      // OAuth verifies the model echo even when no effort control exists.
      assert.equal(opened.model, model.id);
      if (oauthRoutes.some(route => route.modelId === model.id) && opened.observedEffortId === undefined) {
        assert.equal(model.effortOptions[0].id, "default");
        assert.equal(opened.observedConfigSource, undefined);
        assert.equal(opened.observedModelId, undefined);
      } else {
        assert.equal(opened.observedModelId, model.id);
        assert.equal(opened.observedEffortId, model.effortOptions[0].id);
      }
      // The host persists exactly this shape as the child binding before any
      // prompt is dispatched; a shape the store rejects settles the start into
      // reconciliation with no agent reached.
      await assertBindingPersists("opencode", opened);
      const cancelled = await adapter.cancel({ childId,
        sessionId: opened.sessionId, jobId: opened.jobId });
      assert.equal(cancelled.reconciled, true);
    }
    const soleExisting = existingRoutes.find((route) =>
      route.modelId === "deepseek/synthetic-fixture");
    singleAdapter = await extendedModule.createOpenCodeExtendedMultiReadOnlyAdapter({
      featureDir: stage, existingRoutes: [soleExisting], oauthRoutes });
    assert.equal((await singleAdapter.discoverModelOptions()).refreshed, true);
    const singleReady = await singleAdapter.readinessCheck();
    assert.equal(singleReady.eligible, true, singleReady.reason);
    assert.deepEqual(singleReady.modelOptions.map((model) => model.id).sort(),
      [soleExisting.modelId, ...oauthRoutes.map((route) => route.modelId)].sort(),
      "one surviving legacy route must not enter the OAuth effort filter: " + JSON.stringify(singleReady.routeGaps));
    const singleHost = createAcpChildTaskHost({ rootDir: path.join(root,
      "unused-single-old-state"), storeFactory: () => Object.fromEntries([
        "create", "appendMessage", "setBinding", "setStatus", "setProgress",
        "read", "list"].map((name) => [name, async () => ({})])) });
    singleHost.registerAgentAdapter(singleAdapter);
    const singleInventory = await singleHost.eligibleAgents();
    const singleHosted = singleInventory.json.agents.find((agent) =>
      agent.kind === "opencode");
    assert.equal(singleHosted.eligible, true);
    assert.deepEqual(singleHosted.modelOptions.map((model) => model.id).sort(),
      [soleExisting.modelId, ...oauthRoutes.map((route) => route.modelId)].sort());
    assert.equal((await singleAdapter.shutdown()).confirmedEmpty, true);
    singleAdapter = null;
    appendFileSync(path.join(stage, "host-opencode-extended-adapter.mjs"),
      "\n// fixture source drift\n");
    const drifted = await adapter.readinessCheck();
    assert.equal(drifted.eligible, false);
    assert.equal(drifted.status, "source-changed");
    assert.equal((await adapter.shutdown()).confirmedEmpty, true);
    adapter = null;
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    const outcomes = [];
    if (singleAdapter) outcomes.push(await singleAdapter.shutdown());
    if (adapter) outcomes.push(await adapter.shutdown());
    const incomplete = outcomes.filter(cleanup => cleanup.confirmedEmpty !== true);
    if (incomplete.length) {
      console.error(`OpenCode test cleanup unconfirmed; fixture retained at ${root}`);
      if (!primaryFailure) assert.fail(JSON.stringify(incomplete));
    } else rmSync(root, { recursive: true });
  }
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { verifySystemTrustedHostSelection } from './host-runtime.mjs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { claudeLaunchUpdateAnchor, claudeUpdateIdentity } from './host-claude-runtime.mjs';
import { createObservedCodexTrustedHostRuntimeDescriptor } from './host-codex-runtime.mjs';
import { systemCodexIdentityDigest } from './host-codex-system.mjs';
import { authorizeTrustedHost, createTrustedHostRoutes, createTrustedHostSelection,
  isTrustedHostRuntimeUpdate, isTrustedHostSuccessor, succeedTrustedHostSelection } from './host-trusted-host-access.mjs';
import { createHostLaunchPlan, createHostRetainedRuntime, mintTrustedHostRuntimeDescriptor,
  packageUpdateEvidence } from './host-trusted-host-launch.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function installation(t) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'package-update-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapterPackage = path.join(home, 'adapter');
  const adapter = path.join(adapterPackage, 'index.js');
  const cli = path.join(home, 'cli');
  const versions = path.join(home, '.local/share/claude/versions');
  const auth = path.join(home, '.codex/auth.json');
  for (const dir of [adapterPackage, versions, path.dirname(auth)]) await mkdir(dir, { recursive: true });
  for (const file of [cli, adapter, auth]) await writeFile(file, '{}', { mode: 0o600 });
  await writeFile(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-1', access_token: 'tok-1' } }), { mode: 0o600 });
  const system = {
    root: home, adapterPackage, adapter, cli, command: cli, node: process.execPath,
    bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', nodeVersion: process.versions.node,
    nodeSha256: hash('node'), bwrapSha256: hash('bwrap'), socatSha256: hash('socat'),
    adapterVersion: '1.0.0', adapterSha256: hash('adapter'), adapterTreeSha256: hash('tree'),
    cliVersion: '2.0.0', cliSha256: hash('cli'), commandSha256: hash('cli'),
  };
  async function codex(changes = {}, sourceDigest = hash('source')) {
    const observed = { ...system, ...changes };
    const systemIdentityDigest = systemCodexIdentityDigest(observed);
    const proof = { ...observed, prerequisitesVerified: true, sourceDigest, systemIdentityDigest,
      runtimeRevision: hash([systemIdentityDigest, sourceDigest]) };
    return createObservedCodexTrustedHostRuntimeDescriptor({ proof, system: observed, home, systemEnv: {} });
  }
  async function claude(cliVersion, { account = 'owner', config = 'original', extraEnv = {}, changes = {} } = {}) {
    const file = path.join(versions, cliVersion);
    await writeFile(file, cliVersion);
    const observed = { ...system, cli: file, cliVersion, cliSha256: hash(cliVersion), ...changes };
    const updateIdentity = await claudeUpdateIdentity(observed, { home, account, config });
    const runtimeRevision = hash([observed, account, config]);
    const minted = mintTrustedHostRuntimeDescriptor({
      agentKind: 'claude-code', command: system.node, args: [adapter], cwd: home, cwdMode: 'workspace',
      env: { PATH: '/usr/bin', HOME: home, CLAUDE_CODE_EXECUTABLE: observed.cli, ...extraEnv },
      executableSha256: observed.nodeSha256, runtimeRevision, dependencyClosureDigest: hash(observed),
      updateIdentity, updateSystem: observed, updateAnchor: claudeLaunchUpdateAnchor(updateIdentity),
    });
    assert.equal(minted.ok, true);
    return minted.descriptor;
  }
  return { codex, claude, auth, cli };
}

// Exercise the predicates used by codexRefreshAgentModels and the subsequent
// dispatch independently. A refresh does not mutate or replace the grant.
function check(before, after, compatible, toRevision = after.runtimeRevision) {
  const routes = createTrustedHostRoutes();
  const kind = before.agentKind;
  const register = runtimeDescriptor => routes.register(kind, {
    routeId: kind, accessModes: ['trusted-full-host'], launchReady: true, replace: true,
    runtimeDigest: runtimeDescriptor.runtimeDigest, runtimeDescriptor,
  });
  const agentConfig = { kind, modelId: 'selected', effortId: 'high' };
  const grant = { active: true, taskId: 'parent', turnId: 'turn', ownerEpoch: 1, agentConfigs: [agentConfig] };
  const { selection } = createTrustedHostSelection({ currentGrant: () => grant, route: register(before),
    agentConfig, osUid: process.getuid(), bootId: 'boot' });
  const original = selection.snapshot();
  register(after);
  const revisions = { fromRevision: before.runtimeRevision, toRevision };
  assert.equal(isTrustedHostRuntimeUpdate({ routes, routeId: kind, fromDigest: before.runtimeDigest,
    ...revisions }), compatible);
  const launch = () => succeedTrustedHostSelection({ routes, selection, ...revisions });
  const result = launch();
  assert.equal(result.ok, compatible);
  assert.equal(selection.snapshot().runtimeDigest, before.runtimeDigest);
  if (!compatible) return;
  assert.ok(isTrustedHostSuccessor(result.selection, selection));
  const next = result.selection.snapshot();
  assert.equal(next.runtimeDigest, after.runtimeDigest);
  for (const field of ['modelId', 'effortId', 'accessMode', 'routeId', 'ownerEpoch', 'taskId', 'turnId'])
    assert.ok(next[field] === original[field]);
  selection.revoke();
  assert.equal(result.selection.signal.aborted, true);
  assert.equal(launch().ok, false);
}

test('Claude refresh and launch follow only the observed versioned CLI and unchanged grant identity', async t => {
  const { claude, cli } = await installation(t);
  const before = await claude('2.0.0');
  const after = await claude('2.0.1');
  check(before, after, true);
  check(before, after, false, hash('wrong revision'));
  for (const change of [{ account: null }, { account: 'different' }, { config: 'changed' },
    { changes: { adapterTreeSha256: hash('unexpected') } },
    { changes: { cli } }, { changes: { nodeSha256: hash('different') } },
    { extraEnv: { CLAUDE_CODE_EXECUTABLE: cli } }, { extraEnv: { HOME: '/other' } }])
    check(before, await claude('2.0.1', change), false);
});

test('Codex refresh and launch bind the same installation, source, helpers and private profile', async t => {
  const { codex, auth } = await installation(t);
  const before = await codex();
  const update = { cliVersion: '2.0.1', cliSha256: hash('updated'), commandSha256: hash('updated') };
  const after = await codex(update);
  check(before, after, true);
  check(before, await codex({ adapterVersion: '1.0.1', adapterSha256: hash('new'), adapterTreeSha256: hash('new tree') }), true);
  check(before, after, false, hash('wrong revision'));
  check(before, await codex(update, hash('changed source')), false);
  for (const change of [{ cliVersion: 'unknown' }, { nodeSha256: hash('changed') },
    { adapterTreeSha256: hash('unexpected') },
    { bwrapSha256: hash('changed') }, { socat: '/other/socat' }, { command: '/missing/command' }])
    check(before, await codex({ ...update, ...change }), false);
  const authTmp = `${auth}.refresh`;
  await writeFile(authTmp, JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-1', access_token: 'tok-2-refreshed', refresh_token: 'ref-2' }, last_refresh: '2026-12-18T00:00:00Z' }), { mode: 0o600 });
  await rename(authTmp, auth);
  const refreshedSameAccount = await codex();
  assert.equal(refreshedSameAccount.runtimeDigest, before.runtimeDigest);
  assert.equal(refreshedSameAccount.updateAnchor, before.updateAnchor);
  check(before, await codex(update), true);
  await rename(auth, auth + '.previous');
  await writeFile(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-2', access_token: 'tok-3' } }), { mode: 0o600 });
  check(before, await codex(update), false);
});

test('live Claude and Codex sessions follow a package update only on complete, unchanged evidence', async t => {
  const { claude, codex, auth } = await installation(t);
  const continues = (before, after) => {
    const routes = createTrustedHostRoutes(), kind = before.agentKind;
    for (const runtimeDescriptor of [before, after]) routes.register(kind, { routeId: kind,
      accessModes: ['trusted-full-host'], launchReady: true, replace: true,
      runtimeDigest: runtimeDescriptor.runtimeDigest, runtimeDescriptor });
    return isTrustedHostRuntimeUpdate({ routes, routeId: kind, fromDigest: before.runtimeDigest, live: true,
      fromRevision: before.runtimeRevision, toRevision: after.runtimeRevision, fromIdentity: before.updateIdentity ?? null });
  };
  const update = { cliVersion: '2.0.1', cliSha256: hash('updated'), commandSha256: hash('updated') };
  const before = await codex();
  assert.ok(before.updateIdentity, 'a readable account and complete packages are evidence');
  const after = await codex(update);
  assert.equal(continues(before, after), true);
  assert.equal(continues(after, before), false, 'a downgrade');
  assert.equal(continues(before, await codex({ cliSha256: hash('rebuilt'), commandSha256: hash('rebuilt') })), false,
    'other bytes under the same version');
  assert.equal(continues(before, await codex({ ...update, bwrapSha256: hash('other') })), false, 'a fixed input');
  const { updateIdentity: _evidence, ...unproven } = after;
  assert.equal(continues(before, unproven), false, 'missing evidence');
  const signIn = value => writeFile(auth, JSON.stringify(value), { mode: 0o600 });
  await signIn({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-1', access_token: 'renewed' } });
  assert.equal(continues(before, await codex(update)), true, 'a token refresh');
  await signIn({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-2', access_token: 'tok-1' } });
  assert.equal(continues(before, await codex(update)), false, 'another account');
  await signIn({});
  const signedOut = await codex(update);
  assert.equal(signedOut.updateIdentity, undefined);
  assert.equal(continues(before, signedOut), false, 'no account');
  assert.equal(continues(await claude('2.0.0'), await claude('2.0.1')), true);
  assert.equal(continues(await claude('2.0.0'), await claude('2.0.1', { account: 'different' })), false);
});

test('Claude and Codex successors build real launch plans and fail closed on revocation, symlinks, and malformed package evidence', async t => {
  const { claude, codex } = await installation(t);
  const cases = [
    {
      label: 'claude',
      before: await claude('2.1.100'),
      after: await claude('2.1.101'),
      envKey: 'CLAUDE_CODE_EXECUTABLE',
    },
    {
      label: 'codex',
      before: await codex(),
      after: await codex({ cliVersion: '2.0.1', cliSha256: hash('cli-new'), commandSha256: hash('cmd-new') }),
      envKey: 'CODEX_PATH',
    },
  ];
  for (const { label, before, after, envKey } of cases) {
    const routes = createTrustedHostRoutes();
    const kind = before.agentKind;
    const register = runtimeDescriptor => routes.register(kind, {
      routeId: kind, accessModes: ['trusted-full-host'], launchReady: true, replace: true,
      runtimeDigest: runtimeDescriptor.runtimeDigest, runtimeDescriptor,
    });
    const agentConfig = { kind, modelId: 'model-a', effortId: 'medium' };
    const grant = { active: true, taskId: 'task-1', turnId: 'turn-1', ownerEpoch: 1, agentConfigs: [agentConfig] };
    const { selection } = createTrustedHostSelection({ currentGrant: () => grant, route: register(before),
      agentConfig, osUid: process.getuid(), bootId: 'boot-1' });
    register(after);
    const derived = succeedTrustedHostSelection({ routes, selection,
      fromRevision: before.runtimeRevision, toRevision: after.runtimeRevision });
    assert.equal(derived.ok, true, `${label}: ${derived.reason}`);
    const selected = derived.selection.snapshot();
    const retained = await createHostRetainedRuntime({
      routeId: selected.routeId, agentKind: selected.agentKind, modelId: selected.modelId, effortId: selected.effortId,
      command: after.command, args: [...after.args], cwd: after.cwd, cwdMode: after.cwdMode ?? 'fixed',
      env: { ...after.env }, executableSha256: after.executableSha256,
      dependencyClosureDigest: after.dependencyClosureDigest, expiresAt: selected.expiresAt,
      authorizedUid: selected.osUid, hashFileImpl: async () => after.executableSha256,
    });
    assert.equal(retained.ok, true, `${label}: ${retained.reason}`);
    assert.equal(retained.runtime.runtimeDigest, selected.runtimeDigest);
    const workspaceClaim = after.cwdMode === 'workspace' ? { targetMode: 'read-only', root: after.cwd } : null;
    const makeSession = () => ({
      sessionId: `session-${label}`, selectionId: selected.selectionId, routeId: selected.routeId,
      agentKind: selected.agentKind, modelId: selected.modelId, effortId: selected.effortId,
      taskId: selected.taskId, turnId: selected.turnId, ownerEpoch: selected.ownerEpoch, bootId: selected.bootId,
      osIdentity: { uid: selected.osUid }, workspaceClaim,
    });
    const authorize = sel => authorizeTrustedHost({
      selection: { ...sel, revoked: sel.revokedAt !== null },
      session: makeSession(),
      request: { operation: 'launch', accessMode: 'trusted-full-host', osIdentity: { uid: selected.osUid } },
      routes,
    });
    const authorized = authorize(selected);
    assert.equal(authorized.ok, true, `${label}: ${authorized.reason}`);
    const plan = createHostLaunchPlan({ authorized, runtime: retained.runtime });
    assert.equal(plan.ok, true, `${label}: ${plan.reason}`);
    assert.equal(plan.plan.env[envKey], after.env[envKey]);
    selection.revoke('owner-revoked');
    const afterRevoke = derived.selection.snapshot();
    assert.notEqual(afterRevoke.revokedAt, null);
    assert.equal(authorize(afterRevoke).ok, false);
  }

  // Leaf symlinks fail closed in claudeUpdateIdentity.
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'claude-symlink-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const versions = path.join(dir, '.local/share/claude/versions');
  const adapterDir = path.join(dir, 'adapter');
  await Promise.all([mkdir(versions, { recursive: true }), mkdir(adapterDir, { recursive: true })]);
  const realCli = path.join(dir, 'real-cli');
  const linkCli = path.join(versions, '2.1.101');
  const adapterFile = path.join(adapterDir, 'index.js');
  await Promise.all([writeFile(realCli, 'cli'), writeFile(adapterFile, 'adapter')]);
  await symlink(realCli, linkCli);
  const symIdentity = await claudeUpdateIdentity({
    root: dir, adapterPackage: adapterDir, adapter: adapterFile, cli: linkCli, node: process.execPath,
    bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat', nodeSha256: hash('node'), bwrapSha256: hash('bwrap'),
    socatSha256: hash('socat'), cliSha256: hash('cli'), adapterTreeSha256: hash('tree'),
    cliVersion: '2.1.101', adapterVersion: '0.24.0',
  }, { home: dir, config: { source: hash('src') }, account: { accountUuid: 'acct-1' } });
  assert.equal(symIdentity, null);

  // Malformed package evidence fails closed both directly and during descriptor minting.
  assert.equal(packageUpdateEvidence({ cliVersion: 'unknown', adapterVersion: '0.24.0',
    cliSha256: hash('cli'), adapterTreeSha256: hash('tree') }), null);
  assert.equal(packageUpdateEvidence({ cliVersion: '2.1.101', adapterVersion: '0.24.0',
    cliSha256: 'not-a-hash', adapterTreeSha256: hash('tree') }), null);
  const badMint = mintTrustedHostRuntimeDescriptor({
    agentKind: 'claude-code', command: process.execPath, args: [adapterFile], cwd: dir, cwdMode: 'workspace',
    env: { HOME: dir, CLAUDE_CODE_EXECUTABLE: realCli }, executableSha256: hash('node'),
    dependencyClosureDigest: hash('dep'), updateAnchor: hash('anchor'),
    updateSystem: { cliVersion: 'unknown', adapterVersion: '0.24.0', cliSha256: hash('cli'), adapterTreeSha256: hash('tree') },
  });
  assert.equal(badMint.ok, false);
  assert.equal(badMint.reason, 'malformed-runtime');
});

test('Claude and Codex rollover reject downgrades, build-metadata-only swaps, and missing or lax Codex auth', async t => {
  const { claude, codex, auth } = await installation(t);
  const claudeNew = await claude('2.1.101');
  const claudeOld = await claude('2.1.100');
  // CLI downgrade fails closed.
  check(claudeNew, claudeOld, false);
  // Prerelease downgrade fails closed.
  check(claudeNew, await claude('2.1.101-beta.1'), false);
  // Build-metadata-only change with different CLI bytes fails closed.
  check(await claude('2.1.100+a'), await claude('2.1.100+b', { changes: { cliSha256: hash('cli-meta-swap') } }), false);
  // Adapter downgrade fails closed.
  check(await claude('2.1.100', { changes: { adapterVersion: '0.25.0', adapterTreeSha256: hash('tree-25') } }),
    await claude('2.1.100', { changes: { adapterVersion: '0.24.0', adapterTreeSha256: hash('tree-24') } }), false);

  const codexBase = await codex();
  const codexNew = await codex({ cliVersion: '2.0.1', cliSha256: hash('cli-119'), commandSha256: hash('cmd-119') });
  // Codex CLI downgrade fails closed.
  check(codexNew, codexBase, false);
  // Codex prerelease downgrade fails closed.
  check(codexNew, await codex({ cliVersion: '2.0.1-rc.1', cliSha256: hash('cli-rc1'), commandSha256: hash('cmd-rc1') }), false);
  // Codex adapter downgrade fails closed.
  const codexAdapterNew = await codex({ adapterVersion: '1.0.1', adapterSha256: hash('ad-12'), adapterTreeSha256: hash('tr-12') });
  check(codexAdapterNew, codexBase, false);
  // Codex build-metadata-only swap with changed digest fails closed.
  check(await codex({ cliVersion: '2.0.1+a', cliSha256: hash('cli-a'), commandSha256: hash('cmd-a') }),
    await codex({ cliVersion: '2.0.1+b', cliSha256: hash('cli-b'), commandSha256: hash('cmd-b') }), false);

  // Empty auth.json (no account identity) omits updateAnchor and fails closed on rollover.
  await writeFile(auth, '{}', { mode: 0o600 });
  const noAccount = await codex({ cliVersion: '2.0.1', cliSha256: hash('cli-noacct'), commandSha256: hash('cmd-noacct') });
  assert.equal(noAccount.updateAnchor, undefined);
  check(codexBase, noAccount, false);

  // Lax permissions on auth.json omit updateAnchor and fail closed.
  await writeFile(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-1', access_token: 'tok-lax' } }), { mode: 0o600 });
  await chmod(auth, 0o644);
  const laxAuth = await codex({ cliVersion: '2.0.1', cliSha256: hash('cli-lax'), commandSha256: hash('cmd-lax') });
  assert.equal(laxAuth.updateAnchor, undefined);
  check(codexBase, laxAuth, false);

  // API-key mode preserves identity for the same key and fails closed on key rotation.
  await chmod(auth, 0o600);
  await writeFile(auth, JSON.stringify({ OPENAI_API_KEY: 'sk-test-alpha' }), { mode: 0o600 });
  const keyBefore = await codex();
  assert.ok(keyBefore.updateAnchor);
  check(keyBefore, await codex({ cliVersion: '2.0.1', cliSha256: hash('cli-key'), commandSha256: hash('cmd-key') }), true);
  await writeFile(auth, JSON.stringify({ OPENAI_API_KEY: 'sk-test-beta' }), { mode: 0o600 });
  check(keyBefore, await codex({ cliVersion: '2.0.1', cliSha256: hash('cli-key2'), commandSha256: hash('cmd-key2') }), false);
});

test('Codex end-to-end refresh, token rewrite, verifySystemTrustedHostSelection, and compatible launch rollover', async t => {
  const { codex, auth } = await installation(t);
  const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codex-e2e-rollover-')));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const routes = createTrustedHostRoutes();
  const routeId = 'codex-acp-trusted-host';
  let currentDescriptor = await codex();
  let launches = 0;
  const registerCurrent = () => routes.register('codex-acp', {
    routeId, accessModes: ['trusted-full-host'], launchReady: true, replace: true,
    runtimeDigest: currentDescriptor.runtimeDigest, runtimeDescriptor: currentDescriptor,
  });
  registerCurrent();
  const runtime = {
    trustedHostRuntimeDescriptor: async () => ({ ok: true, reason: null, descriptor: currentDescriptor }),
  };
  const catalogRevision = hash('codex-catalog-v1');
  const modelOptions = [{ id: 'gpt-5.4', label: 'GPT-5.4', defaultEffort: 'medium',
    effortOptions: [{ id: 'medium', label: 'Medium' }] }];
  const readiness = () => ({
    eligible: true, status: 'ready', reason: null,
    runtimeIdentityVerified: true, confinementVerified: true,
    runtimeRevision: currentDescriptor.runtimeRevision,
    catalogRevision, modelOptions,
    modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    installedVersion: currentDescriptor.adapterVersion,
    installedCliVersion: currentDescriptor.cliVersion,
  });
  const adapter = {
    kind: 'codex-acp', label: 'Codex ACP',
    role: { roleId: 'codex-readonly' }, readOnlyRole: { roleId: 'codex-readonly' },
    trustedHost: true, trustedHostTargetModes: ['read-only'],
    readinessCheck: async () => readiness(),
    discoverModelOptions: async () => ({ refreshed: true }),
    resolveTarget: async () => ({ target: rootDir }),
    createSession: async ({ trustedHost, selection }) => {
      assert.ok(trustedHost?.selection);
      const verified = await verifySystemTrustedHostSelection(trustedHost.selection, runtime, 'codex-acp');
      assert.equal(verified.ok, true, verified.reason);
      launches++;
      return {
        sessionId: `codex-sess-${launches}`,
        connectionId: `codex-conn-${launches}`,
        jobId: `codex-job-${launches}`,
        provider: 'chatgpt',
        model: selection?.modelId ?? 'gpt-5.4',
        observedModelId: selection?.modelId ?? 'gpt-5.4',
        observedEffortId: selection?.effortId ?? 'medium',
        accessMode: 'trusted-full-host',
        observedConfigSource: 'acp-session-config-echo',
        observedConfigAt: new Date().toISOString(),
        runtimeRevision: currentDescriptor.runtimeRevision,
      };
    },
    sendMessage: async ({ jobId, onEvent }) => {
      const text = `codex:${currentDescriptor.cliVersion}`;
      onEvent?.({ kind: 'assistant_message', text });
      return { jobId, nextJobId: `${jobId}-next`, text, stopReason: 'end_turn', turnComplete: true, sessionClosed: false };
    },
    cancel: async () => {},
    shutdown: async () => {},
  };
  const host = createAcpChildTaskHost({
    storeFactory: createChildTaskStore, rootDir, trustedHostRoutes: routes,
    readAcpControlState: () => ({ enabled: true, generation: 1 }),
    refreshTrustedHostRouteForModel: async () => {
      registerCurrent();
      return { ok: true };
    },
  });
  host.registerAgentAdapter(adapter);
  t.after(() => host.shutdown());
  const source = { conversationId: 'conv-codex', threadId: 'conv-codex', turnId: 'turn-codex' };
  const codexOrigin = {
    conversationId: source.conversationId, sourceThreadId: source.threadId,
    sourceTurnId: source.turnId, sourceHostId: 'local', sourceCallId: 'call-codex',
  };
  const grantBody = {
    conversationId: source.conversationId, projectRoot: rootDir,
    agentKinds: ['codex-acp'], diagnostics: [],
    agentConfigs: [{ kind: 'codex-acp', modelId: 'gpt-5.4', effortId: 'medium',
      catalogRevision, runtimeRevision: currentDescriptor.runtimeRevision }],
    trustedHost: { accessMode: 'trusted-full-host', routeId },
  };
  const prep = await host.prepareGrant(grantBody);
  assert.equal(prep.ok, true, prep.error);
  const committed = await host.grantCommit({
    ...grantBody, threadId: source.threadId, turnId: source.turnId, intentId: prep.json.intentId,
  });
  assert.equal(committed.ok, true, committed.error);

  // 1. Same-account atomic OAuth token refresh with NO Codex update: unchanged launch & refresh stay valid.
  const tmp = `${auth}.tokrefresh`;
  await writeFile(tmp, JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { account_id: 'acct-1', access_token: 'tok-rotated', refresh_token: 'ref-rotated' },
    last_refresh: '2026-12-18T01:00:00Z',
  }), { mode: 0o600 });
  await rename(tmp, auth);
  currentDescriptor = await codex();
  const refreshSame = await host.codexRefreshAgentModels({ ...codexOrigin, kind: 'codex-acp' });
  assert.equal(refreshSame.ok, true, refreshSame.error);
  assert.equal(refreshSame.json.grantMatches, true);
  assert.equal(refreshSame.json.trustedHostRouteReady, true);

  // 2. Compatible Codex CLI upgrade after token refresh: refresh stays valid and existing exact grant launches upgraded runtime.
  currentDescriptor = await codex({ cliVersion: '2.0.1', cliSha256: hash('cli-119-e2e'), commandSha256: hash('cmd-119-e2e') });
  const refreshUp = await host.codexRefreshAgentModels({ ...codexOrigin, kind: 'codex-acp' });
  assert.equal(refreshUp.ok, true, refreshUp.error);
  assert.equal(refreshUp.json.grantMatches, true);
  assert.equal(refreshUp.json.trustedHostRouteReady, true);
  const sent = await host.codexSend({
    ...codexOrigin, sourceCallId: 'call-codex-send', agentKind: 'codex-acp', modelId: 'gpt-5.4', effortId: 'medium',
    targetMode: 'read-only', message: 'ping upgraded codex', completion: 'settled',
  });
  assert.equal(sent.ok, true, sent.error);
  assert.equal(launches, 1);

  // 3. Different account switch fails closed on refresh.
  await writeFile(auth, JSON.stringify({
    auth_mode: 'chatgpt', tokens: { account_id: 'acct-other', access_token: 'tok-other' },
  }), { mode: 0o600 });
  currentDescriptor = await codex({ cliVersion: '2.0.2', cliSha256: hash('cli-120-e2e'), commandSha256: hash('cmd-120-e2e') });
  const refreshOther = await host.codexRefreshAgentModels({ ...codexOrigin, kind: 'codex-acp' });
  assert.equal(refreshOther.ok, true, refreshOther.error);
  assert.equal(refreshOther.json.grantMatches, false);
  assert.equal(refreshOther.json.trustedHostRouteReady, false);
});

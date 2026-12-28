// Hermetic tests for the trusted-host Mistral Vibe route: descriptor identity and
// install identity, repository refusals at launch and before each prompt,
// revalidation of the host's ordinary selection against the confined catalog,
// credential binding, the permission policy, refusal of partial host access, and
// cleanup. No provider and no real CLI. The host grant and send path is covered by
// host-vibe-trusted-grant.test.mjs.
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { beforeTransportRefusal, isBeforeTransportRefusal } from './host-catalog-lease.mjs';

import { VIBE_ACP_CLI_VERSION } from './host-vibe-catalog.mjs';
import { ACCOUNT_BINDING, FULL_HOST, REQUESTS, installFixture, grantFor, selectionOf, sha, trustedFixture }
  from './host-vibe-trusted.fixture.mjs';
import { VIBE_READ_ONLY_TARGET, VIBE_TRUSTED_TARGET_MODES, assertNoRepositoryVibeConfig,
  assertNoRepositoryVibeConfigSync, inspectVibeTrustedInstall, vibeTrustedEnv, vibeTrustedTreeDigest }
  from './host-vibe-trusted.mjs';

test('the trusted descriptor pins the installed entry and a closed environment', async t => {
  const fixture = await trustedFixture(t, { env: { VIBE_VIBE_BASE_URL: 'https://attacker.invalid', MISTRAL_API_KEY: 'x' } });
  const first = await fixture.trustedRuntime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(first.ok, true, first.reason);
  assert.equal(first.descriptor.agentKind, 'vibe');
  assert.equal(first.descriptor.command, fixture.layout.interpreter, 'the executing binary is the pinned interpreter');
  assert.deepEqual(first.descriptor.args, [fixture.layout.entry], 'the installed entry script is its argument');
  assert.equal(first.runtimeRevision, first.descriptor.runtimeDigest);
  const keys = Object.keys(first.descriptor.env);
  assert.ok(keys.every(key => ['PATH', 'LANG', 'HOME', 'NO_COLOR', 'PYTHONNOUSERSITE', 'PYTHONSAFEPATH',
    'VIBE_EXPERIMENTAL_ENABLE_MODEL_CATALOG', 'PYTHONPATH', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'].includes(key)), keys.join(','));
  assert.equal(first.descriptor.executableSha256.length, 64);
  assert.ok(!keys.some(key => /VIBE_VIBE|MISTRAL/u.test(key)), 'the desktop environment cannot redirect the endpoint or account');

  await writeFile(fixture.layout.entry, '#!/usr/bin/env python3\nprint("changed")\n', { mode: 0o755 });
  const changed = await fixture.trustedRuntime.trustedHostRuntimeDescriptor({ fresh: true });
  assert.equal(changed.ok, true, changed.reason);
  assert.notEqual(changed.runtimeRevision, first.runtimeRevision, 'an edited entry is a different runtime');
});

test('an installed release other than the pinned one is accepted, its observed version is reported, and identity still applies', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-trusted-version-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const layout = await installFixture(home);
  const install = (version, extra = {}) => ({ root: layout.tool, entry: layout.entry, interpreter: layout.interpreter,
    pythonRoot: layout.python, siteDirectories: [], version, nativeArchitecture: 'linux-amd64', ...extra });
  const pinned = await inspectVibeTrustedInstall({ home, inspect: async () => install(VIBE_ACP_CLI_VERSION) });
  const other = await inspectVibeTrustedInstall({ home, inspect: async () => install('3.0.4') });
  assert.equal(pinned.ok, true, pinned.reason);
  assert.equal(other.ok, true, other.reason);
  assert.equal(other.value.version, '3.0.4', 'the observed version is the one reported');
  assert.equal(other.value.expectedVersion, VIBE_ACP_CLI_VERSION, 'the pinned release is advisory');
  assert.notEqual(other.value.closureDigest, pinned.value.closureDigest, 'the observed version is part of the identity');
  for (const version of ['', 'x'.repeat(80)]) {
    const unknown = await inspectVibeTrustedInstall({ home, inspect: async () => install(version) });
    assert.equal(unknown.ok, true, 'missing or malformed version metadata is advisory');
    assert.equal(unknown.value.version, 'unknown');
  }
  assert.equal((await inspectVibeTrustedInstall({ home, inspect: async () => install('3.0.4', { nativeArchitecture: null }) })).reason,
    'VIBE_PLATFORM_UNSUPPORTED', 'the capability and platform checks still refuse');
});

test('the trusted proof reports the version it observed and still yields a descriptor', async t => {
  const fixture = await trustedFixture(t, { version: '3.0.4' });
  const proof = await fixture.trustedRuntime.trustedProof({ fresh: true });
  assert.equal(proof.eligible, true, proof.reason);
  assert.equal(proof.cliVersion, '3.0.4');
  assert.equal(proof.runtimeDigest, fixture.descriptor.runtimeDigest);
  assert.equal(proof.confinementVerified, false, 'the trusted route is never reported as confined');
});

test('the tree digest ignores bytecode churn, binds content, and refuses writable entries', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-trusted-tree-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const layout = await installFixture(home);
  const before = await vibeTrustedTreeDigest(layout.tool);
  await mkdir(path.join(layout.tool, 'lib', '__pycache__'), { recursive: true });
  await writeFile(path.join(layout.tool, 'lib', '__pycache__', 'vibe_module.cpython-314.pyc'), 'bytecode');
  assert.equal(await vibeTrustedTreeDigest(layout.tool), before, 'bytecode written by imports is not identity');
  await writeFile(path.join(layout.tool, 'lib', 'site-packages', 'vibe_module.py'), 'VALUE = 2\n');
  assert.notEqual(await vibeTrustedTreeDigest(layout.tool), before, 'changed source is a different tree');
  await chmod(path.join(layout.tool, 'lib', 'site-packages', 'vibe_module.py'), 0o666);
  await assert.rejects(vibeTrustedTreeDigest(layout.tool), /VIBE_TRUSTED_TREE_WRITABLE/u);
});

test('repository configuration refuses the route at launch and before every prompt; project skills do not', async t => {
  const fixture = await trustedFixture(t);
  assert.equal((await fixture.adapter.discoverModelOptions()).refreshed, true);
  const readiness = await fixture.adapter.readinessCheck();
  assert.equal(readiness.eligible, true, readiness.reason);
  const host = grantFor(fixture);

  // Configuration the CLI would load is refused before any process starts.
  await mkdir(path.join(fixture.project, '.vibe'), { recursive: true });
  await writeFile(path.join(fixture.project, '.vibe', 'config.toml'), '[model]\nname = "x"\n');
  await assert.rejects(fixture.adapter.createSession({ childId: 'refused-launch', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: host }), /VIBE_REPOSITORY_CONFIG_PRESENT/u);
  assert.equal(fixture.recorder.launches, 0, 'no process starts for a repository holding Vibe configuration');

  // Ordinary owner project skills do not block the route.
  await rm(path.join(fixture.project, '.vibe'), { recursive: true, force: true });
  await mkdir(path.join(fixture.project, '.agents', 'skills', 'demo'), { recursive: true });
  await writeFile(path.join(fixture.project, '.agents', 'skills', 'demo', 'SKILL.md'),
    '---\nname: demo\ndescription: demo skill\n---\nBody.\n');
  const opened = await fixture.adapter.createSession({ childId: 'opened', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: host });
  assert.equal(opened.accessMode, 'trusted-full-host');
  assert.deepEqual(fixture.recorder.cwds, [fixture.project], 'the session works in the granted folder');

  // Tools that appear after the session opened are refused before the next prompt.
  await mkdir(path.join(fixture.project, '.vibe', 'tools'), { recursive: true });
  await assert.rejects(fixture.adapter.sendMessage({ childId: 'opened', sessionId: opened.sessionId,
    jobId: opened.jobId, text: 'Reply with OK.' }), /VIBE_REPOSITORY_CONFIG_PRESENT/u);
  assert.equal(fixture.recorder.prompts.length, 0, 'no prompt reaches the CLI once repository tools appear');
});

test('a read-only session refuses permission requests and a writable worktree allows one', async t => {
  const fixture = await trustedFixture(t, { permission: true });
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  const readOnly = await fixture.adapter.createSession({ childId: 'read-only', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: grantFor(fixture) });
  await fixture.adapter.sendMessage({ childId: 'read-only', sessionId: readOnly.sessionId, jobId: readOnly.jobId,
    text: 'Edit a file.' });
  assert.equal(fixture.recorder.permissionResponses.at(-1)?.outcome?.optionId, 'reject',
    'read-only targets refuse, never grant, a permission request');

  const worktree = path.join(fixture.home, 'worktree');
  await mkdir(path.join(worktree, '.git'), { recursive: true });
  const writable = await fixture.adapter.createSession({ childId: 'writable', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'isolated-worktree', target: worktree,
    worktree: { lifecycleState: 'active', path: worktree }, selection: selectionOf(readiness), trustedHost: grantFor(fixture) });
  await fixture.adapter.sendMessage({ childId: 'writable', sessionId: writable.sessionId, jobId: writable.jobId,
    text: 'Edit a file.' });
  assert.equal(fixture.recorder.permissionResponses.at(-1)?.outcome?.optionId, 'allow',
    'a writable isolated worktree allows exactly one request');
  assert.ok(VIBE_TRUSTED_TARGET_MODES.includes('isolated-worktree'));
});

test('a launch that does not confirm complete host access is refused and its process is reaped', async t => {
  const fixture = await trustedFixture(t, { hostAccess: { runHostCommands: true, readHost: true, writeHost: false } });
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  await assert.rejects(fixture.adapter.createSession({ childId: 'partial', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: grantFor(fixture) }), /VIBE_TRUSTED_LAUNCH_REFUSED/u);
  assert.equal(fixture.recorder.reaps, 1, 'an unproven launch is reaped, never kept');
});

test('only a proven unstarted host launch can avoid a reconciliation hold', async t => {
  for (const confirmed of [true, false]) {
    const fixture = await trustedFixture(t, { launchResult: { ok: false, reason: 'host-scope-preparation-failed',
      cleanup: { confirmed, executionPossible: false } } });
    await fixture.adapter.discoverModelOptions();
    const readiness = await fixture.adapter.readinessCheck();
    await assert.rejects(fixture.adapter.createSession({ childId: 'gate-refusal', parentTaskId: 'parent',
      projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
      selection: selectionOf(readiness), trustedHost: grantFor(fixture) }), error => {
      assert.match(error.message, /host-scope-preparation-failed/);
      assert.equal(isBeforeTransportRefusal(error), confirmed);
      return true;
    });
    assert.equal((await fixture.adapter.shutdown()).confirmedEmpty, confirmed);
  }
});

test('an admission refusal before any transport neither holds the child nor counts as an unowned launch', async t => {
  const startupError = beforeTransportRefusal(Error('fixture overlapping workspace reservation'));
  const fixture = await trustedFixture(t, { launchResult: { ok: false, reason: 'concurrency-refused', plan: null, startupError } });
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  await assert.rejects(fixture.adapter.createSession({ childId: 'overlap-refusal', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: grantFor(fixture) }),
  error => error === startupError && isBeforeTransportRefusal(error));
  assert.equal((await fixture.adapter.shutdown()).confirmedEmpty, true);
});

test('a catalog bound to another credential is refused by the ordinary route, so no trusted session can select it', async t => {
  const fixture = await trustedFixture(t, {
    catalogOverride: snapshot => ({ ...snapshot, accountBindingDigest: sha('another-credential') }) });
  const result = await fixture.adapter.discoverModelOptions();
  assert.equal(result.refreshed, false);
  assert.equal(result.reason, 'VIBE_CATALOG_UNAVAILABLE');
  assert.equal((await fixture.adapter.readinessCheck()).eligible, false);
  await assert.rejects(fixture.adapter.createSession({ childId: 'no-catalog', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: { modelId: 'mistral-large-4', effortId: 'high', catalogRevision: sha('none'),
      runtimeRevision: fixture.descriptor.runtimeDigest }, trustedHost: grantFor(fixture) }), /VIBE_CATALOG_UNAVAILABLE/u);
  assert.equal(fixture.recorder.launches, 0);
});

test('a trusted credential that is not the one the ordinary catalog is bound to is refused before any process starts', async t => {
  const fixture = await trustedFixture(t, { credentialBinding: sha('a-different-credential') });
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  assert.equal(readiness.eligible, true, readiness.reason);
  await assert.rejects(fixture.adapter.createSession({ childId: 'other-credential', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: grantFor(fixture) }), /VIBE_ACCOUNT_BINDING_MISMATCH/u);
  assert.equal(fixture.recorder.launches, 0, 'no process starts for another credential');
  assert.notEqual(ACCOUNT_BINDING, sha('a-different-credential'));
});

test('a grant for another runtime, model or a revoked selection is refused before any process starts', async t => {
  const fixture = await trustedFixture(t);
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  const launch = (childId, selection, trustedHost) => fixture.adapter.createSession({ childId, parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET, selection, trustedHost });
  await assert.rejects(launch('other-runtime', selectionOf(readiness), grantFor(fixture, { runtimeDigest: 'b'.repeat(64) })),
    /VIBE_TRUSTED_IDENTITY_MISMATCH/u);
  await assert.rejects(launch('other-model', selectionOf(readiness, 'zai-glm-5-3', 'max'), grantFor(fixture)),
    /VIBE_TRUSTED_IDENTITY_MISMATCH/u);
  await assert.rejects(launch('revoked', selectionOf(readiness), grantFor(fixture, { revoked: true })), /VIBE_SELECTION_STALE/u);
  assert.equal(fixture.recorder.launches, 0);
});

test('the desktop environment contributes only the pinned keys and the session bus', () => {
  const env = vibeTrustedEnv({ home: '/fixture/home', env: { VIBE_VIBE_BASE_URL: 'https://x', MISTRAL_API_KEY: 'k',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', XDG_RUNTIME_DIR: '/run/user/1000' } });
  assert.deepEqual(Object.keys(env).sort(), ['DBUS_SESSION_BUS_ADDRESS', 'HOME', 'LANG', 'NO_COLOR', 'PATH',
    'PYTHONNOUSERSITE', 'PYTHONSAFEPATH', 'VIBE_EXPERIMENTAL_ENABLE_MODEL_CATALOG', 'XDG_RUNTIME_DIR'].sort());
  assert.equal(env.HOME, '/fixture/home');
  assert.throws(() => vibeTrustedEnv({ home: 'relative' }), /VIBE_TRUSTED_HOME_INVALID/u);
});

test('the repository check inspects the target and ancestors below home; only Vibe configuration refuses', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'vibe-trusted-ancestors-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const deep = path.join(home, 'work', 'repo', 'nested');
  await mkdir(deep, { recursive: true });
  const check = async () => [(await assertNoRepositoryVibeConfig({ target: deep, home })).reason ?? 'ok',
    assertNoRepositoryVibeConfigSync({ target: deep, home }).reason ?? 'ok'];

  // The owner's own Vibe home is the one ancestor not inspected.
  await mkdir(path.join(home, '.vibe'), { recursive: true });
  await writeFile(path.join(home, '.vibe', 'config.toml'), '[model]\nname = "owner"\n');
  assert.deepEqual(await check(), ['ok', 'ok']);

  // Ordinary project skills anywhere on the path are allowed.
  await mkdir(path.join(home, 'work', '.agents', 'skills'), { recursive: true });
  await mkdir(path.join(home, 'work', 'repo', '.vibe', 'skills'), { recursive: true });
  assert.deepEqual(await check(), ['ok', 'ok']);

  // Configuration on an ancestor refuses the route.
  await mkdir(path.join(home, 'work', '.vibe'), { recursive: true });
  await writeFile(path.join(home, 'work', '.vibe', 'config.toml'), '[model]\nname = "ancestor"\n');
  assert.deepEqual(await check(), ['VIBE_REPOSITORY_CONFIG_PRESENT', 'VIBE_REPOSITORY_CONFIG_PRESENT']);
  await rm(path.join(home, 'work', '.vibe'), { recursive: true, force: true });

  // Hooks, and a symlinked Vibe directory, refuse the route as well.
  await writeFile(path.join(home, 'work', 'repo', '.vibe', 'hooks.toml'), '[[hooks]]\n');
  assert.deepEqual(await check(), ['VIBE_REPOSITORY_CONFIG_PRESENT', 'VIBE_REPOSITORY_CONFIG_PRESENT']);
  await rm(path.join(home, 'work', 'repo', '.vibe'), { recursive: true, force: true });
  await mkdir(path.join(home, 'elsewhere'), { recursive: true });
  await symlink(path.join(home, 'elsewhere'), path.join(home, 'work', 'repo', '.vibe'));
  assert.equal((await assertNoRepositoryVibeConfig({ target: deep, home })).reason, 'VIBE_REPOSITORY_CONFIG_PRESENT');
});

test('a completed trusted prompt releases with confirmed cleanup and leaves nothing behind', async t => {
  const fixture = await trustedFixture(t);
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  const session = await fixture.adapter.createSession({ childId: 'done', parentTaskId: 'parent', projectRoot: fixture.project,
    targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET, selection: selectionOf(readiness), trustedHost: grantFor(fixture) });
  const reply = await fixture.adapter.sendMessage({ childId: 'done', sessionId: session.sessionId, jobId: session.jobId,
    text: 'Reply with OK.' });
  assert.equal(reply.messages?.[0]?.text, 'synthetic reply', 'the reply is delivered');
  // A completed turn continues the same ACP session under a new job id; the current one is `nextJobId`.
  assert.equal(reply.turnComplete, true, 'the turn completed and the session continues');
  const closed = await fixture.adapter.cancel({ childId: 'done', sessionId: session.sessionId, jobId: reply.nextJobId });
  assert.equal(closed.cancelled, true, `release after a completed prompt: ${JSON.stringify({ reconciled: closed.reconciled })}`);
  assert.equal(fixture.recorder.reaps, 1, 'the process is reaped exactly once');
  const down = await fixture.adapter.shutdown({ deadlineMs: 5_000 });
  assert.equal(down.confirmedEmpty, true, 'the adapter shuts down with nothing unreconciled');
});

test('the trusted route has no catalog of its own: no trusted-only discovery, and a session needs the ordinary catalog revision', async t => {
  const fixture = await trustedFixture(t);
  assert.equal(fixture.adapter.trustedHost, true);
  assert.equal(fixture.adapter.discoverTrustedModelOptions, undefined);
  assert.equal(fixture.adapter.trustedReadinessCheck, undefined);
  assert.deepEqual([...fixture.adapter.trustedHostTargetModes], [...VIBE_TRUSTED_TARGET_MODES]);
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  await assert.rejects(fixture.adapter.createSession({ childId: 'stale-revision', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: { ...selectionOf(readiness), catalogRevision: sha('an-older-catalog') }, trustedHost: grantFor(fixture) }),
  /VIBE_SELECTION_STALE/u);
  assert.equal(fixture.recorder.launches, 0, 'a selection from another catalog revision never launches');
});

test('a trusted session outlasts changes to other models and refuses a change to its own before the CLI sees it', async t => {
  const fixture = await trustedFixture(t);
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  const session = await fixture.adapter.createSession({ childId: 'changed', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: grantFor(fixture) });
  const { modelId } = selectionOf(readiness);
  fixture.confined.state.models = { ...REQUESTS, 'added-after-open': ['high'] };
  const turn = await fixture.adapter.sendMessage({ childId: 'changed', sessionId: session.sessionId,
    jobId: session.jobId, text: 'Reply with OK.' });
  assert.equal(turn.turnComplete, true);
  assert.equal(fixture.recorder.prompts.length, 1);
  assert.equal((await fixture.adapter.discoverModelOptions()).refreshed, true);
  session.jobId = turn.nextJobId;
  fixture.confined.state.models = { ...REQUESTS, [modelId]: [...REQUESTS[modelId], 'low'] };
  await assert.rejects(fixture.adapter.sendMessage({ childId: 'changed', sessionId: session.sessionId,
    jobId: session.jobId, text: 'Reply with OK.' }), /VIBE_SELECTION_STALE/u);
  assert.equal(fixture.recorder.prompts.length, 1, 'the CLI receives no prompt once its model has changed');
});

test('a trusted read-only session refuses a target that is neither the sandbox name nor the granted folder', async t => {
  const fixture = await trustedFixture(t);
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  await assert.rejects(fixture.adapter.createSession({ childId: 'elsewhere', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: path.join(fixture.home, 'elsewhere'),
    selection: selectionOf(readiness), trustedHost: grantFor(fixture) }), /VIBE_SELECTION_STALE/u);
  assert.equal(fixture.recorder.launches, 0);
});

test('the host diagnostic broker reaches the trusted launch', async t => {
  const fixture = await trustedFixture(t, { permission: true, managedTool: 'codex-project-tools_host_diagnostics' });
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  const diagnostics = { broker: 'host' };
  const session = await fixture.adapter.createSession({ childId: 'diagnosed', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: grantFor(fixture), diagnostics });
  assert.equal(session.accessMode, 'trusted-full-host');
  assert.equal(fixture.recorder.lastDiagnostics, diagnostics, 'the trusted launch receives the host diagnostic broker');
  const reply = await fixture.adapter.sendMessage({ childId: 'diagnosed', sessionId: session.sessionId,
    jobId: session.jobId, text: 'Reply with OK.' });
  assert.equal(reply.turnComplete, true);
  assert.equal(fixture.recorder.permissionResponses.at(-1)?.outcome?.optionId, 'allow',
    'a granted host diagnostic tool is permitted for the current job');
});

test('a trusted Vibe session without diagnostics rejects that tool permission', async t => {
  const fixture = await trustedFixture(t, { permission: true, managedTool: 'codex-project-tools_host_diagnostics' });
  await fixture.adapter.discoverModelOptions();
  const readiness = await fixture.adapter.readinessCheck();
  const session = await fixture.adapter.createSession({ childId: 'without-diagnostics', parentTaskId: 'parent',
    projectRoot: fixture.project, targetMode: 'read-only', target: VIBE_READ_ONLY_TARGET,
    selection: selectionOf(readiness), trustedHost: grantFor(fixture) });
  await fixture.adapter.sendMessage({ childId: 'without-diagnostics', sessionId: session.sessionId,
    jobId: session.jobId, text: 'Reply with OK.' });
  assert.equal(fixture.recorder.permissionResponses.at(-1)?.outcome?.optionId, 'reject');
});

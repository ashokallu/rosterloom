import assert from 'node:assert/strict';
import { assertReusedMountBeforeSpawn } from '../../scripts/acp/stdio-transport.mjs';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createTrustedHostRoutes, trustedWorkspaceIdentity } from './host-trusted-host-access.mjs';
import { createHostRetainedRuntime } from './host-trusted-host-launch.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { writerBindingFingerprint } from './host-writer-release-producer.mjs';
import { normalizeWriteScope } from './host-release-contracts.mjs';
import { createIsolatedWorktree, createScopedIsolatedWorktree, scopedCustodyFields } from './host-isolated-worktree.mjs';
import { bindProjectFolder } from './host-project-folder.mjs';
import { createTrustedHostScopeManager } from './host-trusted-host-scopes.mjs';
import { classifyDeliveryProof } from './host-recovery-policy.mjs';
import { RECONCILIATION_PROGRESS } from './host-reconciliation-progress.mjs';

// The Resume sessions panel sends a prompt-free resume without a project
// root. When the chat already has a current turn grant that selects the
// session's trusted-host route, that grant admits the resume, and every later
// work frame re-resolves authority from it. The admitted resume must carry the
// grant's project, or session creation fails after the claim.
async function fixture(t, { grantRoot: chooseGrantRoot = root => root, confined = false, firstRefusal, isolated = false, keepCheckout = false, repairPrompt = null, scopedFolder = false, startupHold = false, interruptStartup = false, onScopeRetired, separateGrantTarget = null } = {}) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'owner-resume-grant-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project'), other = path.join(base, 'other');
  for (const dir of [root, other]) execFileSync('git', ['init', '-q', dir]);
  const agentKind = (startupHold || keepCheckout) ? 'codex-acp' : 'test-agent';
  const rootDir = path.join(base, 'state');
  const executable = await realpath(process.execPath);
  const executableSha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
  const runtime = await createHostRetainedRuntime({ routeId: 'test-host', agentKind,
    modelId: 'test-model', effortId: 'high', command: executable, args: ['-e', ''], cwd: root,
    env: { PATH: '/usr/bin:/bin', HOME: root }, executableSha256, authorizedUid: process.getuid(),
    expiresAt: Date.now() + 60_000, dependencyClosureDigest: '3'.repeat(64) });
  assert.equal(runtime.ok, true, runtime.reason);
  const models = [{ id: 'test-model', label: 'Test', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
  const runtimeRevision = '1'.repeat(64);
  const store = createChildTaskStore({ rootDir });
  let interruptedChildId = null;
  let signalCancelling;
  let finishCancellation;
  const cancelling = new Promise(resolve => { signalCancelling = resolve; });
  const letCancelFinish = new Promise(resolve => { finishCancellation = resolve; });
  const targetMode = isolated ? 'isolated-worktree' : 'read-only';
  const parentTaskId = 'resume-grant-parent';
  const prior = await store.create({
    parentTaskId, agentKind, targetMode,
    target: root, projectRoot: root,
    ...(confined ? {} : { accessMode: 'trusted-full-host', trustedHostRouteId: 'test-host',
      ...(isolated ? {} : { trustedWorkspaceIdentity: trustedWorkspaceIdentity(root) }) }),
    modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision,
    actor: 'codex', text: 'initial turn',
  });
  await store.setBinding({ childId: prior.childId, sessionId: 'prior-session',
    connectionId: 'prior-conn', provider: 'test-agent', model: 'test-model' });
  let workspace = null;
  let scopes = null;
  if (isolated) {
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    await writeFile(path.join(root, 'tracked.txt'), 'saved base\n');
    git('add', 'tracked.txt');
    const commit = (...args) => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', ...args);
    commit('-m', 'saved base');
    const { childId } = prior;
    if (!startupHold) for (const stage of ['adapter-invoked', 'response-observed', 'complete']) {
      await store.recordActivity({ childId, messageId: prior.messageId, stage });
    }
    let projectFolder;
    if (scopedFolder) {
      await mkdir(path.join(root, 'selected'));
      await writeFile(path.join(root, 'selected', 'base.txt'), 'scope baseline');
      git('add', 'selected');
      git('-c', 'user.name=P00 test', '-c', 'user.email=p00@localhost', 'commit', '-qm', 'select a narrower folder');
      projectFolder = await bindProjectFolder({ projectRoot: root, relativePath: 'selected' });
    }
    const baseHead = git('rev-parse', 'HEAD');
    const clone = await (projectFolder ? createScopedIsolatedWorktree : createIsolatedWorktree)({ rootDir: path.join(root, 'tmp'),
      childId, sourcePath: root, baseHead, branch: `acp/child/${childId}` , ...(projectFolder ? { projectFolder } : {}) });
    const { sourcePath, sourceBranch, branch, worktreePath, rootIdentity, gitIdentity, objectsIdentity } = clone;
    await store.setWorktree({ childId, sourcePath, sourceBranch, branch, baseHead, path: worktreePath,
      lifecycleState: 'active', cleanupEligible: false, proofKind: 'native-core-project', creatorChildId: childId, ownerEpoch: 1,
      rootIdentity, gitIdentity, objectsIdentity , ...scopedCustodyFields(clone) });
    const ledger = createChildTransferLedger({ rootDir });
    const writeScope = repairPrompt ? normalizeWriteScope({ prefixes: ['.'] }) : null;
    const scopeDigest = writeScope ? createHash('sha256').update(JSON.stringify(writeScope)).digest('hex') : null;
    if (writeScope) {
      const baselineArtifact = await store.putArtifact({ childId: prior.childId, content: JSON.stringify({ writeScope }) });
      await store.appendEvidence({ childId: prior.childId, kind: 'target-binding', schema: 1,
        creatorPath: clone.worktreePath, branch: clone.branch, baseHead: clone.baseHead,
        ownerEpoch: 1, creatorChildId: prior.childId, inputsDigest: null, baselineArtifact, scopeDigest });
    }
    await ledger.bindInitialCheckout({ parentTaskId, childId, worktreePath, sourcePath, sourceBranch, baseHead, branch, scopeDigest });
    const binding = (await store.read({ childId })).child.binding;
    scopes = await createTrustedHostScopeManager({ rootDir });
    assert.ok(scopes);
    const scope = await scopes.prepare(childId);
    await scopes.markSpawnPossible(scope);
    const proc = spawn(scope.run, [...scope.args, process.execPath, '-e', 'setInterval(()=>{},1000)'],
      { env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore' });
    t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
    await scopes.bind(scope, proc.pid);
    await scopes.attachBinding(childId, binding);
    proc.kill('SIGKILL');
    await new Promise(resolve => proc.once('exit', resolve));
    const drained = await scopes.drain(scope);
    await ledger.bindCheckoutWriter({ parentTaskId, creatorChildId: childId, worktreePath, childId,
      sessionId: binding.sessionId, connectionId: binding.connectionId, jobId: 'prior-job',
      bootId: drained.bootId, controllerGeneration: 'prior-controller' });
    const displaced = path.join(base, 'saved-checkout');
    await writeFile(path.join(worktreePath, 'owner-edit.txt'), 'preserved edit');
    if (!startupHold && !keepCheckout) await rename(worktreePath, displaced);
    if (!startupHold && !keepCheckout) commit('--allow-empty', '-m', 'advance source');
    workspace = { worktreePath, displaced, baseHead, binding };
  }
  if (startupHold) {
    await store.setStatus({ childId: prior.childId, status: 'running' });
    await store.fenceInProcessReconciliation({ childId: prior.childId });
    await store.setProgress({ childId: prior.childId, progress: { kind: 'status', status: 'failed',
      title: RECONCILIATION_PROGRESS.UNCLASSIFIED_RECONCILIATION, observedAt: new Date().toISOString() } });
  } else {
    await store.setStatus({ childId: prior.childId, status: 'failed' });
  }
  const routes = createTrustedHostRoutes();
  routes.register(agentKind, { routeId: 'test-host', runtimeDigest: runtime.runtime.runtimeDigest,
    runtimeDescriptor: runtime.runtime, accessModes: ['trusted-full-host'], launchReady: true });
  const observed = { resumeCalls: 0, resolved: [], prompts: 0, creates: 0 };
  let drainProofBlocked = false;
  const hostScopes = scopes && { ...scopes,
    withAlreadyDrainedProof: (...args) => drainProofBlocked ? null : scopes.withAlreadyDrainedProof(...args) };

  const ownedTransports = new Map();
  async function startTransport(childId, resumeAttemptId = null) {
    const scope = await scopes.prepare(childId, { resumeAttemptId });
    await scopes.markSpawnPossible(scope);
    const proc = spawn(scope.run, [...scope.args, process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      { env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore' });
    const exited = once(proc, 'exit');
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM'); });
    await scopes.bind(scope, proc.pid);
    ownedTransports.set(childId, { scope, proc, exited });
  }
  async function stopTransport(childId) {
    const transport = ownedTransports.get(childId);
    if (!transport) return;
    transport.proc.kill('SIGTERM');
    await transport.exited;
    assert.ok(await scopes.drain(transport.scope));
    ownedTransports.delete(childId);
  }
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => ({
    ...store,
    async setStatus(args) {
      const result = await store.setStatus(args);
      if (interruptStartup && args.status === 'running' && args.childId === interruptedChildId) {
        interruptedChildId = null;
        await host.cancel({ conversationId: parentTaskId, childId: args.childId });
      }
      return result;
    },
  }), trustedHostRoutes: routes,
    ...(scopes ? { trustedHostScopes: hostScopes, confirmTrustedHostScopeRetired: () => {
      onScopeRetired?.();
      return true;
    } } : {}),
    trustedHostOwnedGroupEmpty: () => true, trustedHostOwnedGroupsEmpty: () => true });
  t.after(() => host.shutdown().catch(() => {}));
  const role = { admittedBy: 'fixture', roleId: 'fixture', evidence: 'provider-free test' };
  host.registerAgentAdapter({
    kind: agentKind, label: 'Test', admission: role, readOnlyRole: role, trustedHost: true,
    ...(isolated || separateGrantTarget === 'isolated-worktree' ? { worktreeRole: role, resumeReconstructedWorkspace: true,
      trustedHostTargetModes: ['read-only', 'isolated-worktree'] } : {}),
    readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeRevision, catalogRevision,
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async ({ childId, trustedHost, selection }) => {
      observed.creates++;
      if (interruptStartup) {
        assert.ok(trustedHost);
        interruptedChildId = childId;
        await startTransport(childId);
        return { sessionId: 'fixture-new-session', connectionId: 'fixture-new-connection',
          jobId: 'fixture-new-job', provider: workspace.binding.provider, model: selection.modelId, accessMode: 'trusted-full-host' };
      }
      throw Error('must resume the existing session'); },
    resumeSession: async ({ childId, target, sessionId, trustedHost }) => {
      observed.resumeCalls++;
      if (observed.resumeCalls === 1 && firstRefusal) throw firstRefusal;
      if (confined) return { sessionId, connectionId: 'resumed-conn', jobId: 'resumed-job',
        provider: 'test-agent', model: 'test-model', resumed: true, resumedFromSessionId: sessionId };
      // The trusted-host transport performs this exact check for every frame.
      const current = trustedHost.resolveCurrentSelection();
      observed.resolved.push(current === trustedHost.selection);
      if (startupHold || keepCheckout) {
        assertReusedMountBeforeSpawn({ command: '/usr/bin/bwrap', args: ['--bind', target, '/workspace', '--'] });
        await startTransport(childId, trustedHost.resumeAttemptId);
      }
      return { sessionId, connectionId: 'resumed-conn', jobId: 'resumed-job', provider: 'test-agent',
        model: 'test-model', accessMode: 'trusted-full-host', resumed: true, resumedFromSessionId: sessionId };
    },
    sendMessage: async request => { observed.prompts++; if (repairPrompt) return repairPrompt(request); throw Error('a prompt-free resume must not send a prompt'); },
    cancel: async ({ childId, jobId }) => {
      if (interruptStartup && observed.resumeCalls === 0) {
        signalCancelling(childId);
        await letCancelFinish;
      }
      await stopTransport(childId);
      return { cancelled: false, reconciled: true, jobId, descendants: [] };
    },
    shutdown: async () => {
      for (const childId of ownedTransports.keys()) await stopTransport(childId);
      return { confirmedEmpty: true };
    },
  });
  const agentConfig = { kind: agentKind, modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision };
  const selection = { conversationId: parentTaskId, projectRoot: chooseGrantRoot(root, other),
    agentKinds: [agentKind], agentConfigs: [isolated ? { ...agentConfig, targetMode } : agentConfig],
    trustedHosts: confined ? [] : [{ agentKind, modelId: 'test-model', effortId: 'high',
      accessMode: 'trusted-full-host', routeId: 'test-host' }] };
    if (separateGrantTarget !== null) {
      selection.agentConfigs[0].targetMode = separateGrantTarget;
      selection.trustedHosts = [];
    }
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: parentTaskId, turnId: 'current-turn',
    intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  // Exactly the Resume sessions panel payload: no project root or checkout.
  const panelResume = { conversationId: parentTaskId, childId: null, resumeChildId: prior.childId,
    label: null, agentKind, agentConfig: selection.agentConfigs[0], targetMode, message: '' };
  return { host, store, prior, observed, panelResume, root, rootDir, other, workspace,
    blockDrainProof(value) { drainProofBlocked = value; }, cancelling, finishCancellation };
}

async function ownerResume(host, request) {
  const direct = await host.commitOwnerDirectSend(request);
  if (!direct.ok) return direct;
  return host.send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
}

test('saved source authority reconstructs the exact checkout without accepting a new scope', async t => {
  const { host, store, prior, observed, panelResume, workspace, other } = await fixture(t, { isolated: true });
  const { worktreePath, displaced, baseHead, binding } = workspace;
  const wrongSource = await ownerResume(host, { ...panelResume, sourceCheckout: other });
  assert.equal(wrongSource.ok, false);
  await assert.rejects(lstat(worktreePath), { code: 'ENOENT' });
  const scopeChange = await ownerResume(host, { ...panelResume, writeScope: { prefixes: ['.'] } });
  assert.equal(scopeChange.code, 'scope_changed', scopeChange.error);
  await assert.rejects(lstat(worktreePath), { code: 'ENOENT' });

  await ownerResume(host, panelResume);
  const saved = (await store.read({ childId: prior.childId })).child;
  assert.equal(saved.worktree.reconstructed, true);
  assert.equal(saved.worktree.path, worktreePath);
  assert.equal(saved.worktree.baseHead, baseHead);
  assert.equal(saved.binding.sessionId, binding.sessionId);
  assert.equal(await readFile(path.join(displaced, 'owner-edit.txt'), 'utf8'), 'preserved edit');
  assert.equal(await readFile(path.join(worktreePath, 'tracked.txt'), 'utf8'), 'saved base\n');
  assert.equal(observed.prompts, 0);
});

test("owner resume keeps the saved trusted session separate from a sandboxed worktree for the same model", async t => {
  const f = await fixture(t, { separateGrantTarget: 'isolated-worktree' });
  const result = await ownerResume(f.host, { ...f.panelResume,
    agentConfig: { ...f.panelResume.agentConfig, targetMode: f.panelResume.targetMode } });
  const errorCodes = [result.code, result.diagnostic?.reason].filter(value => /^[A-Za-z][A-Za-z0-9_-]{1,55}$/.test(value ?? ''));
  assert.equal(result.ok, true, errorCodes.join(' ') || 'Unclassified resume refusal');
  assert.equal(result.json.resumed, true);
});

test("an explicit sandbox selection for the saved target keeps trusted resume held", async t => {
  const f = await fixture(t, { separateGrantTarget: 'read-only' });
  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'resume_tuple_mismatch');
});

test('a panel resume under the current grant binds that grant project for every work frame', async t => {
  const f = await fixture(t);
  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(/trusted-host current grant does not match the session/.test(String(result.error ?? '')), false,
    'LIVE-SYMPTOM: session creation rejected the grant that admitted the resume');
  assert.equal(result.ok, true, 'the saved trusted-host session resumes under the current grant');
  assert.equal(result.json.childId, f.prior.childId);
  assert.equal(f.observed.resumeCalls, 1);
  assert.deepEqual(f.observed.resolved, [true], 'the current grant authorizes the resumed session');
  assert.equal(f.observed.prompts, 0, 'resume never replays a prompt');
  const child = (await f.store.read({ childId: f.prior.childId })).child;
  assert.equal(child.binding?.sessionId, 'prior-session');
  assert.equal(child.projectRoot, f.root);
});

test('a current grant for another project cannot admit the saved session', async t => {
  const f = await fixture(t, { grantRoot: (_root, other) => other });
  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'resume_tuple_mismatch');
  assert.equal(result.delivery, 'not-dispatched');
  assert.equal(f.observed.resumeCalls, 0, 'refused before the session is claimed or contacted');
  const child = (await f.store.read({ childId: f.prior.childId })).child;
  assert.equal(child.status, 'failed', 'the saved session is left unchanged');
});

test('an explicit root that differs from the current grant cannot borrow its authority', async t => {
  const f = await fixture(t);
  const result = await ownerResume(f.host, { ...f.panelResume, projectRoot: f.other });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'resume_tuple_mismatch');
  assert.equal(result.delivery, 'not-dispatched');
  assert.equal(f.observed.resumeCalls, 0);
});

test('a drained resume refusal restores the exact saved claim without replay', async t => {
  const { markDrainedResumeRefusal } = await import('./host-catalog-lease.mjs');
  const refusal = Object.assign(new Error('fixture remote refusal'), { code: 'REMOTE_ERROR',
    failure: { code: 'REMOTE_ERROR', remoteCode: -32603, method: 'session/resume' } });
  markDrainedResumeRefusal(refusal);
  const f = await fixture(t, { confined: true, firstRefusal: refusal });
  const before = (await f.store.read({ childId: f.prior.childId })).child;
  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.code, 'resume_provider_error');
  assert.equal(result.retryable, true);
  const after = (await f.store.read({ childId: f.prior.childId })).child;
  assert.equal(after.status, before.status);
  assert.deepEqual(after.binding, before.binding);
  assert.equal(after.resumeState, undefined);
  assert.equal((await ownerResume(f.host, f.panelResume)).ok, true);
  assert.equal(f.observed.resumeCalls, 2);
  assert.equal(f.observed.prompts, 0);
});

test('an unproven resume refusal keeps the contacted claim fenced', async t => {
  const refusal = Object.assign(new Error('fixture remote refusal'), { code: 'REMOTE_ERROR',
    failure: { code: 'REMOTE_ERROR', remoteCode: -32603, method: 'session/resume' } });
  const f = await fixture(t, { confined: true, firstRefusal: refusal });
  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.code, 'resume_provider_error_cleanup_unconfirmed');
  assert.equal(result.retryable, false);
  const after = (await f.store.read({ childId: f.prior.childId })).child;
  assert.equal(after.resumeState?.contactPossible, true);
  assert.equal((await ownerResume(f.host, f.panelResume)).ok, false);
  assert.equal(f.observed.resumeCalls, 1);
  assert.equal(f.observed.prompts, 0);
});

test('a legacy terminal status cannot hide an unresolved contacted resume', async t => {
  const f = await fixture(t, { confined: true });
  const childId = f.prior.childId;
  const { child } = await f.store.read({ childId });
  const claim = await f.store.claimResume({ childId, parentTaskId: child.parentTaskId,
    sessionHomeChildId: childId, expectedBinding: child.binding, actor: 'user', text: '' });
  await f.store.markResumeContact({ childId, attemptId: claim.attemptId });
  await f.store.setStatus({ childId, status: 'failed' });

  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.code, 'resume_reconciliation_required');
  assert.equal(f.observed.resumeCalls, 0);
  assert.equal((await f.store.read({ childId })).child.resumeState?.attemptId, claim.attemptId);
});

test('Try resume reattaches an interrupted bound startup with unknown delivery', async t => {
  const { host, store, prior, observed, panelResume, workspace, rootDir, blockDrainProof } =
    await fixture(t, { isolated: true, startupHold: true });
  const childId = prior.childId;
  const read = async () => {
    const result = await host.read({ conversationId: panelResume.conversationId, childId, resumePreflight: true });
    assert.equal(result.ok, true);
    return result.json.child;
  };
  const marker = path.join(rootDir, 'follow-up-queue-owner.json');
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  await host.list({ conversationId: panelResume.conversationId });
  const initial = await read();
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  assert.equal(initial.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
  assert.equal(initial.totalMessages, 1);
  assert.equal(initial.recoveryDecision.proof.delivery, 'unknown');
  assert.equal(initial.recoveryDecision.actions.resume.allowed, true);
  assert.equal(initial.recoveryDecision.actions.linkedReplacementReplay.allowed, false);

  const carryingPrompt = await ownerResume(host, { ...panelResume, message: 'a different message' });
  assert.equal(carryingPrompt.code, 'resume_prompt_free_required');
  blockDrainProof(true);
  assert.equal((await read()).recoveryDecision.actions.resume.allowed, false);
  const stillHeld = await ownerResume(host, panelResume);
  assert.equal(stillHeld.code, 'resume_reconciliation_required');
  assert.equal((await read()).recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
  assert.equal(observed.resumeCalls, 0);
  blockDrainProof(false);

  const resumed = await ownerResume(host, panelResume);
  assert.equal(resumed.ok, true, resumed.error);
  assert.ok(resumed.json.childId === childId);
  assert.equal(resumed.json.promptFree, true);
  assert.equal(observed.resumeCalls, 1);
  assert.equal(observed.creates, 0);
  assert.equal(observed.prompts, 0);
  const saved = (await store.read({ childId })).child;
  assert.ok(saved.binding.sessionId === workspace.binding.sessionId);
  assert.ok(saved.worktree.path === workspace.worktreePath);
  assert.equal(saved.totalMessages, 1);
  assert.equal(saved.recoveryFence, undefined);
  assert.equal(classifyDeliveryProof(saved), 'unknown');
});

test('Try resume holds an interrupted startup with output or stale checkout evidence', async t => {
  const { host, store, prior, observed, panelResume, workspace } =
    await fixture(t, { isolated: true, startupHold: true });
  const childId = prior.childId;
  const read = async () => {
    const result = await host.read({ conversationId: panelResume.conversationId, childId, resumePreflight: true });
    assert.equal(result.ok, true);
    return result.json.child;
  };

  await rename(workspace.worktreePath, workspace.displaced);
  assert.equal((await read()).recoveryDecision.actions.resume.allowed, false);
  await rename(workspace.displaced, workspace.worktreePath);
  await store.holdUnexpectedOutput({ childId });
  const blocked = await read();
  assert.equal(blocked.recoveryDecision.actions.resume.allowed, false);
  assert.equal(blocked.recoveryDecision.recoveryClass, 'output-invalidated-hold');
  assert.equal((await ownerResume(host, panelResume)).ok, false);
  assert.equal((await read()).outputReconciliation?.reason, 'OUTPUT_IDENTITY_MISMATCH');
  assert.equal(observed.resumeCalls, 0);
  assert.equal(observed.creates, 0);
  assert.equal(observed.prompts, 0);
});

test('Try resume after startup cancellation records a proven pre-dispatch boundary', async t => {
  const { host, store, observed, panelResume, root, cancelling, finishCancellation } =
    await fixture(t, { isolated: true, startupHold: true, interruptStartup: true });
  const send = ownerResume(host, { ...panelResume, resumeChildId: null, sourceCheckout: root,
    message: 'initial assignment' });
  let childId;
  try {
    childId = await Promise.race([cancelling, send.then(result => {
      assert.fail(result.error || 'startup cancellation was not reached');
    })]);
    const inFlight = await host.read({ conversationId: panelResume.conversationId, childId, resumePreflight: true });
    assert.equal(inFlight.ok, true);
    assert.equal(inFlight.json.child.recoveryDecision.actions.resume.allowed, false);
  } finally {
    finishCancellation();
  }
  const aborted = await send;
  assert.equal(aborted.status, 'reconciliation-required', aborted.error);
  assert.equal(aborted.delivery, 'not-dispatched');
  const prior = (await store.read({ childId })).child;
  assert.equal(classifyDeliveryProof(prior), 'not-dispatched');
  assert.equal(prior.totalMessages, 1);
  const resumed = await ownerResume(host, { ...panelResume, resumeChildId: childId });
  assert.equal(resumed.ok, true, resumed.error);
  assert.ok(resumed.json.childId === childId);
  assert.equal(resumed.json.promptFree, true);
  assert.equal(observed.resumeCalls, 1);
  assert.equal(observed.creates, 1);
  assert.equal(observed.prompts, 0);
});

test('Try resume requires a grant for the saved startup checkout', async t => {
  const { host, store, prior, observed, panelResume } = await fixture(t, {
    isolated: true, startupHold: true, grantRoot: (_root, other) => other,
  });
  const childId = prior.childId;
  const result = await host.read({ conversationId: panelResume.conversationId, childId, resumePreflight: true });
  assert.equal(result.ok, true);
  assert.equal(result.json.child.recoveryDecision.actions.resume.allowed, false);
  assert.equal(result.json.child.recoveryDecision.actions.resume.reasonCode, 'authority-mismatch');
  assert.equal((await ownerResume(host, panelResume)).ok, false);
  assert.equal((await store.read({ childId })).child.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
  assert.equal(observed.resumeCalls, 0);
  assert.equal(observed.prompts, 0);
});

test('Try resume keeps the fence for a current-host pending follow-up', async t => {
  const { host, store, observed, panelResume, root, rootDir, cancelling, finishCancellation } =
    await fixture(t, { isolated: true, startupHold: true, interruptStartup: true });
  const send = ownerResume(host, { ...panelResume, resumeChildId: null, sourceCheckout: root,
    message: 'startup assignment with a pending follow-up' });
  let childId;
  try {
    childId = await Promise.race([cancelling, send.then(result => {
      assert.fail(result.error || 'startup cancellation was not reached');
    })]);
  } finally {
    finishCancellation();
  }
  assert.equal((await send).status, 'reconciliation-required');
  const marker = JSON.parse(await readFile(path.join(rootDir, 'follow-up-queue-owner.json'), 'utf8'));
  const { recordPath, raw } = await writeStartupQueueRow({
    rootDir, childId, parentTaskId: panelResume.conversationId, bootId: marker.bootId,
  });
  const read = await host.read({ conversationId: panelResume.conversationId, childId, resumePreflight: true });
  assert.equal(read.ok, true);
  assert.equal(read.json.child.recoveryDecision.actions.resume.allowed, false);
  assert.equal(read.json.child.recoveryDecision.proof.queueBlocked, true);
  const resumed = await ownerResume(host, { ...panelResume, resumeChildId: childId });
  assert.equal(resumed.code, 'resume_reconciliation_required');
  assert.equal((await store.read({ childId })).child.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
  assert.ok((await readFile(recordPath, 'utf8')) === raw, 'the queued row was preserved');
  assert.equal(observed.resumeCalls, 0);
  assert.equal(observed.prompts, 0);
});

async function writeStartupQueueRow({ rootDir, childId, parentTaskId, bootId,
  state = 'queued', delivery = 'not-dispatched' }) {
  const directory = path.join(rootDir, 'follow-up-queues', childId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const record = { schema: 1, childId, bootId, messageId: 'pending-fixture-follow-up',
    parentTaskId, actor: 'user', text: 'retained pending follow-up',
    queuedAt: new Date().toISOString(), state, delivery };
  const raw = JSON.stringify({ ...record, integrity: createHash('sha256').update(JSON.stringify(record)).digest('hex') });
  const recordPath = path.join(directory, record.messageId + '.json');
  await writeFile(recordPath, raw, { mode: 0o600 });
  return { recordPath, raw };
}

test('Try resume retains the startup fence when checkout reservation races settlement', async t => {
  let reserve, raced;
  const { host, store, prior, observed, panelResume, rootDir } =
    await fixture(t, { isolated: true, startupHold: true,
      onScopeRetired() {
        // Queue the real competing ledger operation before the settlement
        // can take the shared root lock. The journal head stays unchanged.
        raced = reserve();
      },
    });
  const childId = prior.childId;
  const child = (await store.read({ childId })).child;
  const worktree = child.worktree;
  const key = { parentTaskId: child.parentTaskId, creatorChildId: worktree.creatorChildId ?? childId,
    worktreePath: worktree.path };
  const ledger = createChildTransferLedger({ rootDir });
  const lock = await ledger.readCheckoutOwnership(key);
  reserve = () => ledger.reserveSameChildResume({ ...key, childId, sourcePath: worktree.sourcePath,
    sourceBranch: worktree.sourceBranch, baseHead: worktree.baseHead, branch: worktree.branch,
    expectedEpoch: lock.ownerEpoch, writerBindingDigest: writerBindingFingerprint(lock.writerBinding),
    retainedStateDigest: null, manualAsIs: true, resumeAttemptId: 'fixture-raced-reservation',
    verifyStopped: async () => ({ ok: true }),
  });
  const result = await ownerResume(host, panelResume);
  assert.ok(raced, 'the competing operation reached the settlement boundary');
  await raced;
  assert.equal(result.code, 'resume_reconciliation_required');
  assert.equal(result.delivery, 'not-dispatched');
  const saved = (await store.read({ childId })).child;
  assert.equal(saved.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
  assert.ok(saved.historyHead.seq === child.historyHead.seq && saved.historyHead.hash === child.historyHead.hash);
  assert.equal((await ledger.readCheckoutOwnership(key)).state, 'reserved');
  assert.equal(observed.resumeCalls, 0);
  assert.equal(observed.prompts, 0);
});

test('cold startup list reports durable queue evidence without taking ownership', async t => {
  const { host, prior, panelResume, rootDir } = await fixture(t, { isolated: true, startupHold: true });
  const childId = prior.childId;
  const parentTaskId = panelResume.conversationId;
  const marker = path.join(rootDir, 'follow-up-queue-owner.json');
  const { recordPath, raw } = await writeStartupQueueRow({
    rootDir, childId, parentTaskId, bootId: 'fixture-historical-host',
    state: 'interrupted-uncertain', delivery: 'uncertain',
  });
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  for (let poll = 0; poll < 2; poll++) {
    const listed = await host.list({ conversationId: parentTaskId });
    assert.equal(listed.ok, true);
    const row = listed.json.children.find(child => child.childId === childId);
    assert.equal(row.followUps?.state, 'interrupted-uncertain');
    assert.equal(row.followUps?.recent, 1);
    assert.equal(row.followUps?.recoveryPending, undefined);
  }
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  assert.ok((await readFile(recordPath, 'utf8')) === raw);
});

test('a stale isolated writer fast-forwards before prompt-free owner resume', async t => {
  const f = await fixture(t, { isolated: true, keepCheckout: true });
  const prior = (await f.store.read({ childId: f.prior.childId })).child;
  const target = prior.worktree.path;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  await writeFile(path.join(target, 'retained-untracked.txt'), 'keep the retained work\n');
  await writeFile(path.join(f.root, 'fresh-source.txt'), 'latest source file\n');
  git(f.root, 'add', 'fresh-source.txt');
  git(f.root, '-c', 'user.name=P00 test', '-c', 'user.email=p00@localhost', 'commit', '-qm', 'advance source');
  const head = git(f.root, 'rev-parse', 'HEAD');

  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.ok, true, result.error ?? result.code);
  assert.equal(result.json.promptFree, true);
  assert.equal(result.json.childId, f.prior.childId);
  assert.equal(f.observed.resumeCalls, 1);
  assert.equal(f.observed.prompts, 0);
  assert.equal(git(target, 'rev-parse', 'HEAD'), head);
  assert.equal(await readFile(path.join(target, 'retained-untracked.txt'), 'utf8'), 'keep the retained work\n');
  const reopened = (await f.store.read({ childId: f.prior.childId })).child;
  assert.equal(reopened.binding.sessionId, prior.binding.sessionId);
  assert.equal(reopened.worktree.path, target);
});

test('a conflicting owner resume sends only a repair turn to the retained provider', async t => {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const prompts = [];
  let head;
  const f = await fixture(t, { isolated: true, keepCheckout: true, repairPrompt: async request => {
    prompts.push({ text: request.text, sessionId: request.sessionId, connectionId: request.connectionId });
    assert.ok(request.text.startsWith('Workspace repair only.'));
    assert.ok(request.text.includes(head));
    await rename(path.join(request.target, 'resume-overlap.txt'), path.join(request.target, 'resume-retained.txt'));
    git(request.target, 'merge', '--ff-only', head);
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
      messages: [{ actor: 'agent', messageId: 'p00-repair-result', text: 'Repair fixture completed.' }] };
  } });
  const prior = (await f.store.read({ childId: f.prior.childId })).child;
  await writeFile(path.join(prior.target, 'resume-overlap.txt'), 'preserved resume work\n');
  await writeFile(path.join(f.root, 'resume-overlap.txt'), 'incoming resume revision\n');
  git(f.root, 'add', 'resume-overlap.txt');
  git(f.root, '-c', 'user.name=P00 test', '-c', 'user.email=p00@localhost', 'commit', '-qm', 'advance into a conflict');
  head = git(f.root, 'rev-parse', 'HEAD');

  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.ok, true, [result.code, result.repairStage, prompts.length].join(' '));
  assert.equal(result.json.workspaceRepaired, true);
  assert.equal(result.json.promptFree, false);
  assert.equal(result.json.childId, prior.childId);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].sessionId, prior.binding.sessionId);
  const reopened = (await f.store.read({ childId: prior.childId })).child;
  assert.equal(prompts[0].connectionId, reopened.binding.connectionId);
  assert.equal(reopened.worktree.ownerEpoch, prior.worktree.ownerEpoch + 1);
  assert.equal(git(prior.target, 'rev-parse', 'HEAD'), head);
  assert.equal(await readFile(path.join(prior.target, 'resume-retained.txt'), 'utf8'), 'preserved resume work\n');
});

test('a settled repair with ignored directory drift allows a prompt-free same-session reopen', async t => {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  let repairTarget;
  let repairPrompts = 0;
  const f = await fixture(t, { isolated: true, keepCheckout: true, repairPrompt: async request => {
    repairPrompts++;
    assert.ok(request.text.startsWith('Workspace repair only.'));
    await rm(path.join(request.target, 'repair-overlap.txt'));
    git(request.target, 'merge', '--ff-only', repairTarget);
    await writeFile(path.join(request.target, '.remember', 'notes.md'), 'after repair\n');
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
      messages: [{ actor: 'agent', messageId: 'repair-readback-result', text: 'Repair fixture completed.' }] };
  } });
  const prior = (await f.store.read({ childId: f.prior.childId })).child;
  await rm(path.join(prior.target, 'owner-edit.txt'));
  const gitDir = git(prior.target, 'rev-parse', '--absolute-git-dir');
  await writeFile(path.join(gitDir, 'info', 'exclude'), '.remember/\n');
  await mkdir(path.join(prior.target, '.remember'));
  await writeFile(path.join(prior.target, '.remember', 'notes.md'), 'before repair\n');
  await writeFile(path.join(prior.target, 'repair-overlap.txt'), 'retained work\n');
  await writeFile(path.join(f.root, 'repair-overlap.txt'), 'incoming work\n');
  git(f.root, 'add', 'repair-overlap.txt');
  git(f.root, '-c', 'user.name=ACP test', '-c', 'user.email=acp@localhost', 'commit', '-qm', 'repair target');
  repairTarget = git(f.root, 'rev-parse', 'HEAD');

  const held = await ownerResume(f.host, f.panelResume);
  assert.equal(held.code, 'workspace_repair_held');
  assert.equal(held.repairStage, 'readback');
  assert.equal(held.repairReadback, 'ignored-directory-outside-scope');
  assert.equal(repairPrompts, 1);
  assert.equal(git(prior.target, 'status', '--porcelain'), '');
  assert.equal(git(prior.target, 'rev-parse', 'HEAD^{tree}'), git(f.root, 'rev-parse', 'HEAD^{tree}'));
  const ledger = createChildTransferLedger({ rootDir: f.rootDir });
  const key = { parentTaskId: prior.parentTaskId, creatorChildId: prior.childId, worktreePath: prior.target };
  const heldRepair = (await ledger.readCheckoutOwnership(key)).workspaceRepair;

  const unexpected = path.join(prior.target, 'unverified-write.txt');
  await writeFile(unexpected, 'outside the target tree\n');
  const refused = await ownerResume(f.host, f.panelResume);
  assert.equal(refused.ok, false);
  assert.equal(repairPrompts, 1);
  await rm(unexpected);

  // The source can advance once the held repair is recorded, as it did in Opus.
  await writeFile(path.join(f.root, 'next-source.txt'), 'next source revision\n');
  git(f.root, 'add', 'next-source.txt');
  git(f.root, '-c', 'user.name=ACP test', '-c', 'user.email=acp@localhost', 'commit', '-qm', 'advance after repair');

  const resumed = await ownerResume(f.host, f.panelResume);
  assert.equal(resumed.ok, true, resumed.code ?? resumed.error);
  assert.equal(resumed.json.childId, prior.childId);
  assert.equal(resumed.json.promptFree, true);
  assert.equal(resumed.json.workspaceRepairPending, true);
  assert.equal(repairPrompts, 1);
  const current = (await f.store.read({ childId: prior.childId })).child;
  assert.equal(current.binding.sessionId, prior.binding.sessionId);
  assert.equal(git(prior.target, 'rev-parse', 'HEAD'), repairTarget);
  assert.equal(await readFile(path.join(prior.target, '.remember', 'notes.md'), 'utf8'), 'after repair\n');
  assert.deepEqual((await ledger.readCheckoutOwnership(key)).workspaceRepair, heldRepair);
});

test('a scoped owner resume refreshes only its recorded folder', async t => {
  const f = await fixture(t, { isolated: true, keepCheckout: true, scopedFolder: true });
  const prior = (await f.store.read({ childId: f.prior.childId })).child;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  await rename(path.join(f.root, 'selected'), path.join(f.root, 'previous selected'));
  await mkdir(path.join(f.root, 'selected'));
  await writeFile(path.join(f.root, 'selected', 'base.txt'), 'updated scoped source');
  await writeFile(path.join(f.root, 'sibling.txt'), 'outside the assigned folder');
  git(f.root, 'add', 'selected', 'sibling.txt');
  git(f.root, '-c', 'user.name=P00 test', '-c', 'user.email=p00@localhost', 'commit', '-qm', 'advance scoped source');
  const fullHead = git(f.root, 'rev-parse', 'HEAD');
  const siblingBlob = git(f.root, 'rev-parse', fullHead + ':sibling.txt');
  await writeFile(path.join(f.root, 'selected', 'base.txt'), 'uncommitted replacement directory bytes');

  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.ok, true, result.error ?? result.code);
  assert.equal(result.json.promptFree, true);
  assert.equal(f.observed.resumeCalls, 1);
  assert.equal(f.observed.prompts, 0);
  const reopened = (await f.store.read({ childId: prior.childId })).child;
  assert.equal(reopened.worktree.scopeKind, 'scoped-isolated');
  assert.deepEqual(reopened.worktree.projectFolder, prior.worktree.projectFolder);
  assert.equal(reopened.target, prior.target);
  assert.equal(reopened.binding.sessionId, prior.binding.sessionId);
  assert.equal(git(prior.target, 'show', 'HEAD:base.txt'), 'updated scoped source');
  assert.equal(git(prior.target, 'remote'), '');
  for (const object of [fullHead, siblingBlob]) {
    assert.throws(() => execFileSync('git', ['cat-file', '-e', object], { cwd: prior.target, stdio: 'ignore' }));
  }
});

test('a scoped resume repair receives only its synthetic scoped commit', async t => {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const prompts = [];
  let fullHead;
  let siblingBlob;
  const f = await fixture(t, { isolated: true, keepCheckout: true, scopedFolder: true, repairPrompt: async request => {
    prompts.push(request.sessionId);
    const scopedCommit = request.text.match(/Reconcile this existing checkout with Git commit ([a-f0-9]{40,64})\./)?.[1];
    assert.ok(scopedCommit);
    assert.ok(!request.text.includes(fullHead));
    assert.ok(!request.text.includes(siblingBlob));
    assert.equal(git(request.target, 'show', scopedCommit + ':base.txt'), 'incoming scoped repair');
    for (const object of [fullHead, siblingBlob]) {
      assert.throws(() => execFileSync('git', ['cat-file', '-e', object], { cwd: request.target, stdio: 'ignore' }));
    }
    const old = git(request.target, 'rev-parse', 'HEAD');
    await rename(path.join(request.target, 'base.txt'), path.join(request.target, 'retained.txt'));
    git(request.target, 'restore', '--source', old, '--', 'base.txt');
    git(request.target, 'merge', '--ff-only', scopedCommit);
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
      messages: [{ actor: 'agent', messageId: 'p00-scoped-repair-result', text: 'Scoped repair fixture completed.' }] };
  } });
  const prior = (await f.store.read({ childId: f.prior.childId })).child;
  await writeFile(path.join(prior.target, 'base.txt'), 'keep scoped local work');
  await writeFile(path.join(f.root, 'selected', 'base.txt'), 'incoming scoped repair');
  await writeFile(path.join(f.root, 'sibling.txt'), 'private sibling file');
  git(f.root, 'add', 'selected', 'sibling.txt');
  git(f.root, '-c', 'user.name=P00 test', '-c', 'user.email=p00@localhost', 'commit', '-qm', 'advance into scoped conflict');
  fullHead = git(f.root, 'rev-parse', 'HEAD');
  siblingBlob = git(f.root, 'rev-parse', fullHead + ':sibling.txt');

  const result = await ownerResume(f.host, f.panelResume);
  assert.equal(result.ok, true, [result.code, result.repairStage, prompts.length].join(' '));
  assert.equal(result.json.workspaceRepaired, true);
  assert.equal(f.observed.resumeCalls, 1);
  assert.deepEqual(prompts, [prior.binding.sessionId]);
  assert.equal(await readFile(path.join(prior.target, 'retained.txt'), 'utf8'), 'keep scoped local work');
  assert.equal(git(prior.target, 'show', 'HEAD:base.txt'), 'incoming scoped repair');
});

test('failed resume repair stops the retained transport and keeps its checkout recoverable', async t => {
  const f = await fixture(t, { isolated: true, keepCheckout: true, repairPrompt: async request => {
    assert.ok(request.text.startsWith('Workspace repair only.'));
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: request.jobId,
      messages: [{ actor: 'agent', messageId: 'failed-resume-repair', text: 'No workspace changes were made.' }] };
  } });
  const prior = (await f.store.read({ childId: f.prior.childId })).child;
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  await writeFile(path.join(prior.target, 'failed-resume.txt'), 'original retained work\n');
  await writeFile(path.join(f.root, 'failed-resume.txt'), 'incoming source\n');
  git(f.root, 'add', 'failed-resume.txt');
  git(f.root, '-c', 'user.name=P00 test', '-c', 'user.email=p00@localhost', 'commit', '-qm', 'advance to conflict');
  const head = git(f.root, 'rev-parse', 'HEAD');

  const outcome = await ownerResume(f.host, f.panelResume);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 'workspace_repair_held');
  assert.equal(outcome.status, 'failed');
  const held = (await f.store.read({ childId: prior.childId })).child;
  assert.equal(held.binding.sessionId, prior.binding.sessionId);
  assert.equal(held.resumeState, undefined);
  const ledger = createChildTransferLedger({ rootDir: f.rootDir });
  const key = { parentTaskId: prior.parentTaskId, creatorChildId: prior.childId, worktreePath: prior.target };
  const lock = await ledger.readCheckoutOwnership(key);
  assert.equal(lock.workspaceRepair.state, 'held');
  assert.ok(lock.workspaceRepair.evidence.backup);
  assert.equal(await readFile(path.join(prior.target, 'failed-resume.txt'), 'utf8'), 'original retained work\n');

  await rename(path.join(prior.target, 'failed-resume.txt'), path.join(prior.target, 'saved-resume.txt'));
  git(prior.target, 'merge', '--ff-only', head);
  const retry = await ownerResume(f.host, f.panelResume);
  assert.equal(retry.ok, true, retry.error ?? retry.code);
  assert.equal(retry.json.promptFree, true);
  assert.equal(f.observed.prompts, 1);
  assert.equal((await ledger.readCheckoutOwnership(key)).workspaceRepair.state, 'verified');
});

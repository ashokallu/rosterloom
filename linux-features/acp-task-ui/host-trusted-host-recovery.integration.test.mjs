import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { loadProjectCouncilDefaults } from './host-council-defaults.mjs';
import { dispatchNative } from './host-native-dispatch.mjs';
import { createTrustedHostActiveRegistry, createTrustedHostRoutes, trustedWorkspaceIdentity } from './host-trusted-host-access.mjs';
import { createHostRetainedRuntime, createTrustedHostTransportForSelection } from './host-trusted-host-launch.mjs';
import { createTrustedHostScopeManager } from './host-trusted-host-scopes.mjs';
import { confirmTrustedHostScopeRetired } from './host-runtime.mjs';
import { writerBindingFingerprint } from './host-writer-release-producer.mjs';
import { createAgyReadOnlyAdapter, canAgySessionSidecarRelocate, createAgySessionSidecarRelocatedCwdVerifier, probeAgyHostModelOptions } from './host-agy-adapter.mjs';
import { AGY_ROLE_ID, agyCredentialHome } from './host-agy-runtime.mjs';
import { createIsolatedWorktree } from './host-isolated-worktree.mjs';
import { RECONCILIATION_PROGRESS } from './host-reconciliation-progress.mjs';
import { beforeTransportRefusal } from './host-catalog-lease.mjs';
import { isSettledRetainedProviderFailure, storedClaudeUsageLimitNotice } from './host-recovery-policy.mjs';

const { coreIngress, mcpIngress, observeMcpSource } = createRequire(import.meta.url)('./host-native-origin.js');

const missingModes = ['missing', 'missing-live', 'missing-pending', 'missing-uncertain', 'missing-unsettled', 'missing-replaced',
  'missing-branch', 'missing-authority', 'missing-unsupported', 'missing-parent',
  'missing-relocate', 'missing-relocate-live', 'missing-relocate-unsupported'];
for (const failureForm of ['returned', 'thrown', 'owned-redrain', 'startup-redrain', 'cancel-before-retry', 'shutdown-open', 'binding-fail', 'unchanged-steer', 'unrelated-steer', 'changed-steer', 'isolated-writer', 'isolated-writer-auto', 'isolated-writer-precontact', 'isolated-writer-steer', 'isolated-writer-drain',
  ...missingModes.map(mode => 'isolated-writer-' + mode)])
for (const cwdMode of failureForm.startsWith('isolated-writer-missing-') ? ['workspace']
  : failureForm.startsWith('isolated-writer') ? ['workspace', 'fixed'] : ['fixed'])
test(`a ${failureForm} scoped transport failure (${cwdMode} cwd) never replays its prompt`, async t => {
  const isolatedWriter = failureForm.startsWith('isolated-writer');
  const missing = failureForm.startsWith('isolated-writer-missing') ? failureForm.slice('isolated-writer-'.length) : null;
  const relocate = missing?.startsWith('missing-relocate');
  const agentKind = isolatedWriter ? 'agy' : 'test-agent';
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-recovery-'));
  execFileSync('git', ['init', '-q', root]);
  if (isolatedWriter) {
    await writeFile(path.join(root, 'fixture.txt'), 'original\n');
    execFileSync('git', ['-C', root, 'add', 'fixture.txt']);
    execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-qm', 'fixture']);
  }
  const rootDir = path.join(root, 'state');
  const scopes = await createTrustedHostScopeManager({ rootDir });
  if (!scopes) { t.skip('a systemd user manager is unavailable'); await rm(root, { recursive: true, force: true }); return; }
  const executable = await realpath(process.execPath);
  const runtime = await createHostRetainedRuntime({ routeId: 'test-host', agentKind,
    modelId: 'test-model', effortId: 'high', command: executable,
    args: ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()'], cwd: root,
    ...(isolatedWriter && cwdMode === 'workspace' ? { cwdMode: 'workspace' } : {}),
    env: { PATH: '/usr/bin:/bin', HOME: root },
    executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
    dependencyClosureDigest: 'a'.repeat(64), authorizedUid: process.getuid(), expiresAt: Date.now() + 60_000 });
  assert.equal(runtime.ok, true, runtime.reason);
  const routes = createTrustedHostRoutes();
  routes.register(agentKind, { routeId: 'test-host', runtimeDigest: runtime.runtime.runtimeDigest,
    runtimeDescriptor: runtime.runtime, accessModes: ['trusted-full-host'], launchReady: true });
  const models = [{ id: 'test-model', label: 'Test', effortOptions: [{ id: 'high', label: 'High' }] },
    { id: 'other-model', label: 'Other', effortOptions: [{ id: 'high', label: 'High' }] }];
  const config = { kind: agentKind, modelId: 'test-model', effortId: 'high',
    catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex'), runtimeRevision: 'b'.repeat(64),
    ...(isolatedWriter ? { targetMode: 'isolated-worktree' } : {}) };
  const scheduled = [];
  const clock = { now: Date.now, random: () => 0,
    schedule(fn, delay) { const item = { fn, delay }; scheduled.push(item); return item; },
    cancel(item) { const index = scheduled.indexOf(item); if (index >= 0) scheduled.splice(index, 1); } };
  const hostScopes = failureForm === 'binding-fail'
    ? { ...scopes, attachBinding: async () => { throw Error('scope binding write failed'); } } : scopes;
  const registry = createTrustedHostActiveRegistry();
  let firstDrain = true;
  const launchScopes = ['owned-redrain', 'startup-redrain'].includes(failureForm) ? { ...scopes, async drain(handle) {
    if (firstDrain) { firstDrain = false; return null; }
    return scopes.drain(handle);
  } } : scopes;
  let overlappingWriter = false;
  const makeHost = () => createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore,
    trustedHostRoutes: routes, trustedHostScopes: hostScopes, automaticResumeClock: clock,
    confirmTrustedHostScopeRetired: (childId, proof, settings) => confirmTrustedHostScopeRetired(registry, childId, proof, settings),
    trustedHostOwnedGroupEmpty: childId => !overlappingWriter && !registry.list().some(entry => entry.sessionId === childId),
    trustedHostOwnedGroupsEmpty: () => true });
  let host = makeHost();
  const transports = new Map();
  let starts = 0, resumes = 0, prompts = 0;
  let refreshNotice, resumeTarget;
  const role = { admittedBy: 'fixture', roleId: 'fixture', evidence: 'provider-free test' };
  async function open({ childId, trustedHost, target, targetMode, sessionId = 'fixture-provider-session' }) {
    const started = await createTrustedHostTransportForSelection({ selection: trustedHost.selection,
      resolveCurrentSelection: trustedHost.resolveCurrentSelection, routes, sessionId: childId,
      ...(isolatedWriter ? { workspaceClaim: { root: target, targetMode } } : {}),
      StdioJsonRpcTransport, scopeManager: launchScopes, activeRegistry: registry, readyTimeoutMs: 5_000,
      resumeAttemptId: trustedHost.resumeAttemptId });
    assert.equal(started.ok, true, started.reason);
    transports.set(childId, started.transport);
    if (failureForm === 'startup-redrain') {
      started.transport.close();
      assert.equal((await started.transport.reap()).status, 'UNPROVEN');
      assert.equal(registry.list().some(entry => entry.sessionId === childId && entry.state === 'cleanup-unconfirmed'), true);
      throw Object.assign(Error('fixture session creation failed'), { code: 'TRANSPORT_WRITE_FAILED' });
    }
    return { sessionId, connectionId: `fixture-connection-${++starts}`, jobId: `fixture-job-${starts}`,
      provider: agentKind, model: 'test-model', accessMode: 'trusted-full-host' };
  }
  const adapter = { kind: agentKind, label: 'Test', admission: role, readOnlyRole: role,
    resumeReconstructedWorkspace: missing !== null && missing !== 'missing-unsupported',
    resumeRelocatedWorkspace: relocate && missing !== 'missing-relocate-unsupported',
    trustedHost: true, worktreeRole: role, trustedHostTargetModes: ['read-only', 'isolated-worktree'],
    readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeRevision: config.runtimeRevision,
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: root }),
    createSession: open,
    resumeSession: async options => {
      resumes++;
      refreshNotice = options.assignment?.workspaceRefresh;
      resumeTarget = options.target;
      const session = await open(options);
      if (failureForm === 'isolated-writer-drain' && resumes === 1) {
        const transport = transports.get(options.childId);
        transport.close();
        assert.equal((await transport.reap()).status, 'CONFIRMED_EMPTY');
        throw Error('fixture transport stopped before the resume result was observed');
      }
      return {
        ...session,
        resumed: true,
        resumedFromSessionId: options.sessionId,
        ...(options.relocatedWorkspace ? {
          relocatedCwdProof: {
            proven: true,
            observedPath: options.target,
            observedRootIdentity: options.relocatedWorkspace.expectedRootIdentity ?? null,
            previousPath: options.relocatedWorkspace.previousPath ?? null,
            source: 'fixture-probe',
          },
        } : {}),
      };
    },
    sendMessage: async ({ childId, target }) => {
      prompts++;
      if (isolatedWriter) await writeFile(path.join(target, 'fixture.txt'), 'retained work\n');
      const transport = transports.get(childId);
      transport.close(); await transport.reap();
      if (failureForm === 'isolated-writer-drain' || missing)
        return { messages: [], turnComplete: true, sessionClosed: true, cleanupComplete: true };
      if (failureForm === 'thrown' || failureForm === 'owned-redrain')
        throw Object.assign(new Error('fixture write failed'), { code: 'TRANSPORT_WRITE_FAILED' });
      return { messages: [], turnComplete: false, sessionClosed: true, cleanupComplete: false,
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_WRITE_FAILED' } };
    },
    cancel: async ({ childId, jobId }) => { const transport = transports.get(childId); transport?.close();
      await transport?.reap(); return { cancelled: false, reconciled: false, jobId, descendants: [] }; },
    shutdown: async () => { for (const transport of transports.values()) { transport.close(); await transport.reap(); }
      return { confirmedEmpty: true }; },
  };
  host.registerAgentAdapter(adapter);
  t.after(async () => { try { await host.shutdown(); } catch {} await rm(root, { recursive: true, force: true }); });
  const selection = { conversationId: 'fixture-parent', projectRoot: root, agentKinds: [agentKind],
    agentConfigs: [config], diagnostics: [],
    ...(isolatedWriter ? { trustedHosts: [{ agentKind, modelId: 'test-model',
      effortId: 'high', accessMode: 'trusted-full-host', routeId: 'test-host' }] } :
      { trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-host' } }) };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal((await host.grantCommit({ ...selection, threadId: 'fixture-parent', turnId: 'fixture-turn',
    intentId: prepared.json.intentId })).ok, true);
  const request = { conversationId: 'fixture-parent', agentKind,
    agentConfig: config, targetMode: isolatedWriter ? 'isolated-worktree' : 'read-only',
    ...(isolatedWriter ? { sourceCheckout: root } : { projectRoot: root }),
    message: 'this prompt may have been delivered' };
  const direct = await host.commitOwnerDirectSend(request);
  assert.equal(direct.ok, true, direct.error);
  const failed = await host.send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
  if (missing) {
    assert.equal(failed.ok, true, failed.code);
    const childId = failed.json.childId;
    const store = createChildTaskStore({ rootDir });
    const before = (await store.read({ childId })).child;
    const originalPath = before.worktree.path;
    assert.equal(originalPath, path.join(root, 'tmp', 'worktrees', childId));
    assert.equal(await readFile(path.join(originalPath, 'fixture.txt'), 'utf8'), 'retained work\n');
    await host.shutdown();
    host = makeHost();
    host.registerAgentAdapter(adapter);
    const { mkdir, lstat, stat } = await import('node:fs/promises');
    let oldStat, oldHead, authorizedHead;
    if (relocate) {
      const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
      git(originalPath, 'switch', '-q', '-c', 'checkout-branch-drift');
      oldHead = git(originalPath, 'rev-parse', 'HEAD');
      git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit', '--allow-empty', '-qm', 'authorized project advance');
      authorizedHead = git(root, 'rev-parse', 'HEAD');
      oldStat = (await stat(originalPath)).ino;
      overlappingWriter = missing === 'missing-relocate-live';
      await store.setWorktreeState({ childId, lifecycleState: 'invalid' });
      const preflight = await host.read({ conversationId: request.conversationId, childId, resumePreflight: true });
      assert.equal(preflight.json?.child?.workspaceReconstructionAvailable === true, missing !== 'missing-relocate-unsupported');
    } else {
      await rm(originalPath, { recursive: true });
    }
    if (missing === 'missing-replaced') {
      await mkdir(originalPath);
      await writeFile(path.join(originalPath, 'keep.txt'), 'foreign directory');
    } else if (missing === 'missing-pending') {
      const queue = path.join(rootDir, 'follow-up-queues', childId);
      await mkdir(queue, { recursive: true });
      await writeFile(path.join(queue, 'pending.json'), JSON.stringify({ state: 'failed', delivery: 'uncertain' }));
    } else if (missing === 'missing-uncertain') {
      const messageId = 'fixture-uncertain-message';
      await store.appendMessage({ childId, messageId, actor: 'user', text: 'Fixture-only uncertain prompt' });
      await store.recordActivity({ childId, messageId, stage: 'failed-unconfirmed' });
    } else if (missing === 'missing-unsettled') {
      const attempt = await store.claimResume({ childId, parentTaskId: before.parentTaskId,
        sessionHomeChildId: childId, expectedBinding: before.binding, actor: 'user', text: '' });
      await store.markResumeContact({ childId, attemptId: attempt.attemptId });
    } else if (missing === 'missing-branch') {
      execFileSync('git', ['-C', root, 'switch', '-q', '-c', 'unapproved-branch']);
    } else if (missing === 'missing-live') {
      overlappingWriter = true;
    } else if (missing === 'missing-parent') {
      await rm(path.dirname(originalPath), { recursive: true });
    }
    if (missing === 'missing') {
      const check = await host.read({ conversationId: request.conversationId, childId, resumePreflight: true });
      assert.equal(check.json?.child?.workspaceReconstructionAvailable, true, check.code);
      assert.equal(check.json?.child?.recoveryDecision?.actions?.resume?.allowed, true);
      await assert.rejects(() => lstat(originalPath), { code: 'ENOENT' });
    }
    const resume = { ...request, resumeChildId: childId, message: '',
      ...(missing === 'missing-authority' ? { sourceCheckout: path.join(root, 'other') } : {}) };
    const approval = await host.commitOwnerDirectSend(resume);
    const reopened = approval.ok ? await host.send({ ...resume, ownerDirectToken: approval.json.ownerDirectToken }) : approval;
    if (relocate) {
      const after = (await store.read({ childId })).child;
      if (missing === 'missing-relocate') {
        assert.equal(reopened.ok, true, reopened.code);
        assert.equal(reopened.json.workspaceReconstructed, true);
        assert.equal(after.binding.sessionId, before.binding.sessionId);
        assert.notEqual(after.worktree.path, originalPath);
        assert.equal(after.target, resumeTarget);
        assert.equal(after.worktree.baseHead, authorizedHead);
        const ledger = createChildTransferLedger({ rootDir });
        const oldLock = await ledger.readCheckoutOwnership({ parentTaskId: before.parentTaskId,
          creatorChildId: before.worktree.creatorChildId ?? childId, worktreePath: originalPath });
        const newLock = await ledger.readCheckoutOwnership({ parentTaskId: after.parentTaskId,
          creatorChildId: after.worktree.creatorChildId, worktreePath: resumeTarget });
        assert.notEqual(newLock.key, oldLock.key);
        assert.equal(newLock.writerBinding.provider.sessionId, oldLock.writerBinding.provider.sessionId);
        assert.equal(newLock.writerBinding.provider.connectionId, after.binding.connectionId);
        assert.equal(oldLock.writerBinding.provider.connectionId, before.binding.connectionId);
        assert.equal(reopened.json.workspaceMigrated, true);
        assert.equal(reopened.json.workspaceMigratedCount, 1);
        assert.equal(after.worktree.relocatedFromPath, originalPath);
        assert.equal(after.worktree.relocationMigratedCount, 1);
        assert.match(after.worktree.relocationMigrationDigest ?? '', /^[a-f0-9]{64}$/);
        assert.equal(newLock.relocatedFrom?.worktreePath, originalPath);
        assert.equal(newLock.relocatedFrom?.migrationDigest, after.worktree.relocationMigrationDigest);
        assert.equal(await readFile(path.join(resumeTarget, 'fixture.txt'), 'utf8'), 'retained work\n');
        assert.equal(refreshNotice?.baseCommit, authorizedHead);
        assert.match(refreshNotice?.message, /left intact/);
        assert.equal(resumes, 1);
        assert.equal(starts, 2);
      } else {
        assert.equal(reopened.ok, false);
        assert.equal(reopened.code, missing === 'missing-relocate-live'
          ? 'resume_workspace_writer_unsettled' : 'resume_policy_rejected');
        assert.equal(after.worktree.path, originalPath);
        assert.equal(resumes, 0);
      }
      assert.equal((await stat(originalPath)).ino, oldStat);
      assert.equal(execFileSync('git', ['-C', originalPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), oldHead);
      assert.equal(execFileSync('git', ['-C', originalPath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        'checkout-branch-drift');
      assert.equal(await readFile(path.join(originalPath, 'fixture.txt'), 'utf8'), 'retained work\n');
    } else if (missing === 'missing') {
      assert.equal(reopened.ok, true, reopened.code);
      assert.equal(reopened.json.workspaceReconstructed, true);
      const after = (await store.read({ childId })).child;
      assert.equal(after.binding.sessionId, before.binding.sessionId);
      assert.equal(after.worktree.path, originalPath);
      assert.equal(after.worktree.baseHead, before.worktree.baseHead);
      assert.ok(after.worktree.ownerEpoch > before.worktree.ownerEpoch);
      assert.equal(await readFile(path.join(originalPath, 'fixture.txt'), 'utf8'), 'original\n');
      assert.equal(execFileSync('git', ['-C', originalPath, 'log', '-1', '--format=%H'], { encoding: 'utf8' }).trim(),
        before.worktree.baseHead);
      assert.equal(refreshNotice?.baseCommit, before.worktree.baseHead);
      assert.match(refreshNotice?.message, /uncommitted edits/);
      assert.equal(resumes, 1);
      assert.equal(starts, 2, 'initial start plus exact resume with no replacement session');
    } else {
      assert.equal(reopened.ok, false);
      assert.equal(reopened.code, {
        'missing-live': 'resume_workspace_writer_unsettled',
        'missing-pending': 'resume_workspace_pending_messages',
        'missing-uncertain': 'resume_workspace_delivery_unverified',
        'missing-unsettled': 'resume_reconciliation_required',
        'missing-replaced': 'resume_policy_rejected',
        'missing-branch': 'resume_workspace_reconstruction_unverified',
        'missing-authority': 'resume_tuple_mismatch',
        'missing-unsupported': 'resume_workspace_reconstruction_unsupported',
        'missing-parent': 'resume_policy_rejected',
      }[missing]);
      assert.equal(resumes, 0);
      if (missing === 'missing-replaced') assert.equal(await readFile(path.join(originalPath, 'keep.txt'), 'utf8'), 'foreign directory');
      else await assert.rejects(() => lstat(originalPath), { code: 'ENOENT' });
    }
    assert.equal(prompts, 1);
    return;
  }
  if (failureForm === 'isolated-writer-drain') {
    assert.equal(failed.ok, true, failed.code);
    const childId = failed.json.childId;
    const before = (await createChildTaskStore({ rootDir }).read({ childId })).child;
    await host.shutdown();
    host = makeHost();
    host.registerAgentAdapter(adapter);
    const resume = { ...request, resumeChildId: childId, message: '' };
    const tryResume = async () => {
      const approval = await host.commitOwnerDirectSend(resume);
      return approval.ok ? host.send({ ...resume, ownerDirectToken: approval.json.ownerDirectToken }) : approval;
    };
    const interrupted = await tryResume();
    assert.equal(interrupted.reconciliationReason, 'attempt-drained-reopen-pending', interrupted.code);
    const recovered = await tryResume();
    assert.equal(recovered.code, 'resume_recovered_retry', recovered.reconciliationReason);
    assert.equal(resumes, 1);
    const reopened = await tryResume();
    assert.equal(reopened.ok, true, reopened.code);
    const after = (await createChildTaskStore({ rootDir }).read({ childId })).child;
    assert.equal(after.binding.sessionId, before.binding.sessionId);
    assert.equal(after.worktree.path, before.worktree.path);
    assert.equal(resumes, 2);
    assert.equal(prompts, 1);
    return;
  }
  assert.equal(failed.ok, false);
  assert.ok(failed.childId, failed.error);
  if (failureForm === 'startup-redrain') {
    assert.equal(prompts, 0, 'a failed startup never sends a provider prompt');
    assert.equal(scheduled.length, 0, 'a session without a binding is not auto-resumed');
    assert.equal(registry.list().length, 0, 'a second scope check releases the startup lease');
    const saved = (await createChildTaskStore({ rootDir }).read({ childId: failed.childId })).child;
    assert.equal(saved.binding, undefined);
    return;
  }
  if (failureForm === 'binding-fail') {
    assert.match(failed.error, /binding could not be persisted/);
    assert.equal(prompts, 0, 'a binding write failure stops before any provider prompt');
    assert.equal(scheduled.length, 0);
    return;
  }
  if (failureForm !== 'thrown' && failureForm !== 'owned-redrain') {
    assert.equal(failed.status, 'failed');
    assert.equal(scheduled.length, 1, 'confirmed scope cleanup schedules recovery');
    assert.equal(scheduled[0].delay, 30_000);
    if (failureForm === 'cancel-before-retry') {
      const cancelled = await host.cancel({ conversationId: 'fixture-parent', childId: failed.childId });
      assert.equal(cancelled.ok, true, cancelled.error);
      assert.equal(cancelled.json.automaticResumeStopped, true);
      assert.equal(scheduled.length, 0);
      assert.equal(resumes, 0);
      assert.equal(prompts, 1);
      return;
    }
    if (failureForm === 'unchanged-steer' || failureForm === 'unrelated-steer' || failureForm === 'changed-steer' || failureForm === 'isolated-writer-steer') {
      const hostChoice = modelId => ({ agentKind, modelId, effortId: 'high',
        accessMode: 'trusted-full-host', routeId: 'test-host' });
      const choice = failureForm === 'unchanged-steer' ? selection : ['unrelated-steer', 'isolated-writer-steer'].includes(failureForm) ?
        { ...selection, agentConfigs: [config, { ...config, modelId: 'other-model' }], trustedHost: null,
          trustedHosts: [hostChoice('test-model'), hostChoice('other-model')] } : { ...selection, trustedHost: null };
      const steered = await host.prepareGrant(choice);
      assert.equal(steered.ok, true, steered.error);
      const updated = await host.grantCommit({ ...choice, threadId: 'fixture-parent', turnId: 'fixture-turn',
        intentId: steered.json.intentId });
      assert.equal(updated.ok, true, updated.error);
    }
    if (failureForm === 'isolated-writer' || failureForm === 'isolated-writer-precontact') {
      const before = (await createChildTaskStore({ rootDir }).read({ childId: failed.childId })).child;
      assert.equal(before.status, 'failed', `before resume: ${before.recoveryFence?.reason}; ${before.progress?.title}; ${failed.error}`);
      if (failureForm === 'isolated-writer-precontact')
        await createChildTaskStore({ rootDir }).claimResume({ childId: failed.childId, parentTaskId: before.parentTaskId,
          sessionHomeChildId: before.sessionHomeChildId ?? before.resumedFromChildId ?? failed.childId,
          expectedBinding: before.binding, actor: 'user', text: '' });
      const resume = { ...request, message: '', resumeChildId: failed.childId };
      const approval = await host.commitOwnerDirectSend(resume);
      assert.equal(approval.ok, true, approval.error);
      const resumed = await host.send({ ...resume, ownerDirectToken: approval.json.ownerDirectToken });
      assert.equal(resumed.ok, true, resumed.error);
    } else await scheduled.shift().fn();
  } else {
    assert.equal(failed.status, 'reconciliation-required');
    const held = (await createChildTaskStore({ rootDir }).read({ childId: failed.childId })).child;
    assert.equal(held.status, 'failed');
    const markerPreflight = await host.read({ conversationId: 'fixture-parent', childId: failed.childId, resumePreflight: true });
    assert.equal(markerPreflight.json?.child?.status, held.recoveryFence ? 'reconciliation-required' : 'failed');
    assert.equal(markerPreflight.json?.child?.resumeUnavailable, undefined,
      'the in-process cleanup-only hold reaches the proof gate');
    assert.equal(resumes, 0);
    assert.equal(prompts, 1);
    const heldAfterCheck = (await createChildTaskStore({ rootDir }).read({ childId: failed.childId })).child;
    assert.equal(heldAfterCheck.status, 'failed');
    assert.deepEqual(heldAfterCheck.recoveryFence, held.recoveryFence,
      'preflight must preserve the recorded recovery evidence');
    assert.equal(scheduled.length, 1, 'a recorded transport exception schedules prompt-free recovery');
    await scheduled.shift().fn();
  }
  const child = (await host.read({ conversationId: 'fixture-parent', childId: failed.childId })).json.child;
  if (failureForm === 'changed-steer') {
    assert.equal(child.status, 'failed');
    assert.equal(child.automaticResume.status, 'held');
    assert.equal(resumes, 0, 'a real access change must still prevent recovery');
    assert.equal(prompts, 1, 'the uncertain prompt must not be replayed');
    return;
  }
  assert.equal(child.status, 'running', `automatic resume ${child.automaticResume?.status}: ${child.automaticResume?.reason}; resumes=${resumes}; fence=${child.recoveryFence?.reason}; diagnostics=${child.lastError ?? child.terminalSummary?.reason}`);
  if (!['isolated-writer', 'isolated-writer-precontact'].includes(failureForm)) assert.equal(child.automaticResume.status, 'recovered');
  assert.equal(resumes, 1);
  assert.equal(prompts, 1, 'the uncertain prompt must not be replayed');
  assert.equal(starts, 2);
  if (isolatedWriter)
    assert.equal(await readFile(path.join(child.worktree.path, 'fixture.txt'), 'utf8'), 'retained work\n');
  if (failureForm === 'shutdown-open') {
    const stopped = await host.shutdown();
    assert.equal(stopped.confirmedEmpty, true);
    const saved = (await createChildTaskStore({ rootDir }).read({ childId: failed.childId })).child;
    assert.equal(saved.status, 'failed');
    assert.equal(saved.recoveryFence, undefined);
    assert.equal(prompts, 1);
    return;
  }
  const cancelled = await host.cancel({ conversationId: 'fixture-parent', childId: failed.childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  if (cancelled.json.status === 'reconciliation-required') {
    assert.equal(cancelled.json.closedAndFenced, true);
    assert.equal(cancelled.json.resumeAuthorized, false);
  } else {
    assert.equal(cancelled.json.status, 'cancelled');
  }
  assert.equal(cancelled.json.transportEmpty, true);
  assert.notEqual(cancelled.json.providerCancellationConfirmed, true);
  assert.equal(scheduled.length, 0, 'an owner cancellation must not schedule automatic resume');
  assert.equal(resumes, 1);
});

for (const scenario of ['running', 'cleanup-hold', 'other-hold', 'output-hold', 'runtime-upgraded'])
test(`after a host crash, scoped recovery handles ${scenario} without replaying a prompt`, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-host-restart-'));
  execFileSync('git', ['init', '-q', root]);
  const rootDir = path.join(root, 'state');
  const scopes = await createTrustedHostScopeManager({ rootDir });
  if (!scopes) { t.skip('a systemd user manager is unavailable'); await rm(root, { recursive: true, force: true }); return; }
  const featureDir = path.dirname(new URL(import.meta.url).pathname);
  const scopeUrl = pathToFileURL(path.join(featureDir, 'host-trusted-host-scopes.mjs')).href;
  const storeUrl = pathToFileURL(path.join(featureDir, 'child-task-store-v2.mjs')).href;
  const accessUrl = pathToFileURL(path.join(featureDir, 'host-trusted-host-access.mjs')).href;
  const marker = path.join(root, 'fixture-ready');
  const ownerScript = `
    import {spawn} from 'node:child_process';
    import {writeFile} from 'node:fs/promises';
    import {createTrustedHostScopeManager} from ${JSON.stringify(scopeUrl)};
    import {createChildTaskStore} from ${JSON.stringify(storeUrl)};
    import {trustedWorkspaceIdentity} from ${JSON.stringify(accessUrl)};
    const rootDir=${JSON.stringify(rootDir)}, marker=${JSON.stringify(marker)};
    const store=createChildTaskStore({rootDir});
    const child=await store.create({parentTaskId:'restart-parent',agentKind:'test-agent',targetMode:'read-only',
      accessMode:'trusted-full-host',target:${JSON.stringify(root)},projectRoot:${JSON.stringify(root)},
      trustedWorkspaceIdentity:trustedWorkspaceIdentity(${JSON.stringify(root)}),
      modelId:'test-model',effortId:'high',catalogRevision:'a'.repeat(64),runtimeRevision:'b'.repeat(64),
      actor:'codex',text:'delivery is uncertain'});
    const binding={sessionId:'fixture-provider-session',connectionId:'fixture-connection',provider:'test-agent',model:'test-model'};
    await store.setBinding({childId:child.childId,...binding});
    await store.setStatus({childId:child.childId,status:'running'});
    const manager=await createTrustedHostScopeManager({rootDir});const scope=await manager.prepare(child.childId);
    await manager.markSpawnPossible(scope);
    const code='const {spawn}=require("node:child_process");spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{detached:true,stdio:"ignore"});setInterval(()=>{},1000)';
    const proc=spawn(scope.run,[...scope.args,process.execPath,'-e',code],{env:{...process.env,...scope.env},detached:true,stdio:'ignore'});
    await manager.bind(scope,proc.pid);await manager.attachBinding(child.childId,binding);
    const scenario=${JSON.stringify(scenario)};
    if (scenario==='cleanup-hold') await store.fenceInProcessReconciliation({childId:child.childId,reason:'TRUSTED_HOST_SCOPE_CLEANUP'});
    if (scenario==='other-hold') {
      await store.fenceInProcessReconciliation({childId:child.childId});
      await store.fenceInProcessReconciliation({childId:child.childId,reason:'TRUSTED_HOST_SCOPE_CLEANUP'});
    }
    if (scenario==='output-hold') await store.holdUnexpectedOutput({childId:child.childId});
    await writeFile(marker,JSON.stringify({childId:child.childId}));setInterval(()=>{},1000);
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', ownerScript], { stdio: ['ignore', 'ignore', 'pipe'] });
  let ownerError = '';
  owner.stderr.on('data', chunk => { ownerError += chunk.toString(); });
  let childId = null;
  t.after(async () => {
    try { owner.kill('SIGKILL'); } catch {}
    if (childId) try { await scopes.recover(childId); } catch {}
    await rm(root, { recursive: true, force: true });
  });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && childId === null && owner.exitCode === null) {
    try { childId = JSON.parse(await readFile(marker, 'utf8')).childId; }
    catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  assert.ok(childId, `fixture owner must publish its bound process scope: ${ownerError.replace(/ct_[0-9a-f]+/gu, '[child]')}`);
  owner.kill('SIGKILL');
  await new Promise(resolve => owner.once('exit', resolve));
  const existingStore = createChildTaskStore({ rootDir });
  const before = (await existingStore.read({ childId })).child;
  const proof = await scopes.recover(childId);
  assert.ok(proof?.scopeEmpty);
  await assert.rejects(existingStore.settleTrustedHostScope({ childId, parentTaskId: 'restart-parent',
    expectedHistoryHead: before.historyHead, proof: { ...proof } }), /scope proof is unavailable/u);
  await assert.rejects(existingStore.settleTrustedHostScope({ childId, parentTaskId: 'other-parent',
    expectedHistoryHead: before.historyHead, proof }), /session changed/u);
  await assert.rejects(existingStore.settleTrustedHostScope({ childId, parentTaskId: 'restart-parent',
    expectedHistoryHead: { ...before.historyHead, seq: before.historyHead.seq + 1 }, proof }), /session changed/u);
  const models = [{ id: 'test-model', label: 'Test', effortOptions: [{ id: 'high', label: 'High' }] }];
  const config = { kind: 'test-agent', modelId: 'test-model', effortId: 'high',
    catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex'), runtimeRevision: 'b'.repeat(64) };
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', { routeId: 'test-host', runtimeDigest: 'a'.repeat(64),
    runtimeDescriptor: { runtimeDigest: 'a'.repeat(64) }, accessModes: ['trusted-full-host'], launchReady: true });
  const upgraded = scenario === 'runtime-upgraded';
  const currentRevision = upgraded ? 'd'.repeat(64) : config.runtimeRevision;
  const upgradedDigest = 'e'.repeat(64);
  let refreshes = 0;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, trustedHostRoutes: routes,
    trustedHostScopes: scopes,
      canConfirmTrustedHostScopeRetired: (id, proof) => id === childId && proof.childId === id && proof.scopeEmpty === true && !resumedProcess,
    refreshTrustedHostRouteForResume: async (kind, projectRoot) => {
      refreshes++;
      assert.equal(kind, before.agentKind);
      assert.equal(projectRoot, root);
      const [route] = routes.list();
      routes.register(kind, { ...route, replace: true, runtimeDigest: upgradedDigest,
        runtimeDescriptor: { runtimeDigest: upgradedDigest } });
      return { ok: true };
    } });
  let resumes = 0, prompts = 0, resumedScope = null, resumedProcess = null;
  const role = { admittedBy: 'fixture', roleId: 'fixture', evidence: 'provider-free test' };
  host.registerAgentAdapter({ kind: 'test-agent', label: 'Test', admission: role, readOnlyRole: role, trustedHost: true,
    readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeRevision: currentRevision,
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
    discoverModelOptions: async () => ({ refreshed: false }), resolveTarget: async () => ({ target: root }),
    createSession: async () => { throw Error('must resume the existing provider session'); },
    resumeSession: async ({ sessionId, selection, trustedHost }) => {
      resumes++;
      if (upgraded) {
        assert.equal(selection.runtimeRevision, currentRevision);
        assert.equal(trustedHost.selection.snapshot().runtimeDigest, upgradedDigest);
      }
      resumedScope = await scopes.prepare(childId);
      await scopes.markSpawnPossible(resumedScope);
      resumedProcess = spawn(resumedScope.run, [...resumedScope.args, process.execPath, '-e', 'setInterval(()=>{},1000)'],
        { env: { ...process.env, ...resumedScope.env }, detached: true, stdio: 'ignore' });
      await scopes.bind(resumedScope, resumedProcess.pid);
      return { sessionId, connectionId: 'reopened-connection',
      jobId: 'reopened-job', provider: 'test-agent', model: 'test-model', accessMode: 'trusted-full-host',
      resumed: true, resumedFromSessionId: sessionId }; },
    sendMessage: async () => { prompts++; throw Error('uncertain prompt must not be replayed'); },
    cancel: async ({ jobId }) => ({ cancelled: false, reconciled: false, jobId, descendants: [] }),
    shutdown: async () => {
      if (resumedScope) await scopes.drain(resumedScope);
      if (resumedProcess) try { resumedProcess.kill('SIGKILL'); } catch {}
      return { confirmedEmpty: true };
    },
  });
  t.after(() => host.shutdown().catch(() => {}));
  if (!upgraded) {
    const selection = { conversationId: 'restart-parent', projectRoot: root, agentKinds: ['test-agent'],
      agentConfigs: [config], diagnostics: [], trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-host' } };
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    assert.equal((await host.grantCommit({ ...selection, threadId: 'restart-parent', turnId: 'restart-turn',
      intentId: prepared.json.intentId })).ok, true);
  }
  const request = { conversationId: 'restart-parent', projectRoot: root, agentKind: 'test-agent',
    agentConfig: upgraded ? { ...config, runtimeRevision: currentRevision } : config,
    targetMode: 'read-only', resumeChildId: childId, message: '' };
  const ordinary = await host.read({ conversationId: request.conversationId, childId });
  assert.equal(ordinary.json?.child?.status, before.status);
  const checked = await host.read({ conversationId: request.conversationId, childId, resumePreflight: true });
  assert.equal(checked.json?.child?.status, "reconciliation-required");
  assert.equal(checked.json?.child?.recoveryFence?.reason, before.recoveryFence?.reason);
  assert.equal(checked.json?.child?.outputReconciliation?.reason, before.outputReconciliation?.reason);
  const expectBlocked = scenario === 'other-hold' || scenario === 'output-hold';
  assert.equal(checked.json?.child?.resumeUnavailable === true, expectBlocked,
    expectBlocked ? 'a broader hold stays blocked' : 'the cleanup-only hold reaches the proof gate');
  if (expectBlocked) assert.equal(checked.json?.child?.resumeUnavailableReason, 'reconciliation-required');
  assert.equal((await existingStore.read({ childId })).child.historyHead.hash, before.historyHead.hash);
  assert.equal(resumes, 0);
  assert.equal(prompts, 0);
  const direct = await host.commitOwnerDirectSend(request);
  assert.equal(direct.ok, true, direct.error);
  const result = await host.send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
  if (scenario === 'other-hold' || scenario === 'output-hold') {
    assert.equal(result.ok, false);
    assert.equal(result.code, 'resume_reconciliation_required');
    assert.equal(resumes, 0);
    assert.equal(prompts, 0);
    const blocked = (await createChildTaskStore({ rootDir }).read({ childId })).child;
    if (scenario === 'other-hold') assert.equal(blocked.recoveryFence.reason, 'IN_PROCESS_RECONCILIATION');
    else assert.equal(blocked.outputReconciliation.reason, 'OUTPUT_IDENTITY_MISMATCH');
    return;
  }
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.resumed, true);
  assert.equal(result.json.promptFree, true);
  assert.equal(resumes, 1);
  assert.equal(prompts, 0);
  assert.equal(refreshes, upgraded ? 1 : 0);
  const child = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.equal(child.messages.some(message => message.text === 'delivery is uncertain'), true);
  assert.equal(child.recoveryFence, undefined);
});

test('resume refreshes the trusted-host route against prior.runtimeRevision and forwards fresh readiness discovery', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'trusted-host-resume-fresh-')));
  execFileSync('git', ['init', '-q', root]);
  const rootDir = path.join(root, 'state');
  const scopes = await createTrustedHostScopeManager({ rootDir });
  if (!scopes) { await rm(root, { recursive: true, force: true }); t.skip('a systemd user manager is unavailable'); return; }
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldRev = '1'.repeat(64);
  const newRev = '2'.repeat(64);
  const executable = await realpath(process.execPath);
  const executableSha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
  const runtimeArgs = ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()'];
  const baseRuntime = { routeId: 'test-host', agentKind: 'test-agent', modelId: 'test-model', effortId: 'high',
    command: executable, args: runtimeArgs, cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root },
    executableSha256, authorizedUid: process.getuid(), expiresAt: Date.now() + 60_000 };
  const oldRuntime = await createHostRetainedRuntime({ ...baseRuntime, dependencyClosureDigest: '3'.repeat(64) });
  const newRuntime = await createHostRetainedRuntime({ ...baseRuntime, dependencyClosureDigest: '4'.repeat(64) });
  assert.equal(oldRuntime.ok, true, oldRuntime.reason);
  assert.equal(newRuntime.ok, true, newRuntime.reason);
  const oldDigest = oldRuntime.runtime.runtimeDigest;
  const newDigest = newRuntime.runtime.runtimeDigest;
  const models = [{ id: 'test-model', label: 'Test', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
  const existingStore = createChildTaskStore({ rootDir });
  let overrideRead = null;
  const hostStore = { ...existingStore };
  hostStore.read = async (args) => overrideRead === null ? existingStore.read(args) : overrideRead(args);
  const priorChild = await existingStore.create({
    parentTaskId: 'resume-fresh-parent', agentKind: 'test-agent', targetMode: 'read-only',
    accessMode: 'trusted-full-host', target: root, projectRoot: root,
    trustedWorkspaceIdentity: trustedWorkspaceIdentity(root),
    modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision: oldRev,
    actor: 'codex', text: 'initial turn',
  });
  await existingStore.setBinding({ childId: priorChild.childId, sessionId: 'prior-session',
    connectionId: 'prior-conn', provider: 'test-agent', model: 'test-model' });
  await existingStore.setStatus({ childId: priorChild.childId, status: 'failed' });
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', { routeId: 'test-host', runtimeDigest: oldDigest,
    runtimeDescriptor: oldRuntime.runtime, accessModes: ['trusted-full-host'], launchReady: true });
  const registry = createTrustedHostActiveRegistry();
  const transports = new Map();
  let installedRev = oldRev;
  let routeRefreshes = 0;
  let resumeCalls = 0;
  let prompts = 0;
  const freshChecks = [];
  const host = createAcpChildTaskHost({ rootDir, storeFactory: () => hostStore, trustedHostRoutes: routes,
    trustedHostScopes: scopes,
    confirmTrustedHostScopeRetired: (childId, proof, settings) => confirmTrustedHostScopeRetired(registry, childId, proof, settings),
    trustedHostOwnedGroupEmpty: childId => !registry.list().some(entry => entry.sessionId === childId),
    trustedHostOwnedGroupsEmpty: () => true,
    refreshTrustedHostRouteForResume: async (kind) => {
      routeRefreshes++;
      const [route] = routes.list();
      routes.register(kind, { ...route, replace: true, runtimeDigest: newDigest,
        runtimeDescriptor: newRuntime.runtime });
      return { ok: true };
    },
    afterContinueMessageAppended: async (event) => { if (afterAppendHook !== null) await afterAppendHook(event); }
  });
  const role = { admittedBy: 'fixture', roleId: 'fixture', evidence: 'provider-free test' };
  let afterAppendHook = null;
  host.registerAgentAdapter({
    kind: 'test-agent', label: 'Test', admission: role, readOnlyRole: role, trustedHost: true,
    readinessCheck: async (context) => {
      const isFresh = context?.fresh === true;
      freshChecks.push(isFresh);
      const rev = isFresh ? newRev : installedRev;
      const needsDiscovery = rev !== installedRev;
      return {
        eligible: !needsDiscovery,
        status: needsDiscovery ? 'model-discovery-required' : 'ready',
        runtimeRevision: rev, catalogRevision: needsDiscovery ? null : catalogRevision,
        runtimeIdentityVerified: true, confinementVerified: true,
        modelOptions: needsDiscovery ? [] : models,
        modelDiscovery: needsDiscovery ? null : { source: 'acp-session-config', observedAt: new Date().toISOString() },
      };
    },
    discoverModelOptions: async () => { installedRev = newRev; return { refreshed: true }; },
    resolveTarget: async () => ({ target: root }),
    createSession: async () => { throw Error('must resume existing session'); },
    resumeSession: async ({ childId, sessionId, selection, trustedHost }) => {
      resumeCalls++;
      assert.equal(selection.runtimeRevision, newRev);
      assert.equal(trustedHost.selection.snapshot().runtimeDigest, newDigest);
      const started = await createTrustedHostTransportForSelection({
        selection: trustedHost.selection, resolveCurrentSelection: trustedHost.resolveCurrentSelection,
        routes, sessionId: childId, StdioJsonRpcTransport, scopeManager: scopes,
        activeRegistry: registry, readyTimeoutMs: 5_000,
      });
      assert.equal(started.ok, true, started.reason);
      transports.set(childId, started.transport);
      return { sessionId, connectionId: 'resumed-conn', jobId: 'resumed-job', provider: 'test-agent',
        model: 'test-model', accessMode: 'trusted-full-host', resumed: true, resumedFromSessionId: sessionId };
    },
    sendMessage: async ({ childId, sessionId, jobId, text }) => {
      assert.equal(childId, priorChild.childId);
      assert.equal(sessionId, 'prior-session');
      assert.ok(jobId);
      assert.ok(typeof text === 'string' && text.length > 0);
      prompts++;
      const nextJobId = `followup-job-${prompts}`;
      return {
        messages: [{ messageId: `followup-reply-${prompts}`, actor: 'agent', text: 'follow-up accepted' }],
        turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId,
      };
    },
    cancel: async ({ childId, jobId }) => {
      const transport = transports.get(childId);
      transport?.close(); await transport?.reap(); transports.delete(childId);
      return { cancelled: false, reconciled: true, jobId, descendants: [] };
    },
    shutdown: async () => {
      for (const transport of transports.values()) { transport.close(); await transport.reap(); }
      transports.clear();
      return { confirmedEmpty: true };
    },
  });
  t.after(() => host.shutdown().catch(() => {}));
  // Even if caller supplies agentConfig with newRev (live inventory already refreshed),
  // saved prior.runtimeRevision triggers refreshTrustedHostRouteForResume cleanly.
  const request = { conversationId: 'resume-fresh-parent', projectRoot: root, agentKind: 'test-agent',
    agentConfig: { kind: 'test-agent', modelId: 'test-model', effortId: 'high',
      catalogRevision, runtimeRevision: newRev },
    targetMode: 'read-only', resumeChildId: priorChild.childId, message: '' };
  const direct = await host.commitOwnerDirectSend(request);
  assert.equal(direct.ok, true, direct.error);
  const result = await host.send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(result.ok, true, result.error);
  assert.equal(prompts, 0, 'resume must not replay a prompt');
  const currentAccess = await host.list({ conversationId: request.conversationId, grantOnly: true });
  assert.equal(currentAccess.ok, true, currentAccess.error);
  assert.equal(currentAccess.json.state, 'none');
  assert.equal(currentAccess.json.agents.length, 0, 'a resumed session is not a current turn grant');
  assert.equal(currentAccess.json.retainedSessions.length, 1);
  assert.equal(currentAccess.json.retainedSessions[0].childId, result.json.childId);
  assert.equal(currentAccess.json.retainedSessions[0].routeId, 'test-host');
  assert.equal(currentAccess.json.retainedSessions[0].targetMode, 'read-only');
  assert.equal(currentAccess.json.retainedSessions[0].projectRoot, root);
  const crossChatAccess = await host.list({ conversationId: 'other-parent', grantOnly: true });
  assert.equal(crossChatAccess.ok, true, crossChatAccess.error);
  assert.equal(crossChatAccess.json.retainedSessions.length, 0,
    'Current access is scoped to the exact chat and never lists another chat retained session');
  const crossChat = await host.sendGrantedFollowUp({
    conversationId: 'other-parent', childId: result.json.childId,
    message: 'Cross-chat follow-up must not reach the resumed session.',
  });
  assert.equal(crossChat.ok, false);
  assert.equal(crossChat.code, 'child_not_found');
  assert.equal(crossChat.delivery, 'not-dispatched');
  // Both owner actions must work after Resume and before any main Send has
  // committed a new turn grant.
  const compactBeforeGrant = await host.sendGrantedFollowUp({
    conversationId: request.conversationId,
    childId: result.json.childId,
    message: '/compact',
    compactNow: true,
  });
  assert.equal(compactBeforeGrant.ok, true, compactBeforeGrant.error);
  assert.equal(compactBeforeGrant.json.grantedFollowUp.accessMode, 'trusted-full-host');
  assert.equal(prompts, 1, 'Compact now reaches the resumed session before a main Send');
  const followUp = await host.sendGrantedFollowUp({
    conversationId: request.conversationId,
    childId: result.json.childId,
    message: "Verify the reopened session can accept a follow-up.",
  });
  assert.equal(followUp.ok, true, followUp.error);
  assert.equal(followUp.json.status, 'running');
  assert.equal(followUp.json.continued, true);
  assert.equal(followUp.json.grantedFollowUp.accessMode, 'trusted-full-host');
  assert.equal(followUp.json.grantedFollowUp.grantState, 'none');
  assert.equal(prompts, 2, 'the exact reopened session receives one follow-up');
  const persisted = (await existingStore.read({ childId: result.json.childId })).child;
  assert.equal(persisted.status, 'running');
  assert.equal(Boolean(persisted.reconciliationRequired), false);
  assert.equal(persisted.binding?.sessionId, 'prior-session');
  assert.equal(persisted.messages.at(-1)?.text, 'follow-up accepted');
  overrideRead = async (args) => {
    const record = await existingStore.read(args);
    if (args?.childId !== result.json.childId || record?.child?.binding == null) return record;
    return { ...record, child: { ...record.child, binding: { ...record.child.binding,
      sessionId: 'changed-session' } } };
  };
  try {
    const staleBinding = await host.sendGrantedFollowUp({
      conversationId: request.conversationId,
      childId: result.json.childId,
      message: 'Changed binding must not inherit retained authority.',
    });
    assert.equal(staleBinding.ok, false);
    assert.equal(staleBinding.code, 'resume_owner_route_unavailable');
    assert.equal(staleBinding.delivery, 'not-dispatched');
    assert.equal(prompts, 2, 'a changed session binding cannot inherit retained authority');
  } finally {
    overrideRead = null;
  }
  overrideRead = async (args) => {
    const record = await existingStore.read(args);
    if (args?.childId !== result.json.childId || record?.child == null) return record;
    return { ...record, child: { ...record.child, projectRoot: null, assignedWorkspace: null } };
  };
  try {
    const clearedWorkspace = await host.sendGrantedFollowUp({
      conversationId: request.conversationId,
      childId: result.json.childId,
      message: 'Cleared workspace must not inherit retained authority.',
    });
    assert.equal(clearedWorkspace.ok, false);
    assert.equal(clearedWorkspace.code, 'resume_owner_route_unavailable');
    assert.equal(clearedWorkspace.delivery, 'not-dispatched');
    assert.equal(prompts, 2, 'cleared project/workspace cannot inherit retained authority');
  } finally {
    overrideRead = null;
  }
  const ordinarySelection = {
    conversationId: request.conversationId,
    projectRoot: root,
    agentKinds: ['test-agent'],
    agentConfigs: [{ kind: 'test-agent', modelId: 'test-model', effortId: 'high',
      catalogRevision, runtimeRevision: newRev }],
  };
  // Main Send racing an immediate owner action: hold the final eligibility
  // read, commit the ordinary grant, then release. Final admission must reject
  // before adapter contact.
  let releaseRace = null;
  let raceEntered = false;
  afterAppendHook = async () => {
    raceEntered = true;
    await new Promise((resolve) => { releaseRace = resolve; });
  };
  const racedAction = host.sendGrantedFollowUp({
    conversationId: request.conversationId,
    childId: result.json.childId,
    message: 'Main Send races this follow-up.',
  });
  const raceDeadline = Date.now() + 2_000;
  while (!raceEntered && Date.now() < raceDeadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(raceEntered, true, 'the race action reached post-append final admission');
  const mismatchPrepared = await host.prepareGrant(ordinarySelection);
  assert.equal(mismatchPrepared.ok, true, mismatchPrepared.error);
  const mismatchCommit = await host.grantCommit({
    ...ordinarySelection, threadId: request.conversationId, turnId: 'turn-ordinary-mismatch',
    intentId: mismatchPrepared.json.intentId,
  });
  assert.equal(mismatchCommit.ok, true, mismatchCommit.error);
  releaseRace();
  const racedResult = await racedAction;
  afterAppendHook = null;
  assert.equal(racedResult.ok, false);
  assert.equal(racedResult.code, 'process_access_mismatch');
  assert.equal(racedResult.delivery, 'not-dispatched');
  assert.equal(prompts, 2, 'a main Send racing dispatch blocks provider contact');
  const racedChild = (await existingStore.read({ childId: result.json.childId })).child;
  assert.equal(racedChild.messages.at(-1)?.text, 'Main Send races this follow-up.');
  assert.ok(['failed', 'failed-unconfirmed', 'failed-after-response'].includes(racedChild.lastActivity?.stage),
    'the post-append refusal settles the transcript as failed');
  const activeAccess = await host.list({ conversationId: request.conversationId, grantOnly: true });
  assert.equal(activeAccess.ok, true, activeAccess.error);
  assert.equal(activeAccess.json.state, 'active');
  assert.equal(activeAccess.json.retainedSessions.length, 0,
    'an active ordinary grant does not advertise retained trusted access');
  // An active ordinary grant supersedes the retained fallback for both
  // owner actions; the host must not silently continue trusted-full-host.
  const compactDenied = await host.sendGrantedFollowUp({
    conversationId: request.conversationId,
    childId: result.json.childId,
    message: '/compact',
    compactNow: true,
  });
  assert.equal(compactDenied.ok, false);
  assert.equal(compactDenied.code, 'process_access_mismatch');
  assert.equal(compactDenied.delivery, 'not-dispatched');
  const mismatchedFollowUp = await host.sendGrantedFollowUp({
    conversationId: request.conversationId,
    childId: result.json.childId,
    message: 'Active ordinary grant must not fall back to trusted-full-host.',
  });
  assert.equal(mismatchedFollowUp.ok, false);
  assert.equal(mismatchedFollowUp.code, 'process_access_mismatch');
  assert.equal(mismatchedFollowUp.delivery, 'not-dispatched');
  assert.equal(prompts, 2, 'active ordinary grant refuses both owner actions');
  const trustedSelection = {
    ...ordinarySelection,
    trustedHosts: [{ agentKind: 'test-agent', modelId: 'test-model', effortId: 'high',
      accessMode: 'trusted-full-host', routeId: 'test-host' }],
  };
  const revokedPrepared = await host.prepareGrant(trustedSelection);
  assert.equal(revokedPrepared.ok, true, revokedPrepared.error);
  const revokedCommit = await host.grantCommit({
    ...trustedSelection, threadId: request.conversationId, turnId: 'turn-trusted-revoked',
    intentId: revokedPrepared.json.intentId,
  });
  assert.equal(revokedCommit.ok, true, revokedCommit.error);
  const revokedGrant = await host.revokeGrant({
    conversationId: request.conversationId, threadId: request.conversationId, turnId: 'turn-trusted-revoked',
  });
  assert.equal(revokedGrant.ok, true, revokedGrant.error);
  const revokedAccess = await host.list({ conversationId: request.conversationId, grantOnly: true });
  assert.equal(revokedAccess.ok, true, revokedAccess.error);
  assert.equal(revokedAccess.json.retainedSessions.length, 0,
    'a revoked/superseded current grant does not advertise retained trusted access');
  const revokedFollowUp = await host.sendGrantedFollowUp({
    conversationId: request.conversationId,
    childId: result.json.childId,
    message: 'Revoked later grant must not dispatch to the reopened session.',
  });
  assert.equal(revokedFollowUp.ok, false);
  assert.equal(revokedFollowUp.code, 'process_access_mismatch');
  assert.equal(revokedFollowUp.delivery, 'not-dispatched');
  assert.equal(prompts, 2, 'refused follow-ups must never dispatch to the reopened session');
  assert.equal(freshChecks[0], true, 'resume readiness check forwards { fresh: true }');
  assert.equal(routeRefreshes, 1, 'saved prior.runtimeRevision drift refreshes the trusted-host route');
  assert.equal(resumeCalls, 1);
});

test('resume refreshes a stale registered route even when saved and current revisions already match', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'trusted-host-route-identity-')));
  execFileSync('git', ['init', '-q', root]);
  const rootDir = path.join(root, 'state');
  const scopes = await createTrustedHostScopeManager({ rootDir });
  if (!scopes) { await rm(root, { recursive: true, force: true }); t.skip('a systemd user manager is unavailable'); return; }
  t.after(() => rm(root, { recursive: true, force: true }));
  const currentRev = '6'.repeat(64);
  const executable = await realpath(process.execPath);
  const executableSha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
  const runtimeArgs = ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()'];
  const baseRuntime = { routeId: 'test-host', agentKind: 'test-agent', modelId: 'test-model', effortId: 'high',
    command: executable, args: runtimeArgs, cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root },
    executableSha256, authorizedUid: process.getuid(), expiresAt: Date.now() + 60_000 };
  const oldRuntime = await createHostRetainedRuntime({ ...baseRuntime, dependencyClosureDigest: '7'.repeat(64) });
  const newRuntime = await createHostRetainedRuntime({ ...baseRuntime, dependencyClosureDigest: '8'.repeat(64) });
  assert.equal(oldRuntime.ok, true, oldRuntime.reason);
  assert.equal(newRuntime.ok, true, newRuntime.reason);
  const oldDigest = oldRuntime.runtime.runtimeDigest;
  const newDigest = newRuntime.runtime.runtimeDigest;
  const models = [{ id: 'test-model', label: 'Test', effortOptions: [{ id: 'high', label: 'High' }] }];
  const catalogRevision = createHash('sha256').update(JSON.stringify(models)).digest('hex');
  const existingStore = createChildTaskStore({ rootDir });
  const priorChild = await existingStore.create({
    parentTaskId: 'route-identity-parent', agentKind: 'test-agent', targetMode: 'read-only',
    accessMode: 'trusted-full-host', target: root, projectRoot: root,
    trustedWorkspaceIdentity: trustedWorkspaceIdentity(root),
    modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision: currentRev,
    actor: 'codex', text: 'initial turn',
  });
  await existingStore.setBinding({ childId: priorChild.childId, sessionId: 'prior-session',
    connectionId: 'prior-conn', provider: 'test-agent', model: 'test-model' });
  await existingStore.setStatus({ childId: priorChild.childId, status: 'failed' });
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', { routeId: 'test-host', runtimeDigest: oldDigest,
    runtimeDescriptor: oldRuntime.runtime, accessModes: ['trusted-full-host'], launchReady: true });
  const registry = createTrustedHostActiveRegistry();
  const transports = new Map();
  let routeChecks = 0;
  let routeRefreshes = 0;
  let resumeCalls = 0;
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, trustedHostRoutes: routes,
    trustedHostScopes: scopes,
    confirmTrustedHostScopeRetired: (childId, proof, settings) => confirmTrustedHostScopeRetired(registry, childId, proof, settings),
    trustedHostOwnedGroupEmpty: childId => !registry.list().some(entry => entry.sessionId === childId),
    trustedHostOwnedGroupsEmpty: () => true,
    isTrustedHostRouteCurrent: async (_kind, route) => {
      routeChecks++;
      return route.runtimeDigest === newDigest;
    },
    refreshTrustedHostRouteForResume: async (kind) => {
      routeRefreshes++;
      const [route] = routes.list();
      routes.register(kind, { ...route, replace: true, runtimeDigest: newDigest,
        runtimeDescriptor: newRuntime.runtime });
      return { ok: true };
    } });
  const role = { admittedBy: 'fixture', roleId: 'fixture', evidence: 'provider-free test' };
  host.registerAgentAdapter({
    kind: 'test-agent', label: 'Test', admission: role, readOnlyRole: role, trustedHost: true,
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision: currentRev, catalogRevision,
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async () => { throw Error('must resume existing session'); },
    resumeSession: async ({ childId, sessionId, trustedHost }) => {
      resumeCalls++;
      assert.equal(trustedHost.selection.snapshot().runtimeDigest, newDigest);
      const started = await createTrustedHostTransportForSelection({
        selection: trustedHost.selection, resolveCurrentSelection: trustedHost.resolveCurrentSelection,
        routes, sessionId: childId, StdioJsonRpcTransport, scopeManager: scopes,
        activeRegistry: registry, readyTimeoutMs: 5_000,
      });
      assert.equal(started.ok, true, started.reason);
      transports.set(childId, started.transport);
      return { sessionId, connectionId: 'resumed-conn', jobId: 'resumed-job', provider: 'test-agent',
        model: 'test-model', accessMode: 'trusted-full-host', resumed: true, resumedFromSessionId: sessionId };
    },
    sendMessage: async () => { throw Error('prompt-free resume'); },
    cancel: async ({ childId, jobId }) => {
      const transport = transports.get(childId);
      transport?.close(); await transport?.reap(); transports.delete(childId);
      return { cancelled: false, reconciled: true, jobId, descendants: [] };
    },
    shutdown: async () => {
      for (const transport of transports.values()) { transport.close(); await transport.reap(); }
      transports.clear();
      return { confirmedEmpty: true };
    },
  });
  t.after(() => host.shutdown().catch(() => {}));
  const request = { conversationId: 'route-identity-parent', projectRoot: root, agentKind: 'test-agent',
    agentConfig: { kind: 'test-agent', modelId: 'test-model', effortId: 'high', catalogRevision, runtimeRevision: currentRev },
    targetMode: 'read-only', resumeChildId: priorChild.childId, message: '' };
  const direct = await host.commitOwnerDirectSend(request);
  assert.equal(direct.ok, true, direct.error);
  const result = await host.send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(result.ok, true, result.error);
  assert.equal(routeChecks, 1);
  assert.equal(routeRefreshes, 1, 'stale route digest forces refresh even when runtime revisions already match');
  assert.equal(resumeCalls, 1);
});

for (const mode of ['verified', 'uncertain', 'historical', 'pending-messages', 'changed-generation',
  'advanced-journal', 'drain-only', 'wrong-attempt', 'restart-projection', 'restart-recovery-fence']) {
  test(`Codex -32600 resume collision with ${mode} scoped cleanup`, async t => {
    const restartProjection = mode.startsWith('restart-');
    const drainOnly = restartProjection || ['drain-only', 'wrong-attempt'].includes(mode);
    const cleanupConfirmed = mode !== 'uncertain' && !drainOnly;
    const interrupted = !['verified', 'uncertain'].includes(mode);
    const { createCodexReadOnlyAdapter } = await import('./host-codex-adapter.mjs');
    const { createInMemoryTransportPair } = await import('../../scripts/acp/in-memory-transport.mjs');
    const { ScriptedAgent } = await import('../../scripts/acp/lab/scripted-agent.mjs');
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'codex-resume-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '-q', root]);
    const rootDir = path.join(root, 'state');
    const scopes = await createTrustedHostScopeManager({ rootDir });
    assert.ok(scopes, 'this integration check requires a systemd user scope');
    const runtimeRevision = 'a'.repeat(64);
    const modelId = 'gpt-6.2-sol';
    const collision = 'This Codex session is in use by another Codex client (the Codex app, the CLI or an IDE extension). Close the session there';
    const configOptions = [
      ['mode', 'mode', 'read-only'], ['model', 'model', modelId], ['effort', 'thought_level', 'high'],
    ].map(([id, category, value]) => ({
      id, name: id, category, type: 'select', currentValue: value, options: [{ value, name: value }],
    }));
    const executable = await realpath(process.execPath);
    const runtime = await createHostRetainedRuntime({ routeId: 'codex-test', agentKind: 'codex-acp',
      modelId, effortId: 'high', command: executable, cwd: root,
      args: ['-e', `
        const rl = require('node:readline').createInterface({input: process.stdin});
        rl.on('line', line => {
          const req = JSON.parse(line);
          if (req.id == null) return;
          const response = req.method === 'initialize'
            ? {result: {protocolVersion: 1, agentCapabilities: {sessionCapabilities: {resume: {}}}}}
            : {error: {code: -32600, message: ${JSON.stringify(collision)}}};
          process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: req.id, ...response}) + '\\n');
        });
      `],
      env: { PATH: '/usr/bin:/bin', HOME: root }, executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
      authorizedUid: process.getuid(), expiresAt: Date.now() + 60_000, dependencyClosureDigest: 'b'.repeat(64) });
    assert.equal(runtime.ok, true);
    const routes = createTrustedHostRoutes();
    routes.register('codex-acp', { routeId: 'codex-test', runtimeDigest: runtime.runtime.runtimeDigest,
      runtimeDescriptor: runtime.runtime, accessModes: ['trusted-full-host'], launchReady: true });
    const registry = createTrustedHostActiveRegistry();
    const store = createChildTaskStore({ rootDir });
    let resumeCalls = 0, otherSessionCalls = 0, scopedReceipts = 0;
    const featureDir = path.resolve(new URL('.', import.meta.url).pathname);
    const adapter = await createCodexReadOnlyAdapter({ featureDir, coreDir: path.resolve(featureDir, '../../scripts/acp'),
      runtimeRole: { roleId: 'codex-readonly-contributor', runtimeRevision },
      resolveReadOnlyTarget: async () => '/workspace',
      verifyRuntime: async () => ({ prerequisitesVerified: true, runtimeRevision }),
      shutdownRuntime: async () => ({ confirmedEmpty: true }),
      createConfinedTransport: async () => {
        const pair = createInMemoryTransportPair();
        pair.client.reap = async () => ({ status: 'CONFIRMED_EMPTY' });
        new ScriptedAgent(pair.agent, { handlers: {
          'session/new'(frame, helpers) { helpers.sendResult(frame.id, { sessionId: 'probe', configOptions }); },
          'session/set_config_option'(frame, helpers) { helpers.sendResult(frame.id, { configOptions }); },
          'session/close'(frame, helpers) { helpers.sendResult(frame.id, {}); },
        } });
        return { confined: true, transport: pair.client };
      },
      createTrustedHostTransport: async ({ childId, trustedHost }) => {
        const launch = await createTrustedHostTransportForSelection({
          selection: trustedHost.selection, resolveCurrentSelection: trustedHost.resolveCurrentSelection,
          routes, sessionId: childId, StdioJsonRpcTransport, scopeManager: scopes,
          resumeAttemptId: mode === 'wrong-attempt' ? 'fixture-different-attempt' : trustedHost.resumeAttemptId,
          activeRegistry: registry, readyTimeoutMs: 5000,
        });
        assert.equal(launch.ok, true);
        const send = launch.transport.send.bind(launch.transport);
        launch.transport.send = frame => {
          resumeCalls += Number(frame.method === 'session/resume');
          if (frame.method?.startsWith('session/') && frame.method !== 'session/resume') otherSessionCalls++;
          return send(frame);
        };
        const reap = launch.transport.reap.bind(launch.transport);
        launch.transport.reap = async (...args) => {
          const evidence = await reap(...args);
          if (evidence.scopeReceipt) scopedReceipts++;
          // Suppress the proof at the adapter boundary in the negative case.
          // The fixture still safely reaps its local test process.
          return cleanupConfirmed ? evidence : { status: 'UNPROVEN' };
        };
        return launch;
      },
    });
    const createHost = storeForHost => createAcpChildTaskHost({ rootDir, storeFactory: () => storeForHost, trustedHostRoutes: routes,
      trustedHostScopes: scopes,
      confirmTrustedHostScopeRetired: (id, proof, settings) => confirmTrustedHostScopeRetired(registry, id, proof, settings),
      trustedHostOwnedGroupEmpty: id => !registry.list().some(entry => entry.sessionId === id),
      trustedHostOwnedGroupsEmpty: () => registry.list().length === 0 });
    let host = createHost(interrupted ? { ...store,
      restorePrelaunchResume: async () => { throw Error('fixture interrupted after sealing refusal'); },
      ...(mode === 'wrong-attempt' ? {
        // Simulate loss of the host after scoped cleanup and before it
        // can write any startup disposition to the child journal.
        fenceInProcessReconciliation: async () => {},
        setProgress: async () => {},
      } : {}),
    } : store);
    t.after(() => host.shutdown());
    const testAdapter = { ...adapter, shutdown: async () => ({ confirmedEmpty: true }) };
    t.after(() => adapter.shutdown());
    host.registerAgentAdapter(testAdapter);
    await adapter.discoverModelOptions();
    const { catalogRevision } = await adapter.readinessCheck();
    const agentConfig = { kind: 'codex-acp', modelId, effortId: 'high', catalogRevision, runtimeRevision };
    const parentTaskId = 'codex-collision-parent';
    const saved = await store.create({ parentTaskId, agentKind: 'codex-acp', targetMode: 'read-only',
      accessMode: 'trusted-full-host', target: '/workspace', projectRoot: root,
      trustedWorkspaceIdentity: trustedWorkspaceIdentity(root), modelId, effortId: 'high',
      catalogRevision, runtimeRevision, actor: 'codex', text: 'saved prompt' });
    await store.setBinding({ childId: saved.childId, sessionId: 'saved-session',
      connectionId: 'old-connection', provider: 'codex', model: modelId });
    await store.setStatus({ childId: saved.childId, status: 'failed' });
    const before = (await store.read({ childId: saved.childId })).child;
    if (drainOnly) {
      const { once } = await import('node:events');
      const previous = await scopes.prepare(saved.childId);
      await scopes.markSpawnPossible(previous);
      const proc = spawn(previous.run, [...previous.args, process.execPath, '-e',
        'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
      { env: { ...process.env, ...previous.env }, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
      t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); });
      await once(proc.stdout, 'data');
      await scopes.bind(previous, proc.pid);
      await scopes.attachBinding(saved.childId, before.binding);
      assert.ok(await scopes.drain(previous));
    }
    const request = { conversationId: parentTaskId, projectRoot: root, agentKind: 'codex-acp',
      agentConfig, targetMode: 'read-only', resumeChildId: saved.childId, message: '' };
    const resume = async () => {
      const direct = await host.commitOwnerDirectSend(request);
      return direct.ok ? host.send({ ...request, ownerDirectToken: direct.json.ownerDirectToken }) : direct;
    };
    const result = await resume();
    assert.equal(resumeCalls, 1);
    if (interrupted) {
      if (mode === 'drain-only' || restartProjection) assert.equal(result.reconciliationReason, 'attempt-drained-reopen-pending');
      else if (drainOnly) assert.equal(result.code, 'resume_provider_error_cleanup_unconfirmed');
      else assert.equal(result.reconciliationReason, 'sealed-refusal-restore-pending');
      assert.ok(scopedReceipts > 0);
      const held = (await store.read({ childId: saved.childId })).child;
      assert.equal(held.resumeState?.contactPossible, true);
      await host.shutdown();
      if (mode === 'pending-messages') {
        const queue = path.join(rootDir, 'follow-up-queues', saved.childId);
        const { mkdir } = await import('node:fs/promises');
        await mkdir(queue, { recursive: true });
        await writeFile(path.join(queue, 'pending.json'), '{}');
      } else if (mode === 'changed-generation') {
        const other = await scopes.prepare(saved.childId);
        assert.equal(await scopes.abandonUnstarted(other), true);
      } else if (restartProjection) {
        const { RECONCILIATION_PROGRESS } = await import('./host-reconciliation-progress.mjs');
        if (mode === 'restart-recovery-fence') await store.fenceInProcessReconciliation({ childId: saved.childId });
        await store.setStatus({ childId: saved.childId, status: 'reconciliation-required', progress: {
          kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
          status: 'failed', observedAt: new Date().toISOString(),
        } });
      } else if (mode === 'advanced-journal') {
        await store.setProgress({ childId: saved.childId, progress: { kind: 'status',
          title: 'Changed after refusal', status: 'starting', observedAt: new Date().toISOString() } });
      }
      // A fresh host and fresh v2 store have only durable evidence.
      host = createHost(createChildTaskStore({ rootDir }));
      host.registerAgentAdapter(testAdapter);
      if (mode === 'drain-only') {
        const scopePath = path.join(rootDir, 'trusted-host-scopes',
          createHash('sha256').update(saved.childId).digest('hex'), 'scope.json');
        const record = JSON.parse(await readFile(scopePath, 'utf8'));
        const stale = JSON.stringify({ ...record, state: 'bound' });
        await writeFile(scopePath, stale);
        const check = () => host.read({ conversationId: held.parentTaskId, childId: saved.childId, resumePreflight: true });
        const wrong = JSON.stringify({ ...record, state: 'bound', drainedPriorBindingDigest: 'a'.repeat(64) });
        await writeFile(scopePath, wrong);
        assert.equal((await check()).json.child.recoveryDecision.actions.resume.allowed, false);
        await writeFile(scopePath, stale);
        const eligibility = await check();
        assert.equal(eligibility.json.child.recoveryDecision.actions.resume.allowed, true);
        assert.notEqual(eligibility.json.child.recoveryDecision.actions.cancelOrCloseFence.mode, 'close-and-fence');
        assert.equal(await readFile(scopePath, 'utf8'), stale);
      }
      const retry = await resume();
      assert.equal(resumeCalls, 1, 'recovery-only action sends no resume RPC');
      const settled = (await store.read({ childId: saved.childId })).child;
      if (mode === 'historical' || mode === 'drain-only' || mode === 'restart-projection' || mode === 'restart-recovery-fence') {
        assert.equal(retry.code, 'resume_recovered_retry', retry.reconciliationReason);
        assert.equal(settled.resumeState, undefined);
        assert.equal(settled.status, before.status);
        assert.equal(settled.trustedHostRouteId, before.trustedHostRouteId);
        assert.deepEqual(settled.binding, before.binding);
        assert.deepEqual(settled.messages, held.messages);
        assert.deepEqual(settled.activity, held.activity);
        if (drainOnly) {
          assert.equal(settled.retiredResumeAttemptId, held.resumeState.attemptId);
          const retryArgs = { childId: saved.childId, parentTaskId, actor: 'user',
            expectedBinding: settled.binding, sessionHomeChildId: saved.childId };
          await assert.rejects(store.claimResume({ ...retryArgs, text: 'New turn', explicitPromptFreeRetry: true }),
            { code: 'RESUME_PROMPT_FREE_REQUIRED' });
          await assert.rejects(store.claimResume({ ...retryArgs, text: '' }),
            { code: 'RESUME_PROMPT_FREE_REQUIRED' });
        }
        if (mode === 'drain-only') {
          // Also simulate a lost scope write after the retirement frame was committed.
          const scopePath = path.join(rootDir, 'trusted-host-scopes',
            createHash('sha256').update(saved.childId).digest('hex'), 'scope.json');
          const record = JSON.parse(await readFile(scopePath, 'utf8'));
          assert.equal(record.state, 'drained');
          await writeFile(scopePath, JSON.stringify({ ...record, state: 'bound' }));
        }
        const reopened = await resume();
        assert.equal(reopened.code, drainOnly ? 'resume_reopen_failed' : 'resume_provider_error');
        if (drainOnly) {
          assert.match(reopened.error, /could not be reopened.*rpc=-32600.*No prompt was sent/);
          assert.equal(reopened.delivery, 'not-dispatched');
          assert.doesNotMatch(reopened.error, /Retry Resume/);
          assert.ok(!reopened.error.includes(collision));
          const afterFailure = (await store.read({ childId: saved.childId })).child;
          assert.equal(afterFailure.status, before.status);
          assert.equal(afterFailure.resumeState, undefined);
          assert.ok(afterFailure.retiredResumeAttemptId);
          assert.notEqual(afterFailure.retiredResumeAttemptId, held.resumeState.attemptId);
          assert.deepEqual(afterFailure.binding, before.binding);
          assert.deepEqual(afterFailure.messages, before.messages);
        }
        assert.equal(resumeCalls, 2, 'only a subsequent explicit Resume sends the next RPC');
      } else {
        assert.equal(retry.code, 'resume_reconciliation_required');
        assert.equal(retry.reconciliationReason, {
          'restart-recovery-fence': 'other-recovery-hold',
          'pending-messages': 'pending-messages-unverified',
          'changed-generation': 'cleanup-generation-unverified',
          'advanced-journal': 'cleanup-generation-unverified',
          'wrong-attempt': 'cleanup-generation-unverified',
        }[mode]);
        assert.equal(settled.resumeState?.attemptId, held.resumeState.attemptId);
      }
      assert.equal(otherSessionCalls, 0);
      return;
    }
    assert.equal(result.code, cleanupConfirmed ? 'resume_provider_error' : 'resume_provider_error_cleanup_unconfirmed');
    assert.equal(result.retryable, cleanupConfirmed);
    assert.ok(scopedReceipts > 0);
    const after = (await store.read({ childId: saved.childId })).child;
    assert.deepEqual(after.binding, before.binding);
    if (cleanupConfirmed) {
      assert.equal(after.status, before.status);
      assert.equal(after.trustedHostRouteId, before.trustedHostRouteId);
      assert.equal(after.resumeState, undefined);
      assert.equal((await resume()).code, 'resume_provider_error');
      assert.equal(resumeCalls, 2);
    } else {
      assert.equal(after.resumeState?.contactPossible, true);
      assert.equal((await resume()).code, 'resume_reconciliation_required');
      assert.equal(resumeCalls, 1);
    }
    assert.equal(otherSessionCalls, 0, 'no replacement, prompt, or remote session close');
  });
}

async function setupChatAcpRelocationFixture(t, {
  resumeRelocatedWorkspace = true,
  preOpenThenRestart = true,
  settleRestartHold = true,
  advanceSource = true,
  relocatedCwdProofOverride = undefined,
} = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'chat-acp-relocate-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  await mkdir(path.join(root, '.codex-council'));
  const seat = { agent: 'codex-acp', model: 'gpt-6.2-sol', 'reasoning-effort': 'medium' };
  const roles = Object.fromEntries(['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer']
    .map(name => [name, { quorum: 1, width: 1, seats: [seat] }]));
  await writeFile(path.join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2, roles }));
  await writeFile(path.join(root, '.codex-council/workhorse.md'), '---\nrole: workhorse\n---\nFixture brief.\n');
  await writeFile(path.join(root, 'fixture.txt'), 'original\n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const initialHead = git(root, 'rev-parse', 'HEAD');

  const rootDir = path.join(root, 'state');
  const scopes = await createTrustedHostScopeManager({ rootDir });
  assert.ok(scopes, 'this integration check requires a systemd user scope');
  const executable = await realpath(process.execPath);
  const runtime = await createHostRetainedRuntime({
    routeId: 'codex-test', agentKind: 'codex-acp', modelId: 'gpt-6.2-sol', effortId: 'medium',
    command: executable, args: ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()'],
    cwd: root, cwdMode: 'workspace', env: { PATH: '/usr/bin:/bin', HOME: root },
    executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
    dependencyClosureDigest: 'a'.repeat(64), authorizedUid: process.getuid(), expiresAt: Date.now() + 60_000,
  });
  assert.equal(runtime.ok, true, runtime.reason);

  const routes = createTrustedHostRoutes();
  routes.register('codex-acp', {
    routeId: 'codex-test', runtimeDigest: runtime.runtime.runtimeDigest,
    runtimeDescriptor: runtime.runtime, accessModes: ['trusted-full-host'], launchReady: true,
  });
  const models = [{ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', effortOptions: [{ id: 'medium', label: 'Medium' }] }];
  const agentConfig = {
    kind: 'codex-acp', modelId: 'gpt-6.2-sol', effortId: 'medium',
    catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex'),
    runtimeRevision: 'b'.repeat(64), targetMode: 'isolated-worktree',
  };
  const registry = createTrustedHostActiveRegistry();
  const transports = new Map();
  let starts = 0, resumes = 0, prompts = 0, overlappingWriter = false, planApproved = true, failContactPending = false;
  let refreshNotice = null, resumeTarget = null;
  const role = { admittedBy: 'fixture', roleId: 'codex-acp-worktree', evidence: 'provider-free test' };

  const storeFactory = opts => {
    const base = createChildTaskStore(opts);
    return {
      ...base,
      async markResumeContact(args) {
        if (failContactPending) {
          failContactPending = false;
          throw Object.assign(new Error('aborted before provider contact'), { code: 'ACP_STARTUP_RETIRED' });
        }
        return base.markResumeContact(args);
      },
    };
  };

  const makeHost = () => createAcpChildTaskHost({
    rootDir, storeFactory, trustedHostRoutes: routes, trustedHostScopes: scopes,
    checkPlanApproval: (_params, { autoApprove }) => autoApprove === true || planApproved,
    confirmTrustedHostScopeRetired: (id, proof, settings) => confirmTrustedHostScopeRetired(registry, id, proof, settings),
    trustedHostOwnedGroupEmpty: id => !overlappingWriter && !registry.list().some(entry => entry.sessionId === id),
    trustedHostOwnedGroupsEmpty: () => !overlappingWriter && registry.list().length === 0,
  });

  let host = makeHost();
  const adapter = {
    kind: 'codex-acp', label: 'Codex CLI', admission: role, readOnlyRole: role, worktreeRole: role,
    trustedHost: true, trustedHostTargetModes: ['read-only', 'isolated-worktree'],
    resumeReconstructedWorkspace: true, resumeRelocatedWorkspace,
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision: agentConfig.runtimeRevision,
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async options => {
      const started = await createTrustedHostTransportForSelection({
        selection: options.trustedHost.selection, resolveCurrentSelection: options.trustedHost.resolveCurrentSelection,
        routes, sessionId: options.childId, workspaceClaim: { root: options.target, targetMode: options.targetMode },
        StdioJsonRpcTransport, scopeManager: scopes, activeRegistry: registry, readyTimeoutMs: 5_000,
        resumeAttemptId: options.trustedHost.resumeAttemptId,
      });
      assert.equal(started.ok, true, started.reason);
      transports.set(options.childId, started.transport);
      return {
        sessionId: 'fixture-codex-session', connectionId: `fixture-connection-${++starts}`,
        jobId: `fixture-job-${starts}`, provider: 'codex-acp', model: 'gpt-6.2-sol', accessMode: 'trusted-full-host',
      };
    },
    resumeSession: async options => {
      resumes++;
      refreshNotice = options.assignment?.workspaceRefresh ?? null;
      resumeTarget = options.target;
      const started = await createTrustedHostTransportForSelection({
        selection: options.trustedHost.selection, resolveCurrentSelection: options.trustedHost.resolveCurrentSelection,
        routes, sessionId: options.childId, workspaceClaim: { root: options.target, targetMode: options.targetMode },
        StdioJsonRpcTransport, scopeManager: scopes, activeRegistry: registry, readyTimeoutMs: 5_000,
        resumeAttemptId: options.trustedHost.resumeAttemptId,
      });
      assert.equal(started.ok, true, started.reason);
      transports.set(options.childId, started.transport);
      const relocatedCwdProof = typeof relocatedCwdProofOverride === 'function'
        ? relocatedCwdProofOverride(options)
        : options.relocatedWorkspace
          ? {
              proven: true,
              observedPath: options.target,
              observedRootIdentity: options.relocatedWorkspace.expectedRootIdentity ?? null,
              previousPath: options.relocatedWorkspace.previousPath ?? null,
              source: 'fixture-probe',
            }
          : null;
      return {
        sessionId: options.sessionId, connectionId: `fixture-connection-${++starts}`,
        jobId: `fixture-job-${starts}`, provider: 'codex-acp', model: 'gpt-6.2-sol',
        accessMode: 'trusted-full-host', resumed: true, resumedFromSessionId: options.sessionId,
        ...(relocatedCwdProof ? { relocatedCwdProof } : {}),
      };
    },
    sendMessage: async ({ childId, target }) => {
      prompts++;
      await writeFile(path.join(target, 'fixture.txt'), 'retained work\n');
      const transport = transports.get(childId);
      transport?.close();
      await transport?.reap();
      return {
        messages: [{ actor: 'agent', text: 'retained work complete', messageId: `reply-${prompts}` }],
        turnComplete: true, sessionClosed: true, cleanupComplete: true,
      };
    },
    cancel: async ({ childId, jobId }) => {
      const transport = transports.get(childId);
      transport?.close();
      await transport?.reap();
      return { cancelled: false, reconciled: false, jobId, descendants: [] };
    },
    shutdown: async () => {
      for (const transport of transports.values()) { transport.close(); await transport.reap(); }
      transports.clear();
      return { confirmedEmpty: true };
    },
  };
  host.registerAgentAdapter(adapter);
  t.after(async () => { try { await host.shutdown(); } catch {} });

  const taskId = '01a00000-0000-7000-8000-000000000023';
  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy;
  const councilPreferences = {
    version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(Object.keys(roles).map(name => [name, name === 'workhorse' ? 1 : 0])),
  };
  const selection = {
    conversationId: taskId, projectRoot: root, agentKinds: ['codex-acp'], agentConfigs: [agentConfig],
    councilPreferences, diagnostics: [],
    trustedHosts: [{
      agentKind: 'codex-acp', modelId: 'gpt-6.2-sol', effortId: 'medium',
      accessMode: 'trusted-full-host', routeId: 'codex-test',
    }],
  };
  const commitTurn = async turnId => {
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: taskId, turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
    return prepared.json.intentId;
  };

  const mcpConnection = {
    hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    getConversation: () => null, getTurn: () => null,
  };
  const callChatAcp = async (turnId, callId, args) => {
    const item = {
      type: 'mcpToolCall', id: callId, server: 'codex_app',
      tool: 'acp_send_child_task', status: 'inProgress', arguments: structuredClone(args),
    };
    mcpConnection.readThread = async () => ({
      id: taskId, cwd: root, turns: [{ id: turnId, status: 'inProgress', items: [item] }],
    });
    observeMcpSource(mcpConnection, { method: 'turn/started', params: { threadId: taskId, turn: { id: turnId, status: 'inProgress' } } });
    observeMcpSource(mcpConnection, { method: 'item/started', params: { threadId: taskId, turnId, item } });
    const raw = await mcpIngress(() => mcpConnection, {
      callerSource: 'codex', hostId: 'local',
      params: { namespace: 'codex_app', tool: item.tool, threadId: taskId, turnId, callId, arguments: args },
    }, new AbortController().signal, (bound, values) => dispatchNative(host, bound, values), coreIngress);
    return { raw, json: JSON.parse(raw.contentItems[0].text) };
  };

  await commitTurn('turn-start');
  const started = await callChatAcp('turn-start', 'call-start', {
    agent_kind: 'codex-acp', model_id: 'gpt-6.2-sol', effort_id: 'medium',
    target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
    source_revision: initialHead, purpose_label: 'Fix ACP resume failures from the 22-session exercise',
    message: 'initial workhorse turn',
  });
  assert.equal(started.raw.success, true, started.raw.contentItems[0].text);
  assert.equal(started.json.ok, true, started.json.error);
  const childId = started.json.childId;

  const store = createChildTaskStore({ rootDir });
  if (preOpenThenRestart) {
    // Reproduce #23's exact state: clean prompt-free reopen leaves resumeState
    // phase=open / contactPossible=true before an app restart/orphan settlement
    // marks durable status=failed without host.shutdown() writing an
    // IN_PROCESS_RECONCILIATION descendant hold onto the open worktree child.
    await commitTurn('turn-preopen');
    const preopen = await callChatAcp('turn-preopen', 'call-preopen', { resume_child_id: childId, message: '' });
    assert.equal(preopen.raw.success, true, preopen.raw.contentItems[0].text);
    const transport = transports.get(childId);
    transport?.close();
    await transport?.reap();
    transports.clear();
    const openChild = (await store.read({ childId })).child;
    if (settleRestartHold) {
      await store.appendEvidence({
        childId, kind: 'cleanup-proof', reason: 'desktop-shutdown',
        binding: openChild.binding, transportEmpty: true, observedAt: new Date().toISOString(),
      });
    } else {
      await store.fenceInProcessReconciliation({ childId, reason: 'TRUSTED_HOST_SCOPE_CLEANUP' });
    }
    resumes = 0;
    // Simulate process restart in the same PID by releasing the dead host's queue-owner marker.
    await rm(path.join(rootDir, 'follow-up-queue-owner.json'), { force: true });
    host = makeHost();
    host.registerAgentAdapter(adapter);
    if (settleRestartHold) {
      // Exact read settles the cleaned restart orphan to durable status=failed
      // while preserving resumeState phase=open and contactPossible=true.
      const settled = await host.read({ conversationId: taskId, childId, resumePreflight: true });
      assert.equal(settled.ok, true, settled.error);
    }
  } else {
    await host.shutdown();
    host = makeHost();
    host.registerAgentAdapter(adapter);
  }
  const before = (await store.read({ childId })).child;
  const originalPath = before.worktree.path;
  if (settleRestartHold) {
    assert.equal(before.status, 'failed');
    assert.equal(before.recoveryFence, undefined);
  }
  if (preOpenThenRestart) {
    assert.equal(before.resumeState?.phase, 'open');
    assert.equal(before.resumeState?.contactPossible, true);
  }
  assert.equal(await readFile(path.join(originalPath, 'fixture.txt'), 'utf8'), 'retained work\n');

  git(originalPath, 'switch', '-q', '-c', 'checkout-branch-drift');
  git(originalPath, 'add', 'fixture.txt');
  git(originalPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'child branch commit');
  await writeFile(path.join(originalPath, 'fixture.txt'), 'retained uncommitted work\n');
  const oldHead = git(originalPath, 'rev-parse', 'HEAD');
  const oldStat = (await stat(originalPath)).ino;

  let authorizedHead = initialHead;
  if (advanceSource) {
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--allow-empty', '-qm', 'authorized project advance');
    authorizedHead = git(root, 'rev-parse', 'HEAD');
  }

  await store.setWorktreeState({ childId, lifecycleState: 'invalid' });
  await commitTurn('turn-resume');

  return {
    root, rootDir, taskId, childId, store, adapter, git, initialHead, authorizedHead,
    originalPath, oldHead, oldStat, before, selection, commitTurn, callChatAcp,
    getHost: () => host,
    recreateHost: async () => { await host.shutdown(); host = makeHost(); host.registerAgentAdapter(adapter); },
    armFailContactOnce: () => { failContactPending = true; },
    setOverlappingWriter: value => { overlappingWriter = value; },
    setPlanApproved: value => { planApproved = value; },
    stats: () => ({ starts, resumes, prompts, refreshNotice, resumeTarget }),
    assertOldCheckoutUntouched: async () => {
      assert.equal((await stat(originalPath)).ino, oldStat);
      assert.equal(git(originalPath, 'rev-parse', 'HEAD'), oldHead);
      assert.equal(git(originalPath, 'branch', '--show-current'), 'checkout-branch-drift');
      assert.equal(await readFile(path.join(originalPath, 'fixture.txt'), 'utf8'), 'retained uncommitted work\n');
    },
  };
}

test('chat ACP prompt-free resume relocates an existing invalid Codex isolated checkout (#23) without touching the old checkout', async t => {
  const f = await setupChatAcpRelocationFixture(t);
  const host = f.getHost();
  const inspect = await host.read({ conversationId: f.taskId, childId: f.childId, resumePreflight: true });
  assert.equal(inspect.json?.child?.workspaceReconstructionAvailable, true);
  assert.equal(inspect.json?.child?.recoveryDecision?.recoveryClass, 'prompt-free-reattach');
  assert.equal(inspect.json?.child?.recoveryDecision?.actions?.resume?.allowed, true);
  const codexRead = await host.codexRead({
    conversationId: f.taskId, sourceThreadId: f.taskId, sourceTurnId: 'turn-resume',
    sourceHostId: 'local', sourceCallId: 'call-read', childId: f.childId,
  });
  assert.equal(codexRead.ok, true, codexRead.error);
  assert.equal(codexRead.json.child.worktreeVerification, 'unavailable');
  assert.equal(codexRead.json.child.recoveryClass, 'prompt-free-reattach');
  assert.equal(codexRead.json.child.workspaceReconstructionAvailable, true);

  const reopened = await f.callChatAcp('turn-resume', 'call-resume', {
    resume_child_id: f.childId, message: '',
  });
  assert.equal(reopened.raw.success, true, reopened.raw.contentItems[0].text);
  assert.equal(reopened.json.ok, true, reopened.json.error);
  assert.equal(reopened.json.childId, f.childId);
  assert.equal(reopened.json.status, 'running');
  assert.equal(reopened.json.resumed, true);
  assert.equal(reopened.json.promptFree, true);
  assert.equal(reopened.json.workspaceReconstructed, true);

  const after = (await f.store.read({ childId: f.childId })).child;
  const stats = f.stats();
  assert.equal(after.binding.sessionId, f.before.binding.sessionId);
  assert.notEqual(after.worktree.path, f.originalPath);
  assert.equal(after.worktree.relocated, true);
  assert.equal(after.worktree.reconstructed, true);
  assert.equal(after.worktree.lifecycleState, 'active');
  assert.equal(after.target, stats.resumeTarget);
  assert.equal(after.worktree.baseHead, f.authorizedHead);
  assert.equal(await readFile(path.join(stats.resumeTarget, 'fixture.txt'), 'utf8'), 'retained uncommitted work\n');
  assert.equal(stats.refreshNotice?.baseCommit, f.authorizedHead);
  assert.match(stats.refreshNotice?.message ?? '', /left intact/);
  assert.equal(stats.resumes, 1);
  assert.equal(stats.prompts, 1);

  const ledger = createChildTransferLedger({ rootDir: f.rootDir });
  const oldLock = await ledger.readCheckoutOwnership({
    parentTaskId: f.before.parentTaskId, creatorChildId: f.before.worktree.creatorChildId ?? f.childId,
    worktreePath: f.originalPath,
  });
  const newLock = await ledger.readCheckoutOwnership({
    parentTaskId: after.parentTaskId, creatorChildId: after.worktree.creatorChildId,
    worktreePath: stats.resumeTarget,
  });
  assert.notEqual(newLock.key, oldLock.key);
  assert.equal(newLock.writerBinding.provider.sessionId, oldLock.writerBinding.provider.sessionId);
  assert.equal(newLock.writerBinding.provider.connectionId, after.binding.connectionId);
  assert.equal(oldLock.writerBinding.provider.connectionId, f.before.binding.connectionId);
  assert.equal(reopened.json.workspaceMigrated, true);
  assert.equal(reopened.json.workspaceMigratedCount, 1);
  assert.equal(after.worktree.relocatedFromPath, f.originalPath);
  assert.equal(after.worktree.relocationMigratedCount, 1);
  assert.match(after.worktree.relocationMigrationDigest ?? '', /^[a-f0-9]{64}$/);
  assert.equal(newLock.relocatedFrom?.worktreePath, f.originalPath);
  assert.equal(newLock.relocatedFrom?.migrationDigest, after.worktree.relocationMigrationDigest);
  await f.assertOldCheckoutUntouched();
});

test('chat ACP prompt-free resume settles TRUSTED_HOST_SCOPE_CLEANUP and relocates an invalid Codex checkout', async t => {
  const f = await setupChatAcpRelocationFixture(t, { settleRestartHold: false });
  assert.equal(f.before.status, 'reconciliation-required');
  assert.equal(f.before.recoveryFence?.reason, 'TRUSTED_HOST_SCOPE_CLEANUP');
  const reopened = await f.callChatAcp('turn-resume', 'call-resume-recon', { resume_child_id: f.childId, message: '' });
  assert.equal(reopened.raw.success, true, reopened.raw.contentItems[0].text);
  assert.equal(reopened.json.workspaceReconstructed, true);
  assert.equal(f.stats().resumes, 1);
  assert.equal(f.stats().prompts, 1);
  await f.assertOldCheckoutUntouched();
});

test('chat ACP prompt-free resume relocates from a same-owner reconciliation-required checkout lock', async t => {
  const f = await setupChatAcpRelocationFixture(t);
  const ledger = createChildTransferLedger({ rootDir: f.rootDir });
  const key = {
    parentTaskId: f.before.parentTaskId, creatorChildId: f.before.worktree.creatorChildId ?? f.childId,
    worktreePath: f.originalPath,
  };
  const lock = await ledger.readCheckoutOwnership(key);
  const digest = writerBindingFingerprint(lock.writerBinding);
  await ledger.reserveSameChildResume({
    ...key, childId: f.childId, sourcePath: f.before.worktree.sourcePath,
    sourceBranch: f.before.worktree.sourceBranch, baseHead: f.before.worktree.baseHead,
    branch: f.before.worktree.branch, expectedEpoch: f.before.worktree.ownerEpoch ?? 1,
    retainedStateDigest: null, scopeDigest: lock.scopeDigest ?? null, writerBindingDigest: digest,
    resumeAttemptId: 'resume_recon_lock_fixture', verifyStopped: () => ({ ok: true }), manualAsIs: true,
  });
  await ledger.releaseCheckoutHandoffReservation({
    ...key, sourceChildId: f.childId, destinationChildId: f.childId,
    writerSessionAttempted: true, resumeAttemptId: 'resume_recon_lock_fixture',
  });
  assert.equal((await ledger.readCheckoutOwnership(key)).state, 'reconciliation-required');

  const reopened = await f.callChatAcp('turn-resume', 'call-resume', { resume_child_id: f.childId, message: '' });
  assert.equal(reopened.raw.success, true, reopened.raw.contentItems[0].text);
  assert.equal(reopened.json.workspaceReconstructed, true);
  assert.equal(f.stats().resumes, 1);
  assert.equal(f.stats().prompts, 1);
  await f.assertOldCheckoutUntouched();
});

test('chat ACP pre-contact abort after relocation reuses the already allocated fresh checkout without cloning again', async t => {
  const f = await setupChatAcpRelocationFixture(t);
  f.armFailContactOnce();
  const first = await f.callChatAcp('turn-resume', 'call-resume-1', { resume_child_id: f.childId, message: '' });
  assert.equal(first.raw.success, false);
  assert.equal(f.stats().resumes, 0);
  const relocatedAfterFirst = (await f.store.read({ childId: f.childId })).child;
  assert.equal(relocatedAfterFirst.status, 'failed');
  assert.equal(relocatedAfterFirst.worktree.relocated, true);
  assert.notEqual(relocatedAfterFirst.worktree.path, f.originalPath);
  const ledger = createChildTransferLedger({ rootDir: f.rootDir });
  const allocatedLock = await ledger.readCheckoutOwnership({
    parentTaskId: relocatedAfterFirst.parentTaskId,
    creatorChildId: relocatedAfterFirst.worktree.creatorChildId,
    worktreePath: relocatedAfterFirst.worktree.path,
  });
  assert.equal(allocatedLock.writerBinding, undefined);

  const second = await f.callChatAcp('turn-resume', 'call-resume-2', { resume_child_id: f.childId, message: '' });
  assert.equal(second.raw.success, true, second.raw.contentItems[0].text);
  assert.equal(second.json.workspaceReconstructed, true);
  const afterSecond = (await f.store.read({ childId: f.childId })).child;
  assert.equal(afterSecond.worktree.path, relocatedAfterFirst.worktree.path);
  assert.equal(f.stats().resumes, 1);
  assert.equal(f.stats().prompts, 1);
  await f.assertOldCheckoutUntouched();
});

test('chat ACP prompt-free resume reconstructs a missing Codex checkout at its saved path and base commit', async t => {
  const f = await setupChatAcpRelocationFixture(t, { advanceSource: false });
  await rm(f.originalPath, { recursive: true, force: true });
  await f.store.setWorktreeState({ childId: f.childId, lifecycleState: 'active' });
  const reopened = await f.callChatAcp('turn-resume', 'call-resume', { resume_child_id: f.childId, message: '' });
  assert.equal(reopened.raw.success, true, reopened.raw.contentItems[0].text);
  assert.equal(reopened.json.workspaceReconstructed, true);
  const after = (await f.store.read({ childId: f.childId })).child;
  assert.equal(after.worktree.path, f.originalPath);
  assert.equal(after.worktree.baseHead, f.before.worktree.baseHead);
  assert.equal(await readFile(path.join(f.originalPath, 'fixture.txt'), 'utf8'), 'original\n');
  assert.equal(f.stats().resumes, 1);
  assert.equal(f.stats().prompts, 1);
});

test('owner-panel relocation of a Codex-created isolated-worktree child succeeds when sourceCheckout is omitted', async t => {
  const f = await setupChatAcpRelocationFixture(t);
  const host = f.getHost();
  const resume = {
    conversationId: f.taskId, agentKind: 'codex-acp',
    agentConfig: { ...f.selection.agentConfigs[0], targetMode: 'isolated-worktree' },
    targetMode: 'isolated-worktree', resumeChildId: f.childId, message: '',
  };
  const direct = await host.commitOwnerDirectSend(resume);
  assert.equal(direct.ok, true, direct.error);
  const reopened = await host.send({ ...resume, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(reopened.ok, true, reopened.error);
  assert.equal(reopened.json.workspaceReconstructed, true);
  assert.equal(f.stats().resumes, 1);
  assert.equal(f.stats().prompts, 1);
  await f.assertOldCheckoutUntouched();
});

for (const negativeCase of [
  'missing-plan-approval',
  'revoked-grant',
  'prompt-carrying',
  'explicit-write-scope',
  'explicit-intent-id',
  'relocate-unsupported',
  'unapproved-source-branch',
  'rewritten-source-history',
  'concurrent-writer',
  'uncertain-delivery',
  'pending-messages',
  'recovery-fence',
  'output-hold',
  'unsettled-contacted-resume',
]) {
  test(`chat ACP relocated resume preserves independent safety hold: ${negativeCase}`, async t => {
    const f = await setupChatAcpRelocationFixture(t, {
      resumeRelocatedWorkspace: negativeCase !== 'relocate-unsupported',
    });
    const host = f.getHost();
    const worktreesDir = path.join(f.root, 'tmp', 'worktrees');
    const beforeWorktreeEntries = (await readdir(worktreesDir)).sort();
    let args = { resume_child_id: f.childId, message: '' };
    let expectedCode = null;

    if (negativeCase === 'missing-plan-approval') {
      f.setPlanApproved(false);
    } else if (negativeCase === 'revoked-grant') {
      assert.equal((await host.revokeGrant({
        conversationId: f.taskId, threadId: f.taskId, turnId: 'turn-resume',
      })).ok, true);
    } else if (negativeCase === 'prompt-carrying') {
      args = { resume_child_id: f.childId, message: 'do not replay this prompt' };
      expectedCode = 'resume_policy_rejected';
    } else if (negativeCase === 'explicit-write-scope') {
      args = { resume_child_id: f.childId, message: '', write_scope: { prefixes: ['.'] } };
      expectedCode = 'resume_workspace_reconstruction_authority';
    } else if (negativeCase === 'explicit-intent-id') {
      args = { resume_child_id: f.childId, message: '', intent_id: 'intent_no_relocate' };
      expectedCode = 'resume_workspace_reconstruction_authority';
    } else if (negativeCase === 'relocate-unsupported') {
      expectedCode = 'resume_policy_rejected';
    } else if (negativeCase === 'unapproved-source-branch') {
      f.git(f.root, 'switch', '-q', '-c', 'unapproved-branch');
      expectedCode = 'resume_workspace_reconstruction_unverified';
    } else if (negativeCase === 'rewritten-source-history') {
      f.git(f.root, 'checkout', '--orphan', 'rewritten-main');
      f.git(f.root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit', '--allow-empty', '-qm', 'unrelated root');
      f.git(f.root, 'branch', '-M', 'rewritten-main', 'main');
      expectedCode = 'resume_workspace_reconstruction_unverified';
    } else if (negativeCase === 'concurrent-writer') {
      f.setOverlappingWriter(true);
      expectedCode = 'resume_workspace_writer_unsettled';
    } else if (negativeCase === 'uncertain-delivery') {
      const messageId = 'fixture-uncertain-message';
      await f.store.appendMessage({ childId: f.childId, messageId, actor: 'user', text: 'Uncertain prompt' });
      await f.store.recordActivity({ childId: f.childId, messageId, stage: 'failed-unconfirmed' });
      expectedCode = 'resume_workspace_delivery_unverified';
    } else if (negativeCase === 'pending-messages') {
      const queue = path.join(f.rootDir, 'follow-up-queues', f.childId);
      await mkdir(queue, { recursive: true });
      await writeFile(path.join(queue, 'pending.json'), JSON.stringify({ state: 'failed', delivery: 'uncertain' }));
      expectedCode = 'resume_workspace_pending_messages';
    } else if (negativeCase === 'recovery-fence') {
      await f.store.fenceInProcessReconciliation({ childId: f.childId });
      expectedCode = 'resume_reconciliation_required';
    } else if (negativeCase === 'output-hold') {
      await f.store.holdUnexpectedOutput({ childId: f.childId });
      expectedCode = 'resume_reconciliation_required';
    } else if (negativeCase === 'unsettled-contacted-resume') {
      const attempt = await f.store.claimResume({
        childId: f.childId, parentTaskId: f.before.parentTaskId,
        sessionHomeChildId: f.childId, expectedBinding: f.before.binding, actor: 'user', text: '',
      });
      await f.store.markResumeContact({ childId: f.childId, attemptId: attempt.attemptId });
      expectedCode = 'resume_reconciliation_required';
    }

    const result = await f.callChatAcp('turn-resume', `call-neg-${negativeCase}`, args);
    assert.equal(result.raw.success, false, result.raw.contentItems[0].text);
    assert.equal(result.json.ok, false);
    if (expectedCode !== null) assert.equal(result.json.code, expectedCode, result.json.error);
    assert.equal(f.stats().resumes, 0);
    assert.equal(f.stats().prompts, 1);
    const after = (await f.store.read({ childId: f.childId })).child;
    assert.equal(after.worktree.path, f.originalPath);
    assert.deepEqual((await readdir(worktreesDir)).sort(), beforeWorktreeEntries);
    await f.assertOldCheckoutUntouched();
  });
}

async function setupIsolatedWriterSessionFixture(t, {
  includeOwnedGroupProbe = true,
  agentKind = 'agy',
  modelId = 'gemini-pro-orchestrator-neon',
  effortId = 'high',
  automaticResumeClock,
  resumeBehavior,
  suppressResumeDrainProof = false,
  deferFirstResumeDrain = false,
  steering = false,
  wireProgram,
  targetMode = 'isolated-worktree',
  directBranch = false,
  extraEfforts = [],
  effortCalls = null,
  storeFactory = createChildTaskStore,
  wrapScopes = scopes => scopes,
  verifySessionAdmission, onResumeSession, onUnscopedResume,
  confirmCancel = false,
} = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'acp-audit-recovery-')));
  let shutdownFixture = async () => {};
  t.after(async () => {
    try { await shutdownFixture(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  await mkdir(path.join(root, '.codex-council'));
  await mkdir(path.join(root, 'src'));
  await mkdir(path.join(root, 'docs'));
  const seat = { agent: agentKind, model: modelId, 'reasoning-effort': effortId };
  const roles = Object.fromEntries(['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer']
    .map(name => [name, { quorum: 1, width: 1, seats: [seat] }]));
  await writeFile(path.join(root, '.codex-council/config.jsonc'), JSON.stringify({ version: 2, roles }));
  await writeFile(path.join(root, '.codex-council/workhorse.md'), '---\nrole: workhorse\n---\nFixture brief.\n');
  await writeFile(path.join(root, 'src/index.js'), 'export const initial = true;\n');
  await writeFile(path.join(root, 'docs/notes.md'), '# Notes\n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const initialHead = git(root, 'rev-parse', 'HEAD');

  const rootDir = targetMode === 'current-branch'
    ? await realpath(await mkdtemp(path.join(os.tmpdir(), 'acp-current-recovery-')))
    : path.join(root, 'state');
  if (targetMode === 'current-branch') t.after(() => rm(rootDir, { recursive: true, force: true, maxRetries: 3 }));
  const scopes = await createTrustedHostScopeManager({ rootDir });
  assert.ok(scopes, 'this integration check requires a systemd user scope');
  const executable = await realpath(process.execPath);
  const runtime = await createHostRetainedRuntime({
    routeId: `${agentKind}-trusted-route`, agentKind, modelId, effortId,
    command: executable, args: ['-e', wireProgram ?? 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()'],
    cwd: root, cwdMode: 'workspace', env: { PATH: '/usr/bin:/bin', HOME: root },
    executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
    dependencyClosureDigest: 'a'.repeat(64), authorizedUid: process.getuid(), expiresAt: Date.now() + 60_000,
  });
  assert.equal(runtime.ok, true, runtime.reason);

  const routes = createTrustedHostRoutes();
  routes.register(agentKind, {
    routeId: `${agentKind}-trusted-route`, runtimeDigest: runtime.runtime.runtimeDigest,
    runtimeDescriptor: runtime.runtime, accessModes: ['trusted-full-host'], launchReady: true,
  });
  const allEfforts = [effortId, ...extraEfforts.filter(id => id !== effortId)];
  const models = [{ id: modelId, label: modelId, effortOptions: allEfforts.map(id => ({ id, label: id })) }];
  const agentConfig = {
    kind: agentKind, modelId, effortId,
    ...(extraEfforts.length ? { allowedReasoningEfforts: extraEfforts } : {}),
    catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex'),
    runtimeRevision: 'b'.repeat(64), targetMode,
  };
  let registry = createTrustedHostActiveRegistry();
  const transports = new Map();
  const outputs = new Map();
  const calls = [];
  const wireSessions = new Map();
  async function bindWire(transport, options, connectionId) {
    const wire = { texts: [] };
    wire.core = new AcpControlCore({ transport, connectionId, coreInstanceId: connectionId,
      clock: { now: Date.now, schedule: setTimeout, cancel: clearTimeout },
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.resume'],
      compactDiagnosticEvents: true,
      onSessionUpdate(update, context) {
        if (update.sessionUpdate !== 'agent_message_chunk') return;
        const text = update.content.text;
        wire.texts.push(text);
        return outputs.get(options.childId)?.(text, context.jobId);
      },
    });
    await wire.core.initialize();
    wire.job = options.sessionId
      ? await wire.core.resumeSession({ cwd: options.target, sessionId: options.sessionId })
      : await wire.core.createSession({ cwd: options.target });
    wireSessions.set(options.childId, wire);
    return wire.job;
  }
  let starts = 0, resumes = 0, prompts = 0;
  let sendBehavior = async ({ onLocalWrite }) => {
    await onLocalWrite?.({ method: 'session/prompt', completed: true, requestId: prompts, observedAt: new Date().toISOString() });
    return { turnComplete: true, sessionClosed: false, nextJobId: `job-${++starts}`, messages: [{ actor: 'agent', text: 'ok', messageId: `reply-${prompts}` }] };
  };
  const role = { admittedBy: 'fixture', roleId: `${agentKind}-worktree`, evidence: 'provider-free test' };

  const makeHost = () => createAcpChildTaskHost({
    rootDir, storeFactory, trustedHostRoutes: routes,
    trustedHostScopes: wrapScopes(suppressResumeDrainProof ? {
      ...scopes,
      withDrainedProof: (id, consume, settings) => settings?.resumeAttempt
        ? null : scopes.withDrainedProof(id, consume, settings),
    } : scopes),
    checkPlanApproval: () => true, automaticResumeClock,
    confirmTrustedHostScopeRetired: (id, proof, settings) => confirmTrustedHostScopeRetired(registry, id, proof, settings),
    trustedHostOwnedGroupEmpty: includeOwnedGroupProbe ? (id => !registry.list().some(entry => entry.sessionId === id)) : undefined,
    trustedHostOwnedGroupsEmpty: () => registry.list().length === 0,
  });

  let host = makeHost();
  const adapter = {
    kind: agentKind, label: agentKind, admission: role, readOnlyRole: role, worktreeRole: role,
    trustedHost: true, trustedHostTargetModes: [...new Set(['read-only', targetMode])],
    ...(targetMode === 'current-branch' ? { nativeCurrentBranchRole: role } : {}),
    ...(directBranch && targetMode === 'current-branch' ? { directBranchRole: role } : {}),
    ...(effortCalls ? { setSessionEffort: async ({ childId, sessionId, jobId, effortId: nextEffort }) => {
      effortCalls.push({ childId, effortId: nextEffort });
      return { outcome: 'confirmed', sessionId, jobId, observedEffortId: nextEffort };
    } } : {}),
    resumeReconstructedWorkspace: true,
    ...(verifySessionAdmission ? { verifySessionAdmission } : {}),
    ...(steering ? {
      steering: true,
      turnControls: () => ({ steer: true }),
      steerMessage: async request => {
        await request.assertPromptRouteNotPaused();
        return { steered: true };
      },
    } : {}),
    readinessCheck: async () => ({
      eligible: true, status: 'ready', runtimeRevision: agentConfig.runtimeRevision,
      runtimeIdentityVerified: true, confinementVerified: true, modelOptions: models,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async options => {
      outputs.set(options.childId, options.onOutputChunk);
      const started = await createTrustedHostTransportForSelection({
        selection: options.trustedHost.selection, resolveCurrentSelection: options.trustedHost.resolveCurrentSelection,
        routes, sessionId: options.childId, workspaceClaim: { root: options.target, targetMode: options.targetMode },
        StdioJsonRpcTransport, scopeManager: scopes, activeRegistry: registry, readyTimeoutMs: 5_000,
        resumeAttemptId: options.trustedHost.resumeAttemptId,
      });
      assert.equal(started.ok, true, started.reason);
      transports.set(options.childId, started.transport);
      const connectionId = `conn-${++starts}`;
      const job = wireProgram ? await bindWire(started.transport, options, connectionId) : null;
      return {
        sessionId: job?.sessionId ?? `sess-${agentKind}-1`, connectionId,
        jobId: job?.jobId ?? `job-${starts}`, provider: agentKind, model: modelId, accessMode: 'trusted-full-host',
      };
    },
    resumeSession: async options => {
      await verifySessionAdmission?.(options);
      await onResumeSession?.(options);
      resumes++;
      const launchScopes = onUnscopedResume?.enabled ? null : deferFirstResumeDrain && resumes === 1
        ? { ...scopes, drain: async () => null } : scopes;
      calls.push({ childId: options.childId, sessionId: options.sessionId, target: options.target, text: null });
      const started = await createTrustedHostTransportForSelection({
        selection: options.trustedHost.selection, resolveCurrentSelection: options.trustedHost.resolveCurrentSelection,
        routes, sessionId: options.childId, workspaceClaim: { root: options.target, targetMode: options.targetMode },
        StdioJsonRpcTransport, scopeManager: launchScopes, activeRegistry: registry, readyTimeoutMs: 5_000,
        resumeAttemptId: options.trustedHost.resumeAttemptId,
      });
      assert.equal(started.ok, true, started.reason);
      transports.set(options.childId, started.transport);
      if (resumeBehavior) await resumeBehavior(started.transport);
      if (onUnscopedResume?.enabled) await onUnscopedResume.launched(started.transport);
      if (wireProgram) outputs.set(options.childId, options.onOutputChunk);
      const connectionId = `conn-${++starts}`;
      const job = wireProgram ? await bindWire(started.transport, options, connectionId) : null;
      return {
        sessionId: job?.sessionId ?? options.sessionId, connectionId,
        jobId: job?.jobId ?? `job-${starts}`, provider: agentKind, model: modelId,
        accessMode: 'trusted-full-host', resumed: true, resumedFromSessionId: options.sessionId,
      };
    },
    sendMessage: async ctx => {
      prompts++;
      calls.push({ childId: ctx.childId, sessionId: ctx.sessionId, text: ctx.text });
      return await sendBehavior(ctx, transports.get(ctx.childId),
        text => outputs.get(ctx.childId)?.(text, ctx.jobId), async () => {
          const wire = wireSessions.get(ctx.childId);
          const transport = transports.get(ctx.childId);
          transport.onLocalWrite(ctx.onLocalWrite ?? null);
          wire.texts.length = 0;
          const terminalSummary = await wire.core.prompt(wire.job.jobId, ctx.text);
          const turnComplete = terminalSummary.outcome === 'SUCCEEDED';
          let cleanupComplete = false;
          if (turnComplete) wire.job = wire.core.continueSession(wire.job.jobId);
          else {
            transport.close();
            cleanupComplete = (await transport.reap()).status === 'CONFIRMED_EMPTY';
          }
          const messages = wire.texts.length ? [{ actor: 'agent', text: wire.texts.join(''),
            messageId: `wire-reply-${prompts}` }] : [];
          return { turnComplete, terminalSummary, messages, sessionClosed: transport.closed,
            cleanupComplete, ...(turnComplete ? { nextJobId: wire.job.jobId } : {}) };
        });
    },
    cancel: async ({ childId, jobId }) => {
      const transport = transports.get(childId);
      transport?.close();
      const cleanup = await transport?.reap();
      const confirmed = confirmCancel && cleanup?.status === 'CONFIRMED_EMPTY';
      return { cancelled: confirmed, reconciled: confirmed, jobId, descendants: [] };
    },
    shutdown: async () => {
      for (const transport of transports.values()) { transport.close(); await transport.reap(); }
      transports.clear();
      return { confirmedEmpty: true };
    },
  };
  const registerWriterAdapter = () => {
    host.registerAgentAdapter(adapter);
    if (targetMode === 'current-branch') host.registerCheckoutWriterProver(agentKind, async ({ checkout }) => ({
      verified: true, writerId: 'fixture-writer', checkoutPath: root, headCommit: checkout.head,
    }));
  };
  registerWriterAdapter();
  shutdownFixture = async () => {
    if (automaticResumeClock) {
      for (const transport of transports.values()) transport.close();
    }
    try { await host.shutdown(); } catch {}
    for (const childId of transports.keys()) {
      try { await scopes.recover(childId); } catch {}
    }
  };

  const taskId = `01b00000-0000-7000-8000-${agentKind === 'agy' ? '000000000021' : '000000000018'}`;
  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy;
  const councilPreferences = {
    version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
    parallelAgents: Object.fromEntries(Object.keys(roles).map(name => [name, name === 'workhorse' ? 1 : 0])),
  };
  const selection = {
    conversationId: taskId, projectRoot: root, agentKinds: [agentKind], agentConfigs: [agentConfig],
    councilPreferences, diagnostics: [],
    trustedHosts: [{
      agentKind, modelId, effortId, accessMode: 'trusted-full-host', routeId: `${agentKind}-trusted-route`,
    }],
  };
  const commitTurn = async turnId => {
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: taskId, turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
  };

  const mcpConnection = {
    hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    getConversation: () => null, getTurn: () => null,
  };
  const callChatAcp = async (turnId, callId, args) => {
    const item = {
      type: 'mcpToolCall', id: callId, server: 'codex_app',
      tool: 'acp_send_child_task', status: 'inProgress', arguments: structuredClone(args),
    };
    mcpConnection.readThread = async () => ({
      id: taskId, cwd: root, turns: [{ id: turnId, status: 'inProgress', items: [item] }],
    });
    observeMcpSource(mcpConnection, { method: 'turn/started', params: { threadId: taskId, turn: { id: turnId, status: 'inProgress' } } });
    observeMcpSource(mcpConnection, { method: 'item/started', params: { threadId: taskId, turnId, item } });
    const raw = await mcpIngress(() => mcpConnection, {
      callerSource: 'codex', hostId: 'local',
      params: { namespace: 'codex_app', tool: item.tool, threadId: taskId, turnId, callId, arguments: args },
    }, new AbortController().signal, (bound, values) => dispatchNative(host, bound, values), coreIngress);
    return { raw, json: JSON.parse(raw.contentItems[0].text) };
  };

  return {
    root, rootDir, taskId, initialHead, agentConfig, scopes, transports, calls,
    store: createChildTaskStore({ rootDir }),
    ledger: createChildTransferLedger({ rootDir }),
    commitTurn, callChatAcp,
    setSendBehavior: fn => { sendBehavior = fn; },
    getHost: () => host,
    recreateHost: async ({ abandonBoundScopeForChild = null } = {}) => {
      if (abandonBoundScopeForChild) {
        const transport = transports.get(abandonBoundScopeForChild);
        const pid = transport?.identity?.pid;
        if (pid) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
        transports.delete(abandonBoundScopeForChild);
        // Wait for the child PID to leave the live process table without reaping scope.json.
        const deadline = Date.now() + 5_000;
        while (pid && Date.now() < deadline) {
          try { process.kill(pid, 0); await new Promise(r => setTimeout(r, 20)); } catch { break; }
        }
        await host.shutdown();
        registry = createTrustedHostActiveRegistry();
      } else {
        await host.shutdown();
      }
      await rm(path.join(rootDir, 'follow-up-queue-owner.json'), { force: true });
      host = makeHost();
      registerWriterAdapter();
      return host;
    },
    stats: () => ({ starts, resumes, prompts }),
  };
}

const recoveryWireProgram = String.raw`
const readline = require('node:readline');
const sessionId = 'fixture-provider-session';
const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const update = (sessionUpdate, text) => write({ method: 'session/update', params: {
  sessionId, update: { sessionUpdate, content: { type: 'text', text } },
} });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => write({ id, result });
  if (method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  } else if (method === 'session/new') {
    reply({ sessionId });
  } else if (method === 'session/resume' && params.sessionId === sessionId) {
    reply({});
  } else if (method === 'session/prompt' && params.sessionId === sessionId) {
    const text = params.prompt[0].text;
    if (text.endsWith('interrupted turn') || text === 'zero-output bound') {
      if (text !== 'zero-output bound') update('agent_message_chunk', 'Durable partial reply.');
      for (let i = 0; i < 18; i++) update('agent_thought_chunk', 'x'.repeat(960 * 1024));
    } else if (text.startsWith('overflow')) {
      if (text === 'overflow after reply') update('agent_message_chunk', 'Observed before overflow.');
      update('agent_message_chunk', 'x'.repeat(1024 * 1024));
    } else {
      update('agent_message_chunk', 'Authorized reply.');
      reply({ stopReason: 'end_turn' });
    }
  }
});`;

async function wireRecoveryFixture(t, agentKind, { projectChild = child => child, projectDispatch = value => value } = {}) {
  const timers = new Map();
  let changedBindingChild = null;
  const f = await setupIsolatedWriterSessionFixture(t, {
    agentKind, ...(agentKind === 'opencode' ? { modelId: 'fixture-model', effortId: 'default' } : {}),
    wireProgram: recoveryWireProgram,
    storeFactory(options) {
      const store = createChildTaskStore(options);
      return { ...store, async read(args) {
        const result = await store.read(args);
        const child = projectChild(result.child);
        const binding = args.childId === changedBindingChild && child.binding
          ? { ...child.binding, connectionId: 'fixture-changed-connection' } : child.binding;
        if (child === result.child && binding === child.binding) return result;
        return { ...result, child: { ...child, binding } };
      }, async readContract(args) {
        const contract = await store.readContract(args);
        return args.kind === 'dispatch-operation' ? projectDispatch(contract) : contract;
      } };
    },
    automaticResumeClock: {
      random: () => 0,
      schedule(fn, delay) { timers.set(fn, delay); return fn; },
      cancel(fn) { timers.delete(fn); },
    },
  });
  let turn = 'wire-recovery-turn';
  const writeScope = { prefixes: ['src'] };
  await f.commitTurn(turn);
  return Object.assign(f, {
    timers,
    changeBindingObservation(childId) { changedBindingChild = childId; },
    async commitNextTurn(nextTurn) {
      await f.commitTurn(nextTurn);
      turn = nextTurn;
    },
    async waitFor(predicate) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const value = await predicate();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('fixture did not settle before its deadline');
    },
    async fireRecovery(delay) {
      assert.equal(timers.size, 1);
      const [[run, actualDelay]] = timers;
      assert.equal(actualDelay, delay);
      timers.delete(run);
      await Promise.all([run(), run()]);
      await run();
    },
    async send(call, message, childId) {
      return f.callChatAcp(turn, call, { target_mode: 'isolated-worktree',
        ...(childId ? { child_id: childId } : { council_role: 'workhorse', phase_id: 'wire-recovery',
          source_revision: f.initialHead }),
        write_scope: writeScope, intent_id: call, message });
    },
    async read(childId) {
      return (await f.store.read({ childId })).child;
    },
    async waitForFailure(childId, reason) {
      try { return await this.waitFor(async () => {
        const child = await this.read(childId);
        const code = child.lastFailure?.diagnostic?.reason;
        if (code && code !== reason) throw new Error(`fixture terminal code: ${code}`);
        const auto = (await this.observed(childId))?.automaticResume;
        if (!timers.size && auto?.status === 'held') throw new Error(`fixture recovery held: ${auto.reason}`);
        return timers.size && child;
      }); } catch (error) {
        const child = await this.read(childId);
        const auto = (await this.observed(childId))?.automaticResume;
        throw new Error(`fixture state: ${child.status}/${child.lastFailure?.diagnostic?.reason ?? 'none'}/${auto?.status ?? 'none'}, prompts=${f.stats().prompts}`, { cause: error });
      }
    },
    async observed(childId) {
      return (await f.getHost().read({ conversationId: f.taskId, childId })).json.child;
    },
  });
}

for (const disposition of ['settled', 'uncertain', 'changed binding', 'newer prompt']) {
  test(`fixture-only OpenCode frame overflow ${disposition}`, { timeout: 30000 }, async t => {
    const f = await wireRecoveryFixture(t, 'opencode');
    f.setSendBehavior((_ctx, _transport, _emit, sendWirePrompt) => sendWirePrompt());
    await f.send('first-open', 'interrupted turn');
    const [{ childId }] = (await f.store.list({ parentTaskId: f.taskId })).children;
    const original = await f.waitForFailure(childId, 'UPDATE_BOUND_EXCEEDED');
    const initialPrompt = original.messages.find(message => message.actor !== 'agent').text;
    assert.match(initialPrompt, /interrupted turn$/);
    await f.fireRecovery(0);
    const firstReopen = await f.observed(childId);
    assert.equal(firstReopen.automaticResume.status, 'recovered', firstReopen.automaticResume.reason);
    assert.equal(firstReopen.binding.sessionId, original.binding.sessionId);
    assert.deepEqual(firstReopen.durableOutput, original.durableOutput);
    const overflow = disposition === 'uncertain' ? 'overflow without reply' : 'overflow after reply';
    await f.commitNextTurn('wire-overflow-turn');
    await f.send('overflow-continuation', overflow, childId);
    const failed = await f.waitForFailure(childId, 'TRANSPORT_LOST');
    const diag = failed.lastFailure.diagnostic;
    assert.equal(diag.outcome, 'FAILED');
    assert.equal(diag.completeness, 'INCOMPLETE');
    assert.equal(diag.reason, 'TRANSPORT_LOST');
    assert.match(diag.detail, /cause=frame-overflow/);
    assert.equal(diag.sessionClosed, true);
    assert.equal(diag.cleanupComplete, true);
    // Exercise a fence committed after the recovery supervisor saw FAILED.
    if (disposition !== 'uncertain') await f.store.fenceInProcessReconciliation({ childId });
    if (disposition === 'changed binding') {
      f.changeBindingObservation(childId);
    } else if (disposition === 'newer prompt') {
      await f.store.appendMessage({ childId, actor: 'user', messageId: 'newer-fixture-prompt', text: 'Never dispatched' });
    }
    if (disposition === 'uncertain') {
      await f.waitFor(async () => (await f.read(childId)).recoveryFence?.reason === 'IN_PROCESS_RECONCILIATION');
      const intent = await f.ledger.readSendIntent(f.taskId, 'overflow-continuation');
      assert.equal(intent.held, true);
      assert.notEqual(intent.delivery, 'response-observed');
      assert.equal(failed.messages.some(message => message.text === 'Observed before overflow.'), false);
    }
    await f.fireRecovery(30000);
    const after = await f.observed(childId);
    assert.equal(after.automaticResume.attempts, 1);
    assert.equal(f.timers.size, 0);
    if (disposition !== 'settled') {
      assert.equal(after.automaticResume.status, 'held');
      assert.equal(after.automaticResume.reason, disposition === 'uncertain' ? 'transport-delivery-unconfirmed' : 'session-changed');
      await f.send('overflow-continuation', overflow, childId);
      if (disposition === 'uncertain') {
        await f.commitNextTurn('wire-held-continuation-turn');
        await f.send('held-continuation', 'would be a new prompt', childId);
      }
      assert.deepEqual(f.calls.map(call => call.text), [initialPrompt, null, overflow]);
      return;
    }
    assert.equal(after.automaticResume.status, 'recovered', after.automaticResume.reason);
    assert.equal(after.binding.sessionId, original.binding.sessionId);
    assert.equal(after.worktree.path, original.worktree.path);
    assert.equal(after.accessMode, original.accessMode);
    assert.deepEqual(after.durableOutput, failed.durableOutput);
    assert.deepEqual(f.calls.map(call => call.text), [initialPrompt, null, overflow, null]);
    await f.commitNextTurn('wire-settled-continuation-turn');
    await f.send('settled-continuation', 'continue once', childId);
    await f.send('settled-continuation', 'continue once', childId);
    await f.waitFor(async () => (await f.read(childId)).messages.some(message => message.text === 'Authorized reply.'));
    assert.deepEqual(f.calls.map(call => call.text), [initialPrompt, null, overflow, null, 'continue once']);
    assert.ok(f.calls.every(call => call.childId === childId && call.sessionId === original.binding.sessionId));
  });
}

for (const evidence of ['verified', 'missing binding', 'changed binding', 'mismatched journal',
  'mismatched dispatch', 'unconfirmed cleanup', 'revoked grant']) {
  test(`fixture-only Neon zero-output bound recovery with ${evidence}`, { timeout: 35000 }, async t => {
    const f = await wireRecoveryFixture(t, 'agy', {
      projectChild(child) {
        if (child.durableOutput?.bytes !== 0 || child.lastFailure?.diagnostic?.reason !== 'UPDATE_BOUND_EXCEEDED') return child;
        switch (evidence) {
          case 'missing binding': return { ...child, binding: null };
          case 'changed binding': return { ...child, binding: { ...child.binding, connectionId: 'fixture-different-connection' } };
          case 'mismatched journal': return { ...child, lastFailure: { ...child.lastFailure, jobId: 'fixture-different-job' } };
          case 'unconfirmed cleanup': return { ...child, lastFailure: { ...child.lastFailure,
            diagnostic: { ...child.lastFailure.diagnostic, cleanupComplete: false } } };
          default: return child;
        }
      },
      projectDispatch(operation) {
        return evidence === 'mismatched dispatch' && operation?.state === 'held'
          ? { ...operation, requestDigest: '0'.repeat(64) } : operation;
      },
    });
    f.setSendBehavior((_ctx, _transport, _emit, sendWirePrompt) => sendWirePrompt());
    await f.send('zero-first-open', 'interrupted turn');
    const [{ childId }] = (await f.store.list({ parentTaskId: f.taskId })).children;
    const initial = await f.waitForFailure(childId, 'UPDATE_BOUND_EXCEEDED');
    await f.fireRecovery(0);
    const before = await f.observed(childId);
    assert.equal(before.automaticResume.status, 'recovered', before.automaticResume.reason);
    assert.equal(before.binding.sessionId, initial.binding.sessionId);
    const initialPrompt = initial.messages.find(message => message.actor !== 'agent').text;
    await f.commitNextTurn('zero-bound-failure-turn');
    await f.send('zero-bound-continuation', 'zero-output bound', childId);
    const outcome = await f.waitFor(async () => {
      const child = await f.observed(childId);
      return ['waiting', 'held'].includes(child?.automaticResume?.status) && child;
    });
    const failed = await f.read(childId);
    assert.equal(failed.status, 'reconciliation-required');
    assert.equal(failed.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
    assert.equal(failed.lastFailure.diagnostic.reason, 'UPDATE_BOUND_EXCEEDED');
    assert.equal(failed.lastFailure.diagnostic.completeness, 'INCOMPLETE');
    assert.equal(failed.lastFailure.diagnostic.sessionClosed, true);
    assert.equal(failed.lastFailure.diagnostic.cleanupComplete, true);
    assert.equal(failed.durableOutput.bytes, 0);
    assert.equal(failed.durableOutput.jobId, failed.lastFailure.jobId);
    assert.ok(failed.activity.some(event => event.messageId === failed.lastFailure.promptMessageId &&
      event.stage === 'local-write-complete'));
    const intent = await f.ledger.readSendIntent(f.taskId, 'zero-bound-continuation');
    assert.equal(intent.state, 'held');
    assert.notEqual(intent.delivery, 'response-observed');
    assert.deepEqual(f.calls.map(call => call.text), [initialPrompt, null, 'zero-output bound']);
    if (!['verified', 'mismatched dispatch', 'revoked grant'].includes(evidence)) {
      assert.equal(outcome.automaticResume.status, 'held');
      assert.equal(outcome.automaticResume.attempts, 0);
      assert.equal(f.timers.size, 0);
      return;
    }
    assert.equal(outcome.automaticResume.status, 'waiting', outcome.automaticResume.reason);
    if (evidence === 'revoked grant') await f.commitNextTurn('zero-bound-revoke-turn');
    await f.fireRecovery(0);
    const reopened = await f.observed(childId);
    if (evidence !== 'verified') {
      assert.equal(reopened.automaticResume.status, 'held');
      if (evidence === 'mismatched dispatch')
        assert.equal(reopened.automaticResume.reason, 'bound-resume-delivery-unverified');
      assert.deepEqual(f.calls.map(call => call.text), [initialPrompt, null, 'zero-output bound']);
      return;
    }
    assert.equal(reopened.automaticResume.status, 'recovered', reopened.automaticResume.reason);
    assert.equal(reopened.automaticResume.attempts, 1);
    assert.equal(reopened.resumeState.promptFree, true);
    assert.equal(reopened.binding.sessionId, before.binding.sessionId);
    assert.equal(reopened.worktree.path, before.worktree.path);
    assert.equal(reopened.accessMode, before.accessMode);
    assert.deepEqual(reopened.durableOutput, failed.durableOutput);
    assert.deepEqual(reopened.lastFailure, failed.lastFailure);
    assert.deepEqual(await f.ledger.readSendIntent(f.taskId, 'zero-bound-continuation'), intent);
    await f.send('zero-bound-continuation', 'zero-output bound', childId);
    await f.commitNextTurn('zero-bound-held-turn');
    const continuation = await f.send('zero-held-continuation', 'would be a new prompt', childId);
    assert.equal(continuation.json.code, 'prior_delivery_uncertain');
    const resumeWithPrompt = await f.callChatAcp('zero-bound-held-turn', 'zero-held-resume', {
      resume_child_id: childId, message: 'would be sent on resume',
    });
    assert.equal(resumeWithPrompt.json.code, 'prior_delivery_uncertain');
    assert.deepEqual(f.calls.map(call => call.text), [initialPrompt, null, 'zero-output bound', null]);
    assert.ok(f.calls.every(call => call.childId === childId && call.sessionId === before.binding.sessionId));
  });
}

for (const outside of [false, true]) {
  test(`fixture-only Antigravity Neon bound recovery ${outside ? 'holds an unknown write' : 'preserves Playwright artifacts'}`,
    { timeout: 30000 }, async t => {
      const f = await wireRecoveryFixture(t, 'agy');
      const artifacts = [
      'review/screenshot.png', 'review/accessibility.yml', 'review/settings.aria.txt',
      'manifest.json', 'review/report.json', 'preview.html',
    ];
      f.setSendBehavior(async (ctx, _transport, _emit, sendWirePrompt) => {
        if (ctx.text.endsWith('interrupted turn')) {
          const child = await f.read(ctx.childId);
          const output = path.join(child.worktree.path, 'output/playwright');
          await mkdir(path.join(output, 'review'), { recursive: true });
          await Promise.all(artifacts.map(file => writeFile(path.join(output, file), `fixture ${file}`)));
          if (outside) await writeFile(path.join(output, 'generate.cjs'), 'outside source scope');
        }
        return sendWirePrompt();
      });
      await f.send('initial-bound-prompt', 'interrupted turn');
      const [{ childId }] = (await f.store.list({ parentTaskId: f.taskId })).children;
      const before = await f.waitForFailure(childId, 'UPDATE_BOUND_EXCEEDED');
      const initialPrompt = before.messages.find(message => message.actor !== 'agent').text;
      assert.match(initialPrompt, /interrupted turn$/);
      assert.equal(before.lastFailure.diagnostic.reason, 'UPDATE_BOUND_EXCEEDED');
      assert.equal(before.lastFailure.diagnostic.completeness, 'INCOMPLETE');
      assert.equal(before.lastFailure.diagnostic.cleanupComplete, true);
      assert.equal(before.durableOutput.partial, true);
      assert.equal(before.durableOutput.bytes, Buffer.byteLength('Durable partial reply.'));
      const ownershipKey = { parentTaskId: f.taskId, creatorChildId: childId, worktreePath: before.worktree.path };
      const originalScope = (await f.ledger.readCheckoutOwnership(ownershipKey)).scopeDigest;
      assert.match(originalScope, /^[a-f0-9]{64}$/);
      await f.fireRecovery(0);
      if (outside) {
        const held = await f.observed(childId);
        assert.equal(held.automaticResume.status, 'held');
        assert.equal(held.automaticResume.reason, 'retained_work_outside_scope');
        assert.deepEqual(f.calls.map(call => call.text), [initialPrompt]);
        assert.deepEqual(held.durableOutput, before.durableOutput);
        return;
      }
      const reopened = await f.observed(childId);
      assert.equal(reopened.automaticResume.status, 'recovered', reopened.automaticResume.reason);
      assert.equal(reopened.automaticResume.attempts, 1);
      assert.equal(reopened.childId, childId);
      assert.equal(reopened.binding.sessionId, before.binding.sessionId);
      assert.equal(reopened.accessMode, before.accessMode);
      assert.equal(reopened.worktree.path, before.worktree.path);
      assert.equal((await f.ledger.readCheckoutOwnership(ownershipKey)).scopeDigest, originalScope);
      assert.deepEqual(reopened.durableOutput, before.durableOutput);
      for (const file of artifacts) assert.equal(await readFile(path.join(before.worktree.path, 'output/playwright', file), 'utf8'), `fixture ${file}`);
      assert.deepEqual(f.calls.map(call => call.text), [initialPrompt, null]);
      assert.equal(f.calls[1].target, before.worktree.path);
      await f.commitNextTurn('wire-bound-continuation-turn');
      await f.send('authorized-continuation', 'continue once', childId);
      await f.send('authorized-continuation', 'continue once', childId);
      await f.waitFor(async () => (await f.read(childId)).messages.some(message => message.text === 'Authorized reply.'));
      assert.deepEqual(f.calls.map(call => call.text), [initialPrompt, null, 'continue once']);
      assert.ok(f.calls.every(call => call.childId === childId && call.sessionId === before.binding.sessionId));
    });
}

for (const example of [
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'resume' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'steered' },
  { reason: 'EVIDENCE_BOUND_EXCEEDED', mode: 'resume' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'revoked' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'manual-race' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'queued' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'pre-contact-restart' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'post-contact-restart' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'post-contact-unstarted-restart' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'post-contact-drained-restart' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'provider-refusal' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'ambiguous-refusal' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'unknown-drain-refusal' },
  { reason: 'UPDATE_BOUND_EXCEEDED', mode: 'exhausted-refusal' },
]) {
  test(`bound recovery for ${example.reason} handles ${example.mode}`, { timeout: 30000 }, async t => {
    const timers = new Map();
    let refused = false;
    const f = await setupIsolatedWriterSessionFixture(t, {
      agentKind: 'agy', modelId: 'fixture-model', effortId: 'default',
      steering: example.mode === "steered",
      suppressResumeDrainProof: example.mode === 'unknown-drain-refusal',
      deferFirstResumeDrain: ['ambiguous-refusal', 'unknown-drain-refusal'].includes(example.mode),
      async resumeBehavior(transport) {
        if (!example.mode.endsWith('refusal') || (refused && example.mode !== 'exhausted-refusal')) return;
        refused = true;
        transport.close();
        await transport.reap();
        throw new Error(example.mode === 'provider-refusal' ? 'Fixture resume refused' : 'Fixture resume outcome unknown');
      },
      automaticResumeClock: {
        schedule(fn, delay) {
          const key = Symbol();
          timers.set(key, { fn, delay });
          return key;
        },
        cancel(key) { timers.delete(key); },
      },
    });
    const partial = 'Retained fixture output.';
    let startedPrompt;
    let finishPrompt;
    const started = new Promise(resolve => { startedPrompt = resolve; });
    const finish = new Promise(resolve => { finishPrompt = resolve; });
    t.after(finishPrompt);
    t.signal.addEventListener('abort', finishPrompt, { once: true });
    f.setSendBehavior(async (ctx, transport, emitOutput) => {
      if (["queued", "steered"].includes(example.mode)) startedPrompt();
      await ctx.onLocalWrite?.({ method: 'session/prompt', completed: true, requestId: 1, observedAt: new Date().toISOString() });
      await emitOutput(partial);
      if (["queued", "steered"].includes(example.mode)) await finish;
      transport.close();
      await transport.reap();
      return {
        turnComplete: false, sessionClosed: true, cleanupComplete: true,
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: example.reason },
        messages: [{ actor: 'agent', text: partial, messageId: 'bound-partial-output' }],
      };
    });
    await f.commitTurn('automatic-bound-turn');
    const initial = f.callChatAcp('automatic-bound-turn', 'open-bound-case', {
      target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'bound-recovery',
      source_revision: f.initialHead, write_scope: { prefixes: ['.'] }, intent_id: 'bound-fixture-open',
      message: 'Only the original prompt should be sent.',
    });
    if (["queued", "steered"].includes(example.mode)) {
      await Promise.race([started, initial.then(() => { throw new Error('fixture prompt never reached the queue barrier'); })]);
      const barrierTimeout = setTimeout(finishPrompt, 8000);
      try {
        const [{ childId }] = (await f.store.list({ parentTaskId: f.taskId })).children;
        if (example.mode === "steered") {
          const scope = { conversationId: f.taskId, childId };
          const { messageId } = (await f.getHost().read(scope)).json.child.turnControls;
          const steered = await f.getHost().sendGrantedFollowUp({ ...scope, steerTurnMessageId: messageId,
            message: "steer the original turn", idempotencyKey: "bound-steer-test" });
          assert.equal(steered.json?.steered, true, steered.error);
        } else {
          const next = { conversationId: f.taskId, projectRoot: f.root, agentKind: 'agy',
            agentConfig: f.agentConfig, targetMode: 'isolated-worktree', childId,
            writeScope: { prefixes: ['.'] }, message: 'Separately authorized continuation.' };
          const grant = await f.getHost().commitOwnerDirectSend(next);
          assert.equal(grant.ok, true, grant.error);
          const queued = await f.getHost().send({ ...next, ownerDirectToken: grant.json.ownerDirectToken });
          assert.equal(queued.ok, true, queued.error);
          assert.equal(queued.json.queued, true);
        }
      } finally { clearTimeout(barrierTimeout); finishPrompt(); }
    }
    await initial;
    const [{ childId }] = (await f.store.list({ parentTaskId: f.taskId })).children;
    const before = (await f.store.read({ childId })).child;
    assert.equal(before.lastFailure?.diagnostic.reason, example.reason);
    if (example.mode === "steered") {
      assert.ok(before.activity.some(event => event.stage === "steered" &&
        event.steeredTurnMessageId === before.lastFailure.promptMessageId));
    }
    assert.equal(before.durableOutput?.partial, true);
    assert.equal(before.durableOutput?.bytes, Buffer.byteLength(partial));
    assert.equal(timers.size, 1);
    const [[key, task]] = timers;
    assert.equal(task.delay, 0);
    timers.delete(key);

    if (example.mode.endsWith('-restart')) {
      const key = createHash('sha256').update(JSON.stringify([
        childId, before.lastFailure.promptMessageId, before.binding,
      ])).digest('hex');
      const claim = await f.store.claimResume({
        childId, parentTaskId: f.taskId, expectedBinding: before.binding, actor: 'codex', text: '',
        sessionHomeChildId: before.sessionHomeChildId ?? childId,
        autoBoundResume: { key, head: before.historyHead, assertCurrent: () => true },
      });
      if (example.mode.startsWith('post-contact-'))
        await f.store.markResumeContact({ childId, attemptId: claim.attemptId });
      const exactScope = ['post-contact-drained-restart', 'post-contact-unstarted-restart'].includes(example.mode);
      if (exactScope) {
        const scope = await f.scopes.prepare(childId, { resumeAttemptId: claim.attemptId });
        assert.equal(await f.scopes.abandonUnstarted(scope), true);
      }
      if (example.mode === 'post-contact-drained-restart') {
        await f.store.fenceInProcessReconciliation({ childId });
        for (const title of [RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED,
          RECONCILIATION_PROGRESS.UNCLASSIFIED_RECONCILIATION]) {
          await f.store.setProgress({ childId, progress: {
            kind: 'status', title, status: 'failed', observedAt: new Date().toISOString(),
          } });
        }
      }
      await f.recreateHost();
      await f.getHost().read({ conversationId: f.taskId, childId });
      const after = (await f.store.read({ childId })).child;
      assert.equal(after.autoBoundResumeKey, key);
      if (example.mode.startsWith('post-contact-')) {
        assert.equal(after.resumeState?.contactPossible, true);
      } else {
        assert.equal(after.resumeState, undefined);
        assert.equal(after.status, 'failed');
      }
      await task.fn();
      assert.equal(f.stats().resumes, 0);
      assert.equal(f.stats().prompts, 1);
      assert.deepEqual(after.durableOutput, before.durableOutput);
      if (exactScope) {
        await f.commitTurn('resume-after-host-restart');
        const resumed = await f.callChatAcp('resume-after-host-restart', 'resume-interrupted-claim', {
          resume_child_id: childId, message: '',
        });
        assert.equal(resumed.raw.success, true, resumed.json.reconciliationReason ?? resumed.json.code);
        const reopened = (await f.store.read({ childId })).child;
        assert.equal(reopened.binding.sessionId, before.binding.sessionId);
        assert.equal(reopened.worktree.rootIdentity, before.worktree.rootIdentity);
        assert.deepEqual(reopened.durableOutput, before.durableOutput);
        assert.deepEqual(reopened.messages, before.messages);
        assert.equal(f.stats().resumes, 1);
        assert.equal(f.stats().prompts, 1);
      }
      return;
    }

    if (example.mode === 'revoked') {
      await f.commitTurn('revoked-bound-turn');
      await task.fn();
      const after = (await f.store.read({ childId })).child;
      assert.deepEqual(after.binding, before.binding);
      assert.equal(after.autoBoundResumeKey, undefined);
      assert.equal(f.stats().resumes, 0);
      assert.equal(f.stats().prompts, 1);
      return;
    }

    if (example.mode === 'manual-race') {
      const manual = await f.callChatAcp('automatic-bound-turn', 'manual-bound-resume', {
        resume_child_id: childId, message: '',
      });
      assert.equal(manual.raw.success, true, manual.json.error);
    }
    if (example.mode === 'queued') {
      f.setSendBehavior(async ctx => {
        const reopened = (await f.store.read({ childId })).child;
        assert.equal(reopened.resumeState?.phase, 'open');
        assert.equal(ctx.sessionId, before.binding.sessionId);
        assert.equal(ctx.text, 'Separately authorized continuation.');
        await ctx.onLocalWrite?.({ method: 'session/prompt', completed: true, requestId: 2, observedAt: new Date().toISOString() });
        return { turnComplete: true, sessionClosed: false, nextJobId: 'after-queued-continuation',
          messages: [{ actor: 'agent', text: 'Continued.', messageId: 'queued-continuation-result' }] };
      });
    }
    await Promise.all([task.fn(), task.fn()]);
    await task.fn();
    if (example.mode.endsWith('refusal')) {
      const after = (await f.store.read({ childId })).child;
      assert.equal(f.stats().resumes, 1);
      assert.equal(f.stats().prompts, 1);
      assert.match(after.autoBoundResumeKey ?? '', /^[a-f0-9]{64}$/);
      assert.deepEqual(after.durableOutput, before.durableOutput);
      assert.deepEqual(after.messages, before.messages);
      assert.deepEqual(after.binding, before.binding);
      if (example.mode === 'unknown-drain-refusal') {
        assert.equal(timers.size, 0);
        assert.equal(after.resumeState?.contactPossible, true);
        const inspected = await f.getHost().read({ conversationId: f.taskId, childId });
        assert.equal(inspected.json.child.automaticResume.reason, 'cleanup-generation-unverified');
        assert.equal(inspected.json.child.recoveryDecision.actions.resume.allowed, false);
        return;
      }
      const waiting = await f.getHost().read({ conversationId: f.taskId, childId });
      assert.equal(waiting.json.child.automaticResume.status, 'waiting', waiting.json.child.automaticResume.reason);
      assert.ok(after.retiredResumeAttemptId);
      assert.equal(after.resumeState, undefined);
      assert.equal(timers.size, 1);
      const [[retryKey, retry]] = timers;
      timers.delete(retryKey);
      assert.ok(retry.delay > 0);
      await Promise.all([retry.fn(), retry.fn()]);
      if (example.mode === 'exhausted-refusal') {
        assert.equal(timers.size, 1);
        const [[lastKey, last]] = timers;
        timers.delete(lastKey);
        await Promise.all([last.fn(), last.fn()]);
        const exhausted = await f.getHost().read({ conversationId: f.taskId, childId });
        assert.equal(exhausted.json.child.automaticResume.status, 'exhausted');
        assert.equal(exhausted.json.child.automaticResume.attempts, 3);
        assert.equal(exhausted.json.child.recoveryDecision.actions.resume.allowed, true);
        assert.equal(timers.size, 0);
        assert.equal(f.stats().resumes, 3);
        assert.equal(f.stats().prompts, 1);
        const saved = (await f.store.read({ childId })).child;
        assert.deepEqual(saved.binding, before.binding);
        assert.deepEqual(saved.messages, before.messages);
        assert.deepEqual(saved.durableOutput, before.durableOutput);
        assert.equal(saved.worktree.rootIdentity, before.worktree.rootIdentity);
        return;
      }
      const reopened = (await f.store.read({ childId })).child;
      const inspected = await f.getHost().read({ conversationId: f.taskId, childId });
      assert.equal(inspected.json.child.automaticResume.status, 'recovered', inspected.json.child.automaticResume.reason);
      assert.equal(timers.size, 0);
      assert.equal(reopened.binding.sessionId, before.binding.sessionId);
      assert.notEqual(reopened.binding.connectionId, before.binding.connectionId);
      assert.equal(reopened.worktree.rootIdentity, before.worktree.rootIdentity);
      assert.deepEqual(reopened.durableOutput, before.durableOutput);
      assert.deepEqual(reopened.messages, before.messages);
      assert.equal(f.stats().resumes, 2);
      assert.equal(f.stats().prompts, 1);
      if (example.mode === 'provider-refusal') {
        const text = 'fresh continuation after recovery';
        f.setSendBehavior(async ctx => {
          assert.equal(ctx.sessionId, before.binding.sessionId);
          assert.equal(ctx.text, text);
          await ctx.onLocalWrite({ method: 'session/prompt', completed: true, requestId: 2,
            observedAt: new Date().toISOString() });
          return { turnComplete: true, sessionClosed: false, nextJobId: 'continuation-job',
            messages: [{ actor: 'agent', text: 'continuation completed', messageId: 'fresh-continuation-reply' }] };
        });
        const args = { child_id: childId, target_mode: 'isolated-worktree', source_revision: f.initialHead,
          write_scope: { prefixes: ['src'] }, message: text, intent_id: 'fresh-continuation' };
        for (const call of ['fresh-continuation-first', 'fresh-continuation-repeat']) {
          const continuation = await f.callChatAcp('automatic-bound-turn', call, args);
          assert.equal(continuation.raw.success, true, continuation.json.code);
        }
        assert.equal(f.stats().prompts, 2);
      }
      return;
    }
    const after = (await f.store.read({ childId })).child;
    const inspection = await f.getHost().read({ conversationId: f.taskId, childId });
    assert.equal(f.stats().resumes, 1, inspection.json?.child?.automaticResume?.reason);
    if (example.mode === 'queued') {
      const deadline = Date.now() + 5000;
      let delivered = false;
      while (Date.now() < deadline) {
        const child = (await f.store.read({ childId })).child;
        delivered = child.messages.some(message => message.text === 'Continued.');
        if (delivered) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(f.stats().prompts, 2);
      assert.equal(delivered, true);
      return;
    }
    assert.equal(f.stats().prompts, 1);
    assert.equal(after.status, 'running');
    assert.equal(after.progress.status, 'idle');
    assert.equal(after.binding.sessionId, before.binding.sessionId);
    assert.equal(after.worktree.path, before.worktree.path);
    assert.deepEqual(after.durableOutput, before.durableOutput);
    if (example.mode === 'resume') {
      assert.match(after.autoBoundResumeKey ?? '', /^[a-f0-9]{64}$/);
      assert.notEqual(after.binding.connectionId, before.binding.connectionId);
      assert.equal(after.worktree.rootIdentity, before.worktree.rootIdentity);
      assert.equal(inspection.json.child.automaticResume.status, 'recovered');
      assert.equal(inspection.json.child.automaticResume.maxAttempts, 3);
    }
    assert.equal(timers.size, 0);
  });
}

test('queued follow-up drained while reconciliation-required gets not-dispatched delivery (#21 forward fix)', async t => {
  const f = await setupIsolatedWriterSessionFixture(t, { agentKind: 'agy', modelId: 'gemini-pro-orchestrator-neon', effortId: 'high' });
  let releaseP1;
  const p1Started = new Promise(resolve => {
    f.setSendBehavior(async ({ target }, transport) => {
      resolve();
      await new Promise(r => { releaseP1 = r; });
      await writeFile(path.join(target, 'src/index.js'), 'export const partialWork = true;\n');
      transport?.close();
      await transport?.reap();
      return {
        turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED' },
        messages: [],
      };
    });
  });

  await f.commitTurn('turn-1');
  const p1Promise = f.callChatAcp('turn-1', 'call-1', {
    agent_kind: 'agy', model_id: 'gemini-pro-orchestrator-neon', effort_id: 'high',
    target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
    source_revision: f.initialHead, purpose_label: 'Bound exceeded with queued follow-up',
    write_scope: { prefixes: ['src'] }, intent_id: 'intent_p1_forward',
    message: 'Initial workhorse turn',
  });
  await p1Started;
  const childList = await f.store.list({ parentTaskId: f.taskId });
  const childId = childList.children[0].childId;

  // Enqueue an authorized owner follow-up while P1 is in flight.
  const followReq = {
    conversationId: f.taskId, projectRoot: f.root, agentKind: 'agy',
    agentConfig: f.agentConfig, targetMode: 'isolated-worktree', childId,
    writeScope: { prefixes: ['src'] }, message: 'Queued follow-up',
  };
  const direct = await f.getHost().commitOwnerDirectSend(followReq);
  assert.equal(direct.ok, true, direct.error);
  const qRes = await f.getHost().send({ ...followReq, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(qRes.ok, true, qRes.error);
  assert.equal(qRes.json.queued, true);

  releaseP1();
  const p1Res = await p1Promise;
  assert.equal(p1Res.json.status, 'reconciliation-required');

  // Wait for queued follow-up drain to observe reconciliation-required and fail cleanly without uncertain delivery.
  const qDir = path.join(f.rootDir, 'follow-up-queues', childId);
  const deadline = Date.now() + 5_000;
  let qFiles = await readdir(qDir).catch(() => []);
  while (Date.now() < deadline && qFiles.length > 0) {
    await new Promise(r => setTimeout(r, 25));
    qFiles = await readdir(qDir).catch(() => []);
  }
  assert.equal(qFiles.length, 0, 'drained pre-dispatch refusal must not leave an uncertain queue row');

  // Also verify a direct follow-up attempted after reconciliation-required returns delivery='not-dispatched'.
  const lateDirect = await f.getHost().commitOwnerDirectSend({ ...followReq, message: 'Late follow-up' });
  assert.equal(lateDirect.ok, true, lateDirect.error);
  const lateRes = await f.getHost().send({
    ...followReq, message: 'Late follow-up', ownerDirectToken: lateDirect.json.ownerDirectToken,
  });
  assert.equal(lateRes.ok, false);
  assert.equal(lateRes.delivery, 'not-dispatched');

  const inspect = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(inspect.json.child.recoveryDecision.recoveryClass, 'bound-exceeded-partial-output');
  assert.equal(inspect.json.child.recoveryDecision.proof.queueBlocked, false);
  assert.equal(inspect.json.child.recoveryDecision.actions.resume.allowed, true);

  await f.commitTurn('turn-resume');
  const resumed = await f.callChatAcp('turn-resume', 'call-resume', { resume_child_id: childId, message: '' });
  assert.equal(resumed.raw.success, true, resumed.raw.contentItems[0].text);
  assert.equal(resumed.json.childId, childId);
  assert.equal(resumed.json.resumed, true);
  assert.equal(f.stats().resumes, 1);
  assert.equal(f.stats().prompts, 1);
});

for (const [targetMode, next] of [['isolated-worktree', 'resume'], ['current-branch', 'resume'],
  ['isolated-worktree', 'replacement'], ['current-branch', 'replacement'], ['isolated-worktree', 'changed checkout'],
  ['isolated-worktree', 'prompted dispatch resume'], ['current-branch', 'prompted dispatch resume']]) {
  test(`a closed AGY ${targetMode} writer keeps its write scope for ${next} after a refused resume`, async t => {
    let refuse = false;
    const f = await setupIsolatedWriterSessionFixture(t, { targetMode, confirmCancel: true,
      verifySessionAdmission: async () => {
        if (refuse) throw Error('Antigravity selection, target, or runtime is stale (runtime-unavailable)');
      } });
    const writer = { agent_kind: 'agy', model_id: 'gemini-pro-orchestrator-neon', effort_id: 'high',
      target_mode: targetMode, council_role: 'workhorse', phase_id: 'implement', source_revision: f.initialHead,
      write_scope: { prefixes: ['src'] } };
    await f.commitTurn('turn-1');
    const started = await f.callChatAcp('turn-1', 'call-1', { ...writer, purpose_label: 'Closed writer',
      intent_id: 'intent_closed_writer', message: 'Do the work' });
    assert.equal(started.raw.success, true, started.raw.contentItems[0].text);
    const childId = started.json.childId;
    const closed = await f.getHost().cancel({ conversationId: f.taskId, childId });
    assert.equal(closed.ok, true, closed.error);
    const before = (await f.store.read({ childId })).child;

    refuse = true;
    for (const attempt of [1, 2]) {
      await f.commitTurn(`turn-refused-${attempt}`);
      const refused = await f.callChatAcp(`turn-refused-${attempt}`, `call-refused-${attempt}`,
        { resume_child_id: childId, message: '' });
      assert.equal(refused.raw.success, false);
      assert.equal(refused.json.code, 'resume_admission_refused', refused.raw.contentItems[0].text);
      assert.equal(refused.json.delivery, 'not-dispatched');
      assert.match(refused.json.error, /runtime-unavailable/);
      const after = (await f.store.read({ childId })).child;
      assert.equal(after.status, before.status);
      assert.notEqual(after.resumeState?.phase, 'starting');
      assert.equal(after.recoveryFence, undefined);
    }
    assert.equal(f.stats().resumes, 0, 'a refused admission never reaches the launch');

    refuse = false;
    if (next === 'changed checkout') await writeFile(path.join(before.worktree.path, 'src/index.js'), 'export const late = true;\n');
    await f.commitTurn('turn-next');
    const prompted = next === 'prompted dispatch resume';
    const promptedResume = { resume_child_id: childId, message: 'Go on. '.repeat(95), completion: 'dispatch',
      intent_id: 'closed_writer_prompted' };
    const continued = await f.callChatAcp('turn-next', 'call-next', prompted ? promptedResume : next === 'resume'
      ? { resume_child_id: childId, message: '' }
      : { ...writer, reopen_child_id: childId, intent_id: 'intent_replacement', message: 'Go on' });
    if (next === 'changed checkout') {
      assert.equal(continued.raw.success, false, 'an edit after the recorded release still needs reconciliation');
      assert.equal(continued.json.delivery, 'not-dispatched');
      assert.equal(f.stats().prompts, 1);
      return;
    }
    assert.equal(continued.raw.success, true, continued.raw.contentItems[0].text);
    assert.equal(continued.json.childId === childId, prompted || next === 'resume');
    assert.equal(f.stats().resumes, prompted || next === 'resume' ? 1 : 0);
    assert.equal(f.stats().prompts, next === 'resume' ? 1 : 2);
    if (!prompted) return;
    assert.notEqual(continued.json.completion, 'dispatch', 'a writer is never acknowledged early');
    // The same intent is the same send, whichever completion the retry names.
    for (const completion of ['dispatch', 'settled']) {
      await f.callChatAcp('turn-next', `call-retry-${completion}`, { ...promptedResume, completion });
      assert.equal(f.stats().prompts, 2);
      assert.equal(f.stats().resumes, 1);
    }
  });
}

// A resume that carried a prompt and was refused as stale, after the runtime was
// upgraded. `early` is refused by the admission check; `held` is the record an
// older host left behind, refused only after it marked possible contact.
// `unscoped` is a real launch by another host instance that has no scope manager.
async function refusedPromptResume(t, targetMode, refusal, { message = 'Go on', branded = false, otherHost = false } = {}) {
  let refuse = null;
  const unscoped = { enabled: false, launched: null };
  const stale = async options => { if (refuse) await refuse(options); };
  const f = await setupIsolatedWriterSessionFixture(t, { targetMode, confirmCancel: true, onUnscopedResume: unscoped,
    ...(refusal === 'early' ? { verifySessionAdmission: stale } : { onResumeSession: stale }) });
  const writer = { agent_kind: 'agy', model_id: 'gemini-pro-orchestrator-neon', effort_id: 'high',
    target_mode: targetMode, council_role: 'workhorse', phase_id: 'implement', source_revision: f.initialHead,
    write_scope: { prefixes: ['src'] } };
  await f.commitTurn('turn-1');
  const started = await f.callChatAcp('turn-1', 'call-1', { ...writer, purpose_label: 'Closed writer',
    intent_id: 'intent_closed_writer', message: 'Do the work' });
  const childId = started.json.childId;
  await f.getHost().cancel({ conversationId: f.taskId, childId });
  f.agentConfig.runtimeRevision = 'c'.repeat(64);
  if (otherHost) await f.recreateHost();
  if (refusal === 'unscoped') {
    unscoped.enabled = true;
    unscoped.launched = async transport => { unscoped.transport = transport; throw Error('session/resume failed'); };
  } else refuse = async options => {
    if (refusal === 'prepared')
      await f.scopes.prepare(childId, { resumeAttemptId: options.trustedHost.resumeAttemptId });
    const stale = Error('Antigravity selection, target, or runtime is stale');
    throw branded ? beforeTransportRefusal(stale) : stale;
  };
  await f.commitTurn('turn-2');
  const refused = await f.callChatAcp('turn-2', 'call-2', message === '' ? { resume_child_id: childId, message }
    : { ...writer, resume_child_id: childId, intent_id: 'intent_refused_resume', message });
  refuse = null;
  unscoped.enabled = false;
  assert.equal(refused.raw.success, false);
  assert.equal(f.stats().prompts, 1);
  const child = async () => (await f.store.read({ childId })).child;
  return { f, writer, childId, refused, child, unscoped };
}

for (const targetMode of ['isolated-worktree', 'current-branch']) for (const refusal of ['early', 'held']) {
  for (const next of ['resume', 'replacement']) {
    test(`an AGY ${targetMode} prompt refused ${refusal} across an upgrade allows ${next}`, async t => {
      const { f, writer, childId, refused, child } = await refusedPromptResume(t, targetMode, refusal);
      if (refusal === 'early') {
        assert.equal(refused.json.code, 'resume_admission_refused');
        assert.equal(refused.json.delivery, 'not-dispatched');
        assert.equal((await child()).status, 'cancelled');
      } else {
        const held = await child();
        assert.equal(held.status, 'reconciliation-required');
        assert.equal(held.resumeState.contactPossible, true);
        assert.equal(held.resumeState.promptFree, false);
        // The fix is installed by a restart, so the claim is recovered by a new host.
        await f.recreateHost();
        if (next === 'resume') {
          await f.commitTurn('turn-3');
          const recovered = await f.callChatAcp('turn-3', 'call-3', { resume_child_id: childId, message: '' });
          assert.equal(recovered.json.code, 'resume_recovered_retry');
        } else {
          const closed = await f.getHost().closeFailedTurn({ conversationId: f.taskId, childId });
          assert.equal(closed.ok, true);
        }
        assert.equal((await child()).status, 'failed');
      }
      assert.equal((await child()).activity.at(-1).prelaunchInterrupted, true);
      await f.commitTurn('turn-4');
      const result = await f.callChatAcp('turn-4', 'call-4', next === 'resume'
        ? { resume_child_id: childId, message: '' }
        : { ...writer, reopen_child_id: childId, intent_id: 'intent_replacement', message: 'New work' });
      assert.equal(result.raw.success, true);
      // Only the new replacement prompt is sent; the refused one never is.
      assert.equal(f.stats().prompts, next === 'resume' ? 1 : 2);
      assert.equal(f.stats().resumes, next === 'resume' ? 1 : 0);
      if (next === 'resume') assert.equal((await child()).runtimeRevision, 'c'.repeat(64));
    });
  }
}

// The scope record of these claims looks exactly like the one of a resume that
// never launched. Only positive no-launch evidence may tell them apart.
async function assertClaimStaysHeld({ f, childId, child }) {
  const before = await child();
  const scope = await f.scopes.inspectState(childId, before.binding);
  assert.equal(scope.state, 'drained');
  assert.equal(scope.bindingMatches, true);
  assert.notEqual(scope.resumeAttemptId, before.resumeState.attemptId);
  const view = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(view.json.child.recoveryDecision.actions.resume.allowed, false);
  assert.equal(view.json.child.recoveryDecision.actions.closeForReplacement.allowed, false);
  await f.commitTurn('turn-3');
  const resumed = await f.callChatAcp('turn-3', 'call-3', { resume_child_id: childId, message: '' });
  assert.equal(resumed.json.code, 'resume_reconciliation_required');
  assert.equal((await f.getHost().closeFailedTurn({ conversationId: f.taskId, childId })).ok, false);
  const held = await child();
  assert.equal(held.status, 'reconciliation-required');
  assert.equal(held.resumeState.attemptId, before.resumeState.attemptId);
}

for (const targetMode of ['isolated-worktree', 'current-branch']) {
  test(`an AGY ${targetMode} resume launched without a scope manager stays held`, async t => {
    const held = await refusedPromptResume(t, targetMode, 'unscoped', { otherHost: true });
    // The agent process really started. After a restart no live registry entry
    // or process reveals that, so only the missing evidence keeps the claim.
    process.kill(held.unscoped.transport.identity.pid, 0);
    await held.f.recreateHost();
    await assertClaimStaysHeld(held);
  });
  test(`an AGY ${targetMode} no-prompt resume refused before transport reopens from its receipt`, async t => {
    const { f, childId, child } = await refusedPromptResume(t, targetMode, 'held',
      { message: '', branded: true, otherHost: true });
    assert.equal((await child()).status, 'reconciliation-required');
    await f.recreateHost();
    const view = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
    assert.equal(view.json.child.recoveryDecision.actions.resume.allowed, true);
    await f.commitTurn('turn-3');
    const recovered = await f.callChatAcp('turn-3', 'call-3', { resume_child_id: childId, message: '' });
    assert.equal(recovered.json.code, 'resume_recovered_retry');
    await f.commitTurn('turn-4');
    const resumed = await f.callChatAcp('turn-4', 'call-4', { resume_child_id: childId, message: '' });
    assert.equal(resumed.raw.success, true);
    assert.equal(f.stats().prompts, 1);
  });
}

test('an AGY no-prompt resume without a no-launch receipt stays held', async t => {
  await assertClaimStaysHeld(await refusedPromptResume(t, 'isolated-worktree', 'held', { message: '' }));
});

for (const targetMode of ['isolated-worktree', 'current-branch']) {
  test(`an AGY ${targetMode} resume that reached launch preparation stays held`, async t => {
    const { f, childId, child } = await refusedPromptResume(t, targetMode, 'prepared');
    await f.commitTurn('turn-3');
    const resumed = await f.callChatAcp('turn-3', 'call-3', { resume_child_id: childId, message: '' });
    assert.equal(resumed.raw.success, false);
    assert.equal(resumed.json.code, 'resume_reconciliation_required');
    const held = await child();
    assert.equal(held.status, 'reconciliation-required');
    assert.equal(held.activity.some(entry => entry.prelaunchInterrupted === true), false);
    assert.equal(f.stats().prompts, 1);
    assert.equal(f.stats().resumes, 0);
  });
}

for (const mode of ['positive-proven-not-dispatched', 'negative-contact-possible', 'negative-adapter-invoked', 'negative-missing-intent']) {
  test(`UPDATE_BOUND_EXCEEDED with retained queue row handles ${mode} (#21)`, async t => {
    const f = await setupIsolatedWriterSessionFixture(t, { agentKind: 'agy', modelId: 'gemini-pro-orchestrator-neon', effortId: 'high' });
    f.setSendBehavior(async ({ target }, transport) => {
      await writeFile(path.join(target, 'src/index.js'), 'export const kept = true;\n');
      transport?.close();
      await transport?.reap();
      return {
        turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED' },
        messages: [{ actor: 'agent', text: 'partial progress before bound', messageId: 'm_partial_1' }],
      };
    });

    await f.commitTurn('turn-1');
    const started = await f.callChatAcp('turn-1', 'call-1', {
      agent_kind: 'agy', model_id: 'gemini-pro-orchestrator-neon', effort_id: 'high',
      target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
      source_revision: f.initialHead, purpose_label: 'Fix post-build ACP review findings fixture',
      write_scope: { prefixes: ['src'] }, intent_id: 'intent_p1_21',
      message: 'Turn 1',
    });
    const childId = started.json.childId;
    // Modern closed failures settle. Recreate the older durable hold before
    // seeding the historical queue and its custody evidence.
    assert.equal(started.json.status, 'failed');
    await f.store.fenceInProcessReconciliation({ childId });
    await f.store.setStatus({ childId, status: 'reconciliation-required' });

    // Mint historical P2 failed/uncertain queue row whose pre-dispatch send-intent records non-contact,
    // plus prelaunch-interrupted P3.
    const p2Id = 'm_p2_followup';
    const p3Id = 'm_p3_prelaunch';
    const intentId = 'intent_p2_21';
    if (mode !== 'negative-missing-intent') {
      const fields = { writeScope: createHash('sha256').update(JSON.stringify({ prefixes: ['src'] })).digest('hex') };
      const reqDigest = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
      await f.ledger.reserveSendIntent({
        intentId, parentTaskId: f.taskId, childId, promptMessageId: p2Id,
        requestDigest: reqDigest, fieldDigests: fields,
      });
      if (mode === 'negative-contact-possible') {
        await f.ledger.updateSendIntent(f.taskId, intentId, { contactPossible: true, requireCurrentDispatcher: true });
      }
    }
    await f.store.appendMessage({ childId, messageId: p2Id, actor: 'codex', text: 'Followup 2' });
    if (mode === 'negative-adapter-invoked') {
      await f.store.recordActivity({ childId, messageId: p2Id, stage: 'adapter-invoked' });
    }
    await f.store.recordActivity({ childId, messageId: p2Id, stage: 'failed-unconfirmed' });
    await f.store.appendMessage({ childId, messageId: p3Id, actor: 'codex', text: 'Followup 3' });
    await f.store.recordActivity({ childId, messageId: p3Id, stage: 'failed-unconfirmed', prelaunchInterrupted: true });

    const qDir = path.join(f.rootDir, 'follow-up-queues', childId);
    await mkdir(qDir, { recursive: true });
    const qBody = {
      schema: 1, bootId: 'prior-boot-id', childId, parentTaskId: f.taskId, messageId: p2Id,
      intentId, actor: 'codex', text: 'Followup 2', targetMode: 'isolated-worktree',
      agentKind: 'agy', modelId: 'gemini-pro-orchestrator-neon', effortId: 'high',
      ordinal: 2, queuedAt: '2026-11-24T18:01:00.000Z', startedAt: '2026-11-24T18:01:59.000Z',
      settledAt: '2026-11-24T18:02:06.000Z', state: 'failed', delivery: 'uncertain',
      reason: 'this child task needs reconciliation before another message can be sent',
      custodyHold: null, custodyCohortId: null, custodyCohortMembers: null, ack: null,
    };
    const integrity = createHash('sha256').update(JSON.stringify(qBody)).digest('hex');
    await writeFile(path.join(qDir, `${p2Id}.json`), JSON.stringify({ ...qBody, integrity }));

    await f.recreateHost();
    const inspect = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
    const expectAllowed = mode === 'positive-proven-not-dispatched';
    assert.equal(inspect.json.child.recoveryDecision.actions.resume.allowed, expectAllowed);
    assert.equal(inspect.json.child.recoveryDecision.proof.queueBlocked, !expectAllowed);

    await f.commitTurn('turn-resume');
    const reopened = await f.callChatAcp('turn-resume', 'call-resume', { resume_child_id: childId, message: '' });
    if (!expectAllowed) {
      assert.equal(reopened.raw.success, false);
      assert.equal(reopened.json.code, 'resume_reconciliation_required');
      assert.equal(f.stats().resumes, 0);
      assert.equal((await f.store.read({ childId })).child.status, 'reconciliation-required');
      return;
    }
    assert.equal(reopened.raw.success, true, reopened.raw.contentItems[0].text);
    assert.equal(reopened.json.childId, childId);
    assert.equal(reopened.json.resumed, true);
    assert.equal(reopened.json.promptFree, true);
    assert.equal(f.stats().resumes, 1);
    assert.equal(f.stats().prompts, 1);
    const after = (await f.store.read({ childId })).child;
    assert.equal(after.binding.sessionId, 'sess-agy-1');
    assert.equal(after.recoveryFence, undefined);
    assert.equal(await readFile(path.join(after.worktree.path, 'src/index.js'), 'utf8'), 'export const kept = true;\n');
  });
}

test('same-scope retained failure does not fence while changed scope is refused before dispatch (#18 forward fix)', async t => {
  const runFollowUpCase = async (followUpScope, suffix) => {
    const f = await setupIsolatedWriterSessionFixture(t, { agentKind: 'claude-code', modelId: 'opus', effortId: 'high' });
    await f.commitTurn(`turn-1-${suffix}`);
    const p1 = await f.callChatAcp(`turn-1-${suffix}`, `call-1-${suffix}`, {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
      target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
      source_revision: f.initialHead, purpose_label: 'Same-scope forward fix',
      write_scope: { prefixes: ['src'] }, intent_id: `intent_p1_${suffix}`,
      message: 'Turn 1',
    });
    const childId = p1.json.childId;
    assert.equal(p1.json.status, 'running');

    f.setSendBehavior(async ({ onLocalWrite }) => {
      await onLocalWrite?.({ method: 'session/prompt', completed: true, requestId: 2, observedAt: new Date().toISOString() });
      return {
        turnComplete: false, sessionClosed: false, sessionRetained: true, nextJobId: `job-retained-${suffix}`,
        terminalSummary: {
          outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR',
          claudeUsageLimit: "You've hit your 5-hour limit · resets 12:50am (Asia/Kolkata)",
        },
        messages: [{ actor: 'agent', text: "Work\nYou've hit your 5-hour limit · resets 12:50am (Asia/Kolkata)", messageId: `m_limit_${suffix}` }],
      };
    });

    const priorPrompts = f.stats.prompts;
    await f.commitTurn(`turn-2-${suffix}`);
    const followUp = await f.callChatAcp(`turn-2-${suffix}`, `call-2-${suffix}`, {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
      target_mode: 'isolated-worktree', child_id: childId,
      write_scope: followUpScope, intent_id: `intent_p2_${suffix}`,
      message: 'Follow-up turn',
    });
    return { priorPrompts, f, childId, followUp, child: (await f.store.read({ childId })).child };
  };

  const sameScope = await runFollowUpCase({ prefixes: ['src'] }, 'same_18');
  assert.equal(sameScope.followUp.json.ok, false);
  assert.equal(sameScope.f.stats().prompts, 2);
  assert.equal(sameScope.child.status, 'running');
  assert.equal(sameScope.child.recoveryFence, undefined);

  const changedScope = await runFollowUpCase({ prefixes: ['docs'] }, 'changed_18');
  assert.equal(changedScope.followUp.json.ok, false);
  assert.equal(changedScope.followUp.json.code, 'scope_changed');
  assert.equal(changedScope.f.stats.prompts, changedScope.priorPrompts);
  assert.equal(changedScope.child.recoveryFence ?? null, null);
});

test('Claude remote-error envelope keeps explicit usage-limit evidence and the reconciliation write hold', async t => {
  const notice = "You've hit your 5-hour limit · resets 2:50pm (Asia/Kolkata)";
  const runEnvelopeCase = async (providerMessage, suffix, remoteCode = -32000) => {
    const f = await setupIsolatedWriterSessionFixture(t, { agentKind: 'claude-code', modelId: 'opus', effortId: 'high' });
    await f.commitTurn(`turn-1-${suffix}`);
    const p1 = await f.callChatAcp(`turn-1-${suffix}`, `call-1-${suffix}`, {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
      target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
      source_revision: f.initialHead, purpose_label: 'Envelope evidence regression',
      write_scope: { prefixes: ['src'] }, intent_id: `intent_e1_${suffix}`,
      message: 'Turn 1',
    });
    const childId = p1.json.childId;
    assert.equal(p1.json.status, 'running');

    // The provider surfaces the failure through the error envelope only; no
    // agent text accompanies it. The prompt write still happened, so the
    // delivery is genuinely uncertain.
    f.setSendBehavior(async ({ onLocalWrite }) => {
      await onLocalWrite?.({ method: 'session/prompt', completed: true, requestId: 2, observedAt: new Date().toISOString() });
      throw Object.assign(new Error(`session/prompt failed (${remoteCode}): ${providerMessage}`), {
        code: 'REMOTE_ERROR',
        remoteCode,
        failure: { code: 'REMOTE_ERROR', remoteCode, method: 'session/prompt', sessionKnown: null, replaySafe: false },
      });
    });
    await f.commitTurn(`turn-2-${suffix}`);
    const followUp = await f.callChatAcp(`turn-2-${suffix}`, `call-2-${suffix}`, {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
      target_mode: 'isolated-worktree', child_id: childId,
      write_scope: { prefixes: ['src'] }, intent_id: `intent_e2_${suffix}`,
      message: 'Follow-up turn',
    });
    return { f, childId, followUp, child: (await f.store.read({ childId })).child };
  };

  const evidenced = await runEnvelopeCase(notice, 'limit_1');
  assert.equal(evidenced.followUp.json.ok, false);
  assert.equal(evidenced.followUp.json.status, 'reconciliation-required');
  assert.equal(evidenced.followUp.json.delivery, 'uncertain');
  // The bounded provider notice, including its stated reset, replaces the
  // generic fallback while the safety hold is preserved.
  assert.equal(evidenced.followUp.json.error, notice);
  assert.equal(evidenced.child.status, 'reconciliation-required');
  assert.equal(evidenced.child.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
  assert.equal(evidenced.child.progress?.title, notice);
  assert.equal(evidenced.f.stats().prompts, 2);
  assert.match(evidenced.child.lastFailure?.diagnostic?.detail ?? '', /(?:^|; )refusal=claude-usage-limit(?:;|$)/);
  assert.equal(storedClaudeUsageLimitNotice(evidenced.child), notice);

  const generic = await runEnvelopeCase('upstream unavailable', 'limit_2');
  assert.equal(generic.followUp.json.ok, false);
  assert.equal(generic.followUp.json.status, 'reconciliation-required');
  assert.equal(generic.followUp.json.delivery, 'uncertain');
  // A generic remote error is never inferred as rate limiting, and the same
  // holds survive without any notice.
  assert.equal(generic.followUp.json.error.includes('limit'), false);
  assert.equal(generic.followUp.json.error.includes('resets'), false);
  assert.equal(generic.child.lastFailure?.diagnostic?.detail?.includes('refusal=claude-usage-limit') ?? false, false);
  assert.equal(storedClaudeUsageLimitNotice(generic.child), null);
  assert.equal(generic.child.status, 'reconciliation-required');
  assert.equal(generic.child.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');

  // A bare -32603 with no provider limit text keeps the same hold and is
  // described by its bounded protocol code; no five-hour limit is inferred
  // and the hold is never replaced by retry authority.
  const bare = await runEnvelopeCase('internal error', 'limit_3', -32603);
  assert.equal(bare.followUp.json.ok, false);
  assert.equal(bare.followUp.json.status, 'reconciliation-required');
  assert.equal(bare.followUp.json.delivery, 'uncertain');
  assert.equal(bare.child.status, 'reconciliation-required');
  assert.equal(bare.child.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
  assert.equal(bare.f.stats().prompts, 2);
  assert.ok(bare.followUp.json.error.includes('ACP internal error'));
  assert.ok(bare.followUp.json.error.includes('-32603'));
  assert.equal(bare.followUp.json.error.includes('limit'), false);
  assert.equal(bare.followUp.json.error.includes('resets'), false);
  // The bounded code stays exposed on the existing diagnostic route.
  assert.match(bare.child.lastFailure?.diagnostic?.detail ?? '', /(?:^|; )rpc=-32603(?:;|$)/);
  assert.equal(bare.child.lastFailure?.diagnostic?.detail?.includes('refusal=claude-usage-limit') ?? false, false);
  assert.equal(storedClaudeUsageLimitNotice(bare.child), null);
});


// A provider-free JSON-RPC agent: usage-limit evidence arrives only in the
// session/prompt error envelope on the wire, never in streamed text.
const claudeLimitWireProgram = String.raw`
const readline = require('node:readline');
const sessionId = 'fixture-provider-session';
const write = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const update = (sessionUpdate, text) => write({ method: 'session/update', params: {
  sessionId, update: { sessionUpdate, content: { type: 'text', text } },
} });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => write({ id, result });
  if (method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  } else if (method === 'session/new') {
    reply({ sessionId });
  } else if (method === 'session/resume' && params.sessionId === sessionId) {
    reply({});
  } else if (method === 'session/prompt' && params.sessionId === sessionId) {
    const text = params.prompt[0].text;
    if (text === 'fail with explicit limit') {
      write({ id, error: { code: -32603,
        message: "You've hit your 5-hour limit \u00b7 resets 2:50pm (Asia/Kolkata)" } });
    } else if (text === 'fail with bare code') {
      write({ id, error: { code: -32603, message: 'internal error' } });
    } else if (text === 'fail with unusable code') {
      // A malformed code outside the int32 wire range: the envelope survives
      // validation but exposes no usable code while retaining raw text.
      write({ id, error: { code: 4294967296,
        message: 'hostile provider text; never for display' } });
    } else if (text === 'fail with schema-invalid code') {
      // A non-integer code is not a JSON-RPC error at all.
      write({ id, error: { code: 'BOGUS-CODE',
        message: 'hostile provider text; never for display' } });
    } else {
      update('agent_message_chunk', 'Authorized reply.');
      reply({ stopReason: 'end_turn' });
    }
  }
});`;

test('provider-free JSON-RPC wire failures keep validated limit evidence and hold every case identically', async t => {
  const notice = "You've hit your 5-hour limit \u00b7 resets 2:50pm (Asia/Kolkata)";
  const hostile = 'hostile provider text; never for display';
  const runWireCase = async (suffix, promptText) => {
    const f = await setupIsolatedWriterSessionFixture(t, {
      agentKind: 'claude-code', modelId: 'opus', effortId: 'high',
      wireProgram: claudeLimitWireProgram,
    });
    await f.commitTurn(`wire-1-${suffix}`);
    const p1 = await f.callChatAcp(`wire-1-${suffix}`, `wire-call-1-${suffix}`, {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
      target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
      source_revision: f.initialHead, purpose_label: 'Wire envelope evidence regression',
      write_scope: { prefixes: ['src'] }, intent_id: `intent_wire1_${suffix}`,
      message: 'Turn 1',
    });
    const childId = p1.json.childId;
    assert.equal(p1.json.status, 'running');
    // The failure arrives only as a JSON-RPC error frame: the send runs the
    // real core prompt over stdio and reports the retained shape the real
    // adapter uses after a provider failure, so the wire terminal's bounded
    // failure envelope is the only failure evidence.
    f.setSendBehavior(async (_ctx, _transport, _emit, sendWirePrompt) => {
      const result = await sendWirePrompt();
      return { ...result, sessionRetained: true, sessionClosed: false,
        cleanupComplete: false, nextJobId: `job-wire-${suffix}` };
    });
    await f.commitTurn(`wire-2-${suffix}`);
    const followUp = await f.callChatAcp(`wire-2-${suffix}`, `wire-call-2-${suffix}`, {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
      target_mode: 'isolated-worktree', child_id: childId,
      write_scope: { prefixes: ['src'] }, intent_id: `intent_wire2_${suffix}`,
      message: promptText,
    });
    const child = (await f.store.read({ childId })).child;
    const intent = await f.ledger.readSendIntent(f.taskId, `intent_wire2_${suffix}`);
    return { f, childId, followUp, child, intent };
  };

  const limit = await runWireCase('limit', 'fail with explicit limit');
  const bare = await runWireCase('bare', 'fail with bare code');
  const unusable = await runWireCase('unusable', 'fail with unusable code');
  const invalid = await runWireCase('invalid', 'fail with schema-invalid code');

  // The explicit provider notice survives the wire path as bounded evidence,
  // with its stated reset, and becomes the visible message and progress.
  assert.equal(limit.followUp.json.error, notice);
  assert.equal(limit.child.progress?.title, notice);
  assert.equal(storedClaudeUsageLimitNotice(limit.child), notice);
  assert.match(limit.child.lastFailure?.diagnostic?.detail ?? '', /(?:^|; )refusal=claude-usage-limit(?:;|$)/);

  // A bare -32603 is described only by its bounded protocol label. No limit
  // is inferred from the code alone and no provider text is displayed.
  assert.ok(bare.followUp.json.error.includes('ACP internal error (rpc -32603)'));
  assert.equal(bare.followUp.json.error.includes('limit'), false);
  assert.equal(bare.followUp.json.error.includes('resets'), false);
  assert.equal(bare.child.progress?.title.includes('limit') ?? false, false);
  assert.match(bare.child.lastFailure?.diagnostic?.detail ?? '', /(?:^|; )rpc=-32603(?:;|$)/);
  assert.equal(bare.child.lastFailure?.diagnostic?.detail?.includes('refusal=claude-usage-limit') ?? false, false);
  assert.equal(storedClaudeUsageLimitNotice(bare.child), null);

  // A code-less remote failure (malformed out-of-range code) gets the fixed
  // bounded description; the raw provider text its exception retains is
  // never displayed and no limit is inferred.
  assert.ok(unusable.followUp.json.error.includes('an unclassified ACP failure'));
  assert.equal(unusable.followUp.json.error.includes(hostile), false);
  assert.equal(unusable.followUp.json.error.includes('limit'), false);
  assert.equal(unusable.child.progress?.title.includes(hostile), false);
  assert.equal(unusable.child.lastFailure?.diagnostic?.detail?.includes('hostile'), false);
  assert.equal(unusable.child.lastFailure?.diagnostic?.detail?.includes('rpc='), false);
  assert.equal(storedClaudeUsageLimitNotice(unusable.child), null);

  // A schema-invalid code is not a JSON-RPC error: the bounded protocol
  // fault description replaces it, and the provider text is never displayed.
  assert.match(invalid.followUp.json.error, /reason [A-Z][A-Z0-9_]+/);
  assert.equal(invalid.followUp.json.error.includes(hostile), false);
  assert.equal(invalid.followUp.json.error.includes('limit'), false);
  assert.equal(invalid.child.progress?.title.includes(hostile), false);
  assert.equal(invalid.child.lastFailure?.diagnostic?.detail?.includes('hostile'), false);
  assert.equal(storedClaudeUsageLimitNotice(invalid.child), null);

  // The three remote-error cases keep the incident diagnostic shape.
  for (const c of [limit, bare, unusable]) {
    const diagnostic = c.child.lastFailure?.diagnostic;
    assert.equal(diagnostic?.outcome, 'FAILED');
    assert.equal(diagnostic?.completeness, 'INCOMPLETE');
    assert.equal(diagnostic?.reason, 'REMOTE_ERROR');
    assert.equal(diagnostic?.sessionClosed, false);
    assert.equal(diagnostic?.cleanupComplete, false);
    assert.equal(diagnostic?.sessionRetained, true);
    assert.match(diagnostic?.detail ?? '', /; phase=session\/prompt;/);
    assert.match(diagnostic?.detail ?? '', /replay=unsafe/);
  }

  // Every case keeps the same holds: delivery stays uncertain, the write
  // intent stays held, the prompt write still happened, and the retained
  // failure is never settled evidence for a reconnect or replay.
  for (const c of [limit, bare, unusable, invalid]) {
    assert.equal(c.followUp.json.ok, false);
    assert.equal(c.followUp.json.delivery, 'uncertain');
    assert.equal(c.f.stats().prompts, 2);
    assert.equal(c.intent?.held, true);
    assert.equal(c.child.status, 'running');
    assert.equal(isSettledRetainedProviderFailure(c.child.lastFailure?.diagnostic), false);
  }
  // The hold decisions are identical across cases; only the bounded
  // diagnostic text differs.
  const holds = c => ({ ok: c.followUp.json.ok, status: c.followUp.json.status,
    delivery: c.followUp.json.delivery, prompts: c.f.stats().prompts,
    intentHeld: c.intent?.held ?? null, intentDelivery: c.intent?.delivery ?? null,
    childStatus: c.child.status, fence: c.child.recoveryFence?.reason ?? null });
  assert.deepEqual(holds(bare), holds(limit));
  assert.deepEqual(holds(unusable), holds(limit));
  assert.deepEqual(holds(invalid), holds(limit));
});

test('normal prompt-free resume proves a stale bound scope but holds live or mismatched scope state', async t => {
  let interruptJournal = false;
  let interruptDrain = false;
  const f = await setupIsolatedWriterSessionFixture(t, {
    agentKind: 'claude-code', modelId: 'opus', effortId: 'high',
    storeFactory: settings => {
      const store = createChildTaskStore(settings);
      return { ...store, async settleTrustedHostScope(args) {
        if (interruptJournal) {
          interruptJournal = false;
          throw Error('test interruption before committing the journal');
        }
        return store.settleTrustedHostScope(args);
      } };
    },
    wrapScopes: scopes => ({
      ...scopes,
      withAlreadyDrainedProof: (id, consume, settings) => scopes.withAlreadyDrainedProof(id, async proof => {
        const result = await consume(proof);
        if (interruptDrain && proof.sameBootBoundDrain && settings?.persistDrainIf?.(result) === true) {
          interruptDrain = false;
          throw Error('test interruption before publishing the scope');
        }
        return result;
      }, settings),
    }),
  });
  await f.commitTurn('turn-1');
  const p1 = await f.callChatAcp('turn-1', 'call-1', {
    agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
    target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
    source_revision: f.initialHead, purpose_label: 'Fix both ACP approval and trusted-host resume P0s',
    write_scope: { prefixes: ['src'] }, intent_id: 'intent_p1_hist_18',
    message: 'Turn 1',
  });
  const childId = p1.json.childId;
  assert.equal(p1.json.status, 'running');
  const before = f.stats();
  assert.equal(before.prompts, 1);
  assert.equal(before.resumes, 0);
  await f.store.fenceInProcessReconciliation({ childId, reason: 'TRUSTED_HOST_SCOPE_CLEANUP' });
  const check = async () => {
    const result = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
    assert.equal(result.ok, true, result.code);
    return result.json.child.recoveryDecision;
  };
  const live = await check();
  assert.equal(live.actions.resume.allowed, false);
  assert.equal(live.actions.resume.reasonCode, 'transport-still-active');
  assert.equal(live.actions.cancelOrCloseFence.mode, 'close-and-fence');
  assert.deepEqual(f.stats(), before);

  await f.recreateHost({ abandonBoundScopeForChild: childId });
  const scopePath = path.join(f.rootDir, 'trusted-host-scopes',
    createHash('sha256').update(childId).digest('hex'), 'scope.json');
  const original = await readFile(scopePath, 'utf8');
  const record = JSON.parse(original);
  assert.equal(record.state, 'bound');
  await writeFile(scopePath, JSON.stringify({ ...record, bindingDigest: 'a'.repeat(64) }));
  const mismatch = await check();
  assert.equal(mismatch.actions.resume.allowed, false);
  await f.commitTurn('mismatched-bound-resume-turn');
  const refused = await f.callChatAcp('mismatched-bound-resume-turn', 'mismatched-bound-resume-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(refused.raw.success, false);
  assert.deepEqual(f.stats(), before);

  await writeFile(scopePath, original);
  assert.equal((await check()).actions.resume.allowed, true);
  assert.equal(await readFile(scopePath, 'utf8'), original);
  assert.deepEqual(f.stats(), before);
  interruptJournal = true;
  await f.commitTurn('journal-write-interrupted-turn');
  const failedJournal = await f.callChatAcp('journal-write-interrupted-turn', 'journal-write-interrupted-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(failedJournal.raw.success, false);
  assert.equal(interruptJournal, false);
  assert.equal((await f.store.read({ childId })).child.status, 'reconciliation-required');
  assert.equal(await readFile(scopePath, 'utf8'), original);
  assert.deepEqual(f.stats(), before);
  interruptDrain = true;
  await f.commitTurn('scope-write-interrupted-turn');
  const interrupted = await f.callChatAcp('scope-write-interrupted-turn', 'scope-write-interrupted-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(interrupted.raw.success, false);
  assert.equal(interruptDrain, false);
  assert.equal((await f.store.read({ childId })).child.status, 'failed');
  assert.equal(await readFile(scopePath, 'utf8'), original);
  assert.deepEqual(f.stats(), before);
  assert.equal((await check()).actions.resume.allowed, true);
  assert.equal(await readFile(scopePath, 'utf8'), original);
  await f.commitTurn('stale-bound-resume-turn');
  const reopened = await f.callChatAcp('stale-bound-resume-turn', 'stale-bound-resume-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(reopened.raw.success, true, reopened.json.code);
  assert.equal(reopened.json.childId, childId);
  assert.equal(f.stats().resumes, 1);
  assert.equal(f.stats().prompts, before.prompts);
});

test('prompt-free resume reconciles a retained failed current-checkout follow-up after HEAD advances', async t => {
  const f = await setupIsolatedWriterSessionFixture(t, {
    agentKind: 'claude-code', modelId: 'opus', effortId: 'high', targetMode: 'current-branch',
  });
  await writeFile(path.join(f.root, '.git/info/exclude'), 'local-cache.tmp\n');
  await f.commitTurn('direct-first');
  const first = await f.callChatAcp('direct-first', 'direct-first-call', {
    agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high', target_mode: 'current-branch',
    council_role: 'workhorse', phase_id: 'implement', source_revision: f.initialHead,
    write_scope: { prefixes: ['src'] }, intent_id: 'direct-first-intent', message: 'First prompt',
  });
  assert.equal(first.raw.success, true, first.json.error);
  const childId = first.json.childId;
  f.setSendBehavior(async () => ({
    turnComplete: false, sessionClosed: false, sessionRetained: true, nextJobId: 'retained-failure-job',
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' },
  }));
  await f.commitTurn('direct-failed');
  const failed = await f.callChatAcp('direct-failed', 'direct-failed-call', {
    child_id: childId, target_mode: 'current-branch', write_scope: { prefixes: ['src'] },
    intent_id: 'direct-failed-intent', message: 'Fail after reaching the provider',
  });
  assert.equal(failed.raw.success, false);
  assert.equal((await f.store.read({ childId })).child.status, 'reconciliation-required');
  await f.recreateHost({ abandonBoundScopeForChild: childId });

  await f.commitTurn('direct-prompt-refused');
  const promptCarrying = await f.callChatAcp('direct-prompt-refused', 'direct-prompt-call', {
    resume_child_id: childId, message: 'Must not be sent during recovery',
  });
  assert.equal(promptCarrying.json.code, 'resume_not_prompt_free');
  assert.equal((await f.scopes.inspectState(childId)).state, 'bound');

  execFileSync('git', ['-C', f.root, 'switch', '-q', '-c', 'other']);
  await f.commitTurn('direct-other-branch');
  const branchChanged = await f.callChatAcp('direct-other-branch', 'direct-branch-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(branchChanged.raw.success, false);
  assert.equal((await f.scopes.inspectState(childId)).state, 'bound');
  assert.equal(f.stats().resumes, 0);
  assert.equal(f.stats().prompts, 2);
  execFileSync('git', ['-C', f.root, 'switch', '-q', 'main']);
  execFileSync('git', ['-C', f.root, 'commit', '-q', '--allow-empty', '-m', 'Advance the saved branch']);
  const resumedHead = execFileSync('git', ['-C', f.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.notEqual(resumedHead, f.initialHead);

  const file = path.join(f.root, 'src/index.js');
  await writeFile(file, 'export const concurrentEdit = true;\n');
  const cacheFile = path.join(f.root, 'local-cache.tmp');
  await writeFile(cacheFile, 'Another process owns this ignored file.\n');
  await f.commitTurn('direct-recover');
  const preflight = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(preflight.json.child.retainedFailedResumeEligible, true);
  assert.equal((await f.scopes.inspectState(childId)).state, 'bound');
  const reopened = await f.callChatAcp('direct-recover', 'direct-recover-call', { resume_child_id: childId, message: '' });
  assert.equal(reopened.raw.success, true, reopened.json.error);
  assert.equal(reopened.json.childId, childId);
  assert.equal(reopened.json.promptFree, true);
  assert.equal(f.stats().resumes, 1);
  assert.equal(f.stats().prompts, 2);
  assert.equal(f.calls.at(-1).sessionId, f.calls[0].sessionId);
  const { child: resumed } = await f.store.read({ childId });
  assert.equal(resumed.currentCheckout.headCommit, resumedHead);
  assert.equal(resumed.currentCheckout.branchRef, 'refs/heads/main');
  assert.equal(await readFile(file, 'utf8'), 'export const concurrentEdit = true;\n');
  assert.equal(await readFile(cacheFile, 'utf8'), 'Another process owns this ignored file.\n');
});

for (const scenario of ['positive-same-scope-fenced', 'negative-changed-scope', 'negative-unrelated-fence-after', 'negative-prompt-carrying', 'negative-output-hold']) {
  test(`retained failure with follow-up scope fence handles ${scenario} (#18)`, async t => {
    const f = await setupIsolatedWriterSessionFixture(t, { agentKind: 'claude-code', modelId: 'opus', effortId: 'high' });
    await f.commitTurn('turn-1');
    const p1 = await f.callChatAcp('turn-1', 'call-1', {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
      target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
      source_revision: f.initialHead, purpose_label: 'Fix both ACP approval and trusted-host resume P0s',
      write_scope: { prefixes: ['src'] }, intent_id: 'intent_p1_hist_18',
      message: 'Turn 1',
    });
    const childId = p1.json.childId;

    // Trigger finishInvokedPrompt's historical "follow-up scope delivery is unconfirmed" hold on P2
    // (same scope when scenario !== 'negative-changed-scope', changed scope otherwise).
    f.setSendBehavior(async ({ target }) => {
      await writeFile(path.join(target, 'src/index.js'), 'export const keptEdit = 1;\n');
      return {
        turnComplete: false, sessionClosed: false, sessionRetained: true, nextJobId: 'job-retained-hist',
        terminalSummary: {
          outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR',
          claudeUsageLimit: "You've hit your 5-hour limit · resets 12:50am (Asia/Kolkata)",
        },
        messages: [{ actor: 'agent', text: "Partial work\nYou've hit your 5-hour limit · resets 12:50am (Asia/Kolkata)", messageId: 'm_limit_2' }],
      };
    });
    await f.commitTurn('turn-2');
    const priorPrompts = f.stats.prompts;
    const followUpScope = scenario === 'negative-changed-scope' ? { prefixes: ['docs'] } : { prefixes: ['src'] };
    const p2 = await f.callChatAcp('turn-2', 'call-2', {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'high',
      target_mode: 'isolated-worktree', child_id: childId,
      write_scope: followUpScope, intent_id: 'intent_p2_hist_18',
      message: 'Turn 2',
    });
    assert.equal(p2.json.ok, false);
    if (scenario === 'negative-changed-scope') {
      assert.equal(p2.json.code, 'scope_changed');
      assert.equal(p2.json.delivery, 'not-dispatched');
      assert.equal(f.stats.prompts, priorPrompts);
      const saved = (await f.store.read({ childId })).child;
      assert.equal(saved.recoveryFence ?? null, null);
      assert.equal(saved.lastFailure ?? null, null);
      return;
    }
    assert.equal((await f.store.read({ childId })).child.status, 'reconciliation-required');

    // Append trailing prelaunchInterrupted P3 just like #18.
    await f.store.appendMessage({ childId, messageId: 'm_p3_pre', actor: 'codex', text: 'Prelaunch P3' });
    await f.store.recordActivity({ childId, messageId: 'm_p3_pre', stage: 'failed-unconfirmed', prelaunchInterrupted: true });

    if (scenario === 'negative-unrelated-fence-after') {
      await f.store.fenceInProcessReconciliation({ childId });
    } else if (scenario === 'negative-output-hold') {
      await f.store.holdUnexpectedOutput({ childId });
    }

    // Kill subprocess while leaving scope.json in state='bound', then restart host cleanly.
    await f.recreateHost({ abandonBoundScopeForChild: childId });
    assert.equal((await f.scopes.inspectState(childId)).state, 'bound');

    const inspect = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
    if (scenario === 'positive-same-scope-fenced' || scenario === 'negative-prompt-carrying') {
      assert.equal(inspect.json.child.retainedFailedResumeEligible, true);
    } else {
      assert.equal(inspect.json.child.retainedFailedResumeEligible, undefined);
    }
    assert.equal((await f.scopes.inspectState(childId)).state, 'bound', 'preflight must not drain bound scope');

    await f.commitTurn('turn-resume');
    const reopened = await f.callChatAcp('turn-resume', 'call-resume', {
      resume_child_id: childId,
      message: scenario === 'negative-prompt-carrying' ? 'do not replay this turn' : '',
    });

    if (scenario !== 'positive-same-scope-fenced') {
      assert.equal(reopened.raw.success, false);
      assert.equal(reopened.json.code, scenario === 'negative-prompt-carrying' ? 'resume_not_prompt_free' : 'resume_reconciliation_required');
      assert.equal(f.stats().resumes, 0);
      assert.equal(f.stats().prompts, 2);
      assert.equal((await f.scopes.inspectState(childId)).state, 'bound', 'refused resume must leave scope bound');
      return;
    }

    assert.equal(reopened.raw.success, true, reopened.raw.contentItems[0].text);
    assert.equal(reopened.json.childId, childId);
    assert.equal(reopened.json.resumed, true);
    assert.equal(reopened.json.promptFree, true);
    assert.equal(f.stats().resumes, 1);
    assert.equal(f.stats().prompts, 2, 'prompt-free reopen must never replay P2 or P3');
    const after = (await f.store.read({ childId })).child;
    assert.equal(after.status, 'running');
    assert.equal(after.recoveryFence, undefined);
    assert.equal(after.binding.sessionId, 'sess-claude-code-1');
    assert.equal(await readFile(path.join(after.worktree.path, 'src/index.js'), 'utf8'), 'export const keptEdit = 1;\n');
    const afterScope = await f.scopes.inspectState(childId, after.binding);
    assert.equal(afterScope.state, 'bound');
    assert.equal(afterScope.bindingMatches, true);
  });
}

test('relocated resume fails closed when the adapter returns without relocatedCwdProof or returns old cwd', async t => {
  for (const mode of ['missing-proof', 'stale-old-cwd']) {
    const f = await setupChatAcpRelocationFixture(t, {
      relocatedCwdProofOverride: options => !options.relocatedWorkspace || mode === 'missing-proof'
        ? null
        : {
            proven: true,
            observedPath: options.relocatedWorkspace.previousPath,
            observedRootIdentity: null,
            previousPath: options.relocatedWorkspace.previousPath,
            source: 'stale-fixture',
          },
    });
    const reopened = await f.callChatAcp('turn-resume', `call-unproven-${mode}`, { resume_child_id: f.childId, message: '' });
    assert.equal(reopened.raw.success, false);
    assert.equal(reopened.json.ok, false);
    assert.match(reopened.json.error ?? '', /did not prove the relocated checkout working directory/);
    assert.equal(f.stats().resumes, 1);
    const after = (await f.store.read({ childId: f.childId })).child;
    assert.notEqual(after.status, 'running');
    await f.assertOldCheckoutUntouched();
  }
});

test('relocated resume fails closed cleanly on 3-way migration conflict and keeps old checkout intact', async t => {
  const f = await setupChatAcpRelocationFixture(t);
  const worktreesDir = path.join(f.root, 'tmp', 'worktrees');
  const beforeWorktreeEntries = (await readdir(worktreesDir)).sort();
  await writeFile(path.join(f.root, 'fixture.txt'), 'upstream conflicting change\n');
  f.git(f.root, 'add', 'fixture.txt');
  f.git(f.root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'upstream conflict');
  const reopened = await f.callChatAcp('turn-resume', 'call-conflict', { resume_child_id: f.childId, message: '' });
  assert.equal(reopened.raw.success, false);
  assert.equal(reopened.json.ok, false);
  assert.equal(reopened.json.code, 'resume_workspace_migration_conflict');
  assert.equal(f.stats().resumes, 0);
  const after = (await f.store.read({ childId: f.childId })).child;
  assert.equal(after.worktree.path, f.originalPath);
  assert.deepEqual((await readdir(worktreesDir)).sort(), beforeWorktreeEntries);
  await f.assertOldCheckoutUntouched();
});

test('#7 AGY worktree-not-reconciled refuses resume cleanly and unblocks safe linked replacement into migrated checkout', async t => {
  const f = await setupIsolatedWriterSessionFixture(t, { agentKind: 'agy', modelId: 'gemini-pro-orchestrator-neon', effortId: 'high' });
  await f.commitTurn('turn-1');
  const first = await f.callChatAcp('turn-1', 'call-1', {
    agent_kind: 'agy', model_id: 'gemini-pro-orchestrator-neon', effort_id: 'high',
    target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
    source_revision: f.initialHead, purpose_label: 'Neon workhorse investigate failed-turn recovery',
    write_scope: { prefixes: ['src'] }, intent_id: 'intent_agy_7_first',
    message: 'Initial work',
  });
  assert.equal(first.json.ok, true, first.json.error);
  const childId = first.json.childId;

  // Follow-up fails cleanly pre-dispatch after writing an in-scope file and drifting the isolated branch.
  f.setSendBehavior(async () => ({
    turnComplete: false, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'PROMPT_PRE_WRITE_REFUSED' },
  }));
  await f.commitTurn('turn-2');
  const second = await f.callChatAcp('turn-2', 'call-2', {
    agent_kind: 'agy', model_id: 'gemini-pro-orchestrator-neon', effort_id: 'high',
    target_mode: 'isolated-worktree', child_id: childId,
    write_scope: { prefixes: ['src'] }, intent_id: 'intent_agy_7_second',
    message: 'Second turn that fails before dispatch',
  });
  assert.equal(second.json.ok, false);

  const before = (await f.store.read({ childId })).child;
  const oldPath = before.worktree.path;
  await writeFile(path.join(oldPath, 'src/index.js'), 'export const keptFromAgy = 42;\n');
  execFileSync('git', ['-C', oldPath, 'switch', '-q', '-c', 'agy-drift']);
  execFileSync('git', ['-C', oldPath, 'add', 'src/index.js']);
  execFileSync('git', ['-C', oldPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'agy drift']);
  await writeFile(path.join(oldPath, 'src/extra.js'), 'export const extra = true;\n');
  const oldHead = execFileSync('git', ['-C', oldPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const oldIno = (await stat(oldPath)).ino;

  // Advance source repository on authorized branch.
  await writeFile(path.join(f.root, 'docs/notes.md'), '# Upstream update\n');
  execFileSync('git', ['-C', f.root, 'add', 'docs/notes.md']);
  execFileSync('git', ['-C', f.root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'upstream advance']);
  const upstreamHead = execFileSync('git', ['-C', f.root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  await f.recreateHost();
  await f.store.setWorktreeState({ childId, lifecycleState: 'invalid' });
  await f.commitTurn('turn-3');

  // 1. Prompt-free resume refuses because AGY lacks resumeRelocatedWorkspace, pointing cleanly to migrated replacement.
  const deniedResume = await f.callChatAcp('turn-3', 'call-resume-denied', { resume_child_id: childId, message: '' });
  assert.equal(deniedResume.json.ok, false);
  assert.equal(deniedResume.json.code, 'resume_policy_rejected');
  assert.equal(deniedResume.json.policyReason, 'worktree-not-reconciled');
  assert.equal(deniedResume.json.relocationUnsupported, true);
  assert.equal(deniedResume.json.nextAction, 'linked_replacement_migrated_checkout');

  // 2. Linked replacement inspection is unblocked (must NOT loop back into replacement_recovery_required).
  const inspect = await f.getHost().inspectLinkedReplacement({ conversationId: f.taskId, childId });
  assert.equal(inspect.ok, true, inspect.error);
  assert.equal(inspect.json.available, true, inspect.json.code);

  // 3. Starting linked replacement creates a fresh authorized checkout with migrated in-scope edits and keeps old checkout intact.
  f.setSendBehavior(async ({ onLocalWrite }) => {
    await onLocalWrite?.({ method: 'session/prompt', completed: true, requestId: 99, observedAt: new Date().toISOString() });
    return { turnComplete: true, sessionClosed: false, nextJobId: 'job-rep', messages: [{ actor: 'agent', text: 'replacement ok', messageId: 'reply-rep' }] };
  });
  const replaced = await f.getHost().startLinkedReplacement({ conversationId: f.taskId, childId, idempotencyKey: 'agy-7-replace-1' });
  assert.equal(replaced.ok, true, replaced.error);
  assert.equal(replaced.json.linkedReplacement, true);
  assert.equal(replaced.json.replacedChildId, childId);
  assert.equal(replaced.json.workspaceMigrated, true);
  assert.equal(replaced.json.workspaceMigratedCount, 2);
  assert.equal(replaced.json.relocatedFromPath, oldPath);
  const successor = (await f.store.read({ childId: replaced.json.childId })).child;
  assert.notEqual(successor.worktree.path, oldPath);
  assert.equal(successor.worktree.baseHead, upstreamHead);
  assert.equal(successor.worktree.relocated, true);
  assert.equal(successor.worktree.relocatedFromPath, oldPath);
  assert.equal(successor.worktree.relocationMigratedCount, 2);
  assert.equal(await readFile(path.join(successor.worktree.path, 'src/index.js'), 'utf8'), 'export const keptFromAgy = 42;\n');
  assert.equal(await readFile(path.join(successor.worktree.path, 'src/extra.js'), 'utf8'), 'export const extra = true;\n');
  assert.equal(await readFile(path.join(successor.worktree.path, 'docs/notes.md'), 'utf8'), '# Upstream update\n');

  // Old checkout stays untouched.
  assert.equal((await stat(oldPath)).ino, oldIno);
  assert.equal(execFileSync('git', ['-C', oldPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), oldHead);
  assert.equal(execFileSync('git', ['-C', oldPath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'agy-drift');
});

test('#6 unbound trusted-full-host child refuses resume honestly with resume_binding_missing and settles via closeFailedTurn + replacement', async t => {
  const f = await setupIsolatedWriterSessionFixture(t, { agentKind: 'claude-code', modelId: 'opus', effortId: 'high' });
  const created = await f.store.create({
    reservedChildId: 'ct_unbound_6_fixture',
    reservedMessageId: 'm_unbound_6',
    parentTaskId: f.taskId, actor: 'user', agentKind: 'claude-code',
    targetMode: 'read-only', target: f.root, projectRoot: f.root, accessMode: 'trusted-full-host',
    trustedWorkspaceIdentity: trustedWorkspaceIdentity(f.root), trustedHostRouteId: 'claude-code-trusted-route',
    label: 'Continue Ledger V2 with redesigned Roles selection', text: 'Continue Ledger V2',
    modelId: f.agentConfig.modelId, effortId: f.agentConfig.effortId,
    catalogRevision: f.agentConfig.catalogRevision, runtimeRevision: f.agentConfig.runtimeRevision,
  });
  const childId = created.childId;
  const promptId = created.messageId;
  await f.store.recordActivity({ childId, messageId: promptId, stage: 'failed-unconfirmed', prelaunchInterrupted: true });
  const scope = await f.scopes.prepare(childId);
  // Simulate an unstarted/drained scope for an unbound child (never got a provider binding)
  // while leaving a host-cleanup hold.
  await f.scopes.abortUnbound(scope, { launcherReaped: true });
  await f.store.fenceInProcessReconciliation({ childId, reason: 'TRUSTED_HOST_SCOPE_CLEANUP' });

  // Resume preflight must report non-resumable and allow closeForReplacement.
  const preflight = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(preflight.ok, true, preflight.error);
  assert.equal(preflight.json.child.recoveryDecision?.actions?.resume?.allowed, false);
  assert.equal(preflight.json.child.recoveryDecision?.actions?.closeForReplacement?.allowed, true);

  // Commit a read-only grant matching this child so resume and linked replacement run under exact authority.
  const roSelection = {
    conversationId: f.taskId, projectRoot: f.root, agentKinds: ['claude-code'],
    agentConfigs: [{ kind: 'claude-code', modelId: f.agentConfig.modelId, effortId: f.agentConfig.effortId,
      catalogRevision: f.agentConfig.catalogRevision, runtimeRevision: f.agentConfig.runtimeRevision }],
    diagnostics: [],
    trustedHosts: [{ agentKind: 'claude-code', modelId: f.agentConfig.modelId, effortId: f.agentConfig.effortId,
      accessMode: 'trusted-full-host', routeId: 'claude-code-trusted-route' }],
  };
  const prep = await f.getHost().prepareGrant(roSelection);
  assert.equal(prep.ok, true, prep.error);
  assert.equal((await f.getHost().grantCommit({ ...roSelection, threadId: f.taskId, turnId: 'turn-unbound-resume', intentId: prep.json.intentId })).ok, true);

  // Prompt-free resume refuses with resume_binding_missing, never misleading "saved session cleanup...".
  const res = await f.callChatAcp('turn-unbound-resume', 'call-unbound-resume', { resume_child_id: childId, message: '' });
  assert.equal(res.json.ok, false);
  assert.equal(res.json.code, 'resume_binding_missing');
  assert.equal(res.json.nextAction, 'close_for_replacement');
  assert.doesNotMatch(res.json.error ?? '', /saved session cleanup or pending messages/);

  // Verified closure settles the unbound held child and allows linked replacement.
  const closed = await f.getHost().closeFailedTurn({ conversationId: f.taskId, childId });
  assert.equal(closed.ok, true, closed.error);
  assert.equal(closed.json.status, 'failed');
  assert.equal(closed.json.closedForReplacement, true);
  assert.equal(closed.json.replayAllowed, true);
  const replaced = await f.getHost().startLinkedReplacement({ conversationId: f.taskId, childId, idempotencyKey: 'unbound-6-replace-1' });
  assert.equal(replaced.ok, true, replaced.error);
  assert.equal(replaced.json.linkedReplacement, true);
  assert.equal(replaced.json.reopenedFromChildId, childId);
});

test('#7 AGY worktree-not-reconciled unblocks explicit owner reopenChildId with a new prompt and migrates edits intact', async t => {
  const f = await setupIsolatedWriterSessionFixture(t, { agentKind: 'agy', modelId: 'gemini-pro-orchestrator-neon', effortId: 'high' });
  await f.commitTurn('turn-1');
  const first = await f.callChatAcp('turn-1', 'call-1', {
    agent_kind: 'agy', model_id: 'gemini-pro-orchestrator-neon', effort_id: 'high',
    target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
    source_revision: f.initialHead, purpose_label: 'Neon workhorse observed turn replacement',
    write_scope: { prefixes: ['src'] }, intent_id: 'intent_agy_7_obs',
    message: 'Initial observed work',
  });
  assert.equal(first.json.ok, true, first.json.error);
  const childId = first.json.childId;
  const before = (await f.store.read({ childId })).child;
  const oldPath = before.worktree.path;

  await writeFile(path.join(oldPath, 'src/index.js'), 'export const keptFromObservedAgy = true;\n');
  execFileSync('git', ['-C', oldPath, 'switch', '-q', '-c', 'agy-observed-drift']);
  execFileSync('git', ['-C', oldPath, 'add', 'src/index.js']);
  execFileSync('git', ['-C', oldPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'observed drift']);
  const oldHead = execFileSync('git', ['-C', oldPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const oldIno = (await stat(oldPath)).ino;

  await f.recreateHost();
  await f.store.setStatus({ childId, status: 'succeeded' });
  await f.store.setWorktreeState({ childId, lifecycleState: 'invalid' });
  await f.commitTurn('turn-2');

  const reopen = {
    conversationId: f.taskId,
    reopenChildId: childId,
    agentKind: 'agy',
    agentConfig: f.agentConfig,
    targetMode: 'isolated-worktree',
    message: 'Continue with a new prompt in a fresh migrated checkout',
  };
  const direct = await f.getHost().commitOwnerDirectSend(reopen);
  assert.equal(direct.ok, true, direct.error);
  const reopened = await f.getHost().send({ ...reopen, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(reopened.ok, true, reopened.error);
  assert.equal(reopened.json.reopenedFromChildId, childId);
  assert.equal(reopened.json.workspaceMigrated, true);
  assert.equal(reopened.json.workspaceMigratedCount, 1);
  assert.equal(reopened.json.relocatedFromPath, oldPath);
  const successor = (await f.store.read({ childId: reopened.json.childId })).child;
  assert.notEqual(successor.worktree.path, oldPath);
  assert.equal(successor.worktree.relocated, true);
  assert.equal(await readFile(path.join(successor.worktree.path, 'src/index.js'), 'utf8'), 'export const keptFromObservedAgy = true;\n');

  assert.equal((await stat(oldPath)).ino, oldIno);
  assert.equal(execFileSync('git', ['-C', oldPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), oldHead);
});

async function exerciseUnboundAgyCleanup(t, includeOwnedGroupProbe, oneClick = null) {
  const f = await setupIsolatedWriterSessionFixture(t, {
    includeOwnedGroupProbe,
    storeFactory(options) {
      const store = createChildTaskStore(options);
      return { ...store, async create(args) {
        if (args.reopenedFromChildId && oneClick === 'move-branch')
          execFileSync('git', ['-C', f.root, 'switch', '-q', '-c', 'other-source']);
        if (args.reopenedFromChildId && oneClick === 'move-head')
          execFileSync('git', ['-C', f.root, 'commit', '-q', '--allow-empty', '-m', 'move source']);
        return store.create(args);
      } };
    },
    agentKind: 'agy', modelId: 'gemini-pro-orchestrator-neon', effortId: 'high',
  });
  f.setSendBehavior(async ({ target }, transport) => {
    await writeFile(path.join(target, 'src/index.js'), 'export const replacedUnbound = 7;\n');
    transport?.close();
    await transport?.reap();
    return {
      turnComplete: true, sessionClosed: true, cleanupComplete: true,
      messages: [{ actor: 'agent', text: 'replacement complete', messageId: 'reply-unbound-rep' }],
    };
  });

  const { childId, messageId } = await f.store.create({
    parentTaskId: f.taskId, agentKind: 'agy', targetMode: 'isolated-worktree',
    target: f.root, projectRoot: f.root,
    modelId: 'gemini-pro-orchestrator-neon', effortId: 'high',
    catalogRevision: f.agentConfig.catalogRevision, runtimeRevision: f.agentConfig.runtimeRevision,
    accessMode: 'trusted-full-host', actor: 'codex',
    text: 'Continue Ledger V2 with redesigned Roles selection',
  });
  await f.store.appendEvidence({
    childId, kind: 'turn-failure', promptMessageId: messageId, jobId: null,
    diagnostic: {
      outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR',
      sessionClosed: true, cleanupComplete: true, detail: '',
    },
  });
  const created = await createIsolatedWorktree({
    rootDir: path.join(f.root, 'tmp'), childId, sourcePath: f.root,
    sourceBranch: 'main', baseHead: f.initialHead, branch: `acp/child/${childId}`,
  });
  await f.store.setWorktree({
    childId, sourcePath: f.root, sourceBranch: created.sourceBranch, baseHead: f.initialHead,
    branch: `acp/child/${childId}`, path: created.worktreePath,
    lifecycleState: 'active', cleanupEligible: false, proofKind: 'native-core-project',
    rootIdentity: created.rootIdentity, gitIdentity: created.gitIdentity, objectsIdentity: created.objectsIdentity,
    creatorChildId: childId, ownerEpoch: 1,
  });
  await f.ledger.bindInitialCheckout({
    parentTaskId: f.taskId, childId, worktreePath: created.worktreePath,
    scopeDigest: null,
    sourcePath: f.root, sourceBranch: created.sourceBranch, baseHead: f.initialHead, branch: `acp/child/${childId}`,
  });
  await f.store.fenceInProcessReconciliation({ childId });
  await f.store.setStatus({
    childId, status: 'reconciliation-required',
    progress: {
      kind: 'status', title: RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED,
      status: 'failed', observedAt: new Date().toISOString(),
    },
  });

  const resumeReq = {
    conversationId: f.taskId, projectRoot: f.root, agentKind: 'agy',
    agentConfig: f.agentConfig, targetMode: 'isolated-worktree',
    sourceCheckout: f.root, resumeChildId: childId, message: '',
  };
  const resumeGrant = await f.getHost().commitOwnerDirectSend(resumeReq);
  assert.equal(resumeGrant.ok, true, resumeGrant.error);
  const resumed = await f.getHost().send({ ...resumeReq, ownerDirectToken: resumeGrant.json.ownerDirectToken });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.code, 'resume_binding_missing');

  if (!includeOwnedGroupProbe) {
    const refused = await f.getHost().closeFailedTurn({ conversationId: f.taskId, childId });
    assert.equal(refused.ok, false);
    const retained = (await f.store.read({ childId })).child;
    assert.equal(retained.status, "reconciliation-required");
    return;
  }

  const preflight = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(preflight.ok, true, preflight.error);
  assert.equal(preflight.json.child.recoveryDecision.actions.resume.allowed, false);
  assert.equal(preflight.json.child.recoveryDecision.actions.closeForReplacement.allowed, true);

  const closed = await f.getHost().closeFailedTurn({ conversationId: f.taskId, childId });
  assert.equal(closed.ok, true, closed.error);
  const settled = (await f.store.read({ childId })).child;
  assert.equal(settled.status, 'failed');
  assert.equal(settled.recoveryFence, undefined);

  const reopenReq = {
    conversationId: f.taskId, projectRoot: f.root, agentKind: 'agy',
    agentConfig: f.agentConfig, targetMode: 'isolated-worktree',
    writeScope: { prefixes: ['src'] },
    reopenChildId: childId, label: 'Continue Ledger V2', message: 'Continue in linked replacement',
  };
  await f.commitTurn('turn-reopen');
  if (oneClick) {
    if (oneClick === 'stable') {
      const { writeScope, ...unscoped } = reopenReq;
      const token = await f.getHost().commitOwnerDirectSend(unscoped);
      assert.equal(token.ok, true);
      const held = await f.getHost().send({ ...unscoped, ownerDirectToken: token.json.ownerDirectToken });
      assert.equal(held.code, 'reopen_workspace_migration_scope_unverified');
      assert.equal(held.delivery, 'not-dispatched');
    }
    const before = await readFile(path.join(created.worktreePath, 'src/index.js'));
    const result = await f.getHost().startLinkedReplacement({ conversationId: f.taskId, childId });
    if (oneClick === 'stable') {
      assert.equal(result.ok, true, result.code ?? result.error);
      const successor = (await f.store.read({ childId: result.json.childId })).child;
      assert.equal(successor.reopenedFromChildId, childId);
      assert.equal(successor.worktree.baseHead, f.initialHead);
      assert.equal(successor.worktree.sourceBranch, created.sourceBranch);
      assert.notEqual(successor.worktree.path, created.worktreePath);
      const binding = await f.store.readContract({ childId: successor.childId, kind: 'target-binding' });
      const baseline = await f.store.readArtifact({ childId: successor.childId, ...binding.baselineArtifact });
      assert.deepEqual(JSON.parse(baseline).writeScope.prefixes, ['.']);
    } else {
      assert.equal(result.ok, false);
      assert.equal(result.code, 'reopen_workspace_source_mismatch');
      assert.equal(result.delivery, 'not-dispatched');
      assert.equal(f.calls.length, 0);
    }
    assert.deepEqual(await readFile(path.join(created.worktreePath, 'src/index.js')), before);
    assert.equal((await f.store.read({ childId })).child.worktree.path, created.worktreePath);
    return;
  }
  const grant = await f.getHost().commitOwnerDirectSend(reopenReq);
  assert.equal(grant.ok, true, grant.error);
  const reopened = await f.getHost().send({ ...reopenReq, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(reopened.ok, true, reopened.error);
  assert.notEqual(reopened.json.childId, childId);
  assert.equal(reopened.json.reopenedFromChildId, childId);
}

for (const scenario of ['stable', 'move-head', 'move-branch']) {
  test(`one-click fresh replacement of a drained unbound writer: ${scenario}`,
    t => exerciseUnboundAgyCleanup(t, true, scenario));
}

test('(#6) unbound AGY isolated-worktree IN_PROCESS_RECONCILIATION settles untouched checkout and allows linked replacement', (t) => exerciseUnboundAgyCleanup(t, true));

test("unbound trusted-host cleanup holds without an owned-group probe",
  (t) => exerciseUnboundAgyCleanup(t, false));

async function runAgySidecarRelocationScenario(t, { wireMode = 'echo-cwd' } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'acp-agy-sidecar-reloc-')));
  const coreDir = await mkdtemp(path.join(os.tmpdir(), 'acp-agy-core-reloc-'));
  const ownerHome = path.join(root, 'owner-home');
  await mkdir(ownerHome, { recursive: true, mode: 0o700 });
  const convDir = path.join(agyCredentialHome(ownerHome), 'gemini', 'antigravity-acp', 'conversations');
  await mkdir(convDir, { recursive: true, mode: 0o700 });
  t.after(async () => {
    delete globalThis.__agyIntegrationTestCore;
    await rm(root, { recursive: true, force: true });
    await rm(coreDir, { recursive: true, force: true });
  });

  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const project = path.join(root, 'repo');
  await mkdir(project, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', project]);
  await mkdir(path.join(project, '.codex-council'));
  const seat = { agent: 'agy', model: 'gemini-3.8-flash', 'reasoning-effort': 'high' };
  const roles = Object.fromEntries(['investigator', 'planner', 'architect', 'workhorse', 'critic', 'code-reviewer']
    .map(name => [name, { quorum: 1, width: 1, seats: [seat] }]));
  await writeFile(path.join(project, '.codex-council/config.jsonc'), JSON.stringify({ version: 2, roles }));
  await writeFile(path.join(project, '.codex-council/workhorse.md'), '---\nrole: workhorse\n---\nWorkhorse brief.\n');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await writeFile(path.join(project, 'src/fixture.txt'), 'original\n');
  git(project, 'add', '.');
  git(project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  const initialHead = git(project, 'rev-parse', 'HEAD');

  const rootDir = path.join(root, 'state');
  const scopes = await createTrustedHostScopeManager({ rootDir });
  assert.ok(scopes, 'this integration check requires a systemd user scope');
  const wireModeFile = path.join(root, 'agy-wire-cwd-mode');
  await writeFile(wireModeFile, wireMode, { mode: 0o600 });
  const executable = await realpath(process.execPath);
  const serverScript = [
    'let buf="";process.stdin.setEncoding("utf8");',
    'process.stdin.on("data",c=>{buf+=c;for(let i;(i=buf.indexOf("\\n"))>=0;){',
    'const l=buf.slice(0,i);buf=buf.slice(i+1);if(!l.trim())continue;',
    'const m=JSON.parse(l);if(m.method==="session/resume"&&m.id!=null){',
    `const mode=require("fs").readFileSync(${JSON.stringify(wireModeFile)},"utf8").trim();`,
    'process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:mode==="echo-cwd"?{sessionId:m.params?.sessionId,cwd:process.cwd()}:{sessionId:m.params?.sessionId}})+"\\n");',
    '}}});process.stdin.resume();',
  ].join('');
  const runtime = await createHostRetainedRuntime({
    routeId: 'agy-test', agentKind: 'agy', modelId: 'gemini-3.8-flash', effortId: 'high',
    command: executable, args: ['-e', serverScript],
    cwd: project, cwdMode: 'workspace', env: { PATH: '/usr/bin:/bin', HOME: ownerHome },
    executableSha256: createHash('sha256').update(await readFile(executable)).digest('hex'),
    dependencyClosureDigest: 'a'.repeat(64), authorizedUid: process.getuid(), expiresAt: Date.now() + 60_000,
  });
  assert.equal(runtime.ok, true, runtime.reason);

  const routes = createTrustedHostRoutes();
  routes.register('agy', {
    routeId: 'agy-test', runtimeDigest: runtime.runtime.runtimeDigest,
    runtimeDescriptor: runtime.runtime, accessModes: ['trusted-full-host'], launchReady: true,
  });
  let registry = createTrustedHostActiveRegistry();
  const runtimeRevision = 'b'.repeat(64);
  const runtimeProof = {
    eligible: true, runtimeIdentityVerified: true, confinementVerified: true,
    runtimeRevision, serverVersion: '1.5.12', cliVersion: '1.5.12', supportsAcpServer: true,
  };
  await writeFile(path.join(coreDir, 'core.mjs'),
    'export class AcpControlCore { constructor(options) { this.options = options; ' +
    'return Object.assign(globalThis.__agyIntegrationTestCore(), { options }); } }\n');

  const sessionId = 'session-agy-7';
  const dbPath = path.join(convDir, `${sessionId}.db`);
  const metaPath = path.join(convDir, `${sessionId}.meta`);
  let coreCurrentCwd = null;
  let resumeCount = 0;
  let promptCount = 0;
  const transports = new Map();

  globalThis.__agyIntegrationTestCore = () => {
    let selections = [
      { id: 'model', type: 'select', category: 'model', currentValue: 'gemini-3.8-flash',
        options: [{ value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
      { id: 'mode', type: 'select', category: 'mode', currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }, { value: 'auto_edit', name: 'Auto Edit' }, { value: 'yolo', name: 'YOLO' }] },
      { id: 'thinking_level', type: 'select', category: 'thought_level', currentValue: 'high',
        options: ['low', 'medium', 'high'].map(v => ({ value: v, name: v })) },
    ];
    let currentSessionId = sessionId;
    return {
      state: 'READY',
      async initialize() { return { authMethods: [{ id: 'oauth-personal', type: 'agent', name: 'Google' }] }; },
      async authenticate(methodId) { return { methodId, authenticated: true }; },
      async createSession({ cwd }) {
        if (cwd === '/workspace') {
          currentSessionId = 'session-disc';
          return { jobId: 'job-disc', sessionId: currentSessionId, configSelections: selections };
        }
        currentSessionId = sessionId;
        coreCurrentCwd = cwd;
        await writeFile(dbPath, 'sqlite', { mode: 0o644 });
        await writeFile(metaPath, JSON.stringify({ cwd }), { mode: 0o644 });
        return { jobId: 'job-1', sessionId, configSelections: selections };
      },
      async resumeSession({ sessionId: incomingSessionId, cwd }) {
        resumeCount += 1;
        currentSessionId = incomingSessionId;
        coreCurrentCwd = cwd;
        if (typeof this.options?.transport?.send === 'function' &&
            typeof this.options?.transport?.onMessage === 'function') {
          await new Promise((resolve, reject) => {
            const reqId = `wire-resume-${resumeCount}`;
            const timer = setTimeout(() => reject(new Error('wire session/resume timed out')), 3_000);
            this.options.transport.onMessage(msg => {
              if (msg?.id === reqId) { clearTimeout(timer); resolve(); }
            });
            this.options.transport.send({
              jsonrpc: '2.0', id: reqId, method: 'session/resume', params: { sessionId: incomingSessionId, cwd },
            });
          });
        }
        await writeFile(metaPath, JSON.stringify({ cwd }), { mode: 0o644 });
        return { jobId: `job-resume-${resumeCount}`, sessionId: incomingSessionId, configSelections: selections };
      },
      async setConfigOption(_jobId, configId, value) {
        selections = selections.map(entry => entry.id === configId ? { ...entry, currentValue: value } : entry);
        return { jobId: 'job-cfg', sessionId: currentSessionId, configSelections: selections };
      },
      observe(jobId) { return { jobId: jobId ?? 'job-1', phase: 'BOUND', sessionId: currentSessionId, configSelections: selections }; },
      continueSession() { return { jobId: 'job-cont', sessionId: currentSessionId }; },
      async prompt() {
        promptCount += 1;
        await mkdir(path.join(coreCurrentCwd, 'src'), { recursive: true });
        await writeFile(path.join(coreCurrentCwd, 'src/fixture.txt'), 'retained work\n');
        return { outcome: 'SUCCEEDED', reason: 'END_TURN', completeness: 'COMPLETE', admissible: true, stopReason: 'NORMAL_COMPLETION' };
      },
      async release() { return { released: true }; },
      shutdown() {},
    };
  };

  const makeAgyAdapter = async ({ withVerifier = true } = {}) => {
    const baseAdapter = await createAgyReadOnlyAdapter({
      featureDir: path.dirname(new URL(import.meta.url).pathname), coreDir, ownerHome,
      runtimeRole: { roleId: AGY_ROLE_ID, runtimeRevision },
      verifyRuntime: async () => runtimeProof,
      discoverCatalog: () => probeAgyHostModelOptions(async () => ({
        stdout: 'gemini-3.8-flash-high  Gemini 3.8 Flash (High)',
        runtimeRevision,
      })),
      resolveReadOnlyTarget: async () => '/workspace',
      createLeasedTransport: async () => ({
        confined: true, networkAvailable: true, workspace: '/workspace',
        providerEgress: () => ({ accepted: 1, acceptedByAuthority: {} }),
        transport: {
          onLocalWrite() {},
          async reap() {
            return {
              status: 'CONFIRMED_EMPTY', remainingMembers: 0,
              bridgeRootRemoved: true, credentialCopiesRemoved: true, cleanupObligationRemoved: true,
              providerEgress: { closed: true, socketRemoved: true, remainingPeers: 0 },
            };
          },
        },
      }),
      createTrustedHostTransport: async request => {
        request.assertTargetCurrent?.();
        const started = await createTrustedHostTransportForSelection({
          selection: request.trustedHost.selection,
          resolveCurrentSelection: request.trustedHost.resolveCurrentSelection,
          routes, sessionId: request.childId,
          workspaceClaim: request.workspaceClaim,
          StdioJsonRpcTransport, scopeManager: scopes, activeRegistry: registry,
          readyTimeoutMs: 5_000, resumeAttemptId: request.trustedHost.resumeAttemptId,
        });
        assert.equal(started.ok, true, started.reason);
        transports.set(request.childId, started.transport);
        return {
          confined: false,
          hostAccess: { readHost: true, writeHost: true, runHostCommands: true },
          transport: started.transport,
        };
      },
      ...(withVerifier ? {
        verifyRelocatedCwd: createAgySessionSidecarRelocatedCwdVerifier({ ownerHome }),
        canResumeRelocatedChild: child => canAgySessionSidecarRelocate({ ownerHome, child }),
      } : {}),
      shutdownRuntime: async () => ({ confirmedEmpty: true }),
    });
    return Object.defineProperties({}, {
      ...Object.getOwnPropertyDescriptors(baseAdapter),
      worktreeRole: { value: { roleId: 'agy-worktree' }, enumerable: true },
      assignedFolderWriterRole: { value: { roleId: 'agy-assigned-folder-writer' }, enumerable: true },
    });
  };

  const makeHost = () => createAcpChildTaskHost({
    rootDir, storeFactory: opts => createChildTaskStore(opts),
    trustedHostRoutes: routes, trustedHostScopes: scopes,
    confirmTrustedHostScopeRetired: (id, proofArg, settings) => confirmTrustedHostScopeRetired(registry, id, proofArg, settings),
    trustedHostOwnedGroupEmpty: id => !registry.list().some(entry => entry.sessionId === id),
    trustedHostOwnedGroupsEmpty: () => registry.list().length === 0,
  });

  let host = makeHost();
  let adapter = await makeAgyAdapter({ withVerifier: true });
  host.registerAgentAdapter(adapter);
  const fixtureHosts = [host];
  t.after(async () => {
    for (const fixtureHost of fixtureHosts.reverse()) {
      try { await fixtureHost.shutdown(); } catch {}
    }
    for (const tr of transports.values()) { try { tr.close(); await tr.reap(); } catch {} }
  });

  assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  const ready = await adapter.readinessCheck();
  const agentConfig = {
    kind: 'agy', modelId: 'gemini-3.8-flash', effortId: 'high',
    catalogRevision: ready.catalogRevision, runtimeRevision, targetMode: 'isolated-worktree',
  };
  const taskId = '01c00000-0000-7000-8000-000000000007';
  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: project })).turnPolicy;
  const selection = {
    conversationId: taskId, projectRoot: project, agentKinds: ['agy'], agentConfigs: [agentConfig],
    councilPreferences: {
      version: 1, revision: turnPolicy.revision, rankWorkhorses: false,
      parallelAgents: Object.fromEntries(Object.keys(roles).map(name => [name, name === 'workhorse' ? 1 : 0])),
    },
    diagnostics: [],
    trustedHosts: [{
      agentKind: 'agy', modelId: 'gemini-3.8-flash', effortId: 'high',
      accessMode: 'trusted-full-host', routeId: 'agy-test',
    }],
  };
  const commitTurn = async turnId => {
    const prepared = await host.prepareGrant(selection);
    assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: taskId, turnId, intentId: prepared.json.intentId });
    assert.equal(committed.ok, true, committed.error);
  };
  const mcpConnection = {
    hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {},
    getConversation: () => null, getTurn: () => null,
  };
  const callChatAcp = async (turnId, callId, args) => {
    const item = { type: 'mcpToolCall', id: callId, server: 'codex_app', tool: 'acp_send_child_task', status: 'inProgress', arguments: structuredClone(args) };
    mcpConnection.readThread = async () => ({ id: taskId, cwd: project, turns: [{ id: turnId, status: 'inProgress', items: [item] }] });
    observeMcpSource(mcpConnection, { method: 'turn/started', params: { threadId: taskId, turn: { id: turnId, status: 'inProgress' } } });
    observeMcpSource(mcpConnection, { method: 'item/started', params: { threadId: taskId, turnId, item } });
    const raw = await mcpIngress(() => mcpConnection, {
      callerSource: 'codex', hostId: 'local',
      params: { namespace: 'codex_app', tool: item.tool, threadId: taskId, turnId, callId, arguments: args },
    }, new AbortController().signal, (bound, values) => dispatchNative(host, bound, values), coreIngress);
    return { raw, json: JSON.parse(raw.contentItems[0].text) };
  };

  await commitTurn('turn-1');
  const started = await callChatAcp('turn-1', 'call-1', {
    agent_kind: 'agy', model_id: 'gemini-3.8-flash', effort_id: 'high',
    target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
    source_revision: initialHead, purpose_label: 'Neon workhorse investigate failed-turn recovery',
    write_scope: { prefixes: ['src'] }, intent_id: 'intent_agy_7_sidecar',
    message: 'Initial AGY turn',
  });
  assert.equal(started.json.ok, true, started.json.error);
  const childId = started.json.childId;

  // Cleanly stop retained child transport and settle orphan to failed.
  const store = createChildTaskStore({ rootDir });
  const tr = transports.get(childId);
  tr?.close();
  await tr?.reap();
  transports.clear();
  const activeChild = (await store.read({ childId })).child;
  await store.appendEvidence({
    childId, kind: 'cleanup-proof', reason: 'desktop-shutdown',
    binding: activeChild.binding, transportEmpty: true, observedAt: new Date().toISOString(),
  });
  await rm(path.join(rootDir, 'follow-up-queue-owner.json'), { force: true });
  registry = createTrustedHostActiveRegistry();
  const recreateWithAdapter = async ({ withVerifier = true } = {}) => {
    await rm(path.join(rootDir, 'follow-up-queue-owner.json'), { force: true });
    registry = createTrustedHostActiveRegistry();
    host = makeHost();
    fixtureHosts.push(host);
    adapter = await makeAgyAdapter({ withVerifier });
    host.registerAgentAdapter(adapter);
    assert.equal((await adapter.discoverModelOptions()).refreshed, true);
  };
  await recreateWithAdapter({ withVerifier: false });
  await host.read({ conversationId: taskId, childId, resumePreflight: true });

  const originalPath = activeChild.worktree.path;
  git(originalPath, 'switch', '-q', '-c', 'agy-drift-branch');
  git(originalPath, 'add', 'src/fixture.txt');
  git(originalPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'agy drift');
  await writeFile(path.join(originalPath, 'src/fixture.txt'), 'retained uncommitted work\n');
  const oldHead = git(originalPath, 'rev-parse', 'HEAD');
  const oldIno = (await stat(originalPath)).ino;
  git(project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'advance main');
  await store.setWorktreeState({ childId, lifecycleState: 'invalid' });

  return {
    hostRef: () => host, store, project, taskId, childId, sessionId, metaPath,
    originalPath, oldHead, oldIno,
    resumeCount: () => resumeCount, promptCount: () => promptCount,
    commitTurn, callChatAcp, recreateWithAdapter,
  };
}

test('(#7) stock AGY stays held across invalid worktree while connection-bound + sidecar verifier resumes exact session', async t => {
  const s = await runAgySidecarRelocationScenario(t, { wireMode: 'echo-cwd' });

  // Stock AGY (matching host-runtime.mjs without connection-bound verifier) keeps #7 held for linked replacement.
  await s.commitTurn('turn-stock');
  const stockRefused = await s.callChatAcp('turn-stock', 'call-stock', { resume_child_id: s.childId, message: '' });
  assert.equal(stockRefused.json.ok, false);
  assert.equal(stockRefused.json.code, 'resume_policy_rejected');
  assert.equal(stockRefused.json.policyReason, 'worktree-not-reconciled');
  assert.equal(stockRefused.json.relocationUnsupported, true);
  assert.equal(stockRefused.json.nextAction, 'linked_replacement_migrated_checkout');
  assert.equal(s.resumeCount(), 0);

  // Switch to verifier-enabled AGY; missing .meta still fails closed before provider contact.
  await s.recreateWithAdapter({ withVerifier: true });
  const hiddenMeta = s.metaPath + '.bak';
  await rename(s.metaPath, hiddenMeta);
  await s.commitTurn('turn-missing-sidecar');
  const noSidecar = await s.callChatAcp('turn-missing-sidecar', 'call-no-sidecar', { resume_child_id: s.childId, message: '' });
  assert.equal(noSidecar.json.ok, false);
  assert.equal(noSidecar.json.code, 'resume_policy_rejected');
  assert.equal(s.resumeCount(), 0);

  // Restore .meta -> affirmative connection-bound wire cwd + live process cwd + sidecar resumes exact childId/sessionId.
  await rename(hiddenMeta, s.metaPath);
  await s.commitTurn('turn-resume');
  const preflight = await s.hostRef().read({ conversationId: s.taskId, childId: s.childId, resumePreflight: true });
  assert.equal(preflight.json.child.workspaceReconstructionAvailable, true);
  assert.equal(preflight.json.child.recoveryDecision.actions.resume.allowed, true);

  const reopened = await s.callChatAcp('turn-resume', 'call-resume', { resume_child_id: s.childId, message: '' });
  assert.equal(reopened.raw.success, true, reopened.raw.contentItems[0].text);
  assert.equal(reopened.json.ok, true, reopened.json.error);
  assert.equal(reopened.json.childId, s.childId);
  assert.equal(reopened.json.resumed, true);
  assert.equal(reopened.json.workspaceRelocated ?? reopened.json.workspaceReconstructed, true);

  const after = (await s.store.read({ childId: s.childId })).child;
  assert.equal(after.binding.sessionId, s.sessionId);
  assert.notEqual(after.worktree.path, s.originalPath);
  assert.equal(after.worktree.relocated, true);
  assert.equal(after.worktree.relocatedFromPath, s.originalPath);
  assert.equal(await readFile(path.join(after.worktree.path, 'src/fixture.txt'), 'utf8'), 'retained uncommitted work\n');
  assert.equal(JSON.parse(await readFile(s.metaPath, 'utf8')).cwd, after.worktree.path);
  assert.equal(s.resumeCount(), 1);
  assert.equal(s.promptCount(), 1);
  assert.equal((await stat(s.originalPath)).ino, s.oldIno);
  assert.equal(execFileSync('git', ['-C', s.originalPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), s.oldHead);
});

test('(#7) AGY local sidecar update without affirmative connection-bound wire cwd fails closed and keeps #7 held', async t => {
  const s = await runAgySidecarRelocationScenario(t, { wireMode: 'omit-cwd' });
  await s.recreateWithAdapter({ withVerifier: true });
  await s.commitTurn('turn-no-wire-cwd');
  const promptsBeforeResume = s.promptCount();

  const refused = await s.callChatAcp('turn-no-wire-cwd', 'call-no-wire-cwd', { resume_child_id: s.childId, message: '' });
  assert.equal(refused.raw.success, false);
  assert.equal(refused.json.ok, false);
  assert.match(refused.json.error ?? '', /connection-bound cwd|relocated/);
  assert.equal(s.resumeCount(), 1);
  assert.equal(s.promptCount(), promptsBeforeResume, 'a refused relocation must not send another prompt');

  const after = (await s.store.read({ childId: s.childId })).child;
  assert.notEqual(after.status, 'running');
  assert.equal((await stat(s.originalPath)).ino, s.oldIno);
  assert.equal(execFileSync('git', ['-C', s.originalPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), s.oldHead);
  assert.equal(await readFile(path.join(s.originalPath, 'src/fixture.txt'), 'utf8'), 'retained uncommitted work\n');
});

for (const worktreeInvalid of [false, true]) {
  test(`(#11-#20) historical SESSION_CREATE_FAILED + IN_PROCESS_RECONCILIATION + pre-70f86a745 exited bound scope retires cleanly (invalidWorktree=${worktreeInvalid})`, async t => {
    const f = await setupIsolatedWriterSessionFixture(t, {
      agentKind: 'agy', modelId: 'gemini-pro-orchestrator-neon', effortId: 'high',
    });
    f.setSendBehavior(async ({ target }, transport) => {
      await writeFile(path.join(target, 'src/index.js'), 'export const doneTurn1 = true;\n');
      transport?.close();
      await transport?.reap();
      return {
        turnComplete: false, sessionClosed: true, cleanupComplete: true,
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' },
        messages: [{ actor: 'agent', text: 'turn 1 partial', messageId: 'm_t1_done' }],
      };
    });

    await f.commitTurn('turn-1');
    const started = await f.callChatAcp('turn-1', 'call-1', {
      agent_kind: 'agy', model_id: 'gemini-pro-orchestrator-neon', effort_id: 'high',
      target_mode: 'isolated-worktree', council_role: 'workhorse', phase_id: 'implement',
      source_revision: f.initialHead, purpose_label: 'Historical pre-70f86a745 resume recovery',
      write_scope: { prefixes: ['src'] }, intent_id: 'intent_hist_11',
      message: 'Turn 1',
    });
    assert.equal(started.json.ok, false);
    assert.equal(started.json.status, 'failed');
    const childId = started.json.childId;
    assert.ok(childId);
    const before = (await f.store.read({ childId })).child;
    assert.equal(before.status, 'failed');

    if (worktreeInvalid) {
      await f.store.setWorktreeState({ childId, lifecycleState: 'invalid' });
    }

    const latest = (await f.store.read({ childId })).child;
    const claim = await f.store.claimResume({
      childId, parentTaskId: f.taskId, expectedBinding: latest.binding,
      sessionHomeChildId: childId, actor: 'codex', text: '',
    });
    assert.ok(claim.attemptId);

    const scopesUrl = new URL('./host-trusted-host-scopes.mjs', import.meta.url).href;
    const helperCode = `
      import { spawn } from 'node:child_process';
      import { createTrustedHostScopeManager } from ${JSON.stringify(scopesUrl)};
      const [rootDir, childId] = process.argv.slice(1);
      const scopes = await createTrustedHostScopeManager({ rootDir });
      const handle = await scopes.prepare(childId);
      await scopes.markSpawnPossible(handle);
      const proc = spawn(handle.run, [...handle.args, process.execPath, '-e', 'setInterval(()=>{}, 60000)'], {
        env: { ...process.env, ...handle.env }, stdio: 'ignore',
      });
      await new Promise((resolve, reject) => { proc.once('spawn', resolve); proc.once('error', reject); });
      await scopes.bind(handle, proc.pid);
      try { process.kill(proc.pid, 'SIGKILL'); } catch {}
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try { process.kill(proc.pid, 0); await new Promise(r => setTimeout(r, 20)); } catch { break; }
      }
      process.exit(0);
    `;
    const helper = spawn(process.execPath, ['--input-type=module', '-e', helperCode, f.rootDir, childId], {
      env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let helperStderr = '';
    helper.stderr.on('data', chunk => { helperStderr += chunk; });
    const helperExit = await new Promise((resolve, reject) => {
      helper.once('exit', (code, signal) => resolve({ code, signal }));
      helper.once('error', reject);
    });
    assert.equal(helperExit.code, 0, `historical scope setup failed: ${helperStderr}`);

    await f.store.fenceInProcessReconciliation({ childId });
    await f.store.setStatus({
      childId, status: 'reconciliation-required',
      progress: {
        kind: 'status', title: RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED,
        status: 'failed', observedAt: new Date().toISOString(),
      },
    });

    await f.recreateHost();
    await f.commitTurn('turn-resume-1');
    const retired = await f.callChatAcp('turn-resume-1', 'call-resume-1', { resume_child_id: childId, message: '' });
    assert.equal(retired.json.ok, false);
    assert.equal(retired.json.code, 'resume_recovered_retry', retired.json.error);

    const afterRetire = (await f.store.read({ childId })).child;
    assert.equal(afterRetire.status, 'failed');
    assert.equal(afterRetire.recoveryFence, undefined);
    assert.equal(afterRetire.resumeState, undefined);

    if (!worktreeInvalid) {
      await f.commitTurn('turn-resume-2');
      const reopened = await f.callChatAcp('turn-resume-2', 'call-resume-2', { resume_child_id: childId, message: '' });
      assert.equal(reopened.raw.success, true, reopened.raw.contentItems[0].text);
      assert.equal(reopened.json.ok, true, reopened.json.error);
      assert.equal(reopened.json.childId, childId);
      assert.equal(reopened.json.resumed, true);
      assert.equal(f.stats().resumes, 1);
      assert.equal(f.stats().prompts, 1);
    }
  });
}

test('open prompt-free cancelled trusted-host current-branch Claude session settles on verified drained scope and preserves access across medium->high effort', async t => {
  const effortCalls = [];
  const f = await setupIsolatedWriterSessionFixture(t, {
    agentKind: 'claude-code', modelId: 'opus', effortId: 'medium', targetMode: 'current-branch',
    directBranch: true, extraEfforts: ['high'], effortCalls,
  });
  await f.commitTurn('open-cb-first');
  const first = await f.callChatAcp('open-cb-first', 'open-cb-first-call', {
    agent_kind: 'claude-code', model_id: 'opus', effort_id: 'medium', target_mode: 'current-branch',
    council_role: 'workhorse', phase_id: 'implement', source_revision: f.initialHead,
    write_scope: { prefixes: ['src'] }, intent_id: 'open-cb-intent-1', message: 'Turn 1',
  });
  assert.equal(first.raw.success, true, first.json.error);
  const childId = first.json.childId;
  // Close the prior turn through the real host cancel route (leaving previousStatus: 'cancelled').
  const cancelled = await f.getHost().cancel({ conversationId: f.taskId, childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  await f.commitTurn('open-cb-reopen');
  const reopened = await f.callChatAcp('open-cb-reopen', 'open-cb-reopen-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(reopened.raw.success, true, reopened.json.error);
  const openRecord = (await f.store.read({ childId })).child;
  assert.equal(openRecord.targetMode, 'current-branch');
  assert.equal(openRecord.worktree ?? null, null);
  assert.equal(openRecord.accessMode, 'trusted-full-host');
  assert.equal(openRecord.resumeState?.phase, 'open');
  assert.equal(openRecord.resumeState?.promptFree, true);
  assert.equal(openRecord.resumeState?.previousStatus, 'cancelled');
  assert.equal(openRecord.resumeOpened, true);
  assert.equal(openRecord.effortId, 'medium');
  const before = f.stats();

  // Simulate a Desktop build change leaving the same-boot scope bound with dead old owner and empty cgroup.
  await f.recreateHost({ abandonBoundScopeForChild: childId });
  await f.store.setStatus({ childId, status: 'reconciliation-required', progress: {
    kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
    status: 'failed', observedAt: new Date().toISOString(),
  } });
  // Ensure delivery proof on the prior cancelled prompt is non-observed and non-not-dispatched (uncertain).
  const promptId = openRecord.messages.findLast(m => m.actor !== 'agent').messageId;
  await f.store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: promptId,
    jobId: 'job-cancelled-open', diagnostic: { outcome: 'FAILED', completeness: 'PARTIAL',
      reason: 'TRANSPORT_LOST', sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '' } });

  const scopePath = path.join(f.rootDir, 'trusted-host-scopes',
    createHash('sha256').update(childId).digest('hex'), 'scope.json');
  const originalScope = await readFile(scopePath, 'utf8');
  const scopeRecord = JSON.parse(originalScope);
  assert.equal(scopeRecord.state, 'bound');

  // Negative 1: mismatched bindingDigest stays fail-closed.
  await writeFile(scopePath, JSON.stringify({ ...scopeRecord, bindingDigest: 'b'.repeat(64) }));
  const badPreflight = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(badPreflight.ok, true, badPreflight.error);
  assert.equal(badPreflight.json.child.recoveryDecision.actions.resume.allowed, false);
  await f.commitTurn('open-cb-mismatch');
  const badResume = await f.callChatAcp('open-cb-mismatch', 'open-cb-mismatch-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(badResume.raw.success, false);
  assert.equal(badResume.json.code, 'resume_reconciliation_required');
  assert.deepEqual(f.stats(), before);

  // Restore exact drained stale bound scope: preflight now allows prompt-free resume without mutating scope.json.
  await writeFile(scopePath, originalScope);
  const okPreflight = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(okPreflight.ok, true, okPreflight.error);
  assert.equal(okPreflight.json.child.recoveryDecision.actions.resume.allowed, true);
  assert.equal(await readFile(scopePath, 'utf8'), originalScope);
  assert.equal((await f.store.read({ childId })).child.status, 'reconciliation-required');

  // Negative 2: prompt-carrying resume is refused without dispatching a prompt.
  await f.commitTurn('open-cb-prompt-refused');
  const promptRefused = await f.callChatAcp('open-cb-prompt-refused', 'open-cb-prompt-refused-call', {
    resume_child_id: childId, message: 'Do not replay',
  });
  assert.equal(promptRefused.raw.success, false);
  assert.deepEqual(f.stats(), before);

  // Positive: prompt-free resume with saved medium and requested high (sessionEffortId: 'high',
  // no message) through the actual commitOwnerDirectSend service route preserves trusted-full-host
  // access, applies High effort, sends zero prompts, and does not claim checkout writes reconciled.
  const direct = await f.getHost().commitOwnerDirectSend({
    conversationId: f.taskId,
    projectRoot: f.root,
    agentKind: 'claude-code',
    targetMode: 'current-branch',
    resumeChildId: childId,
    resumeWithoutPrompt: true,
    sessionEffortId: 'high',
    message: '',
    agentConfig: { ...f.agentConfig, effortId: 'medium' },
    acknowledgedDirectBranch: true,
  });
  assert.equal(direct.ok, true, `${direct.code}: ${direct.error}`);
  const dispatched = await f.getHost().send({
    conversationId: f.taskId,
    projectRoot: f.root,
    agentKind: 'claude-code',
    targetMode: 'current-branch',
    resumeChildId: childId,
    resumeWithoutPrompt: true,
    sessionEffortId: 'high',
    message: '',
    agentConfig: { ...f.agentConfig, effortId: 'medium' },
    ownerDirectToken: direct.json.ownerDirectToken,
    acknowledgedDirectBranch: true,
  });
  assert.equal(dispatched.ok, true, `${dispatched.code}: ${dispatched.error}`);
  assert.equal(dispatched.json.childId, childId);
  assert.deepEqual(effortCalls, [{ childId, effortId: 'high' }]);
  const settled = (await f.store.read({ childId })).child;
  assert.equal(settled.accessMode, 'trusted-full-host');
  assert.equal(settled.targetMode, 'current-branch');
  assert.equal(settled.checkoutWriteEffectsReconciled, undefined,
    'settling an idle open prompt-free reopen must not falsely claim checkout writes were reconciled');
  assert.equal(f.stats().prompts, before.prompts);
  assert.equal(f.stats().resumes, before.resumes + 1);
});

test('open prompt-free cancelled trusted-host current-branch session stays fail-closed on IN_PROCESS_RECONCILIATION / HOST_DESCENDANTS_UNCONFIRMED or trailing prompt', async t => {
  const effortCalls = [];
  const f = await setupIsolatedWriterSessionFixture(t, {
    agentKind: 'claude-code', modelId: 'opus', effortId: 'medium', targetMode: 'current-branch',
    directBranch: true, extraEfforts: ['high'], effortCalls,
  });
  await f.commitTurn('open-hold-first');
  const first = await f.callChatAcp('open-hold-first', 'open-hold-first-call', {
    agent_kind: 'claude-code', model_id: 'opus', effort_id: 'medium', target_mode: 'current-branch',
    council_role: 'workhorse', phase_id: 'implement', source_revision: f.initialHead,
    write_scope: { prefixes: ['src'] }, intent_id: 'open-hold-intent-1', message: 'Turn 1',
  });
  assert.equal(first.raw.success, true, first.json.error);
  const childId = first.json.childId;
  const cancelled = await f.getHost().cancel({ conversationId: f.taskId, childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  await f.commitTurn('open-hold-reopen');
  const reopened = await f.callChatAcp('open-hold-reopen', 'open-hold-reopen-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(reopened.raw.success, true, reopened.json.error);
  const before = f.stats();
  await f.recreateHost({ abandonBoundScopeForChild: childId });

  // Trailing prompt after markResumeOpen disqualifies open-prompt-free recovery.
  await f.store.appendMessage({ childId, messageId: 'm-after-open', actor: 'user', text: 'New prompt after open' });
  await f.store.setStatus({ childId, status: 'reconciliation-required', progress: {
    kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
    status: 'failed', observedAt: new Date().toISOString(),
  } });
  const trailingCheck = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(trailingCheck.ok, true, trailingCheck.error);
  assert.equal(trailingCheck.json.child.recoveryDecision.actions.resume.allowed, false);
  await f.commitTurn('open-hold-trailing-resume');
  const trailingRefused = await f.callChatAcp('open-hold-trailing-resume', 'open-hold-trailing-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(trailingRefused.raw.success, false);
  assert.equal(trailingRefused.json.code, 'resume_reconciliation_required');
  assert.deepEqual(f.stats(), before);

  // HOST_DESCENDANTS_UNCONFIRMED / IN_PROCESS_RECONCILIATION fence stays fail-closed.
  await f.store.fenceInProcessReconciliation({ childId });
  await f.store.setProgress({ childId, progress: { kind: 'status',
    title: RECONCILIATION_PROGRESS.HOST_DESCENDANTS_UNCONFIRMED,
    status: 'failed', observedAt: new Date().toISOString(),
  } });
  await f.commitTurn('open-hold-fence-resume');
  const fencedRefused = await f.callChatAcp('open-hold-fence-resume', 'open-hold-fence-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(fencedRefused.raw.success, false);
  assert.equal(fencedRefused.json.code, 'resume_reconciliation_required');
  assert.deepEqual(f.stats(), before);
});

test('open prompt-free cancelled trusted-host current-branch session stays fail-closed on uncertain queued follow-up', async t => {
  const f = await setupIsolatedWriterSessionFixture(t, {
    agentKind: 'claude-code', modelId: 'opus', effortId: 'medium', targetMode: 'current-branch',
  });
  await f.commitTurn('open-q-first');
  const first = await f.callChatAcp('open-q-first', 'open-q-first-call', {
    agent_kind: 'claude-code', model_id: 'opus', effort_id: 'medium', target_mode: 'current-branch',
    council_role: 'workhorse', phase_id: 'implement', source_revision: f.initialHead,
    write_scope: { prefixes: ['src'] }, intent_id: 'open-q-intent-1', message: 'Turn 1',
  });
  assert.equal(first.raw.success, true, first.json.error);
  const childId = first.json.childId;
  const cancelled = await f.getHost().cancel({ conversationId: f.taskId, childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  await f.commitTurn('open-q-reopen');
  const reopened = await f.callChatAcp('open-q-reopen', 'open-q-reopen-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(reopened.raw.success, true, reopened.json.error);
  const before = f.stats();
  await f.recreateHost({ abandonBoundScopeForChild: childId });
  await f.store.setStatus({ childId, status: 'reconciliation-required', progress: {
    kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
    status: 'failed', observedAt: new Date().toISOString(),
  } });
  const qDir = path.join(f.rootDir, 'follow-up-queues', childId);
  await mkdir(qDir, { recursive: true });
  const qBody = { schema: 1, bootId: 'prev-host', childId, parentTaskId: f.taskId,
    messageId: 'follow-uncertain-open', actor: 'user', text: 'uncertain queued prompt',
    queuedAt: new Date().toISOString(), state: 'interrupted-uncertain', delivery: 'uncertain' };
  const qIntegrity = createHash('sha256').update(JSON.stringify(qBody)).digest('hex');
  await writeFile(path.join(qDir, 'follow-uncertain-open.json'), JSON.stringify({ ...qBody, integrity: qIntegrity }));
  await f.commitTurn('open-q-blocked');
  const qBlocked = await f.callChatAcp('open-q-blocked', 'open-q-blocked-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(qBlocked.raw.success, false);
  assert.equal(qBlocked.json.code, 'resume_reconciliation_required');
  assert.deepEqual(f.stats(), before);
});

// A dead pid stands in for the app process that owned the scope before a restart.
const deadOwner = () => ({ ownerPid: spawnSync('true').pid, ownerStartTicks: 1 });
const spawnLiveOwner = async (t) => {
  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const closed = new Promise(resolve => proc.once('close', resolve));
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await closed;
  });
  const statText = await readFile(`/proc/${proc.pid}/stat`, 'utf8');
  const fields = statText.slice(statText.lastIndexOf(')') + 1).trim().split(/\s+/u);
  const startTicks = Number(fields[19]);
  assert.equal(Number.isSafeInteger(startTicks) && startTicks > 0, true);
  return { ownerPid: proc.pid, ownerStartTicks: startTicks };
};
const resumeAfterRestartCases = [
  { name: 'a completed turn after a reboot', reopens: true },
  { name: 'a completed turn after a same-boot app restart', boot: 'same', owner: 'dead', reopens: true },
  { name: 'a completed turn after a clean same-boot shutdown', boot: 'same', owner: 'dead', scope: 'drained', reopens: true },
  { name: 'a same-boot owner that is still running', boot: 'same' },
  { name: 'a drained same-boot scope whose owner is still running', boot: 'same', scope: 'drained' },
  { name: 'a queued follow-up after a same-boot app restart', boot: 'same', owner: 'dead',
    followUp: { state: 'queued', delivery: 'queued' }, reopens: true },
  { name: 'an uncertain follow-up', followUp: { state: 'interrupted-uncertain', delivery: 'uncertain' } },
  { name: 'a queued follow-up, retired as not sent,', followUp: { state: 'queued', delivery: 'queued' }, reopens: true },
  { name: 'an unfinished turn', unfinished: true },
  { name: 'another saved binding', scopePatch: { bindingDigest: 'b'.repeat(64) } },
  { name: 'an isolated worktree after a reboot', targetMode: 'isolated-worktree', reopens: true },
  { name: 'an isolated worktree after a same-boot app restart', targetMode: 'isolated-worktree',
    boot: 'same', owner: 'dead', reopens: true },
  { name: 'an isolated worktree after a clean same-boot shutdown', targetMode: 'isolated-worktree',
    boot: 'same', owner: 'dead', scope: 'drained', reopens: true },
  { name: 'an isolated worktree with a same-boot live owner', targetMode: 'isolated-worktree', boot: 'same' },
  { name: 'an isolated worktree with a drained same-boot live owner', targetMode: 'isolated-worktree',
    boot: 'same', scope: 'drained' },
  { name: 'an isolated worktree with a drained same-boot different live owner', targetMode: 'isolated-worktree',
    boot: 'same', scope: 'drained', owner: 'other-live' },
  { name: 'an isolated worktree with an uncertain follow-up', targetMode: 'isolated-worktree',
    followUp: { state: 'interrupted-uncertain', delivery: 'uncertain' } },
  { name: 'an isolated worktree with a held follow-up', targetMode: 'isolated-worktree',
    followUp: { state: 'held', delivery: 'not-dispatched' } },
  { name: 'a read-only session after a reboot', targetMode: 'read-only', reopens: true },
  { name: 'a read-only session after a same-boot app restart', targetMode: 'read-only',
    boot: 'same', owner: 'dead', reopens: true },
  { name: 'a read-only session with a same-boot live owner', targetMode: 'read-only', boot: 'same' },
  { name: 'a read-only session with a drained same-boot live owner', targetMode: 'read-only',
    boot: 'same', scope: 'drained' },
  { name: 'a read-only session with a drained same-boot different live owner', targetMode: 'read-only',
    boot: 'same', scope: 'drained', owner: 'other-live' },
  { name: 'a read-only session with a held follow-up', targetMode: 'read-only',
    followUp: { state: 'held', delivery: 'not-dispatched' } },
];
for (const scenario of resumeAfterRestartCases) {
  test(`trusted-host restart recovery: ${scenario.name} ${scenario.reopens ? 'reopens prompt-free' : 'stays held'}`, async t => {
    const targetMode = scenario.targetMode ?? 'current-branch';
    const f = await setupIsolatedWriterSessionFixture(t, {
      agentKind: 'claude-code', modelId: 'opus', effortId: 'medium', targetMode,
      directBranch: targetMode === 'current-branch',
    });
    await f.commitTurn('restart-first');
    // Read-only sessions have no council writer slot; drive them as the owner does.
    const ownerSend = async extra => {
      const request = { conversationId: f.taskId, projectRoot: f.root, agentKind: 'claude-code',
        targetMode, agentConfig: f.agentConfig, ...extra };
      const direct = await f.getHost().commitOwnerDirectSend(request);
      assert.equal(direct.ok, true, direct.error);
      const sent = await f.getHost().send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
      return { raw: { success: sent.ok }, json: { ...sent.json, error: sent.error } };
    };
    const first = targetMode === 'read-only' ? await ownerSend({ message: 'Turn 1' })
      : await f.callChatAcp('restart-first', 'restart-first-call', {
      agent_kind: 'claude-code', model_id: 'opus', effort_id: 'medium', target_mode: targetMode,
      message: 'Turn 1', intent_id: 'restart-intent-1', council_role: 'workhorse', phase_id: 'implement',
      source_revision: f.initialHead, write_scope: { prefixes: ['src'] },
    });
    assert.equal(first.raw.success, true, first.json.error);
    const childId = first.json.childId;
    await f.recreateHost({ abandonBoundScopeForChild: childId });
    await f.store.setStatus({ childId, status: 'reconciliation-required', progress: {
      kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
      status: 'failed', observedAt: new Date().toISOString(),
    } });
    const scopePath = path.join(f.rootDir, 'trusted-host-scopes',
      createHash('sha256').update(childId).digest('hex'), 'scope.json');
    const scopeRecord = JSON.parse(await readFile(scopePath, 'utf8'));
    assert.equal(scopeRecord.state, 'bound');
    const ownerPatch = scenario.owner === 'dead' ? deadOwner()
      : scenario.owner === 'other-live' ? await spawnLiveOwner(t) : {};
    await writeFile(scopePath, JSON.stringify({ ...scopeRecord,
      ...(scenario.boot === 'same' ? {} : { bootId: '00000000-0000-0000-0000-000000000000' }),
      ...ownerPatch,
      ...(scenario.scope ? { state: scenario.scope } : {}),
      ...scenario.scopePatch }));
    const saved = (await f.store.read({ childId })).child;
    if (scenario.unfinished) {
      await f.store.appendEvidence({ childId, kind: 'turn-failure',
        promptMessageId: saved.messages.findLast(message => message.actor !== 'agent').messageId,
        jobId: 'job-unfinished', diagnostic: { outcome: 'FAILED', completeness: 'PARTIAL',
          reason: 'TRANSPORT_LOST', sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '' } });
    }
    if (scenario.followUp) {
      const qDir = path.join(f.rootDir, 'follow-up-queues', childId);
      await mkdir(qDir, { recursive: true });
      const body = { schema: 1, bootId: 'prev-host', childId, parentTaskId: f.taskId,
        messageId: 'follow-restart', actor: 'user', text: 'queued prompt',
        queuedAt: new Date().toISOString(), ...scenario.followUp };
      await writeFile(path.join(qDir, 'follow-restart.json'),
        JSON.stringify({ ...body, integrity: createHash('sha256').update(JSON.stringify(body)).digest('hex') }));
    }
    const before = f.stats();
    const scopeBefore = await readFile(scopePath, 'utf8');
    const preflight = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
    assert.equal(preflight.ok, true, preflight.error);
    assert.equal(preflight.json.child.recoveryDecision.actions.resume.allowed, scenario.reopens === true,
      preflight.json.child.recoveryDecision.actions.resume.reasonCode);
    assert.equal(await readFile(scopePath, 'utf8'), scopeBefore, 'preflight is read-only');
    await f.commitTurn('restart-reopen');
    const reopened = targetMode === 'read-only'
      ? await ownerSend({ resumeChildId: childId, resumeWithoutPrompt: true, message: '' })
      : await f.callChatAcp('restart-reopen', 'restart-reopen-call', { resume_child_id: childId, message: '' });
    assert.equal(reopened.raw.success, scenario.reopens === true, reopened.json.error);
    assert.equal(f.stats().prompts, before.prompts);
    if (scenario.reopens) {
      assert.equal(reopened.json.childId, childId);
      assert.equal(f.stats().resumes, before.resumes + 1);
      assert.equal((await f.store.read({ childId })).child.checkoutWriteEffectsReconciled, undefined);
    } else {
      assert.deepEqual(f.stats(), before);
      assert.equal(await readFile(scopePath, 'utf8'), scopeBefore, 'refused reopen must not mutate scope.json');
    }
  });
}

test('trusted-host restart recovery: retained failure then successful follow-up reopens prompt-free after app restart', async t => {
  const f = await setupIsolatedWriterSessionFixture(t, {
    agentKind: 'claude-code', modelId: 'opus', effortId: 'medium', targetMode: 'current-branch',
    directBranch: true,
  });
  await f.commitTurn('retained-then-ok-1');
  f.setSendBehavior(async ({ onLocalWrite }) => {
    await onLocalWrite?.({ method: 'session/prompt', completed: true, requestId: 1, observedAt: new Date().toISOString() });
    return {
      turnComplete: false, sessionClosed: false, sessionRetained: true, nextJobId: 'retained-followup-job',
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' },
      messages: [{ actor: 'agent', text: 'Partial reply before retained error', messageId: 'm_retained_fail_1' }],
    };
  });
  const first = await f.callChatAcp('retained-then-ok-1', 'retained-then-ok-call-1', {
    agent_kind: 'claude-code', model_id: 'opus', effort_id: 'medium', target_mode: 'current-branch',
    message: 'Turn 1 fails with retained session', intent_id: 'retained-then-ok-intent-1',
    council_role: 'workhorse', phase_id: 'implement', source_revision: f.initialHead,
    write_scope: { prefixes: ['src'] },
  });
  assert.equal(first.raw.success, false);
  const childId = first.json.childId;
  assert.equal((await f.store.read({ childId })).child.lastFailure?.diagnostic?.sessionRetained, true);

  // Follow-up succeeds cleanly on the retained session while the journal still exposes the earlier failure.
  f.setSendBehavior(async (_ctx, _transport, emitOutput) => {
    await emitOutput('Turn 2 succeeded cleanly');
    return {
      turnComplete: true, sessionClosed: false, nextJobId: 'retained-followup-job-2',
      terminalSummary: { outcome: 'SUCCEEDED', completeness: 'COMPLETE', reason: 'END_TURN' },
      messages: [{ actor: 'agent', text: 'Turn 2 succeeded cleanly', messageId: 'm_retained_ok_2' }],
    };
  });
  const followUpRequest = {
    conversationId: f.taskId, projectRoot: f.root, agentKind: 'claude-code',
    targetMode: 'current-branch', childId, agentConfig: f.agentConfig,
    acknowledgedDirectBranch: true, message: 'Turn 2 succeeds cleanly',
  };
  const directFollowUp = await f.getHost().commitOwnerDirectSend(followUpRequest);
  assert.equal(directFollowUp.ok, true, directFollowUp.error);
  const second = await f.getHost().send({ ...followUpRequest, ownerDirectToken: directFollowUp.json.ownerDirectToken });
  assert.equal(second.ok, true, second.error);
  const afterSuccess = (await f.store.read({ childId })).child;
  assert.ok(afterSuccess.lastFailure, 'journal retains earlier turn failure evidence');
  assert.notEqual(afterSuccess.lastFailure.promptMessageId,
    afterSuccess.messages.findLast(message => message.actor !== 'agent')?.messageId);

  await f.recreateHost({ abandonBoundScopeForChild: childId });
  await f.store.setStatus({ childId, status: 'reconciliation-required', progress: {
    kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
    status: 'failed', observedAt: new Date().toISOString(),
  } });
  const scopePath = path.join(f.rootDir, 'trusted-host-scopes',
    createHash('sha256').update(childId).digest('hex'), 'scope.json');
  const scopeRecord = JSON.parse(await readFile(scopePath, 'utf8'));
  await writeFile(scopePath, JSON.stringify({ ...scopeRecord, ...deadOwner() }));

  const before = f.stats();
  const scopeBefore = await readFile(scopePath, 'utf8');
  const preflight = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
  assert.equal(preflight.ok, true, preflight.error);
  assert.equal(preflight.json.child.recoveryDecision.actions.resume.allowed, true,
    preflight.json.child.recoveryDecision.actions.resume.reasonCode);
  assert.equal(preflight.json.child.recoveryDecision.actions.closeForReplacement.allowed, true);
  assert.equal(await readFile(scopePath, 'utf8'), scopeBefore, 'preflight is read-only');

  await f.commitTurn('retained-then-ok-reopen');
  const reopened = await f.callChatAcp('retained-then-ok-reopen', 'retained-then-ok-reopen-call', {
    resume_child_id: childId, message: '',
  });
  assert.equal(reopened.raw.success, true, reopened.json.error);
  assert.equal(reopened.json.childId, childId);
  assert.equal(f.stats().prompts, before.prompts, 'zero prompt replays');
  assert.equal(f.stats().resumes, before.resumes + 1);
  assert.equal((await f.store.read({ childId })).child.checkoutWriteEffectsReconciled, undefined);
});

test('trusted-host restart recovery: direct submit without preflight blocks live owner and uncertain or held follow-ups', async t => {
  for (const targetMode of ['isolated-worktree', 'read-only']) {
    for (const variant of ['live-owner-uncertain-followup', 'reboot-held-followup', 'reboot-protected-queued-tail']) {
      const f = await setupIsolatedWriterSessionFixture(t, {
        agentKind: 'claude-code', modelId: 'opus', effortId: 'medium', targetMode,
        directBranch: false,
      });
      await f.commitTurn(`direct-init-${targetMode}-${variant}`);
      const ownerSend = async extra => {
        const request = { conversationId: f.taskId, projectRoot: f.root, agentKind: 'claude-code',
          targetMode, agentConfig: f.agentConfig, ...extra };
        const direct = await f.getHost().commitOwnerDirectSend(request);
        assert.equal(direct.ok, true, direct.error);
        const sent = await f.getHost().send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
        return { raw: { success: sent.ok }, json: { ...sent.json, error: sent.error } };
      };
      const first = targetMode === 'read-only' ? await ownerSend({ message: 'Turn 1' })
        : await f.callChatAcp(`direct-init-${targetMode}-${variant}`, `direct-call-${targetMode}-${variant}`, {
          agent_kind: 'claude-code', model_id: 'opus', effort_id: 'medium', target_mode: targetMode,
          message: 'Turn 1', intent_id: `direct-intent-${targetMode}-${variant}`,
          council_role: 'workhorse', phase_id: 'implement', source_revision: f.initialHead,
          write_scope: { prefixes: ['src'] },
        });
      assert.equal(first.raw.success, true, first.json.error);
      const childId = first.json.childId;
      await f.recreateHost({ abandonBoundScopeForChild: childId });
      await f.store.setStatus({ childId, status: 'reconciliation-required', progress: {
        kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
        status: 'failed', observedAt: new Date().toISOString(),
      } });
      const scopePath = path.join(f.rootDir, 'trusted-host-scopes',
        createHash('sha256').update(childId).digest('hex'), 'scope.json');
      const scopeRecord = JSON.parse(await readFile(scopePath, 'utf8'));
      if (variant === 'reboot-held-followup' || variant === 'reboot-protected-queued-tail') {
        await writeFile(scopePath, JSON.stringify({ ...scopeRecord, bootId: '00000000-0000-0000-0000-000000000000' }));
      }
      const qDir = path.join(f.rootDir, 'follow-up-queues', childId);
      await mkdir(qDir, { recursive: true });
      if (variant === 'reboot-protected-queued-tail') {
        const floor = { schema: 1, bootId: 'prev-host', childId, parentTaskId: f.taskId,
          messageId: 'direct-q-codex-floor', actor: 'codex', text: 'held floor', ordinal: 1,
          queuedAt: new Date().toISOString(), state: 'held', delivery: 'not-dispatched',
          custodyCohortId: 'cohort-tail', custodyHold: { heldAt: new Date().toISOString(), reason: 'custody' } };
        const tail = { schema: 1, bootId: 'prev-host', childId, parentTaskId: f.taskId,
          messageId: 'direct-q-tail', actor: 'user', text: 'protected queued tail', ordinal: 2,
          queuedAt: new Date().toISOString(), state: 'queued', delivery: 'queued',
          custodyCohortId: 'cohort-tail' };
        for (const row of [floor, tail]) {
          await writeFile(path.join(qDir, `${row.messageId}.json`),
            JSON.stringify({ ...row, integrity: createHash('sha256').update(JSON.stringify(row)).digest('hex') }));
        }
      } else {
        const body = { schema: 1, bootId: 'prev-host', childId, parentTaskId: f.taskId,
          messageId: `direct-q-${variant}`, actor: 'user', text: 'queued prompt',
          queuedAt: new Date().toISOString(),
          ...(variant === 'live-owner-uncertain-followup'
            ? { state: 'interrupted-uncertain', delivery: 'uncertain' }
            : { state: 'held', delivery: 'not-dispatched' }) };
        await writeFile(path.join(qDir, `direct-q-${variant}.json`),
          JSON.stringify({ ...body, integrity: createHash('sha256').update(JSON.stringify(body)).digest('hex') }));
      }

      const before = f.stats();
      const scopeBefore = await readFile(scopePath, 'utf8');
      await f.commitTurn(`direct-reopen-${targetMode}-${variant}`);
      // Intentionally skip preflight and invoke direct prompt-free submit.
      const reopened = targetMode === 'read-only'
        ? await ownerSend({ resumeChildId: childId, resumeWithoutPrompt: true, message: '' })
        : await f.callChatAcp(`direct-reopen-${targetMode}-${variant}`, `direct-reopen-call-${targetMode}-${variant}`, {
          resume_child_id: childId, message: '',
        });
      assert.equal(reopened.raw.success, false, `${targetMode}/${variant}`);
      assert.deepEqual(f.stats(), before, `${targetMode}/${variant}`);
      assert.equal(await readFile(scopePath, 'utf8'), scopeBefore, `${targetMode}/${variant} must not mutate scope.json`);
    }
  }
});

test('trusted-host restart recovery: closeForReplacement outcome matches preflight across reboot and same-boot restart', async t => {
  const cases = [
    { label: 'reboot bound', boot: 'reboot', scope: 'bound', closes: true },
    { label: 'same-boot dead bound', boot: 'same', owner: 'dead', scope: 'bound', closes: true },
    { label: 'same-boot dead drained', boot: 'same', owner: 'dead', scope: 'drained', closes: true },
    { label: 'reboot retired queued follow-up', boot: 'reboot', scope: 'bound',
      followUp: { state: 'queued', delivery: 'queued' }, closes: true },
    { label: 'same-boot live bound', boot: 'same', owner: 'live', scope: 'bound', closes: false },
    { label: 'same-boot live drained', boot: 'same', owner: 'live', scope: 'drained', closes: false },
    { label: 'reboot held follow-up', boot: 'reboot', scope: 'bound',
      followUp: { state: 'held', delivery: 'not-dispatched' }, closes: false },
  ];
  for (const targetMode of ['current-branch', 'read-only']) {
    for (const c of cases) {
      const f = await setupIsolatedWriterSessionFixture(t, {
        agentKind: 'claude-code', modelId: 'opus', effortId: 'medium', targetMode,
        directBranch: targetMode === 'current-branch',
      });
      const tag = `${targetMode}-${c.label.replace(/\s+/gu, '-')}`;
      await f.commitTurn(`close-init-${tag}`);
      const first = targetMode === 'read-only'
        ? await (async () => {
          const request = { conversationId: f.taskId, projectRoot: f.root, agentKind: 'claude-code',
            targetMode, agentConfig: f.agentConfig, message: 'Turn 1' };
          const direct = await f.getHost().commitOwnerDirectSend(request);
          assert.equal(direct.ok, true, direct.error);
          const sent = await f.getHost().send({ ...request, ownerDirectToken: direct.json.ownerDirectToken });
          return { raw: { success: sent.ok }, json: { ...sent.json, error: sent.error } };
        })()
        : await f.callChatAcp(`close-init-${tag}`, `close-call-${tag}`, {
          agent_kind: 'claude-code', model_id: 'opus', effort_id: 'medium', target_mode: targetMode,
          message: 'Turn 1', intent_id: `close-intent-${tag}`, council_role: 'workhorse',
          phase_id: 'implement', source_revision: f.initialHead, write_scope: { prefixes: ['src'] },
        });
      assert.equal(first.raw.success, true, first.json.error);
      const childId = first.json.childId;
      await f.recreateHost({ abandonBoundScopeForChild: childId });
      await f.store.setStatus({ childId, status: 'reconciliation-required', progress: {
        kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
        status: 'failed', observedAt: new Date().toISOString(),
      } });
      const scopePath = path.join(f.rootDir, 'trusted-host-scopes',
        createHash('sha256').update(childId).digest('hex'), 'scope.json');
      const scopeRecord = JSON.parse(await readFile(scopePath, 'utf8'));
      await writeFile(scopePath, JSON.stringify({ ...scopeRecord,
        ...(c.boot === 'same' ? {} : { bootId: '00000000-0000-0000-0000-000000000000' }),
        ...(c.owner === 'dead' ? deadOwner() : {}),
        state: c.scope }));
      if (c.followUp) {
        const qDir = path.join(f.rootDir, 'follow-up-queues', childId);
        await mkdir(qDir, { recursive: true });
        const body = { schema: 1, bootId: 'prev-host', childId, parentTaskId: f.taskId,
          messageId: `close-q-${tag}`, actor: 'user', text: 'queued prompt',
          queuedAt: new Date().toISOString(), ...c.followUp };
        await writeFile(path.join(qDir, `close-q-${tag}.json`),
          JSON.stringify({ ...body, integrity: createHash('sha256').update(JSON.stringify(body)).digest('hex') }));
      }

      const scopeBefore = await readFile(scopePath, 'utf8');
      const preflight = await f.getHost().read({ conversationId: f.taskId, childId, resumePreflight: true });
      assert.equal(preflight.ok, true, `${tag}: ${preflight.error}`);
      assert.equal(preflight.json.child.recoveryDecision.actions.closeForReplacement.allowed, c.closes,
        `${tag}: preflight ${preflight.json.child.recoveryDecision.actions.closeForReplacement.reasonCode}`);
      assert.equal(await readFile(scopePath, 'utf8'), scopeBefore, `${tag}: preflight is read-only`);

      const closed = await f.getHost().closeFailedTurn({ conversationId: f.taskId, childId });
      assert.equal(closed.ok, c.closes, `${tag}: closeFailedTurn ${closed.code}: ${closed.error}`);
      const after = (await f.store.read({ childId })).child;
      if (c.closes) {
        assert.equal(after.status, 'failed', tag);
        assert.equal(after.checkoutWriteEffectsReconciled, undefined, tag);
        if (c.boot === 'same') {
          assert.equal(JSON.parse(await readFile(scopePath, 'utf8')).state, 'drained', tag);
        }
      } else {
        assert.equal(after.status, 'reconciliation-required', tag);
        assert.equal(await readFile(scopePath, 'utf8'), scopeBefore, `${tag}: refused close must not mutate scope.json`);
      }
    }
  }
});

// Provider-free acceptance of recovery through the real host, store, ledger,
// release producer and native transfer ingress. This positive case is
// intentionally not skipped: the baseline is expected to refuse it until the
// production reconciliation-required recovery change is integrated.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertReusedMountBeforeSpawn } from '../../scripts/acp/stdio-transport.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { captureRetainedWorktreeStateDigest } from './host-checkout-reuse.mjs';
import { createAcpChildTaskHost, heldCurrentBranchResumeScopeProven, heldIsolatedWorktreeResumeScopeProven,
  recoverDispatchScopePublication, replayContactedSendIntent, resumeScopeDispatchProven,
  scopeRefusalProven, terminalDispatchAck } from './host-child-task-service.mjs';
import { declaredFieldDigests, normalizeWriteScope, requestDigest, sha256 } from './host-release-contracts.mjs';
import { beforeTransportRefusal, isBeforeTransportRefusal } from './host-catalog-lease.mjs';

import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { loadProjectCouncilDefaults } from './host-council-defaults.mjs';
import { isolatedGit } from './host-isolated-worktree.mjs';
import { inventoryCheckout } from './host-output-inventory.mjs';
import { checkoutTargetId, createWriterReleaseRouteCapability, writerBindingFingerprint } from './host-writer-release-producer.mjs';
import { restoreWriterJobRegistry, writerScopeGenerationDigest } from './host-writer-scope.mjs';
import { StdioJsonRpcTransport } from '../../scripts/acp/stdio-transport.mjs';
import { createTrustedHostActiveRegistry, createTrustedHostRoutes } from './host-trusted-host-access.mjs';
import { createHostRetainedRuntime, createTrustedHostTransportForSelection } from './host-trusted-host-launch.mjs';
import { createTrustedHostScopeManager } from './host-trusted-host-scopes.mjs';
import { confirmTrustedHostScopeRetired } from './host-runtime.mjs';

const { coreIngress } = createRequire(import.meta.url)('./host-native-origin.js');
const BOOT = 'b007-7f3a';
const ROLE = { admittedBy: 'fixture', roleId: 'fixture-writer', evidence: 'synthetic host boundary' };
const NAMES = ['investigator', 'planner', 'critic', 'architect', 'workhorse', 'code-reviewer'];
const SOURCE = { agent: 'deepseek', model: 'deepseek-fixture', 'reasoning-effort': 'high' };
const PI = { agent: 'pi', model: 'pi-fixture', 'reasoning-effort': 'high' };

async function fixture(t, { automaticResumeClock, withoutReleaseRoute = false, dynamicReleaseRoute = false,
  trustedHost = false, extraTrustedRoute = false, unconfirmedTrustedShutdown = false, extraUnconfirmedShutdown = false, modelRouteRefresh = null, allowModelDiscovery = false, currentBranch = false, nativeOnlyCurrentBranch = false, writableRoles = [] } = {}) {
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const fixtureRoot = path.join(repository, 'tmp/worktrees');
  await mkdir(fixtureRoot, { recursive: true });
  const root = await mkdtemp(path.join(fixtureRoot, 'recovery-transfer-'));
  let host;
  t.after(async () => { try { if (host) await host.shutdown(); } finally { await rm(root, { recursive: true, force: true }); } });
  const source = path.join(root, 'source'), rootDir = path.join(root, 'state');
  await mkdir(path.join(source, '.codex-council'), { recursive: true });
  await mkdir(path.join(source, 'src'), { recursive: true });
  const roles = Object.fromEntries(NAMES.map(name => [name, { quorum: 0, width: 1, seats: [] }]));
  roles.workhorse = { quorum: 1, width: 1, seats: [SOURCE, PI] };
  for (const role of writableRoles) roles[role] = { quorum: 1, width: 1, seats: [SOURCE] };
  await writeFile(path.join(source, '.codex-council/config.jsonc'), JSON.stringify({ version: 2, roles }));
  for (const name of NAMES) await writeFile(path.join(source, '.codex-council', `${name}.md`), `# ${name}\n`);
  await writeFile(path.join(source, '.codex-council/principles.md'), '# Synthetic principles\n');
  await writeFile(path.join(source, '.gitignore'), 'tmp/\n');
  await writeFile(path.join(source, 'src/app.js'), 'export const step = 0;\n');
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', source, '-c', 'core.hooksPath=/dev/null', ...args],
    { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  let head = git('rev-parse', 'HEAD');
  const admitted = await isolatedGit(source, ['rev-parse', '--show-toplevel']);
  assert.equal(admitted.stdout.trim(), source);

  const active = new Set(), closed = new Set(), starts = [], sendHooks = { deepseek: null, pi: null };
  const progressCallbacks = new Map();
  const ledger = createChildTransferLedger({ rootDir });
  const scopes = trustedHost ? await createTrustedHostScopeManager({ rootDir }) : null;
  if (trustedHost && !scopes) { t.skip('a systemd user manager is unavailable'); return null; }
  const routes = trustedHost ? createTrustedHostRoutes() : null;
  const registry = trustedHost ? createTrustedHostActiveRegistry() : null;
  const transports = new Map();
  let trustedReleaseBlocked = false;
  const hostScopes = trustedHost ? { ...scopes, withAlreadyDrainedProof(childId, operation) {
    return trustedReleaseBlocked ? null : scopes.withAlreadyDrainedProof(childId, operation);
  } } : null;
  if (trustedHost) {
    const executable = await realpath(process.execPath);
    const executableSha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
    for (const seat of [SOURCE, PI]) {
      const baseRouteId = `fixture-${seat.agent}`;
      for (const suffix of extraTrustedRoute && seat === SOURCE ? ["", "-alternate"] : [""]) {
      const routeId = baseRouteId + suffix;
      const built = await createHostRetainedRuntime({ routeId, agentKind: seat.agent, modelId: seat.model,
        effortId: 'high', command: executable,
        args: ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()'],
        cwd: source, cwdMode: 'workspace', env: { PATH: '/usr/bin:/bin', HOME: root },
        executableSha256, dependencyClosureDigest: 'a'.repeat(64), authorizedUid: process.getuid(),
        expiresAt: Date.now() + 300_000 });
      assert.equal(built.ok, true, built.reason);
      routes.register(seat.agent, { routeId, runtimeDigest: built.runtime.runtimeDigest,
        runtimeDescriptor: built.runtime, accessModes: ['trusted-full-host'], launchReady: true });
      }
    }
  }
  const readContext = async childId => {
    const child = (await createChildTaskStore({ rootDir }).read({ childId })).child;
    const worktree = child.worktree;
    const lock = await ledger.readCheckoutOwnership({ parentTaskId: child.parentTaskId,
      creatorChildId: worktree.creatorChildId ?? childId, worktreePath: worktree.path });
    return { child, worktree, lock };
  };
  const releaseRoute = createWriterReleaseRouteCapability({
    routeId: 'synthetic-host-release-route',
    assertCurrent() {},
    sources: {
      provider: { async observe(childId) {
        const { lock } = await readContext(childId);
        return { ...lock.writerBinding.provider, terminated: closed.has(childId),
          durablyUnableToDispatch: false, reconnectable: active.has(childId), evidence: 'authenticated-host',
          observedBootId: lock.writerBinding.bootId,
          observedControllerGeneration: lock.writerBinding.controllerGeneration };
      } },
      scope: { async observe(childId) {
        const { lock } = await readContext(childId);
        const scope = lock.writerBinding.hostScope;
        return { ...scope, closed: closed.has(childId), drained: closed.has(childId), members: [],
          membershipComplete: true, namespaceInitPresent: !closed.has(childId), continuityProven: true,
          leaderExit: { observed: closed.has(childId), pid: scope.namespaceInitPid,
            startTicks: scope.namespaceInitStartTicks, bootId: scope.bootId },
          restartObserved: false, jobs: [] };
      } },
      journal: { async observe(childId) {
        const { child } = await readContext(childId);
        return { pendingWrites: 0, acceptedThrough: child.historyHead.seq,
          flushedThrough: child.historyHead.seq, classified: true, partial: false, partialPreserved: false };
      } },
      effects: { async observe(childId) {
        const { worktree } = await readContext(childId);
        return { inventoryDigest: await captureRetainedWorktreeStateDigest(worktree.path, worktree, inventoryCheckout),
          inventoryStable: true,
          actions: [{ id: `write-${childId}`, disposition: 'completed-recoverable', consequential: true }] };
      } },
      ownership: { async observe({ childId }) {
        const { lock } = await readContext(childId);
        return { currentOwnerEpoch: lock.ownerEpoch, newerContact: false, continuation: false,
          transfer: false, contradictions: [] };
      } },
      checkout: { async observe({ childId }) {
        const { child, worktree } = await readContext(childId);
        return { targetId: checkoutTargetId(worktree.path),
          retainedStateDigest: await captureRetainedWorktreeStateDigest(worktree.path, worktree, inventoryCheckout),
          sourceHistoryHead: child.historyHead.hash };
      } },
    },
    async targetTransferWitness({ childId, worktreePath }) {
      const { lock } = await readContext(childId);
      return lock.worktreePath === worktreePath &&
        (lock.state === 'released' && lock.reconciledByChildId === childId ||
          lock.state === 'reserved' && lock.priorReleaseChildId === childId);
    },
  });
  let writerScopeLive = null;
  const proc = { async bootId() { return BOOT; }, async list() {
    return writerScopeLive ? [{ pid: writerScopeLive.namespaceInitPid ?? writerScopeLive.leaderPid,
      pgrp: writerScopeLive.processGroupId, session: writerScopeLive.sessionId,
      startTicks: writerScopeLive.namespaceInitStartTicks ?? writerScopeLive.leaderStartTicks }] : [];
  },
    async cgroup() { return null; }, async cgroupProcs() { return new Set(); } };
  let afterResumeContact = null;
  const missingScopeEvidence = new Map();
  const createHost = withReleaseRoute => createAcpChildTaskHost({ rootDir, storeFactory: options => {
    const store = createChildTaskStore(options);
    return { ...store, async readContract(args) {
      const unavailable = missingScopeEvidence.get(args.childId);
      if (unavailable === args.kind) return null;
      if (unavailable === `unreadable:${args.kind}`) throw Error('fixture scope evidence unreadable');
      return store.readContract(args);
    }, async markResumeContact(args) {
      const result = await store.markResumeContact(args);
      if (afterResumeContact) { const hook = afterResumeContact; afterResumeContact = null; await hook(); }
      return result;
    } };
  },
    writerReleaseRoute: withReleaseRoute && !trustedHost ? releaseRoute : null,
    ...(modelRouteRefresh ? { refreshTrustedHostRouteForModel: modelRouteRefresh } : {}),
    ...(trustedHost ? { trustedHostRoutes: routes, trustedHostScopes: hostScopes,
      trustedHostOwnedGroupEmpty: childId => !registry.list().some(entry => entry.sessionId === childId),
      trustedHostOwnedGroupsEmpty: () => registry.list().length === 0,
      confirmTrustedHostScopeRetired: (childId, proof, settings) =>
        confirmTrustedHostScopeRetired(registry, childId, proof, settings) } : { writerReleaseProc: proc }),
    automaticResumeClock });
  host = createHost(!withoutReleaseRoute && !dynamicReleaseRoute);

  let releaseObservationBlocked = false, resumeHook = null;
  function writerScope(req) {
    const generation = { schema: 1, scopeId: 'scope-fixture', scopeDigest: '0'.repeat(64),
      childId: req.childId, creatorChildId: req.worktree.creatorChildId, parentTaskId: 'parent',
      ownerEpoch: req.worktree.ownerEpoch, targetMode: 'isolated-worktree', targetPath: req.worktree.path,
      targetRootIdentity: req.worktree.rootIdentity, targetGitIdentity: req.worktree.gitIdentity,
      targetObjectsIdentity: req.worktree.objectsIdentity, gateId: 'wg_fixture',
      grantGenerationId: req.writerScopeAuthority.generationId,
      controllerGeneration: req.writerScopeAuthority.generationId, helperSha256: '3'.repeat(64),
      helperPid: 4242, helperStartTicks: 900, helperNamespacePid: 3, namespaceDevice: '4',
      namespaceInode: '5', namespaceInitPid: 4243, namespaceInitStartTicks: 901,
      leaderPid: 4244, leaderStartTicks: 902, leaderSessionId: 4245, leaderProcessGroupId: 4246,
      bootId: BOOT, observedAt: '2026-11-05T00:00:00.000Z' };
    const digest = writerScopeGenerationDigest(generation);
    generation.scopeId = `scope_${digest.slice(0, 32)}`; generation.scopeDigest = digest;
    return { writerScopeGeneration: generation,
      observeWriterScope: async () => ({ scopeId: generation.scopeId, scopeDigest: digest,
        closed: closed.has(req.childId), members: [], membershipComplete: true,
        namespaceInitPresent: !closed.has(req.childId), scopeContinuityProven: !withoutReleaseRoute && !releaseObservationBlocked }),
      releaseWriterScopeObservation: async () => ({ ok: closed.has(req.childId), blockers: [] }) };
  }

  const tuples = new Map();
  async function openTrusted(req, seat, sessionId) {
    const started = await createTrustedHostTransportForSelection({ selection: req.trustedHost.selection,
      resolveCurrentSelection: req.trustedHost.resolveCurrentSelection, routes, sessionId: req.childId,
      workspaceClaim: { root: req.target, targetMode: currentBranch ? 'current-branch' : 'isolated-worktree' },
      StdioJsonRpcTransport, scopeManager: scopes, activeRegistry: registry, readyTimeoutMs: 5_000 });
    assert.equal(started.ok, true, started.reason);
    transports.set(req.childId, started.transport);
    return { sessionId, connectionId: `connection-${randomUUID()}`, jobId: `job-${randomUUID()}`,
      provider: seat.agent, model: seat.model, accessMode: 'trusted-full-host' };
  }
  function registerAdapters() { for (const seat of [SOURCE, PI]) {
    const models = [{ id: seat.model, label: seat.model, effortOptions: [{ id: 'high', label: 'High' }] }];
    const tuple = { kind: seat.agent, modelId: seat.model, effortId: 'high',
      catalogRevision: createHash('sha256').update(JSON.stringify(models)).digest('hex'),
      runtimeRevision: seat.agent === 'deepseek' ? 'a'.repeat(64) : 'c'.repeat(64), targetMode: currentBranch ? 'current-branch' : 'isolated-worktree' };
    tuples.set(seat.agent, tuple);
    host.registerAgentAdapter({ kind: seat.agent, label: seat.agent, readOnlyRole: ROLE, worktreeRole: ROLE,
      ...(currentBranch ? { nativeCurrentBranchRole: ROLE,
        ...(nativeOnlyCurrentBranch ? {} : { directBranchRole: ROLE }) } : {}),
      ...(trustedHost ? { trustedHost: true, trustedHostTargetModes: currentBranch
        ? ['isolated-worktree', 'current-branch', ...(unconfirmedTrustedShutdown ? ['read-only'] : [])] : ['isolated-worktree', ...(unconfirmedTrustedShutdown ? ['read-only'] : [])] } : {}),
      readinessCheck: async () => ({ eligible: true, status: 'ready', runtimeIdentityVerified: true,
        confinementVerified: true, expectedVersion: '1', installedVersion: '1', expectedCliVersion: '1',
        installedCliVersion: '1', runtimeRevision: tuple.runtimeRevision, modelOptions: models,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() } }),
      discoverModelOptions: async () => ({ refreshed: allowModelDiscovery }), resolveTarget: async () => ({ target: source }),
      createSession: async req => {
        if (typeof req.onProgress === 'function') progressCallbacks.set(req.childId, req.onProgress);
        starts.push({ kind: seat.agent, childId: req.childId, target: req.target });
        active.add(req.childId);
        if (req.worktree?.reusedFromChildId) {
          const lock = await ledger.readCheckoutOwnership({ parentTaskId: 'parent',
            creatorChildId: req.worktree.creatorChildId, worktreePath: req.worktree.path });
          assert.equal(lock.handoffContactPossible, true, 'the durable marker precedes adapter startup');
          assertReusedMountBeforeSpawn({ command: '/usr/bin/bwrap', args: ['--bind', req.target, '/workspace', '--'] });
        }
        if (trustedHost) return openTrusted(req, seat, `session-${req.childId}`);
        return { sessionId: `session-${req.childId}`, jobId: `job-${req.childId}`,
          connectionId: `connection-${req.childId}`, provider: 'fixture', model: seat.model,
          ...(req.worktree ? writerScope(req) : {}) };
      },
      resumeSession: async req => {
        starts.push({ kind: seat.agent, childId: req.childId, target: req.target, resumed: true });
        assertReusedMountBeforeSpawn({ command: '/usr/bin/bwrap', args: ['--bind', req.target, '/workspace', '--'] });
        if (resumeHook) await resumeHook(req);
        active.add(req.childId); closed.delete(req.childId);
        if (trustedHost) return { ...await openTrusted(req, seat, req.sessionId), resumed: true,
          resumedFromSessionId: req.sessionId };
        return { sessionId: req.sessionId, resumed: true, resumedFromSessionId: req.sessionId,
          jobId: `resume-job-${randomUUID()}`, connectionId: `resume-connection-${randomUUID()}`,
          provider: 'fixture', model: seat.model, ...(req.worktree ? writerScope(req) : {}) };
      },
      sendMessage: async req => {
        const custom = sendHooks[seat.agent] ? await sendHooks[seat.agent](req) : null;
        const result = custom ?? { turnComplete: true, sessionClosed: true, cleanupComplete: true,
          nextJobId: `next-${randomUUID()}`, messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'done' }] };
        if (result.sessionClosed) {
          if (trustedHost) { const transport = transports.get(req.childId); transport.close(); await transport.reap(); }
          active.delete(req.childId); closed.add(req.childId);
        }
        return result;
      },
      cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
      shutdown: async () => {
        if (trustedHost) for (const transport of transports.values()) { transport.close(); await transport.reap(); }
        const childIds = starts.filter(item => item.kind === seat.agent).map(item => item.childId);
        if (trustedHost && unconfirmedTrustedShutdown && childIds.length) return {
          confirmedEmpty: false, ownedProcessesConfirmedEmpty: true,
          unconfirmedChildIds: extraUnconfirmedShutdown ? [...childIds, childIds[0] + "-other"] : childIds,
        };
        return { confirmedEmpty: true };
      } });
  }
    if (currentBranch) {
      for (const seat of [SOURCE, PI]) {
        host.registerCheckoutWriterProver(seat.agent, async ({ checkout }) => ({
          verified: true, writerId: seat.agent, checkoutPath: source, headCommit: checkout.head,
        }));
      }
    }
  }
  registerAdapters();

  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
  const selection = { conversationId: 'parent', projectRoot: source, agentKinds: ['deepseek', 'pi'],
    agentConfigs: [tuples.get('deepseek'), tuples.get('pi')],
    ...(trustedHost ? { trustedHosts: [SOURCE, PI].map(seat => ({ agentKind: seat.agent, modelId: seat.model,
      effortId: 'high', accessMode: 'trusted-full-host', routeId: `fixture-${seat.agent}` })) } : {}),
    councilPreferences: { version: 1, revision: turnPolicy.revision,
      rankWorkhorses: false,
      parallelAgents: Object.fromEntries(NAMES.map(name =>
        [name, writableRoles.includes(name) || !currentBranch && name === 'workhorse' ? 1 : 0])),
      ...(currentBranch && writableRoles.length === 0
        ? { selectedMembers: Object.fromEntries(NAMES.map(name => [name, []])) } : {}) } };
  async function grant() {
    const prepared = await host.prepareGrant(selection); assert.equal(prepared.ok, true, prepared.error);
    const committed = await host.grantCommit({ ...selection, threadId: 'parent', turnId: 'turn',
      intentId: prepared.json.intentId }); assert.equal(committed.ok, true, committed.error);
  }
  await grant();

  const connection = { hostId: 'local', connection: {}, disposed: false,
    isLocalAppServerConnection: () => true, captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: () => () => {}, readThread: async () => ({ cwd: source }) };
  let calls = 0, recoveryLeaseCurrent = true;
  async function nativeCall(tool, input, action) {
    const callId = `call-${++calls}`;
    const params = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
      sourceHostId: 'local', sourceCallId: callId, ...input };
    const request = { id: callId, method: 'item/tool/call', params: { namespace: 'codex_app', tool,
      threadId: 'parent', turnId: 'turn', callId, arguments: currentBranch && input.action === 'send'
        ? { action: input.action, child_id: input.childId, message: input.message }
        : tool === 'acp_send_child_task'
        ? (input.resumeChildId != null ? { resume_child_id: input.resumeChildId, message: input.message }
          : currentBranch
          ? { target_mode: 'current-branch', write_scope: input.writeScope, intent_id: input.intentId }
          : { target_mode: 'isolated-worktree', council_role: 'workhorse' })
        : { transfer_id: input.transferId, intent_id: input.intentId, write_scope: input.writeScope } } };
    const response = await coreIngress(connection, request, origin => action(params, { ...origin,
      checkout: { checkoutRoot: source, head }, assertCheckout: async () => assert.equal(git('rev-parse', 'HEAD'), head),
      retainFollowUpTurn: async () => ({ checkout: { checkoutRoot: source, head }, assertCurrent() {
        if (!recoveryLeaseCurrent) throw Error('originating turn retired');
      },
        assertCheckout: async () => assert.equal(git('rev-parse', 'HEAD'), head), release() {} }) }));
    return { ok: response.success, body: JSON.parse(response.contentItems[0].text) };
  }
  // A real prompt-free resume carries no write scope, so the writer default below
  // does not apply to it. A test that supplies one is probing the refusal.
  const send = overrides => nativeCall('acp_send_child_task', { agentKind: 'deepseek', modelId: SOURCE.model,
    effortId: 'high', message: 'Write', targetMode: 'isolated-worktree', councilRole: 'workhorse',
    phaseId: 'source', sourceRevision: head,
    writeScope: overrides.resumeChildId != null && overrides.message === '' ? null : { prefixes: ['src'] }, ...overrides },
  (params, origin) => host.nativeSend(params, origin));
  const resume = resumeChildId => nativeCall('acp_send_child_task', { resumeChildId, message: '' },
    (params, origin) => host.nativeSend(params, origin));
  const dispatch = (transferId, intentId) => nativeCall('acp_dispatch_child_transfer',
    { transferId, intentId, writeScope: { prefixes: ['src'] } },
    (params, origin) => host.nativeDispatchTransfer(params, origin));
  const readIntent = intentId => {
    const callId = `call-${++calls}`;
    const params = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
      sourceHostId: 'local', sourceCallId: callId, intentId };
    return host.codexRead(params);
  };
  const refreshModels = async kind => {
    const input = { kind };
    const callId = `call-${++calls}`;
    const params = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
      sourceHostId: 'local', sourceCallId: callId, ...input };
    return host.codexRefreshAgentModels(params);
  };
  const enableAutopilot = () => {
    const conversationId = selection.conversationId;
    const mode = host.readAutopilotMode({ conversationId }).json;
    const tuple = tuples.get(SOURCE.agent);
    return host.setAutopilotMode({ conversationId, enabled: true, allowAll: false,
      choices: [{ kind: tuple.kind, modelId: tuple.modelId, effortId: tuple.effortId }],
      expectedRevision: mode.revision });
  };
  const autopilot = childId => nativeCall('acp_autopilot', { action: 'send', childId,
    message: 'Continue the existing scoped work.' },
  (params, origin) => host.nativeAutopilot(params, origin));
  return { refreshModels, readIntent, missingScopeEvidence, get host() { return host; }, rootDir, source, selection, enableAutopilot, autopilot, agentConfig: tuples.get('deepseek'), get head() { return head; }, send, resume, dispatch, sendHooks, starts, closed,
    emitProgress: (childId, progress) => progressCallbacks.get(childId)?.(progress),
    holdTrustedRoute(routeId) {
      const route = routes.get(routeId);
      routes.register(route.kind, { routeId, accessModes: route.accessModes,
        runtimeDigest: route.runtimeDigest, runtimeDescriptor: routes.runtime(routeId),
        launchReady: false, replace: true });
    },
    async advanceSourceFile(name, contents) {
      await writeFile(path.join(source, name), contents);
      git('add', '--', name);
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'new snapshot');
      head = git('rev-parse', 'HEAD');
      await grant();
    },
    async restartWithoutReleaseRoute({ restoreGrant = true } = {}) {
      const stopped = await host.shutdown();
      host = createHost(false);
      registerAdapters();
      if (restoreGrant) await grant();
      return stopped;
    },
    async selectTrustedAgents(kinds) {
      selection.trustedHosts = [SOURCE, PI].filter(seat => kinds.includes(seat.agent)).map(seat => ({
        agentKind: seat.agent, modelId: seat.model, effortId: 'high', accessMode: 'trusted-full-host',
        routeId: `fixture-${seat.agent}` }));
      await grant();
    },
    setAfterResumeContact(hook) { afterResumeContact = hook; },
    // Autopilot itself exposes no resume action; this probe passes the
    // resume field through the host params to prove the host refuses it.
    autopilotResumeAttempt(childId) {
      return nativeCall('acp_autopilot', { action: 'send', childId, message: 'Continue', resumeChildId: childId },
        (params, origin) => host.nativeAutopilot(params, origin));
    },
    setWriterScopeLive(live) { writerScopeLive = live; },
    blockReleaseObservation() { releaseObservationBlocked = true; },
    unblockReleaseObservation() { releaseObservationBlocked = false; },
    setResumeHook(hook) { resumeHook = hook; },
    blockTrustedRelease() { trustedReleaseBlocked = true; },
    unblockTrustedRelease() { trustedReleaseBlocked = false; },
    retireRecoveryLease() { recoveryLeaseCurrent = false; } };
}

test('owner resume retains a native current-branch scope across restart and continuation', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true, currentBranch: true });
  if (!fx) return;
  const scope = { prefixes: ['scoped'], ignoredPrefixes: ['scoped/generated'] };
  const initial = await fx.send({ targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined, writeScope: scope });
  assert.equal(initial.ok, true, initial.body?.error);
  const childId = initial.body.childId;
  await fx.restartWithoutReleaseRoute();
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const original = await store.readContract({ childId, kind: 'dispatch-operation' });
  const originalIntent = await ledger.readSendIntent(fx.selection.conversationId, original.intentId);
  assert.equal(originalIntent.childId, childId);
  assert.deepEqual(originalIntent.targetReceipt.writeScope, scope);

  const request = { conversationId: fx.selection.conversationId, agentKind: SOURCE.agent,
    agentConfig: fx.agentConfig, targetMode: 'current-branch', sourceCheckout: fx.source,
    acknowledgedDirectBranch: true, resumeChildId: childId, message: '' };
  const operationEvidence = { childId, kind: 'dispatch-operation', schema: original.schema,
    intentId: original.intentId, operationId: original.operationId, parentTaskId: fx.selection.conversationId,
    state: original.state, delivery: original.delivery, requestDigest: original.requestDigest,
    promptMessageId: original.promptMessageId, inputsDigest: original.inputsDigest ?? null, restoredAfterFixture: true };
  await store.appendEvidence({ ...operationEvidence, requestDigest: '0'.repeat(64) });
  const deniedApproval = await fx.host.commitOwnerDirectSend(request);
  assert.equal(deniedApproval.ok, true, deniedApproval.error);
  const denied = await fx.host.send({ ...request, ownerDirectToken: deniedApproval.json.ownerDirectToken });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'resume_scope_unavailable');
  await store.appendEvidence(operationEvidence);
  const approved = await fx.host.commitOwnerDirectSend(request);
  assert.equal(approved.ok, true, approved.error);
  const resumed = await fx.host.send({ ...request, ownerDirectToken: approved.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.resumed, true);

  assert.equal(fx.enableAutopilot().ok, true);
  const continued = await fx.autopilot(childId);
  assert.equal(continued.ok, true, continued.body?.error);
  const operation = await store.readContract({ childId, kind: 'dispatch-operation' });
  const intent = await ledger.readSendIntent(fx.selection.conversationId, operation.intentId);
  assert.deepEqual(intent.targetReceipt.writeScope, scope);
});

test('owner resume keeps an unscoped current-branch session available', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true, currentBranch: true });
  if (!fx) return;
  const request = { conversationId: fx.selection.conversationId, agentKind: SOURCE.agent,
    agentConfig: fx.agentConfig, targetMode: 'current-branch', sourceCheckout: fx.source,
    acknowledgedDirectBranch: true, message: 'Start an owner session.' };
  const initialApproval = await fx.host.commitOwnerDirectSend(request);
  assert.equal(initialApproval.ok, true, initialApproval.error);
  const initial = await fx.host.send({ ...request, ownerDirectToken: initialApproval.json.ownerDirectToken });
  assert.equal(initial.ok, true, initial.error);
  await fx.restartWithoutReleaseRoute();
  const resume = { ...request, resumeChildId: initial.json.childId, message: '' };
  const approval = await fx.host.commitOwnerDirectSend(resume);
  assert.equal(approval.ok, true, approval.error);
  const resumed = await fx.host.send({ ...resume, ownerDirectToken: approval.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.resumed, true);
});

function afterCompletedPromptWrite(reply) {
  return async request => {
    // These fake continuations fail after the prompt reaches the transport.
    await request.onLocalWrite({ method: "session/prompt", completed: true,
      requestId: 2, observedAt: new Date().toISOString() });
    return reply(request);
  };
}

async function waitForResumeContact(contact, pending) {
  const settled = () => false;
  const reached = await Promise.race([contact.then(() => true), pending.then(settled, settled)]);
  if (!reached) assert.fail("Resume settled before reaching the cancellation barrier");
}

function transferParams(child, key) {
  const assignment = child.continuity.history.at(-1);
  return { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn', sourceHostId: 'local',
    sourceCallId: key, sourceChildId: child.childId, expectedHistoryHead: child.historyHead,
    idempotencyKey: key, councilRole: assignment.role, phaseId: assignment.phaseId,
    sourceRevision: assignment.sourceRevision, objective: 'Continue only the remaining work',
    acceptance: 'Preserve retained edits and target', writeScope: { prefixes: ['src'] } };
}

test('an owner-panel failed writer keeps its scheduled recovery and retained checkout', { timeout: 60_000 }, async t => {
  const pending = [];
  const clock = { now: () => Date.now(), random: () => 0,
    schedule(fn, delay) { const item = { fn, delay }; pending.push(item); return item; },
    cancel(item) { const index = pending.indexOf(item); if (index >= 0) pending.splice(index, 1); } };
  const fx = await fixture(t, { automaticResumeClock: clock });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/owner-retained.txt'), 'retain this work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true,
      messages: [{ actor: 'agent', messageId: 'owner-partial', text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' } };
  };
  const request = { conversationId: 'parent', agentKind: 'deepseek', agentConfig: fx.agentConfig,
    targetMode: 'isolated-worktree', sourceCheckout: fx.source, message: 'Write then stop' };
  const grant = await fx.host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const result = await fx.host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.automaticResume.status, 'waiting');
  assert.equal(pending.length, 1);
  const child = (await fx.host.read({ conversationId: 'parent', childId: result.childId })).json.child;
  assert.equal(child.status, 'failed');
  assert.equal(await readFile(path.join(child.worktree.path, 'src/owner-retained.txt'), 'utf8'), 'retain this work\n');
});

test('a failed writer resumes on the same record and retained checkout without a prompt', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'keep this work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop' });
  assert.equal(failed.ok, false);
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId, complete: true })).json.child;
  assert.equal(before.status, 'failed');
  const checkout = before.worktree.path;
  const reopened = await fx.send({ resumeChildId: before.childId, message: '' });
  assert.equal(reopened.ok, true, reopened.body.error);
  assert.equal(reopened.body.childId, before.childId);
  assert.equal(reopened.body.resumed, true);
  const after = (await fx.host.read({ conversationId: 'parent', childId: before.childId, complete: true })).json.child;
  assert.equal(after.status, 'running');
  assert.equal(after.worktree.path, checkout);
  assert.equal(after.worktree.ownerEpoch, before.worktree.ownerEpoch + 1);
  assert.equal(after.worktree.reusedByChildId, undefined);
  assert.equal(after.binding.sessionId, before.binding.sessionId);
  assert.notEqual(after.binding.connectionId, before.binding.connectionId);
  assert.deepEqual(after.messages, before.messages);
  assert.equal(await readFile(path.join(checkout, 'src/retained.txt'), 'utf8'), 'keep this work\n');
  assert.equal(fx.starts.filter(start => start.resumed).length, 1);
  fx.sendHooks.deepseek = null;
  const followup = await fx.send({ childId: before.childId, message: 'Continue from the retained work',
    intentId: 'resume-existing-writer-followup' });
  assert.equal(followup.ok, true, followup.body.error);
  assert.equal(followup.body.childId, before.childId);
  assert.equal(fx.starts.length, 2, 'the follow-up does not start another agent');
});

for (const retiredWork of [false, true]) test(`a one-click resume after an explicit rescope ${
    retiredWork ? 'refuses leftover work in the retired scope' : 'recovers the replaced scope'}`, { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    if (retiredWork) await writeFile(path.join(target, 'src/retained.txt'), 'keep this work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop', writeScope: { prefixes: ['src'] } });
  assert.equal(failed.ok, false);
  const childId = failed.body.childId;
  const reopened = await fx.send({ resumeChildId: childId, message: '', writeScope: null, intentId: null });
  assert.equal(reopened.ok, true, reopened.body.error);
  assert.equal(reopened.body.resumed, true);
  // A later turn explicitly replaces the scope with a disjoint one. The host
  // records that scope as the scope the session currently holds.
  fx.sendHooks.deepseek = async request => {
    await writeFile(path.join(request.target, 'README.md'), 'replacement work\n');
    return { turnComplete: true, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'replaced' }] };
  };
  const startsBeforeWiden = fx.starts.length;
  const unannounced = await fx.send({ childId, message: 'Widen without saying so',
    writeScope: { prefixes: ['.'] }, intentId: 'resume-rescope-unannounced' });
  assert.equal(unannounced.ok, false);
  assert.equal(unannounced.body.code, 'scope_changed', 'a follow-up cannot widen implicitly');
  assert.equal(fx.starts.length, startsBeforeWiden);
  const followup = await fx.send({ childId, message: 'Continue on a disjoint scope',
    writeScope: { prefixes: ['README.md'] }, replaceWriteScope: { prefixes: ['src'] }, intentId: 'resume-rescope-follow' });
  assert.equal(followup.ok, true, followup.body.error);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const child = (await store.read({ childId })).child;
  const contract = await store.readContract({ childId, kind: 'target-binding' });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: child.parentTaskId,
    creatorChildId: child.worktree.creatorChildId ?? childId, worktreePath: child.worktree.path });
  assert.equal(lock.scopeDigest, contract.scopeDigest, 'the explicit replacement moves the checkout lock too');
  // The one-click resume recovers the replaced scope, not the retired one.
  const startsBeforeResume = fx.starts.length;
  const resumed = await fx.send({ resumeChildId: childId, message: '', writeScope: null, intentId: null });
  if (retiredWork) {
    // Uncommitted work under the retired scope is outside current authority.
    assert.equal(resumed.ok, false);
    assert.match(resumed.body.error, /outside-scope/);
    assert.equal(fx.starts.length, startsBeforeResume);
    return;
  }
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.resumed, true);
  assert.equal((await store.readContract({ childId, kind: 'target-binding' })).scopeDigest, contract.scopeDigest,
    'the resume neither widens nor narrows the recorded scope');
  const after = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  assert.equal(after.status, 'running');
});

test('a pre-contact refused follow-up leaves the previous effective scope in place', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  const created = await fx.send({ message: 'Write the scoped work', writeScope: { prefixes: ['src'] } });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const before = await store.readContract({ childId, kind: 'target-binding' });
  assert.ok(before?.scopeDigest);
  const original = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  fx.holdTrustedRoute(original.trustedHostRouteId);
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ childId, message: 'Continue with the whole-target scope',
    writeScope: { prefixes: ['.'] }, intentId: 'refused-follow-up' });
  assert.equal(refused.ok, false);
  assert.equal(fx.starts.length, startsBefore, 'a pre-contact refusal starts no adapter');
  const after = await store.readContract({ childId, kind: 'target-binding' });
  assert.equal(after.scopeDigest, before.scopeDigest,
    'a refused follow-up must not replace the effective scope');
});

test('a pre-existing refused binding without provider contact is refused for resume', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: [],
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Write then stop', writeScope: { prefixes: ['src'] } });
  assert.equal(failed.ok, false);
  const childId = failed.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const before = await store.readContract({ childId, kind: 'target-binding' });
  assert.ok(before?.baselineArtifact);
  // Simulate a pre-existing journal state from the old publication order: a
  // wider binding was recorded before admissions ran and never contacted.
  // The artifact alone must not establish effectiveness.
  const wideScope = { prefixes: ['other'], ignoredPrefixes: [] };
  const wideArtifact = await store.putArtifact({ childId,
    content: JSON.stringify({ writeScope: wideScope }) });
  const wideDigest = createHash('sha256').update(JSON.stringify(wideScope)).digest('hex');
  await store.appendEvidence({ childId, kind: 'target-binding', schema: 1,
    creatorPath: before.creatorPath, branch: before.branch, baseHead: before.baseHead,
    ownerEpoch: before.ownerEpoch, creatorChildId: before.creatorChildId,
    scopeDigest: wideDigest, baselineArtifact: wideArtifact });
  fx.sendHooks.deepseek = null;
  await fx.restartWithoutReleaseRoute();
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.code, 'resume_scope_unavailable');
  assert.match(String(refused.body.error ?? refused.body.code), /effective/);
  assert.equal(fx.starts.length, startsBefore, 'an unproven scope starts no adapter');
});

test('a crash after publication but before invocation leaves the scope unproven', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: [],
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Write then stop', writeScope: { prefixes: ['src'] } });
  assert.equal(failed.ok, false);
  const childId = failed.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const before = await store.readContract({ childId, kind: 'target-binding' });
  assert.ok(before?.baselineArtifact);
  // Same durable shape as a crash between the deferred publication and the
  // provider call: journal holds the wider scope, no operation contacted it.
  const wideScope = { prefixes: ['other'], ignoredPrefixes: [] };
  const wideArtifact = await store.putArtifact({ childId,
    content: JSON.stringify({ writeScope: wideScope }) });
  const wideDigest = createHash('sha256').update(JSON.stringify(wideScope)).digest('hex');
  await store.appendEvidence({ childId, kind: 'target-binding', schema: 1,
    creatorPath: before.creatorPath, branch: before.branch, baseHead: before.baseHead,
    ownerEpoch: before.ownerEpoch, creatorChildId: before.creatorChildId,
    scopeDigest: wideDigest, baselineArtifact: wideArtifact });
  fx.sendHooks.deepseek = null;
  await fx.restartWithoutReleaseRoute();
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.code, 'resume_scope_unavailable');
  assert.match(String(refused.body.error ?? refused.body.code), /effective/);
  assert.equal(fx.starts.length, startsBefore, 'a crashed publication starts no adapter');
});

test('a refused revert to the creation scope does not widen resume', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  const wide = { prefixes: ['.'], ignoredPrefixes: [] };
  const narrow = { prefixes: ['src'], ignoredPrefixes: [] };
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(),
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Write wide', writeScope: { prefixes: ['.'] } });
  assert.equal(failed.ok, false);
  const childId = failed.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const operationBeforeResume = await store.readContract({ childId, kind: 'dispatch-operation' });
  assert.ok(operationBeforeResume?.childId === childId, "the dispatch proof is bound to its journal's child");
  const reopened = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.equal(reopened.ok, true, reopened.body.error);
  // Contacted narrowing: the effective scope is now src, lock still holds wide.
  assert.equal((await store.readContract({ childId, kind: 'dispatch-operation' })).intentId,
    operationBeforeResume.intentId, 'a prompt-free intent must preserve the last dispatched scope witness');
  fx.sendHooks.deepseek = afterCompletedPromptWrite(fx.sendHooks.deepseek);
  const narrowed = await fx.send({ childId, message: 'Narrow', writeScope: { prefixes: ['src'] },
    intentId: 'widen-narrow' });
  assert.equal(narrowed.ok, false);
  const narrowContract = await store.readContract({ childId, kind: 'target-binding' });
  const narrowDigest = createHash('sha256').update(JSON.stringify(narrow)).digest('hex');
  assert.ok(narrowContract?.scopeDigest === narrowDigest, "the delivered narrowing must be the effective scope");
  assert.ok(narrowContract?.baselineArtifact);
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const original = (await fx.host.read({ conversationId: 'parent', childId })).json.child;
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: 'parent',
    creatorChildId: original.worktree.creatorChildId, worktreePath: original.worktree.path });
  const wideDigest = createHash('sha256').update(JSON.stringify(wide)).digest('hex');
  assert.equal(lock.scopeDigest, narrowDigest, 'the answered narrowing rebinds the checkout lock');
  // Pre-fix journal shape: a refused widen back to the lock was published
  // before admissions. It must not be installed as effective scope.
  const wideArtifact = await store.putArtifact({ childId,
    content: JSON.stringify({ writeScope: wide }) });
  await store.appendEvidence({ childId, kind: 'target-binding', schema: 1,
    creatorPath: narrowContract.creatorPath, branch: narrowContract.branch,
    baseHead: narrowContract.baseHead, ownerEpoch: narrowContract.ownerEpoch,
    creatorChildId: narrowContract.creatorChildId,
    scopeDigest: wideDigest, baselineArtifact: wideArtifact });
  // The latest operation names the refused wide scope too. Matching the
  // former creation lock must never turn this durable refusal into authority.
  const parentTaskId = lock.parentTaskId;
  const fieldDigests = declaredFieldDigests({ writeScope: normalizeWriteScope(wide) });
  const refusedWide = await ledger.reserveSendIntent({
    parentTaskId, childId, intentId: 'resume-refused-creation-scope',
    fieldDigests, requestDigest: requestDigest(fieldDigests),
  });
  await ledger.updateSendIntent(parentTaskId, refusedWide.intentId, {
    held: true, receipt: { ok: false, childId, intentId: refusedWide.intentId, delivery: 'not-dispatched' },
  });
  await store.appendEvidence({ childId, kind: 'dispatch-operation', schema: 1, parentTaskId,
    intentId: refusedWide.intentId, operationId: refusedWide.operationId,
    promptMessageId: refusedWide.promptMessageId, requestDigest: refusedWide.requestDigest,
    state: 'held', delivery: 'not-dispatched' });
  fx.sendHooks.deepseek = null;
  await fx.restartWithoutReleaseRoute();
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.code, 'resume_scope_unavailable');
  assert.match(String(refused.body.error ?? refused.body.code), /effective/);
  assert.equal(fx.starts.length, startsBefore, 'a lock-equal refused widen starts no adapter');

  // Exercise the real contract publication fault boundary. The hold is
  // durable in the ledger, but the journal still names an earlier delivery.
  const stale = await ledger.reserveSendIntent({
    parentTaskId, childId, intentId: 'resume-scope-publication-fault',
    fieldDigests, requestDigest: requestDigest(fieldDigests),
  });
  await ledger.updateSendIntent(parentTaskId, stale.intentId, {
    contactPossible: true, invoked: true, delivery: 'local-write-complete',
    childId, promptMessageId: stale.promptMessageId,
  });
  const staleOperation = { childId, kind: 'dispatch-operation', schema: 1, parentTaskId,
    intentId: stale.intentId, operationId: stale.operationId,
    promptMessageId: stale.promptMessageId, requestDigest: stale.requestDigest,
    state: 'prompt-invoked', delivery: 'local-write-complete' };
  await store.appendEvidence(staleOperation);
  await ledger.updateSendIntent(parentTaskId, stale.intentId, {
    held: true, receipt: { ok: false, childId, intentId: stale.intentId, delivery: 'not-dispatched' },
  });
  const interrupted = createChildTaskStore({ rootDir: fx.rootDir, fault(phase) {
    if (phase === 'contract-index-prepared') throw Error('fixture interrupted before operation publication');
  } });
  await assert.rejects(interrupted.appendEvidence({ ...staleOperation, state: 'held' }), /fixture interrupted/);
  assert.equal((await ledger.readSendIntent(parentTaskId, stale.intentId)).state, 'held');
  assert.equal((await store.readContract({ childId, kind: 'dispatch-operation' })).state, 'prompt-invoked');
  const crashRefused = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.equal(crashRefused.ok, false);
  assert.equal(crashRefused.body.code, 'resume_scope_unavailable');
  assert.equal(fx.starts.length, startsBefore);
});

test('a held contact-possible intent without post-invocation delivery is refused', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: [],
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Write then stop', writeScope: { prefixes: ['src'] } });
  assert.equal(failed.ok, false);
  const childId = failed.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const before = await store.readContract({ childId, kind: 'target-binding' });
  const operation = await store.readContract({ childId, kind: 'dispatch-operation' });
  assert.ok(before?.baselineArtifact && operation?.intentId);
  // Simulate a held operation whose attempt boundary was crossed (contact-
  // possible) for a wider scope that never reached post-invocation evidence.
  // contactPossible alone must not establish effectiveness.
  const wideScope = { prefixes: ['other'], ignoredPrefixes: [] };
  const wideArtifact = await store.putArtifact({ childId,
    content: JSON.stringify({ writeScope: wideScope }) });
  const wideDigest = createHash('sha256').update(JSON.stringify(wideScope)).digest('hex');
  await store.appendEvidence({ childId, kind: 'target-binding', schema: 1,
    creatorPath: before.creatorPath, branch: before.branch, baseHead: before.baseHead,
    ownerEpoch: before.ownerEpoch, creatorChildId: before.creatorChildId,
    scopeDigest: wideDigest, baselineArtifact: wideArtifact });
  await store.appendEvidence({ ...operation, state: 'held', delivery: 'not-dispatched' });
  fx.sendHooks.deepseek = null;
  await fx.restartWithoutReleaseRoute();
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.code, 'resume_scope_unavailable');
  assert.equal(fx.starts.length, startsBefore, 'a held contact starts no adapter');
});

test('a one-click writer resume recovers the saved write scope without a tuple', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'keep this work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop' });
  assert.equal(failed.ok, false);
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId, complete: true })).json.child;
  assert.equal(before.targetMode, 'isolated-worktree');
  fx.sendHooks.deepseek = null;
  // One click: only the saved child id and an empty message. The agent, model,
  // effort, target, access, role, write scope and intent all come from the
  // saved session and the current grant.
  const reopened = await fx.send({ resumeChildId: before.childId, message: '',
    agentKind: undefined, modelId: undefined, effortId: undefined, targetMode: undefined,
    writeScope: null, councilRole: undefined, phaseId: undefined, sourceRevision: undefined, intentId: null });
  assert.equal(reopened.ok, true, reopened.body.error);
  assert.equal(reopened.body.childId, before.childId);
  assert.equal(reopened.body.resumed, true);
  const after = (await fx.host.read({ conversationId: 'parent', childId: before.childId, complete: true })).json.child;
  assert.equal(after.status, 'running');
  assert.equal(after.binding.sessionId, before.binding.sessionId);
  assert.equal(after.worktree.path, before.worktree.path);
  assert.deepEqual(after.messages, before.messages, 'resume preserves the saved history');
  assert.equal(await readFile(path.join(after.worktree.path, 'src/retained.txt'), 'utf8'), 'keep this work\n');
});

test('a one-click writer resume refuses a write scope that differs from the saved one', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  const created = await fx.send({ message: 'Write the scoped work' });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId;
  const before = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  const startsBefore = fx.starts.length;
  // A prompt-free resume takes its authority from the saved session alone. Any
  // supplied scope or intent is refused, so a resume can never rescope it.
  for (const [name, overrides] of [
    ['wider', { writeScope: { prefixes: ['src', 'README.md'] }, intentId: null }],
    ['identical', { writeScope: { prefixes: ['src'] }, intentId: null }],
    ['narrower', { writeScope: { prefixes: ['src/app.js'] }, intentId: null }],
    ['intent only', { writeScope: null, intentId: 'resume-with-intent' }],
  ]) {
    const refused = await fx.send({ resumeChildId: childId, message: '', targetMode: 'isolated-worktree', ...overrides });
    assert.equal(refused.ok, false, name);
    assert.equal(refused.body.code, 'resume_workspace_reconstruction_authority', name);
    assert.equal(fx.starts.length, startsBefore, 'a refused resume starts no adapter');
  }
  const after = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  assert.equal(after.status, before.status);
  assert.equal(after.binding.sessionId, before.binding.sessionId);
});

test('prompt-free resume refuses when either owner lacks its own durable scope binding', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(),
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const first = await fx.send({ message: 'Initial work', intentId: 'x-owner-start',
    writeScope: { prefixes: ['src'] } });
  assert.equal(first.ok, false);
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.equal(original.targetMode, 'isolated-worktree');
  fx.sendHooks.pi = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 2;\n');
    return null;
  };
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'x-owner-successor', message: 'Continue the work', writeScope: { prefixes: ['src'] } });
  assert.equal(successor.ok, true, [successor.body.error, successor.body.code].filter(Boolean).join(' · '));

  const before = fx.starts.length;
  for (const kind of ['target-binding', 'dispatch-operation', 'unreadable:dispatch-operation']) {
    for (const childId of [original.childId, successor.body.childId]) {
      fx.missingScopeEvidence.set(childId, kind);
      const denied = await fx.send({ resumeChildId: original.childId, message: '', writeScope: null });
      assert.equal(denied.ok, false);
      assert.equal(denied.body.code, 'resume_scope_unavailable');
      assert.equal(fx.starts.length, before);
      fx.missingScopeEvidence.delete(childId);
    }
  }
});

test('an explicit cross-owner scope cannot bypass a historical/current conflict', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(),
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const first = await fx.send({ message: 'Initial work', intentId: 'x-owner-start',
    writeScope: { prefixes: ['src'] } });
  assert.equal(first.ok, false);
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.equal(original.targetMode, 'isolated-worktree');
  fx.sendHooks.pi = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 2;\n');
    return null;
  };
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'x-owner-successor', message: 'Continue the work', writeScope: { prefixes: ['src'] } });
  assert.equal(successor.ok, true, [successor.body.error, successor.body.code].filter(Boolean).join(' · '));
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const contract = await store.readContract({ childId: successor.body.childId, kind: 'target-binding' });
  assert.ok(contract?.baselineArtifact);
  // Simulate a later effective re-scope on the successor: its current binding
  // is now for a different checkout scope than the saved session's history.
  const wideScope = { prefixes: ['other'], ignoredPrefixes: [] };
  const wideArtifact = await store.putArtifact({ childId: successor.body.childId,
    content: JSON.stringify({ writeScope: wideScope }) });
  const wideDigest = createHash('sha256').update(JSON.stringify(wideScope)).digest('hex');
  await store.appendEvidence({ childId: successor.body.childId, kind: 'target-binding', schema: 1,
    creatorPath: contract.creatorPath, branch: contract.branch, baseHead: contract.baseHead,
    ownerEpoch: contract.ownerEpoch, creatorChildId: contract.creatorChildId,
    scopeDigest: wideDigest, baselineArtifact: wideArtifact });
  fx.sendHooks.deepseek = null;
  const startsBefore = fx.starts.length;
  // A native caller cannot supply the successor's scope for the saved session.
  const supplied = await fx.send({ resumeChildId: original.childId, message: '',
    targetMode: 'isolated-worktree', writeScope: wideScope });
  assert.equal(supplied.ok, false);
  assert.equal(supplied.body.code, 'resume_workspace_reconstruction_authority');
  assert.equal(fx.starts.length, startsBefore, 'a supplied scope starts no adapter');
  // Without one, the historical src/ scope still conflicts with the current
  // owner's binding and must refuse before any adapter start.
  const refused = await fx.send({ resumeChildId: original.childId, message: '',
    targetMode: 'isolated-worktree' });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.code, 'resume_scope_unavailable');
  assert.equal(fx.starts.length, startsBefore, 'a conflicting explicit scope starts no adapter');
});

test('a one-click trusted-host resume reuses the saved access mode and session', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'keep this work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop' });
  assert.equal(failed.ok, false);
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId, complete: true })).json.child;
  assert.equal(before.accessMode, 'trusted-full-host');
  fx.sendHooks.deepseek = null;
  const reopened = await fx.send({ resumeChildId: before.childId, message: '',
    agentKind: undefined, modelId: undefined, effortId: undefined, targetMode: undefined,
    writeScope: null, councilRole: undefined, phaseId: undefined, sourceRevision: undefined, intentId: null });
  assert.equal(reopened.ok, true, reopened.body.error);
  assert.equal(reopened.body.resumed, true);
  const after = (await fx.host.read({ conversationId: 'parent', childId: before.childId, complete: true })).json.child;
  assert.equal(after.accessMode, 'trusted-full-host', 'a trusted-host session does not silently drop to the sandbox');
  assert.equal(after.binding.sessionId, before.binding.sessionId);
  assert.deepEqual(after.messages, before.messages);
});

const ROLE_DEFAULT_SCOPE = normalizeWriteScope({ prefixes: ['.'] });
const ROLE_DEFAULT_SCOPE_DIGEST = sha256(JSON.stringify(ROLE_DEFAULT_SCOPE));

// Scope proof for a resume or handoff needs an observed reply: a writer lost
// before answering stays unproven.
const partialReply = () => [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial work before loss' }];

async function failedRoleDefaultTrustedWriter(fx, message) {
  const prompts = [];
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    return { turnComplete: false, sessionClosed: true, cleanupComplete: false, sessionRetained: false,
      hostCleanup: { scope: 'owned-process-group', ownedProcessGroupEmpty: true,
        completeHostScope: false, descendantsOutsideScope: 'not-observed' },
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial work before remote failure' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' } };
  };
  const failed = await fx.send({ message, writeScope: null, intentId: null });
  assert.equal(failed.ok, false);
  assert.equal(failed.body?.status, 'failed', failed.body?.error ?? failed.body?.code ?? 'no-code');
  const childId = failed.body.childId;
  assert.ok(childId);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const operation = await store.readContract({ childId, kind: 'dispatch-operation' });
  const intent = await ledger.readSendIntent(fx.selection.conversationId, operation.intentId);
  const binding = await store.readContract({ childId, kind: 'target-binding' });
  const baseline = JSON.parse((await store.readArtifact({ childId, ...binding.baselineArtifact })).toString('utf8'));
  return { childId, prompts, store, ledger, operation, intent, binding, baseline };
}

function promptFreeTrustedResume(fx, childId) {
  return fx.send({ resumeChildId: childId, message: '', agentKind: undefined, modelId: undefined,
    effortId: undefined, targetMode: undefined, writeScope: null, councilRole: undefined,
    phaseId: undefined, sourceRevision: undefined, intentId: null });
}

test('an admitted role-default trusted writer recovers its held original scope after its first remote error and prompt-free reattach', { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  const initialMessage = 'Edit the two renderer files within the admitted scope';
  const { childId, prompts, store, ledger, operation, intent, binding, baseline } =
    await failedRoleDefaultTrustedWriter(fx, initialMessage);
  assert.equal(operation.state, 'held');
  assert.equal(operation.delivery, 'response-observed');
  assert.equal(operation.parentTaskId, fx.selection.conversationId);
  assert.equal(operation.childId, childId);
  assert.equal(intent.state, 'held');
  assert.equal(intent.delivery, 'response-observed');
  assert.equal(intent.contactPossible, true);
  assert.equal(intent.scopePublicationPending, false);
  assert.equal(intent.receipt?.ok, false);
  assert.equal(intent.receipt?.delivery, 'uncertain');
  assert.equal(intent.targetReceipt.mode, 'isolated-worktree');
  assert.deepEqual(normalizeWriteScope(intent.targetReceipt.writeScope), ROLE_DEFAULT_SCOPE);
  assert.deepEqual(normalizeWriteScope(intent.baseline.writeScope), ROLE_DEFAULT_SCOPE);
  assert.deepEqual(normalizeWriteScope(baseline.writeScope), ROLE_DEFAULT_SCOPE);
  assert.equal(intent.fieldDigests.writeScope, declaredFieldDigests({ writeScope: ROLE_DEFAULT_SCOPE }).writeScope);
  assert.equal(binding.scopeDigest, ROLE_DEFAULT_SCOPE_DIGEST);
  assert.equal(binding.scopeOperation.intentId, operation.intentId);
  assert.equal(binding.scopeOperation.operationId, operation.operationId);
  assert.equal(binding.scopeOperation.promptMessageId, operation.promptMessageId);
  assert.equal(binding.scopeOperation.requestDigest, operation.requestDigest);
  assert.equal(prompts.length, 1);
  let promptsDuringResume = 0;
  fx.sendHooks.deepseek = async () => {
    promptsDuringResume++;
    throw new Error('prompt-free reattach called the adapter prompt');
  };
  const resumed = await promptFreeTrustedResume(fx, childId);
  assert.equal(resumed.ok, true, resumed.body?.error ?? resumed.body?.code ?? 'no-code');
  assert.equal(resumed.body.resumed, true);
  assert.equal(resumed.body.childId, childId);
  assert.equal(promptsDuringResume, 0, 'prompt-free reattach sends no prompt');
  assert.equal(fx.starts.filter(start => start.resumed).length, 1);
  const followMessage = 'Continue with the first fresh scoped content action';
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true,
      nextJobId: `next-${randomUUID()}`,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'continued scoped work' }] };
  };
  const continued = await fx.send({ childId, message: followMessage, writeScope: null,
    intentId: 'recovered-scope-follow-up' });
  assert.equal(continued.ok, true, continued.body?.error ?? continued.body?.code ?? 'no-code');
  const rebound = await store.readContract({ childId, kind: 'target-binding' });
  assert.equal(rebound.scopeDigest, ROLE_DEFAULT_SCOPE_DIGEST);
  assert.notEqual(rebound.evidenceId, binding.evidenceId, 'reattach republishes the recovered original scope binding');
  assert.equal(promptsDuringResume, 0);
  assert.equal(prompts.length, 2, 'the follow-up dispatches exactly one fresh prompt');
  assert.ok(prompts[0].includes(initialMessage));
  assert.ok(prompts[1].includes(followMessage));
  assert.equal(prompts[1].includes(initialMessage), false, 'the failed initial prompt is never replayed');
  const nextOperation = await store.readContract({ childId, kind: 'dispatch-operation' });
  assert.equal(nextOperation.state, 'settled');
  assert.notEqual(nextOperation.intentId, operation.intentId);
  assert.notEqual(nextOperation.promptMessageId, operation.promptMessageId);
  const nextIntent = await ledger.readSendIntent(fx.selection.conversationId, nextOperation.intentId);
  assert.deepEqual(normalizeWriteScope(nextIntent.targetReceipt.writeScope), ROLE_DEFAULT_SCOPE);
  assert.deepEqual(normalizeWriteScope(nextIntent.baseline.writeScope), ROLE_DEFAULT_SCOPE);
  const nextBinding = await store.readContract({ childId, kind: 'target-binding' });
  assert.equal(nextBinding.scopeDigest, ROLE_DEFAULT_SCOPE_DIGEST);
  assert.equal(nextBinding.scopeOperation.intentId, nextOperation.intentId);
});

for (const sender of ['codex', 'owner-panel']) test(`a manually reattached role-default writer recovers its held scope from exact prior-epoch custody (${sender} follow-up)`, { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  const initialMessage = 'Edit the scoped files before the remote failure';
  const { childId, prompts, store, ledger, operation, intent, binding } =
    await failedRoleDefaultTrustedWriter(fx, initialMessage);
  fx.missingScopeEvidence.set(childId, 'target-binding');
  const resumed = await promptFreeTrustedResume(fx, childId);
  fx.missingScopeEvidence.delete(childId);
  assert.equal(resumed.ok, true, resumed.body?.error ?? resumed.body?.code ?? 'no-code');
  assert.equal(resumed.body.resumed, true);
  assert.equal(resumed.body.childId, childId);
  assert.equal(prompts.length, 1, 'prompt-free reattach sends no prompt');
  const beforeFollow = await store.readContract({ childId, kind: 'target-binding' });
  assert.equal(beforeFollow.evidenceId, binding.evidenceId, 'manual as-is reopen persisted no replacement binding');
  const child = (await store.read({ childId })).child;
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: child.parentTaskId,
    creatorChildId: child.worktree.creatorChildId ?? childId, worktreePath: child.worktree.path });
  assert.ok((child.worktree.ownerEpoch ?? 1) > binding.ownerEpoch, 'owner epoch advanced past the original binding');
  assert.equal(lock.ownerEpoch, child.worktree.ownerEpoch);
  assert.equal(lock.scopeDigest, ROLE_DEFAULT_SCOPE_DIGEST);
  assert.equal(lock.activeChildId, childId);
  const followMessage = 'Continue with the first fresh scoped content action';
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true,
      nextJobId: `next-${randomUUID()}`,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'continued scoped work' }] };
  };
  if (sender === 'codex') {
    const continued = await fx.send({ childId, message: followMessage, writeScope: null,
      intentId: 'manual-reopened-scope-follow-up' });
    assert.equal(continued.ok, true, continued.body?.error ?? continued.body?.code ?? 'no-code');
  } else {
    const request = { conversationId: fx.selection.conversationId, agentKind: 'deepseek',
      targetMode: 'isolated-worktree', agentConfig: fx.agentConfig, childId, message: followMessage };
    const token = await fx.host.commitOwnerDirectSend(request);
    assert.equal(token.ok, true, token.error);
    const continued = await fx.host.send({ ...request, ownerDirectToken: token.json.ownerDirectToken });
    assert.equal(continued.ok, true, continued.error);
  }
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(followMessage));
  const nextOperation = await store.readContract({ childId, kind: 'dispatch-operation' });
  assert.equal(nextOperation.state, 'settled');
  assert.notEqual(nextOperation.intentId, operation.intentId);
  const nextIntent = await ledger.readSendIntent(fx.selection.conversationId, nextOperation.intentId);
  assert.deepEqual(normalizeWriteScope(nextIntent.targetReceipt.writeScope), ROLE_DEFAULT_SCOPE);
  assert.deepEqual(normalizeWriteScope(nextIntent.baseline.writeScope), ROLE_DEFAULT_SCOPE);
  assert.equal(nextOperation.intentId.startsWith('owner_recovery_'), sender === 'owner-panel');
  assert.notEqual((await store.readContract({ childId, kind: 'target-binding' })).evidenceId, binding.evidenceId,
    'the lifted turn settles its own target binding');
  assert.deepEqual(normalizeWriteScope(intent.baseline.writeScope), ROLE_DEFAULT_SCOPE);
});

test('held isolated scope recovery refuses tampered target-binding evidence without dispatching', { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  const { childId, prompts, store, binding } =
    await failedRoleDefaultTrustedWriter(fx, 'Edit the scoped files before the remote failure');
  fx.missingScopeEvidence.set(childId, 'target-binding');
  const resumed = await promptFreeTrustedResume(fx, childId);
  fx.missingScopeEvidence.delete(childId);
  assert.equal(resumed.ok, true, resumed.body?.error ?? resumed.body?.code ?? 'no-code');
  const child = (await store.read({ childId })).child;
  const currentEpoch = child.worktree?.ownerEpoch ?? 1;
  await store.appendEvidence({ childId, kind: 'target-binding', schema: 1,
    creatorPath: binding.creatorPath, branch: binding.branch, baseHead: binding.baseHead,
    ownerEpoch: currentEpoch, creatorChildId: binding.creatorChildId,
    baselineArtifact: binding.baselineArtifact, scopeOperation: binding.scopeOperation,
    scopeDigest: 'f'.repeat(64) });
  let promptsAfter = 0;
  fx.sendHooks.deepseek = async () => {
    promptsAfter++;
    throw new Error('a tampered scope binding must refuse before prompt dispatch');
  };
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ childId, message: 'Continue within the original scope',
    writeScope: null, intentId: 'tampered-binding-follow-up' });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.code, 'WRITE_SCOPE_UNVERIFIED');
  assert.equal(refused.body.delivery, 'not-dispatched');
  assert.equal(refused.body.childId, childId);
  assert.equal(promptsAfter, 0, 'invalid evidence dispatches no prompt');
  assert.equal(prompts.length, 1, 'no resume or follow-up prompt was dispatched');
  assert.equal(fx.starts.length, startsBefore, 'invalid evidence starts no adapter');
});

test('a one-click trusted-host resume is refused when the current grant drops host access', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: [],
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Write then stop' });
  assert.equal(failed.ok, false);
  const childId = failed.body.childId;
  // The saved session was trusted; the current owner selection is sandboxed.
  // A saved binding is evidence, not a grant, so the host must refuse.
  await fx.selectTrustedAgents([]);
  fx.sendHooks.deepseek = null;
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ resumeChildId: childId, message: '', agentKind: undefined,
    modelId: undefined, effortId: undefined, targetMode: undefined, writeScope: null,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined, intentId: null });
  assert.equal(refused.ok, false);
  assert.match(refused.body.error ?? '', /access/i);
  assert.equal(fx.starts.length, startsBefore, 'a refused resume starts no adapter');
});

test('a one-click current-branch resume recovers the saved scope across a host restart', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true, currentBranch: true });
  if (!fx) return;
  const scope = { prefixes: ['scoped'] };
  const initial = await fx.send({ targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined, writeScope: scope });
  assert.equal(initial.ok, true, initial.body?.error);
  const childId = initial.body.childId;
  const before = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  await fx.restartWithoutReleaseRoute();
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const operation = await store.readContract({ childId, kind: 'dispatch-operation' });
  const operationEvidence = { childId, kind: 'dispatch-operation', schema: operation.schema,
    intentId: operation.intentId, operationId: operation.operationId,
    parentTaskId: fx.selection.conversationId, state: operation.state,
    delivery: operation.delivery, requestDigest: operation.requestDigest,
    promptMessageId: operation.promptMessageId, inputsDigest: operation.inputsDigest ?? null, restoredAfterFixture: true };
  const originalIntent = await ledger.readSendIntent(fx.selection.conversationId, operation.intentId);
  assert.deepEqual(originalIntent.targetReceipt.writeScope.prefixes, scope.prefixes);
  assert.deepEqual(originalIntent.targetReceipt.writeScope.ignoredPrefixes, []);
  const oneClick = { resumeChildId: childId, message: '', agentKind: undefined,
    modelId: undefined, effortId: undefined, targetMode: undefined, writeScope: null,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined, intentId: undefined };
  // A tampered durable receipt must not let a one-click resume guess a scope.
  await store.appendEvidence({ ...operationEvidence, requestDigest: '0'.repeat(64) });
  const denied = await fx.send({ ...oneClick });
  assert.equal(denied.ok, false);
  assert.equal(denied.body.code, 'resume_scope_unavailable');
  await store.appendEvidence(operationEvidence);
  // One click after the restart: no tuple, scope or intent. The current grant
  // still permits this checkout and the host recovers the saved scope.
  const resumed = await fx.send({ ...oneClick });
  assert.equal(resumed.ok, true, [resumed.body?.error, resumed.body?.code].filter(Boolean).join(' · '));
  assert.equal(resumed.body.resumed, true);
  const after = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  assert.equal(after.status, 'running');
  assert.equal(after.binding.sessionId, before.binding.sessionId);
  assert.equal(after.target, before.target);
  assert.deepEqual(after.messages, before.messages);
});

for (const role of ['investigator', 'code-reviewer'])
test(`a one-click prompt-free resume recovers a writable ${role} session's saved scope`, { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { writableRoles: [role] });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/role-retained.txt'), 'retained role work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial role work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: `Start ${role} work`, councilRole: role, phaseId: 'phase-1',
    sourceRevision: fx.head, intentId: `${role}-start` });
  assert.equal(failed.ok, false);
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId, complete: true })).json.child;
  assert.equal(before.continuity?.history?.at(-1)?.role, role);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const binding = await store.readContract({ childId: before.childId, kind: 'target-binding' });
  fx.sendHooks.deepseek = null;
  // One click: only the saved child id and an empty message. The saved role,
  // target, settings and write scope stand in for the omitted tuple.
  const resumed = await fx.send({ resumeChildId: before.childId, message: '', agentKind: undefined,
    modelId: undefined, effortId: undefined, targetMode: undefined, writeScope: null,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined, intentId: null });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, before.childId);
  assert.equal(resumed.body.resumed, true);
  const after = (await fx.host.read({ conversationId: 'parent', childId: before.childId, complete: true })).json.child;
  assert.equal(after.status, 'running');
  assert.equal(after.binding.sessionId, before.binding.sessionId);
  assert.equal(after.worktree.path, before.worktree.path);
  assert.deepEqual(after.messages, before.messages, 'resume preserves the saved history');
  const resumedBinding = await store.readContract({ childId: before.childId, kind: 'target-binding' });
  assert.equal(resumedBinding.scopeDigest, binding.scopeDigest, 'resume reuses the saved write scope');
  assert.equal(await readFile(path.join(after.worktree.path, 'src/role-retained.txt'), 'utf8'),
    'retained role work\n');
});

test('Autopilot refuses a prompt-free resume and still continues a live writable Investigator session', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { writableRoles: ['investigator'] });
  let prompts = 0;
  fx.sendHooks.deepseek = async () => {
    prompts++;
    return { turnComplete: true, sessionClosed: false, cleanupComplete: true, nextJobId: 'role-idle',
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'ready' }] };
  };
  const created = await fx.send({ message: 'Investigate', councilRole: 'investigator', phaseId: 'phase-1',
    sourceRevision: fx.head, intentId: 'autopilot-role-start' });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId;
  assert.equal(fx.enableAutopilot().ok, true);
  const before = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  const startsBefore = fx.starts.filter(start => start.kind === 'deepseek').length;
  // The ACP Autopilot contract never reopens or resumes: the host refuses the
  // resume field before any adapter start, so a saved binding is not a grant.
  const refused = await fx.autopilotResumeAttempt(childId);
  assert.equal(refused.ok, false);
  assert.match(refused.body.error ?? '', /can only follow up an existing live session/);
  assert.equal(fx.starts.filter(start => start.kind === 'deepseek').length, startsBefore,
    'Autopilot starts no resumed session');
  const afterRefusal = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  assert.equal(afterRefusal.binding.sessionId, before.binding.sessionId);
  // The reachable Autopilot path is a follow-up of the live session. It uses
  // the live recorded scope; the unconditional scope/intent gate does not
  // block it because the host supplies the saved scope and a call intent.
  const followed = await fx.autopilot(childId);
  assert.equal(followed.ok, true, followed.body?.error);
  assert.equal(prompts, 2, 'the live session received the follow-up');
  assert.equal(fx.starts.filter(start => start.kind === 'deepseek').length, startsBefore,
    'the follow-up continues the same session without a new adapter start');
});

for (const outsideEdit of [false, true]) {
  test(`a refreshed session ${outsideEdit ? 'holds a new out-of-scope edit' : 'resumes with its new snapshot baseline'}`, { timeout: 60_000 }, async t => {
    const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
    const fx = await fixture(t, { automaticResumeClock: clock });
    let prompts = 0;
    fx.sendHooks.deepseek = async ({ target, onLocalWrite }) => {
      prompts++;
      if (prompts === 1) return { turnComplete: true, sessionClosed: false, cleanupComplete: true,
        nextJobId: 'fixture-idle', messages: [{ actor: 'agent', messageId: 'fixture-first', text: 'ready' }] };
      // This follow-up reached the transport before the provider failed.
    await onLocalWrite({ method: "session/prompt", completed: true,
      requestId: prompts, observedAt: new Date().toISOString() });
    if (outsideEdit) await writeFile(path.join(target, 'README.md'), 'workhorse changed outside scope\n');
      return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
        messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
    };
    const original = await fx.send({ message: 'Initial work', intentId: 'refresh-baseline-start',
      writeScope: { prefixes: ['src/app.js'] } });
    assert.equal(original.ok, true, original.body.error);
    const before = (await fx.host.read({ conversationId: 'parent', childId: original.body.childId })).json.child;
    await fx.advanceSourceFile('README.md', 'new project snapshot\n');
    const follow = await fx.send({ childId: before.childId, message: 'Continue', intentId: 'refresh-baseline-follow',
      refreshWorkspace: true, writeScope: { prefixes: ['src/app.js'] } });
    assert.equal(follow.ok, false);
    const reopened = await fx.send({ resumeChildId: before.childId, message: '' });
    if (outsideEdit) {
      assert.equal(reopened.ok, false, 'a later out-of-scope edit stays held');
      assert.notEqual(reopened.body.code, 'resume_workspace_reconstruction_authority');
      assert.equal(fx.starts.filter(start => start.resumed).length, 0);
    } else {
      assert.equal(reopened.ok, true, reopened.body.error);
      assert.equal(reopened.body.childId, before.childId);
      const after = (await fx.host.read({ conversationId: 'parent', childId: before.childId })).json.child;
      assert.equal(after.binding.sessionId, before.binding.sessionId);
      assert.equal(after.worktree.path, before.worktree.path);
    }
    assert.equal(prompts, 2, 'recovery never replays the failed follow-up');
    assert.equal(await readFile(path.join(before.worktree.path, 'README.md'), 'utf8'),
      outsideEdit ? 'workhorse changed outside scope\n' : 'new project snapshot\n');
  });
}

test('a refreshed workspace survives successor handoff and return after host restart', { timeout: 60_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { automaticResumeClock: clock });
  let prompts = 0;
  fx.sendHooks.deepseek = async () => {
    prompts++;
    if (prompts === 1) return { turnComplete: true, sessionClosed: false, cleanupComplete: true,
      nextJobId: 'fixture-idle', messages: [{ actor: 'agent', messageId: 'fixture-first', text: 'ready' }] };
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  // The second turn's prompt is written before the transport is lost.
  fx.sendHooks.deepseek = afterCompletedPromptWrite(fx.sendHooks.deepseek);
  const first = await fx.send({ message: 'Initial work', intentId: 'refresh-transfer-start',
    writeScope: { prefixes: ['src/app.js'] } });
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  await fx.advanceSourceFile('README.md', 'integrated project snapshot\n');
  const failed = await fx.send({ childId: original.childId, message: 'Continue', intentId: 'refresh-transfer-follow',
    refreshWorkspace: true, writeScope: { prefixes: ['src/app.js'] } });
  assert.equal(failed.ok, false);
  assert.equal(prompts, 2, 'the refresh follow-up reached the provider');
  fx.sendHooks.pi = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 2;\n');
    return null;
  };
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'refresh-transfer-successor', message: 'Continue the work', writeScope: { prefixes: ['src/app.js'] } });
  assert.equal(successor.ok, true, [successor.body.error, successor.body.code, successor.body.releaseReason].filter(Boolean).join(' · '));
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId, worktreePath: original.worktree.path });
  assert.equal(lock.state, 'released');
  assert.equal(lock.inventoryBaseHead, fx.head, 'the refresh baseline survives the ownership transfer');
  await fx.restartWithoutReleaseRoute();
  const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  const after = (await fx.host.read({ conversationId: 'parent', childId: original.childId })).json.child;
  assert.equal(after.binding.sessionId, original.binding.sessionId);
  assert.equal(after.worktree.path, original.worktree.path);
  assert.equal(prompts, 2, 'handoff and prompt-free return do not replay a failed prompt');
  assert.equal(await readFile(path.join(after.worktree.path, 'README.md'), 'utf8'), 'integrated project snapshot\n');
  assert.equal(await readFile(path.join(after.worktree.path, 'src/app.js'), 'utf8'), 'export const step = 2;\n');
});

test('a writer release refuses an unobserved replacement job identity', { timeout: 60_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { automaticResumeClock: clock, dynamicReleaseRoute: true });
  fx.sendHooks.deepseek = async () => {
    fx.blockReleaseObservation();
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true,
      sessionRetained: false, messages: partialReply(),
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Stop', intentId: 'unobserved-writer-start' });
  const original = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const ownership = { parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId,
    worktreePath: original.worktree.path };
  const lock = await ledger.readCheckoutOwnership(ownership);
  assert.equal(lock.state, 'active', 'unproven cleanup does not record a release');
  const binding = lock.writerBinding;
  await ledger.bindCheckoutWriter({ ...ownership, childId: original.childId,
    sessionId: binding.provider.sessionId, connectionId: binding.provider.connectionId,
    jobId: 'unobserved-fixture-job', controllerGeneration: binding.controllerGeneration,
    bootId: binding.bootId, hostScope: binding.hostScope, boundAt: binding.boundAt });
  fx.unblockReleaseObservation();
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'unobserved-writer-successor', message: 'Continue' });
  assert.equal(successor.ok, false);
  assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 0,
    'a job that the host did not observe cannot release the checkout');
});

test('a stopped same-child writer resumes an active retained checkout without a release route', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { withoutReleaseRoute: true });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'preserve this work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop', intentId: 'same-child-active-writer' });
  assert.equal(failed.ok, false);
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: before.parentTaskId,
    creatorChildId: before.worktree.creatorChildId ?? before.childId, worktreePath: before.worktree.path });
  assert.equal(lock.state, 'active');
  const resumed = await fx.send({ resumeChildId: before.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, before.childId);
  assert.equal(fx.starts.at(-1).target, before.worktree.path);
  assert.equal(await readFile(path.join(before.worktree.path, 'src/retained.txt'), 'utf8'), 'preserve this work\n');
});

test('a stopped same-child writer that never replied does not resume on unproven scope', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { withoutReleaseRoute: true });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: [], terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Stop', intentId: 'same-child-silent-writer' });
  const resumed = await fx.send({ resumeChildId: failed.body.childId, message: '' });
  assert.equal(resumed.ok, false);
  assert.match(resumed.body.error, /effective write scope could not be proven/);
  assert.equal(fx.starts.filter(start => start.resumed).length, 0);
});

test('a stopped same-child writer resumes when a configured transfer-release observer is unavailable', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Stop', intentId: 'same-child-unavailable-release' });
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  fx.blockReleaseObservation();
  const resumed = await fx.send({ resumeChildId: before.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, before.childId);
  assert.equal(fx.starts.at(-1).target, before.worktree.path);
});

test('same-child resume refuses an active retained checkout while its prior scope is live', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { withoutReleaseRoute: true });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Stop', intentId: 'same-child-live-scope' });
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: before.parentTaskId,
    creatorChildId: before.worktree.creatorChildId ?? before.childId, worktreePath: before.worktree.path });
  assert.ok(lock.writerBinding?.hostScope);
  fx.setWriterScopeLive(lock.writerBinding.hostScope);
  const resumed = await fx.send({ resumeChildId: before.childId, message: '' });
  assert.equal(resumed.ok, false);
  assert.match(resumed.body.error, /still live|unreconciled|held/i);
  assert.equal(fx.starts.filter(start => start.resumed).length, 0, 'no provider resume is attempted');
});

test('same-child resume refuses a retained checkout with an unresolved writer job', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { withoutReleaseRoute: true });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Stop', intentId: 'same-child-pending-job' });
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: before.parentTaskId,
    creatorChildId: before.worktree.creatorChildId ?? before.childId, worktreePath: before.worktree.path });
  const jobs = await restoreWriterJobRegistry({ rootDir: fx.rootDir, childId: before.childId,
    parentTaskId: before.parentTaskId, generation: lock.writerScopeGeneration });
  await jobs.intent({ jobKind: 'shell', jobId: 'pending-job', callerSessionId: 'session',
    callerCallId: 'call', commandDigest: 'a'.repeat(64), timeoutMs: 1000 });
  const resumed = await fx.send({ resumeChildId: before.childId, message: '' });
  assert.equal(resumed.ok, false);
  assert.match(resumed.body.error, /writer jobs|unreconciled|held/i);
  assert.equal(fx.starts.filter(start => start.resumed).length, 0);
});

test('cancelling a same-child resume before launch restores the active owner for retry', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { withoutReleaseRoute: true });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'keep on cancel\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Stop', intentId: 'same-child-cancel-source' });
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const targetBinding = () => store.readContract({ childId: before.childId, kind: "target-binding" });
  const priorBinding = await targetBinding();
  assert.ok(priorBinding?.evidenceId, "the active checkout has a durable scope binding");
  const dispatchWitness = () => store.readContract({ childId: before.childId, kind: "dispatch-operation" });
  const priorDispatch = await dispatchWitness();
  assert.ok(priorDispatch?.evidenceId, "the failed turn has a durable dispatch record");
  let signal, release;
  const contact = new Promise(resolve => { signal = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  fx.setAfterResumeContact(async () => { signal(); await held; });
  const pending = fx.send({ resumeChildId: before.childId, message: '' });
  await waitForResumeContact(contact, pending);
  await fx.host.cancel({ conversationId: 'parent', childId: before.childId });
  release();
  const cancelled = await pending;
  assert.equal(cancelled.ok, false); assert.equal(cancelled.body.delivery, 'not-dispatched');
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  // A prompt-free resume carries no message and no intent, so cancelling it
  // before the adapter must leave the last dispatch record exactly as it was.
  assert.equal((await dispatchWitness()).evidenceId, priorDispatch.evidenceId);
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: before.parentTaskId,
    creatorChildId: before.worktree.creatorChildId ?? before.childId, worktreePath: before.worktree.path });
  assert.equal(lock.state, 'active'); assert.equal(lock.ownerEpoch, before.worktree.ownerEpoch);
  assert.equal(lock.sameChildResume, undefined);
  assert.equal(fx.starts.filter(start => start.resumed).length, 0);
  const afterCancellation = await targetBinding();
  assert.ok(afterCancellation?.evidenceId === priorBinding.evidenceId,
    "cancellation must preserve the active epoch's scope binding");
  const retried = await fx.send({ resumeChildId: before.childId, message: '' });
  assert.equal(retried.ok, true, retried.body.error);
  assert.equal(await readFile(path.join(before.worktree.path, 'src/retained.txt'), 'utf8'), 'keep on cancel\n');
  const reopenedBinding = await targetBinding();
  const reopened = (await store.read({ childId: before.childId })).child;
  assert.equal(reopenedBinding.ownerEpoch, reopened.worktree.ownerEpoch);
  assert.ok(reopenedBinding.ownerEpoch > lock.ownerEpoch);
  assert.deepEqual(reopenedBinding.scopeOperation, priorBinding.scopeOperation);
});

for (const [label, prompt, direct] of [['prompt-free', '', false], ['prompted', 'Continue the retained work', false],
  ['direct prompt-free', '', true], ['direct prompted', 'Continue the retained work', true]])
test(`a ${label} pre-contact restart reclaims its exact same-child reservation and preserves the session`, { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { withoutReleaseRoute: true });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'keep on restart\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Stop', intentId: 'same-child-restart-source' });
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const claim = await store.claimResume({ childId: before.childId, parentTaskId: before.parentTaskId,
    expectedBinding: before.binding, sessionHomeChildId: before.sessionHomeChildId ?? before.childId,
    actor: 'codex', text: prompt });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const creatorChildId = before.worktree.creatorChildId ?? before.childId;
  const ownership = { parentTaskId: before.parentTaskId, creatorChildId, worktreePath: before.worktree.path };
  const active = await ledger.readCheckoutOwnership(ownership);
  const retainedStateDigest = await captureRetainedWorktreeStateDigest(before.worktree.path, before.worktree, inventoryCheckout);
  await ledger.reserveSameChildResume({ ...ownership, childId: before.childId, sourcePath: before.worktree.sourcePath,
    sourceBranch: before.worktree.sourceBranch, baseHead: before.worktree.baseHead, branch: before.worktree.branch,
    expectedEpoch: before.worktree.ownerEpoch, retainedStateDigest,
    scopeDigest: active.scopeDigest,
    writerBindingDigest: writerBindingFingerprint(active.writerBinding), resumeAttemptId: claim.attemptId,
    intentId: 'crashed-precontact-attempt', verifyStopped: async () => ({ ok: true }) });
  if (direct) {
    const retried = await fx.send({ resumeChildId: before.childId, message: '' });
    assert.equal(retried.ok, true, retried.body.error);
    if (prompt) {
      const restored = (await store.read({ childId: before.childId })).child;
      assert.equal(restored.messages.find(message => message.messageId === claim.messageId)?.text, prompt);
      assert.equal(restored.activity.filter(entry => entry.messageId === claim.messageId).at(-1).prelaunchInterrupted, true);
    }
    assert.equal(await readFile(path.join(before.worktree.path, 'src/retained.txt'), 'utf8'), 'keep on restart\n');
    return;
  }
  fx.setWriterScopeLive(active.writerBinding.hostScope);
  const held = await fx.host.read({ conversationId: 'parent', childId: before.childId });
  // A live writer is temporary: the read keeps the exact pre-contact claim
  // instead of fencing it, and nothing may resume while it is held.
  assert.equal(held.json.child.status, 'starting');
  assert.equal((await store.read({ childId: before.childId })).child.status, 'starting');
  assert.equal((await ledger.readCheckoutOwnership(ownership)).state, 'reserved');
  assert.equal(fx.starts.filter(start => start.resumed).length, 0);
  assert.equal((await ledger.readCheckoutOwnership(ownership)).state, 'reserved');
  assert.equal((await fx.send({ resumeChildId: before.childId, message: '' })).ok, false);
  assert.equal(fx.starts.filter(start => start.resumed).length, 0);
  fx.setWriterScopeLive(null);
  const recovered = await fx.host.read({ conversationId: 'parent', childId: before.childId });
  assert.equal(recovered.json.child.status, 'failed');
  if (prompt) {
    const restored = (await store.read({ childId: before.childId })).child;
    assert.equal(restored.messages.find(message => message.messageId === claim.messageId)?.text, prompt);
    assert.equal(restored.activity.filter(entry => entry.messageId === claim.messageId).at(-1).prelaunchInterrupted, true);
  }
  const lock = await ledger.readCheckoutOwnership(ownership);
  assert.equal(lock.state, 'active'); assert.equal(lock.sameChildResume, undefined);
  assert.equal(lock.ownerEpoch, before.worktree.ownerEpoch);
  const retried = await fx.send({ resumeChildId: before.childId, message: '' });
  assert.equal(retried.ok, true, retried.body.error);
  assert.equal(await readFile(path.join(before.worktree.path, 'src/retained.txt'), 'utf8'), 'keep on restart\n');
});

test('an uncertain same-child launch fences the retained checkout', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { withoutReleaseRoute: true });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Stop', intentId: 'same-child-uncertain-source' });
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  fx.setResumeHook(async () => { throw Error('synthetic launch outcome unknown'); });
  const attempted = await fx.send({ resumeChildId: before.childId, message: '' });
  assert.equal(attempted.ok, false);
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const lock = await ledger.readCheckoutOwnership({ parentTaskId: before.parentTaskId,
    creatorChildId: before.worktree.creatorChildId ?? before.childId, worktreePath: before.worktree.path });
  assert.equal(lock.state, 'reconciliation-required');
  assert.equal(lock.sameChildResume, undefined);
});

test('a resume attempt is writable only while its own exact reservation is held', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { withoutReleaseRoute: true });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(),
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Stop', intentId: 'attempt-race-source' });
  const before = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const ownership = { parentTaskId: before.parentTaskId,
    creatorChildId: before.worktree.creatorChildId ?? before.childId, worktreePath: before.worktree.path };
  const active = await ledger.readCheckoutOwnership(ownership);
  const retainedStateDigest = await captureRetainedWorktreeStateDigest(before.worktree.path, before.worktree, inventoryCheckout);
  const resumeAttemptId = 'attempt-race-current';
  await ledger.reserveSameChildResume({ ...ownership, childId: before.childId, sourcePath: before.worktree.sourcePath,
    sourceBranch: before.worktree.sourceBranch, baseHead: before.worktree.baseHead, branch: before.worktree.branch,
    expectedEpoch: before.worktree.ownerEpoch, retainedStateDigest, scopeDigest: active.scopeDigest,
    writerBindingDigest: writerBindingFingerprint(active.writerBinding), resumeAttemptId,
    intentId: 'attempt-race-reservation', verifyStopped: async () => ({ ok: true }) });
  const reserved = await ledger.readCheckoutOwnership(ownership);
  const writable = attempt => ledger.assertCheckoutWritable({ ...ownership, childId: before.childId,
    expectedEpoch: reserved.reservedEpoch, resumeAttemptId: attempt });
  await writable(resumeAttemptId);
  await assert.rejects(writable('attempt-race-replayed'), { code: 'STALE' });
  // A replay that arrives after the reservation is gone is fenced too.
  await ledger.releaseCheckoutHandoffReservation({ ...ownership, sourceChildId: before.childId,
    destinationChildId: before.childId, writerSessionAttempted: false, resumeAttemptId });
  // The restored owner epoch is writable without an attempt, never with a spent one.
  const restored = { ...ownership, childId: before.childId, expectedEpoch: before.worktree.ownerEpoch };
  await ledger.assertCheckoutWritable(restored);
  await assert.rejects(ledger.assertCheckoutWritable({ ...restored, resumeAttemptId }), { code: 'STALE' });
});

test('an original session can resume after a successor releases the same checkout', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'original work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop', intentId: 'original-before-handoff' });
  assert.equal(failed.ok, false);
  const original = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const checkout = original.worktree.path;
  fx.sendHooks.pi = async ({ target }) => {
    assert.equal(target, checkout);
    await writeFile(path.join(target, 'src/successor.txt'), 'successor work\n');
    return null;
  };
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'successor-before-return', message: 'Continue the work' });
  assert.equal(successor.ok, true, successor.body.error);
  const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, original.childId);
  assert.equal(resumed.body.resumed, true);
  const after = (await fx.host.read({ conversationId: 'parent', childId: original.childId })).json.child;
  assert.equal(after.worktree.path, checkout);
  assert.equal(after.worktree.reusedByChildId, undefined);
  assert.equal(after.binding.sessionId, original.binding.sessionId);
  assert.equal(await readFile(path.join(checkout, 'src/retained.txt'), 'utf8'), 'original work\n');
  assert.equal(await readFile(path.join(checkout, 'src/successor.txt'), 'utf8'), 'successor work\n');
});

for (const dynamicReleaseRoute of [false, true]) {
test(`an original session returns to a released successor checkout after host restart (${dynamicReleaseRoute ? 'host-created route' : 'fixture route'})`, { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { dynamicReleaseRoute });
  let prompts = 0;
  fx.sendHooks.deepseek = async ({ target }) => {
    prompts++;
    await writeFile(path.join(target, 'src/retained.txt'), 'original work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop', intentId: 'restart-return-original' });
  assert.equal(failed.ok, false);
  const original = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const checkout = original.worktree.path;
  fx.sendHooks.pi = async ({ target }) => {
    assert.equal(target, checkout);
    await writeFile(path.join(target, 'src/successor.txt'), 'successor work\n');
    return null;
  };
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'restart-return-successor', message: 'Continue the work' });
  assert.equal(successor.ok, true, successor.body.error);
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId, worktreePath: checkout });
  assert.equal(lock.state, 'released', 'a completed successor records its release before restart');
  await fx.restartWithoutReleaseRoute();
  const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, original.childId);
  assert.equal(resumed.body.resumed, true);
  const after = (await fx.host.read({ conversationId: 'parent', childId: original.childId })).json.child;
  assert.equal(after.binding.sessionId, original.binding.sessionId);
  assert.equal(after.worktree.path, checkout);
  assert.equal(prompts, 1, 'a prompt-free resume does not replay the original prompt');
  assert.equal(await readFile(path.join(checkout, 'src/retained.txt'), 'utf8'), 'original work\n');
  assert.equal(await readFile(path.join(checkout, 'src/successor.txt'), 'utf8'), 'successor work\n');
});
}

test('a completed original writer can hand off its checkout after host restart', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { dynamicReleaseRoute: true });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'original work\n');
    return null;
  };
  const first = await fx.send({ message: 'Finish', intentId: 'completed-original-before-restart' });
  assert.equal(first.ok, true, first.body.error);
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId, worktreePath: original.worktree.path });
  assert.equal(lock.state, 'released');
  await fx.restartWithoutReleaseRoute();
  let preserved = false;
  fx.sendHooks.pi = async ({ target }) => {
    assert.equal(target, original.worktree.path);
    preserved = await readFile(path.join(target, 'src/retained.txt'), 'utf8') === 'original work\n';
    return null;
  };
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'completed-original-after-restart', message: 'Continue' });
  assert.equal(successor.ok, true, successor.body.error);
  assert.equal(preserved, true);
});

test('trusted-host writers hand the same checkout from A to B and back after restart', { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'original work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const first = await fx.send({ message: 'Work then stop', intentId: 'trusted-transfer-original' });
  assert.equal(first.ok, false);
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.equal(original.status, 'failed');
  const ownership = { parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId,
    worktreePath: original.worktree.path };
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const firstRelease = await ledger.readCheckoutOwnership(ownership);
  assert.equal(firstRelease.state, 'released');
  assert.equal(firstRelease.trustedHostRelease?.scope, 'systemd-user-scope');
  await fx.restartWithoutReleaseRoute();
  fx.sendHooks.pi = async ({ target }) => {
    assert.equal(target, original.worktree.path);
    assert.equal(await readFile(path.join(target, 'src/retained.txt'), 'utf8'), 'original work\n');
    await writeFile(path.join(target, 'src/successor.txt'), 'successor work\n');
    return null;
  };
  const second = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'trusted-transfer-successor', message: 'Continue' });
  assert.equal(second.ok, true, second.body.error);
  const secondRelease = await ledger.readCheckoutOwnership(ownership);
  assert.equal(secondRelease.state, 'released');
  assert.equal(secondRelease.trustedHostRelease?.scope, 'systemd-user-scope');
  await fx.restartWithoutReleaseRoute();
  const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, original.childId);
  assert.equal(await readFile(path.join(original.worktree.path, 'src/retained.txt'), 'utf8'), 'original work\n');
  assert.equal(await readFile(path.join(original.worktree.path, 'src/successor.txt'), 'utf8'), 'successor work\n');
});

test('trusted-host handoff can record a drained writer release after host restart', { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.blockTrustedRelease();
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'work before restart\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const first = await fx.send({ intentId: 'trusted-delayed-release-source' });
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  const ownership = { parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId,
    worktreePath: original.worktree.path };
  assert.equal((await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership(ownership)).state, 'active');
  await fx.restartWithoutReleaseRoute();
  fx.unblockTrustedRelease();
  let preserved = false;
  fx.sendHooks.pi = async ({ target }) => {
    preserved = await readFile(path.join(target, 'src/retained.txt'), 'utf8') === 'work before restart\n';
    return null;
  };
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'trusted-delayed-release-successor', message: 'Continue' });
  assert.equal(successor.ok, true, successor.body.error);
  assert.equal(preserved, true);
});

test('a released trusted-host writer can resume its own session after restart', { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'resume me\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const first = await fx.send({ intentId: 'trusted-self-resume-source' });
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  await fx.restartWithoutReleaseRoute();
  const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, original.childId);
  assert.equal(await readFile(path.join(original.worktree.path, 'src/retained.txt'), 'utf8'), 'resume me\n');
});

test('owner-panel resume restores a trusted isolated writer after restart without a new turn grant', { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, extraTrustedRoute: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'resume the same worktree\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const first = await fx.send({ intentId: 'owner-restart-source' });
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.equal(typeof original.trustedHostRouteId, "string");
  await fx.restartWithoutReleaseRoute({ restoreGrant: false });
  const request = { conversationId: 'parent', agentKind: 'deepseek', targetMode: 'isolated-worktree',
    agentConfig: fx.agentConfig, resumeChildId: original.childId, message: '' };
  const token = await fx.host.commitOwnerDirectSend(request);
  assert.equal(token.ok, true, token.error);
  const resumed = await fx.host.send({ ...request, ownerDirectToken: token.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, original.childId);
  assert.equal(resumed.json.resumed, true);
  assert.equal(await readFile(path.join(original.worktree.path, 'src/retained.txt'), 'utf8'), 'resume the same worktree\n');
});

test('owner-panel resume holds when its saved trusted route is unavailable', { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, extraTrustedRoute: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'resume the same worktree\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const first = await fx.send({ intentId: 'owner-restart-source' });
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  assert.equal(typeof original.trustedHostRouteId, "string");
  await fx.restartWithoutReleaseRoute({ restoreGrant: false });
  const request = { conversationId: 'parent', agentKind: 'deepseek', targetMode: 'isolated-worktree',
    agentConfig: fx.agentConfig, resumeChildId: original.childId, message: '' };
  fx.holdTrustedRoute(original.trustedHostRouteId);
  const priorStarts = fx.starts.length;
  const token = await fx.host.commitOwnerDirectSend(request);
  const result = token.ok ? await fx.host.send({ ...request, ownerDirectToken: token.json.ownerDirectToken }) : token;
  assert.equal(result.ok, false);
  assert.match(String(result.error ?? result.json?.error ?? result.code ?? result.json?.code), /route|access/i);
  assert.equal(fx.starts.length, priorStarts);
});

for (const mismatch of ['scope', 'path', 'creator']) test(`owner-panel resume of a baseline with a mismatched ${mismatch} grants no write authority`, { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(),
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const first = await fx.send({ intentId: 'owner-scope-source' });
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const contract = await store.readContract({ childId: original.childId, kind: 'target-binding' });
  const baselineArtifact = mismatch === 'scope' ? await store.putArtifact({ childId: original.childId,
    content: JSON.stringify({ writeScope: { prefixes: ['other'], ignoredPrefixes: [] } }) }) : contract.baselineArtifact;
  await store.appendEvidence({ childId: original.childId, kind: 'target-binding', schema: 1,
    creatorPath: mismatch === 'path' ? path.join(fx.rootDir, 'other') : contract.creatorPath,
    branch: contract.branch, baseHead: contract.baseHead, ownerEpoch: contract.ownerEpoch,
    creatorChildId: mismatch === 'creator' ? 'another-child' : contract.creatorChildId,
    scopeDigest: contract.scopeDigest, baselineArtifact });
  await fx.restartWithoutReleaseRoute({ restoreGrant: false });
  const request = { conversationId: 'parent', agentKind: 'deepseek', targetMode: 'isolated-worktree',
    agentConfig: fx.agentConfig, resumeChildId: original.childId, message: '' };
  const token = await fx.host.commitOwnerDirectSend(request);
  assert.equal(token.ok, true, token.error);
  let prompts = 0;
  fx.sendHooks.deepseek = async () => { prompts++; throw new Error('an unproven scope must not be prompted'); };
  const result = await fx.host.send({ ...request, ownerDirectToken: token.json.ownerDirectToken });
  // The owner may reopen the exact retained checkout to inspect it.
  assert.equal(result.ok, true, result.error);
  assert.equal(prompts, 0, 'the reopen sends no prompt');
  // The unproven baseline gives a later follow-up nothing to write with.
  await fx.selectTrustedAgents(['deepseek', 'pi']);
  const startsBefore = fx.starts.length;
  const followUp = await fx.send({ childId: original.childId, message: 'Continue',
    writeScope: { prefixes: ['src'] }, intentId: 'mismatched-baseline-follow-up' });
  assert.equal(followUp.ok, false);
  assert.equal(followUp.body.code, 'WRITE_SCOPE_UNVERIFIED');
  assert.equal(followUp.body.delivery, 'not-dispatched');
  assert.equal(prompts, 0, 'a changed baseline must not reach the provider');
  assert.equal(fx.starts.length, startsBefore);
});

test('a trusted-host writer with a stopped scope can transfer after a cleanup hold', { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.blockTrustedRelease();
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'cleanup hold work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const first = await fx.send({ intentId: 'trusted-cleanup-source' });
  assert.equal(first.ok, false);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  await store.fenceInProcessReconciliation({ childId: first.body.childId, reason: 'TRUSTED_HOST_SCOPE_CLEANUP' });
  fx.unblockTrustedRelease();
  await fx.restartWithoutReleaseRoute();
  const original = (await store.read({ childId: first.body.childId })).child;
  assert.equal(original.status, 'reconciliation-required');
  const prepared = await fx.host.codexPrepareTransfer(transferParams(original, 'trusted-cleanup-transfer'));
  assert.equal(prepared.ok, true, prepared.error);
  const dispatched = await fx.dispatch(prepared.json.transferId, 'trusted-cleanup-dispatch');
  assert.equal(dispatched.ok, true, dispatched.body.error);
  assert.equal(dispatched.body.worktreeReused, true);
  assert.equal(await readFile(path.join(original.worktree.path, 'src/retained.txt'), 'utf8'), 'cleanup hold work\n');
});

test('direct reopen recovers a trusted-host cleanup hold before handoff', { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  fx.blockTrustedRelease();
  const first = await fx.send({ intentId: 'trusted-direct-cleanup-source' });
  assert.equal(first.ok, true, first.body.error);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  await store.fenceInProcessReconciliation({ childId: first.body.childId, reason: 'TRUSTED_HOST_SCOPE_CLEANUP' });
  fx.unblockTrustedRelease();
  const next = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: first.body.childId,
    intentId: 'trusted-direct-cleanup-next', message: 'Continue' });
  assert.equal(next.ok, true, next.body.error);
  assert.equal(next.body.worktreeReused, true);
});

test('return to the original session recovers the successor cleanup hold', { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  const first = await fx.send({ intentId: 'trusted-return-cleanup-source' });
  assert.equal(first.ok, true, first.body.error);
  fx.blockTrustedRelease();
  const next = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: first.body.childId,
    intentId: 'trusted-return-cleanup-next', message: 'Continue' });
  assert.equal(next.ok, true, next.body.error);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  await store.fenceInProcessReconciliation({ childId: next.body.childId, reason: 'TRUSTED_HOST_SCOPE_CLEANUP' });
  fx.unblockTrustedRelease();
  await fx.restartWithoutReleaseRoute();
  const resumed = await fx.send({ resumeChildId: first.body.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, first.body.childId);
});

test('the council transfer tool dispatches a trusted-host successor after restart', { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'council work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const first = await fx.send({ intentId: 'trusted-council-source' });
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  await fx.restartWithoutReleaseRoute();
  const current = (await fx.host.read({ conversationId: 'parent', childId: original.childId })).json.child;
  const prepared = await fx.host.codexPrepareTransfer(transferParams(current, 'trusted-council-transfer'));
  assert.equal(prepared.ok, true, prepared.error);
  let preserved = false;
  fx.sendHooks.pi = async ({ target }) => {
    preserved = await readFile(path.join(target, 'src/retained.txt'), 'utf8') === 'council work\n';
    return null;
  };
  const dispatched = await fx.dispatch(prepared.json.transferId, 'trusted-council-dispatch');
  assert.equal(dispatched.ok, true, dispatched.body.error);
  assert.equal(dispatched.body.worktreeReused, true);
  assert.equal(preserved, true);
  const inventory = await fx.host.read({ conversationId: 'parent', childId: dispatched.body.childId,
    intentId: 'trusted-council-dispatch', inventory: true });
  assert.equal(inventory.json.inventory.acceptanceSnapshot, true);
  assert.equal(inventory.json.inventory.hostWideNonOverlapProven, false);
  assert.equal(inventory.json.inventory.processScope, 'systemd-user-scope');
  const settled = await fx.host.codexSettleTransfer({ conversationId: 'parent', sourceThreadId: 'parent',
    sourceTurnId: 'turn', sourceHostId: 'local', sourceCallId: 'trusted-council-settle',
    transferId: prepared.json.transferId, intentId: 'trusted-council-dispatch', disposition: 'accepted' });
  assert.equal(settled.ok, true, settled.error);
  await fx.restartWithoutReleaseRoute();
  const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, original.childId);
});

test('a prepared transfer does not silently change the successor process access', { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  const first = await fx.send({ intentId: 'trusted-access-source' });
  assert.equal(first.ok, true, first.body.error);
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
  const prepared = await fx.host.codexPrepareTransfer(transferParams(original, 'trusted-access-transfer'));
  assert.equal(prepared.ok, true, prepared.error);
  await fx.selectTrustedAgents(['deepseek']);
  const dispatched = await fx.dispatch(prepared.json.transferId, 'trusted-access-dispatch');
  assert.equal(dispatched.ok, false);
  assert.match(dispatched.body.error, /process access changed/);
  assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 0);
});

for (const condition of ['missing scope proof', 'changed checkout', 'unresolved output']) {
  test(`trusted-host handoff preserves work with ${condition}`, { timeout: 120_000 }, async t => {
    const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
    const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock });
    if (!fx) return;
    if (condition === 'missing scope proof') fx.blockTrustedRelease();
    fx.sendHooks.deepseek = async ({ target }) => {
      await writeFile(path.join(target, 'src/retained.txt'), 'preserved\n');
      return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
        messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
    };
    const key = condition.replaceAll(' ', '-');
    const first = await fx.send({ intentId: `trusted-held-${key}` });
    const original = (await fx.host.read({ conversationId: 'parent', childId: first.body.childId })).json.child;
    if (condition === 'changed checkout')
      await writeFile(path.join(original.worktree.path, 'src/retained.txt'), 'changed after release\n');
    if (condition === 'unresolved output')
      await createChildTaskStore({ rootDir: fx.rootDir }).holdUnexpectedOutput({ childId: original.childId });
    const next = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
      intentId: `trusted-held-next-${key}`, message: 'Continue' });
    assert.equal(next.ok, false);
    assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 0);
    assert.equal(await readFile(path.join(original.worktree.path, 'src/retained.txt'), 'utf8'),
      condition === 'changed checkout' ? 'changed after release\n' : 'preserved\n');
  });
}

test('a live trusted-host writer cannot hand its checkout to a successor', { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  let entered, finish;
  const enteredPrompt = new Promise(resolve => { entered = resolve; });
  const finishPrompt = new Promise(resolve => { finish = resolve; });
  t.after(() => finish());
  fx.sendHooks.deepseek = async () => { entered(); await finishPrompt; return null; };
  const pending = fx.send({ intentId: 'trusted-live-source', message: 'Keep working' });
  await Promise.race([enteredPrompt, pending.then(result => {
    throw Error(`writer did not start: ${result.body?.error ?? 'unexpected completion'}`);
  })]);
  const childId = fx.starts.find(start => start.kind === 'deepseek').childId;
  const live = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  const released = await fx.host.reconcileCheckout({ conversationId: 'parent', childId, reason: 'try handoff' });
  assert.equal(released.ok, false);
  const prepared = await fx.host.codexPrepareTransfer(transferParams(live, 'trusted-live-transfer'));
  assert.equal(prepared.ok, false);
  assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 0);
  finish();
  assert.equal((await pending).ok, true);
});

test('a failed writer with confirmed cleanup can hand off after host restart', { timeout: 60_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { dynamicReleaseRoute: true, automaticResumeClock: clock });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'failed writer work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Work then fail', intentId: 'failed-original-before-restart' });
  assert.equal(failed.ok, false);
  const original = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId, worktreePath: original.worktree.path });
  assert.equal(lock.state, 'released');
  await fx.restartWithoutReleaseRoute();
  let preserved = false;
  fx.sendHooks.pi = async ({ target }) => {
    preserved = await readFile(path.join(target, 'src/retained.txt'), 'utf8') === 'failed writer work\n';
    return null;
  };
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'failed-original-after-restart', message: 'Continue' });
  assert.equal(successor.ok, true, successor.body.error);
  assert.equal(preserved, true);
});

test('council transfer dispatch uses a recorded writer release after host restart', { timeout: 60_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { dynamicReleaseRoute: true, automaticResumeClock: clock });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'work for the successor\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Work then fail', intentId: 'council-restart-source' });
  assert.equal(failed.ok, false);
  const prior = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  await fx.restartWithoutReleaseRoute();
  const current = (await fx.host.read({ conversationId: 'parent', childId: prior.childId })).json.child;
  const prepared = await fx.host.codexPrepareTransfer(transferParams(current, 'council-restart-transfer'));
  assert.equal(prepared.ok, true, prepared.error);
  let preserved = false;
  fx.sendHooks.pi = async ({ target }) => {
    assert.equal(target, prior.worktree.path);
    preserved = await readFile(path.join(target, 'src/retained.txt'), 'utf8') === 'work for the successor\n';
    return null;
  };
  const dispatched = await fx.dispatch(prepared.json.transferId, 'council-restart-dispatch');
  assert.equal(dispatched.ok, true, dispatched.body.error);
  assert.equal(dispatched.body.worktreeReused, true);
  assert.equal(preserved, true);
});

for (const scenario of ['edited after release', 'unresolved output', 'unproven successor cleanup']) {
  test(`restart return preserves a checkout with ${scenario}`, { timeout: 60_000 }, async t => {
    const fx = await fixture(t);
    fx.sendHooks.deepseek = async ({ target }) => {
      await writeFile(path.join(target, 'src/retained.txt'), 'original work\n');
      return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
        messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
    };
    const failed = await fx.send({ message: 'Write then stop', intentId: 'held-return-original' });
    const original = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
    const checkout = original.worktree.path;
    fx.sendHooks.pi = async ({ target }) => {
      await writeFile(path.join(target, 'src/successor.txt'), 'successor work\n');
      if (scenario !== 'unproven successor cleanup') return null;
      return { turnComplete: false, sessionClosed: true, cleanupComplete: false, sessionRetained: false,
        messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
    };
    const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
      intentId: 'held-return-successor', message: 'Continue' });
    if (scenario === 'unproven successor cleanup') assert.equal(successor.ok, false);
    else assert.equal(successor.ok, true, successor.body.error);
    if (scenario === 'edited after release')
      await writeFile(path.join(checkout, 'src/successor.txt'), 'changed after release\n');
    if (scenario === 'unresolved output')
      await createChildTaskStore({ rootDir: fx.rootDir }).holdUnexpectedOutput({ childId: successor.body.childId });
    await fx.restartWithoutReleaseRoute();
    const resumesBefore = fx.starts.filter(start => start.kind === 'deepseek' && start.resumed).length;
    const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
    assert.equal(resumed.ok, false, 'unverified work must not be handed to the old session');
    assert.equal(fx.starts.filter(start => start.kind === 'deepseek' && start.resumed).length, resumesBefore,
      'the provider is not contacted when the checkout is held');
    assert.equal(await readFile(path.join(checkout, 'src/retained.txt'), 'utf8'), 'original work\n');
    assert.equal(await readFile(path.join(checkout, 'src/successor.txt'), 'utf8'),
      scenario === 'edited after release' ? 'changed after release\n' : 'successor work\n');
  });
}

test('an owner-panel successor records release before returning to the original after restart', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'original work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const originalRequest = { conversationId: 'parent', agentKind: 'deepseek', agentConfig: fx.agentConfig,
    targetMode: 'isolated-worktree', sourceCheckout: fx.source, message: 'Write then stop' };
  const originalGrant = await fx.host.commitOwnerDirectSend(originalRequest);
  assert.equal(originalGrant.ok, true, originalGrant.error);
  const failed = await fx.host.send({ ...originalRequest, ownerDirectToken: originalGrant.json.ownerDirectToken });
  assert.equal(failed.ok, false);
  const original = (await fx.host.read({ conversationId: 'parent', childId: failed.childId })).json.child;
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/successor.txt'), 'owner successor work\n');
    return null;
  };
  const request = { conversationId: 'parent', agentKind: 'deepseek', agentConfig: fx.agentConfig,
    targetMode: 'isolated-worktree', sourceCheckout: fx.source, reopenChildId: original.childId,
    message: 'Continue' };
  const grant = await fx.host.commitOwnerDirectSend(request);
  assert.equal(grant.ok, true, grant.error);
  const successor = await fx.host.send({ ...request, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(successor.ok, true, successor.error);
  const lock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId, worktreePath: original.worktree.path });
  assert.equal(lock.state, 'released');
  await fx.restartWithoutReleaseRoute();
  const resumeRequest = { ...originalRequest, message: '', resumeChildId: original.childId };
  const resumeGrant = await fx.host.commitOwnerDirectSend(resumeRequest);
  assert.equal(resumeGrant.ok, true, resumeGrant.error);
  const resumed = await fx.host.send({ ...resumeRequest, ownerDirectToken: resumeGrant.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, original.childId);
  assert.equal(await readFile(path.join(original.worktree.path, 'src/successor.txt'), 'utf8'), 'owner successor work\n');
});

for (const [label, prompt, dispatchEvidence] of [
  ['prompt-free', '', null],
  ['prompted', 'Continue the original session', null],
  ['reservation already released', 'Continue the original session', 'released'],
  ['possibly contacted', 'Continue the original session', 'contact-possible'],
  ['with contradictory activity', 'Continue the original session', 'adapter-invoked'],
]) test(`an interrupted return to the original session (${label}) preserves its checkout`, { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  let sourcePrompts = 0;
  fx.sendHooks.deepseek = async ({ target }) => {
    sourcePrompts++;
    await writeFile(path.join(target, 'src/retained.txt'), 'original work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop', intentId: 'return-recovery-source' });
  const original = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'return-recovery-successor', message: 'Continue' });
  assert.equal(successor.ok, true, successor.body.error);
  const previousOwner = (await fx.host.read({ conversationId: 'parent', childId: successor.body.childId })).json.child;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const before = (await store.read({ childId: original.childId })).child;
  const claim = await store.claimResume({ childId: before.childId, parentTaskId: before.parentTaskId,
    expectedBinding: before.binding, sessionHomeChildId: before.sessionHomeChildId ?? before.childId,
    actor: 'codex', text: prompt });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const ownership = { parentTaskId: 'parent', creatorChildId: original.worktree.creatorChildId,
    worktreePath: original.worktree.path };
  const released = await ledger.readCheckoutOwnership(ownership);
  assert.equal(released.state, 'released');
  assert.equal(released.reconciledByChildId, previousOwner.childId);
  assert.equal(released.releaseWriterBindingDigest, writerBindingFingerprint(released.writerBinding));
  assert.equal(released.releasedStateDigest,
    await captureRetainedWorktreeStateDigest(original.worktree.path, previousOwner.worktree, inventoryCheckout));
  await ledger.reserveCheckoutHandoff({ ...ownership, sourcePath: previousOwner.worktree.sourcePath,
    sourceBranch: previousOwner.worktree.sourceBranch, baseHead: previousOwner.worktree.baseHead,
    branch: previousOwner.worktree.branch, sourceChildId: previousOwner.childId,
    destinationChildId: original.childId, expectedEpoch: released.ownerEpoch,
    retainedStateDigest: released.releasedStateDigest, scopeDigest: released.scopeDigest,
    intentId: 'return-interrupted' });
  if (dispatchEvidence === 'released') {
    const reserved = await ledger.readCheckoutOwnership(ownership);
    await ledger.releaseCheckoutHandoffReservation({ ...ownership, sourceChildId: previousOwner.childId,
      destinationChildId: original.childId, writerSessionAttempted: false, expectedPrecontact: {
        ownerEpoch: reserved.ownerEpoch, reservedEpoch: reserved.reservedEpoch,
        retainedStateDigest: reserved.retainedStateDigest, transferId: reserved.transferId, intentId: reserved.intentId,
      } });
  }
  if (dispatchEvidence === 'contact-possible')
    await store.markResumeContact({ childId: before.childId, attemptId: claim.attemptId });
  if (dispatchEvidence === 'adapter-invoked')
    await store.recordActivity({ childId: before.childId, messageId: claim.messageId, stage: 'adapter-invoked' });
  const promptsBeforeRecovery = sourcePrompts;
  const recovered = await fx.host.read({ conversationId: 'parent', childId: original.childId });
  if (dispatchEvidence && dispatchEvidence !== 'released') {
    // Without stale-owner proof the row is not rewritten: the claim and the
    // reservation stay held and a resume is refused.
    assert.equal(recovered.json.child.status, 'starting');
    assert.equal((await ledger.readCheckoutOwnership(ownership)).state, 'reserved');
    assert.equal((await fx.send({ resumeChildId: original.childId, message: '' })).ok, false);
    assert.equal((await ledger.readCheckoutOwnership(ownership)).state, 'reserved');
    assert.equal(sourcePrompts, promptsBeforeRecovery, 'uncertain contact does not replay the prompt');
    return;
  }
  assert.equal(recovered.json.child.status, before.status);
  const recoveredLock = await ledger.readCheckoutOwnership(ownership);
  assert.equal(recoveredLock.state, 'released');
  assert.equal(recoveredLock.abandonedPrecontactChildIds, undefined,
    'a resumed session is never recorded as a successor that did not run');
  if (prompt) {
    const restored = (await store.read({ childId: original.childId })).child;
    assert.equal(restored.messages.find(message => message.messageId === claim.messageId)?.text, prompt);
    assert.equal(restored.activity.filter(entry => entry.messageId === claim.messageId).at(-1).prelaunchInterrupted, true);
  }
  assert.equal(sourcePrompts, promptsBeforeRecovery, 'recovery does not replay the recorded prompt');
  const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, original.childId);
  assert.equal(sourcePrompts, promptsBeforeRecovery, 'prompt-free reopen does not replay the recorded prompt');
  assert.equal(await readFile(path.join(original.worktree.path, 'src/retained.txt'), 'utf8'), 'original work\n');
});

test('an original session cannot resume while its successor still owns the checkout', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: partialReply(),
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Stop', intentId: 'original-before-live-successor' });
  assert.equal(failed.ok, false);
  const originalId = failed.body.childId;
  fx.sendHooks.pi = async () => ({ turnComplete: true, sessionClosed: false,
    nextJobId: 'still-open-job', messages: [{ actor: 'agent', messageId: 'live-successor-reply', text: 'open' }] });
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: originalId,
    intentId: 'live-successor', message: 'Continue the work' });
  assert.equal(successor.ok, true, successor.body.error);
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ resumeChildId: originalId, message: '' });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.delivery, 'not-dispatched');
  assert.equal(fx.starts.length, startsBefore, 'no second writer was started');
});

test('a completed original session can be reopened after a successor finishes', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/completed.txt'), 'completed work\n');
    return null;
  };
  const completed = await fx.send({ message: 'Finish the work', intentId: 'completed-before-handoff' });
  assert.equal(completed.ok, true, completed.body.error);
  const original = (await fx.host.read({ conversationId: 'parent', childId: completed.body.childId })).json.child;
  assert.equal(original.status, 'succeeded');
  const successor = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: original.childId,
    intentId: 'successor-after-completion', message: 'Continue the work' });
  assert.equal(successor.ok, true, successor.body.error);
  const resumed = await fx.send({ resumeChildId: original.childId, message: '' });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.childId, original.childId);
  const after = (await fx.host.read({ conversationId: 'parent', childId: original.childId })).json.child;
  assert.equal(after.binding.sessionId, original.binding.sessionId);
  assert.equal(after.worktree.path, original.worktree.path);
  assert.equal(await readFile(path.join(after.worktree.path, 'src/completed.txt'), 'utf8'), 'completed work\n');
});

test('cancelling a writer resume before adapter invocation releases the no-start reservation', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'keep this work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true,
      messages: [{ actor: 'agent', messageId: 'partial-before-cancel', text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop' });
  assert.equal(failed.ok, false);
  const childId = failed.body.childId;
  const before = (await fx.host.read({ conversationId: 'parent', childId })).json.child;
  const checkout = before.worktree.path;
  const dispatchWitness = () => createChildTaskStore({ rootDir: fx.rootDir })
    .readContract({ childId, kind: 'dispatch-operation' });
  const priorDispatch = await dispatchWitness();
  let observed, release;
  const contact = new Promise(resolve => { observed = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  fx.setAfterResumeContact(async () => { observed(); await held; });
  const pending = fx.send({ resumeChildId: childId, message: '' });
  await waitForResumeContact(contact, pending);
  const cancelled = await fx.host.cancel({ conversationId: 'parent', childId });
  assert.equal(cancelled.status, 'cancelling');
  release();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.body.delivery, 'not-dispatched');
  assert.equal((await dispatchWitness())?.evidenceId, priorDispatch?.evidenceId,
    'a cancelled prompt-free resume records no dispatch');
  const after = (await fx.host.read({ conversationId: 'parent', childId })).json.child;
  assert.equal(after.status, 'cancelled');
  assert.equal(after.worktree.lifecycleState, 'active');
  const ownership = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: before.worktree.creatorChildId ?? childId, worktreePath: checkout });
  assert.notEqual(ownership.state, 'reserved');
  assert.equal(await readFile(path.join(checkout, 'src/retained.txt'), 'utf8'), 'keep this work\n');
  assert.equal(fx.starts.filter(start => start.resumed).length, 0);
});

test('a confirmed failed writer automatically reopens its own retained checkout', { timeout: 60_000 }, async t => {
  const pending = [];
  const clock = { now: () => Date.now(), random: () => 0,
    schedule(fn, delay) { const item = { fn, delay, cancelled: false }; pending.push(item); return item; },
    cancel(item) { item.cancelled = true; } };
  const fx = await fixture(t, { automaticResumeClock: clock });
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'automatic recovery keeps this\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then stop', intentId: 'auto-recovery-original' });
  assert.equal(failed.ok, false);
  assert.equal(failed.body.automaticResume?.status, 'waiting');
  assert.equal(pending[0].delay, 30_000);
  await pending.shift().fn();
  const child = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId, complete: true })).json.child;
  assert.equal(child.status, 'running');
  assert.equal(child.automaticResume.status, 'recovered');
  assert.equal(child.automaticResume.attempts, 1);
  assert.equal(await readFile(path.join(child.worktree.path, 'src/retained.txt'), 'utf8'), 'automatic recovery keeps this\n');
  assert.equal(fx.starts.length, 2);
  assert.equal(fx.starts[1].childId, failed.body.childId);
});

test('a retired originating turn cannot authorize an automatic writer reopen', { timeout: 60_000 }, async t => {
  const pending = [];
  const clock = { now: () => Date.now(), random: () => 0,
    schedule(fn, delay) { const item = { fn, delay }; pending.push(item); return item; }, cancel() {} };
  const fx = await fixture(t, { automaticResumeClock: clock });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ message: 'Write then stop', intentId: 'expired-recovery-origin' });
  assert.equal(failed.body.automaticResume?.status, 'waiting');
  fx.retireRecoveryLease();
  await pending.shift().fn();
  const child = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  assert.equal(child.automaticResume.status, 'held');
  assert.equal(fx.starts.length, 1, 'a retired grant must not launch a new provider process');
});

test('released reconciliation-required writer transfers its actual retained checkout', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  let sourceWriterEntered = false;
  fx.sendHooks.deepseek = async ({ target }) => {
    sourceWriterEntered = true;
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 1;\n');
    await writeFile(path.join(target, 'src/retained.txt'), 'retained-by-failed-writer\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: false, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then lose transport' });
  assert.equal(sourceWriterEntered, true,
    `source writer must run before recovery is tested: ${failed.body?.code ?? 'no code'}: ${failed.body?.error ?? 'no reason'}`);
  assert.equal(failed.ok, false);
  assert.equal(failed.body.status, 'reconciliation-required', JSON.stringify(failed.body));
  const prior = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId, complete: true })).json.child;
  const checkout = prior.worktree.path;
  assert.equal(await readFile(path.join(checkout, 'src/retained.txt'), 'utf8'), 'retained-by-failed-writer\n');

  // Preparation itself observes release and settles the fenced source. The
  // caller supplies the exact pre-reconciliation head once; no extra repair
  // command or retry is needed when the host can prove the writer stopped.
  const prepared = await fx.host.codexPrepareTransfer(transferParams(prior, 'recover-released-writer'));
  assert.equal(prepared.ok, true, prepared.error);
  const settled = (await fx.host.read({ conversationId: 'parent', childId: prior.childId })).json.child;
  assert.equal(settled.status, 'failed');
  const releasedLock = await createChildTransferLedger({ rootDir: fx.rootDir }).readCheckoutOwnership({
    parentTaskId: 'parent', creatorChildId: prior.worktree.creatorChildId, worktreePath: checkout });
  assert.equal(releasedLock.state, 'released');
  assert.match(releasedLock.releaseEvidenceDigest, /^[a-f0-9]{64}$/);
  assert.match(releasedLock.releaseWriterBindingDigest, /^[a-f0-9]{64}$/);

  assert.equal(prepared.json.destination.agentKind, 'pi');
  assert.equal(prepared.json.handoff.worktreePath, checkout);
  let successorSawEdits = false;
  fx.sendHooks.pi = async ({ target }) => {
    assert.equal(target, checkout);
    assert.equal(await readFile(path.join(target, 'src/app.js'), 'utf8'), 'export const step = 1;\n');
    assert.equal(await readFile(path.join(target, 'src/retained.txt'), 'utf8'), 'retained-by-failed-writer\n');
    successorSawEdits = true;
    return null;
  };
  const dispatched = await fx.dispatch(prepared.json.transferId, 'recover-released-writer-intent');
  assert.equal(dispatched.ok, true, dispatched.body.error);
  assert.equal(dispatched.body.worktreeReused, true);
  assert.equal(dispatched.body.worktreePath, checkout);
  assert.equal(dispatched.body.reusedFromChildId, prior.childId);
  assert.equal(dispatched.body.ownerEpoch, 2);
  assert.equal(successorSawEdits, true);
});

test('an explicitly selected successor takes over a fenced checkout only by explicit transfer', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'keep this work\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: false, sessionRetained: false,
      messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then lose transport' });
  assert.equal(failed.body.status, 'reconciliation-required');
  const prior = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  let sawEdits = false;
  fx.sendHooks.pi = async ({ target }) => {
    assert.equal(target, prior.worktree.path);
    assert.equal(await readFile(path.join(target, 'src/retained.txt'), 'utf8'), 'keep this work\n');
    sawEdits = true;
    return null;
  };
  // Uncertain delivery leaves the old scope unproven, so a plain reopen has
  // no authority over the checkout and must not touch it or start a successor.
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const ownership = { parentTaskId: 'parent', creatorChildId: prior.worktree.creatorChildId,
    worktreePath: prior.worktree.path };
  const lockBefore = await ledger.readCheckoutOwnership(ownership);
  const startsBefore = fx.starts.length;
  const refused = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: prior.childId,
    intentId: 'explicit-successor', message: 'Continue the retained work' });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.delivery, 'not-dispatched');
  assert.match(refused.body.error, /scope could not be proven/);
  assert.equal(fx.starts.length, startsBefore, 'no successor session is started');
  assert.equal(sawEdits, false, 'no successor prompt is sent');
  const lockAfter = await ledger.readCheckoutOwnership(ownership);
  assert.deepEqual([lockAfter.state, lockAfter.activeChildId === lockBefore.activeChildId, lockAfter.ownerEpoch,
    lockAfter.scopeDigest], [lockBefore.state, true, lockBefore.ownerEpoch, lockBefore.scopeDigest]);

  // The supported route names the scope explicitly in a transfer, which
  // releases and settles the fenced writer before the successor is dispatched.
  const current = (await fx.host.read({ conversationId: 'parent', childId: prior.childId, complete: true })).json.child;
  const prepared = await fx.host.codexPrepareTransfer(transferParams(current, 'explicit-successor-transfer'));
  assert.equal(prepared.ok, true, prepared.error);
  assert.equal(prepared.json.destination.agentKind, 'pi');
  assert.equal(prepared.json.handoff.worktreePath, prior.worktree.path);
  const next = await fx.dispatch(prepared.json.transferId, 'explicit-successor-dispatch');
  assert.equal(next.ok, true, next.body.error);
  assert.equal(next.body.worktreeReused, true);
  assert.equal(next.body.worktreePath, prior.worktree.path);
  assert.equal(sawEdits, true);
  assert.equal(await readFile(path.join(prior.worktree.path, 'src/retained.txt'), 'utf8'), 'keep this work\n');
});

for (const scenario of ['precontact', 'contact-possible', 'partial-transfer-settlement',
  'linked-replacement', 'recovery-first']) {
  test(`an interrupted council successor ${scenario === 'contact-possible' ? 'with possible contact stays held' :
    scenario === 'precontact' ? 'before contact is recovered' :
    scenario === 'linked-replacement' ? 'is not reported as an owner linked replacement' :
    scenario === 'recovery-first' ? 'is not reported as a recovery-first replacement' : 'finishes a partially recorded recovery'}`,
    { timeout: 60_000 }, async t => {
      const fx = await fixture(t);
      fx.sendHooks.deepseek = async ({ target }) => {
        await writeFile(path.join(target, 'src/retained.txt'), 'keep on handoff restart\n');
        return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
          messages: partialReply(), terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
      };
      const failed = await fx.send({ message: 'Write then stop', intentId: 'precontact-source' });
      const prior = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
      const prepared = await fx.host.codexPrepareTransfer(transferParams(prior, 'precontact-release'));
      assert.equal(prepared.ok, true, prepared.error);
      const store = createChildTaskStore({ rootDir: fx.rootDir });
      const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
      const dispatch = await ledger.reserveDispatch(prepared.json.transferId);
      const interrupted = await store.create({ parentTaskId: 'parent', agentKind: 'pi', targetMode: 'isolated-worktree',
        target: fx.source, reopenedFromChildId: prior.childId, actor: 'codex', text: 'Interrupted before startup',
        reservedChildId: dispatch.destinationChildId });
      const ownership = { parentTaskId: 'parent', creatorChildId: prior.worktree.creatorChildId,
        worktreePath: prior.worktree.path };
      const released = await ledger.readCheckoutOwnership(ownership);
      const reservation = { ...ownership, sourcePath: prior.worktree.sourcePath,
        sourceBranch: prior.worktree.sourceBranch, baseHead: prior.worktree.baseHead, branch: prior.worktree.branch,
        sourceChildId: prior.childId, destinationChildId: interrupted.childId, expectedEpoch: released.ownerEpoch,
        retainedStateDigest: released.releasedStateDigest, scopeDigest: released.scopeDigest,
        intentId: 'interrupted-handoff', transferId: prepared.json.transferId };
      const reserved = await ledger.reserveCheckoutHandoff(reservation);
      if (scenario === 'contact-possible') await ledger.markCheckoutHandoffContactPossible({ ...reservation,
        expectedEpoch: released.ownerEpoch + 1 });
      if (scenario === 'partial-transfer-settlement') {
        const file = path.join(fx.rootDir, 'transfers', `${prepared.json.transferId}.json`);
        const { integrity: _integrity, ...body } = JSON.parse(await readFile(file, 'utf8'));
        body.state = 'settled'; body.disposition = 'abandoned'; body.delivery = 'not-attempted';
        body.settledActiveChildId = prior.childId;
        body.precontactRecovery = { schema: 1, checkoutKey: reserved.key, sourceChildId: prior.childId,
          destinationChildId: interrupted.childId, ownerEpoch: reserved.ownerEpoch - 1,
          reservedEpoch: reserved.ownerEpoch, intentId: reservation.intentId, retainedStateDigest: reservation.retainedStateDigest };
        await writeFile(file, JSON.stringify({ ...body,
          integrity: createHash('sha256').update(JSON.stringify(body)).digest('hex') }));
      }
      if (scenario === 'linked-replacement' || scenario === 'recovery-first') {
        // The host stopped mid-handoff; the restarted host holds no in-memory
        // automatic resume, which would otherwise keep replacement waiting.
        await fx.restartWithoutReleaseRoute();
        fx.sendHooks.deepseek = async () => null;
        const replaced = scenario === 'linked-replacement'
          ? await fx.host.startLinkedReplacement({ conversationId: 'parent', childId: prior.childId,
            idempotencyKey: 'after-abandoned-successor' })
          : await fx.send({ reopenChildId: prior.childId, recoveryFirst: true, message: 'ignored placeholder',
            intentId: 'recovery-first-after-abandoned' });
        const receipt = scenario === 'linked-replacement' ? replaced.json : replaced.body;
        // The dead successor is recovered and no longer answers for the source,
        // so the source's own guard decides: its transport loss is transient.
        assert.equal(replaced.ok, false);
        assert.equal(receipt?.code ?? replaced.code, 'replacement_transient_failure');
        assert.equal((await store.read({ childId: interrupted.childId })).child.status, 'failed');
        const recovered = await ledger.readCheckoutOwnership(ownership);
        assert.equal(recovered.state, 'released');
        assert.deepEqual(recovered.abandonedPrecontactChildIds, [interrupted.childId]);
        assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 0);
        return;
      }
      const next = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: prior.childId,
        intentId: 'retry-after-interruption', message: 'Continue retained work' });
      if (scenario === 'contact-possible') {
        assert.equal(next.ok, false);
        assert.equal((await ledger.readCheckoutOwnership(ownership)).state, 'reserved');
        assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 0);
      } else {
        assert.equal(next.ok, true, next.body.error);
        assert.equal(next.body.worktreeReused, true);
        assert.equal((await store.read({ childId: interrupted.childId })).child.status, 'failed');
        assert.equal((await ledger.read(prepared.json.transferId)).state, 'settled');
        assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 1);
      }
      assert.equal(await readFile(path.join(prior.worktree.path, 'src/retained.txt'), 'utf8'), 'keep on handoff restart\n');
    });
}

test('a fenced writer with unproven scope cleanup keeps its checkout', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'retain while held\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: false, sessionRetained: false,
      messages: [], terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const failed = await fx.send({ message: 'Write then lose transport' });
  const prior = (await fx.host.read({ conversationId: 'parent', childId: failed.body.childId })).json.child;
  fx.closed.delete(prior.childId); // The scope observer cannot prove cleanup.
  const prepared = await fx.host.codexPrepareTransfer(transferParams(prior, 'unproven-writer-hold'));
  assert.equal(prepared.ok, false);
  assert.equal(prepared.code, 'prior_writer_unreconciled');
  assert.ok(prepared.releaseHolds.includes('scope-open'), prepared.releaseHolds.join(', '));
  assert.ok(prepared.releaseHolds.includes('scope-not-drained'), prepared.releaseHolds.join(', '));
  assert.ok(prepared.releaseHolds.every(code => /^[a-z][a-z0-9-]*$/.test(code)),
    'the refusal exposes check names without private evidence');
  assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 0);
  assert.equal(await readFile(path.join(prior.worktree.path, 'src/retained.txt'), 'utf8'), 'retain while held\n');
});

test('live writer stays held and starts no successor', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  let entered, finish;
  const enteredPrompt = new Promise(resolve => { entered = resolve; });
  const finishPrompt = new Promise(resolve => { finish = resolve; });
  t.after(() => finish());
  fx.sendHooks.deepseek = async () => { entered(); await finishPrompt; return null; };
  const pending = fx.send({ message: 'Keep writer live' });
  // A refused initial send never enters the hook; fail with its reason rather
  // than leaving the test waiting forever for an event that cannot arrive.
  await Promise.race([enteredPrompt, pending.then(result => {
    throw Error(`fixture writer stopped before entering its prompt: ${result.body?.error ?? 'unexpected completion'}`);
  })]);
  const sourceId = fx.starts.find(start => start.kind === 'deepseek').childId;
  const live = (await fx.host.read({ conversationId: 'parent', childId: sourceId, complete: true })).json.child;
  const release = await fx.host.reconcileCheckout({ conversationId: 'parent', childId: sourceId,
    reason: 'A live writer cannot be released' });
  assert.equal(release.ok, false);
  assert.equal(release.code, 'prior_writer_unreconciled');
  const prepared = await fx.host.codexPrepareTransfer(transferParams(live, 'live-writer-hold'));
  assert.equal(prepared.ok, false);
  assert.match(prepared.error, /live|cleanup|reconcile/i);
  assert.equal(fx.starts.filter(start => start.kind === 'pi').length, 0);
  finish();
  const completed = await pending;
  assert.equal(completed.ok, true, completed.body.error);
});


test('owner-direct scoped writer survives prompt-free recovery', { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock });
  if (!fx) return;
  fx.sendHooks.deepseek = async ({ target }) => {
    await writeFile(path.join(target, 'src/retained.txt'), 'resume the same worktree\n');
    return { turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
      messages: [], terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
  };
  const originalRequest = { conversationId: 'parent', agentKind: 'deepseek', agentConfig: fx.agentConfig,
    targetMode: 'isolated-worktree', sourceCheckout: fx.source, message: 'Write then stop' };
  originalRequest.writeScope = { prefixes: ['src'] };
  const initialGrant = await fx.host.commitOwnerDirectSend(originalRequest);
  assert.equal(initialGrant.ok, true, initialGrant.error);
  const first = await fx.host.send({ ...originalRequest, ownerDirectToken: initialGrant.json.ownerDirectToken });
  assert.equal(first.ok, false);
  const original = (await fx.host.read({ conversationId: 'parent', childId: first.childId })).json.child;
  await fx.restartWithoutReleaseRoute({ restoreGrant: false });
  const request = { conversationId: 'parent', agentKind: 'deepseek', targetMode: 'isolated-worktree',
    agentConfig: fx.agentConfig, resumeChildId: original.childId, message: '' };
  const token = await fx.host.commitOwnerDirectSend(request);
  assert.equal(token.ok, true, token.error);
  const resumed = await fx.host.send({ ...request, ownerDirectToken: token.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, original.childId);
  assert.equal(resumed.json.resumed, true);
  assert.equal(await readFile(path.join(original.worktree.path, 'src/retained.txt'), 'utf8'), 'resume the same worktree\n');
});


for (const extra of [false, true]) test("trusted shutdown accounts only for proven scoped children", { timeout: 120_000 }, async t => {
  const clock = { now: () => Date.now(), random: () => 0, schedule: () => ({}), cancel() {} };
  const fx = await fixture(t, { trustedHost: true, automaticResumeClock: clock,
    unconfirmedTrustedShutdown: true, extraUnconfirmedShutdown: extra });
  if (!fx) return;
  fx.sendHooks.deepseek = async () => ({ turnComplete: true, sessionClosed: false,
    cleanupComplete: false, nextJobId: 'fixture-idle', messages: [] });
  const originalRequest = { conversationId: 'parent', agentKind: 'deepseek', agentConfig: fx.agentConfig,
    targetMode: 'isolated-worktree', sourceCheckout: fx.source, message: 'Write then stop' };
  originalRequest.targetMode = "read-only";
  originalRequest.agentConfig = { ...fx.agentConfig, targetMode: "read-only" };
  const grant = await fx.host.commitOwnerDirectSend(originalRequest);
  assert.equal(grant.ok, true, grant.error);
  const first = await fx.host.send({ ...originalRequest, ownerDirectToken: grant.json.ownerDirectToken });
  assert.equal(first.ok, true, first.error);
  const stopped = await fx.restartWithoutReleaseRoute({ restoreGrant: false });
  assert.equal(stopped.queueOwnershipReleased, !extra);
  assert.equal(stopped.confirmedDrainedWithHostHolds, !extra);
  if (extra) return;
  const resume = { ...originalRequest, message: "", resumeChildId: first.json.childId };
  const resumeGrant = await fx.host.commitOwnerDirectSend(resume);
  assert.equal(resumeGrant.ok, true, resumeGrant.error);
  const resumed = await fx.host.send({ ...resume, ownerDirectToken: resumeGrant.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.childId, first.json.childId);
});


for (const failed of [false, true]) test("model refresh uses the live trusted route when no refresh hook exists", { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true, allowModelDiscovery: true,
    modelRouteRefresh: failed ? async () => ({ ok: false }) : null });
  if (!fx) return;
  const result = await fx.refreshModels("deepseek");
  assert.equal(result.ok, true, result.error);
  assert.equal(result.json.trustedHostRouteReady, !failed);
  assert.equal(result.json.nextAction, failed ? "trusted-host-route-unavailable" : "ready");
});

test('resume scope transport proof refuses unconfirmed invocation and ledger-before-journal conflicts', () => {
  const scope = normalizeWriteScope({ prefixes: ['src'] });
  const fieldDigests = declaredFieldDigests({ writeScope: scope });
  const ids = { parentTaskId: 'proof-parent', childId: 'proof-child', scope };
  const operation = { schema: 1, parentTaskId: ids.parentTaskId, childId: ids.childId,
    intentId: 'proof-intent', operationId: 'proof-operation', promptMessageId: 'proof-prompt',
    requestDigest: requestDigest(fieldDigests), state: 'settled', delivery: 'response-observed' };
  const receipt = { ok: true, json: { childId: ids.childId, intentId: operation.intentId } };
  const intent = { ...operation, fieldDigests, contactPossible: true, executable: true, receipt };
  assert.equal(resumeScopeDispatchProven(operation, intent, ids), true);

  const invoked = { ...operation, state: 'prompt-invoked', delivery: 'invoked-unconfirmed' };
  assert.equal(resumeScopeDispatchProven(invoked, { ...intent, ...invoked, receipt: null }, ids), false);
  const transport = { ...invoked, delivery: 'local-write-complete' };
  assert.equal(resumeScopeDispatchProven(transport, { ...intent, ...transport, receipt: null }, ids), true);

  // Settlement changed the ledger before the operation frame could be
  // appended. A stale positive journal operation cannot override refusal.
  const refusal = { ok: false, childId: ids.childId, intentId: operation.intentId, delivery: 'not-dispatched' };
  assert.equal(resumeScopeDispatchProven(operation, { ...intent, state: 'held', receipt: refusal }, ids), false);
  assert.equal(resumeScopeDispatchProven(operation, { ...intent, receipt: refusal }, ids), false);
  assert.equal(resumeScopeDispatchProven(operation, { ...intent, held: true, executable: false }, ids), false);
  assert.equal(resumeScopeDispatchProven(operation, { ...intent, contactPossible: false }, ids), false);
  assert.equal(resumeScopeDispatchProven(operation, { ...intent, promptMessageId: 'different-prompt' }, ids), false);
});

test('held current-branch resume scope proof accepts the exact held shape and refuses uncertainty variants', () => {
  const scope = normalizeWriteScope({ prefixes: ['src'] });
  const fieldDigests = declaredFieldDigests({ writeScope: scope });
  const ids = { parentTaskId: 'held-proof-parent', childId: 'held-proof-child', scope };
  const operation = { schema: 1, parentTaskId: ids.parentTaskId, childId: ids.childId,
    intentId: 'held-proof-intent', operationId: 'held-proof-operation', promptMessageId: 'held-proof-prompt',
    requestDigest: requestDigest(fieldDigests), state: 'held', delivery: 'response-observed' };
  const intent = { ...operation, fieldDigests, state: 'held', held: true, executable: false, contactPossible: true,
    scopePublicationPending: false, fenceHold: false,
    targetReceipt: { mode: 'current-branch', writeScope: scope, currentCheckout: { checkoutPath: '/fixture' } },
    receipt: { ok: false, childId: ids.childId, intentId: operation.intentId, delivery: 'uncertain' } };
  assert.equal(heldCurrentBranchResumeScopeProven(operation, intent, ids), true);
  assert.equal(heldCurrentBranchResumeScopeProven(operation,
    { ...intent, receipt: { ...intent.receipt, delivery: 'response-observed' } }, ids), true);
  // The general settled proof still rejects this held shape.
  assert.equal(resumeScopeDispatchProven(operation, intent, ids), false);
  // Negative uncertainty: no post-invocation rank, a positive receipt, a
  // scope mismatch, or an unresolved receipt all stay unproven.
  const invoked = { ...operation, delivery: 'invoked-unconfirmed' };
  assert.equal(heldCurrentBranchResumeScopeProven(invoked, { ...intent, ...invoked }, ids), false);
  assert.equal(heldCurrentBranchResumeScopeProven(operation,
    { ...intent, receipt: { ok: true, childId: ids.childId, intentId: operation.intentId, delivery: 'response-observed' } }, ids), false);
  assert.equal(heldCurrentBranchResumeScopeProven(operation, intent,
    { ...ids, scope: normalizeWriteScope({ prefixes: ['other'] }) }), false);
  assert.equal(heldCurrentBranchResumeScopeProven(operation,
    { ...intent, receipt: { ...intent.receipt, intentDeliveryUnresolved: true } }, ids), false);
  assert.equal(heldCurrentBranchResumeScopeProven(operation,
    { ...intent, scopePublicationPending: true }, ids), false);
});

test('held isolated resume scope proof accepts the exact admitted writer shape and refuses uncertainty variants', () => {
  const scope = normalizeWriteScope({ prefixes: ['.'] });
  const fieldDigests = declaredFieldDigests({ writeScope: scope });
  const scopeDigest = sha256(JSON.stringify(scope));
  const ids = { parentTaskId: 'held-isolated-parent', childId: 'held-isolated-child', scope };
  const operation = { schema: 1, parentTaskId: ids.parentTaskId, childId: ids.childId,
    intentId: 'held-isolated-intent', operationId: 'held-isolated-operation',
    promptMessageId: 'held-isolated-prompt', requestDigest: requestDigest(fieldDigests),
    state: 'held', delivery: 'response-observed' };
  const worktree = { path: '/fixture/held-isolated-worktree', branch: 'main', baseHead: 'a'.repeat(40),
    childId: ids.childId, ownerEpoch: 1 };
  const targetBinding = { schema: 1, creatorPath: worktree.path, creatorChildId: ids.childId,
    branch: worktree.branch, baseHead: worktree.baseHead, ownerEpoch: 1,
    baselineArtifact: { sha256: 'b'.repeat(64), bytes: 10 }, scopeDigest,
    scopeOperation: { intentId: operation.intentId, operationId: operation.operationId,
      promptMessageId: operation.promptMessageId, requestDigest: operation.requestDigest } };
  const intent = { ...operation, fieldDigests, state: 'held', held: true, executable: false,
    contactPossible: true, scopePublicationPending: false, fenceHold: false,
    baseline: { writeScope: scope },
    targetReceipt: { mode: 'isolated-worktree', writeScope: scope, worktree },
    receipt: { ok: false, childId: ids.childId, intentId: operation.intentId, delivery: 'uncertain' } };
  const args = { ...ids, targetBinding };
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation, intent, args), true);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation,
    { ...intent, receipt: { ...intent.receipt, delivery: 'response-observed' } }, args), true);
  // A recovered reattach may republish the same exact binding at a newer epoch.
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation, intent,
    { ...args, targetBinding: { ...targetBinding, ownerEpoch: 2 } }), true);
  // The general settled proof still rejects this held shape.
  assert.equal(resumeScopeDispatchProven(operation, intent, ids), false);
  // Negative uncertainty: delivery rank, positive/unresolved receipts, scope or
  // binding mismatches, pending publication, and epoch reversal all stay unproven.
  const invoked = { ...operation, delivery: 'invoked-unconfirmed' };
  assert.equal(heldIsolatedWorktreeResumeScopeProven(invoked, { ...intent, ...invoked }, args), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation,
    { ...intent, receipt: { ok: true, childId: ids.childId, intentId: operation.intentId, delivery: 'response-observed' } }, args), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation,
    { ...intent, receipt: { ...intent.receipt, intentDeliveryUnresolved: true } }, args), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation, intent,
    { ...args, scope: normalizeWriteScope({ prefixes: ['src'] }) }), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation,
    { ...intent, scopePublicationPending: true }, args), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation,
    { ...intent, targetReceipt: { ...intent.targetReceipt, mode: 'current-branch' } }, args), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation,
    { ...intent, targetReceipt: { ...intent.targetReceipt, writeScope: normalizeWriteScope({ prefixes: ['src'] }) } }, args), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation,
    { ...intent, baseline: { writeScope: normalizeWriteScope({ prefixes: ['src'] }) } }, args), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation, intent,
    { ...args, targetBinding: { ...targetBinding, scopeDigest: 'f'.repeat(64) } }), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation, intent,
    { ...args, targetBinding: { ...targetBinding, scopeOperation: { ...targetBinding.scopeOperation, promptMessageId: 'other-prompt' } } }), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation, intent,
    { ...args, targetBinding: { ...targetBinding, creatorPath: '/fixture/other' } }), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation,
    { ...intent, targetReceipt: { ...intent.targetReceipt, worktree: { ...worktree, ownerEpoch: 2 } } },
    { ...args, targetBinding: { ...targetBinding, ownerEpoch: 1 } }), false);
  assert.equal(heldIsolatedWorktreeResumeScopeProven(operation, intent,
    { ...args, targetBinding: { ...targetBinding, schema: 2 } }), false);
});

for (const [route, trustedHost] of [['the trusted owner panel', true], ['the sandboxed native tool', false]]) {
  test(`a prompt-free current-branch resume recovers a held response-observed writer via ${route} without replaying its prompt`, { timeout: 60_000 }, async t => {
    const fx = await fixture(t, { trustedHost, currentBranch: true });
    if (!fx) return;
    const scope = { prefixes: ['scoped'] };
    fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
      sessionRetained: false, messages: [{ actor: 'agent', messageId: 'held-partial', text: 'partial work' }],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE',
        reason: trustedHost ? 'TRANSPORT_LOST' : 'REMOTE_ERROR' } });
    const failed = await fx.send({ targetMode: 'current-branch', acknowledgedDirectBranch: true,
      councilRole: undefined, phaseId: undefined, sourceRevision: undefined, writeScope: scope,
      message: 'Write then stop' });
    assert.equal(failed.ok, false);
    const refusalCode = /^[a-z_]{3,70}$/.test(failed.body?.code ?? '') ? failed.body.code : 'no-code';
    assert.equal(failed.body?.status, 'failed', refusalCode);
    const childId = failed.body.childId;
    const store = createChildTaskStore({ rootDir: fx.rootDir });
    const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
    const operation = await store.readContract({ childId, kind: 'dispatch-operation' });
    const intent = await ledger.readSendIntent(fx.selection.conversationId, operation.intentId);
    // The observed durable shape: one held operation at response-observed, a
    // held contact-possible intent with no pending scope publication, the
    // original target receipt, and a terminal failure receipt whose delivery
    // is uncertain rather than a positive delivery decision.
    assert.equal(operation.state, 'held');
    assert.equal(operation.delivery, 'response-observed');
    assert.equal(intent.state, 'held');
    assert.equal(intent.delivery, 'response-observed');
    assert.equal(intent.contactPossible, true);
    assert.equal(intent.scopePublicationPending, false);
    assert.deepEqual(intent.targetReceipt.writeScope, normalizeWriteScope(scope));
    assert.equal(intent.receipt?.ok, false);
    assert.equal(intent.receipt?.delivery, 'uncertain');
    const chain = await store.readScopeRefusalChain({ childId, allowHeldResponseObserved: true });
    assert.ok(chain?.heldResponseObserved === true && chain.operation.operationId === operation.operationId);
    let promptsDuringResume = 0;
    fx.sendHooks.deepseek = async () => {
      promptsDuringResume++;
      throw new Error('prompt-free resume called the adapter prompt');
    };
    await fx.restartWithoutReleaseRoute();
    const request = { conversationId: fx.selection.conversationId, agentKind: SOURCE.agent,
      agentConfig: fx.agentConfig, targetMode: 'current-branch', sourceCheckout: fx.source,
      acknowledgedDirectBranch: true, resumeChildId: childId, message: '' };
    const startsBefore = fx.starts.length;
    let resumed;
    if (trustedHost) {
      const approval = await fx.host.commitOwnerDirectSend(request);
      assert.ok(approval.ok, approval.error);
      assert.ok(approval.ok, approval.error);
      resumed = await fx.host.send({ ...request, ownerDirectToken: approval.json.ownerDirectToken });
    } else {
      const result = await fx.resume(childId);
      resumed = { ok: result.ok, json: result.body, error: result.body.error };
    }
    assert.ok(resumed.ok, resumed.error);
    assert.equal(resumed.json.resumed, true);
    assert.equal(fx.starts.filter(start => start.resumed).length, 1, 'resume reopens the saved session once');
    assert.ok(fx.starts.length > startsBefore);
    assert.equal(promptsDuringResume, 0);
    fx.sendHooks.deepseek = null;
    // A continuation still carries the original scope, proving it was recovered
    // from the held intent rather than restated by the caller.
    assert.ok(fx.enableAutopilot().ok);
    const continued = await fx.autopilot(childId);
    assert.ok(continued.ok, continued.body?.error);
    const nextOperation = await store.readContract({ childId, kind: 'dispatch-operation' });
    const nextIntent = await ledger.readSendIntent(fx.selection.conversationId, nextOperation.intentId);
    assert.deepEqual(nextIntent.targetReceipt.writeScope, normalizeWriteScope(scope));
  });
}

async function emptyResultBackoffFixture(t) {
  const waiting = [];
  const clock = { now: () => Date.now(), random: () => 1,
    schedule(fn, delay) { const item = { fn, delay }; waiting.push(item); return item; },
    cancel(item) { const index = waiting.indexOf(item); if (index >= 0) waiting.splice(index, 1); } };
  const fx = await fixture(t, { currentBranch: true, nativeOnlyCurrentBranch: true,
    writableRoles: ['architect'], automaticResumeClock: clock });
  const prompts = [];
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    return { turnComplete: false, sessionRetained: true, sessionClosed: false,
      cleanupComplete: false, nextJobId: `next-${randomUUID()}`, messages: [],
      terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'EMPTY_RESULT',
        stopReason: 'NORMAL_COMPLETION' } };
  };
  const message = 'Review the requested scope';
  const assignment = { targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: 'architect', phaseId: 'review', sourceRevision: fx.head, writeScope: { prefixes: ['src'] } };
  const first = await fx.send({ ...assignment, intentId: 'empty-auto-initial', message });
  assert.equal(first.ok, false);
  const childId = first.body?.childId;
  assert.ok(childId);
  assert.deepEqual(waiting.map(item => item.delay), [30_000]);
  return { fx, assignment, prompts, waiting, childId, message,
    bound: { conversationId: fx.selection.conversationId, childId } };
}

test('a cancelled current-checkout session reopens after an observed EMPTY_RESULT without replaying it', { timeout: 60_000 }, async t => {
  const { fx, prompts, childId, bound } = await emptyResultBackoffFixture(t);
  const cancelled = await fx.host.cancel(bound);
  assert.equal(cancelled.json?.status, 'cancelled');
  const result = await fx.resume(childId);
  assert.ok(result.ok, /^[a-z_]+$/.test(result.body?.code ?? '') ? result.body.code : 'resume refused');
  assert.equal(result.body.resumed, true);
  assert.equal(prompts.length, 1);
  assert.equal(fx.starts.filter(start => start.resumed).length, 1);
});

test('a trusted main-checkout session can reopen and run while another session is active', { timeout: 60_000 },
  t => exerciseSharedCheckout(t, true));

test('a sandboxed main-checkout session can reopen and run while another session is active', { timeout: 60_000 },
  t => exerciseSharedCheckout(t, false));

async function exerciseSharedCheckout(t, trustedHost) {
  const fx = await fixture(t, { trustedHost, currentBranch: true,
    nativeOnlyCurrentBranch: !trustedHost, writableRoles: trustedHost ? [] : ['architect'] });
  if (!fx) return;
  const assignment = { targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: trustedHost ? undefined : 'architect', phaseId: trustedHost ? undefined : 'review',
    sourceRevision: trustedHost ? undefined : fx.head, writeScope: { prefixes: ['scoped'] } };
  const delivered = [];
  fx.sendHooks.deepseek = async req => {
    delivered.push(req.text);
    return {
      turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false, messages: [],
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' },
    };
  };
  const first = await fx.send({ ...assignment, intentId: 'trusted-idle-first' });
  const second = await fx.send({ ...assignment, intentId: 'trusted-idle-second' });
  assert.equal(first.body?.status, 'failed');
  assert.equal(second.body?.status, 'failed');
  const children = [first.body.childId, second.body.childId];
  fx.sendHooks.deepseek = async () => assert.fail('prompt-free resume reached the provider prompt');
  const firstResume = await fx.resume(children[0]);
  assert.ok(firstResume.ok);
  assert.equal(firstResume.body.resumed, true);
  assert.equal(delivered.length, 2, 'prompt-free resume does not dispatch the note');

  let enteredFirst, enteredSecond, release;
  const firstActive = new Promise(resolve => { enteredFirst = resolve; });
  const secondActive = new Promise(resolve => { enteredSecond = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  fx.sendHooks.deepseek = async req => {
    delivered.push(req.text);
    if (req.childId === children[0]) enteredFirst();
    else if (req.childId === children[1]) enteredSecond();
    else assert.fail('Unexpected continuation target');
    await gate;
    return { turnComplete: true, sessionClosed: false, sessionRetained: true,
      nextJobId: `next-${randomUUID()}`, messages: [] };
  };
  const firstSend = fx.send({ ...assignment, childId: children[0], intentId: 'first-concurrent-checkout-send' });
  let secondSend;
  try {
    await Promise.race([firstActive, firstSend.then(() => assert.fail('First follow-up did not reach the adapter'))]);
    const resumed = await fx.resume(children[1]);
    assert.ok(resumed.ok, /^[a-z_]+$/.test(resumed.body?.code ?? '') ? resumed.body.code : 'resume refused');
    assert.equal(resumed.body.resumed, true);
    assert.equal(delivered.length, 3, 'reopening during an active prompt does not send a second prompt');
    secondSend = fx.send({ ...assignment, childId: children[1], intentId: 'second-concurrent-checkout-send' });
    await Promise.race([secondActive, secondSend.then(() => assert.fail('Second follow-up did not reach the adapter'))]);
  } finally { release(); }
  assert.ok((await firstSend).ok);
  assert.ok((await secondSend).ok);
  assert.equal(delivered.length, 4);
  for (const prompt of delivered) {
    assert.equal(prompt.split('\n\nShared checkout:').length, 2);
    assert.ok(prompt.includes('preserve them'));
    assert.ok(prompt.includes('Focus on your assigned files'));
  }
  // Slash commands reach the provider verbatim: appending the note would
  // break exact /compact detection and rewrite arbitrary command arguments.
  fx.sendHooks.deepseek = async req => {
    delivered.push(req.text);
    return { turnComplete: true, sessionClosed: false, sessionRetained: true,
      nextJobId: `next-${randomUUID()}`, messages: [] };
  };
  const compact = await fx.send({ ...assignment, childId: children[0],
    intentId: 'verbatim-compact-send', message: '/compact' });
  assert.ok(compact.ok, /^[a-z_]+$/.test(compact.body?.code ?? '') ? compact.body.code : 'verbatim /compact refused');
  const command = await fx.send({ ...assignment, childId: children[1],
    intentId: 'verbatim-command-send', message: '/review src/app.js --focus correctness' });
  assert.ok(command.ok, /^[a-z_]+$/.test(command.body?.code ?? '') ? command.body.code : 'verbatim command refused');
  assert.deepEqual(delivered.slice(4),
    ['/compact', '/review src/app.js --focus correctness']);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  for (const childId of children) {
    const { child } = await store.read({ childId });
    assert.equal(child.status, 'running');
    assert.equal(child.progress.status, 'idle');
    assert.ok(child.messages.every(message => !message.text.includes('Shared checkout:')));
  }
}

test('a retained current-checkout EMPTY_RESULT retries twice at 30 and 60 seconds without replay', { timeout: 60_000 }, async t => {
  const { fx, prompts, waiting, childId, bound, message } = await emptyResultBackoffFixture(t);
  const initial = await fx.host.read(bound);
  const scheduled = initial.json?.automaticResume ?? initial.json?.child?.automaticResume;
  assert.equal(scheduled?.kind, 'empty-result-follow-up');
  assert.equal(scheduled?.status, 'waiting');
  await waiting.shift().fn();
  const checked = await fx.host.read(bound);
  const recovery = checked.json?.automaticResume ?? checked.json?.child?.automaticResume;
  const reason = /^[a-z0-9_-]{1,60}$/.test(recovery?.reason ?? "") ? recovery.reason : 'no-recovery-reason';
  assert.deepEqual(waiting.map(item => item.delay), [60_000], reason);
  await waiting.shift().fn();
  assert.equal(waiting.length, 0);
  assert.equal(fx.starts.length, 1);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const { child } = await store.read({ childId });
  const turns = child.messages.filter(item => item.actor !== 'agent').map(item => item.text);
  assert.equal(turns.length, 3);
  assert.ok(turns[0].includes(message));
  assert.ok(turns.slice(1).every(text => !text.includes(message) && text.includes('Check what you already did')));
  assert.equal(prompts.length, 3);
  assert.ok(prompts[0].includes(message));
  assert.ok(prompts.slice(1).every(text => !text.includes(message) && text.includes('Check what you already did')));
  assert.equal(child.status, 'running');
  assert.equal(child.progress.status, 'idle');
  const done = await fx.host.read(bound);
  assert.equal((done.json?.automaticResume ?? done.json?.child?.automaticResume)?.status, 'exhausted');
});

test('automatic empty-result follow-up status tracks write, tool work and terminal proof', { timeout: 60_000 }, async t => {
  const { fx, prompts, waiting, childId, bound } = await emptyResultBackoffFixture(t);
  const view = async () => {
    const read = await fx.host.read(bound);
    return (read.json?.automaticResume ?? read.json?.child?.automaticResume) ?? null;
  };
  const before = await view();
  assert.equal(before?.kind, 'empty-result-follow-up');
  assert.deepEqual(before?.followUp, { phase: 'preparing', delivery: 'unconfirmed' },
    'no transport write yet for the scheduled follow-up');
  const entered = Promise.withResolvers();
  const completion = Promise.withResolvers();
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    // Real callbacks for this exact follow-up prompt: a completed transport
    // write, then actual tool-call progress, before any terminal result.
    await req.onLocalWrite({ method: 'session/prompt', completed: true,
      requestId: 2, observedAt: new Date().toISOString() });
    fx.emitProgress(childId, { kind: 'tool-call', title: 'fixture tool call',
      status: 'in_progress', toolCallId: 'fixture-tool-1' });
    entered.resolve();
    return completion.promise;
  };
  const firing = waiting.shift().fn();
  await entered.promise;
  const live = await view();
  assert.deepEqual(live?.followUp, { phase: 'working', delivery: 'unconfirmed' },
    'sent plus live tool work, still without a prompt response milestone');
  completion.resolve({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: `next-${randomUUID()}`,
    messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'done' }] });
  await firing;
  const settled = await view();
  assert.equal(settled?.status, 'recovered');
  assert.deepEqual(settled?.followUp, { phase: 'completed', delivery: 'observed' },
    'terminal recovery plus the exact prompt response-observed milestone');
  assert.equal(prompts.length, 2, 'exactly one actual follow-up prompt, no extra ping');
  assert.equal(waiting.length, 0);
});

test('two queued follow-ups win over EMPTY_RESULT recovery and each reaches the adapter once', { timeout: 60_000 }, async t => {
  const waiting = [];
  const automaticResumeClock = { now: () => Date.now(),
    schedule(fn, delay) { const timer = { fn, delay }; waiting.push(timer); return timer; },
    cancel(timer) { const index = waiting.indexOf(timer); if (index >= 0) waiting.splice(index, 1); },
  };
  const fx = await fixture(t, { currentBranch: true, nativeOnlyCurrentBranch: true,
    writableRoles: ['architect'], automaticResumeClock });
  let entered, release, drained;
  const initialInvoked = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const queuedInvoked = new Promise(resolve => { drained = resolve; });
  t.after(release);
  const prompts = [];
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    const nextJobId = `next-${randomUUID()}`;
    if (prompts.length === 1) {
      entered(req.childId);
      await gate;
      return { turnComplete: false, sessionRetained: true, sessionClosed: false, nextJobId, messages: [],
        terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'EMPTY_RESULT',
          stopReason: 'NORMAL_COMPLETION' } };
    }
    if (prompts.length === 3) drained();
    return { turnComplete: true, sessionRetained: true, sessionClosed: false, nextJobId, messages: [] };
  };
  const assignment = { targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: 'architect', phaseId: 'review', sourceRevision: fx.head, writeScope: { prefixes: ['src'] } };
  const initial = fx.send({ ...assignment, message: 'Initial review brief', intentId: 'two-queued-initial' });
  const childId = await Promise.race([initialInvoked, initial.then(() => assert.fail('initial prompt did not dispatch'))]);
  const first = { ...assignment, childId, completion: 'accepted', message: 'Inspect the API tests',
    intentId: 'two-queued-first' };
  const second = { ...first, message: 'Inspect the migration tests', intentId: 'two-queued-second' };
  try {
    const one = await fx.send(first);
    const repeated = await fx.send(first);
    const two = await fx.send(second);
    const codes = [one, two].map(result => result.ok ? 'accepted' :
      /^[a-z_]+$/.test(result.body?.code ?? '') ? result.body.code : 'refused');
    assert.ok(one.ok && two.ok, codes.join(', '));
    assert.ok(one.body.messageId);
    if (repeated.ok || repeated.body.messageId != null)
      assert.equal(repeated.body.messageId, one.body.messageId);
    assert.notEqual(two.body.messageId, one.body.messageId);
    assert.equal(prompts.length, 1);
  } finally { release(); }
  assert.equal((await initial).ok, false);
  await queuedInvoked;
  const deadline = Date.now() + 5_000;
  for (;;) {
    const snapshot = await fx.host.read({ conversationId: fx.selection.conversationId, childId });
    const queue = snapshot.json?.followUps;
    if (queue?.queueLength === 0 && queue.recent?.filter(item => item.state === 'delivered').length === 2) break;
    if (Date.now() >= deadline) assert.fail('both queued prompts did not settle exactly once');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(waiting.length, 0, 'ordinary queued prompts supersede automatic recovery');
  assert.equal(prompts.length, 3);
  assert.ok(prompts[1].includes(first.message));
  assert.ok(prompts[2].includes(second.message));
});

test('stopping an automatic EMPTY_RESULT follow-up leaves the session open', { timeout: 60_000 }, async t => {
  const { fx, prompts, waiting, childId, bound } = await emptyResultBackoffFixture(t);
  const pending = waiting[0];
  const stopped = await fx.host.cancel({ ...bound, stopAutomaticFollowUp: true });
  assert.equal(stopped.json?.automaticResumeStopped, true);
  assert.equal(stopped.json?.cancelled, false);
  assert.equal(waiting.length, 0);
  await pending.fn();
  assert.equal(prompts.length, 1);
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const { child } = await store.read({ childId });
  assert.equal(child.status, 'running');
  assert.equal(child.progress.status, 'idle');
});

test('a closed EMPTY_RESULT does not auto-reopen but manual prompt-free resume still works', { timeout: 60_000 }, async t => {
  const waiting = [];
  const clock = { now: () => Date.now(), random: () => 1,
    schedule(fn, delay) { const item = { fn, delay }; waiting.push(item); return item; },
    cancel(item) { const index = waiting.indexOf(item); if (index >= 0) waiting.splice(index, 1); } };
  const fx = await fixture(t, { currentBranch: true, nativeOnlyCurrentBranch: true,
    writableRoles: ['architect'], automaticResumeClock: clock });
  const prompts = [];
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    return { turnComplete: false, sessionRetained: false, sessionClosed: true,
      cleanupComplete: true, messages: [],
      terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'EMPTY_RESULT',
        stopReason: 'NORMAL_COMPLETION' } };
  };
  const assignment = { targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: 'architect', phaseId: 'review', sourceRevision: fx.head, writeScope: { prefixes: ['src'] } };
  const first = await fx.send({ ...assignment, intentId: 'closed-empty-initial', message: 'Review the requested scope' });
  assert.equal(first.ok, false);
  const childId = first.body?.childId;
  assert.ok(childId);
  assert.equal(waiting.length, 0, 'closed EMPTY_RESULT schedules no automatic reopen or live-session backoff');
  assert.equal(prompts.length, 1);
  const resumed = await fx.resume(childId);
  assert.ok(resumed.ok, resumed.body?.error ?? 'manual resume refused');
  assert.equal(resumed.body.resumed, true);
  assert.equal(prompts.length, 1, 'manual prompt-free resume sends no prompt');
});

test('a new manual follow-up wins over the pending automatic EMPTY_RESULT follow-up', { timeout: 60_000 }, async t => {
  const { fx, assignment, prompts, waiting, childId } = await emptyResultBackoffFixture(t);
  const pending = waiting[0];
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    return null;
  };
  const message = 'Resume my review with the new requirements';
  const manual = await fx.send({ ...assignment, childId, message, intentId: 'empty-auto-manual' });
  assert.ok(manual.ok);
  assert.equal(waiting.length, 0);
  await pending.fn();
  assert.equal(fx.starts.length, 1);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(message));
});

test('automatic EMPTY_RESULT follow-up stops when turn authority expires', { timeout: 60_000 }, async t => {
  const { fx, prompts, waiting, bound } = await emptyResultBackoffFixture(t);
  fx.retireRecoveryLease();
  await waiting.shift().fn();
  assert.equal(waiting.length, 0);
  assert.equal(prompts.length, 1);
  const result = await fx.host.read(bound);
  const recovery = result.json?.automaticResume ?? result.json?.child?.automaticResume;
  assert.equal(recovery?.status, 'held');
  assert.equal(recovery?.reason, 'turn-authority-unavailable');
});

test('automatic EMPTY_RESULT follow-up stops after a successful continuation', { timeout: 60_000 }, async t => {
  const { fx, prompts, waiting, bound } = await emptyResultBackoffFixture(t);
  fx.sendHooks.deepseek = async req => {
    prompts.push(req.text);
    return null;
  };
  await waiting.shift().fn();
  assert.equal(waiting.length, 0);
  assert.equal(prompts.length, 2);
  assert.equal(fx.starts.length, 1);
  const result = await fx.host.read(bound);
  assert.equal((result.json?.automaticResume ?? result.json?.child?.automaticResume)?.status, 'recovered');
});

test('the native Council can nudge a current-checkout Architect after an empty result', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { currentBranch: true, nativeOnlyCurrentBranch: true,
    writableRoles: ['architect'] });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionRetained: true, sessionClosed: false,
    cleanupComplete: false, nextJobId: `next-${randomUUID()}`, messages: [],
    terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'EMPTY_RESULT',
      stopReason: 'NORMAL_COMPLETION' } });
  const assignment = { targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: 'architect', phaseId: 'review', sourceRevision: fx.head, writeScope: { prefixes: ['src'] } };
  const initial = await fx.send({ ...assignment, intentId: 'council-empty-initial' });
  assert.equal(initial.ok, false);
  const childId = initial.body?.childId;
  assert.ok(childId, 'the initial Council prompt reached a live child');
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const { child: before } = await store.read({ childId });
  assert.equal(before.progress.status, 'idle');
  assert.equal(before.lastFailure.diagnostic.reason, 'EMPTY_RESULT');
  assert.equal(before.continuity.history.at(-1).role, 'architect');

  fx.sendHooks.deepseek = null;
  const message = 'Continue the current assignment';
  const nudged = await fx.send({ ...assignment, childId, message, intentId: 'council-empty-nudge' });
  assert.ok(nudged.ok, nudged.body?.error);
  const { child: after } = await store.read({ childId });
  assert.equal(fx.starts.length, 1, 'the nudge does not create or reopen a session');
  assert.deepEqual(after.messages.filter(msg => msg.actor !== 'agent').map(msg => msg.text),
    [before.messages.find(msg => msg.actor !== 'agent').text, message]);
});

test('the owner can nudge a failed native-only current-checkout session from Activity', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { currentBranch: true, nativeOnlyCurrentBranch: true });
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionRetained: true, sessionClosed: false,
    cleanupComplete: false, nextJobId: `next-${randomUUID()}`, messages: [],
    terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'EMPTY_RESULT',
      stopReason: 'NORMAL_COMPLETION' } });
  const initial = await fx.send({ targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined,
    writeScope: { prefixes: ['src'] }, intentId: 'native-empty-initial' });
  assert.equal(initial.ok, false);
  const childId = initial.body?.childId;
  assert.ok(childId, 'the initial prompt reached a live child');
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const { child: before } = await store.read({ childId });
  assert.equal(before.progress.status, 'idle');
  assert.equal(before.lastFailure.diagnostic.reason, 'EMPTY_RESULT');
  assert.equal(before.lastActivity.stage, 'failed-after-response');

  const request = { conversationId: fx.selection.conversationId, agentKind: SOURCE.agent,
    agentConfig: fx.agentConfig, targetMode: 'current-branch', sourceCheckout: fx.source,
    acknowledgedDirectBranch: true, childId, message: 'Please continue the assignment' };
  const newWriter = await fx.host.commitOwnerDirectSend({ ...request, childId: null });
  assert.equal(newWriter.ok, false, 'the native capability cannot start a new writer from Activity');
  const foreign = await fx.host.commitOwnerDirectSend({ ...request, conversationId: 'another-chat' });
  assert.equal(foreign.ok, false, 'a different chat cannot use the native checkout binding');
  const approval = await fx.host.commitOwnerDirectSend(request);
  assert.ok(approval.ok, approval.error);

  fx.sendHooks.deepseek = null;
  const nudged = await fx.host.send({ ...request, ownerDirectToken: approval.json.ownerDirectToken });
  assert.ok(nudged.ok, nudged.error);
  const { child: after } = await store.read({ childId });
  assert.equal(fx.starts.length, 1, 'both prompts use the same live adapter session');
  assert.deepEqual(after.messages.filter(msg => msg.actor !== 'agent').map(msg => msg.text),
    [before.messages.find(msg => msg.actor !== 'agent').text, request.message]);
});

test('a prompt-free current-branch resume refuses a held writer without post-invocation delivery', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true, currentBranch: true });
  if (!fx) return;
  fx.sendHooks.deepseek = async () => ({ turnComplete: false, sessionClosed: true, cleanupComplete: true,
    sessionRetained: false, messages: [],
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } });
  const failed = await fx.send({ targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined, writeScope: { prefixes: ['scoped'] },
    message: 'Write then stop' });
  assert.equal(failed.ok, false);
  const childId = failed.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const operation = await store.readContract({ childId, kind: 'dispatch-operation' });
  // Force the negative uncertainty shape: the newest durable frame is held
  // only at invoked-unconfirmed, so no response-observed proof exists.
  await store.appendEvidence({ childId, kind: 'dispatch-operation', schema: operation.schema,
    parentTaskId: fx.selection.conversationId, intentId: operation.intentId, operationId: operation.operationId,
    promptMessageId: operation.promptMessageId, requestDigest: operation.requestDigest,
    inputsDigest: operation.inputsDigest ?? null, state: 'held', delivery: 'invoked-unconfirmed' });
  assert.equal(await store.readScopeRefusalChain({ childId }), null);
  fx.sendHooks.deepseek = null;
  await fx.restartWithoutReleaseRoute();
  const request = { conversationId: fx.selection.conversationId, agentKind: SOURCE.agent,
    agentConfig: fx.agentConfig, targetMode: 'current-branch', sourceCheckout: fx.source,
    acknowledgedDirectBranch: true, resumeChildId: childId, message: '' };
  const startsBefore = fx.starts.length;
  const approval = await fx.host.commitOwnerDirectSend(request);
  assert.ok(approval.ok, approval.error);
  const refused = await fx.host.send({ ...request, ownerDirectToken: approval.json.ownerDirectToken });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'resume_scope_unavailable');
  assert.equal(fx.starts.length, startsBefore, 'an unproven held scope starts no adapter');
});

test('a branded pre-write refusal retains the live scope and uncertain follow-up delivery holds it', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { writableRoles: ['workhorse'] });
  const scope = normalizeWriteScope({ prefixes: ['src'] });
  let resultSequence = 0;
  const complete = () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: 'scope-fixture-job', messages: [{ actor: 'agent',
      messageId: `scope-result-${++resultSequence}`, text: 'fixture complete' }] });
  fx.sendHooks.deepseek = complete;
  const created = await fx.send({ message: 'establish narrow scope', writeScope: scope, intentId: 'live-scope-create' });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const prior = await store.readContract({ childId, kind: 'target-binding' });

  fx.sendHooks.deepseek = async () => {
    try { throw beforeTransportRefusal(Error('fixture authority retired before the write')); }
    catch (error) {
      assert.equal(isBeforeTransportRefusal(error), true);
      return { turnComplete: false, sessionClosed: false, sessionRetained: true, cleanupComplete: true,
        nextJobId: `next-${randomUUID()}`,
        terminalSummary: { outcome: 'BLOCKED', completeness: 'COMPLETE', reason: 'PROMPT_PRE_WRITE_REFUSED',
          failure: { code: 'PROMPT_PRE_WRITE_REFUSED', message: error.message } }, messages: [] };
    }
  };
  const widened = await fx.send({ childId, message: 'widen implicitly', writeScope: { prefixes: ['.'] },
    intentId: 'live-scope-widen' });
  assert.equal(widened.ok, false);
  assert.equal(widened.body.code, 'scope_changed');
  assert.equal(widened.body.delivery, 'not-dispatched');
  const refused = await fx.send({ childId, message: 'refused before the write', writeScope: scope,
    intentId: 'live-scope-refuse' });
  assert.equal(refused.ok, false);
  assert.equal(refused.body.delivery, 'not-dispatched');
  assert.equal((await store.readContract({ childId, kind: 'target-binding' })).evidenceId, prior.evidenceId);
  const refusedAgain = await fx.send({ childId, message: 'second refusal', writeScope: scope,
    intentId: 'live-scope-refuse-second' });
  assert.equal(refusedAgain.body.delivery, 'not-dispatched');
  const chain = await store.readScopeRefusalChain({ childId, scopeOperation: prior.scopeOperation });
  assert.ok(chain?.operation.childId === childId, "the settled operation is bound to its journal's child");
  assert.ok(chain.refusals.every(refusal => refusal.childId === childId), "the refused operations are bound to the same child");
  assert.equal(chain?.refusals.length, 2);
  const scopeLedger = createChildTransferLedger({ rootDir: fx.rootDir });
  for (const refusal of chain.refusals) {
    const parent = fx.selection.conversationId;
    const intent = await scopeLedger.readSendIntent(parent, refusal.intentId);
    assert.equal(scopeRefusalProven(refusal, intent, parent, childId), true);
    assert.equal(scopeRefusalProven(refusal, { ...intent, noTransportRefusal: false }, parent, childId), false);
  }
  const priorIntent = await scopeLedger.readSendIntent(fx.selection.conversationId, chain.operation.intentId);
  assert.equal(resumeScopeDispatchProven(chain.operation, priorIntent,
    { parentTaskId: fx.selection.conversationId, childId, scope }), true);


  fx.sendHooks.deepseek = complete;
  assert.equal(fx.enableAutopilot().ok, true);
  const continued = await fx.autopilot(childId);
  assert.equal(continued.ok, true, continued.body.error);
  const delivery = await store.readContract({ childId, kind: 'dispatch-operation' });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const intent = await ledger.readSendIntent(fx.selection.conversationId, delivery.intentId);
  assert.deepEqual(intent.targetReceipt.writeScope, scope);
  const proven = await store.readContract({ childId, kind: 'target-binding' });

  fx.sendHooks.deepseek = async () => { throw Error('fixture transport outcome unknown'); };
  const uncertain = await fx.send({ childId, message: 'uncertain follow-up', writeScope: scope,
    intentId: 'live-scope-uncertain' });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.body.delivery, 'uncertain');
  assert.equal((await store.readContract({ childId, kind: 'target-binding' })).evidenceId, proven.evidenceId);
  assert.equal(await store.readScopeRefusalChain({ childId, scopeOperation: proven.scopeOperation }), null);
  assert.equal((await fx.autopilot(childId)).ok, false);
});

test('delivered A to B to A publishes a new operation-bound scope on an unchanged checkout', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { writableRoles: ['workhorse'] });
  let close = false, resultSequence = 0;
  fx.sendHooks.deepseek = async () => ({ turnComplete: true, sessionClosed: close, cleanupComplete: true,
    nextJobId: 'scope-cycle-job', messages: [{ actor: 'agent',
      messageId: `cycle-result-${++resultSequence}`, text: 'fixture complete' }] });
  const created = await fx.send({ message: 'create writer', intentId: 'scope-cycle-create' });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const bindings = [];
  let current = 'src';
  for (const [i, prefix] of ['src', 'README.md', 'src'].entries()) {
    close = i === 2;
    const result = await fx.send({ childId, message: 'scope cycle', writeScope: { prefixes: [prefix] },
      ...(prefix === current ? {} : { replaceWriteScope: { prefixes: [current] } }),
      intentId: `scope-cycle-${i}` });
    current = prefix;
    assert.equal(result.ok, true, result.body.error);
    const binding = await store.readContract({ childId, kind: 'target-binding' });
    const operation = await store.readContract({ childId, kind: 'dispatch-operation' });
    assert.equal(binding.scopeOperation.operationId, operation.operationId);
    assert.equal(binding.scopeOperation.promptMessageId, operation.promptMessageId);
    bindings.push(binding);
  }
  assert.equal(bindings[0].scopeDigest, bindings[2].scopeDigest);
  assert.notEqual(bindings[1].scopeDigest, bindings[2].scopeDigest);
  assert.equal(bindings[0].baselineArtifact.sha256, bindings[2].baselineArtifact.sha256);
  assert.notEqual(bindings[0].evidenceId, bindings[2].evidenceId);
  const resumed = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.equal(resumed.ok, true, resumed.body.error);
});

test('exact scope replay waits for its own durable publication and respects the reconciliation fence', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  const created = await fx.send({ message: 'scope replay fixture', intentId: 'scope-replay-fixture-start' });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId, parentTaskId = fx.selection.conversationId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const priorBinding = await store.readContract({ childId, kind: 'target-binding' });
  const writeScope = normalizeWriteScope({ prefixes: ['.'] });
  const fieldDigests = declaredFieldDigests({ writeScope });
  const claim = { childId, parentTaskId, intentId: 'scope-replay-exact',
    fieldDigests, requestDigest: requestDigest(fieldDigests) };
  const reserved = await ledger.reserveSendIntent(claim);
  const scopeOperation = { intentId: claim.intentId, operationId: reserved.operationId,
    promptMessageId: reserved.promptMessageId, requestDigest: claim.requestDigest };
  await ledger.updateSendIntent(parentTaskId, claim.intentId, { contactPossible: true, invoked: true,
    targetReceipt: { mode: 'isolated-worktree', writeScope } });
  const receipt = { ok: true, json: { childId, intentId: claim.intentId } };
  await ledger.updateSendIntent(parentTaskId, claim.intentId,
    { settled: true, delivery: 'response-observed', receipt });
  const replay = async () => replayContactedSendIntent(await ledger.reserveSendIntent(claim), fieldDigests);
  assert.equal((await replay()).code, 'intent-held');

  const scopeDigest = createHash('sha256').update(JSON.stringify(writeScope)).digest('hex');
  const wanted = { childId, parentTaskId, scopeOperation, scopeDigest, delivery: 'response-observed' };
  await store.appendEvidence({ childId, parentTaskId, kind: 'dispatch-operation', schema: 1, ...scopeOperation,
    state: 'settled', delivery: 'response-observed' });
  assert.equal(await store.readScopePublicationEvidence(wanted), null);
  assert.equal((await replay()).code, 'intent-held');

  const { evidenceId: _evidence, projectionDigest: _projection, ...binding } = priorBinding;
  await store.appendEvidence({ ...binding, childId, scopeDigest, scopeOperation });
  const proof = await store.readScopePublicationEvidence(wanted);
  assert.ok(proof);
  const pending = await ledger.readSendIntent(parentTaskId, claim.intentId);
  assert.equal(pending.scopePublicationPending, true);
  assert.equal(terminalDispatchAck(pending).code, 'intent-held');
  assert.equal(terminalDispatchAck(pending).delivery, 'uncertain');
  await store.fenceInProcessReconciliation({ childId,
    scopeOperation: { ...scopeOperation, intentId: 'later-intent', operationId: 'later-operation',
      promptMessageId: 'later-prompt' } });
  // Only the journal head moves; an unrelated fence leaves the evidence exact.
  const afterUnrelatedFence = await store.readScopePublicationEvidence(wanted);
  assert.deepEqual({ ...afterUnrelatedFence, head: null }, { ...proof, head: null });
  const recovered = await recoverDispatchScopePublication({ rootDir: fx.rootDir, store, transferLedger: ledger,
    parentTaskId, intent: pending });
  assert.deepEqual(replayContactedSendIntent(recovered, fieldDigests), receipt);
  assert.deepEqual(terminalDispatchAck(recovered), receipt);
  assert.deepEqual(await replay(), receipt);
  await ledger.updateSendIntent(parentTaskId, claim.intentId, { fenceHold: true });
  const held = await replay();
  assert.equal(held.ok, false);
  assert.equal(held.code, 'intent-held');
  assert.equal(held.delivery, 'uncertain');
});

test('older current-branch replay requires its own durable operation and refuses a journal-only hold', { timeout: 60_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true, currentBranch: true });
  if (!fx) return;
  const scope = { prefixes: ['scoped'], ignoredPrefixes: ['scoped/generated'] };
  const created = await fx.send({ targetMode: 'current-branch', acknowledgedDirectBranch: true,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined, writeScope: scope });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId, parentTaskId = fx.selection.conversationId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const starts = fx.starts.length;
  const writeScope = normalizeWriteScope(scope);
  const fieldDigests = declaredFieldDigests({ writeScope });
  const request = requestDigest(fieldDigests);

  for (const scenario of ['complete', 'held', 'conflicting']) {
    const intentId = `old-current-branch-${scenario}`;
    const { operationId, promptMessageId } = await ledger.reserveSendIntent({ parentTaskId, childId,
      intentId, fieldDigests, requestDigest: request });
    const scopeOperation = { intentId, operationId, promptMessageId, requestDigest: request };
    await ledger.updateSendIntent(parentTaskId, intentId, { contactPossible: true, invoked: true,
      targetReceipt: { mode: 'current-branch', writeScope } });
    const receipt = { ok: true, json: { childId, intentId } };
    await ledger.updateSendIntent(parentTaskId, intentId, { settled: true, delivery: 'response-observed', receipt });
    const pending = await ledger.readSendIntent(parentTaskId, intentId);
    const recover = () => recoverDispatchScopePublication({ rootDir: fx.rootDir, store, transferLedger: ledger,
      parentTaskId, intent: pending });
    assert.equal(terminalDispatchAck(await recover()).code, 'intent-held');

    const operation = { childId, parentTaskId, kind: 'dispatch-operation', schema: 1,
      ...scopeOperation, state: 'settled', delivery: 'response-observed' };
    await store.appendEvidence(operation);
    if (scenario === 'conflicting')
      await store.appendEvidence({ ...operation, requestDigest: 'c'.repeat(64) });
    if (scenario === 'held') await store.fenceInProcessReconciliation({ childId, scopeOperation });
    // The reconciliation frame is durable while the ledger still exposes a
    // stale pending-settlement view, as in the failure-before-intent-fence window.
    assert.equal((await ledger.readSendIntent(parentTaskId, intentId)).fenceHold, false);
    const recovered = await recover();
    const replay = replayContactedSendIntent(recovered, fieldDigests);
    if (scenario === 'complete') {
      assert.deepEqual(replay, receipt);
      assert.deepEqual(terminalDispatchAck(recovered), receipt);
    } else {
      assert.equal(replay.code, 'intent-held');
      assert.equal(replay.delivery, 'uncertain');
      assert.equal(terminalDispatchAck(recovered).code, 'intent-held');
      assert.equal(terminalDispatchAck(recovered).delivery, 'uncertain');
      assert.equal((await ledger.readSendIntent(parentTaskId, intentId)).scopePublicationPending, true);
    }
  }
  assert.equal(fx.starts.length, starts);
});

test("current-branch Resume retains the last delivered scope after a branded refusal", async (t) => {
  const fx = await fixture(t, { trustedHost: true, currentBranch: true });
  if (!fx) return;
  const scope = normalizeWriteScope({ prefixes: ["src"] });
  const refusedScope = normalizeWriteScope({ prefixes: ["."] });
  const created = await fx.send({ targetMode: "current-branch", acknowledgedDirectBranch: true,
    councilRole: undefined, phaseId: undefined, sourceRevision: undefined, writeScope: scope });
  assert.ok(created.ok);
  const childId = created.body.childId, parentTaskId = fx.selection.conversationId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const active = await store.readContract({ childId, kind: "dispatch-operation" });
  const delivered = await ledger.readSendIntent(parentTaskId, active.intentId);
  const fieldDigests = declaredFieldDigests({ writeScope: refusedScope });
  const refused = await ledger.reserveSendIntent({ parentTaskId, childId, intentId: "refused-scope",
    fieldDigests, requestDigest: requestDigest(fieldDigests) });
  await ledger.updateSendIntent(parentTaskId, refused.intentId, { contactPossible: true, invoked: true,
    targetReceipt: { ...delivered.targetReceipt, writeScope: refusedScope } });
  await store.appendEvidence({ childId, kind: "dispatch-operation", schema: 1, parentTaskId, intentId: refused.intentId,
    operationId: refused.operationId, promptMessageId: refused.promptMessageId, requestDigest: refused.requestDigest,
    state: "held", delivery: "invoked-unconfirmed", noTransportRefusal: true });

  await fx.restartWithoutReleaseRoute();
  const request = { conversationId: parentTaskId, agentKind: SOURCE.agent, agentConfig: fx.agentConfig,
    targetMode: "current-branch", sourceCheckout: fx.source, acknowledgedDirectBranch: true, resumeChildId: childId, message: "" };
  const starts = fx.starts.length;
  const unprovenApproval = await fx.host.commitOwnerDirectSend(request);
  assert.ok(unprovenApproval.ok);
  const denied = await fx.host.send({ ...request, ownerDirectToken: unprovenApproval.json.ownerDirectToken });
  assert.ok(denied.ok === false && denied.code === "resume_scope_unavailable");
  assert.equal(fx.starts.length, starts);

  await ledger.updateSendIntent(parentTaskId, refused.intentId, { held: true, noTransportRefusal: true,
    receipt: { ok: false, childId, intentId: refused.intentId, code: "prompt_pre_write_refused", delivery: "not-dispatched" } });
  const approval = await fx.host.commitOwnerDirectSend(request);
  assert.ok(approval.ok);
  const resumed = await fx.host.send({ ...request, ownerDirectToken: approval.json.ownerDirectToken });
  assert.ok(resumed.ok && resumed.json.resumed === true);
  assert.ok(fx.enableAutopilot().ok);
  const continued = await fx.autopilot(childId);
  assert.ok(continued.ok);
  const operation = await store.readContract({ childId, kind: "dispatch-operation" });
  const intent = await ledger.readSendIntent(parentTaskId, operation.intentId);
  assert.deepEqual(intent.targetReceipt.writeScope, scope);
});

test("isolated Resume and receipt replay verify a settled base-format scope binding", async (t) => {
  const fx = await fixture(t);
  const created = await fx.send({ message: "Establish the checkout and scope" });
  assert.ok(created.ok);
  const childId = created.body.childId, parentTaskId = fx.selection.conversationId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const current = await store.readContract({ childId, kind: "dispatch-operation" });
  const initial = await ledger.readSendIntent(parentTaskId, current.intentId);
  const { worktree } = initial.targetReceipt;
  async function baseOperation(label, { ambiguous = false, missingInvocation = false,
    wrongReceipt = false, wrongLineage = false } = {}) {
    const writeScope = normalizeWriteScope({ prefixes: ["src/" + label] });
    const baseline = { ...initial.baseline, writeScope };
    const fieldDigests = declaredFieldDigests({ writeScope });
    const reserved = await ledger.reserveSendIntent({ parentTaskId, childId, intentId: "base-" + label,
      fieldDigests, requestDigest: requestDigest(fieldDigests) });
    const scopeOperation = { intentId: reserved.intentId, operationId: reserved.operationId,
      promptMessageId: reserved.promptMessageId, requestDigest: reserved.requestDigest };
    const scopeDigest = createHash("sha256").update(JSON.stringify(writeScope)).digest("hex");
    const baselineArtifact = await store.putArtifact({ childId, content: JSON.stringify(baseline) });
    const savedWorktree = wrongLineage ? { ...worktree, ownerEpoch: worktree.ownerEpoch + 1,
      reusedFromChildId: "recorded-writer", retainedStateDigest: "d".repeat(64) } : worktree;
    const binding = { childId, kind: "target-binding", schema: 1, creatorPath: worktree.path,
      creatorChildId: worktree.creatorChildId ?? childId, branch: worktree.branch, baseHead: worktree.baseHead,
      ownerEpoch: savedWorktree.ownerEpoch, scopeDigest, baselineArtifact, inputsDigest: initial.inputsDigest,
      ...(wrongLineage ? { transfer: true, reusedFromChildId: "other-writer", retainedStateDigest: "d".repeat(64) } : {}) };
    await store.appendEvidence(binding);
    if (ambiguous) await store.appendEvidence({ ...binding, scopeDigest: "c".repeat(64) });
    await ledger.updateSendIntent(parentTaskId, reserved.intentId, {
      contactPossible: true, invoked: true, baseline, inputsDigest: initial.inputsDigest,
      targetReceipt: { mode: "isolated-worktree", worktree: savedWorktree, writeScope },
    });
    const operation = { childId, kind: "dispatch-operation", schema: 1, parentTaskId,
      ...scopeOperation, inputsDigest: initial.inputsDigest };
    if (!missingInvocation)
      await store.appendEvidence({ ...operation, state: "prompt-invoked", delivery: "invoked-unconfirmed" });
    await ledger.updateSendIntent(parentTaskId, reserved.intentId, {
      settled: true, delivery: "response-observed",
      receipt: { ok: true, json: { childId, intentId: wrongReceipt ? "other-intent" : reserved.intentId } },
    });
    await store.appendEvidence({ ...operation, state: "settled", delivery: "response-observed" });
    const intent = await ledger.readSendIntent(parentTaskId, reserved.intentId);
    assert.ok(intent.scopePublicationPending && intent.receipt === null);
    return { intent, fieldDigests, writeScope };
  }

  for (const [label, scenario] of [
    ["ambiguous", { ambiguous: true }],
    ["unproven", { missingInvocation: true }],
    ["receipt", { wrongReceipt: true }],
    ["lineage", { wrongLineage: true }],
  ]) {
    const { intent } = await baseOperation(label, scenario);
    const held = await recoverDispatchScopePublication({ rootDir: fx.rootDir, store, transferLedger: ledger, parentTaskId, intent });
    assert.ok(held.scopePublicationPending && held.receipt === null);
    const lookup = await fx.readIntent(intent.intentId);
    assert.ok(lookup.ok && lookup.json.intent.scopePublicationPending && lookup.json.intent.receipt === null);
  }

  const inspected = await baseOperation("receipt-lookup");
  const startsBeforeLookup = fx.starts.length;
  const lookup = await fx.readIntent(inspected.intent.intentId);
  assert.ok(lookup.ok && lookup.json.intent.receipt?.ok === true);
  assert.ok(!lookup.json.intent.scopePublicationPending);
  assert.equal(fx.starts.length, startsBeforeLookup);

  const proven = await baseOperation("delivered");
  await fx.restartWithoutReleaseRoute();
  const resumed = await fx.send({ resumeChildId: childId, message: "", writeScope: null });
  assert.ok(resumed.ok && resumed.body.resumed === true);
  const recovered = await ledger.readSendIntent(parentTaskId, proven.intent.intentId);
  assert.ok(!recovered.scopePublicationPending);
  assert.ok(replayContactedSendIntent(recovered, proven.fieldDigests)?.ok);
  const binding = await store.readContract({ childId, kind: "target-binding" });
  assert.ok(binding.scopeOperation.intentId === proven.intent.intentId);
  assert.ok(binding.scopeDigest === createHash("sha256").update(JSON.stringify(proven.writeScope)).digest("hex"));
});

// Live shape: a trusted-host writer settled under scope A; a Codex follow-up
// re-scoped to B reached the provider and failed with REMOTE_ERROR, so it
// never settled. The exact-session prompt-free resume must reopen as-is, a
// supplied B must be refused with the recovery path, and a scoped follow-up
// with an intent must then rebind the checkout to B.
test('a failed re-scoped follow-up leaves its trusted-host writer resumable as-is', { timeout: 120_000 }, async t => {
  const fx = await fixture(t, { trustedHost: true });
  if (!fx) return;
  const scopeA = { prefixes: ['src'] }, scopeB = { prefixes: ['docs'] };
  fx.sendHooks.deepseek = async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: `next-${randomUUID()}`, messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'done' }] });
  const created = await fx.send({ message: 'Write the scoped work', writeScope: scopeA, intentId: 'live-scope-a' });
  assert.equal(created.ok, true, created.body.code);
  const childId = created.body.childId;
  fx.sendHooks.deepseek = afterCompletedPromptWrite(async () => ({ turnComplete: false, sessionClosed: true,
    cleanupComplete: true, sessionRetained: false,
    messages: [{ actor: 'agent', messageId: `reply-${randomUUID()}`, text: 'partial' }],
    terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' } }));
  const followUp = await fx.send({ childId, message: 'Implement the follow-up', writeScope: scopeB,
    intentId: 'live-scope-b' });
  console.log(`PROBE followUp ok=${followUp.ok} code=${followUp.body.code ?? ''} err=${String(followUp.body.error ?? '').slice(0, 140)}`);
  assert.equal(followUp.ok, false, 'the re-scoped follow-up fails after reaching the provider');
  fx.sendHooks.deepseek = null;
  const probe = async (label, overrides) => {
    const startsBefore = fx.starts.length;
    const result = await fx.send({ resumeChildId: childId, message: '', ...overrides });
    console.log(`PROBE ${label} ok=${result.ok} code=${result.body.code ?? ''} starts=${fx.starts.length - startsBefore} err=${String(result.body.error ?? '').slice(0, 150)}`);
    return result;
  };
  const child = (await fx.host.read({ conversationId: 'parent', childId, complete: true })).json.child;
  console.log(`PROBE child status=${child.status} access=${child.accessMode} stage=${child.lastActivity?.stage ?? ''}`);
  await probe('supplied-B', { writeScope: scopeB, intentId: 'live-resume-b' });
  await probe('no-scope', { writeScope: null, intentId: null });
});

test('failed checkout custody update withholds scope publication and recovers for exact settled operation and writer epoch', { timeout: 60_000 }, async t => {
  const fx = await fixture(t);
  const locksDir = path.join(fx.rootDir, 'checkout-locks');
  t.after(async () => { await chmod(locksDir, 0o700).catch(() => {}); });

  const scopeA = normalizeWriteScope({ prefixes: ['src'] });
  const scopeB = normalizeWriteScope({ prefixes: ['docs'] });
  const scopeC = normalizeWriteScope({ prefixes: ['tests'] });
  const digestA = createHash('sha256').update(JSON.stringify(scopeA)).digest('hex');
  const digestB = createHash('sha256').update(JSON.stringify(scopeB)).digest('hex');
  const digestC = createHash('sha256').update(JSON.stringify(scopeC)).digest('hex');

  let seq = 0;
  fx.sendHooks.deepseek = async () => ({
    turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: `custody-job-${++seq}`,
    messages: [{ actor: 'agent', messageId: `custody-reply-${seq}`, text: 'done' }],
  });
  const created = await fx.send({ message: 'Start writer with scope A', writeScope: scopeA, intentId: 'custody-fail-a' });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId;
  const parentTaskId = fx.selection.conversationId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const initialChild = (await store.read({ childId })).child;
  const ownership = {
    parentTaskId,
    creatorChildId: initialChild.worktree.creatorChildId ?? childId,
    worktreePath: initialChild.worktree.path,
  };
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestA);

  // Force rebindCheckoutScope to fail after assertCheckoutWritable and provider contact.
  fx.sendHooks.deepseek = async () => {
    await chmod(locksDir, 0o500);
    return {
      turnComplete: true, sessionClosed: false, cleanupComplete: true,
      nextJobId: `custody-job-${++seq}`,
      messages: [{ actor: 'agent', messageId: `custody-reply-${seq}`, text: 'done-b' }],
    };
  };
  const failedCustodyB = await fx.send({ childId, message: 'Rebind to B', writeScope: scopeB, replaceWriteScope: scopeA, intentId: 'custody-fail-b' });
  assert.equal(failedCustodyB.ok, false);
  assert.equal(failedCustodyB.body.code, 'intent-held');
  assert.equal(failedCustodyB.body.delivery, 'uncertain');

  const withheldIntentB = await ledger.readSendIntent(parentTaskId, 'custody-fail-b');
  assert.equal(withheldIntentB.state, 'settled');
  assert.equal(withheldIntentB.scopePublicationPending, true);
  assert.equal(withheldIntentB.fenceHold, false);
  assert.equal(withheldIntentB.receipt, null);
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestA);
  // While custody updates remain blocked, readIntent keeps the settled scope withheld.
  const heldLookup = await fx.readIntent('custody-fail-b');
  assert.equal(heldLookup.ok, true);
  assert.equal(heldLookup.json.intent.scopePublicationPending, true);
  assert.equal(heldLookup.json.intent.receipt, null);

  // Restoring writability lets exact replay recover custody to B and publish scopePublication.
  await chmod(locksDir, 0o700);
  const startsBeforeReplay = fx.starts.length;
  const replayedB = await fx.send({ childId, message: 'Rebind to B', writeScope: scopeB, replaceWriteScope: scopeA, intentId: 'custody-fail-b' });
  assert.equal(replayedB.ok, true, replayedB.body.error);
  assert.equal(fx.starts.length, startsBeforeReplay);
  const recoveredIntentB = await ledger.readSendIntent(parentTaskId, 'custody-fail-b');
  assert.equal(recoveredIntentB.scopePublicationPending, false);
  assert.ok(recoveredIntentB.receipt?.ok);
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestB);

  // Now close the writer during a third scope update C whose custody update fails,
  // release the lock with stale digest B, and verify Resume recovers custody to C before assertLiveScopeContract.
  fx.sendHooks.deepseek = async () => {
    await chmod(locksDir, 0o500);
    return {
      turnComplete: true, sessionClosed: true, cleanupComplete: true,
      nextJobId: `custody-job-${++seq}`,
      messages: [{ actor: 'agent', messageId: `custody-reply-${seq}`, text: 'done-c' }],
    };
  };
  const failedCustodyC = await fx.send({ childId, message: 'Rebind to C and close', writeScope: scopeC, replaceWriteScope: scopeB, intentId: 'custody-fail-c' });
  assert.equal(failedCustodyC.ok, false);
  assert.equal(failedCustodyC.body.code, 'intent-held');
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestB);

  await chmod(locksDir, 0o700);
  const closedChild = (await store.read({ childId })).child;
  const lockBeforeRelease = await ledger.readCheckoutOwnership(ownership);
  const retainedStateDigest = await captureRetainedWorktreeStateDigest(
    closedChild.worktree.path, closedChild.worktree, inventoryCheckout);
  await ledger.reconcileCheckoutLock({
    ...ownership,
    childId,
    retainedStateDigest,
    reason: 'Released while settled scope custody update was pending',
    expectedEpoch: 1,
    releaseEvidenceDigest: createHash('sha256').update(`release-${childId}`).digest('hex'),
    writerBindingDigest: writerBindingFingerprint(lockBeforeRelease.writerBinding),
  });
  assert.equal((await ledger.readCheckoutOwnership(ownership)).state, 'released');
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestB);

  fx.sendHooks.deepseek = null;
  const resumed = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.equal(resumed.ok, true, resumed.body.error);
  assert.equal(resumed.body.resumed, true);
  const recoveredIntentC = await ledger.readSendIntent(parentTaskId, 'custody-fail-c');
  assert.equal(recoveredIntentC.scopePublicationPending, false);
  assert.ok(recoveredIntentC.receipt?.ok);
  const lockAfterResume = await ledger.readCheckoutOwnership(ownership);
  assert.equal(lockAfterResume.state, 'active');
  assert.equal(lockAfterResume.ownerEpoch, 2);
  assert.equal(lockAfterResume.scopeDigest, digestC);

  // An earlier settled operation from epoch 1 cannot overwrite epoch 2's custody.
  const staleOp = await store.readContract({ childId, kind: 'dispatch-operation' });
  await assert.rejects(() => ledger.rebindCheckoutScope({
    ...ownership,
    childId,
    expectedEpoch: 1,
    scopeDigest: digestA,
    scopeOperation: {
      intentId: staleOp.intentId,
      operationId: staleOp.operationId,
      promptMessageId: staleOp.promptMessageId,
      requestDigest: staleOp.requestDigest,
    },
  }), /current writer generation/u);
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestC);
});

// H3: the prior writer closes while its settled scope custody update is still
// withheld. Reopening it must recover that custody before the prior-writer
// gate runs, so a recoverable hold can never answer prior_writer_unreconciled.
test('a custody-hold reopen recovers the withheld scope before it gates the prior writer', { timeout: 120_000 }, async t => {
  const fx = await fixture(t);
  const locksDir = path.join(fx.rootDir, 'checkout-locks');
  t.after(async () => { await chmod(locksDir, 0o700).catch(() => {}); });

  const scopeA = normalizeWriteScope({ prefixes: ['src'] });
  const scopeB = normalizeWriteScope({ prefixes: ['docs'] });
  const digestA = createHash('sha256').update(JSON.stringify(scopeA)).digest('hex');
  const digestB = createHash('sha256').update(JSON.stringify(scopeB)).digest('hex');

  let seq = 0;
  fx.sendHooks.deepseek = async () => ({
    turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: `reopen-custody-job-${++seq}`,
    messages: [{ actor: 'agent', messageId: `reopen-custody-reply-${seq}`, text: 'done' }],
  });
  const created = await fx.send({ message: 'Start writer with scope A', writeScope: scopeA,
    intentId: 'reopen-custody-a' });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId;
  const parentTaskId = fx.selection.conversationId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const initialChild = (await store.read({ childId })).child;
  const ownership = {
    parentTaskId,
    creatorChildId: initialChild.worktree.creatorChildId ?? childId,
    worktreePath: initialChild.worktree.path,
  };
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestA);

  // The re-scoped follow-up reaches the provider, its custody update fails, and
  // the writer closes with the settled scope still withheld.
  fx.sendHooks.deepseek = async () => {
    await chmod(locksDir, 0o500);
    return {
      turnComplete: true, sessionClosed: true, cleanupComplete: true,
      nextJobId: `reopen-custody-job-${++seq}`,
      messages: [{ actor: 'agent', messageId: `reopen-custody-reply-${seq}`, text: 'done-b' }],
    };
  };
  const failedCustody = await fx.send({ childId, message: 'Rebind to B and close', writeScope: scopeB,
    replaceWriteScope: scopeA, intentId: 'reopen-custody-b' });
  assert.equal(failedCustody.ok, false);
  assert.equal(failedCustody.body.code, 'intent-held');
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestA);

  // Lock storage recovers and the prior writer's checkout is released while that
  // custody update is still pending.
  await chmod(locksDir, 0o700);
  const closedChild = (await store.read({ childId })).child;
  const lockBeforeRelease = await ledger.readCheckoutOwnership(ownership);
  const retainedStateDigest = await captureRetainedWorktreeStateDigest(
    closedChild.worktree.path, closedChild.worktree, inventoryCheckout);
  await ledger.reconcileCheckoutLock({
    ...ownership,
    childId,
    retainedStateDigest,
    reason: 'Released while settled scope custody update was pending',
    expectedEpoch: 1,
    releaseEvidenceDigest: createHash('sha256').update(`release-${childId}`).digest('hex'),
    writerBindingDigest: writerBindingFingerprint(lockBeforeRelease.writerBinding),
  });
  assert.equal((await ledger.readCheckoutOwnership(ownership)).state, 'released');

  fx.sendHooks.pi = async ({ target }) => {
    await writeFile(path.join(target, 'src/app.js'), 'export const step = 2;\n');
    return null;
  };
  const reopened = await fx.send({ agentKind: 'pi', modelId: PI.model, reopenChildId: childId,
    intentId: 'reopen-custody-successor', message: 'Continue the work', writeScope: scopeB });
  assert.notEqual(reopened.body.code, 'prior_writer_unreconciled',
    [reopened.body.error, reopened.body.code].filter(Boolean).join(' · '));
  assert.equal(reopened.ok, true,
    [reopened.body.error, reopened.body.code].filter(Boolean).join(' · '));

  // Recovery ran before the gate, so the withheld scope is published.
  const recoveredIntent = await ledger.readSendIntent(parentTaskId, 'reopen-custody-b');
  assert.equal(recoveredIntent.scopePublicationPending, false);
  assert.equal((await ledger.readCheckoutOwnership(ownership)).scopeDigest, digestB);
});

// M1: the session stays open, so the custody hold records a running previous
// status. After a host restart the prompt-free resume must settle that orphan
// through the bound-child reload instead of answering
// resume_prior_status_not_resumable.
test('a custody-hold child whose previous status was running resumes after a host restart', { timeout: 120_000 }, async t => {
  const fx = await fixture(t);
  const locksDir = path.join(fx.rootDir, 'checkout-locks');
  t.after(async () => { await chmod(locksDir, 0o700).catch(() => {}); });

  const scopeA = normalizeWriteScope({ prefixes: ['src'] });
  const scopeB = normalizeWriteScope({ prefixes: ['docs'] });

  let seq = 0;
  fx.sendHooks.deepseek = async () => ({
    turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: `restart-custody-job-${++seq}`,
    messages: [{ actor: 'agent', messageId: `restart-custody-reply-${seq}`, text: 'done' }],
  });
  const created = await fx.send({ message: 'Start writer with scope A', writeScope: scopeA,
    intentId: 'restart-custody-a' });
  assert.equal(created.ok, true, created.body.error);
  const childId = created.body.childId;
  const store = createChildTaskStore({ rootDir: fx.rootDir });
  const ledger = createChildTransferLedger({ rootDir: fx.rootDir });
  const initialChild = (await store.read({ childId })).child;
  const ownership = {
    parentTaskId: fx.selection.conversationId,
    creatorChildId: initialChild.worktree.creatorChildId ?? childId,
    worktreePath: initialChild.worktree.path,
  };

  // The session stays open while its re-scoped follow-up's custody update fails.
  fx.sendHooks.deepseek = async () => {
    await chmod(locksDir, 0o500);
    return {
      turnComplete: true, sessionClosed: false, cleanupComplete: true,
      nextJobId: `restart-custody-job-${++seq}`,
      messages: [{ actor: 'agent', messageId: `restart-custody-reply-${seq}`, text: 'done-b' }],
    };
  };
  const failedCustody = await fx.send({ childId, message: 'Rebind to B', writeScope: scopeB,
    replaceWriteScope: scopeA, intentId: 'restart-custody-b' });
  assert.equal(failedCustody.ok, false);
  assert.equal(failedCustody.body.code, 'intent-held');

  await chmod(locksDir, 0o700);
  await fx.restartWithoutReleaseRoute();

  fx.sendHooks.deepseek = async () => ({
    turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: `restart-custody-job-${++seq}`,
    messages: [{ actor: 'agent', messageId: `restart-custody-reply-${seq}`, text: 'resumed' }],
  });
  const resumed = await fx.send({ resumeChildId: childId, message: '', writeScope: null });
  assert.notEqual(resumed.body.code, 'resume_prior_status_not_resumable',
    [resumed.body.error, resumed.body.code].filter(Boolean).join(' · '));
  assert.equal(resumed.ok, true,
    [resumed.body.error, resumed.body.code].filter(Boolean).join(' · '));
  assert.equal(resumed.body.resumed, true);
  assert.equal((await ledger.readCheckoutOwnership(ownership)).activeChildId, childId);
});

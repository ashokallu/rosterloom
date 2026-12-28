// Provider-free host lifecycle and confinement tests for P0 same-checkout isolated worktree reuse
// and read-only main checkout reviewer window stability.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink, truncate } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { loadProjectCouncilDefaults } from './host-council-defaults.mjs';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { removeRecordedIsolatedWorktree } from './host-isolated-worktree.mjs';
import { captureRetainedWorktreeStateDigest, createReviewWindowTracker } from './host-checkout-reuse.mjs';
import { captureBaseline, inventoryCheckout } from './host-output-inventory.mjs';
import { DISPATCH_CAPABILITIES } from './host-release-contracts.mjs';
import { createProcReader, writerBindingFingerprint } from './host-writer-release-producer.mjs';
import { createWriterJobRegistry, writerScopeGenerationDigest } from './host-writer-scope.mjs';
import { assertReusedMountBeforeSpawn } from '../../scripts/acp/stdio-transport.mjs';

const { coreIngress } = createRequire(import.meta.url)('./host-native-origin.js');
const transferPending = DISPATCH_CAPABILITIES.targetTransfer === true ? false
  : 'same-checkout transfer awaits release, scope and stability proof';
const testWithTransfer = (name, fn) => test(name, { skip: transferPending }, fn);

// Last resort for a root its test hooks could not remove: a failing hook makes
// node:test skip the hooks after it, a crash-simulation host can write after
// its test ended, and a signal runs no hooks at all. SIGKILL cannot be covered.
const fixtureRoots = new Set();
function sweepFixtureRoots() {
  for (const root of fixtureRoots) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    catch (error) { process.stderr.write(`ACP reuse fixture cleanup failed: ${error.code ?? error.name}\n`); }
  }
}
function trackFixtureRoot(root) {
  if (fixtureRoots.size === 0) {
    process.once('exit', sweepFixtureRoots);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => {
      sweepFixtureRoots();
      process.kill(process.pid, signal);
    });
  }
  // Keep removed roots too, because a late write can recreate one.
  fixtureRoots.add(root);
}

export async function createReuseFixture(t, hostOptions = {}, options = {}) {
  const lifecycle = { root: null, host: null, beforeShutdown: [] };
  const setup = setupReuseFixture(lifecycle, hostOptions, options);
  t.after(async () => {
    // Setup may still be allocating resources when the test ends.
    await setup.catch(() => {});
    const removeRoot = async () => {
      if (lifecycle.root) await rm(lifecycle.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    };
    try {
      try {
        const outcomes = await Promise.allSettled(lifecycle.beforeShutdown.map(async (cleanup) => cleanup()));
        const errors = outcomes.filter((result) => result.status === 'rejected').map((result) => result.reason);
        if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed before host shutdown');
      } finally {
        await lifecycle.host?.shutdown();
      }
    } catch (error) {
      // A failing hook skips the rest, including the deferred removal below.
      await removeRoot().catch(() => {});
      throw error;
    }
    // Hooks run in registration order. Tests register the shutdown of a second
    // host on this state after this hook, and that shutdown would recreate the
    // root, so queue the removal behind every hook registered so far.
    t.after(removeRoot);
  });
  return setup;
}

async function setupReuseFixture(lifecycle, hostOptions, { includeDeepSeek = false, includeMcode = false, trustedCodex = false, trustedMuse = false }) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const allowedRoot = path.join(repo, 'tmp/worktrees');
  const fixtureRoot = path.resolve(process.env.ACP_REUSE_TEST_ROOT ?? allowedRoot);
  if (fixtureRoot !== allowedRoot && !fixtureRoot.startsWith(`${allowedRoot}${path.sep}`))
    throw new Error('ACP reuse fixtures must remain under the project worktree root');
  await mkdir(fixtureRoot, { recursive: true });
  const root = await mkdtemp(path.join(fixtureRoot, 'reuse-p0-test-'));
  lifecycle.root = root;
  trackFixtureRoot(root);

  const source = path.join(root, 'source');
  const rootDir = path.join(root, 'state');
  await mkdir(source, { recursive: true });
  await mkdir(path.join(source, '.codex-council'), { recursive: true });
  await mkdir(path.join(source, 'src'), { recursive: true });

  const museSeat = { agent: 'muse', model: 'muse-spark-1.3', 'reasoning-effort': 'high' };
  const piSeat = { agent: 'pi', model: 'pi-coder-1.0', 'reasoning-effort': 'high' };
  const codexSeat = { agent: 'codex-acp', model: 'gpt-6-luna', 'reasoning-effort': 'high' };
  const deepSeekSeat = { agent: 'deepseek', model: 'deepseek-flash', 'reasoning-effort': 'max' };
  const mcodeSeat = { agent: 'mcode', model: 'minimax-fixture', 'reasoning-effort': 'high' };
  const revSeat = { agent: 'agy', model: 'critic-1.0', 'reasoning-effort': 'high' };

  const councilRoles = {
    investigator: { quorum: 1, width: 1, seats: [museSeat] },
    planner: { quorum: 1, width: 1, seats: [museSeat] },
    architect: { quorum: 1, width: 1, seats: [museSeat] },
    workhorse: { quorum: 1, width: 2, seats: [museSeat, piSeat, codexSeat,
      ...(includeDeepSeek ? [deepSeekSeat] : []), ...(includeMcode ? [mcodeSeat] : [])] },
    critic: { quorum: 1, width: 1, seats: [revSeat] },
    'code-reviewer': { quorum: 1, width: 1, seats: [revSeat] }
  };
  await writeFile(
    path.join(source, '.codex-council/config.jsonc'),
    JSON.stringify({ version: 2, roles: councilRoles })
  );
  for (const name of ['principles.md', 'workhorse.md', 'critic.md', 'code-reviewer.md', 'investigator.md', 'planner.md', 'architect.md']) {
    await writeFile(path.join(source, '.codex-council', name), `# ${name}\n`);
  }
  await writeFile(path.join(source, '.gitignore'), 'tmp/\nnode_modules/\n*.ignored\n');
  await writeFile(path.join(source, 'src/app.js'), 'export const step = 0;\n');
  await writeFile(path.join(source, 'README.md'), '# Fixture\n');

  const git = (...args) =>
    execFileSync('/usr/bin/git', ['-C', source, '-c', 'core.hooksPath=/dev/null', ...args], {
      encoding: 'utf8'
    }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  const head = git('rev-parse', 'HEAD');

  const museModels = [{ id: museSeat.model, label: 'Fixture Muse', effortOptions: [{ id: 'high', label: 'High' }] }];
  const piModels = [{ id: piSeat.model, label: 'Fixture Pi', effortOptions: [{ id: 'high', label: 'High' }] }];
  const codexModels = [{ id: codexSeat.model, label: 'Fixture Codex', effortOptions: [{ id: 'high', label: 'High' }] }];
  const deepSeekModels = [{ id: deepSeekSeat.model, label: 'Fixture DeepSeek', effortOptions: [{ id: 'max', label: 'Max' }] }];
  const mcodeModels = [{ id: mcodeSeat.model, label: 'Fixture MiniMax Code', effortOptions: [{ id: 'high', label: 'High' }] }];
  const revModels = [{ id: revSeat.model, label: 'Fixture Reviewer', effortOptions: [{ id: 'high', label: 'High' }] }];

  const role = { roleId: 'fixture', admittedBy: 'fixture', evidence: 'synthetic only' };

  const museTuple = {
    kind: 'muse',
    modelId: museSeat.model,
    effortId: 'high',
    catalogRevision: createHash('sha256').update(JSON.stringify(museModels)).digest('hex'),
    runtimeRevision: 'a'.repeat(64),
    targetMode: 'isolated-worktree'
  };
  const piTuple = {
    kind: 'pi',
    modelId: piSeat.model,
    effortId: 'high',
    catalogRevision: createHash('sha256').update(JSON.stringify(piModels)).digest('hex'),
    runtimeRevision: 'c'.repeat(64),
    targetMode: 'isolated-worktree'
  };
  const codexTuple = {
    kind: 'codex-acp',
    modelId: codexSeat.model,
    effortId: 'high',
    catalogRevision: createHash('sha256').update(JSON.stringify(codexModels)).digest('hex'),
    runtimeRevision: 'e'.repeat(64),
    targetMode: 'isolated-worktree'
  };
  const deepSeekTuple = {
    kind: 'deepseek',
    modelId: deepSeekSeat.model,
    effortId: 'max',
    catalogRevision: createHash('sha256').update(JSON.stringify(deepSeekModels)).digest('hex'),
    runtimeRevision: 'f'.repeat(64),
    targetMode: 'isolated-worktree'
  };
  const mcodeTuple = {
    kind: 'mcode', modelId: mcodeSeat.model, effortId: 'high',
    catalogRevision: createHash('sha256').update(JSON.stringify(mcodeModels)).digest('hex'),
    runtimeRevision: 'b'.repeat(64), targetMode: 'isolated-worktree'
  };
  const revTuple = {
    kind: 'agy',
    modelId: revSeat.model,
    effortId: 'high',
    catalogRevision: createHash('sha256').update(JSON.stringify(revModels)).digest('hex'),
    runtimeRevision: 'd'.repeat(64),
    targetMode: 'read-only'
  };

  const adapterEligible = { muse: true, pi: true, 'codex-acp': true, agy: true,
    ...(includeDeepSeek ? { deepseek: true } : {}), ...(includeMcode ? { mcode: true } : {}) };
  const sessionHooks = {
    museCreate: null,
    museSend: null,
    piCreate: null,
    piSend: null,
    codexCreate: null,
    codexSend: null,
    deepseekCreate: null,
    deepseekSend: null,
    mcodeCreate: null,
    mcodeSend: null,
    revCreate: null,
    revSend: null
  };
  const observedSessions = [];
  const observedMounts = [];
  const promptResponseObservers = new Map();
  const promptResponseHooks = { agy: null };
  let transportRequestId = 0;
  const inventoryHooks = { before: null };

  const host = createAcpChildTaskHost({
    rootDir,
    storeFactory: createChildTaskStore,
    ...hostOptions,
    inventoryCheckout: async (...args) => {
      if (inventoryHooks.before) await inventoryHooks.before(...args);
      return inventoryCheckout(...args);
    },

  });
  lifecycle.host = host;

  function registerFixtureAdapter(kind, models, modelId, createKey, sendKey) {
    let seq = 0;
    host.registerAgentAdapter({
      kind,
      label: `Fixture ${kind}`,
      trustedHost: kind === 'codex-acp' && trustedCodex || kind === 'muse' && trustedMuse,
      trustedHostTargetModes: kind === 'codex-acp' && trustedCodex || kind === 'muse' && trustedMuse
        ? ['isolated-worktree'] : [],
        readOnlyRole: role,
      worktreeRole: kind === 'agy' ? null : role,
      readinessCheck: async () => ({
        eligible: adapterEligible[kind],
        status: adapterEligible[kind] ? 'ready' : 'revoked',
        reason: adapterEligible[kind] ? null : `${kind} runtime readiness revoked`,
        runtimeIdentityVerified: true,
        confinementVerified: true,
        expectedVersion: '1',
        installedVersion: '1',
        expectedCliVersion: '1',
        installedCliVersion: '1',
        runtimeRevision: kind === 'muse' ? museTuple.runtimeRevision :
          kind === 'pi' ? piTuple.runtimeRevision :
          kind === 'codex-acp' ? codexTuple.runtimeRevision :
          kind === 'deepseek' ? deepSeekTuple.runtimeRevision :
          kind === 'mcode' ? mcodeTuple.runtimeRevision : revTuple.runtimeRevision,
        modelOptions: models,
        modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() }
      }),
      discoverModelOptions: async () => ({ refreshed: false }),
      resolveTarget: async () => ({ target: source }),
      createSession: async (req) => {
        seq += 1;
        if (typeof req.onPromptResponse === 'function') {
          promptResponseObservers.set(req.childId, req.onPromptResponse);
        }
        observedSessions.push({ kind, phase: 'createSession', childId: req.childId, target: req.target, worktree: req.worktree });
        const custom = sessionHooks[createKey] ? await sessionHooks[createKey](req) : null;
        // A same-child Resume reuses the retained mount even when the worktree
        // record has no successor id; observe the reused-mount authority for
        // every spawn that carries a verified target so the production resume
        // path sees the same bwrap authority it records for cross-child reuse.
        assertReusedMountBeforeSpawn({ command: '/usr/bin/bwrap', args: ['--bind', req.target, '/workspace', '--'] });
        if (req.worktree?.reusedFromChildId) observedMounts.push({ kind, target: req.target });
        return {
          sessionId: `${kind}-sess-${seq}`,
          jobId: `${kind}-job-${seq}`,
          connectionId: `${kind}-conn-${seq}`,
          provider: 'fixture',
          model: modelId,
          ...(custom ?? {})
        };
      },
      resumeSession: async (req) => {
        seq += 1;
        // The host wraps a retained-checkout reopen in the reused-mount
        // authority; a resume of the same child must observe that same bwrap
        // mount before the provider session is reopened.
        if (typeof req.target === 'string')
          assertReusedMountBeforeSpawn({ command: '/usr/bin/bwrap', args: ['--bind', req.target, '/workspace', '--'] });
        observedSessions.push({ kind, phase: 'resumeSession', childId: req.childId, target: req.target });
        return {
          sessionId: req.sessionId ?? `${kind}-sess-${seq}`,
          jobId: `${kind}-job-${seq}`,
          connectionId: `${kind}-conn-${seq}`,
          provider: 'fixture',
          model: modelId,
        };
      },
      loadSession: async (req) => {
        if (typeof req.target === 'string')
          assertReusedMountBeforeSpawn({ command: '/usr/bin/bwrap', args: ['--bind', req.target, '/workspace', '--'] });
        return {
          sessionId: req.sessionId ?? `${kind}-sess-1`,
          jobId: `${kind}-job-1`,
          connectionId: `${kind}-conn-1`,
          provider: 'fixture',
          model: modelId,
        };
      },
      sendMessage: async (req) => {
        seq += 1;
        observedSessions.push({ kind, phase: 'sendMessage', childId: req.childId, target: req.target, text: req.text });
        let custom = null;
        if (sessionHooks[sendKey]) {
          custom = await sessionHooks[sendKey](req);
        }
        const terminalSummary = custom?.terminalSummary ?? {
          outcome: 'SUCCEEDED', completeness: 'COMPLETE', reason: 'END_TURN',
          stopReason: 'NORMAL_COMPLETION', cleanup: 'NOT_REQUIRED'
        };
        if (req.targetMode === 'read-only') {
          const responsePlan = typeof promptResponseHooks[kind] === 'function'
            ? await promptResponseHooks[kind](req) : {};
          const requestId = responsePlan?.requestId ?? ++transportRequestId;
          req.onLocalWrite?.({
            method: 'session/prompt',
            requestId,
            observedAt: new Date().toISOString(),
            completed: responsePlan?.writeCompleted !== false,
          });
          promptResponseObservers.get(req.childId)?.({
            schemaVersion: 1,
            requestId: responsePlan?.responseRequestId ?? requestId,
            jobId: req.jobId,
            sessionId: req.sessionId,
            responseKind: 'result',
            wireStopReason: responsePlan?.wireStopReason ?? 'end_turn',
            errorCode: null,
          });
        }
        if (custom) return custom;
        return {
          turnComplete: true,
          sessionClosed: true,
          cleanupComplete: true,
          nextJobId: `${kind}-job-${seq}`,
          messages: [{ actor: 'agent', messageId: `${kind}-msg-${seq}`, text: `${kind} completed` }],
          terminalSummary,
        };
      },
      cancel: async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] }),
      shutdown: async () => ({ confirmedEmpty: true })
    });
  }

  registerFixtureAdapter('muse', museModels, museSeat.model, 'museCreate', 'museSend');
  registerFixtureAdapter('pi', piModels, piSeat.model, 'piCreate', 'piSend');
  registerFixtureAdapter('codex-acp', codexModels, codexSeat.model, 'codexCreate', 'codexSend');
  if (includeDeepSeek)
    registerFixtureAdapter('deepseek', deepSeekModels, deepSeekSeat.model, 'deepseekCreate', 'deepseekSend');
  if (includeMcode)
    registerFixtureAdapter('mcode', mcodeModels, mcodeSeat.model, 'mcodeCreate', 'mcodeSend');
  registerFixtureAdapter('agy', revModels, revSeat.model, 'revCreate', 'revSend');

  const turnPolicy = (await loadProjectCouncilDefaults({ projectRoot: source })).turnPolicy;
  const councilPreferences = {
    version: 1,
    revision: turnPolicy.revision,
    rankWorkhorses: false,
    parallelAgents: {
      investigator: 0,
      planner: 0,
      architect: 0,
      workhorse: 2,
      critic: 1,
      'code-reviewer': 1
    }
  };
  const selection = {
    conversationId: 'parent',
    projectRoot: source,
    agentKinds: ['muse', 'pi', 'codex-acp', 'agy', ...(includeDeepSeek ? ['deepseek'] : []), ...(includeMcode ? ['mcode'] : [])],
    agentConfigs: [museTuple, piTuple, codexTuple, revTuple,
      ...(includeDeepSeek ? [deepSeekTuple] : []), ...(includeMcode ? [mcodeTuple] : [])],
    councilPreferences
  };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({
    ...selection,
    threadId: 'parent',
    turnId: 'turn',
    intentId: prepared.json.intentId
  });
  assert.equal(committed.ok, true, committed.error);

  const nativeHandlers = new Set();
  const connection = {
    hostId: 'local',
    connection: {},
    disposed: false,
    isLocalAppServerConnection: () => true,
    captureRequestLifetime: () => () => {},
    registerInternalNotificationHandler: (handler) => {
      nativeHandlers.add(handler);
      return () => nativeHandlers.delete(handler);
    },
    readThread: async () => ({ cwd: source })
  };

  let callCounter = 0;
  // A handoff consumes a recorded release. The product has no qualified
  // producer yet, so the fixture records the release the host would have
  // committed, through the same durable transition the producer uses. This keeps
  // the end-to-end tests exercising the real state machine rather than a
  // permissive shortcut.
  async function recordFixtureRelease(childId) {
    const read = await host.read({ conversationId: 'parent', childId, complete: true });
    const child = read?.json?.child;
    const worktree = child?.worktree;
    if (!worktree?.path) return;
    const creatorChildId = worktree.creatorChildId ?? childId;
    const ledger = createChildTransferLedger({ rootDir });
    const lock = await ledger.readCheckoutOwnership({ parentTaskId: 'parent', creatorChildId,
      worktreePath: worktree.path });
    if (!lock || lock.state !== 'active' || lock.activeChildId !== childId) return;
    await ledger.reconcileCheckoutLock({ parentTaskId: 'parent', creatorChildId,
      worktreePath: worktree.path, childId,
      // This is simulated release evidence, but it binds the actual checkout
      // state using the same canonical inventory as the successor.
      retainedStateDigest: await captureRetainedWorktreeStateDigest(worktree.path, worktree, inventoryCheckout),
      releaseEvidenceDigest: 'f'.repeat(64),
      writerBindingDigest: writerBindingFingerprint(lock.writerBinding),
      reason: 'fixture host release' });
  }

  async function invokeNativeSend(inputOverrides, toolName = 'acp_send_child_task') {
    const { preRecordRelease = true, originHead = head, assertCheckoutHook = null,
      assertCurrentHook = null, ...requestOverrides } = inputOverrides ?? {};
    if (requestOverrides.reopenChildId && preRecordRelease)
      await recordFixtureRelease(requestOverrides.reopenChildId);
    callCounter += 1;
    const callId = requestOverrides.sourceCallId || `call-${callCounter}`;
    const input = {
      conversationId: 'parent',
      sourceThreadId: 'parent',
      sourceTurnId: 'turn',
      sourceHostId: 'local',
      sourceCallId: callId,
      agentKind: 'muse',
      modelId: museSeat.model,
      effortId: 'high',
      message: 'Execute workhorse task',
      targetMode: 'isolated-worktree',
      councilRole: 'workhorse',
      phaseId: 'source',
      sourceRevision: head,
      ...requestOverrides
    };
    const request = {
      id: callId,
      method: 'item/tool/call',
      params: {
        namespace: 'codex_app',
        tool: toolName,
        threadId: 'parent',
        turnId: input.sourceTurnId,
        callId,
        arguments: { target_mode: input.targetMode, council_role: input.councilRole }
      }
    };
    const res = await coreIngress(connection, request, (origin) =>
      host.nativeSend(input, {
        ...origin,
        checkout: { checkoutRoot: source, head: originHead },
        assertCheckout: async () => {
          if (assertCheckoutHook) await assertCheckoutHook();
          assert.equal(git('rev-parse', 'HEAD'), originHead);
        },
        retainFollowUpTurn: async (getCommittedTurnId) => {
          origin.assertCurrent();
          await origin.assertSource?.();
          if (typeof origin.acquireFollowUpTurnLease !== 'function')
            throw Error('native follow-up turn lease is unavailable');
          const lease = origin.acquireFollowUpTurnLease(getCommittedTurnId);
          const bind = (view) => ({
            checkout: { checkoutRoot: source, head: originHead },
            assertCurrent: () => { assertCurrentHook?.(); return view.assertCurrent(); },
            assertCheckout: async () => {
              if (assertCheckoutHook) await assertCheckoutHook();
              assert.equal(git('rev-parse', 'HEAD'), originHead);
              view.assertCurrent();
            },
          });
          return Object.freeze({ ...bind(lease), release: lease.release,
            forQueuedFollowUpTurn: (turnId) => Object.freeze(bind(lease.forQueuedFollowUpTurn(turnId))) });
        },
      })
    );
    return {
      raw: res,
      ok: res.success,
      body: JSON.parse(res.contentItems[0].text)
    };
  }

  async function invokeNativeTransfer(transferId, { intentId, writeScope, preRecordRelease = true } = {}) {
    // A dispatched transfer reuses the retained checkout, so the prior writer's
    // release must be recorded first, exactly as for a reopened send. Recovery
    // tests disable this fixture-only step to exercise the host's real producer.
    const transferRecord = await createChildTransferLedger({ rootDir }).read(transferId);
    const sourceChildId = transferRecord?.manifest?.sourceChildId ?? null;
    if (sourceChildId && preRecordRelease) await recordFixtureRelease(sourceChildId);
    const callId = `transfer-${++callCounter}`;
    const params = { conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
      sourceHostId: 'local', sourceCallId: callId, transferId, intentId, writeScope };
    const request = { id: callId, method: 'item/tool/call', params: { namespace: 'codex_app',
      tool: 'acp_dispatch_child_transfer', threadId: 'parent', turnId: 'turn', callId,
      arguments: { transfer_id: transferId, ...(intentId ? { intent_id: intentId } : {}),
        ...(writeScope ? { write_scope: writeScope } : {}) } } };
    const res = await coreIngress(connection, request, (origin) => host.nativeDispatchTransfer(params, {
      ...origin, checkout: { checkoutRoot: source, head },
      assertCheckout: async () => assert.equal(git('rev-parse', 'HEAD'), head)
    }));
    return { ok: res.success, body: JSON.parse(res.contentItems[0].text) };
  }

  const fx = {
    root,
    beforeShutdown: (cleanup) => { lifecycle.beforeShutdown.push(cleanup); },
    source,
    rootDir,
    head,
    git,
    host,
    museSeat,
    piSeat,
    codexSeat,
    deepSeekSeat,
    mcodeSeat,
    revSeat,
    museTuple,
    piTuple,
    codexTuple,
    deepSeekTuple,
    revTuple,
    selection,
    adapterEligible,
    sessionHooks,
    observedSessions,
    observedMounts,
    inventoryHooks,
    connection,
    invokeNativeSend,
    notifyNative: (event) => { for (const handler of [...nativeHandlers]) handler(event); },
    invokeNativeTransfer,
    recordFixtureRelease
  };
  fx.promptResponseHooks = promptResponseHooks;
  return fx;
}

export function fixtureWriterSession(req, bootId, gateId) {
  const generation = {
    schema: 1,
    scopeId: `scope_${'1'.repeat(32)}`,
    scopeDigest: '2'.repeat(64),
    childId: req.childId,
    creatorChildId: req.worktree.creatorChildId,
    parentTaskId: 'parent',
    ownerEpoch: req.worktree.ownerEpoch,
    targetMode: 'isolated-worktree',
    targetPath: req.worktree.path,
    targetRootIdentity: req.worktree.rootIdentity,
    targetGitIdentity: req.worktree.gitIdentity,
    targetObjectsIdentity: req.worktree.objectsIdentity,
    gateId,
    grantGenerationId: req.writerScopeAuthority.generationId,
    controllerGeneration: req.writerScopeAuthority.generationId,
    helperSha256: '3'.repeat(64),
    helperPid: 4242,
    helperStartTicks: 900,
    helperNamespacePid: 3,
    namespaceDevice: '4',
    namespaceInode: '5',
    namespaceInitPid: 4243,
    namespaceInitStartTicks: 901,
    leaderPid: 4244,
    leaderStartTicks: 902,
    leaderSessionId: 4245,
    leaderProcessGroupId: 4246,
    bootId,
    observedAt: '2026-11-05T00:00:00.000Z',
  };
  const scopeDigest = writerScopeGenerationDigest(generation);
  generation.scopeId = `scope_${scopeDigest.slice(0, 32)}`;
  generation.scopeDigest = scopeDigest;
  return {
    writerScopeGeneration: generation,
    observeWriterScope: async () => ({
      schema: 1,
      scopeId: generation.scopeId,
      scopeDigest: generation.scopeDigest,
      closed: true,
      members: [],
      membershipComplete: true,
      namespaceInitPresent: false,
      scopeContinuityProven: true,
      completeScope: false,
      authoritative: false,
    }),
    releaseWriterScopeObservation: async () => ({
      ok: false,
      blockers: ['release-observation-fixture'],
      lifecycle: { closed: true, completeScope: false, authoritative: false },
    }),
  };
}

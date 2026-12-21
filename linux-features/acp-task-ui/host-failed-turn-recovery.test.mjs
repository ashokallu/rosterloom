import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import {
  PRE_DISPATCH_REFUSAL_REASONS,
  assessLinkedReplacementPrompt,
  classifyDeliveryProof,
  classifyFailedTurnRecovery,
} from './host-recovery-policy.mjs';
import { createTrustedHostRoutes, trustedWorkspaceIdentity } from './host-trusted-host-access.mjs';
import { createTrustedHostScopeManager, trustedHostBindingDigest } from './host-trusted-host-scopes.mjs';

const require = createRequire(import.meta.url);
const { acpTaskInlineFactory } = require('./patch.js');
const { rendererBridgeSource, BRIDGE_GLOBAL } = require('./host-renderer-bridge.js');

const MODELS = [{ id: 'test-model', label: 'Test model', effortOptions: [{ id: 'high', label: 'High' }] }];
const CATALOG_REV = createHash('sha256').update(JSON.stringify(MODELS)).digest('hex');
const RUNTIME_REV = 'a'.repeat(64);
const CONFIG = {
  kind: 'test-agent',
  modelId: 'test-model',
  effortId: 'high',
  catalogRevision: CATALOG_REV,
  runtimeRevision: RUNTIME_REV,
};
const ROLE = { admittedBy: 'provider-free fixture', roleId: 'fixture-role', evidence: 'unit' };

async function withTempWorkspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acp-failed-turn-recovery-'));
  execFileSync('git', ['init', '-q', root]);
  const rootDir = path.join(root, 'state');
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  return { root, rootDir };
}

function makeAdapter({
  root,
  sendMessage,
  resumeSession,
  cancel,
  trustedHost = false,
  resumeUnsupported = false,
} = {}) {
  let connSeq = 0;
  return {
    kind: 'test-agent',
    label: 'Test agent',
    admission: ROLE,
    readOnlyRole: ROLE,
    trustedHost,
    resumeUnsupported,
    readinessCheck: async () => ({
      eligible: true,
      status: 'ready',
      expectedVersion: '1',
      installedVersion: '1',
      expectedCliVersion: '1',
      installedCliVersion: '1',
      runtimeIdentityVerified: true,
      confinementVerified: true,
      runtimeRevision: RUNTIME_REV,
      modelOptions: MODELS,
      modelDiscovery: { source: 'acp-session-config', observedAt: new Date().toISOString() },
    }),
    discoverModelOptions: async () => ({ refreshed: false }),
    resolveTarget: async () => ({ target: root }),
    createSession: async () => ({
      sessionId: 'sess-1',
      connectionId: `conn-${++connSeq}`,
      jobId: `job-${connSeq}`,
      provider: 'test-agent',
      model: 'test-model',
      ...(trustedHost ? { accessMode: 'trusted-full-host' } : {}),
    }),
    ...(resumeUnsupported ? {} : {
      resumeSession: resumeSession ?? (async ({ sessionId }) => ({
        sessionId,
        connectionId: `conn-resumed-${++connSeq}`,
        jobId: `job-resumed-${connSeq}`,
        provider: 'test-agent',
        model: 'test-model',
        resumed: true,
        resumedFromSessionId: sessionId,
        ...(trustedHost ? { accessMode: 'trusted-full-host' } : {}),
      })),
    }),
    sendMessage: sendMessage ?? (async () => ({ turnComplete: true, sessionClosed: false, nextJobId: 'job-next', messages: [] })),
    cancel: cancel ?? (async ({ jobId }) => ({ cancelled: true, reconciled: true, jobId, descendants: [] })),
    shutdown: async () => ({ confirmedEmpty: true }),
  };
}

async function grantSelection(host, { conversationId = 'parent-1', root, trustedHost = false, turnId = 'turn-1', config = CONFIG }) {
  const selection = {
    conversationId,
    projectRoot: root,
    agentKinds: [config.kind],
    agentConfigs: [config],
    diagnostics: [],
    ...(trustedHost ? { trustedHost: { accessMode: 'trusted-full-host', routeId: 'test-host' } } : {}),
  };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const committed = await host.grantCommit({ ...selection, threadId: conversationId, turnId, intentId: prepared.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  return selection;
}

// ---------------------------------------------------------------------------
// 1. Policy classifier matrix: delivery proof, ownership, successor & labels
// ---------------------------------------------------------------------------

test('policy classifier distinguishes drained partial output, live idle nudge, pre-dispatch refusal, output hold, and mismatched scope', () => {
  const binding = { sessionId: 'sess-1', connectionId: 'conn-1', provider: 'test-agent', model: 'test-model' };

  // (a) Ledger-class UPDATE_BOUND_EXCEEDED with confirmed drained scope
  const ledgerChild = {
    childId: 'c-ledger',
    status: 'reconciliation-required',
    accessMode: 'trusted-full-host',
    targetMode: 'read-only',
    binding,
    recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' },
    durableOutput: { promptMessageId: 'p-1', partial: true, invalidated: false },
    messages: [
      { actor: 'user', messageId: 'p-1', text: 'analyze repository' },
      { actor: 'agent', messageId: 'a-1', text: 'partial result' },
    ],
    activity: [{ messageId: 'p-1', stage: 'failed-after-response' }],
    lastFailure: {
      promptMessageId: 'p-1',
      diagnostic: {
        outcome: 'FAILED',
        completeness: 'INCOMPLETE',
        reason: 'UPDATE_BOUND_EXCEEDED',
        sessionClosed: true,
        cleanupComplete: true,
        sessionRetained: false,
        detail: '; updates=500; replay=unsafe',
      },
    },
  };
  const ledgerDecision = classifyFailedTurnRecovery({
    child: ledgerChild,
    trustedScopeState: { exists: true, state: 'drained', sameBoot: true, hasBindingDigest: true, bindingMatches: true },
  });
  const laterPrompt = { ...ledgerChild.messages[0], messageId: 'later-unsettled-prompt' };
  const laterDecision = classifyFailedTurnRecovery({
    child: { ...ledgerChild, durableOutput: null, messages: [...ledgerChild.messages, laterPrompt] },
  });
  assert.equal(laterDecision.proof.cleanupProven, false);
  assert.equal(ledgerDecision.recoveryClass, 'bound-exceeded-partial-output');
  assert.equal(ledgerDecision.proof.cleanupProven, true);
  assert.equal(ledgerDecision.proof.partialOutput, true);
  assert.equal(ledgerDecision.proof.delivery, 'observed');
  assert.equal(ledgerDecision.proof.transport, 'closed-drained');
  assert.equal(ledgerDecision.actions.resume.allowed, true);
  assert.equal(ledgerDecision.actions.resume.label, 'Try resume');
  assert.equal(ledgerDecision.actions.closeForReplacement.allowed, true);
  assert.equal(ledgerDecision.actions.closeForReplacement.label, 'Close for replacement');
  assert.equal(ledgerDecision.actions.linkedReplacementReplay.allowed, false);
  assert.equal(ledgerDecision.actions.cancelOrCloseFence.allowed, false);

  // (b) Mismatched bindingDigest on drained OR bound scope fails closed
  for (const scopeState of ['drained', 'bound']) {
    const mismatched = classifyFailedTurnRecovery({
      child: ledgerChild,
      trustedScopeState: { exists: true, state: scopeState, sameBoot: true, hasBindingDigest: true, bindingMatches: false },
    });
    assert.equal(mismatched.recoveryClass, 'reconciliation-hold', `mismatched ${scopeState} scope must fail closed`);
    assert.equal(mismatched.proof.cleanupProven, false);
    assert.equal(mismatched.actions.resume.allowed, false);
    assert.equal(mismatched.actions.closeForReplacement.allowed, false);
    assert.equal(mismatched.actions.cancelOrCloseFence.allowed, false);
    assert.equal(mismatched.actions.linkedReplacementReplay.allowed, false);
  }

  // (c) Live idle nudge vs live uncertain delivery labels match cancel behavior
  const liveObserved = classifyFailedTurnRecovery({
    child: {
      childId: 'c-muse',
      status: 'running',
      accessMode: 'confined',
      targetMode: 'read-only',
      binding,
      messages: [{ actor: 'user', messageId: 'p-1', text: 'check' }],
      activity: [{ messageId: 'p-1', stage: 'failed-unconfirmed' }],
      lastFailure: {
        promptMessageId: 'p-1',
        diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR', sessionClosed: false, cleanupComplete: false, sessionRetained: true },
      },
    },
    liveTransportOpen: true,
    liveTransportIdle: true,
  });
  assert.equal(liveObserved.recoveryClass, 'live-idle-nudge');
  assert.equal(liveObserved.actions.followUpNudge.allowed, true);
  assert.equal(liveObserved.actions.followUpNudge.mode, 'nudge');
  assert.equal(liveObserved.actions.cancelOrCloseFence.label, 'Cancel child task');
  assert.equal(liveObserved.actions.cancelOrCloseFence.mode, 'cancel');

  const liveUncertain = classifyFailedTurnRecovery({
    child: {
      childId: 'c-uncertain-live',
      status: 'running',
      accessMode: 'confined',
      targetMode: 'read-only',
      binding,
      messages: [{ actor: 'user', messageId: 'p-1', text: 'check' }],
      activity: [{ messageId: 'p-1', stage: 'adapter-invoked' }, { messageId: 'p-1', stage: 'failed-unconfirmed' }],
      lastFailure: {
        promptMessageId: 'p-1',
        diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REQUEST_TIMEOUT', sessionClosed: false, cleanupComplete: false, sessionRetained: true },
      },
    },
    liveTransportOpen: true,
    liveTransportIdle: true,
  });
  assert.equal(liveUncertain.recoveryClass, 'uncertain-delivery-live-or-bound');
  assert.equal(liveUncertain.actions.followUpNudge.allowed, false);
  assert.equal(liveUncertain.actions.cancelOrCloseFence.label, 'Close & fence');
  assert.equal(liveUncertain.actions.cancelOrCloseFence.mode, 'close-and-fence');
  assert.equal(liveUncertain.actions.cancelOrCloseFence.grantsResumeAuthority, false);

  // (d) Pre-dispatch refusal reasons (not invoked vs invoked)
  for (const reason of ['PROMPT_PRE_WRITE_REFUSED', ...PRE_DISPATCH_REFUSAL_REASONS]) {
    const preChild = {
      childId: 'c-pre',
      status: 'reconciliation-required',
      accessMode: 'confined',
      targetMode: 'read-only',
      binding,
      recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' },
      messages: [{ actor: 'user', messageId: 'p-1', text: 'prompt' }],
      activity: [{ messageId: 'p-1', stage: 'recorded' }, { messageId: 'p-1', stage: 'failed-unconfirmed' }],
      lastFailure: {
        promptMessageId: 'p-1',
        diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason, sessionClosed: true, cleanupComplete: true, sessionRetained: false },
      },
    };
    const dec = classifyFailedTurnRecovery({ child: preChild });
    assert.equal(dec.recoveryClass, 'pre-dispatch-refusal', reason);
    assert.equal(dec.proof.delivery, 'not-dispatched', reason);
    assert.equal(dec.proof.cleanupProven, true, reason);
    assert.equal(dec.actions.closeForReplacement.allowed, true, reason);
  }
  const invokedRefusalDelivery = classifyDeliveryProof({
    messages: [{ actor: 'user', messageId: 'p-1', text: 'prompt' }],
    activity: [
      { messageId: 'p-1', stage: 'recorded' },
      { messageId: 'p-1', stage: 'adapter-invoked' },
      { messageId: 'p-1', stage: 'failed-unconfirmed' },
    ],
    lastFailure: {
      promptMessageId: 'p-1',
      diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'SESSION_PREFLIGHT_REJECTED', sessionClosed: true, cleanupComplete: true, sessionRetained: false },
    },
  });
  assert.equal(invokedRefusalDelivery, 'uncertain', 'invoked refusal must never classify as not-dispatched');

  // (e) Output hold & successor & queued delivery protections
  for (const reason of ['OUTPUT_LATE', 'POST_TERMINAL_UPDATE']) {
    const held = classifyFailedTurnRecovery({
      child: {
        ...ledgerChild,
        lastFailure: { promptMessageId: 'p-1', diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason, sessionClosed: true, cleanupComplete: true } },
      },
      trustedScopeState: { exists: true, state: 'drained', sameBoot: true, hasBindingDigest: true, bindingMatches: true },
    });
    assert.equal(held.recoveryClass, 'output-invalidated-hold', reason);
    assert.equal(held.actions.resume.allowed, false, reason);
    assert.equal(held.actions.closeForReplacement.allowed, false, reason);
    assert.equal(held.actions.linkedReplacementReplay.allowed, false, reason);
  }

  const withSuccessor = classifyFailedTurnRecovery({
    child: ledgerChild,
    trustedScopeState: { exists: true, state: 'drained', sameBoot: true, hasBindingDigest: true, bindingMatches: true },
    hasReplacementSuccessor: true,
  });
  assert.equal(withSuccessor.proof.hasSuccessor, true);
  assert.equal(withSuccessor.actions.resume.allowed, false);
  assert.equal(withSuccessor.actions.resume.reasonCode, 'successor-exists');
  assert.equal(withSuccessor.actions.closeForReplacement.allowed, false);

  const withUncertainQueue = classifyFailedTurnRecovery({
    child: ledgerChild,
    trustedScopeState: { exists: true, state: 'drained', sameBoot: true, hasBindingDigest: true, bindingMatches: true },
    followUpQueueUncertain: true,
  });
  assert.equal(withUncertainQueue.proof.queueBlocked, true);
  assert.equal(withUncertainQueue.actions.resume.allowed, false);
  assert.equal(withUncertainQueue.actions.resume.reasonCode, 'queued-delivery-uncertain');
  assert.equal(withUncertainQueue.actions.closeForReplacement.allowed, false);
});

// ---------------------------------------------------------------------------
// 2. Host entry points: confined UPDATE_BOUND_EXCEEDED -> closeFailedTurn & Try resume
// ---------------------------------------------------------------------------

test('confined UPDATE_BOUND_EXCEEDED with confirmed cleanup supports closeFailedTurn (no replay) and prompt-free Try resume', async t => {
  // Path A: verified closure for replacement
  {
    const { root, rootDir } = await withTempWorkspace(t);
    const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
    t.after(() => host.shutdown().catch(() => {}));
    host.registerAgentAdapter(makeAdapter({
      root,
      sendMessage: async () => ({
        turnComplete: false,
        sessionClosed: true,
        cleanupComplete: true,
        sessionRetained: false,
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED' },
        messages: [{ actor: 'agent', messageId: 'agent-partial', text: 'partial findings preserved' }],
      }),
    }));
    await grantSelection(host, { root });
    const sent = await host.codexSend({
      conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
      sourceHostId: 'local', sourceCallId: 'call-1', agentKind: 'test-agent',
      message: 'long scan', targetMode: 'read-only',
    });
    assert.equal(sent.ok, false);
    assert.equal(sent.status, 'reconciliation-required');
    const childId = sent.childId;

    const read = await host.read({ conversationId: 'parent-1', childId });
    assert.equal(read.ok, true);
    const rd = read.json.child.recoveryDecision;
    assert.equal(rd.recoveryClass, 'bound-exceeded-partial-output');
    assert.equal(rd.proof.cleanupProven, true);
    assert.equal(rd.proof.partialOutput, true);
    assert.equal(rd.actions.resume.allowed, true);
    assert.equal(rd.actions.closeForReplacement.allowed, true);
    assert.equal(rd.actions.linkedReplacementReplay.allowed, false);

    const inspected = await host.inspectLinkedReplacement({ conversationId: 'parent-1', childId });
    assert.equal(inspected.ok, true);
    assert.equal(inspected.json.available, false);
    assert.equal(inspected.json.code, 'replacement_prompt_observed');
    assert.equal(inspected.json.action, 'close-for-replacement');
    assert.doesNotMatch(inspected.json.reason, /cleanup is not proven/i);

    const closed = await host.closeFailedTurn({ conversationId: 'parent-1', childId });
    assert.equal(closed.ok, true, closed.error);
    assert.equal(closed.json.status, 'failed');
    assert.equal(closed.json.closedForReplacement, true);
    assert.equal(closed.json.replayAllowed, false);
    assert.equal(closed.json.recoveryDecision.actions.linkedReplacementNewPrompt.allowed, true);
    assert.equal(closed.json.recoveryDecision.actions.linkedReplacementReplay.allowed, false);

    const replayBlocked = await host.startLinkedReplacement({ conversationId: 'parent-1', childId });
    assert.equal(replayBlocked.ok, false);
    assert.equal(replayBlocked.code, 'replacement_prompt_observed');

    const stored = (await createChildTaskStore({ rootDir }).read({ childId })).child;
    assert.equal(stored.status, 'failed');
    assert.equal(stored.recoveryFence, undefined);
    assert.ok(stored.messages.some(m => m.text === 'partial findings preserved'));
  }

  // Path B: prompt-free Try resume reopens exact session without replaying prompt
  {
    const { root, rootDir } = await withTempWorkspace(t);
    const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
    t.after(() => host.shutdown().catch(() => {}));
    let prompts = 0;
    let resumes = 0;
    host.registerAgentAdapter(makeAdapter({
      root,
      sendMessage: async () => {
        prompts++;
        return {
          turnComplete: false,
          sessionClosed: true,
          cleanupComplete: true,
          sessionRetained: false,
          terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED' },
          messages: [{ actor: 'agent', messageId: 'agent-partial-2', text: 'partial output kept' }],
        };
      },
      resumeSession: async ({ sessionId }) => {
        resumes++;
        return {
          sessionId,
          connectionId: 'conn-reopened',
          jobId: 'job-reopened',
          provider: 'test-agent',
          model: 'test-model',
          resumed: true,
          resumedFromSessionId: sessionId,
        };
      },
    }));
    await grantSelection(host, { root });
    const sent = await host.codexSend({
      conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
      sourceHostId: 'local', sourceCallId: 'call-2', agentKind: 'test-agent',
      message: 'bounded scan', targetMode: 'read-only',
    });
    const childId = sent.childId;
    const resumeReq = {
      conversationId: 'parent-1', projectRoot: root, agentKind: 'test-agent',
      agentConfig: CONFIG, targetMode: 'read-only', resumeChildId: childId, message: '',
    };
    const direct = await host.commitOwnerDirectSend(resumeReq);
    assert.equal(direct.ok, true, direct.error);
    const resumed = await host.send({ ...resumeReq, ownerDirectToken: direct.json.ownerDirectToken });
    assert.equal(resumed.ok, true, resumed.error);
    assert.equal(resumed.json.resumed, true);
    assert.equal(resumed.json.promptFree, true);
    assert.equal(resumes, 1);
    assert.equal(prompts, 1, 'prompt-free resume must never replay the bound-exceeded prompt');
  }
});

// ---------------------------------------------------------------------------
// 3. Host entry points: live idle nudge vs uncertain live cancel/fence
// ---------------------------------------------------------------------------

test('live idle retained REMOTE_ERROR admits nudge and cancels cleanly, while live uncertain failure blocks nudge and fences on cancel', async t => {
  // (a) Muse-class live open idle REMOTE_ERROR
  {
    const { root, rootDir } = await withTempWorkspace(t);
    const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
    t.after(() => host.shutdown().catch(() => {}));
    const seenMessages = [];
    host.registerAgentAdapter(makeAdapter({
      root,
      sendMessage: async ({ text, message }) => {
        seenMessages.push(text ?? message);
        if (seenMessages.length === 1) {
          return {
            turnComplete: false,
            sessionClosed: false,
            cleanupComplete: false,
            sessionRetained: true,
            nextJobId: 'job-2',
            terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' },
            messages: [],
          };
        }
        return {
          turnComplete: true,
          sessionClosed: false,
          nextJobId: 'job-3',
          messages: [{ actor: 'agent', messageId: 'reply-2', text: 'nudge answered' }],
        };
      },
    }));
    await grantSelection(host, { root });
    const first = await host.codexSend({
      conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
      sourceHostId: 'local', sourceCallId: 'call-1', agentKind: 'test-agent',
      message: 'initial task', targetMode: 'read-only',
    });
    assert.equal(first.ok, false);
    assert.equal(first.status, 'running');
    const childId = first.childId;

    const listed = await host.list({ conversationId: 'parent-1' });
    assert.equal(listed.ok, true);
    const row = listed.json.children.find(c => c.childId === childId);
    assert.equal(row.liveIdleNudgeEligible, true);

    const read = await host.read({ conversationId: 'parent-1', childId });
    assert.equal(read.ok, true);
    assert.equal(read.json.child.recoveryDecision.recoveryClass, 'live-idle-nudge');
    assert.equal(read.json.child.recoveryDecision.actions.followUpNudge.allowed, true);
    assert.equal(read.json.child.recoveryDecision.actions.cancelOrCloseFence.label, 'Cancel child task');

    // Follow-up nudge succeeds on open session without replaying failed prompt
    const nudgeReq = {
      conversationId: 'parent-1', projectRoot: root, childId, agentKind: 'test-agent',
      agentConfig: CONFIG, targetMode: 'read-only', message: 'please continue from last checkpoint',
    };
    const direct = await host.commitOwnerDirectSend(nudgeReq);
    assert.equal(direct.ok, true, direct.error);
    const nudged = await host.send({ ...nudgeReq, ownerDirectToken: direct.json.ownerDirectToken });
    assert.equal(nudged.ok, true, nudged.error);
    assert.equal(seenMessages.length, 2);
    assert.equal(seenMessages[1], 'please continue from last checkpoint');
    assert.ok(!String(seenMessages[1]).includes('initial task'));

    // Cancel after live idle returns cancelled (matching Cancel child task)
    const cancelled = await host.cancel({ conversationId: 'parent-1', childId });
    assert.equal(cancelled.ok, true, cancelled.error);
    assert.equal(cancelled.json.status, 'cancelled');
    assert.equal(cancelled.json.resumeAuthorized, false);
  }

  // (b) Live running session with uncertain delivery blocks follow-up and fences on cancel
  {
    const { root, rootDir } = await withTempWorkspace(t);
    const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
    t.after(() => host.shutdown().catch(() => {}));
    host.registerAgentAdapter(makeAdapter({
      root,
      sendMessage: async () => ({
        turnComplete: false,
        sessionClosed: false,
        cleanupComplete: false,
        sessionRetained: true,
        nextJobId: 'job-2',
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REQUEST_TIMEOUT' },
        messages: [],
      }),
    }));
    await grantSelection(host, { root });
    const first = await host.codexSend({
      conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
      sourceHostId: 'local', sourceCallId: 'call-1', agentKind: 'test-agent',
      message: 'timed out prompt', targetMode: 'read-only',
    });
    assert.equal(first.status, 'running');
    const childId = first.childId;

    const read = await host.read({ conversationId: 'parent-1', childId });
    assert.equal(read.json.child.recoveryDecision.recoveryClass, 'uncertain-delivery-live-or-bound');
    assert.equal(read.json.child.recoveryDecision.actions.followUpNudge.allowed, false);
    assert.equal(read.json.child.recoveryDecision.actions.cancelOrCloseFence.label, 'Close & fence');

    const blockedReq = {
      conversationId: 'parent-1', projectRoot: root, childId, agentKind: 'test-agent',
      agentConfig: CONFIG, targetMode: 'read-only', message: 'unsafe nudge',
    };
    const direct = await host.commitOwnerDirectSend(blockedReq);
    assert.equal(direct.ok, true, direct.error);
    const blocked = await host.send({ ...blockedReq, ownerDirectToken: direct.json.ownerDirectToken });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'prior_delivery_uncertain');

    // Close & fence must keep the child fenced (reconciliation-required) with resumeAuthorized: false
    const fenced = await host.cancel({ conversationId: 'parent-1', childId });
    assert.equal(fenced.ok, true, fenced.error);
    assert.equal(fenced.json.status, 'reconciliation-required');
    assert.equal(fenced.json.closedAndFenced, true);
    assert.equal(fenced.json.transportDrained, true);
    assert.equal(fenced.json.resumeAuthorized, false);
  }
});

// ---------------------------------------------------------------------------
// 4. Host entry points: pre-dispatch refusal, output hold, successor protection
// ---------------------------------------------------------------------------

test('pre-dispatch refusal settles for replay, output hold refuses closure, and successor blocks closure', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({ root, resumeUnsupported: false }));
  await grantSelection(host, { root });

  // (a) Pre-dispatch refusal (SESSION_PREFLIGHT_REJECTED, never invoked, closed & drained)
  const pre = await store.create({
    parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'read-only',
    target: root, projectRoot: root, modelId: 'test-model', effortId: 'high',
    catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: 'never dispatched prompt',
  });
  await store.setBinding({ childId: pre.childId, sessionId: 'sess-pre', connectionId: 'conn-pre', provider: 'test-agent', model: 'test-model' });
  await store.recordActivity({ childId: pre.childId, messageId: pre.messageId, stage: 'failed-unconfirmed' });
  await store.appendEvidence({
    childId: pre.childId, kind: 'turn-failure', promptMessageId: pre.messageId, jobId: 'job-pre',
    diagnostic: {
      outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'SESSION_PREFLIGHT_REJECTED',
      sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '',
    },
  });
  await store.fenceInProcessReconciliation({ childId: pre.childId });

  const preRead = await host.read({ conversationId: 'parent-1', childId: pre.childId });
  assert.equal(preRead.json.child.recoveryDecision.recoveryClass, 'pre-dispatch-refusal');
  assert.equal(preRead.json.child.recoveryDecision.proof.delivery, 'not-dispatched');
  assert.equal(preRead.json.child.recoveryDecision.actions.closeForReplacement.allowed, true);

  const preClosed = await host.closeFailedTurn({ conversationId: 'parent-1', childId: pre.childId });
  assert.equal(preClosed.ok, true, preClosed.error);
  assert.equal(preClosed.json.status, 'failed');
  assert.equal(preClosed.json.replayAllowed, true);
  assert.equal(preClosed.json.recoveryDecision.actions.linkedReplacementReplay.allowed, true);

  const preInspect = await host.inspectLinkedReplacement({ conversationId: 'parent-1', childId: pre.childId });
  assert.equal(preInspect.ok, true);
  assert.equal(preInspect.json.available, false);
  assert.equal(preInspect.json.code, 'replacement_resume_available', 'resumable pre-dispatch session points to resume first');

  // (b) Output hold refuses closeFailedTurn
  const outHeld = await store.create({
    parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'read-only',
    target: root, projectRoot: root, modelId: 'test-model', effortId: 'high',
    catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: 'late output prompt',
  });
  await store.setBinding({ childId: outHeld.childId, sessionId: 'sess-out', connectionId: 'conn-out', provider: 'test-agent', model: 'test-model' });
  await store.appendEvidence({
    childId: outHeld.childId, kind: 'turn-failure', promptMessageId: outHeld.messageId, jobId: 'job-out',
    diagnostic: {
      outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'OUTPUT_LATE',
      sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '',
    },
  });
  await store.fenceInProcessReconciliation({ childId: outHeld.childId });

  const outRead = await host.read({ conversationId: 'parent-1', childId: outHeld.childId });
  assert.equal(outRead.json.child.recoveryDecision.recoveryClass, 'output-invalidated-hold');
  assert.equal(outRead.json.child.recoveryDecision.actions.closeForReplacement.allowed, false);
  const outClose = await host.closeFailedTurn({ conversationId: 'parent-1', childId: outHeld.childId });
  assert.equal(outClose.ok, false);
  assert.equal(outClose.code, 'output_reconciliation_required');

  // (c) Existing replacement successor blocks closeFailedTurn and resume
  const orig = await store.create({
    parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'read-only',
    target: root, projectRoot: root, modelId: 'test-model', effortId: 'high',
    catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: 'already replaced',
  });
  await store.setBinding({ childId: orig.childId, sessionId: 'sess-orig', connectionId: 'conn-orig', provider: 'test-agent', model: 'test-model' });
  await store.appendEvidence({
    childId: orig.childId, kind: 'turn-failure', promptMessageId: orig.messageId, jobId: 'job-orig',
    diagnostic: {
      outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED',
      sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '',
    },
  });
  await store.fenceInProcessReconciliation({ childId: orig.childId });
  await store.create({
    parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'read-only',
    target: root, projectRoot: root, modelId: 'test-model', effortId: 'high',
    catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: 'replacement',
    reopenedFromChildId: orig.childId,
  });

  const succRead = await host.read({ conversationId: 'parent-1', childId: orig.childId });
  assert.equal(succRead.json.child.recoveryDecision.proof.hasSuccessor, true);
  assert.equal(succRead.json.child.recoveryDecision.actions.resume.allowed, false);
  assert.equal(succRead.json.child.recoveryDecision.actions.closeForReplacement.allowed, false);
  const succClose = await host.closeFailedTurn({ conversationId: 'parent-1', childId: orig.childId });
  assert.equal(succClose.ok, false);
  assert.equal(succClose.code, 'successor_exists');
});

// ---------------------------------------------------------------------------
// 5. Host entry points: trusted-full-host scope binding match, mismatch & Close & fence
// ---------------------------------------------------------------------------

test('trusted-full-host scope verifies exact binding on Close & fence, fails closed on mismatch, and allows owner Try resume after grant ends', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const scopes = await createTrustedHostScopeManager({ rootDir });
  if (!scopes) {
    t.skip('systemd user manager unavailable');
    return;
  }
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', {
    routeId: 'test-host',
    runtimeDigest: 'b'.repeat(64),
    runtimeDescriptor: { runtimeDigest: 'b'.repeat(64) },
    accessModes: ['trusted-full-host'],
    launchReady: true,
  });
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({
    rootDir,
    storeFactory: createChildTaskStore,
    trustedHostRoutes: routes,
    trustedHostScopes: scopes,
  });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({ root, trustedHost: true }));

  async function createHeldTrustedChild(suffix, attachBindingVal) {
    const c = await store.create({
      parentTaskId: 'parent-th', agentKind: 'test-agent', targetMode: 'read-only', accessMode: 'trusted-full-host',
      target: root, projectRoot: root, trustedWorkspaceIdentity: trustedWorkspaceIdentity(root),
      trustedHostRouteId: 'test-host', modelId: 'test-model', effortId: 'high',
      catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: `trusted host work ${suffix}`,
    });
    const binding = { sessionId: `sess-th-${suffix}`, connectionId: `conn-th-${suffix}`, provider: 'test-agent', model: 'test-model' };
    await store.setBinding({ childId: c.childId, ...binding });
    await store.appendEvidence({
      childId: c.childId, kind: 'turn-failure', promptMessageId: c.messageId, jobId: `job-th-${suffix}`,
      diagnostic: {
        outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED',
        sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '',
      },
    });
    await store.fenceInProcessReconciliation({ childId: c.childId });
    const scope = await scopes.prepare(c.childId);
    await scopes.markSpawnPossible(scope);
    const proc = spawn(scope.run, [...scope.args, process.execPath, '-e', 'setInterval(()=>{},1000)'], {
      env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore',
    });
    t.after(async () => {
      try { proc.kill('SIGKILL'); } catch {}
      try { await scopes.recover(c.childId); } catch {}
    });
    await scopes.bind(scope, proc.pid);
    await scopes.attachBinding(c.childId, attachBindingVal(binding));
    return { child: c, binding };
  }

  // (a) Foreign binding attached to bound scope -> must fail closed on read & cancel
  const mismatched = await createHeldTrustedChild('mismatch', b => ({ ...b, connectionId: 'foreign-conn' }));
  const mismatchRead = await host.read({ conversationId: 'parent-th', childId: mismatched.child.childId });
  assert.equal(mismatchRead.json.child.recoveryDecision.recoveryClass, 'reconciliation-hold');
  assert.equal(mismatchRead.json.child.recoveryDecision.actions.cancelOrCloseFence.allowed, false);
  const mismatchCancel = await host.cancel({ conversationId: 'parent-th', childId: mismatched.child.childId });
  assert.equal(mismatchCancel.ok, false);
  assert.equal(mismatchCancel.code, 'scope_binding_mismatch');

  // (b) Exact matching binding on bound scope -> Close & fence drains and keeps fenced; closeFailedTurn blocked while bound
  const matched = await createHeldTrustedChild('match', b => b);
  const child = matched.child;
  const boundRead = await host.read({ conversationId: 'parent-th', childId: child.childId });
  assert.equal(boundRead.json.child.recoveryDecision.recoveryClass, 'uncertain-delivery-live-or-bound');
  assert.equal(boundRead.json.child.recoveryDecision.actions.cancelOrCloseFence.allowed, true);
  assert.equal(boundRead.json.child.recoveryDecision.actions.cancelOrCloseFence.label, 'Close & fence');
  assert.equal(boundRead.json.child.recoveryDecision.actions.closeForReplacement.allowed, false);

  const closeWhileBound = await host.closeFailedTurn({ conversationId: 'parent-th', childId: child.childId });
  assert.equal(closeWhileBound.ok, false);
  assert.equal(closeWhileBound.code, 'transport_bound');

  // Close & fence drains the exact matching scope and keeps session fenced (resumeAuthorized: false)
  const fenced = await host.cancel({ conversationId: 'parent-th', childId: child.childId });
  assert.equal(fenced.ok, true, fenced.error);
  assert.equal(fenced.json.status, 'reconciliation-required');
  assert.equal(fenced.json.closedAndFenced, true);
  assert.equal(fenced.json.transportDrained, true);
  assert.equal(fenced.json.resumeAuthorized, false);

  // (c) A revoked in-process Codex turn grant selects no trusted-host route.
  // The host refuses the owner prompt-free resume, so the shared decision must
  // refuse it too; Close for replacement stays available. The test must pass
  // the exact grant identity, otherwise revokeGrant fails and the old
  // assertion passed against a still-active grant.
  await grantSelection(host, { conversationId: 'parent-th', root, trustedHost: true, turnId: 'turn-ended' });
  const revoked = await host.revokeGrant({ conversationId: 'parent-th', threadId: 'parent-th', turnId: 'turn-ended' });
  assert.equal(revoked.ok, true, revoked.error);

  const drainedRead = await host.read({ conversationId: 'parent-th', childId: child.childId });
  const rd = drainedRead.json.child.recoveryDecision;
  assert.equal(rd.recoveryClass, 'bound-exceeded-partial-output');
  assert.equal(rd.proof.cleanupProven, true);
  assert.equal(rd.proof.authorityMatches, false);
  assert.equal(rd.proof.ownerResumeBlocked, true);
  assert.equal(rd.actions.resume.allowed, false, 'a revoked trusted grant cannot mint owner resume authority');
  assert.equal(rd.actions.resume.reasonCode, 'authority-mismatch');
  assert.equal(rd.actions.closeForReplacement.allowed, true);

  // The decision is honest: the host entry point refuses the same resume.
  const resumeReq = {
    conversationId: 'parent-th', projectRoot: root, agentKind: 'test-agent',
    agentConfig: CONFIG, targetMode: 'read-only', resumeChildId: child.childId, message: '',
  };
  const preResume = await host.commitOwnerDirectSend(resumeReq);
  assert.equal(preResume.ok, false);
  assert.equal(preResume.code, 'resume_tuple_mismatch');

  const settled = await host.closeFailedTurn({ conversationId: 'parent-th', childId: child.childId });
  assert.equal(settled.ok, true, settled.error);
  assert.equal(settled.json.status, 'failed');
  assert.equal(settled.json.replayAllowed, false);

  // A fresh host has no in-process grant: the saved trusted session is still
  // resumable through owner-resume authority, and the displayed action is
  // actionable at the commit entry point rather than a dead Try resume.
  const freshHost = createAcpChildTaskHost({
    rootDir, storeFactory: createChildTaskStore, trustedHostRoutes: routes, trustedHostScopes: scopes,
  });
  t.after(() => freshHost.shutdown().catch(() => {}));
  freshHost.registerAgentAdapter(makeAdapter({ root, trustedHost: true }));
  const freshRead = await freshHost.read({ conversationId: 'parent-th', childId: child.childId });
  const freshDecision = freshRead.json.child.recoveryDecision;
  assert.equal(freshDecision.proof.authorityMatches, true);
  assert.equal(freshDecision.proof.ownerResumeBlocked, false);
  assert.equal(freshDecision.actions.resume.allowed, true);
  const freshCommit = await freshHost.commitOwnerDirectSend(resumeReq);
  assert.equal(freshCommit.ok, true, freshCommit.error);
});

// ---------------------------------------------------------------------------
// 6. Renderer bridge sanitizer & UI action-label agreement
// ---------------------------------------------------------------------------

test('host-renderer-bridge sanitizes recoveryDecision, enforces grantsResumeAuthority=false, and exposes closeFailedTurn/cancel fields', async () => {
  const invoked = [];
  const win = {};
  const ipcRenderer = {
    invoke: async (channel, payload) => {
      invoked.push({ channel, payload });
      if (channel.endsWith('-read')) {
        return {
          ok: true,
          json: {
            child: {
              childId: 'c-1',
              status: 'reconciliation-required',
              recoveryDecision: {
                schema: 1,
                recoveryClass: 'bound-exceeded-partial-output',
                summary: 'Drained',
                proof: {
                  delivery: 'observed', transport: 'closed-drained', cleanupProven: true,
                  partialOutput: true, outputInvalidated: false, checkoutReady: true,
                  hasSuccessor: false, queueBlocked: false, authorityMatches: true,
                },
                actions: {
                  followUpNudge: { allowed: false, reasonCode: 'session-closed', reason: 'Closed', mode: 'blocked' },
                  resume: { allowed: true, reasonCode: 'prompt-free-resume-ready', reason: 'Resume', label: 'Try resume', manualOnly: true },
                  cancelOrCloseFence: { allowed: false, reasonCode: 'already-drained', reason: 'Drained', label: 'Close & fence', mode: 'blocked', grantsResumeAuthority: true },
                  closeForReplacement: { allowed: true, reasonCode: 'ready-to-close', reason: 'Close', label: 'Close for replacement' },
                  linkedReplacementReplay: { allowed: false, reasonCode: 'partial-output-replay-blocked', reason: 'Blocked' },
                  linkedReplacementNewPrompt: { allowed: false, reasonCode: 'requires-verified-closure', reason: 'Close first', requiresCloseFirst: true },
                },
              },
            },
          },
        };
      }
      if (channel.endsWith('-close-failed-turn')) {
        return { ok: true, json: { childId: 'c-1', status: 'failed', closedForReplacement: true, replayAllowed: false, partialOutputPreserved: true } };
      }
      if (channel.endsWith('-cancel')) {
        return { ok: true, json: { childId: 'c-1', status: 'reconciliation-required', cancelled: false, closedAndFenced: true, transportDrained: true, resumeAuthorized: true } };
      }
      return { ok: false, error: 'unexpected route' };
    },
  };
  const reqFn = (id) => ({
    post: async (channel, payload) => {
      invoked.push({ channel, payload });
      return ipcRenderer.invoke(channel, payload);
    },
  });
  reqFn.e = async () => {};
  const src = rendererBridgeSource({
    requireName: '__req__',
    requestModuleId: 'mod-1',
    requestChunkId: 1,
    requestExportName: 'post',
    initialEnabledForTests: true,
  });
  const ctx = {
    window: win, globalThis: win, __req__: reqFn,
    Promise, Object, Array, Set, Map, Number, String, Boolean, JSON, Math, Date, RegExp, Error,
    setTimeout, clearTimeout,
    Event: class { constructor(t) { this.type = t; } },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
  };
  win.addEventListener = () => {};
  win.removeEventListener = () => {};
  win.dispatchEvent = () => {};
  vm.runInNewContext(src, ctx);
  const bridge = win[BRIDGE_GLOBAL];
  assert.ok(bridge);

  const read = await bridge.read({ conversationId: 'parent-1', childId: 'c-1' });
  assert.equal(read.child.recoveryDecision.recoveryClass, 'bound-exceeded-partial-output');
  assert.equal(read.child.recoveryDecision.actions.cancelOrCloseFence.grantsResumeAuthority, false, 'sanitizer must force grantsResumeAuthority=false');

  const closed = await bridge.closeFailedTurn({ conversationId: 'parent-1', childId: 'c-1' });
  assert.equal(closed.closedForReplacement, true);
  assert.equal(closed.status, 'failed');
  assert.equal(closed.partialOutputPreserved, true);

  const cancelled = await bridge.cancel({ conversationId: 'parent-1', childId: 'c-1' });
  assert.equal(cancelled.closedAndFenced, true);
  assert.equal(cancelled.transportDrained, true);
  assert.equal(cancelled.resumeAuthorized, false, 'bridge cancel must always return resumeAuthorized=false');
});

test('renderer task-inline action buttons, badges, and guidance agree with backend recoveryDecision across all recovery states', async () => {
  // Lightweight DOM stub matching activity-panel.test.js
  class El {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {};
      this.isConnected = false; this.value = ''; this._text = ''; this.id = ''; this.open = true;
      this.disabled = false; this.hidden = false; this.checked = false;
      this.style = {}; this.dataset = {}; this.title = '';
    }
    set textContent(v) { this._text = String(v ?? ''); this.children = []; }
    get textContent() { return this._text + this.children.map(n => n.textContent).join(''); }
    setAttribute(k, v) { this.attributes[k] = v; }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); }
    removeAttribute(k) { delete this.attributes[k]; }
    get options() { return this.children.filter(c => c.tagName === 'option'); }
    appendChild(c) { c.remove?.(); c.parentNode = this; c.isConnected = true; this.children.push(c); return c; }
    append(...cs) { cs.forEach(c => this.appendChild(c)); }
    insertBefore(c, b) { c.remove?.(); c.parentNode = this; c.isConnected = true; const i = this.children.indexOf(b); this.children.splice(i < 0 ? this.children.length : i, 0, c); return c; }
    remove() { if (this.parentNode) this.parentNode.removeChild(this); }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; c.isConnected = false; return c; }
    replaceChildren(...cs) { this._text = ''; this.children = []; this.append(...cs); }
    addEventListener(n, cb) { this.listeners[n] = cb; }
    removeEventListener(n) { delete this.listeners[n]; }
    querySelector(tag) { return find(this, n => n.tagName === tag); }
    querySelectorAll(tag) { return findAll(this, n => !tag || n.tagName === tag); }
    matches() { return false; }
    contains(t) { return this === t || this.children.some(n => n.contains?.(t)); }
    focus() {}
    select() {}
    scrollIntoView() {}
    fire(name) { this.listeners[name]?.({ currentTarget: this, target: this }); }
  }
  const findAll = (root, pred, out = []) => {
    for (const c of root.children || []) {
      if (c.tagName && pred(c)) out.push(c);
      findAll(c, pred, out);
    }
    return out;
  };
  const find = (root, pred) => findAll(root, pred)[0] ?? null;
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const flush = async (n = 20) => { for (let i = 0; i < n; i++) await tick(); };

  async function mountScenario({ item, detail, inspectReplacement = null, onCloseFailedTurn = null }) {
    const body = new El('body'); body.isConnected = true;
    const mount = new El('div'); body.appendChild(mount);
    const document = {
      visibilityState: 'visible', activeElement: null, body,
      addEventListener() {}, removeEventListener() {},
      createElement: tag => new El(tag),
      createTextNode: textContent => ({ textContent }),
    };
    const closeCalls = [];
    const bridge = {
      acpEnabled: true,
      hasSend: true, hasList: true, hasRead: true, hasCancel: true,
      agents: [{ kind: 'test-agent', label: 'Test agent', eligible: true, status: 'ready', runtimeRevision: RUNTIME_REV, modelOptions: MODELS }],
      eligibleAgents: [{ kind: 'test-agent', label: 'Test agent', eligible: true, status: 'ready', runtimeRevision: RUNTIME_REV, modelOptions: MODELS }],
      list: async () => ({ storedOnly: false, children: [item] }),
      read: async () => ({ child: detail }),
      send: async () => ({ childId: item.childId, status: 'running' }),
      cancel: async () => ({ childId: item.childId, status: 'reconciliation-required', closedAndFenced: true, transportDrained: true, resumeAuthorized: false }),
      closeFailedTurn: async (payload) => {
        closeCalls.push(payload);
        return onCloseFailedTurn ? onCloseFailedTurn(payload) : { childId: payload.childId, status: 'failed', closedForReplacement: true, replayAllowed: false, partialOutputPreserved: true };
      },
      inspectLinkedReplacement: async () => inspectReplacement ?? {
        available: false, blocked: true, code: 'replacement_prompt_observed',
        reason: 'Partial output observed; replay blocked.', action: 'close-for-replacement', recoveryLabel: 'Close for replacement',
      },
      startLinkedReplacement: async () => ({ error: 'blocked' }),
    };
    const context = {
      document,
      [BRIDGE_GLOBAL]: bridge,
      __codexLinuxAcpTurnPicker: {
        getSelection: () => null, getProjectRoot: () => null,
        openHomePicker: () => false, getSelectedAgentKinds: () => ['test-agent'],
      },
      Promise, Object, Array, Set, Map, Number, String, Boolean, JSON, Math, Date, RegExp, Error,
      setTimeout, clearTimeout,
      setInterval: () => 0, clearInterval: () => {},
      Event: class { constructor(type) { this.type = type; } },
      CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
      MutationObserver: class { observe() {} disconnect() {} },
    };
    const factory = vm.runInNewContext(`(${acpTaskInlineFactory.toString()})()`, context);
    const props = factory.Entry({
      jsx: (_, p) => p,
      conversationId: 'task-ui',
      entries: [{ turn: { turnId: 'turn-1', status: 'completed' } }],
    });
    props.ref(mount);
    const unmount = () => { props.ref(null); mount.isConnected = false; body.children = []; };
    await flush(25);
    if (!find(mount, n => n.hasAttribute('data-acp-session-actions'))) {
      const showClosed = find(mount, n => n.tagName === 'button' && /^Show closed \/ unavailable/.test(n.textContent));
      if (showClosed) { showClosed.fire('click'); await flush(15); }
    }
    const actionsEl = find(mount, n => n.hasAttribute('data-acp-session-actions'));
    const card = actionsEl ? actionsEl.parentNode : null;
    assert.ok(card, `card for ${item.childId} must render`);
    card.open = true;
    card.fire('toggle');
    await flush(30);
    const cancelZone = find(card, n => n.hasAttribute('data-acp-cancel-zone'));
    const followupDetails = find(card, n => n.hasAttribute('data-acp-followup-details'));
    return {
      mount, card, closeCalls, unmount,
      // The cancel zone also carries the interrupt control, so the cancel
      // action is selected by what it is and not by its position in the zone.
      cancelBtn: cancelZone ? find(cancelZone, n => n.tagName === 'button' && !n.hasAttribute('data-acp-action-interrupt')) : null,
      sendBtn: followupDetails ? find(followupDetails, n => n.tagName === 'button') : null,
    };
  }

  const baseBinding = { sessionId: 'sess-ui', connectionId: 'conn-ui', provider: 'test-agent', model: 'test-model' };

  // (1) Confirmed drained UPDATE_BOUND_EXCEEDED: badge, Try resume, Close for replacement, Replacement unavailable
  {
    const child = {
      childId: 'c-ui-ledger', parentTaskId: 'task-ui', agentKind: 'test-agent', targetMode: 'read-only',
      accessMode: 'trusted-full-host', status: 'reconciliation-required', modelId: 'test-model', effortId: 'high',
      originTurnId: 'turn-1', turnIds: ['turn-1'], turnStatus: 'failed', needsAttention: true,
      binding: baseBinding, recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' },
      durableOutput: { promptMessageId: 'p-1', partial: true, invalidated: false },
      messages: [{ actor: 'user', messageId: 'p-1', text: 'scan' }, { actor: 'agent', messageId: 'a-1', text: 'partial' }],
      activity: [{ messageId: 'p-1', stage: 'failed-after-response' }],
      lastFailure: {
        promptMessageId: 'p-1',
        diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED', sessionClosed: true, cleanupComplete: true, sessionRetained: false },
      },
    };
    const decision = classifyFailedTurnRecovery({
      child,
      trustedScopeState: { exists: true, state: 'drained', sameBoot: true, hasBindingDigest: true, bindingMatches: true },
    });
    const ui = await mountScenario({
      item: { ...child, recoveryDecision: decision },
      detail: { ...child, recoveryDecision: decision },
    });
    try {
      assert.match(ui.card.textContent, /failed turn · closed & drained/, 'drained failed turn must not display session retained badge');
      const resumeBtn = find(ui.card, n => n.hasAttribute('data-acp-action-resume'));
      const closeBtn = find(ui.card, n => n.hasAttribute('data-acp-action-close-for-replacement'));
      const cancelBtn = ui.cancelBtn;
      const startRepBtn = find(ui.card, n => n.hasAttribute('data-acp-action-start-replacement'));
      assert.equal(resumeBtn.disabled, false);
      assert.equal(resumeBtn.textContent, 'Try resume');
      assert.equal(closeBtn.hidden, false);
      assert.equal(closeBtn.disabled, false);
      assert.equal(closeBtn.textContent, 'Close for replacement');
      assert.equal(cancelBtn.hidden, true);
      assert.equal(startRepBtn.disabled, true);
      assert.equal(startRepBtn.textContent, 'Replacement unavailable');

      closeBtn.fire('click');
      await flush(25);
      assert.equal(ui.closeCalls.length, 1);
      assert.equal(ui.closeCalls[0].childId, 'c-ui-ledger');
    } finally { ui.unmount?.(); }
  }

  // (2) Live open idle REMOTE_ERROR (Muse): Send follow-up / nudge + Cancel child task
  {
    const child = {
      childId: 'c-ui-muse', parentTaskId: 'task-ui', agentKind: 'test-agent', targetMode: 'read-only',
      accessMode: 'confined', status: 'running', activityState: 'idle', modelId: 'test-model', effortId: 'high',
      catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV,
      originTurnId: 'turn-1', turnIds: ['turn-1'], turnStatus: 'failed', needsAttention: true, liveIdleNudgeEligible: true,
      binding: baseBinding,
      progress: { kind: 'status', status: 'idle', title: 'Agent turn failed: REMOTE_ERROR; session open for follow-up' },
      messages: [{ actor: 'user', messageId: 'p-1', text: 'task' }],
      activity: [{ messageId: 'p-1', stage: 'failed-unconfirmed' }],
      lastFailure: {
        promptMessageId: 'p-1',
        diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR', sessionClosed: false, cleanupComplete: false, sessionRetained: true },
      },
    };
    const decision = classifyFailedTurnRecovery({ child, liveTransportOpen: true, liveTransportIdle: true });
    const ui = await mountScenario({
      item: { ...child, recoveryDecision: decision },
      detail: { ...child, recoveryDecision: decision },
    });
    try {
      const sendBtn = ui.sendBtn;
      const draft = find(ui.card, n => n.tagName === 'textarea');
      const cancelBtn = ui.cancelBtn;
      assert.equal(sendBtn.textContent, 'Send follow-up / nudge');
      assert.equal(draft.disabled, false);
      draft.value = 'continue';
      draft.fire('input');
      await flush(5);
      assert.equal(sendBtn.disabled, false);
      assert.equal(cancelBtn.hidden, false);
      assert.equal(cancelBtn.textContent, 'Cancel child task');
    } finally { ui.unmount?.(); }
  }

  // (3) Bound scope under reconciliation-required: Close & fence visible, Try resume disabled, Close for replacement hidden
  {
    const child = {
      childId: 'c-ui-bound', parentTaskId: 'task-ui', agentKind: 'test-agent', targetMode: 'read-only',
      accessMode: 'trusted-full-host', status: 'reconciliation-required', modelId: 'test-model', effortId: 'high',
      originTurnId: 'turn-1', turnIds: ['turn-1'], binding: baseBinding,
      recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' },
      messages: [{ actor: 'user', messageId: 'p-1', text: 'bound task' }],
      activity: [{ messageId: 'p-1', stage: 'adapter-invoked' }, { messageId: 'p-1', stage: 'failed-unconfirmed' }],
      lastFailure: {
        promptMessageId: 'p-1',
        diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'ADAPTER_REJECTED', sessionClosed: false, cleanupComplete: false, sessionRetained: false },
      },
    };
    const decision = classifyFailedTurnRecovery({
      child,
      trustedScopeState: { exists: true, state: 'bound', sameBoot: true, hasBindingDigest: true, bindingMatches: true },
    });
    const ui = await mountScenario({
      item: { ...child, recoveryDecision: decision },
      detail: { ...child, recoveryDecision: decision },
    });
    try {
      const cancelBtn = ui.cancelBtn;
      const resumeBtn = find(ui.card, n => n.hasAttribute('data-acp-action-resume'));
      const closeBtn = find(ui.card, n => n.hasAttribute('data-acp-action-close-for-replacement'));
      assert.equal(cancelBtn.hidden, false);
      assert.equal(cancelBtn.disabled, false);
      assert.equal(cancelBtn.textContent, 'Close & fence');
      assert.equal(resumeBtn.disabled, true);
      assert.equal(resumeBtn.textContent, 'Try resume');
      assert.equal(closeBtn.hidden, true);
    } finally { ui.unmount?.(); }
  }

  // (4) Drained partial output when resume is unsupported: sendReason must not invite Try resume
  {
    const child = {
      childId: 'c-ui-noresume', parentTaskId: 'task-ui', agentKind: 'test-agent', targetMode: 'read-only',
      accessMode: 'confined', status: 'reconciliation-required', modelId: 'test-model', effortId: 'high',
      originTurnId: 'turn-1', turnIds: ['turn-1'], binding: baseBinding,
      recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' },
      messages: [{ actor: 'user', messageId: 'p-1', text: 'scan' }, { actor: 'agent', messageId: 'a-1', text: 'partial' }],
      activity: [{ messageId: 'p-1', stage: 'failed-after-response' }],
      lastFailure: {
        promptMessageId: 'p-1',
        diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED', sessionClosed: true, cleanupComplete: true, sessionRetained: false },
      },
    };
    const decision = classifyFailedTurnRecovery({ child, adapterResumeSupported: false });
    const ui = await mountScenario({
      item: { ...child, recoveryDecision: decision },
      detail: { ...child, recoveryDecision: decision },
    });
    try {
      const resumeBtn = find(ui.card, n => n.hasAttribute('data-acp-action-resume'));
      const closeBtn = find(ui.card, n => n.hasAttribute('data-acp-action-close-for-replacement'));
      assert.equal(resumeBtn.disabled, true);
      assert.equal(closeBtn.hidden, false);
      assert.equal(closeBtn.disabled, false);
      assert.doesNotMatch(ui.card.textContent, /Use Try resume \(prompt-free\)/);
      assert.match(ui.card.textContent, /Use Close for replacement to unlock a new-prompt replacement/);
    } finally { ui.unmount?.(); }
  }
});

// ---------------------------------------------------------------------------
// 7. Host entry points: exact authorization parity for prompt-free resume
// ---------------------------------------------------------------------------

test('a pending owner submission blocks prompt-free Try resume in the decision and at the host entry point', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  let prompts = 0;
  host.registerAgentAdapter(makeAdapter({
    root,
    sendMessage: async () => {
      prompts += 1;
      return {
        turnComplete: false, sessionClosed: true, cleanupComplete: true, sessionRetained: false,
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED' },
        messages: [{ actor: 'agent', messageId: 'agent-partial-pending', text: 'partial pending findings' }],
      };
    },
    resumeSession: async ({ sessionId }) => ({
      sessionId, connectionId: 'conn-pending-resume', jobId: 'job-pending-resume',
      provider: 'test-agent', model: 'test-model', resumed: true, resumedFromSessionId: sessionId,
    }),
  }));
  await grantSelection(host, { root });
  const sent = await host.codexSend({
    conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
    sourceHostId: 'local', sourceCallId: 'call-pending', agentKind: 'test-agent',
    message: 'long scan', targetMode: 'read-only',
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.status, 'reconciliation-required');
  const childId = sent.childId;

  const baseline = await host.read({ conversationId: 'parent-1', childId });
  assert.equal(baseline.json.child.recoveryDecision.actions.resume.allowed, true);

  // A prepared but uncommitted owner submission owns the next turn.
  const selection = {
    conversationId: 'parent-1', projectRoot: root, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [],
  };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const pendingDecision = (await host.read({ conversationId: 'parent-1', childId })).json.child.recoveryDecision;
  assert.equal(pendingDecision.proof.authorityMatches, false);
  assert.equal(pendingDecision.proof.ownerResumeBlocked, true);
  assert.equal(pendingDecision.actions.resume.allowed, false);
  assert.equal(pendingDecision.actions.resume.reasonCode, 'authority-mismatch');

  const resumeReq = {
    conversationId: 'parent-1', projectRoot: root, agentKind: 'test-agent',
    agentConfig: CONFIG, targetMode: 'read-only', resumeChildId: childId, message: '',
  };
  const blocked = await host.commitOwnerDirectSend(resumeReq);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'resume_owner_access_unavailable');

  assert.equal((await host.abortGrant({ intentId: prepared.json.intentId })).ok, true);
  assert.equal((await host.read({ conversationId: 'parent-1', childId }))
    .json.child.recoveryDecision.actions.resume.allowed, true);

  const direct = await host.commitOwnerDirectSend(resumeReq);
  assert.equal(direct.ok, true, direct.error);
  const resumed = await host.send({ ...resumeReq, ownerDirectToken: direct.json.ownerDirectToken });
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(resumed.json.promptFree, true);
  assert.equal(prompts, 1, 'prompt-free resume must never replay the failed prompt');
});

// ---------------------------------------------------------------------------
// 8. Host entry points: replacement repair authorization and scope custody
// ---------------------------------------------------------------------------

test('linked-replacement inspection is read-only and the owner action repairs only after authorization', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({ root, resumeUnsupported: true }));
  await grantSelection(host, { root });

  const pre = await store.create({
    parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'read-only',
    target: root, projectRoot: root, modelId: 'test-model', effortId: 'high',
    catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: 'never dispatched prompt',
  });
  await store.setBinding({ childId: pre.childId, sessionId: 'sess-pre-inspect', connectionId: 'conn-pre-inspect', provider: 'test-agent', model: 'test-model' });
  await store.recordActivity({ childId: pre.childId, messageId: pre.messageId, stage: 'failed-unconfirmed' });
  await store.appendEvidence({
    childId: pre.childId, kind: 'turn-failure', promptMessageId: pre.messageId, jobId: 'job-pre-inspect',
    diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'SESSION_PREFLIGHT_REJECTED',
      sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '' },
  });
  await store.fenceInProcessReconciliation({ childId: pre.childId });
  const before = (await store.read({ childId: pre.childId })).child;

  const inspected = await host.inspectLinkedReplacement({ conversationId: 'parent-1', childId: pre.childId });
  assert.equal(inspected.ok, true, inspected.error);
  assert.equal(inspected.json.available, false);
  assert.equal(inspected.json.requiresRepair, true);
  assert.equal(inspected.json.action, 'close-for-replacement');
  const afterInspect = (await store.read({ childId: pre.childId })).child;
  assert.equal(afterInspect.status, 'reconciliation-required', 'inspection must not settle the predecessor');
  assert.equal(afterInspect.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
  assert.equal(afterInspect.historyHead.seq, before.historyHead.seq, 'inspection must not append journal frames');

  const started = await host.startLinkedReplacement({ conversationId: 'parent-1', childId: pre.childId, idempotencyKey: 'repair-authorized-1' });
  assert.equal(started.ok, true, started.error);
  assert.equal(started.json.reopenedFromChildId, pre.childId);
  assert.equal((await store.read({ childId: pre.childId })).child.status, 'failed', 'the owner action performs the verified repair');
});

test('a refused replacement or an unverifiable scope never stops a live trusted-host process', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const scopes = await createTrustedHostScopeManager({ rootDir });
  if (!scopes) {
    t.skip('systemd user manager unavailable');
    return;
  }
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', {
    routeId: 'test-host', runtimeDigest: 'b'.repeat(64),
    runtimeDescriptor: { runtimeDigest: 'b'.repeat(64) },
    accessModes: ['trusted-full-host'], launchReady: true,
  });
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, trustedHostRoutes: routes, trustedHostScopes: scopes });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({ root, trustedHost: true }));

  async function heldTrustedChild(suffix, { reason, fenceReason = null } = {}) {
    const c = await store.create({
      parentTaskId: 'parent-th', agentKind: 'test-agent', targetMode: 'read-only', accessMode: 'trusted-full-host',
      target: root, projectRoot: root, trustedWorkspaceIdentity: trustedWorkspaceIdentity(root),
      trustedHostRouteId: 'test-host', modelId: 'test-model', effortId: 'high',
      catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: `trusted host work ${suffix}`,
    });
    const binding = { sessionId: `sess-th-${suffix}`, connectionId: `conn-th-${suffix}`, provider: 'test-agent', model: 'test-model' };
    await store.setBinding({ childId: c.childId, ...binding });
    await store.appendEvidence({
      childId: c.childId, kind: 'turn-failure', promptMessageId: c.messageId, jobId: `job-th-${suffix}`,
      diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason,
        sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '' },
    });
    await store.fenceInProcessReconciliation({ childId: c.childId, ...(fenceReason ? { reason: fenceReason } : {}) });
    const scope = await scopes.prepare(c.childId);
    await scopes.markSpawnPossible(scope);
    const proc = spawn(scope.run, [...scope.args, process.execPath, '-e', 'setInterval(()=>{},1000)'], {
      env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore',
    });
    t.after(async () => {
      try { proc.kill('SIGKILL'); } catch {}
      try { await scopes.recover(c.childId); } catch {}
    });
    await scopes.bind(scope, proc.pid);
    await scopes.attachBinding(c.childId, binding);
    return { child: c, binding };
  }

  // (a) A refused linked replacement must not drain the live bound scope.
  const observed = await heldTrustedChild('observed-replacement', { reason: 'UPDATE_BOUND_EXCEEDED' });
  const replacement = await host.startLinkedReplacement({
    conversationId: 'parent-th', childId: observed.child.childId, idempotencyKey: 'scope-no-drain-1',
  });
  assert.equal(replacement.ok, false);
  assert.equal(replacement.code, 'replacement_transport_bound');
  assert.equal((await scopes.inspectState(observed.child.childId)).state, 'bound',
    'a refused replacement must not stop the live scope');
  assert.equal((await store.read({ childId: observed.child.childId })).child.status, 'reconciliation-required');

  // (b) An unreadable scope inspection must fail verified closure closed
  // instead of draining the live scope through a fallback proof.
  const cleanupHeld = await heldTrustedChild('unreadable-close', {
    reason: 'UPDATE_BOUND_EXCEEDED', fenceReason: 'TRUSTED_HOST_SCOPE_CLEANUP',
  });
  const brokenScopes = Object.freeze({
    ...scopes,
    inspectState: async () => Object.freeze({
      exists: false, state: null, sameBoot: false, hasBindingDigest: false, bindingMatches: null, unreadable: true,
    }),
  });
  const brokenHost = createAcpChildTaskHost({
    rootDir, storeFactory: createChildTaskStore, trustedHostRoutes: routes, trustedHostScopes: brokenScopes,
  });
  t.after(() => brokenHost.shutdown().catch(() => {}));
  brokenHost.registerAgentAdapter(makeAdapter({ root, trustedHost: true }));
  const refusedClose = await brokenHost.closeFailedTurn({ conversationId: 'parent-th', childId: cleanupHeld.child.childId });
  assert.equal(refusedClose.ok, false);
  assert.equal(refusedClose.code, 'transport_bound');
  assert.equal((await scopes.inspectState(cleanupHeld.child.childId)).state, 'bound',
    'an unverifiable scope must not be drained by verified closure');
  assert.equal((await store.read({ childId: cleanupHeld.child.childId })).child.status, 'reconciliation-required');
});

// ---------------------------------------------------------------------------
// 9. Host entry points: cancel partial-output settlement and fencing
// ---------------------------------------------------------------------------

test('cancel re-reads a settlement that lands while it waits and keeps the retained failure fenced', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  let releaseSend;
  let enteredPrompt;
  const promptEntered = new Promise(resolve => { enteredPrompt = resolve; });
  const sendGate = new Promise(resolve => { releaseSend = resolve; });
  host.registerAgentAdapter(makeAdapter({
    root,
    sendMessage: async () => {
      enteredPrompt();
      await sendGate;
      return {
        turnComplete: false, sessionClosed: false, cleanupComplete: false, sessionRetained: true,
        nextJobId: 'job-retained-cancel',
        terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REQUEST_TIMEOUT' },
        messages: [],
      };
    },
    cancel: async ({ jobId }) => {
      releaseSend();
      return { cancelled: true, reconciled: true, jobId, descendants: [] };
    },
  }));
  await grantSelection(host, { root });
  const pendingSend = host.codexSend({
    conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
    sourceHostId: 'local', sourceCallId: 'call-cancel-race', agentKind: 'test-agent',
    message: 'timed out prompt', targetMode: 'read-only',
  });
  await promptEntered;
  let childId = null;
  for (let i = 0; i < 400 && childId === null; i++) {
    const rows = (await store.list({ parentTaskId: 'parent-1' }).catch(() => null))?.children ?? [];
    childId = rows[0]?.childId ?? null;
    if (childId === null) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(childId, 'the live child is registered before the prompt settles');
  const cancelled = await host.cancel({ conversationId: 'parent-1', childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  assert.equal(cancelled.json.status, 'reconciliation-required');
  assert.equal(cancelled.json.closedAndFenced, true);
  assert.equal(cancelled.json.resumeAuthorized, false);
  const durable = (await store.read({ childId })).child;
  assert.equal(durable.lastFailure?.diagnostic?.reason, 'REQUEST_TIMEOUT');
  assert.equal(durable.status, 'reconciliation-required', 'a late retained failure must not be overwritten by cancelled');
  const decision = (await host.read({ conversationId: 'parent-1', childId })).json.child.recoveryDecision;
  assert.equal(decision.actions.followUpNudge.allowed, false);
  const settledSend = await pendingSend;
  assert.equal(settledSend.ok, false);
});

test('Close & fence never settles a read-only child that still carries a durable recovery fence', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({
    root,
    sendMessage: async () => ({
      turnComplete: true, sessionClosed: false, nextJobId: 'job-fenced-cancel',
      messages: [{ actor: 'agent', messageId: 'reply-fenced-cancel', text: 'completed' }],
    }),
  }));
  await grantSelection(host, { root });
  const sent = await host.codexSend({
    conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
    sourceHostId: 'local', sourceCallId: 'call-fenced-cancel', agentKind: 'test-agent',
    message: 'finish this', targetMode: 'read-only',
  });
  assert.equal(sent.ok, true, sent.error);
  const childId = sent.json?.childId ?? sent.childId;
  await store.fenceInProcessReconciliation({ childId });
  const read = await host.read({ conversationId: 'parent-1', childId });
  assert.equal(read.json.child.recoveryDecision.actions.cancelOrCloseFence.allowed, true);
  assert.equal(read.json.child.recoveryDecision.actions.cancelOrCloseFence.label, 'Close & fence');

  const cancelled = await host.cancel({ conversationId: 'parent-1', childId });
  assert.equal(cancelled.ok, true, cancelled.error);
  assert.equal(cancelled.json.status, 'reconciliation-required');
  assert.equal(cancelled.json.closedAndFenced, true);
  assert.equal(cancelled.json.resumeAuthorized, false);
  const durable = (await store.read({ childId })).child;
  assert.equal(durable.status, 'reconciliation-required');
  assert.equal(durable.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION',
    'the durable fence must survive the cancel, not be projected onto a cancelled row');
});

test('Close & fence drains and durably fences an orphaned running trusted-host session', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const scopes = await createTrustedHostScopeManager({ rootDir });
  if (!scopes) {
    t.skip('systemd user manager unavailable');
    return;
  }
  const routes = createTrustedHostRoutes();
  routes.register('test-agent', {
    routeId: 'test-host', runtimeDigest: 'b'.repeat(64),
    runtimeDescriptor: { runtimeDigest: 'b'.repeat(64) },
    accessModes: ['trusted-full-host'], launchReady: true,
  });
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, trustedHostRoutes: routes, trustedHostScopes: scopes });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({ root, trustedHost: true }));

  const c = await store.create({
    parentTaskId: 'parent-orphan', agentKind: 'test-agent', targetMode: 'read-only', accessMode: 'trusted-full-host',
    target: root, projectRoot: root, trustedWorkspaceIdentity: trustedWorkspaceIdentity(root),
    trustedHostRouteId: 'test-host', modelId: 'test-model', effortId: 'high',
    catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: 'orphaned trusted work',
  });
  const binding = { sessionId: 'sess-th-orphan', connectionId: 'conn-th-orphan', provider: 'test-agent', model: 'test-model' };
  await store.setBinding({ childId: c.childId, ...binding });
  await store.setStatus({ childId: c.childId, status: 'running' });
  const scope = await scopes.prepare(c.childId);
  await scopes.markSpawnPossible(scope);
  const proc = spawn(scope.run, [...scope.args, process.execPath, '-e', 'setInterval(()=>{},1000)'], {
    env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore',
  });
  t.after(async () => {
    try { proc.kill('SIGKILL'); } catch {}
    try { await scopes.recover(c.childId); } catch {}
  });
  await scopes.bind(scope, proc.pid);
  await scopes.attachBinding(c.childId, binding);

  const read = await host.read({ conversationId: 'parent-orphan', childId: c.childId });
  const action = read.json.child.recoveryDecision.actions.cancelOrCloseFence;
  assert.equal(action.allowed, true, JSON.stringify(read.json.child.recoveryDecision.actions));
  assert.equal(action.label, 'Close & fence');

  const fenced = await host.cancel({ conversationId: 'parent-orphan', childId: c.childId });
  assert.equal(fenced.ok, true, fenced.error);
  assert.equal(fenced.json.status, 'reconciliation-required');
  assert.equal(fenced.json.closedAndFenced, true);
  assert.equal(fenced.json.transportDrained, true);
  assert.equal(fenced.json.resumeAuthorized, false);
  assert.equal((await scopes.inspectState(c.childId)).state, 'drained');
  const durable = (await store.read({ childId: c.childId })).child;
  assert.equal(durable.status, 'reconciliation-required');
  assert.equal(durable.recoveryFence?.reason, 'TRUSTED_HOST_SCOPE_CLEANUP',
    'the drained orphan must carry a durable cleanup fence');

  const closed = await host.closeFailedTurn({ conversationId: 'parent-orphan', childId: c.childId });
  assert.equal(closed.ok, true, closed.error);
  assert.equal(closed.json.status, 'failed');
});

// ---------------------------------------------------------------------------
// 10. Host entry points: checkout custody and partial-output settlement
// ---------------------------------------------------------------------------

test('current-branch checkout custody is released only for provably pre-write failures', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({ root }));
  await grantSelection(host, { root });

  async function seedWriter(suffix, { reason, failedStage }) {
    const checkout = path.join(root, `checkout-${suffix}`);
    await mkdir(checkout, { recursive: true });
    const c = await store.create({
      parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'current-branch',
      target: checkout, projectRoot: checkout, modelId: 'test-model', effortId: 'high',
      catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: `checkout writer ${suffix}`,
    });
    await store.setBinding({ childId: c.childId, sessionId: `sess-custody-${suffix}`, connectionId: `conn-custody-${suffix}`, provider: 'test-agent', model: 'test-model' });
    await store.setStatus({ childId: c.childId, status: 'running' });
    await store.recordActivity({ childId: c.childId, messageId: c.messageId, stage: failedStage,
      ...(failedStage === 'failed-unconfirmed' && reason === 'PROMPT_PRE_WRITE_REFUSED' ? { prelaunchInterrupted: true } : {}) });
    await store.appendEvidence({
      childId: c.childId, kind: 'turn-failure', promptMessageId: c.messageId, jobId: `job-custody-${suffix}`,
      diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason,
        sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '' },
    });
    await store.fenceInProcessReconciliation({ childId: c.childId });
    return c;
  }

  // Unsafe writer: observed delivery with unreconciled checkout effects keeps
  // its reconciliation hold and refuses verified closure.
  const unsafe = await seedWriter('observed', { reason: 'UPDATE_BOUND_EXCEEDED', failedStage: 'failed-unconfirmed' });
  const unsafeRead = (await host.read({ conversationId: 'parent-1', childId: unsafe.childId })).json.child;
  assert.equal(unsafeRead.recoveryDecision.proof.checkoutWriteEffectsUnreconciled, true);
  assert.equal(unsafeRead.recoveryDecision.actions.closeForReplacement.allowed, false);
  assert.equal(unsafeRead.recoveryDecision.actions.resume.allowed, false);
  assert.equal(unsafeRead.recoveryDecision.actions.resume.reasonCode, 'checkout-write-effects-unreconciled');
  const refused = await host.closeFailedTurn({ conversationId: 'parent-1', childId: unsafe.childId });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'checkout_write_effects_unreconciled');
  assert.equal((await store.read({ childId: unsafe.childId })).child.status, 'reconciliation-required');
  // Concurrent writers may share the current checkout, so the hold is the
  // durable proof rather than an exclusive reservation: the unreconciled
  // write effects survive the refused closure and still refuse resume.
  const heldRead = (await host.read({ conversationId: 'parent-1', childId: unsafe.childId })).json.child;
  assert.equal(heldRead.recoveryDecision.proof.checkoutWriteEffectsUnreconciled, true,
    'an unreconciled checkout keeps its reconciliation hold after a refused closure');
  assert.equal(heldRead.recoveryDecision.actions.resume.allowed, false,
    'a held writer still refuses resume while its write effects are unreconciled');

  // Safe writer: a provably pre-write failure may settle and release custody.
  const safe = await seedWriter('prewrite', { reason: 'PROMPT_PRE_WRITE_REFUSED', failedStage: 'failed-unconfirmed' });
  const safeRead = (await host.read({ conversationId: 'parent-1', childId: safe.childId })).json.child;
  assert.equal(safeRead.recoveryDecision.proof.checkoutWriteEffectsUnreconciled, false);
  const closed = await host.closeFailedTurn({ conversationId: 'parent-1', childId: safe.childId });
  assert.equal(closed.ok, true, closed.error);
  assert.equal(closed.json.status, 'failed');
  const settled = (await store.read({ childId: safe.childId })).child;
  assert.equal(settled.status, 'failed', 'a provably pre-write failure releases the reconciliation hold');
  const settledRead = (await host.read({ conversationId: 'parent-1', childId: safe.childId })).json.child;
  assert.notEqual(settledRead.recoveryDecision?.proof?.checkoutWriteEffectsUnreconciled, true,
    'the settled writer no longer holds unreconciled checkout effects');
});

test('store settlement uses durable output, accepts pre-dispatch proof, and refuses an unsafe pre-write title', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const store = createChildTaskStore({ rootDir });
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({ root }));
  await grantSelection(host, { root });

  // (a) A partial durable output proves observation; settlement must not
  // claim the prompt was never sent.
  const partial = await store.create({
    parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'read-only',
    target: root, projectRoot: root, modelId: 'test-model', effortId: 'high',
    catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: 'pre-write refused with partial output',
  });
  await store.setBinding({ childId: partial.childId, sessionId: 'sess-partial-out', connectionId: 'conn-partial-out', provider: 'test-agent', model: 'test-model' });
  const partialText = 'partial findings retained';
  await store.appendEvidence({ childId: partial.childId, kind: 'chunk', promptMessageId: partial.messageId, jobId: 'job-partial-out',
    fragments: [{ ordinal: 0, text: partialText, sha256: createHash('sha256').update(partialText).digest('hex') }] });
  await store.appendEvidence({ childId: partial.childId, kind: 'turn-failure', promptMessageId: partial.messageId, jobId: 'job-partial-out',
    diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'PROMPT_PRE_WRITE_REFUSED',
      sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '' } });
  await store.fenceInProcessReconciliation({ childId: partial.childId });
  const partialRead = (await host.read({ conversationId: 'parent-1', childId: partial.childId })).json.child;
  assert.equal(partialRead.recoveryDecision.proof.partialOutput, true);
  const closedPartial = await host.closeFailedTurn({ conversationId: 'parent-1', childId: partial.childId });
  assert.equal(closedPartial.ok, true, closedPartial.error);
  const storedPartial = (await store.read({ childId: partial.childId })).child;
  assert.equal(storedPartial.status, 'failed');
  assert.notEqual(storedPartial.progress?.title, 'Session stopped; previous message was not sent');
  assert.match(storedPartial.progress?.title ?? '', /verified cleanup/i);
  assert.equal(storedPartial.durableOutput?.partial, true);

  // (b) A prelaunch-interrupted failure carrying a terminal reason that is not
  // in the manual settlement list is accepted through explicit pre-dispatch
  // proof instead of failing the store as corrupt.
  const prelaunch = await store.create({
    parentTaskId: 'parent-1', agentKind: 'test-agent', targetMode: 'read-only',
    target: root, projectRoot: root, modelId: 'test-model', effortId: 'high',
    catalogRevision: CATALOG_REV, runtimeRevision: RUNTIME_REV, actor: 'user', text: 'prelaunch interrupted prompt',
  });
  await store.setBinding({ childId: prelaunch.childId, sessionId: 'sess-prelaunch', connectionId: 'conn-prelaunch', provider: 'test-agent', model: 'test-model' });
  await store.recordActivity({ childId: prelaunch.childId, messageId: prelaunch.messageId, stage: 'failed-unconfirmed', prelaunchInterrupted: true });
  await store.appendEvidence({ childId: prelaunch.childId, kind: 'turn-failure', promptMessageId: prelaunch.messageId, jobId: 'job-prelaunch',
    diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'PROMPT_FAILED',
      sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '' } });
  await store.fenceInProcessReconciliation({ childId: prelaunch.childId });
  const closedPrelaunch = await host.closeFailedTurn({ conversationId: 'parent-1', childId: prelaunch.childId });
  assert.equal(closedPrelaunch.ok, true, closedPrelaunch.error);
  const storedPrelaunch = (await store.read({ childId: prelaunch.childId })).child;
  assert.equal(storedPrelaunch.status, 'failed');
  assert.equal(storedPrelaunch.lastFailure?.diagnostic?.reason, 'PROMPT_FAILED');
});

test('a retained post-invocation failure is never advertised as live-idle nudge eligible', async t => {
  await verifyRetainedNudgeBlocked(t, 'SESSION_PREFLIGHT_REJECTED');
});

test('an unproved RPC failure blocks a nudge in both live and stored recovery', async t => {
  await verifyRetainedNudgeBlocked(t, 'REMOTE_ERROR', { rpc: { completion: 'unproved' } });
});

async function verifyRetainedNudgeBlocked(t, reason, failureSignals) {
  const { root, rootDir } = await withTempWorkspace(t);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  let prompts = 0;
  host.registerAgentAdapter(makeAdapter({
    root,
    sendMessage: async () => {
      prompts += 1;
      return {
        turnComplete: false, sessionClosed: false, cleanupComplete: false, sessionRetained: true,
        nextJobId: 'job-retained-nudge',
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason },
      failureSignals,
        messages: [],
      };
    },
  }));
  await grantSelection(host, { root });
  const first = await host.codexSend({
    conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
    sourceHostId: 'local', sourceCallId: 'call-retained-nudge', agentKind: 'test-agent',
    message: 'invoked prompt', targetMode: 'read-only',
  });
  assert.equal(first.ok, false);
  assert.equal(first.status, 'running');
  const childId = first.childId;
  assert.equal(prompts, 1);

  const listed = await host.list({ conversationId: 'parent-1' });
  const row = listed.json.children.find(child => child.childId === childId);
  assert.ok(row);
  assert.notEqual(row.liveIdleNudgeEligible, true,
    'a post-invocation failure must not be advertised as safe for a live nudge');
  const decision = (await host.read({ conversationId: 'parent-1', childId })).json.child.recoveryDecision;
  assert.equal(decision.actions.followUpNudge.allowed, false);
}

test('list nudge eligibility follows current authority even when delivery is observed', async t => {
  const { root, rootDir } = await withTempWorkspace(t);
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore });
  t.after(() => host.shutdown().catch(() => {}));
  host.registerAgentAdapter(makeAdapter({
    root,
    sendMessage: async () => ({
      turnComplete: false, sessionClosed: false, cleanupComplete: false, sessionRetained: true,
      nextJobId: 'job-authority-nudge',
      terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR' },
      messages: [{ actor: 'agent', messageId: 'reply-authority-nudge', text: 'provider answered before failing' }],
    }),
  }));
  await grantSelection(host, { root });
  const first = await host.codexSend({
    conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1',
    sourceHostId: 'local', sourceCallId: 'call-authority-nudge', agentKind: 'test-agent',
    message: 'provider error prompt', targetMode: 'read-only',
  });
  assert.equal(first.ok, false);
  assert.equal(first.status, 'running');
  const childId = first.childId;

  const eligible = (await host.list({ conversationId: 'parent-1' })).json.children
    .find(child => child.childId === childId);
  assert.equal(eligible.liveIdleNudgeEligible, true);
  assert.equal((await host.read({ conversationId: 'parent-1', childId }))
    .json.child.recoveryDecision.actions.followUpNudge.allowed, true);

  // A pending owner submission revokes the list's nudge advertisement through
  // the same authority preview the decision uses.
  const selection = {
    conversationId: 'parent-1', projectRoot: root, agentKinds: ['test-agent'],
    agentConfigs: [CONFIG], diagnostics: [],
  };
  const prepared = await host.prepareGrant(selection);
  assert.equal(prepared.ok, true, prepared.error);
  const blockedRow = (await host.list({ conversationId: 'parent-1' })).json.children
    .find(child => child.childId === childId);
  assert.notEqual(blockedRow.liveIdleNudgeEligible, true);
  const blockedDecision = (await host.read({ conversationId: 'parent-1', childId })).json.child.recoveryDecision;
  assert.equal(blockedDecision.actions.followUpNudge.allowed, false);
  assert.equal(blockedDecision.actions.followUpNudge.reasonCode, 'authority-mismatch');
  assert.equal((await host.abortGrant({ intentId: prepared.json.intentId })).ok, true);
  const unblockedRow = (await host.list({ conversationId: 'parent-1' })).json.children
    .find(child => child.childId === childId);
  assert.equal(unblockedRow.liveIdleNudgeEligible, true);
});

// ---------------------------------------------------------------------------
// Antigravity Neon: reconnect the same provider session, then retry once
// ---------------------------------------------------------------------------
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const confirmedStop = jobId => ({ cancelled: true, reconciled: true, jobId, descendants: [] });

// `calls` lists provider contact in order: create, prompt:N, close, resume:ID.
async function recoveryFollowUpFixture(t, { kind = 'agy', modelId = 'gemini-4-neon',
  firstTurnEmpty = false, followUp, followUpClosed = false, partialReply = false, transportLost = false, close, resume,
  resumedSessionId = 'sess-1' } = {}) {
  const { root, rootDir } = await withTempWorkspace(t);
  const waiting = [];
  const clock = { now: () => Date.now(), random: () => 0,
    schedule(fn, delay) { const item = { fn, delay }; waiting.push(item); return item; },
    cancel(item) { const index = waiting.indexOf(item); if (index >= 0) waiting.splice(index, 1); } };
  const host = createAcpChildTaskHost({ rootDir, storeFactory: createChildTaskStore, automaticResumeClock: clock });
  t.after(() => host.shutdown().catch(() => {}));
  const calls = [];
  const texts = [];
  const base = makeAdapter({ root });
  const modelOptions = [{ id: modelId, label: modelId, effortOptions: [{ id: 'high', label: 'High' }] }];
  const config = { ...CONFIG, kind, modelId,
    catalogRevision: createHash('sha256').update(JSON.stringify(modelOptions)).digest('hex') };
  const opened = (sessionId, connectionId, jobId) =>
    ({ sessionId, connectionId, jobId, provider: 'agy', model: 'gemini-4-neon' });
  host.registerAgentAdapter({
    ...base,
    kind,
    label: 'Recovery fixture',
    readinessCheck: async () => ({ ...await base.readinessCheck(), modelOptions, catalogRevision: config.catalogRevision }),
    createSession: async () => { calls.push('create'); return opened('sess-1', 'conn-1', 'job-1'); },
    resumeSession: async ({ sessionId }) => {
      calls.push(`resume:${sessionId}`);
      if (resume) await resume();
      return { ...opened(resumedSessionId, 'conn-2', 'job-resumed'), resumed: true, resumedFromSessionId: sessionId };
    },
    sendMessage: async ({ text, message }) => {
      texts.push(text ?? message);
      const turn = texts.length;
      calls.push(`prompt:${turn}`);
      if (turn === 1 && !firstTurnEmpty) {
        return { turnComplete: true, sessionClosed: false, nextJobId: 'job-after-1',
          messages: [{ actor: 'agent', messageId: 'reply-1', text: 'initial answer' }] };
      }
      if (turn === 2 && followUp) await followUp();
      if (turn === 2 && transportLost)
        return { turnComplete: false, sessionClosed: true, cleanupComplete: transportLost !== 'unproven',
          messages: [], terminalSummary: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'TRANSPORT_LOST' } };
      if (turn === 2 && partialReply) {
        return { turnComplete: false, sessionRetained: true, sessionClosed: false,
          nextJobId: 'job-after-partial',
          messages: [{ actor: 'agent', messageId: 'partial-neon-reply', text: 'A partial reply before the error.' }],
          terminalSummary: { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'REMOTE_ERROR',
            ...(partialReply === 'unproved' ? { failure: { completion: 'unproved' } } : {}) } };
      }
      const terminalSummary = { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'EMPTY_RESULT',
        stopReason: 'NORMAL_COMPLETION' };
      if (turn === 2 && followUpClosed)
        return { turnComplete: false, sessionClosed: true, cleanupComplete: followUpClosed !== 'unproven',
          messages: [], terminalSummary };
      return { turnComplete: false, sessionRetained: true, sessionClosed: false, cleanupComplete: false,
        nextJobId: `job-after-${turn}`, messages: [], terminalSummary };
    },
    cancel: async ({ jobId }) => {
      calls.push('close');
      return close ? close(jobId) : confirmedStop(jobId);
    },
  });
  const selection = await grantSelection(host, { root, config });
  let callSequence = 0;
  const send = extra => host.codexSend({
    conversationId: 'parent-1', sourceThreadId: 'parent-1', sourceTurnId: 'turn-1', sourceHostId: 'local',
    sourceCallId: `call-${++callSequence}`, agentKind: kind, targetMode: 'read-only', completion: 'settled',
    ...extra,
  });
  const first = await send({ message: 'initial task' });
  assert.equal(first.ok, !firstTurnEmpty);
  const childId = firstTurnEmpty ? first.childId : first.json.childId;
  const bound = { conversationId: 'parent-1', childId };
  const recovery = async () => {
    const read = await host.read(bound);
    return read.json?.automaticResume ?? read.json?.child?.automaticResume;
  };
  // Assertion messages carry only the bounded recovery code.
  const reason = async () => {
    const value = (await recovery())?.reason;
    return /^[a-z0-9_-]{1,60}$/.test(value ?? '') ? value : 'no-recovery-reason';
  };
  const readChild = async () => (await createChildTaskStore({ rootDir }).read({ childId })).child;
  return { host, calls, texts, waiting, send, childId, bound, selection, recovery, reason, readChild };
}

test('Neon follow-up recovery waits for settlement, then retries once on the same provider session', async t => {
  const promptStarted = deferred();
  const promptRelease = deferred();
  const closeStarted = deferred();
  const closeRelease = deferred();
  const fx = await recoveryFollowUpFixture(t, {
    followUp: async () => { promptStarted.resolve(); await promptRelease.promise; },
    close: async jobId => { closeStarted.resolve(); await closeRelease.promise; return confirmedStop(jobId); },
  });
  const followUp = fx.send({ childId: fx.childId, message: 'follow-up request' });
  await promptStarted.promise;
  assert.equal(fx.waiting.length, 0, 'nothing is scheduled while the prompt is unsettled');
  assert.deepEqual(fx.calls, ['create', 'prompt:1', 'prompt:2']);
  promptRelease.resolve();
  assert.equal((await followUp).ok, false);
  assert.deepEqual(fx.waiting.map(item => item.delay), [30_000]);
  assert.equal((await fx.recovery()).maxAttempts, 1);

  const retry = fx.waiting.shift().fn();
  await Promise.race([closeStarted.promise, retry]);
  assert.deepEqual(fx.calls.slice(3), ['close'], await fx.reason());
  // Cleanup is still unsettled: no resume, no automatic prompt, no queued owner prompt.
  const refused = await fx.send({ childId: fx.childId, message: 'owner message while reconnecting' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'session_recovering');
  assert.equal(refused.delivery, 'not-dispatched');
  assert.deepEqual(fx.calls.slice(3), ['close']);
  closeRelease.resolve();
  await retry;

  assert.deepEqual(fx.calls.slice(3), ['close', 'resume:sess-1', 'prompt:3'], await fx.reason());
  assert.ok(fx.texts[2].includes('Check what you already did'));
  assert.ok(!fx.texts[2].includes('follow-up request'));
  // The retry was empty too: it is not retried again.
  assert.equal((await fx.recovery()).status, 'exhausted');
  assert.equal(fx.waiting.length, 0);
  const child = await fx.readChild();
  assert.equal(child.binding.sessionId, 'sess-1');
  assert.equal(child.binding.connectionId, 'conn-2');
  assert.equal(child.status, 'running');

  // A follow-up that already closed with confirmed cleanup needs no second close.
  const closed = await recoveryFollowUpFixture(t, { followUpClosed: true });
  await closed.send({ childId: closed.childId, message: 'follow-up request' });
  assert.equal((await closed.readChild()).status, 'failed');
  assert.deepEqual(closed.waiting.map(item => item.delay), [30_000]);
  await closed.waiting.shift().fn();
  assert.deepEqual(closed.calls.slice(3), ['resume:sess-1', 'prompt:3'], await closed.reason());
  assert.ok(closed.texts[2].includes('Check what you already did'));
  assert.equal(closed.waiting.length, 0);
  assert.equal((await closed.readChild()).binding.sessionId, 'sess-1');
});

for (const [failureName, failure] of [
  ['a retained partial reply', { partialReply: true }],
  ['a closed empty reply', { followUpClosed: true }],
]) {
  test(`Neon follow-up recovery settles the intent for ${failureName}`, async t => {
    const fx = await recoveryFollowUpFixture(t, failure);
    const result = await fx.send({ childId: fx.childId, message: 'Continue the assignment.',
      intentId: 'observed-neon-follow-up' });
    assert.equal(result.ok, false);
    assert.equal(fx.texts.length, 2);
    assert.equal(result.delivery, 'response-observed');
    assert.equal(fx.waiting.length, 1);
    await fx.waiting.shift().fn();
    assert.equal(fx.calls.filter(call => call.startsWith('resume:')).length, 1, await fx.reason());
    assert.equal(fx.texts.length, 3);
    assert.equal(fx.waiting.length, 0);
  });
}

for (const [name, kind, modelId] of [
  ['Antigravity Carbon', 'agy', 'gemini-4-carbon'],
  ['Claude Sonnet', 'claude-code', 'sonnet'],
  ['Codex Sol', 'codex-acp', 'gpt-6.2-sol'],
  ['Grok Build', 'grok-build', 'grok-build'],
  ['Muse Ember', 'muse', 'muse-ember-1.1'],
]) {
  test(`${name} reconnects before sending one continuation of a settled failed follow-up`, async t => {
    const fx = await recoveryFollowUpFixture(t, { kind, modelId });
    await fx.send({ childId: fx.childId, message: 'Continue the assignment.' });
    assert.equal(fx.waiting.length, 1);
    await fx.waiting.shift().fn();
    assert.deepEqual(fx.calls.map(call => call.split(':')[0]), ['create', 'prompt', 'prompt', 'close', 'resume', 'prompt'],
      await fx.reason());
    assert.equal(fx.waiting.length, 0);
  });

  test(`${name} resumes a drained transport loss without replaying uncertain delivery`, async t => {
    const fx = await recoveryFollowUpFixture(t, { kind, modelId, transportLost: true });
    const receipt = await fx.send({ childId: fx.childId, message: 'Continue the assignment.',
      intentId: 'transport-loss-follow-up' });
    assert.equal(receipt.ok, false);
    assert.equal(receipt.delivery, 'uncertain');
    const failed = await fx.readChild();
    assert.equal(failed.status, 'failed');
    assert.equal(fx.waiting.length, 1);
    await fx.waiting.shift().fn();
    assert.equal((await fx.recovery()).status, 'recovered', await fx.reason());
    assert.equal(fx.calls.filter(call => call.startsWith('resume:')).length, 1);
    assert.equal(fx.texts.length, 2);
    const reopened = await fx.readChild();
    assert.equal(reopened.binding.sessionId === failed.binding.sessionId, true);
    assert.equal(reopened.resumeState.promptFree, true);
  });
}

test('a pending turn submission defers reconnect until the original grant can be checked again', async t => {
  const fx = await recoveryFollowUpFixture(t);
  await fx.send({ childId: fx.childId, message: 'Continue the assignment.' });
  assert.equal(fx.waiting.length, 1);
  const pending = await fx.host.prepareGrant(fx.selection);
  assert.equal(pending.ok, true);
  await fx.waiting.shift().fn();
  assert.equal(fx.texts.length, 2);
  assert.equal(fx.calls.some(call => call.startsWith('resume:')), false);
  assert.equal((await fx.recovery()).attempts, 0);
  assert.equal(fx.waiting[0]?.delay, 1_000, await fx.reason());
  assert.equal((await fx.host.abortGrant({ intentId: pending.json.intentId })).ok, true);
  await fx.waiting.shift().fn();
  assert.equal(fx.calls.filter(call => call.startsWith('resume:')).length, 1, await fx.reason());
  assert.equal(fx.texts.length, 3);
});

test('an explicit unproved RPC completion blocks continuation even after a partial reply', async t => {
  const fx = await recoveryFollowUpFixture(t, { partialReply: 'unproved' });
  await fx.send({ childId: fx.childId, message: 'Continue the assignment.' });
  assert.equal(fx.waiting.length, 0);
  assert.equal(fx.calls.some(call => call.startsWith('resume:')), false);
  assert.equal(fx.texts.length, 2);
});

test('a locally drained failed follow-up reconnects without a cancel acknowledgement', async t => {
  const fx = await recoveryFollowUpFixture(t, {
    close: async jobId => ({ cancelled: false, reconciled: true, jobId, descendants: [] }),
  });
  await fx.send({ childId: fx.childId, message: 'Continue the assignment.' });
  assert.equal(fx.waiting.length, 1);
  await fx.waiting.shift().fn();
  assert.equal(fx.calls.filter(call => call.startsWith('resume:')).length, 1, await fx.reason());
  assert.equal(fx.texts.length, 3);
});

test('transport loss without cleanup proof does not open a second connection', async t => {
  const fx = await recoveryFollowUpFixture(t, { transportLost: 'unproven' });
  await fx.send({ childId: fx.childId, message: 'Continue the assignment.' });
  assert.equal((await fx.readChild()).status, 'reconciliation-required');
  assert.equal(fx.waiting.length, 0);
  assert.equal(fx.calls.some(call => call.startsWith('resume:')), false);
  assert.equal(fx.texts.length, 2);
});

test('Neon follow-up recovery holds without a prompt when the reopened session identity differs', async t => {
  const fx = await recoveryFollowUpFixture(t, { resumedSessionId: 'sess-other' });
  await fx.send({ childId: fx.childId, message: 'follow-up request' });
  await fx.waiting.shift().fn();
  assert.ok(fx.calls.includes('resume:sess-1'), await fx.reason());
  assert.equal(fx.texts.length, 2);
  assert.equal(fx.calls.filter(call => call === 'create').length, 1);
  assert.equal((await fx.recovery()).status, 'held');
  assert.match(await fx.reason(), /^reconnect-/);
  assert.equal(fx.waiting.length, 0);
});

test('Neon follow-up recovery neither resumes nor prompts when the old connection close is unproven', async t => {
  const fx = await recoveryFollowUpFixture(t, {
    close: async jobId => ({ cancelled: false, reconciled: false, jobId, descendants: [] }),
  });
  await fx.send({ childId: fx.childId, message: 'follow-up request' });
  await fx.waiting.shift().fn();
  assert.deepEqual(fx.calls.slice(3), ['close'], await fx.reason());
  assert.equal((await fx.recovery()).status, 'held');
  assert.equal(await fx.reason(), 'reconnect-cleanup-unconfirmed');
  assert.equal((await fx.readChild()).status, 'reconciliation-required');

  // An already closed follow-up without confirmed cleanup schedules nothing.
  const closed = await recoveryFollowUpFixture(t, { followUpClosed: 'unproven' });
  await closed.send({ childId: closed.childId, message: 'follow-up request' });
  assert.equal(closed.waiting.length, 0);
  assert.deepEqual(closed.calls.slice(3), []);
  assert.equal((await closed.readChild()).status, 'reconciliation-required');
});

test('owner cancellation during a Neon reconnect closes once and sends nothing', async t => {
  const closeStarted = deferred();
  const closeRelease = deferred();
  const fx = await recoveryFollowUpFixture(t, {
    close: async jobId => { closeStarted.resolve(); await closeRelease.promise; return confirmedStop(jobId); },
  });
  await fx.send({ childId: fx.childId, message: 'follow-up request' });
  const retry = fx.waiting.shift().fn();
  await Promise.race([closeStarted.promise, retry]);
  assert.deepEqual(fx.calls.slice(3), ['close'], await fx.reason());
  const cancelling = fx.host.cancel(fx.bound);
  for (let turn = 0; turn < 500 && (await fx.recovery())?.status !== 'cancelled'; turn++)
    await new Promise(done => setTimeout(done, 10));
  assert.equal((await fx.recovery()).status, 'cancelled');
  closeRelease.resolve();
  await Promise.all([retry, cancelling]);
  assert.deepEqual(fx.calls.slice(3), ['close']);
  assert.equal(fx.texts.length, 2);
});

test('owner cancellation during same-session resume prevents a continuation', async t => {
  const routeEntered = deferred();
  const allowReturn = deferred();
  const fx = await recoveryFollowUpFixture(t, {
    resume: async () => { routeEntered.resolve(); await allowReturn.promise; },
  });
  await fx.send({ childId: fx.childId, message: 'Continue the assignment.' });
  const retry = fx.waiting.shift().fn();
  const entered = await Promise.race([routeEntered.promise.then(() => true), retry.then(() => false)]);
  assert.equal(entered, true, await fx.reason());
  const cancelling = fx.host.cancel(fx.bound);
  for (let turn = 0; turn < 500 && (await fx.recovery())?.status !== 'cancelled'; turn++)
    await new Promise(done => setTimeout(done, 10));
  const cancelled = (await fx.recovery())?.status;
  allowReturn.resolve();
  await Promise.all([retry, cancelling]);
  assert.equal(cancelled, 'cancelled');
  assert.equal(fx.calls.filter(call => call === 'close').length, 2);
  assert.equal(fx.texts.length, 2);
});

test('an empty Neon first turn is never closed or resumed', async t => {
  const fx = await recoveryFollowUpFixture(t, { firstTurnEmpty: true });
  // A read-only first turn schedules nothing, as before this recovery.
  assert.equal(fx.waiting.length, 0);
  assert.deepEqual(fx.calls, ['create', 'prompt:1']);
  assert.equal((await fx.readChild()).status, 'running');
});

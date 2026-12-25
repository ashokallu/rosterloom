import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRecoveryCheckpoint, verifyRecoveryCheckpoint,
  chooseRecovery, recoveryContext, isResumable, RESUMABLE_REASONS,
  latestSubmittedPrompt, latestDispatchedPromptId, isCleanCompletedTurn,
  assessLinkedReplacementPrompt, classifyDeliveryProof,
  classifyFailedTurnRecovery, summarizeSessionContinuation,
  claudeUsageLimitNotice, claudeUsageLimitNoticeFromError, acpRemoteErrorLabel,
  isCleanlyClosedTransportFailure, isSettledRetainedProviderFailure, supportsSameSessionReconnect } from './host-recovery-policy.mjs';
import { claudeUsageLimitNotice as canonicalClaudeUsageLimitNotice } from '../../scripts/acp/claude-usage-limit-policy.mjs';
import { RECONCILIATION_PROGRESS } from './host-reconciliation-progress.mjs';

test('session continuation reports the strict 48-hour age, durable usage and host reuse mode', () => {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const twoDaysLater = Date.parse(createdAt) + 48 * 60 * 60 * 1000;
  const record = {
    createdAt,
    usageTokens: { inputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 12 },
    recoveryDecision: {
      actions: { followUpNudge: { allowed: true }, resume: { allowed: false, reason: 'Reopen the stored session.' } },
      proof: { transport: 'live-open-idle', delivery: 'observed' },
    },
  };
  const recent = summarizeSessionContinuation(record, twoDaysLater - 1);
  assert.equal(recent.underTwoDays, true);
  assert.equal(recent.usage.inputOutputTokens, 540);
  assert.equal(recent.usage.reasoningTokens, 12);
  assert.equal(recent.mode, 'follow-up');

  record.recoveryDecision.actions.resume.allowed = true;
  record.recoveryDecision.proof.transport = 'closed-drained';
  const older = summarizeSessionContinuation(record, twoDaysLater);
  assert.equal(older.underTwoDays, false);
  assert.equal(older.mode, 'resume');
  assert.equal(older.reason, 'Reopen the stored session.');

  record.usageTokens = { outputTokens: 40 };
  record.recoveryDecision.actions.resume.allowed = false;
  record.recoveryDecision.proof.delivery = 'uncertain';
  const held = summarizeSessionContinuation(record, twoDaysLater);
  assert.equal(held.mode, 'held');
  assert.equal(held.priorDelivery, 'uncertain');
  assert.equal(held.usage.inputOutputTokens, null);
  assert.equal(held.usage.reasoningTokens, null);
});

const child = { childId:'ct_one',parentTaskId:'parent',agentKind:'codex-acp',targetMode:'read-only',target:'/workspace',status:'failed',
  messages:[{messageId:'m_one',actor:'codex',text:'Investigate'}, {messageId:'m_reply',actor:'agent',text:'Found evidence'}],
  lastActivity:{messageId:'m_one',stage:'failed-unconfirmed'} };

test('session preflight explains why a live idle session cannot accept a follow-up', () => {
  const record = { status: 'running', lastFailure: {} };
  for (const [blocker, expectedCode] of [
    [{ authorityMatches: false }, 'authority-mismatch'],
    [{ followUpQueueUncertain: true }, 'queued-delivery-uncertain'],
  ]) {
    const recoveryDecision = classifyFailedTurnRecovery({
      child: record, liveTransportOpen: true, liveTransportIdle: true, ...blocker,
    });
    assert.equal(recoveryDecision.proof.transport, 'live-open-idle');
    assert.equal(recoveryDecision.actions.followUpNudge.reasonCode, expectedCode);
    assert.equal(recoveryDecision.actions.followUpNudge.allowed, false);
    assert.equal(recoveryDecision.actions.resume.allowed, false);
    const preflight = summarizeSessionContinuation({ ...record, recoveryDecision });
    assert.equal(preflight.mode, 'held');
    assert.equal(preflight.reason, recoveryDecision.actions.followUpNudge.reason);
  }
});

test('session preflight preserves independently reported cache usage without an aggregate', () => {
  const record = { status: 'running' };
  const recoveryDecision = classifyFailedTurnRecovery({ child: record });
  for (const [reported, count, missing] of [
    ['cacheReadTokens', 400, 'cacheWriteTokens'],
    ['cacheWriteTokens', 0, 'cacheReadTokens'],
  ]) {
    const usageTokens = { inputTokens: 100, outputTokens: 40, [reported]: count };
    const { usage } = summarizeSessionContinuation({ ...record, recoveryDecision, usageTokens });
    assert.equal(usage.inputOutputTokens, null);
    assert.equal(usage[reported], count);
    assert.equal(usage[missing], null);
  }
});

test('checkpoint preserves uncertainty and verifies source content without replay authority', () => {
  const checkpoint = buildRecoveryCheckpoint(child);
  assert.equal(verifyRecoveryCheckpoint(checkpoint),true);
  assert.equal(verifyRecoveryCheckpoint({...checkpoint,latestResult:'tampered'}),false);
  assert.equal(checkpoint.uncertainOperations.length,1);
  assert.match(recoveryContext(checkpoint),/not protocol resume/);
  assert.equal(chooseRecovery({checkpoint,cleanupConfirmed:false}).mode,'none');
  assert.equal(chooseRecovery({checkpoint,cleanupConfirmed:true}).mode,'linked-checkpoint-replacement');
  assert.equal(chooseRecovery({checkpoint,cleanupConfirmed:true,liveResumeAdvertised:true,selectionEchoMatches:true}).replayPrompt,false);
  const write = buildRecoveryCheckpoint({...child,targetMode:'isolated-worktree'});
  assert.equal(chooseRecovery({checkpoint:write,cleanupConfirmed:true}).mode,'none');
});

const resumableBase = () => ({ child:{ childId:'ct_one',targetMode:'read-only',status:'failed' },
  binding:{ sessionId:'sess-1' }, resumeAdvertised:true });

test('isResumable refuses unresolved or unverified output holds', () => {
  for (const evidence of [
    { outputReconciliation: { reason: 'OUTPUT_IDENTITY_MISMATCH' } },
    { outputReconciliation: { reason: 'OUTPUT_RECONCILIATION_UNVERIFIED' } },
    { durableOutput: { invalidated: true } },
    { durableOutput: { invalidationUnverified: true } },
  ]) {
    const input = resumableBase();
    Object.assign(input.child, evidence);
    assert.deepEqual(isResumable(input), { resumable:false, reason:'output-reconciliation-required' });
  }
  const fenced = resumableBase();
  fenced.child.recoveryFence = { reason: 'IN_PROCESS_RECONCILIATION' };
  assert.deepEqual(isResumable(fenced), { resumable:false, reason:'reconciliation-required' });
});

test('isResumable admits failed/cancelled read-only children with a binding and proven resume', () => {
  const readOnly = resumableBase();
  assert.deepEqual(isResumable(readOnly), { resumable:true, reason:'resumable' });
  const cancelled = resumableBase();
  cancelled.child.status = 'cancelled';
  assert.deepEqual(isResumable(cancelled), { resumable:true, reason:'resumable' });
  const completed = resumableBase();
  completed.child.status = 'succeeded';
  assert.deepEqual(isResumable(completed), { resumable:true, reason:'resumable' });
  const viaCapability = resumableBase();
  delete viaCapability.resumeAdvertised;
  viaCapability.capability = { sessionCapabilities:{ resume:{} } };
  assert.deepEqual(isResumable(viaCapability), { resumable:true, reason:'resumable' });
  const viaLiveFlag = resumableBase();
  delete viaLiveFlag.resumeAdvertised;
  viaLiveFlag.liveResumeAdvertised = true;
  assert.deepEqual(isResumable(viaLiveFlag), { resumable:true, reason:'resumable' });
  const attempt = resumableBase();
  delete attempt.resumeAdvertised;
  attempt.resumeRouteAvailable = true;
  assert.deepEqual(isResumable(attempt), { resumable:true, reason:'resume-attempt-unverified' });
});

test('isResumable admits reconciled writer worktrees via clean or cleanupEligible', () => {
  const clean = resumableBase();
  clean.child.targetMode = 'isolated-worktree';
  clean.worktree = { lifecycleState:'active', clean:true };
  assert.deepEqual(isResumable(clean), { resumable:true, reason:'resumable' });
  const cleanupEligible = resumableBase();
  cleanupEligible.child.targetMode = 'isolated-worktree';
  cleanupEligible.worktree = { lifecycleState:'cleanup-eligible', cleanupEligible:true };
  // Aligns with host P4 (active worktree required): cleanup-eligible alone
  // no longer admits resume.
  assert.deepEqual(isResumable(cleanupEligible), { resumable:false, reason:'worktree-not-reconciled' });
});

test('isResumable falls back to child.binding and child.worktree when not passed separately', () => {
  const embedded = resumableBase();
  embedded.child.binding = embedded.binding;
  embedded.child.worktree = { lifecycleState:'active', clean:true };
  delete embedded.binding;
  assert.deepEqual(isResumable(embedded), { resumable:true, reason:'resumable' });
});

test('isResumable fails closed on status, binding, worktree, and capability gates in order', () => {
  for (const status of ['running','starting','cancelling','reconciliation-required','canceled',undefined,null,'']) {
    const input = resumableBase();
    input.child.status = status;
    assert.deepEqual(isResumable(input), { resumable:false, reason:'status-not-resumable' }, `status=${String(status)}`);
  }
  assert.deepEqual(isResumable({}), { resumable:false, reason:'status-not-resumable' });
  assert.deepEqual(isResumable({ child:null }), { resumable:false, reason:'status-not-resumable' });
  assert.deepEqual(isResumable({ child:[] }), { resumable:false, reason:'status-not-resumable' });
  const unbound = resumableBase();
  unbound.binding = {};
  unbound.child.status = 'running';
  assert.equal(isResumable(unbound).reason,'status-not-resumable');
  for (const sessionId of ['', '   ', null, undefined, 123, {}, []]) {
    const input = resumableBase();
    input.binding = { sessionId };
    assert.deepEqual(isResumable(input), { resumable:false, reason:'missing-session-binding' }, `sessionId=${String(sessionId)}`);
  }
  const noBinding = resumableBase();
  delete noBinding.binding;
  assert.deepEqual(isResumable(noBinding), { resumable:false, reason:'missing-session-binding' });
  const unreconciled = resumableBase();
  unreconciled.child.targetMode = 'isolated-worktree';
  unreconciled.worktree = { lifecycleState:'active', clean:false, cleanupEligible:false };
  assert.deepEqual(isResumable(unreconciled), { resumable:false, reason:'worktree-not-reconciled' });
  const missingWriterWorktree = resumableBase();
  missingWriterWorktree.child.targetMode = 'isolated-worktree';
  assert.deepEqual(isResumable(missingWriterWorktree), { resumable:false, reason:'worktree-not-reconciled' });
  const currentBranch = resumableBase();
  currentBranch.child.targetMode = 'current-branch';
  assert.deepEqual(isResumable(currentBranch), { resumable:false, reason:'worktree-not-reconciled' });
  assert.equal(isResumable({ ...currentBranch, currentCheckoutVerified: true }).resumable, true);
  currentBranch.child.assignedWorkspace = { access: 'read-write' };
  assert.deepEqual(isResumable(currentBranch), { resumable:false, reason:'worktree-not-reconciled' });
  assert.equal(isResumable({ ...currentBranch, assignedWorkspaceVerified: true }).resumable, true);
  const worktreeBlocked = resumableBase();
  worktreeBlocked.worktree = { lifecycleState:'active', clean:false };
  delete worktreeBlocked.resumeAdvertised;
  assert.deepEqual(isResumable(worktreeBlocked), { resumable:false, reason:'worktree-not-reconciled' });
  for (const capability of [undefined, false, {}, { sessionCapabilities:{ close:{} } }, { sessionCapabilities:{ resume:false } }]) {
    const input = resumableBase();
    delete input.resumeAdvertised;
    if (capability !== undefined) input.capability = capability;
    assert.deepEqual(isResumable(input), { resumable:false, reason:'resume-not-advertised' });
  }
});

test('isResumable reasons stay within the bounded enum without provider text', () => {
  const inputs = [resumableBase(), { child:{ status:'failed' } }, {}, { child:{ status:'failed' }, binding:{ sessionId:'s' }, worktree:{ clean:false } }];
  for (const input of inputs) {
    const result = isResumable(input);
    assert.ok(RESUMABLE_REASONS.includes(result.reason));
    assert.match(result.reason, /^[a-z0-9-]+$/);
    assert.deepEqual(Object.keys(result).sort(), ['reason','resumable']);
  }
});

test('linked replacement replays only a prompt the journal proves was never dispatched', () => {
  const prompt = { messageId: 'm_prompt', actor: 'codex', text: 'Do the exact work' };
  const base = { childId: 'ct_prompt', parentTaskId: 'parent', status: 'failed',
    messages: [prompt], activity: [], lastFailure: null };
  const notDispatched = assessLinkedReplacementPrompt({
    ...base, activity: [{ messageId: 'm_prompt', stage: 'failed-unconfirmed', prelaunchInterrupted: true }] });
  assert.equal(notDispatched.safeToReplay, true);
  assert.equal(notDispatched.code, 'not-dispatched');
  assert.equal(notDispatched.promptMessageId, 'm_prompt');
  assert.match(notDispatched.promptDigest, /^[0-9a-f]{64}$/);
  assert.equal(notDispatched.executionAuthorized, false);

  const observed = assessLinkedReplacementPrompt({
    ...base, messages: [prompt, { messageId: 'm_reply', actor: 'agent', text: 'done' }],
    activity: [{ messageId: 'm_prompt', stage: 'complete' }] });
  assert.equal(observed.safeToReplay, false);
  assert.equal(observed.observed, true);
  assert.equal(observed.code, 'prompt-observed');

  const uncertain = assessLinkedReplacementPrompt({ ...base,
    activity: [{ messageId: 'm_prompt', stage: 'failed-unconfirmed' }] });
  assert.equal(uncertain.safeToReplay, false);
  assert.equal(uncertain.code, 'delivery-uncertain');

  const fenced = assessLinkedReplacementPrompt({ ...base,
    recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' },
    activity: [{ messageId: 'm_prompt', stage: 'failed-unconfirmed', prelaunchInterrupted: true }] });
  assert.equal(fenced.safeToReplay, false);
  assert.equal(fenced.code, 'effects-unresolved');

  assert.equal(latestSubmittedPrompt({ messages: [
    { messageId: 'older', actor: 'codex', text: 'old' },
    { messageId: 'reply', actor: 'agent', text: 'ok' },
    { messageId: 'latest', actor: 'user', text: 'new' },
  ] }).messageId, 'latest');
  assert.equal(assessLinkedReplacementPrompt({ messages: [] }).code, 'no-prompt');
});

test('unbound pre-prompt trusted-host failure without scope.json allows closeForReplacement while bound or fenced scopes stay locked', () => {
  const prompt = { messageId: 'm_unbound', actor: 'codex', text: 'Create ledger V2' };
  const baseChild = {
    childId: 'ct_unbound_th',
    parentTaskId: 'parent',
    agentKind: 'agy',
    accessMode: 'trusted-full-host',
    targetMode: 'isolated-worktree',
    target: '/workspace',
    status: 'reconciliation-required',
    messages: [prompt],
    activity: [{ messageId: 'm_unbound', stage: 'failed-unconfirmed', prelaunchInterrupted: true }],
    lastActivity: { messageId: 'm_unbound', stage: 'failed-unconfirmed', prelaunchInterrupted: true },
    lastFailure: {
      promptMessageId: 'm_unbound',
      jobId: null,
      diagnostic: {
        outcome: 'FAILED',
        completeness: 'INCOMPLETE',
        reason: 'REMOTE_ERROR',
        sessionClosed: true,
        cleanupComplete: true,
      },
    },
    recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' },
    progress: { title: RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED },
  };

  const unboundNoScope = classifyFailedTurnRecovery({
    child: baseChild,
    trustedScopeState: { exists: false },
    retainedCleanupProven: true,
  });
  assert.equal(unboundNoScope.proof.cleanupProven, true);
  assert.equal(unboundNoScope.actions.resume.allowed, false);
  assert.equal(unboundNoScope.actions.resume.reasonCode, 'binding-missing');
  assert.equal(unboundNoScope.actions.closeForReplacement.allowed, true);

  const withoutRetainedProof = classifyFailedTurnRecovery({
    child: baseChild,
    trustedScopeState: { exists: false },
    retainedCleanupProven: false,
  });
  assert.equal(withoutRetainedProof.proof.cleanupProven, false);
  assert.equal(withoutRetainedProof.actions.closeForReplacement.allowed, false);

  const boundMissingScope = classifyFailedTurnRecovery({
    child: { ...baseChild, binding: { sessionId: 'sess-bound', connectionId: 'conn-1' } },
    trustedScopeState: { exists: false },
    retainedCleanupProven: true,
  });
  assert.equal(boundMissingScope.proof.cleanupProven, false);
  assert.equal(boundMissingScope.actions.closeForReplacement.allowed, false);

  const scopeCleanupFenced = classifyFailedTurnRecovery({
    child: { ...baseChild, recoveryFence: { reason: 'TRUSTED_HOST_SCOPE_CLEANUP' } },
    trustedScopeState: { exists: false },
    retainedCleanupProven: true,
  });
  assert.equal(scopeCleanupFenced.proof.cleanupProven, false);
  assert.equal(scopeCleanupFenced.actions.closeForReplacement.allowed, false);

  const scopedOpFenced = classifyFailedTurnRecovery({
    child: { ...baseChild, recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION', scopeOperation: { id: 'op-1' } } },
    trustedScopeState: { exists: false },
    retainedCleanupProven: true,
  });
  assert.equal(scopedOpFenced.proof.cleanupProven, false);
  assert.equal(scopedOpFenced.actions.closeForReplacement.allowed, false);

  const resumeHoldWithTurn1Diag = classifyFailedTurnRecovery({
    child: {
      ...baseChild,
      binding: { sessionId: 'session-1', connectionId: 'conn-1', provider: 'test', model: 'm1' },
      resumeState: { phase: 'starting', attemptId: 'resume-1' },
      recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' },
    },
    diagnostic: {
      outcome: 'FAILED',
      completeness: 'INCOMPLETE',
      reason: 'PROVIDER_PROCESS_EXITED',
      sessionClosed: true,
      cleanupComplete: true,
    },
    trustedScopeState: { exists: false },
    retainedCleanupProven: false,
  });
  assert.equal(resumeHoldWithTurn1Diag.proof.cleanupProven, false);
  assert.equal(resumeHoldWithTurn1Diag.actions.resume.allowed, false);
  assert.equal(resumeHoldWithTurn1Diag.actions.closeForReplacement.allowed, false);
});

test('Muse unproved RPC completion preserves uncertainty after cleanup', () => {
  const messageId = 'prompt';
  const child = {
    status: 'failed',
    binding: { sessionId: 'bound' },
    messages: [{ actor: 'parent', messageId, text: 'probe' }],
    activity: [{ messageId, stage: 'local-write-complete' }, { messageId, stage: 'failed-unconfirmed' }],
    lastFailure: { promptMessageId: messageId, diagnostic: {
      outcome: 'FAILED', reason: 'REMOTE_ERROR', sessionClosed: true, cleanupComplete: true,
      agentSignals: { rpc: { completion: 'unproved' } },
    } },
  };
  const recovery = classifyFailedTurnRecovery({ child });
  assert.equal(recovery.proof.cleanupProven, true);
  assert.equal(recovery.proof.delivery, 'uncertain');
  assert.equal(recovery.actions.linkedReplacementReplay.allowed, false);
  assert.equal(assessLinkedReplacementPrompt(child).code, 'delivery-uncertain');

  child.lastFailure.diagnostic.agentSignals.rpc.completion = 'failed';
  assert.equal(classifyFailedTurnRecovery({ child }).proof.delivery, 'observed');
  assert.equal(assessLinkedReplacementPrompt(child).code, 'prompt-observed');
});

test('later prelaunch marker cannot erase same-prompt response or invocation', () => {
  const messageId = 'prompt';
  for (const [stage, expected] of [['response-observed', 'observed'], ['adapter-invoked', 'uncertain']]) {
    const child = {
      status: 'failed',
      messages: [{ actor: 'parent', messageId, text: 'probe' }],
      activity: [{ messageId, stage }, { messageId, stage: 'failed-unconfirmed', prelaunchInterrupted: true }],
    };
    const recovery = classifyFailedTurnRecovery({ child });
    assert.equal(recovery.proof.delivery, expected);
    assert.equal(recovery.actions.linkedReplacementReplay.allowed, false);
    const replay = assessLinkedReplacementPrompt(child);
    assert.equal(replay.safeToReplay, false);
    assert.equal(replay.observed, expected === 'observed');
  }
});

test('best-effort reconnect requires a same-session resume or load route', () => {
  assert.equal(supportsSameSessionReconnect({ resumeSession() {} }), true);
  assert.equal(supportsSameSessionReconnect({ loadSession() {} }), true);
  assert.equal(supportsSameSessionReconnect({ resumeUnsupported: true, resumeSession() {} }), false);
  assert.equal(supportsSameSessionReconnect({ createSession() {} }), false);
  assert.equal(supportsSameSessionReconnect(undefined), false);
});

test('prompt-free transport recovery requires confirmed cleanup and valid output', () => {
  const closed = { outcome: 'FAILED', reason: 'TRANSPORT_LOST', completeness: 'INCOMPLETE',
    sessionClosed: true, cleanupComplete: true };
  assert.equal(isCleanlyClosedTransportFailure(closed), true);
  assert.equal(isCleanlyClosedTransportFailure({ ...closed, reason: 'TRANSPORT_WRITE_FAILED' }), true);
  for (const override of [{ cleanupComplete: false }, { sessionRetained: true }, { outputInvalidated: true }])
    assert.equal(isCleanlyClosedTransportFailure({ ...closed, ...override }), false);
});

test('follow-up reconnect accepts only a finished provider failure on a retained session', () => {
  const settled = { outcome: 'FAILED', completeness: 'COMPLETE', reason: 'EMPTY_RESULT',
    sessionRetained: true, sessionClosed: false };
  for (const reason of ['EMPTY_RESULT', 'REMOTE_ERROR', 'REQUEST_TIMEOUT'])
    assert.equal(isSettledRetainedProviderFailure({ ...settled, reason }), true);
  for (const change of [{ completeness: 'INCOMPLETE' }, { outcome: 'CANCELLED' }, { outcome: 'BLOCKED' },
    { sessionRetained: false }, { sessionClosed: true }, { outputInvalidated: true },
    { reason: 'AGENT_REFUSAL' }, { reason: 'MAX_TOKENS' }, { reason: 'TRANSPORT_LOST' },
    { reason: 'REMOTE_ERROR', agentSignals: { rpc: { completion: 'unproved' } } }])
    assert.equal(isSettledRetainedProviderFailure({ ...settled, ...change }), false);
});

test('Claude error envelopes keep explicit usage-limit evidence and never infer it from generic remote errors', () => {
  const notice = "You've hit your 5-hour limit · resets 2:50pm (Asia/Kolkata)";
  // The envelope wraps provider text in a host message. The explicit notice,
  // including its reset suffix when the provider states one, survives as
  // bounded evidence.
  assert.equal(claudeUsageLimitNoticeFromError(Object.assign(
    new Error(`session/prompt failed (-32000): ${notice}`), { code: 'REMOTE_ERROR' })), notice);
  assert.equal(claudeUsageLimitNoticeFromError(notice), notice);
  // The reset is preserved when stated and optional when not.
  assert.equal(claudeUsageLimitNoticeFromError("You've hit your daily limit."),
    "You've hit your daily limit.");
  // A generic remote error carries no provider evidence and must never be
  // inferred as rate limiting.
  assert.equal(claudeUsageLimitNoticeFromError(Object.assign(
    new Error('session/prompt failed (-32000): upstream unavailable'), { code: 'REMOTE_ERROR' })), null);
  assert.equal(claudeUsageLimitNoticeFromError('You may have hit a limit'), null);
  assert.equal(claudeUsageLimitNoticeFromError(null), null);
  assert.equal(claudeUsageLimitNoticeFromError({ message: notice }), null);
});

test('bounded remote codes describe ACP failures without inferring a provider cause', () => {
  // -32603 is the JSON-RPC reserved Internal error code.
  assert.equal(acpRemoteErrorLabel(-32603), 'ACP internal error (rpc -32603)');
  assert.equal(acpRemoteErrorLabel(-32700), 'ACP parse error (rpc -32700)');
  // Unknown codes are reported only by their bounded number.
  assert.equal(acpRemoteErrorLabel(-32001), 'ACP error (rpc -32001)');
  assert.equal(acpRemoteErrorLabel(0), 'ACP error (rpc 0)');
  // No exposed code, no label and no invented meaning.
  assert.equal(acpRemoteErrorLabel(null), null);
  assert.equal(acpRemoteErrorLabel('REMOTE_ERROR'), null);
  assert.equal(acpRemoteErrorLabel(1.5), null);
});

test('the constructed notice is built from validated fields and never shows an unrecognized timezone suffix', () => {
  // A recognized timezone is preserved with the provider's stated reset.
  assert.equal(claudeUsageLimitNotice("You've hit your 5-hour limit · resets 2:50pm (Asia/Kolkata)"),
    "You've hit your 5-hour limit · resets 2:50pm (Asia/Kolkata)");
  // Negative case: an unrecognized timezone-shaped suffix is dropped before
  // construction, while the validated reset is preserved. The suffix text
  // must never reach progress, a receipt or any visible message.
  const sanitized = claudeUsageLimitNotice("You've hit your 5-hour limit · resets 2:50pm (Bogus/Zone)");
  assert.equal(sanitized, "You've hit your 5-hour limit · resets 2:50pm");
  assert.equal(sanitized.includes('Bogus'), false);
  assert.equal(sanitized.includes('Zone'), false);
  // Negative case: a reset the supported forms cannot validate means the
  // whole notice is unverified; nothing is inferred from it.
  assert.equal(claudeUsageLimitNotice("You've hit your 5-hour limit · resets eventually"), null);
  assert.equal(claudeUsageLimitNotice("You've hit your 5-hour limit · resets 2:50pm (Bogus/Zone) eventually"), null);
  // Window, reset-form, apostrophe and trailing punctuation variants survive
  // construction exactly as validated.
  assert.equal(claudeUsageLimitNotice("You've hit your limit"), "You've hit your limit");
  assert.equal(claudeUsageLimitNotice("You\u2019ve hit your daily limit."), "You\u2019ve hit your daily limit.");
  assert.equal(claudeUsageLimitNotice("You've hit your weekly limit · resets on Friday"),
    "You've hit your weekly limit · resets on Friday");
  assert.equal(claudeUsageLimitNotice("You've hit your usage limit · resets 2026-01-02"),
    "You've hit your usage limit · resets 2026-01-02");
  assert.equal(claudeUsageLimitNotice("You've hit your session limit · resets in 2 days"),
    "You've hit your session limit · resets in 2 days");
  // A trailing notice inside provider envelope text is still recognized, and
  // malformed inputs produce nothing.
  assert.equal(claudeUsageLimitNotice(null), null);
  assert.equal(claudeUsageLimitNotice('limit'), null);
});

test('typed envelope evidence is preferred over scraping composed error text', () => {
  const notice = "You've hit your 5-hour limit · resets 2:50pm (Asia/Kolkata)";
  // The typed field captured at the JSON-RPC boundary is the exact provider
  // record and wins even when a host message carries different text.
  assert.equal(claudeUsageLimitNoticeFromError(Object.assign(
    new Error('session/prompt failed (-32603): unrelated host text'), {
      code: 'REMOTE_ERROR', failure: { code: 'REMOTE_ERROR', claudeUsageLimit: notice } })), notice);
  // Typed evidence still passes the reliability gate: unvalidated payloads
  // are rejected and the message scrape is the only remaining channel.
  assert.equal(claudeUsageLimitNoticeFromError(Object.assign(
    new Error('session/prompt failed (-32603): unrelated host text'), {
      code: 'REMOTE_ERROR', failure: { code: 'REMOTE_ERROR', claudeUsageLimit: 'DROP TABLE users' } })), null);
  assert.equal(claudeUsageLimitNoticeFromError(Object.assign(
    new Error(`session/prompt failed (-32603): ${notice}`), {
      code: 'REMOTE_ERROR', failure: { code: 'REMOTE_ERROR', claudeUsageLimit: null } })), notice);
});

test('the feature mirror and the canonical wire policy construct identical notices', () => {
  const samples = [
    "You've hit your 5-hour limit · resets 2:50pm (Asia/Kolkata)",
    "You've hit your 5-hour limit · resets 2:50pm (Bogus/Zone)",
    "Work\nYou've hit your 5-hour limit · resets 12:50am (Asia/Kolkata)",
    "You've hit your daily limit.",
    "You've hit your limit",
    'session/prompt failed (-32603): ' + "You've hit your 5-hour limit · resets 2:50pm (Asia/Kolkata)",
    'You may have hit a limit',
    "You've hit your 5-hour limit · resets eventually",
    "You've hit your 5-hour limit · resets Monday",
    "You've hit your 5-hour limit · resets on Tuesday",
    "You've hit your 5-hour limit · resets in 2 hours",
    "You've hit your 5-hour limit · resets 2026-01-02",
    "You've hit your 5-hour limit · resets Jan 2",
    "You've hit your 5-hour limit · resets 1/2/26",
    "You've hit your 99-hour limit · resets 12:59am (Etc/GMT+5)",
    "You've hit your 100-hour limit · resets 2:50pm",
  ];
  for (const sample of samples) {
    assert.equal(claudeUsageLimitNotice(sample), canonicalClaudeUsageLimitNotice(sample), sample);
    assert.equal(typeof claudeUsageLimitNotice(sample) === 'string',
      typeof canonicalClaudeUsageLimitNotice(sample) === 'string', sample);
  }
  for (const non of [null, undefined, 42, {}, []])
    assert.equal(claudeUsageLimitNotice(non), canonicalClaudeUsageLimitNotice(non));
});

test('classifyDeliveryProof trusts before-prompt-write detail only before local write and never with replay=unsafe', () => {
  const prompt = { messageId: 'msg-2', actor: 'user', text: 'follow-up' };
  const baseChild = {
    messages: [{ messageId: 'msg-1', actor: 'user', text: 'start' }, { messageId: 'reply-1', actor: 'agent', text: 'ok' }, prompt],
    activity: [
      { messageId: 'msg-2', stage: 'recorded' },
      { messageId: 'msg-2', stage: 'adapter-invoked' },
      { messageId: 'msg-2', stage: 'failed-unconfirmed' },
    ],
    lastActivity: { messageId: 'msg-2', stage: 'failed-unconfirmed' },
    lastFailure: {
      promptMessageId: 'msg-2',
      diagnostic: {
        outcome: 'FAILED',
        completeness: 'INCOMPLETE',
        reason: 'CLAUDE_COST_THRESHOLD_EXCEEDED',
        sessionClosed: true,
        cleanupComplete: true,
        detail: '; refusal=claude-cost-limit; cause=before-prompt-write',
      },
    },
  };
  assert.equal(classifyDeliveryProof(baseChild, prompt), 'not-dispatched');

  // Local write observed overrides any before-prompt-write detail.
  for (const writeStage of ['local-write-complete', 'local-write-unconfirmed']) {
    const postWrite = {
      ...baseChild,
      activity: [
        { messageId: 'msg-2', stage: 'recorded' },
        { messageId: 'msg-2', stage: 'adapter-invoked' },
        { messageId: 'msg-2', stage: writeStage },
        { messageId: 'msg-2', stage: 'failed-unconfirmed' },
      ],
    };
    assert.equal(classifyDeliveryProof(postWrite, prompt), 'uncertain', writeStage);
  }

  // replay=unsafe or missing before-prompt-write cause stays uncertain.
  const unsafeReplay = {
    ...baseChild,
    lastFailure: {
      ...baseChild.lastFailure,
      diagnostic: {
        ...baseChild.lastFailure.diagnostic,
        detail: '; phase=session/prompt; deadline=none; updates=0; replay=unsafe; refusal=claude-cost-limit; cause=before-prompt-write',
      },
    },
  };
  assert.equal(classifyDeliveryProof(unsafeReplay, prompt), 'uncertain');

  const withoutPreWriteCause = {
    ...baseChild,
    lastFailure: {
      ...baseChild.lastFailure,
      diagnostic: {
        ...baseChild.lastFailure.diagnostic,
        detail: '; refusal=claude-cost-limit',
      },
    },
  };
  assert.equal(classifyDeliveryProof(withoutPreWriteCause, prompt), 'uncertain');
});

test('isCleanCompletedTurn allows a later clean turn after an earlier failure while retaining output and recovery fences', () => {
  const base = {
    messages: [
      { messageId: 'p1', actor: 'user', text: 'turn 1' },
      { messageId: 'p2', actor: 'user', text: 'turn 2' },
      { messageId: 'a2', actor: 'agent', text: 'ok' },
    ],
    activity: [
      { messageId: 'p1', stage: 'adapter-invoked' },
      { messageId: 'p2', stage: 'adapter-invoked' },
      { messageId: 'p2', stage: 'complete' },
    ],
    lastFailure: {
      promptMessageId: 'p1',
      jobId: 'job-1',
      diagnostic: {
        outcome: 'FAILED', completeness: 'COMPLETE', reason: 'REMOTE_ERROR',
        sessionClosed: false, cleanupComplete: false, sessionRetained: true, detail: '',
      },
    },
    durableOutput: { promptMessageId: 'p2', jobId: 'job-2', partial: false, bytes: 2 },
  };
  assert.equal(isCleanCompletedTurn(base), true);
  assert.equal(isCleanCompletedTurn({ ...base, messages: base.messages.slice(1), historyTruncated: true }), true);
  assert.equal(isCleanCompletedTurn({ ...base, messages: base.messages.slice(1), historyTruncated: false }), false);
  assert.equal(isCleanCompletedTurn({ ...base, lastFailure: { ...base.lastFailure, promptMessageId: 'p2' } }), false);
  assert.equal(isCleanCompletedTurn({ ...base, lastFailure: { ...base.lastFailure, promptMessageId: '' } }), false);
  assert.equal(isCleanCompletedTurn({
    ...base,
    activity: [{ messageId: 'p1', stage: 'complete' }, { messageId: 'p2', stage: 'adapter-invoked' }],
    lastFailure: { ...base.lastFailure, promptMessageId: 'p2' },
  }, 'p1'), false);
  assert.equal(isCleanCompletedTurn({
    ...base,
    lastFailure: { ...base.lastFailure, diagnostic: { ...base.lastFailure.diagnostic, outputInvalidated: true } },
  }), false);
  assert.equal(isCleanCompletedTurn({
    ...base,
    lastFailure: { ...base.lastFailure, diagnostic: { ...base.lastFailure.diagnostic, reason: 'OUTPUT_LATE' } },
  }), false);
  assert.equal(isCleanCompletedTurn({ ...base, durableOutput: { ...base.durableOutput, partial: true } }), false);
  assert.equal(isCleanCompletedTurn({ ...base, durableOutput: { ...base.durableOutput, invalidated: true } }), false);
  assert.equal(isCleanCompletedTurn({ ...base, outputReconciliation: { reason: 'OUTPUT_LATE' } }), false);
  assert.equal(isCleanCompletedTurn({ ...base, recoveryFence: { reason: 'IN_PROCESS_RECONCILIATION' } }), false);
  assert.equal(isCleanCompletedTurn({ ...base, resumeState: { phase: 'starting' } }), false);
});

test('latestDispatchedPromptId preserves steered or prelaunch-interrupted prompts with reply, output, invocation, or failure evidence', () => {
  const cleanRetired = {
    messages: [
      { messageId: 'p1', actor: 'user', text: 'done' },
      { messageId: 'a1', actor: 'agent', text: 'reply' },
      { messageId: 'p2', actor: 'user', text: 'queued' },
    ],
    activity: [
      { messageId: 'p1', stage: 'complete' },
      { messageId: 'p2', stage: 'failed-unconfirmed', prelaunchInterrupted: true },
    ],
  };
  assert.equal(latestDispatchedPromptId(cleanRetired), 'p1');
  assert.equal(isCleanCompletedTurn(cleanRetired), true);
  assert.equal(latestDispatchedPromptId({
    ...cleanRetired,
    activity: [{ messageId: 'p1', stage: 'complete' }, { messageId: 'p2', stage: 'steered' }],
  }), 'p1');
  assert.equal(latestDispatchedPromptId({
    ...cleanRetired,
    messages: [...cleanRetired.messages, { messageId: 'a2', actor: 'agent', text: 'late reply' }],
  }), 'p2');
  assert.equal(latestDispatchedPromptId({
    ...cleanRetired,
    durableOutput: { promptMessageId: 'p2', partial: false },
  }), 'p2');
  assert.equal(latestDispatchedPromptId({
    ...cleanRetired,
    activity: [
      { messageId: 'p1', stage: 'complete' },
      { messageId: 'p2', stage: 'adapter-invoked' },
      { messageId: 'p2', stage: 'failed-unconfirmed', prelaunchInterrupted: true },
    ],
  }), 'p2');
  const withFailureOnTrailing = {
    ...cleanRetired,
    lastFailure: {
      promptMessageId: 'p2',
      jobId: null,
      diagnostic: {
        outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR',
        sessionClosed: true, cleanupComplete: true, detail: '',
      },
    },
  };
  assert.equal(latestDispatchedPromptId(withFailureOnTrailing), 'p2');
  assert.equal(isCleanCompletedTurn(withFailureOnTrailing), false);
});

test('classifyFailedTurnRecovery requires sameBootPriorOwnerGone for same-boot APP_RESTARTED scopes', () => {
  for (const targetMode of ['isolated-worktree', 'read-only']) {
    const child = {
      childId: `child-${targetMode}`,
      status: 'reconciliation-required',
      accessMode: 'trusted-full-host',
      targetMode,
      binding: { sessionId: 'sess-1', connectionId: 'conn-1' },
      progress: { kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED, status: 'failed' },
      messages: [
        { messageId: 'p1', actor: 'user', text: 'turn 1' },
        { messageId: 'a1', actor: 'agent', text: 'done' },
      ],
      activity: [{ messageId: 'p1', stage: 'complete' }],
    };
    const sameBootDrainedHeld = classifyFailedTurnRecovery({
      child,
      trustedScopeState: { exists: true, state: 'drained', sameBoot: true, bindingMatches: true },
      sameBootPriorOwnerGone: false,
    });
    assert.equal(sameBootDrainedHeld.proof.cleanupProven, false, targetMode);
    assert.equal(sameBootDrainedHeld.actions.resume.allowed, false, targetMode);
    assert.equal(sameBootDrainedHeld.actions.closeForReplacement.allowed, false, targetMode);

    const sameBootDrainedGone = classifyFailedTurnRecovery({
      child,
      trustedScopeState: { exists: true, state: 'drained', sameBoot: true, bindingMatches: true },
      sameBootPriorOwnerGone: true,
    });
    assert.equal(sameBootDrainedGone.proof.cleanupProven, true, targetMode);
    assert.equal(sameBootDrainedGone.actions.resume.allowed, true, targetMode);
    assert.equal(sameBootDrainedGone.actions.closeForReplacement.allowed, true, targetMode);

    const sameBootBoundHeld = classifyFailedTurnRecovery({
      child,
      trustedScopeState: { exists: true, state: 'bound', sameBoot: true, bindingMatches: true },
      sameBootBoundDrainProven: true,
      sameBootPriorOwnerGone: false,
    });
    assert.equal(sameBootBoundHeld.proof.cleanupProven, false, targetMode);
    assert.equal(sameBootBoundHeld.actions.resume.allowed, false, targetMode);

    const rebootBound = classifyFailedTurnRecovery({
      child,
      trustedScopeState: { exists: true, state: 'bound', sameBoot: false, bindingMatches: true },
    });
    assert.equal(rebootBound.proof.cleanupProven, true, targetMode);
    assert.equal(rebootBound.actions.resume.allowed, true, targetMode);
  }
});

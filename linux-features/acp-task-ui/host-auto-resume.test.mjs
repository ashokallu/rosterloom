import assert from 'node:assert/strict';
import test from 'node:test';
import { canRetryResumeRefusal, createAutoResumeSupervisor, shouldProbeResumeProvider } from './host-auto-resume.mjs';

function fakeClock(random = 0) {
  let time = Date.parse('2026-01-01T00:00:00Z');
  const pending = [];
  return { clock: { now: () => time, random: () => random,
    schedule(fn, delay) { const item = { fn, delay, cancelled: false }; pending.push(item); return item; },
    cancel(item) { item.cancelled = true; const index = pending.indexOf(item); if (index >= 0) pending.splice(index, 1); } }, pending,
  async advance() {
    const item = pending.shift(); assert.ok(item && !item.cancelled);
    time += item.delay; await item.fn(); return item.delay;
  } };
}

test('only a transient, proven-undispatched resume failure can be retried', () => {
  const base = { status: 'failed', delivery: 'not-dispatched', hasRecoveryHold: false };
  assert.equal(canRetryResumeRefusal({ ...base, code: 'temporary' }), true);
  for (const code of ['project_agent_unavailable', 'resume_worktree_unavailable', 'resume_workspace_identity_unavailable',
    'trusted_host_adapter_unavailable', 'trusted_host_target_unavailable', 'trusted_host_selection_mismatch',
    'trusted_host_selection_revoked', 'trusted_host_selection_changed', 'resume_scope_unavailable',
    'resume_workspace_custody_unverified', 'intent-held', 'checkout_writer_busy'])
    assert.equal(canRetryResumeRefusal({ ...base, code }), false, code);
  assert.equal(canRetryResumeRefusal({ ...base, code: 'temporary', delivery: 'unknown' }), false);
  assert.equal(canRetryResumeRefusal({ ...base, code: 'temporary', hasRecoveryHold: true }), false);
  assert.equal(canRetryResumeRefusal({ ...base, code: 'temporary', status: 'cancelled' }), false);
});

test('automatic resume backs off exponentially with jitter and stops after five attempts', async () => {
  const fake = fakeClock(0.999999), updates = [], calls = [];
  let disposed = 0;
  const recovery = createAutoResumeSupervisor({ clock: fake.clock, onUpdate: id => updates.push(id) });
  assert.equal(recovery.start({ childId: 'child', attempt: async ({ number }) => {
    calls.push(number); return { outcome: 'retry', reason: 'temporary' };
  }, dispose: () => disposed++ }), true);
  assert.equal(recovery.status('child').status, 'waiting');
  for (const expected of [44_999, 89_999, 179_999, 300_000, 300_000])
    assert.equal(await fake.advance(), expected);
  assert.deepEqual(calls, [1, 2, 3, 4, 5]);
  assert.equal(recovery.status('child').status, 'exhausted');
  assert.equal(recovery.status('child').attempts, 5);
  assert.equal(fake.pending.length, 0);
  assert.equal(disposed, 1);
  assert.ok(updates.length >= 10);
});

test('success stops retrying and explicit cancellation retires even an in-flight guard', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  let calls = 0, current, release;
  const gate = new Promise(resolve => { release = resolve; });
  let disposed = 0;
  recovery.start({ childId: 'child', attempt: async ({ isCurrent }) => {
    calls++; current = isCurrent; await gate; return { outcome: 'recovered' };
  }, dispose: () => disposed++ });
  const running = fake.advance();
  await Promise.resolve();
  assert.equal(current(), true);
  assert.equal(recovery.stop('child', 'owner-cancelled'), true);
  assert.equal(current(), false);
  assert.equal(recovery.prepare('child'), null);
  assert.equal(recovery.start({ childId: 'child', attempt: async () => ({ outcome: 'recovered' }) }), false);
  recovery.hold('child', 'new-hold');
  assert.equal(recovery.status('child').status, 'cancelled');
  release(); await running;
  assert.equal(recovery.status('child').status, 'cancelled');
  assert.equal(disposed, 1);
  assert.equal(calls, 1);
  recovery.start({ childId: 'child', attempt: async () => ({ outcome: 'recovered' }) });
  await fake.advance();
  assert.equal(recovery.status('child').status, 'recovered');
  assert.equal(fake.pending.length, 0);
});

test('provider unavailability backs off without exceeding five attempts', async () => {
  const fake = fakeClock(), recovery = createAutoResumeSupervisor({ clock: fake.clock });
  recovery.start({ childId: 'child', attempt: async () => ({ outcome: 'retry',
    reason: 'provider-unavailable', healthUnavailable: true }) });
  const delays = [];
  for (let i = 0; i < 5; i++) delays.push(await fake.advance());
  assert.deepEqual(delays, [30_000, 60_000, 120_000, 240_000, 300_000]);
  assert.equal(recovery.status('child').status, 'exhausted');
  assert.equal(recovery.status('child').attempts, 5);
});

test('uncertain failure is held without further attempts', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  recovery.start({ childId: 'child', attempt: async () => ({ outcome: 'held', reason: 'cleanup-unconfirmed' }) });
  await fake.advance();
  assert.equal(recovery.status('child').status, 'held');
  assert.equal(fake.pending.length, 0);
});

test('local settlement defers without spending the only continuation attempt', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  const attempts = [];
  const childId = 'local-settlement';
  recovery.start({ childId, kind: 'empty-result-follow-up', attemptLimit: 1, attempt: async ({ number }) => {
    attempts.push(number);
    return attempts.length < 4
      ? { outcome: 'defer', reason: 'follow-up-settlement-pending' } : { outcome: 'recovered' };
  } });
  assert.equal(await fake.advance(), 30_000);
  assert.equal(recovery.status(childId).attempts, 0);
  assert.equal(await fake.advance(), 1_000);
  assert.equal(await fake.advance(), 2_000);
  assert.equal(await fake.advance(), 4_000);
  assert.deepEqual(attempts, [1, 1, 1, 1]);
  assert.equal(recovery.status(childId).attempts, 1);
  assert.equal(recovery.status(childId).status, 'recovered');
  assert.equal(fake.pending.length, 0);
});

test('writer holds retry only while output may still drain', async () => {
  const fake = fakeClock(), recovery = createAutoResumeSupervisor({ clock: fake.clock });
  let checks = 0, attempts = 0;
  recovery.start({ childId: 'writer', attempt: async ({ previousReason }) => {
    attempts++;
    if (shouldProbeResumeProvider(previousReason)) checks++;
    if (attempts === 3) return { outcome: 'recovered' };
    const code = 'prior_writer_unreconciled';
    const retry = canRetryResumeRefusal({ status: 'failed', delivery: 'not-dispatched',
      hasRecoveryHold: false, code, releaseNextAction: 'await-output-drain' });
    return { outcome: retry ? 'retry' : 'held', reason: code };
  } });
  await fake.advance(); await fake.advance(); await fake.advance();
  assert.equal(recovery.status('writer').status, 'recovered');
  assert.equal(checks, 1);
  assert.equal(attempts, 3);
  assert.equal(fake.pending.length, 0);
});

test('writer holds without a drain expectation hold immediately without burning attempts', async () => {
  const base = { status: 'failed', delivery: 'not-dispatched', hasRecoveryHold: false,
    code: 'prior_writer_unreconciled' };
  for (const next of ['retain-and-inspect', 'requalify-route', 'owner-reconcile-effect', 'none', null, 'garbage'])
    assert.equal(canRetryResumeRefusal({ ...base, releaseNextAction: next }), false, String(next));
  assert.equal(canRetryResumeRefusal(base), false, 'absent next action holds');
  for (const code of ['prior_writer_unreconciled', 'checkout_ownership_fenced'])
    assert.equal(canRetryResumeRefusal({ status: 'failed', delivery: 'not-dispatched',
      hasRecoveryHold: false, code, releaseNextAction: 'await-output-drain' }), true, code);
});

test('a later hold cannot erase a completed recovery result or its attempt count', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  recovery.start({ childId: 'child', attempt: async () => ({ outcome: 'recovered' }) });
  await fake.advance();
  recovery.hold('child', 'host-descendants-unconfirmed');
  assert.equal(recovery.status('child').status, 'recovered');
  assert.equal(recovery.status('child').attempts, 1);
});

test('a cancelled preparation cannot register a later retry', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  const prepared = recovery.prepare('child');
  assert.equal(recovery.status('child').status, 'preparing');
  assert.equal(recovery.stop('child', 'owner-cancelled'), true);
  assert.equal(recovery.isCurrent(prepared), false);
  assert.equal(recovery.start({ childId: 'child', prepared, attempt: async () => ({ outcome: 'recovered' }) }), false);
  assert.equal(recovery.status('child').status, 'cancelled');
  assert.equal(fake.pending.length, 0);
  assert.equal(recovery.clear('child'), true);
  assert.equal(recovery.status('child'), null);
});

test('the fifth attempt stays observable while it is in flight', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  let release, current;
  const gate = new Promise(resolve => { release = resolve; });
  recovery.start({ childId: 'child', attempt: async ({ number, isCurrent }) => {
    if (number < 5) return { outcome: 'retry', reason: 'temporary' };
    current = isCurrent; await gate; return { outcome: 'recovered' };
  } });
  for (let i = 0; i < 4; i++) await fake.advance();
  const fifth = fake.advance();
  await Promise.resolve();
  assert.equal(recovery.status('child').status, 'attempting');
  assert.equal(recovery.status('child').inFlight, true);
  assert.equal(current(), true);
  release(); await fifth;
  assert.equal(recovery.status('child').inFlight, false);
  assert.equal(recovery.status('child').status, 'recovered');
});

test('empty-result follow-up evidence is bound to the exact attempt and prompt', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  const tokens = [];
  recovery.start({ childId: 'child', kind: 'empty-result-follow-up', attemptLimit: 2,
    attempt: async ({ attemptToken }) => {
      tokens.push(attemptToken);
      if (tokens.length === 1) {
        // Generic attempting is not a send, and absent evidence stays preparing.
        assert.deepEqual(recovery.status('child').followUp, { phase: 'preparing', delivery: 'unconfirmed' });
        assert.equal(recovery.noteFollowUp('child', {}, { promptMessageId: 'prompt-a', sent: true }), false);
        assert.equal(recovery.noteFollowUp('child', attemptToken, { sent: true }), false);
        recovery.noteFollowUp('child', attemptToken, { promptMessageId: 'prompt-a' });
        assert.deepEqual(recovery.status('child').followUp, { phase: 'preparing', delivery: 'unconfirmed' });
        recovery.noteFollowUp('child', attemptToken, { promptMessageId: 'prompt-a', working: true });
        assert.equal(recovery.status('child').followUp.phase, 'preparing', 'working before a write is not sent');
        recovery.noteFollowUp('child', attemptToken, { promptMessageId: 'prompt-a', sent: true });
        assert.deepEqual(recovery.status('child').followUp, { phase: 'working', delivery: 'unconfirmed' });
        assert.equal(recovery.noteFollowUp('child', attemptToken, { promptMessageId: 'prompt-b', observed: true }), false);
        recovery.noteFollowUp('child', attemptToken, { promptMessageId: 'prompt-a', observed: true });
        assert.deepEqual(recovery.status('child').followUp, { phase: 'working', delivery: 'observed' });
        assert.equal(JSON.stringify(recovery.status('child')).includes('prompt-a'), false, 'raw ids stay private');
        return { outcome: 'retry', reason: 'empty-result' };
      }
      // A new attempt resets evidence and rejects the stale token.
      assert.deepEqual(recovery.status('child').followUp, { phase: 'preparing', delivery: 'unconfirmed' });
      assert.equal(recovery.noteFollowUp('child', tokens[0], { promptMessageId: 'prompt-a', sent: true }), false);
      recovery.noteFollowUp('child', attemptToken, { promptMessageId: 'prompt-b', sent: true });
      assert.deepEqual(recovery.status('child').followUp, { phase: 'sent', delivery: 'unconfirmed' });
      return { outcome: 'recovered' };
    } });
  assert.deepEqual(recovery.status('child').followUp, { phase: 'preparing', delivery: 'unconfirmed' });
  await fake.advance();
  assert.equal(recovery.status('child').status, 'waiting');
  await fake.advance();
  assert.equal(recovery.status('child').status, 'recovered');
  assert.deepEqual(recovery.status('child').followUp, { phase: 'completed', delivery: 'unconfirmed' },
    'recovered is completed without fabricating observed delivery proof');
});

test('unverified follow-up output and stale attempts never upgrade delivery', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  let savedToken;
  recovery.start({ childId: 'child', kind: 'empty-result-follow-up', attemptLimit: 1,
    attempt: async ({ attemptToken }) => {
      savedToken = attemptToken;
      recovery.noteFollowUp('child', attemptToken, { promptMessageId: 'prompt-a' });
      recovery.noteFollowUp('child', attemptToken, { promptMessageId: 'prompt-a', sent: true, working: true });
      // Sent plus live working, with no prompt response milestone noted, is
      // still unconfirmed delivery.
      assert.deepEqual(recovery.status('child').followUp, { phase: 'working', delivery: 'unconfirmed' });
      return { outcome: 'held', reason: 'follow-up-unverified' };
    } });
  await fake.advance();
  const settled = recovery.status('child');
  assert.equal(settled.status, 'held');
  assert.deepEqual(settled.followUp, { phase: 'sent', delivery: 'unconfirmed' });
  // A stale attempt token cannot change a settled job at all.
  assert.equal(recovery.noteFollowUp('child', savedToken, { promptMessageId: 'prompt-a', observed: true }), false);
  assert.equal(recovery.noteFollowUp('child', savedToken, { promptMessageId: 'prompt-b', sent: true }), false);
  assert.deepEqual(recovery.status('child'), settled);
});

test('ordinary resume jobs expose no follow-up evidence', async () => {
  const fake = fakeClock();
  const recovery = createAutoResumeSupervisor({ clock: fake.clock });
  recovery.start({ childId: 'child', attempt: async () => ({ outcome: 'recovered' }) });
  assert.equal('followUp' in recovery.status('child'), false);
  await fake.advance();
  assert.equal('followUp' in recovery.status('child'), false);
});

test('checkout ownership fence retries locally without repeated provider probes', async () => {
  const fake = fakeClock(), recovery = createAutoResumeSupervisor({ clock: fake.clock });
  const childId = String(0);
  let checks = 0, attempts = 0;
  recovery.start({ childId, attempt: async ({ previousReason }) => {
    attempts++;
    if (shouldProbeResumeProvider(previousReason)) checks++;
    if (attempts === 3) return { outcome: 'recovered' };
    const code = 'checkout_ownership_fenced';
    const retry = canRetryResumeRefusal({ status: 'failed', delivery: 'not-dispatched',
      hasRecoveryHold: false, code, releaseNextAction: 'await-output-drain' });
    return { outcome: retry ? 'retry' : 'held', reason: code };
  } });
  await fake.advance(); await fake.advance(); await fake.advance();
  assert.equal(recovery.status(childId).status, 'recovered');
  assert.equal(checks, 1);
  assert.equal(attempts, 3);
  assert.equal(fake.pending.length, 0);
});

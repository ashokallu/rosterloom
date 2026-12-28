// Busy writable Workhorse follow-ups via native ingress.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createReuseFixture } from './host-isolated-worktree-reuse.fixture.mjs';

async function waitForFollowUp(fx, childId, messageId, state) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const view = (await fx.host.read({ conversationId: 'parent', childId })).json;
    const item = view.followUps?.recent?.find(row => row.messageId === messageId && row.state === state);
    if (item) return item;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`queued Workhorse follow-up did not reach ${state}`);
}

test('busy same-role Workhorse follow-up queues, holds, then delivers', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'first workhouse work',
  });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  // Same-session, same-role/tuple/target while busy: must queue, not dispatch.
  const queued = await fx.invokeNativeSend({
    childId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work',
  });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  assert.equal(queued.body.queued, true);
  assert.equal(queued.body.delivery, 'queued');
  assert.equal(queued.body.completion, 'queued');
  assert.equal(calls, 1, 'queued Workhorse follow-up must not dispatch while busy');
  const busyView = (await fx.host.read({ conversationId: 'parent', childId })).json;
  assert.equal(busyView.followUps.queueLength, 1);
  assert.equal(busyView.followUps.items[0].text, 'follow-up workhouse work');
  releaseFirst();
  assert.equal((await first).ok, true);
  // Wait for the drain to dispatch the queued prompt.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('queued Workhorse follow-up did not dispatch')), 30000);
    const poll = setInterval(() => {
      if (calls === 2) { clearInterval(poll); clearTimeout(timer); resolve(); }
    }, 50);
  });
  assert.equal(calls, 2);
  assert.equal((await waitForFollowUp(fx, childId, queued.body.messageId, 'delivered')).delivery, 'delivered');
  const after = (await fx.host.read({ conversationId: 'parent', childId })).json;
  assert.ok(after.child.messages.filter(m => m.actor !== 'agent').some(m => m.text === 'follow-up workhouse work'));
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('queued Workhorse follow-up is not delivered after readiness is revoked', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'first workhouse work',
  });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({
    childId,
    agentKind: 'muse',
    modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work',
  });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  assert.equal(queued.body.queued, true);
  assert.equal(calls, 1);
  // Revoke runtime readiness before the drain rechecks the adapter.
  fx.adapterEligible.muse = false;
  await fx.host.eligibleAgents({ kind: 'muse' });
  releaseFirst();
  assert.equal((await first).ok, true);
  // The queued item must fail without a second provider call.
  const retired = await waitForFollowUp(fx, childId, queued.body.messageId, 'failed');
  assert.equal(calls, 1, 'revoked queued follow-up must not dispatch');
  // The prompt remains as not-dispatched history evidence, but is never
  // delivered to the provider (calls stays 1) and retires as failed.
  assert.equal(retired.delivery, 'not-dispatched');
  const refusedView = (await fx.host.read({ conversationId: 'parent', childId, includeHistory: true })).json;
  const refusedActivity = refusedView.child.activity?.findLast(entry => entry.messageId === queued.body.messageId);
  // Nothing was sent, so the text stays an editable queue draft and never
  // enters the transcript or its activity.
  assert.equal(refusedActivity, undefined);
  assert.equal(refusedView.child.messages.some(entry => entry.messageId === queued.body.messageId), false);
  assert.equal(retired.text, 'follow-up workhouse work');
  fx.adapterEligible.muse = true;
  await fx.host.eligibleAgents({ kind: 'muse' });
  const retry = await fx.invokeNativeSend({
    childId, agentKind: 'muse', modelId: fx.museSeat.model,
    writeScope: { prefixes: ['src'] }, message: 'continue after the refused queue item',
  });
  assert.equal(retry.ok, true, JSON.stringify(retry.body));
  assert.equal(calls, 2, 'the retained idle session can receive a new authorized follow-up');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('queued Workhorse follow-up is not delivered after the turn grant is revoked', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhorse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  assert.equal(queued.body.queued, true);
  const revoked = await fx.host.revokeGrant({ conversationId: 'parent', threadId: 'parent', turnId: 'turn' });
  assert.equal(revoked.ok, true, revoked.error);
  releaseFirst();
  assert.equal((await first).ok, true);
  const retired = await waitForFollowUp(fx, childId, queued.body.messageId, 'failed');
  assert.equal(retired.delivery, 'not-dispatched');
  assert.equal(calls, 1, 'revoked write grant must prevent the queued provider call');
  const replacement = await fx.host.prepareGrant(fx.selection);
  assert.equal(replacement.ok, true, replacement.error);
  const committed = await fx.host.grantCommit({ ...fx.selection, threadId: 'parent', turnId: 'next-turn',
    intentId: replacement.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  const continued = await fx.invokeNativeSend({ childId, sourceTurnId: 'next-turn',
    writeScope: { prefixes: ['src'] }, message: 'continue under the new grant' });
  assert.equal(continued.ok, true, JSON.stringify(continued.body));
  assert.equal(calls, 2, 'a fresh grant can continue the same retained session');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

async function queuedRevision(fx, childId, messageId) {
  const full = await fx.host.readQueuedFollowUpText({ conversationId: 'parent', childId, messageId });
  assert.equal(full.ok, true);
  return full.json.revision;
}

async function supersedeTurn(fx, selection, turnId) {
  // Desktop announces the native turn; a queued lease only accepts turns it observed.
  fx.notifyNative({ method: 'turn/started', params: { threadId: 'parent', turn: { id: turnId } } });
  const replacement = await fx.host.prepareGrant(selection);
  assert.equal(replacement.ok, true, replacement.error);
  const committed = await fx.host.grantCommit({ ...selection, threadId: 'parent', turnId,
    intentId: replacement.json.intentId });
  assert.equal(committed.ok, true, committed.error);
  return committed;
}

test('queued follow-up delivers after an ordinary turn supersede with the same selection', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  assert.equal(queued.body.queued, true);
  // Ordinary turn change: new turn, identical selection. Not a revocation.
  await supersedeTurn(fx, fx.selection, 'next-turn');
  releaseFirst();
  assert.equal((await first).ok, true);
  const retired = await waitForFollowUp(fx, childId, queued.body.messageId, 'delivered');
  assert.equal(retired.delivery, 'delivered');
  assert.equal(calls, 2, 'the queued message is delivered exactly once after supersede');
  const after = (await fx.host.read({ conversationId: 'parent', childId })).json;
  assert.equal(after.child.messages.filter(m => m.text === 'follow-up workhouse work').length, 1,
    'the queued prompt appears exactly once');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('queued follow-up is not delivered after supersede with a changed selection', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  assert.equal(queued.body.queued, true);
  // Changed selection: muse is deselected, so the current grant no longer
  // authorizes this session.
  const changed = { ...fx.selection, agentKinds: ['pi', 'codex-acp', 'agy'],
    agentConfigs: [fx.piTuple, fx.codexTuple, fx.revTuple] };
  await supersedeTurn(fx, changed, 'next-turn');
  releaseFirst();
  assert.equal((await first).ok, true);
  const retired = await waitForFollowUp(fx, childId, queued.body.messageId, 'failed');
  assert.equal(retired.delivery, 'not-dispatched');
  assert.equal(calls, 1, 'a changed selection must prevent the queued provider call');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('queued follow-up stays failed after explicit revoke even when a new grant re-authorizes', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  assert.equal(queued.body.queued, true);
  const revoked = await fx.host.revokeGrant({ conversationId: 'parent', threadId: 'parent', turnId: 'turn' });
  assert.equal(revoked.ok, true, revoked.error);
  // A later grant with the same selection does not revive the revoked queue.
  await supersedeTurn(fx, fx.selection, 'next-turn');
  releaseFirst();
  assert.equal((await first).ok, true);
  const retired = await waitForFollowUp(fx, childId, queued.body.messageId, 'failed');
  assert.equal(retired.delivery, 'not-dispatched');
  assert.equal(calls, 1, 'explicit revocation must not be overridden by a later grant');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('queued follow-ups deliver exactly once in order across a supersede', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queuedA = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'queued notice A' });
  const queuedB = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'queued notice B' });
  assert.equal(queuedA.body.queued, true);
  assert.equal(queuedB.body.queued, true);
  await supersedeTurn(fx, fx.selection, 'next-turn');
  releaseFirst();
  assert.equal((await first).ok, true);
  assert.equal((await waitForFollowUp(fx, childId, queuedA.body.messageId, 'delivered')).delivery, 'delivered');
  assert.equal((await waitForFollowUp(fx, childId, queuedB.body.messageId, 'delivered')).delivery, 'delivered');
  assert.equal(calls, 3, 'first prompt plus each queued prompt hit the provider exactly once');
  const after = (await fx.host.read({ conversationId: 'parent', childId })).json;
  assert.equal(after.child.messages.filter(m => m.text === 'queued notice A').length, 1);
  assert.equal(after.child.messages.filter(m => m.text === 'queued notice B').length, 1);
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('queued follow-up is retired when the child is cancelled after a supersede', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  assert.equal(queued.body.queued, true);
  await supersedeTurn(fx, fx.selection, 'next-turn');
  const cancelling = fx.host.cancel({ conversationId: 'parent', childId });
  releaseFirst();
  assert.equal((await first).ok, true);
  assert.equal((await cancelling).ok, true);
  const retired = await waitForFollowUp(fx, childId, queued.body.messageId, 'failed');
  assert.equal(calls, 1, 'a cancelled queued follow-up must never reach the provider');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('queued follow-up stays failed when the rebound grant is revoked before drain', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  // Rebound grant (same selection, new turn), then revoked before drain.
  await supersedeTurn(fx, fx.selection, 'next-turn');
  const revoked = await fx.host.revokeGrant({ conversationId: 'parent', threadId: 'parent', turnId: 'next-turn' });
  assert.equal(revoked.ok, true, revoked.error);
  releaseFirst();
  assert.equal((await first).ok, true);
  const retired = await waitForFollowUp(fx, childId, queued.body.messageId, 'failed');
  assert.equal(retired.delivery, 'not-dispatched');
  assert.equal(calls, 1, 'a grant revoked after the rebind point must not dispatch');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('queued follow-up stays failed after supersede with the workhorse role disabled', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  // Changed selection: same tuples, but the Workhorse role is disabled for
  // the new turn. The queued item's role can no longer authorize.
  const changed = { ...fx.selection, councilPreferences: { ...fx.selection.councilPreferences,
    parallelAgents: { ...fx.selection.councilPreferences.parallelAgents, workhorse: 0 } } };
  await supersedeTurn(fx, changed, 'next-turn');
  releaseFirst();
  assert.equal((await first).ok, true);
  const retired = await waitForFollowUp(fx, childId, queued.body.messageId, 'failed');
  assert.equal(retired.delivery, 'not-dispatched');
  assert.equal(calls, 1, 'a disabled role must prevent the queued provider call');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('a stale source turn cannot edit after supersede, but the current turn can', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  await supersedeTurn(fx, fx.selection, 'next-turn');
  // Stale orchestrator identity (originating turn) must refuse even though
  // the current selection still authorizes the child.
  const stale = await fx.host.editQueuedFollowUp({ conversationId: 'parent', childId,
    messageId: queued.body.messageId, expectedRevision: await queuedRevision(fx, childId, queued.body.messageId), message: 'stale turn words', sourceTurnId: 'turn' });
  assert.equal(stale.ok, false, 'a superseded source turn must not edit');
  assert.equal(stale.code, 'follow_up_authority_revoked');
  // Panel path (no source turn) still edits under the current selection.
  const fresh = await fx.host.editQueuedFollowUp({ conversationId: 'parent', childId,
    messageId: queued.body.messageId, expectedRevision: await queuedRevision(fx, childId, queued.body.messageId), message: 'current turn words' });
  assert.equal(fresh.ok, true, fresh.error);
  releaseFirst();
  assert.equal((await first).ok, true);
  await waitForFollowUp(fx, childId, queued.body.messageId, 'delivered');
  assert.equal(calls, 2, 'the current-turn edit is what delivers');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('a role-disabled grant cannot edit a workhorse queued message, but panel can', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhorse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  const disabled = { ...fx.selection, councilPreferences: { ...fx.selection.councilPreferences,
    parallelAgents: { ...fx.selection.councilPreferences.parallelAgents, workhorse: 0 } } };
  const revision = await queuedRevision(fx, childId, queued.body.messageId);
  await supersedeTurn(fx, disabled, 'next-turn');
  const unreadable = await fx.host.readQueuedFollowUpText({ conversationId: 'parent', childId,
    messageId: queued.body.messageId });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.code, 'follow_up_authority_revoked');
  // Orchestrator path: current workhorse role is disabled for this turn.
  const codexEdit = await fx.host.editQueuedFollowUp({ conversationId: 'parent', childId,
    messageId: queued.body.messageId, expectedRevision: revision, message: 'role-down words', sourceTurnId: 'next-turn' });
  assert.equal(codexEdit.ok, false, 'a role-disabled turn must not edit the queued message');
  assert.equal(codexEdit.code, 'follow_up_authority_revoked');
  const codexDelete = await fx.host.deleteQueuedFollowUp({ conversationId: 'parent', childId,
    messageId: queued.body.messageId, sourceTurnId: 'next-turn' });
  assert.equal(codexDelete.ok, false, 'a role-disabled turn must not delete the queued message');
  assert.equal(codexDelete.code, 'follow_up_authority_revoked');
  // Panel path has no source turn and stays permitted for the owner.
  const panelEdit = await fx.host.editQueuedFollowUp({ conversationId: 'parent', childId,
    messageId: queued.body.messageId, expectedRevision: revision, message: 'panel words' });
  assert.equal(panelEdit.ok, true, panelEdit.error);
  const panelDelete = await fx.host.deleteQueuedFollowUp({ conversationId: 'parent', childId,
    messageId: queued.body.messageId });
  assert.equal(panelDelete.ok, true, panelDelete.error);
  releaseFirst();
  assert.equal((await first).ok, true);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(calls, 1, 'the panel-deleted message never dispatches');
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

test('a deselected tuple cannot edit a queued message, but panel can', async (t) => {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const first = fx.invokeNativeSend({ writeScope: { prefixes: ['src'] }, message: 'first workhorse work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const queued = await fx.invokeNativeSend({ childId, writeScope: { prefixes: ['src'] },
    message: 'follow-up workhouse work' });
  assert.equal(queued.ok, true, JSON.stringify(queued.body));
  const deselected = { ...fx.selection, agentKinds: ['pi', 'codex-acp', 'agy'],
    agentConfigs: [fx.piTuple, fx.codexTuple, fx.revTuple] };
  await supersedeTurn(fx, deselected, 'next-turn');
  const codexEdit = await fx.host.editQueuedFollowUp({ conversationId: 'parent', childId,
    messageId: queued.body.messageId, expectedRevision: await queuedRevision(fx, childId, queued.body.messageId), message: 'deselected words', sourceTurnId: 'next-turn' });
  assert.equal(codexEdit.ok, false, 'a deselected tuple must not edit the queued message');
  assert.equal(codexEdit.code, 'follow_up_authority_revoked');
  const panelEdit = await fx.host.editQueuedFollowUp({ conversationId: 'parent', childId,
    messageId: queued.body.messageId, expectedRevision: await queuedRevision(fx, childId, queued.body.messageId), message: 'panel words' });
  assert.equal(panelEdit.ok, true, panelEdit.error);
  releaseFirst();
  assert.equal((await first).ok, true);
  fx.sessionHooks.museSend = null;
  await fx.host.shutdown();
});

// A direct follow-up may narrow a whole-checkout writer to a declared scope. A
// session that already has a narrower scope keeps it. The host
// publishes that scope only when the turn settles, so anything queued behind
// it was accepted while the previous scope was still the live one.
async function queueBehindScopeChange(t, { runningScope, queuedScope, beforeRelease }) {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseRunning;
  let enteredRunning;
  const runningEntered = new Promise(resolve => { enteredRunning = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 2) {
      enteredRunning();
      await new Promise(resolve => { releaseRunning = resolve; });
    }
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const started = await fx.invokeNativeSend({ writeScope: { prefixes: ['.'] }, message: 'initial work' });
  assert.equal(started.ok, true);
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  const running = fx.invokeNativeSend({ childId, writeScope: runningScope, message: 'running work' });
  // Fail at once when the host refuses the turn instead of waiting for it.
  await Promise.race([runningEntered, running.then((result) => {
    throw new Error(`the running turn settled before the adapter: ${result.body.code ?? result.body.error}`);
  })]);
  const queued = await fx.invokeNativeSend({ childId, writeScope: queuedScope, message: 'queued work' });
  assert.equal(queued.body.queued, true);
  await beforeRelease?.(fx);
  releaseRunning();
  assert.equal((await running).ok, true);
  const settled = async (state) => {
    const item = await waitForFollowUp(fx, childId, queued.body.messageId, state);
    const after = (await fx.host.read({ conversationId: 'parent', childId })).json;
    fx.sessionHooks.museSend = null;
    await fx.host.shutdown();
    return { item, calls, copies: after.child.messages.filter(m => m.text === 'queued work').length };
  };
  return settled;
}

for (const rollover of [false, true]) {
  test(`queued follow-up delivers once under the scope its running turn publishes${rollover ? ' across a turn supersede' : ''}`, async (t) => {
    const settled = await queueBehindScopeChange(t, {
      runningScope: { prefixes: ['docs'] }, queuedScope: { prefixes: ['docs'] },
      beforeRelease: rollover ? fx => supersedeTurn(fx, fx.selection, 'next-turn') : null,
    });
    const { item, calls, copies } = await settled('delivered');
    assert.equal(item.delivery, 'delivered');
    assert.equal(calls, 3);
    assert.equal(copies, 1);
  });
}

for (const [name, runningScope, queuedScope] of [
  ['a scope the running turn did not publish', { prefixes: ['src'] }, { prefixes: ['docs'] }],
  ['the previous scope after the running turn published another', { prefixes: ['docs'] }, { prefixes: ['src'] }],
]) {
  test(`queued follow-up is not delivered with ${name}`, async (t) => {
    const settled = await queueBehindScopeChange(t, { runningScope, queuedScope });
    const { item, calls } = await settled('failed');
    assert.equal(item.delivery, 'not-dispatched');
    assert.equal(calls, 2);
  });
}

test('queued follow-up matching the published scope is still denied after revocation', async (t) => {
  const settled = await queueBehindScopeChange(t, {
    runningScope: { prefixes: ['docs'] }, queuedScope: { prefixes: ['docs'] },
    beforeRelease: async (fx) => {
      await supersedeTurn(fx, fx.selection, 'next-turn');
      const revoked = await fx.host.revokeGrant({ conversationId: 'parent', threadId: 'parent', turnId: 'next-turn' });
      assert.equal(revoked.ok, true);
    },
  });
  const { item, calls } = await settled('failed');
  assert.equal(item.delivery, 'not-dispatched');
  assert.equal(calls, 2);
});

// The owner's next message can retire the turn after the queue has claimed a
// follow-up and written its dispatch marker, but before the adapter is called.
// `retireWhen` sees the durable queue row and send intent at each owner check.
async function queueRetiredAfterClaim(t, { intentId, retireWhen = () => false, onRetire = null, queuedReply = null }) {
  const fx = await createReuseFixture(t);
  let calls = 0;
  let releaseFirst;
  let enteredFirst;
  const firstEntered = new Promise(resolve => { enteredFirst = resolve; });
  fx.sessionHooks.museSend = async () => {
    calls += 1;
    if (calls === 1) {
      enteredFirst();
      await new Promise(resolve => { releaseFirst = resolve; });
    } else if (calls === 2 && queuedReply !== null) return queuedReply();
    return {
      messages: [{ actor: 'agent', messageId: `reply-${calls}`, text: 'complete' }],
      turnComplete: true, sessionClosed: false, cleanupComplete: false,
      sessionRetained: true, nextJobId: `muse-job-${calls}`,
    };
  };
  const durable = () => {
    const records = readdirSync(fx.rootDir, { recursive: true }).filter(name => name.endsWith('.json')).flatMap(name => {
      try { return [JSON.parse(readFileSync(path.join(fx.rootDir, name), 'utf8'))]; } catch { return []; }
    }).filter(record => record?.intentId === intentId);
    const recorded = readdirSync(fx.rootDir, { recursive: true }).some(name => {
      if (!/\.jsonl?$/.test(name) || name.includes('follow-up') || name.includes('send-intents')) return false;
      try { return /"stage":\s*"recorded"/.test(readFileSync(path.join(fx.rootDir, name), 'utf8').split('queued work')[1] ?? ''); }
      catch { return false; }
    });
    return { recorded, row: records.find(record => record.state === 'dispatching') ?? null,
      intent: records.find(record => typeof record.contactPossible === 'boolean') ?? null };
  };
  const scope = { prefixes: ['src'] };
  const first = fx.invokeNativeSend({ writeScope: scope, message: 'first work' });
  await firstEntered;
  const childId = (await fx.host.list({ conversationId: 'parent' })).json.children[0].childId;
  let retired = false;
  const queued = await fx.invokeNativeSend({ childId, intentId, writeScope: scope, message: 'queued work',
    assertCurrentHook: () => {
      if (!retired && retireWhen(durable())) {
        retired = true;
        onRetire?.(fx);
      }
      if (retired) throw new Error('the native turn retired');
    } });
  assert.equal(queued.body.queued, true, JSON.stringify(queued.body));
  releaseFirst();
  assert.equal((await first).ok, true);
  // Keep reading while the drain settles, as an open panel does. A read must
  // not settle the claimed row before the queue records its own refusal.
  let item = null;
  for (const deadline = Date.now() + 10000; item === null && Date.now() < deadline;) {
    const view = (await fx.host.read({ conversationId: 'parent', childId })).json;
    item = view.followUps?.recent?.find(row => row.messageId === queued.body.messageId && row.state === 'failed') ?? null;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.notEqual(item, null, 'the queued follow-up must fail');
  assert.equal(retired, queuedReply === null, 'the turn must retire after the queue claimed the follow-up');
  return { fx, childId, item, scope, callCount: () => calls };
}

for (const [name, retireWhen, reason] of [
  ['before the message is recorded', ({ row }) => row !== null, /revoked before ACP dispatch/],
  ['during output setup', (() => {
    let checks = 0;
    // The owner checks that follow the recorded message come after its append.
    return ({ row, recorded }) => row !== null && recorded && ++checks > 3;
  })(), /revoked during output setup/],
  ['after the contact marker is written', ({ row, intent }) => row !== null && intent?.contactPossible === true,
    /revoked before follow-up invocation/],
]) {
  test(`a claimed follow-up whose turn retires ${name} is not dispatched and leaves the session reusable`, async (t) => {
    const intentId = 'queued_retired_intent';
    const { fx, childId, item, scope, callCount } = await queueRetiredAfterClaim(t, { intentId, retireWhen });
    assert.match(item.reason, reason);
    assert.equal(callCount(), 1);
    assert.equal(item.delivery, 'not-dispatched');
    await supersedeTurn(fx, fx.selection, 'next-turn');
    const replay = await fx.invokeNativeSend({ childId, intentId, sourceTurnId: 'next-turn', writeScope: scope,
      message: 'queued work' });
    assert.equal(replay.ok, false, 'the settled intent replays its refusal');
    assert.equal(callCount(), 1, 'a refused intent is never dispatched again');
    const fresh = await fx.invokeNativeSend({ childId, intentId: 'fresh_intent', sourceTurnId: 'next-turn',
      writeScope: scope, message: 'fresh work' });
    assert.equal(fresh.ok, true, JSON.stringify(fresh.body));
    assert.equal(callCount(), 2);
  });
}

test('a claimed follow-up whose refusal could not be settled is reusable once its intent proves no contact', async (t) => {
  let intents;
  const { fx, childId, item, scope, callCount } = await queueRetiredAfterClaim(t, { intentId: 'unsettled_intent',
    retireWhen: ({ row }) => row !== null,
    onRetire: (fixture) => {
      const entry = readdirSync(fixture.rootDir, { recursive: true }).find(name => path.basename(name) === 'send-intents');
      intents = path.join(fixture.rootDir, entry);
      chmodSync(intents, 0o500);
    } });
  chmodSync(intents, 0o700);
  assert.equal(item.delivery, 'uncertain', 'an unrecorded settlement stays uncertain');
  assert.equal(callCount(), 1);
  await supersedeTurn(fx, fx.selection, 'next-turn');
  const fresh = await fx.invokeNativeSend({ childId, intentId: 'fresh_intent', sourceTurnId: 'next-turn',
    writeScope: scope, message: 'fresh work' });
  assert.equal(fresh.ok, true, JSON.stringify(fresh.body));
  assert.equal(callCount(), 2);
});

test('a queued follow-up lost after adapter invocation stays uncertain and blocks a fresh follow-up', async (t) => {
  const { fx, childId, item, scope, callCount } = await queueRetiredAfterClaim(t, { intentId: 'lost_intent',
    queuedReply: () => { throw new Error('connection lost'); } });
  assert.equal(item.delivery, 'uncertain');
  assert.equal(callCount(), 2);
  await supersedeTurn(fx, fx.selection, 'next-turn');
  const fresh = await fx.invokeNativeSend({ childId, intentId: 'fresh_intent', sourceTurnId: 'next-turn',
    writeScope: scope, message: 'fresh work' });
  assert.equal(fresh.ok, false);
  assert.equal(callCount(), 2, 'an uncertain delivery must not be followed by another prompt');
});

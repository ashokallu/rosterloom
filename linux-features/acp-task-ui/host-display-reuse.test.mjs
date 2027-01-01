// An open conversation is read several times a second, so ordinary display
// reads reuse recent checkout checks and sibling lists for a few seconds.
// These tests use the real host, store and Git. They prove that reuse never
// reaches a resume check, a complete read or an action, that a replaced
// checkout is noticed at once, and that no evidence crosses between chats.
import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { cp, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createAcpChildTaskHost } from './host-child-task-service.mjs';
import { createReuseFixture } from './host-isolated-worktree-reuse.fixture.mjs';

const REUSE_MS = 5_000;

function countGit(t) {
  let count = 0;
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    if ([options.file, ...options.args ?? []].some(part => path.basename(String(part)) === 'git')) count += 1;
    return spawn.call(this, options);
  });
  return async operation => { count = 0; const value = await operation(); return { count, value }; };
}

// Moves only the clock that ages reused evidence.
function agedClock(t) {
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  return ms => { offset += ms; };
}

async function isolatedSession(t) {
  const fx = await createReuseFixture(t);
  const sent = await fx.invokeNativeSend({ message: 'Create a checkout' });
  assert.equal(sent.ok, true, 'the session starts');
  const childId = sent.body.childId;
  const read = async (extra = {}) => {
    const result = await fx.host.read({ conversationId: 'parent', childId, ...extra });
    assert.equal(result.ok, true, 'the read succeeds');
    return result.json.child;
  };
  const checkout = (await read({ complete: true })).worktree.path;
  await fx.recordFixtureRelease(childId);
  const reopen = async () => {
    const sessions = fx.observedSessions.length;
    const result = await fx.invokeNativeSend({ reopenChildId: childId, agentKind: 'pi',
      modelId: fx.piSeat.model, message: 'Use the saved checkout' });
    return { code: result.body.code, started: fx.observedSessions.length - sessions };
  };
  return { fx, childId, read, checkout, reopen };
}

test('ordinary reads reuse one checkout check while complete and resume reads check again', async t => {
  const { read, reopen } = await isolatedSession(t);
  const git = countGit(t), age = agedClock(t);
  age(REUSE_MS);
  const first = await git(() => read());
  assert.equal(first.value.worktreeVerification, 'verified');
  assert.ok(first.count > 0, 'the first display read checks the checkout');
  const repeated = await git(async () => { for (let index = 0; index < 5; index++) await read(); });
  assert.ok(repeated.count < first.count, 'five repeated display reads cost less than one check');
  const withoutCheck = repeated.count / 5;
  for (const extra of [{ complete: true }, { resumePreflight: true }]) {
    const fresh = await git(() => read(extra));
    assert.equal(fresh.value.worktreeVerification, 'verified');
    assert.ok(fresh.count > withoutCheck, 'an exact read never reuses the display check');
  }
  age(REUSE_MS);
  assert.ok((await git(() => read())).count > withoutCheck, 'expired evidence is checked again');
  assert.deepEqual(await reopen(), { code: 'checkout_transfer_unavailable', started: 0 },
    'an unchanged checkout passes the checkout check and reaches the separate writer-release rule');
});

const replacements = {
  'a removed checkout': async ({ checkout }) => rename(checkout, `${checkout}.original`),
  'an equivalent clone at the same path': async ({ checkout }) => {
    await rename(checkout, `${checkout}.original`);
    await cp(`${checkout}.original`, checkout, { recursive: true, preserveTimestamps: true });
  },
  'replaced Git storage inside the same directory': async ({ checkout }) => {
    const git = path.join(checkout, '.git');
    await rename(git, `${git}.original`);
    await cp(`${git}.original`, git, { recursive: true, preserveTimestamps: true });
  },
  'replaced Git objects': async ({ checkout }) => {
    const objects = path.join(checkout, '.git', 'objects');
    await rename(objects, `${objects}.original`);
    await cp(`${objects}.original`, objects, { recursive: true, preserveTimestamps: true });
  },
  'a switched branch': async ({ checkout }) =>
    writeFile(path.join(checkout, '.git', 'HEAD'), 'ref: refs/heads/another\n'),
};
for (const [name, replace] of Object.entries(replacements)) {
  test(`${name} is noticed by the next display read and refuses the action`, async t => {
    const session = await isolatedSession(t);
    assert.equal((await session.read()).worktreeVerification, 'verified');
    assert.equal((await session.read()).worktreeVerification, 'verified', 'the display check is warm');
    await replace(session);
    assert.equal((await session.read()).worktreeVerification, 'unavailable');
    for (const extra of [{ complete: true }, { resumePreflight: true }])
      assert.equal((await session.read(extra)).worktreeVerification, 'unavailable');
    assert.deepEqual(await session.reopen(), { code: 'checkout_not_active', started: 0 }, 'no agent starts in that checkout');
  });
}

test('a change the display check cannot see cheaply is stale for display only, and only briefly', async t => {
  const session = await isolatedSession(t), { fx, read } = session;
  const age = agedClock(t);
  age(REUSE_MS);
  assert.equal((await read()).worktreeVerification, 'verified');
  // The source project loses the recorded branch. Nothing in the checkout
  // itself changes, so only a full check can notice.
  fx.git('checkout', '-q', '--orphan', 'unrelated');
  fx.git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'unrelated');
  fx.git('branch', '-D', 'main');
  assert.equal((await read()).worktreeVerification, 'verified', 'a display read may still show the recent check');
  for (const extra of [{ complete: true }, { resumePreflight: true }])
    assert.equal((await read(extra)).worktreeVerification, 'unavailable', 'an exact read checks the project now');
  assert.deepEqual(await session.reopen(), { code: 'checkout_not_active', started: 0 }, 'the action checks the project now');
  age(REUSE_MS);
  assert.equal((await read()).worktreeVerification, 'unavailable', 'the display catches up after the reuse time');
});

test('a changed review checkout makes a complete read stale at once', async t => {
  const fx = await createReuseFixture(t);
  fx.sessionHooks.revSend = async () => ({ turnComplete: true, sessionClosed: false, cleanupComplete: true,
    nextJobId: 'next', messages: [{ actor: 'agent', messageId: 'verdict', text: 'Verdict' }],
    terminalSummary: { outcome: 'SUCCEEDED', completeness: 'COMPLETE', reason: 'END_TURN',
      stopReason: 'NORMAL_COMPLETION', cleanup: 'NOT_REQUIRED' } });
  const sent = await fx.host.codexSend({ conversationId: 'parent', sourceThreadId: 'parent', sourceTurnId: 'turn',
    sourceHostId: 'local', sourceCallId: 'review', agentKind: 'agy', modelId: fx.revSeat.model, effortId: 'high',
    targetMode: 'read-only', councilRole: 'code-reviewer', phaseId: 'review', sourceRevision: fx.head,
    message: 'Review' });
  assert.equal(sent.ok, true, 'the review starts');
  const window = async (extra = {}) => (await fx.host.read({ conversationId: 'parent',
    childId: sent.json.childId, ...extra })).json.child.reviewWindow;
  const git = countGit(t);
  await window(); await window();
  const warm = await git(() => window());
  const fresh = await git(() => window({ complete: true }));
  assert.ok(warm.count < fresh.count, 'an ordinary read reuses the completed checkout digest');
  assert.equal(warm.value.stable, false, 'a reused window never claims a stable verdict');
  await writeFile(path.join(fx.source, 'src', 'app.js'), 'export const step = 9;\n');
  assert.equal((await window()).stable, false);
  assert.equal((await window({ complete: true })).status, 'stale');
  assert.equal((await window()).status, 'stale', 'a stale verdict replaces the reused one');
});

async function chats(t) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-display-reuse-'));
  const lists = [], retained = [];
  const host = createAcpChildTaskHost({ rootDir, storeFactory: options => {
    const store = createChildTaskStore(options);
    return { ...store, list: async args => {
      lists.push(args?.parentTaskId);
      const listed = await store.list(args);
      listed.children = [...listed.children];
      retained.push(new WeakRef(listed.children));
      return listed;
    } };
  } });
  t.after(async () => { await host.shutdown(); await rm(rootDir, { recursive: true, force: true }); });
  // A separate store instance stands for another process.
  const other = createChildTaskStore({ rootDir });
  const create = async (parentTaskId, extra = {}) => (await other.create({ parentTaskId, agentKind: 'alpha',
    targetMode: 'read-only', target: rootDir, actor: 'codex', text: 'Investigate', ...extra })).childId;
  const failed = async parentTaskId => {
    const childId = await create(parentTaskId);
    await other.setStatus({ childId, status: 'running' });
    await other.setStatus({ childId, status: 'failed' });
    return childId;
  };
  const read = (conversationId, childId, extra = {}) => host.read({ conversationId, childId, ...extra });
  const successor = async (...args) => (await read(...args)).json.child.recoveryDecision.proof.hasSuccessor;
  return { rootDir, host, lists, retained, create, failed, read, successor };
}

test('warm display evidence never answers for another chat', async t => {
  const f = await chats(t);
  const first = await f.failed('chat-one'), second = await f.failed('chat-two');
  for (let index = 0; index < 2; index++) {
    assert.equal(await f.successor('chat-one', first), false);
    assert.equal(await f.successor('chat-two', second), false);
  }
  for (const [chat, childId] of [['chat-two', first], ['chat-one', second]])
    for (const extra of [{}, { complete: true }, { resumePreflight: true }])
      assert.equal((await f.read(chat, childId, extra)).ok, false, 'a warm cache does not grant another chat access');
  // The replacement belongs to one chat. The other chat's answer is unchanged.
  await f.create('chat-one', { reopenedFromChildId: first });
  assert.equal(await f.successor('chat-one', first), true);
  assert.equal(await f.successor('chat-two', second), false);
  const replacement = await f.create('chat-two', { reopenedFromChildId: second });
  assert.equal(await f.successor('chat-one', first), true);
  assert.equal(await f.successor('chat-two', second), true, 'each chat uses only its own list');
  const listed = await f.host.list({ conversationId: 'chat-two' });
  assert.deepEqual(listed.json.children.map(child => child.childId).sort(), [second, replacement].sort());
});

test('a replacement created by another process is noticed by the next display read', async t => {
  const f = await chats(t), childId = await f.failed('chat');
  assert.equal(await f.successor('chat', childId), false);
  f.lists.length = 0;
  for (let index = 0; index < 5; index++) assert.equal(await f.successor('chat', childId), false);
  assert.equal(f.lists.length, 0, 'repeated display reads share one list of the chat');
  await f.successor('chat', childId, { complete: true });
  assert.deepEqual(f.lists, ['chat'], 'a complete read lists the chat again');
  // A directory with restored timestamps must still count as changed.
  const history = path.join(f.rootDir, 'history'), old = new Date(0);
  await f.create('chat', { reopenedFromChildId: childId });
  await utimes(history, old, old);
  assert.equal(await f.successor('chat', childId), true);
});

test('an idle host releases the lists its display reads reused', async t => {
  const f = await chats(t);
  setFlagsFromString('--expose_gc');
  const collect = runInNewContext('gc');
  const held = () => { collect(); return f.retained.filter(entry => entry.deref() !== undefined).length; };
  for (let index = 0; index < 6; index++) await f.successor(`chat-${index}`, await f.failed(`chat-${index}`));
  await sleep(50);
  assert.ok(held() >= 6, 'recent lists are kept for reuse');
  await sleep(2 * REUSE_MS + 500);
  assert.equal(held(), 0, 'an idle host still holds expired lists');
  assert.equal(await f.successor('chat-0', (await f.host.list({ conversationId: 'chat-0' })).json.children[0].childId), false,
    'the chat still reads normally afterwards');
});

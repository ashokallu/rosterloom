import test from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createChildTaskStore, allowsResumeRouteBinding } from './child-task-store-v2.mjs';
import { createChildTaskStore as legacyStore, validateRecord } from './child-task-store.mjs';
import { createChildTaskStore as priorProjectionStore } from './test-fixtures/store-before-release-contracts.mjs';
import { createChildJournal, withJournalLock, withJournalSharedLock, journalWriterLockBusy } from './child-task-journal.mjs';
import { collectPromptResult } from './host-complete-result.mjs';
import { RECONCILIATION_PROGRESS } from './host-reconciliation-progress.mjs';
async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-store-v2-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  return rootDir;
}
const storeModuleURL = new URL('./child-task-store-v2.mjs', import.meta.url).href;
const input = { parentTaskId: 'parent', agentKind: 'codex-acp', targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Investigate' };

test('the list remembers every child\'s parent and reports where it spent its time', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  await store.create(input);
  await store.create({ ...input, text: 'Another child' });
  await store.create({ ...input, parentTaskId: 'other-parent', text: 'Another task' });
  const first = await store.list({ parentTaskId: input.parentTaskId });
  assert.equal(first.children.length, 2);
  assert.equal(first.summaryCache.scanned, 3, 'every child in the directory is inspected');
  assert.equal(first.summaryCache.derived, 2);
  assert.equal(first.summaryCache.skipped, 1, "another task's child is skipped");
  // The second poll reuses what it derived and still does not read the other
  // task's child.
  const second = await store.list({ parentTaskId: input.parentTaskId });
  assert.equal(second.children.length, 2);
  assert.equal(second.summaryCache.reused, 2);
  assert.equal(second.summaryCache.derived, 0);
  assert.equal(second.summaryCache.skipped, 1);
  assert.equal(typeof second.summaryCache.deriveWorkerMs, 'number');
  assert.equal(typeof second.summaryCache.slowestChildMs, 'number');
  assert.equal(second.summaryCache.poisoned, 0);
});

test('a cold poll verifies every child once instead of re-walking its whole path', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const children = 8;
  for (let index = 0; index < children; index++) await store.create({ ...input, text: `Child ${index}` });
  // A cold poll has to read every child's record, but it must not re-verify
  // the path to that record for every child. The path checks are what made
  // the first poll after a start hold the root lock for seconds.
  const counters = { mkdir: 0, lstat: 0, realpath: 0 };
  const originals = {};
  for (const name of Object.keys(counters)) {
    originals[name] = fs[name];
    fs[name] = async (...args) => { counters[name] += 1; return originals[name](...args); };
  }
  try {
    const listed = await createChildTaskStore({ rootDir }).list({ parentTaskId: input.parentTaskId });
    assert.equal(listed.children.length, children);
  } finally {
    for (const name of Object.keys(counters)) fs[name] = originals[name];
  }
  const perChild = (counters.mkdir + counters.lstat + counters.realpath) / children;
  assert.ok(perChild < 40, `the cold poll made ${perChild.toFixed(0)} path checks per child`);
});

test('a tampered child record still fails the list projection', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const file = path.join(rootDir, 'children', `${childId}.json`);
  const value = JSON.parse(await fs.readFile(file, 'utf8'));
  value.record.target = '/other';
  await fs.writeFile(file, JSON.stringify(value));
  await assert.rejects(createChildTaskStore({ rootDir }).list({ parentTaskId: input.parentTaskId }),
    { code: 'STORE_CORRUPT' });
});

test('the poll serves the last locked projection while the root lock stays busy', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir, pollLockWaitMs: 50 });
  await store.create(input);
  const fresh = await store.list({ parentTaskId: input.parentTaskId });
  assert.equal(fresh.children.length, 1);
  assert.equal(fresh.poll.busy, 0);
  assert.equal(fresh.poll.stale, 0);
  const originalHead = fresh.children[0].historyHead.seq;
  fresh.children[0].historyHead.seq = -1;
  // An agent's writer holds the same root lock. It releases on its own, so a
  // poll that ignores its budget fails the test instead of hanging it.
  let announce, release, timer;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(() => { clearTimeout(timer); release(); });
  timer = setTimeout(release, 800);
  const holder = withJournalLock(rootDir, async () => { announce(); await blocked; });
  await entered;
  const startedAt = Date.now();
  const served = await store.list({ parentTaskId: input.parentTaskId }, { allowStale: true });
  assert.ok(Date.now() - startedAt < 300, 'the poll does not wait for the lock holder');
  assert.equal(served.poll.busy, 1);
  assert.equal(served.poll.stale, 1);
  assert.ok(served.poll.staleAgeMs >= 0);
  assert.equal(served.children.length, 1);
  assert.equal(served.children[0].historyHead.seq, originalHead);
  assert.equal(served.children[0].childId, fresh.children[0].childId);
  assert.equal(served.summaryCache.scanned, 0, 'a served projection reads no records');
  await assert.rejects(store.list({ parentTaskId: input.parentTaskId }), { code: 'STORE_BUSY' });
  // Without a locked projection there is nothing consistent to serve.
  const coldStore = createChildTaskStore({ rootDir, pollLockWaitMs: 50 });
  await assert.rejects(coldStore.list({ parentTaskId: input.parentTaskId }), { code: 'STORE_BUSY' });
  await holder;
});

test('a lock-free read is fenced while the root journal lock is held', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const committed = await store.read({ childId });
  assert.equal(committed.child.historyHead.seq, 1);
  // A writer holds the same root lock while the read runs. The holder
  // releases on its own, so a read that queues for the lock fails the test
  // instead of hanging it.
  let announce, release, timer;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(() => { clearTimeout(timer); release(); });
  timer = setTimeout(release, 800);
  const holder = withJournalLock(rootDir, async () => { announce(); await blocked; });
  await entered;
  let outcome;
  const reading = store.read({ childId }).then(
    value => { outcome = value; return value; },
    error => { outcome = { error }; return outcome; });
  await Promise.race([reading, new Promise(resolve => setTimeout(resolve, 300))]);
  assert.equal(outcome, undefined, 'a busy writer lock fences the read so it falls back instead of reporting an older committed state');
  assert.equal(await journalWriterLockBusy(rootDir), true, 'the fence helper observes the held writer lock');
  release();
  await holder;
  await reading;
  assert.equal(await journalWriterLockBusy(rootDir), false, 'the fence helper is free after the holder releases');
  assert.ok(outcome?.child, 'the fallback read settles after the writer lock is free');
  assert.equal(outcome.child.childId, childId);
  assert.equal(outcome.child.historyHead.seq, 1);
});

test('a lock-free read falls back to the journal lock when it needs a repair', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  await store.read({ childId });
  // A missing pending index is cold state the lock-free path cannot prove;
  // it must take the journal lock instead of answering from the projection.
  await fs.rm(path.join(rootDir, 'pending-output-index', `${childId}.json`));
  let announce, release;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const holder = withJournalLock(rootDir, async () => { announce(); await blocked; });
  await entered;
  let settled = false;
  const reading = store.read({ childId }).then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(settled, false, 'a repair-seeking read waits for the lock holder');
  release();
  await holder;
  await reading;
  const after = await store.read({ childId });
  assert.equal(after.child.childId, childId);
  assert.equal(after.child.historyHead.seq, 1);
});

test("v2 steering projection retains the active target and drops an evicted target reference", async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId, messageId: targetId } = await store.create(input);
  const steeringId = "steering-projection-followup";
  await store.appendMessage({ childId, messageId: steeringId, actor: "codex", text: "Steer the active turn" });
  await store.recordActivity({ childId, messageId: steeringId, stage: "steered", steeredTurnMessageId: targetId });

  for (let index = 0; index < 18; index += 1) {
    await store.appendMessage({ childId, messageId: `steering-projection-progress-${index}`, actor: "agent", text: `Progress ${index}` });
  }
  const active = (await store.read({ childId })).child;
  assert.ok(active.messages.some((message) => message.messageId === targetId));
  assert.equal(active.activity.find((entry) => entry.stage === "steered")?.steeredTurnMessageId, targetId);

  await store.appendMessage({ childId, messageId: "steering-projection-next-turn", actor: "codex", text: "Start the next turn" });
  const later = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.ok(later.messages.some((message) => message.messageId === steeringId));
  assert.ok(!later.messages.some((message) => message.messageId === targetId));
  const steered = later.activity.find((entry) => entry.messageId === steeringId && entry.stage === "steered");
  assert.ok(steered);
  assert.equal(steered.steeredTurnMessageId, undefined);
});

test('a settled steered turn stays intact when another session uses the same checkout', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const checkout = path.join(rootDir, 'checkout');
  await fs.mkdir(checkout);
  const branched = { ...input, targetMode: 'current-branch', target: checkout };
  const first = await store.create(branched);
  const binding = { sessionId: 'session-a', connectionId: 'conn-a', provider: 'provider', model: 'model' };
  await store.setBinding({ childId: first.childId, ...binding });
  await store.setStatus({ childId: first.childId, status: 'running' });
  await store.setProgress({ childId: first.childId, progress: {
    kind: 'status', title: 'Idle', status: 'idle', observedAt: new Date().toISOString() } });
  const originalId = first.messageId;
  await store.recordActivity({ childId: first.childId, messageId: originalId, stage: 'complete' });
  const steeringId = 'steered-settled-followup';
  await store.appendMessage({ childId: first.childId, messageId: steeringId, actor: 'codex', text: 'Steer it' });
  await store.recordActivity({ childId: first.childId, messageId: steeringId, stage: 'steered', steeredTurnMessageId: originalId });
  const sibling = await store.create({ ...branched, parentTaskId: 'other-parent' });
  const siblingBinding = { sessionId: 'session-b', connectionId: 'conn-b', provider: 'provider', model: 'model' };
  await store.setBinding({ childId: sibling.childId, ...siblingBinding });
  await store.setStatus({ childId: sibling.childId, status: 'running' });
  // The original prompt is settled, so the sibling may journal its prompt.
  await store.appendMessage({ childId: sibling.childId, messageId: 'sibling-prompt', actor: 'codex', text: 'Sibling work' });
});

test('the read carries authoritative per-actor message counts that track new messages', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const first = await store.read({ childId });
  assert.equal(first.child.totalMessages, 1);
  assert.equal(first.child.hostMessages, 1);
  assert.equal(first.child.agentReplies, 0);
  await store.appendMessage({ childId, messageId: 'm-agent-1', actor: 'agent', text: 'reply one' });
  await store.appendMessage({ childId, messageId: 'm-host-1', actor: 'codex', text: 'follow-up' });
  const grown = await store.read({ childId });
  assert.equal(grown.child.totalMessages, 3);
  assert.equal(grown.child.hostMessages, 2);
  assert.equal(grown.child.agentReplies, 1);
  const listed = await store.list({ parentTaskId: input.parentTaskId });
  assert.equal(listed.children.length, 1);
  assert.equal(listed.children[0].hostMessages, 2);
  assert.equal(listed.children[0].agentReplies, 1);
});

test('a retained record without counters is backfilled from the journal', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  await store.appendMessage({ childId, messageId: 'm-agent-1', actor: 'agent', text: 'reply one' });
  // Simulate a projection written before the counters existed. The digest
  // must still verify because the counters sit outside it.
  const file = path.join(rootDir, 'children', `${childId}.json`);
  const value = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(value.hostMessages, 1);
  assert.equal(value.agentReplies, 1);
  delete value.hostMessages;
  delete value.agentReplies;
  await fs.writeFile(file, JSON.stringify(value));
  // A cold store answers through the locked load, which backfills once.
  const cold = createChildTaskStore({ rootDir });
  await cold.list({ parentTaskId: value.parentTaskId });
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).hostMessages, undefined);
  const detail = await cold.read({ childId });
  assert.equal(detail.child.hostMessages, 1);
  assert.equal(detail.child.agentReplies, 1);
  const republished = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(republished.hostMessages, 1);
  assert.equal(republished.agentReplies, 1);
  // A lock-free read after the backfill serves the counts from the file.
  const warm = createChildTaskStore({ rootDir });
  const again = await warm.read({ childId });
  assert.equal(again.child.hostMessages, 1);
  assert.equal(again.child.agentReplies, 1);
});

test('missing counters use the journal only when the record dropped messages', async t => {
  for (const truncated of [false, true]) {
    const rootDir = await fixture(t);
    const store = createChildTaskStore({ rootDir });
    const { childId } = await store.create(input);
    // Ten large replies push the oldest messages out of the 512 KiB record.
    const text = 'x'.repeat(truncated ? 60_000 : 10);
    for (let i = 0; i < 10; i++) await store.appendMessage({ childId, messageId: 'reply-' + i, actor: 'agent', text });
    for (let i = 0; i < 40; i++) await store.appendEvidence({ childId, kind: 'lease', ordinal: i });
    const file = path.join(rootDir, 'children', `${childId}.json`);
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(value.record.messages.length < value.totalMessages, truncated);
    delete value.hostMessages;
    delete value.agentReplies;
    await fs.writeFile(file, JSON.stringify(value));
    let frames = 0;
    const open = fs.open;
    const mock = t.mock.method(fs, 'open', async (...args) => {
      if (String(args[0]).includes(path.join('history', childId)) && /\d{12}\.json$/.test(String(args[0]))) frames++;
      return open(...args);
    });
    let detail;
    try { detail = await createChildTaskStore({ rootDir }).read({ childId }); }
    finally { mock.mock.restore(); }
    assert.equal(detail.child.hostMessages, 1);
    assert.equal(detail.child.agentReplies, 10);
    assert.equal(frames >= 40, truncated, `journal frames read: ${frames}`);
  }
});

test('a read reuses the pending verdict a locked load derived', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const snapshot = await store.read({ childId });
  const promptMessageId = snapshot.child.messages[0].messageId;
  const text = '\uD83D';
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId, jobId: 'job_one',
    text, sha256: createHash('sha256').update(text).digest('hex'), ordinal: 0 });
  // The first read derives and remembers the pending verdict under the lock.
  const locked = await store.read({ childId });
  assert.equal(locked.child.durableOutput?.pendingCharacter, true);
  // A later read can reuse that verdict when the lock is free; while a
  // writer holds the journal it falls back rather than racing it.
  let announce, release, timer;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(() => { clearTimeout(timer); release(); });
  timer = setTimeout(release, 800);
  const holder = withJournalLock(rootDir, async () => { announce(); await blocked; });
  await entered;
  let settled = false;
  const reading = store.read({ childId }).then(value => { settled = true; return value; });
  await Promise.race([reading, new Promise(resolve => setTimeout(resolve, 300))]);
  assert.equal(settled, false, 'the pending read is fenced while the journal lock is busy');
  release();
  await holder;
  const outcome = await reading;
  assert.equal(outcome.child.childId, childId);
  assert.deepEqual(outcome.child.durableOutput, locked.child.durableOutput);
  assert.deepEqual(outcome.child.historyHead, locked.child.historyHead);
});

test('a lock-free read waits while io recovery reconciles an active child', async t => {
  const rootDir = await fixture(t);
  let poison = false, gateAppend = false;
  let signalAppend, releaseAppend;
  const appendBlocked = new Promise(resolve => { signalAppend = resolve; });
  const appendGate = new Promise(resolve => { releaseAppend = resolve; });
  t.after(() => releaseAppend());
  const store = createChildTaskStore({ rootDir, fault: async at => {
    if (poison && at === 'written') { poison = false; throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
    if (gateAppend && at === 'written') { gateAppend = false; signalAppend(); await appendGate; }
  } });
  const { childId } = await store.create(input);
  await store.setStatus({ childId, status: 'running' });
  await store.appendEvidence({ childId, kind: 'lease', leaseId: 'ready' });
  poison = true;
  await assert.rejects(store.appendEvidence({ childId, kind: 'lease', leaseId: 'poison' }), { code: 'EIO' });
  // The next locked read recovers the journal and pauses inside the
  // reconciliation frame's journal append. By then the recovered head is
  // visible, but the live status must not be reported as safe.
  gateAppend = true;
  const recovering = store.read({ childId });
  await appendBlocked;
  let settled = false;
  const probe = store.read({ childId }).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(settled, false, 'the racy read waits behind io recovery instead of reporting the live status');
  releaseAppend();
  const [recovered, probed] = await Promise.all([recovering, probe]);
  assert.equal(recovered.child.status, 'reconciliation-required');
  assert.equal(probed.child.status, 'reconciliation-required');
});

test('a second store does not serve an active child while another store recovers it', async t => {
  const rootDir = await fixture(t);
  let poison = false, gateAppend = false;
  let signalAppend, releaseAppend;
  const appendBlocked = new Promise(resolve => { signalAppend = resolve; });
  const appendGate = new Promise(resolve => { releaseAppend = resolve; });
  t.after(() => releaseAppend());
  const recoveringStore = createChildTaskStore({ rootDir, fault: async at => {
    if (poison && at === 'written') { poison = false; throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
    if (gateAppend && at === 'written') { gateAppend = false; signalAppend(); await appendGate; }
  } });
  const { childId } = await recoveringStore.create(input);
  await recoveringStore.setStatus({ childId, status: 'running' });
  await recoveringStore.appendEvidence({ childId, kind: 'lease', leaseId: 'ready' });
  poison = true;
  await assert.rejects(recoveringStore.appendEvidence({ childId, kind: 'lease', leaseId: 'poison' }), { code: 'EIO' });
  gateAppend = true;
  const recovering = recoveringStore.read({ childId });
  await appendBlocked;
  const otherStore = createChildTaskStore({ rootDir });
  let settled = false;
  const probe = otherStore.read({ childId }).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(settled, false, 'a cross-store read sees the held writer lock and falls back instead of reporting the live status');
  releaseAppend();
  const [recovered, probed] = await Promise.all([recovering, probe]);
  assert.equal(recovered.child.status, 'reconciliation-required');
  assert.equal(probed.child.status, 'reconciliation-required');
});

test('a node process does not serve active status while another process recovers it', async t => {
  const rootDir = await fixture(t);
  const code = `import {createChildTaskStore} from ${JSON.stringify(storeModuleURL)};
    let poison = false, gateAppend = false;
const store = createChildTaskStore({rootDir: process.argv[1], fault: async at => {
      if (poison && at === 'written') { poison = false; throw Object.assign(new Error('EIO'), {code: 'EIO'}); }
      if (gateAppend && at === 'written') { gateAppend = false; process.stdout.write('append-blocked\\n'); await new Promise(resolve => process.stdin.once('data', resolve)); }
    }});
    const {childId} = await store.create({parentTaskId: 'parent', agentKind: 'codex-acp', targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Investigate'});
    await store.setStatus({childId, status: 'running'});
    await store.appendEvidence({childId, kind: 'lease', leaseId: 'ready'});
    poison = true;
    try { await store.appendEvidence({childId, kind: 'lease', leaseId: 'poison'}); } catch {}
    gateAppend = true;
    const recovering = store.read({childId});
    process.stdout.write('child:' + childId + '\\n');
    process.stdout.write('status:' + (await recovering).child.status + '\\n');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, rootDir], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', stderr = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { stderr += data; });
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.stdin.end('release\n'); });
  let blocked = false;
  for (let attempt = 0; attempt < 200 && !blocked; attempt += 1) {
    if (output.includes('append-blocked')) blocked = true;
    else await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(blocked, true, 'the child process reached the gated reconciliation append');
  const childId = output.match(/child:(ct_[A-Za-z0-9_-]+)/)?.[1];
  assert.ok(childId, 'the child process reported its child identity');
  const parentStore = createChildTaskStore({ rootDir });
  let settled = false;
  const probe = parentStore.read({ childId }).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(settled, false, 'the parent fast read is fenced by the independent process writer lock');
  child.stdin.end('release\n');
  const probed = await probe;
  const exitCode = await exited;
  assert.equal(exitCode, 0, stderr);
  assert.equal(probed.child.status, 'reconciliation-required');
  assert.match(output, /status:reconciliation-required/);
});

test('a warm read does not hide a missing projection or committed tip', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  await store.read({ childId });
  await fs.rm(path.join(rootDir, 'children', `${childId}.json`));
  await assert.rejects(store.read({ childId }), { code: 'NOT_FOUND' }, 'a warm cache is not evidence when the projection is gone');
});

test('a warm read does not hide a missing committed tip', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  await store.read({ childId });
  await fs.rm(path.join(rootDir, 'history', childId, '000000', '000000000001.json'));
  await assert.rejects(store.read({ childId }), /ENOENT|STORE_CORRUPT/, 'the warm cache must be revalidated against the committed tip');
});

test('a shared fence keeps a writer behind a gated lock-free read', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const coldStore = createChildTaskStore({ rootDir });
  // Pause inside the resume-binding read after the lock-free state and the
  // output views have been derived from the first committed head.
  const genesis = path.join(rootDir, 'history', childId, '000000', '000000000001.json');
  let genesisReads = 0, signal, releaseGate;
  const entered = new Promise(resolve => { signal = resolve; });
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const originalLstat = fs.lstat;
  fs.lstat = async (...args) => {
    if (args[0] === genesis && ++genesisReads === 2) { signal(); await gate; }
    return originalLstat(...args);
  };
  t.after(() => { fs.lstat = originalLstat; releaseGate(); });
  const reading = coldStore.read({ childId });
  await entered;
  let writerSettled = false;
  const append = store.appendEvidence({ childId, kind: 'lease', leaseId: 'during-read' })
    .then(value => { writerSettled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(writerSettled, false, 'the shared fence keeps the append behind the gated read');
  releaseGate();
  const result = await reading;
  assert.equal(result.child.historyHead.seq, 1, 'the read returns the head it fenced');
  await append;
  const after = await coldStore.read({ childId });
  assert.equal(after.child.historyHead.seq, 2, 'the follow-up read observes the append');
});

// Start a cold-store read, pause it after the lock-free state load passes
// the resume-binding read, mutate one durable input, and only then let the
// final observation run. The mutation has to be observed before any answer
// is returned.
async function readPausedForMutation(t, rootDir, childId, mutate) {
  const genesis = path.join(rootDir, 'history', childId, '000000', '000000000001.json');
  let genesisReads = 0, signal, releaseGate;
  const entered = new Promise(resolve => { signal = resolve; });
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const originalLstat = fs.lstat;
  fs.lstat = async (...args) => {
    if (args[0] === genesis && ++genesisReads === 2) { signal(); await gate; }
    return originalLstat(...args);
  };
  t.after(() => { fs.lstat = originalLstat; releaseGate(); });
  const reading = createChildTaskStore({ rootDir }).read({ childId });
  reading.catch(() => {});
  await entered;
  await mutate();
  releaseGate();
  return reading;
}

test('a lock-free read falls back when the projection identity changes mid-read', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  await assert.rejects(readPausedForMutation(t, rootDir, childId, async () => {
    const file = path.join(rootDir, 'children', `${childId}.json`);
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    value.record.target = '/other';
    await fs.writeFile(file, JSON.stringify(value));
  }), { code: 'STORE_CORRUPT' }, 'the final check notices the replaced projection and the locked load verifies it');
});

test('a lock-free read falls back when the pending marker changes mid-read', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const reading = await readPausedForMutation(t, rootDir, childId, async () => {
    await fs.writeFile(path.join(rootDir, 'pending-output-index', `${childId}.json`),
      JSON.stringify({ schema: 1, childId, seq: 999, evidenceId: 'a'.repeat(64) }));
  });
  const result = await reading;
  assert.equal(result.child.durableOutput.pendingScanExhausted, true,
    'the locked repair derives the new reserved-marker verdict instead of the old empty one');
});

test('a lock-free read falls back when the contract index changes mid-read', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const artifact = await store.putArtifact({ childId, content: JSON.stringify({ writeScope: { prefixes: ['src'] } }) });
  await store.appendEvidence({ childId, kind: 'target-binding', schema: 1, creatorPath: '/workspace',
    branch: 'main', baseHead: 'a'.repeat(40), ownerEpoch: 1, scopeDigest: 'b'.repeat(64), baselineArtifact: artifact });
  await assert.rejects(readPausedForMutation(t, rootDir, childId, async () => {
    await fs.writeFile(path.join(rootDir, 'contract-index', `${childId}.json`), '{}');
  }), { code: 'STORE_CORRUPT' }, 'the final check notices the replaced contract index and the locked load verifies it');
});

test('a lock-free read falls back when the genesis identity changes mid-read', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const reading = await readPausedForMutation(t, rootDir, childId, async () => {
    const file = path.join(rootDir, 'history', childId, '000000', '000000000001.json');
    await fs.writeFile(file, await fs.readFile(file));
  });
  const result = await reading;
  assert.equal(result.child.historyHead.seq, 1, 'the fallback read still verifies and serves the unchanged committed genesis');
});

test('a disk-write fault recovers the list and holds the affected in-flight child', async t => {
  for (const point of ['written', 'published']) {
    const rootDir = await fixture(t); let armed = false;
    const store = createChildTaskStore({ rootDir, fault: async at => {
      if (armed && at === point) { armed = false; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
    } });
    const affected = await store.create(input);
    const unaffected = await store.create({ ...input, text: 'Independent child' });
    armed = true;
    await assert.rejects(store.setStatus({ childId: affected.childId, status: 'running' }), { code: 'ENOSPC' });
    if (point === 'written') {
      // A second disk failure while recording the hold must not clear it.
      armed = true;
      await assert.rejects(store.list({ parentTaskId: input.parentTaskId }), { code: 'ENOSPC' });
    }
    const listed = await store.list({ parentTaskId: input.parentTaskId });
    assert.equal(listed.children.length, 2);
    assert.equal(listed.children.find(c => c.childId === affected.childId).status, 'reconciliation-required');
    assert.equal(listed.children.find(c => c.childId === unaffected.childId).status, 'starting');
    const reopened = createChildTaskStore({ rootDir });
    assert.equal((await reopened.read({ childId: affected.childId })).child.status, 'reconciliation-required');
  }
});
test('the latest target contract and its verified baseline remain readable after reopening', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const baseline = JSON.stringify({ writeScope: { prefixes: ['src'], ignoredPrefixes: [] } });
  const artifact = await store.putArtifact({ childId, content: baseline });
  await store.appendEvidence({ childId, kind: 'target-binding', schema: 1, creatorPath: '/workspace',
    branch: 'main', baseHead: 'a'.repeat(40), ownerEpoch: 1, scopeDigest: 'b'.repeat(64), baselineArtifact: artifact });
  const reopened = createChildTaskStore({ rootDir });
  const contract = await reopened.readContract({ childId, kind: 'target-binding' });
  assert.deepEqual(contract.baselineArtifact, artifact);
  assert.equal((await reopened.readArtifact({ childId, ...contract.baselineArtifact })).toString(), baseline);
  assert.equal(await reopened.readContract({ childId, kind: 'input-manifest' }), null);
  await assert.rejects(reopened.readContract({ childId, kind: 'not-a-contract' }), /contract kind/);
});
test('successful and unsuccessful bound sessions both retain their home for resume', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  for (const finalStatus of ['succeeded', 'failed']) {
    const { childId } = await store.create(input);
    const binding = { sessionId: 'session', connectionId: 'first', provider: 'provider', model: 'model' };
    const home = path.join(rootDir, 'session-homes', childId);
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    await store.setBinding({ childId, ...binding });
    await store.setStatus({ childId, status: 'failed' });
    const claim = await store.claimResume({ childId, parentTaskId: input.parentTaskId, expectedBinding: binding,
      sessionHomeChildId: childId, actor: 'codex', text: '' });
    await store.markResumeContact({ childId, attemptId: claim.attemptId });
    await store.setBinding({ childId, ...binding, connectionId: 'second', resumeAttemptId: claim.attemptId });
    await store.setStatus({ childId, status: 'running' });
    await store.markResumeOpen({ childId, attemptId: claim.attemptId });
    await store.setStatus({ childId, status: finalStatus });
    const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    await fs.utimes(home, old, old);
    assert.equal(await store.pruneTerminalSessionHome({ childId }), false);
    assert.equal(await fs.stat(home).then(() => true, () => false), true);
  }
});
test('same-record resume retains a home referenced by a historical linked child', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const binding = { sessionId: 'session', connectionId: 'first', provider: 'provider', model: 'model' };
  const home = path.join(rootDir, 'session-homes', childId);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await store.setBinding({ childId, ...binding });
  await store.setStatus({ childId, status: 'failed' });
  const linked = await store.create({ ...input, resumedFromChildId: childId, sessionHomeChildId: childId });
  await store.appendEvidence({ childId: linked.childId, kind: 'turn-failure',
    promptMessageId: linked.messageId, jobId: null,
    diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'SESSION_PREFLIGHT_REJECTED',
      sessionClosed: true, cleanupComplete: true, detail: '' } });
  await store.setStatus({ childId: linked.childId, status: 'failed' });
  const claim = await store.claimResume({ childId, parentTaskId: input.parentTaskId, expectedBinding: binding,
    sessionHomeChildId: childId, actor: 'codex', text: '' });
  await store.markResumeContact({ childId, attemptId: claim.attemptId });
  await store.setBinding({ childId, ...binding, connectionId: 'second', resumeAttemptId: claim.attemptId });
  await store.setStatus({ childId, status: 'running' });
  await store.markResumeOpen({ childId, attemptId: claim.attemptId });
  await store.setStatus({ childId, status: 'succeeded' });
  assert.equal(await store.pruneTerminalSessionHome({ childId }), false);
  assert.equal((await fs.stat(home)).isDirectory(), true);
});
test('resume lineage survives prior-reader replay and a prior-writer status update', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const prior = await store.create(input);
  await store.setStatus({ childId: prior.childId, status: 'failed' });
  const next = await store.create({ ...input, resumedFromChildId: prior.childId, sessionHomeChildId: prior.childId });
  const file = path.join(rootDir, 'children', `${next.childId}.json`);
  const oldProjection = await fs.readFile(file);
  await store.setStatus({ childId: next.childId, status: 'running' });
  // Simulate a committed journal frame whose projection publication was interrupted.
  await fs.writeFile(file, oldProjection);
  const old = priorProjectionStore({ rootDir });
  assert.equal((await old.read({ childId: next.childId })).child.status, 'running');
  await old.setStatus({ childId: next.childId, status: 'failed' });
  const current = createChildTaskStore({ rootDir });
  const child = (await current.read({ childId: next.childId })).child;
  assert.equal(child.resumedFromChildId, prior.childId);
  assert.equal(child.sessionHomeChildId, prior.childId);
  await assert.rejects(current.create({ ...input, resumedFromChildId: prior.childId, sessionHomeChildId: prior.childId }),
    { code: 'RESUME_ALREADY_CONSUMED' });
});
test('the saved session home identity survives a previous projection reader', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const child = await store.create(input);
  const file = path.join(rootDir, 'children', `${child.childId}.json`);
  const oldProjection = await fs.readFile(file);
  await store.setBinding({ childId: child.childId, sessionId: 'session', connectionId: 'connection',
    provider: 'provider', model: 'model', sessionHomeIdentity: '10:20' });
  await fs.writeFile(file, oldProjection);
  const old = priorProjectionStore({ rootDir });
  assert.equal((await old.read({ childId: child.childId })).child.binding.sessionHomeIdentity, '10:20');
  await old.setStatus({ childId: child.childId, status: 'failed' });
  assert.equal((await createChildTaskStore({ rootDir }).read({ childId: child.childId })).child.binding.sessionHomeIdentity, '10:20');
});
test('a cached list binding is invalidated when its genesis frame changes', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const child = await store.create(input);
  await store.list({ parentTaskId: 'parent' });
  const genesis = path.join(rootDir, 'history', child.childId, '000000', '000000000001.json');
  const frame = JSON.parse(await fs.readFile(genesis, 'utf8'));
  frame.body.meta.label = 'tampered';
  await fs.writeFile(genesis, JSON.stringify(frame));
  await assert.rejects(store.list({ parentTaskId: 'parent' }), { code: 'STORE_CORRUPT' });
});
test('a preflight-rejected resume leaves the original session available for retry', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const prior = await store.create(input);
  await store.setStatus({ childId: prior.childId, status: 'failed' });
  const resume = { ...input, resumedFromChildId: prior.childId, sessionHomeChildId: prior.childId };
  const rejected = await store.create(resume);
  await store.appendEvidence({ childId: rejected.childId, kind: 'turn-failure',
    promptMessageId: rejected.messageId, jobId: null,
    diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'SESSION_PREFLIGHT_REJECTED',
      sessionClosed: true, cleanupComplete: true, detail: '' } });
  await store.setStatus({ childId: rejected.childId, status: 'failed' });
  const reopened = createChildTaskStore({ rootDir });
  const first = (await reopened.list({ parentTaskId: input.parentTaskId })).children
    .find(child => child.childId === rejected.childId);
  assert.equal(first.resumeSuccessorConsumesSource, false);
  const retry = await reopened.create(resume);
  assert.ok(retry.childId);
});

const trustedRouteInput = { ...input, agentKind: 'pi', accessMode: 'trusted-full-host' };
const trustedRouteBinding = { sessionId: 'session', connectionId: 'first', provider: 'provider', model: 'model' };
async function routeFixture(t) {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(trustedRouteInput);
  await store.setBinding({ childId, ...trustedRouteBinding });
  await store.setStatus({ childId, status: 'failed' });
  return { rootDir, store, childId };
}

test('the journal keeps the adopted route and the verified removal of it', async t => {
  const { rootDir, store, childId } = await routeFixture(t);
  const claim = await store.claimResume({ childId, parentTaskId: input.parentTaskId,
    expectedBinding: trustedRouteBinding, sessionHomeChildId: childId, actor: 'codex', text: '',
    trustedHostRouteId: 'route-a' });
  const log = createChildJournal({ rootDir, childId });
  const claimFrame = await log.readEntry((await log.head()).seq);
  assert.equal(claimFrame.body.meta.trustedHostRouteId, 'route-a');
  assert.equal(claimFrame.body.meta.resumeState.boundTrustedHostRouteId, 'route-a');
  const current = (await store.read({ childId })).child;
  await store.restorePrelaunchResume({ childId, attemptId: claim.attemptId, expectedBinding: trustedRouteBinding,
    expectedHistoryHead: current.historyHead });
  const restoredFrame = await log.readEntry((await log.head()).seq);
  assert.equal(restoredFrame.body.meta.trustedHostRouteId, undefined);
  assert.equal(restoredFrame.body.meta.resumeState, undefined);
  assert.equal((await createChildTaskStore({ rootDir }).read({ childId })).child.trustedHostRouteId, undefined);
});

test('a stale journal head refuses the rollback and leaves the adopted route bound', async t => {
  const { store, childId } = await routeFixture(t);
  const before = (await store.read({ childId })).child;
  const claim = await store.claimResume({ childId, parentTaskId: input.parentTaskId,
    expectedBinding: trustedRouteBinding, sessionHomeChildId: childId, actor: 'codex', text: '',
    trustedHostRouteId: 'route-a' });
  await assert.rejects(store.restorePrelaunchResume({ childId, attemptId: claim.attemptId,
    expectedBinding: trustedRouteBinding, expectedHistoryHead: before.historyHead }), { code: 'CONFLICT' });
  const held = (await store.read({ childId })).child;
  assert.equal(held.trustedHostRouteId, 'route-a');
  assert.equal(held.resumeState.boundTrustedHostRouteId, 'route-a');
});

test('a restart with the claim in flight keeps the adopted route', async t => {
  const { rootDir, store, childId } = await routeFixture(t);
  await store.claimResume({ childId, parentTaskId: input.parentTaskId, expectedBinding: trustedRouteBinding,
    sessionHomeChildId: childId, actor: 'codex', text: '', trustedHostRouteId: 'route-a' });
  const reopened = createChildTaskStore({ rootDir });
  const child = (await reopened.read({ childId })).child;
  assert.equal(child.trustedHostRouteId, 'route-a');
  assert.equal(child.resumeState.boundTrustedHostRouteId, 'route-a');
  assert.equal(child.resumeState.contactPossible, false);
});

test('the journal refuses every route change that no resume claim made', async t => {
  const claim = { attemptId: 'resume_1', previousStatus: 'failed', phase: 'starting',
    contactPossible: false, promptFree: true };
  const bound = { ...claim, boundTrustedHostRouteId: 'route-a' };
  assert.equal(allowsResumeRouteBinding({ trustedHostRouteId: undefined }, { trustedHostRouteId: 'route-a',
    resumeState: bound }), true, 'the first claim of a legacy session may bind a route');
  assert.equal(allowsResumeRouteBinding({ trustedHostRouteId: 'route-a', resumeState: bound },
    { trustedHostRouteId: undefined }), true, 'the verified no-contact rollback may undo that binding');
  assert.equal(allowsResumeRouteBinding({ trustedHostRouteId: undefined }, { trustedHostRouteId: 'route-a',
    resumeState: claim }), false, 'a route change without the claim marker is refused');
  assert.equal(allowsResumeRouteBinding({ trustedHostRouteId: 'route-a',
    resumeState: { ...bound, contactPossible: true } }, { trustedHostRouteId: undefined }), false,
  'a rollback after a possible contact is refused');
  assert.equal(allowsResumeRouteBinding({ trustedHostRouteId: 'route-a', resumeState: bound },
    { trustedHostRouteId: 'route-b', resumeState: bound }), false, 'an existing route never changes');
  assert.equal(allowsResumeRouteBinding({ trustedHostRouteId: undefined }, { trustedHostRouteId: 'route-a',
    resumeState: { ...bound, phase: 'open' } }), false, 'only a claim in flight binds a route');
});
test('a changed session home is refused under the resume claim lock', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const prior = await store.create(input);
  await store.setStatus({ childId: prior.childId, status: 'failed' });
  await assert.rejects(store.create({ ...input, resumedFromChildId: prior.childId,
    sessionHomeChildId: prior.childId, verifyResumeHome: async () => false }), { code: 'RESUME_HOME_UNAVAILABLE' });
  assert.equal((await store.list({ parentTaskId: input.parentTaskId })).children.length, 1);
});
test('existing task history remains readable after the runtime revision rename', async t => {
  const rootDir = await fixture(t);
  const oldStore = legacyStore({ rootDir });
  const { childId } = await oldStore.create({ ...input, modelId: 'model', effortId: 'high',
    catalogRevision: 'a'.repeat(64), runtimeRevision: 'b'.repeat(64) });
  const file = path.join(rootDir, 'children', `${childId}.json`);
  const oldRecord = JSON.parse(await fs.readFile(file, 'utf8'));
  oldRecord.admissionRevision = oldRecord.runtimeRevision;
  delete oldRecord.runtimeRevision;
  await fs.writeFile(file, JSON.stringify(oldRecord));

  // Produce an old-format journal and then load it through the current reader.
  await priorProjectionStore({ rootDir }).read({ childId });
  const current = createChildTaskStore({ rootDir });
  const loaded = await current.read({ childId });
  assert.equal(loaded.child.modelId, 'model');
  assert.equal(loaded.child.messages[0].text, 'Investigate');
  await current.setStatus({ childId, status: 'running' });
  assert.equal((await createChildTaskStore({ rootDir }).read({ childId })).child.status, 'running');
});

test('resuming a legacy admission revision preserves it while binding the new runtime', async t => {
  const rootDir = await fixture(t), oldStore = legacyStore({ rootDir });
  const oldRuntime = 'b'.repeat(64), newRuntime = 'c'.repeat(64), catalog = 'a'.repeat(64);
  const { childId } = await oldStore.create({ ...input, modelId: 'model', effortId: 'high',
    catalogRevision: catalog, runtimeRevision: oldRuntime });
  const binding = { sessionId: 'session', connectionId: 'old-connection', provider: 'provider', model: 'model' };
  await oldStore.setBinding({ childId, ...binding });
  await oldStore.setStatus({ childId, status: 'failed' });
  const file = path.join(rootDir, 'children', `${childId}.json`);
  const oldRecord = JSON.parse(await fs.readFile(file, 'utf8'));
  oldRecord.admissionRevision = oldRecord.runtimeRevision;
  delete oldRecord.runtimeRevision;
  await fs.writeFile(file, JSON.stringify(oldRecord));
  const store = createChildTaskStore({ rootDir });
  const claim = await store.claimResume({ childId, parentTaskId: input.parentTaskId, expectedBinding: binding,
    sessionHomeChildId: childId, actor: 'codex', text: '' });
  await store.markResumeContact({ childId, attemptId: claim.attemptId });
  await store.setBinding({ childId, ...binding, connectionId: 'new-connection', resumeAttemptId: claim.attemptId,
    activeRuntimeRevision: newRuntime, activeCatalogRevision: catalog });
  const child = (await store.read({ childId })).child;
  assert.equal(child.runtimeRevision, newRuntime);
  assert.equal(child.resumeState.previousRuntimeRevision, oldRuntime);
});
test('list timing survives omitted reply text, metadata updates and reopen without exposing messages', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ ...input, text: '\u0000'.repeat(64 * 1024) });
  const initial = (await store.list({ parentTaskId: 'parent' })).children[0];
  assert.equal(initial.messageTiming.lastMessageActor, 'codex');
  assert.equal(initial.messageTiming.lastPromptAt, initial.messageTiming.lastMessageAt);
  await store.appendMessage({ childId, messageId: 'large-reply', actor: 'agent', text: '\u0000'.repeat(64 * 1024) });
  assert.equal((await store.read({ childId })).child.messages.some(m => m.messageId === 'large-reply'), false);
  await store.setStatus({ childId, status: 'running' });
  const listed = (await createChildTaskStore({ rootDir }).list({ parentTaskId: 'parent' })).children[0];
  assert.equal(listed.messageTiming.lastMessageActor, 'agent');
  assert.equal(listed.messageTiming.lastReplyAt, listed.messageTiming.lastMessageAt);
  assert.equal(listed.messageTiming.lastPromptAt, initial.messageTiming.lastPromptAt);
  assert.ok(Number.isFinite(Date.parse(listed.messageTiming.lastReplyAt)));
  assert.equal(listed.messages, undefined);
  assert.ok(JSON.stringify(listed).length < 2500);
});
test('message timing rejects arbitrary fields, actors and invalid timestamps', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input), child = (await store.read({ childId })).child;
  for (const patch of [{ text: 'untrusted' }, { lastMessageActor: 'unknown' },
    { lastMessageAt: null }, { lastMessageAt: 'not a timestamp' }, { lastReplyAt: {} }]) {
    assert.throws(() => validateRecord({ ...child, messageTiming: { ...child.messageTiming, ...patch } }),
      { code: 'STORE_CORRUPT' });
  }
});
test('old journal projections do not invent last-message timing from a trimmed history tail', async t => {
  const rootDir = await fixture(t), old = legacyStore({ rootDir });
  const { childId } = await old.create(input);
  await old.appendMessage({ childId, messageId: 'old-reply', actor: 'agent', text: 'Prior reply' });
  const store = createChildTaskStore({ rootDir });
  assert.equal((await store.list({ parentTaskId: 'parent' })).children[0].messageTiming, null);
  await store.appendMessage({ childId, messageId: 'new-prompt', actor: 'codex', text: 'Continue' });
  const timing = (await createChildTaskStore({ rootDir }).list({ parentTaskId: 'parent' })).children[0].messageTiming;
  assert.equal(timing.lastMessageActor, 'codex');
  assert.equal(timing.lastPromptAt, timing.lastMessageAt);
  assert.equal(timing.lastReplyAt, null, 'unretained historic reply timing remains unknown');
});
test('failure signals reject arbitrary text and survive a journal reopen', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const diagnostic = { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR',
    sessionClosed: false, cleanupComplete: false, sessionRetained: true, detail: '',
    agentSignals: { calls: [], stderr: null, rpc: { code: -32000, kind: 'modelError',
      shape: { kind: 'object', bytes: 42, sha256: 'a'.repeat(64), classification: 'rate-limit' } } } };
  const append = value => store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: messageId,
    jobId: 'job-1', diagnostic: value });
  for (const signals of [
    { ...diagnostic.agentSignals, text: 'PRIVATE_VALUE' },
    { calls: [], stderr: { bytes: 1, tailBytes: 8193, sha256: null, classification: 'unknown' } },
    { calls: [], stderr: { bytes: 1, tailBytes: 1, sha256: null, classification: 'PRIVATE_VALUE' } },
    { ...diagnostic.agentSignals, rpc: { ...diagnostic.agentSignals.rpc, kind: 'PRIVATE_VALUE' } },
  ]) await assert.rejects(append({ ...diagnostic, agentSignals: signals }), { code: 'INVALID_INPUT' });
  await append(diagnostic);
  assert.deepEqual((await createChildTaskStore({ rootDir }).read({ childId })).child.lastFailure.diagnostic, diagnostic);
  const history = await store.readHistory({ childId });
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE_VALUE/);
});
test('post-fix failure detail shapes persist through the live store', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  // Exact shapes formatAcpFailureDetail emits after the fail-closed + stderr work.
  const accepted = [
    '; phase=session/set_config_option; deadline=none; updates=0; replay=unsafe; rpc=-32602; session=unknown; stderr-class=session-state',
    '; phase=session/set_config_option; deadline=none; updates=unknown; replay=unsafe; session=unknown',
    '; phase=session/new; deadline=none; updates=unknown; replay=unsafe; stderr-class=model-unavailable',
    '; rpc=-32602; session=unknown; stderr-class=session-state; cause=process-exit; exit=1',
    '; phase=session/prompt; deadline=idle; updates=4; replay=unsafe',
    '; phase=session/prompt; deadline=none; updates=17; replay=unsafe; rpc=-32603; refusal=credential-replaced',
    '; cause=grok-vendor-notice-bound; exit=SIGTERM',
    '',
  ];
  for (const [i, detail] of accepted.entries()) {
    const { childId, messageId } = await store.create({ ...input, text: `probe-${i}` });
    await store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: messageId, jobId: 'job-1',
      diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'SESSION_UNKNOWN',
        sessionClosed: false, cleanupComplete: false, detail } });
    const read = (await createChildTaskStore({ rootDir }).read({ childId })).child;
    assert.equal(read.lastFailure.diagnostic.detail, detail, `accepted shape ${i}`);
    assert.equal(read.lastFailure.diagnostic.reason, 'SESSION_UNKNOWN');
  }
  const { childId, messageId } = await store.create({ ...input, text: 'reject-probe' });
  const append = detail => store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: messageId,
    jobId: 'job-1', diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'SESSION_UNKNOWN',
      sessionClosed: false, cleanupComplete: false, detail } });
  for (const detail of [
    '; phase=session/set_config_option; deadline=none; updates=0; replay=unsafe; stderr-class=PRIVATE_TOKEN',
    '; phase=session/prompt; deadline=none; updates=unknown; replay=unsafe; rpc=not-a-number',
    '; phase=session/prompt; deadline=none; updates=0; replay=unsafe; refusal=PRIVATE_TOKEN',
    '; phase=session/prompt; deadline=none; updates=0; replay=unsafe; refusal=provider said secret',
    'phase=session/new',
    '; phase=session/closed; deadline=none; updates=0; replay=unsafe',
  ]) await assert.rejects(append(detail), { code: 'INVALID_INPUT' });
  assert.equal((await store.read({ childId })).child.lastFailure ?? null, null,
    'rejected details never write a failure row');
});
test('v2 keeps bounded projection and all messages beyond the legacy 2048 ceiling', async (t) => {
  const rootDir = await fixture(t); const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  for (let i = 0; i < 2050; i++) await store.appendMessage({ childId, messageId: `m_${i}`, actor: 'agent', text: `reply-${i}` });
  const read = (await store.read({ childId })).child;
  assert.equal(read.totalMessages, 2051); assert.equal(read.historyTruncated, true);
  assert.ok(read.messages.length <= 16); assert.equal(read.messages.at(-1).text, 'reply-2049');
  assert.ok((await fs.stat(path.join(rootDir, 'children', `${childId}.json`))).size < 300 * 1024);
  assert.equal((await store.appendMessage({ childId, messageId: 'm_0', actor: 'agent', text: 'reply-0' })).deduplicated, true);
  await assert.rejects(store.appendMessage({ childId, messageId: 'm_0', actor: 'agent', text: 'different' }), { code: 'CONFLICT' });
  const recovered = createChildTaskStore({ rootDir });
  assert.equal((await recovered.read({ childId })).child.totalMessages, 2051);
  const all = []; let beforeSeq;
  do {
    const page = await recovered.readHistory({ childId, beforeSeq });
    all.unshift(...page.entries.flatMap((entry) => entry.body.messages ?? []));
    beforeSeq = page.nextBeforeSeq;
  } while (beforeSeq !== null);
  assert.equal(all.length, 2051); assert.equal(new Set(all.map((message) => message.messageId)).size, 2051);
});
test('legacy migration preserves exact archive, binding, activity and messages; old reader refuses pointer', async (t) => {
  const rootDir = await fixture(t); const old = legacyStore({ rootDir });
  const created = await old.create(input);
  await old.recordActivity({ childId: created.childId, messageId: created.messageId, stage: 'adapter-invoked' });
  await old.appendMessage({ childId: created.childId, messageId: 'reply', actor: 'agent', text: 'found' });
  const before = await old.read({ childId: created.childId });
  const file = path.join(rootDir, 'children', `${created.childId}.json`); const raw = await fs.readFile(file);
  const next = createChildTaskStore({ rootDir }); const after = await next.read({ childId: created.childId });
  assert.deepEqual(after.child.messages, before.child.messages); assert.deepEqual(after.child.activity, before.child.activity);
  const archive = await fs.readdir(path.join(rootDir, 'legacy-archive'));
  assert.deepEqual(await fs.readFile(path.join(rootDir, 'legacy-archive', archive[0])), raw);
  await assert.rejects(old.read({ childId: created.childId }));
  await next.appendMessage({ childId: created.childId, messageId: 'next', actor: 'codex', text: 'Continue' });
  assert.equal((await next.list({ parentTaskId: 'parent' })).children.length, 1);
});
test('listing one task does not migrate another task history', async t => {
  const rootDir = await fixture(t);
  const old = legacyStore({ rootDir });
  const own = await old.create(input);
  const other = await old.create({ ...input, parentTaskId: 'other-parent' });
  const store = createChildTaskStore({ rootDir });
  const listed = await store.list({ parentTaskId: input.parentTaskId });
  assert.deepEqual(listed.children.map(child => child.childId), [own.childId]);
  await assert.rejects(fs.stat(path.join(rootDir, 'history', other.childId)), { code: 'ENOENT' });

  // The same isolation applies after the unrelated child has a v2 journal.
  await store.read({ childId: other.childId });
  await fs.rename(path.join(rootDir, 'history', other.childId), path.join(rootDir, 'history', `${other.childId}.offline`));
  const fresh = createChildTaskStore({ rootDir });
  assert.deepEqual((await fresh.list({ parentTaskId: input.parentTaskId })).children.map(child => child.childId), [own.childId]);
  await assert.rejects(fresh.read({ childId: other.childId }));
});

test('stream evidence and artifacts survive reopen separately from completed replies', async (t) => {
  const rootDir = await fixture(t); const store = createChildTaskStore({ rootDir }); const { childId, messageId } = await store.create(input);
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId: 'job_one', fragments: [{ ordinal: 0, text: 'partial', sha256: (await import('node:crypto')).createHash('sha256').update('partial').digest('hex') }] });
  const ref = await store.putArtifact({ childId, content: 'x'.repeat(80_000) });
  const next = createChildTaskStore({ rootDir });
  assert.equal((await next.read({ childId })).child.messages.length, 1);
  assert.equal((await next.readHistory({ childId })).entries.at(-1).body.fragments[0].text, 'partial');
  assert.equal((await next.readArtifact({ childId, ...ref })).length, 80_000);
});

test('annotated output failure invalidates only its matching final and preserves older projections', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const jobId = 'core:job-1', text = 'before';
  const sha256 = createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId,
    fragments: [{ ordinal: 0, text, sha256 }] });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId,
    complete: true, fragments: 1, bytes: Buffer.byteLength(text), sha256, finalMessageId: 'reply' });
  const diagnostic = { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'OUTPUT_LATE',
    sessionClosed: false, cleanupComplete: false, detail: '' };
  await store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: messageId, jobId, diagnostic });
  const legacy = createChildTaskStore({ rootDir });
  assert.equal((await legacy.read({ childId })).child.durableOutput.partial, false,
    'old unannotated frames retain their original projection');
  await legacy.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: messageId,
    jobId: 'core:other', outputInvalidated: true, diagnostic });
  assert.equal((await legacy.read({ childId })).child.durableOutput.partial, false,
    'a different job cannot invalidate this output');
  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const previousCheckpoint = await fs.readFile(pointer);
  await legacy.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: messageId,
    jobId, outputInvalidated: true, diagnostic });
  const reopened = createChildTaskStore({ rootDir });
  const output = (await reopened.read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.invalidated, true);
  assert.equal(output.preview, text);
  // Simulate a crash after the journal frame but before checkpoint publication.
  await fs.writeFile(pointer, previousCheckpoint);
  const prior = await priorProjectionStore({ rootDir }).read({ childId });
  assert.equal(prior.child.lastFailure.diagnostic.reason, 'OUTPUT_LATE');
  const afterPriorReplay = await createChildTaskStore({ rootDir }).read({ childId });
  assert.equal(afterPriorReplay.child.durableOutput.partial, true);
  assert.equal(afterPriorReplay.child.durableOutput.invalidated, true);
});

async function terminalOutputFixture(t) {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const jobId = 'core:job-1', text = 'before';
  const sha256 = createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId,
    fragments: [{ ordinal: 0, text, sha256 }] });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId,
    complete: true, fragments: 1, bytes: Buffer.byteLength(text), sha256, finalMessageId: 'reply' });
  await store.setStatus({ childId, status: 'succeeded' });
  return { rootDir, store, childId, messageId, jobId };
}

test('terminal output hold survives older-reader replay without changing an unrelated job', async t => {
  const { rootDir, store, childId, messageId, jobId } = await terminalOutputFixture(t);
  await assert.rejects(store.holdUnexpectedOutput({ childId, promptMessageId: messageId, jobId: 'core:other' }),
    { code: 'OUTPUT_BINDING_UNVERIFIED' });
  await assert.rejects(store.holdUnexpectedOutput({ childId, promptMessageId: 'm_other', jobId }),
    { code: 'OUTPUT_BINDING_UNVERIFIED' });
  assert.equal((await store.read({ childId })).child.status, 'succeeded');
  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const beforeHold = await fs.readFile(pointer);
  const ack = await store.holdUnexpectedOutput({ childId, promptMessageId: messageId, jobId });
  assert.equal(ack.durable, true);
  const child = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required');
  assert.equal(child.durableOutput.partial, true);
  assert.equal(child.durableOutput.invalidated, true);
  const frames = (await createChildTaskStore({ rootDir }).readHistory({ childId })).entries;
  assert.ok(frames.some(frame => frame.body.kind === 'record' && frame.body.meta.status === 'succeeded'),
    'the prior terminal result stays in the journal');
  assert.equal((await createChildTaskStore({ rootDir }).list({ parentTaskId: 'parent' })).children[0].status,
    'reconciliation-required');
  // Replay the committed hold from an older projection, as after a crash
  // before publishing the replacement pointer.
  await fs.writeFile(pointer, beforeHold);
  assert.equal((await priorProjectionStore({ rootDir }).read({ childId })).child.status, 'reconciliation-required');
  const afterPriorReplay = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.equal(afterPriorReplay.status, 'reconciliation-required');
  assert.equal(afterPriorReplay.durableOutput.invalidated, true);
});

test('an unknown output hold survives older readers and journal replay', async t => {
  const { rootDir, store, childId } = await terminalOutputFixture(t);
  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const beforeHold = await fs.readFile(pointer);
  await store.holdUnexpectedOutput({ childId });
  assert.equal((await createChildTaskStore({ rootDir }).read({ childId })).child.outputReconciliation.reason,
    'OUTPUT_IDENTITY_MISMATCH');
  assert.equal((await priorProjectionStore({ rootDir }).read({ childId })).child.status,
    'reconciliation-required');
  // A prior reader may publish a checkpoint that does not contain the hold.
  await priorProjectionStore({ rootDir }).setProgress({ childId, progress: {
    kind: 'status', title: 'Held', status: 'failed', observedAt: new Date().toISOString(),
  } });
  assert.equal((await createChildTaskStore({ rootDir }).read({ childId })).child.outputReconciliation.reason,
    'OUTPUT_IDENTITY_MISMATCH');
  // A crash before checkpoint publication must also replay the old-format hold.
  await fs.writeFile(pointer, beforeHold);
  assert.equal((await createChildTaskStore({ rootDir }).read({ childId })).child.outputReconciliation.reason,
    'OUTPUT_IDENTITY_MISMATCH');
});

test('a checkpoint that included an output hold can be replayed and upgraded', async t => {
  const { rootDir, store, childId } = await terminalOutputFixture(t);
  await store.holdUnexpectedOutput({ childId });
  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const saved = JSON.parse(await fs.readFile(pointer, 'utf8'));
  const hold = { schema: 1, reason: 'OUTPUT_IDENTITY_MISMATCH' };
  const projected = { record: saved.record, totalMessages: saved.totalMessages,
    totalActivity: saved.totalActivity, createdAt: saved.createdAt,
    ...(saved.objective ? { objective: saved.objective } : {}),
    ...(saved.output ? { output: saved.output } : {}), outputReconciliation: hold,
    ...(saved.checkpoint ? { checkpoint: saved.checkpoint } : {}),
    ...(saved.failure ? { failure: saved.failure } : {}),
    ...(saved.scopeGates ? { scopeGates: saved.scopeGates } : {}),
    ...(saved.legacyDigest ? { legacyDigest: saved.legacyDigest } : {}) };
  const { messages, activity, ...meta } = saved.record;
  const log = createChildJournal({ rootDir, childId });
  await log.append({ kind: 'record', meta, messages: [], activity: [], outputReconciliation: hold,
    projectionDigest: createHash('sha256').update(JSON.stringify(projected)).digest('hex') });
  // Replay the newer-format frame from the older-format checkpoint, then
  // reopen the published projection and perform a compatible future write.
  assert.equal((await createChildTaskStore({ rootDir }).read({ childId })).child.outputReconciliation.reason,
    'OUTPUT_IDENTITY_MISMATCH');
  const reopened = createChildTaskStore({ rootDir });
  assert.equal((await reopened.read({ childId })).child.status, 'reconciliation-required');
  await reopened.setProgress({ childId, progress: {
    kind: 'status', title: 'Held', status: 'failed', observedAt: new Date().toISOString(),
  } });
  assert.equal((await priorProjectionStore({ rootDir }).read({ childId })).child.status,
    'reconciliation-required');
  assert.equal((await createChildTaskStore({ rootDir }).read({ childId })).child.outputReconciliation.reason,
    'OUTPUT_IDENTITY_MISMATCH');
});

test('an oversized journal frame cannot make an unknown hold appear absent', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const text = 'x'.repeat(32 * 1024);
  const sha256 = createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId: 'job',
    fragments: Array.from({ length: 17 }, (_, ordinal) => ({ ordinal, text, sha256 })) });
  await store.setStatus({ childId, status: 'reconciliation-required' });
  const child = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.equal(child.recoveryFence.reason, 'RECONCILIATION_UNVERIFIED');
});

test('a previously settled output hold cannot be claimed for resume', async t => {
  const { rootDir, store, childId } = await terminalOutputFixture(t);
  await store.holdUnexpectedOutput({ childId });
  // A prior host could incorrectly settle a held record before this fix.
  await store.setStatus({ childId, status: 'failed' });
  const reopened = createChildTaskStore({ rootDir });
  assert.equal((await reopened.read({ childId })).child.outputReconciliation.reason,
    'OUTPUT_IDENTITY_MISMATCH');
  await assert.rejects(reopened.create({ ...input, resumedFromChildId: childId,
    sessionHomeChildId: childId }), { code: 'RESUME_OUTPUT_RECONCILIATION_REQUIRED' });
});

for (const hasFence of [false, true]) {
  test(`a cold resume claim ${hasFence ? 'preserves an old fence' : 'reopens a clean cancelled session'} past the reconciliation page budget`, async t => {
    const rootDir = await fixture(t);
    const store = createChildTaskStore({ rootDir });
    const parentTaskId = 'resume-parent';
    const { childId, messageId } = await store.create({
      parentTaskId, agentKind: 'codex-acp', targetMode: 'current-branch', accessMode: 'trusted-full-host',
      target: rootDir, actor: 'user', text: 'Initial request',
    });
    const binding = { sessionId: 'saved-session', connectionId: 'first-connection', provider: 'codex', model: 'fixture-model' };
    const claimArgs = { childId, parentTaskId, sessionHomeChildId: childId, actor: 'user', text: '' };
    await store.setBinding({ childId, ...binding });
    await store.setStatus({ childId, status: 'running' });
    await store.appendMessage({ childId, messageId: 'reply-0', actor: 'agent', text: 'Initial reply' });
    await store.recordActivity({ childId, messageId, stage: 'complete' });
    await store.setStatus({ childId, status: 'cancelled' });
    const { attemptId } = await store.claimResume({ ...claimArgs, expectedBinding: binding });
    await store.markResumeContact({ childId, attemptId });
    const reopenedBinding = { ...binding, connectionId: 'reopened-connection' };
    await store.setBinding({ childId, ...reopenedBinding, resumeAttemptId: attemptId });
    await store.setStatus({ childId, status: 'running' });
    await store.markResumeOpen({ childId, attemptId });

    if (hasFence) {
      await store.fenceInProcessReconciliation({ childId });
      // A compatible projection can advance without carrying the older fence.
      await store.setStatus({ childId, status: 'running' });
    }
    const detail = 'x'.repeat(500 * 1024);
    for (let index = 0; index < 68; index++)
      await store.appendEvidence({ childId, kind: 'lease', index, detail });
    for (let index = 1; index < 8; index++) {
      const messageId = `follow-up-${index}`;
      await store.appendMessage({ childId, messageId, actor: 'user', text: 'Follow-up request' });
      await store.appendMessage({ childId, messageId: `reply-${index}`, actor: 'agent', text: 'Follow-up reply' });
      await store.recordActivity({ childId, messageId, stage: 'complete' });
    }
    await store.appendEvidence({ childId, kind: 'cleanup-proof', reason: 'desktop-shutdown',
      binding: reopenedBinding, transportEmpty: true });
    await store.setStatus({ childId, status: 'cancelled' });

    const cold = createChildTaskStore({ rootDir });
    const { child: saved } = await cold.readSnapshot({ childId });
    assert.equal(saved.status, 'cancelled');
    assert.equal(saved.lastActivity.stage, 'complete');
    assert.equal(saved.resumeState.phase, 'open');
    assert.equal(saved.resumeState.promptFree, true);
    assert.equal(saved.messages.length, 16);
    assert.equal(saved.recoveryFence?.reason, 'RECONCILIATION_UNVERIFIED');
    assert.equal((await cold.readSnapshot({ childId })).child.recoveryFence?.reason, 'RECONCILIATION_UNVERIFIED');

    const preflight = createChildTaskStore({ rootDir });
    const source = (await preflight.read({ childId, resumeParentTaskId: parentTaskId })).child;
    assert.equal(source.recoveryFence?.reason, hasFence ? 'IN_PROCESS_RECONCILIATION' : undefined);
    const claim = () => cold.claimResume({ ...claimArgs, expectedBinding: reopenedBinding });
    if (hasFence) {
      await assert.rejects(claim, { code: 'RESUME_RECONCILIATION_REQUIRED' });
      const after = (await cold.readSnapshot({ childId })).child;
      assert.equal(after.status, 'cancelled');
      assert.equal(after.historyHead.hash === saved.historyHead.hash, true);
      assert.equal(after.recoveryFence?.reason, 'IN_PROCESS_RECONCILIATION');
    } else {
      const resumed = await claim();
      assert.equal(resumed.child.status, 'starting');
      assert.equal(resumed.messageId, null);
      assert.equal(resumed.child.messages.length, saved.messages.length);
    }
  });
}

test('an in-process recovery fence survives an older reader and prevents a resume claim', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  await store.setStatus({ childId, status: 'failed' });
  await store.fenceInProcessReconciliation({ childId });
  const prior = priorProjectionStore({ rootDir });
  assert.equal((await prior.read({ childId })).child.status, 'reconciliation-required');
  await prior.setProgress({ childId, progress: {
    kind: 'status', title: 'Held', status: 'failed', observedAt: new Date().toISOString(),
  } });
  const reopened = createChildTaskStore({ rootDir });
  assert.equal((await reopened.read({ childId })).child.recoveryFence.reason,
    'IN_PROCESS_RECONCILIATION');
  await reopened.setStatus({ childId, status: 'failed' });
  await assert.rejects(reopened.create({ ...input, resumedFromChildId: childId,
    sessionHomeChildId: childId }), { code: 'RESUME_RECONCILIATION_REQUIRED' });
});

test('terminal output hold recovers after journal append and before projection publication', async t => {
  const { rootDir, childId, messageId, jobId } = await terminalOutputFixture(t);
  const interrupted = createChildTaskStore({ rootDir, fault: point => {
    if (point === 'output-hold-after-append') throw Error('fixture interruption');
  } });
  await assert.rejects(interrupted.holdUnexpectedOutput({ childId, promptMessageId: messageId, jobId }),
    /fixture interruption/u);
  const reopened = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.equal(reopened.status, 'reconciliation-required');
  assert.equal(reopened.durableOutput.invalidated, true);
});

test('an annotated failure before a later final still keeps the prompt partial', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const jobId = 'core:job-1', text = 'before';
  const sha256 = createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId,
    fragments: [{ ordinal: 0, text, sha256 }] });
  await store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: messageId, jobId,
    outputInvalidated: true, diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE',
      reason: 'OUTPUT_LATE', sessionClosed: false, cleanupComplete: false, detail: '' } });
  // An older or interrupted writer may still append its final afterward.
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId,
    complete: true, fragments: 1, bytes: Buffer.byteLength(text), sha256, finalMessageId: 'reply' });
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.invalidated, true);
});

test('a repeated lease cannot hide an earlier failure for the same prompt', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const jobId = 'core:job-1', text = 'before';
  const sha256 = createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId,
    fragments: [{ ordinal: 0, text, sha256 }] });
  await store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: messageId, jobId,
    outputInvalidated: true, diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE',
      reason: 'OUTPUT_LATE', sessionClosed: false, cleanupComplete: false, detail: '' } });
  await store.appendEvidence({ childId, kind: 'lease', promptMessageId: messageId, jobId });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId,
    complete: true, fragments: 1, bytes: Buffer.byteLength(text), sha256, finalMessageId: 'reply' });
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.invalidated, true);
});

test('an output view remains partial when a newer frame exceeds the lookback bound', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const jobId = 'core:job-1', text = 'before';
  const sha256 = createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId,
    fragments: [{ ordinal: 0, text, sha256 }] });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId,
    complete: true, fragments: 1, bytes: Buffer.byteLength(text), sha256, finalMessageId: 'reply' });
  await store.appendEvidence({ childId, kind: 'lease', payload: 'x'.repeat(600 * 1024) });
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.invalidationUnverified, true);
});

test('evicted projections do not duplicate messages; invalid legacy stays untouched', async (t) => {
  const rootDir = await fixture(t); const store = createChildTaskStore({ rootDir });
  const ids = [];
  for (let i = 0; i < 260; i++) ids.push((await store.create(input)).childId);
  await store.setStatus({ childId: ids[0], status: 'running' });
  assert.equal((await store.read({ childId: ids[0] })).child.totalMessages, 1);
  const oldRoot = await fixture(t); const old = legacyStore({ rootDir: oldRoot });
  const made = await old.create(input); const file = path.join(oldRoot, 'children', `${made.childId}.json`);
  const bad = JSON.parse(await fs.readFile(file, 'utf8')); bad.messages.push(bad.messages[0]);
  const raw = JSON.stringify(bad); await fs.writeFile(file, raw);
  await assert.rejects(createChildTaskStore({ rootDir: oldRoot }).read({ childId: made.childId }));
  assert.equal(await fs.readFile(file, 'utf8'), raw);
});

test('a large task keeps warm session journals while observing another store\'s writes', async t => {
  const rootDir = await fixture(t), writer = createChildTaskStore({ rootDir });
  const ids = [];
  for (let i = 0; i < 142; i++) ids.push((await writer.create(input)).childId);
  const reader = createChildTaskStore({ rootDir });
  const originalReaddir = fs.readdir;
  const originalOpen = fs.open;
  const historyRoot = path.join(rootDir, 'history') + path.sep;
  let historyDirectoryReads = 0;
  let journalFrameReads = 0;
  fs.readdir = async function (directory, ...args) {
    if (typeof directory === 'string' && directory.startsWith(historyRoot))
      historyDirectoryReads++;
    return originalReaddir.call(this, directory, ...args);
  };
  // The journal's state lives in its frames, so a list that reads no frame and
  // lists no directory has not loaded journal state at all.
  fs.open = async function (file, ...args) {
    if (typeof file === 'string' && file.startsWith(historyRoot) && /[0-9]{6}\/[0-9]{12}\.json$/.test(file))
      journalFrameReads++;
    return originalOpen.call(this, file, ...args);
  };
  try {
    assert.equal((await reader.list({ parentTaskId: input.parentTaskId })).children.length, 142);
    assert.ok(historyDirectoryReads + journalFrameReads > 0, 'the first list loads journal state');
    historyDirectoryReads = 0;
    journalFrameReads = 0;
    assert.equal((await reader.list({ parentTaskId: input.parentTaskId })).children.length, 142);
    assert.equal(historyDirectoryReads, 0, 'a warm list reuses the journal working set');
    assert.equal(journalFrameReads, 0, 'a warm list does not read journal frames again');
  } finally { fs.readdir = originalReaddir; fs.open = originalOpen; }
  await writer.setStatus({ childId: ids[0], status: 'running' });
  const changed = (await reader.list({ parentTaskId: input.parentTaskId })).children
    .find(child => child.childId === ids[0]);
  assert.equal(changed.status, 'running');
});
test('a failed parallel list retains the journal lock until every in-flight read settles', async t => {
  const rootDir = await fixture(t), writer = createChildTaskStore({ rootDir });
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push((await writer.create(input)).childId);
  const reader = createChildTaskStore({ rootDir });
  let releaseSlow, slowStarted, listDone = false, writeDone = false, delayed = false;
  const slow = new Promise(resolve => { releaseSlow = resolve; });
  const started = new Promise(resolve => { slowStarted = resolve; });
  const originalOpen = fs.open;
  fs.open = async function (file, ...args) {
    if (file === path.join(rootDir, 'children', `${ids[0]}.json`) && !delayed) {
      delayed = true; slowStarted(); await slow;
    } else if (file === path.join(rootDir, 'children', `${ids[1]}.json`)) {
      await started; throw Error('synthetic child read failure');
    }
    return originalOpen.call(this, file, ...args);
  };
  try {
    const listing = reader.list({ parentTaskId: input.parentTaskId }).finally(() => { listDone = true; });
    await started;
    const writing = writer.setStatus({ childId: ids[2], status: 'running' }).then(() => { writeDone = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(listDone, false);
    assert.equal(writeDone, false, 'a concurrent writer cannot enter while the failed list is draining');
    releaseSlow();
    await assert.rejects(listing, /synthetic child read failure/);
    await writing;
  } finally { releaseSlow(); fs.open = originalOpen; }
});
test('projection tampering is refused and escaped text stays readable', async (t) => {
  const rootDir = await fixture(t); const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ ...input, text: '\u0000'.repeat(64 * 1024) });
  assert.equal((await store.read({ childId })).child.messages[0].text.length, 64 * 1024);
  const file = path.join(rootDir, 'children', `${childId}.json`);
  const value = JSON.parse(await fs.readFile(file, 'utf8')); value.record.target = '/other';
  await fs.writeFile(file, JSON.stringify(value));
  await assert.rejects(createChildTaskStore({ rootDir }).read({ childId }), { code: 'STORE_CORRUPT' });
});
test('migration stage ownership uses exact child ID rather than a hyphen prefix', async(t)=>{
  const rootDir=await fixture(t);const old=legacyStore({rootDir});const made=await old.create(input);
  const src=path.join(rootDir,'children',`${made.childId}.json`);const record=JSON.parse(await fs.readFile(src,'utf8'));
  record.childId='task';await fs.writeFile(path.join(rootDir,'children/task.json'),JSON.stringify(record));
  const foreign=path.join(rootDir,'migration/task-1-00000000-0000-0000-0000-000000000000');
  await fs.mkdir(foreign,{recursive:true});await fs.writeFile(path.join(foreign,'migration.json'),JSON.stringify({childId:'task-1',legacyDigest:'foreign'}));
  assert.equal((await createChildTaskStore({rootDir}).read({childId:'task'})).child.childId,'task');
  assert.ok(await fs.stat(foreign));
});

test('output retries deduplicate exact fragments and reject conflicting ordinals across restart',async(t)=>{
  const rootDir=await fixture(t);const store=createChildTaskStore({rootDir});const {childId,messageId}=await store.create(input);
  const sha=(text)=>createHash('sha256').update(text).digest('hex');
  const evidence={childId,kind:'chunk',promptMessageId:messageId,jobId:'job',fragments:[{ordinal:0,text:'one',sha256:sha('one')}]};
  await store.appendEvidence(evidence);
  const reopened=createChildTaskStore({rootDir});assert.equal((await reopened.appendEvidence(evidence)).deduplicated,true);
  await assert.rejects(reopened.appendEvidence({...evidence,fragments:[{ordinal:0,text:'two',sha256:sha('two')}]}),{code:'CONFLICT'});
  await reopened.appendEvidence({...evidence,fragments:[{ordinal:1,text:'two',sha256:sha('two')}]});
  const final={childId,kind:'turn-final',promptMessageId:messageId,jobId:'job',complete:true,fragments:2,bytes:6,sha256:sha('onetwo'),finalMessageId:'final'};
  await reopened.appendEvidence(final);assert.equal((await reopened.appendEvidence(final)).deduplicated,true);
  await assert.rejects(reopened.appendEvidence({...evidence,fragments:[{ordinal:2,text:'three',sha256:sha('three')}]}),{code:'CONFLICT'});
  const read=(await reopened.read({childId})).child;assert.equal(read.durableOutput.bytes,6);assert.equal(read.objective,'Investigate');
  await reopened.appendMessage({ childId, messageId: 'next-prompt', actor: 'codex', text: 'Continue' });
  await reopened.appendEvidence({ childId, kind: 'chunk', promptMessageId: 'next-prompt', jobId: 'next-job',
    fragments: [{ ordinal: 0, text: 'next', sha256: sha('next') }] });
  assert.equal((await reopened.appendEvidence(final)).deduplicated, true,
    'an exact prior final retry remains idempotent after a later prompt begins');
});

test('a pending output character stays outside the legacy projection and resolves into one canonical fragment', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  const pending = { childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') };
  await store.appendEvidence(pending);
  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const lagging = JSON.parse(await fs.readFile(pointer, 'utf8'));
  assert.equal(lagging.output, undefined, 'pending output must not be published in the legacy projection');
  const observed = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(observed.partial, true);
  assert.equal(observed.pendingCharacter, true);
  assert.equal(observed.pendingOrdinal, 0);
  assert.equal(observed.bytes, 0);
  assert.equal(observed.lastOrdinal, -1);
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId: 'job',
    fragments: [{ ordinal: 0, text: '😀', sha256: hash('😀') }] });
  const resolved = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(resolved.pendingCharacter, undefined);
  assert.equal(resolved.bytes, 4);
  assert.equal(resolved.lastOrdinal, 0);
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId: 'job',
    complete: true, fragments: 1, bytes: 4, sha256: hash('😀'), finalMessageId: 'final' });
  const completed = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(completed.partial, false);
  assert.equal(completed.bytes, 4);
  const frames = (await store.readHistory({ childId })).entries.map(frame => frame.body);
  assert.equal(frames.filter(frame => frame.kind === 'chunk').flatMap(frame => frame.fragments)
    .map(fragment => fragment.text).join(''), '😀');
  assert.equal(frames.filter(frame => frame.kind === 'output-pending').length, 1);
});
test('a pending output character cannot be finalized or resolved by a mismatched fragment', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  await assert.rejects(store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId,
    jobId: 'job', complete: true, fragments: 0, bytes: 0, sha256: hash(''), finalMessageId: 'final' }),
    { code: 'CONFLICT' });
  for (const fragment of [
    { ordinal: 1, text: '😀', sha256: hash('😀') },
    { ordinal: 0, text: 'x', sha256: hash('x') },
    { ordinal: 0, text: '\uD83Dx', sha256: hash('\uD83Dx') },
  ]) {
    await assert.rejects(store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId,
      jobId: 'job', fragments: [fragment] }), { code: 'CONFLICT' });
  }
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId: 'job',
    fragments: [{ ordinal: 0, text: '😀', sha256: hash('😀') }] });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId: 'job',
    complete: true, fragments: 1, bytes: 4, sha256: hash('😀'), finalMessageId: 'final' });
  assert.equal((await store.read({ childId })).child.durableOutput.partial, false);
});
test('pending output metadata is validated before it can affect replay', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  for (const invalid of [
    { text: 'x', sha256: hash('x') },
    { text: '\uDE00', sha256: hash('\uDE00') },
    { text: '\uD83D', sha256: hash('different') },
    { text: '\uD83D', sha256: hash('\uD83D'), ordinal: -1 },
  ]) {
    await assert.rejects(store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId,
      jobId: 'job', ordinal: 0, ...invalid }), { code: 'INVALID_INPUT' });
  }
});
test('a prior projection reader write cannot erase a pending output character', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  const prior = priorProjectionStore({ rootDir });
  await prior.appendMessage({ childId, messageId: 'old-write', actor: 'agent', text: 'old reader write' });
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.pendingCharacter, true);
  assert.equal(output.pendingOrdinal, 0);
});
test('a pending output outside one page is recovered before an empty final is refused', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  const prior = priorProjectionStore({ rootDir });
  for (let index = 0; index < 70; index++)
    await prior.appendEvidence({ childId, kind: 'lease', payload: `lease-${index}` });
  const reopened = createChildTaskStore({ rootDir });
  const before = (await reopened.read({ childId })).child.durableOutput;
  assert.equal(before.partial, true);
  assert.equal(before.pendingCharacter, true);
  await assert.rejects(reopened.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId,
    jobId: 'job', complete: true, fragments: 0, bytes: 0, sha256: hash(''), finalMessageId: 'empty' }),
    { code: 'CONFLICT' });
  const after = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(after.partial, true);
  assert.equal(after.pendingCharacter, true);
});
test('a missing pending index falls back to journal recovery', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  await fs.unlink(path.join(rootDir, 'pending-output-index', `${childId}.json`));
  await priorProjectionStore({ rootDir }).appendEvidence({ childId, kind: 'lease', marker: 'older reader' });
  const reopened = createChildTaskStore({ rootDir });
  assert.equal((await reopened.read({ childId })).child.durableOutput.pendingCharacter, true);
  await assert.rejects(reopened.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId,
    jobId: 'job', complete: true, fragments: 0, bytes: 0, sha256: hash(''), finalMessageId: 'empty' }),
    { code: 'CONFLICT' });
});
test('an interrupted pending index reservation holds output after reopen', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir, fault: async point => {
    if (point === 'pending-output-index-prepared') throw new Error('fixture interruption');
  } });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  const observer = createChildTaskStore({ rootDir });
  await observer.read({ childId }); // Cache the old journal head in a second store instance.
  await assert.rejects(store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId,
    jobId: 'job', ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') }), /fixture interruption/);
  assert.equal((await observer.read({ childId })).child.durableOutput.pendingScanExhausted, true);
  await priorProjectionStore({ rootDir }).appendEvidence({ childId, kind: 'lease', marker: 'claimed reserved slot' });
  const reopened = createChildTaskStore({ rootDir });
  const output = (await reopened.read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.pendingScanExhausted, true);
  await assert.rejects(reopened.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId,
    jobId: 'job', complete: true, fragments: 0, bytes: 0, sha256: hash(''), finalMessageId: 'empty' }),
    { code: 'OUTPUT_HISTORY_UNVERIFIED' });
});
test('a previous projection reader empty final after pending is held partial', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  await priorProjectionStore({ rootDir }).appendEvidence({ childId, kind: 'turn-final',
    promptMessageId: messageId, jobId: 'job', complete: true, fragments: 0, bytes: 0,
    sha256: hash(''), finalMessageId: 'empty' });
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.finalObserved, true);
  assert.equal(output.invalidated, true);
  assert.equal(output.pendingCharacter, true);
});
test('a repeated card read does not walk the child history again', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  // A final output makes the card read walk the frames between the prompt and
  // the head to decide whether that output was invalidated. The frames never
  // change once written, so the answer cannot change either.
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId: 'job',
    complete: true, fragments: 0, bytes: 0, sha256: hash(''), finalMessageId: 'final' });
  for (let index = 0; index < 20; index++)
    await store.appendMessage({ childId, messageId: `reply_${index}`, actor: 'agent', text: `reply-${index}` });
  const reader = createChildTaskStore({ rootDir });
  const original = fs.open;
  let frames = 0;
  fs.open = async function (file, ...args) {
    if (typeof file === 'string' && file.includes(`${path.sep}history${path.sep}${childId}${path.sep}`)) frames += 1;
    return original.call(this, file, ...args);
  };
  let walked = 0, repeated = 0;
  try {
    const first = await reader.read({ childId });
    walked = frames; frames = 0;
    const second = await reader.read({ childId });
    repeated = frames;
    assert.deepEqual(second.child.durableOutput, first.child.durableOutput);
  } finally { fs.open = original; }
  assert.ok(walked > 20, `the first read walked ${walked} frames`);
  assert.ok(repeated * 3 < walked, `the repeated read walked ${repeated} frames`);
});
test('a previous projection reader final after a distant pending record is still held', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  const prior = priorProjectionStore({ rootDir });
  for (let index = 0; index < 70; index++)
    await prior.appendEvidence({ childId, kind: 'lease', payload: `lease-${index}` });
  await prior.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId: 'job',
    complete: true, fragments: 0, bytes: 0, sha256: hash(''), finalMessageId: 'empty' });
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.finalObserved, true);
  assert.equal(output.invalidated, true);
  assert.equal(output.pendingCharacter, true);
});
test('a previous projection reader non-resolving chunk after pending is held partial', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  await priorProjectionStore({ rootDir }).appendEvidence({ childId, kind: 'chunk',
    promptMessageId: messageId, jobId: 'job', fragments: [{ ordinal: 0, text: 'x', sha256: hash('x') }] });
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.invalidated, true);
  assert.equal(output.pendingCharacter, true);
  assert.equal(output.preview, 'x');
});
test('a pending-only second turn remains readable by the previous projection reader', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId: 'job1',
    fragments: [{ ordinal: 0, text: 'first', sha256: hash('first') }] });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId: 'job1',
    complete: true, fragments: 1, bytes: 5, sha256: hash('first'), finalMessageId: 'first-final' });
  await store.appendMessage({ childId, messageId: 'next', actor: 'codex', text: 'Continue' });
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: 'next', jobId: 'job2',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  const previous = await priorProjectionStore({ rootDir }).read({ childId });
  assert.equal(previous.child.durableOutput.promptMessageId, messageId);
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.promptMessageId, 'next');
  assert.equal(output.partial, true);
  assert.equal(output.pendingCharacter, true);
});
test('bounded pending recovery holds instead of inventing completion', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  await store.appendEvidence({ childId, kind: 'lease', payload: 'x'.repeat(600 * 1024) });
  const reopened = createChildTaskStore({ rootDir });
  const child = (await reopened.read({ childId })).child;
  const output = child.durableOutput;
  assert.equal(output.partial, true);
  assert.equal(output.pendingScanExhausted, true);
  for (const event of [
    { kind: 'turn-final', complete: true, fragments: 0, bytes: 0, sha256: hash(''), finalMessageId: 'empty' },
    { kind: 'chunk', fragments: [{ ordinal: 0, text: 'x', sha256: hash('x') }] },
    { kind: 'output-pending', ordinal: 0, text: '\uD834', sha256: hash('\uD834') },
  ]) {
    await assert.rejects(reopened.appendEvidence({ childId, promptMessageId: messageId, jobId: 'job', ...event }),
      { code: 'OUTPUT_HISTORY_UNVERIFIED' });
  }
  assert.equal((await reopened.read({ childId })).child.historyHead.hash, child.historyHead.hash);
});
test('a historical pending conflict stays partial after a later prompt and result', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'output-pending', promptMessageId: messageId, jobId: 'job1',
    ordinal: 0, text: '\uD83D', sha256: hash('\uD83D') });
  const prior = priorProjectionStore({ rootDir });
  await prior.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId: 'job1',
    complete: true, fragments: 0, bytes: 0, sha256: hash(''), finalMessageId: 'empty' });
  await prior.appendMessage({ childId, messageId: 'next', actor: 'codex', text: 'Continue' });
  const reopened = createChildTaskStore({ rootDir });
  let child = (await reopened.read({ childId })).child;
  assert.equal(child.durableOutput.partial, true);
  assert.equal((await collectPromptResult(reopened, child, { promptMessageId: messageId })).complete, false);
  await reopened.appendEvidence({ childId, kind: 'chunk', promptMessageId: 'next', jobId: 'job2',
    fragments: [{ ordinal: 0, text: 'next result', sha256: hash('next result') }] });
  await reopened.appendEvidence({ childId, kind: 'turn-final', promptMessageId: 'next', jobId: 'job2',
    complete: true, fragments: 1, bytes: 11, sha256: hash('next result'), finalMessageId: 'next-final' });
  child = (await reopened.read({ childId })).child;
  assert.equal((await collectPromptResult(reopened, child, { promptMessageId: messageId })).complete, false);
  assert.equal((await collectPromptResult(reopened, child, { promptMessageId: 'next' })).complete, true);
});
test('an exact completed reply exports while a later prompt appends, and a forged snapshot head is refused', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const hash = text => createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId: 'job1',
    fragments: [{ ordinal: 0, text: 'first reply', sha256: hash('first reply') }] });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId: 'job1',
    complete: true, fragments: 1, bytes: 11, sha256: hash('first reply'), finalMessageId: 'first-final' });
  const snapshot = (await store.read({ childId })).child;
  // The next queued follow-up starts and appends history after the snapshot.
  await store.appendMessage({ childId, messageId: 'next', actor: 'codex', text: 'Continue' });
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: 'next', jobId: 'job2',
    fragments: [{ ordinal: 0, text: 'second', sha256: hash('second') }] });
  const exact = await collectPromptResult(store, snapshot, { promptMessageId: messageId });
  assert.equal(exact.complete, true, exact.reason);
  assert.equal(exact.body, 'first reply');
  assert.equal(exact.sha256, hash('first reply'));
  assert.equal(exact.bytes, 11);
  // A snapshot whose head no longer matches the live chain is refused.
  const forged = { ...snapshot, historyHead: { ...snapshot.historyHead, hash: '0'.repeat(64) } };
  const refused = await collectPromptResult(store, forged, { promptMessageId: messageId });
  assert.equal(refused.complete, false);
  assert.equal(refused.reason, 'history-changed');
  // An unchanged journal still passes as before.
  const idle = (await store.read({ childId })).child;
  assert.equal((await collectPromptResult(store, idle, { promptMessageId: messageId })).complete, true);
});
test('a final without durable fragments cannot claim unseen output', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const final = { childId, kind: 'turn-final', promptMessageId: messageId, jobId: 'job',
    complete: true, fragments: 1, bytes: 6, sha256: createHash('sha256').update('unseen').digest('hex'),
    finalMessageId: 'final' };
  const empty = { ...final, fragments: 0, bytes: 0, sha256: createHash('sha256').update('').digest('hex') };
  for (const invalid of [final, { ...empty, bytes: 1 }, { ...empty, sha256: final.sha256 }]) {
    await assert.rejects(store.appendEvidence(invalid), { code: 'CONFLICT' });
  }
  await store.appendEvidence(empty);
  const output = (await createChildTaskStore({ rootDir }).read({ childId })).child.durableOutput;
  assert.equal(output.bytes, 0);
  assert.equal(output.partial, false);
});

test('protocol job IDs survive streaming, finalization and reopen without widening path IDs', async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const jobId = 'claude_0123456789abcdef:job-1';
  const text = 'retained reply';
  const sha256 = createHash('sha256').update(text).digest('hex');
  for (const invalid of ['../job', 'core/job-1', 'core\\job-1', 'core\njob', '', 'x'.repeat(257)]) {
    await assert.rejects(store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId,
      jobId: invalid, fragments: [{ ordinal: 0, text, sha256 }] }), { code: 'INVALID_INPUT' });
  }
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId,
    jobId, fragments: [{ ordinal: 0, text, sha256 }] });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId,
    jobId, complete: true, fragments: 1, bytes: Buffer.byteLength(text), sha256, finalMessageId: 'final_reply' });
  const reopened = createChildTaskStore({ rootDir });
  const read = await reopened.read({ childId });
  assert.equal(read.child.durableOutput.jobId, jobId);
  assert.equal(read.child.durableOutput.partial, false);
  assert.equal(read.child.durableOutput.preview, text);
  await assert.rejects(reopened.read({ childId: 'core:job-1' }), { code: 'INVALID_INPUT' });
});


async function trustedRouteClaimFixture(t, storeFactory, initialRoute = null) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-trusted-route-claim-'));
  t.after(async () => { await fs.rm(rootDir, { recursive: true, force: true }); });
  const store = storeFactory({ rootDir });
  const created = await store.create({
    parentTaskId: 'parent', agentKind: 'test-agent', targetMode: 'read-only',
    accessMode: 'trusted-full-host', target: '/workspace', projectRoot: '/workspace',
    modelId: 'test-model', effortId: 'high', catalogRevision: 'a'.repeat(64), runtimeRevision: 'b'.repeat(64),
    actor: 'user', text: 'original task',
    ...(initialRoute === null ? {} : { trustedHostRouteId: initialRoute }),
  });
  await store.setBinding({ childId: created.childId, sessionId: 'saved-session', connectionId: 'saved-connection',
    provider: 'test-agent', model: 'test-model' });
  await store.setStatus({ childId: created.childId, status: 'failed' });
  const saved = (await store.read({ childId: created.childId })).child;
  return { rootDir, store, childId: created.childId, expectedBinding: saved.binding };
}

test("first resume binds a missing trusted route and blocks replacement after restart", async t => {
  for (const [name, factory] of [["v1", legacyStore], ["v2", createChildTaskStore]]) {
    await t.test(name, async t => {
      const fx = await trustedRouteClaimFixture(t, factory);
      const claimed = await fx.store.claimResume({ childId: fx.childId, parentTaskId: "parent",
        expectedBinding: fx.expectedBinding, sessionHomeChildId: fx.childId, actor: "user", text: "", trustedHostRouteId: "route-a" });
      assert.equal(claimed.child.trustedHostRouteId, "route-a");
      assert.equal(claimed.child.resumeState.contactPossible, false);

      const restarted = factory({ rootDir: fx.rootDir });
      let saved = (await restarted.read({ childId: fx.childId })).child;
      assert.equal(saved.trustedHostRouteId, "route-a");
      assert.equal(saved.resumeState.phase, "starting");
      assert.equal(saved.resumeState.contactPossible, false);

      await restarted.setStatus({ childId: fx.childId, status: "failed" });
      await assert.rejects(restarted.claimResume({ childId: fx.childId, parentTaskId: "parent",
        expectedBinding: saved.binding, sessionHomeChildId: fx.childId, actor: "user", text: "", trustedHostRouteId: "route-b" }), { code: "CONFLICT" });
      saved = (await restarted.read({ childId: fx.childId })).child;
      assert.equal(saved.trustedHostRouteId, "route-a");
      assert.equal(saved.status, "failed");
      const retried = await restarted.claimResume({ childId: fx.childId, parentTaskId: "parent",
        expectedBinding: saved.binding, sessionHomeChildId: fx.childId, actor: "user", text: "", trustedHostRouteId: "route-a" });
      assert.equal(retried.child.trustedHostRouteId, "route-a");
    });
  }
});

test("a trusted route mismatch leaves the closed record untouched", async t => {
  for (const [name, factory] of [["v1", legacyStore], ["v2", createChildTaskStore]]) {
    await t.test(name, async t => {
      const fx = await trustedRouteClaimFixture(t, factory, "route-a");
      await assert.rejects(fx.store.claimResume({ childId: fx.childId, parentTaskId: "parent",
        expectedBinding: fx.expectedBinding, sessionHomeChildId: fx.childId, actor: "user", text: "", trustedHostRouteId: "route-b" }), { code: "CONFLICT" });
      const saved = (await fx.store.read({ childId: fx.childId })).child;
      assert.equal(saved.trustedHostRouteId, "route-a");
      assert.equal(saved.status, "failed");
      assert.equal(saved.resumeState, undefined);
    });
  }
});

test("missing indexed evidence frame fails without appending", async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const evidence = { childId, kind: "cleanup-proof", reason: "desktop-shutdown", transportEmpty: true };
  await store.appendEvidence(evidence);
  const indexRoot = path.join(rootDir, "evidence-index", childId);
  const buckets = await fs.readdir(indexRoot);
  assert.equal(buckets.length, 1);
  const files = await fs.readdir(path.join(indexRoot, buckets[0]));
  assert.equal(files.length, 1);
  const indexPath = path.join(indexRoot, buckets[0], files[0]);
  const index = JSON.parse(await fs.readFile(indexPath, "utf8"));
  await store.appendEvidence({ ...evidence, reason: "subsequent-cleanup" });
  await store.appendEvidence({ ...evidence, reason: "later-cleanup" });
  const bucket = String(Math.floor((index.seq - 1) / 256)).padStart(6, "0");
  const frameDir = path.join(rootDir, "history", childId, bucket);
  const framePath = path.join(frameDir, String(index.seq).padStart(12, "0") + ".json");
  await fs.unlink(framePath);
  const framesBefore = await fs.readdir(frameDir);
  await assert.rejects(store.appendEvidence(evidence), { code: "STORE_CORRUPT" });
  assert.deepEqual(await fs.readdir(frameDir), framesBefore);
});


test("unbound source home survives a linked sibling", async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const home = path.join(rootDir, "session-homes", childId);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await store.setStatus({ childId, status: "succeeded" });
  await store.create({ ...input, resumedFromChildId: childId, sessionHomeChildId: childId });
  assert.equal(await store.pruneTerminalSessionHome({ childId }), false);
  assert.equal((await fs.stat(home)).isDirectory(), true);
});

test('a repeated list reuses the derived summary instead of re-reading every record', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const childrenDir = path.join(rootDir, 'children');
  const recordSize = (await fs.stat(path.join(childrenDir, `${childId}.json`))).size;
  // Count the bytes the store reads from the child records themselves.
  const realOpen = fs.open;
  let recordBytes = 0;
  fs.open = async function (file, ...rest) {
    const handle = await realOpen.call(fs, file, ...rest);
    if (String(file).startsWith(childrenDir)) {
      const realRead = handle.read.bind(handle);
      handle.read = async function (buffer, offset, length, position) {
        const result = await realRead(buffer, offset, length, position);
        recordBytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  };
  t.after(() => { fs.open = realOpen; });
  assert.equal((await store.list({ parentTaskId: 'parent' })).children.length, 1);
  assert.ok(recordBytes >= recordSize, 'the first list reads the whole child record');
  recordBytes = 0;
  const second = await store.list({ parentTaskId: 'parent' });
  assert.equal(second.children.length, 1);
  assert.equal(recordBytes, 0, "an unchanged retained record needs no header read");
});

test('a repeated read reuses the durable output view instead of walking the journal again', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const jobId = 'core:job-1', text = 'before';
  const sha256 = createHash('sha256').update(text).digest('hex');
  await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId,
    fragments: [{ ordinal: 0, text, sha256 }] });
  await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId,
    complete: true, fragments: 1, bytes: Buffer.byteLength(text), sha256, finalMessageId: 'reply' });
  // Grow the journal so deriving the output view has real work to do.
  for (let i = 0; i < 200; i++) {
    await store.appendMessage({ childId, messageId: `reply-${i}`, actor: 'agent', text: `reply-${i}` });
  }
  const historyDir = path.join(rootDir, 'history', childId);
  const realOpen = fs.open;
  let journalBytes = 0;
  fs.open = async function (file, ...rest) {
    const handle = await realOpen.call(fs, file, ...rest);
    if (String(file).startsWith(historyDir)) {
      const realRead = handle.read.bind(handle);
      handle.read = async function (buffer, offset, length, position) {
        const result = await realRead(buffer, offset, length, position);
        journalBytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  };
  t.after(() => { fs.open = realOpen; });
  const first = await store.read({ childId });
  assert.equal(first.child.durableOutput.partial, false, 'the turn names a confirmed output');
  const firstBytes = journalBytes;
  assert.ok(firstBytes > 0, 'the first read walks the journal to derive the output view');
  journalBytes = 0;
  const second = await store.read({ childId });
  assert.deepEqual(second.child.durableOutput, first.child.durableOutput,
    'a repeated read reports the same output view');
  assert.ok(journalBytes * 4 < firstBytes,
    'a repeated read reuses the output view instead of walking the journal again');
});

test('a repeated read of a child that needs reconciliation does not walk the journal again', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  // The reconciliation scan reads the journal backwards, 64 pages of at most
  // 512 KiB each. A journal longer than that cannot be scanned whole, and
  // the scan used to start over on every read of the same child.
  const payload = '\u0000'.repeat(64 * 1024);
  for (let i = 0; i < 560; i++) {
    await store.appendMessage({ childId, messageId: `reply-${i}`, actor: 'agent', text: payload });
  }
  await store.setStatus({ childId, status: 'failed' });
  const historyDir = path.join(rootDir, 'history', childId);
  const realOpen = fs.open;
  let journalBytes = 0;
  fs.open = async function (file, ...rest) {
    const handle = await realOpen.call(fs, file, ...rest);
    if (String(file).startsWith(historyDir)) {
      const realRead = handle.read.bind(handle);
      handle.read = async function (buffer, offset, length, position) {
        const result = await realRead(buffer, offset, length, position);
        journalBytes += result.bytesRead;
        return result;
      };
    }
    return handle;
  };
  t.after(() => { fs.open = realOpen; });
  const first = await store.read({ childId });
  assert.equal(first.child.recoveryFence.reason, 'RECONCILIATION_UNVERIFIED',
    'a journal longer than the scan cannot prove there was no hold');
  const firstBytes = journalBytes;
  assert.ok(firstBytes > 0, 'the first read scans the journal for the hold');
  journalBytes = 0;
  const second = await store.read({ childId });
  assert.deepEqual(second.child.recoveryFence, first.child.recoveryFence,
    'a repeated read reports the same hold');
  assert.ok(journalBytes * 100 < firstBytes,
    'a repeated read reuses the scan result instead of walking the journal again');
});

test('a resume claim and a new writer can share an active checkout', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const checkout = path.join(rootDir, 'checkout');
  await fs.mkdir(checkout);
  const branched = { ...input, targetMode: 'current-branch', target: checkout };
  const prior = await store.create(branched);
  const binding = { sessionId: 'session', connectionId: 'first', provider: 'provider', model: 'model' };
  await store.setBinding({ childId: prior.childId, ...binding });
  await store.setStatus({ childId: prior.childId, status: 'failed' });
  const sibling = await store.create({ ...branched, parentTaskId: "other-conversation" });
  await store.setStatus({ childId: sibling.childId, status: 'running' });
  const claim = extra => store.claimResume({ childId: prior.childId, parentTaskId: input.parentTaskId,
    expectedBinding: binding, sessionHomeChildId: prior.childId, actor: "codex", text: "", ...extra });
  // An unrelated non-writer's tail is irrelevant to checkout admission.
  const unrelated = await store.create({ ...input, parentTaskId: "unrelated-conversation", targetMode: "read-only" });
  const unrelatedJournal = createChildJournal({ rootDir, childId: unrelated.childId });
  const tail = await unrelatedJournal.append({ kind: "lease-end" });
  await fs.writeFile(path.join(rootDir, "history", unrelated.childId, "000000",
    String(tail.seq).padStart(12, "0") + ".json"), "invalid test frame");

  const ok = await claim({ expectedCurrentCheckoutTarget: checkout });
  assert.ok(ok.attemptId);
  assert.ok((await createChildTaskStore({ rootDir }).create({ ...branched, parentTaskId: "fresh-conversation" })).childId);
});

test('two distinct sessions can claim resume concurrently on one checkout', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const checkout = path.join(rootDir, 'checkout');
  await fs.mkdir(checkout);
  const branched = { ...input, targetMode: 'current-branch', target: checkout };
  async function claimable() {
    const prior = await store.create(branched);
    const binding = { sessionId: `session-${prior.childId}`, connectionId: 'first', provider: 'provider', model: 'model' };
    await store.setBinding({ childId: prior.childId, ...binding });
    await store.setStatus({ childId: prior.childId, status: 'failed' });
    return { prior, binding };
  }
  const a = await claimable();
  const b = await claimable();
  const claim = (entry) => store.claimResume({ childId: entry.prior.childId, parentTaskId: input.parentTaskId,
    expectedBinding: entry.binding, sessionHomeChildId: entry.prior.childId, actor: 'codex', text: '',
    expectedCurrentCheckoutTarget: checkout });
  const results = await Promise.all([claim(a), claim(b)]);
  assert.ok(results.every(result => result.attemptId));
});

test('legacy resume creation proof rejects any later binding or dispatch operation', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  for (const laterKind of ['target-binding', 'dispatch-operation']) {
    const { childId } = await store.create({ ...input, targetMode: 'isolated-worktree' });
    const artifact = await store.putArtifact({ childId, content: '{}' });
    const baseline = { childId, kind: 'target-binding', schema: 1,
      creatorPath: rootDir, creatorChildId: childId, branch: 'fixture', baseHead: 'a'.repeat(40),
      ownerEpoch: 1, scopeDigest: 'b'.repeat(64), baselineArtifact: artifact };
    await store.appendEvidence(baseline);
    assert.equal((await store.readLegacyCreationBinding({ childId }))?.creationBinding?.scopeDigest, baseline.scopeDigest);
    await store.appendEvidence(laterKind === 'target-binding'
      ? { ...baseline, scopeDigest: 'c'.repeat(64) }
      : { childId, kind: laterKind, schema: 1, state: 'preparing', delivery: 'not-dispatched',
        parentTaskId: input.parentTaskId, intentId: 'legacy-probe', operationId: 'legacy-operation',
        requestDigest: 'd'.repeat(64) });
    assert.equal(await store.readLegacyCreationBinding({ childId }), null);
  }
});

test('legacy creation evidence survives two carried reopen epochs for scoped and unscoped writers', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  for (const [scopeDigest, contradictActivation] of [
    ['a'.repeat(64), false], [null, false], ['b'.repeat(64), true],
  ]) {
    const { childId } = await store.create({ ...input, targetMode: 'isolated-worktree' });
    let session = { sessionId: 'legacy-fixture-session', connectionId: 'legacy-fixture-initial',
      provider: 'fixture', model: 'fixture' };
    await store.setBinding({ childId, ...session });
    const artifact = await store.putArtifact({ childId, content: '{}' });
    const binding = { childId, kind: 'target-binding', schema: 1, creatorPath: rootDir,
      creatorChildId: childId, branch: 'fixture', baseHead: 'a'.repeat(40), scopeDigest, baselineArtifact: artifact };
    if (scopeDigest !== null) await store.appendEvidence({ ...binding, ownerEpoch: 1 });
    const activationDigest = 'e'.repeat(64);
    const worktree = { sourcePath: rootDir, sourceBranch: 'main',
      baseHead: binding.baseHead, branch: binding.branch, path: rootDir,
      lifecycleState: 'active', cleanupEligible: false, proofKind: 'native-core-project',
      creatorChildId: childId, ownerEpoch: 1, retainedStateDigest: contradictActivation ? 'f'.repeat(64) : activationDigest };
    await store.setWorktree({ childId, ...worktree });
    const creation = await store.readLegacyCreationBinding({ childId });
    assert.ok(creation);
    assert.equal(creation.creationBinding?.scopeDigest ?? null, scopeDigest);
    for (const ownerEpoch of [2, 3]) {
      await store.setStatus({ childId, status: 'failed' });
      const claim = await store.claimResume({ childId, parentTaskId: input.parentTaskId,
        expectedBinding: session, sessionHomeChildId: childId, actor: input.actor, text: '' });
      await store.markResumeContact({ childId, attemptId: claim.attemptId });
      const oldPublication = scopeDigest !== null && ownerEpoch === 2;
      if (oldPublication) {
        await store.appendEvidence({ ...binding, ownerEpoch });
        await store.appendEvidence({ childId, kind: 'handoff-attempt', schema: 1,
          creatorChildId: childId, sourceChildId: childId, successorChildId: childId,
          ownerEpoch: ownerEpoch - 1, retainedStateDigest: activationDigest });
        assert.equal(await store.readLegacyCreationBinding({ childId }), null);
      }
      session = { ...session, connectionId: `legacy-fixture-${ownerEpoch}` };
      await store.setBinding({ childId, ...session, resumeAttemptId: claim.attemptId });
      await store.setWorktreeState({ childId, lifecycleState: worktree.lifecycleState, ownerEpoch });
      await store.setStatus({ childId, status: 'running' });
      await store.markResumeOpen({ childId, attemptId: claim.attemptId });
      if (!oldPublication) await store.appendEvidence({ ...binding, ownerEpoch, legacyCreation: creation.witness,
        legacyResumeAttemptId: claim.attemptId });
      const reopened = await store.readLegacyCreationBinding({ childId });
      if (contradictActivation) {
        assert.equal(reopened, null);
        break;
      }
      assert.deepEqual(reopened?.witness, creation.witness);
      assert.equal(reopened?.latestBinding?.ownerEpoch, ownerEpoch);
      assert.equal(reopened?.latestBinding?.scopeDigest, scopeDigest);
      if (oldPublication) assert.deepEqual(reopened.reconstructed, [{
        ownerEpoch, retainedStateDigest: activationDigest, creatorPath: rootDir,
        branch: binding.branch, baseHead: binding.baseHead,
      }]);
    }
    await store.appendEvidence({ ...binding, ownerEpoch: 4, scopeDigest: 'f'.repeat(64), legacyCreation: creation.witness });
    assert.equal(await store.readLegacyCreationBinding({ childId }), null);
  }
});

test("dispatch proof reads preserve stored frame bytes and reject contradictory journal identities", async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const other = await store.create(input);
  const operation = { kind: "dispatch-operation", schema: 1,
    parentTaskId: input.parentTaskId, intentId: "initial-scope", operationId: "initial-operation",
    promptMessageId: "initial-prompt", requestDigest: "a".repeat(64),
    state: "settled", delivery: "response-observed" };
  const { seq } = await store.appendEvidence({ childId, ...operation });
  const journal = createChildJournal({ rootDir, childId });
  const framePath = path.join(rootDir, "history", childId, "000000", String(seq).padStart(12, "0") + ".json");
  const before = await fs.readFile(framePath);
  const stored = (await journal.readEntry(seq)).body;
  const reader = createChildTaskStore({ rootDir });
  const proof = await reader.readContract({ childId, kind: "dispatch-operation" });
  assert.ok(stored.childId === undefined && proof?.childId === childId);
  assert.ok(proof.evidenceId === stored.evidenceId);
  assert.ok(before.equals(await fs.readFile(framePath)));

  const contradictory = { ...operation, childId: other.childId, intentId: "refused-scope",
    operationId: "refused-operation", promptMessageId: "refused-prompt", requestDigest: "b".repeat(64),
    state: "held", delivery: "invoked-unconfirmed", noTransportRefusal: true };
  await journal.append({ ...contradictory, evidenceId: createHash("sha256").update(JSON.stringify(contradictory)).digest("hex") });
  await assert.rejects(reader.readScopeRefusalChain({ childId, scopeOperation: operation }), {
    code: "STORE_CORRUPT", message: "Dispatch operation child does not match its journal",
  });
});

test("scope publication and refusal proofs cross bounded journal pages", async (t) => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ ...input, targetMode: "current-branch", target: rootDir });
  const scopeOperation = { intentId: "delivered-scope", operationId: "delivered-operation",
    promptMessageId: "delivered-prompt", requestDigest: "a".repeat(64) };
  const operation = { childId, kind: "dispatch-operation", schema: 1,
    parentTaskId: input.parentTaskId, ...scopeOperation, state: "settled", delivery: "response-observed" };
  const { seq, hash } = await store.appendEvidence(operation);
  const journal = createChildJournal({ rootDir, childId });
  await withJournalLock(rootDir, async () => {
    // Each frame consumes more than half a page. The old proof stopped after eight pages.
    for (let index = 0; index < 9; index++) await journal.append({ kind: "lease-end", padding: "x".repeat(300 * 1024) });
  });
  const refused = { ...operation, intentId: "refused-scope", operationId: "refused-operation",
    promptMessageId: "refused-prompt", requestDigest: "b".repeat(64), state: "held",
    delivery: "invoked-unconfirmed", noTransportRefusal: true };
  await store.appendEvidence(refused);
  const args = { childId, parentTaskId: input.parentTaskId, scopeOperation,
    mode: "current-branch", delivery: "response-observed" };
  const proof = await store.readScopePublicationEvidence(args);
  assert.ok(proof?.operationEvidence.seq === seq && proof.operationEvidence.hash === hash);
  const chain = await store.readScopeRefusalChain({ childId, scopeOperation });
  assert.ok(chain?.operation.operationId === scopeOperation.operationId && chain.refusals.length === 1);
  assert.ok(chain.refusals[0].operationId === refused.operationId);
  assert.deepEqual(await store.readScopeRefusalChain({ childId }), chain);

  await store.fenceInProcessReconciliation({ childId, scopeOperation });
  assert.deepEqual(await store.readScopePublicationEvidence(args), { held: true });
});

test("scope refusal chain anchors a sole held response-observed current-branch operation and refuses uncertainty without it", async (t) => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ ...input, targetMode: "current-branch", target: rootDir });
  const base = { childId, kind: "dispatch-operation", schema: 1, parentTaskId: input.parentTaskId,
    intentId: "held-scope", operationId: "held-operation", promptMessageId: "held-prompt",
    requestDigest: "a".repeat(64) };
  await store.appendEvidence({ ...base, promptMessageId: null, state: "preparing", delivery: "not-dispatched" });
  await store.appendEvidence({ ...base, state: "prompt-invoked", delivery: "invoked-unconfirmed" });
  await store.appendEvidence({ ...base, state: "held", delivery: "response-observed" });
  assert.equal(await store.readScopeRefusalChain({ childId }), null);
  const chain = await store.readScopeRefusalChain({ childId, allowHeldResponseObserved: true });
  assert.ok(chain?.heldResponseObserved === true && chain.operation.operationId === "held-operation" &&
    chain.operation.state === "held" && chain.refusals.length === 0 && chain.head != null);
  // The held anchor is only for the prompt-free current-branch lookup: an
  // explicit operation lookup and an isolated child keep the settled anchor.
  assert.equal(await store.readScopeRefusalChain({
    childId, scopeOperation: base, allowHeldResponseObserved: true,
  }), null);
  const isolated = await store.create({ ...input, targetMode: "isolated-worktree", target: rootDir });
  const isolatedBase = { ...base, childId: isolated.childId, intentId: "held-isolated", operationId: "held-isolated-operation" };
  await store.appendEvidence({ ...isolatedBase, promptMessageId: null, state: "preparing", delivery: "not-dispatched" });
  await store.appendEvidence({ ...isolatedBase, state: "prompt-invoked", delivery: "invoked-unconfirmed" });
  await store.appendEvidence({ ...isolatedBase, state: "held", delivery: "response-observed" });
  assert.equal(await store.readScopeRefusalChain({ childId: isolated.childId, allowHeldResponseObserved: true }), null);

  // Negative uncertainty: held without the response-observed rank, and a
  // later distinct operation after the held anchor, both stay unproven.
  await store.setStatus({ childId, status: "failed" });
  const uncertain = await store.create({ ...input, targetMode: "current-branch", target: rootDir });
  const uncertainBase = { ...base, childId: uncertain.childId, intentId: "uncertain-scope", operationId: "uncertain-operation" };
  await store.appendEvidence({ ...uncertainBase, promptMessageId: null, state: "preparing", delivery: "not-dispatched" });
  await store.appendEvidence({ ...uncertainBase, state: "prompt-invoked", delivery: "invoked-unconfirmed" });
  await store.appendEvidence({ ...uncertainBase, state: "held", delivery: "invoked-unconfirmed" });
  assert.equal(await store.readScopeRefusalChain({ childId: uncertain.childId, allowHeldResponseObserved: true }), null);
  await store.appendEvidence({ ...base, intentId: "later-scope", operationId: "later-operation",
    promptMessageId: "later-prompt", requestDigest: "b".repeat(64), state: "preparing", delivery: "not-dispatched" });
  assert.equal(await store.readScopeRefusalChain({ childId, allowHeldResponseObserved: true }), null);
});

test("held isolated scope proof requires the exact three-frame chain and original target binding", async (t) => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ ...input, targetMode: "isolated-worktree", target: rootDir });
  const scopeDigest = "d".repeat(64);
  const scopeOperation = { intentId: "held-isolated", operationId: "held-isolated-operation",
    promptMessageId: "held-isolated-prompt", requestDigest: "a".repeat(64) };
  const baselineArtifact = await store.putArtifact({ childId,
    content: JSON.stringify({ writeScope: { prefixes: ["."], ignoredPrefixes: [] } }) });
  await store.appendEvidence({ childId, kind: "target-binding", schema: 1, creatorPath: rootDir,
    creatorChildId: childId, branch: "main", baseHead: "b".repeat(40), ownerEpoch: 1,
    scopeDigest, baselineArtifact, scopeOperation });
  const base = { childId, kind: "dispatch-operation", schema: 1, parentTaskId: input.parentTaskId, ...scopeOperation };
  await store.appendEvidence({ ...base, promptMessageId: null, state: "preparing", delivery: "not-dispatched" });
  await store.appendEvidence({ ...base, state: "prompt-invoked", delivery: "invoked-unconfirmed" });
  await store.appendEvidence({ ...base, state: "held", delivery: "response-observed" });
  const args = { childId, parentTaskId: input.parentTaskId, scopeOperation, scopeDigest };
  const proof = await store.readHeldIsolatedWorktreeScopeProof(args);
  assert.ok(proof?.heldResponseObserved === true && proof.operation.operationId === scopeOperation.operationId &&
    proof.operation.state === "held" && proof.refusals.length === 0 && proof.head != null);
  assert.equal(await store.readHeldIsolatedWorktreeScopeProof({ ...args, scopeDigest: "e".repeat(64) }), null);
  assert.equal(await store.readHeldIsolatedWorktreeScopeProof({ ...args, parentTaskId: "other-parent" }), null);
  assert.equal(await store.readHeldIsolatedWorktreeScopeProof({ ...args,
    scopeOperation: { ...scopeOperation, promptMessageId: "other-prompt" } }), null);
  // The existing settled/current-branch refusal lookup keeps its semantics.
  assert.equal(await store.readScopeRefusalChain({ childId, allowHeldResponseObserved: true }), null);
  assert.equal(await store.readScopeRefusalChain({ childId, scopeOperation,
    allowHeldResponseObserved: true }), null);
  // An unrelated later operation breaks the sole held chain.
  await store.appendEvidence({ ...base, intentId: "later-held-isolated", operationId: "later-held-operation",
    promptMessageId: "later-held-prompt", requestDigest: "c".repeat(64), state: "preparing",
    delivery: "not-dispatched" });
  assert.equal(await store.readHeldIsolatedWorktreeScopeProof(args), null);
});

test("legacy creation scope proof reaches genesis beyond 128 journal frames", async (t) => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ ...input, targetMode: "isolated-worktree" });
  const baselineArtifact = await store.putArtifact({ childId, content: JSON.stringify({ writeScope: null }) });
  await store.appendEvidence({ childId, kind: "target-binding", schema: 1, creatorPath: rootDir,
    creatorChildId: childId, branch: "legacy-branch", baseHead: "a".repeat(40),
    ownerEpoch: 1, scopeDigest: null, baselineArtifact });
  const journal = createChildJournal({ rootDir, childId });
  await withJournalLock(rootDir, async () => {
    for (let index = 0; index < 128; index++) await journal.append({ kind: "lease-end" });
  });
  const proof = await createChildTaskStore({ rootDir }).readLegacyCreationBinding({ childId });
  assert.ok(proof?.creationBinding?.creatorChildId === childId);
  assert.ok(proof.witness.bindingEvidenceId === proof.creationBinding.evidenceId);
  assert.deepEqual(proof.reconstructed, []);
});

test("a scope proof releases its lease between pages and refuses a moved journal head", async (t) => {
  const rootDir = await fixture(t);
  const writer = createChildTaskStore({ rootDir });
  const { childId } = await writer.create({ ...input, targetMode: "isolated-worktree" });
  const journal = createChildJournal({ rootDir, childId });
  await withJournalLock(rootDir, async () => {
    for (let index = 0; index < 2; index++)
      await journal.append({ kind: "lease-end", padding: "x".repeat(300 * 1024) });
  });
  let pageRead, releasePage;
  const entered = new Promise(resolve => { pageRead = resolve; });
  const gate = new Promise(resolve => { releasePage = resolve; });
  let first = true;
  const reader = createChildTaskStore({ rootDir, async fault(point) {
    if (point === "scope-proof-page-read" && first) {
      first = false;
      pageRead();
      await gate;
    }
  } });
  const pending = reader.readLegacyCreationBinding({ childId });
  const rejected = assert.rejects(pending, { code: "SCOPE_PROOF_CHANGED" });
  try {
    await Promise.race([entered, pending.then(() => assert.fail("Proof settled before reaching the page boundary"))]);
    // This caller has no inherited lock context from the reader.
    await withJournalLock(rootDir, () => journal.append({ kind: "lease-end" }), { waitMs: 1000 });
  } finally {
    releasePage();
  }
  await rejected;
});

test("a second process can start a session despite a stale checkout reservation index", async (t) => {
  const rootDir = await fixture(t);
  const checkout = path.join(rootDir, "checkout");
  await fs.mkdir(checkout);
  const args = { ...input, targetMode: "current-branch", target: checkout };
  const writer = createChildTaskStore({ rootDir });
  const first = await writer.create(args);
  await fs.writeFile(path.join(rootDir, "checkout-reservations.json"), "stale index from an older build");
  const code = `
    import { createChildTaskStore } from ${JSON.stringify(storeModuleURL)};
    const store = createChildTaskStore({ rootDir: process.argv[1] });
    await store.create(JSON.parse(process.argv[2]));
  `;
  const peer = spawn(process.execPath, ["--input-type=module", "-e", code, rootDir,
    JSON.stringify({ ...args, parentTaskId: "other-conversation" })], { stdio: "ignore" });
  const exit = await new Promise((resolve, reject) => {
    peer.once("error", reject);
    peer.once("close", resolve);
  });
  assert.equal(exit, 0);

  await writer.setStatus({ childId: first.childId, status: "cancelled" });
  const next = await createChildTaskStore({ rootDir }).create({ ...args, parentTaskId: "other-conversation" });
  assert.ok(next.childId);
});

test("new sessions can use a replacement folder while prior sessions keep their original identity", async (t) => {
  const rootDir = await fixture(t);
  const folder = path.join(rootDir, "plain-folder");
  const checkout = path.join(rootDir, "unrelated-checkout");
  await fs.mkdir(folder);
  await fs.mkdir(checkout);
  const info = await fs.stat(folder, { bigint: true });
  const original = await legacyStore({ rootDir }).create({ ...input, targetMode: "current-branch",
    target: folder, projectRoot: folder, assignedWorkspace: { schema: "acp-assigned-folder-v1",
      path: folder, access: "read-write", kind: "directory", git: null,
      identity: { dev: String(info.dev), ino: String(info.ino) }, proof: {} } });
  const store = createChildTaskStore({ rootDir });
  const args = { ...input, targetMode: "current-branch", target: checkout, parentTaskId: "other-conversation" };
  assert.ok((await store.create(args)).childId);
  await assert.rejects(fs.lstat(path.join(rootDir, "history", original.childId)), { code: "ENOENT" });

  // A fresh session can target the replacement without acquiring the original session's directory identity.
  await fs.rename(folder, path.join(rootDir, "retained-folder"));
  await fs.mkdir(folder);
  assert.ok((await store.create({ ...args, target: folder })).childId);
  await store.setStatus({ childId: original.childId, status: "cancelled" });
  assert.ok((await store.create({ ...args, target: folder })).childId);
});

test('cold failed child readSnapshot and readMetadata stay on the shared lease and readHistory avoids exclusive lock', async (t) => {
  const rootDir = await fixture(t);
  const writer = createChildTaskStore({ rootDir });
  const { childId } = await writer.create(input);
  const initial = await writer.read({ childId });
  await writer.appendMessage({ childId, messageId: 'reply-1', actor: 'agent', text: 'Done' });
  await writer.setStatus({ childId, status: 'failed' });

  const coldReader = createChildTaskStore({ rootDir });
  await withJournalSharedLock(rootDir, async () => {
    await assert.rejects(withJournalLock(rootDir, async () => {}), { code: 'STORE_BUSY' });
    const meta = await coldReader.readMetadata({ childId });
    assert.equal(meta.child.childId, childId);
    assert.equal(meta.child.status, 'failed');
    assert.equal(meta.child.totalMessages, initial.child.messages.length + 1);
    assert.equal(meta.child.messages, undefined);
    assert.equal(meta.child.activity, undefined);
    assert.equal(meta.messagePositions, undefined);

    const full = await coldReader.readSnapshot({ childId });
    assert.equal(full.child.status, 'failed');
    assert.equal(full.child.messages.length, meta.child.totalMessages);

    const page = await coldReader.readHistory({ childId, limit: 1 });
    assert.equal(page.entries.length, 1);
    assert.equal(page.totalMessages, meta.child.totalMessages);
  });
});

test('overlapping compatible readSnapshot and readMetadata calls coalesce onto one underlying read', async (t) => {
  const rootDir = await fixture(t);
  const writer = createChildTaskStore({ rootDir });
  const { childId } = await writer.create(input);
  await writer.appendMessage({ childId, messageId: 'reply-2', actor: 'agent', text: 'Answer' });

  const reader = createChildTaskStore({ rootDir });
  const countHeadReads = async (fn) => {
    const originalOpen = fs.open;
    let headOpens = 0;
    fs.open = async (file, ...rest) => {
      if (typeof file === 'string' && path.basename(file) === 'head.json') headOpens += 1;
      return originalOpen(file, ...rest);
    };
    try { return { result: await fn(), headOpens }; }
    finally { fs.open = originalOpen; }
  };

  const single = await countHeadReads(() => reader.readSnapshot({ childId }));
  const coldSecond = createChildTaskStore({ rootDir });
  const coalesced = await countHeadReads(() => Promise.all([
    coldSecond.readSnapshot({ childId }),
    coldSecond.readSnapshot({ childId }),
    coldSecond.readMetadata({ childId }),
  ]));
  assert.equal(coalesced.headOpens <= single.headOpens, true,
    `expected coalesced head opens (${coalesced.headOpens}) <= single (${single.headOpens})`);
  const [firstFull, secondFull, meta] = coalesced.result;
  assert.notEqual(firstFull, secondFull);
  assert.notEqual(firstFull.child, secondFull.child);
  assert.equal(firstFull.child.messages.length, secondFull.child.messages.length);
  assert.equal(meta.child.messages, undefined);
  assert.equal(meta.child.totalMessages, firstFull.child.totalMessages);
});

test('warm and coalesced snapshots isolate cached checkpoint and messagePositions across mutations, appends, and replay', async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  await store.appendMessage({ childId, messageId: 'msg-pos-1', actor: 'agent', text: 'Reply 1' });
  const originalCheckpoint = { step: 1, nested: { marker: 'orig-checkpoint' } };
  await store.appendEvidence({ childId, kind: 'checkpoint', checkpoint: originalCheckpoint });

  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const beforeAppendPointer = await fs.readFile(pointer);

  // Populate the projection cache on warmReader via read(), then mutate warm snapshot returns.
  const warmReader = createChildTaskStore({ rootDir });
  const warmup = await warmReader.read({ childId });
  const originalPosition = { ...warmup.messagePositions['msg-pos-1'] };
  assert.deepEqual(warmup.child.recoveryCheckpoint, originalCheckpoint);
  assert.ok(Number.isSafeInteger(originalPosition.seq) && Number.isSafeInteger(originalPosition.index));

  const warmFirst = await warmReader.readSnapshot({ childId });
  warmFirst.child.recoveryCheckpoint.step = 999;
  warmFirst.child.recoveryCheckpoint.nested.marker = 'mutated-warm';
  warmFirst.messagePositions['msg-pos-1'].seq = 999;
  warmFirst.messagePositions['msg-pos-1'].index = 77;
  warmFirst.messagePositions['injected'] = { seq: 1, index: 0 };

  const warmAgain = await warmReader.readSnapshot({ childId });
  assert.deepEqual(warmAgain.child.recoveryCheckpoint, originalCheckpoint);
  assert.deepEqual(warmAgain.messagePositions['msg-pos-1'], originalPosition);
  assert.equal(warmAgain.messagePositions.injected, undefined);

  // Overlapping coalesced readSnapshot + readMetadata calls also detach the first return.
  const coalescedReader = createChildTaskStore({ rootDir });
  const [coalescedFirst, coalescedSecond, coalescedMeta] = await Promise.all([
    coalescedReader.readSnapshot({ childId }),
    coalescedReader.readSnapshot({ childId }),
    coalescedReader.readMetadata({ childId }),
  ]);
  assert.equal(coalescedMeta.messagePositions, undefined);
  coalescedFirst.child.recoveryCheckpoint.step = 888;
  coalescedFirst.child.recoveryCheckpoint.nested.marker = 'mutated-coalesced-first';
  coalescedFirst.messagePositions['msg-pos-1'].seq = 888;
  coalescedFirst.messagePositions['msg-pos-1'].index = 66;

  assert.deepEqual(coalescedSecond.child.recoveryCheckpoint, originalCheckpoint);
  assert.deepEqual(coalescedSecond.messagePositions['msg-pos-1'], originalPosition);
  assert.deepEqual(coalescedMeta.child.recoveryCheckpoint, originalCheckpoint);

  const coalescedLater = await coalescedReader.readSnapshot({ childId });
  assert.deepEqual(coalescedLater.child.recoveryCheckpoint, originalCheckpoint);
  assert.deepEqual(coalescedLater.messagePositions['msg-pos-1'], originalPosition);

  // Append a new record using the warm writer store whose return value was mutated,
  // then verify both a fresh read and forced journal replay recover original evidence.
  warmup.child.recoveryCheckpoint.step = 777;
  warmup.child.recoveryCheckpoint.nested.marker = 'mutated-before-append';
  warmup.messagePositions['msg-pos-1'].seq = 777;
  await warmReader.appendMessage({ childId, messageId: 'msg-pos-2', actor: 'codex', text: 'Followup' });

  const freshRead = await createChildTaskStore({ rootDir }).read({ childId });
  assert.deepEqual(freshRead.child.recoveryCheckpoint, originalCheckpoint);
  assert.deepEqual(freshRead.messagePositions['msg-pos-1'], originalPosition);

  await fs.writeFile(pointer, beforeAppendPointer);
  const replayed = await createChildTaskStore({ rootDir }).readSnapshot({ childId });
  assert.deepEqual(replayed.child.recoveryCheckpoint, originalCheckpoint);
  assert.deepEqual(replayed.messagePositions['msg-pos-1'], originalPosition);
});

test('handoff-attempt evidence carries manual as-is null digest without synthesizing content hash', async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const normalDigest = 'a'.repeat(64);
  await store.appendEvidence({ childId, kind: 'handoff-attempt', schema: 1,
    creatorChildId: childId, sourceChildId: childId, successorChildId: childId,
    ownerEpoch: 1, retainedStateDigest: normalDigest });
  // Manual as-is with no prior digest uses explicit marker and null historical digest.
  const ack = await store.appendEvidence({ childId, kind: 'handoff-attempt', schema: 1,
    creatorChildId: childId, sourceChildId: childId, successorChildId: childId,
    ownerEpoch: 1, retainedStateDigest: null, manualAsIs: true });
  assert.equal(ack.durable, true);
  // Stale non-manual null digest is still rejected.
  await assert.rejects(store.appendEvidence({ childId, kind: 'handoff-attempt', schema: 1,
    creatorChildId: childId, sourceChildId: childId, successorChildId: childId,
    ownerEpoch: 1, retainedStateDigest: null }), /Invalid non-authoritative handoff attempt/);
});

async function mintDrainedTrustedHostProof(t, rootDir, childId, binding) {
  const { createTrustedHostScopeManager } = await import('./host-trusted-host-scopes.mjs');
  const scopes = await createTrustedHostScopeManager({ rootDir });
  if (!scopes) return null;
  const scope = await scopes.prepare(childId);
  await scopes.markSpawnPossible(scope);
  const proc = spawn(scope.run, [...scope.args, process.execPath, '-e', 'setInterval(()=>{},1000)'], {
    env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore',
  });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  await scopes.bind(scope, proc.pid);
  await scopes.attachBinding(childId, binding);
  proc.kill('SIGKILL');
  await new Promise(resolve => proc.once('exit', resolve));
  return await scopes.drain(scope);
}

test('settleTrustedHostScope settles UPDATE_BOUND_EXCEEDED across trailing non-dispatched follow-ups while rejecting invoked trailing prompts', async (t) => {
  for (const variant of ['settle-clean', 'reject-invoked-trailing', 'reject-agent-reply-trailing']) {
    await t.test(variant, async (t) => {
      const rootDir = await fixture(t);
      const store = createChildTaskStore({ rootDir });
      const { childId, messageId: p1 } = await store.create({
        ...trustedRouteInput, agentKind: 'agy', modelId: 'gemini-pro-orchestrator-neon', effortId: 'high',
        catalogRevision: 'a'.repeat(64), runtimeRevision: 'b'.repeat(64),
      });
      const binding = { sessionId: 'sess-bound', connectionId: 'conn-bound', provider: 'agy', model: 'gemini-pro-orchestrator-neon' };
      await store.setBinding({ childId, ...binding });
      await store.setStatus({ childId, status: 'running' });
      await store.recordActivity({ childId, messageId: p1, stage: 'adapter-invoked' });
      await store.recordActivity({ childId, messageId: p1, stage: 'local-write-complete', transportRequestId: 1, transportObservedAt: new Date().toISOString() });
      await store.recordActivity({ childId, messageId: p1, stage: 'response-observed' });
      const text = 'partial output ';
      await store.appendEvidence({ childId, kind: 'chunk', promptMessageId: p1, jobId: 'job-1',
        fragments: [{ ordinal: 0, text, sha256: createHash('sha256').update(text).digest('hex') }] });
      await store.appendEvidence({ childId, kind: 'turn-final', promptMessageId: p1, jobId: 'job-1',
        complete: false, fragments: 1, bytes: Buffer.byteLength(text),
        sha256: createHash('sha256').update(text).digest('hex'), finalMessageId: 'm_partial_final' });
      await store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: p1, jobId: 'job-1',
        diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'UPDATE_BOUND_EXCEEDED',
          sessionClosed: true, cleanupComplete: true, sessionRetained: false, detail: '' } });
      await store.recordActivity({ childId, messageId: p1, stage: 'failed-after-response' });
      await store.fenceInProcessReconciliation({ childId });
      await store.appendMessage({ childId, messageId: 'p2', actor: 'codex', text: 'follow-up 2' });
      if (variant === 'reject-invoked-trailing') {
        await store.recordActivity({ childId, messageId: 'p2', stage: 'adapter-invoked' });
      }
      await store.recordActivity({ childId, messageId: 'p2', stage: 'failed-unconfirmed' });
      if (variant === 'reject-agent-reply-trailing') {
        await store.appendMessage({ childId, messageId: 'reply-p2', actor: 'agent', text: 'unexpected reply' });
      }
      await store.appendMessage({ childId, messageId: 'p3', actor: 'codex', text: 'follow-up 3' });
      await store.recordActivity({ childId, messageId: 'p3', stage: 'failed-unconfirmed', prelaunchInterrupted: true });

      const proof = await mintDrainedTrustedHostProof(t, rootDir, childId, binding);
      if (!proof) { t.skip('a systemd user manager is unavailable'); return; }
      const head = (await store.read({ childId })).child.historyHead;

      // Without p2 in provenNotDispatchedPromptIds, settleTrustedHostScope must fail closed.
      await assert.rejects(store.settleTrustedHostScope({
        childId, parentTaskId: 'parent', expectedHistoryHead: head, proof, manualRecoveryPromptId: p1,
      }), { code: 'RESUME_RECONCILIATION_REQUIRED' });

      if (variant !== 'settle-clean') {
        await assert.rejects(store.settleTrustedHostScope({
          childId, parentTaskId: 'parent', expectedHistoryHead: head, proof,
          manualRecoveryPromptId: p1, provenNotDispatchedPromptIds: ['p2'],
        }), { code: 'RESUME_RECONCILIATION_REQUIRED' });
        return;
      }

      await store.settleTrustedHostScope({
        childId, parentTaskId: 'parent', expectedHistoryHead: head, proof,
        manualRecoveryPromptId: p1, provenNotDispatchedPromptIds: ['p2'],
      });
      const settled = (await store.read({ childId })).child;
      assert.equal(settled.status, 'failed');
      assert.equal(settled.recoveryFence, undefined);
      assert.equal(settled.progress.title, 'Session stopped after update bound; partial output preserved; prompt will not be replayed');
      assert.equal(settled.durableOutput?.partial, true);
    });
  }
});

test('settleTrustedHostScope requires retainedSameScopeVerified for a sessionRetained IN_PROCESS_RECONCILIATION fence', async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId, messageId: p1 } = await store.create({
    ...trustedRouteInput, agentKind: 'claude-code', modelId: 'opus', effortId: 'high',
    catalogRevision: 'a'.repeat(64), runtimeRevision: 'b'.repeat(64),
  });
  const binding = { sessionId: 'sess-retained', connectionId: 'conn-retained', provider: 'claude-code', model: 'opus' };
  await store.setBinding({ childId, ...binding });
  await store.setStatus({ childId, status: 'running' });
  await store.recordActivity({ childId, messageId: p1, stage: 'adapter-invoked' });
  await store.recordActivity({ childId, messageId: p1, stage: 'response-observed' });
  await store.appendEvidence({ childId, kind: 'turn-failure', promptMessageId: p1, jobId: 'job-2',
    diagnostic: { outcome: 'FAILED', completeness: 'INCOMPLETE', reason: 'REMOTE_ERROR',
      sessionClosed: false, cleanupComplete: false, sessionRetained: true, detail: '; refusal=claude-usage-limit' } });
  await store.recordActivity({ childId, messageId: p1, stage: 'failed-after-response' });
  await store.fenceInProcessReconciliation({ childId });
  await store.appendMessage({ childId, messageId: 'p2', actor: 'codex', text: 'queued follow-up' });
  await store.recordActivity({ childId, messageId: 'p2', stage: 'failed-unconfirmed', prelaunchInterrupted: true });

  const proof = await mintDrainedTrustedHostProof(t, rootDir, childId, binding);
  if (!proof) { t.skip('a systemd user manager is unavailable'); return; }
  const head = (await store.read({ childId })).child.historyHead;

  await assert.rejects(store.settleTrustedHostScope({
    childId, parentTaskId: 'parent', expectedHistoryHead: head, proof, manualRecoveryPromptId: p1,
  }), { code: 'RESUME_RECONCILIATION_REQUIRED' });

  await store.settleTrustedHostScope({
    childId, parentTaskId: 'parent', expectedHistoryHead: head, proof,
    manualRecoveryPromptId: p1, retainedSameScopeVerified: true,
  });
  const settled = (await store.read({ childId })).child;
  assert.equal(settled.status, 'failed');
  assert.equal(settled.recoveryFence, undefined);
});

test('restart reconciliation requires exact resume drainage even when historical cleanup was sufficient before restart', async (t) => {
  const { rootDir, store, childId } = await routeFixture(t);
  const claim = await store.claimResume({
    childId, parentTaskId: input.parentTaskId,
    expectedBinding: trustedRouteBinding, sessionHomeChildId: childId,
    actor: 'codex', text: '', trustedHostRouteId: 'route-a',
  });
  await store.fenceInProcessReconciliation({ childId });
  await store.setStatus({
    childId, status: 'reconciliation-required',
    progress: {
      kind: 'status', title: RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED,
      status: 'failed', observedAt: new Date().toISOString(),
    },
  });

  const reloaded = createChildTaskStore({ rootDir });
  const held = (await reloaded.read({ childId })).child;
  const check = await reloaded.verifyResumeAttemptFence({
    childId, attemptId: claim.attemptId, expectedHistoryHead: held.historyHead,
  });
  assert.equal(check.ok, true);
  assert.equal(check.hasFence, true);
  assert.equal(check.promptFree, true);

  const wrongAttempt = await reloaded.verifyResumeAttemptFence({
    childId, attemptId: 'wrong_attempt_id', expectedHistoryHead: held.historyHead,
  });
  assert.equal(wrongAttempt.ok, false);

  const { createTrustedHostScopeManager } = await import('./host-trusted-host-scopes.mjs');
  const scopes = await createTrustedHostScopeManager({ rootDir });
  assert.ok(scopes);
  const scope = await scopes.prepare(childId);
  await scopes.markSpawnPossible(scope);
  const proc = spawn(scope.run, [...scope.args, process.execPath, '-e', 'setInterval(()=>{},1000)'], {
    env: { ...process.env, ...scope.env }, detached: true, stdio: 'ignore',
  });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });
  await scopes.bind(scope, proc.pid);
  proc.kill('SIGKILL');
  await new Promise(resolve => proc.once('exit', resolve));
  const historicalProof = await scopes.drain(scope);

  await reloaded.restorePrelaunchResume({
    childId, attemptId: claim.attemptId, expectedBinding: trustedRouteBinding,
    expectedHistoryHead: held.historyHead,
    resumeDrainProof: historicalProof, allowHistoricalScopeDrain: true, sameBoot: false,
    verifyQuiescentResume: () => true,
  });
  const afterRetire = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.equal(afterRetire.status, 'failed');
  assert.equal(afterRetire.recoveryFence, undefined);
  assert.equal(afterRetire.resumeState, undefined);
  assert.equal(afterRetire.trustedHostRouteId, undefined);

  const restartStore = createChildTaskStore({ rootDir });
  const restartClaim = await restartStore.claimResume({
    childId, parentTaskId: input.parentTaskId,
    expectedBinding: trustedRouteBinding, sessionHomeChildId: childId,
    actor: 'codex', text: '', explicitPromptFreeRetry: true,
  });
  await restartStore.fenceInProcessReconciliation({ childId });
  await restartStore.setStatus({
    childId, status: 'reconciliation-required',
    progress: {
      kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
      status: 'failed', observedAt: new Date().toISOString(),
    },
  });
  const restartHeld = (await restartStore.read({ childId })).child;
  const restartCheck = await restartStore.verifyResumeAttemptFence({
    childId, attemptId: restartClaim.attemptId, expectedHistoryHead: restartHeld.historyHead,
  });
  assert.equal(restartCheck.ok, true);
  assert.equal(restartCheck.requiresExactResumeDrain, true);
  await assert.rejects(restartStore.restorePrelaunchResume({
    childId, attemptId: restartClaim.attemptId, expectedBinding: trustedRouteBinding,
    expectedHistoryHead: restartHeld.historyHead,
    resumeDrainProof: historicalProof, allowHistoricalScopeDrain: true, sameBoot: false,
    verifyQuiescentResume: () => true,
  }), { code: 'RESUME_RECONCILIATION_REQUIRED' });

  // Publish a drained predecessor for the original binding, then retire a
  // transport allocated for this exact attempt before it can spawn.
  const predecessor = await scopes.prepare(childId);
  await scopes.markSpawnPossible(predecessor);
  const priorProcess = spawn(predecessor.run,
    [...predecessor.args, process.execPath, '-e', 'setInterval(()=>{},1000)'],
    { env: { ...process.env, ...predecessor.env }, detached: true, stdio: 'ignore' });
  t.after(() => { try { priorProcess.kill('SIGKILL'); } catch {} });
  await scopes.bind(predecessor, priorProcess.pid);
  await scopes.attachBinding(childId, trustedRouteBinding);
  priorProcess.kill('SIGKILL');
  await new Promise(resolve => priorProcess.once('exit', resolve));
  await scopes.drain(predecessor);
  const attempt = await scopes.prepare(childId, { resumeAttemptId: restartClaim.attemptId });
  assert.equal(await scopes.abandonUnstarted(attempt), true);
  await scopes.withAlreadyDrainedProof(childId, resumeDrainProof =>
    restartStore.restorePrelaunchResume({
      childId, attemptId: restartClaim.attemptId, expectedBinding: trustedRouteBinding,
      expectedHistoryHead: restartHeld.historyHead, resumeDrainProof,
      verifyQuiescentResume: () => true,
    }));
  const reopened = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.equal(reopened.status, 'failed');
  assert.equal(reopened.resumeState, undefined);
  assert.equal(reopened.recoveryFence, undefined);
  assert.deepEqual(reopened.binding, restartHeld.binding);
});

test('settleInterruptedResumeForReplacement settles contacted prompt-carrying resume holds with positive cleanup proof and blocks replay', async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId, messageId: p1 } = await store.create(input);
  const binding = { sessionId: 'session-confined-1', connectionId: 'conn-1', provider: 'test', model: 'm1' };
  await store.setBinding({ childId, ...binding });
  await store.appendEvidence({
    childId,
    kind: 'turn-failure',
    promptMessageId: p1,
    jobId: 'job-1',
    diagnostic: {
      outcome: 'FAILED',
      completeness: 'INCOMPLETE',
      reason: 'REMOTE_ERROR',
      detail: '',
      sessionClosed: true,
      cleanupComplete: true,
    },
  });
  await store.setProgress({
    childId,
    progress: { kind: 'status', title: 'Updating progress before failed status', status: 'idle', observedAt: new Date().toISOString() },
  });
  await store.setStatus({ childId, status: 'failed' });

  const claim = await store.claimResume({
    childId, parentTaskId: input.parentTaskId,
    expectedBinding: binding, sessionHomeChildId: childId,
    actor: 'codex', text: 'Follow up prompt',
  });
  await store.markResumeContact({ childId, attemptId: claim.attemptId });
  await store.fenceInProcessReconciliation({ childId });
  await store.setStatus({
    childId, status: 'reconciliation-required',
    progress: {
      kind: 'status', title: RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED,
      status: 'failed', observedAt: new Date().toISOString(),
    },
  });

  const reloaded = createChildTaskStore({ rootDir });
  const held = (await reloaded.read({ childId })).child;
  const promptFreeCheck = await reloaded.verifyResumeAttemptFence({
    childId, attemptId: claim.attemptId, expectedHistoryHead: held.historyHead,
  });
  assert.equal(promptFreeCheck.ok, false);

  const replacementCheck = await reloaded.verifyResumeAttemptFence({
    childId, attemptId: claim.attemptId, expectedHistoryHead: held.historyHead,
    allowPromptFailureEvidence: true,
  });
  assert.equal(replacementCheck.ok, true);
  assert.equal(replacementCheck.promptFree, false);
  assert.equal(replacementCheck.priorBindingClosedBeforeClaim, true);
  assert.equal(replacementCheck.postClaimTransportEmpty, false);

  await assert.rejects(reloaded.settleInterruptedResumeForReplacement({
    childId, parentTaskId: input.parentTaskId, attemptId: claim.attemptId,
    expectedBinding: binding, expectedHistoryHead: held.historyHead,
    confinedDrainVerified: false,
    verifyQuiescent: () => true,
  }), { code: 'RESUME_RECONCILIATION_REQUIRED' });

  // Without a post-claim cleanup-proof, even confinedDrainVerified=true rejects on contacted attempts.
  await assert.rejects(reloaded.settleInterruptedResumeForReplacement({
    childId, parentTaskId: input.parentTaskId, attemptId: claim.attemptId,
    expectedBinding: binding, expectedHistoryHead: held.historyHead,
    confinedDrainVerified: true,
    verifyQuiescent: () => true,
  }), { code: 'RESUME_RECONCILIATION_REQUIRED' });

  await reloaded.appendEvidence({
    childId,
    kind: 'cleanup-proof',
    reason: 'resume-attempt-cleanup',
    attemptId: claim.attemptId,
    binding,
    transportEmpty: true,
    observedAt: new Date().toISOString(),
  });
  const heldAfterProof = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  const afterProofCheck = await reloaded.verifyResumeAttemptFence({
    childId, attemptId: claim.attemptId, expectedHistoryHead: heldAfterProof.historyHead,
    allowPromptFailureEvidence: true,
  });
  assert.equal(afterProofCheck.ok, true);
  assert.equal(afterProofCheck.postClaimTransportEmpty, true);

  await reloaded.settleInterruptedResumeForReplacement({
    childId, parentTaskId: input.parentTaskId, attemptId: claim.attemptId,
    expectedBinding: binding, expectedHistoryHead: heldAfterProof.historyHead,
    confinedDrainVerified: true,
    verifyQuiescent: () => true,
  });
  const settled = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  assert.equal(settled.status, 'failed');
  assert.equal(settled.recoveryFence, undefined);
  assert.equal(settled.resumeState, undefined);
  const failedAct = settled.activity.filter(entry => entry.messageId === claim.messageId && entry.stage === 'failed-unconfirmed');
  assert.equal(failedAct.length > 0, true);
  assert.equal(failedAct.some(entry => entry.prelaunchInterrupted === true), false);
});

test('verifyResumeAttemptFence lookback skips setProgress after turn-failure and blocks unclosed adapter-invoked turns', async (t) => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId, messageId: p1 } = await store.create(input);
  const binding = { sessionId: 'session-lookback-1', connectionId: 'conn-1', provider: 'test', model: 'm1' };
  await store.setBinding({ childId, ...binding });
  await store.appendEvidence({
    childId,
    kind: 'turn-failure',
    promptMessageId: p1,
    jobId: 'job-1',
    diagnostic: {
      outcome: 'FAILED',
      completeness: 'INCOMPLETE',
      reason: 'REMOTE_ERROR',
      detail: '',
      sessionClosed: true,
      cleanupComplete: true,
    },
  });
  await store.setProgress({
    childId,
    progress: { kind: 'status', title: 'Agent turn failed: REMOTE_ERROR', status: 'failed', observedAt: new Date().toISOString() },
  });
  await store.setStatus({ childId, status: 'failed' });

  const claim1 = await store.claimResume({
    childId, parentTaskId: input.parentTaskId,
    expectedBinding: binding, sessionHomeChildId: childId,
    actor: 'codex', text: '',
  });
  await store.markResumeContact({ childId, attemptId: claim1.attemptId });
  await store.fenceInProcessReconciliation({ childId });
  await store.setStatus({
    childId, status: 'reconciliation-required',
    progress: { kind: 'status', title: RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED, status: 'failed', observedAt: new Date().toISOString() },
  });

  const held1 = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  const check1 = await store.verifyResumeAttemptFence({
    childId, attemptId: claim1.attemptId, expectedHistoryHead: held1.historyHead,
  });
  assert.equal(check1.ok, true);
  assert.equal(check1.priorBindingClosedBeforeClaim, true);
  assert.equal(check1.postClaimTransportEmpty, false);

  await assert.rejects(store.restorePrelaunchResume({
    childId, attemptId: claim1.attemptId, expectedBinding: binding,
    expectedHistoryHead: held1.historyHead, confinedResumeDrainVerified: true,
    verifyQuiescentResume: () => true,
  }), { code: 'RESUME_RECONCILIATION_REQUIRED' });

  await store.appendEvidence({
    childId, kind: 'cleanup-proof', reason: 'resume-attempt-cleanup',
    attemptId: claim1.attemptId, binding, transportEmpty: true, observedAt: new Date().toISOString(),
  });
  const held1WithProof = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  await store.restorePrelaunchResume({
    childId, attemptId: claim1.attemptId, expectedBinding: binding,
    expectedHistoryHead: held1WithProof.historyHead, confinedResumeDrainVerified: true,
    verifyQuiescentResume: () => true,
  });

  // Negative: subsequent prompt that reached adapter-invoked without a closing turn-failure clears priorBindingClosedBeforeClaim.
  await store.appendMessage({ childId, messageId: 'p2', actor: 'codex', text: 'Next turn' });
  await store.recordActivity({ childId, messageId: 'p2', stage: 'adapter-invoked' });
  await store.setStatus({ childId, status: 'failed' });
  const claim2 = await store.claimResume({
    childId, parentTaskId: input.parentTaskId,
    expectedBinding: binding, sessionHomeChildId: childId,
    actor: 'codex', text: '', explicitPromptFreeRetry: true,
  });
  await store.fenceInProcessReconciliation({ childId });
  await store.setStatus({
    childId, status: 'reconciliation-required',
    progress: { kind: 'status', title: RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED, status: 'failed', observedAt: new Date().toISOString() },
  });
  const held2 = (await createChildTaskStore({ rootDir }).read({ childId })).child;
  const check2 = await store.verifyResumeAttemptFence({
    childId, attemptId: claim2.attemptId, expectedHistoryHead: held2.historyHead,
  });
  assert.equal(check2.ok, true);
  assert.equal(check2.priorBindingClosedBeforeClaim, false);
});
test('an app-restart cleanup proof is durable and binding-matched in the v2 journal', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const binding = { sessionId: 'session-restart-1', connectionId: 'conn-restart-1', provider: 'test', model: 'm1' };
  await store.setBinding({ childId, ...binding });
  await store.setStatus({ childId, status: 'reconciliation-required',
    progress: { kind: 'status', title: RECONCILIATION_PROGRESS.APP_RESTARTED,
      status: 'failed', observedAt: new Date().toISOString() } });
  await store.appendEvidence({ childId, kind: 'cleanup-proof', reason: 'app-restart-cleanup',
    binding, transportEmpty: true, observedAt: new Date().toISOString() });
  const reopened = createChildTaskStore({ rootDir });
  const history = await reopened.readHistory({ childId, limit: 128 });
  const proof = history.entries.map(frame => frame.body)
    .find(body => body.kind === 'cleanup-proof' && body.reason === 'app-restart-cleanup');
  assert.ok(proof, 'a fresh store instance reads the durable restart cleanup proof');
  assert.deepEqual(proof.binding, binding);
  assert.equal(proof.transportEmpty, true);
  const child = (await reopened.read({ childId })).child;
  assert.equal(child.status, 'reconciliation-required',
    'the proof frame alone does not settle or reopen the saved session');
});
test('carried cleanup receipt survives cold scope-gate replay with strict evidence', async t => {
  const rootDir = await fixture(t);
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  await store.setStatus({ childId, status: 'reconciliation-required' });
  const { child } = await store.read({ childId });
  const receipt = { transport: 'unconfirmed', disposition: 'abandoned' };
  await store.recordSessionCleanup({ childId, parentTaskId: input.parentTaskId,
    expectedHistoryHead: child.historyHead, receipt, isIdle: () => true });

  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const beforeGate = await fs.readFile(pointer);
  const gate = { childId, kind: 'scope-gate', schema: 1, gateId: 'fixture-gate',
    grantGenerationId: 'fixture-grant', scopeDigest: 'a'.repeat(64) };
  await store.appendEvidence({ ...gate, stage: 'prepared' });
  await store.appendEvidence({ ...gate, stage: 'execution-possible' });
  // Simulate a crash after the journal append and before publishing the projection.
  await fs.writeFile(pointer, beforeGate);
  const cold = createChildTaskStore({ rootDir });
  const replayed = await cold.readScopeGate({ childId, gateId: gate.gateId });
  assert.equal(replayed.intentRecorded, true);
  assert.equal(replayed.scopeDigest === gate.scopeDigest, true);
  assert.deepEqual((await cold.read({ childId })).child.cleanupReconciliation, receipt);
  await assert.rejects(cold.appendEvidence({ ...gate, stage: 'retired', unexpected: true }), { code: 'INVALID_INPUT' });
  await assert.rejects(cold.appendEvidence({ ...gate, stage: 'retired', retainedSessionCleanup: receipt }), { code: 'INVALID_INPUT' });
  await assert.rejects(cold.appendEvidence({ childId, kind: 'checkpoint', checkpoint: { step: 1 },
    retainedSessionCleanup: receipt }), { code: 'INVALID_INPUT' });
  await cold.appendEvidence({ ...gate, stage: 'retired' });
  assert.equal((await cold.readScopeGate({ childId, gateId: gate.gateId })).retired, true);
});

async function cancelledResumeClaim(t, factory, { text = "", contacted = true } = {}) {
  const fx = await trustedRouteClaimFixture(t, factory);
  const claim = await fx.store.claimResume({ childId: fx.childId, parentTaskId: "parent",
    expectedBinding: fx.expectedBinding, sessionHomeChildId: fx.childId, actor: "user", text,
    trustedHostRouteId: "route-a" });
  if (contacted) await fx.store.markResumeContact({ childId: fx.childId, attemptId: claim.attemptId });
  await fx.store.setStatus({ childId: fx.childId, status: "cancelling" });
  const read = async () => (await factory({ rootDir: fx.rootDir }).read({ childId: fx.childId })).child;
  const request = async (patch = {}) => ({ childId: fx.childId, attemptId: claim.attemptId,
    expectedBinding: fx.expectedBinding, expectedHistoryHead: (await read()).historyHead,
    verifyAdapterNeverInvoked: () => true, ...patch });
  const reclaim = () => fx.store.claimResume({ childId: fx.childId, parentTaskId: "parent",
    expectedBinding: fx.expectedBinding, sessionHomeChildId: fx.childId, actor: "user", text: "",
    trustedHostRouteId: "route-a" });
  return { ...fx, claim, read, request, reclaim };
}

test("a never-invoked cancelled resume stays cancelled and can be claimed again", async t => {
  for (const [name, factory] of [["v1", legacyStore], ["v2", createChildTaskStore]]) {
    for (const contacted of [true, false]) {
      await t.test(`${name} ${contacted ? "after" : "before"} the contact marker`, async t => {
        const fx = await cancelledResumeClaim(t, factory, { contacted });
        assert.deepEqual(await fx.store.cancelUninvokedResume(await fx.request()),
          { childId: fx.childId, status: "cancelled" });
        const saved = await fx.read();
        assert.equal(saved.status, "cancelled");
        assert.equal(saved.resumeState, undefined);
        assert.equal(saved.trustedHostRouteId, undefined, "the route bound by the claim is undone");
        assert.deepEqual(saved.binding, fx.expectedBinding);
        assert.equal((await fx.reclaim()).child.status, "starting");
      });
    }
  }
});

test("a cancelled resume claim stays held without proof that the adapter was never invoked", async t => {
  for (const [name, factory] of [["v1", legacyStore], ["v2", createChildTaskStore]]) {
    await t.test(name, async t => {
      const fx = await cancelledResumeClaim(t, factory);
      for (const verifyAdapterNeverInvoked of [undefined, () => false])
        await assert.rejects(fx.store.cancelUninvokedResume(await fx.request({ verifyAdapterNeverInvoked })),
          { code: "CONFLICT" });
      await assert.rejects(fx.store.cancelUninvokedResume(await fx.request({ attemptId: "resume-other" })));
      await assert.rejects(fx.store.restorePrelaunchResume(await fx.request()));
      await fx.store.setStatus({ childId: fx.childId, status: "cancelled" });
      // A settled cancellation is not reopened by a later claim of no invocation.
      await assert.rejects(fx.store.cancelUninvokedResume(await fx.request()), { code: "CONFLICT" });
      assert.equal((await fx.read()).resumeState.attemptId, fx.claim.attemptId);
      await assert.rejects(fx.reclaim(), { code: "RESUME_PRIOR_CHANGED" });
    });
  }
});

test("a prompted resume is never retired as uninvoked", async t => {
  for (const [name, factory] of [["v1", legacyStore], ["v2", createChildTaskStore]]) {
    await t.test(name, async t => {
      const fx = await cancelledResumeClaim(t, factory, { text: "continue" });
      await assert.rejects(fx.store.cancelUninvokedResume(await fx.request()));
      assert.equal((await fx.read()).resumeState.attemptId, fx.claim.attemptId);
    });
  }
});

test("journal evidence overrides a claim that the adapter was never invoked", async t => {
  await t.test("stale history head", async t => {
    const fx = await cancelledResumeClaim(t, createChildTaskStore);
    const request = await fx.request();
    await fx.store.setStatus({ childId: fx.childId, status: "cancelling" });
    await fx.store.appendMessage({ childId: fx.childId, messageId: "late-reply", actor: "agent", text: "late reply" });
    await assert.rejects(fx.store.cancelUninvokedResume(request), { code: "CONFLICT" });
  });
  await t.test("output after the claim", async t => {
    const fx = await cancelledResumeClaim(t, createChildTaskStore);
    await fx.store.appendMessage({ childId: fx.childId, messageId: "late-reply", actor: "agent", text: "late reply" });
    await assert.rejects(fx.store.cancelUninvokedResume(await fx.request()),
      { code: "RESUME_RECONCILIATION_REQUIRED" });
  });
  await t.test("recovery fence", async t => {
    const fx = await cancelledResumeClaim(t, createChildTaskStore);
    await fx.store.fenceInProcessReconciliation({ childId: fx.childId });
    await assert.rejects(fx.store.cancelUninvokedResume(await fx.request()),
      { code: "RESUME_RECONCILIATION_REQUIRED" });
    assert.equal((await fx.read()).status, "reconciliation-required");
  });
});

async function custodyHoldFixture(t, { status = "running" } = {}) {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId } = await store.create({ ...input, targetMode: "isolated-worktree", target: rootDir });
  await store.setBinding({ childId, sessionId: "session", connectionId: "connection", provider: "provider", model: "model" });
  const scopeDigest = "d".repeat(64);
  const scopeOperation = { intentId: "rebind-intent", operationId: "rebind-operation",
    promptMessageId: "rebind-prompt", requestDigest: "a".repeat(64) };
  const base = { childId, kind: "dispatch-operation", schema: 1, parentTaskId: input.parentTaskId, ...scopeOperation };
  await store.appendEvidence({ ...base, promptMessageId: null, state: "preparing", delivery: "not-dispatched" });
  await store.appendEvidence({ ...base, state: "prompt-invoked", delivery: "invoked-unconfirmed" });
  await store.appendEvidence({ ...base, state: "settled", delivery: "response-observed" });
  const baselineArtifact = await store.putArtifact({ childId, content: "{}" });
  await store.appendEvidence({ childId, kind: "target-binding", schema: 1, creatorPath: rootDir,
    creatorChildId: childId, branch: "main", baseHead: "b".repeat(40), ownerEpoch: 1,
    scopeDigest, baselineArtifact, scopeOperation });
  await store.setStatus({ childId, status });
  const args = { childId, parentTaskId: input.parentTaskId, scopeOperation, scopeDigest, delivery: "response-observed" };
  const reopen = () => createChildTaskStore({ rootDir });
  const read = async () => (await reopen().read({ childId })).child;
  const fence = () => store.fenceInProcessReconciliation({ childId, scopeOperation,
    custodyRebind: { ownerEpoch: 1, scopeDigest } });
  const release = async (patch = {}) => reopen().releaseScopeCustodyRebindHold({ childId,
    parentTaskId: input.parentTaskId, expectedHistoryHead: (await read()).historyHead, scopeOperation,
    ownerEpoch: 1, scopeDigest, verifyCustodyRebound: () => true, ...patch });
  return { rootDir, store, childId, scopeOperation, scopeDigest, args, read, reopen, fence, release };
}

test("a custody rebind hold stays a hold until the exact writer epoch and operation release it", async t => {
  for (const status of ["running", "succeeded"]) {
    await t.test(status, async t => {
      const fx = await custodyHoldFixture(t, { status });
      await fx.fence();
      assert.deepEqual(await fx.store.readScopePublicationEvidence(fx.args), { held: true });
      const proof = await fx.store.readScopePublicationEvidence({ ...fx.args, allowCustodyHold: true });
      assert.deepEqual(proof.custodyHold, { ownerEpoch: 1, scopeDigest: fx.scopeDigest });
      assert.equal((await fx.read()).status, "reconciliation-required");
      for (const patch of [{ verifyCustodyRebound: () => false }, { verifyCustodyRebound: undefined },
        { ownerEpoch: 2 }, { scopeDigest: "e".repeat(64) }, { parentTaskId: "other-parent" },
        { scopeOperation: { ...fx.scopeOperation, promptMessageId: "other-prompt" } }])
        await assert.rejects(fx.release(patch));
      assert.equal((await fx.read()).status, "reconciliation-required");
      assert.deepEqual(await fx.release(), { childId: fx.childId, status });
      const restored = await fx.read();
      assert.equal(restored.status, status);
      assert.equal(restored.recoveryFence, undefined);
      const released = await fx.reopen().readScopePublicationEvidence(fx.args);
      assert.ok(released?.operationEvidence && released.custodyHold === undefined);
      await assert.rejects(fx.release());
    });
  }
});

test("a custody rebind release never lifts another hold", async t => {
  await t.test("earlier broad hold", async t => {
    const fx = await custodyHoldFixture(t);
    await fx.store.fenceInProcessReconciliation({ childId: fx.childId });
    await fx.fence();
    assert.deepEqual(await fx.store.readScopePublicationEvidence({ ...fx.args, allowCustodyHold: true }), { held: true });
    await assert.rejects(fx.release(), { code: "RESUME_RECONCILIATION_REQUIRED" });
  });
  await t.test("later broad hold", async t => {
    const fx = await custodyHoldFixture(t);
    await fx.fence();
    await fx.store.fenceInProcessReconciliation({ childId: fx.childId });
    assert.deepEqual(await fx.store.readScopePublicationEvidence({ ...fx.args, allowCustodyHold: true }), { held: true });
    await assert.rejects(fx.release(), { code: "RESUME_RECONCILIATION_REQUIRED" });
  });
  await t.test("plain hold naming the operation", async t => {
    const fx = await custodyHoldFixture(t);
    await fx.store.fenceInProcessReconciliation({ childId: fx.childId, scopeOperation: fx.scopeOperation });
    assert.deepEqual(await fx.store.readScopePublicationEvidence({ ...fx.args, allowCustodyHold: true }), { held: true });
    await assert.rejects(fx.release(), { code: "RESUME_RECONCILIATION_REQUIRED" });
  });
});

test('streamed chunks share checkpoints without losing output to a cold or concurrent store', async t => {
  const rootDir = await fixture(t), store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create(input);
  const jobId = 'core:job-1', digestOf = text => createHash('sha256').update(text).digest('hex');
  const pointer = path.join(rootDir, 'children', `${childId}.json`);
  const append = (writer, ordinal) => writer.appendEvidence({ childId, kind: 'chunk', promptMessageId: messageId, jobId,
    fragments: [{ ordinal, text: `part ${ordinal};`, sha256: digestOf(`part ${ordinal};`) }] });
  const expected = count => Array.from({ length: count }, (_, ordinal) => `part ${ordinal};`).join('');
  let checkpoints = 0, previous = await fs.readFile(pointer, 'utf8');
  for (let ordinal = 0; ordinal < 40; ordinal += 1) {
    await append(store, ordinal);
    const current = await fs.readFile(pointer, 'utf8');
    if (current !== previous) checkpoints += 1;
    previous = current;
  }
  assert.ok(checkpoints >= 2 && checkpoints <= 4, 'every chunk rewrote the checkpoint, or none did');
  // A crash here leaves the checkpoint behind the journal. A cold store must
  // still see every acknowledged chunk.
  const cold = createChildTaskStore({ rootDir });
  const head = (await store.read({ childId })).child.historyHead;
  assert.deepEqual((await cold.read({ childId })).child.historyHead, head);
  assert.equal((await cold.list({ parentTaskId: input.parentTaskId })).children[0].childId, childId);
  // Another process continues the same output, and the first one follows it.
  await append(cold, 40);
  await append(store, 41);
  const text = expected(42);
  await cold.appendEvidence({ childId, kind: 'turn-final', promptMessageId: messageId, jobId, complete: true,
    fragments: 42, bytes: Buffer.byteLength(text), sha256: digestOf(text), finalMessageId: 'reply' });
  for (const reader of [store, cold, createChildTaskStore({ rootDir })]) {
    const { child } = await reader.read({ childId });
    assert.equal(child.durableOutput.partial, false);
    assert.equal(child.durableOutput.bytes, Buffer.byteLength(text));
    const stored = (await reader.readHistory({ childId, limit: 100 })).entries
      .flatMap(entry => entry.body.kind === 'chunk' ? entry.body.fragments : []).map(fragment => fragment.text).join('');
    assert.equal(stored, text);
  }
});

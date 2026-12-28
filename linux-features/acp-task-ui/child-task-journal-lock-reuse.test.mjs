import test from 'node:test';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { promises as fs, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { journalQueueDepth, withJournalLock } from './child-task-journal.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'journal-lock-reuse-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let launches = 0;
  const counter = createHook({ init(_, type) { if (type === 'PROCESSWRAP') launches += 1; } });
  counter.enable();
  t.after(() => counter.disable());
  return { root, launches: () => launches };
}

function competingWriter(root) {
  return spawnSync('/usr/bin/flock', ['--nonblock', '--conflict-exit-code', '75',
    path.join(root, 'writer.lock'), '/bin/true'], { timeout: 2000 }).status;
}

test('queued journal operations use fewer lock helper launches and preserve FIFO', async t => {
  const { root, launches } = await fixture(t);
  const entered = [];
  const operationCount = 20;
  const operations = Array.from({ length: operationCount }, (_, index) => withJournalLock(root, () => {
    entered.push(index);
  }));
  await Promise.all(operations);
  t.diagnostic(`${operationCount} queued operations, ${launches()} lock helper launches`);
  assert.deepEqual(entered, Array.from({ length: operationCount }, (_, index) => index));
  assert.ok(launches() >= 5 && launches() < operationCount);
  assert.equal(journalQueueDepth(root), 0);
});

test('a reused journal lease excludes other processes and releases before the next idle request', async t => {
  const { root, launches } = await fixture(t);
  await Promise.all([
    withJournalLock(root, () => {}),
    withJournalLock(root, () => assert.equal(competingWriter(root), 75)),
  ]);
  assert.equal(launches(), 1);
  assert.equal(competingWriter(root), 0);
  await withJournalLock(root, () => {});
  assert.equal(launches(), 2);
});

test('a queued operation past the reuse deadline takes a fresh lock in FIFO order', async t => {
  const { root, launches } = await fixture(t);
  const entered = [];
  // Both are queued before the first acquires, so the operation cap alone
  // would let them share one lock. Only the 50 ms deadline separates them.
  await Promise.all([
    withJournalLock(root, async () => {
      entered.push('held');
      await new Promise(resolve => setTimeout(resolve, 80));
    }),
    withJournalLock(root, () => {
      entered.push('next');
      assert.equal(competingWriter(root), 75);
    }),
  ]);
  assert.deepEqual(entered, ['held', 'next']);
  assert.equal(launches(), 2);
  assert.equal(competingWriter(root), 0);
});

test('expired journal waiters never enter and arrivals after acquisition use a fresh lease', async t => {
  const { root, launches } = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = withJournalLock(root, () => {
    entered.resolve();
    return release.promise;
  });
  await Promise.race([first, entered.promise]);
  let expiredEntered = false;
  let last;
  try {
    last = withJournalLock(root, () => assert.equal(competingWriter(root), 75));
    const expired = withJournalLock(root, () => { expiredEntered = true; }, { waitMs: 1 });
    await assert.rejects(expired, { code: 'STORE_BUSY' });
  } finally {
    release.resolve();
    await Promise.all([first, last]);
  }
  assert.equal(expiredEntered, false);
  assert.equal(launches(), 2);
});

test('a failed journal operation releases the lease before queued work continues', async t => {
  const { root, launches } = await fixture(t);
  const first = withJournalLock(root, () => { throw new Error('fixture failure'); });
  const next = withJournalLock(root, () => assert.equal(competingWriter(root), 75));
  await Promise.all([assert.rejects(first, /fixture failure/), next]);
  assert.equal(launches(), 2);
  assert.equal(competingWriter(root), 0);
});

test('journal lease reuse rejects a replaced lock before entering the next operation', async t => {
  const { root, launches } = await fixture(t);
  const lock = path.join(root, 'writer.lock');
  let entered = false;
  const first = withJournalLock(root, () => {});
  const next = withJournalLock(root, () => { entered = true; });
  // A caller can observe completion before the next FIFO request starts.
  const replace = first.then(() => {
    renameSync(lock, `${lock}.old`);
    writeFileSync(lock, '', { mode: 0o600, flag: 'wx' });
  });
  await Promise.all([replace, assert.rejects(next, { code: 'STORE_CORRUPT' })]);
  assert.equal(entered, false);
  assert.equal(launches(), 1);
  assert.equal(journalQueueDepth(root), 0);
});

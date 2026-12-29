// The file work one task-list poll does when most records belong to other tasks. The store is
// synthetic and lives in a temporary folder: no user state is read. Assertions compare counts and
// booleans, so a failure prints no record or identifier.
import assert from 'node:assert/strict';
import fsSync, { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createChildTaskStore } from './child-task-store-v2.mjs';

const input = { parentTaskId: 'parent', agentKind: 'codex-acp', targetMode: 'read-only', target: '/workspace',
  actor: 'codex', text: 'Investigate' };
const parent = { parentTaskId: input.parentTaskId };
// The observed shape: about 1,250 records scanned to return 43.
const OWN = 43, OTHER = 1207;
const otherId = index => `synthetic-other-${String(index).padStart(5, '0')}`;
const recordFile = (rootDir, id) => path.join(rootDir, 'children', `${id}.json`);

// Another task's record only has to carry the header the list reads, in either schema.
async function writeOther(rootDir, id, parentTaskId, schema) {
  const file = recordFile(rootDir, id);
  await fs.writeFile(`${file}.tmp`, JSON.stringify({ ...(schema ? { schema } : {}), childId: id, parentTaskId, synthetic: true }),
    { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
}

async function world(t, { own = OWN, other = OTHER } = {}) {
  const rootDir = await fs.mkdtemp(path.join(tmpdir(), 'list-scale-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  for (let index = 0; index < own; index += 1) await store.create({ ...input, text: `Child ${index}` });
  for (let index = 0; index < other; index += 1)
    await writeOther(rootDir, otherId(index), `other-parent-${index % 37}`, index % 2 ? 2 : undefined);
  return { rootDir, store };
}

test('alternating large chats keep unchanged list summaries and see an independent writer', async t => {
  const { rootDir, store } = await world(t, { own: 152, other: 0 });
  const second = { parentTaskId: 'second-retained-chat' };
  for (let index = 0; index < 142; index += 1) {
    await store.create({ ...input, ...second, text: `Second chat child ${index}` });
  }
  const firstWarm = await store.list(parent);
  const secondWarm = await store.list(second);
  const cachedBytes = (...lists) => lists.flatMap(list => list.children)
    .reduce((total, child) => total + Buffer.byteLength(JSON.stringify(child)), 0);
  function assertBounds(result, expectedBytes) {
    assert.equal(result.summaryCache.entries, 294);
    assert.equal(result.summaryCache.serializedBytes, expectedBytes);
    assert.ok(result.summaryCache.entries <= 4096);
    assert.ok(result.summaryCache.serializedBytes <= 32 * 1024 * 1024);
  }
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [chat, size] of [[parent, 152], [second, 142]]) {
      const listed = await store.list(chat);
      assert.equal(listed.children.length, size);
      assert.ok(listed.children.every(child => child.parentTaskId === chat.parentTaskId));
      assert.equal(listed.summaryCache.derived, 0);
      assert.equal(listed.summaryCache.reused, size);
    }
  }
  assertBounds(secondWarm, cachedBytes(firstWarm, secondWarm));

  const writer = createChildTaskStore({ rootDir });
  const updatedId = firstWarm.children[0].childId;
  await writer.setStatus({ childId: updatedId, status: 'cancelled' });
  const updated = await store.list(parent);
  assert.equal(updated.children.find(child => child.childId === updatedId).status, 'cancelled');
  assert.equal(updated.summaryCache.derived, 1);
  assert.equal(updated.summaryCache.reused, 151);
  assertBounds(updated, cachedBytes(updated, secondWarm));

  const [first, coalesced] = await Promise.all([store.list(parent), store.list(parent)]);
  const originalHead = first.children[0].historyHead.seq;
  first.children[0].historyHead.seq = -1;
  assert.equal(coalesced.children[0].historyHead.seq, originalHead);
  const other = await store.list(second);
  assert.equal(other.summaryCache.derived, 0);
  const again = await store.list(parent);
  assert.equal(again.summaryCache.derived, 0);
  assert.equal(again.children[0].historyHead.seq, originalHead);
});

// Counts the calls made on child record files: each asynchronous one is a thread-pool round trip.
function countWork(t, rootDir) {
  const children = path.join(rootDir, 'children') + path.sep;
  const work = { otherAsync: 0, otherStats: 0, ownAsync: 0 };
  const kindOf = file => typeof file !== 'string' || !file.startsWith(children) || !file.endsWith('.json') ? null
    : path.basename(file).startsWith('synthetic-other-') ? 'other' : 'own';
  const open = fs.open, lstatSync = fsSync.lstatSync;
  t.mock.method(fs, 'open', async (file, ...rest) => {
    const handle = await open(file, ...rest), kind = kindOf(file);
    if (kind === null) return handle;
    work[`${kind}Async`] += 1;
    for (const name of ['stat', 'read', 'close']) {
      const call = handle[name].bind(handle);
      handle[name] = (...args) => { work[`${kind}Async`] += 1; return call(...args); };
    }
    return handle;
  });
  t.mock.method(fsSync, 'lstatSync', (file, ...rest) => {
    if (kindOf(file) === 'other') work.otherStats += 1;
    return lstatSync(file, ...rest);
  });
  return work;
}

test('a warm list checks each unchanged record of another task with one stat', async t => {
  const { rootDir, store } = await world(t);
  const cold = await store.list(parent);
  const work = countWork(t, rootDir);
  const warm = await store.list(parent);
  t.diagnostic(`work other-async-file-calls=${work.otherAsync} other-sync-stats=${work.otherStats} ` +
    `own-async-file-calls=${work.ownAsync}`);
  assert.equal(warm.children.length, OWN);
  assert.ok(JSON.stringify(warm.children) === JSON.stringify(cold.children), 'same summaries');
  assert.equal(warm.summaryCache.scanned, OWN + OTHER);
  assert.equal(warm.summaryCache.skipped, OTHER);
  assert.equal(work.otherAsync, 0);
  assert.equal(work.otherStats, OTHER);
});

test('records that another process adds or rewrites are still seen, under the right task', async t => {
  const { rootDir, store } = await world(t, { own: 2, other: 300 });
  await store.list(parent);
  // A second store on the same folder stands in for another process.
  const writer = createChildTaskStore({ rootDir });
  const ours = await writer.create({ ...input, text: 'Added elsewhere' });
  const theirs = await writer.create({ ...input, parentTaskId: 'second-parent', text: 'Not ours' });
  const has = (listed, child) => listed.children.some(item => item.childId === child.childId);
  const listed = await store.list(parent);
  assert.equal(listed.children.length, 3);
  assert.ok(has(listed, ours) && !has(listed, theirs));
  // Now remembered as another task's, it is still listed for its own task.
  const second = await store.list({ parentTaskId: 'second-parent' });
  assert.equal(second.children.length, 1);
  assert.ok(has(second, theirs));
  assert.equal((await store.list(parent)).children.length, 3);
  // A rewritten record is read again, not answered from memory.
  await writeOther(rootDir, otherId(0), 'third-parent');
  const work = countWork(t, rootDir);
  await store.list(parent);
  assert.ok(work.otherAsync > 0 && work.otherAsync <= 4);
});

test('a remembered record that stops being a regular file fails the list as an unknown one does', async t => {
  const { rootDir, store } = await world(t, { own: 1, other: 3 });
  await store.list(parent);
  const file = recordFile(rootDir, otherId(1));
  await fs.rm(file);
  await fs.symlink(recordFile(rootDir, otherId(0)), file);
  await assert.rejects(store.list(parent), error => error.code === 'ELOOP');
  await fs.rm(file);
  await fs.mkdir(file);
  await assert.rejects(store.list(parent), error => error.code === 'STORE_CORRUPT');
  await fs.rmdir(file);
  assert.equal((await store.list(parent)).children.length, 1);
});

const isOtherRecord = (rootDir, file) => typeof file === 'string' && file.endsWith('.json')
  && file.startsWith(path.join(rootDir, 'children') + path.sep) && path.basename(file).startsWith('synthetic-other-');

test('a list with no remembered record to stat does not yield', async t => {
  const { store } = await world(t);
  let yields = 0;
  const schedule = globalThis.setImmediate;
  t.mock.method(globalThis, 'setImmediate', (...args) => { yields += 1; return schedule(...args); });
  const cold = await store.list(parent);
  assert.equal(cold.children.length, OWN);
  assert.equal(yields, 0);
});

test('a warm list yields after a batch of stats, or sooner when the stats are slow', async t => {
  const { rootDir, store } = await world(t);
  // An index hit skips unrelated records. Exhaust watch capacity so every
  // timed poll checks their cached owners through the real fallback scan.
  const wallTime = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => wallTime() + 10_000);
  const watch = t.mock.method(fsSync, 'watch', () => {
    throw Object.assign(new Error('watch limit'), { code: 'ENOSPC' });
  });
  await store.list(parent);
  // The clock moves only when a record is stat'ed, so the batches do not depend on the machine.
  let now = 0, cost = 0, batch = 0;
  const batches = [];
  const lstatSync = fsSync.lstatSync, schedule = globalThis.setImmediate;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(fsSync, 'lstatSync', (file, ...rest) => {
    if (isOtherRecord(rootDir, file)) { now += cost; batch += 1; }
    return lstatSync(file, ...rest);
  });
  t.mock.method(globalThis, 'setImmediate', (...args) => { batches.push(batch); batch = 0; return schedule(...args); });
  // A batch ends at 128 stats, or once its stats have taken 4 ms.
  for (const [perStat, expected] of [[0, 128], [1, 4], [10, 1]]) {
    cost = perStat; batch = 0; batches.length = 0;
    const listed = await store.list(parent);
    assert.ok(watch.mock.callCount() > 0, 'the warm scan attempted to register a watcher');
    batches.push(batch);
    assert.equal(listed.summaryCache.skipped, OTHER);
    assert.equal(batches.length, Math.ceil(OTHER / expected));
    assert.ok(batches.slice(0, -1).every(size => size === expected), 'full batches');
    assert.equal(batches.reduce((sum, size) => sum + size, 0), OTHER);
  }
});

test('a store past the cache limit keeps what it remembers instead of starting over', async t => {
  const LIMIT = 4096, OTHERS = 4300, OWN_HERE = 2, REPLACED = 100;
  const { rootDir, store } = await world(t, { own: OWN_HERE, other: OTHERS });
  await store.list(parent);
  let opened = new Set(), stated = new Set();
  const open = fs.open, lstatSync = fsSync.lstatSync;
  t.mock.method(fs, 'open', (file, ...rest) => {
    if (isOtherRecord(rootDir, file)) opened.add(file);
    return open(file, ...rest);
  });
  t.mock.method(fsSync, 'lstatSync', (file, ...rest) => {
    if (isOtherRecord(rootDir, file)) stated.add(file);
    return lstatSync(file, ...rest);
  });
  const poll = async () => {
    opened = new Set(); stated = new Set();
    const listed = await store.list(parent);
    return { listed, opened, stated };
  };
  const same = (a, b) => a.size === b.size && [...a].every(item => b.has(item));

  const first = await poll();
  // Only what did not fit is read again. The parent's own records take places too.
  assert.ok(first.opened.size >= OTHERS - LIMIT && first.opened.size <= OTHERS - LIMIT + OWN_HERE);
  assert.equal(first.stated.size, OTHERS - first.opened.size);
  assert.ok(same((await poll()).opened, first.opened), 'the same records stay remembered');

  // A rewritten record that is remembered is read once and keeps its place.
  const kept = [...first.stated];
  await writeOther(rootDir, path.basename(kept[0], '.json'), 'third-parent');
  assert.equal((await poll()).opened.size, first.opened.size + 1);
  assert.ok(same((await poll()).opened, first.opened), 'remembered again');

  // Records that are gone give their places back, to any record that had none.
  for (const file of kept.slice(1, REPLACED + 1)) await fs.rm(file);
  for (let index = 0; index < REPLACED; index += 1) await writeOther(rootDir, otherId(OTHERS + index), 'late-parent');
  assert.equal((await poll()).opened.size, first.opened.size + REPLACED);
  const refilled = await poll();
  assert.equal(refilled.opened.size, first.opened.size);
  assert.ok(same((await poll()).opened, refilled.opened), 'stable again');

  // Changes made elsewhere and failures are still seen while the cache is full.
  await createChildTaskStore({ rootDir }).create({ ...input, text: 'Added elsewhere' });
  assert.equal((await poll()).listed.children.length, OWN_HERE + 1);
  const broken = kept[REPLACED + 1];
  await fs.rm(broken);
  await fs.symlink(kept[REPLACED + 2], broken);
  await assert.rejects(store.list(parent), error => error.code === 'ELOOP');
});

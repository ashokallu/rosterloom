import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsSync, { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createChildTaskStore as legacyStore } from './child-task-store.mjs';

const scope = { parentTaskId: 'local' };
const input = { ...scope, agentKind: 'codex-acp', targetMode: 'read-only',
  target: '/workspace', actor: 'codex', text: 'list' };

async function simulateCoarseDirectory(t, dir) {
  const lstat = fs.lstat.bind(fs);
  const frozen = await lstat(dir, { bigint: true });
  t.mock.method(fs, 'lstat', (file, options) => file === dir && options?.bigint ? Promise.resolve(frozen) : lstat(file, options));
  t.mock.method(fsSync, 'watch', () => ({ on() {}, once() {}, close() {} }));
  return frozen;
}

test('creating a child invalidates warmed membership even if the directory version does not change', async (t) => {
  const { store, dir, list } = await fixture(t);
  await simulateCoarseDirectory(t, dir);
  let scans = 0;
  const readdir = fs.readdir.bind(fs);
  t.mock.method(fs, 'readdir', (file, options) => {
    if (file === dir) scans += 1;
    return readdir(file, options);
  });
  await list();
  await list();
  const warmScans = scans;
  await list();
  assert.equal(scans, warmScans, 'the test warmed the membership index');
  const created = await store.create(input);
  assert.ok((await list()).children.some(child => child.childId === created.childId));
});

test('recent coarse timestamps prevent membership reuse across an independent writer', async (t) => {
  const { rootDir, dir, list } = await fixture(t, { settled: false });
  const frozen = await simulateCoarseDirectory(t, dir);
  t.mock.method(Date, 'now', () => Number(frozen.ctimeMs));
  await list();
  await list();
  const writer = createChildTaskStore({ rootDir });
  const created = await writer.create(input);
  assert.ok((await list()).children.some(child => child.childId === created.childId));
});

async function fixture(t, { settled = true } = {}) {
  if (settled) {
    const now = Date.now.bind(Date);
    t.mock.method(Date, 'now', () => now() + 10_000);
  }
  const rootDir = await fs.mkdtemp(path.join(tmpdir(), 'list-index-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const { childId } = await store.create(input);
  const dir = path.join(rootDir, 'children');
  const pointer = path.join(dir, childId + '.json');
  const history = path.join(rootDir, 'history', childId);
  const list = () => store.list(scope);
  return { store, rootDir, dir, pointer, history, childId, list };
}

test('repeat polls touch only this chat and reuse summaries beyond the journal cache', async t => {
  const { store, dir, list } = await fixture(t);
  const count = 270;
  for (let i = 1; i < count; i++) await store.create(input);
  for (let i = 0; i < 500; i++) {
    const childId = 'unrelated' + i;
    await fs.writeFile(path.join(dir, childId + '.json'),
      JSON.stringify({ childId, parentTaskId: 'other', synthetic: true }), { mode: 0o600 });
  }
  const cold = await list();
  assert.equal(cold.children.length, count);
  await list();
  let enumerations = 0, unrelated = 0, asyncHistory = 0, pointers = 0;
  const checkedHeads = new Set();
  for (const [api, method] of [[fs, 'readdir'], [fs, 'open'], [fs, 'lstat'], [fsSync, 'lstatSync']]) {
    const original = api[method];
    t.mock.method(api, method, function (file, ...args) {
      if (file === dir && method === 'readdir') enumerations++;
      if (String(file).includes('unrelated')) unrelated++;
      if (method === 'lstatSync' && path.dirname(file) === dir) pointers++;
      if (method === 'lstatSync' && path.basename(file) === 'head.json') checkedHeads.add(file);
      if (method === 'lstat' && String(file).includes('/history/')) asyncHistory++;
      return original.call(this, file, ...args);
    });
  }
  for (let i = 0; i < 3; i++) {
    const result = await list();
    assert.deepEqual(result.children, cold.children);
    assert.equal(result.summaryCache.scanned, count);
    assert.equal(result.summaryCache.reused, count);
    assert.equal(result.summaryCache.derived, 0);
    assert.equal((await store.list({ parentTaskId: 'empty' })).summaryCache.scanned, 0);
  }
  assert.equal(enumerations, 0);
  assert.equal(unrelated, 0);
  assert.equal(pointers, 3 * count);
  assert.ok(asyncHistory <= 3 * 2 * 256);

  // Choose a journal actually checked outside the resident journal cache.
  const [head, other] = checkedHeads;
  assert.ok(head && other);
  await fs.utimes(head, 1, 1);
  const genesis = path.join(path.dirname(other), '000000', '000000000001.json');
  await fs.utimes(genesis, 1, 1);
  assert.equal((await list()).summaryCache.derived, 2);
});

test('a separate process can add and update children, and removal invalidates membership', async t => {
  const { rootDir, list, childId, pointer } = await fixture(t);
  await list();
  await list();
  const moduleUrl = new URL('./child-task-store-v2.mjs', import.meta.url).href;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { createChildTaskStore } from '${moduleUrl}';
    const writer = createChildTaskStore({ rootDir: process.argv[1] });
    await writer.setStatus({ childId: process.argv[2], status: 'cancelled' });
    await writer.create(JSON.parse(process.argv[3]));
  `, rootDir, childId, JSON.stringify(input)]);
  const updated = await list();
  assert.equal(updated.children.length, 2);
  assert.equal(updated.children.find(child => child.childId === childId).status, 'cancelled');
  await list();
  await fs.unlink(pointer);
  const remaining = await list();
  assert.equal(remaining.children.length, 1);
  assert.notEqual(remaining.children[0].childId, childId);
});

test('indexed reads recheck heads and genesis independently of unchanged pointers', async t => {
  const { list, history } = await fixture(t);
  await list();
  await list();
  const genesis = path.join(history, '000000', '000000000001.json');
  for (const file of [path.join(history, 'head.json'), genesis]) {
    await fs.utimes(file, 1, 1);
    assert.equal((await list()).summaryCache.derived, 1);
    assert.equal((await list()).summaryCache.reused, 1);
  }
  await fs.writeFile(genesis, '{}');
  await assert.rejects(list());
});

test('legacy migration and corrupt pointers cannot leave a partial index', async t => {
  const { list, rootDir, pointer } = await fixture(t);
  await list();
  await list();
  const added = await legacyStore({ rootDir }).create(input);
  assert.ok((await list()).children.some(child => child.childId === added.childId));
  await list();
  const original = await fs.readFile(pointer);
  await fs.writeFile(pointer, '{');
  await assert.rejects(list());
  await fs.writeFile(pointer, original);
  assert.equal((await list()).children.length, 2);
});

test('in-place corruption outside this chat invalidates the index', async t => {
  const { dir, list } = await fixture(t);
  const file = path.join(dir, 'unknown.json');
  await fs.writeFile(file, JSON.stringify({ childId: 'unknown', parentTaskId: 'other', synthetic: true }), { mode: 0o600 });
  await list();
  await list();
  assert.equal((await list()).summaryCache.scanned, 1);
  await fs.writeFile(file, '{');
  await assert.rejects(list());
  await fs.writeFile(file, JSON.stringify({ childId: 'unknown', parentTaskId: 'other', synthetic: true }));
  assert.equal((await list()).summaryCache.scanned, 2);
});

test('watch errors fall back to bounded stat batches', async t => {
  const { dir, list } = await fixture(t);
  for (let i = 0; i < 260; i++) {
    const childId = 'unrelated' + i;
    await fs.writeFile(path.join(dir, childId + '.json'),
      JSON.stringify({ childId, parentTaskId: 'other', synthetic: true }), { mode: 0o600 });
  }
  const watch = fsSync.watch;
  let watcher;
  t.mock.method(fsSync, 'watch', (...args) => {
    if (watcher) throw Object.assign(new Error('watch limit'), { code: 'ENOSPC' });
    return watcher = watch(...args);
  });
  await list();
  await list();
  assert.equal((await list()).summaryCache.scanned, 1);
  watcher.emit('error', new Error('watch lost'));
  let batch = 0, largest = 0;
  const stat = fsSync.lstatSync;
  t.mock.method(fsSync, 'lstatSync', (file, ...args) => {
    if (String(file).includes('unrelated')) largest = Math.max(largest, ++batch);
    return stat(file, ...args);
  });
  const schedule = globalThis.setImmediate;
  t.mock.method(globalThis, 'setImmediate', (...args) => {
    batch = 0;
    return schedule(...args);
  });
  assert.equal((await list()).summaryCache.skipped, 260);
  assert.ok(largest > 0 && largest <= 128);
});

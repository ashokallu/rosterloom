import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createChildTaskStore } from '../../linux-features/acp-task-ui/child-task-store-v2.mjs';
import { inspectRuntimeConsumers, projectionValue } from './acp-runtime-consumers.mjs';

const input = { parentTaskId: 'parent', agentKind: 'codex-acp', targetMode: 'read-only',
  target: '/workspace', actor: 'codex', text: 'private objective text' };

async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-consumers-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const child = async (agentKind, status, parentTaskId = 'parent') => {
    const { childId } = await store.create({ ...input, agentKind, parentTaskId });
    if (status !== 'starting') await store.setStatus({ childId, status: 'running' });
    if (!['starting', 'running'].includes(status)) await store.setStatus({ childId, status });
    return childId;
  };
  const inspect = () => inspectRuntimeConsumers({ env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: rootDir } });
  return { rootDir, store, child, inspect };
}

const pointerFile = (rootDir, id) => path.join(rootDir, 'children', `${id}.json`);

const sha256 = value => createHash('sha256').update(value).digest('hex');

// A row shaped the way the host writes one and reads it back.
async function queue(rootDir, childId, state, extra = {}) {
  const directory = path.join(rootDir, 'follow-up-queues', childId);
  await fs.mkdir(directory, { recursive: true });
  const messageId = `${state}${Object.keys(extra).join('')}`;
  const body = { schema: 1, childId, messageId, agentKind: 'pi', state,
    text: 'private follow-up', queuedAt: new Date().toISOString(), ...extra };
  await fs.writeFile(path.join(directory, `${messageId}.json`),
    JSON.stringify({ ...body, integrity: sha256(JSON.stringify(body)) }));
}

async function snapshot(directory) {
  const names = (await fs.readdir(directory, { recursive: true })).sort();
  return Promise.all(names.map(async name => {
    const info = await fs.lstat(path.join(directory, name), { bigint: true });
    return [name, info.size, info.mtimeNs];
  }));
}

test('counts open and recovering sessions across chats and ignores closed history', async t => {
  const { rootDir, child, inspect } = await fixture(t);
  await child('codex-acp', 'starting');
  await child('codex-acp', 'running', 'other-chat');
  await child('claude-code', 'cancelling');
  await child('grok', 'reconciliation-required', 'third-chat');
  for (const status of ['succeeded', 'failed', 'cancelled']) await child('qwen', status);
  const before = await snapshot(rootDir);
  assert.deepEqual(await inspect(), { verified: true,
    counts: { 'claude-code': 1, 'codex-acp': 2, grok: 1 } });
  assert.deepEqual(await snapshot(rootDir), before, 'the inventory must not write');
});

test('recovery records from before the latest host run are retained history', async t => {
  const { rootDir, child, inspect } = await fixture(t);
  await child('grok', 'reconciliation-required');
  await child('pi', 'running');
  const marker = startedAt => fs.writeFile(path.join(rootDir, 'follow-up-queue-owner.json'),
    JSON.stringify({ schema: 1, startedAt: new Date(startedAt).toISOString() }));
  await marker(Date.now() - 60_000);
  assert.deepEqual(await inspect(), { verified: true, counts: { grok: 1, pi: 1 } });
  await marker(Date.now() + 60_000);
  // A live status is counted however old it is.
  assert.deepEqual(await inspect(), { verified: true, counts: { pi: 1 } });
  await fs.writeFile(path.join(rootDir, 'follow-up-queue-owner.json'), '{}');
  assert.deepEqual(await inspect(), { verified: false, counts: {} });
});

test('an absent store has no consumers', async t => {
  const { rootDir } = await fixture(t);
  assert.deepEqual(await inspectRuntimeConsumers({
    env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: path.join(rootDir, 'missing') } }), { verified: true, counts: {} });
});

test('journal frames newer than the saved record decide the status', async t => {
  const { rootDir, store, child, inspect } = await fixture(t);
  const id = await child('codex-acp', 'running');
  const stale = await fs.readFile(pointerFile(rootDir, id));
  await store.setStatus({ childId: id, status: 'succeeded' });
  await fs.writeFile(pointerFile(rootDir, id), stale);
  assert.deepEqual(await inspect(), { verified: true, counts: {} });
  // A session whose record was never published is still found.
  await child('pi', 'running');
  const unpublished = await child('grok', 'running');
  await fs.rm(pointerFile(rootDir, unpublished));
  assert.deepEqual(await inspect(), { verified: true, counts: { grok: 1, pi: 1 } });
});

test('an undelivered follow-up keeps a closed session in use and counts it once', async t => {
  const { rootDir, child, inspect } = await fixture(t);
  const closed = await child('pi', 'succeeded');
  for (const state of ['delivered', 'failed', 'cancelled', 'interrupted-uncertain', 'interrupted-not-dispatched'])
    await queue(rootDir, closed, state);
  assert.deepEqual(await inspect(), { verified: true, counts: {} });
  await queue(rootDir, closed, 'queued');
  await queue(rootDir, closed, 'held');
  assert.deepEqual(await inspect(), { verified: true, counts: { pi: 1 } });
  const interrupted = await child('grok', 'failed');
  await queue(rootDir, interrupted, 'interrupted-not-dispatched', { custodyHold: { schema: 1 } });
  assert.deepEqual(await inspect(), { verified: true, counts: { grok: 1, pi: 1 } });
});

test('reads records from the first store format', async t => {
  const { rootDir, inspect } = await fixture(t);
  await fs.mkdir(path.join(rootDir, 'children'));
  await fs.writeFile(pointerFile(rootDir, 'ct_old'),
    JSON.stringify({ childId: 'ct_old', agentKind: 'opencode', status: 'running' }));
  assert.deepEqual(await inspect(), { verified: true, counts: { opencode: 1 } });
});

const corruptions = {
  'unparseable record': ({ rootDir, id }) => fs.writeFile(pointerFile(rootDir, id), '{"private'),
  'unreadable record': ({ rootDir, id }) => fs.chmod(pointerFile(rootDir, id), 0),
  'symlinked record': async ({ rootDir, id }) => {
    const moved = path.join(rootDir, 'moved.json');
    await fs.rename(pointerFile(rootDir, id), moved);
    await fs.symlink(moved, pointerFile(rootDir, id));
  },
  'unknown status': ({ rootDir }) => fs.writeFile(pointerFile(rootDir, 'ct_new'),
    JSON.stringify({ childId: 'ct_new', agentKind: 'pi', status: 'paused' })),
  'missing history': ({ rootDir, id }) => fs.rm(path.join(rootDir, 'history', id), { recursive: true }),
  'tampered frame': async ({ rootDir, id }) => {
    const shard = path.join(rootDir, 'history', id, '000000');
    const last = (await fs.readdir(shard)).filter(name => name.endsWith('.json')).sort().at(-1);
    await fs.appendFile(path.join(shard, last), 'x');
  },
  'lost acknowledged frame': async ({ rootDir, id }) => {
    const shard = path.join(rootDir, 'history', id, '000000');
    const last = (await fs.readdir(shard)).filter(name => /^\d+\.json$/.test(name)).sort().at(-1);
    await fs.rm(path.join(shard, last));
  },
  'unknown follow-up state': ({ rootDir, id }) => queue(rootDir, id, 'mystery'),
};

for (const [name, corrupt] of Object.entries(corruptions)) {
  test(`fails closed without details on ${name}`, async t => {
    const { rootDir, child, inspect } = await fixture(t);
    const id = await child('codex-acp', 'succeeded');
    await corrupt({ rootDir, id });
    assert.deepEqual(await inspect(), { verified: false, counts: {} });
  });
}

test('a relative state root is not trusted', async () => {
  assert.deepEqual(await inspectRuntimeConsumers({ env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: 'relative' } }),
    { verified: false, counts: {} });
});

test('only a verified later host retires old open records and historical ordering holds', async t => {
  const io = await import('node:fs/promises');
  const { inspectRuntimeConsumers: inspect } = await import('./acp-runtime-consumers.mjs');
  const root = await io.mkdtemp((await import('node:os')).tmpdir() + '/prior-');
  t.after(() => io.rm(root, { recursive: true, force: true }));
  const env = { CODEX_LINUX_ACP_CHILD_TASK_ROOT: root };
  const dir = await io.stat(root);
  const stat = await io.readFile('/proc/self/stat', 'utf8');
  const marker = {
    schema: 1, startedAt: new Date().toISOString(), rootIdentity: dir.dev + ':' + dir.ino,
    pid: process.pid, systemBootId: (await io.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    processStart: stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19],
  };
  const save = (file, value) => io.writeFile(root + '/' + file, JSON.stringify(value));
  await io.mkdir(root + '/children');
  await io.mkdir(root + '/follow-up-queues/example', { recursive: true });
  const row = { childId: 'example', schema: 1, agentKind: 'claude-code', status: 'running' };
  await save('children/example.json', row);
  await io.utimes(root + '/children/example.json', 1, 1);
  const count = async () => {
    const result = await inspect({ env });
    assert.equal(result.verified, true);
    return result.counts['claude-code'] ?? 0;
  };
  for (const bad of [{ processStart: '0' }, { systemBootId: 'other' }, { rootIdentity: 'other' }]) {
    await save('follow-up-queue-owner.json', { ...marker, ...bad });
    assert.equal(await count(), 1);
  }
  await save('follow-up-queue-owner.json', marker);
  assert.equal(await count(), 0);
  const queueRow = (state, extra = {}) => {
    const body = { ...row, messageId: 'row', text: 'private follow-up',
      queuedAt: new Date().toISOString(), state, ...extra };
    return { ...body, integrity: sha256(JSON.stringify(body)) };
  };
  const pending = queueRow('interrupted-not-dispatched', { delivery: 'not-dispatched', custodyHold: {} });
  await save('follow-up-queues/example/row.json', pending);
  assert.equal(await count(), 0);
  await save('follow-up-queues/example/row.json', queueRow('queued', { delivery: 'not-dispatched', custodyHold: {} }));
  assert.equal(await count(), 1);
  await save('follow-up-queues/example/row.json', pending);
  await save('children/example.json', row);
  assert.equal(await count(), 1);
});

// A one-frame journal whose pointer reproduces the digest the producer seals.
async function syntheticChild(rootDir, id, { status = 'running', agentKind = 'codex-acp',
  hold = false, headSeq = null } = {}) {
  const record = { childId: id, parentTaskId: 'parent', agentKind, status, messages: [], activity: [] };
  const pointer = { schema: 2, childId: id, parentTaskId: 'parent', seq: 1, hash: null,
    record, totalMessages: 0, totalActivity: 0, createdAt: new Date().toISOString(),
    ...(hold ? { outputReconciliation: { schema: 1 } } : {}) };
  const payload = { v: 1, childId: id, seq: 1, prev: null,
    body: { kind: 'checkpoint', meta: record,
      projectionDigest: sha256(JSON.stringify(projectionValue(pointer, { includeOutputReconciliation: hold }))) } };
  pointer.hash = sha256(JSON.stringify(payload));
  await fs.mkdir(path.join(rootDir, 'children'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'history', id, '000000'), { recursive: true });
  await fs.writeFile(path.join(rootDir, 'history', id, '000000', '000000000001.json'),
    JSON.stringify({ ...payload, hash: pointer.hash }));
  await fs.writeFile(pointerFile(rootDir, id), JSON.stringify(pointer));
  if (headSeq !== null)
    await fs.writeFile(path.join(rootDir, 'history', id, 'head.json'), JSON.stringify({ seq: headSeq }));
  return pointer;
}

test('a pointer that reproduces its sealed projection is a live consumer', async t => {
  const { rootDir, inspect } = await fixture(t);
  await syntheticChild(rootDir, 'ct_plain');
  assert.deepEqual(await inspect(), { verified: true, counts: { 'codex-acp': 1 } });
});

test('a pointer sealed with the legacy output reconciliation hold still verifies', async t => {
  const { rootDir, inspect } = await fixture(t);
  await syntheticChild(rootDir, 'ct_hold', { hold: true });
  assert.deepEqual(await inspect(), { verified: true, counts: { 'codex-acp': 1 } });
});

test('an acknowledged head beyond the last readable frame is lost history', async t => {
  const { rootDir, inspect } = await fixture(t);
  await syntheticChild(rootDir, 'ct_head', { headSeq: 2 });
  assert.deepEqual(await inspect(), { verified: false, counts: {} });
});

for (const [name, edit] of Object.entries({
  'a closed status': pointer => { pointer.record.status = 'succeeded'; },
  'another agent kind': pointer => { pointer.record.agentKind = 'qwen'; },
  'edited counters': pointer => { pointer.totalActivity = 9; },
  'a dropped hold': pointer => { delete pointer.outputReconciliation; },
})) {
  test(`fails closed on a pointer projection with ${name}`, async t => {
    const { rootDir, inspect } = await fixture(t);
    const pointer = await syntheticChild(rootDir, 'ct_edited', { hold: true });
    edit(pointer);
    await fs.writeFile(pointerFile(rootDir, 'ct_edited'), JSON.stringify(pointer));
    assert.deepEqual(await inspect(), { verified: false, counts: {} });
  });
}

test('a queue row the host would refuse to read back fails closed', async t => {
  const { rootDir, child, inspect } = await fixture(t);
  const closed = await child('pi', 'succeeded');
  const directory = path.join(rootDir, 'follow-up-queues', closed);
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, 'm1.json');
  const body = { schema: 1, childId: closed, messageId: 'm1', agentKind: 'pi', state: 'queued',
    text: 'private follow-up', queuedAt: new Date().toISOString() };
  const sealed = value => ({ ...value, integrity: sha256(JSON.stringify(value)) });
  for (const [name, encoded] of [
    ['a broken digest', { ...body, integrity: sha256('other') }],
    ['a missing digest', { ...body }],
    ['a renamed message', sealed({ ...body, messageId: 'other' })],
    ['an empty text', sealed({ ...body, text: '' })],
    ['an unparseable queuedAt', sealed({ ...body, queuedAt: 'soon' })],
  ]) {
    await fs.writeFile(file, JSON.stringify(encoded));
    assert.deepEqual(await inspect(), { verified: false, counts: {} }, name);
  }
  await fs.writeFile(file, JSON.stringify(sealed(body)));
  assert.deepEqual(await inspect(), { verified: true, counts: { pi: 1 } });
});

// Streamed text is acknowledged once its journal frame is durable, while the
// record file is only replaced once per several chunks. These tests stop the
// writer at every point of that sequence and prove that a cold reader still
// has each acknowledged chunk, in order and exactly once.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';

import { createChildTaskStore } from './child-task-store-v2.mjs';
import { createOutputSink } from './host-output-sink.mjs';

const jobId = 'core:job-1';
const digest = text => createHash('sha256').update(text).digest('hex');
const part = ordinal => `part ${ordinal};`;
const textOf = count => Array.from({ length: count }, (_, ordinal) => part(ordinal)).join('');
const chunk = (childId, messageId, ordinal) => ({ childId, kind: 'chunk', promptMessageId: messageId, jobId,
  fragments: [{ ordinal, text: part(ordinal), sha256: digest(part(ordinal)) }] });

async function fixture(t) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'acp-durable-'));
  t.after(async () => {
    await chmod(path.join(rootDir, 'children'), 0o700).catch(() => {});
    await rm(rootDir, { recursive: true, force: true });
  });
  const { childId, messageId } = await createChildTaskStore({ rootDir }).create({ parentTaskId: 'parent',
    agentKind: 'alpha', targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Investigate' });
  return { rootDir, childId, messageId };
}

// Reads every stored chunk with a store that has never seen this child.
async function storedFragments({ rootDir, childId }) {
  const store = createChildTaskStore({ rootDir }), pages = [];
  let beforeSeq;
  for (;;) {
    const page = await store.readHistory({ childId, limit: 128, ...(beforeSeq ? { beforeSeq } : {}) });
    pages.unshift(page.entries.flatMap(entry => entry.body.kind === 'chunk' ? entry.body.fragments : []));
    if (!page.nextBeforeSeq) return pages.flat();
    beforeSeq = page.nextBeforeSeq;
  }
}
const assertSequence = (fragments, count) => {
  assert.deepEqual(fragments.map(fragment => fragment.ordinal), Array.from({ length: count }, (_, index) => index),
    'stored chunks are contiguous and unique');
  assert.equal(fragments.map(fragment => fragment.text).join(''), textOf(count));
};
async function finish(f, count) {
  const text = textOf(count);
  await createChildTaskStore({ rootDir: f.rootDir }).appendEvidence({ childId: f.childId, kind: 'turn-final',
    promptMessageId: f.messageId, jobId, complete: true, fragments: count, bytes: Buffer.byteLength(text),
    sha256: digest(text), finalMessageId: 'reply' });
  const { child } = await createChildTaskStore({ rootDir: f.rootDir }).read({ childId: f.childId });
  assert.equal(child.durableOutput.partial, false);
  assert.equal(child.durableOutput.bytes, Buffer.byteLength(text));
}

const writer = `
import { createHash } from 'node:crypto';
const [moduleUrl, rootDir, childId, promptMessageId, from] = process.argv.slice(1);
const { createChildTaskStore } = await import(moduleUrl);
const store = createChildTaskStore({ rootDir });
for (let ordinal = Number(from); ; ordinal += 1) {
  const text = 'part ' + ordinal + ';';
  const ack = await store.appendEvidence({ childId, kind: 'chunk', promptMessageId, jobId: '${jobId}',
    fragments: [{ ordinal, text, sha256: createHash('sha256').update(text).digest('hex') }] });
  if (ack.durable === true) process.stdout.write(ordinal + '\\n');
}`;

test('a process killed while streaming loses no acknowledged chunk', async t => {
  const f = await fixture(t);
  const moduleUrl = new URL('./child-task-store-v2.mjs', import.meta.url).href;
  let stored = 0;
  // Each kill lands at a different distance from the last record checkpoint.
  for (const acknowledgements of [3, 15, 16, 17, 41, 70]) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', writer, moduleUrl, f.rootDir, f.childId,
      f.messageId, String(stored)], { stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => child.kill('SIGKILL'));
    const closed = once(child, 'close');
    let last = stored - 1;
    for await (const line of readline.createInterface({ input: child.stdout })) {
      last = Number(line);
      if (last >= stored + acknowledgements - 1) child.kill('SIGKILL');
    }
    await closed;
    assert.equal(child.signalCode, 'SIGKILL', 'the writer ran until it was killed');
    const fragments = await storedFragments(f);
    assert.ok(fragments.length > last, 'an acknowledged chunk was lost');
    assert.ok(fragments.length <= last + 2, 'at most the chunk in progress is extra');
    assertSequence(fragments, fragments.length);
    stored = fragments.length;
  }
  await finish(f, stored);
});

test('a write that fails at any point keeps earlier chunks and accepts the same chunk again', async t => {
  const f = await fixture(t);
  let calls = 0, failAt = Infinity;
  const store = createChildTaskStore({ rootDir: f.rootDir, fault: async () => {
    calls += 1;
    if (calls === failAt) throw Object.assign(new Error('injected'), { code: 'EIO' });
  } });
  await store.appendEvidence(chunk(f.childId, f.messageId, 0));
  calls = 0;
  await store.appendEvidence(chunk(f.childId, f.messageId, 1));
  const points = calls;
  assert.ok(points >= 4, 'the append has failure points');
  let ordinal = 2, failures = 0;
  // Twenty chunks per point move each failure across the checkpoint boundary.
  for (let point = 1; point <= points; point += 1) for (let step = 0; step < 5; step += 1) {
    calls = 0; failAt = point;
    const outcome = await store.appendEvidence(chunk(f.childId, f.messageId, ordinal)).then(() => 'stored', () => 'failed');
    failAt = Infinity;
    if (outcome === 'failed') {
      failures += 1;
      const fragments = await storedFragments(f);
      assert.ok(fragments.length === ordinal || fragments.length === ordinal + 1, 'a failed write changed earlier chunks');
      assertSequence(fragments, fragments.length);
      const retry = await store.appendEvidence(chunk(f.childId, f.messageId, ordinal));
      assert.equal(retry.durable, true);
    }
    ordinal += 1;
    for (let extra = 0; extra < 3; extra += 1) await store.appendEvidence(chunk(f.childId, f.messageId, ordinal++));
  }
  assert.ok(failures >= points, 'the injected failures were reached');
  assertSequence(await storedFragments(f), ordinal);
  await finish(f, ordinal);
});

test('a record checkpoint that cannot be replaced never loses the journal behind it', async t => {
  if (process.getuid?.() === 0) return t.skip('permissions do not bind root');
  const f = await fixture(t), store = createChildTaskStore({ rootDir: f.rootDir });
  const children = path.join(f.rootDir, 'children');
  await store.appendEvidence(chunk(f.childId, f.messageId, 0));
  await chmod(children, 0o500);
  let ordinal = 1, refused = null;
  while (refused === null && ordinal < 40) {
    refused = await store.appendEvidence(chunk(f.childId, f.messageId, ordinal)).then(() => null, error => error);
    if (refused === null) ordinal += 1;
  }
  assert.ok(refused !== null, 'the due checkpoint reports its failure instead of hiding it');
  await chmod(children, 0o700);
  const fragments = await storedFragments(f);
  assert.ok(fragments.length >= ordinal, 'an acknowledged chunk was lost');
  assertSequence(fragments, fragments.length);
  assert.equal((await store.appendEvidence(chunk(f.childId, f.messageId, ordinal))).durable, true);
  for (ordinal += 1; ordinal < 45; ordinal += 1) await store.appendEvidence(chunk(f.childId, f.messageId, ordinal));
  assertSequence(await storedFragments(f), 45);
  await finish(f, 45);
});

test('a terminal record whose checkpoint failed after deferred chunks is repaired by the next read', async t => {
  if (process.getuid?.() === 0) return t.skip('permissions do not bind root');
  const f = await fixture(t), store = createChildTaskStore({ rootDir: f.rootDir });
  const children = path.join(f.rootDir, 'children');
  const onDisk = async () => JSON.parse(await readFile(path.join(children, `${f.childId}.json`), 'utf8'));
  let last;
  for (let ordinal = 0; ordinal < 3; ordinal++) last = await store.appendEvidence(chunk(f.childId, f.messageId, ordinal));
  const before = (await onDisk()).seq;
  assert.ok(before < last.seq, 'the chunks are deferred');
  await chmod(children, 0o500);
  const refused = await store.setStatus({ childId: f.childId, status: 'failed' }).then(() => null, error => error);
  assert.ok(refused !== null, 'the failed checkpoint is reported');
  await chmod(children, 0o700);
  assert.equal((await onDisk()).seq, before, 'the record on disk is still the older checkpoint');
  const { child } = await store.read({ childId: f.childId });
  assert.equal(child.status, 'failed');
  const repaired = await onDisk();
  assert.ok(repaired.seq > last.seq, 'the same store repairs the record on disk');
  const { mtimeMs } = await stat(path.join(children, `${f.childId}.json`));
  await store.read({ childId: f.childId });
  assert.equal((await stat(path.join(children, `${f.childId}.json`))).mtimeMs, mtimeMs, 'a repaired record is not rewritten');
});

test('other writes between deferred chunks keep every chunk and their own change', async t => {
  const f = await fixture(t);
  // Two stores stand for two processes that take turns on one child.
  const stores = [createChildTaskStore({ rootDir: f.rootDir }), createChildTaskStore({ rootDir: f.rootDir })];
  const messages = [];
  for (let ordinal = 0; ordinal < 60; ordinal += 1) {
    const store = stores[Math.floor(ordinal / 7) % 2];
    await store.appendEvidence(chunk(f.childId, f.messageId, ordinal));
    if (ordinal % 9 === 4) {
      messages.push(`note-${ordinal}`);
      await store.appendMessage({ childId: f.childId, messageId: `note-${ordinal}`, actor: 'codex', text: `note ${ordinal}` });
    }
    if (ordinal % 11 === 5) await store.setProgress({ childId: f.childId, progress: { kind: 'tool-call',
      title: `tool ${ordinal}`, status: 'in_progress', observedAt: new Date().toISOString() } });
    if (ordinal % 13 === 6) {
      const { child } = await createChildTaskStore({ rootDir: f.rootDir }).read({ childId: f.childId });
      assert.deepEqual(child.messages.filter(entry => messages.includes(entry.messageId)).map(entry => entry.messageId), messages);
    }
  }
  const { child } = await createChildTaskStore({ rootDir: f.rootDir }).read({ childId: f.childId });
  assert.deepEqual(child.messages.slice(1).map(entry => entry.messageId), messages);
  assert.equal(child.progress.title, 'tool 49');
  assertSequence(await storedFragments(f), 60);
  await finish(f, 60);
});

test('a failed batch rejects its own text and everything after it, never silently', async () => {
  const durable = [];
  let writes = 0;
  const sink = createOutputSink({ childId: 'child', promptMessageId: 'prompt', jobId, flushIntervalMs: 40,
    persist: async event => {
      writes += 1;
      if (writes === 3) throw Object.assign(new Error('injected'), { code: 'EIO' });
      durable.push(...event.fragments.map(fragment => fragment.text));
      return { durable: true, seq: writes, hash: 'a'.repeat(64) };
    } });
  const outcomes = [];
  for (let index = 0; index < 120; index += 1) {
    try { outcomes.push(sink.push(part(index), jobId).then(() => true, () => false)); }
    catch { outcomes.push(false); }
    await new Promise(resolve => setTimeout(resolve, 4));
  }
  const settled = await Promise.all(outcomes);
  const firstLost = settled.indexOf(false);
  assert.ok(firstLost > 0, 'the failure was reached');
  assert.ok(settled.slice(firstLost).every(value => value === false), 'text after a gap was acknowledged');
  assert.equal(durable.join(''), textOf(firstLost), 'acknowledged text and durable text differ');
  await assert.rejects(async () => sink.flush(), 'the turn cannot settle as complete output');
});

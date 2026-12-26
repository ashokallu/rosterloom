import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOutputSink } from './host-output-sink.mjs';
import { createChildTaskStore } from './child-task-store-v2.mjs';
const identity = { childId:'ct_one',promptMessageId:'m_one',jobId:'job_one' };
const receipt = () => ({ durable: true, seq: 1, hash: 'a'.repeat(64) });
test('many small updates retain exact order while sharing durable chunk records', async () => {
  const events = []; let release, started;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const sink = createOutputSink({ ...identity, persist: async event => {
    events.push(event);
    if (events.length === 1) { started(); await held; }
    return receipt();
  } });
  const pending = Array.from({ length: 1000 }, () => sink.push('x', identity.jobId));
  let acknowledged = false;
  Promise.all(pending).then(() => { acknowledged = true; });
  const flushing = sink.flush(); await entered;
  assert.equal(acknowledged, false);
  release(); await flushing; await Promise.all(pending);
  const chunks = events.filter(event => event.kind === 'chunk');
  assert.ok(chunks.length < 10);
  const fragments = chunks.flatMap(event => event.fragments);
  assert.deepEqual(fragments.map(fragment => fragment.ordinal), Array.from({ length: 1000 }, (_, i) => i));
  assert.equal(fragments.map(fragment => fragment.text).join(''), 'x'.repeat(1000));
  assert.equal((await sink.finalize('x'.repeat(1000), { complete: true })).complete, true);
});

test('timer ticks coalesce behind a slow write while pending characters stay ordered', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let enterFirst, releaseFirst;
  const entered = new Promise(resolve => { enterFirst = resolve; });
  const held = new Promise(resolve => { releaseFirst = resolve; });
  const writes = [];
  const sink = createOutputSink({ ...identity, persist: async event => {
    writes.push(event);
    if (writes.length === 1) { enterFirst(); await held; }
    return receipt();
  } });
  const first = sink.push('first:', identity.jobId);
  const initialFlush = assert.rejects(sink.flush(), { code: 'OUTPUT_PENDING' });
  await entered;

  const updates = ['a', 'b', 'c', '\uD83D', '\uDE00', 'd', 'e', 'f'];
  const pending = [];
  let acknowledged = 0;
  for (const text of updates) {
    pending.push(sink.push(text, identity.jobId).then(() => { acknowledged++; }));
    t.mock.timers.tick(250);
  }
  // Release before asserting so the gated producer is drained even on a failure.
  const before = sink.snapshot();
  const acknowledgedBeforeRelease = acknowledged;
  releaseFirst();
  await initialFlush;
  await Promise.all([first, ...pending]);
  await sink.finalize('first:' + updates.join(''), { complete: true });

  assert.equal(before.pendingWrites, 2, 'one write in flight and one batch still open');
  assert.equal(before.flushedThrough, 0);
  assert.equal(acknowledgedBeforeRelease, 0);
  assert.deepEqual(writes.map(event => event.kind), ['chunk', 'chunk', 'output-pending', 'chunk', 'turn-final']);
  const fragments = writes.filter(event => event.kind === 'chunk').flatMap(event => event.fragments);
  assert.ok(fragments.every((fragment, index) => fragment.ordinal === index));
  assert.equal(fragments.map(fragment => fragment.text).join(''), 'first:' + updates.join(''));
  assert.equal(sink.snapshot().pendingBytes, 0);
});

test('queued output splits at the hard batch cap before an exact terminal flush', async () => {
  let enterFirst, releaseFirst;
  const entered = new Promise(resolve => { enterFirst = resolve; });
  const held = new Promise(resolve => { releaseFirst = resolve; });
  const writes = [];
  const sink = createOutputSink({ ...identity, persist: async event => {
    writes.push(event);
    if (writes.length === 1) { enterFirst(); await held; }
    return receipt();
  } });
  const prefix = 'p'.repeat(64 * 1024);
  const pending = [sink.push(prefix, identity.jobId)];
  await entered;

  const updates = Array.from({ length: 12 }, (_, index) => String.fromCharCode(97 + index).repeat(24 * 1024));
  for (const text of updates) pending.push(sink.push(text, identity.jobId));
  const completeText = prefix + updates.join('');
  const final = sink.finalize(completeText, { complete: true });
  releaseFirst();
  await Promise.all(pending);
  await final;

  assert.deepEqual(writes.map(event => event.kind), ['chunk', 'chunk', 'chunk', 'turn-final']);
  const chunks = writes.filter(event => event.kind === 'chunk');
  assert.ok(chunks.every(event => Buffer.byteLength(JSON.stringify(event)) <= 192 * 1024));
  const fragments = chunks.flatMap(event => event.fragments);
  assert.ok(fragments.every((fragment, index) => fragment.ordinal === index));
  assert.equal(fragments.map(fragment => fragment.text).join(''), completeText);
  const observed = sink.snapshot();
  assert.equal(observed.pendingBytes + observed.pendingWrites, 0);
  assert.equal(observed.terminalDurable, true);
});

test('flush precedes final; Unicode output has stable digest and deterministic final ID', async () => {
  const events = []; const sink = createOutputSink({ ...identity, persist:async (event)=>{ events.push(event); return receipt(); } });
  const text = '😀abc'.repeat(20_000);
  const pending = sink.push(text, identity.jobId); const final = await sink.finalize(text,{complete:true}); await pending;
  assert.equal(events.at(-1).kind,'turn-final'); assert.equal(final.complete,true);
  assert.equal(events.filter((entry)=>entry.kind==='chunk').flatMap((entry)=>entry.fragments).map((entry)=>entry.text).join(''),text);
  assert.equal(sink.snapshot().pendingBytes,0);
  const other = createOutputSink({...identity,persist:async()=>receipt()});
  assert.equal((await other.finalize(text,{complete:true})).finalMessageId,final.finalMessageId);
});
test('split surrogate pairs stay canonical across callback order, flush and journal reopen', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-output-split-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  let store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create({ parentTaskId: 'parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Investigate' });
  const sink = createOutputSink({ childId, promptMessageId: messageId, jobId: 'core:job-1',
    persist: event => store.appendEvidence(event), flushIntervalMs: 5 });
  // The first callback must settle without waiting for a low surrogate that
  // cannot arrive until the adapter is allowed to deliver the next callback.
  const first = sink.push('before\uD83D', 'core:job-1');
  await first;
  assert.equal(sink.snapshot().pendingCharacter, true);
  assert.equal(sink.snapshot().pendingDurable, true);
  store = createChildTaskStore({ rootDir });
  const pending = (await store.read({ childId })).child.durableOutput;
  assert.equal(pending.partial, true);
  assert.equal(pending.pendingCharacter, true);
  assert.equal(pending.bytes, Buffer.byteLength('before'));
  assert.equal(pending.lastOrdinal, 0);
  const second = sink.push('\uDE00after', 'core:job-1');
  await second;
  const text = 'before😀after';
  const final = await sink.finalize(text, { complete: true });
  assert.equal(final.bytes, Buffer.byteLength(text));
  const reopened = createChildTaskStore({ rootDir });
  const child = (await reopened.read({ childId })).child;
  assert.equal(child.durableOutput.partial, false);
  assert.equal(child.durableOutput.bytes, Buffer.byteLength(text));
  assert.equal(child.durableOutput.sha256, createHash('sha256').update(text).digest('hex'));
  const frames = (await reopened.readHistory({ childId })).entries.map(frame => frame.body);
  const chunks = frames.filter(frame => frame.kind === 'chunk').flatMap(frame => frame.fragments);
  assert.equal(chunks.map(fragment => fragment.text).join(''), text);
  assert.equal(chunks.length, 2);
  assert.equal(frames.filter(frame => frame.kind === 'output-pending').length, 1);
  assert.equal(frames.filter(frame => frame.kind === 'turn-final').length, 1);
});
test('a large single callback is split into bounded journal chunks', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-output-large-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create({ parentTaskId: 'parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Investigate' });
  const text = 'a'.repeat(300 * 1024);
  const sink = createOutputSink({ childId, promptMessageId: messageId, jobId: 'job',
    persist: event => store.appendEvidence(event), flushIntervalMs: 5 });
  await sink.push(text, 'job');
  await sink.finalize(text, { complete: true });
  const frames = (await store.readHistory({ childId })).entries.map(frame => frame.body);
  const chunks = frames.filter(frame => frame.kind === 'chunk');
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(frame => Buffer.byteLength(JSON.stringify(frame)) < 2 * 1024 * 1024));
  assert.equal(chunks.flatMap(frame => frame.fragments).map(fragment => fragment.text).join(''), text);
  assert.equal((await store.read({ childId })).child.durableOutput.bytes, Buffer.byteLength(text));
});
test('invalid UTF-16 output is rejected before a final can be written', async () => {
  for (const fragments of [['\uDE00'], ['\uD83D', 'x'], ['\uD83D', '\uD83D']]) {
    const events = [];
    const sink = createOutputSink({ ...identity, persist: async event => { events.push(event); return receipt(); },
      flushIntervalMs: 5 });
    let code = null;
    try {
      for (const fragment of fragments) await sink.push(fragment, identity.jobId);
      await sink.finalize(fragments.join(''), { complete: true });
    } catch (error) { code = error.code; }
    assert.equal(code, 'OUTPUT_INVALID');
    assert.equal(events.some(event => event.kind === 'turn-final'), false);
  }
  const sink = createOutputSink({ ...identity, persist: async () => receipt(), flushIntervalMs: 5 });
  await sink.push('\uD83D', identity.jobId);
  await assert.rejects(sink.finalize('\uD83D', { complete: true }), { code: 'OUTPUT_INVALID' });
  const rejected = createOutputSink({ ...identity, persist: async () => receipt(), flushIntervalMs: 5 });
  assert.throws(() => rejected.push('\uDE00', identity.jobId), { code: 'OUTPUT_INVALID' });
  await assert.rejects(rejected.flush(), { code: 'OUTPUT_INVALID' });
  await assert.rejects(rejected.finalize('', { complete: true }), { code: 'OUTPUT_INVALID' });
});
test('a pending character counts toward the existing output limit', () => {
  const sink = createOutputSink({ ...identity, persist: async () => receipt(),
    maxPendingBytes: 32 * 1024 * 1024 });
  assert.throws(() => sink.push('x'.repeat(16 * 1024 * 1024 - 1) + '\uD83D', identity.jobId),
    { code: 'OUTPUT_LIMIT' });
});
test('finalization still fences a late low surrogate after completing a pending character', async () => {
  let releaseFinal, enteredFinal;
  const blocked = new Promise(resolve => { releaseFinal = resolve; });
  const entered = new Promise(resolve => { enteredFinal = resolve; });
  const sink = createOutputSink({ ...identity, persist: async event => {
    if (event.kind === 'turn-final') { enteredFinal(); await blocked; }
    return receipt();
  }, flushIntervalMs: 5 });
  await sink.push('before\uD83D', identity.jobId);
  const finalizing = sink.finalize('before😀', { complete: true });
  await entered;
  assert.throws(() => sink.push('\uDE00', identity.jobId), { code: 'OUTPUT_CLOSED' });
  releaseFinal();
  await assert.rejects(finalizing, { code: 'OUTPUT_LATE' });
});
test('a rejected final fences later output while its pending character is persisted', async () => {
  let releaseWrite, enteredWrite;
  const blocked = new Promise(resolve => { releaseWrite = resolve; });
  const entered = new Promise(resolve => { enteredWrite = resolve; });
  const sink = createOutputSink({ ...identity, persist: async () => {
    enteredWrite(); await blocked; return receipt();
  }, flushIntervalMs: 5 });
  const first = sink.push('\uD83D', identity.jobId);
  const finalizing = sink.finalize('\uD83D', { complete: true });
  finalizing.catch(() => {});
  await entered;
  let late;
  try {
    assert.throws(() => { late = sink.push('\uDE00', identity.jobId); late.catch(() => {}); },
      { code: 'OUTPUT_CLOSED' });
  } finally { releaseWrite(); }
  await first;
  await assert.rejects(finalizing, { code: 'OUTPUT_INVALID' });
  if (late) await late.catch(() => {});
});
test('a final may complete a pending character but cannot add an unseen suffix', async () => {
  const events = [];
  const sink = createOutputSink({ ...identity, persist: async event => { events.push(event); return receipt(); },
    flushIntervalMs: 5 });
  await sink.push('observed\uD83D', identity.jobId);
  await assert.rejects(sink.finalize('observed😀unseen', { complete: true }), { code: 'OUTPUT_DIGEST_MISMATCH' });
  assert.equal(events.some(event => event.kind === 'turn-final'), false);
});
test('digest mismatch, identity mismatch and queued-byte overflow never produce final', async () => {
  const events=[]; const persist=async(event)=>{events.push(event);return receipt()};
  const wrong=createOutputSink({...identity,persist,maxPendingBytes:1024});
  assert.throws(()=>wrong.push('bad','other'),{code:'OUTPUT_IDENTITY_MISMATCH'});
  await assert.rejects(wrong.finalize('',{complete:true}),{code:'OUTPUT_IDENTITY_MISMATCH'});
  const bounded=createOutputSink({...identity,persist,maxPendingBytes:1024});
  assert.throws(()=>bounded.push('x'.repeat(1024),identity.jobId),{code:'OUTPUT_BACKPRESSURE'});
  await assert.rejects(bounded.finalize('',{complete:true}),{code:'OUTPUT_BACKPRESSURE'});
  const sink=createOutputSink({...identity,persist,maxPendingBytes:1024});
  const pending=sink.push('observed',identity.jobId); await sink.flush(); await pending;
  await assert.rejects(sink.finalize('different',{complete:true}),{code:'OUTPUT_DIGEST_MISMATCH'});
  assert.equal(events.some((event)=>event.kind==='turn-final'),false);
});
test('missing job identities cannot be attributed to the active output', async () => {
  for (const observedJobId of [undefined, null, '']) {
    const events = [];
    const sink = createOutputSink({ ...identity, persist: async event => { events.push(event); return receipt(); } });
    assert.throws(() => sink.push('unbound', observedJobId), { code: 'OUTPUT_IDENTITY_MISMATCH' });
    assert.equal(sink.snapshot().acceptedThrough, 0);
    await assert.rejects(sink.finalize('', { complete: true }), { code: 'OUTPUT_IDENTITY_MISMATCH' });
    assert.deepEqual(events, []);
  }
});
test('failed persistence propagates to notification and finalization promises', async () => {
  const sink=createOutputSink({...identity,persist:async()=>{throw Object.assign(new Error('disk'),{code:'EIO'})}});
  const pending=sink.push('partial',identity.jobId); await assert.rejects(sink.flush(),{code:'EIO'});
  await assert.rejects(pending,{code:'EIO'}); await assert.rejects(sink.finalize('partial'),{code:'EIO'});
  assert.equal(sink.snapshot().partial,true);
});

test('final-only provider output is persisted as fragments before its final marker',async()=>{
  const events=[];const sink=createOutputSink({...identity,persist:async(event)=>{events.push(event);return receipt()}});
  await sink.finalize('final only',{complete:true});
  assert.equal(events[0].kind,'chunk');assert.equal(events[0].fragments[0].text,'final only');assert.equal(events.at(-1).kind,'turn-final');
});

test('a failed final-only fragment cannot produce a final or an unhandled rejection', async () => {
  const events = [];
  const sink = createOutputSink({ ...identity, persist: async event => {
    events.push(event.kind);
    throw Object.assign(new Error('journal unavailable'), { code: 'STORE_FAILED' });
  } });
  await assert.rejects(sink.finalize('final only', { complete: true }), { code: 'STORE_FAILED' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['chunk']);
  assert.equal(sink.snapshot().partial, true);
  assert.equal(sink.snapshot().failureCode, 'STORE_FAILED');
});

test('finalization seals the prompt before awaiting the final record', async () => {
  let releaseFinal, finalStarted;
  const started = new Promise(resolve => { finalStarted = resolve; });
  const blocked = new Promise(resolve => { releaseFinal = resolve; });
  const events = [];
  const sink = createOutputSink({ ...identity, persist: async event => {
    events.push(event);
    if (event.kind === 'turn-final') { finalStarted(); await blocked; }
    return receipt();
  } });
  const pending = sink.push('before', identity.jobId);
  await sink.flush(); await pending;
  const final = sink.finalize('before', { complete: true });
  await started;
  let lateCode = null, latePromise = null;
  try { latePromise = sink.push('late', identity.jobId); } catch (error) { lateCode = error.code; }
  releaseFinal();
  const finalCode = await final.then(() => null, error => error.code);
  if (latePromise) { await sink.flush(); await latePromise; }
  assert.equal(lateCode, 'OUTPUT_CLOSED');
  assert.equal(finalCode, 'OUTPUT_LATE');
  assert.equal(sink.snapshot().lateOutput, true);
  assert.equal(events.filter(event => event.kind === 'chunk').length, 1);
});

test('a host-reported late frame invalidates only its exact sink', async () => {
  const sink = createOutputSink({ ...identity, persist: async () => receipt() });
  assert.throws(() => sink.noteLateOutput('another-job'), { code: 'OUTPUT_IDENTITY_MISMATCH' });
  assert.equal(sink.snapshot().lateOutput, false);
  const pending = sink.push('before', identity.jobId);
  await sink.flush(); await pending;
  sink.noteLateOutput(identity.jobId);
  await assert.rejects(sink.finalize('before', { complete: true }), { code: 'OUTPUT_LATE' });
  assert.equal(sink.snapshot().partial, true);
});

test('backpressured output holds the final while preserving accepted fragments', async () => {
  const events = [];
  let enterWrite, releaseWrite;
  const entered = new Promise(resolve => { enterWrite = resolve; });
  const held = new Promise(resolve => { releaseWrite = resolve; });
  const sink = createOutputSink({ ...identity, maxPendingBytes: 1024, persist: async event => {
    events.push(event);
    enterWrite(); await held;
    return receipt();
  } });
  const accepted = 'a'.repeat(450);
  const pending = sink.push(accepted, identity.jobId);
  const flush = assert.rejects(sink.flush(), { code: 'OUTPUT_BACKPRESSURE' });
  await entered;
  // Either callback fits alone. The first still counts while in flight.
  assert.throws(() => sink.push('b'.repeat(450), identity.jobId), { code: 'OUTPUT_BACKPRESSURE' });
  const final = sink.finalize(accepted, { complete: true });
  releaseWrite();
  const finalCode = await final.then(() => null, error => error.code);
  await Promise.all([pending, flush]);
  assert.equal(finalCode, 'OUTPUT_BACKPRESSURE');
  assert.equal(events.filter(event => event.kind === 'chunk').length, 1);
  assert.equal(events.some(event => event.kind === 'turn-final'), false);
});

test('output cursors advance only after a durable acknowledgement', async () => {
  let releaseChunk, chunkStarted;
  const started = new Promise(resolve => { chunkStarted = resolve; });
  const blocked = new Promise(resolve => { releaseChunk = resolve; });
  const sink = createOutputSink({ ...identity, persist: async event => {
    if (event.kind === 'chunk') { chunkStarted(); await blocked; }
    return receipt();
  } });
  const pending = sink.push('one', identity.jobId);
  const flushing = sink.flush();
  await started;
  const during = sink.snapshot();
  releaseChunk(); await flushing; await pending;
  const after = sink.snapshot();
  assert.deepEqual([during.acceptedThrough, during.flushedThrough], [1, 0]);
  assert.ok(during.pendingWrites > 0);
  assert.deepEqual([after.acceptedThrough, after.flushedThrough, after.pendingWrites], [1, 1, 0]);
  await sink.finalize('one', { complete: true });
  const final = sink.snapshot();
  assert.equal(final.terminalDurable, true);
  assert.equal(final.authoritative, false);
  assert.equal(Object.hasOwn(final, 'classified'), false);
});

test('flush does not acknowledge output accepted while a previous batch is pending', async () => {
  let begin, release;
  const started = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let writes = 0;
  const sink = createOutputSink({ ...identity, persist: async () => {
    if (++writes === 1) { begin(); await held; }
    return receipt();
  } });
  const first = sink.push('one', identity.jobId);
  const flushing = sink.flush();
  await started;
  const second = sink.push('two', identity.jobId);
  release();
  const result = await flushing.then(() => null, error => error.code);
  await sink.flush(); await Promise.all([first, second]);
  assert.equal(result, 'OUTPUT_PENDING');
  assert.deepEqual([sink.snapshot().acceptedThrough, sink.snapshot().flushedThrough], [2, 2]);
});

test('a resolved persistence callback without a durable acknowledgement cannot advance the cursor', async () => {
  const sink = createOutputSink({ ...identity, persist: async () => undefined });
  const pending = sink.push('one', identity.jobId);
  await assert.rejects(sink.flush(), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  await assert.rejects(pending, { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  await assert.rejects(sink.finalize('one', { complete: true }), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  const observed = sink.snapshot();
  assert.deepEqual([observed.acceptedThrough, observed.flushedThrough], [1, 0]);
  assert.equal(observed.durabilityGap, true);
  assert.equal(observed.terminalDurable, false);
});

test('a bare durability claim without a journal position cannot confirm chunks or final output', async t => {
  for (const missing of ['chunk', 'turn-final']) await t.test(missing, async () => {
    const sink = createOutputSink({ ...identity, persist: async event => event.kind === missing
      ? { durable: true } : { durable: true, seq: 1, hash: 'a'.repeat(64) } });
    const pending = sink.push('one', identity.jobId); pending.catch(() => {});
    if (missing === 'chunk') {
      await assert.rejects(sink.flush(), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
      await assert.rejects(pending, { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
      assert.equal(sink.snapshot().flushedThrough, 0);
    } else {
      await sink.flush(); await pending;
      await assert.rejects(sink.finalize('one', { complete: true }), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
      assert.equal(sink.snapshot().terminalDurable, false);
    }
  });
});

test('malformed journal positions cannot advance the output cursor', async () => {
  for (const invalid of [
    { durable: true, seq: 0, hash: 'a'.repeat(64) },
    { durable: true, seq: 1.5, hash: 'a'.repeat(64) },
    { durable: true, seq: 1, hash: 'A'.repeat(64) },
    { durable: true, seq: 1, hash: 'a'.repeat(64) + '\n' },
  ]) {
    const sink = createOutputSink({ ...identity, persist: async () => invalid });
    const pending = sink.push('one', identity.jobId); pending.catch(() => {});
    await assert.rejects(sink.flush(), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
    await assert.rejects(pending, { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
    assert.equal(sink.snapshot().flushedThrough, 0);
  }
});

test('a missing chunk acknowledgement fails both flush and the producer callback', async () => {
  const sink = createOutputSink({ ...identity, persist: async () => undefined });
  const pending = sink.push('unconfirmed', identity.jobId);
  await assert.rejects(sink.flush(), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  await assert.rejects(pending, { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  assert.equal(sink.snapshot().durabilityGap, true);
});

test('missing durable acknowledgements prevent finalization success', async () => {
  const missingChunk = createOutputSink({ ...identity, persist: async event =>
    event.kind === 'chunk' ? undefined : receipt() });
  const pending = missingChunk.push('one', identity.jobId);
  await assert.rejects(missingChunk.flush(), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  await assert.rejects(pending, { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  await assert.rejects(missingChunk.finalize('one', { complete: true }), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  assert.equal(missingChunk.snapshot().partial, true);

  const missingFinal = createOutputSink({ ...identity, persist: async event =>
    event.kind === 'turn-final' ? undefined : receipt() });
  const second = missingFinal.push('two', identity.jobId); await missingFinal.flush(); await second;
  await assert.rejects(missingFinal.finalize('two', { complete: true }), { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  assert.equal(missingFinal.snapshot().partial, true);
});

test('a later durable batch cannot hide an earlier acknowledgement gap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let writes = 0, begin, release;
  const started = new Promise(resolve => { begin = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const sink = createOutputSink({ ...identity, persist: async () => {
    if (++writes === 1) { begin(); await held; return undefined; }
    return receipt();
  } });
  const first = sink.push('one', identity.jobId); const firstFlush = sink.flush(); await started;
  const second = sink.push('two', identity.jobId); const secondFlush = sink.flush();
  const deferred = sink.push('three', identity.jobId);
  t.mock.timers.tick(250);
  const outcomes = [firstFlush, first, secondFlush, second, deferred];
  for (const promise of outcomes) promise.catch(() => {});
  release();
  for (const promise of outcomes)
    await assert.rejects(promise, { code: 'OUTPUT_DURABILITY_UNCONFIRMED' });
  assert.equal(writes, 1, 'a later batch cannot pass an unacknowledged prefix');
  const observed = sink.snapshot();
  assert.deepEqual([observed.acceptedThrough, observed.flushedThrough], [3, 0]);
  assert.equal(observed.durabilityGap, true);
  assert.equal(observed.authoritative, false);
});

test('real journal acknowledgements advance contiguous cursors and survive reopen', async t => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-output-sink-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const { childId, messageId } = await store.create({ parentTaskId: 'parent', agentKind: 'codex-acp',
    targetMode: 'read-only', target: '/workspace', actor: 'codex', text: 'Investigate' });
  const sink = createOutputSink({ childId, promptMessageId: messageId, jobId: 'core:job-1',
    persist: event => store.appendEvidence(event) });
  const first = sink.push('one', 'core:job-1'); const second = sink.push('😀two', 'core:job-1');
  await sink.flush(); await Promise.all([first, second]);
  assert.deepEqual([sink.snapshot().acceptedThrough, sink.snapshot().flushedThrough], [2, 2]);
  await sink.finalize('one😀two', { complete: true });
  assert.equal(sink.snapshot().terminalDurable, true);
  const reopened = createChildTaskStore({ rootDir });
  const frames = (await reopened.readHistory({ childId })).entries.map(frame => frame.body);
  const chunkFrames = frames.filter(frame => frame.kind === 'chunk');
  assert.equal(chunkFrames.length, 1, 'adjacent updates share one durable journal record');
  const chunks = chunkFrames.flatMap(frame => frame.fragments);
  assert.deepEqual(chunks.map(fragment => fragment.ordinal), [0, 1]);
  assert.equal(chunks.map(fragment => fragment.text).join(''), 'one😀two');
  assert.equal(frames.filter(frame => frame.kind === 'turn-final').length, 1);
  assert.equal((await reopened.read({ childId })).child.durableOutput.partial, false);
});

test('the live tail waits for durable acknowledgement and respects an older store snapshot', async () => {
  let release, started, notifications = 0;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const sink = createOutputSink({ ...identity, flushIntervalMs: 60_000,
    onDurableProgress: () => { notifications += 1; },
    persist: async event => { if (event.kind === 'chunk') { started(); await held; } return receipt(); } });
  const pending = sink.push('durable text', identity.jobId);
  const flushing = sink.flush();
  await entered;
  assert.deepEqual(sink.tailSince(0, 4096), { ordinal: 0, text: '', bytes: 0, truncated: false });
  assert.equal(notifications, 0);
  release();
  await Promise.all([pending, flushing]);
  assert.equal(notifications, 1);
  assert.equal(sink.tailSince(0, 4096).text, 'durable text');
  assert.deepEqual(sink.tailSince(0, 4096, 0), { ordinal: 0, text: '', bytes: 0, truncated: false },
    'an older durable snapshot must not expose a newer sink tail');
});

test('the bounded tail serves only what the caller has not seen and reports a cut', async () => {
  const sink = createOutputSink({ ...identity, persist: async () => receipt() });
  await Promise.all([sink.push('alpha', identity.jobId), sink.push('beta', identity.jobId)]);
  const first = sink.tailSince(0, 4096);
  assert.equal(first.text, 'alphabeta');
  assert.equal(first.bytes, 9);
  assert.equal(first.ordinal, 2, 'the ordinal is the next fragment to ask for');
  assert.equal(first.truncated, false);
  // A caller that passes the served ordinal back receives only what is new.
  const second = sink.tailSince(first.ordinal, 4096);
  assert.equal(second.text, '');
  assert.equal(second.ordinal, 2);
  assert.equal(second.truncated, false);
  await sink.push('gamma', identity.jobId);
  const third = sink.tailSince(first.ordinal, 4096);
  assert.equal(third.text, 'gamma');
  assert.equal(third.ordinal, 3);
});

test('the bounded tail reports a trimmed prefix even when the remaining fragment fits', async () => {
  const sink = createOutputSink({ ...identity, persist: async () => receipt() });
  await sink.push('😀'.repeat(4000), identity.jobId);
  const tail = sink.tailSince(0, 8192);
  assert.equal(tail.bytes, 8192);
  assert.equal(tail.ordinal, 1);
  assert.equal(tail.truncated, true);
});

test('the bounded tail cuts on a character boundary and never exceeds its budget', async () => {
  const sink = createOutputSink({ ...identity, persist: async () => receipt() });
  await sink.push('😀'.repeat(64), identity.jobId);
  const cut = sink.tailSince(0, 10);
  assert.ok(cut.bytes <= 10, `tail carried ${cut.bytes} bytes`);
  assert.equal(cut.truncated, true, 'a cut tail must say so');
  assert.match(cut.text, /^😀+$/u, 'the cut keeps whole characters');
  assert.equal(Buffer.byteLength(cut.text), cut.bytes);
});

test('the bounded tail reports a gap once the baseline has left the window', async () => {
  const sink = createOutputSink({ ...identity, persist: async () => receipt() });
  await Promise.all(Array.from({ length: 40 }, () => sink.push('x'.repeat(512), identity.jobId)));
  const tail = sink.tailSince(0, 4096);
  assert.ok(tail.bytes <= 4096);
  assert.equal(tail.truncated, true, 'a window that lost its baseline must say so');
});

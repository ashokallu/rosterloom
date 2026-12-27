import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createChildJournal, digest, journalQueueDepth, journalWriterLockBusy, withJournalLock, withJournalSharedLock } from './child-task-journal.mjs';
const moduleURL = new URL('./child-task-journal.mjs', import.meta.url).href;
async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-journal-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  return { rootDir, childId: 'ct_test' };
}
function child(code, args = [], { stdin = 'ignore' } = {}) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: [stdin, 'pipe', 'pipe'] });
  let out = '', err = '';
  proc.stdout.on('data', (value) => { out += value; });
  proc.stderr.on('data', (value) => { err += value; });
  return { proc, done: new Promise((resolve, reject) => {
    proc.on('error', reject); proc.on('close', (exit, signal) => resolve({ exit, signal, out, err }));
  }) };
}
test('a callback created under a completed lock reacquires instead of reusing stale ownership', async t => {
  const { rootDir } = await fixture(t);
  let trigger, releaseBlocker, announce, later, settled = false;
  const wait = new Promise(resolve => { trigger = resolve; });
  const blocked = new Promise(resolve => { releaseBlocker = resolve; });
  const entered = new Promise(resolve => { announce = resolve; });
  t.after(() => releaseBlocker());
  await withJournalLock(rootDir, async () => {
    later = wait.then(() => withJournalLock(rootDir, async () => 'reacquired'))
      .then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
  });
  const blocker = withJournalLock(rootDir, async () => { announce(); await blocked; });
  await entered;
  try {
    trigger();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(settled, false, 'the stale callback must wait for the current lock owner');
  } finally { releaseBlocker(); await blocker; }
  assert.deepEqual(await later, { value: 'reacquired' });
});
test('a detached nested operation keeps its parent lock until it settles', async t => {
  const { rootDir } = await fixture(t);
  let announce, resume, nested, outerSettled = false, blockerEntered = false;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { resume = resolve; });
  t.after(() => resume());
  const outer = withJournalLock(rootDir, async () => {
    nested = withJournalLock(rootDir, async () => { announce(); await blocked; });
    nested.catch(() => {});
    await entered;
  }).then(() => { outerSettled = true; });
  await entered;
  const blocker = withJournalLock(rootDir, async () => { blockerEntered = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(outerSettled, false, 'the parent must retain its lock for nested work');
    assert.equal(blockerEntered, false, 'another owner must wait for nested work');
  } finally {
    resume();
    await Promise.allSettled([outer, nested, blocker]);
  }
  assert.equal(blockerEntered, true);
});

test('a bounded lock wait gives up instead of queueing behind the lock holder', async t => {
  const { rootDir } = await fixture(t);
  let announce, release, timer;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  // The holder releases on its own, so a wait that ignores its budget fails
  // the test instead of hanging it.
  t.after(() => { clearTimeout(timer); release(); });
  timer = setTimeout(release, 800);
  const holder = withJournalLock(rootDir, async () => { announce(); await blocked; });
  await entered;
  assert.equal(journalQueueDepth(rootDir), 1, 'the holder occupies the root queue');
  let ran = false;
  const startedAt = Date.now();
  await assert.rejects(withJournalLock(rootDir, async () => { ran = true; }, { waitMs: 50 }),
    { code: 'STORE_BUSY' });
  assert.equal(ran, false, 'the operation must not run once the wait expired');
  assert.ok(Date.now() - startedAt < 300, 'the bounded wait returns before the holder finishes');
  await holder;
});

test('the writer-lock fence reports a held exclusive lock', async t => {
  const { rootDir } = await fixture(t);
  assert.equal(await journalWriterLockBusy(rootDir), true, 'missing lock evidence fails closed');
  await withJournalLock(rootDir, async () => {});
  assert.equal(await journalWriterLockBusy(rootDir), false);
  let announce, release, timer;
  const entered = new Promise(resolve => { announce = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  t.after(() => { clearTimeout(timer); release(); });
  timer = setTimeout(release, 800);
  const holder = withJournalLock(rootDir, async () => { announce(); await blocked; });
  await entered;
  assert.equal(await journalWriterLockBusy(rootDir), true);
  release();
  await holder;
  assert.equal(await journalWriterLockBusy(rootDir), false);
});

test('a shared fence in another process blocks a writer until it is released', async t => {
  const { rootDir } = await fixture(t);
  await withJournalLock(rootDir, () => {});
  const reader = child(`
    import { withJournalSharedLock } from ${JSON.stringify(moduleURL)};
    const [, root] = process.argv;
    await withJournalSharedLock(root, async () => {
      const released = new Promise(resolve => process.stdin.once('end', resolve));
      process.stdin.resume();
      process.stdout.write('FENCE_HELD\\n');
      await released;
    });
  `, [rootDir], { stdin: 'pipe' });
  const input = reader.proc.stdin;
  const output = createInterface({ input: reader.proc.stdout });
  const terminateReader = () => reader.proc.kill();
  t.signal.addEventListener('abort', terminateReader, { once: true });

  try {
    const readiness = await Promise.race([
      output[Symbol.asyncIterator]().next(),
      reader.done.then(() => ({ done: true })),
    ]);
    assert.equal(readiness.value, 'FENCE_HELD', 'Reader must acquire its shared fence before contention is tested');
    assert.equal(await withJournalSharedLock(rootDir, () => true), true);

    const contender = spawnSync('/usr/bin/flock', ['--nonblock', '--conflict-exit-code', '75',
      path.join(rootDir, 'writer.lock'), '/bin/true'], { timeout: 2000 });
    assert.equal(contender.status, 75, 'The kernel must exclude another process from the writer lock');

    let expiredWriterEntered = false;
    await assert.rejects(withJournalLock(rootDir, () => { expiredWriterEntered = true; }, { waitMs: 50 }),
      { code: 'STORE_BUSY' });
    assert.equal(expiredWriterEntered, false);

    const writer = withJournalLock(rootDir, () => true);
    input.end();
    const [readerResult, writerEntered] = await Promise.all([reader.done, writer]);
    assert.equal(readerResult.exit, 0);
    assert.equal(writerEntered, true);
    assert.equal(expiredWriterEntered, false, 'The expired writer must stay out after the fence is released');
  } finally {
    output.close();
    if (!input.destroyed && !input.writableEnded) input.end();
    await reader.done;
    t.signal.removeEventListener('abort', terminateReader);
  }
});

test('a replaced writer lock is treated as busy', async t => {
  const { rootDir } = await fixture(t);
  await withJournalLock(rootDir, async () => {});
  await assert.rejects(withJournalLock(rootDir, async () => {
    const lock = path.join(rootDir, 'writer.lock');
    await fs.rename(lock, path.join(rootDir, 'writer.lock-original'));
    await fs.writeFile(lock, '', { mode: 0o600 });
    assert.equal(await journalWriterLockBusy(rootDir), true, 'the replacement lock has no durable writer identity');
  }), { code: 'STORE_CORRUPT' });
});

test('immutable journal survives reopen, sharding and byte/count pagination', async (t) => {
  const options = await fixture(t); const journal = createChildJournal(options);
  for (let i = 0; i < 258; i++) await journal.append({ kind: 'message', id: `m${i}`, text: `value-${i}` });
  const reopened = createChildJournal(options);
  assert.equal((await reopened.recover()).seq, 258);
  const seen = [];
  let beforeSeq;
  do {
    const page = await reopened.readPage({ beforeSeq, limit: 17, maxBytes: 2048 });
    assert.ok(page.bytes <= 2048); assert.ok(page.entries.length <= 17);
    seen.unshift(...page.entries.map((entry) => entry.body.text));
    beforeSeq = page.nextBeforeSeq;
  } while (beforeSeq !== null);
  assert.deepEqual(seen, Array.from({ length: 258 }, (_, i) => `value-${i}`));
  assert.equal((await reopened.readEntry(1)).prev, '0'.repeat(64));
  assert.equal((await fs.stat(path.join(options.rootDir, 'history/ct_test/000001/000000000257.json'))).mode & 0o777, 0o600);
  await assert.rejects(reopened.readPage({ maxBytes: 1 }), { code: 'PAGE_TOO_SMALL' });
  await assert.rejects(reopened.append({ text: 'x'.repeat(2 * 1024 * 1024) }), { code: 'FRAME_TOO_LARGE' });
});
test('a history page proves its shard directory once instead of once per frame', async (t) => {
  const options = await fixture(t); const journal = createChildJournal(options);
  for (let i = 0; i < 40; i++) await journal.append({ kind: 'message', id: `m${i}`, text: `value-${i}` });
  const reader = createChildJournal(options);
  const originalRealpath = fs.realpath;
  const historyRoot = path.join(options.rootDir, 'history') + path.sep;
  let pathResolutions = 0;
  fs.realpath = async function (target, ...rest) {
    if (typeof target === 'string' && target.startsWith(historyRoot)) pathResolutions += 1;
    return originalRealpath.call(this, target, ...rest);
  };
  try {
    const page = await reader.readPage({ limit: 32 });
    assert.equal(page.entries.length, 32);
  } finally { fs.realpath = originalRealpath; }
  assert.ok(pathResolutions <= 2, `the page resolved its shard directory ${pathResolutions} times`);
});

test('a replaced shard or ancestor directory is detected on the next read', async (t) => {
  const options = await fixture(t); const journal = createChildJournal(options);
  for (let i = 0; i < 10; i++) await journal.append({ text: `value-${i}` });
  const reader = createChildJournal(options);
  assert.equal((await reader.readPage({ limit: 10 })).entries.length, 10);
  const childDir = path.join(options.rootDir, 'history', options.childId);
  const copyDir = path.join(options.rootDir, 'history', `${options.childId}-copy`);
  await fs.cp(childDir, copyDir, { recursive: true });
  await fs.rm(childDir, { recursive: true, force: true });
  await fs.symlink(copyDir, childDir, 'dir');
  await assert.rejects(reader.readPage({ limit: 10 }), (error) => error.code === 'INVALID_ROOT' || error.code === 'STORE_CORRUPT');
});

test('a moved ancestor re-linked by a symlink is detected on the next read', async (t) => {
  const options = await fixture(t); const journal = createChildJournal(options);
  for (let i = 0; i < 10; i++) await journal.append({ text: `value-${i}` });
  const reader = createChildJournal(options);
  assert.equal((await reader.readPage({ limit: 10 })).entries.length, 10);
  const childDir = path.join(options.rootDir, 'history', options.childId);
  const movedDir = path.join(options.rootDir, 'history', `${options.childId}-moved`);
  await fs.rename(childDir, movedDir);
  await fs.symlink(movedDir, childDir, 'dir');
  await assert.rejects(reader.readPage({ limit: 10 }), (error) => error.code === 'INVALID_ROOT' || error.code === 'STORE_CORRUPT');
});
test('committed corruption and missing frames fence without erasure', async (t) => {
  const options = await fixture(t); const journal = createChildJournal(options);
  await journal.append({ text: 'first' }); await journal.append({ text: 'second' });
  const file = path.join(options.rootDir, 'history/ct_test/000000/000000000001.json');
  const original = await fs.readFile(file);
  await fs.writeFile(file, original.toString().replace('first', 'wrong'));
  await assert.rejects(createChildJournal(options).recover(), { code: 'STORE_CORRUPT' });
  assert.match(await fs.readFile(file, 'utf8'), /wrong/);
  await fs.unlink(file);
  await assert.rejects(createChildJournal(options).recover(), { code: 'STORE_CORRUPT' });
});
test('faults before and after publication retain acknowledged prefix and poison writer', async (t) => {
  for (const point of ['written', 'file-synced', 'published', 'directory-synced']) {
    const options = await fixture(t); await createChildJournal(options).append({ text: 'acknowledged' });
    const faulty = createChildJournal({ ...options, fault: async (at) => {
      if (at === point) throw Object.assign(new Error('disk fault'), { code: 'EIO' });
    } });
    await assert.rejects(faulty.append({ text: 'unacknowledged' }), { code: 'EIO' });
    await assert.rejects(faulty.append({ text: 'never' }), { code: 'WRITER_POISONED' });
    const reopened = createChildJournal(options); const page = await reopened.readPage();
    assert.equal(page.entries[0].body.text, 'acknowledged');
    assert.equal(page.entries.length, ['published', 'directory-synced'].includes(point) ? 2 : 1);
    await reopened.append({ text: 'after-recovery' });
  }
});

test('a failed recovery keeps the writer held until the verified head is durable', async t => {
  const options = await fixture(t); let failure = null;
  const journal = createChildJournal({ ...options, fault: async at => {
    if (at === failure) { failure = null; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
  } });
  await journal.append({ text: 'acknowledged' });
  failure = 'published';
  await assert.rejects(journal.append({ text: 'uncertain' }), { code: 'ENOSPC' });
  failure = 'recovery-before-head';
  await assert.rejects(journal.recover(), { code: 'ENOSPC' });
  await assert.rejects(journal.head(), { code: 'WRITER_POISONED' });
  assert.equal((await journal.recover()).seq, 2);
  assert.equal((await journal.head()).seq, 2);
});
test('SIGKILL at publish boundaries releases lock and never loses an acknowledged frame', async (t) => {
  for (const point of ['written', 'file-synced', 'published', 'directory-synced']) {
    const options = await fixture(t); await createChildJournal(options).append({ text: 'acknowledged' });
    const run = child(`import {createChildJournal} from ${JSON.stringify(moduleURL)};
      const j=createChildJournal({...JSON.parse(process.argv[1]),fault:async(at)=>{if(at===process.argv[2])process.kill(process.pid,'SIGKILL')}});
      await j.append({text:'unacknowledged'});`, [JSON.stringify(options), point]);
    const result = await run.done; assert.equal(result.signal, 'SIGKILL', result.err);
    const reopened = createChildJournal(options); await reopened.append({ text: 'new' });
    const page = await reopened.readPage(); assert.equal(page.entries[0].body.text, 'acknowledged');
    assert.equal(page.entries.at(-1).body.text, 'new');
  }
});
test('two processes serialize appends through an inherited flock descriptor', async (t) => {
  const options = await fixture(t);
  const code = `import {createChildJournal} from ${JSON.stringify(moduleURL)};
    const j=createChildJournal(JSON.parse(process.argv[1]));for(let i=0;i<12;i++)await j.append({writer:process.pid,i});`;
  const results = await Promise.all([child(code, [JSON.stringify(options)]).done, child(code, [JSON.stringify(options)]).done]);
  for (const result of results) assert.equal(result.exit, 0, result.err);
  assert.equal((await createChildJournal(options).recover()).seq, 24);
});

test('a replaced journal lock cannot admit a competing process while the old lock is held', async t => {
  const { rootDir } = await fixture(t);
  const lock = path.join(rootDir, 'writer.lock');
  await assert.rejects(withJournalLock(rootDir, async () => {
    await fs.rename(lock, path.join(rootDir, 'writer.lock-original'));
    await fs.writeFile(lock, '', { mode: 0o600 });
    const run = child(`import {withJournalLock} from ${JSON.stringify(moduleURL)};
      try { await withJournalLock(process.argv[1], async()=>process.stdout.write('entered')); }
      catch(error) { process.stdout.write(error.code ?? 'unknown'); }`, [rootDir]);
    const result = await run.done;
    assert.equal(result.exit, 0, result.err);
    assert.equal(result.out, 'STORE_CORRUPT', 'replacement lock must not admit another transaction');
  }), { code: 'STORE_CORRUPT' });
});

test('replacing both local lock records remains an unsupported same-UID case', async t => {
  const { rootDir } = await fixture(t);
  await assert.rejects(withJournalLock(rootDir, async () => {
    await fs.rename(path.join(rootDir, 'writer.lock'), path.join(rootDir, 'old-lock'));
    await fs.unlink(path.join(rootDir, 'writer.lock.identity.json'));
    const run = child(`import {withJournalLock} from ${JSON.stringify(moduleURL)};
      try { await withJournalLock(process.argv[1], async()=>process.stdout.write('entered')); }
      catch(error) { process.stdout.write(error.code ?? 'unknown'); }`, [rootDir]);
    const result = await run.done;
    assert.equal(result.exit, 0, result.err);
    assert.equal(result.out, 'entered', 'without an external anchor this resembles initial creation');
  }), { code: 'STORE_CORRUPT' });
});

test('journal locks refuse shared or writable lock files', async t => {
  const { rootDir } = await fixture(t);
  await withJournalLock(rootDir, async () => {});
  const lock = path.join(rootDir, 'writer.lock');
  await fs.chmod(lock, 0o666);
  await assert.rejects(withJournalLock(rootDir, async () => {}), { code: 'INVALID_ROOT' });
  await fs.chmod(lock, 0o600);
  await fs.link(lock, path.join(rootDir, 'lock-alias'));
  await assert.rejects(withJournalLock(rootDir, async () => {}), { code: 'INVALID_ROOT' });
});

test('a legacy empty lock is initialized without replacing its inode', async t => {
  const { rootDir } = await fixture(t);
  const lock = path.join(rootDir, 'writer.lock');
  await fs.writeFile(lock, '', { mode: 0o600 });
  const before = await fs.stat(lock, { bigint: true });
  await withJournalLock(rootDir, async () => {});
  const after = await fs.stat(lock, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.dev, before.dev);
  assert.equal(await fs.readFile(lock, 'utf8'), 'ACP-JOURNAL-LOCK/1\n');
  await fs.truncate(lock, 0); // Interrupted initialization after publishing the identity.
  await withJournalLock(rootDir, async () => {});
  assert.equal(await fs.readFile(lock, 'utf8'), 'ACP-JOURNAL-LOCK/1\n');
});

test('missing, changed, or shared lock identity records prevent entry', async t => {
  for (const damage of ['missing', 'changed', 'shared']) {
    const { rootDir } = await fixture(t);
    await withJournalLock(rootDir, async () => {});
    const identity = path.join(rootDir, 'writer.lock.identity.json');
    if (damage === 'missing') await fs.unlink(identity);
    if (damage === 'changed') await fs.writeFile(identity, 'wrong\n');
    if (damage === 'shared') await fs.link(identity, path.join(rootDir, 'identity-alias'));
    let entered = false;
    await assert.rejects(withJournalLock(rootDir, async () => { entered = true; }), {
      code: damage === 'shared' ? 'INVALID_ROOT' : 'STORE_CORRUPT',
    });
    assert.equal(entered, false, damage);
  }
});

for (const damage of ['identity', 'root-initial', 'root-recheck']) {
  test(`a disappearing ${damage} during validation is reported as corruption`, async t => {
    const { rootDir } = await fixture(t);
    await withJournalLock(rootDir, async () => {});
    const method = damage === 'identity' ? 'lstat' : 'realpath';
    const original = fs[method];
    let rootReads = 0, injected = false, entered = false;
    fs[method] = async (name, ...args) => {
      const target = String(name);
      const match = damage === 'identity'
        ? target.endsWith('/writer.lock.identity.json')
        : target === rootDir && ++rootReads === (damage === 'root-initial' ? 1 : 2);
      if (!injected && match) {
        injected = true;
        throw Object.assign(new Error('disappeared during inspection'), { code: 'ENOENT' });
      }
      return original(name, ...args);
    };
    try {
      await assert.rejects(withJournalLock(rootDir, async () => { entered = true; }), { code: 'STORE_CORRUPT' });
      assert.equal(injected, true, damage);
      assert.equal(entered, false, damage);
    } finally { fs[method] = original; }
  });
}

test('identity changes between descriptor read and pathname inspection prevent entry', async t => {
  const { rootDir } = await fixture(t);
  await withJournalLock(rootDir, async () => {});
  const original = fs.lstat;
  let identityReads = 0, injected = false, entered = false;
  fs.lstat = async (name, ...args) => {
    if (String(name).endsWith('/writer.lock.identity.json') && ++identityReads === 2) {
      await fs.writeFile(name, 'changed during validation\n');
      injected = true;
    }
    return original(name, ...args);
  };
  try {
    await assert.rejects(withJournalLock(rootDir, async () => { entered = true; }), { code: 'STORE_CORRUPT' });
    assert.equal(injected, true);
    assert.equal(entered, false, 'operation entered after the identity had changed');
  } finally { fs.lstat = original; }
});

test('nested transactions recheck lock identity instead of bypassing it', async t => {
  const { rootDir } = await fixture(t);
  await assert.rejects(withJournalLock(rootDir, async () => {
    await assert.rejects(withJournalLock(rootDir, async () => {
      await fs.rename(path.join(rootDir, 'writer.lock'), path.join(rootDir, 'old-lock'));
      await fs.writeFile(path.join(rootDir, 'writer.lock'), '', { mode: 0o600 });
    }), { code: 'STORE_CORRUPT' });
  }), { code: 'STORE_CORRUPT' });
});

test('artifact content verifies length and digest; unsafe roots are refused', async (t) => {
  const options = await fixture(t); const journal = createChildJournal(options);
  const content = Buffer.from('large-output-'.repeat(8000));
  const ref = await journal.putArtifact(content);
  assert.equal(ref.sha256, digest(content)); assert.deepEqual(await journal.readArtifact(ref), content);
  assert.deepEqual(await journal.putArtifact(content), ref);
  await assert.rejects(journal.readArtifact({ ...ref, bytes: ref.bytes + 1 }), { code: 'ARTIFACT_CORRUPT' });
  await fs.writeFile(path.join(options.rootDir, 'artifacts/ct_test', ref.sha256), 'bad');
  await assert.rejects(journal.readArtifact(ref), { code: 'ARTIFACT_CORRUPT' });
  const link = path.join(options.rootDir, 'link'); await fs.symlink(options.rootDir, link);
  await assert.rejects(withJournalLock(link, async () => {}), { code: 'INVALID_ROOT' });
});
test('readEntry verifies a warm tip and its predecessor once per lock', async (t) => {
  const options = await fixture(t);
  const journal = createChildJournal(options);
  await journal.append({ value: 1 });
  const ack = await journal.append({ value: 2 });
  let frames;
  const tip = await withJournalLock(options.rootDir, () => journal.readEntry(ack.seq), {
    onTiming: timing => { frames = timing.frames; },
  });
  assert.equal(frames, 2);
  assert.equal(tip.hash, ack.hash);
  assert.equal(tip.body.value, 2);
  assert.equal(Object.hasOwn(await journal.head(), 'tip'), false);

  // A different writer advances the head between leases. Recover before reading.
  const next = await createChildJournal(options).append({ value: 3 });
  assert.equal((await journal.readEntry(next.seq)).hash, next.hash);
  assert.equal((await journal.readEntry(ack.seq)).hash, ack.hash);
});

for (const [description, changed, requested, message] of [
  ['a rehashed tip that disagrees with the observed head', 3, 3, /Previously observed journal head changed/],
  ['a rehashed predecessor of a historical entry', 1, 2, /Journal chain mismatch/],
]) {
  test('readEntry rejects ' + description, async (t) => {
    const options = await fixture(t);
    const journal = createChildJournal(options);
    for (const value of [1, 2, 3]) await journal.append({ value });
    const file = path.join(options.rootDir, 'history', options.childId, '000000',
      String(changed).padStart(12, '0') + '.json');
    const payload = JSON.parse(await fs.readFile(file, 'utf8'));
    delete payload.hash;
    payload.body.value = 0;
    await fs.writeFile(file, JSON.stringify({ ...payload, hash: digest(JSON.stringify(payload)) }));
    await assert.rejects(journal.readEntry(requested), { code: 'STORE_CORRUPT', message });
  });
}

test('paged reads reject a recomputed middle-frame hash with broken linkage', async (t) => {
  const options=await fixture(t);const journal=createChildJournal(options);
  await journal.append({text:'one'});await journal.append({text:'two'});await journal.append({text:'three'});
  const file=path.join(options.rootDir,'history/ct_test/000000/000000000002.json');
  const {hash,...payload}=JSON.parse(await fs.readFile(file,'utf8'));payload.body.text='changed';
  await fs.writeFile(file,JSON.stringify({...payload,hash:digest(JSON.stringify(payload))}));
  await assert.rejects(createChildJournal(options).readEntry(2),{code:'STORE_CORRUPT'});
  await assert.rejects(createChildJournal(options).readPage(),{code:'STORE_CORRUPT'});
});

for (const boundary of ['previous', 'next', 'inside']) {
  test(`paged reads reject a recomputed break at the ${boundary} boundary`, async t => {
    const options = await fixture(t), journal = createChildJournal(options);
    for (let i = 1; i <= 5; i++) await journal.append({ text: `entry-${i}` });
    // The requested page contains entries 2 and 3, bounded by 1 and 4.
    const seq = boundary === 'previous' ? 1 : boundary === 'next' ? 4 : 3;
    const file = path.join(options.rootDir, 'history', options.childId, '000000',
      `${String(seq).padStart(12, '0')}.json`);
    const { hash, ...frame } = JSON.parse(await fs.readFile(file, 'utf8'));
    if (boundary === 'previous') frame.body.text = 'tampered';
    else frame.prev = 'a'.repeat(64);
    await fs.writeFile(file, JSON.stringify({ ...frame, hash: digest(JSON.stringify(frame)) }));
    await assert.rejects(journal.readPage({ beforeSeq: 4, limit: 2 }), { code: 'STORE_CORRUPT' });
  });
}

test('bounded page reads do not fail on corruption beyond the checked boundary', async t => {
  const options = await fixture(t), journal = createChildJournal(options);
  for (let i = 1; i <= 5; i++) await journal.append({ text: `entry-${i}` });
  const shard = path.join(options.rootDir, 'history', options.childId, '000000');
  const newest = path.join(shard, '000000000005.json');
  const oldest = path.join(shard, '000000000001.json');
  const maxBytes = (await fs.stat(newest)).size;
  await fs.writeFile(oldest, 'corrupt');
  const page = await journal.readPage({ maxBytes });
  assert.deepEqual(page.entries.map(frame => frame.seq), [5]);
  assert.equal(page.nextBeforeSeq, 5);
});

test('a warm journal refuses a rewritten observed tip even with a recomputed checksum',async(t)=>{
  const options=await fixture(t);const journal=createChildJournal(options);await journal.append({kind:'message',text:'original'});
  const file=path.join(options.rootDir,'history',options.childId,'000000','000000000001.json');
  const frame=JSON.parse(await fs.readFile(file,'utf8'));frame.body.text='changed';const {hash,...payload}=frame;frame.hash=digest(JSON.stringify(payload));
  await fs.writeFile(file,JSON.stringify(frame));
  await assert.rejects(journal.head(),{code:'STORE_CORRUPT'});
});

test('the lock reports the operation label that holds it',async(t)=>{
  const {rootDir}=await fixture(t);const events=[];
  await withJournalLock(rootDir,async()=>{},{label:'appendMessage',onTiming:row=>{events.push(row);}});
  assert.equal(events.length,1);
  assert.equal(events[0].label,'appendMessage');
  assert.equal(events[0].outcome,'settled');
  assert.equal(typeof events[0].bodyMs,'number');
  assert.equal(typeof events[0].queueWaitMs,'number');
});

test('the lock reports no label when the caller names no operation',async(t)=>{
  const {rootDir}=await fixture(t);const events=[];
  await withJournalLock(rootDir,async()=>{},{onTiming:row=>{events.push(row);}});
  assert.equal(events.length,1);
  assert.equal(events[0].label,null);
});

test('readPage shares an active shared fence and withJournalLock inside shared lock fails closed', async (t) => {
  const options = await fixture(t);
  const journal = createChildJournal(options);
  await journal.append({ text: 'one' });
  await journal.append({ text: 'two' });
  const peer = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withJournalSharedLock } from ${JSON.stringify(moduleURL)};
    await withJournalSharedLock(process.argv[1], () => {
      process.stdout.write('SHARED_READY\\n');
      return new Promise(resolve => {
        process.stdin.once('data', resolve);
        process.stdin.once('end', resolve);
      });
    });
  `, options.rootDir], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  peer.stdout.on('data', chunk => { out += chunk; });
  peer.stderr.on('data', chunk => { err += chunk; });
  const done = new Promise((resolve, reject) => {
    peer.once('error', reject);
    peer.once('close', (code) => resolve(code));
  });
  t.after(() => { if (peer.exitCode === null && peer.signalCode === null) peer.stdin.end('release\n'); });
  for (let attempt = 0; attempt < 200 && !out.includes('SHARED_READY') && peer.exitCode === null; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(out.includes('SHARED_READY'), true, err);

  const exclusiveProbe = async () => {
    const lockHandle = await fs.open(path.join(options.rootDir, 'writer.lock'), 'r+');
    try {
      const probe = spawn('/usr/bin/flock', ['--nonblock', '--exclusive', '3'],
        { stdio: ['ignore', 'ignore', 'ignore', lockHandle.fd], env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
      return await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.once('close', code => resolve(code));
      });
    } finally {
      await lockHandle.close();
    }
  };
  assert.equal(await exclusiveProbe(), 1, 'peer shared fence blocks exclusive kernel flock');
  assert.equal(await journalWriterLockBusy(options.rootDir), false, 'shared reader fence stays non-busy for shared probes');

  const crossPage = await journal.readPage();
  assert.deepEqual(crossPage.entries.map(entry => entry.seq), [1, 2]);

  peer.stdin.end('release\n');
  assert.equal(await done, 0, err);
  assert.equal(await exclusiveProbe(), 0, 'releasing peer shared fence frees exclusive kernel flock');

  await withJournalSharedLock(options.rootDir, async () => {
    await assert.rejects(withJournalLock(options.rootDir, async () => {}), { code: 'STORE_BUSY' });
    const nestedPage = await journal.readPage();
    assert.deepEqual(nestedPage.entries.map(entry => entry.seq), [1, 2]);
  });
});

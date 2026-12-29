import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { promises as fs, constants as C } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

// Observe real child_process.spawn invocations without altering production
// behavior or adding test-only seams to child-task-journal.mjs.
const require = createRequire(import.meta.url);
const cp = require('node:child_process');
const originalSpawn = cp.spawn;
const spawnEvents = [];
let spawnOverride = null;

cp.spawn = function observedSpawn(command, args = [], options = {}) {
  spawnEvents.push({
    command,
    args: Array.isArray(args) ? [...args] : [],
    stdio: Array.isArray(options?.stdio) ? options.stdio.slice(0, 3) : options?.stdio,
  });
  if (spawnOverride) {
    const hook = spawnOverride;
    spawnOverride = null;
    return hook(originalSpawn, command, args, options);
  }
  return originalSpawn.call(this, command, args, options);
};
syncBuiltinESMExports();

const { withJournalLock, journalWriterLockBusy } = await import('./child-task-journal.mjs');
const journalModuleUrl = new URL('./child-task-journal.mjs', import.meta.url).href;

async function makeRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'acp-journal-lock-cpu-'));
}

async function listLiveChildPids() {
  const tasks = await fs.readdir('/proc/self/task');
  const pids = new Set();
  for (const tid of tasks) {
    try {
      const text = await fs.readFile(`/proc/self/task/${tid}/children`, 'utf8');
      for (const token of text.trim().split(/\s+/).filter(Boolean)) {
        const pid = Number(token);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
      }
    } catch { /* Thread exited between readdir and readFile. */ }
  }
  return [...pids];
}

function resetSpawnEvents() {
  spawnEvents.length = 0;
}

function countSpawns(predicate) {
  return spawnEvents.filter(predicate).length;
}

async function spawnExternalLockHolder(root) {
  const script = `
    import { withJournalLock } from ${JSON.stringify(journalModuleUrl)};
    let release;
    const done = new Promise(resolve => { release = resolve; });
    process.stdin.resume();
    process.stdin.once('end', () => release());
    process.stdin.once('data', () => release());
    await withJournalLock(process.argv[1], async () => {
      process.stdout.write('LOCKED\\n');
      await done;
    });
    process.stdout.write('RELEASED\\n');
  `;
  const child = originalSpawn(process.execPath, ['--input-type=module', '-e', script, root], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('External lock holder timed out')), 5000);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes('LOCKED\n')) { clearTimeout(timer); resolve(); }
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`External lock holder exited early (${code}/${signal}): ${stderr}`));
    });
  });
  return {
    child,
    exited,
    async release() {
      child.stdin.end('go\n');
      await exited;
    },
    async crash() {
      child.kill('SIGKILL');
      await exited;
    },
  };
}

async function probeExternalExclusiveFlock(lockFile) {
  const fd = await fs.open(lockFile, C.O_RDWR | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_CLOEXEC);
  try {
    const child = originalSpawn('/usr/bin/flock', ['--nonblock', '--exclusive', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd.fd],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
  } finally {
    await fd.close();
  }
}

test('withJournalLock invokes /usr/bin/flock directly without /bin/sh, pipes, or resident helper processes', async () => {
  const root = await makeRoot();
  try {
    // Warm initialization once, then measure 6 fresh unbatched acquisitions.
    await withJournalLock(root, async () => 'init');
    resetSpawnEvents();

    const childCountsDuringHold = [];
    for (let i = 0; i < 6; i++) {
      const value = await withJournalLock(root, async () => {
        childCountsDuringHold.push((await listLiveChildPids()).length);
        return i;
      });
      assert.equal(value, i);
    }

    assert.equal(countSpawns((e) => e.command === '/bin/sh'), 0);
    assert.equal(countSpawns((e) => e.command === '/usr/bin/flock'), 6);
    assert.equal(spawnEvents.length, 6);
    for (const event of spawnEvents) {
      assert.deepEqual(event.stdio, ['ignore', 'ignore', 'ignore']);
      assert.equal(event.args[0], '--exclusive');
    }
    assert.deepEqual(childCountsDuringHold, [0, 0, 0, 0, 0, 0]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('queued operations share one direct /usr/bin/flock acquisition in FIFO order and release when drained', async () => {
  const root = await makeRoot();
  try {
    await withJournalLock(root, async () => 'init');
    resetSpawnEvents();

    const order = [];
    const results = await Promise.all([1, 2, 3, 4].map((n) =>
      withJournalLock(root, async () => {
        order.push(n);
        return n * 10;
      })));
    assert.deepEqual(order, [1, 2, 3, 4]);
    assert.deepEqual(results, [10, 20, 30, 40]);
    assert.equal(countSpawns((e) => e.command === '/bin/sh'), 0);
    assert.equal(countSpawns((e) => e.command === '/usr/bin/flock'), 1);

    // Next idle request after draining must take a fresh kernel lock.
    await withJournalLock(root, async () => 'idle-next');
    assert.equal(countSpawns((e) => e.command === '/usr/bin/flock'), 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('direct flock preserves cross-process exclusive ownership and O_CLOEXEC isolation', async () => {
  const root = await makeRoot();
  let sleeper = null;
  try {
    const lockFile = path.join(root, 'writer.lock');
    await withJournalLock(root, async () => {
      assert.equal(await journalWriterLockBusy(root), true);
      assert.equal(await probeExternalExclusiveFlock(lockFile), 1);

      // A separate process attempting withJournalLock must see STORE_BUSY.
      const contenderScript = `
        import { withJournalLock } from ${JSON.stringify(journalModuleUrl)};
        let ran = false;
        try {
          await withJournalLock(process.argv[1], async () => { ran = true; }, { waitMs: 80 });
          process.stdout.write(JSON.stringify({ ok: true, ran }));
        } catch (error) {
          process.stdout.write(JSON.stringify({ ok: false, code: error?.code ?? null, ran }));
        }
      `;
      const contender = originalSpawn(process.execPath, ['--input-type=module', '-e', contenderScript, root], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      contender.stdout.on('data', (chunk) => { out += chunk.toString(); });
      await new Promise((resolve) => contender.once('close', resolve));
      const parsed = JSON.parse(out);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, 'STORE_BUSY');
      assert.equal(parsed.ran, false);

      // Spawn an unrelated child while the lock fd is open; O_CLOEXEC must
      // prevent that child from inheriting the lock descriptor.
      sleeper = originalSpawn('/bin/sleep', ['2'], { stdio: 'ignore' });
    });

    // Immediately after withJournalLock returns (while sleeper is still alive),
    // the lock must already be released for competing processes.
    assert.equal(sleeper.exitCode, null);
    assert.equal(await journalWriterLockBusy(root), false);
    assert.equal(await probeExternalExclusiveFlock(lockFile), 0);
  } finally {
    if (sleeper && sleeper.exitCode === null) {
      sleeper.kill('SIGTERM');
      await new Promise((resolve) => sleeper.once('close', resolve));
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('SIGKILL crash of a lock-holding process immediately releases the direct-flock lock', async () => {
  const root = await makeRoot();
  try {
    const holder = await spawnExternalLockHolder(root);
    try {
      assert.equal(await journalWriterLockBusy(root), true);
      let ran = false;
      await assert.rejects(
        () => withJournalLock(root, async () => { ran = true; }, { waitMs: 60 }),
        (error) => error?.code === 'STORE_BUSY',
      );
      assert.equal(ran, false);

      await holder.crash();
    } finally {
      if (holder.child.exitCode === null && holder.child.signalCode === null) {
        await holder.crash();
      }
    }

    assert.equal(await journalWriterLockBusy(root), false);
    const recovered = await withJournalLock(root, async () => 'recovered', { waitMs: 1000 });
    assert.equal(recovered, 'recovered');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('zero wait acquires an idle journal and rejects local and external contention', async (t) => {
  const root = await makeRoot();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(await withJournalLock(root, async () => 'acquired', { waitMs: 0 }), 'acquired');

  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const local = withJournalLock(root, async () => { enter(); await hold; });
  await entered;
  const body = () => assert.fail('a contended nonblocking caller ran its body');
  try {
    await assert.rejects(withJournalLock(root, body, { waitMs: 0 }), { code: 'STORE_BUSY' });
  } finally {
    release();
    await local;
  }

  const external = await spawnExternalLockHolder(root);
  try {
    await assert.rejects(withJournalLock(root, body, { waitMs: 0 }), { code: 'STORE_BUSY' });
  } finally {
    await external.release();
  }
  assert.equal(await withJournalLock(root, async () => 'acquired', { waitMs: 0 }), 'acquired');
});

test('bounded waitMs expiry cancels a blocked /usr/bin/flock waiter promptly without running body or leaking lock', async () => {
  const root = await makeRoot();
  let holder = null;
  try {
    holder = await spawnExternalLockHolder(root);
    let ran = false;
    const started = performance.now();
    await assert.rejects(
      () => withJournalLock(root, async () => { ran = true; }, { waitMs: 80 }),
      (error) => error?.code === 'STORE_BUSY',
    );
    const elapsedMs = performance.now() - started;
    assert.equal(ran, false);
    assert.ok(elapsedMs < 600, `expected prompt waitMs expiry (<600ms), got ${Math.round(elapsedMs)}ms`);

    await holder.release();
    holder = null;

    assert.equal(await withJournalLock(root, async () => 'after-expiry'), 'after-expiry');
    assert.deepEqual(await listLiveChildPids(), []);
  } finally {
    if (holder) await holder.crash();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('AbortSignal cancels pre-aborted, queued, and in-flight cross-process lock waits cleanly', async () => {
  const root = await makeRoot();
  let holder = null;
  try {
    await withJournalLock(root, async () => 'init');
    resetSpawnEvents();

    // 1. Pre-aborted signal must fail closed without spawning flock.
    const preAborted = new AbortController();
    preAborted.abort();
    let preRan = false;
    await assert.rejects(
      () => withJournalLock(root, async () => { preRan = true; }, { signal: preAborted.signal }),
      (error) => error?.code === 'STORE_BUSY',
    );
    assert.equal(preRan, false);
    assert.equal(spawnEvents.length, 0);

    // 2. Queued waiter aborted while another in-process operation holds the lock.
    let releaseFirst;
    const firstEntered = new Promise((resolve) => {
      withJournalLock(root, async () => {
        resolve();
        await new Promise((r) => { releaseFirst = r; });
        return 'first';
      });
    });
    await firstEntered;

    const queuedController = new AbortController();
    let queuedRan = false;
    const queuedPromise = withJournalLock(root, async () => { queuedRan = true; }, { signal: queuedController.signal });
    const afterQueued = withJournalLock(root, async () => 'third');
    queuedController.abort();
    await assert.rejects(queuedPromise, (error) => error?.code === 'STORE_BUSY');
    assert.equal(queuedRan, false);
    releaseFirst();
    assert.equal(await afterQueued, 'third');

    // 3. In-flight cross-process wait aborted promptly while /usr/bin/flock is blocked.
    holder = await spawnExternalLockHolder(root);
    const crossController = new AbortController();
    let crossRan = false;
    const abortTimer = setTimeout(() => crossController.abort(), 50);
    const started = performance.now();
    await assert.rejects(
      () => withJournalLock(root, async () => { crossRan = true; }, { signal: crossController.signal }),
      (error) => error?.code === 'STORE_BUSY',
    );
    clearTimeout(abortTimer);
    const elapsedMs = performance.now() - started;
    assert.equal(crossRan, false);
    assert.ok(elapsedMs < 600, `expected prompt AbortSignal cancellation (<600ms), got ${Math.round(elapsedMs)}ms`);

    await holder.release();
    holder = null;

    assert.equal(await withJournalLock(root, async () => 'after-cancel'), 'after-cancel');
    assert.deepEqual(await listLiveChildPids(), []);
  } finally {
    if (holder) await holder.crash();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('hung flock timeout, spawn failure, and lock replacement all clean up and fail closed', async () => {
  const root = await makeRoot();
  try {
    await withJournalLock(root, async () => 'init');

    // 1. Hung helper process is terminated cleanly when waitMs expires.
    spawnOverride = (orig) => orig('/bin/sleep', ['5'], { stdio: 'ignore' });
    let hungRan = false;
    const started = performance.now();
    await assert.rejects(
      () => withJournalLock(root, async () => { hungRan = true; }, { waitMs: 60 }),
      (error) => error?.code === 'STORE_BUSY',
    );
    assert.equal(hungRan, false);
    assert.ok(performance.now() - started < 800);
    assert.equal(await withJournalLock(root, async () => 'after-hung'), 'after-hung');
    assert.deepEqual(await listLiveChildPids(), []);

    // 2. Spawn failure rejects without poisoning the queue or leaking fds.
    spawnOverride = (orig) => orig('/nonexistent/acp-missing-flock', [], { stdio: 'ignore' });
    let errRan = false;
    await assert.rejects(
      () => withJournalLock(root, async () => { errRan = true; }),
      (error) => error?.code === 'ENOENT',
    );
    assert.equal(errRan, false);
    assert.equal(await withJournalLock(root, async () => 'after-enoent'), 'after-enoent');

    // 3. Replacing writer.lock inode still fails closed with STORE_CORRUPT.
    const lockFile = path.join(root, 'writer.lock');
    const replacement = path.join(root, 'writer.lock.replaced');
    await fs.writeFile(replacement, 'ACP-JOURNAL-LOCK/1\n', { mode: 0o600 });
    await fs.rename(replacement, lockFile);
    await assert.rejects(
      () => withJournalLock(root, async () => 'must-not-run'),
      (error) => error?.code === 'STORE_CORRUPT',
    );
  } finally {
    spawnOverride = null;
    await fs.rm(root, { recursive: true, force: true });
  }
});

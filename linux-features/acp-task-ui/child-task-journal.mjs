// Linux-only durable journal. Final frames are immutable. A complete unacknowledged
// frame may survive a crash; a corrupt final frame is never repaired or erased.
import { constants as C, promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
const lockContext = new AsyncLocalStorage();
const sharedLockContext = new AsyncLocalStorage();

export const JOURNAL_LIMITS = Object.freeze({ frameBytes: 2 * 1024 * 1024,
  historyBytes: 512 * 1024 * 1024, entries: 1_000_000, pageEntries: 128,
  pageBytes: 512 * 1024, artifactBytes: 16 * 1024 * 1024,
  artifactTotalBytes: 256 * 1024 * 1024 });
const ZERO = '0'.repeat(64);
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const queues = new Map();
const WRITER_LEASE_MAX_OPERATIONS = 4;
const WRITER_LEASE_REUSE_MS = 50;
const sharedLockLeases = new Map();
const SHARED_LOCK_MAX = 8;
const SHARED_LOCK_JOIN_MS = 1000;
export function journalLockHeldInContext(root) {
  return lockContext.getStore()?.get(path.resolve(root))?.held === true;
}
export function journalSharedLockHeldInContext(root) {
  return sharedLockContext.getStore()?.get(path.resolve(root))?.held === true;
}
const LOCAL_FS = new Set([0xef53, 0x9123683e, 0x58465342, 0x01021994, 0x794c7630]);
export function digest(value) { return createHash('sha256').update(value).digest('hex'); }
export function journalError(code, message) { return Object.assign(new Error(message), { code }); }
function checkId(id) { if (!ID.test(id ?? '')) throw journalError('INVALID_INPUT', 'Invalid journal child identity'); }
export async function safeDirectory(dir, { resolve = true } = {}) {
  if (!path.isAbsolute(dir)) throw journalError('INVALID_ROOT', 'An absolute directory is required');
  const parts = dir.slice(path.parse(dir).root.length).split(path.sep).filter(Boolean);
  // The directory usually exists already. realpath resolves every component,
  // so an unchanged result proves that the directory is there and that no
  // component is a symlink. That is the same proof the walk below makes, for
  // one call instead of one per component. The panel poll checked the same
  // chain for every child and every journal frame, and that checking cost the
  // poll more than reading the records did.
  if (resolve) {
    try {
      if (await fs.realpath(dir) === dir) {
        const stat = await fs.lstat(dir);
        if (stat.isDirectory() && !stat.isSymbolicLink()) return;
      }
    } catch { /* The directory has to be created, or it is not safe yet. */ }
  }
  let current = path.parse(dir).root;
  let missing = false;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw journalError('INVALID_ROOT', `Unsafe directory: ${current}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing = true;
      break;
    }
  }
  if (!missing) return;
  current = path.parse(dir).root;
  for (const part of parts) {
    const parent = current;
    current = path.join(current, part);
    try { await fs.mkdir(current, { mode: 0o700 }); await syncDirectory(parent); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw journalError('INVALID_ROOT', `Unsafe directory: ${current}`);
  }
}
export async function syncDirectory(dir) {
  const handle = await fs.open(dir, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}
export async function readFileBounded(file, maxBytes) {
  const handle = await fs.open(file, C.O_RDONLY | C.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw journalError('STORE_CORRUPT', `Invalid or oversized file: ${file}`);
    const buffer = Buffer.alloc(stat.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!result.bytesRead) break;
      bytes += result.bytesRead;
    }
    if (bytes !== stat.size) throw journalError('STORE_CORRUPT', `File changed during read: ${file}`);
    return buffer.subarray(0, bytes);
  } finally { await handle.close(); }
}
export async function publishFile(file, bytes, { replace = false, fault = async () => {} } = {}) {
  const dir = path.dirname(file);
  await safeDirectory(dir);
  const temp = path.join(dir, `.pending-${randomUUID()}`);
  const handle = await fs.open(temp, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(bytes); await fault('written');
    await handle.sync(); await fault('file-synced');
  } finally { await handle.close(); }
  // Never promote a temporary file on recovery. Retain it if publication fails.
  if (replace) await fs.rename(temp, file);
  else await fs.link(temp, file);
  await fault('published');
  await syncDirectory(dir); await fault('directory-synced');
  if (!replace) await fs.unlink(temp);
}

const LOCK_HEADER = Buffer.from('ACP-JOURNAL-LOCK/1\n');
const LOCK_IDENTITY = 'writer.lock.identity.json';
const statIdentity = value => `${value.dev}:${value.ino}`;

function requirePrivateLockFile(info) {
  if (!info.isFile() || info.uid !== BigInt(process.getuid()) || info.nlink !== 1n || (info.mode & 0o077n) !== 0n) {
    throw journalError('INVALID_ROOT', 'Journal lock files must be private, owned and single-linked');
  }
}

async function readLockHeader(handle) {
  const before = await handle.stat({ bigint: true });
  requirePrivateLockFile(before);
  if (before.size > BigInt(LOCK_HEADER.length)) throw journalError('STORE_CORRUPT', 'Journal lock header is invalid');
  const bytes = Buffer.alloc(LOCK_HEADER.length + 1);
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
  const after = await handle.stat({ bigint: true });
  requirePrivateLockFile(after);
  if (statIdentity(before) !== statIdentity(after) || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || BigInt(bytesRead) !== before.size) {
    throw journalError('STORE_CORRUPT', 'Journal lock changed while reading');
  }
  if (!bytesRead) return false;
  if (!bytes.subarray(0, bytesRead).equals(LOCK_HEADER)) throw journalError('STORE_CORRUPT', 'Journal lock header is invalid');
  return true;
}

async function readLockIdentity(file, expected) {
  let handle;
  try { handle = await fs.open(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw journalError('STORE_CORRUPT', 'Journal lock identity is unavailable');
  }
  try {
    const before = await handle.stat({ bigint: true });
    requirePrivateLockFile(before);
    if (before.size > 4096n) throw journalError('STORE_CORRUPT', 'Journal lock identity is invalid');
    const bytes = await handle.readFile(), after = await handle.stat({ bigint: true });
    let named;
    try { named = await fs.lstat(file, { bigint: true }); }
    catch { throw journalError('STORE_CORRUPT', 'Journal lock identity disappeared during inspection'); }
    requirePrivateLockFile(after);
    requirePrivateLockFile(named);
    if (statIdentity(before) !== statIdentity(after) || statIdentity(before) !== statIdentity(named) ||
        before.size !== after.size || before.size !== named.size ||
        before.mtimeNs !== after.mtimeNs || before.mtimeNs !== named.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || before.ctimeNs !== named.ctimeNs ||
        !bytes.equals(expected)) throw journalError('STORE_CORRUPT', 'Journal lock identity changed');
    return true;
  } finally { await handle.close(); }
}

async function checkedOperation(check, operation) {
  await check();
  let value, failure, failed = false;
  try { value = await operation(); } catch (error) { failed = true; failure = error; }
  await check();
  if (failed) throw failure;
  return value;
}

// The number of operations already queued for a root. A reader that waits on
// the root lock reports this depth, so a stall can be named as queue depth
// rather than as an unexplained delay.
export function journalQueueDepth(root) {
  const queue = queues.get(path.resolve(root));
  return queue ? queue.pending : 0;
}

// Fences fail closed: missing, replaced, or otherwise unverifiable lock
// evidence is reported as busy and the caller uses the ordinary writer lock.
const LOCK_PROBE_MAX = 8;
let lockProbeActive = 0;
async function openVerifiedWriterLock(root) {
  root = path.resolve(root);
  let rootFd;
  let fd;
  try {
    await safeDirectory(root, { resolve: false });
    rootFd = await fs.open(root, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW | C.O_CLOEXEC);
    const rootInfo = await rootFd.stat({ bigint: true });
    let initialRealRoot;
    try { initialRealRoot = await fs.realpath(root); }
    catch { throw journalError('STORE_CORRUPT', 'Journal root disappeared during inspection'); }
    if (!rootInfo.isDirectory() || rootInfo.uid !== BigInt(process.getuid()) || (rootInfo.mode & 0o022n) !== 0n ||
        initialRealRoot !== root) throw journalError('INVALID_ROOT', 'Journal root is not an owned directory without shared write access');
    const anchored = `/proc/self/fd/${rootFd.fd}`;
    if (!LOCAL_FS.has(Number((await fs.statfs(anchored)).type))) throw journalError('UNSUPPORTED_FILESYSTEM', 'ACP journal requires a qualified local Linux filesystem');
    const lockPath = `${anchored}/writer.lock`;
    fd = await fs.open(lockPath, C.O_RDWR | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_CLOEXEC);
    const lockInfo = await fd.stat({ bigint: true });
    requirePrivateLockFile(lockInfo);
    const expected = Buffer.from(JSON.stringify({ schema: 1, uid: String(rootInfo.uid),
      root: statIdentity(rootInfo), lock: statIdentity(lockInfo) }) + '\n');
    let namedRoot;
    let namedLock;
    let heldLock;
    let realRoot;
    try {
      [namedRoot, namedLock, heldLock, realRoot] = await Promise.all([fs.lstat(root, { bigint: true }),
        fs.lstat(lockPath, { bigint: true }), fd.stat({ bigint: true }), fs.realpath(root)]);
    } catch { throw journalError('STORE_CORRUPT', 'Journal root or lock was replaced'); }
    requirePrivateLockFile(namedLock);
    requirePrivateLockFile(heldLock);
    if (!namedRoot.isDirectory() || namedRoot.isSymbolicLink() || namedRoot.uid !== rootInfo.uid ||
        (namedRoot.mode & 0o022n) !== 0n || statIdentity(namedRoot) !== statIdentity(rootInfo) ||
        statIdentity(namedLock) !== statIdentity(lockInfo) || statIdentity(heldLock) !== statIdentity(lockInfo) ||
        realRoot !== root) throw journalError('STORE_CORRUPT', 'Journal root or lock was replaced');
    if (!await readLockIdentity(`${anchored}/${LOCK_IDENTITY}`, expected) || !await readLockHeader(fd))
      throw journalError('STORE_CORRUPT', 'Journal lock identity is missing');
    const verified = { root, rootFd, fd, rootInfo, lockInfo, anchored, lockPath, expected };
    await verifyVerifiedWriterLock(verified);
    return verified;
  } catch (error) { await fd?.close(); await rootFd?.close(); throw error; }
}
async function verifyVerifiedWriterLock(verified) {
  const { root, fd, rootInfo, lockInfo, anchored, expected } = verified;
  let namedRoot;
  let namedLock;
  let heldLock;
  let realRoot;
  try {
    [namedRoot, namedLock, heldLock, realRoot] = await Promise.all([fs.lstat(root, { bigint: true }),
      fs.lstat(verified.lockPath, { bigint: true }), fd.stat({ bigint: true }), fs.realpath(root)]);
  } catch { throw journalError('STORE_CORRUPT', 'Journal root or lock was replaced'); }
  requirePrivateLockFile(namedLock);
  requirePrivateLockFile(heldLock);
  if (!namedRoot.isDirectory() || namedRoot.isSymbolicLink() || namedRoot.uid !== rootInfo.uid ||
      (namedRoot.mode & 0o022n) !== 0n || statIdentity(namedRoot) !== statIdentity(rootInfo) ||
      statIdentity(namedLock) !== statIdentity(lockInfo) || statIdentity(heldLock) !== statIdentity(lockInfo) ||
      realRoot !== root) throw journalError('STORE_CORRUPT', 'Journal root or lock was replaced');
  if (!await readLockIdentity(`${anchored}/${LOCK_IDENTITY}`, expected) || !await readLockHeader(fd))
    throw journalError('STORE_CORRUPT', 'Journal lock identity is missing');
}
async function terminateLockChild(child, exited) {
  if (!child || !exited) return;
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    await exited;
    return;
  }
  try { child.kill('SIGTERM'); } catch {}
  let killTimer;
  const terminated = await Promise.race([
    exited.then(() => true),
    new Promise(resolve => {
      killTimer = setTimeout(() => resolve(false), 250);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }),
  ]);
  clearTimeout(killTimer);
  if (!terminated) {
    try { child.kill('SIGKILL'); } catch {}
    await exited;
  }
}
async function sharedFlockCode(fd) {
  const child = spawn('/usr/bin/flock', ['--nonblock', '--shared', '3'],
    { stdio: ['ignore', 'ignore', 'ignore', fd], env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
  let code;
  let spawnFailed = false;
  const exited = new Promise(resolve => {
    child.once('error', () => { spawnFailed = true; resolve(-1); });
    child.once('close', value => { code = value; resolve(value); });
  });
  let timer;
  const timedOut = new Promise(resolve => {
    timer = setTimeout(() => resolve(true), 250);
    if (typeof timer.unref === 'function') timer.unref();
  });
  const result = await Promise.race([exited.then(value => ({ closed: true, code: value })), timedOut.then(() => ({ timedOut: true }))]);
  clearTimeout(timer);
  if (result.timedOut) {
    await terminateLockChild(child, exited);
    throw journalError('STORE_BUSY', 'Journal lock check timed out');
  }
  if (spawnFailed || typeof code !== 'number') throw journalError('STORE_BUSY', 'Journal lock check failed');
  return code;
}
async function busyFromVerifiedLock(root) {
  const verified = await openVerifiedWriterLock(root);
  const { rootFd, fd } = verified;
  try {
    const code = await sharedFlockCode(fd);
    if (code === 1) return true;
    if (code === 0) return false;
    throw journalError('STORE_BUSY', 'Journal lock state is unavailable');
  } finally { await fd.close(); await rootFd.close(); }
}
// A read-only fence check: true when another process currently holds the
// root writer lock. The check is never authoritative, so an unknown lock
// state fails closed by reporting busy and letting the caller take the lock.
export async function journalWriterLockBusy(root) {
  if (lockProbeActive >= LOCK_PROBE_MAX) throw journalError('STORE_BUSY', 'Too many journal lock probes');
  lockProbeActive += 1;
  try { return await busyFromVerifiedLock(root); }
  catch (error) { if (error?.code === 'ENOENT' || error?.code === 'STORE_CORRUPT' || error?.code === 'INVALID_ROOT') return true; throw error; }
  finally { lockProbeActive -= 1; }
}
async function acquireSharedFence(root) {
  const verified = await openVerifiedWriterLock(root);
  const { rootFd, fd } = verified;
  try {
    const code = await sharedFlockCode(fd);
    if (code !== 0) throw journalError('STORE_BUSY', 'Journal writer lock is busy');
  } catch (error) { await fd?.close(); await rootFd?.close(); throw error; }
  return verified;
}
// One verified shared fence per root. Concurrent lock-free readers in this
// process join the same lease, so a burst does not create a process per read.
export async function withJournalSharedLock(root, operation) {
  if (typeof operation !== 'function') throw journalError('INVALID_INPUT', 'A journal operation is required');
  root = path.resolve(root);
  const activeExclusive = lockContext.getStore()?.get(root);
  if (activeExclusive?.held === true) {
    const nested = checkedOperation(activeExclusive.check, operation);
    activeExclusive.pending.add(nested);
    nested.then(() => activeExclusive.pending.delete(nested), () => activeExclusive.pending.delete(nested));
    return nested;
  }
  const activeShared = sharedLockContext.getStore()?.get(root);
  if (activeShared?.held === true) {
    const nested = checkedOperation(activeShared.check, operation);
    activeShared.pending.add(nested);
    nested.then(() => activeShared.pending.delete(nested), () => activeShared.pending.delete(nested));
    return nested;
  }
  let lease = sharedLockLeases.get(root);
  if (!lease) {
    if (journalQueueDepth(root) > 0) throw journalError('STORE_BUSY', 'Journal writer operation is in progress');
    if (sharedLockLeases.size >= SHARED_LOCK_MAX) throw journalError('STORE_BUSY', 'Too many journal shared locks');
    lease = { refcount: 0, openedAt: Date.now(), ready: acquireSharedFence(root) };
    sharedLockLeases.set(root, lease);
  }
  if (journalQueueDepth(root) > 0 || Date.now() - lease.openedAt >= SHARED_LOCK_JOIN_MS) throw journalError('STORE_BUSY', 'Journal shared lease is closed to new readers');
  lease.refcount += 1;
  try {
    const verified = await lease.ready;
    await verifyVerifiedWriterLock(verified);
    const sharedLease = { held: true, check: () => verifyVerifiedWriterLock(verified), pending: new Set() };
    const context = new Map(sharedLockContext.getStore() ?? []);
    context.set(root, sharedLease);
    try {
      const result = await sharedLockContext.run(context, () => operation());
      if (sharedLease.pending.size) await Promise.allSettled([...sharedLease.pending]);
      await verifyVerifiedWriterLock(verified);
      return result;
    } finally {
      if (sharedLease.pending.size) await Promise.allSettled([...sharedLease.pending]);
      sharedLease.held = false;
    }
  } finally {
    lease.refcount -= 1;
    if (lease.refcount === 0) {
      sharedLockLeases.delete(root);
      const verified = await lease.ready.catch(() => null);
      if (verified) { await verified.fd.close(); await verified.rootFd.close(); }
    }
  }
}

// flock is attached to an inherited O_NOFOLLOW descriptor. A durable identity
// record detects a changed lock while that record remains intact. Removing both
// the lock and the record is indistinguishable from first-time initialization;
// this root-local check is not a host-wide authority or a same-UID fence.
export function withJournalLock(root, operation, options = {}) {
  const onTiming = options?.onTiming ?? null;
  const measure = typeof onTiming === 'function';
  // A bounded wait lets a reader give up instead of queueing behind the
  // writers that already hold the root lock.
  const waitMs = Number.isFinite(options?.waitMs) && options.waitMs >= 0 ? options.waitMs : null;
  const timedWait = waitMs !== null && waitMs > 0;
  const signal = options?.signal && typeof options.signal.addEventListener === 'function' ? options.signal : null;
  const requestedAt = (measure || waitMs !== null) ? performance.now() : 0;
  // The label names the operation that holds the lock or waits for it. It is a
  // caller-chosen operation name and never content, so a stall can name its
  // holder instead of appearing as an unexplained delay.
  const label = typeof options?.label === 'string' ? options.label.slice(0, 64) : null;
  const timing = { label, queueWaitMs: null, setupMs: null, flockMs: null, bodyMs: null, queueDepth: 0, nested: false };
  // Count journal frames on the root lease so diagnostics can explain the work
  // behind a long hold without recording session or message contents.
  let held = null;
  const report = outcome => {
    if (!measure) return;
    try { onTiming({ ...timing, frames: held?.frames ?? 0, totalMs: Math.max(0, Math.round(performance.now() - requestedAt)), outcome }); }
    catch { /* Diagnostics must not affect the journal operation. */ }
  };
  root = path.resolve(root);
  const active = lockContext.getStore()?.get(root);
  if (active?.held !== true && sharedLockContext.getStore()?.get(root)?.held === true) {
    report('rejected');
    return Promise.reject(journalError('STORE_BUSY', 'Cannot acquire exclusive journal lock inside shared lease'));
  }
  // Async work created inside an operation can run after its lock is gone.
  // Only a still-held lease permits re-entry; a stale context must queue and
  // acquire a new lock instead of consulting closed descriptors.
  if (active?.held === true) {
    timing.nested = true;
    const nested = checkedOperation(active.check, operation);
    active.pending.add(nested);
    nested.then(() => active.pending.delete(nested), () => active.pending.delete(nested));
    if (!measure) return nested;
    return nested.then(value => { timing.bodyMs = Math.max(0, Math.round(performance.now() - requestedAt)); report('settled'); return value; },
      error => { timing.bodyMs = Math.max(0, Math.round(performance.now() - requestedAt)); report('failed'); throw error; });
  }
  if (signal?.aborted) {
    report('rejected');
    return Promise.reject(journalError('STORE_BUSY', 'Journal lock wait cancelled'));
  }
  let queue = queues.get(root);
  if (!queue) {
    queue = { tail: Promise.resolve(), pending: 0, lastTicket: 0, writer: null };
    queues.set(root, queue);
  }
  timing.queueDepth = queue.pending;
  if (waitMs === 0 && queue.pending > 0) {
    report('rejected');
    return Promise.reject(journalError('STORE_BUSY', 'Journal lock is busy'));
  }
  if (queue.pending >= 128) { report('rejected'); return Promise.reject(journalError('STORE_BUSY', 'Journal queue is full')); }
  queue.pending += 1;
  const ticket = ++queue.lastTicket;
  let counted = true;
  const retirePending = () => {
    if (!counted) return;
    counted = false;
    queue.pending -= 1;
    if (!queue.pending && queues.get(root) === queue) queues.delete(root);
  };
  // The operation must not run once the bounded wait expired or was cancelled,
  // so every path that would run it checks the flag first.
  let expired = false;
  let cancelMessage = 'Journal lock wait expired';
  let started = false;
  let timer = null;
  let cancelAcquire = null;
  let detachSignal = null;
  const clearWaitGuards = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (detachSignal !== null) { detachSignal(); detachSignal = null; }
  };
  const acquire = async (queueStarted, throughTicket) => {
    // The root is resolved by the lock's own check below, so that a root
    // that cannot be resolved is reported as corruption rather than repaired.
    await safeDirectory(root, { resolve: false });
    const rootFd = await fs.open(root, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW | C.O_CLOEXEC);
    let fd, child = null, ended = null, closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await terminateLockChild(child, ended);
      try { await fd?.close(); } finally { await rootFd.close(); }
    };
    try {
      const rootInfo = await rootFd.stat({ bigint: true });
      let initialRealRoot;
      try { initialRealRoot = await fs.realpath(root); }
      catch { throw journalError('STORE_CORRUPT', 'Journal root disappeared during inspection'); }
      if (!rootInfo.isDirectory() || rootInfo.uid !== BigInt(process.getuid()) || (rootInfo.mode & 0o022n) !== 0n ||
          initialRealRoot !== root) throw journalError('INVALID_ROOT', 'Journal root is not an owned directory without shared write access');
      const anchored = `/proc/self/fd/${rootFd.fd}`;
      if (!LOCAL_FS.has(Number((await fs.statfs(anchored)).type))) throw journalError('UNSUPPORTED_FILESYSTEM', 'ACP journal requires a qualified local Linux filesystem');
      const lockPath = `${anchored}/writer.lock`, identityPath = `${anchored}/${LOCK_IDENTITY}`;
      fd = await fs.open(lockPath, C.O_CREAT | C.O_RDWR | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_CLOEXEC, 0o600);
      const lockInfo = await fd.stat({ bigint: true });
      requirePrivateLockFile(lockInfo);
      const expected = Buffer.from(JSON.stringify({ schema: 1, uid: String(rootInfo.uid),
        root: statIdentity(rootInfo), lock: statIdentity(lockInfo) }) + '\n');
      const checkNames = async () => {
        let namedRoot, namedLock, heldLock, realRoot;
        try { [namedRoot, namedLock, heldLock, realRoot] = await Promise.all([fs.lstat(root, { bigint: true }), fs.lstat(lockPath, { bigint: true }), fd.stat({ bigint: true }), fs.realpath(root)]); }
        catch { throw journalError('STORE_CORRUPT', 'Journal root or lock was replaced'); }
        requirePrivateLockFile(namedLock);
        requirePrivateLockFile(heldLock);
        if (!namedRoot.isDirectory() || namedRoot.isSymbolicLink() || namedRoot.uid !== rootInfo.uid ||
            (namedRoot.mode & 0o022n) !== 0n || statIdentity(namedRoot) !== statIdentity(rootInfo) ||
            statIdentity(namedLock) !== statIdentity(lockInfo) || statIdentity(heldLock) !== statIdentity(lockInfo) ||
            realRoot !== root) throw journalError('STORE_CORRUPT', 'Journal root or lock was replaced');
      };
      if (expired) throw journalError('STORE_BUSY', cancelMessage);
      // A bounded wait must not spend its budget waiting on another process.
      // Invoke /usr/bin/flock directly (without /bin/sh or stdio pipes): BSD
      // flock(2) attaches to the inherited open file description, so our
      // O_CLOEXEC fd retains cross-process ownership after flock exits until
      // fd.close() or process exit/crash.
      let flockArgs;
      let acquireTimeoutMs;
      if (waitMs === null) {
        flockArgs = ['--exclusive', '--wait', '10', '3'];
        acquireTimeoutMs = 12_000;
      } else {
        const remainingMs = Math.max(0, Math.ceil(waitMs - (performance.now() - requestedAt)));
        if (expired || (waitMs > 0 && remainingMs === 0)) throw journalError('STORE_BUSY', cancelMessage);
        if (remainingMs === 0) {
          flockArgs = ['--exclusive', '--nonblock', '3'];
          acquireTimeoutMs = 2_000;
        } else {
          flockArgs = ['--exclusive', '--wait', (remainingMs / 1000).toFixed(3), '3'];
          acquireTimeoutMs = Math.max(2_000, remainingMs + 2_000);
        }
      }
      const flockStarted = measure ? performance.now() : 0;
      if (measure) timing.setupMs = Math.max(0, Math.round(flockStarted - queueStarted));
      child = spawn('/usr/bin/flock', flockArgs,
        { stdio: ['ignore', 'ignore', 'ignore', fd.fd], env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
      let spawnError = null;
      let exitCode = null;
      let exitSignal = null;
      ended = new Promise((resolve) => {
        child.once('error', (error) => { spawnError = error; resolve(); });
        child.once('close', (code, sig) => { exitCode = code; exitSignal = sig; resolve(); });
      });
      await new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(acquireTimer);
          cancelAcquire = null;
          fn(value);
        };
        const acquireTimer = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGTERM'); } catch {}
          finish(reject, journalError('STORE_BUSY', 'Writer lock timed out'));
        }, acquireTimeoutMs);
        if (typeof acquireTimer.unref === 'function') acquireTimer.unref();
        cancelAcquire = () => {
          try { child.kill('SIGTERM'); } catch {}
          finish(reject, journalError('STORE_BUSY', cancelMessage));
        };
        if (expired) {
          cancelAcquire();
          return;
        }
        ended.then(() => {
          if (spawnError) { finish(reject, spawnError); return; }
          if (timedOut) { finish(reject, journalError('STORE_BUSY', 'Writer lock timed out')); return; }
          if (expired) { finish(reject, journalError('STORE_BUSY', cancelMessage)); return; }
          if (exitCode === 0 && exitSignal === null) { finish(resolve); return; }
          finish(reject, journalError('STORE_BUSY', 'Writer lock was not acquired'));
        });
      });
      child = null;
      ended = null;
      if (measure) timing.flockMs = Math.max(0, Math.round(performance.now() - flockStarted));
      await checkNames();
      let hasIdentity = await readLockIdentity(identityPath, expected);
      const hasHeader = await readLockHeader(fd);
      if (!hasIdentity && hasHeader) throw journalError('STORE_CORRUPT', 'Journal lock identity is missing');
      if (!hasIdentity) {
        let identityFd;
        try { identityFd = await fs.open(identityPath, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (identityFd) {
          try { await identityFd.writeFile(expected); await identityFd.sync(); } finally { await identityFd.close(); }
          await rootFd.sync();
        }
        hasIdentity = await readLockIdentity(identityPath, expected);
        if (!hasIdentity) throw journalError('STORE_CORRUPT', 'Journal lock identity was not published');
      }
      if (!hasHeader) {
        const result = await fd.write(LOCK_HEADER, 0, LOCK_HEADER.length, 0);
        if (result.bytesWritten !== LOCK_HEADER.length) throw journalError('STORE_CORRUPT', 'Journal lock header was not written');
        await fd.sync();
      }
      const check = async () => {
        await checkNames();
        if (!await readLockIdentity(identityPath, expected) || !await readLockHeader(fd))
          throw journalError('STORE_CORRUPT', 'Journal lock identity is missing');
      };
      return { check, close, throughTicket, reuseUntil: performance.now() + WRITER_LEASE_REUSE_MS };
    } catch (error) {
      await close();
      throw error;
    }
  };
  const run = queue.tail.then(async () => {
    started = true;
    const queueStarted = performance.now();
    if (measure) timing.queueWaitMs = Math.max(0, Math.round(queueStarted - requestedAt));
    let writer = queue.writer;
    queue.writer = null;
    try {
      if (expired) throw journalError('STORE_BUSY', cancelMessage);
      if (writer) {
        if (queueStarted < writer.reuseUntil) await writer.check();
        if (performance.now() >= writer.reuseUntil) {
          const { close } = writer;
          writer = null;
          await close();
          if (expired) throw journalError('STORE_BUSY', cancelMessage);
        } else if (measure) {
          timing.setupMs = Math.max(0, Math.round(performance.now() - queueStarted));
          timing.flockMs = 0;
        }
      }
      if (!writer) {
        // Only this prefix of the existing FIFO may share the acquired flock.
        // Competing processes get a fresh kernel acquisition between batches.
        const throughTicket = Math.min(queue.lastTicket, ticket + WRITER_LEASE_MAX_OPERATIONS - 1);
        writer = await acquire(queueStarted, throughTicket);
      }
      const { check } = writer;
      const lease = { held: true, check, pending: new Set(), frames: 0 };
      held = lease;
      const context = new Map(lockContext.getStore() ?? []); context.set(root, lease);
      const bodyStarted = measure ? performance.now() : 0;
      try {
        let value, failure, failed = false;
        try {
          // The lock is held, so the wait is over. The operation itself is
          // real work and is not bounded.
          clearWaitGuards();
          if (expired) throw journalError('STORE_BUSY', cancelMessage);
          value = await lockContext.run(context, () => checkedOperation(check, operation));
        }
        catch (error) { failed = true; failure = error; }
        // A nested call may have been started without being awaited. Keep the
        // lock until every such operation settles, including nested work it
        // starts in turn. A hung operation remains a hold, not an early unlock.
        for (;;) {
          if (lease.pending.size) await Promise.allSettled([...lease.pending]);
          let checkFailure;
          try { await check(); } catch (error) { checkFailure = error; }
          if (lease.pending.size) continue;
          // No await between the final empty check and retiring this lease.
          // Later callbacks must queue behind operations already waiting.
          lease.held = false;
          if (checkFailure) throw checkFailure;
          if (failed) throw failure;
          if (queue.pending > 1 && ticket < writer.throughTicket && performance.now() < writer.reuseUntil) {
            queue.writer = writer;
            writer = null;
          }
          return value;
        }
      }
      finally {
        if (measure) timing.bodyMs = Math.max(0, Math.round(performance.now() - bodyStarted));
        lease.held = false;
      }
    } finally {
      try { await writer?.close(); } finally { retirePending(); }
    }
  });
  queue.tail = run.catch(() => {}).finally(retirePending);
  let result = run;
  if (timedWait || signal !== null) {
    // An expired or cancelled queued operation keeps its place but must never run.
    const guard = new Promise((_, reject) => {
      const cancelWait = (message) => {
        if (expired) return;
        expired = true;
        cancelMessage = message;
        clearWaitGuards();
        // A timed-out or cancelled waiter behind another operation cannot run.
        // Do not let abandoned polls occupy every slot needed by writers.
        if (!started) retirePending();
        cancelAcquire?.();
        reject(journalError('STORE_BUSY', message));
      };
      if (timedWait) {
        timer = setTimeout(() => cancelWait('Journal lock wait expired'), waitMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      if (signal !== null) {
        const onAbort = () => cancelWait('Journal lock wait cancelled');
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        detachSignal = () => signal.removeEventListener('abort', onAbort);
      }
    });
    result = Promise.race([run, guard]).finally(clearWaitGuards);
  }
  if (!measure) return result;
  return result.then(value => { report('settled'); return value; }, error => {
    if (expired && timing.queueWaitMs === null) timing.queueWaitMs = Math.max(0, Math.round(performance.now() - requestedAt));
    report('failed');
    throw error;
  });
}

export function createChildJournal({ rootDir, childId, fault = async () => {} }) {
  checkId(childId);
  const root = path.resolve(rootDir);
  const dir = path.join(root, 'history', childId);
  let state = null;
  let poisoned = false;
  const framePath = (seq) => path.join(dir, String(Math.floor((seq - 1) / 256)).padStart(6, '0'), `${String(seq).padStart(12, '0')}.json`);
  // Frames in one shard share one directory. Proving it per frame repeated
  // the same path walk, so the proof is kept per shard. A cached proof is
  // reused only when every ancestor is still the same non-symlink directory:
  // comparing the shard alone misses a moved parent re-linked by a symlink,
  // which still reaches the original inode.
  const provenShards = new Map();
  const shardProofs = new Map();
  const shardAncestors = (shard) => [root, path.join(root, 'history'), dir, shard];
  async function shardDirectory(seq) {
    const shard = path.dirname(framePath(seq));
    const proven = provenShards.get(shard);
    if (proven !== undefined) {
      let live = null;
      const ancestors = shardAncestors(shard);
      try {
        live = [];
        const stats = await Promise.all(ancestors.map(ancestor => fs.lstat(ancestor)));
        for (let i = 0; i < ancestors.length; i++) {
          const ancestor = ancestors[i], stat = stats[i];
          if (!stat.isDirectory() || stat.isSymbolicLink()) break;
          const expected = proven[i];
          if (!expected || expected.path !== ancestor || stat.dev !== expected.dev || stat.ino !== expected.ino) break;
          live.push(ancestor);
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        provenShards.delete(shard);
      }
      if (live !== null && live.length === ancestors.length) return shard;
      provenShards.delete(shard);
    }
    let inFlight = shardProofs.get(shard);
    if (!inFlight) {
      const work = (async () => {
        await safeDirectory(shard);
        const chain = [];
        for (const ancestor of shardAncestors(shard)) {
          const stat = await fs.lstat(ancestor);
          chain.push({ path: ancestor, dev: stat.dev, ino: stat.ino });
        }
        provenShards.set(shard, chain);
        if (provenShards.size > 128) provenShards.delete(provenShards.keys().next().value);
        return shard;
      })();
      inFlight = work.finally(() => {
        if (shardProofs.get(shard) === inFlight) shardProofs.delete(shard);
      });
      shardProofs.set(shard, inFlight);
    }
    return inFlight;
  }
  async function readFrame(seq, previous) {
    await shardDirectory(seq);
    const lease = lockContext.getStore()?.get(root);
    if (lease) lease.frames += 1;
    const bytes = await readFileBounded(framePath(seq), JOURNAL_LIMITS.frameBytes);
    let frame;
    try { frame = JSON.parse(bytes); } catch { throw journalError('STORE_CORRUPT', `Invalid journal JSON at ${childId}:${seq}`); }
    const { hash, ...payload } = frame;
    if (payload.v !== 1 || payload.childId !== childId || payload.seq !== seq ||
        !HASH.test(payload.prev ?? '') || (previous !== undefined && payload.prev !== previous) ||
        hash !== digest(JSON.stringify(payload))) throw journalError('STORE_CORRUPT', `Journal integrity failure at ${childId}:${seq}`);
    return { frame, bytes: bytes.length };
  }
  async function verifiedFrame(seq, headSeq) {
    const item = await readFrame(seq);
    const previous = seq > 1 ? (await readFrame(seq - 1)).frame.hash : ZERO;
    if (item.frame.prev !== previous || (seq < headSeq && (await readFrame(seq + 1)).frame.prev !== item.frame.hash))
      throw journalError('STORE_CORRUPT', `Journal chain mismatch at ${childId}:${seq}`);
    return item;
  }
  async function cleanPending(directory) {
    let names;
    try { names = await fs.readdir(directory); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const name of names) {
      if (!/^\.pending-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(name)) continue;
      const file = path.join(directory, name); const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid()) throw journalError('STORE_CORRUPT', 'Unsafe journal temporary file');
      // Exclusive root lock excludes an active publisher. This only unlinks a
      // private temporary name; a published final hard link stays intact.
      await fs.unlink(file);
    }
    await syncDirectory(directory);
  }
  async function recover() {
    await safeDirectory(dir);
    const result = { seq: 0, hash: ZERO, bytes: 0 };
    const shards = (await fs.readdir(dir)).filter((name) => name !== 'head.json' && !name.startsWith('.pending-')).sort();
    for (const shard of shards) {
      if (!/^\d{6}$/.test(shard)) throw journalError('STORE_CORRUPT', 'Unexpected journal shard');
      const shardDir = path.join(dir, shard);
      await safeDirectory(shardDir);
      const files = (await fs.readdir(shardDir)).filter((name) => !name.startsWith('.pending-')).sort();
      if (files.length > 256) throw journalError('STORE_CORRUPT', 'Journal shard is oversized');
      for (const name of files) {
        const seq = result.seq + 1;
        if (path.join(shardDir, name) !== framePath(seq)) throw journalError('STORE_CORRUPT', `Journal gap at ${childId}:${seq}`);
        const item = await readFrame(seq, result.hash);
        result.seq = seq; result.hash = item.frame.hash; result.bytes += item.bytes;
        if (seq > JOURNAL_LIMITS.entries || result.bytes > JOURNAL_LIMITS.historyBytes) throw journalError('HISTORY_FULL', 'Journal exceeds its quota');
      }
    }
    try {
      const { checksum, ...prior } = JSON.parse(await readFileBounded(path.join(dir, 'head.json'), 1024));
      if (checksum !== digest(JSON.stringify(prior)) || prior.childId !== childId || !Number.isSafeInteger(prior.seq) || prior.seq < 1 || prior.seq > result.seq ||
          (prior.seq > 0 && (await readFrame(prior.seq)).frame.hash !== prior.hash))
        throw journalError('STORE_CORRUPT', 'Recovery cannot discard a previously acknowledged head');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const shard of shards) await cleanPending(path.join(dir, shard));
    await cleanPending(dir);
    state = result;
    try {
      if (state.seq) { await fault('recovery-before-head'); await persistHead(); }
      poisoned = false;
    } catch (error) {
      poisoned = true;
      throw error;
    }
    return { ...state };
  }
  async function persistHead() {
    const value = { childId, ...state };
    await publishFile(path.join(dir, 'head.json'), JSON.stringify({ ...value, checksum: digest(JSON.stringify(value)) }), { replace: true });
  }
  async function headSignature() {
    // A poisoned journal has to go through the normal recovery path, so its
    // signature never matches and the caller reads the journal instead.
    if (poisoned) return 'poisoned';
    // The head file is replaced atomically whenever the journal advances, so
    // its identity and timestamps change with every commit. A reader that
    // only needs to know whether the journal moved uses this instead of
    // reading and verifying the head frame.
    try {
      const info = await fs.lstat(path.join(dir, 'head.json'), { bigint: true });
      if (!info.isFile()) return null;
      return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  async function current({ includeTip = false } = {}) {
    if (poisoned) throw journalError('WRITER_POISONED', 'Explicit recovery is required after an I/O failure');
    if (!state) {
      try {
        const { checksum, ...value } = JSON.parse(await readFileBounded(path.join(dir, 'head.json'), 1024));
        if (value.childId !== childId || checksum !== digest(JSON.stringify(value)) ||
            !Number.isSafeInteger(value.seq) || value.seq < 1 || value.seq > JOURNAL_LIMITS.entries ||
            !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > JOURNAL_LIMITS.historyBytes)
          throw journalError('STORE_CORRUPT', 'Invalid journal head cache');
        const item = await readFrame(value.seq).catch((error) => { if (error.code === 'ENOENT') throw journalError('STORE_CORRUPT', 'Committed head frame is missing'); throw error; });
        if (item.frame.hash !== value.hash) throw journalError('STORE_CORRUPT', 'Journal head cache diverged');
        state = { seq: value.seq, hash: value.hash, bytes: value.bytes };
        await cleanPending(dir);
        await cleanPending(path.dirname(framePath(state.seq)));
        await cleanPending(path.dirname(framePath(state.seq + 1)));
      } catch (error) { if (error.code !== 'ENOENT') throw error; return recover(); }
    }
    // A second process may have appended since this instance last held flock.
    try { await fs.lstat(framePath(state.seq + 1)); return recover(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (state.seq) {
      const { frame } = await verifiedFrame(state.seq, state.seq);
      if (frame.hash !== state.hash)
        throw journalError('STORE_CORRUPT', 'Previously observed journal head changed');
      if (includeTip) return { ...state, tip: frame };
    }
    return { ...state };
  }
  async function append(body) {
    return withJournalLock(root, async () => {
      if (poisoned) throw journalError('WRITER_POISONED', 'Reopen and verify the journal before another write');
      const head = await current();
      const payload = { v: 1, childId, seq: head.seq + 1, prev: head.hash, body };
      const frame = { ...payload, hash: digest(JSON.stringify(payload)) };
      const bytes = Buffer.from(JSON.stringify(frame));
      if (bytes.length > JOURNAL_LIMITS.frameBytes) throw journalError('FRAME_TOO_LARGE', 'Journal frame exceeds its byte bound');
      if (head.seq >= JOURNAL_LIMITS.entries || head.bytes + bytes.length > JOURNAL_LIMITS.historyBytes) throw journalError('HISTORY_FULL', 'Journal quota exhausted; preserved history requires owner-managed archival');
      try {
        await publishFile(framePath(frame.seq), bytes, { fault });
        state = { seq: frame.seq, hash: frame.hash, bytes: head.bytes + bytes.length };
        await persistHead();
        return { seq: frame.seq, hash: frame.hash, durable: true };
      } catch (error) { poisoned = true; throw error; }
    });
  }
  const NEED_EXCLUSIVE_PAGE_READ = Symbol('needExclusivePageRead');
  async function readPageWithHead({ beforeSeq, limit = 128, maxBytes = JOURNAL_LIMITS.pageBytes, expectedHead, useHeadCache = false, verifyTip = false } = {}) {
    if (useHeadCache && poisoned) throw NEED_EXCLUSIVE_PAGE_READ;
    // Proof pages must not recover or replay an intervening writer's work
    // under this lease. A changed or stale head invalidates the walk.
    const head = expectedHead !== undefined || useHeadCache ? await headCache() : await current();
    if (expectedHead !== undefined && (!head || head.seq !== expectedHead.seq || head.hash !== expectedHead.hash))
      throw journalError('SCOPE_PROOF_CHANGED', 'Journal changed during scope verification');
    if (!head) throw NEED_EXCLUSIVE_PAGE_READ;
    if (!Number.isInteger(limit) || limit < 1 || limit > 128 || !Number.isInteger(maxBytes) ||
        maxBytes < 1 || maxBytes > JOURNAL_LIMITS.pageBytes ||
        (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1 || beforeSeq > head.seq + 1))) throw journalError('INVALID_INPUT', 'Invalid journal page bounds');
    let seq = (beforeSeq ?? head.seq + 1) - 1;
    const entries = []; let bytes = 0;
    // Verify the tip frame before launching parallel frame batches so head
    // divergence fails early and a cold shard proof populates once per shard.
    const startSeq = seq;
    let tipItem = null;
    if (verifyTip && head.seq > 0) {
      tipItem = await readFrame(head.seq).catch(error => {
        if (error?.code === 'ENOENT') throw journalError('STORE_CORRUPT', 'Committed head frame is missing');
        throw error;
      });
      if (tipItem.frame.hash !== head.hash) throw journalError('STORE_CORRUPT', 'Journal head cache diverged');
    }
    let newer = null;
    if (startSeq > 0 && startSeq < head.seq) {
      newer = tipItem && startSeq + 1 === head.seq ? tipItem.frame : (await readFrame(startSeq + 1)).frame;
    } else if (tipItem && startSeq === head.seq) {
      if (tipItem.bytes > maxBytes) throw journalError('PAGE_TOO_SMALL', 'A frame exceeds the requested page byte bound');
      entries.push(tipItem.frame);
      bytes += tipItem.bytes;
      seq -= 1;
      newer = tipItem.frame;
    }
    // Check each selected frame once, then verify the two page boundaries.
    // Bounded batches avoid serial disk round trips without changing order.
    let stopped = false;
    while (seq > 0 && entries.length < limit && !stopped) {
      const count = Math.min(8, seq, limit - entries.length);
      const batch = await Promise.all(Array.from({ length: count }, (_, i) =>
        readFrame(seq - i).then(value => ({ value }), error => ({ error }))));
      for (const result of batch) {
        if (result.error) throw result.error;
        const item = result.value;
        if (newer && newer.prev !== item.frame.hash)
          throw journalError('STORE_CORRUPT', 'Journal page chain mismatch');
        if (bytes + item.bytes > maxBytes) {
          if (!entries.length) throw journalError('PAGE_TOO_SMALL', 'A frame exceeds the requested page byte bound');
          stopped = true; break;
        }
        entries.push(item.frame); bytes += item.bytes; seq -= 1; newer = item.frame;
      }
    }
    if (entries.length) {
      const previous = seq > 0 ? (await readFrame(seq)).frame.hash : ZERO;
      if (newer.prev !== previous) throw journalError('STORE_CORRUPT', 'Journal page chain mismatch');
    }
    return { entries: entries.reverse(), nextBeforeSeq: seq > 0 ? seq + 1 : null,
      head: { ...head }, bytes };
  }
  async function readPage({ beforeSeq, limit = 128, maxBytes = JOURNAL_LIMITS.pageBytes, expectedHead, waitMs } = {}) {
    const args = { beforeSeq, limit, maxBytes, expectedHead };
    if (journalLockHeldInContext(root)) {
      return withJournalLock(root, () => readPageWithHead({ ...args, useHeadCache: expectedHead !== undefined }),
        { label: 'readPage' });
    }
    if (journalSharedLockHeldInContext(root)) {
      try {
        return await withJournalSharedLock(root, () =>
          readPageWithHead({ ...args, useHeadCache: true, verifyTip: expectedHead === undefined }));
      } catch (error) {
        if (error === NEED_EXCLUSIVE_PAGE_READ) {
          throw journalError(expectedHead !== undefined ? 'SCOPE_PROOF_CHANGED' : 'STORE_BUSY',
            'Journal page requires exclusive lock');
        }
        throw error;
      }
    }
    const lockOptions = { label: 'readPage', ...(Number.isFinite(waitMs) && waitMs >= 0 ? { waitMs } : {}) };
    let sharedFailedInBody = false;
    try {
      return await withJournalSharedLock(root, async () => {
        try {
          return await readPageWithHead({ ...args, useHeadCache: true, verifyTip: expectedHead === undefined });
        } catch (error) {
          sharedFailedInBody = true;
          throw error;
        }
      });
    } catch (error) {
      if (error === NEED_EXCLUSIVE_PAGE_READ) {
        return withJournalLock(root, () => readPageWithHead({ ...args, useHeadCache: expectedHead !== undefined }), lockOptions);
      }
      if (!sharedFailedInBody && (error?.code === 'STORE_BUSY' ||
          ['ENOENT', 'STORE_CORRUPT', 'INVALID_ROOT', 'UNSUPPORTED_FILESYSTEM'].includes(error?.code))) {
        return withJournalLock(root, () => readPageWithHead({ ...args, useHeadCache: expectedHead !== undefined }), lockOptions);
      }
      throw error;
    }
  }
  async function readEntry(seq) {
    return withJournalLock(root, async () => {
      const head = await current({ includeTip: true });
      if (!Number.isSafeInteger(seq) || seq < 1 || seq > head.seq) throw journalError('INVALID_INPUT', 'Journal sequence is not committed');
      // Only reuse the tip verified under this lock. Recovery returns a head alone.
      if (seq === head.seq && head.tip) return head.tip;
      return (await verifiedFrame(seq, head.seq)).frame;
    });
  }
  // The head cache is published atomically and carries its own checksum, so a
  // reader can learn the committed sequence without deriving the head again.
  // It says nothing about the frame chain, so a reader that uses it still has
  // to verify the frame it reads against its neighbour.
  async function headCache() {
    if (poisoned) return null;
    try {
      const { checksum, ...value } = JSON.parse(await readFileBounded(path.join(dir, 'head.json'), 1024));
      if (value.childId !== childId || checksum !== digest(JSON.stringify(value)) ||
          !Number.isSafeInteger(value.seq) || value.seq < 1 || value.seq > JOURNAL_LIMITS.entries ||
          !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > JOURNAL_LIMITS.historyBytes ||
          !HASH.test(value.hash ?? '')) return null;
      // A final frame can survive an interrupted append before head.json is
      // replaced. Treat that cache as stale so the normal recovery path
      // adopts the newer frame instead of returning an older projection.
      try { await fs.lstat(framePath(value.seq + 1)); return null; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      return { seq: value.seq, hash: value.hash, bytes: value.bytes };
    } catch { return null; }
  }
  // A reader that already knows which sequence is committed reads that frame
  // without deriving the head again. The frame and its neighbour are still
  // verified; only the head derivation and the root lock are skipped.
  async function readCommitted(seq, headSeq) {
    if (!Number.isSafeInteger(seq) || seq < 1) throw journalError('INVALID_INPUT', 'Journal sequence is not committed');
    return (await verifiedFrame(seq, Number.isSafeInteger(headSeq) ? headSeq : seq)).frame;
  }
  // The genesis frame never changes. A reader that knows the committed head
  // reads it with the same checks a head-derived read would make, without
  // deriving that head again.
  async function readGenesis(headSeq) {
    return (await verifiedFrame(1, Number.isSafeInteger(headSeq) && headSeq > 1 ? headSeq : 1)).frame;
  }
  async function putArtifact(content) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    if (!bytes.length || bytes.length > JOURNAL_LIMITS.artifactBytes) throw journalError('ARTIFACT_TOO_LARGE', 'Artifact must contain 1 byte to 16 MiB');
    return withJournalLock(root, async () => {
      const artifacts = path.join(root, 'artifacts', childId);
      await safeDirectory(artifacts);
      const hash = digest(bytes); const file = path.join(artifacts, hash);
      let total = 0;
      for (const name of await fs.readdir(artifacts)) {
        const stat = await fs.lstat(path.join(artifacts, name));
        if (!stat.isFile() || stat.isSymbolicLink()) throw journalError('STORE_CORRUPT', 'Unsafe artifact');
        total += stat.size;
      }
      try {
        const prior = await readFileBounded(file, JOURNAL_LIMITS.artifactBytes);
        if (!prior.equals(bytes)) throw journalError('STORE_CORRUPT', 'Artifact digest collision or corruption');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (total + bytes.length > JOURNAL_LIMITS.artifactTotalBytes) throw journalError('ARTIFACT_QUOTA', 'Artifact quota exhausted');
        await publishFile(file, bytes, { fault });
      }
      return { sha256: hash, bytes: bytes.length };
    });
  }
  async function readArtifact(ref) {
    if (!HASH.test(ref?.sha256 ?? '') || !Number.isInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > JOURNAL_LIMITS.artifactBytes) throw journalError('INVALID_INPUT', 'Invalid artifact reference');
    await safeDirectory(path.join(root, 'artifacts', childId));
    const bytes = await readFileBounded(path.join(root, 'artifacts', childId, ref.sha256), JOURNAL_LIMITS.artifactBytes);
    if (bytes.length !== ref.bytes || digest(bytes) !== ref.sha256) throw journalError('ARTIFACT_CORRUPT', 'Artifact length or digest mismatch');
    return bytes;
  }
  return Object.freeze({ append, readPage, readEntry, putArtifact, readArtifact,
    head: () => withJournalLock(root, current),
    headSignature: () => headSignature(),
    headCache: () => headCache(),
    readCommitted: (seq, headSeq) => readCommitted(seq, headSeq),
    readGenesis: (headSeq) => readGenesis(headSeq),
    recover: () => withJournalLock(root, recover) });
}

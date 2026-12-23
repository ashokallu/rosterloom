// Durable, fail-closed ownership of one council responsibility. A transfer
// receipt is never evidence that a provider received or completed a prompt.
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, constants, fstatSync, openSync, readFileSync, promises as fs } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { withJournalLock, publishFile, readFileBounded, digest, journalError } from './child-task-journal.mjs';
import { attachSendIntent } from './host-send-intent.mjs';
import {
  checkoutTargetId,
  producerStable,
  sameChildResumeBindingProblem,
  transferableWriterBindingProblem,
  writerBindingFingerprint,
  writerBindingProblem,
} from './host-writer-release-producer.mjs';
import { isTrustedHostScopeReceipt } from './host-trusted-host-scopes.mjs';
import { writerScopeGenerationProblem } from './host-writer-scope.mjs';

const ID = /^[A-Za-z0-9:._-]{1,256}$/;
const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_RECORD = 64 * 1024;
const valid = (value) => typeof value === 'string' && ID.test(value);
const observedAuthorityLockContext = new AsyncLocalStorage();

// This anchors a future per-UID transaction owner, but does not authorize any
// checkout or prove that older hosts have been drained. In particular, a
// locally consistent directory is not proof that another mount namespace sees
// the same inode or that an old binary cannot restart.
async function inspectCanonicalAuthority({ initialize = false } = {}, operation = null) {
  if (typeof initialize !== 'boolean') throw journalError('INVALID_INPUT', 'Invalid authority initialization request');
  const uid = process.getuid(), account = os.userInfo();
  const home = account.homedir;
  if (uid !== process.geteuid() || account.uid !== uid || typeof home !== 'string' ||
      !path.isAbsolute(home) || path.normalize(home) !== home || home === '/') {
    throw journalError('CANONICAL_AUTHORITY_ACCOUNT_INVALID', 'OS account home or uid is invalid');
  }
  const parts = ['.local', 'state', 'codex-desktop', 'acp-authority-v1'];
  const root = path.join(home, ...parts), handles = [], anchors = [];
  const identity = info => `${info.dev}:${info.ino}`;
  const check = async () => {
    for (const anchor of anchors) {
      const held = await anchor.handle.stat({ bigint: true });
      const named = await fs.lstat(anchor.path, { bigint: true });
      if (!held.isDirectory() || !named.isDirectory() || named.isSymbolicLink() ||
          held.uid !== BigInt(uid) || named.uid !== BigInt(uid) ||
          (held.mode & 0o022n) !== 0n || (named.mode & 0o022n) !== 0n ||
          identity(held) !== anchor.identity || identity(named) !== anchor.identity ||
          await fs.realpath(anchor.path) !== anchor.path ||
          (anchor.private && ((held.mode | named.mode) & 0o077n) !== 0n)) {
        throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Account authority directory changed or is unsafe');
      }
    }
  };
  try {
    let current = home;
    let handle = await fs.open(home, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    handles.push(handle);
    let info = await handle.stat({ bigint: true });
    anchors.push({ path: current, handle, identity: identity(info), private: false });
    await check();
    for (const [index, part] of parts.entries()) {
      const anchored = `/proc/self/fd/${handle.fd}/${part}`;
      if (initialize) {
        try { await fs.mkdir(anchored, { mode: 0o700 }); await handle.sync(); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      let next;
      try { next = await fs.open(anchored, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) {
        if (error.code === 'ENOENT' && !initialize) return { ok: false, authoritative: false, ready: false, reason: 'authority-not-initialized' };
        throw error;
      }
      handles.push(next); current = path.join(current, part); handle = next;
      info = await handle.stat({ bigint: true });
      anchors.push({ path: current, handle, identity: identity(info), private: index === parts.length - 1 });
      await check();
    }
    // Unlike an ordinary scratch journal, this anchor must survive a reboot;
    // tmpfs cannot provide durable authority, even when it is locally owned.
    const supportedFs = new Set([0xef53, 0x9123683e, 0x58465342, 0x794c7630]);
    if (!supportedFs.has(Number((await fs.statfs(`/proc/self/fd/${handle.fd}`)).type)))
      throw journalError('CANONICAL_AUTHORITY_FILESYSTEM_UNSUPPORTED', 'Authority requires a qualified local filesystem');
    const anchoredRoot = `/proc/self/fd/${handle.fd}`;
    const present = async name => {
      try { await fs.lstat(`${anchoredRoot}/${name}`); return true; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    };
    const markerPresent = await present('authority.identity.json');
    const lockPresent = await present('authority.lock');
    if ((!markerPresent && lockPresent) || (markerPresent && !lockPresent))
      throw journalError('CANONICAL_AUTHORITY_IDENTITY_MISSING', 'Authority identity or stable lock is missing');
    if (!markerPresent && !initialize) return { ok: false, authoritative: false, ready: false, reason: 'authority-not-initialized' };
    const currentBootId = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    if (!/^[a-f0-9-]{8,64}$/u.test(currentBootId))
      throw journalError('CANONICAL_AUTHORITY_BOOT_INVALID', 'Boot identity is unavailable');
    // Exclusive creation serializes first initialization without claiming that
    // this file is a transaction lock. A partial creation holds for recovery;
    // a racing initializer must retry after the winner publishes the marker.
    const inspectAnchor = async () => {
      await check();
      if (!await present('authority.identity.json')) {
        if (!initialize || markerPresent || lockPresent || await present('authority.lock'))
          throw journalError('CANONICAL_AUTHORITY_IDENTITY_MISSING', 'Authority identity is missing');
        const lockNonce = randomUUID();
        let lockFile;
        try {
          lockFile = await fs.open(`${anchoredRoot}/authority.lock`,
            constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        } catch (error) {
          if (error.code === 'EEXIST')
            throw journalError('CANONICAL_AUTHORITY_INITIALIZING', 'Authority initialization must be retried');
          throw error;
        }
        let lock;
        try {
          await lockFile.writeFile(`ACP-CANONICAL-LOCK/1 ${lockNonce}\n`);
          await lockFile.sync(); lock = await lockFile.stat({ bigint: true });
        } finally { await lockFile.close(); }
        await handle.sync();
        const marker = { schema: 1, uid, home, homeIdentity: anchors[0].identity,
          rootIdentity: anchors.at(-1).identity, lockIdentity: identity(lock), lockNonce,
          authorityId: randomUUID(), createdBootId: currentBootId };
        const file = await fs.open(`${anchoredRoot}/authority.identity.json`,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try { await file.writeFile(JSON.stringify(marker) + '\n'); await file.sync(); }
        finally { await file.close(); }
        await handle.sync();
      }
      const file = await fs.open(`${anchoredRoot}/authority.identity.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let marker;
      try {
        const before = await file.stat({ bigint: true });
        if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n ||
            (before.mode & 0o077n) !== 0n || before.size > 4096n)
          throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Authority identity is unsafe');
        const bytes = Buffer.alloc(4097); let offset = 0;
        while (offset < bytes.length) {
          const result = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!result.bytesRead) break;
          offset += result.bytesRead;
        }
        const after = await file.stat({ bigint: true });
        const named = await fs.lstat(`${anchoredRoot}/authority.identity.json`, { bigint: true });
        if (BigInt(offset) !== before.size || [after, named].some(value =>
          !value.isFile() || value.uid !== before.uid || value.nlink !== 1n || value.mode !== before.mode ||
          value.dev !== before.dev || value.ino !== before.ino || value.size !== before.size ||
          value.mtimeNs !== before.mtimeNs || value.ctimeNs !== before.ctimeNs))
          throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Authority identity changed while reading');
        try { marker = JSON.parse(bytes.subarray(0, offset).toString('utf8')); }
        catch { throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Authority identity is malformed'); }
      } finally { await file.close(); }
      if (!marker || Object.keys(marker).sort().join(',') !==
          'authorityId,createdBootId,home,homeIdentity,lockIdentity,lockNonce,rootIdentity,schema,uid' ||
          marker.schema !== 1 || marker.uid !== uid || marker.home !== home ||
          marker.homeIdentity !== anchors[0].identity || marker.rootIdentity !== anchors.at(-1).identity ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(marker.authorityId ?? '') ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(marker.lockNonce ?? '') ||
          !/^[a-f0-9-]{8,64}$/u.test(marker.createdBootId ?? ''))
        throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Authority identity does not match the account and lock');
      const lockFile = await fs.open(`${anchoredRoot}/authority.lock`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const before = await lockFile.stat({ bigint: true });
        if (!before.isFile() || before.uid !== BigInt(uid) || before.nlink !== 1n ||
            (before.mode & 0o077n) !== 0n || before.size > 128n || identity(before) !== marker.lockIdentity)
          throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Authority lock is unsafe');
        const bytes = Buffer.alloc(129); let offset = 0;
        while (offset < bytes.length) {
          const result = await lockFile.read(bytes, offset, bytes.length - offset, offset);
          if (!result.bytesRead) break;
          offset += result.bytesRead;
        }
        const after = await lockFile.stat({ bigint: true });
        const named = await fs.lstat(`${anchoredRoot}/authority.lock`, { bigint: true });
        if (BigInt(offset) !== before.size || bytes.subarray(0, offset).toString('utf8') !== `ACP-CANONICAL-LOCK/1 ${marker.lockNonce}\n` ||
            [after, named].some(value => !value.isFile() || value.uid !== before.uid || value.nlink !== 1n ||
              value.mode !== before.mode || value.dev !== before.dev || value.ino !== before.ino ||
              value.size !== before.size || value.mtimeNs !== before.mtimeNs || value.ctimeNs !== before.ctimeNs))
          throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Authority lock changed or lost its nonce');
      } finally { await lockFile.close(); }
      await check();
      return { ok: true, authoritative: false, ready: false, reason: 'migration-and-scope-unproven',
        uid, root, authorityId: marker.authorityId, rootIdentity: marker.rootIdentity,
        lockIdentity: marker.lockIdentity, currentBootId, sameBoot: marker.createdBootId === currentBootId };
    };
    const observed = await inspectAnchor();
    if (operation === null) return observed;
    if (!observed.ok) return observed;
    // This is a serialization primitive for future integration, not authority
    // to mutate a checkout. The history ledger, migration and host cutover are
    // not yet joined to it. Keep the account directory and original lock file
    // descriptors open until the operation settles, and recheck the anchor
    // while holding that exact lock.
    const lockFile = await fs.open(`${anchoredRoot}/authority.lock`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let child, ended;
    try {
      if (identity(await lockFile.stat({ bigint: true })) !== observed.lockIdentity)
        throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Authority lock changed before acquisition');
      child = spawn('/bin/sh', ['-c', '/usr/bin/flock --exclusive --wait 10 3 || exit $?; printf "READY\\n"; cat >/dev/null'],
        { stdio: ['pipe', 'pipe', 'pipe', lockFile.fd], env: { PATH: '/usr/bin:/bin', LANG: 'C' } });
      child.stdin.on('error', () => {});
      ended = new Promise(resolve => { child.once('error', resolve); child.once('exit', resolve); });
      await new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => { child.kill('SIGTERM');
          reject(journalError('CANONICAL_AUTHORITY_BUSY', 'Authority lock timed out')); }, 12_000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', () => { clearTimeout(timer);
          reject(journalError('CANONICAL_AUTHORITY_BUSY', 'Authority lock was not acquired')); });
        child.stdout.on('data', data => {
          output += data.toString();
          if (output === 'READY\n') { clearTimeout(timer); resolve(); }
          else if (output.length > 64) { clearTimeout(timer);
            reject(journalError('CANONICAL_AUTHORITY_CHANGED', 'Invalid authority-lock handshake')); }
        });
      });
      const verify = async () => {
        const current = await inspectAnchor();
        const held = await lockFile.stat({ bigint: true });
        if (!current.ok || current.authorityId !== observed.authorityId ||
            current.rootIdentity !== observed.rootIdentity || current.lockIdentity !== observed.lockIdentity ||
            current.currentBootId !== observed.currentBootId || identity(held) !== observed.lockIdentity)
          throw journalError('CANONICAL_AUTHORITY_CHANGED', 'Authority changed while locked');
      };
      await verify();
      const lease = { held: true };
      let value, failure, failed = false;
      try { value = await observedAuthorityLockContext.run(lease, operation); }
      catch (error) { failure = error; failed = true; }
      finally { lease.held = false; }
      await verify();
      if (failed) throw failure;
      return { ...observed, value };
    } finally {
      child?.stdin.end();
      if (ended) await ended;
      child?.stdin.destroy();
      await lockFile.close();
    }
  } finally {
    for (const handle of handles.reverse()) await handle.close();
  }
}

async function observeCanonicalAuthority(options) {
  return inspectCanonicalAuthority(options);
}

async function withObservedCanonicalAuthorityLock(options, operation) {
  if (typeof operation !== 'function') throw journalError('INVALID_INPUT', 'Authority lock needs an operation');
  if (observedAuthorityLockContext.getStore()?.held === true)
    throw journalError('CANONICAL_AUTHORITY_REENTRANT', 'Authority lock cannot be nested');
  return inspectCanonicalAuthority(options, operation);
}

export function transferLaneKey({ parentTaskId, role, phaseId, logicalSeatId }) {
  if (![parentTaskId, role, phaseId, logicalSeatId].every(valid))
    throw journalError('INVALID_INPUT', 'Transfer lane needs exact task, role, phase and lineage identities');
  // Role and phase remain validated inputs, but ownership follows the same
  // lineage across producer transitions. A phase-specific key would let one
  // ancestor fork into two different later phases.
  return digest(JSON.stringify([parentTaskId, logicalSeatId]));
}

export function checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath }) {
  if (![parentTaskId, creatorChildId].every(valid) ||
      typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath) ||
      path.normalize(worktreePath) !== worktreePath) {
    throw journalError('INVALID_INPUT', 'Checkout ownership key needs exact task, creator child and canonical path');
  }
  return digest(JSON.stringify([parentTaskId, creatorChildId, worktreePath]));
}

// The journal supplies the activation digest from a completed reopen. A
// release can replace the history digest for that epoch, so verify the
// release in its own right before accepting the separate activation witness.
export function matchesLegacyCheckoutActivation(lock, childId, { ownerEpoch, retainedStateDigest }) {
  const history = lock.history;
  if (!Array.isArray(history)) return false;
  const isManualNull = retainedStateDigest === null && Array.isArray(history) && history.some(e => e.ownerEpoch === ownerEpoch && e.retainedStateDigest === null);
  if (!isManualNull && !HASH.test(retainedStateDigest ?? '')) return false;
  const matching = history.filter(entry => entry.ownerEpoch === ownerEpoch);
  if (matching.length !== 1) return false;
  const [entry] = matching;
  if (entry.childId !== childId || entry.reusedFromChildId !== childId ||
      !Number.isFinite(Date.parse(entry.acquiredAt))) return false;
  if (entry.reconciledAt == null && entry.releaseEvidenceDigest == null && entry.releaseWriterBindingDigest == null)
    return entry.retainedStateDigest === retainedStateDigest;
  if (!HASH.test(entry.retainedStateDigest ?? '') || !HASH.test(entry.releaseEvidenceDigest ?? '') ||
      !HASH.test(entry.releaseWriterBindingDigest ?? '') ||
      !(Date.parse(entry.reconciledAt) >= Date.parse(entry.acquiredAt))) return false;
  if (ownerEpoch === lock.ownerEpoch) {
    return lock.state === 'released' && lock.activeChildId === childId && lock.reconciledByChildId === childId &&
      lock.reconciledAt === entry.reconciledAt && lock.releasedStateDigest === entry.retainedStateDigest &&
      lock.retainedStateDigest === entry.retainedStateDigest && lock.releaseEvidenceDigest === entry.releaseEvidenceDigest &&
      lock.releaseWriterBindingDigest === entry.releaseWriterBindingDigest && lock.writerBinding != null &&
      writerBindingFingerprint(lock.writerBinding) === entry.releaseWriterBindingDigest;
  }
  const successor = history[history.indexOf(entry) + 1];
  return ownerEpoch < lock.ownerEpoch && successor?.ownerEpoch === ownerEpoch + 1 &&
    successor.reusedFromChildId === childId && successor.acquiredAt === entry.releasedAt &&
    Date.parse(entry.releasedAt) >= Date.parse(entry.reconciledAt);
}

export function createChildTransferLedger({ rootDir } = {}) {
  if (!path.isAbsolute(rootDir ?? '')) throw journalError('INVALID_ROOT', 'Transfer ledger needs an absolute child-task root');
  const root = path.resolve(rootDir);
  const bootId = randomUUID();
  const transferFile = (id) => path.join(root, 'transfers', `${id}.json`);
  const laneFile = (key) => path.join(root, 'transfer-lanes', `${key}.json`);
  const idempotencyFile = (key) => path.join(root, 'transfer-keys', `${key}.json`);
  const checkoutLockFile = (key) => path.join(root, 'checkout-locks', `${key}.json`);
  const locked = (fn) => withJournalLock(root, fn);
  async function readJson(file) {
    try { return JSON.parse(await readFileBounded(file, MAX_RECORD)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async function readTransfer(id) {
    if (!valid(id)) throw journalError('INVALID_INPUT', 'Invalid transfer ID');
    const record = await readJson(transferFile(id));
    if (!record) return null;
    const { integrity, ...body } = record;
    if (body.schema !== 1 || body.transferId !== id || !HASH.test(integrity ?? '') ||
        digest(JSON.stringify(body)) !== integrity) throw journalError('STORE_CORRUPT', 'Transfer record integrity failed');
    return body;
  }
  async function writeTransfer(body) {
    const encoded = JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) });
    if (Buffer.byteLength(encoded) > MAX_RECORD) throw journalError('INVALID_INPUT', 'Transfer record exceeds its bound');
    await publishFile(transferFile(body.transferId), encoded, { replace: true });
  }
  async function readLane(key) {
    if (!HASH.test(key)) throw journalError('INVALID_INPUT', 'Invalid lane key');
    const lane = await readJson(laneFile(key));
    if (!lane) return null;
    const { integrity, ...body } = lane;
    if (body.key !== key || !Number.isSafeInteger(body.epoch) || body.epoch < 0 ||
        !valid(body.activeChildId) || !HASH.test(integrity ?? '') ||
        digest(JSON.stringify(body)) !== integrity)
      throw journalError('STORE_CORRUPT', 'Transfer lane integrity failed');
    return body;
  }
  async function writeLane(lane) {
    await publishFile(laneFile(lane.key), JSON.stringify({ ...lane,
      integrity: digest(JSON.stringify(lane)) }), { replace: true });
  }
  function validateCheckoutLock(record, key) {
    if (!record) return null;
    const { integrity, ...body } = record;
    if (body.schema !== 1 || body.key !== key || !valid(body.parentTaskId) ||
        !valid(body.creatorChildId) || !valid(body.activeChildId) ||
        !Number.isSafeInteger(body.ownerEpoch) || body.ownerEpoch < 1 ||
        typeof body.worktreePath !== 'string' || !path.isAbsolute(body.worktreePath) ||
        !['active', 'reserved', 'released', 'reconciliation-required'].includes(body.state) ||
        !HASH.test(integrity ?? '') || digest(JSON.stringify(body)) !== integrity) {
      throw journalError('STORE_CORRUPT', 'Checkout ownership lock integrity failed');
    }
    if (Object.hasOwn(body, 'inventoryBaseHead') &&
        (typeof body.inventoryBaseHead !== 'string' || !COMMIT.test(body.inventoryBaseHead)))
      throw journalError('STORE_CORRUPT', 'Checkout refresh baseline is malformed');
    if (body.scopedRefresh != null && !validScopedRefresh(body.scopedRefresh))
      throw journalError('STORE_CORRUPT', 'Scoped checkout refresh is malformed');
    if (body.workspaceRefreshId != null && !valid(body.workspaceRefreshId))
      throw journalError('STORE_CORRUPT', 'Checkout refresh fence is malformed');
    if (body.workspaceRepair != null && (!valid(body.workspaceRepair.id) ||
        !COMMIT.test(body.workspaceRepair.sourceHead ?? '') ||
        !Number.isSafeInteger(body.workspaceRepair.epoch) ||
        !['pending', 'held', 'verified'].includes(body.workspaceRepair.state)))
      throw journalError('STORE_CORRUPT', 'Checkout repair record is malformed');
    if (body.releasedIntentId != null && !valid(body.releasedIntentId))
      throw journalError('STORE_CORRUPT', 'Checkout release intent is malformed');
    if (body.priorReleasedIntentId != null && !valid(body.priorReleasedIntentId))
      throw journalError('STORE_CORRUPT', 'Checkout prior release intent is malformed');
    if (Object.hasOwn(body, 'writerBinding')) {
      const problem = writerBindingProblem(body.writerBinding);
      if (problem) throw journalError('STORE_CORRUPT',
        `Checkout writer binding is invalid (${problem})`);
      if (body.writerBinding.childId !== body.activeChildId ||
          body.writerBinding.creatorChildId !== body.creatorChildId ||
          body.writerBinding.targetId !== checkoutTargetId(body.worktreePath) ||
          body.writerBinding.ownerEpoch !== body.ownerEpoch) {
        throw journalError('STORE_CORRUPT', 'Checkout writer binding belongs to another generation');
      }
    }
    if (Object.hasOwn(body, 'releaseWriterBindingDigest') &&
        body.releaseWriterBindingDigest !== null &&
        !HASH.test(body.releaseWriterBindingDigest ?? '')) {
      throw journalError('STORE_CORRUPT', 'Checkout release writer binding is malformed');
    }
    if (Object.hasOwn(body, 'releaseWriterBindingDigest') &&
        body.releaseWriterBindingDigest !== null &&
        !Object.hasOwn(body, 'writerBinding')) {
      throw journalError('STORE_CORRUPT', 'Checkout release writer binding is missing');
    }
    if (Object.hasOwn(body, 'releaseWriterBindingDigest') &&
        body.releaseWriterBindingDigest !== null &&
        writerBindingFingerprint(body.writerBinding) !== body.releaseWriterBindingDigest) {
      throw journalError('STORE_CORRUPT', 'Checkout release writer binding does not match');
    }
    if (Object.hasOwn(body, 'priorReleaseWriterBindingDigest') &&
        body.priorReleaseWriterBindingDigest !== null &&
        !HASH.test(body.priorReleaseWriterBindingDigest ?? '')) {
      throw journalError('STORE_CORRUPT', 'Checkout prior release writer binding is malformed');
    }
    if (Object.hasOwn(body, 'priorReleaseWriterBindingDigest') &&
        body.priorReleaseWriterBindingDigest !== null &&
        !Object.hasOwn(body, 'priorWriterBinding')) {
      throw journalError('STORE_CORRUPT', 'Checkout prior release writer binding is missing');
    }
    if (Object.hasOwn(body, 'priorWriterBinding')) {
      const problem = writerBindingProblem(body.priorWriterBinding);
      if (problem || body.priorWriterBinding.targetId !== checkoutTargetId(body.worktreePath) ||
          body.priorWriterBinding.creatorChildId !== body.creatorChildId ||
          body.priorWriterBinding.childId !== body.priorReleaseChildId ||
          body.priorWriterBinding.ownerEpoch !== body.priorReleaseEpoch)
        throw journalError('STORE_CORRUPT', 'Checkout prior writer binding is invalid');
      if (Object.hasOwn(body, 'priorReleaseWriterBindingDigest') &&
          body.priorReleaseWriterBindingDigest !== null &&
          writerBindingFingerprint(body.priorWriterBinding) !== body.priorReleaseWriterBindingDigest)
        throw journalError('STORE_CORRUPT', 'Checkout prior release writer binding does not match');
    }
    if (body.trustedHostRelease != null &&
        transferableWriterBindingProblem(body.writerBinding, body.trustedHostRelease))
      throw journalError('STORE_CORRUPT', 'Checkout trusted-host release is invalid');
    if (body.priorTrustedHostRelease != null &&
        transferableWriterBindingProblem(body.priorWriterBinding, body.priorTrustedHostRelease))
      throw journalError('STORE_CORRUPT', 'Checkout prior trusted-host release is invalid');
    if (Object.hasOwn(body, 'writerScopeGeneration')) {
      const scope = body.writerScopeGeneration;
      const problem = writerScopeGenerationProblem(scope);
      if (problem || scope.childId !== body.activeChildId ||
          scope.creatorChildId !== body.creatorChildId ||
          scope.parentTaskId !== body.parentTaskId ||
          scope.ownerEpoch !== body.ownerEpoch ||
          scope.targetPath !== body.worktreePath ||
          scope.targetMode !== 'isolated-worktree') {
        throw journalError('STORE_CORRUPT', 'Checkout writer scope belongs to another generation');
      }
    }
    if (Object.hasOwn(body, 'sameChildResume')) {
      const resume = body.sameChildResume;
      const expectedKeys = resume && resume.manualAsIs === true
        ? 'attemptId,manualAsIs,previousIntentId,previousRetainedStateDigest,previousTransferId,retainedStateDigest,writerBindingDigest'
        : 'attemptId,previousIntentId,previousRetainedStateDigest,previousTransferId,retainedStateDigest,writerBindingDigest';
      const isManual = resume?.manualAsIs === true;
      if (!resume || typeof resume !== 'object' || Array.isArray(resume) ||
          Object.keys(resume).sort().join(',') !== expectedKeys ||
          !valid(resume.attemptId) || !HASH.test(resume.writerBindingDigest ?? '') ||
          // Manual as-is preserves the prior durable binding without a
          // fresh content digest; any existing digest stays only as
          // historical metadata and is never re-certified.
          (!isManual && !HASH.test(resume.retainedStateDigest ?? '')) ||
          (isManual && resume.retainedStateDigest !== null && !HASH.test(resume.retainedStateDigest ?? '')) ||
          (resume.previousIntentId !== null && !valid(resume.previousIntentId)) ||
          (resume.previousTransferId !== null && !valid(resume.previousTransferId)) ||
          (resume.previousRetainedStateDigest !== null && !HASH.test(resume.previousRetainedStateDigest ?? '')) ||
          body.state !== 'reserved' || body.activeChildId !== body.reservedForChildId ||
          !Number.isSafeInteger(body.reservedEpoch) || body.reservedEpoch !== body.ownerEpoch + 1 ||
          body.retainedStateDigest !== resume.retainedStateDigest ||
          sameChildResumeBindingProblem(body.writerBinding) ||
          writerBindingFingerprint(body.writerBinding) !== resume.writerBindingDigest)
        throw journalError('STORE_CORRUPT', 'Same-child resume reservation is invalid');
    }
    if (Object.hasOwn(body, 'handoffContactPossible') &&
        (typeof body.handoffContactPossible !== 'boolean' || body.state !== 'reserved' ||
         Object.hasOwn(body, 'sameChildResume'))) {
      throw journalError('STORE_CORRUPT', 'Checkout handoff contact marker is invalid');
    }
    if (Object.hasOwn(body, 'priorWriterScopeGeneration')) {
      const scope = body.priorWriterScopeGeneration;
      const problem = writerScopeGenerationProblem(scope);
      if (problem || scope.childId !== body.priorReleaseChildId ||
          scope.creatorChildId !== body.creatorChildId ||
          scope.parentTaskId !== body.parentTaskId ||
          scope.ownerEpoch !== body.priorReleaseEpoch ||
          scope.targetPath !== body.worktreePath ||
          scope.targetMode !== 'isolated-worktree') {
        throw journalError('STORE_CORRUPT', 'Checkout prior writer scope belongs to another generation');
      }
    }
    if (Object.hasOwn(body, 'relocatedFrom') && body.relocatedFrom !== null) {
      if (relocatedFromProblem(body.relocatedFrom, body.worktreePath)) {
        throw journalError('STORE_CORRUPT', 'Checkout relocation provenance is invalid');
      }
    }
    return body;
  }
  function relocatedFromProblem(from, worktreePath) {
    return !from || typeof from !== 'object' || Array.isArray(from) ||
      !valid(from.creatorChildId) ||
      typeof from.worktreePath !== 'string' || !path.isAbsolute(from.worktreePath) ||
      from.worktreePath === worktreePath || !COMMIT.test(from.baseHead ?? '') ||
      (from.rootIdentity != null && !/^[0-9]+:[0-9]+$/u.test(from.rootIdentity)) ||
      (from.migrationDigest != null && !HASH.test(from.migrationDigest)) ||
      (from.migratedCount != null && (!Number.isSafeInteger(from.migratedCount) || from.migratedCount < 0));
  }
  async function readCheckoutLockRaw(key) {
    if (!HASH.test(key)) throw journalError('INVALID_INPUT', 'Invalid checkout lock key');
    return validateCheckoutLock(await readJson(checkoutLockFile(key)), key);
  }
  // Called synchronously immediately before the transport mounts/spawns. This
  // cannot turn a missing, replaced or moved reservation into authorization.
  function assertCheckoutReservationCurrent({ parentTaskId, creatorChildId, worktreePath,
    sourceChildId, destinationChildId, expectedEpoch, retainedStateDigest, resumeAttemptId = null }) {
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    let fd;
    let lock;
    try {
      fd = openSync(checkoutLockFile(key), constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > MAX_RECORD) throw new Error('invalid checkout ownership record');
      lock = validateCheckoutLock(JSON.parse(readFileSync(fd, 'utf8')), key);
    } catch {
      throw journalError('CONFLICT', 'Checkout reservation cannot be verified at mount');
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (lock?.sameChildResume) {
      const isManual = lock.sameChildResume.manualAsIs === true;
      const digestOk = isManual
        ? (retainedStateDigest === null || HASH.test(retainedStateDigest ?? ''))
        : HASH.test(retainedStateDigest ?? '');
      if (sourceChildId !== destinationChildId || lock.activeChildId !== sourceChildId ||
          lock.reservedForChildId !== destinationChildId || lock.reservedEpoch !== expectedEpoch ||
          lock.sameChildResume.attemptId !== resumeAttemptId ||
          !digestOk || lock.retainedStateDigest !== retainedStateDigest)
        throw journalError('CONFLICT', 'Same-child resume reservation changed before mount');
      return true;
    }
    if (lock?.state !== 'reserved' || lock.activeChildId !== sourceChildId ||
        lock.reservedForChildId !== destinationChildId || lock.reservedEpoch !== expectedEpoch ||
        lock.reservedEpoch !== lock.ownerEpoch + 1 || lock.priorReleaseEpoch !== lock.ownerEpoch ||
        lock.priorReleaseChildId !== sourceChildId || !HASH.test(lock.priorReleaseEvidenceDigest ?? '') ||
        !HASH.test(lock.priorReleaseWriterBindingDigest ?? '') ||
        transferableWriterBindingProblem(lock.priorWriterBinding, lock.priorTrustedHostRelease) ||
        !HASH.test(retainedStateDigest ?? '') || lock.priorRetainedStateDigest !== retainedStateDigest ||
        lock.retainedStateDigest !== retainedStateDigest) {
      throw journalError('CONFLICT', 'Checkout reservation changed before mount');
    }
    let observed;
    try { observed = writerBindingFingerprint(lock.priorWriterBinding); }
    catch { throw journalError('CONFLICT', 'Checkout reservation lost its released writer binding'); }
    if (observed !== lock.priorReleaseWriterBindingDigest)
      throw journalError('CONFLICT', 'Checkout reservation release binding changed before mount');
    return true;
  }
  async function writeCheckoutLock(body) {
    const encoded = JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) });
    if (Buffer.byteLength(encoded) > MAX_RECORD) throw journalError('INVALID_INPUT', 'Checkout ownership lock exceeds its bound');
    await publishFile(checkoutLockFile(body.key), encoded, { replace: true });
  }
  function view(record) {
    return { transferId: record.transferId, manifestDigest: record.manifestDigest,
      state: record.state, laneKey: record.laneKey, epoch: record.epoch,
      disposition: record.disposition ?? null,
      ...(record.effectEvidence ? { effectEvidence: record.effectEvidence } : {}),
      destinationChildId: record.destinationChildId ?? null,
      delivery: record.delivery ?? 'not-attempted',
      nextAction: record.nextAction ?? 'read the exact source and transfer before proceeding' };
  }
  function lineageAncestors(source, lineage) {
    const byId = new Map(lineage.map((child) => [child.childId, child]));
    const ancestors = new Set();
    let current = source;
    while (current) {
      if (ancestors.has(current.childId)) throw journalError('STORE_CORRUPT', 'Council child lineage has a cycle');
      ancestors.add(current.childId);
      const priorId = current.reopenedFromChildId;
      if (!priorId) break;
      current = byId.get(priorId);
      if (!current) throw journalError('CONFLICT', 'Council child lineage has an unknown ancestor');
    }
    return ancestors;
  }
  async function recoverOrdinary(lane, readChild) {
    if (lane?.state !== 'ordinary-dispatch' || typeof readChild !== 'function') return lane;
    let child;
    try { child = await readChild(lane.activeChildId); }
    catch (error) { if (error?.code === 'NOT_FOUND') child = null; else throw error; }
    if (child === null) {
      if (lane.bootId === bootId) return lane;
      // No durable child means store.create did not complete. startChild records
      // its child before createSession or sendMessage can invoke a prompt.
      if (!lane.previousChildId) {
        await unlink(laneFile(lane.key));
        return null;
      }
      const restored = { ...lane, epoch: lane.epoch + 1,
        activeChildId: lane.previousChildId, state: 'idle' };
      await writeLane(restored);
      return restored;
    }
    if (child.targetMode !== 'read-only' ||
        !['succeeded', 'failed', 'cancelled'].includes(child.status)) return lane;
    const completed = { ...lane, state: 'idle' };
    await writeLane(completed);
    return completed;
  }
  const sameHead = (left, right) => Number.isSafeInteger(left?.seq) &&
    left.seq === right?.seq && HASH.test(left?.hash ?? '') && left.hash === right?.hash;
  function exactDestination(record, child) {
    const expected = record.manifest.destination;
    const assignment = child?.continuity?.history?.at(-1);
    return child?.childId === record.destinationChildId &&
      child.parentTaskId === record.manifest.parentTaskId &&
      child.projectRoot === record.manifest.projectRoot &&
      child.targetMode === record.manifest.targetMode &&
      child.agentKind === expected.agentKind && child.modelId === expected.modelId &&
      child.effortId === expected.effortId &&
      child.continuity?.lineageId === record.manifest.logicalSeatId &&
      assignment?.role === record.manifest.role &&
      assignment?.phaseId === record.manifest.phaseId &&
      assignment?.sourceRevision === record.manifest.sourceRevision;
  }
  function completeReply(child) {
    const messages = child?.messages;
    if (!Array.isArray(messages) || child.historyTruncated === true) return false;
    const promptIndex = messages.findIndex((message) => message.actor !== 'agent');
    if (promptIndex < 0 || messages.slice(promptIndex + 1).some((message) => message.actor !== 'agent'))
      return false;
    const prompt = messages[promptIndex];
    return child.lastActivity?.stage === 'complete' &&
      child.lastActivity?.messageId === prompt.messageId &&
      messages.slice(promptIndex + 1).some((message) => message.actor === 'agent' &&
        typeof message.text === 'string' && message.text.trim().length > 0) &&
      child.lastFailure?.promptMessageId !== prompt.messageId;
  }
  async function readByKey(parentTaskId, key, requestDigest) {
    if (!valid(parentTaskId) || !valid(key) ||
        (requestDigest !== undefined && !HASH.test(requestDigest)))
      throw journalError('INVALID_INPUT', 'Invalid transfer lookup');
    return locked(async () => {
      const keyHash = digest(JSON.stringify([parentTaskId, key]));
      const id = `tr_${keyHash.slice(0, 32)}`;
      const record = await readTransfer(id);
      const keyRecord = await readJson(idempotencyFile(keyHash));
      if (keyRecord && (!record || keyRecord.transferId !== id ||
          keyRecord.requestDigest !== record.requestDigest))
        throw journalError('STORE_CORRUPT', 'Transfer idempotency index is invalid');
      if (record && requestDigest !== undefined && record.requestDigest !== requestDigest)
        throw journalError('CONFLICT', 'Transfer idempotency key has a different request');
      // Lookup is observational. Repair belongs to a mutation guarded by the
      // current lane epoch; a stale lookup must never reclaim a newer child.
      return record;
    });
  }
  async function prepare({ key, manifest, requestDigest, sourceHead, readSource, readLineage,
    readChild }) {
    if (!valid(key) || !HASH.test(requestDigest ?? '') || typeof readSource !== 'function' ||
        typeof readLineage !== 'function' || !manifest || typeof manifest !== 'object')
      throw journalError('INVALID_INPUT', 'Invalid transfer preparation');
    const payload = JSON.stringify(manifest);
    if (Buffer.byteLength(payload) > 48 * 1024) throw journalError('INVALID_INPUT', 'Transfer manifest exceeds 48 KiB');
    const manifestDigest = digest(payload);
    const keyHash = digest(JSON.stringify([manifest.parentTaskId, key]));
    const transferId = `tr_${keyHash.slice(0, 32)}`;
    const laneKey = transferLaneKey(manifest);
    return locked(async () => {
      const previousKey = await readJson(idempotencyFile(keyHash));
      const previous = await readTransfer(transferId);
      if (previousKey || previous) {
        if (!previous || (previousKey && (previousKey.transferId !== transferId ||
            previousKey.requestDigest !== requestDigest)) || previous.requestDigest !== requestDigest)
          throw journalError('CONFLICT', 'Transfer idempotency key has a different request');
        if (previous.laneKey !== laneKey)
          throw journalError('CONFLICT', 'Transfer lane format changed; reconcile the existing record');
        const priorLane = await readLane(laneKey);
        const predecessorIdle = priorLane?.state === 'idle' &&
          priorLane.activeChildId === manifest.sourceChildId &&
          priorLane.epoch === previous.epoch &&
          priorLane.transferId === (previous.predecessorTransferId ?? null);
        if (!priorLane || (previous.state === 'prepared' && predecessorIdle)) {
          if (previous.state !== 'prepared')
            throw journalError('CONFLICT', 'Dispatched transfer lane is missing; reconcile exact lineage');
          const current = await readSource();
          if (!sameHead(current?.historyHead, sourceHead) ||
              !['succeeded', 'failed', 'cancelled'].includes(current.status))
            throw journalError('CONFLICT', 'Prepared transfer lost its lane after source changed');
          const lineage = await readLineage();
          const ancestors = lineageAncestors(current, lineage);
          if (lineage.some((entry) => !ancestors.has(entry.childId) &&
              entry.continuity?.lineageId === manifest.logicalSeatId))
            throw journalError('CONFLICT', 'Prepared transfer has a competing council child');
          await writeLane({ key: laneKey, epoch: previous.epoch,
            activeChildId: manifest.sourceChildId, transferId, state: 'prepared' });
        } else if (priorLane.transferId !== transferId || priorLane.epoch > previous.epoch)
          return view(previous);
        else if (priorLane.epoch < previous.epoch ||
            (previous.state === 'settled' && priorLane.state !== 'idle' &&
              priorLane.activeChildId === previous.settledActiveChildId &&
              priorLane.state !== 'ordinary-dispatch'))
          await writeLane({ ...priorLane, epoch: previous.epoch,
            activeChildId: previous.settledActiveChildId ?? previous.destinationChildId ?? manifest.sourceChildId,
            state: previous.state === 'settled' ? 'idle' : previous.state });
        if (!previousKey) await publishFile(idempotencyFile(keyHash), JSON.stringify({ transferId, requestDigest }));
        return view(previous);
      }
      const current = await readSource();
      if (!sameHead(current?.historyHead, sourceHead))
        throw journalError('STALE', 'Source history changed before transfer preparation');
      let lane = await recoverOrdinary(await readLane(laneKey), readChild);
      if (lane?.state === 'ordinary-dispatch' && lane.bootId !== bootId &&
          lane.activeChildId === manifest.sourceChildId &&
          ['succeeded', 'failed', 'cancelled'].includes(current.status)) {
        lane = { ...lane, state: 'idle' };
        await writeLane(lane);
      }
      if (lane && (lane.state !== 'idle' || lane.activeChildId !== manifest.sourceChildId))
        throw journalError('CONFLICT', 'Council responsibility lane is occupied by another child or operation');
      const lineage = await readLineage();
      const ancestors = lineageAncestors(current, lineage);
      const competing = lineage.filter((child) => child.childId !== manifest.sourceChildId &&
        !ancestors.has(child.childId) &&
        child.continuity?.lineageId === manifest.logicalSeatId);
      if (!lane && competing.length) throw journalError('CONFLICT', 'Source is not the only known owner of this council lineage');
      const record = { schema: 1, transferId, keyHash, manifest, manifestDigest,
        requestDigest, predecessorTransferId: lane?.transferId ?? null,
        laneKey, epoch: lane?.epoch ?? 0, state: 'prepared', delivery: 'not-attempted',
      preparedAt: new Date().toISOString(), nextAction: 'dispatch after fresh grant and runtime checks' };
      await writeTransfer(record);
      await writeLane({ key: laneKey, epoch: record.epoch, activeChildId: manifest.sourceChildId,
        transferId, state: 'prepared',
        ...(manifest.targetMode === 'isolated-worktree' ? { targetMode: 'isolated-worktree' } : {}) });
      await publishFile(idempotencyFile(keyHash), JSON.stringify({ transferId, requestDigest }));
      return view(record);
    });
  }
  async function reserveDispatch(id, readSource = null) {
    return locked(async () => {
      const record = await readTransfer(id);
      if (!record) throw journalError('NOT_FOUND', 'Unknown transfer');
      if (record.state !== 'prepared') return { ...view(record), firstDispatch: false };
      const lane = await readLane(record.laneKey);
      if (lane?.transferId !== id || lane.state !== 'prepared' || lane.epoch !== record.epoch)
        throw journalError('CONFLICT', 'Transfer lane changed before dispatch');
      if (typeof readSource === 'function') {
        const source = await readSource();
        if (!sameHead(source?.historyHead, record.manifest.sourceHead) ||
            !['succeeded', 'failed', 'cancelled'].includes(source?.status))
          throw journalError('STALE', 'Source changed before dispatch reservation');
      }
      const destinationChildId = `ct_${randomUUID().replaceAll('-', '')}`;
      const epoch = record.epoch + 1;
      // Publish the unsafe-to-replay state before child creation or contact.
      const next = { ...record, epoch, destinationChildId, state: 'dispatching',
        delivery: 'uncertain', bootId, dispatchedAt: new Date().toISOString(),
        nextAction: 'read the exact child and reconcile delivery; do not retry the prompt' };
      await writeTransfer(next);
      await writeLane({ key: record.laneKey, epoch, activeChildId: destinationChildId,
        transferId: id, state: 'dispatching',
        ...(record.manifest.targetMode === 'isolated-worktree' ? { targetMode: 'isolated-worktree' } : {}) });
      return { ...view(next), firstDispatch: true };
    });
  }
  async function finishDispatch(id, result, childExists) {
    return locked(async () => {
      const record = await readTransfer(id);
      if (!record || record.state !== 'dispatching') throw journalError('CONFLICT', 'Transfer is not dispatching');
      const delivered = result?.ok === true && result.json?.childId === record.destinationChildId;
      const noContact = result?.ok === false && result?.noContactProven === true && childExists === false;
      const state = delivered ? 'dispatched' : noContact ? 'blocked' : 'reconciliation-required';
      const next = { ...record, state, delivery: delivered ? 'host-accepted' : noContact ? 'not-attempted' : 'uncertain',
        dispatchReceipt: { ok: result?.ok === true, childId: record.destinationChildId,
          error: typeof result?.error === 'string' ? result.error.slice(0, 1024) : null },
        nextAction: delivered ? 'read the child for a complete result' : noContact
          ? 'settle the no-contact attempt before another transfer' : 'reconcile exact delivery and effects; do not replay' };
      await writeTransfer(next);
      await writeLane({ key: record.laneKey, epoch: record.epoch,
        activeChildId: record.destinationChildId, transferId: id, state,
        ...(record.manifest.targetMode === 'isolated-worktree' ? { targetMode: 'isolated-worktree' } : {}) });
      return view(next);
    });
  }
  async function reconcilePrecontactGap(id, readChild, operationActive = false) {
    if (typeof readChild !== 'function')
      throw journalError('INVALID_INPUT', 'Transfer reconciliation needs an exact child reader');
    return locked(async () => {
      const record = await readTransfer(id);
      if (!record) throw journalError('NOT_FOUND', 'Unknown transfer');
      const lane = await readLane(record.laneKey);
      // reserveDispatch publishes the record before the lane and returns only
      // after both writes. If the old prepared lane remains, no caller could
      // have entered the provider path for this reservation.
      const oldPrepared = lane?.transferId === id && lane.state === 'prepared' &&
        lane.epoch + 1 === record.epoch &&
        lane.activeChildId === record.manifest.sourceChildId;
      const inactiveAbsent = lane?.transferId === id &&
        ['dispatching', 'reconciliation-required'].includes(lane.state) &&
        lane.epoch === record.epoch && lane.activeChildId === record.destinationChildId &&
        !operationActive && record.manifest.targetMode === 'read-only';
      // Any older host that resumes after this release is fenced by the
      // createReservedChild check under the same cross-process journal flock.
      if ((!oldPrepared && !inactiveAbsent) ||
          !['dispatching', 'blocked', 'reconciliation-required'].includes(record.state)) return view(record);
      let child;
      try { child = await readChild(record.destinationChildId); }
      catch (error) { if (error?.code === 'NOT_FOUND') child = null; else throw error; }
      if (child !== null) return view(record);
      const next = record.state === 'blocked' ? record : { ...record,
        state: 'blocked', delivery: 'not-attempted',
        nextAction: 'settle this proven no-contact reservation as abandoned or failed' };
      if (record.state !== 'blocked') await writeTransfer(next);
      await writeLane({ ...lane, epoch: record.epoch, state: 'blocked',
        activeChildId: record.manifest.sourceChildId });
      return view(next);
    });
  }
  async function settle(id, { disposition, readChild, effectEvidence = null, expectedCheckoutOwnership = null } = {}) {
    if (typeof readChild !== 'function')
      throw journalError('INVALID_INPUT', 'Transfer settlement needs an exact child reader');
    return locked(async () => {
      const record = await readTransfer(id);
      if (!record) throw journalError('NOT_FOUND', 'Unknown transfer');
      if (record.state === 'settled') {
        if (record.disposition !== disposition)
          throw journalError('CONFLICT', `Transfer was already settled as ${record.disposition}`);
        const lane = await readLane(record.laneKey);
        if (lane?.transferId !== id || lane.epoch > record.epoch)
          return view(record);
        if (lane.epoch < record.epoch)
          throw journalError('CONFLICT', 'Settled transfer lane needs reconciliation');
        if (lane.state !== 'idle' && lane.state !== 'ordinary-dispatch' &&
            [record.settledActiveChildId, record.destinationChildId].includes(lane.activeChildId))
          await writeLane({ ...lane, state: 'idle',
            activeChildId: record.settledActiveChildId });
        return view(record);
      }
      if (!['accepted', 'revised', 'failed', 'cancelled', 'abandoned'].includes(disposition))
        throw journalError('INVALID_INPUT', 'Explicit phase disposition required');
      let child = null;
      if (record.destinationChildId) {
        try { child = await readChild(record.destinationChildId); }
        catch (error) { if (error?.code !== 'NOT_FOUND') throw error; }
      }
      if (expectedCheckoutOwnership !== null) {
        const expected = expectedCheckoutOwnership;
        const key = checkoutOwnershipKey({ parentTaskId: expected.parentTaskId,
          creatorChildId: expected.creatorChildId, worktreePath: expected.worktreePath });
        const owner = await readCheckoutLockRaw(key);
        if (!owner || owner.activeChildId !== expected.childId || owner.ownerEpoch !== expected.ownerEpoch ||
            owner.state !== expected.state || (owner.releaseEvidenceDigest ?? null) !== expected.releaseEvidenceDigest ||
            (owner.releasedStateDigest ?? null) !== expected.releasedStateDigest ||
            (owner.state === 'released' ? owner.releasedIntentId : owner.intentId) !== expected.intentId)
          throw journalError('CONFLICT', 'Checkout owner changed during transfer settlement');
      }
      if (record.state === 'prepared' && disposition !== 'abandoned')
        throw journalError('CONFLICT', 'An uncontacted preparation can only be abandoned');
      if (record.state === 'blocked' && !['abandoned', 'failed', 'cancelled'].includes(disposition))
        throw journalError('CONFLICT', 'No-contact transfer cannot be accepted or revised');
      if (record.state === 'blocked' && child !== null)
        throw journalError('CONFLICT', 'Blocked transfer gained a child and needs reconciliation');
      if (['dispatched', 'dispatching', 'reconciliation-required'].includes(record.state)) {
        if (!exactDestination(record, child) ||
            !['succeeded', 'failed', 'cancelled', 'running'].includes(child.status) ||
            child.lastActivity?.stage === 'local-write-unconfirmed' ||
            (child.targetMode !== 'read-only' && !(effectEvidence?.schema === 1 &&
              typeof effectEvidence.intentId === 'string' && /^[a-f0-9]{64}$/.test(effectEvidence.inventoryDigest ?? '') &&
              /^[a-f0-9]{64}$/.test(effectEvidence.inventoryArtifact?.sha256 ?? '') &&
              Number.isSafeInteger(effectEvidence.inventoryArtifact?.bytes) && effectEvidence.inventoryArtifact.bytes > 0 &&
              sameHead(effectEvidence.historyHead, child.historyHead))))
          throw journalError('CONFLICT', 'Result, cleanup or writer effects are unresolved');
        if (['accepted', 'revised'].includes(disposition) &&
            (!['succeeded', 'running', 'cancelled'].includes(child.status) || !completeReply(child)))
          throw journalError('CONFLICT', 'Accepted phase needs a complete child reply');
        if (!['accepted', 'revised'].includes(disposition) &&
            !(disposition === 'failed' && child.status === 'failed') &&
            !(disposition === 'cancelled' && child.status === 'cancelled'))
          throw journalError('CONFLICT', 'Failed phase needs matching terminal child and cleanup');
      } else if (!['prepared', 'blocked'].includes(record.state)) {
        throw journalError('CONFLICT', 'Uncertain transfer cannot be settled or released');
      }
      const lane = await readLane(record.laneKey);
      if (lane?.transferId !== id || lane.epoch !== record.epoch)
        throw journalError('CONFLICT', 'Transfer lane epoch changed');
      const next = { ...record, state: 'settled', disposition, settledAt: new Date().toISOString(),
        ...(effectEvidence ? { effectEvidence } : {}),
        settledActiveChildId: child ? record.destinationChildId : record.manifest.sourceChildId,
        nextAction: 'generation settled; a new assignment needs a fresh transfer' };
      await writeTransfer(next);
      await writeLane({ ...lane, state: 'idle',
        activeChildId: child ? record.destinationChildId : record.manifest.sourceChildId });
      return view(next);
    });
  }
  async function reserveOrdinarySend({ child, childId, assignment, parentTaskId, transferId = null,
    lineageId = child?.continuity?.lineageId ?? childId, targetMode = child?.targetMode ?? 'read-only',
    readLineage, readChild }) {
    const role = assignment?.role ?? child?.continuity?.history?.at(-1)?.role;
    const phaseId = assignment?.phaseId ?? child?.continuity?.history?.at(-1)?.phaseId;
    if (!role || !phaseId) return null;
    const laneKey = transferLaneKey({ parentTaskId, role, phaseId, logicalSeatId: lineageId });
    return locked(async () => {
      // Writable recovery needs exact process/effect reconciliation. A writer
      // does not claim a read-only lane, and cannot inherit a read-only lane.
      if (targetMode !== 'read-only') {
        const existingLane = await readLane(laneKey);
        if (existingLane && existingLane.targetMode !== 'isolated-worktree')
          throw journalError('CONFLICT', 'Writable child cannot inherit a read-only transfer lane');
        if (transferId) {
          if (existingLane?.transferId !== transferId || existingLane.activeChildId !== childId ||
              !['dispatching', 'dispatched'].includes(existingLane.state))
            throw journalError('CONFLICT', 'Transfer destination lost its lane reservation');
        }
        return null;
      }
      const lane = await recoverOrdinary(await readLane(laneKey), readChild);
      if (transferId) {
        if (lane?.transferId !== transferId || lane.activeChildId !== childId ||
            !['dispatching', 'dispatched'].includes(lane.state))
          throw journalError('CONFLICT', 'Transfer destination lost its lane reservation');
        return null;
      }
      if (lane && (lane.activeChildId !== (child?.childId ?? childId) || lane.state !== 'idle'))
        throw journalError('CONFLICT', 'Council responsibility belongs to another child or operation');
      if (!lane && child?.continuity && typeof readLineage === 'function') {
        const lineage = await readLineage();
        const ancestors = lineageAncestors(child, lineage);
        if (lineage.some((entry) => entry.childId !== child.childId && !ancestors.has(entry.childId) &&
            entry.continuity?.lineageId === lineageId))
          throw journalError('CONFLICT', 'Council lineage has another child; reconcile it before reopening');
      }
      const next = { key: laneKey, epoch: (lane?.epoch ?? 0) + 1,
        activeChildId: childId, previousChildId: lane?.activeChildId ?? child?.childId ?? null,
        transferId: null, bootId,
        state: 'ordinary-dispatch' };
      await writeLane(next);
      return { laneKey, childId, epoch: next.epoch,
        previousChildId: lane?.activeChildId ?? child?.childId ?? null };
    });
  }
  async function finishOrdinarySend(reservation, childExists) {
    if (!reservation) return;
    if (childExists !== true && childExists !== false) return;
    return locked(async () => {
      const lane = await readLane(reservation.laneKey);
      if (lane?.activeChildId !== reservation.childId || lane.epoch !== reservation.epoch ||
          lane.state !== 'ordinary-dispatch')
        throw journalError('CONFLICT', 'Council lane changed during ordinary send');
      await writeLane({ ...lane, state: 'idle',
        activeChildId: childExists ? reservation.childId : reservation.previousChildId ?? reservation.childId });
    });
  }
  async function createReservedChild({ transferId = null, ordinaryReservation = null, create }) {
    if (typeof create !== 'function' || (transferId === null) === (ordinaryReservation === null))
      throw journalError('INVALID_INPUT', 'Exactly one child reservation is required');
    return locked(async () => {
      if (transferId !== null) {
        const record = await readTransfer(transferId);
        const lane = record && await readLane(record.laneKey);
        if (record?.state !== 'dispatching' || lane?.state !== 'dispatching' ||
            lane.transferId !== transferId || lane.epoch !== record.epoch ||
            lane.activeChildId !== record.destinationChildId)
          throw journalError('CONFLICT', 'Transfer reservation was superseded before child creation');
      } else {
        const lane = await readLane(ordinaryReservation.laneKey);
        if (lane?.state !== 'ordinary-dispatch' || lane.epoch !== ordinaryReservation.epoch ||
            lane.activeChildId !== ordinaryReservation.childId)
          throw journalError('CONFLICT', 'Council reservation was superseded before child creation');
      }
      // The child record is durable before createSession or sendMessage. Holding
      // the same cross-process flock across this check and store.create fences
      // an older host that resumes after another host reconciles a crash gap.
      return create();
    });
  }
  async function assertChildSendAllowed(child, readChild, { purpose = 'follow-up', resumeAttemptId = null } = {}) {
    if (!['follow-up', 'successor-inspection'].includes(purpose))
      throw journalError('INVALID_INPUT', 'Unknown checkout ownership check purpose');
    if (child?.targetMode === 'isolated-worktree' && child?.worktree?.path) {
      const creatorChildId = child.worktree.creatorChildId ?? child.childId;
      const cKey = checkoutOwnershipKey({
        parentTaskId: child.parentTaskId,
        creatorChildId,
        worktreePath: child.worktree.path,
      });
      await locked(async () => {
        const lock = await readCheckoutLockRaw(cKey);
        if (!lock) {
          throw journalError('CONFLICT', 'Checkout ownership record is missing; the writer is fenced');
        }
        if (lock.activeChildId !== child.childId ||
            (child.worktree.ownerEpoch !== undefined && lock.ownerEpoch !== child.worktree.ownerEpoch)) {
          throw journalError('CONFLICT', 'Isolated checkout ownership was transferred to a successor child');
        }
        if (lock.state === 'reserved') {
          // Read-only inspection may reach the recovery proof gate for this
          // exact interrupted reservation. It cannot activate the checkout.
          if (purpose === 'successor-inspection' && resumeAttemptId !== null &&
              lock.reservedForChildId === child.childId && lock.sameChildResume?.attemptId === resumeAttemptId &&
              child.resumeState?.attemptId === resumeAttemptId && child.resumeState.phase === 'starting' &&
              child.resumeState.promptFree === true && child.resumeState.contactPossible === true)
            return;
          throw journalError('CONFLICT', 'Isolated checkout is reserved for a handoff successor');
        }
        if (lock.state === 'reconciliation-required') {
          // Same-owner successor inspection on an exact prompt-free resume is
          // the safe-quiescent retry path. The inspector proves stopped-ness
          // before reserving; this fence stays for other owners and live
          // writers. Cross-child or live-writer fencing is preserved.
          if (purpose === 'successor-inspection' && lock.activeChildId === child.childId) {
            return;
          }
          throw journalError('CONFLICT', 'Isolated checkout requires writer reconciliation before use');
        }
        // Inspection does not authorize the successor: its release evidence,
        // reservation and mount are checked separately, and transfer remains held.
        if (lock.state === 'released' && purpose !== 'successor-inspection') {
          const releasedOwnerEpoch = lock.ownerEpoch;
          const currentOwnerEpoch = lock.ownerEpoch;
          const releasedAt = lock.reconciledAt ?? null;
          const releasedStateDigest = lock.releasedStateDigest ?? lock.retainedStateDigest ?? null;
          const when = releasedAt ? ` at ${releasedAt}` : '';
          const message = `the checkout was released by this session's previous writer generation ${releasedOwnerEpoch}${when}; custody is not currently held (generation ${currentOwnerEpoch}) — Resume restores it`;
          const error = journalError('checkout_writer_released', message);
          Object.assign(error, {
            releasedOwnerEpoch,
            releasedAt,
            releasedStateDigest,
            reconciledByChildId: lock.reconciledByChildId ?? null,
            currentOwnerEpoch,
            currentState: lock.state,
            scopeDigest: lock.scopeDigest ?? null,
            retainedStateDigest: lock.retainedStateDigest ?? lock.releasedStateDigest ?? null,
            worktreePath: lock.worktreePath,
            parentTaskId: lock.parentTaskId,
            creatorChildId: lock.creatorChildId,
            activeChildId: lock.activeChildId,
            checkoutKey: cKey,
            delivery: 'not-dispatched',
          });
          throw error;
        }
      });
    }
    const assignment = child?.continuity?.history?.at(-1);
    if (!assignment) return;
    const laneKey = transferLaneKey({ parentTaskId: child.parentTaskId,
      role: assignment.role, phaseId: assignment.phaseId,
      logicalSeatId: child.continuity.lineageId });
    return locked(async () => {
      if (child?.targetMode && child.targetMode !== 'read-only') {
        const existingLane = await readLane(laneKey);
        if (existingLane && existingLane.targetMode !== 'isolated-worktree')
          throw journalError('CONFLICT', 'Writable child cannot inherit a read-only transfer lane');
        if (existingLane && (existingLane.activeChildId !== child.childId || existingLane.state !== 'idle'))
          throw journalError('CONFLICT', 'Council responsibility was reserved for a transfer');
        return;
      }
      const lane = await recoverOrdinary(await readLane(laneKey), readChild);
      if (lane && (lane.activeChildId !== child.childId ||
          lane.state !== 'idle'))
        throw journalError('CONFLICT', 'Council responsibility was reserved for a transfer');
    });
  }
  async function bindInitialCheckout({ parentTaskId, childId, creatorChildId = childId, worktreePath, sourcePath, sourceBranch,
    baseHead, branch, agentKind = null, modelId = null, effortId = null, intentId = null, scopeDigest = null,
    relocatedFrom = null }) {
    if (relocatedFrom !== null && relocatedFromProblem(relocatedFrom, worktreePath)) {
      throw journalError('INVALID_INPUT', 'Checkout relocation provenance is invalid');
    }
    const normalizedRelocatedFrom = relocatedFrom === null ? null : {
      creatorChildId: relocatedFrom.creatorChildId,
      worktreePath: relocatedFrom.worktreePath,
      baseHead: relocatedFrom.baseHead,
      ...(relocatedFrom.rootIdentity != null ? { rootIdentity: relocatedFrom.rootIdentity } : {}),
      ...(relocatedFrom.migrationDigest != null ? { migrationDigest: relocatedFrom.migrationDigest } : {}),
      ...(relocatedFrom.migratedCount != null ? { migratedCount: relocatedFrom.migratedCount } : {}),
    };
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const existing = await readCheckoutLockRaw(key);
      if (existing) {
        if (existing.activeChildId === childId && existing.ownerEpoch === 1 &&
            JSON.stringify(existing.relocatedFrom ?? null) === JSON.stringify(normalizedRelocatedFrom)) {
          return existing;
        }
        throw journalError('CONFLICT', 'Isolated checkout ownership lock already belongs to another child');
      }
      const now = new Date().toISOString();
      const record = {
        schema: 1,
        key,
        parentTaskId,
        creatorChildId,
        worktreePath,
        sourcePath,
        sourceBranch,
        baseHead,
        branch,
        ownerEpoch: 1,
        activeChildId: childId,
        previousChildId: null,
        state: 'active',
        // A new writer generation starts unreleased. Carrying the previous
        // generation's release digest forward made a valid A -> B -> C handoff
        // unable to release B, because reconciliation compares the digest.
        releaseEvidenceDigest: null,
        reconciledByChildId: null,
        reconciledAt: null,
        reconciledReason: null,
        reservedForChildId: null,
        reservedEpoch: null,
        transferId: null,
        intentId: intentId ?? null,
        scopeDigest: scopeDigest ?? null,
        retainedStateDigest: null,
        ...(normalizedRelocatedFrom === null ? {} : { relocatedFrom: normalizedRelocatedFrom }),
        bootId,
        updatedAt: now,
        history: [{
          childId,
          ownerEpoch: 1,
          agentKind,
          modelId,
          effortId,
          reusedFromChildId: null,
          scopeDigest: scopeDigest ?? null,
          retainedStateDigest: null,
          acquiredAt: now,
        }],
      };
      await writeCheckoutLock(record);
      return record;
    });
  }
  async function bindCheckoutWriter({ parentTaskId, creatorChildId, worktreePath, childId,
    sessionId, jobId, connectionId, controllerGeneration, bootId = null, hostScope = null,
    boundAt = new Date().toISOString() }) {
    if (!valid(childId) || !valid(sessionId) ||
        typeof jobId !== 'string' || !jobId || jobId.length > 512 || /[\0\r\n]/.test(jobId) ||
        typeof connectionId !== 'string' || !connectionId || connectionId.length > 512 || /[\0\r\n]/.test(connectionId) ||
        !valid(controllerGeneration) ||
        !(bootId === null || typeof bootId === 'string' && /^[a-f0-9-]{8,64}$/.test(bootId)) ||
        typeof boundAt !== 'string' || !Number.isFinite(Date.parse(boundAt))) {
      throw journalError('INVALID_INPUT', 'Invalid checkout writer binding');
    }
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock) throw journalError('CONFLICT', 'Checkout ownership record is missing; the writer cannot be bound');
      if (lock.state === 'released' && lock.activeChildId === childId) {
        const releasedOwnerEpoch = lock.ownerEpoch;
        const currentOwnerEpoch = lock.ownerEpoch;
        const releasedAt = lock.reconciledAt ?? null;
        const releasedStateDigest = lock.releasedStateDigest ?? lock.retainedStateDigest ?? null;
        const when = releasedAt ? ` at ${releasedAt}` : '';
        const message = `the checkout was released by this session's previous writer generation ${releasedOwnerEpoch}${when}; custody is not currently held (generation ${currentOwnerEpoch}) — Resume restores it`;
        const error = journalError('checkout_writer_released', message);
        Object.assign(error, {
          releasedOwnerEpoch,
          releasedAt,
          releasedStateDigest,
          reconciledByChildId: lock.reconciledByChildId ?? null,
          currentOwnerEpoch,
          currentState: lock.state,
          scopeDigest: lock.scopeDigest ?? null,
          retainedStateDigest: lock.retainedStateDigest ?? lock.releasedStateDigest ?? null,
          worktreePath: lock.worktreePath,
          parentTaskId: lock.parentTaskId,
          creatorChildId: lock.creatorChildId,
          activeChildId: lock.activeChildId,
          checkoutKey: key,
          delivery: 'not-dispatched',
        });
        throw error;
      }
      if (lock.state !== 'active' || lock.activeChildId !== childId) {
        throw journalError('CONFLICT', 'Checkout writer binding belongs to a different or inactive generation');
      }
      const existing = lock.writerBinding;
      const effectiveBootId = bootId ?? existing?.bootId ?? null;
      const effectiveHostScope = hostScope ?? existing?.hostScope ?? null;
      const targetId = checkoutTargetId(worktreePath);
      const binding = {
        schema: 1,
        childId,
        creatorChildId,
        targetId,
        ownerEpoch: lock.ownerEpoch,
        bootId: effectiveBootId,
        controllerGeneration,
        provider: { sessionId, jobId, connectionId },
        hostScope: effectiveHostScope,
        boundAt,
      };
      const problem = writerBindingProblem(binding);
      if (problem) throw journalError('INVALID_INPUT', `Invalid checkout writer binding (${problem})`);
      const retainedBinding = existing ? { ...binding, boundAt: existing.boundAt } : binding;
      if (existing) {
        const sameGeneration = existing.childId === binding.childId &&
          existing.creatorChildId === binding.creatorChildId &&
          existing.targetId === binding.targetId &&
          existing.ownerEpoch === binding.ownerEpoch &&
          (existing.bootId === null || existing.bootId === binding.bootId) &&
          existing.controllerGeneration === binding.controllerGeneration &&
          existing.provider.sessionId === binding.provider.sessionId &&
          existing.provider.connectionId === binding.provider.connectionId &&
          (existing.hostScope === null || binding.hostScope === null ||
            producerStable(existing.hostScope) === producerStable(binding.hostScope));
        if (!sameGeneration)
          throw journalError('CONFLICT', 'Checkout writer identity changed within one owner generation');
        if (producerStable(existing) === producerStable(retainedBinding)) return lock;
      }
      const now = new Date().toISOString();
      const next = {
        ...lock,
        writerBinding: retainedBinding,
        updatedAt: now,
      };
      await writeCheckoutLock(next);
      return next;
    });
  }
  async function bindCheckoutScopeGeneration({ parentTaskId, creatorChildId, worktreePath,
    childId, generation }) {
    const problem = writerScopeGenerationProblem(generation);
    if (problem) throw journalError('INVALID_INPUT', `Invalid checkout writer scope (${problem})`);
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock) throw journalError('CONFLICT', 'Checkout ownership record is missing; the writer scope cannot be bound');
      if (lock.state === 'released' && lock.activeChildId === childId) {
        const releasedOwnerEpoch = lock.ownerEpoch;
        const currentOwnerEpoch = lock.ownerEpoch;
        const releasedAt = lock.reconciledAt ?? null;
        const releasedStateDigest = lock.releasedStateDigest ?? lock.retainedStateDigest ?? null;
        const when = releasedAt ? ` at ${releasedAt}` : '';
        const message = `the checkout was released by this session's previous writer generation ${releasedOwnerEpoch}${when}; custody is not currently held (generation ${currentOwnerEpoch}) — Resume restores it`;
        const error = journalError('checkout_writer_released', message);
        Object.assign(error, {
          releasedOwnerEpoch,
          releasedAt,
          releasedStateDigest,
          reconciledByChildId: lock.reconciledByChildId ?? null,
          currentOwnerEpoch,
          currentState: lock.state,
          scopeDigest: lock.scopeDigest ?? null,
          retainedStateDigest: lock.retainedStateDigest ?? lock.releasedStateDigest ?? null,
          worktreePath: lock.worktreePath,
          parentTaskId: lock.parentTaskId,
          creatorChildId: lock.creatorChildId,
          activeChildId: lock.activeChildId,
          checkoutKey: key,
          delivery: 'not-dispatched',
        });
        throw error;
      }
      if (lock.state !== 'active' || lock.activeChildId !== childId)
        throw journalError('CONFLICT', 'Checkout writer scope belongs to a different or inactive generation');
      if (generation.childId !== childId || generation.creatorChildId !== creatorChildId ||
          generation.parentTaskId !== parentTaskId || generation.ownerEpoch !== lock.ownerEpoch ||
          generation.targetPath !== worktreePath || generation.targetMode !== 'isolated-worktree')
        throw journalError('CONFLICT', 'Checkout writer scope does not match the active generation');
      if (lock.writerScopeGeneration !== undefined &&
          producerStable(lock.writerScopeGeneration) !== producerStable(generation))
        throw journalError('CONFLICT', 'Checkout writer scope changed within one owner generation');
      if (lock.writerScopeGeneration !== undefined) return lock;
      const next = { ...lock, writerScopeGeneration: structuredClone(generation),
        updatedAt: new Date().toISOString() };
      await writeCheckoutLock(next);
      return next;
    });
  }
  function validScopeOperationRef(ref) {
    return !!ref && typeof ref === 'object' && !Array.isArray(ref) &&
      valid(ref.intentId) && valid(ref.operationId) && valid(ref.promptMessageId) &&
      HASH.test(ref.requestDigest ?? '');
  }
  function sameScopeOperationRef(left, right) {
    return validScopeOperationRef(left) && validScopeOperationRef(right) &&
      left.intentId === right.intentId && left.operationId === right.operationId &&
      left.promptMessageId === right.promptMessageId && left.requestDigest === right.requestDigest;
  }
  // A settled scoped follow-up publishes the writer's new target binding. The
  // checkout's custody scope follows that settled binding for the exact
  // writer generation, so a later reopen's independently proven scope matches
  // custody instead of the creation-time snapshot. Nothing else may move it.
  async function rebindCheckoutScope({ parentTaskId, creatorChildId, worktreePath, childId,
    expectedEpoch, scopeDigest, scopeOperation = null, targetBindingSeq = null }) {
    if (!valid(childId) || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1 ||
        (scopeDigest !== null && !HASH.test(scopeDigest ?? '')) ||
        (scopeOperation !== null && !validScopeOperationRef(scopeOperation)) ||
        (targetBindingSeq !== null && (!Number.isSafeInteger(targetBindingSeq) || targetBindingSeq < 1)))
      throw journalError('INVALID_INPUT', 'Invalid checkout scope rebind');
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock || lock.worktreePath !== worktreePath ||
          !['active', 'released', 'reconciliation-required'].includes(lock.state) ||
          lock.activeChildId !== childId || lock.ownerEpoch !== expectedEpoch)
        throw journalError('CONFLICT', 'Checkout scope rebind does not match the current writer generation');
      const existingRebind = lock.scopeRebind;
      if (existingRebind && existingRebind.childId === childId && existingRebind.ownerEpoch === expectedEpoch) {
        if (scopeOperation !== null && existingRebind.scopeOperation != null &&
            sameScopeOperationRef(existingRebind.scopeOperation, scopeOperation)) {
          if ((lock.scopeDigest ?? null) !== scopeDigest)
            throw journalError('CONFLICT', 'Checkout scope rebind conflicts with recorded operation scope');
          return lock;
        }
        if (targetBindingSeq !== null && Number.isSafeInteger(existingRebind.targetBindingSeq) &&
            targetBindingSeq < existingRebind.targetBindingSeq) {
          throw journalError('CONFLICT', 'Checkout scope rebind is older than the recorded checkout scope');
        }
      }
      if ((lock.scopeDigest ?? null) === scopeDigest &&
          (scopeOperation === null || sameScopeOperationRef(existingRebind?.scopeOperation, scopeOperation)) &&
          (targetBindingSeq === null || existingRebind?.targetBindingSeq === targetBindingSeq))
        return lock;
      const now = new Date().toISOString();
      const next = { ...lock, scopeDigest,
        scopeRebind: { childId, ownerEpoch: expectedEpoch, fromScopeDigest: lock.scopeDigest ?? null,
          ...(scopeOperation ? { scopeOperation: { intentId: scopeOperation.intentId,
            operationId: scopeOperation.operationId, promptMessageId: scopeOperation.promptMessageId,
            requestDigest: scopeOperation.requestDigest } } : {}),
          ...(targetBindingSeq !== null ? { targetBindingSeq } : {}),
          at: now },
        updatedAt: now };
      await writeCheckoutLock(next);
      return next;
    });
  }
  async function readCheckoutOwnership({ parentTaskId, creatorChildId, worktreePath }) {
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(() => readCheckoutLockRaw(key));
  }
  function validScopedRefresh(checkpoint) {
    return [checkpoint?.sourceHead, checkpoint?.subtreeOid, checkpoint?.head]
      .every(value => typeof value === 'string' && COMMIT.test(value));
  }

  function assertWorkspaceCustody(lock, { childId, expectedEpoch, expectedWriterBindingDigest,
    expectedScopeDigest, resumeAttemptId = null }) {
    const current = resumeAttemptId === null ? lock?.state === 'active' :
      lock?.state === 'reserved' && lock.reservedForChildId === childId && lock.sameChildResume?.attemptId === resumeAttemptId;
    if (!current || lock.activeChildId !== childId || lock.ownerEpoch !== expectedEpoch ||
        (expectedScopeDigest !== undefined && lock.scopeDigest !== expectedScopeDigest) || writerBindingProblem(lock.writerBinding) ||
        writerBindingFingerprint(lock.writerBinding) !== expectedWriterBindingDigest)
      throw journalError('CONFLICT', 'Checkout custody changed during workspace preparation');
  }

  async function setCheckoutRefreshFence({ parentTaskId, creatorChildId, worktreePath, id, acquire, refreshProof = null, ...custody }) {
    if (!valid(id)) throw journalError('INVALID_INPUT', 'Invalid checkout refresh fence');
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      assertWorkspaceCustody(lock, custody);
      if (acquire ? lock.workspaceRefreshId != null || lock.workspaceRepair?.state === 'pending' : lock.workspaceRefreshId !== id)
        throw journalError('CONFLICT', 'Another checkout refresh or repair owns this checkout');
      await writeCheckoutLock({ ...lock, workspaceRefreshId: acquire ? id : null,
        workspaceRefreshBootId: acquire ? bootId : null, workspaceRefreshProof: acquire ? refreshProof : null,
        updatedAt: new Date().toISOString() });
    });
  }

  async function beginCheckoutRepair({ parentTaskId, creatorChildId, worktreePath, id, sourceHead, evidence, ...custody }) {
    if (!valid(id) || !COMMIT.test(sourceHead ?? '') || !evidence ||
        !COMMIT.test(evidence.checkoutHead ?? '') || !COMMIT.test(evidence.target ?? '') ||
        !HASH.test(evidence.scopeDigest ?? '') || !evidence.baselineArtifact)
      throw journalError('INVALID_INPUT', 'Invalid checkout repair');
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      assertWorkspaceCustody(lock, custody);
      if (lock.workspaceRefreshId != null || ['pending', 'held'].includes(lock.workspaceRepair?.state) || lock.workspaceRepair?.id === id) return false;
      await writeCheckoutLock({ ...lock, workspaceRepair: { id, sourceHead, epoch: custody.expectedEpoch,
        state: 'pending', bootId, contactPossible: false, evidence },
        updatedAt: new Date().toISOString() });
      return true;
    });
  }

  async function updateCheckoutRepair({ parentTaskId, creatorChildId, worktreePath, id, contact = false, settled = false, ...custody }) {
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      assertWorkspaceCustody(lock, custody);
      const repair = lock.workspaceRepair;
      if (repair?.id !== id || repair.state !== 'pending' || repair.bootId !== bootId)
        throw journalError('CONFLICT', 'Checkout repair lease changed');
      if (contact && repair.contactPossible) throw journalError('CONFLICT', 'Workspace repair contact is already possible');
      const workspaceRepair = contact ? { ...repair, contactPossible: true } :
        repair.contactPossible ? { ...repair, state: 'held', settled } : null;
      await writeCheckoutLock({ ...lock, workspaceRepair, updatedAt: new Date().toISOString() });
    });
  }

  // The caller has the exclusive host queue lease and has verified the
  // recorded checkout. Crash recovery never starts or repeats a repair turn.
  async function recoverCheckoutWorkspace({ parentTaskId, creatorChildId, worktreePath, childId,
    expectedEpoch, expectedWriterBindingDigest, refreshId = null, repairId = null, verifyRefresh = null,
    allowCurrentRefresh = false }) {
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock || lock.activeChildId !== childId || lock.ownerEpoch !== expectedEpoch ||
          writerBindingFingerprint(lock.writerBinding) !== expectedWriterBindingDigest)
        throw journalError('CONFLICT', 'Checkout custody changed during recovery');
      const patch = {};
      if (refreshId !== null && lock.workspaceRefreshId === refreshId &&
          (lock.workspaceRefreshBootId !== bootId || allowCurrentRefresh) && await verifyRefresh?.(lock) === true)
        Object.assign(patch, { workspaceRefreshId: null, workspaceRefreshBootId: null, workspaceRefreshProof: null });
      const repair = lock.workspaceRepair;
      if (repairId !== null && repair?.id === repairId && repair.state === 'pending' && repair.bootId !== bootId)
        patch.workspaceRepair = repair.contactPossible === false ? null : { ...repair, state: 'held', settled: false };
      if (!Object.keys(patch).length) return false;
      await writeCheckoutLock({ ...lock, ...patch, updatedAt: new Date().toISOString() });
      return true;
    });
  }

  async function recordCheckoutRefresh({ parentTaskId, creatorChildId, worktreePath, childId,
    expectedEpoch, expectedBaseHead, expectedWriterBindingDigest, expectedScopeDigest, resumeAttemptId = null,
    head, scopedRefresh = null, refreshId = null, repairId = null, repairedStateDigest = null, verifiedSourceHead = null }) {
    if (!valid(childId) || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1 ||
        typeof expectedBaseHead !== 'string' || !COMMIT.test(expectedBaseHead) ||
        typeof head !== 'string' || !COMMIT.test(head) ||
        typeof expectedWriterBindingDigest !== 'string' || !HASH.test(expectedWriterBindingDigest) ||
        (scopedRefresh !== null && (!validScopedRefresh(scopedRefresh) || scopedRefresh.head !== head)) ||
        (repairedStateDigest !== null && !HASH.test(repairedStateDigest)) ||
        (verifiedSourceHead !== null && !COMMIT.test(verifiedSourceHead)))
      throw journalError('INVALID_INPUT', 'Invalid checkout refresh baseline');
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      assertWorkspaceCustody(lock, { childId, expectedEpoch, expectedWriterBindingDigest, expectedScopeDigest, resumeAttemptId });
      if ((lock.inventoryBaseHead ?? lock.baseHead) !== expectedBaseHead || (lock.workspaceRefreshId ?? null) !== refreshId ||
          (lock.workspaceRepair?.state === 'pending' && lock.workspaceRepair.id !== repairId) ||
          (repairId !== null && (!['pending', 'held'].includes(lock.workspaceRepair?.state) ||
            lock.workspaceRepair.id !== repairId || lock.workspaceRepair.epoch > expectedEpoch ||
            !lock.workspaceRepair.evidence)))
        throw journalError('CONFLICT', 'Checkout ownership changed during workspace refresh');
      const next = { ...lock, ...(scopedRefresh === null ? { inventoryBaseHead: head } : { scopedRefresh }),
        ...(repairId === null ? {} : { workspaceRepair: { ...lock.workspaceRepair, state: 'verified',
          verifiedSourceHead: verifiedSourceHead ?? lock.workspaceRepair.sourceHead } }),
        ...(repairedStateDigest === null ? {} : { retainedStateDigest: repairedStateDigest,
          ...(lock.sameChildResume ? { sameChildResume: { ...lock.sameChildResume, retainedStateDigest: repairedStateDigest } } : {}) }),
        updatedAt: new Date().toISOString() };
      await writeCheckoutLock(next);
      return next;
    });
  }
  async function assertCheckoutWritable({ parentTaskId, creatorChildId, worktreePath, childId, expectedEpoch = null,
    resumeAttemptId = null }) {
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock) throw journalError('CONFLICT', 'Checkout ownership record is missing; the writer is fenced');
      if (lock.workspaceRefreshId != null) throw journalError('CONFLICT', 'Checkout refresh is in progress');
      if (lock.state === 'reconciliation-required') {
        throw journalError('CONFLICT', 'Isolated checkout requires writer reconciliation before use');
      }
      if (lock.state === 'released') {
        const releasedOwnerEpoch = lock.ownerEpoch;
        const currentOwnerEpoch = lock.ownerEpoch;
        const releasedAt = lock.reconciledAt ?? null;
        const releasedStateDigest = lock.releasedStateDigest ?? lock.retainedStateDigest ?? null;
        const when = releasedAt ? ` at ${releasedAt}` : '';
        const message = `the checkout was released by this session's previous writer generation ${releasedOwnerEpoch}${when}; custody is not currently held (generation ${currentOwnerEpoch}) — Resume restores it`;
        const error = journalError('checkout_writer_released', message);
        Object.assign(error, {
          releasedOwnerEpoch,
          releasedAt,
          releasedStateDigest,
          reconciledByChildId: lock.reconciledByChildId ?? null,
          currentOwnerEpoch,
          currentState: lock.state,
          scopeDigest: lock.scopeDigest ?? null,
          retainedStateDigest: lock.retainedStateDigest ?? lock.releasedStateDigest ?? null,
          worktreePath: lock.worktreePath,
          parentTaskId: lock.parentTaskId,
          creatorChildId: lock.creatorChildId,
          activeChildId: lock.activeChildId,
          checkoutKey: key,
          delivery: 'not-dispatched',
        });
        throw error;
      }
      // An attempt-bound check admits only that attempt's live reservation, so a
      // released, replaced or already activated reservation stays fenced.
      if (resumeAttemptId !== null && (lock.state !== 'reserved' ||
          lock.sameChildResume?.attemptId !== resumeAttemptId)) {
        throw journalError('STALE', 'Isolated checkout resume reservation is stale; this writer is fenced');
      }
      // During startup only the exact reserved successor can touch the clone.
      // The prior owner stays fenced until the reservation is activated or safely released.
      if (lock.state === 'reserved') {
        if (lock.reservedForChildId !== childId)
          throw journalError('CONFLICT', 'Isolated checkout is reserved for a handoff successor');
        if (expectedEpoch === null || lock.reservedEpoch !== expectedEpoch)
          throw journalError('STALE', 'Isolated checkout successor epoch is stale; this writer is fenced');
        return lock;
      }
      if (lock.activeChildId !== childId) {
        throw journalError('CONFLICT', 'Isolated checkout ownership was transferred to another child; this writer is fenced');
      }
      if (expectedEpoch !== null && lock.ownerEpoch !== expectedEpoch) {
        throw journalError('STALE', 'Isolated checkout owner epoch is stale; this writer is fenced');
      }
      return lock;
    });
  }
  // A live scope that exists on either side must be proved: the caller's
  // inspector-derived digest must be a non-null SHA-256 equal to the retained
  // lock's scope. Both null is the legacy unscoped booking and stays valid.
  function assertLiveScopeContract(lock, scopeDigest) {
    if (scopeDigest == null && lock?.scopeDigest == null) return;
    if (!HASH.test(scopeDigest ?? '') || !HASH.test(lock?.scopeDigest ?? '') ||
        scopeDigest !== lock.scopeDigest)
      throw journalError('CONFLICT', 'Live reopened scope does not match the retained checkout scope');
  }
  // A same-child restart has no successor transfer. Reserve its next epoch
  // only after the host rechecks the exact stopped writer under this lock;
  // do not manufacture a cross-child release receipt.
  async function reserveSameChildResume({ parentTaskId, creatorChildId, worktreePath, childId,
    sourcePath, sourceBranch, baseHead, branch, expectedEpoch, retainedStateDigest, writerBindingDigest,
    scopeDigest = null, resumeAttemptId, intentId = null, verifyStopped, manualAsIs = false }) {
    if (!valid(childId) || !valid(resumeAttemptId) || !Number.isSafeInteger(expectedEpoch) ||
        expectedEpoch < 1 || expectedEpoch >= Number.MAX_SAFE_INTEGER || (intentId !== null && !valid(intentId)) ||
        (manualAsIs !== true && !HASH.test(retainedStateDigest ?? '')) ||
        (manualAsIs === true && retainedStateDigest !== null && !HASH.test(retainedStateDigest ?? '')) ||
        (scopeDigest !== null && !HASH.test(scopeDigest ?? '')) || !HASH.test(writerBindingDigest ?? '') ||
        typeof verifyStopped !== 'function')
      throw journalError('INVALID_INPUT', 'Invalid same-child resume reservation');
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock || lock.workspaceRefreshId != null || lock.workspaceRepair?.state === 'pending' ||
          lock.worktreePath !== worktreePath || lock.sourcePath !== sourcePath ||
          lock.sourceBranch !== sourceBranch || lock.baseHead !== baseHead || lock.branch !== branch || lock.activeChildId !== childId ||
          lock.ownerEpoch !== expectedEpoch)
        throw journalError('CONFLICT', 'Same-child checkout identity or ownership changed');
      // The caller must present a live scope digest independently derived from
      // the verified reopening evidence whenever the retained lock carries one.
      // A creation-time copy of the lock's own digest is not evidence and is
      // rejected as a missing live scope.
      // Manual same-child reopen may leave the live write scope unbound.
      // The retained lock keeps its historical digest and authorizes no write.
      if (!(manualAsIs === true && scopeDigest === null)) assertLiveScopeContract(lock, scopeDigest);
      const isManualRetry = manualAsIs === true;
      const effectiveForRetry = isManualRetry
        ? (typeof retainedStateDigest === 'string' && HASH.test(retainedStateDigest) ? retainedStateDigest : (lock.sameChildResume?.previousRetainedStateDigest ?? lock.sameChildResume?.retainedStateDigest ?? null))
        : retainedStateDigest;
      if (lock.state === 'reserved' && lock.sameChildResume?.attemptId === resumeAttemptId &&
          lock.sameChildResume.writerBindingDigest === writerBindingDigest &&
          lock.sameChildResume.retainedStateDigest === effectiveForRetry && lock.intentId === intentId &&
          (lock.sameChildResume.manualAsIs === true) === isManualRetry)
        return { ...lock, ownerEpoch: lock.reservedEpoch, idempotent: true };
      // Allow manual same-owner reopen from both active and qualifying released
      // locks; the released case must still carry manualAsIs provenance and
      // never treat an older digest as freshly verified. A same-owner
      // reconciliation-required lock is the safe-quiescent retry state left
      // by a failed writerSessionAttempted reservation; allow it so the
      // exact prompt-free resume can reconcile and continue on the same
      // session when verifyStopped proves the writer is quiescent.
      const allowedStates = isManualRetry ? ['active', 'released', 'reconciliation-required'] : ['active', 'reconciliation-required'];
      if (!allowedStates.includes(lock.state) || sameChildResumeBindingProblem(lock.writerBinding) ||
          writerBindingFingerprint(lock.writerBinding) !== writerBindingDigest)
        throw journalError('CONFLICT', 'Same-child writer binding changed before recovery');
      const stopped = await verifyStopped(lock);
      if (stopped?.ok !== true)
        throw journalError('CONFLICT', `Same-child writer is not confirmed stopped: ${stopped?.reason ?? 'unavailable'}`);
      const isManual = manualAsIs === true;
      const priorRetainedDigest = lock.retainedStateDigest ?? null;
      const effectiveRetainedStateDigest = isManual
        // Manual as-is preserves the prior durable digest as historical
        // metadata and never claims a fresh content hash. When no prior
        // digest existed, the reservation carries null with an explicit
        // manual marker rather than inventing a content digest.
        ? (typeof retainedStateDigest === 'string' && HASH.test(retainedStateDigest) ? retainedStateDigest : priorRetainedDigest)
        : retainedStateDigest;
      const next = { ...lock, state: 'reserved', reservedForChildId: childId, reservedEpoch: expectedEpoch + 1,
        transferId: null, intentId, retainedStateDigest: effectiveRetainedStateDigest,
        sameChildResume: { attemptId: resumeAttemptId, writerBindingDigest, retainedStateDigest: effectiveRetainedStateDigest,
          previousRetainedStateDigest: priorRetainedDigest,
          previousIntentId: lock.intentId ?? null, previousTransferId: lock.transferId ?? null,
          ...(isManual ? { manualAsIs: true } : {}) },
        updatedAt: new Date().toISOString() };
      await writeCheckoutLock(next);
      return { ...next, ownerEpoch: next.reservedEpoch, idempotent: false };
    });
  }

  async function reserveCheckoutHandoff({ parentTaskId, creatorChildId, worktreePath, sourcePath, sourceBranch,
    baseHead, branch, sourceChildId, expectedEpoch = null, destinationChildId = null,
    retainedStateDigest = null, transferId = null, intentId = null , scopeDigest = null }) {
    if (!valid(sourceChildId) || !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 1 ||
        (destinationChildId !== null && !valid(destinationChildId)) ||
        (retainedStateDigest !== null && !HASH.test(retainedStateDigest))) {
      throw journalError('INVALID_INPUT', 'Invalid checkout handoff reservation parameters');
    }
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      let lock = await readCheckoutLockRaw(key);
      if (lock?.workspaceRefreshId != null || lock?.workspaceRepair?.state === 'pending')
        throw journalError('CONFLICT', 'Checkout workspace refresh or repair is held');
      const now = new Date().toISOString();
      // A missing ownership record is not evidence that the previous writer
      // stopped. Fabricating `state: 'released'` here would let a successor take
      // a checkout whose writer was never proven to have released it. A
      // separately verified migration may create the record through its own
      // path; it must not be manufactured by a reservation.
      if (!lock) {
        throw journalError('CONFLICT',
          'Checkout ownership record is missing; a handoff requires a recorded release for the prior writer');
      }
      if (lock.worktreePath !== worktreePath || lock.sourcePath !== sourcePath ||
          lock.baseHead !== baseHead || lock.branch !== branch) {
        throw journalError('CONFLICT', 'Checkout identity does not match the recorded ownership lock');
      }
      // Idempotent retry for the exact same reservation. The destination and
      // epoch must match: a matching transfer id with a different successor is
      // a different reservation, not a retry.
      if (lock.state === 'reserved' &&
          lock.activeChildId === sourceChildId &&
          ((destinationChildId !== null && lock.reservedForChildId === destinationChildId) ||
           (destinationChildId === null && transferId !== null && lock.transferId === transferId) ||
           (destinationChildId === null && intentId !== null && lock.intentId === intentId))) {
        if (lock.handoffContactPossible === true)
          throw journalError('CONFLICT', 'Isolated checkout successor startup is already possible; reconciliation is required');
        if (lock.reservedForChildId !== destinationChildId ||
            lock.transferId !== (transferId ?? null) || lock.intentId !== (intentId ?? null) ||
            lock.retainedStateDigest !== retainedStateDigest) {
          throw journalError('CONFLICT',
            'Isolated checkout reservation does not match the requested successor or release state');
        }
        if (expectedEpoch !== null && lock.reservedEpoch !== expectedEpoch + 1) {
          throw journalError('STALE', 'Isolated checkout reservation epoch changed before retry');
        }
        return { ...lock, ownerEpoch: lock.reservedEpoch, idempotent: true };
      }
      if (lock.activeChildId !== sourceChildId) {
        throw journalError('CONFLICT', 'Isolated checkout is already owned by another successor child');
      }
      if (lock.state === 'reserved') {
        throw journalError('CONFLICT', 'Isolated checkout is already reserved for another successor child');
      }
      if (lock.state === 'reconciliation-required') {
        throw journalError('CONFLICT', 'Isolated checkout requires writer reconciliation before handoff');
      }
      // The handoff consumes a release, not an active writer. `active` means the
      // prior writer still owns the checkout; `released` without a recorded
      // reconciler is a record that was never written by a release transition.
      if (lock.state !== 'released') {
        throw journalError('CONFLICT',
          'Isolated checkout has no recorded release for the prior writer; the handoff is held');
      }
      if (lock.reconciledByChildId !== sourceChildId) {
        throw journalError('CONFLICT',
          'Isolated checkout release was recorded for a different writer child');
      }
      if (expectedEpoch !== null && lock.ownerEpoch !== expectedEpoch) {
        throw journalError('STALE', 'Isolated checkout owner epoch changed before handoff reservation');
      }
      // Both sides must independently name the state covered by the release.
      // A legacy release with no digest is not positive handoff evidence.
      if (!HASH.test(lock.releaseEvidenceDigest ?? '') ||
          !HASH.test(lock.releasedStateDigest ?? '') ||
          !HASH.test(retainedStateDigest ?? '')) {
        throw journalError('CONFLICT',
          'Isolated checkout release lacks the evidence or retained state digest required for handoff');
      }
      // Same live-scope contract as same-child reservation: a retained scope
      // requires the exact inspector-derived digest, while a legacy unscoped
      // booking (both null) remains valid.
      assertLiveScopeContract(lock, scopeDigest);
      if (transferableWriterBindingProblem(lock.writerBinding, lock.trustedHostRelease) ||
          !HASH.test(lock.releaseWriterBindingDigest ?? '')) {
        throw journalError('CONFLICT',
          'Isolated checkout release lacks a complete writer-generation binding');
      }
      try {
        if (writerBindingFingerprint(lock.writerBinding) !== lock.releaseWriterBindingDigest)
          throw new Error('writer binding changed');
      } catch {
        throw journalError('CONFLICT',
          'Isolated checkout release is not bound to the current writer generation');
      }
      if (lock.releasedStateDigest !== retainedStateDigest) {
        throw journalError('STALE',
          'Isolated checkout retained state changed after the recorded release');
      }
      const reservedEpoch = lock.ownerEpoch + 1;
      const { writerScopeGeneration: activeWriterScope, ...releaseLock } = lock;
      const next = {
        ...releaseLock,
        state: 'reserved',
        reservedForChildId: destinationChildId,
        reservedEpoch,
        // Persist before starting any successor transport or writer helper.
        // Older reservations lack this marker and are never presumed safe.
        handoffContactPossible: false,
        transferId: transferId ?? null,
        intentId: intentId ?? null,
        retainedStateDigest: retainedStateDigest ?? lock.retainedStateDigest ?? null,
        // The release proof moves into the reservation's prior-generation
        // fields and the live release fields are cleared, so the successor's own
        // release is not compared against the previous writer's digest.
        priorReleaseChildId: sourceChildId,
        priorReleaseEpoch: lock.ownerEpoch,
        priorReleaseEvidenceDigest: lock.releaseEvidenceDigest ?? null,
        priorReleaseWriterBindingDigest: lock.releaseWriterBindingDigest ?? null,
        priorReleasedIntentId: lock.releasedIntentId ?? null,
        priorWriterBinding: lock.writerBinding ?? null,
        priorTrustedHostRelease: lock.trustedHostRelease ?? null,
        ...(activeWriterScope ? { priorWriterScopeGeneration: activeWriterScope } : {}),
        // The reservation consumes the state observed at release, not the
        // lock's bind-time digest. Rollback must restore the release that
        // authorised this handoff.
        priorRetainedStateDigest: lock.releasedStateDigest ?? null,
        releaseEvidenceDigest: null,
        releaseWriterBindingDigest: null,
        releasedIntentId: null,
        trustedHostRelease: null,
        reconciledByChildId: null,
        reconciledAt: null,
        reconciledReason: null,
        bootId,
        updatedAt: now,
      };
      await writeCheckoutLock(next);
      return { ...next, ownerEpoch: reservedEpoch, idempotent: false };
    });
  }
  async function markCheckoutHandoffContactPossible({ parentTaskId, creatorChildId, worktreePath,
    sourceChildId, destinationChildId, expectedEpoch, retainedStateDigest, transferId = null, intentId = null }) {
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock || lock.state !== 'reserved' || lock.sameChildResume ||
          lock.activeChildId !== sourceChildId || lock.reservedForChildId !== destinationChildId ||
          lock.reservedEpoch !== expectedEpoch || lock.retainedStateDigest !== retainedStateDigest ||
          lock.transferId !== transferId || lock.intentId !== intentId ||
          lock.handoffContactPossible !== false)
        throw journalError('CONFLICT', 'Checkout handoff changed before successor startup');
      if (transferId !== null) {
        const record = await readTransfer(transferId);
        const lane = record && await readLane(record.laneKey);
        if (record?.state !== 'dispatching' || record.manifest?.parentTaskId !== parentTaskId ||
            record.manifest?.sourceChildId !== sourceChildId || record.destinationChildId !== destinationChildId ||
            lane?.state !== 'dispatching' || lane.transferId !== transferId || lane.epoch !== record.epoch ||
            lane.activeChildId !== destinationChildId)
          throw journalError('CONFLICT', 'Council transfer changed before successor startup');
      }
      const next = { ...lock, handoffContactPossible: true, updatedAt: new Date().toISOString() };
      await writeCheckoutLock(next);
      return next;
    });
  }
  async function activateCheckoutHandoff({ parentTaskId, creatorChildId, worktreePath, sourceChildId,
    destinationChildId, expectedEpoch, agentKind = null, modelId = null, effortId = null,
    retainedStateDigest = null, transferId = null, intentId = null, resumeAttemptId = null,
    scopeDigest = null }) {
    if (!valid(sourceChildId) || !valid(destinationChildId) ||
        !Number.isSafeInteger(expectedEpoch) || expectedEpoch < 2) {
      throw journalError('INVALID_INPUT', 'Invalid checkout handoff activation parameters');
    }
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock) throw journalError('CONFLICT', 'Checkout ownership reservation is missing');
      // Activation repeats the same live-scope contract before acquiring the
      // generation: a retained scope requires the exact inspector-derived digest.
      const exactManualReservation = lock.sameChildResume?.manualAsIs === true &&
        lock.sameChildResume.attemptId === resumeAttemptId && sourceChildId === destinationChildId;
      if (!(exactManualReservation && scopeDigest === null)) assertLiveScopeContract(lock, scopeDigest);
      const isManualNull = exactManualReservation && lock.retainedStateDigest === null;
      if (!isManualNull && !HASH.test(lock.retainedStateDigest ?? '')) {
        throw journalError('CONFLICT', 'Checkout handoff reservation lacks a retained state digest');
      }
      // Omitted optional IDs inherit the reservation. They cannot clear or
      // replace it; an explicit non-null value must match exactly.
      if (retainedStateDigest !== null && retainedStateDigest !== lock.retainedStateDigest) {
        throw journalError('CONFLICT', 'Checkout handoff retained state does not match the reservation');
      }
      if (transferId !== null && transferId !== lock.transferId) {
        throw journalError('CONFLICT', 'Checkout handoff transfer binding does not match the reservation');
      }
      if (intentId !== null && intentId !== lock.intentId) {
        throw journalError('CONFLICT', 'Checkout handoff intent binding does not match the reservation');
      }
      const binding = {
        retainedStateDigest: lock.retainedStateDigest,
        transferId: lock.transferId ?? null,
        intentId: lock.intentId ?? null,
      };
      if (lock.activeChildId === destinationChildId && lock.previousChildId === sourceChildId &&
          lock.ownerEpoch === expectedEpoch && lock.state === 'active') {
        return lock;
      }
      // Activation consumes the exact successor bound at reservation. A
      // reservation without a bound successor cannot choose one here.
      if (lock.activeChildId !== sourceChildId || lock.state !== 'reserved' ||
          lock.reservedEpoch !== expectedEpoch ||
          lock.reservedForChildId !== destinationChildId) {
        throw journalError('CONFLICT', 'Checkout handoff reservation was superseded before activation');
      }
      const now = new Date().toISOString();
      const history = Array.isArray(lock.history) ? [...lock.history] : [];
      if (history.length > 0 && !history.at(-1).releasedAt) {
        history[history.length - 1] = { ...history.at(-1), releasedAt: now };
      }
      history.push({
        childId: destinationChildId,
        ownerEpoch: expectedEpoch,
        agentKind,
        modelId,
        effortId,
        reusedFromChildId: sourceChildId,
        retainedStateDigest: binding.retainedStateDigest,
        transferId: binding.transferId,
        intentId: binding.intentId,
        acquiredAt: now,
      });
      if (lock.sameChildResume) {
        if (sourceChildId !== destinationChildId || lock.sameChildResume.attemptId !== resumeAttemptId)
          throw journalError('CONFLICT', 'Same-child resume attempt or child changed');
        const { sameChildResume: _resume, writerBinding: _oldBinding, trustedHostRelease: _oldTrustedRelease,
          writerScopeGeneration: _oldScope, priorWriterBinding: _oldPriorBinding,
          priorTrustedHostRelease: _oldPriorTrustedRelease, priorWriterScopeGeneration: _oldPriorScope,
          priorReleasedIntentId: _oldPriorReleasedIntentId, ...previous } = lock;
        // Rotate prior* strictly from the ending generation (lock.ownerEpoch).
        // Never fall back to an earlier generation's prior* fields: if this
        // generation resumed from active/reconciliation-required without a
        // release, its prior release digests and trusted-host release are null.
        const prior = {
          priorReleaseChildId: sourceChildId,
          priorReleaseEpoch: lock.ownerEpoch,
          priorReleaseEvidenceDigest: lock.releaseEvidenceDigest ?? null,
          priorReleaseWriterBindingDigest: lock.releaseWriterBindingDigest ?? null,
          priorReleasedIntentId: lock.releasedIntentId ?? null,
          priorRetainedStateDigest: lock.releasedStateDigest ?? lock.retainedStateDigest ?? null,
          priorWriterBinding: lock.writerBinding,
          ...(lock.trustedHostRelease != null ? { priorTrustedHostRelease: lock.trustedHostRelease } : {}),
          ...(lock.writerScopeGeneration ? { priorWriterScopeGeneration: lock.writerScopeGeneration } : {}),
        };
        const next = { ...previous, ...prior, ownerEpoch: expectedEpoch, activeChildId: destinationChildId,
          previousChildId: sourceChildId, state: 'active', reservedForChildId: null, reservedEpoch: null,
          transferId: null, intentId: binding.intentId, retainedStateDigest: binding.retainedStateDigest,
          releaseEvidenceDigest: null, releaseWriterBindingDigest: null, releasedIntentId: null,
          trustedHostRelease: null, releasedStateDigest: null, reconciledByChildId: null,
          reconciledAt: null, reconciledReason: null,
          bootId, updatedAt: now, history: history.slice(-64) };
        await writeCheckoutLock(next);
        return next;
      }
      const {
        writerBinding: _consumedWriterBinding,
        writerScopeGeneration: _consumedWriterScope,
        handoffContactPossible: _handoffContactPossible,
        ...nextLock
      } = lock;
      const next = {
        ...nextLock,
        ownerEpoch: expectedEpoch,
        activeChildId: destinationChildId,
        previousChildId: sourceChildId,
        state: 'active',
        reservedForChildId: null,
        reservedEpoch: null,
        transferId: binding.transferId,
        intentId: binding.intentId,
        retainedStateDigest: binding.retainedStateDigest,
        // The release that authorised this reservation, kept so an exact retry
        // is idempotent and so the prior writer cannot resume. It belongs to the
        // generation that is ending; activation clears it.
        // The reservation already carries the proof of the generation that is
        // ending; activation must not overwrite it from the live fields it just
        // cleared.
        priorReleaseChildId: lock.priorReleaseChildId ?? sourceChildId,
        priorReleaseEpoch: lock.priorReleaseEpoch ?? lock.ownerEpoch,
        priorReleaseEvidenceDigest: lock.priorReleaseEvidenceDigest ?? lock.releaseEvidenceDigest ?? null,
        priorReleaseWriterBindingDigest: lock.priorReleaseWriterBindingDigest ??
          lock.releaseWriterBindingDigest ?? null,
        priorRetainedStateDigest: lock.priorRetainedStateDigest ?? lock.releasedStateDigest ?? null,
        priorWriterBinding: lock.writerBinding ?? lock.priorWriterBinding ?? null,
        ...((lock.priorWriterScopeGeneration ?? lock.writerScopeGeneration)
          ? { priorWriterScopeGeneration: lock.priorWriterScopeGeneration ?? lock.writerScopeGeneration } : {}),
        releaseEvidenceDigest: null,
        releaseWriterBindingDigest: null,
        releasedIntentId: null,
        trustedHostRelease: null,
        releasedStateDigest: null,
        reconciledByChildId: null,
        reconciledAt: null,
        reconciledReason: null,
        bootId,
        updatedAt: now,
        history: history.slice(-64),
      };
      await writeCheckoutLock(next);
      return next;
    });
  }
  async function releaseCheckoutHandoffReservation({ parentTaskId, creatorChildId, worktreePath,
    sourceChildId, destinationChildId = null, writerSessionAttempted = false, resumeAttemptId = null,
    expectedPrecontact = null, freshSuccessor = false }) {
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock) return null;
      if (lock.workspaceRefreshId != null || lock.workspaceRepair?.state === 'pending')
        throw journalError('CONFLICT', 'Checkout workspace refresh or repair is held');
      if (expectedPrecontact !== null && (writerSessionAttempted !== false || lock.state !== 'reserved' || lock.sameChildResume ||
          lock.handoffContactPossible !== false || lock.activeChildId !== sourceChildId ||
          lock.reservedForChildId !== destinationChildId || lock.ownerEpoch !== expectedPrecontact.ownerEpoch ||
          lock.reservedEpoch !== expectedPrecontact.reservedEpoch || lock.intentId !== expectedPrecontact.intentId ||
          lock.transferId !== expectedPrecontact.transferId || lock.retainedStateDigest !== expectedPrecontact.retainedStateDigest ||
          lock.priorReleaseChildId !== sourceChildId || lock.priorReleaseEpoch !== lock.ownerEpoch ||
          lock.reservedEpoch !== lock.ownerEpoch + 1 || !HASH.test(lock.priorReleaseEvidenceDigest ?? '') ||
          !HASH.test(lock.priorReleaseWriterBindingDigest ?? '') || !HASH.test(lock.retainedStateDigest ?? '') ||
          lock.priorRetainedStateDigest !== lock.retainedStateDigest ||
          transferableWriterBindingProblem(lock.priorWriterBinding, lock.priorTrustedHostRelease) ||
          writerBindingFingerprint(lock.priorWriterBinding) !== lock.priorReleaseWriterBindingDigest))
        throw journalError('CONFLICT', 'Checkout pre-contact reservation changed before recovery');
      const now = new Date().toISOString();
      if (expectedPrecontact !== null && lock.transferId !== null) {
        const record = await readTransfer(lock.transferId);
        const lane = record && await readLane(record.laneKey);
        const recovery = { schema: 1, checkoutKey: key, sourceChildId, destinationChildId,
          ownerEpoch: lock.ownerEpoch, reservedEpoch: lock.reservedEpoch, intentId: lock.intentId,
          retainedStateDigest: lock.retainedStateDigest };
        const alreadyRecorded = record?.state === 'settled' && record.disposition === 'abandoned' &&
          JSON.stringify(record.precontactRecovery) === JSON.stringify(recovery);
        const laneBefore = lane?.transferId === lock.transferId && lane.epoch === record?.epoch &&
          ['dispatching', 'reconciliation-required'].includes(lane.state) && lane.activeChildId === destinationChildId;
        const laneAfter = lane?.transferId === lock.transferId && lane.epoch === record?.epoch &&
          lane.state === 'idle' && lane.activeChildId === sourceChildId;
        if (!record || record.manifest?.parentTaskId !== parentTaskId ||
            record.manifest?.sourceChildId !== sourceChildId || record.manifest?.targetMode !== 'isolated-worktree' ||
            record.destinationChildId !== destinationChildId ||
            (!alreadyRecorded && !['dispatching', 'reconciliation-required'].includes(record.state)) ||
            (!laneBefore && !(alreadyRecorded && laneAfter)))
          throw journalError('CONFLICT', 'Council transfer changed before pre-contact recovery');
        // Publish the transfer retirement first. A launch checks that record
        // under this same lock, so a crash between these writes cannot start a
        // writer; the exact recovery record lets the next attempt finish.
        if (!alreadyRecorded) await writeTransfer({ ...record, state: 'settled', disposition: 'abandoned',
          delivery: 'not-attempted', settledAt: now, settledActiveChildId: sourceChildId,
          precontactRecovery: recovery, nextAction: 'the unstarted handoff was recovered; a new assignment can be sent' });
        if (laneBefore) await writeLane({ ...lane, state: 'idle', activeChildId: sourceChildId });
      }
      if (lock.sameChildResume) {
        if (lock.state !== 'reserved' || lock.activeChildId !== sourceChildId ||
            lock.reservedForChildId !== destinationChildId || lock.sameChildResume.attemptId !== resumeAttemptId)
          throw journalError('CONFLICT', 'Same-child resume reservation belongs to another attempt');
        const { sameChildResume, ...previous } = lock;
        const next = { ...previous, state: writerSessionAttempted ? 'reconciliation-required' : 'active',
          reservedForChildId: null, reservedEpoch: null,
          transferId: sameChildResume.previousTransferId, intentId: sameChildResume.previousIntentId,
          retainedStateDigest: sameChildResume.previousRetainedStateDigest, updatedAt: now };
        await writeCheckoutLock(next);
        return next;
      }
      if (writerSessionAttempted) {
        const nextEpoch = lock.reservedEpoch ?? lock.ownerEpoch;
        const nextActiveChildId = destinationChildId ?? lock.reservedForChildId ?? lock.activeChildId;
        const generationChanged = nextEpoch !== lock.ownerEpoch || nextActiveChildId !== lock.activeChildId;
        if (!generationChanged) {
          const { handoffContactPossible: _contact, ...previous } = lock;
          const next = {
            ...previous,
            ownerEpoch: nextEpoch,
            activeChildId: nextActiveChildId,
            previousChildId: sourceChildId ?? lock.previousChildId,
            state: 'reconciliation-required',
            reservedForChildId: null,
            reservedEpoch: null,
            updatedAt: now,
          };
          await writeCheckoutLock(next);
          return next;
        }
        const {
          handoffContactPossible: _contact,
          writerBinding: _consumedWriterBinding,
          writerScopeGeneration: _consumedWriterScope,
          ...reservedPrevious
        } = lock;
        const isReserved = lock.state === 'reserved';
        let previous = reservedPrevious;
        let prior = {};
        if (!isReserved) {
          const {
            priorWriterBinding: _oldPriorBinding,
            priorTrustedHostRelease: _oldPriorTrustedRelease,
            priorWriterScopeGeneration: _oldPriorScope,
            priorReleasedIntentId: _oldPriorReleasedIntentId,
            ...unreservedPrevious
          } = reservedPrevious;
          previous = unreservedPrevious;
          // Rotate prior* strictly from the ending generation when the lock was
          // not already reserved; reserveCheckoutHandoff already moved the
          // release proof into prior* for reserved locks.
          prior = {
            priorReleaseChildId: lock.activeChildId,
            priorReleaseEpoch: lock.ownerEpoch,
            priorReleaseEvidenceDigest: lock.releaseEvidenceDigest ?? null,
            priorReleaseWriterBindingDigest: lock.releaseWriterBindingDigest ?? null,
            priorReleasedIntentId: lock.releasedIntentId ?? null,
            priorRetainedStateDigest: lock.releasedStateDigest ?? null,
            ...(lock.writerBinding ? { priorWriterBinding: lock.writerBinding } : {}),
            ...(lock.trustedHostRelease != null ? { priorTrustedHostRelease: lock.trustedHostRelease } : {}),
            ...(lock.writerScopeGeneration ? { priorWriterScopeGeneration: lock.writerScopeGeneration } : {}),
          };
        }
        const next = {
          ...previous,
          ...prior,
          ownerEpoch: nextEpoch,
          activeChildId: nextActiveChildId,
          previousChildId: sourceChildId ?? lock.previousChildId,
          state: 'reconciliation-required',
          reservedForChildId: null,
          reservedEpoch: null,
          releaseEvidenceDigest: null,
          releaseWriterBindingDigest: null,
          releasedIntentId: null,
          trustedHostRelease: null,
          releasedStateDigest: null,
          reconciledByChildId: null,
          reconciledAt: null,
          reconciledReason: null,
          updatedAt: now,
        };
        await writeCheckoutLock(next);
        return next;
      }
      if (lock.state === 'reserved' && lock.activeChildId === sourceChildId &&
          (destinationChildId === null || lock.reservedForChildId === null || lock.reservedForChildId === destinationChildId)) {
        const { handoffContactPossible: _contact, ...previous } = lock;
        const next = {
          ...previous,
          state: 'released',
          // Restore the reconciler that authorised the reservation. Without it
          // the lock reads as released but no release is attributed, and a
          // retry conflicts.
          reconciledByChildId: lock.priorReleaseChildId ?? lock.reconciledByChildId ?? null,
          releaseEvidenceDigest: lock.priorReleaseEvidenceDigest ?? lock.releaseEvidenceDigest ?? null,
          releaseWriterBindingDigest: lock.priorReleaseWriterBindingDigest ??
            lock.releaseWriterBindingDigest ?? null,
          releasedIntentId: lock.priorReleasedIntentId ?? null,
          trustedHostRelease: lock.priorTrustedHostRelease ?? null,
          retainedStateDigest: lock.priorRetainedStateDigest ?? lock.retainedStateDigest ?? null,
          releasedStateDigest: lock.priorRetainedStateDigest ?? lock.releasedStateDigest ?? null,
          ...(lock.priorWriterBinding ? { writerBinding: lock.priorWriterBinding } : {}),
          ...(lock.priorWriterScopeGeneration
            ? { writerScopeGeneration: lock.priorWriterScopeGeneration } : {}),
          reservedForChildId: null,
          reservedEpoch: null,
          transferId: null,
          intentId: null,
          // Durable proof that this exact successor was retired before any
          // contact, so it never stands as the source's replacement. A resumed
          // session has already run and is never recorded. Entries are not
          // evicted while their child records remain; the lock size bound
          // refuses the release instead.
          ...(freshSuccessor === true && lock.handoffContactPossible === false &&
            !lock.sameChildResume && lock.reservedForChildId != null &&
            !(lock.abandonedPrecontactChildIds ?? []).includes(lock.reservedForChildId)
            ? { abandonedPrecontactChildIds:
              [...(lock.abandonedPrecontactChildIds ?? []), lock.reservedForChildId] }
            : {}),
          updatedAt: now,
        };
        await writeCheckoutLock(next);
        return next;
      }
      if (lock.state === 'active' && destinationChildId !== null && lock.activeChildId === destinationChildId &&
          lock.previousChildId === sourceChildId) {
        const history = Array.isArray(lock.history) ? lock.history.filter((entry) => entry.childId !== destinationChildId) : [];
        if (history.length > 0 && history.at(-1).releasedAt) {
          const last = { ...history.at(-1) };
          delete last.releasedAt;
          history[history.length - 1] = last;
        }
        const { writerBinding: _successorWriterBinding, ...nextLock } = lock;
        const next = {
          ...nextLock,
          ownerEpoch: Math.max(1, lock.ownerEpoch - 1),
          activeChildId: sourceChildId,
          previousChildId: history.length >= 2 ? history[history.length - 2].childId : null,
          state: 'released',
          reconciledByChildId: lock.priorReleaseChildId ?? null,
          releaseEvidenceDigest: lock.priorReleaseEvidenceDigest ?? null,
          releaseWriterBindingDigest: lock.priorReleaseWriterBindingDigest ??
            lock.releaseWriterBindingDigest ?? null,
          releasedIntentId: lock.priorReleasedIntentId ?? null,
          trustedHostRelease: lock.priorTrustedHostRelease ?? null,
          retainedStateDigest: lock.priorRetainedStateDigest ?? lock.retainedStateDigest ?? null,
          releasedStateDigest: lock.priorRetainedStateDigest ?? lock.releasedStateDigest ?? null,
          ...(lock.priorWriterBinding ? { writerBinding: lock.priorWriterBinding } : {}),
          ...(lock.priorWriterScopeGeneration
            ? { writerScopeGeneration: lock.priorWriterScopeGeneration } : {}),
          reservedForChildId: null,
          reservedEpoch: null,
          transferId: null,
          intentId: null,
          updatedAt: now,
          history,
        };
        await writeCheckoutLock(next);
        return next;
      }
      return lock;
    });
  }
  // A fresh replacement successor can be retired before it ever reserved the
  // checkout handoff, so no reservation exists to carry the abandonment. Record
  // it on the source's own lock instead; otherwise the source stays blocked by a
  // successor that never ran. This grants no authority: it only appends to the
  // advisory list the host already reads, and only while the lock holds no
  // reservation at all.
  async function recordAbandonedPrecontactSuccessor({ parentTaskId, creatorChildId, worktreePath,
    sourceChildId, destinationChildId }) {
    if (!valid(sourceChildId) || !valid(destinationChildId) || sourceChildId === destinationChildId)
      throw journalError('INVALID_INPUT', 'Abandoned pre-contact successor identity is invalid');
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock) return null;
      if (lock.state === 'reserved' || lock.reservedForChildId != null ||
          lock.activeChildId !== sourceChildId) return null;
      if ((lock.abandonedPrecontactChildIds ?? []).includes(destinationChildId)) return lock;
      const next = { ...lock,
        abandonedPrecontactChildIds: [...(lock.abandonedPrecontactChildIds ?? []), destinationChildId],
        updatedAt: new Date().toISOString() };
      await writeCheckoutLock(next);
      return next;
    });
  }
  async function reconcileCheckoutLock({ parentTaskId, creatorChildId, worktreePath, childId,
    retainedStateDigest = null, reason, expectedEpoch = null, expectedState = null,
    expectedActiveChildId = null, releaseEvidenceDigest = null, writerBindingDigest = null,
    trustedHostProof = null }) {
    if (!valid(childId) || typeof reason !== 'string' || !reason.trim() || reason.length > 1024 ||
        (retainedStateDigest !== null && !HASH.test(retainedStateDigest)) ||
        (releaseEvidenceDigest !== null && !HASH.test(releaseEvidenceDigest)) ||
        (writerBindingDigest !== null && !HASH.test(writerBindingDigest))) {
      throw journalError('INVALID_INPUT', 'Invalid checkout reconciliation parameters');
    }
    const key = checkoutOwnershipKey({ parentTaskId, creatorChildId, worktreePath });
    return locked(async () => {
      const lock = await readCheckoutLockRaw(key);
      if (!lock) return null;
      // A reservation is owned by the successor transition. A late release
      // must not erase it, even when a caller omits compare-and-set fields.
      if (lock.state === 'reserved' || lock.workspaceRefreshId != null || lock.workspaceRepair?.state === 'pending') {
        throw journalError('CONFLICT', 'Checkout state changed: reserved for a successor');
      }
      if (lock.activeChildId !== childId && lock.reservedForChildId !== childId) {
        throw journalError('CONFLICT', 'Checkout ownership lock belongs to another writer child');
      }
      // Compare-and-set inside the locked section. A successor that reserved
      // between the caller's read and this write is a conflict, not a release:
      // clearing its reservation would let two writers own one checkout.
      if (expectedEpoch !== null && lock.ownerEpoch !== expectedEpoch) {
        throw journalError('STALE', 'Checkout owner epoch changed before the release transition');
      }
      if (expectedActiveChildId !== null && lock.activeChildId !== expectedActiveChildId) {
        throw journalError('CONFLICT', 'Checkout active child changed before the release transition');
      }
      if (expectedState !== null && lock.state !== expectedState) {
        throw journalError('CONFLICT', 'Checkout state changed before the release transition');
      }
      if (writerBindingDigest !== null) {
        const bindingProblem = writerBindingProblem(lock.writerBinding);
        if (bindingProblem)
          throw journalError('CONFLICT', 'Checkout release requires a writer binding');
        if (writerBindingFingerprint(lock.writerBinding) !== writerBindingDigest)
          throw journalError('CONFLICT', 'Checkout writer binding changed before the release transition');
        if (lock.releaseWriterBindingDigest != null &&
            lock.releaseWriterBindingDigest !== writerBindingDigest) {
          throw journalError('CONFLICT', 'Checkout release is bound to a different writer generation');
        }
      }
      if (trustedHostProof !== null &&
          (!isTrustedHostScopeReceipt(trustedHostProof) || !releaseEvidenceDigest || !writerBindingDigest ||
           transferableWriterBindingProblem(lock.writerBinding, trustedHostProof) !== null ||
           lock.writerBinding?.hostScope !== null))
        throw journalError('CONFLICT', 'Checkout trusted-host release requires its exact stopped scope');
      // A release is recorded once. Replaying the same evidence is idempotent;
      // a different release decision for an already-released lock is refused.
      if (releaseEvidenceDigest !== null && lock.releaseEvidenceDigest != null &&
          lock.releaseEvidenceDigest !== releaseEvidenceDigest) {
        throw journalError('CONFLICT', 'Checkout already released under different evidence');
      }
      // The evidence that released a generation binds its observed checkout
      // state. An idempotent retry may omit that state or repeat it, but cannot
      // attach a different state to the existing release evidence.
      if (lock.state === 'released' && lock.releaseEvidenceDigest != null &&
          retainedStateDigest !== null && retainedStateDigest !== lock.releasedStateDigest) {
        throw journalError('CONFLICT', 'Checkout released state does not match the recorded release');
      }
      const now = new Date().toISOString();
      const history = Array.isArray(lock.history) ? [...lock.history] : [];
      if (history.length > 0 && history.at(-1).childId === lock.activeChildId) {
        history[history.length - 1] = {
          ...history.at(-1),
          reconciledAt: now,
          reconciledReason: reason.trim(),
          ...(retainedStateDigest ? { retainedStateDigest } : {}),
          ...(releaseEvidenceDigest ? { releaseEvidenceDigest } : {}),
          ...(writerBindingDigest ? { releaseWriterBindingDigest: writerBindingDigest } : {}),
        };
      }
      const next = {
        ...lock,
        state: 'released',
        reservedForChildId: null,
        reservedEpoch: null,
        transferId: null,
        intentId: null,
        retainedStateDigest: retainedStateDigest ?? lock.retainedStateDigest ?? null,
        // The state the release itself observed. It is distinct from the
        // bind-time digest: a writer changes the checkout after the lock is
        // bound, so only a digest taken at release time can authorise a handoff.
        releasedStateDigest: retainedStateDigest ?? lock.releasedStateDigest ?? null,
        reconciledAt: now,
        reconciledByChildId: childId,
        reconciledReason: reason.trim(),
        releasedIntentId: lock.intentId ?? lock.releasedIntentId ?? null,
        ...(releaseEvidenceDigest ? { releaseEvidenceDigest } : {}),
        ...(writerBindingDigest ? { releaseWriterBindingDigest: writerBindingDigest } : {}),
        ...(trustedHostProof ? { trustedHostRelease: { ...trustedHostProof } } : {}),
        updatedAt: now,
        history,
      };
      await writeCheckoutLock(next);
      return next;
    });
  }
  return Object.freeze({ prepare, readByKey, reserveDispatch, finishDispatch,
    observeCanonicalAuthority, withObservedCanonicalAuthorityLock,
    reconcilePrecontactGap, settle,
    read: (id) => locked(() => readTransfer(id)), reserveOrdinarySend, finishOrdinarySend,
    createReservedChild, assertChildSendAllowed,
    bindInitialCheckout, bindCheckoutWriter, readCheckoutOwnership, recordCheckoutRefresh, beginCheckoutRepair,
    updateCheckoutRepair, recoverCheckoutWorkspace, setCheckoutRefreshFence,
    assertCheckoutWritable, assertCheckoutReservationCurrent,
    bindCheckoutScopeGeneration, rebindCheckoutScope,
    reserveCheckoutHandoff, reserveSameChildResume, markCheckoutHandoffContactPossible,
    activateCheckoutHandoff, releaseCheckoutHandoffReservation,
    recordAbandonedPrecontactSuccessor,
    reconcileCheckoutLock,
    ...attachSendIntent(null, { root, locked, bootId }) });
}

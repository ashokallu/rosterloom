// Current-checkout identity. This module never grants admission; the caller
// must already hold the host's exact live write lease.
import path from 'node:path';
import { constants } from 'node:fs';
import { lstat, realpath, open, readdir, readFile, stat, statfs } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isolatedGit } from './host-isolated-worktree.mjs';
import { openVerifiedRoot } from './host-input-staging.mjs';

const HEAD = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_GIT_ENTRY_BYTES = 16 * 1024;
const RESERVED = ['/workspace', '/proc', '/dev', '/usr', '/bin', '/lib', '/lib64',
  '/etc', '/opt', '/sandbox-home', '/bridge', '/agy-bridge', '/config', '/data',
  '/state', '/cache', '/run', '/sys'];
const contained = (root, value) => value === root || value.startsWith(root + path.sep);
const identity = info => `${info.dev}:${info.ino}`;
const safePath = value => typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) &&
  path.normalize(value) === value && !/[\0\r\n]/.test(value) && value !== '/';

async function canonicalDirectory(value) {
  if (!safePath(value)) throw Error('CURRENT_CHECKOUT_GIT_PATH_INVALID');
  const info = await lstat(value, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(value) !== value)
    throw Error('CURRENT_CHECKOUT_GIT_PATH_INVALID');
  return identity(info);
}
async function gitFileDigest(file, expected) {
  // The name may be replaced after lstat. Open nonblocking so a FIFO cannot
  // stall the host before the descriptor's regular-file check rejects it.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_GIT_ENTRY_BYTES) || identity(before) !== identity(expected))
      throw Error('CURRENT_CHECKOUT_GIT_ENTRY_CHANGED');
    // Bound the read itself: a size check before readFile() cannot prevent a
    // concurrently growing file from allocating arbitrarily more memory.
    const buffer = Buffer.alloc(MAX_GIT_ENTRY_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (offset > MAX_GIT_ENTRY_BYTES || BigInt(offset) !== before.size ||
        identity(after) !== identity(before) || after.size !== before.size || after.nlink !== before.nlink ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)
      throw Error('CURRENT_CHECKOUT_GIT_ENTRY_CHANGED');
    return createHash('sha256').update(buffer.subarray(0, offset)).digest('hex');
  } finally { await handle.close(); }
}

// A read-only .git mount protects paths, not inodes reachable through writable
// hard links. Metadata symlinks can similarly resolve back into the workspace.
// Inspect through directory descriptors so a replaced directory is not followed.
async function assertCheckoutAliases(checkoutPath, gitCommonDirectory) {
  // A plain directory has no Git metadata to walk; pass null to skip that walk.
  let entries = 0;
  const metadataDirectories = new Set();
  const writableDirectories = new Set();
  const hardLinks = new Map();
  async function walk(directory, metadata, depth = 0) {
    if (depth > 128) throw Error('CURRENT_CHECKOUT_ALIAS_SCAN_LIMIT');
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const key = identity(await handle.stat({ bigint: true }));
      const visited = metadata ? metadataDirectories : writableDirectories;
      if (!metadata && metadataDirectories.has(key)) throw Error('CURRENT_CHECKOUT_GIT_ALIAS_UNSAFE');
      // Directory aliases must not count the same directory entries twice.
      if (visited.has(key)) return;
      visited.add(key);
      const root = `/proc/self/fd/${handle.fd}`;
      for (const name of await readdir(root)) {
        if (!metadata && depth === 0 && name === '.git') continue;
        if (++entries > 250000) throw Error('CURRENT_CHECKOUT_ALIAS_SCAN_LIMIT');
        const member = path.join(root, name), info = await lstat(member, { bigint: true });
        if (info.isSymbolicLink()) {
          if (metadata) throw Error('CURRENT_CHECKOUT_GIT_ALIAS_UNSAFE');
        } else if (info.isDirectory()) await walk(member, metadata, depth + 1);
        else if (!metadata && info.isFile() && info.nlink !== 1n) {
          const key = identity(info);
          const previouslySeen = hardLinks.get(key);
          if (!previouslySeen) {
            hardLinks.set(key, { total: info.nlink, ctime: info.ctimeNs, found: 1n });
          } else {
            if (previouslySeen.total !== info.nlink || previouslySeen.ctime !== info.ctimeNs)
              throw Error('CURRENT_CHECKOUT_WRITABLE_ALIAS_UNSAFE');
            previouslySeen.found += 1n;
          }
        }
      }
    } finally { await handle.close(); }
  }
  if (gitCommonDirectory !== null) await walk(gitCommonDirectory, true);
  await walk(checkoutPath, false);
  for (const { total, found } of hardLinks.values()) {
    if (found !== total) throw Error('CURRENT_CHECKOUT_WRITABLE_ALIAS_UNSAFE');
  }
}

function checkoutIncarnation(rootBirth, gitBirth) {
  return rootBirth > 0n && gitBirth > 0n ? `${rootBirth}:${gitBirth}` : null;
}

export async function inspectCurrentCheckout({ checkoutPath, headCommit, writerId }, { trustedFullHost = false } = {}) {
  if (!HEAD.test(headCommit ?? '') || typeof writerId !== 'string' || !writerId ||
      writerId.length > 256 || /[\0\r\n]/.test(writerId)) throw Error('CURRENT_CHECKOUT_PROOF_INVALID');
  const root = await openVerifiedRoot(checkoutPath);
  let rootIdentity, rootBirth;
  try { rootIdentity = root.identity; rootBirth = (await root.handle.stat({ bigint: true })).birthtimeNs; }
  finally { await root.handle.close(); }
  const dotGit = path.join(checkoutPath, '.git'), gitEntry = await lstat(dotGit, { bigint: true });
  if (gitEntry.isSymbolicLink() || !(gitEntry.isDirectory() || gitEntry.isFile()) ||
      gitEntry.isFile() && (gitEntry.nlink !== 1n || gitEntry.size > 16384n)) throw Error('CURRENT_CHECKOUT_GIT_ENTRY_INVALID');
  const gitEntrySha256 = gitEntry.isFile() ? await gitFileDigest(dotGit, gitEntry) : null;
  const run = async (...args) => (await isolatedGit(checkoutPath, args)).stdout.trim();
  const actualHead = await run('rev-parse', '--verify', 'HEAD^{commit}');
  const readBranch = () => run('rev-parse', '--symbolic-full-name', 'HEAD');
  const symbolicHead = await readBranch();
  const branchRef = symbolicHead.startsWith('refs/heads/') ? symbolicHead : null;
  const gitDirectory = await run('rev-parse', '--path-format=absolute', '--git-dir');
  const gitCommonDirectory = await run('rev-parse', '--path-format=absolute', '--git-common-dir');
  if (actualHead !== headCommit) throw Error('CURRENT_CHECKOUT_HEAD_CHANGED');
  const gitDirectoryIdentity = await canonicalDirectory(gitDirectory);
  const gitCommonIdentity = await canonicalDirectory(gitCommonDirectory);
  if (gitEntry.isDirectory()) {
    if (gitDirectory !== dotGit || gitCommonDirectory !== dotGit) throw Error('CURRENT_CHECKOUT_GIT_LAYOUT_UNSUPPORTED');
  } else if (!contained(path.join(gitCommonDirectory, 'worktrees'), gitDirectory) ||
      contained(checkoutPath, gitCommonDirectory) || contained(gitCommonDirectory, checkoutPath) ||
      RESERVED.some(reserved => contained(reserved, gitCommonDirectory) || contained(gitCommonDirectory, reserved))) {
    throw Error('CURRENT_CHECKOUT_GIT_LAYOUT_UNSUPPORTED');
  }
  // A confined writer relies on read-only Git metadata and a writable
  // workspace, so aliases could escape that boundary. Trusted full-host
  // writers already have the owner's host access and do not use that mount;
  // unrelated build-cache hard links must not prevent their launch.
  if (trustedFullHost !== true) await assertCheckoutAliases(checkoutPath, gitCommonDirectory);
  const afterRoot = await openVerifiedRoot(checkoutPath);
  try {
    if (afterRoot.identity !== rootIdentity || (await afterRoot.handle.stat({ bigint: true })).birthtimeNs !== rootBirth)
      throw Error('CURRENT_CHECKOUT_ROOT_CHANGED');
  }
  finally { await afterRoot.handle.close(); }
  const afterGitEntry = await lstat(dotGit, { bigint: true });
  if (identity(afterGitEntry) !== identity(gitEntry) || afterGitEntry.birthtimeNs !== gitEntry.birthtimeNs ||
      gitEntrySha256 !== (gitEntry.isFile() ? await gitFileDigest(dotGit, gitEntry) : null) ||
      await readBranch() !== symbolicHead ||
      await run('rev-parse', '--verify', 'HEAD^{commit}') !== headCommit)
    throw Error('CURRENT_CHECKOUT_IDENTITY_CHANGED');
  return Object.freeze({ writerId, checkoutPath, headCommit, branchRef, rootIdentity,
    checkoutIncarnation: checkoutIncarnation(rootBirth, gitEntry.birthtimeNs),
    gitEntryIdentity: identity(gitEntry), gitEntrySha256, gitDirectory, gitDirectoryIdentity,
    gitCommonDirectory, gitCommonIdentity, linkedWorktree: gitEntry.isFile() });
}

// A read-only observation of the checkout identity. The owner panel reads a
// child repeatedly, and a repository inspection costs a process per question.
// This observation binds the checkout root and its Git entry, so a replaced
// checkout is still visible. It also reads the current HEAD through plain
// files (HEAD, the loose ref, then packed-refs), so branch and HEAD changes
// are visible without starting a Git process. Explicit workspace bindings
// can separately ask probeRecordedCheckoutHistory to verify ancestry.
const MAX_GIT_REF_BYTES = 4096;
const MAX_PACKED_REFS_BYTES = 64 * 1024;
// The observation is a status hint; a cache is bounded like the journal pages
// it replaces. An ancestry answer is immutable for a given commit pair, so a
// cached entry cannot go stale for its exact key.
const HISTORY_PROBE_CACHE_LIMIT = 64;
const historyProbeCache = new Map();

async function readBoundedRegularFile(file, maxBytes) {
  // No Git process and no followed symlink: a replaced metadata file is
  // reported as unknown, never followed into another tree.
  let info;
  try { info = await lstat(file, { bigint: true }); } catch { return null; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > BigInt(maxBytes)) return null;
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || identity(before) !== identity(info) || before.size > BigInt(maxBytes)) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (BigInt(offset) !== before.size || offset > maxBytes ||
        identity(after) !== identity(before) || after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return null;
    return buffer.subarray(0, offset).toString('utf8');
  } catch { return null; }
  finally { if (handle) await handle.close(); }
}

async function observeHead(dotGit, gitEntry) {
  // A linked worktree's .git is a pointer file; resolving its gitdir here would
  // add a second path trust decision to a status hint. Leave it unobserved.
  if (!gitEntry.isDirectory()) return { headCommit: null };
  const head = await readBoundedRegularFile(path.join(dotGit, 'HEAD'), MAX_GIT_REF_BYTES);
  if (head === null) return { headCommit: null };
  const value = head.trim();
  if (HEAD.test(value)) return { headCommit: value, branchRef: null };
  const match = /^ref:\s*(refs\/[A-Za-z0-9._/-]{1,1023})$/u.exec(value);
  if (!match || match[1].split('/').some(part => !part || part === '.' || part === '..')) return { headCommit: null };
  const ref = match[1];
  const branchRef = ref.startsWith('refs/heads/') ? ref : undefined;
  const refFile = path.join(dotGit, ...ref.split('/'));
  if (path.relative(dotGit, refFile).startsWith('..')) return { headCommit: null };
  const loose = await readBoundedRegularFile(refFile, MAX_GIT_REF_BYTES);
  if (loose !== null && HEAD.test(loose.trim())) return { headCommit: loose.trim(), branchRef };
  // A packed ref is still a plain file. Read it bounded and only accept the
  // exact named ref, so a crafted line cannot redirect the observation.
  const packed = await readBoundedRegularFile(path.join(dotGit, 'packed-refs'), MAX_PACKED_REFS_BYTES);
  if (packed === null) return { headCommit: null, branchRef };
  for (const line of packed.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
    const space = trimmed.indexOf(' ');
    if (space <= 0) continue;
    const hash = trimmed.slice(0, space), name = trimmed.slice(space + 1).trim();
    if (name === ref && HEAD.test(hash)) return { headCommit: hash, branchRef };
  }
  return { headCommit: null, branchRef };
}

export async function observeCheckoutIdentity(checkoutPath) {
  if (!safePath(checkoutPath)) throw Error('CURRENT_CHECKOUT_GIT_PATH_INVALID');
  const root = await openVerifiedRoot(checkoutPath);
  let rootIdentity, rootBirth;
  try { rootIdentity = root.identity; rootBirth = (await root.handle.stat({ bigint: true })).birthtimeNs; }
  finally { await root.handle.close(); }
  const dotGit = path.join(checkoutPath, '.git');
  const gitEntry = await lstat(dotGit, { bigint: true });
  if (gitEntry.isSymbolicLink() || !(gitEntry.isDirectory() || gitEntry.isFile()) ||
      gitEntry.isFile() && (gitEntry.nlink !== 1n || gitEntry.size > 16384n)) throw Error('CURRENT_CHECKOUT_GIT_ENTRY_INVALID');
  const gitEntrySha256 = gitEntry.isFile() ? await gitFileDigest(dotGit, gitEntry) : null;
  const head = await observeHead(dotGit, gitEntry);
  return Object.freeze({ checkoutPath, rootIdentity, gitEntryIdentity: identity(gitEntry),
    gitEntrySha256, linkedWorktree: gitEntry.isFile(), ...head,
    checkoutIncarnation: checkoutIncarnation(rootBirth, gitEntry.birthtimeNs) });
}

// History probe for a moved HEAD. The caller runs this only when its observed
// HEAD differs from the recorded one, so an unchanged checkout never starts a
// Git process. The answer is cached per (recorded, observed) commit pair.
export async function probeRecordedCheckoutHistory({ checkoutPath, rootIdentity = null,
  recordedHead, observedHead } = {}) {
  if (!HEAD.test(recordedHead ?? '') || !HEAD.test(observedHead ?? '') || !safePath(checkoutPath)) return false;
  if (recordedHead === observedHead) return true;
  const key = `${rootIdentity ?? ''}\u0000${recordedHead}\u0000${observedHead}`;
  const cached = historyProbeCache.get(key);
  if (cached !== undefined) return cached;
  let ancestor = false;
  try {
    await isolatedGit(checkoutPath, ['merge-base', '--is-ancestor', recordedHead, observedHead]);
    ancestor = true;
  } catch { ancestor = false; }
  if (historyProbeCache.size >= HISTORY_PROBE_CACHE_LIMIT) {
    historyProbeCache.delete(historyProbeCache.keys().next().value);
  }
  historyProbeCache.set(key, ancestor);
  return ancestor;
}

// Writable proof for an owner-selected plain directory (no Git entry). It binds
// the root identity and applies the same hard-link and symlink refusals as a
// checkout, so a writable file cannot alias a file outside the folder. The
// result has the same key order as inspectCurrentCheckout, with Git fields null.
export async function inspectPlainCheckout({ checkoutPath, writerId }) {
  if (typeof writerId !== 'string' || !writerId || writerId.length > 256 || /[\0\r\n]/.test(writerId))
    throw Error('CURRENT_CHECKOUT_PROOF_INVALID');
  if (!safePath(checkoutPath)) throw Error('CURRENT_CHECKOUT_GIT_PATH_INVALID');
  const root = await openVerifiedRoot(checkoutPath);
  let rootIdentity;
  try { rootIdentity = root.identity; } finally { await root.handle.close(); }
  let gitEntry = null;
  try { gitEntry = await lstat(path.join(checkoutPath, '.git')); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (gitEntry !== null) throw Error('CURRENT_CHECKOUT_GIT_LAYOUT_UNSUPPORTED');
  await assertCheckoutAliases(checkoutPath, null);
  const afterRoot = await openVerifiedRoot(checkoutPath);
  try { if (afterRoot.identity !== rootIdentity) throw Error('CURRENT_CHECKOUT_ROOT_CHANGED'); }
  finally { await afterRoot.handle.close(); }
  return Object.freeze({ writerId, checkoutPath, headCommit: null, rootIdentity,
    gitEntryIdentity: null, gitEntrySha256: null, gitDirectory: null, gitDirectoryIdentity: null,
    gitCommonDirectory: null, gitCommonIdentity: null, linkedWorktree: false });
}

async function descriptorMountId(handle) {
  const fdInfo = await readFile(`/proc/self/fdinfo/${handle.fd}`, 'utf8');
  const mountIds = [...fdInfo.matchAll(/^mnt_id:\s*([0-9]+)\s*$/gmu)];
  if (mountIds.length !== 1) throw Error('CURRENT_CHECKOUT_PHYSICAL_VIEW_UNAVAILABLE');
  return mountIds[0][1];
}

async function physicalView(handle) {
  const [bootText, mountNamespace, rootView, mountId, filesystem] = await Promise.all([
    readFile('/proc/sys/kernel/random/boot_id', 'utf8'), stat('/proc/self/ns/mnt', { bigint: true }),
    stat('/proc/self/root', { bigint: true }), descriptorMountId(handle),
    statfs(`/proc/self/fd/${handle.fd}`, { bigint: true }),
  ]);
  const bootId = bootText.trim();
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(bootId)) {
    throw Error('CURRENT_CHECKOUT_PHYSICAL_VIEW_UNAVAILABLE');
  }
  return Object.freeze({ bootId, mountNamespaceIdentity: identity(mountNamespace),
    rootViewIdentity: identity(rootView), mountId, filesystemType: String(filesystem.type) });
}

// Hold the target and its Git directories open while reporting their physical
// identities. This is deliberately not a reservation, grant, release witness,
// or proof that another process did not change and restore the checkout. The
// future canonical authority must establish a common host view and own its
// transaction before it can use this observation.
export async function openPhysicalCheckoutObservation({ checkoutPath, headCommit, writerId } = {}) {
  if (!safePath(checkoutPath)) throw Error('CURRENT_CHECKOUT_PHYSICAL_PATH_INVALID');
  const held = [];
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.all(held.map(entry => entry.handle.close()));
  };
  const hold = async directory => {
    const entry = await openVerifiedRoot(directory);
    held.push(entry);
    return entry;
  };
  try {
    const canonical = await realpath(checkoutPath);
    if (!safePath(canonical)) throw Error('CURRENT_CHECKOUT_PHYSICAL_PATH_INVALID');
    const root = await hold(canonical);
    const proof = await inspectCurrentCheckout({ checkoutPath: canonical, headCommit, writerId });
    if (proof.rootIdentity !== root.identity) throw Error('CURRENT_CHECKOUT_PHYSICAL_VIEW_CHANGED');
    const gitDirectory = await hold(proof.gitDirectory);
    const commonDirectory = await hold(proof.gitCommonDirectory);
    if (gitDirectory.identity !== proof.gitDirectoryIdentity || commonDirectory.identity !== proof.gitCommonIdentity) {
      throw Error('CURRENT_CHECKOUT_PHYSICAL_VIEW_CHANGED');
    }
    const gitPath = `/proc/self/fd/${root.handle.fd}/.git`;
    const gitEntry = await lstat(gitPath, { bigint: true });
    if (identity(gitEntry) !== proof.gitEntryIdentity ||
        (gitEntry.isFile() ? await gitFileDigest(gitPath, gitEntry) : null) !== proof.gitEntrySha256) {
      throw Error('CURRENT_CHECKOUT_PHYSICAL_VIEW_CHANGED');
    }
    const context = await physicalView(root.handle);
    const gitMountId = await descriptorMountId(gitDirectory.handle);
    const commonMountId = await descriptorMountId(commonDirectory.handle);
    const rootStat = await root.handle.stat({ bigint: true });
    const physicalKey = createHash('sha256').update(JSON.stringify(['checkout-physical-observation-v1',
      context.bootId, context.filesystemType, String(rootStat.dev), String(rootStat.ino)])).digest('hex');
    const observation = Object.freeze({ schema: 1, physicalKey, authority: false, continuousStability: false,
      context, rootIdentity: root.identity, git: Object.freeze({ entryIdentity: proof.gitEntryIdentity,
        entrySha256: proof.gitEntrySha256, directoryIdentity: proof.gitDirectoryIdentity,
        commonDirectoryIdentity: proof.gitCommonIdentity, directoryMountId: gitMountId,
        commonDirectoryMountId: commonMountId, linkedWorktree: proof.linkedWorktree }) });

    const revalidate = async () => {
      if (closed) throw Error('CURRENT_CHECKOUT_OBSERVATION_CLOSED');
      try {
        if (await realpath(checkoutPath) !== canonical || identity(await root.handle.stat({ bigint: true })) !== root.identity ||
            identity(await gitDirectory.handle.stat({ bigint: true })) !== gitDirectory.identity ||
            identity(await commonDirectory.handle.stat({ bigint: true })) !== commonDirectory.identity ||
            JSON.stringify(await physicalView(root.handle)) !== JSON.stringify(context)) {
          throw Error('changed');
        }
        for (const [directory, expected, mountId] of [[canonical, root.identity, context.mountId],
          [proof.gitDirectory, gitDirectory.identity, gitMountId],
          [proof.gitCommonDirectory, commonDirectory.identity, commonMountId]]) {
          const current = await openVerifiedRoot(directory);
          try { if (current.identity !== expected || await descriptorMountId(current.handle) !== mountId) throw Error('changed'); }
          finally { await current.handle.close(); }
        }
        const currentGit = await lstat(gitPath, { bigint: true });
        if (identity(currentGit) !== proof.gitEntryIdentity || currentGit.isFile() !== gitEntry.isFile() ||
            (currentGit.isFile() && (currentGit.size !== gitEntry.size || currentGit.mtimeNs !== gitEntry.mtimeNs ||
              currentGit.ctimeNs !== gitEntry.ctimeNs || await gitFileDigest(gitPath, currentGit) !== proof.gitEntrySha256)) ||
            await realpath(checkoutPath) !== canonical) throw Error('changed');
        // Re-open the named root after inspecting anchored Git metadata. A path
        // replacement during that inspection must not be returned as current.
        const finalRoot = await openVerifiedRoot(canonical);
        try {
          if (finalRoot.identity !== root.identity ||
              JSON.stringify(await physicalView(finalRoot.handle)) !== JSON.stringify(context)) throw Error('changed');
        } finally { await finalRoot.handle.close(); }
        return observation;
      } catch { throw Error('CURRENT_CHECKOUT_PHYSICAL_VIEW_CHANGED'); }
    };
    await revalidate();
    return Object.freeze({ observation, revalidate, close });
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

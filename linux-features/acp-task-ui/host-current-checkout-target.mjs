// Current-checkout identity. This module never grants admission; the caller
// must already hold the host's exact live write lease.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { lstat, open, readdir, readFile, readlink, realpath, stat, statfs } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { GIT_CONFIG_STDIN_ARGS, isolatedGit, knownGitConfigVerdict, readLocalGitConfig,
  recordGitConfigVerdict } from './host-isolated-worktree.mjs';
import { openVerifiedRoot } from './host-input-staging.mjs';
import { classifyDirtyEntries } from './host-resource-custody.mjs';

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

// Keep the commit expression before --symbolic-full-name. The final -- forces
// both revisions to resolve even when the checkout contains a file named HEAD.
const CHECKOUT_REVISIONS = ['rev-parse', '--revs-only', '--path-format=absolute',
  '--git-dir', '--git-common-dir', 'HEAD^{commit}', '--symbolic-full-name', 'HEAD', '--'];

function parseCheckoutRevisions(stdout) {
  const fields = stdout.split('\n');
  const [gitDirectory, gitCommonDirectory, actualHead, symbolicHead] = fields;
  if (fields.length !== 5 || fields[4] !== '' || !safePath(gitDirectory) || !safePath(gitCommonDirectory) ||
      !HEAD.test(actualHead) || (symbolicHead !== 'HEAD' && !/^refs\/heads\/[^\x00-\x20\x7f]+$/.test(symbolicHead)))
    throw Error('CURRENT_CHECKOUT_PROOF_INVALID');
  return { gitDirectory, gitCommonDirectory, actualHead, branchRef: symbolicHead === 'HEAD' ? null : symbolicHead };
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
  const readCheckout = async () => parseCheckoutRevisions((await isolatedGit(checkoutPath, CHECKOUT_REVISIONS)).stdout);
  const { actualHead, branchRef, gitDirectory, gitCommonDirectory } = await readCheckout();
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
      gitEntrySha256 !== (gitEntry.isFile() ? await gitFileDigest(dotGit, gitEntry) : null))
    throw Error('CURRENT_CHECKOUT_IDENTITY_CHANGED');
  const after = await readCheckout();
  if (after.branchRef !== branchRef || after.actualHead !== headCommit ||
      after.gitDirectory !== gitDirectory || after.gitCommonDirectory !== gitCommonDirectory)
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

const MAX_CUSTODY_ENTRIES = 2048;
const MAX_DIRTY_DIGEST_BYTES = 8 * 1024 * 1024;
// One inspection reads at most this much across every dirty entry. A tree that needs more is
// not inspected completely, which holds the write instead of blocking the host.
const MAX_AGGREGATE_DIGEST_BYTES = 64 * 1024 * 1024;
const PROOF_KEYS_GIT = Object.freeze(['writerId', 'checkoutPath', 'headCommit', 'branchRef', 'checkoutIncarnation',
  'rootIdentity', 'gitEntryIdentity', 'gitEntrySha256', 'gitDirectory', 'gitDirectoryIdentity',
  'gitCommonDirectory', 'gitCommonIdentity', 'linkedWorktree']);
const PROOF_KEYS_PLAIN = Object.freeze(['writerId', 'checkoutPath', 'headCommit', 'rootIdentity', 'gitEntryIdentity', 'linkedWorktree']);
const STALE_CHANGE = /HEAD_CHANGED|IDENTITY_CHANGED|ROOT_CHANGED|GIT_ENTRY_CHANGED|GIT_ENTRY_INVALID|GIT_ALIAS_UNSAFE|WRITABLE_ALIAS_UNSAFE|ALIAS_SCAN_LIMIT|PROOF_INVALID|LAYOUT_UNSUPPORTED|GIT_PATH_INVALID|MISMATCH/u;
const UNSAFE_GIT_CONFIG_KEY = /^(?:include\.|includeif\.|filter\.|diff\..*\.(?:command|textconv)$|diff\.external$|core\.(?:sshcommand|gitproxy|worktree)$)/iu;
const SYNC_GIT_FLAGS = Object.freeze(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false', '-c', 'core.attributesFile=/dev/null',
  '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false', '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always']);
const SYNC_GIT_ENV = Object.freeze({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/nonexistent',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
const sha256Hex = value => createHash('sha256').update(value).digest('hex');
const custodyFailure = (reason, stale) => Object.freeze({ ok: false, stale, reason, dirty: null, recovery: null });

function normalizeRelPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return null;
  const cleaned = value.replace(/\\/gu, '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  if (!cleaned || cleaned.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return cleaned;
}

function normalizeScopePrefix(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096 || raw.includes('\\') || raw.includes('\0') ||
      raw.startsWith('/') || /[\r\n]/u.test(raw)) return null;
  if (raw === '.' || raw === './') return '.';
  const trimmed = raw.replace(/\/+$/u, '');
  if (!trimmed) return null;
  const parts = trimmed.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  return parts.join('/');
}

function pathOverlapsWriteScope(relPath, writeScope) {
  if (writeScope == null) return true;
  const prefixes = Array.isArray(writeScope?.prefixes) ? writeScope.prefixes : null;
  if (!prefixes || prefixes.length === 0) return true;
  const normalized = normalizeRelPath(relPath);
  if (!normalized) return true;
  for (const raw of prefixes) {
    if (raw === '.' || raw === './') return true;
    const prefix = normalizeScopePrefix(raw);
    // A malformed scope prefix cannot prove separation; treat the whole tree as overlapping.
    if (!prefix || prefix === '.') return true;
    if (normalized === prefix || normalized.startsWith(`${prefix}/`) || prefix.startsWith(`${normalized}/`)) return true;
  }
  return false;
}

function parsePorcelainZ(stdout) {
  const tokens = stdout.split('\0');
  const paths = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.length < 4) return { complete: false, entries: [] };
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    const norm = normalizeRelPath(filePath);
    if (!norm) return { complete: false, entries: [] };
    paths.push({ path: norm, status });
    // Renames/copies emit an extra NUL-terminated original path right after.
    if (status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') {
      const orig = tokens[i + 1];
      if (orig === undefined) return { complete: false, entries: [] };
      i += 1;
      const origNorm = normalizeRelPath(orig);
      if (!origNorm) return { complete: false, entries: [] };
      if (origNorm !== norm) paths.push({ path: origNorm, status });
    }
    if (paths.length > MAX_CUSTODY_ENTRIES) return { complete: false, entries: [] };
  }
  const unique = new Map();
  for (const item of paths) unique.set(item.path, item);
  return { complete: true, entries: [...unique.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

function spendDigestBudget(budget, size) {
  budget.used += Number(size);
  if (budget.used > budget.limit) { budget.exhausted = true; return false; }
  return true;
}

async function dirtyEntryDigest(checkoutPath, item, budget = null) {
  const rel = normalizeRelPath(item?.path);
  if (!rel) return null;
  try {
    const full = path.join(checkoutPath, ...rel.split('/'));
    let info;
    try { info = await lstat(full, { bigint: true }); }
    catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
      return sha256Hex(`unreadable:${error?.code ?? 'error'}`);
    }
    if (info.isSymbolicLink()) {
      let target = '';
      try { target = await readlink(full); } catch { target = ''; }
      return sha256Hex(`symlink:${target}`);
    }
    if (info.isDirectory()) {
      return sha256Hex(`dir:${info.dev}:${info.ino}:${info.mode}:${info.mtimeNs}:${info.ctimeNs}`);
    }
    if (!info.isFile() || info.size > BigInt(MAX_DIRTY_DIGEST_BYTES)) return null;
    if (budget && !spendDigestBudget(budget, info.size)) return null;
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || identity(before) !== identity(info) || before.size > BigInt(MAX_DIRTY_DIGEST_BYTES)) return null;
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        if (position > MAX_DIRTY_DIGEST_BYTES) return null;
        hash.update(buffer.subarray(0, bytesRead));
      }
      const after = await handle.stat({ bigint: true });
      if (BigInt(position) !== before.size || identity(after) !== identity(before) || after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return null;
      return hash.digest('hex');
    } finally { await handle.close(); }
  } catch { return null; }
}

function dirtyEntryDigestSync(checkoutPath, item, budget = null) {
  const rel = normalizeRelPath(item?.path);
  if (!rel) return null;
  try {
    const full = path.join(checkoutPath, ...rel.split('/'));
    let info;
    try { info = lstatSync(full, { bigint: true }); }
    catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
      return sha256Hex(`unreadable:${error?.code ?? 'error'}`);
    }
    if (info.isSymbolicLink()) {
      let target = '';
      try { target = readlinkSync(full); } catch { target = ''; }
      return sha256Hex(`symlink:${target}`);
    }
    if (info.isDirectory()) {
      return sha256Hex(`dir:${info.dev}:${info.ino}:${info.mode}:${info.mtimeNs}:${info.ctimeNs}`);
    }
    if (!info.isFile() || info.size > BigInt(MAX_DIRTY_DIGEST_BYTES)) return null;
    if (budget && !spendDigestBudget(budget, info.size)) return null;
    const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || identity(before) !== identity(info) || before.size > BigInt(MAX_DIRTY_DIGEST_BYTES)) return null;
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (true) {
        const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        if (position > MAX_DIRTY_DIGEST_BYTES) return null;
        hash.update(buffer.subarray(0, bytesRead));
      }
      const after = fstatSync(fd, { bigint: true });
      if (BigInt(position) !== before.size || identity(after) !== identity(before) || after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return null;
      return hash.digest('hex');
    } finally { closeSync(fd); }
  } catch { return null; }
}

async function listPlainFolderEntries(rootPath, limit = MAX_CUSTODY_ENTRIES) {
  const entries = [];
  let count = 0;
  const walk = async (dirPath, relPrefix) => {
    const dirents = await readdir(dirPath, { withFileTypes: true });
    let hasChildren = false;
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) throw Error('CURRENT_CHECKOUT_PLAIN_SYMLINK');
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const full = path.join(dirPath, dirent.name);
      if (dirent.isDirectory()) {
        hasChildren = true;
        if (!await walk(full, rel)) return false;
      } else {
        hasChildren = true;
        entries.push({ path: rel, status: '??' });
        if (++count > limit) return false;
      }
    }
    // An empty directory is unbacked work too, not an empty baseline.
    if (!hasChildren && relPrefix) {
      entries.push({ path: relPrefix, status: '??' });
      if (++count > limit) return false;
    }
    return true;
  };
  const complete = await walk(rootPath, '');
  return { complete, entries: entries.sort((a, b) => a.path.localeCompare(b.path)) };
}

function listPlainFolderEntriesSync(rootPath, limit = MAX_CUSTODY_ENTRIES) {
  const entries = [];
  let count = 0;
  const walk = (dirPath, relPrefix) => {
    const dirents = readdirSync(dirPath, { withFileTypes: true });
    let hasChildren = false;
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) throw Error('CURRENT_CHECKOUT_PLAIN_SYMLINK');
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const full = path.join(dirPath, dirent.name);
      if (dirent.isDirectory()) {
        hasChildren = true;
        if (!walk(full, rel)) return false;
      } else {
        hasChildren = true;
        entries.push({ path: rel, status: '??' });
        if (++count > limit) return false;
      }
    }
    if (!hasChildren && relPrefix) {
      entries.push({ path: relPrefix, status: '??' });
      if (++count > limit) return false;
    }
    return true;
  };
  const complete = walk(rootPath, '');
  return { complete, entries: entries.sort((a, b) => a.path.localeCompare(b.path)) };
}

// Ignored files are not in the Git baseline, so HEAD cannot restore them. A scope that lets the
// write touch ignored paths (ignoredPrefixes) must account for the ignored entries it covers,
// and a scope that cannot be read cannot be accounted for.
function ignoredCoverage(writeScope) {
  const raw = writeScope?.ignoredPrefixes;
  if (raw === undefined || raw === null) return { ok: true, covers: false, specs: [] };
  if (!Array.isArray(raw) || raw.length > 64) return { ok: false, covers: false, specs: [] };
  if (raw.length === 0) return { ok: true, covers: false, specs: [] };
  const specs = [];
  for (const item of raw) {
    const prefix = normalizeScopePrefix(item);
    if (!prefix) return { ok: false, covers: false, specs: [] };
    if (prefix === '.') return { ok: true, covers: true, specs: [] };
    specs.push(`:(literal)${prefix}`);
  }
  return { ok: true, covers: true, specs };
}

const ignoredStatusArgs = specs => ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching',
  ...(specs.length > 0 ? ['--', ...specs] : [])];

// Adds the ignored entries to the dirty listing. More entries than the inventory bound is an
// incomplete inventory.
function withIgnoredEntries(listed, ignored) {
  if (!ignored.complete) return { complete: false, entries: [] };
  const merged = new Map(listed.entries.map(item => [item.path, item]));
  for (const item of ignored.entries) if (item.status === '!!' && !merged.has(item.path)) merged.set(item.path, item);
  if (merged.size > MAX_CUSTODY_ENTRIES) return { complete: false, entries: [] };
  return { complete: true, entries: [...merged.values()].sort((a, b) => a.path.localeCompare(b.path)) };
}

function buildCustodyResult({ isGit, proof, listed, digests, baselineEntries, recordedAuthors, assignmentId, writeScope }) {
  let dirty;
  if (Array.isArray(baselineEntries)) {
    const currentEntries = listed.entries.map((item, index) => ({ path: item.path, digest: digests[index] ?? null }));
    const classified = classifyDirtyEntries({
      baselineEntries,
      currentEntries,
      recordedAuthors,
      assignmentId,
      inventoryComplete: true,
    });
    dirty = classified.entries.map(entry => Object.freeze({
      path: entry.path,
      attribution: entry.attribution,
      separated: entry.attribution !== 'assignment' && !pathOverlapsWriteScope(entry.path, writeScope),
    }));
  } else {
    dirty = listed.entries.map(item => Object.freeze({
      path: item.path,
      attribution: 'owner_baseline',
      separated: !pathOverlapsWriteScope(item.path, writeScope),
    }));
  }
  const clean = dirty.length === 0;
  const scopeIsolated = dirty.every(item => item.attribution === 'assignment' || item.separated === true);
  const recovery = isGit
    ? Object.freeze({
      kind: 'git_commit_baseline',
      reversible: scopeIsolated,
      headCommit: proof.headCommit,
      branchRef: proof.branchRef ?? null,
      clean,
      scopeIsolated,
    })
    : Object.freeze({
      kind: clean ? 'empty_folder_baseline' : 'plain_folder_unbacked',
      reversible: clean,
      headCommit: null,
      branchRef: null,
      clean,
      scopeIsolated,
    });
  return Object.freeze({
    ok: true,
    stale: false,
    reason: null,
    isGit,
    proof,
    dirty: Object.freeze(dirty),
    recovery,
  });
}

let syncTrustedGit = null;
function trustedGitSync() {
  if (syncTrustedGit !== null) return syncTrustedGit;
  for (const candidate of ['/usr/bin/git', '/run/current-system/sw/bin/git', '/nix/var/nix/profiles/default/bin/git']) {
    try {
      const resolved = realpathSync(candidate);
      const info = lstatSync(resolved);
      if ((resolved === '/usr/bin/git' || resolved.startsWith('/nix/store/')) && info.isFile() &&
          info.uid === 0 && !(info.mode & 0o022) && (info.mode & 0o111)) {
        syncTrustedGit = resolved;
        return resolved;
      }
    } catch { /* try the next trusted executable */ }
  }
  throw Error('GIT_UNAVAILABLE');
}

function hostGitSync(cwd, args, { maxBuffer = 4 * 1024 * 1024, input } = {}) {
  const output = execFileSync(trustedGitSync(), ['-C', cwd, ...SYNC_GIT_FLAGS, ...args],
    { encoding: 'utf8', maxBuffer, timeout: 30_000, env: SYNC_GIT_ENV, ...(input === undefined ? {} : { input }) });
  return typeof output === 'string' ? output : String(output);
}

function assertSafeGitConfigSync(cwd) {
  // The bytes are reread on every check; only Git's parse of them is reused.
  const local = readLocalGitConfig(cwd);
  if (local) {
    const verdict = knownGitConfigVerdict(local.bytes) ??
      recordGitConfigVerdict(local.bytes, hostGitSync(cwd, GIT_CONFIG_STDIN_ARGS, { input: local.bytes }));
    if (verdict.unsafe) throw Error('UNSAFE_GIT_CONFIG');
    return;
  }
  const names = hostGitSync(cwd, ['-c', 'extensions.worktreeConfig=false', 'config', '--local',
    '--no-includes', '--name-only', '--null', '--list']);
  if (names.split('\0').some(key => key && UNSAFE_GIT_CONFIG_KEY.test(key))) throw Error('UNSAFE_GIT_CONFIG');
}

function canonicalDirectorySync(value) {
  if (!safePath(value)) throw Error('CURRENT_CHECKOUT_GIT_PATH_INVALID');
  const info = lstatSync(value, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(value) !== value)
    throw Error('CURRENT_CHECKOUT_GIT_PATH_INVALID');
  return identity(info);
}

function gitFileDigestSync(file, expected) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_GIT_ENTRY_BYTES) || identity(before) !== identity(expected))
      throw Error('CURRENT_CHECKOUT_GIT_ENTRY_CHANGED');
    const buffer = Buffer.alloc(MAX_GIT_ENTRY_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = fstatSync(fd, { bigint: true });
    if (offset > MAX_GIT_ENTRY_BYTES || BigInt(offset) !== before.size ||
        identity(after) !== identity(before) || after.size !== before.size || after.nlink !== before.nlink ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)
      throw Error('CURRENT_CHECKOUT_GIT_ENTRY_CHANGED');
    return createHash('sha256').update(buffer.subarray(0, offset)).digest('hex');
  } finally { closeSync(fd); }
}

function assertMetadataSymlinksSync(gitCommonDirectory) {
  let entries = 0;
  const seen = new Set();
  const walk = directory => {
    const info = lstatSync(directory, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error('CURRENT_CHECKOUT_GIT_ALIAS_UNSAFE');
    const key = identity(info);
    if (seen.has(key)) return;
    seen.add(key);
    for (const name of readdirSync(directory)) {
      if (++entries > 250000) throw Error('CURRENT_CHECKOUT_ALIAS_SCAN_LIMIT');
      const member = path.join(directory, name);
      const child = lstatSync(member, { bigint: true });
      if (child.isSymbolicLink()) throw Error('CURRENT_CHECKOUT_GIT_ALIAS_UNSAFE');
      if (child.isDirectory()) walk(member);
    }
  };
  walk(gitCommonDirectory);
}

/**
 * Synchronous freshness proof for a previously issued host proof. The async
 * inspection owns the full alias scan; this closes the last window before
 * contact by rechecking root, Git entry, metadata identity, HEAD and local
 * configuration without awaiting.
 */
function verifyProofSync({ checkoutPath, proof, isGit, trustedFullHost = false }) {
  if (!safePath(checkoutPath) || proof.checkoutPath !== checkoutPath ||
      typeof proof.writerId !== 'string' || !proof.writerId) throw Error('CURRENT_CHECKOUT_PROOF_INVALID');
  const rootInfo = lstatSync(checkoutPath, { bigint: true });
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || realpathSync(checkoutPath) !== checkoutPath)
    throw Error('CURRENT_CHECKOUT_ROOT_CHANGED');
  if (identity(rootInfo) !== proof.rootIdentity) throw Error('CURRENT_CHECKOUT_IDENTITY_CHANGED');
  const dotGit = path.join(checkoutPath, '.git');
  let gitEntry = null;
  try { gitEntry = lstatSync(dotGit, { bigint: true }); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (!isGit) {
    if (proof.headCommit !== null || proof.linkedWorktree !== false || proof.gitEntryIdentity != null ||
        proof.gitEntrySha256 != null || proof.gitDirectory != null || proof.gitCommonDirectory != null)
      throw Error('CURRENT_CHECKOUT_PROOF_INVALID');
    if (gitEntry !== null) throw Error('CURRENT_CHECKOUT_GIT_LAYOUT_UNSUPPORTED');
    return;
  }
  if (gitEntry === null || gitEntry.isSymbolicLink() || !(gitEntry.isDirectory() || gitEntry.isFile()) ||
      gitEntry.isFile() && (gitEntry.nlink !== 1n || gitEntry.size > 16384n))
    throw Error('CURRENT_CHECKOUT_GIT_ENTRY_CHANGED');
  if (gitEntry.isDirectory() === (proof.linkedWorktree === true)) throw Error('CURRENT_CHECKOUT_GIT_ENTRY_CHANGED');
  if (identity(gitEntry) !== proof.gitEntryIdentity) throw Error('CURRENT_CHECKOUT_IDENTITY_CHANGED');
  if (typeof proof.checkoutIncarnation === 'string') {
    const [rootBirthText, gitBirthText] = proof.checkoutIncarnation.split(':');
    if (!/^\d+$/u.test(rootBirthText ?? '') || rootInfo.birthtimeNs !== BigInt(rootBirthText) ||
        !/^\d+$/u.test(gitBirthText ?? '') || gitEntry.birthtimeNs !== BigInt(gitBirthText))
      throw Error('CURRENT_CHECKOUT_IDENTITY_CHANGED');
  }
  const entryDigest = gitEntry.isFile() ? gitFileDigestSync(dotGit, gitEntry) : null;
  if (entryDigest !== (proof.gitEntrySha256 ?? null) || gitEntry.isFile() !== (proof.gitEntrySha256 != null))
    throw Error('CURRENT_CHECKOUT_GIT_ENTRY_CHANGED');
  if (!safePath(proof.gitDirectory) || !safePath(proof.gitCommonDirectory))
    throw Error('CURRENT_CHECKOUT_PROOF_INVALID');
  if (trustedFullHost !== true) assertMetadataSymlinksSync(proof.gitCommonDirectory);
  assertSafeGitConfigSync(checkoutPath);
  const { actualHead, branchRef, gitDirectory, gitCommonDirectory } =
    parseCheckoutRevisions(hostGitSync(checkoutPath, CHECKOUT_REVISIONS));
  if (actualHead !== proof.headCommit || (proof.branchRef ?? null) !== branchRef)
    throw Error('CURRENT_CHECKOUT_HEAD_CHANGED');
  if (gitDirectory !== proof.gitDirectory || gitCommonDirectory !== proof.gitCommonDirectory)
    throw Error('CURRENT_CHECKOUT_IDENTITY_CHANGED');
  if (gitEntry.isDirectory()) {
    if (gitDirectory !== dotGit || gitCommonDirectory !== dotGit) throw Error('CURRENT_CHECKOUT_GIT_LAYOUT_UNSUPPORTED');
  } else if (!contained(path.join(gitCommonDirectory, 'worktrees'), gitDirectory) ||
      contained(checkoutPath, gitCommonDirectory) || contained(gitCommonDirectory, checkoutPath) ||
      RESERVED.some(reserved => contained(reserved, gitCommonDirectory) || contained(gitCommonDirectory, reserved))) {
    throw Error('CURRENT_CHECKOUT_GIT_LAYOUT_UNSUPPORTED');
  }
  if (canonicalDirectorySync(gitDirectory) !== proof.gitDirectoryIdentity ||
      canonicalDirectorySync(gitCommonDirectory) !== proof.gitCommonIdentity)
    throw Error('CURRENT_CHECKOUT_IDENTITY_CHANGED');
}

/**
 * Verifies checkout identity against a host-issued proof, inspects real Git or plain-folder
 * dirty state (never assuming clean), classifies dirty attribution/scope separation, and
 * derives real recovery/reversibility evidence.
 */
export async function inspectCheckoutCustody({
  checkoutPath,
  proof,
  writeScope = null,
  baselineEntries = null,
  recordedAuthors = {},
  assignmentId = null,
  trustedFullHost = false,
  maxDigestBytes = MAX_AGGREGATE_DIGEST_BYTES,
} = {}) {
  if (!proof || typeof proof !== 'object' || !safePath(checkoutPath) || proof.checkoutPath !== checkoutPath) {
    return custodyFailure('checkout_proof_missing_or_mismatched', true);
  }
  const isGit = typeof proof.headCommit === 'string' && HEAD.test(proof.headCommit);
  let currentProof;
  try {
    currentProof = isGit
      ? await inspectCurrentCheckout({ checkoutPath, headCommit: proof.headCommit, writerId: proof.writerId }, { trustedFullHost })
      : await inspectPlainCheckout({ checkoutPath, writerId: proof.writerId });
  } catch (error) {
    const code = typeof error?.message === 'string' ? error.message : 'checkout_recheck_failed';
    const stale = STALE_CHANGE.test(code) || error?.code === 'ENOENT';
    return custodyFailure(code, stale);
  }
  const proofKeys = isGit ? PROOF_KEYS_GIT : PROOF_KEYS_PLAIN;
  if (proofKeys.some(key => (currentProof[key] ?? null) !== (proof[key] ?? null))) {
    return custodyFailure('checkout_identity_changed', true);
  }

  let listed;
  try {
    if (isGit) {
      const { stdout } = await isolatedGit(checkoutPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
      listed = parsePorcelainZ(stdout);
    } else {
      listed = await listPlainFolderEntries(checkoutPath);
    }
  } catch {
    return custodyFailure(isGit ? 'git_status_failed' : 'folder_inventory_failed', false);
  }
  if (!listed.complete) return custodyFailure('dirty_inventory_incomplete', false);
  if (isGit) {
    const covered = ignoredCoverage(writeScope);
    if (!covered.ok) return custodyFailure('ignored_scope_invalid', false);
    if (covered.covers) {
      let ignored;
      try {
        const { stdout } = await isolatedGit(checkoutPath, ignoredStatusArgs(covered.specs));
        ignored = parsePorcelainZ(stdout);
      } catch {
        return custodyFailure('git_ignored_status_failed', false);
      }
      listed = withIgnoredEntries(listed, ignored);
      if (!listed.complete) return custodyFailure('dirty_inventory_incomplete', false);
    }
  }

  // Digests are read only where a baseline will compare them, and only within one budget.
  const budget = { used: 0, limit: maxDigestBytes, exhausted: false };
  const digests = Array.isArray(baselineEntries)
    ? await Promise.all(listed.entries.map(item => dirtyEntryDigest(checkoutPath, item, budget))) : [];
  if (budget.exhausted) return custodyFailure('dirty_inventory_work_exceeded', false);
  try {
    verifyProofSync({ checkoutPath, proof: currentProof, isGit, trustedFullHost });
  } catch (error) {
    const code = typeof error?.message === 'string' ? error.message : 'checkout_changed_during_inspection';
    return custodyFailure(STALE_CHANGE.test(code) ? code : 'checkout_changed_during_inspection', true);
  }
  return buildCustodyResult({ isGit, proof: currentProof, listed, digests, baselineEntries, recordedAuthors,
    assignmentId, writeScope });
}

/**
 * Synchronous custody recheck for the last gate before contact. It verifies the
 * same proof identity fields and dirty inventory as inspectCheckoutCustody; a
 * mismatch, changed HEAD, changed content digest, or inventory failure holds.
 */
export function inspectCheckoutCustodySync({
  checkoutPath,
  proof,
  writeScope = null,
  baselineEntries = null,
  recordedAuthors = {},
  assignmentId = null,
  trustedFullHost = false,
  maxDigestBytes = MAX_AGGREGATE_DIGEST_BYTES,
} = {}) {
  if (!proof || typeof proof !== 'object' || !safePath(checkoutPath) || proof.checkoutPath !== checkoutPath) {
    return custodyFailure('checkout_proof_missing_or_mismatched', true);
  }
  const isGit = typeof proof.headCommit === 'string' && HEAD.test(proof.headCommit);
  try {
    verifyProofSync({ checkoutPath, proof, isGit, trustedFullHost });
  } catch (error) {
    const code = typeof error?.message === 'string' ? error.message : 'checkout_recheck_failed';
    return custodyFailure(code, STALE_CHANGE.test(code) || error?.code === 'ENOENT');
  }
  let listed;
  try {
    if (isGit) {
      const stdout = hostGitSync(checkoutPath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
      listed = parsePorcelainZ(stdout);
    } else {
      listed = listPlainFolderEntriesSync(checkoutPath);
    }
  } catch (error) {
    const code = typeof error?.message === 'string' ? error.message : null;
    if (code === 'CURRENT_CHECKOUT_PLAIN_SYMLINK') return custodyFailure(code, true);
    return custodyFailure(isGit ? 'git_status_failed' : 'folder_inventory_failed', false);
  }
  if (!listed.complete) return custodyFailure('dirty_inventory_incomplete', false);
  if (isGit) {
    const covered = ignoredCoverage(writeScope);
    if (!covered.ok) return custodyFailure('ignored_scope_invalid', false);
    if (covered.covers) {
      let ignored;
      try {
        ignored = parsePorcelainZ(hostGitSync(checkoutPath, ignoredStatusArgs(covered.specs)));
      } catch {
        return custodyFailure('git_ignored_status_failed', false);
      }
      listed = withIgnoredEntries(listed, ignored);
      if (!listed.complete) return custodyFailure('dirty_inventory_incomplete', false);
    }
  }
  const budget = { used: 0, limit: maxDigestBytes, exhausted: false };
  const digests = Array.isArray(baselineEntries)
    ? listed.entries.map(item => dirtyEntryDigestSync(checkoutPath, item, budget)) : [];
  if (budget.exhausted) return custodyFailure('dirty_inventory_work_exceeded', false);
  try {
    verifyProofSync({ checkoutPath, proof, isGit, trustedFullHost });
  } catch {
    return custodyFailure('checkout_changed_during_inspection', true);
  }
  return buildCustodyResult({ isGit, proof, listed, digests, baselineEntries, recordedAuthors,
    assignmentId, writeScope });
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

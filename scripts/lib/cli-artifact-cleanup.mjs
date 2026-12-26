import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { checkProcessUse, mountPoints } from './build-cleanup.mjs';
import { fileHash, readJson, sha256, writeNew } from './build-workflow.mjs';

const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
const expectedTargets = [
  'codex_core', 'codex_core', 'codex_core', 'codex_core', 'codex_core',
  'codex_skills_extension', 'codex_skills_extension', 'codex',
];
const digestPattern = /^[a-f0-9]{64}$/;
const familyPattern = /^(?:(libcodex(?:_[a-z0-9_]+)?)-[a-f0-9]{16}(\.(?:rlib|rmeta|so))|(codex(?:[-_][a-z0-9]+)*)-[a-f0-9]{16})$/;
function family(name) {
  const match = familyPattern.exec(name);
  return match && (match[3] ?? match[1] + match[2]);
}

function locations(repo) {
  const target = path.join(repo, 'target/structured-user-decisions-cli');
  const release = path.join(target, 'release');
  return { target, release, deps: path.join(release, 'deps'), binary: path.join(release, 'codex'),
    lock: path.join(release, '.cargo-lock'), evidence: path.join(target, '.maintainer-artifacts.json') };
}

const stat = file => fs.lstatSync(file, { bigint: true });
const inode = st => `${st.dev}:${st.ino}`;
// Modification metadata rejects drift. Eligibility comes from Cargo's keep
// set and a positively identified replacement in the same artifact family.
const stamp = st => `${inode(st)}:${st.mode}:${st.uid}:${st.nlink}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
const owned = st => st.uid === BigInt(process.getuid()) && (st.mode & 0o7022n) === 0n;
const skip = reason => Object.assign(Error(reason), { skipReason: reason });

function safeDirectories(repo, end) {
  if (path.resolve(repo) !== repo || fs.realpathSync(end) !== end) throw skip('unsafe-path');
  const device = stat(repo).dev;
  for (let file = end; ; file = path.dirname(file)) {
    const st = stat(file);
    if (!st.isDirectory() || !owned(st) || st.dev !== device) throw skip('unsafe-path');
    if (file === repo) break;
  }
}

function withLock(file, directory, action) {
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!owned(st) || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1n))
      throw skip('unsafe-lock');
    // flock locks the open file description, which stays open here after the
    // child exits. Never create or replace Cargo's own lock file.
    const lock = spawnSync('/usr/bin/flock', ['-nx', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (lock.status !== 0) throw skip('lock-unavailable');
    const assertLockedPath = () => {
      if (fs.realpathSync(file) !== file || inode(stat(file)) !== inode(st)) throw skip('lock-replaced');
    };
    assertLockedPath();
    return action(assertLockedPath);
  } finally {
    fs.closeSync(fd);
  }
}

function depsEntries(deps) {
  return new Map(fs.readdirSync(deps).sort().map(name => [name, stat(path.join(deps, name))]));
}

function snapshot({ deps, binary }) {
  const entries = depsEntries(deps);
  const binaryStat = stat(binary);
  if (!binaryStat.isFile() || !owned(binaryStat)) throw skip('unsafe-path');
  const digest = sha256(JSON.stringify([inode(stat(deps)), stamp(binaryStat),
    [...entries].map(([name, st]) => [name, stamp(st)])]));
  return { entries, binaryStat, digest };
}

function cargoKeepSet(logs, { release, deps, binary }) {
  if (logs.length !== expectedTargets.length) throw skip('cargo-evidence-incomplete');
  const current = new Set();
  for (const [index, log] of logs.entries()) {
    const st = stat(log);
    if (!st.isFile() || st.size > 64n * 1024n * 1024n) throw skip('cargo-evidence-incomplete');
    let finished = false, expected = false;
    for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
      const message = JSON.parse(line);
      if (message.reason === 'build-finished') {
        finished = message.success === true;
        break;
      }
      if (message.reason !== 'compiler-artifact') continue;
      const { target, profile, executable, filenames, fresh } = message;
      if (!Array.isArray(filenames) || !filenames.length || typeof fresh !== 'boolean' ||
          executable !== null && typeof executable !== 'string') throw skip('cargo-evidence-incomplete');
      for (const file of [...filenames, ...(executable ? [executable] : [])]) {
        if (typeof file !== 'string' || !file.startsWith(release + path.sep) || path.normalize(file) !== file)
          throw skip('cargo-layout-unsupported');
        if (path.dirname(file) === deps && family(path.basename(file))) current.add(path.basename(file));
      }
      const name = expectedTargets[index];
      if (target?.name?.replaceAll('-', '_') === name && (name === 'codex'
        ? profile?.test === false && executable === binary
        : profile?.test === true && executable && path.dirname(executable) === deps && family(path.basename(executable))))
        expected = true;
    }
    if (!finished || !expected) throw skip('cargo-evidence-incomplete');
  }
  return current;
}

export function beginCliArtifacts(repo, before) {
  const files = locations(repo);
  safeDirectories(repo, files.target);
  try {
    const st = stat(files.evidence);
    if (!st.isFile() || !owned(st) || st.nlink !== 1n) return;
    fs.unlinkSync(files.evidence);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try {
    safeDirectories(repo, files.deps);
    withLock(files.lock, false, () => {
      // A bare Cargo invocation can use the cache between producer commands.
      // Exclude anything new or rewritten during that interval.
      const candidates = [...depsEntries(files.deps)].filter(([name]) => family(name));
      writeNew(before, candidates.map(([name, st]) => [name, stamp(st)]));
    });
  } catch { /* Without the private baseline, recording skips this build. */ }
}

export function recordCliArtifacts(repo, before, cliSha256, logs) {
  const files = locations(repo);
  safeDirectories(repo, files.deps);
  const keep = cargoKeepSet(logs, files);
  const prior = new Map(readJson(before));
  return withLock(files.lock, false, () => {
    if (fileHash(files.binary) !== cliSha256) throw skip('cli-changed');
    const inventory = snapshot(files);
    // Cargo may report the exported CLI path instead of its hashed hardlink.
    for (const [name, st] of inventory.entries) {
      if (family(name) && st.isFile() && inode(st) === inode(inventory.binaryStat)) keep.add(name);
    }
    if ([...keep].some(name => !inventory.entries.get(name)?.isFile())) throw skip('cargo-evidence-stale');
    const currentFamilies = new Set([...keep].map(family));
    const superseded = [...inventory.entries].filter(([name, st]) =>
      !keep.has(name) && currentFamilies.has(family(name)) && prior.get(name) === stamp(st)).map(([name]) => name);
    writeNew(files.evidence, { schemaVersion: 1, cliSha256, inventory: inventory.digest, keep: [...keep].sort(), superseded });
  });
}

function loadEvidence(file, cli) {
  const st = stat(file);
  if (!st.isFile() || !owned(st) || st.nlink !== 1n) throw skip('unsafe-evidence');
  const digest = fileHash(file);
  const data = readJson(file);
  if (stamp(stat(file)) !== stamp(st) || data.schemaVersion !== 1 || data.cliSha256 !== cli.sha256 ||
      !digestPattern.test(data.inventory) || !Array.isArray(data.keep) || !data.keep.length ||
      !Array.isArray(data.superseded) || [...data.keep, ...data.superseded].some(name =>
        typeof name !== 'string' || !family(name))) throw skip('invalid-evidence');
  return { digest, data };
}

export function captureCliArtifactEvidence(repo, cli) {
  if (!cli) return null;
  const files = locations(repo);
  try {
    safeDirectories(repo, files.deps);
    return loadEvidence(files.evidence, cli).digest;
  } catch { return null; }
}

export function reclaimCliArtifacts(repo, cli, digest, procRoot = '/proc') {
  const files = locations(repo);
  let removed = 0;
  if (!cli || !digest) return { outcome: 'skipped', reason: cli ? 'missing-evidence' : 'cli-not-selected', removed };
  try {
    safeDirectories(repo, files.deps);
    // Cargo may skip advisory locking on a network filesystem. This supports
    // the local Linux filesystems on which this lock protocol is known to work.
    if (![0xef53, 0x58465342, 0x9123683e, 0x794c7630].includes(fs.statfsSync(files.target).type))
      throw skip('unsupported-filesystem');
    return withLock(files.target, true, checkProducerLock => withLock(files.lock, false, checkCargoLock => {
      const { data, digest: currentDigest } = loadEvidence(files.evidence, cli);
      const { entries, digest: inventoryDigest } = snapshot(files);
      if (digest !== currentDigest || data.inventory !== inventoryDigest) throw skip('stale-evidence');
      const keep = new Set(data.keep);
      const currentFamilies = new Set(data.keep.map(family));
      const candidates = [...new Set(data.superseded)].map(name => {
        if (keep.has(name) || !currentFamilies.has(family(name)) || !entries.has(name)) throw skip('invalid-evidence');
        return [name, entries.get(name)];
      });
      if (!candidates.length) return { outcome: 'nothing-to-remove', removed };
      const mounts = mountPoints(procRoot);
      if (mounts.some(mount => mount === files.deps || mount.startsWith(files.deps + path.sep) ||
          mount === files.release || mount === files.target || mount === path.dirname(files.target)))
        throw skip('mounted-path');
      const dirStat = stat(files.deps);
      for (const [name, st] of candidates) {
        if (!st.isFile() || !owned(st) || st.dev !== dirStat.dev || st.nlink !== 1n ||
            stamp(stat(path.join(files.deps, name))) !== stamp(st)) throw skip('unsafe-artifact');
      }
      // The auditor counts our own open descriptors, so open the unlink
      // anchor only after the audit. Recheck its identity before using it.
      const usage = checkProcessUse(files.deps, procRoot);
      if (usage !== 'clear') throw skip(usage);
      const dir = fs.openSync(files.deps, O_RDONLY | O_NOFOLLOW | fs.constants.O_DIRECTORY);
      try {
        if (inode(fs.fstatSync(dir, { bigint: true })) !== inode(dirStat)) throw skip('artifact-replaced');
        const anchored = name => path.join('/proc/self/fd', String(dir), name);
        for (const [name, st] of candidates) {
          checkProducerLock();
          checkCargoLock();
          if (inode(stat(files.deps)) !== inode(dirStat) || stamp(stat(anchored(name))) !== stamp(st))
            throw skip('artifact-replaced');
          fs.unlinkSync(anchored(name));
          removed++;
        }
        return { outcome: 'removed', removed };
      } finally { fs.closeSync(dir); }
    }));
  } catch (error) {
    return { outcome: removed ? 'partial' : 'skipped', reason: error.skipReason ?? 'safety-check-failed',
      removed, ...(error.auditIssue ? { auditIssue: error.auditIssue } : {}) };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , operation, repo, before, cliSha256, ...logs] = process.argv;
  try {
    if (operation === 'begin') {
      beginCliArtifacts(repo, before);
    } else if (operation === 'record') {
      recordCliArtifacts(repo, before, cliSha256, logs);
    } else {
      throw skip('unsupported-operation');
    }
  } catch (error) {
    console.error(error.skipReason ?? 'CLI artifact evidence unavailable');
    process.exitCode = 1;
  }
}

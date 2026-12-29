import { createHash } from 'node:crypto';
import { closeSync, constants, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { lstat, open, readFile, readdir, readlink, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// The maintainer build, council inventory and launch adapters share these
// tested versions. A runtime may report drift without blocking admission.
export const TESTED_ACP_VERSIONS = Object.freeze({
  agy: Object.freeze({ cli: '1.6.5', server: '1.5.2' }),
  'claude-code': Object.freeze({ adapter: '0.120.1', cli: '2.1.358' }),
  'codex-acp': Object.freeze({ adapter: '2.18.0', cli: '0.180.0' }),
  muse: Object.freeze({ adapter: '1.5.5', cli: '1.5.5' }),
  opencode: Object.freeze({ cli: '2.6.7' }),
  mcode: Object.freeze({ cli: '0.9.3' }),
  deepseek: Object.freeze({ cli: '0.4.0-rc.1' }),
});

const digests = new Map();
const digestFlights = new Map();
const digestBuffers = [];
const DIGEST_BUFFER_BYTES = 256 * 1024;
const digestCacheKey = (file, info) => [file, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join('\0');

// This is only a cache lookup, not a file verification. Callers must compare a
// fresh stat of the named file with snapshot before accepting the result.
export function peekSystemFileDigest(file, snapshot) {
  if (!snapshot?.isFile()) return null;
  const key = digestCacheKey(file, snapshot), value = digests.get(key);
  if (value === undefined) return null;
  digests.delete(key); digests.set(key, value);
  return value;
}

// Version information is advisory. Inspect package metadata rather than
// executing an installed CLI with the owner's authority during inventory.
export async function observedSystemPackageVersion(file, packageName) {
  for (let dir = path.dirname(file), depth = 0; depth < 10; depth++, dir = path.dirname(dir)) {
    try {
      const manifest = path.join(dir, 'package.json');
      if ((await stat(manifest)).size > 1024 * 1024) continue;
      const data = JSON.parse(await readFile(manifest, 'utf8'));
      if (data.name === packageName && typeof data.version === 'string' &&
          /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/u.test(data.version)) return data.version;
    } catch { /* Not an installation manifest. */ }
    if (dir === path.dirname(dir)) break;
  }
  return null;
}

// A dependency root is mounted inside confined sessions. It must never
// contain the owner's home, even when HOME is itself a symlink.
export async function assertSandboxRootExcludesHome(root, home, label) {
  const [canonicalRoot, canonicalHome] = await Promise.all([realpath(root), realpath(home)]);
  if (canonicalRoot === '/' || canonicalRoot === canonicalHome ||
      canonicalHome.startsWith(canonicalRoot + path.sep))
    throw Error(`${label} system dependency root contains the home directory; use a dedicated installation directory`);
}

// Unlike an agent CLI, the program providing the sandbox is itself a trust
// boundary. A user-writable PATH entry must not be able to impersonate it.
// Accept any version installed in root-owned, non-writable system paths.
export async function isTrustedSystemExecutable(file, { allowScript = false, fs = { realpath, stat, open } } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  try {
    if (await fs.realpath(file) !== file) return false;
    let current = file;
    while (true) {
      const info = await fs.stat(current);
      if (info.uid !== 0 || (info.mode & 0o022) !== 0 ||
          (current === file ? !info.isFile() || !(info.mode & 0o111) : !info.isDirectory())) return false;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const handle = await fs.open(file, 'r');
    let head;
    try {
      const bytes = Buffer.alloc(256), result = await handle.read(bytes, 0, bytes.length, 0);
      head = bytes.subarray(0, result.bytesRead);
    } finally { await handle.close(); }
    if (head.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return true;
    if (!allowScript) return false;
    // A script is only as trusted as its interpreter: a fixed system path to a
    // root-owned binary. `env` would pick one from the user's PATH.
    const interpreter = /^#![ \t]*(\/(?:usr\/)?bin\/[^/ \t\r\n]+)(?:[ \t][^\n]*)?\n/.exec(head.toString('latin1'))?.[1];
    if (!interpreter) return false;
    const resolved = await fs.realpath(interpreter);
    return path.basename(resolved) !== 'env' && await isTrustedSystemExecutable(resolved, { fs });
  } catch { return false; }
}

// What each supported emulator takes before a command given as an argument list.
const TERMINAL_COMMAND_ARGS = new Map([
  ...['gnome-terminal', 'gnome-terminal.real', 'ptyxis', 'kgx'].map(name => [name, ['--']]),
  ...['konsole', 'alacritty', 'kitty', 'xterm', 'uxterm', 'lxterm', 'koi8rxterm'].map(name => [name, ['-e']]),
  ...['xfce4-terminal', 'mate-terminal', 'terminator', 'sakura'].map(name => [name, ['-x']]),
  ['wezterm', ['start', '--']],
]);
const SYSTEM_TERMINALS = Object.freeze(['x-terminal-emulator', 'ptyxis', 'gnome-terminal', 'kgx',
  'konsole', 'xfce4-terminal', 'mate-terminal', 'terminator', 'xterm']);

// The one launcher allowed to be a script. It comes from /usr/bin, never PATH:
// the system's terminal alternative first, then an installed emulator.
export async function resolveSystemTerminal({ fs = { realpath, stat, open } } = {}) {
  for (const name of SYSTEM_TERMINALS) {
    try {
      let file = await fs.realpath(`/usr/bin/${name}`);
      // Compatibility wrappers translate arguments and may look the emulator up
      // on PATH, so launch the emulator behind them.
      const wrapped = file.endsWith('.wrapper') ? path.basename(file, '.wrapper') :
        path.basename(file) === 'open-wezterm-here' ? 'wezterm' : null;
      if (wrapped) file = await fs.realpath(`/usr/bin/${wrapped}`);
      const commandArgs = TERMINAL_COMMAND_ARGS.get(path.basename(file));
      if (commandArgs && await isTrustedSystemExecutable(file, { allowScript: true, fs }))
        return { file, commandArgs };
    } catch { /* Try the next installed terminal. */ }
  }
  throw Error('SYSTEM_TERMINAL_UNSUPPORTED');
}

export async function isTrustedSystemBubblewrap(file) {
  return typeof file === 'string' && /^(?:bwrap|bubblewrap)(?:[-.][A-Za-z0-9._+-]+)?$/.test(path.basename(file)) &&
    await isTrustedSystemExecutable(file);
}

// OAuth capture checks are synchronous and repeatedly verify the same live
// transport identity. Apply the same system ownership boundary there.
export function isTrustedSystemBubblewrapSync(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) ||
      !/^(?:bwrap|bubblewrap)(?:[-.][A-Za-z0-9._+-]+)?$/.test(path.basename(file))) return false;
  try {
    if (realpathSync(file) !== file) return false;
    let current = file;
    while (true) {
      const info = statSync(current);
      if (info.uid !== 0 || (info.mode & 0o022) !== 0 ||
          (current === file ? !info.isFile() || !(info.mode & 0o111) : !info.isDirectory())) return false;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    const fd = openSync(file, 'r');
    try {
      const bytes = Buffer.alloc(4);
      return readSync(fd, bytes, 0, bytes.length, 0) === 4 && bytes.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    } finally { closeSync(fd); }
  } catch { return false; }
}

// Resolve an unambiguous mise-installed executable without running the shim.
// Multiple installations require an explicit PATH entry rather than guessing
// which project's mise configuration would be selected.
const AMBIGUOUS_MISE_EXECUTABLE = Symbol('ambiguous mise executable');
const OPEN_CODE_NATIVE_PACKAGES = ({
  x64: ['@opencode/cli-linux-x64', '@opencode/cli-linux-x64-baseline'],
  arm64: ['@opencode/cli-linux-arm64'],
})[process.arch] ?? [];

export async function observedOpenCodeCliVersion(file) {
  const nativePackage = OPEN_CODE_NATIVE_PACKAGES.find(name =>
    file.endsWith(`/node_modules/${name}/bin/opencode`));
  return observedSystemPackageVersion(file, nativePackage ?? '@opencode/cli');
}

async function passiveMiseExecutable(name, home, { nativeOpenCodeOnly = false } = {}) {
  const installs = path.join(home, '.local/share/mise/installs');
  let nodeRoot;
  if (nativeOpenCodeOnly) {
    try { nodeRoot = await realpath(path.join(installs, 'node')); } catch { return null; }
  }
  let tools;
  try { tools = await readdir(installs, { withFileTypes: true }); } catch { return null; }
  if (tools.length > 512) return null;
  const candidates = new Set();
  for (const tool of tools) {
    if (!tool.isDirectory() || (nativeOpenCodeOnly && tool.name !== 'node')) continue;
    let versions;
    try { versions = await readdir(path.join(installs, tool.name)); } catch { continue; }
    if (versions.length > 512) return null;
    for (const version of versions) {
      try {
        const prefix = path.join(installs, tool.name, version);
        const file = await realpath(path.join(prefix, 'bin', name));
        if (path.basename(file) === 'mise' || path.dirname(file) === path.join(home, '.local/share/mise/shims')) continue;
        if (nativeOpenCodeOnly) {
          const installedPrefix = await realpath(prefix);
          if (path.dirname(installedPrefix) !== nodeRoot) continue;
          const nativePackage = OPEN_CODE_NATIVE_PACKAGES.find(packageName =>
            file === path.join(installedPrefix, 'lib/node_modules', packageName, 'bin/opencode'));
          if (!nativePackage || !await observedSystemPackageVersion(file, nativePackage)) continue;
        }
        const info = await stat(file);
        if (info.isFile() && (info.mode & 0o111)) candidates.add(file);
        if (candidates.size > 1) return AMBIGUOUS_MISE_EXECUTABLE;
      } catch { /* This installation does not contain the command. */ }
    }
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}

function systemExecutableDirectories(home, env) {
  const directories = [...(env.PATH ?? '').split(path.delimiter), path.join(home, '.local/bin'),
    path.join(home, '.local/share/mise/shims'), path.join(home, '.mimocode/bin'),
    path.join(home, '.minimax-code/bin'), path.join(home, '.grok/bin'), '/usr/local/bin', '/usr/bin', '/bin'];
  return new Set(directories.filter(path.isAbsolute));
}

// An unresolved command can still have a broken or inaccessible launcher.
export async function systemExecutableEntriesAbsent(name, { home = os.homedir(), env = process.env } = {}) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._+-]+$/.test(name) || !path.isAbsolute(home)) {
    throw Error('SYSTEM_EXECUTABLE_ARGUMENT_INVALID');
  }
  const absent = await Promise.all([...systemExecutableDirectories(home, env)].map(async directory => {
    try {
      await lstat(path.join(directory, name));
      return false;
    } catch (error) {
      return error?.code === 'ENOENT';
    }
  }));
  return absent.every(Boolean);
}

// Resolve the user's actual installed command, including mise shims, without
// copying it into a Desktop-owned runtime. An absolute result binds the launch
// to the resolved installation, rather than to a later PATH lookup.
export async function resolveSystemExecutable(name, { home = os.homedir(), env = process.env, trustedSystem = false } = {}) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._+-]+$/.test(name) ||
      typeof home !== 'string' || !path.isAbsolute(home)) throw Error('SYSTEM_EXECUTABLE_ARGUMENT_INVALID');
  trustedSystem ||= name === 'socat' || name === 'socat1';
  let ambiguousMise = false;
  const miseShims = path.join(home, '.local/share/mise/shims');
  for (const directory of systemExecutableDirectories(home, env)) {
    // The Desktop .deb owns /usr/bin/opencode. A graphical PATH may list it
    // before ~/.local/bin. Prefer the user's npm launcher only for this setup.
    if (name === 'opencode' && !trustedSystem && (directory === '/usr/bin' || directory === '/bin')) {
      const prefix = path.join(home, '.local/share/opencode-cli/npm');
      const cli = path.join(prefix, 'lib/node_modules/@opencode/cli/bin/opencode.exe');
      try {
        if (await realpath(path.join(home, '.local/bin/opencode')) === cli &&
            await realpath(path.join(prefix, 'bin/opencode')) === cli) {
          const info = await stat(cli);
          if (info.isFile() && (info.mode & 0o111) !== 0) return cli;
        }
      } catch { /* No managed launcher. Continue normal PATH discovery. */ }
    }
    try {
      const entry = path.join(directory, name);
      let resolved = await realpath(entry);
      const openCodeShim = name === 'opencode' && (directory === miseShims || path.dirname(resolved) === miseShims);
      if (!trustedSystem && name !== 'bwrap' && (openCodeShim || (resolved !== entry && path.basename(resolved) === 'mise'))) {
        // Inventory must not execute a user-writable shim with host authority.
        resolved = await passiveMiseExecutable(name, home);
        if (resolved === AMBIGUOUS_MISE_EXECUTABLE) {
          ambiguousMise = true;
          continue;
        }
        if (!resolved) continue;
      }
      const info = await stat(resolved);
      if (info.isFile() && (info.mode & 0o111) !== 0 &&
          (name === 'bwrap' ? await isTrustedSystemBubblewrap(resolved) :
            !trustedSystem || await isTrustedSystemExecutable(resolved))) return resolved;
    } catch { /* Search the next installed path. */ }
  }
  // A graphical launch may have neither the mise Node bin nor a shim on PATH.
  // Infer an OpenCode launcher only from a supported, unambiguous npm install.
  if (!trustedSystem && name === 'opencode' && !ambiguousMise) {
    const resolved = await passiveMiseExecutable(name, home, { nativeOpenCodeOnly: true });
    ambiguousMise = resolved === AMBIGUOUS_MISE_EXECUTABLE;
    if (resolved && !ambiguousMise) return resolved;
  }
  if (ambiguousMise) throw Object.assign(Error(`System executable selection is ambiguous: ${name}`),
    { code: 'SYSTEM_EXECUTABLE_AMBIGUOUS' });
  throw Error(`System executable not found: ${name}`);
}

// Hashes describe the observed installation; they are not version pins. A
// replacement during the read is rejected for this launch and can be retried.
export async function systemFileDigest(file, { snapshot: snapshotHint = null } = {}) {
  // Unchanged files already have a content digest. Avoid opening thousands of
  // files again while still checking the named file's complete identity.
  // A caller already inspecting a regular file may supply its observed stat.
  // A cache hit still checks the current named file before it is accepted.
  const snapshot = snapshotHint ?? await stat(file);
  if (!snapshot.isFile()) throw Error('SYSTEM_EXECUTABLE_NOT_REGULAR');
  const snapshotKey = digestCacheKey(file, snapshot);
  if (digests.has(snapshotKey)) {
    const current = await stat(file);
    if (current.isFile() && digestCacheKey(file, current) === snapshotKey) {
      const value = digests.get(snapshotKey);
      digests.delete(snapshotKey); digests.set(snapshotKey, value);
      return value;
    }
  }
  // Startup checks can request the same large executable simultaneously.
  // Share only a read of the same named-file identity, and recheck that
  // identity for each waiter before handing it the resulting digest.
  const pending = digestFlights.get(snapshotKey);
  if (pending) {
    const value = await pending;
    const current = await stat(file);
    if (!current.isFile() || digestCacheKey(file, current) !== snapshotKey)
      throw Error('SYSTEM_EXECUTABLE_CHANGED_DURING_READ');
    return value;
  }
  const work = readSystemFileDigest(file);
  digestFlights.set(snapshotKey, work);
  try { return await work; }
  finally { if (digestFlights.get(snapshotKey) === work) digestFlights.delete(snapshotKey); }
}

async function readSystemFileDigest(file) {
  // O_NONBLOCK avoids hanging if a path is swapped for a FIFO during open.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
  const before = await handle.stat();
  if (!before.isFile()) throw Error('SYSTEM_EXECUTABLE_NOT_REGULAR');
  const named = await stat(file);
  if (before.dev !== named.dev || before.ino !== named.ino) throw Error('SYSTEM_EXECUTABLE_CHANGED_DURING_READ');
  const key = digestCacheKey(file, before);
  if (digests.has(key)) {
    const value = digests.get(key);
    digests.delete(key); digests.set(key, value);
    return value;
  }
  const hash = createHash('sha256');
  if (before.size <= 1024 * 1024) {
    // Reuse bounded buffers for the many small npm files. Reading only the
    // observed size prevents a growing file from allocating unbounded memory.
    if (before.size > 0) {
      const bytes = digestBuffers.pop() ?? Buffer.allocUnsafe(DIGEST_BUFFER_BYTES);
      try {
        let offset = 0;
        while (offset < before.size) {
          const result = await handle.read(bytes, 0, Math.min(bytes.length, before.size - offset), offset);
          if (result.bytesRead === 0) throw Error('SYSTEM_EXECUTABLE_CHANGED_DURING_READ');
          hash.update(bytes.subarray(0, result.bytesRead));
          offset += result.bytesRead;
        }
      } finally {
        if (digestBuffers.length < 32) digestBuffers.push(bytes);
      }
    }
  } else {
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes);
  }
  const after = await handle.stat(), current = await stat(file);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
      before.dev !== current.dev || before.ino !== current.ino || before.size !== current.size ||
      before.mtimeMs !== current.mtimeMs || before.ctimeMs !== current.ctimeMs)
    throw Error('SYSTEM_EXECUTABLE_CHANGED_DURING_READ');
  // A system adapter can contain thousands of files. Retain their observed
  // identities across launches so checking an unchanged installation does not
  // repeatedly read its entire dependency tree from disk.
  if (digests.size >= 262144) digests.delete(digests.keys().next().value);
  const value = hash.digest('hex');
  digests.set(key, value);
  return value;
  } finally { await handle.close(); }
}

// Bind the installed executable tree, including transitive modules. Reuse the
// file-digest cache only after checking each named file's current identity.
// A tree digest reads every byte it names, so a payload is refused once its
// files total more than this many bytes. The per-file digest is not affected.
const MAX_SYSTEM_TREE_BYTES = 1024 * 1024 * 1024;

// The read-time record of one payload entry. The nanosecond timestamps are
// kept because a rewrite inside the same millisecond still moves ctime, and
// ctime cannot be set from userspace. The values are strings so a record
// stays JSON-safe and compares exactly.
const snapshotRecord = (rel, type, info) => ({
  rel,
  type,
  dev: String(info.dev),
  ino: String(info.ino),
  size: String(info.size),
  mtimeNs: String(info.mtimeNs),
  ctimeNs: String(info.ctimeNs),
});

const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const byRelativePath = (a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;

async function walkSystemTree(root, { maxBytes = MAX_SYSTEM_TREE_BYTES, captureSnapshot = false } = {}) {
  const canonical = await realpath(root);
  if (canonical !== root) throw Error('SYSTEM_TREE_ROOT_CHANGED');
  const entries = [], directories = [], snapshots = [];
  const identity = info => [info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs].join('\0');
  async function visit(relative, directoryEntry = null) {
    const directory = path.join(root, relative);
    const before = await lstat(directory);
    if (!before.isDirectory()) throw Error('SYSTEM_TREE_CHANGED');
    if (directoryEntry) directoryEntry.info = before;
    directories.push({ file: directory, identity: identity(before) });
    // A directory contributes its listing to the digest, so its read-time
    // record belongs with the listing that is read next.
    if (captureSnapshot) snapshots.push(snapshotRecord(relative, 'D', await lstat(directory, { bigint: true })));
    const names = (await readdir(directory, { withFileTypes: true })).sort(byName);
    for (const name of names) {
      if (entries.length >= 100000) throw Error('SYSTEM_TREE_TOO_LARGE');
      const rel = path.join(relative, name.name), file = path.join(root, rel);
      let type = name.isDirectory() ? 'D' : name.isFile() ? 'F' : name.isSymbolicLink() ? 'L' : null;
      if (type === null) {
        const info = await lstat(file);
        type = info.isDirectory() ? 'D' : info.isFile() ? 'F' : info.isSymbolicLink() ? 'L' : null;
      }
      if (type === null) throw Error('SYSTEM_TREE_UNSUPPORTED_ENTRY');
      const entry = { type, rel, file };
      entries.push(entry);
      if (type === 'D') await visit(rel, entry);
    }
  }
  await visit('');
  const hash = createHash('sha256');
  let totalBytes = 0;
  for (let offset = 0; offset < entries.length; offset += 16) {
    const batch = entries.slice(offset, offset + 16);
    const values = await Promise.all(batch.map(async entry => {
      if (entry.type === 'D') return '';
      entry.info = await lstat(entry.file);
      if (entry.info.isFile() && (totalBytes += entry.info.size) > maxBytes) throw Error('SYSTEM_TREE_TOO_LARGE');
      if ((entry.type === 'F' && !entry.info.isFile()) || (entry.type === 'L' && !entry.info.isSymbolicLink()))
        throw Error('SYSTEM_TREE_CHANGED');
      // The record describes the bytes this entry contributes to the digest.
      // It is taken before those bytes are read, so a rewrite between the
      // record and the read is reported as a difference at revalidation
      // instead of being absorbed into the digest.
      if (captureSnapshot) snapshots.push(snapshotRecord(entry.rel, entry.type, await lstat(entry.file, { bigint: true })));
      let value;
      if (entry.type === 'F') value = await systemFileDigest(entry.file, { snapshot: entry.info });
      else {
        const link = await readlink(entry.file);
        // The link's own target must resolve inside the payload. A link that
        // leaves the payload and returns through an external relay keeps the
        // same link text while the file it selects changes, so the digest
        // would not move with the bytes that actually run.
        const lexical = path.resolve(path.dirname(entry.file), link);
        if (lexical !== root && !lexical.startsWith(root + path.sep)) throw Error('SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT');
        // The parent chain of that target must stay inside the payload too. The
        // root has no parent inside the payload, so a link that names the root is
        // covered by its final target below.
        if (lexical !== root) {
          const parent = await realpath(path.dirname(lexical));
          if (parent !== root && !parent.startsWith(root + path.sep)) throw Error('SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT');
        }
        const target = await realpath(entry.file);
        if (target !== root && !target.startsWith(root + path.sep)) throw Error('SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT');
        value = link;
      }
      if (identity(await lstat(entry.file)) !== identity(entry.info)) throw Error('SYSTEM_TREE_CHANGED');
      return value;
    }));
    for (let i = 0; i < batch.length; i++)
      hash.update(JSON.stringify([batch[i].type, batch[i].rel, batch[i].info.mode, values[i]]) + '\n');
  }
  for (const directory of directories)
    if (identity(await lstat(directory.file)) !== directory.identity) throw Error('SYSTEM_TREE_CHANGED');
  // A file can change in place after its own digest was taken while later
  // files are still being hashed, and rewriting a file does not change the
  // identity of the directory that holds it. Revalidate every entry once the
  // walk is complete so the digest describes the payload that was read.
  for (const entry of entries) {
    if (entry.type === 'D') continue;
    if (identity(await lstat(entry.file)) !== identity(entry.info)) throw Error('SYSTEM_TREE_CHANGED');
  }
  return {
    digest: hash.digest('hex'),
    snapshot: captureSnapshot ? { root: canonical, entries: snapshots.sort(byRelativePath) } : null,
  };
}

// A filesystem failure means the payload is not stably readable. Only a typed
// reason may escape: the underlying error text carries absolute filesystem paths.
const TYPED_SYSTEM_ERROR = /^SYSTEM_[A-Z_]+$/u;

// Concurrent callers share one in-flight walk. This is deliberately not a result
// cache: the entry is dropped as soon as the walk settles, so every later call
// re-reads the tree. A lasting cache keyed on the root directory would keep
// returning a stale digest after a nested file changed, because the root's own
// identity does not change when a file inside it is edited.
const treeWalks = new Map();
// The byte budget a walk runs under. Only an absent budget takes the default; any
// other value must be a whole, non-negative number, because a value that cannot
// bound the walk (NaN, a fraction, null, a string) would otherwise be read as
// unlimited or compared in a way the cache key does not reflect.
function systemTreeByteBudget(options) {
  const budget = options.maxBytes === undefined ? MAX_SYSTEM_TREE_BYTES : options.maxBytes;
  return Number.isSafeInteger(budget) && budget >= 0 ? budget : null;
}

export function systemTreeDigest(root, options = {}) {
  const budget = systemTreeByteBudget(options);
  if (budget === null) return Promise.reject(Error('SYSTEM_TREE_BUDGET_INVALID'));
  // Callers share a walk only when the root, the budget the walk runs under and
  // the requested result shape match: a walk started under a smaller budget must
  // not answer a caller with a larger one, and a walk that recorded no read-time
  // snapshot cannot answer a caller that asked for one. The key and the walk read
  // the same validated budget.
  const includeSnapshot = options.includeSnapshot === true;
  const key = JSON.stringify([root, budget, includeSnapshot]);
  const running = treeWalks.get(key);
  if (running) return running;
  const walk = walkSystemTree(root, { maxBytes: budget, captureSnapshot: includeSnapshot })
    .then(result => includeSnapshot ? { digest: result.digest, snapshot: result.snapshot } : result.digest)
    .catch(error => {
      if (TYPED_SYSTEM_ERROR.test(error?.message ?? '')) throw error;
      throw Error('SYSTEM_TREE_UNREADABLE');
    });
  treeWalks.set(key, walk);
  const release = () => { if (treeWalks.get(key) === walk) treeWalks.delete(key); };
  walk.then(release, release);
  return walk;
}

// The current state of a tree, in the same shape as a read-time snapshot. The
// comparison is stat-only, so it never reads a payload byte.
async function collectTreeSnapshot(root) {
  const canonical = await realpath(root);
  if (canonical !== root) throw Error('SYSTEM_TREE_ROOT_CHANGED');
  const records = [];
  let scanned = 0;
  async function visit(relative) {
    const directory = path.join(root, relative);
    records.push(snapshotRecord(relative, 'D', await lstat(directory, { bigint: true })));
    const names = (await readdir(directory, { withFileTypes: true })).sort(byName);
    for (const name of names) {
      if (++scanned > 100000) throw Error('SYSTEM_TREE_TOO_LARGE');
      const rel = path.join(relative, name.name), file = path.join(root, rel);
      const info = await lstat(file, { bigint: true });
      const type = info.isDirectory() ? 'D' : info.isFile() ? 'F' : info.isSymbolicLink() ? 'L' : null;
      if (type === null) throw Error('SYSTEM_TREE_UNSUPPORTED_ENTRY');
      if (type === 'D') await visit(rel);
      else records.push(snapshotRecord(rel, type, info));
    }
  }
  await visit('');
  return records;
}

const SNAPSHOT_TYPES = new Set(['D', 'F', 'L']);
const snapshotField = value => typeof value === 'string' && /^\d+$/u.test(value);

function validTreeSnapshot(root, snapshot) {
  if (snapshot === null || typeof snapshot !== 'object') return false;
  if (typeof root !== 'string' || snapshot.root !== root) return false;
  if (!Array.isArray(snapshot.entries)) return false;
  const seen = new Set();
  for (const entry of snapshot.entries) {
    if (entry === null || typeof entry !== 'object') return false;
    if (typeof entry.rel !== 'string' || !SNAPSHOT_TYPES.has(entry.type)) return false;
    if (!snapshotField(entry.dev) || !snapshotField(entry.ino) || !snapshotField(entry.size)) return false;
    if (!snapshotField(entry.mtimeNs) || !snapshotField(entry.ctimeNs)) return false;
    if (seen.has(entry.rel)) return false;
    seen.add(entry.rel);
  }
  return true;
}

const sameEntry = (a, b) => a.type === b.type && a.dev === b.dev && a.ino === b.ino &&
  a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

// Revalidate a tree against the snapshot that was taken when its bytes were
// read. A changed, added or removed entry means the tree is no longer the
// payload that was verified, so the caller must fail closed. The comparison is
// stat-only, so it is cheap. It cannot detect a rewrite that also restores
// every timestamp, because ctime cannot be restored from userspace.
export async function revalidateTreeSnapshot(root, snapshot) {
  if (!validTreeSnapshot(root, snapshot)) throw Error('SYSTEM_TREE_SNAPSHOT_INVALID');
  try {
    const observed = new Map((await collectTreeSnapshot(root)).map(entry => [entry.rel, entry]));
    for (const entry of snapshot.entries) {
      const now = observed.get(entry.rel);
      if (!now || !sameEntry(entry, now)) throw Error('SYSTEM_TREE_SNAPSHOT_CHANGED');
    }
    if (observed.size !== snapshot.entries.length) throw Error('SYSTEM_TREE_SNAPSHOT_CHANGED');
    return { root, entries: snapshot.entries.length };
  } catch (error) {
    if (TYPED_SYSTEM_ERROR.test(error?.message ?? '')) throw error;
    throw Error('SYSTEM_TREE_UNREADABLE');
  }
}

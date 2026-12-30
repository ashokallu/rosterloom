// System-installed Vibe ACP runtime. The selected owner credential,
// access mode and operating-system sandbox are checked before a session starts.

import { execFile, spawn } from 'node:child_process';
import { constants as FS_CONSTANTS } from 'node:fs';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, rmdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

import { VIBE_ACP_CLI_VERSION, VIBE_CATALOG_MAX_AGE_MS, normalizeVibeEffortCapabilities } from './host-vibe-catalog.mjs';
import { VIBE_CREDENTIAL_SOURCES, projectVibeCredential, projectVibeObservationCredential,
  vibeCredentialAccountBinding } from './host-vibe-credential.mjs';
import { observeVibeSessionAccount } from './host-vibe-acp-session.mjs';
import { inspectSystemVibe, validateVibeMountPaths } from './host-vibe-system.mjs';
import { isTrustedSystemBubblewrap, resolveSystemExecutable } from './host-system-runtime.mjs';
import {
  attestProjectMount, projectReadOnlyMount, validateProjectRoot,
} from './host-project-context.mjs';
import { AGY_CONNECT_SOCKET_NAME, startAgyConnectProxy } from './host-agy-connect-proxy.mjs';
import { verifyRecordedCheckout, scopedCustodyFields } from './host-isolated-worktree.mjs';
import { prepareSessionHome } from './host-session-home.mjs';

const execFileAsync = promisify(execFile);
const HASH = /^[a-f0-9]{64}$/u;
const PROXY_PORT = 18935;
export const VIBE_CONNECT_AUTHORITIES = Object.freeze([
  'api.mistral.ai:443', 'console.mistral.ai:443',
  'chat.mistral.ai:443', 'auth.mistral.ai:443',
]);
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const MAX_CATALOG_MODELS = 512;
const CATALOG_WAIT_MS = 8_000;
const VERIFICATION_TTL_MS = 30_000;
const READ_ONLY_TARGET = '/workspace';

export const VIBE_READ_ROLE = 'vibe-readonly-contributor';
export const VIBE_CATALOG_SCHEMA = 1;
export const VIBE_RUNTIME_SCHEMA = 2;

// Source files used to identify the staged Vibe runtime.
export const VIBE_SOURCE_FILES = Object.freeze({
  feature: Object.freeze([
    'host-vibe-runtime.mjs',
    'host-catalog-lease.mjs',
    'host-session-home.mjs',
    'host-vibe-adapter.mjs',
    'host-memory-access.mjs', 'host-browser-access.mjs', 'browser-playwright.json',
    'host-vibe-acp-session.mjs',
    'host-vibe-catalog.mjs',
    'host-vibe-credential.mjs',
    'host-vibe-system.mjs',
    'host-system-runtime.mjs',
    'host-vibe-platform.mjs',
    'host-project-context.mjs',
    'host-isolated-worktree.mjs',
    'host-agy-connect-proxy.mjs',
    'host-connect-tls.mjs',
    'host-owner-mcp-config.mjs',
    'host-owner-mcp-broker.mjs',
    'host-owner-mcp-client.mjs',
    'host-live-usage-companion.mjs',
    'host-trusted-host-access.mjs',
    'host-trusted-host-launch.mjs',
    'host-trusted-host-scopes.mjs',
    'child-task-journal.mjs',
    'host-usage-tokens.mjs',
    'host-vibe-trusted.mjs',
    'host-writer-release-producer.mjs',
    'host-writer-release.mjs',
    // The shared bubblewrap argv grammar decides every sandbox mount boundary.
    // Both the feature-local mirror and the staged core copy are bound: a
    // digest that skips either cannot distinguish two builds of this runtime.
    'host-bwrap-argv.mjs',
  'host-assignment-lane.mjs', 'host-assignment-launch.mjs', 'host-assignment-mcp.mjs',
  'host-assignment-peer.mjs', 'host-assignment-qwen-permission.mjs', 'host-assignment-registration.mjs',
  'host-assignment-task-list-core.mjs', 'host-assignment-trusted.mjs', 'host-assignment-witness.mjs',
  'host-qwen-assignment.mjs',
    'host-input-staging.mjs', 'host-project-folder-launch.mjs', 'host-project-folder.mjs',
    'host-release-contracts.mjs',
]),
  core: Object.freeze([
    'core.mjs',
    'protocol-v1.mjs',
    'stdio-transport.mjs',
    'bubblewrap-argv.mjs',
    'project-tools.mjs', 'browser-broker.mjs', 'browser-cdp.mjs', 'browser-confinement.mjs', 'browser-proof.mjs', 'browser-playwright.mjs', 'browser-page.mjs', 'browser-playwright-child.mjs',
    'project-tools-transport.mjs',
    'project-tools-provision.mjs', 'project-tools-bundle.mjs',
    'project-tools-client.c',
    'project-search-worker.mjs',
    'pi-tree-digest.mjs',
    'opencode-shell-broker.mjs',
    'pi-project-tools.mjs',
    'evidence.mjs',
    'muse-approval-policy.mjs',
    'schema-v1-validator.mjs',
    'verify-schema-pin.mjs',
    'schema/v1/meta.json',
    'schema/v1/schema.json',
    'claude-usage-limit-policy.mjs',
]),
});

const PRIVATE_OWNER_FILE = Object.freeze({ privateMode: true, allowRootOwned: false });
const SESSION_CATALOG_FILE = Object.freeze({ privateMode: false, allowRootOwned: false });
const trackedVibeTransports = new WeakSet();
const vibeNamespaces = new WeakMap();

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundedText = (value, maximum = 4096) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= maximum && !/[\u0000-\u001f\u007f]/u.test(value);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const exactKeys = (value, fields) => isObject(value) &&
  Object.keys(value).sort().join('\0') === [...fields].sort().join('\0');
function heldProof(reason, details = {}) {
  return Object.freeze({
    eligible: false,
    prerequisitesVerified: details.prerequisitesVerified === true,
    runtimeIdentityVerified: details.runtimeIdentityVerified === true,
    confinementVerified: false,
    reason: typeof reason === 'string' && reason ? reason : 'VIBE_RUNTIME_UNAVAILABLE',
    ...(details.sourceDigest ? { sourceDigest: details.sourceDigest } : {}),
    ...(details.runtimeDigest ? { runtimeDigest: details.runtimeDigest } : {}),
    ...(details.accountBindingDigest ? { accountBindingDigest: details.accountBindingDigest } : {}),
    ...(details.closure ? {
      cliVersion: details.closure.version,
      platform: details.closure.nativeArchitecture,
      closureSha256: details.closure.sha256,
      closureRoot: details.closure.root,
    } : {}),
    ...(details.bwrapSha256 ? { bwrapSha256: details.bwrapSha256 } : {}),
    ...(details.socatSha256 ? { socatSha256: details.socatSha256 } : {}),
  });
}

function requireAbsolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new TypeError(`${label} must be an absolute path`);
  return value;
}

// A domain-separated digest identifies the source used by this runtime.
export async function vibeSourceDigest({ featureDir, coreDir } = {}) {
  requireAbsolute(featureDir, 'Vibe feature directory');
  requireAbsolute(coreDir, 'Vibe core directory');
  const hash = createHash('sha256');
  hash.update('codex-desktop/vibe-source/v1\0');
  for (const [label, root, names] of [
    ['feature', featureDir, VIBE_SOURCE_FILES.feature],
    ['core', coreDir, VIBE_SOURCE_FILES.core],
  ]) {
    for (const name of names) {
      const bytes = await readFile(path.join(root, name));
      hash.update(`${label}/${name}\0${bytes.length}\0`);
      hash.update(bytes);
    }
  }
  return hash.digest('hex');
}

// Runtime identity binds observed system launch inputs, platform and helper bytes.
export function vibeRuntimeDigest({ closure, bwrapSha256, socatSha256, sourceDigest } = {}) {
  if (!isObject(closure) || !boundedText(closure.version, 128) ||
      !['linux-amd64', 'linux-arm64'].includes(closure.nativeArchitecture) ||
      !HASH.test(closure.sha256 ?? '') || !HASH.test(bwrapSha256 ?? '') ||
      !HASH.test(socatSha256 ?? '') || !HASH.test(sourceDigest ?? '')) {
    throw Error('VIBE_RUNTIME_IDENTITY_INVALID');
  }
  return sha256(JSON.stringify({
    schema: VIBE_RUNTIME_SCHEMA,
    version: closure.version,
    platform: closure.nativeArchitecture,
    closureSha256: closure.sha256,
    entry: closure.entry ?? null,
    interpreter: closure.interpreter ?? null,
    bwrapSha256,
    socatSha256,
    sourceDigest,
  }));
}

async function readBoundedHandle(handle, maximumBytes, invalidCode, expectedSize) {
  const capacity = Math.min(maximumBytes + 1, expectedSize + 1);
  const buffer = Buffer.alloc(capacity);
  let offset = 0;
  while (offset < buffer.length) {
    const result = await handle.read(buffer, offset, buffer.length - offset, offset);
    const bytesRead = result?.bytesRead;
    if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > buffer.length - offset) {
      throw Error(invalidCode);
    }
    if (bytesRead === 0) break;
    offset += bytesRead;
    if (offset > maximumBytes || offset > expectedSize) throw Error(invalidCode);
  }
  if (offset !== expectedSize) throw Error(invalidCode);
  return buffer.subarray(0, offset);
}

// Pure ownership policy for bounded file reads. It does not open a file or
// establish content authority. A staged file may be root-owned because an
// installed package can provide it; private owner keys and catalogs may not.
export function boundedFileOwnershipAllowed(info, { privateMode = false, allowRootOwned = false } = {}) {
  if (info === null || typeof info !== 'object' || typeof info.uid !== 'bigint' ||
      typeof info.mode !== 'bigint') return false;
  const ownerUid = BigInt(process.getuid());
  const ownerAllowed = info.uid === ownerUid || (!privateMode && allowRootOwned && info.uid === 0n);
  const forbiddenMode = privateMode ? 0o077n : 0o033n;
  return ownerAllowed && (info.mode & 0o7000n) === 0n && (info.mode & forbiddenMode) === 0n;
}

async function readBoundedBytes(file, maximumBytes, invalidCode, ownership = PRIVATE_OWNER_FILE) {
  let handle;
  try {
    handle = await open(file, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw Error(invalidCode);
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maximumBytes) ||
        !boundedFileOwnershipAllowed(before, ownership)) {
      throw Error(invalidCode);
    }
    const bytes = await readBoundedHandle(handle, maximumBytes, invalidCode, Number(before.size));
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        before.mode !== after.mode || before.uid !== after.uid || before.nlink !== after.nlink) {
      throw Error(invalidCode);
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function readBoundedJson(file, maximumBytes, invalidCode, ownership = PRIVATE_OWNER_FILE) {
  const bytes = await readBoundedBytes(file, maximumBytes, invalidCode, ownership);
  if (bytes === null) return null;
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { throw Error(invalidCode); }
  return { value, bytes };
}

export async function bwrapIdentity(file = null) {
  file ??= await resolveSystemExecutable('bwrap');
  if (!await isTrustedSystemBubblewrap(file)) throw Error('VIBE_BWRAP_INVALID');
  // This is an observation of the helper currently on disk. It is not a
  // signature or proof that a later exec uses these bytes.
  return sha256(await readFile(file));
}

export async function socatIdentity(file = null) {
  if (file === null) {
    try { file = await resolveSystemExecutable('socat'); }
    catch { file = await resolveSystemExecutable('socat1'); }
  }
  const resolved = await realpath(file);
  if (resolved !== file) throw Error('VIBE_SOCAT_INVALID');
  const info = await stat(resolved);
  if (!info.isFile() || (info.mode & 0o111) === 0 || (info.mode & 0o022) !== 0) {
    throw Error('VIBE_SOCAT_INVALID');
  }
  return sha256(await readFile(resolved));
}

export function vibeSessionHomesRoot(home = os.homedir()) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw Error('VIBE_SESSION_HOME_INVALID');
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === 'string' && explicit.trim().length) return path.join(explicit.trim(), 'session-homes');
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === 'string' && xdg.trim().length) return path.join(xdg.trim(), 'codex-desktop/acp-child-tasks/session-homes');
    return path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes');
  }
}

const VIBE_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function vibeSessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== 'string' || !VIBE_CHILD_ID.test(childId)) throw Error('VIBE_SESSION_HOME_INVALID');
  const root = vibeSessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error('VIBE_SESSION_HOME_INVALID');
  return resolved;
}

// The confined guest's HOME is the per-child durable home. Vibe resolves its
// config/state inside it: the model catalog cache is read at
// /sandbox-home/.vibe/model_catalog_cache.json, so .vibe under the durable
// home is what makes a relaunch find the prior session. The ephemeral
// network bridge root holds only the proxy socket under /bridge; reap removes
// it but never the durable home.
export async function prepareVibeSessionHome(home = os.homedir(), childId) {
  return prepareSessionHome(vibeSessionHomesRoot(home), vibeSessionHomePath(home, childId),
    [['.vibe']], 'VIBE_SESSION_HOME_INVALID');
}

export async function prepareVibeSessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(vibeSessionHomesRoot(home), sessionHome,
    [['.vibe']], 'VIBE_SESSION_HOME_INVALID');
}

export async function removeVibeRunRoot(runRoot, { sessionHome = null } = {}) {
  if (typeof runRoot !== 'string' || !path.isAbsolute(runRoot)) throw Error('VIBE_RUNROOT_INVALID');
  const info = await lstat(runRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(runRoot) !== runRoot)
    throw Error('Vibe cleanup is not quiescent');
  await rm(runRoot, { recursive: true, force: false });
  let sessionHomeRetained = false;
  if (typeof sessionHome === 'string' && path.isAbsolute(sessionHome)) {
    try {
      const durable = await lstat(sessionHome);
      sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
    } catch { sessionHomeRetained = false; }
  }
  return { runRootRemoved: true, sessionHomeRetained, ...(sessionHome ? { sessionHome } : {}) };
}

export async function startVibeNetworkBridge() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'vibe-net-'));
  const socketPath = path.join(root, AGY_CONNECT_SOCKET_NAME);
  let proxy;
  try {
    proxy = await startAgyConnectProxy({ bridgeRoot: root, socketPath, authorities: VIBE_CONNECT_AUTHORITIES });
  } catch (error) {
    try { await rmdir(root); } catch {}
    throw error;
  }
  let closePromise = null;
  return Object.freeze({
    root,
    socketPath,
    snapshot: proxy.snapshot,
    close() {
      closePromise ??= (async () => {
        const result = await proxy.close();
        let rootRemoved = false;
        if (result.closed && result.socketRemoved) {
          try { await rmdir(root); rootRemoved = true; }
          catch (error) { if (error?.code === 'ENOENT') rootRemoved = true; }
        }
        return Object.freeze({ ...result, rootRemoved });
      })();
      return closePromise;
    },
  });
}

function systemMountRoots(roots) {
  const systemRoots = ['/usr', '/bin', '/lib', '/lib64'];
  const covered = value => systemRoots.some(root => value === root || value.startsWith(root + path.sep));
  const selected = [...new Set(roots.filter(root => root !== null && !covered(root)))];
  return selected.filter(root => !selected.some(other => other !== root && root.startsWith(other + path.sep)));
}

export async function openVibeSystemMounts(roots, home) {
  const paths = systemMountRoots(roots), handles = [];
  try {
    await validateVibeMountPaths(paths, home);
    for (const file of paths) {
      const handle = await open(file, FS_CONSTANTS.O_RDONLY | FS_CONSTANTS.O_NOFOLLOW | FS_CONSTANTS.O_NONBLOCK);
      handles.push(handle);
      const info = await handle.stat(), named = await lstat(file);
      if ((!info.isFile() && !info.isDirectory()) || info.dev !== named.dev || info.ino !== named.ino ||
          await realpath(`/proc/self/fd/${handle.fd}`) !== file) throw Error('VIBE_SYSTEM_MOUNT_CHANGED');
    }
    return { paths, fds: handles.map(handle => handle.fd),
      close: () => Promise.all(handles.map(handle => handle.close())) };
  } catch (error) {
    await Promise.all(handles.map(handle => handle.close().catch(() => {})));
    throw error;
  }
}

function systemMountArgs(roots, interpreterLinks = [], pinned = null) {
  const systemRoots = ['/usr', '/bin', '/lib', '/lib64'];
  const covered = value => systemRoots.some(root => value === root || value.startsWith(root + path.sep));
  const required = systemMountRoots(roots);
  if (pinned !== null && (pinned.length !== required.length ||
      pinned.some((value, index) => value !== required[index]))) throw Error('VIBE_SYSTEM_MOUNT_CHANGED');
  const parents = new Set();
  for (const root of [...required, ...interpreterLinks.map(link => link.path)]) {
    for (let dir = path.dirname(root); dir !== '/'; dir = path.dirname(dir)) {
      if (!covered(dir) && !['/opt', '/tmp', '/etc', '/proc', '/dev'].includes(dir)) parents.add(dir);
    }
  }
  return [...[...parents].sort((a, b) => a.length - b.length).flatMap(dir => ['--dir', dir]),
    ...required.flatMap((root, index) => pinned === null
      ? ['--ro-bind', root, root] : ['--ro-bind-fd', String(index + 3), root]),
    ...interpreterLinks.filter(link => !covered(link.path)).flatMap(link => ['--symlink', link.target, link.path])];
}

export function vibeSandboxArgs({ closureRoot, pythonRoot = null, projectRoot = null, targetMode = 'read-only',
  target = READ_ONLY_TARGET, worktree = null, bridgeRoot = null, credentialFile = null, command, sessionHome = null,
  socat = null, systemMounts = null, siteDirectories = [], interpreterLinks = [], pinnedSystemMounts = null } = {}) {
  requireAbsolute(closureRoot, 'Vibe closure root');
  if (pythonRoot !== null) requireAbsolute(pythonRoot, 'Vibe Python root');
  if (systemMounts !== null && (!Array.isArray(systemMounts) || systemMounts.some(value => typeof value !== 'string' || !path.isAbsolute(value))) ||
      !Array.isArray(siteDirectories) || siteDirectories.some(value => typeof value !== 'string' || !path.isAbsolute(value)) ||
      !Array.isArray(interpreterLinks) || interpreterLinks.some(link => !link || !path.isAbsolute(link.path ?? '') || !path.isAbsolute(link.target ?? '')))
    throw Error('VIBE_SYSTEM_MOUNTS_INVALID');
  if (!Array.isArray(command) || command.length === 0 || command.some(value => typeof value !== 'string')) {
    throw TypeError('Vibe sandbox command must be a non-empty string array');
  }
  let workspace;
  if (targetMode === 'read-only' && target === READ_ONLY_TARGET) {
    workspace = projectRoot === null
      ? ['--tmpfs', READ_ONLY_TARGET, '--remount-ro', READ_ONLY_TARGET]
      : projectReadOnlyMount(projectRoot);
  } else if (targetMode === 'isolated-worktree' && worktree?.lifecycleState === 'active' &&
      typeof target === 'string' && path.isAbsolute(target) && target === worktree.path) {
    // Apply the same canonical checkout validation used for read-only mounts.
    projectReadOnlyMount(target);
    workspace = ['--bind', target, READ_ONLY_TARGET,
      '--ro-bind', path.join(target, '.git'), READ_ONLY_TARGET + '/.git'];
  } else {
    throw Error('VIBE_TARGET_MODE_UNSUPPORTED');
  }
  if (bridgeRoot !== null) requireAbsolute(bridgeRoot, 'Vibe bridge root');
  if (credentialFile !== null) requireAbsolute(credentialFile, 'Vibe credential projection');
  if (socat !== null) requireAbsolute(socat, 'Vibe socat executable');
  let homeMount, vibeDirMount;
  if (sessionHome == null) {
    homeMount = ['--dir', '/sandbox-home'];
    vibeDirMount = credentialFile === null ? [] : ['--dir', '/sandbox-home/.vibe',
      '--ro-bind', credentialFile, '/sandbox-home/.vibe/.env'];
  } else {
    if (typeof sessionHome !== 'string' || !path.isAbsolute(sessionHome))
      throw Error('VIBE_SESSION_HOME_INVALID');
    homeMount = ['--bind', sessionHome, '/sandbox-home'];
    vibeDirMount = credentialFile === null ? [] : ['--ro-bind', credentialFile, '/sandbox-home/.vibe/.env'];
  }
  return [
    '--die-with-parent', '--unshare-user', '--disable-userns',
    '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--clearenv',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--dir', '/opt',
    ...(socat === null ? [] : ['--ro-bind', socat, '/opt/vibe-socat']),
    ...workspace,
    ...homeMount, ...vibeDirMount,
    '--tmpfs', '/etc',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--ro-bind', '/etc/ssl', '/etc/ssl', '--remount-ro', '/etc',
    ...systemMountArgs(systemMounts ?? [closureRoot, pythonRoot], interpreterLinks, pinnedSystemMounts),
    '--setenv', 'HOME', '/sandbox-home',
    ...(siteDirectories.length ? ['--setenv', 'PYTHONPATH', siteDirectories.join(path.delimiter)] : []),
    '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'NO_COLOR', '1',
    // Vibe 3.0.4 disables its account catalog by default. The isolated home
    // cannot inherit the owner's CLI configuration, so enable the catalog in
    // this runtime explicitly.
    '--setenv', 'VIBE_EXPERIMENTAL_ENABLE_MODEL_CATALOG', 'true',
    ...(bridgeRoot === null ? [] : [
      '--dir', '/bridge', '--ro-bind', bridgeRoot, '/bridge',
      '--setenv', 'HTTPS_PROXY', `http://127.0.0.1:${PROXY_PORT}`,
      '--setenv', 'https_proxy', `http://127.0.0.1:${PROXY_PORT}`,
      '--setenv', 'HTTP_PROXY', `http://127.0.0.1:${PROXY_PORT}`,
      '--setenv', 'http_proxy', `http://127.0.0.1:${PROXY_PORT}`,
      '--setenv', 'NO_PROXY', '', '--setenv', 'no_proxy', '',
    ]),
    '--chdir', READ_ONLY_TARGET, '--', ...command,
  ];
}

export function vibeNetworkCommand(entry, { discovery = false } = {}) {
  requireAbsolute(entry, 'Vibe system entry');
  // Vibe writes the discovery cache with its inherited umask. Keep existing
  // restrictions and prevent group or other writes so the host can verify it.
  const catalogUmask = discovery ? 'umask go-w; ' : '';
  return ['/bin/sh', '-c',
    `set -eu; ${catalogUmask}/opt/vibe-socat TCP-LISTEN:${PROXY_PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bridge/${AGY_CONNECT_SOCKET_NAME} >/dev/null 2>&1 & exec "$1"`,
    'vibe-agent', entry];
}

export async function probeVibeConfinement(closure, home, bwrap) {
  // This is a narrow filesystem/execution probe. It does not prove network
  // egress, provider behavior, or full confinement of a later session.
  const python = 'import sys,typing,json;sys.path[:0]=sys.argv[1:];' +
    'from vibe.acp.entrypoint import main as acp_entrypoint;' +
    'from vibe.config_values import THINKING_LEVELS,DEFAULT_THINKING_LEVELS;' +
    'from mistralai.client.models import ReasoningEffort;' +
    'print(json.dumps({"standardLevels":list(THINKING_LEVELS),"defaultLevels":list(DEFAULT_THINKING_LEVELS),' +
    '"wireEfforts":sorted({v for m in typing.get_args(ReasoningEffort) for v in typing.get_args(m) if isinstance(v,str)})}))';
  const command = ['/bin/sh', '-c',
    'test ! -e /root && test ! -e "$2/.ssh" && test -z "$(ls -A /workspace)" && ' +
    'test -x "$1" && if printf denied >/workspace/denied 2>/dev/null; then exit 1; fi; shift 2; exec "$@"',
    'vibe-probe', closure.entry, home, closure.interpreter, '-I', '-c', python, ...closure.siteDirectories];
  let stdout;
  let mounts;
  try {
    mounts = await openVibeSystemMounts(closure.mountPaths, home);
    const args = vibeSandboxArgs({ closureRoot: closure.root, pythonRoot: closure.pythonRoot,
      systemMounts: closure.mountPaths, pinnedSystemMounts: mounts.paths,
      siteDirectories: closure.siteDirectories, interpreterLinks: closure.interpreterLinks, command });
    stdout = await new Promise((resolve, reject) => {
      const child = spawn(bwrap, args, { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        stdio: ['ignore', 'pipe', 'ignore', ...mounts.fds] });
      let result = '', oversized = false;
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      child.stdout.on('data', chunk => { result += chunk; if (Buffer.byteLength(result) > 16 * 1024) { oversized = true; child.kill('SIGKILL'); } });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); if (code === 0 && !oversized) resolve(result); else reject(Error('probe failed')); });
    });
  } catch {
    throw Error('VIBE_CONFINEMENT_UNVERIFIED');
  } finally { await mounts?.close(); }
  try { return normalizeVibeEffortCapabilities(JSON.parse(stdout)); }
  catch { throw Error('VIBE_EFFORT_CAPABILITIES_UNAVAILABLE'); }
}

// Keep the live catalog bound to the selected runtime and credential.
export function validateVibeCatalogSnapshot(snapshot, proof = {}) {
  const timestamp = typeof snapshot?.observedAt === 'string' ? Date.parse(snapshot.observedAt) : NaN;
  if (!isObject(snapshot) || snapshot.schema !== VIBE_CATALOG_SCHEMA ||
      snapshot.source !== 'vibe-account-catalog' ||
      snapshot.runtimeDigest !== proof.runtimeDigest ||
      snapshot.accountBindingDigest !== proof.accountBindingDigest ||
      !HASH.test(snapshot.runtimeDigest ?? '') || !HASH.test(snapshot.accountBindingDigest ?? '') ||
      !Number.isSafeInteger(timestamp) || !Array.isArray(snapshot.payload?.models) ||
      snapshot.payload.models.length > MAX_CATALOG_MODELS) {
    throw Error('VIBE_CATALOG_UNAVAILABLE');
  }
  return snapshot;
}

// Parse only the current Vibe session's cache entry. This helper validates a
// supplied value; production provenance comes from the live namespace and the
// private credential projection held by createVibeRuntime.
export function extractVibeSessionCatalog(cache, { matchesCredentialKey, runtimeDigest,
  accountBindingDigest, startedAt, now = Date.now() } = {}) {
  if (!isObject(cache) || typeof matchesCredentialKey !== 'function' ||
      !HASH.test(runtimeDigest ?? '') || !HASH.test(accountBindingDigest ?? '') ||
      !Number.isSafeInteger(startedAt) || !Number.isSafeInteger(now)) throw Error('VIBE_CATALOG_INVALID');
  const keys = Object.keys(cache);
  if (keys.length !== 1 || !/^[a-f0-9]{32}$/u.test(keys[0]) || !matchesCredentialKey(keys[0])) {
    throw Error('VIBE_CATALOG_ACCOUNT_MISMATCH');
  }
  const entry = cache[keys[0]], milliseconds = entry?.stored_at_timestamp * 1000;
  if (!isObject(entry) || !Number.isSafeInteger(entry.stored_at_timestamp) ||
      !Number.isSafeInteger(milliseconds) || milliseconds < Math.floor(startedAt / 1000) * 1000 ||
      milliseconds > now || now - milliseconds >= VIBE_CATALOG_MAX_AGE_MS ||
      !isObject(entry.payload) || !Array.isArray(entry.payload.models) ||
      entry.payload.models.length > MAX_CATALOG_MODELS) throw Error('VIBE_CATALOG_INVALID');
  return { schema: VIBE_CATALOG_SCHEMA, source: 'vibe-account-catalog', runtimeDigest,
    accountBindingDigest, observedAt: new Date(milliseconds).toISOString(), payload: entry.payload };
}

async function vibeProcessIdentity(pid) {
  const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
  const close = raw.lastIndexOf(')');
  if (close < 0 || Number(raw.slice(0, raw.indexOf('(')).trim()) !== pid) throw Error('VIBE_SCOPE_UNVERIFIED');
  const fields = raw.slice(close + 1).trim().split(/\s+/u);
  const parentPid = Number(fields[1]), groupId = Number(fields[2]), startTicks = Number(fields[19]);
  if (fields.length < 20 || ![parentPid, groupId, startTicks].every(Number.isSafeInteger) || startTicks < 1) {
    throw Error('VIBE_SCOPE_UNVERIFIED');
  }
  return { state: fields[0], parentPid, groupId, startTicks };
}

function vibeProcessRestrictions(status) {
  const namespacePids = status.match(/^NSpid:[ \t]*([0-9 \t]+)$/mu)?.[1].trim().split(/\s+/u).map(Number);
  const uid = Number(status.match(/^Uid:[ \t]*(\d+)/mu)?.[1]);
  const permitted = status.match(/^CapPrm:[ \t]*([0-9a-f]+)$/mu)?.[1];
  const noNewPrivileges = status.match(/^NoNewPrivs:[ \t]*([01])$/mu)?.[1] === '1';
  if (!namespacePids?.length || namespacePids.some(value => !Number.isSafeInteger(value) || value < 1) ||
      !Number.isSafeInteger(uid) || !permitted) throw Error('VIBE_SCOPE_UNVERIFIED');
  return { namespacePids, uid, canAdministerNamespaces: (BigInt(`0x${permitted}`) & (1n << 21n)) !== 0n,
    noNewPrivileges };
}

// Capture the actual bwrap namespace init while it is alive. The host-created
// transport and kernel observations, not an adapter-supplied result, own this
// binding. Vibe launches with user-namespace creation disabled, and its initial
// workload must be unable to create a nested PID namespace or gain that power.
export async function captureVibeNamespace({ transport, coreDir, bwrap = '/usr/bin/bwrap' } = {}) {
  requireAbsolute(coreDir, 'Vibe core directory');
  const { StdioJsonRpcTransport } = await import(pathToFileURL(path.join(coreDir, 'stdio-transport.mjs')).href);
  const { bwrapGrammarOrNull } = await import(pathToFileURL(path.join(coreDir, 'bubblewrap-argv.mjs')).href);
  if (!(transport instanceof StdioJsonRpcTransport) || !transport.hasExactLiveIdentity() ||
      transport.identity?.executable !== bwrap) throw Error('VIBE_SCOPE_UNVERIFIED');
  const command = (await readFile(`/proc/${transport.identity.pid}/cmdline`)).toString('utf8').split('\0');
  // The live bubblewrap argv: only its options count, never a value or a command argument.
  const liveGrammar = bwrapGrammarOrNull(command.slice(1));
  if (liveGrammar === null || liveGrammar.separator < 0) throw Error('VIBE_SCOPE_UNVERIFIED');
  if (['--unshare-user', '--disable-userns', '--unshare-pid', '--die-with-parent']
    .some(flag => liveGrammar.options.filter(option => option.flag === flag).length !== 1)) throw Error('VIBE_SCOPE_UNVERIFIED');
  const info = await transport.readBubblewrapInfo();
  const namespace = `pid:[${info.pidNamespace}]`;
  const [init, initStatus, actualNamespace, hostNamespace] = await Promise.all([
    vibeProcessIdentity(info.childPid), readFile(`/proc/${info.childPid}/status`, 'utf8'),
    readlink(`/proc/${info.childPid}/ns/pid`), readlink('/proc/self/ns/pid'),
  ]);
  const initRestrictions = vibeProcessRestrictions(initStatus);
  if (init.parentPid !== transport.identity.pid || init.groupId !== transport.identity.processGroupId ||
      initRestrictions.uid !== process.getuid() || initRestrictions.namespacePids.at(-1) !== 1 ||
      actualNamespace !== namespace || namespace === hostNamespace) throw Error('VIBE_SCOPE_UNVERIFIED');

  const deadline = performance.now() + 1_000;
  let workloadVerified = false;
  while (performance.now() < deadline && !workloadVerified) {
    const children = (await readFile(`/proc/${info.childPid}/task/${info.childPid}/children`, 'utf8'))
      .trim().split(/\s+/u).filter(Boolean).map(Number);
    if (children.length) {
      try {
        for (const pid of children) {
          const [status, childNamespace] = await Promise.all([
            readFile(`/proc/${pid}/status`, 'utf8'), readlink(`/proc/${pid}/ns/pid`),
          ]);
          const restrictions = vibeProcessRestrictions(status);
          if (childNamespace !== namespace || restrictions.uid !== process.getuid() ||
              restrictions.canAdministerNamespaces || !restrictions.noNewPrivileges) throw Error('VIBE_SCOPE_UNVERIFIED');
        }
        workloadVerified = true;
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') throw error;
      }
    }
    if (!workloadVerified) await new Promise(resolve => setTimeout(resolve, 10));
  }
  const current = await vibeProcessIdentity(info.childPid);
  if (!workloadVerified || current.startTicks !== init.startTicks || current.parentPid !== init.parentPid ||
      current.groupId !== init.groupId || !transport.hasExactLiveIdentity()) throw Error('VIBE_SCOPE_UNVERIFIED');
  vibeNamespaces.set(transport, Object.freeze({ initPid: info.childPid, startTicks: init.startTicks, namespace }));
  return Object.freeze({ namespaceBound: true });
}

// Read a catalog only while the namespace registered by captureVibeNamespace
// is still live. The runtime owns the credential binding for production.
export async function readLiveVibeSessionCatalog({ transport, matchesCredentialKey, runtimeDigest,
  accountBindingDigest, startedAt } = {}) {
  const scope = transport && vibeNamespaces.get(transport);
  if (!scope || typeof matchesCredentialKey !== 'function') throw Error('VIBE_CATALOG_SESSION_UNAVAILABLE');
  const assertLive = async () => {
    if (!transport.hasExactLiveIdentity()) throw Error('VIBE_CATALOG_SESSION_UNAVAILABLE');
    const init = await vibeProcessIdentity(scope.initPid);
    if (init.startTicks !== scope.startTicks || ['Z', 'X', 'x'].includes(init.state) ||
        await readlink(`/proc/${scope.initPid}/ns/pid`) !== scope.namespace) {
      throw Error('VIBE_CATALOG_SESSION_UNAVAILABLE');
    }
  };
  const deadline = performance.now() + CATALOG_WAIT_MS;
  while (performance.now() < deadline) {
    await assertLive();
    const read = await readBoundedJson(`/proc/${scope.initPid}/root/sandbox-home/.vibe/model_catalog_cache.json`,
      MAX_CATALOG_BYTES, 'VIBE_CATALOG_INVALID', SESSION_CATALOG_FILE);
    if (read !== null) {
      const snapshot = extractVibeSessionCatalog(read.value, {
        matchesCredentialKey, runtimeDigest, accountBindingDigest, startedAt,
      });
      await assertLive();
      return snapshot;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(150, Math.max(1, deadline - performance.now()))));
  }
  throw Error('VIBE_CATALOG_UNAVAILABLE');
}

async function vibeNamespaceEmpty(scope) {
  try {
    const current = await vibeProcessIdentity(scope.initPid);
    if (current.startTicks === scope.startTicks && !['Z', 'X'].includes(current.state)) return false;
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') return false;
  }
  const selfStatus = await readFile('/proc/self/status', 'utf8');
  const selfRoot = selfStatus.match(/^NSpid:[ \t]*([0-9]+)[ \t]*$/mu)?.[1] === String(process.pid);
  for (const name of await readdir('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      if (await readlink(`/proc/${name}/ns/pid`) === scope.namespace) return false;
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ESRCH') continue;
      if (error?.code === 'EACCES' || error?.code === 'EPERM') {
        try {
          if ((await stat(`/proc/${name}`)).uid !== process.getuid()) continue;
          // A process keeps the PID namespace it was started in, so one older than
          // this sandbox's first process (another app's own sandbox) is not in it.
          if ((await vibeProcessIdentity(Number(name))).startTicks < scope.startTicks) continue;
          const status = await readFile(`/proc/${name}/status`, 'utf8');
          if (selfRoot && status.match(/^NSpid:[ \t]*([0-9]+)[ \t]*$/mu)?.[1] === name) continue;
        } catch (inspectionError) {
          if (inspectionError?.code === 'ENOENT' || inspectionError?.code === 'ESRCH') continue;
        }
      }
      return false;
    }
  }
  return true;
}

// A closed bridge does not prove the whole descendant scope is empty. Keep the
// process-group result and the bridge cleanup as separate observations.
function normalizeVibeReapResult(result, { runRoot = null, networkCleanup = null, namespaceEmpty = false,
  credentialRemoved = true, sessionHome = null, sessionHomeRetained = false } = {}) {
  const remainingMembers = Number.isSafeInteger(result?.remainingMembers) && result.remainingMembers >= 0
    ? result.remainingMembers : null;
  const groupStatus = result?.status === 'CONFIRMED_EMPTY' && remainingMembers === 0
    ? 'CONFIRMED_EMPTY'
    : result?.status === 'UNPROVEN' ? 'UNPROVEN' : 'UNCONFIRMED';
  const rootRemoved = (runRoot === null || networkCleanup?.rootRemoved === true) && credentialRemoved;
  const networkClosed = runRoot === null ? null : networkCleanup?.closed === true &&
    networkCleanup?.socketRemoved === true;
  return Object.freeze({
    status: groupStatus === 'CONFIRMED_EMPTY' && namespaceEmpty && rootRemoved && networkClosed !== false
      ? 'CONFIRMED_EMPTY' : groupStatus === 'CONFIRMED_EMPTY' ? 'UNPROVEN' : groupStatus,
    groupStatus,
    namespaceEmpty,
    credentialRemoved,
    runRootRemoved: rootRemoved,
    networkClosed,
    remainingMembers,
    escalated: result?.escalated === true,
    terminationSignal: typeof result?.terminationSignal === 'string' ? result.terminationSignal : null,
    designedStopSignal: typeof result?.designedStopSignal === 'string' ? result.designedStopSignal : null,
    sessionHomeRetained: sessionHome == null ? false : sessionHomeRetained === true,
    ...(sessionHome ? { sessionHome } : {}),
  });
}

// Track a transport before readiness or mount attestation can fail. The
// wrapper records bridge cleanup alongside the transport result. Unknown
// stronger-scope fields are discarded rather than propagated.
export function trackVibeTransport({ transport, transports, runRoot = null, cleanupNetwork = null,
  cleanupCredential = null, sessionHome = null } = {}) {
  if (transport === null || typeof transport !== 'object' || typeof transport.reap !== 'function') {
    throw new TypeError('VIBE_TRANSPORT_REAP_REQUIRED');
  }
  if (!(transports instanceof Set)) throw new TypeError('VIBE_TRANSPORT_SET_REQUIRED');
  if (cleanupNetwork !== null && typeof cleanupNetwork !== 'function') {
    throw new TypeError('VIBE_NETWORK_CLEANUP_REQUIRED');
  }
  if (cleanupCredential !== null && typeof cleanupCredential !== 'function') {
    throw new TypeError('VIBE_CREDENTIAL_CLEANUP_REQUIRED');
  }
  transports.add(transport);
  if (!trackedVibeTransports.has(transport)) {
    const originalReap = transport.reap.bind(transport);
    transport.reap = async (...args) => {
      let result = null;
      try { result = await originalReap(...args); } catch {}
      let networkCleanup = null;
      try { if (cleanupNetwork) networkCleanup = await cleanupNetwork(); } catch {}
      let namespaceEmpty = false;
      try {
        const scope = vibeNamespaces.get(transport);
        if (scope) namespaceEmpty = await vibeNamespaceEmpty(scope);
      } catch {}
      let credentialRemoved = cleanupCredential === null;
      if (cleanupCredential && result?.status === 'CONFIRMED_EMPTY' && result.remainingMembers === 0 && namespaceEmpty) {
        try { credentialRemoved = await cleanupCredential() === true; } catch {}
      }
      let sessionHomeRetained = false;
      if (typeof sessionHome === 'string' && path.isAbsolute(sessionHome)) {
        try {
          const durable = await lstat(sessionHome);
          sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
        } catch { sessionHomeRetained = false; }
      }
      const normalized = normalizeVibeReapResult(result, { runRoot, networkCleanup, namespaceEmpty, credentialRemoved, sessionHome, sessionHomeRetained });
      if (args[0]?.retainOnConfirmed !== true && normalized.status === 'CONFIRMED_EMPTY' &&
          normalized.runRootRemoved === true) transports.delete(transport);
      return normalized;
    };
    trackedVibeTransports.add(transport);
  }
  return transport;
}

// Bound both pending launches and transport reaps by one deadline. A timed-out
// reap never removes its transport: a later CONFIRMED_EMPTY result must remain
// visible to the next reconciliation instead of making this shutdown look empty.
export async function settleVibeShutdown({ pendingLaunches, transports, reapTransport, deadlineMs = 30_000 } = {}) {
  if (!(pendingLaunches instanceof Set) || !(transports instanceof Set) || typeof reapTransport !== 'function') {
    throw new TypeError('VIBE_SHUTDOWN_STATE_REQUIRED');
  }
  const deadline = performance.now() + Math.max(1000,
    Math.min(Number.isFinite(deadlineMs) ? deadlineMs : 30_000, 60_000));
  const wait = async (promise) => {
    const remaining = Math.max(0, deadline - performance.now());
    if (remaining === 0) return false;
    let timer;
    const result = await Promise.race([
      Promise.resolve(promise).then(() => true, () => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), remaining); }),
    ]);
    clearTimeout(timer);
    return result;
  };

  const pending = [...pendingLaunches];
  const pendingSettled = pending.length === 0 || await wait(Promise.allSettled(pending));
  const attempts = [...transports].map(transport => ({
    transport,
    attempt: Promise.resolve().then(() => reapTransport(transport, { removeOnConfirmed: false })),
  }));
  const reapSettled = await Promise.all(attempts.map(({ attempt }) => wait(attempt)));
  const results = [];
  for (let index = 0; index < attempts.length; index += 1) {
    if (!reapSettled[index]) {
      results.push(Object.freeze({ status: 'TIMED_OUT', runRootRemoved: false }));
      continue;
    }
    try {
      const result = await attempts[index].attempt;
      if (result?.status === 'CONFIRMED_EMPTY' && result.runRootRemoved === true) {
        transports.delete(attempts[index].transport);
      }
      results.push(result);
    } catch {
      results.push(Object.freeze({ status: 'UNCONFIRMED', runRootRemoved: false }));
    }
  }
  const confirmedEmpty = pendingSettled && pendingLaunches.size === 0 && transports.size === 0 &&
    results.every(result => result?.status === 'CONFIRMED_EMPTY' && result.runRootRemoved === true);
  return {
    confirmedEmpty,
    unreconciledTransportCount: transports.size,
    pendingLaunchCount: pendingSettled ? pendingLaunches.size : Math.max(pending.length, pendingLaunches.size),
    pendingLaunchTimedOut: !pendingSettled,
  };
}

export function createVibeRuntime({ featureDir, coreDir = path.join(featureDir, 'acp'),
  home = os.homedir(), env = process.env } = {}) {
  requireAbsolute(featureDir, 'Vibe feature directory');
  requireAbsolute(coreDir, 'Vibe core directory');
  requireAbsolute(home, 'Vibe home directory');
  const transports = new Set();
  const pendingLaunches = new Set();
  const sessionCatalogBindings = new WeakMap();
  // A failed pre-spawn cleanup can be retried. Once spawn is attempted, an
  // unbound credential stays held until its process lifetime is established.
  const orphanCredentials = new Map();
  let cached = null;
  let checkedAt = 0;
  let verification = null;
  let credentialObservation = null;
  let cachedCatalog = null;
  let cachedCatalogObservation = null;
  let closing = false;
  const sameCredentialObservation = (left, right) => left !== null && right !== null &&
    ['accountBindingDigest', 'source', 'binding', 'runtimeDigest']
      .every(key => left[key] === right[key]);

  const ready = proof => proof?.eligible === true;

  function remember(proof) {
    if (!ready(proof)) { credentialObservation = null; cachedCatalog = null; cachedCatalogObservation = null; }
    cached = proof;
    checkedAt = Date.now();
    return proof;
  }

  async function verifyNow() {
    let sourceDigest;
    try { sourceDigest = await vibeSourceDigest({ featureDir, coreDir }); }
    catch { return remember(heldProof('VIBE_SOURCE_IDENTITY_INVALID')); }

    let closure;
    try { closure = await inspectSystemVibe({ home, env }); }
    catch (error) {
      return remember(heldProof(error?.message || 'VIBE_RUNTIME_UNAVAILABLE', { sourceDigest }));
    }

    let bwrap, bwrapSha256;
    try { bwrap = await resolveSystemExecutable('bwrap', { home, env }); bwrapSha256 = await bwrapIdentity(bwrap); }
    catch { return remember(heldProof('VIBE_BWRAP_INVALID', { sourceDigest, prerequisitesVerified: true,
      runtimeIdentityVerified: false, closure })); }

    let socat, socatSha256;
    try {
      try { socat = await resolveSystemExecutable('socat', { home, env }); }
      catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
      socatSha256 = await socatIdentity(socat);
    }
    catch { return remember(heldProof('VIBE_SOCAT_INVALID', { sourceDigest, closure, bwrapSha256,
      prerequisitesVerified: true, runtimeIdentityVerified: false })); }

    let runtimeDigest;
    try { runtimeDigest = vibeRuntimeDigest({ closure, bwrapSha256, socatSha256, sourceDigest }); }
    catch { return remember(heldProof('VIBE_RUNTIME_IDENTITY_INVALID', { sourceDigest, closure, bwrapSha256,
      prerequisitesVerified: true, runtimeIdentityVerified: false })); }

    // Select an available owner credential without contacting a provider.
    // Only its private binding is retained; the temporary projection is removed.
    let credentialBinding = null;
    for (const source of VIBE_CREDENTIAL_SOURCES) {
      try {
        const observed = await projectVibeObservationCredential({ home, closureRoot: closure.root, source,
          oidcEnabled: /^(?:1|true)$/iu.test(process.env.VIBE_CLI_OIDC_ENABLED ?? ''),
          busAddress: process.env.DBUS_SESSION_BUS_ADDRESS || null,
          runtimeDir: process.env.XDG_RUNTIME_DIR || null });
        orphanCredentials.set(observed.projection, true);
        if (!await observed.projection.close()) throw Error('VIBE_CREDENTIAL_CLEANUP_UNCONFIRMED');
        orphanCredentials.delete(observed.projection);
        credentialBinding = { source, binding: observed.credentialBindingDigest };
        break;
      } catch (error) {
        if (error?.message !== 'VIBE_CREDENTIAL_NOT_CONFIGURED') {
          return remember(heldProof(error?.message || 'VIBE_CREDENTIAL_UNAVAILABLE', {
            sourceDigest, runtimeDigest, closure, bwrapSha256, prerequisitesVerified: true,
            runtimeIdentityVerified: true }));
        }
      }
    }
    if (!credentialBinding) return remember(heldProof('VIBE_CREDENTIAL_NOT_CONFIGURED', {
      sourceDigest, runtimeDigest, closure, bwrapSha256, prerequisitesVerified: true,
      runtimeIdentityVerified: true }));
    const accountBindingDigest = vibeCredentialAccountBinding({ source: credentialBinding.source,
      credentialBindingDigest: credentialBinding.binding });

    let effortCapabilities;
    try { effortCapabilities = await probeVibeConfinement(closure, home, bwrap); }
    catch (error) {
      return remember(heldProof(error?.message || 'VIBE_CONFINEMENT_UNVERIFIED', {
        sourceDigest, runtimeDigest, closure, bwrapSha256, prerequisitesVerified: true,
        runtimeIdentityVerified: true, accountBindingDigest,
      }));
    }

    credentialObservation = Object.freeze({ accountBindingDigest, ...credentialBinding, runtimeDigest });
    return remember(Object.freeze({
      eligible: true, prerequisitesVerified: true, runtimeIdentityVerified: true,
      confinementVerified: true, cliVersion: closure.version, runtimeDigest, sourceDigest,
      platform: closure.nativeArchitecture, closureSha256: closure.sha256,
      closureRoot: closure.root, pythonRoot: closure.pythonRoot, entry: closure.entry,
      systemMounts: closure.mountPaths, siteDirectories: closure.siteDirectories, interpreterLinks: closure.interpreterLinks,
      effortCapabilities,
      bwrap, socat, bwrapSha256, socatSha256, accountBindingDigest,
      runtimeRevision: runtimeDigest, reason: null,
    }));
  }

  async function verifyRuntime({ fresh = false } = {}) {
    if (closing) return heldProof('VIBE_RUNTIME_CLOSING');
    if (!fresh && cached !== null && Date.now() - checkedAt < VERIFICATION_TTL_MS) return cached;
    if (verification !== null) return verification;
    const job = verifyNow();
    verification = job;
    try { return await job; }
    finally { if (verification === job) verification = null; }
  }

  async function readCatalog() {
    const proof = await verifyRuntime({ fresh: false });
    if (!ready(proof)) throw Error(proof.reason);
    if (cachedCatalog === null || !sameCredentialObservation(cachedCatalogObservation, credentialObservation)) {
      throw Error('VIBE_CATALOG_UNAVAILABLE');
    }
    return validateVibeCatalogSnapshot(structuredClone(cachedCatalog), proof);
  }

  async function observeSessionCatalog({ transport } = {}) {
    const binding = transport && sessionCatalogBindings.get(transport);
    if (!binding || closing) throw Error('VIBE_CATALOG_SESSION_UNAVAILABLE');
    const proof = await verifyRuntime({ fresh: false });
    if (!ready(proof) || !sameCredentialObservation(binding.observation, credentialObservation)) {
      throw Error('VIBE_CREDENTIAL_BINDING_CHANGED');
    }
    const snapshot = await readLiveVibeSessionCatalog({ transport,
      matchesCredentialKey: binding.credential.matchesCatalogCacheKey,
      runtimeDigest: proof.runtimeDigest, accountBindingDigest: proof.accountBindingDigest,
      startedAt: binding.startedAt });
    if (closing || !sameCredentialObservation(binding.observation, credentialObservation)) {
      throw Error('VIBE_CREDENTIAL_BINDING_CHANGED');
    }
    cachedCatalog = snapshot;
    cachedCatalogObservation = binding.observation;
    return { observed: true };
  }

  async function confirmSessionAccount({ transport, core, jobId } = {}) {
    const binding = transport && sessionCatalogBindings.get(transport);
    if (!binding || closing) throw Error('VIBE_ACCOUNT_OBSERVER_UNAVAILABLE');
    const { AcpControlCore } = await import(pathToFileURL(path.join(coreDir, 'core.mjs')).href);
    if (!AcpControlCore.ownsTransport(core, transport) || !transport.hasExactLiveIdentity()) {
      throw Error('VIBE_ACCOUNT_OBSERVER_UNAVAILABLE');
    }
    const proof = await verifyRuntime({ fresh: false });
    if (!ready(proof) || !sameCredentialObservation(binding.observation, credentialObservation)) {
      throw Error('VIBE_CREDENTIAL_BINDING_CHANGED');
    }
    const observed = await observeVibeSessionAccount({ core, jobId, credentialSource: binding.observation.source,
      credentialBindingDigest: binding.observation.binding });
    if (closing || !transport.hasExactLiveIdentity() ||
        !sameCredentialObservation(binding.observation, credentialObservation)) {
      throw Error('VIBE_CREDENTIAL_BINDING_CHANGED');
    }
    if (!HASH.test(observed.accountBindingDigest ?? '')) throw Error('VIBE_ACCOUNT_OBSERVER_UNAVAILABLE');
    return { confirmed: true };
  }

  async function reapTransport(transport, { removeOnConfirmed = true } = {}) {
    try {
      const result = await transport.reap({ allowEscalated: true, retainOnConfirmed: !removeOnConfirmed });
      if (removeOnConfirmed && result?.status === 'CONFIRMED_EMPTY' && result.runRootRemoved === true) {
        transports.delete(transport);
      }
      return result;
    } catch {
      return normalizeVibeReapResult(null);
    }
  }

  async function launch(options) {
    if (closing) throw Error('VIBE_RUNTIME_CLOSING');
    if (options?.diagnostics != null && (typeof options.projectRoot !== 'string' || !path.isAbsolute(options.projectRoot))) {
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    }
    const writable = options?.targetMode === 'isolated-worktree' &&
      options.worktree?.lifecycleState === 'active' &&
      typeof options.target === 'string' && path.isAbsolute(options.target) &&
      options.target === options.worktree.path;
    if (!(options?.targetMode === 'read-only' && options.target === READ_ONLY_TARGET) && !writable) {
      throw Error('VIBE_TARGET_MODE_UNSUPPORTED');
    }
    if (writable) {
      if (!path.isAbsolute(options.projectRoot ?? '') || options.worktree.sourcePath !== options.projectRoot ||
          typeof options.childId !== 'string' || !options.childId) throw Error('VIBE_WORKTREE_TARGET_INVALID');
      await verifyRecordedCheckout({ rootDir: path.join(options.projectRoot, 'tmp'), childId: options.childId,
        creatorChildId: options.worktree.creatorChildId ?? options.childId,
        sourcePath: options.worktree.sourcePath, sourceBranch: options.worktree.sourceBranch,
        baseHead: options.worktree.baseHead, branch: options.worktree.branch, worktreePath: options.worktree.path,
        expectedRootIdentity: options.worktree.rootIdentity ?? null,
        expectedGitIdentity: options.worktree.gitIdentity ?? null,
        expectedObjectsIdentity: options.worktree.objectsIdentity ?? null,
        ...scopedCustodyFields(options.worktree) });
    }
    const proof = await verifyRuntime({ fresh: true });
    if (!ready(proof)) throw Error(proof.reason);
    const observedCredential = credentialObservation;
    if (!observedCredential || observedCredential.accountBindingDigest !== proof.accountBindingDigest ||
        observedCredential.runtimeDigest !== proof.runtimeDigest) {
      throw Error('VIBE_CREDENTIAL_BINDING_REQUIRED');
    }
    if (closing) throw Error('VIBE_RUNTIME_CLOSING');
    const projectRoot = writable ? await validateProjectRoot(options.target)
      : options?.projectRoot == null ? null : await validateProjectRoot(options.projectRoot);
    if (closing) throw Error('VIBE_RUNTIME_CLOSING');
    const [{ StdioJsonRpcTransport }, { createProjectToolsTransport }] = await Promise.all([
      import(pathToFileURL(path.join(coreDir, 'stdio-transport.mjs')).href),
      import(pathToFileURL(path.join(coreDir, 'project-tools-transport.mjs')).href),
    ]);
    if (closing) throw Error('VIBE_RUNTIME_CLOSING');
    let transport = null;
    let bridge = null;
    let credential = null;
    let ownerMcp = null;
    // Durable per-child home: resolve before any launch directory exists.
    // Launches without a childId stay fully ephemeral; a resume reuses the
    // prior child's home via priorChildId.
    const durableSessionHome = options?.sessionHome != null
      ? (typeof options.sessionHome === 'string' && path.isAbsolute(options.sessionHome)
          ? await prepareVibeSessionHomeAt(home, options.sessionHome)
          : (() => { throw Error('VIBE_SESSION_HOME_INVALID'); })())
      : options?.priorChildId != null
        ? (await prepareVibeSessionHome(home, options.priorChildId))
        : options?.childId == null ? null : (await prepareVibeSessionHome(home, options.childId));
    try {
      credential = await projectVibeCredential({ home, closureRoot: proof.closureRoot,
        source: observedCredential.source, expectedBinding: observedCredential.binding,
        oidcEnabled: /^(?:1|true)$/iu.test(process.env.VIBE_CLI_OIDC_ENABLED ?? ''),
        busAddress: process.env.DBUS_SESSION_BUS_ADDRESS || null,
        runtimeDir: process.env.XDG_RUNTIME_DIR || null });
      orphanCredentials.set(credential, true);
      if (closing) throw Error('VIBE_RUNTIME_CLOSING');
      if (!sameCredentialObservation(credentialObservation, observedCredential)) throw Error('VIBE_CREDENTIAL_BINDING_CHANGED');
      bridge = await startVibeNetworkBridge();
      if (closing) throw Error('VIBE_RUNTIME_CLOSING');
      if (!sameCredentialObservation(credentialObservation, observedCredential)) throw Error('VIBE_CREDENTIAL_BINDING_CHANGED');
      orphanCredentials.set(credential, false);
      if (options.selection?.toolNetworkDisabled !== true && projectRoot !== null && options.childId != null) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
          path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env: process.env,
          home,
          childId: options.childId,
          route: 'vibe',
          targetMode: options.targetMode,
          target: projectRoot,
          bwrap: proof.bwrap,
        });
      }
      if (await bwrapIdentity(proof.bwrap) !== proof.bwrapSha256 || await socatIdentity(proof.socat) !== proof.socatSha256)
        throw Error('VIBE_SANDBOX_HELPERS_CHANGED');
      const mounts = await openVibeSystemMounts(proof.systemMounts, home);
      const startedAt = Date.now();
      try { transport = await createProjectToolsTransport(StdioJsonRpcTransport, {
        command: proof.bwrap,
        args: vibeSandboxArgs({ closureRoot: proof.closureRoot, pythonRoot: proof.pythonRoot,
          systemMounts: proof.systemMounts, pinnedSystemMounts: mounts.paths,
          siteDirectories: proof.siteDirectories, interpreterLinks: proof.interpreterLinks,
          projectRoot, targetMode: options.targetMode,
          target: options.target, worktree: options.worktree, bridgeRoot: bridge.root, credentialFile: credential.file,
          command: vibeNetworkCommand(proof.entry, { discovery: options.discovery }),
          sessionHome: durableSessionHome, socat: proof.socat }),
        cwd: proof.closureRoot,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        expectedExecutables: [proof.bwrap],
        readOnlyMountFds: mounts.fds, readOnlyMountTargets: mounts.paths,
        captureBubblewrapInfo: true,
        maxFrameBytes: 1024 * 1024,
      }, {
        enabled: projectRoot !== null,
        diagnostics: options.diagnostics ?? null,
        ownerMcp,
        toolNetworkDisabled: options.selection?.toolNetworkDisabled === true && options.projectRoot != null,
      }); } finally { await mounts.close(); }
      trackVibeTransport({ transport, transports, runRoot: bridge.root, cleanupNetwork: bridge.close,
        cleanupCredential: credential.close, sessionHome: durableSessionHome });
      orphanCredentials.delete(credential);
      await transport.ready();
      await captureVibeNamespace({ transport, coreDir, bwrap: proof.bwrap });
      if (projectRoot !== null) {
        await attestProjectMount(transport.identity?.pid, projectRoot, { writable });
      }
      if (closing) throw Error('VIBE_RUNTIME_CLOSING');
      if (!sameCredentialObservation(credentialObservation, observedCredential)) throw Error('VIBE_CREDENTIAL_BINDING_CHANGED');
      sessionCatalogBindings.set(transport, { credential, observation: observedCredential, startedAt });
      // This records the configured connection path, not a live provider test.
      return Object.freeze({
        confined: true,
        ...(durableSessionHome ? { sessionHome: durableSessionHome } : {}),
        readOnlyMountVerified: !writable && (projectRoot === null ? proof.confinementVerified === true : true),
        isolatedWorktreeMountVerified: writable,
        transport,
        runtimeRevision: proof.runtimeRevision,
        sandboxPolicy: writable ? 'vibe-isolated-worktree-confined-proxy-v1' : 'vibe-readonly-confined-proxy-v1',
        sandboxNetworkAccess: 'mistral-proxy-configured-not-live-tested',
      });
    } catch (error) {
      if (credential === null && error?.credentialCleanup) {
        credential = error.credentialCleanup;
        orphanCredentials.set(credential, true);
      }
      if (transport !== null) {
        const cleanup = await reapTransport(transport);
        if (error !== null && typeof error === 'object') error.startupCleanup = cleanup;
      } else {
        try { await ownerMcp?.close(); } catch {}
        let network = null, credentialRemoved = credential === null;
        try { if (bridge !== null) network = await bridge.close(); } catch {}
        try {
          if (credential !== null && orphanCredentials.get(credential) === true) {
            credentialRemoved = await credential.close();
            if (credentialRemoved) orphanCredentials.delete(credential);
          }
        } catch {}
        if (error !== null && typeof error === 'object') error.startupCleanup = { network, credentialRemoved };
      }
      throw error;
    }
  }

  async function createConfinedTransport(options = {}) {
    const operation = launch(options);
    pendingLaunches.add(operation);
    try { return await operation; }
    finally { pendingLaunches.delete(operation); }
  }

  async function shutdown({ deadlineMs = 30_000 } = {}) {
    closing = true;
    const result = await settleVibeShutdown({ pendingLaunches, transports, reapTransport, deadlineMs });
    for (const [credential, safeToClose] of orphanCredentials) {
      try { if (safeToClose && await credential.close()) orphanCredentials.delete(credential); } catch {}
    }
    return { ...result, confirmedEmpty: result.confirmedEmpty && orphanCredentials.size === 0,
      unreconciledCredentialCount: orphanCredentials.size };
  }


  return Object.freeze({ verifyRuntime, readCatalog, observeSessionCatalog, confirmSessionAccount,
    createConfinedTransport, shutdown });
}

import { createHash } from 'node:crypto';
import { prepareSessionHome } from './host-session-home.mjs';
import { mkdir, mkdtemp, readFile, realpath, lstat, rename, rm, writeFile, open } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { startMcodeBroker, probeMcodeProviderHealth, MCODE_MAX_OUTPUT_TOKENS } from './host-mcode-broker.mjs';
import { systemCodexAdapterTreeDigest } from './host-codex-system.mjs';
import { readMcodeCredential, readMcodeApiKey, classifyMcodeCredentialRotation, createMcodeCredentialGuard } from './host-mcode-credential.mjs';
import { createMcodePromptBudget } from './host-mcode-prompt-budget.mjs';
import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs, verifyCurrentCheckoutForLaunch } from './host-project-context.mjs';
import { assertSandboxRootExcludesHome, resolveSystemExecutable, systemFileDigest, TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';
import { mintTrustedHostRuntimeDescriptor } from './host-trusted-host-launch.mjs';
import { readMcodeOfficialModels, readMcodeXiaomiProfile, mcodeXiaomiGuestProvider } from './host-mcode-xiaomi.mjs';

export const MCODE_CLI_VERSION = TESTED_ACP_VERSIONS.mcode.cli;
const PORT = 38131;

// A turn boundary can land while the previous turn's last provider response
// is still draining. The traffic gets this long to settle before the host
// treats the boundary as a violation. Bounded: a turn that cannot settle
// must not stall the host indefinitely.
const PROMPT_QUIESCENCE_MS = 5000;

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Feature-source closure for the Mcode identity: every repository module this
// runtime loads, including the browser boundary reached through the dynamic
// project-tools load. The CLI/launch digests above stay as they are; this
// list binds the host side so runtimeRevision moves when it changes.
export const MCODE_SOURCE_FILES = Object.freeze([
  "browser-playwright.json", "child-task-journal.mjs", "host-browser-access.mjs",
  "host-codex-system.mjs", "host-deepseek-broker.mjs", "host-deepseek-custom-providers.mjs",
  "host-deepseek-upstream.mjs", "host-input-staging.mjs", "host-live-usage-companion.mjs",
  "host-mcode-broker.mjs", "host-mcode-credential.mjs", "host-mcode-prompt-budget.mjs",
  "host-mcode-runtime.mjs", "host-mcode-upstream.mjs", "host-mcode-xiaomi.mjs", "host-owner-mcp-broker.mjs",
  "host-owner-mcp-client.mjs", "host-owner-mcp-config.mjs", "host-project-context.mjs",
  "host-release-contracts.mjs", "host-session-home.mjs", "host-system-runtime.mjs",
  "host-trusted-host-access.mjs", "host-trusted-host-launch.mjs",
  "host-trusted-host-scopes.mjs", "host-usage-tokens.mjs",
  "host-writer-release-producer.mjs", "host-writer-release.mjs",
  "host-catalog-lease.mjs", "host-project-folder-launch.mjs", "host-project-folder.mjs",
]);
export const MCODE_CORE_FILES = Object.freeze([
  "browser-broker.mjs", "browser-cdp.mjs", "browser-confinement.mjs",
  "browser-page.mjs", "browser-playwright-child.mjs", "browser-playwright.mjs",
  "browser-proof.mjs", "bubblewrap-argv.mjs", "opencode-shell-broker.mjs",
  "pi-tree-digest.mjs", "project-tools-bundle.mjs", "project-tools-client.c",
  "project-tools-provision.mjs", "project-tools-research-transport.mjs",
  "project-tools.mjs", "stdio-transport.mjs",
]);

export async function collectMcodeSourceIdentity({ featureDir, coreDir }) {
  const hash = createHash('sha256');
  for (const name of MCODE_SOURCE_FILES) {
    hash.update(name + '\0' + await systemFileDigest(path.join(featureDir, name)) + '\0');
  }
  for (const name of MCODE_CORE_FILES) {
    // Staged installs carry core files under coreDir (feature/acp); the
    // repository layout keeps them under scripts/acp. Try the staged path
    // first and fall back to the repository path when running in-tree.
    let digest;
    try { digest = await systemFileDigest(path.join(coreDir, name)); }
    catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      digest = await systemFileDigest(path.resolve(featureDir, '../../scripts/acp', name));
    }
    hash.update(name + '\0' + digest + '\0');
  }
  return hash.digest('hex');
}

// Host-core classification (WP1-03 investigation, 2026-11-16): same static
// graph + import-time trace method as Qwen. All seven modules are proven
// not loaded; no computed import in the reachable graph resolves to them.
export const MCODE_HOST_CORE_CLASSIFICATION = Object.freeze({
  'host-child-task-service.mjs': 'proven-not-loaded',
  'host-workflow-readiness.mjs': 'proven-not-loaded',
  'host-send-intent.mjs': 'proven-not-loaded',
  'host-dispatch-ack.mjs': 'proven-not-loaded',
  'host-grant-changes.mjs': 'proven-not-loaded',
  'host-checkout-reuse.mjs': 'proven-not-loaded',
  'host-runtime.mjs': 'proven-not-loaded',
});

export function mcodeInstallPaths(home = os.homedir(), node = null, cliRoot = null) {
  return { cliRoot, node, bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat1',
    authHome: path.join(home, '.minimax/auth'),
    credential: path.join(home, '.minimax/auth/prod/en/mcode-public/auth.json') };
}

async function resolveMcodeVendorNode(releaseRoot) {
  const repair = 'Re-run the Mcode installer to repair this installation.';
  let pinned;
  try {
    const launcher = await open(path.join(releaseRoot, '.mcode-launcher'),
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const info = await launcher.stat();
      const bytes = Buffer.alloc(8192);
      if (!info.isFile() || !(info.mode & 0o111) || info.size >= bytes.length)
        throw Error('Invalid vendor launcher file');
      const { bytesRead } = await launcher.read(bytes);
      if (bytesRead !== info.size) throw Error('Vendor launcher changed while reading');
      const lines = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        .decode(bytes.subarray(0, bytesRead)).trimEnd().split('\n');
      // Recognize the installed launcher as data. Its root and exec must bind
      // the literal Node path to this release's CLI without evaluating shell.
      const [shebang, settings, root, assignment, guard, diagnostic, exit, end, exec] = lines;
      pinned = /^node='(\/[^'\x00-\x1f\x7f]*)'$/u.exec(assignment)?.[1];
      if (!pinned || path.basename(pinned) !== 'node' || lines.length !== 9 ||
          shebang !== '#!/bin/sh' || settings !== 'set -eu' ||
          root !== 'root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)' ||
          guard !== 'if [ ! -x "$node" ]; then' ||
          !/^  printf "%s\\n"(?: "(?:[^"\\`$]|\$node)*")+ >&2$/u.test(diagnostic) ||
          exit !== '  exit 127' || end !== 'fi' ||
          exec !== 'exec "$node" "$root/lib/node_modules/@minimax-ai/code/cli.js" "$@"')
        throw Error('Unsupported vendor launcher format');
    } finally { await launcher.close(); }
  } catch {
    throw Error(`Mcode vendor runtime launcher is missing or invalid. ${repair}`);
  }
  try {
    const node = await realpath(pinned);
    const info = await lstat(node);
    if (info.isFile() && (info.mode & 0o111)) return node;
  } catch { /* Report the same repair for an inaccessible runtime. */ }
  throw Error(`Mcode vendor-pinned Node runtime is missing or not executable. ${repair}`);
}

// Resolve the installed executable to its package, without retaining a copy.
// The vendor launcher selects a release through its current pointer; npm
// launchers resolve directly into the package tree.
export async function resolveMcodeSystemInstall(home = os.homedir(), env = process.env) {
  const command = await resolveSystemExecutable('mcode', { home, env });
  const vendorRoot = path.join(home, '.minimax-code');
  let cliRoot = null;
  let vendorReleaseRoot = null;
  if (command === path.join(vendorRoot, 'bin/mcode')) {
    const release = (await readFile(path.join(vendorRoot, 'current'), 'utf8')).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(release) || release === '..')
      throw Error('Mcode system release pointer is invalid');
    const releases = await realpath(path.join(vendorRoot, 'releases'));
    vendorReleaseRoot = path.join(releases, release);
    cliRoot = await realpath(path.join(vendorReleaseRoot, 'lib/node_modules/@minimax-ai/code'));
    if (!cliRoot.startsWith(vendorReleaseRoot + path.sep)) throw Error('Mcode system release escapes its install directory');
  } else {
    let current = path.dirname(command);
    for (let depth = 0; depth < 10 && current !== path.dirname(current); depth++, current = path.dirname(current)) {
      try {
        const pkg = JSON.parse(await readFile(path.join(current, 'package.json'), 'utf8'));
        if (pkg?.name === '@minimax-ai/code') { cliRoot = await realpath(current); break; }
      } catch { /* try the next parent */ }
    }
    if (!cliRoot || command !== path.join(cliRoot, 'cli.js')) throw Error('Mcode system installation layout is unsupported');
  }
  const packageFile = path.join(cliRoot, 'package.json');
  await assertSandboxRootExcludesHome(cliRoot, home, 'Mcode CLI');
  const pkg = JSON.parse(await readFile(packageFile, 'utf8'));
  if (pkg?.name !== '@minimax-ai/code') throw Error('Mcode system package is invalid');
  const node = vendorReleaseRoot ? await resolveMcodeVendorNode(vendorReleaseRoot) :
    await resolveSystemExecutable('node', { home, env });
  const bwrap = await resolveSystemExecutable('bwrap', { home, env });
  let socat;
  try { socat = await resolveSystemExecutable('socat', { home, env }); }
  catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
  return { ...mcodeInstallPaths(home, node, cliRoot), command, packageFile, bwrap, socat,
    cliVersion: typeof pkg.version === 'string' && pkg.version ? pkg.version : 'unknown' };
}

export function mcodeSessionHomesRoot(home = os.homedir(), env = process.env) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw Error('MCODE_SESSION_HOME_INVALID');
  {
    const explicit = env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === 'string' && explicit.trim().length) return path.join(explicit.trim(), 'session-homes');
    const xdg = env.XDG_STATE_HOME;
    if (typeof xdg === 'string' && xdg.trim().length) return path.join(xdg.trim(), 'codex-desktop/acp-child-tasks/session-homes');
    return path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes');
  }
}

const MCODE_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function mcodeSessionHomePath(home = os.homedir(), childId, env = process.env) {
  if (typeof childId !== 'string' || !MCODE_CHILD_ID.test(childId)) throw Error('MCODE_SESSION_HOME_INVALID');
  const root = mcodeSessionHomesRoot(home, env);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error('MCODE_SESSION_HOME_INVALID');
  return resolved;
}

export async function prepareMcodeSessionHome(home = os.homedir(), childId, env = process.env) {
  const sessionHome = mcodeSessionHomePath(home, childId, env);
  return prepareSessionHome(mcodeSessionHomesRoot(home, env), sessionHome, [['data']], 'MCODE_SESSION_HOME_INVALID');
}

export async function prepareMcodeSessionHomeAt(home = os.homedir(), sessionHome, env = process.env) {
  return prepareSessionHome(mcodeSessionHomesRoot(home, env), sessionHome, [['data']], 'MCODE_SESSION_HOME_INVALID');
}

// Remove one launch's ephemeral runRoot (bridge socket / broker only) and
// report whether its durable per-child home was retained. The durable home
// itself is never removed here: retention is tied to the child-store
// lifecycle, not to one transport reap.
export async function removeMcodeRunRoot(runRoot, { sessionHome = null } = {}) {
  if (typeof runRoot !== 'string' || !path.isAbsolute(runRoot)) throw Error('MCODE_RUNROOT_INVALID');
  const info = await lstat(runRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(runRoot) !== runRoot)
    throw Error('Mcode cleanup is not quiescent');
  await rm(runRoot, { recursive: true, force: false });
  let sessionHomeRetained = false;
  if (typeof sessionHome === 'string' && path.isAbsolute(sessionHome)) {
    try {
      const durable = await lstat(sessionHome);
      sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
    } catch { sessionHomeRetained = false; }
  }
  return { runRootRemoved: true, sessionHomeRetained,
    ...(sessionHome ? { sessionHome } : {}) };
}

// Remember each completed cleanup step so a later failure can be retried
// without treating an already removed run directory as an unverified one.
export function createMcodeCleanup({ runRoot, sessionHome = null, liveHome = null, closeBroker,
  removeRun = removeMcodeRunRoot, removeLive = async root => {
    if (await realpath(root) !== root) throw Error('Mcode live cleanup is not quiescent');
    await rm(root, { recursive: true, force: false });
  } } = {}) {
  let providerEgress = null, removed = null, liveRemoved = false, inFlight = null;
  const finish = async () => {
    if (providerEgress === null) {
      const result = await closeBroker();
      if (result.activePeers !== 0) throw Error('Mcode cleanup is not quiescent');
      providerEgress = result;
    }
    if (removed === null) removed = await removeRun(runRoot, { sessionHome });
    if (liveHome !== null && !liveRemoved) {
      await removeLive(liveHome);
      liveRemoved = true;
    }
    return { ...removed, liveRootRemoved: liveRemoved, credentialRemoved: true, providerEgress };
  };
  return () => {
    if (inFlight) return inFlight;
    inFlight = finish().finally(() => { inFlight = null; });
    return inFlight;
  };
}

// The host chooses a target mode before launch. Writable modes grant edits
// inside the selected workspace; the outer namespace owns the OS boundary.
export function mcodeLaunchPermissionMode({ writable = false } = {}) {
  return writable ? 'bypassPermissions' : 'auto';
}

async function withMcodeGuestDirectory(sandboxHome, parts, operation) {
  if (typeof sandboxHome !== 'string' || !path.isAbsolute(sandboxHome) || path.normalize(sandboxHome) !== sandboxHome)
    throw Error('MCODE_SESSION_HOME_INVALID');
  const handles = [];
  try {
    let parent = sandboxHome;
    const root = await open(parent, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    handles.push(root); parent = `/proc/self/fd/${root.fd}`;
    for (const part of parts) {
      const dir = `${parent}/${part}`;
      try { await mkdir(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const handle = await open(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
      handles.push(handle); parent = `/proc/self/fd/${handle.fd}`;
    }
    return await operation(parent);
  } finally { await Promise.all(handles.map(handle => handle.close())); }
}

async function writeMcodeGuestFile(directory, name, contents) {
  const target = `${directory}/${name}`, temporary = target + '.new';
  await rm(temporary, { force: true });
  const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try { await handle.writeFile(contents, { mode: 0o600 }); } finally { await handle.close(); }
  await rename(temporary, target);
}

export async function writeMcodeGuestConfig(runRoot, options = {}) {
  const config = mcodeProfilePatch(options);
  config.permissionMode = mcodeLaunchPermissionMode(options);
  await withMcodeGuestDirectory(runRoot, ['data'], directory =>
    writeMcodeGuestFile(directory, 'config.yaml', JSON.stringify(config)));
}

// Use only a generated, non-secret provider config. No owner plugins, memories,
// account files or local sessions are mounted into the guest.
export function mcodeProfilePatch({ writable = false, maxOutputTokens = MCODE_MAX_OUTPUT_TOKENS, xiaomiProfile = null,
  officialModels = null } = {}) {
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MCODE_MAX_OUTPUT_TOKENS)
    throw Error('MCODE_OUTPUT_BOUND_INVALID');
  return { logLevel: 'error', permissionMode: writable ? 'default' : 'auto',
    memory: { enabled: false }, dataContribution: false, skipParentDeathGuard: true,
    // Keep the CLI's own MiniMax catalog. The guest sees only a placeholder
    // key and loopback bridge; the parent broker supplies the managed key.
    minimaxModelSource: officialModels ? 'token_plan' : 'minimax_api_key',
    minimax_api: { apiKey: 'desktop-parent-broker-placeholder', baseURL: `http://127.0.0.1:${PORT}/v1` },
    provider: { minimax: { ...(officialModels ? { models: officialModels } : {}),
      options: { authMode: 'api-key', apiKey: 'desktop-parent-broker-placeholder',
        baseURL: `http://127.0.0.1:${PORT}/v1` } } },
    ...(xiaomiProfile ? { custom_provider: mcodeXiaomiGuestProvider(xiaomiProfile, PORT) } : {}) };

}

export function mcodeSandboxArgs(files, runRoot, { targetMode = 'read-only', projectRoot = null,
  target = '/workspace', worktree = null, checkoutWriterProof = null, sessionHome = null } = {}) {
  if (![files?.node, files?.cliRoot, files?.socat].every(value => typeof value === 'string' && path.isAbsolute(value)))
    throw Error('MCODE_SYSTEM_RUNTIME_UNAVAILABLE');
  let workspace;
  if (targetMode === 'read-only') workspace = projectRoot ? projectReadOnlyMount(projectRoot) : ['--dir', '/workspace'];
  else if (targetMode === 'current-branch') workspace = currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  else if (targetMode === 'isolated-worktree' && worktree?.lifecycleState === 'active' &&
      path.isAbsolute(target) && target === worktree.path) {
    workspace = ['--bind', target, '/workspace', '--ro-bind', path.join(target, '.git'), '/workspace/.git'];
  } else throw new Error('Mcode target is not an active recorded isolated workspace');
  // A durable per-child home is mounted at /sandbox-home so the agent's
  // session store (MINIMAX_DATA_DIR=/sandbox-home/data) survives reap. The
  // per-launch ephemeral runRoot then exists only for the bridge socket:
  // it is bound separately so the guest reaches it under /sandbox-broker/b.
  // Without a durable home (discovery probes) the ephemeral dir is the home
  // itself, preserving the legacy single-bind layout.
  let homeBind, brokerBind, guestSocket;
  if (sessionHome == null) {
    homeBind = ['--bind', runRoot, '/sandbox-home'];
    brokerBind = [];
    guestSocket = '/sandbox-home/b';
  } else {
    if (typeof sessionHome !== 'string' || !path.isAbsolute(sessionHome) ||
        typeof runRoot !== 'string' || !path.isAbsolute(runRoot) || sessionHome === runRoot)
      throw Error('MCODE_SESSION_HOME_INVALID');
    homeBind = ['--bind', sessionHome, '/sandbox-home'];
    brokerBind = ['--bind', runRoot, '/sandbox-broker'];
    guestSocket = '/sandbox-broker/b';
  }
  return ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid',
    '--unshare-ipc', '--unshare-uts', '--unshare-net', '--clearenv', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/etc', '--dir', '/opt/node-bin',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind', '/lib64', '/lib64', '--ro-bind', '/etc/ssl', '/etc/ssl', '--remount-ro', '/etc',
    ...homeBind, ...brokerBind, '--ro-bind', files.cliRoot, '/opt/mcode',
    '--ro-bind', files.node, '/opt/node-bin/node', '--ro-bind', files.socat, '/opt/mcode-socat', ...workspace,
    '--setenv', 'HOME', '/sandbox-home', '--setenv', 'MINIMAX_DATA_DIR', '/sandbox-home/data',
    '--setenv', 'PATH', '/opt/node-bin:/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'MAVIS_REGION', 'en',
    '--setenv', 'XDG_CONFIG_HOME', '/sandbox-home/.config', '--setenv', 'XDG_CACHE_HOME', '/sandbox-home/.cache',
    ...(targetMode === 'current-branch' ? ['--setenv', 'GIT_OPTIONAL_LOCKS', '0'] : []),
    '--chdir', '/workspace', '--', '/bin/sh', '-c',
    `set -eu; /opt/mcode-socat TCP-LISTEN:${PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:${guestSocket} >/dev/null 2>&1 & exec /opt/node-bin/node /opt/mcode/cli.js acp`];
}

// Refresh the guest's own credential metadata after the parent rotates its
// access token. The guest holds placeholders only; the real key stays in the
// broker. Writes are atomic so a running guest never reads a torn file. This
// is hygiene: the rebind is already effective without it.
// Exported for provider-free symlink-hardening tests; internal launch use
// is unchanged.
export async function writeMcodeGuestAuth(authDir, credential) {
  const suffix = path.join('data', 'auth', 'prod', 'en', 'mcode-public');
  if (typeof authDir !== 'string' || !authDir.endsWith(path.sep + suffix)) throw Error('MCODE_SESSION_HOME_INVALID');
  const sandboxHome = authDir.slice(0, -(suffix.length + 1));
  const projected = Object.values(credential.projection.records)[0];
  const state = JSON.stringify({ schemaVersion: 2, status: 'authenticated', storeKind: 'file',
    clientId: projected.clientId, scopes: projected.scopes, audience: projected.audience,
    buildEnv: 'prod', region: 'en', generation: projected.generation, expiresAtMs: projected.expiresAtMs });
  await withMcodeGuestDirectory(sandboxHome, ['data', 'auth', 'prod', 'en', 'mcode-public'], async directory => {
    for (const [name, contents] of [['auth.json', JSON.stringify(credential.projection)], ['auth-state.json', state]])
      await writeMcodeGuestFile(directory, name, contents);
  });
}

export { readMcodeCredential, readMcodeApiKey, classifyMcodeCredentialRotation };

// ---- Trusted full-host identity ----
//
// The confined route runs the pinned closure inside a namespace with a parent
// broker. The trusted-host route runs the same pinned closure as the desktop
// user, without a sandbox and without a broker: the CLI reads the owner's own
// MiniMax Code store, which the host's own credential refresh lane maintains
// (host-auth-refresh.mjs). Nothing on this route copies the credential,
// rewrites the owner's configuration or puts a token in the environment.
//
// The identity below is what the host registers as a launchable route. It
// names one executable, one argument vector, one environment and one
// dependency closure, so a changed CLI, a changed Node or a changed
// credential location produces a different route identity instead of silently
// launching something else.

export const MCODE_TRUSTED_HOST_AGENT_KIND = 'mcode';
const TRUSTED_HOST_HASH = /^[a-f0-9]{64}$/u;

// The owner's own MiniMax Code data directory. The host refresh lane
// maintains exactly this store, so a host session reads the credential the
// owner already signed in with.
export function mcodeTrustedHostDataDir(home = os.homedir()) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || path.normalize(home) !== home)
    throw Error('MCODE_TRUSTED_HOST_HOME_INVALID');
  return path.join(home, '.minimax');
}

// The private credential the CLI resolves inside that data directory. The
// host never parses this file; it only proves that it is the owner's own
// private store.
export function mcodeTrustedHostCredentialPath(home = os.homedir()) {
  return path.join(mcodeTrustedHostDataDir(home), 'auth', 'prod', 'en', 'mcode-public', 'auth.json');
}

// Run the resolved system Node and installed CLI entry directly.
export function mcodeTrustedHostArgs(files) {
  if (!files || typeof files.cliRoot !== 'string' || !path.isAbsolute(files.cliRoot))
    throw Error('MCODE_TRUSTED_HOST_RUNTIME_INVALID');
  return Object.freeze([path.join(files.cliRoot, 'cli.js'), 'acp']);
}

// The environment of a host session. It carries no credential, no placeholder
// and no bridge address: the CLI finds its own login in the owner's private
// store and reaches the provider on the host network, which is what full-host
// authority means.
export function mcodeTrustedHostEnv({ home, dataDir = null, node = null } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || path.normalize(home) !== home)
    throw Error('MCODE_TRUSTED_HOST_ENV_INVALID');
  const dir = dataDir === null ? mcodeTrustedHostDataDir(home) : dataDir;
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || path.normalize(dir) !== dir)
    throw Error('MCODE_TRUSTED_HOST_ENV_INVALID');
  const search = [];
  if (typeof node === 'string' && path.isAbsolute(node)) search.push(path.dirname(node));
  search.push(path.join(home, '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin');
  return Object.freeze({ HOME: home, PATH: search.join(':'), LANG: 'C.UTF-8',
    MAVIS_REGION: 'en', MINIMAX_DATA_DIR: dir });
}

// Bind the observed launch inputs without claiming to hash the entire vendor
// dependency tree. User-installed packages may be upgraded independently.
export function mcodeTrustedHostClosureDigest({ treeSha256,
  nodeSha256, cliVersion = MCODE_CLI_VERSION } = {}) {
  if (!TRUSTED_HOST_HASH.test(treeSha256 ?? '') || !TRUSTED_HOST_HASH.test(nodeSha256 ?? ''))
    throw Error('MCODE_TRUSTED_HOST_CLOSURE_INVALID');
  return sha(JSON.stringify(['mcode-trusted-host-v1', cliVersion, treeSha256, nodeSha256]));
}

// The fixed launch identity handed to the generic descriptor minter. Every
// field is derived from the observed installation and the owner's own home.
export function createMcodeTrustedHostDescriptor({ files, home, dataDir = null,
  nodeSha256, treeSha256, cliVersion = MCODE_CLI_VERSION } = {}) {
  if (!files || ![files.cliRoot, files.node].every(value => typeof value === 'string' && path.isAbsolute(value)))
    return { ok: false, reason: 'malformed-runtime', descriptor: null };
  if (typeof home !== 'string' || !path.isAbsolute(home)) return { ok: false, reason: 'malformed-home', descriptor: null };
  let env, args, closure;
  try { env = mcodeTrustedHostEnv({ home, dataDir, node: files.node }); args = mcodeTrustedHostArgs(files); }
  catch { return { ok: false, reason: 'malformed-env', descriptor: null }; }
  try { closure = mcodeTrustedHostClosureDigest({ treeSha256, nodeSha256, cliVersion }); }
  catch { return { ok: false, reason: 'malformed-closure', descriptor: null }; }
  const minted = mintTrustedHostRuntimeDescriptor({
    agentKind: MCODE_TRUSTED_HOST_AGENT_KIND,
    command: files.node,
    args: [...args],
    // The process starts in the exact workspace the owner granted.
    cwd: home,
    cwdMode: 'workspace',
    env,
    executableSha256: nodeSha256,
    dependencyClosureDigest: closure });
  return minted.ok
    ? { ok: true, reason: null, descriptor: minted.descriptor }
    : { ok: false, reason: `Mcode trusted-host runtime descriptor is incomplete: ${minted.reason}`, descriptor: null };
}

export function createMcodeRuntime({ featureDir, coreDir = path.join(featureDir, 'acp'),
  home = os.homedir(), env = process.env, maxRequests = null, maxOutputTokens } = {}) {
  if (![featureDir, coreDir, home].every(p => typeof p === 'string' && path.isAbsolute(p))) throw new TypeError('Mcode runtime requires absolute source paths');
  if (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 1)) throw Error('MCODE_REQUEST_BOUND_INVALID');
  const owned = new Set(), starts = new Set(), heldCleanup = new Set(), healthProbes = new Set();
  const brokers = [];
  let closing = false, cached = null, checkedAt = 0;

  async function verifyRuntime({ fresh = true } = {}) {
    if (closing) return { eligible: false, reason: 'Mcode runtime is shutting down' };
    if (heldCleanup.size) return { eligible: false, reason: 'Mcode prior process or broker cleanup remains unproven' };
    if (!fresh && cached && Date.now() - checkedAt < 30000) return cached;
    try {
      const files = await resolveMcodeSystemInstall(home, env);
      const identities = [];
      for (const file of [files.node, files.bwrap, files.socat]) {
        const info = await lstat(file);
        if (!info.isFile() || !(info.mode & 0o111) || await realpath(file) !== file)
          throw Error('Mcode Node or sandbox helper is unavailable');
        identities.push(await systemFileDigest(file));
      }
      const launchDigest = sha(JSON.stringify(await Promise.all([
        systemFileDigest(path.join(files.cliRoot, 'cli.js')), systemFileDigest(files.packageFile)])));
      const sourceSha256 = await collectMcodeSourceIdentity({ featureDir, coreDir });
      const xiaomi = await readMcodeXiaomiProfile(home);
      const xiaomiProfile = xiaomi ? { id: xiaomi.id, models: xiaomi.models } : null;
      // Bind the guest projection to the adapter's catalog invalidation check.
      // Never fingerprint the raw owner config or provider credentials.
      const officialModels = await readMcodeOfficialModels(home);
      const runtimeDigest = sha(JSON.stringify([files.cliRoot, files.cliVersion, launchDigest, ...identities, sourceSha256,
        ...(xiaomiProfile ? [xiaomiProfile] : []), ...(officialModels ? [{ officialModels }] : [])]));
      // This fingerprint describes the checked runtime inputs. It is not a
      // model qualification or a signed authority to write.
      const runtimeRevision = runtimeDigest;
      cached = { eligible: true, prerequisitesVerified: true, runtimeIdentityVerified: true,
        sandboxConfigured: true, cliVersion: files.cliVersion, runtimeDigest, nodeSha256: identities[0],
        launchDigest, files, runtimeRevision, xiaomiProfile, officialModels, reason: null };
    } catch (error) { cached = { eligible: false, prerequisitesVerified: false, reason: error.message }; }
    checkedAt = Date.now(); return cached;
  }

  async function launch(options) {
    if (closing) throw Error('Mcode runtime is shutting down');
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) throw Error(proof.reason);
    const files = proof.files;
    const selectedModel = options.selection?.modelId;
    const xiaomiModel = typeof selectedModel === 'string' && selectedModel.startsWith('xiaomi-token-plan-sgp/')
      ? selectedModel.split('/')[1] : null;
    const xiaomi = xiaomiModel === null ? null : await readMcodeXiaomiProfile(home);
    if (xiaomiModel !== null && (!xiaomi?.models.includes(xiaomiModel) || xiaomi.id !== proof.xiaomiProfile?.id))
      throw Error('The selected Xiaomi Token Plan model is no longer configured in mcode');
    await verifyCurrentCheckoutForLaunch(options);
    const writable = ['isolated-worktree', 'current-branch'].includes(options.targetMode);
    const outputTokens = maxOutputTokens ?? MCODE_MAX_OUTPUT_TOKENS;
    if (options.targetMode === 'isolated-worktree' && (await realpath(options.target) !== options.target || !(await lstat(path.join(options.target, '.git'))).isDirectory())) throw Error('Mcode writable workspace must have an independent Git directory');
    // Resolve the durable per-child home before any launch directory exists.
    // Launches without a childId (discovery probes) stay fully ephemeral.
    // A resume reuses the prior child's home via priorChildId (the new
    // childId differs, so deriving from it would miss the session store).
    // Otherwise a same-childId launch reuses its own home.
    const sessionHome = options.sessionHome != null
      ? (typeof options.sessionHome === 'string' && path.isAbsolute(options.sessionHome) ? options.sessionHome : (() => { throw Error('MCODE_SESSION_HOME_INVALID'); })())
      : options.priorChildId != null
        ? mcodeSessionHomePath(home, options.priorChildId)
        : options.childId == null ? null : mcodeSessionHomePath(home, options.childId);
    const cacheRoot = path.join(home, '.cache/codex-desktop-dev');
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const runRoot = await mkdtemp(path.join(cacheRoot, 'mc-'));
    let broker, transport, ownerMcp = null, liveHome = null;
    const promptBudget = createMcodePromptBudget({ maxRequestsPerPrompt: maxRequests });
    try {
      if (sessionHome) await prepareMcodeSessionHomeAt(home, sessionHome);
      // The guest's HOME is the durable home when one exists, else the
      // ephemeral runRoot. Config and credential placeholders live under
      // its data/ so a relaunch overwrites them in place rather than
      // failing on a prior launch's files.
      const sandboxHome = sessionHome ?? runRoot;
      await mkdir(path.join(sandboxHome, 'data'), { recursive: true, mode: 0o700 });
      await writeMcodeGuestConfig(sandboxHome, { writable, maxOutputTokens: outputTokens,
        xiaomiProfile: options.discovery || xiaomi ? proof.xiaomiProfile : null,
        officialModels: proof.officialModels });
      const credential = await readMcodeCredential(files);
      // One guard owns the session's credential: it re-reads the managed record
      // per request, tells a rotation of the same login epoch from a replaced
      // credential, and hands the broker the key it may use.
      const authDir = path.join(sandboxHome, 'data/auth/prod/en/mcode-public');
      const credentialGuard = createMcodeCredentialGuard({ files,
        launch: { key: credential.key, generation: credential.generation, loginEpoch: credential.loginEpoch },
        onRotation: async live => { await writeMcodeGuestAuth(authDir, live); } });
      await writeMcodeGuestAuth(authDir, credential);
      // The broker publishes the request that is still running in a host-owned
      // directory beside the run root, not inside it. The run root is mounted
      // writable at /sandbox-home, so anything under it can be replaced by the
      // harness; the broker's own measurement must not be reachable from there.
      liveHome = await mkdtemp(path.join(cacheRoot, 'mc-live-'));
      const liveRoot = path.join(liveHome, 'usage');
      await mkdir(liveRoot, { mode: 0o700 });
      const providerGuard = xiaomi ? { admit: async () => {
        const current = await readMcodeXiaomiProfile(home);
        return current?.id === xiaomi.id && current.key === xiaomi.key && current.models.includes(xiaomiModel)
          ? { ok: true, key: xiaomi.key } : { ok: false, reason: 'credential-replaced' };
      } } : credentialGuard;
      broker = await startMcodeBroker({ socketPath: path.join(runRoot, 'b'), credentialGuard: providerGuard, xiaomiModel,
        usageRoot: liveRoot,
        maxRequests: options.discovery ? 0 : maxRequests, maxOutputTokens: outputTokens,
        // A refused credential ends the session the way the original guard
        // did; the bounded reason travels with the refusal.
        onRefusal: reason => {
          if (!String(reason).startsWith('credential-')) return;
          promptBudget.revoke(); broker?.revokeRequests();
        },
        reserveRequest: async () => {
          return promptBudget.reserve() ? true : 'prompt-budget';
        } });
      brokers.push(broker);
      await verifyCurrentCheckoutForLaunch(options);
      let args = mcodeSandboxArgs(files, runRoot, { ...options, sessionHome });
      if (options.selection?.toolNetworkDisabled !== true && options.childId != null && typeof options.projectRoot === 'string' &&
          path.isAbsolute(options.projectRoot)) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
          path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env: process.env,
          home,
          childId: options.childId,
          route: 'mcode',
          targetMode: options.targetMode,
          target: options.projectRoot,
          bwrap: files.bwrap,
        });
      }
      const { StdioJsonRpcTransport } = await import(pathToFileURL(path.join(coreDir, 'stdio-transport.mjs')).href);
      const { createProjectToolsTransport } = await import(pathToFileURL(path.join(coreDir, 'project-tools-research-transport.mjs')).href);
      transport = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap,
        args, cwd: featureDir,
        maxFrameBytes: 16 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, expectedExecutables: [files.bwrap, files.node] },
      { enabled: true, diagnostics: options.diagnostics ?? null, ownerMcp,
        toolNetworkDisabled: options.selection?.toolNetworkDisabled === true && options.projectRoot != null });
      const originalReap = transport.reap.bind(transport);
      const cleanupRun = createMcodeCleanup({ runRoot, sessionHome, liveHome, closeBroker: () => broker.close() });
      let cleanup, wireReaped = null;
      transport.reap = async (...args) => {
        if (cleanup) return cleanup;
        const result = wireReaped ?? await originalReap(...args);
        if (result.status !== 'CONFIRMED_EMPTY') { heldCleanup.add(transport); return result; }
        wireReaped = result;
        try {
          const removed = await cleanupRun();
          owned.delete(transport); heldCleanup.delete(transport);
          cleanup = { ...result, ...removed };
          return cleanup;
        } catch (error) { heldCleanup.add(transport); throw error; }
      };
      owned.add(transport);
      await transport.ready();
      await attestProjectMount(transport.identity.pid, writable ? options.target : options.projectRoot,
        { writable, ...(options.targetMode === 'current-branch' ? { currentCheckout: options.checkoutWriterProof } : {}) });
      await verifyCurrentCheckoutForLaunch(options);
      if (options.preparedInputs) {
        const { attestPreparedInputView } = await import(pathToFileURL(path.join(featureDir, 'host-input-staging.mjs')).href);
        await attestPreparedInputView(transport.identity.pid, options.target, options.preparedInputs);
      }
      if (closing) throw Error('Mcode shutdown raced startup');
      return { transport, confined: true, workspace: '/workspace', brokerSnapshot: broker.snapshot,
        requestSpeed: broker.requestSpeed,
        // The child's own home on the host. It is the only place the host may
        // look for this child's MiniMax Code usage artifact.
        usageHome: sandboxHome,
        // The host's own home for the live measurement of the running request.
        // The harness cannot reach it, so a guest can neither forge nor
        // replace what the host measured.
        liveUsageHome: liveHome,
        async beginPrompt(jobId, beforeOpen) {
          try {
            const settled = await broker.settleQuiescence(PROMPT_QUIESCENCE_MS, async () => {
              broker.resetPromptRequests();
              if (typeof beforeOpen === 'function') await beforeOpen();
              broker.resetPromptRequests();
              return promptBudget.begin(jobId);
            });
            if (!settled.quiescent) throw Error('MCODE_PROMPT_UPSTREAM_NOT_QUIESCENT');
            return settled.value;
          } catch (error) { promptBudget.revoke(); broker.revokeRequests(); throw error; }
        },
        async endPrompt(token) {
          try {
            const settled = await broker.settleQuiescence(PROMPT_QUIESCENCE_MS,
              () => promptBudget.end(token, broker.snapshot().activeRequests));
            if (!settled.quiescent) throw Error('MCODE_PROMPT_UPSTREAM_NOT_QUIESCENT');
          } catch (error) { promptBudget.revoke(); broker.revokeRequests(); throw error; }
        },
        revokeBrokerRequests() { promptBudget.revoke(); return broker.revokeRequests(); } };
    } catch (error) {
      if (transport) await transport.reap({ allowEscalated: true });
      else {
        try { await ownerMcp?.close(); } catch {}
        await broker?.close();
        await rm(runRoot, { recursive: true, force: false });
        if (liveHome !== null) await rm(liveHome, { recursive: true, force: false }).catch(() => {});
      }
      throw error;
    }
  }
  function createConfinedTransport(options = {}) {
    const pending = launch(options); starts.add(pending);
    pending.finally(() => starts.delete(pending)).catch(() => {}); return pending;
  }
  function probeProviderHealth({ modelId, effortId, signal = null, isCurrent = () => true } = {}) {
    if (closing || typeof isCurrent !== 'function' || !isCurrent() ||
        (signal !== null && !(signal instanceof AbortSignal)) || signal?.aborted)
      return Promise.resolve({ status: 'unknown' });
    const controller = new AbortController(), abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    healthProbes.add(controller);
    const pending = (async () => {
      const proof = await verifyRuntime({ fresh: true });
      if (!proof.eligible || closing || !isCurrent() || controller.signal.aborted) return { status: 'unknown' };
      return probeMcodeProviderHealth({ modelId, effortId, signal: controller.signal, isCurrent,
        credentialReader: async () => {
          if (closing || !isCurrent() || controller.signal.aborted) throw Error('MCODE_PROBE_RETIRED');
          return readMcodeCredential(proof.files);
        } });
    })();
    starts.add(pending);
    pending.finally(() => {
      starts.delete(pending); healthProbes.delete(controller);
      signal?.removeEventListener('abort', abort);
    }).catch(() => {});
    return pending;
  }
  async function shutdown() {
    closing = true;
    for (const controller of healthProbes) controller.abort();
    await Promise.allSettled([...starts]);
    const results = await Promise.allSettled([...owned].map(t => t.reap({ allowEscalated: true })));
    return { confirmedEmpty: !owned.size && !starts.size && !heldCleanup.size && results.every(r => r.status === 'fulfilled' && r.value.runRootRemoved) };
  }
  async function nativeRuntimeIdentity() {
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.prerequisitesVerified) throw Error('NATIVE_RUNTIME_UNAVAILABLE');
    const files = proof.files;
    return { runtimeRevision: proof.runtimeDigest, external: { cli: files.cliRoot, node: files.node, bwrap: files.bwrap, socat: files.socat } };
  }
  // Identity only: this mints the descriptor the host registers and compares
  // at launch. It never starts a process and never reads the credential. A
  // runtime that cannot be proven yields no descriptor, so no route is ever
  // registered for it and the sandbox is never substituted for it.
  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    const proof = await verifyRuntime({ fresh: fresh === true });
    if (proof.eligible !== true || proof.prerequisitesVerified !== true)
      return { ok: false, reason: proof.reason ?? 'Mcode trusted-host runtime identity is unavailable', descriptor: null };
    let treeSha256;
    try { treeSha256 = await systemCodexAdapterTreeDigest(proof.files.cliRoot); }
    catch { return { ok: false, reason: 'Mcode trusted-host dependency identity is unavailable', descriptor: null }; }
    const minted = createMcodeTrustedHostDescriptor({ files: proof.files, home, nodeSha256: proof.nodeSha256,
      treeSha256, cliVersion: proof.cliVersion });
    return minted.ok
      ? { ok: true, reason: null, descriptor: minted.descriptor, runtimeRevision: proof.runtimeRevision }
      : { ok: false, reason: minted.reason, descriptor: null };
  }
  // The credential belongs to the harness: the pinned CLI reads the owner's own
  // private store. The host only confirms that this exact file exists, is
  // private and is canonical. It therefore proves neither that the file holds
  // a MiniMax key, nor that the key is valid, nor that the CLI will use it;
  // `verified` names that limit so no caller reads more into an `ok` result.
  async function trustedHostPreflight() {
    const credential = mcodeTrustedHostCredentialPath(home);
    const authHome = path.join(mcodeTrustedHostDataDir(home), 'auth');
    try {
      const authDir = await lstat(authHome);
      if (!authDir.isDirectory() || authDir.isSymbolicLink() || await realpath(authHome) !== authHome)
        return { ok: false, reason: 'Mcode managed credential directory must be canonical', verified: 'file-metadata-only' };
      const info = await lstat(credential);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077 ||
          info.nlink !== 1 || info.size < 1 || info.size > 256 * 1024 || await realpath(credential) !== credential)
        return { ok: false, reason: 'Mcode managed credential file must be private and canonical', verified: 'file-metadata-only' };
      return { ok: true, reason: null, verified: 'file-metadata-only' };
    } catch {
      return { ok: false, reason: 'Sign in to MiniMax Code so the host route can use the owner account',
        verified: 'file-metadata-only' };
    }
  }
  return Object.freeze({ verifyRuntime, createConfinedTransport, probeProviderHealth, shutdown,
    nativeRuntimeIdentity, trustedHostRuntimeDescriptor, trustedHostPreflight,
    usageSummary: () => ({ requests: brokers.reduce((n, b) => n + b.snapshot().requests, 0),
      rejected: brokers.reduce((n, b) => n + b.snapshot().rejected, 0),
      completed: brokers.reduce((n, b) => n + b.snapshot().completed, 0),
      upstreamErrors: brokers.reduce((n, b) => n + b.snapshot().upstreamErrors, 0) }),
    resolveReadOnlyTarget: async () => '/workspace' });
}

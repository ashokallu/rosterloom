import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { prepareSessionHome } from './host-session-home.mjs';
import { mkdir, mkdtemp, readFile, realpath, lstat, link, rename, rm, unlink, writeFile, open } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startDeepSeekBroker, isDeepSeekSelectionId, DEEPSEEK_MAX_OUTPUT_TOKENS } from './host-deepseek-broker.mjs';
import { DEEPSEEK_MAX_STREAM_IDLE_MS, deepSeekCustomModelRoute, deepSeekGuestCustomProviders, deepSeekProviderDigest,
  readDeepSeekProviderProfiles } from './host-deepseek-custom-providers.mjs';
import { createDeepSeekPromptBudget } from './host-deepseek-prompt-budget.mjs';
import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs, verifyCurrentCheckoutForLaunch } from './host-project-context.mjs';
import { beginHeldWriterScope, createWriterJobGateFacility, createWriterJobRegistry,
  readScopeGateBytes } from './host-writer-scope.mjs';
import { bwrapGrammarOrNull } from './host-bwrap-argv.mjs';
import { DEEPSEEK_CLI_VERSION } from './host-deepseek-broker.mjs';
import { mintTrustedHostRuntimeDescriptor } from './host-trusted-host-launch.mjs';
import { assertSandboxRootExcludesHome, resolveSystemExecutable, systemFileDigest } from './host-system-runtime.mjs';
export { DEEPSEEK_CLI_VERSION };
const PORT = 38127;

// A turn boundary can land while the previous turn's last provider response
// is still draining. The traffic gets this long to settle before the host
// treats the boundary as a violation. Bounded: a turn that cannot settle
// must not stall the host indefinitely.
const PROMPT_QUIESCENCE_MS = 5000;

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const VERIFY_DEPENDENCY_CLOSURE = `
  const verifier = import(${JSON.stringify(new URL('./host-codex-system.mjs', import.meta.url).href)});
  let observation;
  function observe({ id, cliRoot }, respond) {
    if (!observation || id > observation.id) {
      const result = verifier.then(module => module.systemCodexAdapterTreeDigest(cliRoot)).catch(() => null);
      observation = { id, cliRoot, result };
    }
    if (observation.id === id && observation.cliRoot === cliRoot)
      observation.result.then(digest => respond({ id, digest }));
  }
`;
// Launches one runtime remembers, across profile versions and teamwork modes.
const MAX_TRUSTED_HOST_APPROVALS = 32;
const VERIFIER_STOPPING = 'deepseek_dependency_verifier_stopping';

async function findDeepSeekVerifierNode() {
  return resolveSystemExecutable('node', { home: '/', env: { PATH: '/usr/bin:/bin' }, trustedSystem: true });
}

function startDeepSeekVerifier(node) {
  if (!node) {
    // Use the host's own Node runtime when no trusted external Node exists.
    // The same read-only verifier runs in a separate thread with a clean env.
    const thread = new Worker(`${VERIFY_DEPENDENCY_CLOSURE}
      const { parentPort } = require('node:worker_threads');
      parentPort.on('message', message => observe(message, value => parentPort.postMessage(value)));
    `, { eval: true, env: {}, execArgv: [] });
    let connected = true;
    thread.once('exit', () => { connected = false; });
    return {
      get connected() { return connected; },
      on: (event, handler) => thread.on(event, handler),
      once: (event, handler) => thread.once(event === 'close' ? 'exit' : event, handler),
      unref: () => thread.unref(),
      send(message, callback) { thread.postMessage(message); callback(null); },
      kill: () => { thread.terminate().catch(() => {}); },
    };
  }
  // The cold walk makes many small filesystem calls. One worker in a
  // separate libuv pool avoids scheduling contention with the desktop and
  // keeps the canonical verifier and all of its file checks intact.
  return spawn(node, ['--input-type=module', '-e', `${VERIFY_DEPENDENCY_CLOSURE}
    process.on('disconnect', () => process.exit(0));
    process.on('message', message => observe(message, value => {
      if (process.connected) process.send(value, () => {});
    }));
  `],
    { cwd: '/', env: { UV_THREADPOOL_SIZE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
}

// The first scan hashes the full dsh installation and can exceed 30 seconds
// on a cold filesystem. Keep that worker bounded independently of UI waits.
export function createDeepSeekDependencyVerifier({ timeoutMs = 90_000, resolveNode = findDeepSeekVerifierNode,
  startWorker = startDeepSeekVerifier } = {}) {
  let worker = null, request = null, nodeLookup = null, closed = false, nextId = 0;

  function settle(current, error, digest = null, code = undefined) {
    if (request !== current) return;
    request = null;
    clearTimeout(current.timer);
    if (error) current.reject(Object.assign(Error(error), { code }));
    else current.resolve(digest);
  }

  function retire(active, reason, code) {
    if (active && active !== worker) return;
    if (request) settle(request, reason, null, code);
    if (!active || active.retired) return;
    active.retired = true;
    // Keep this worker tracked until close. A stalled kernel read must not
    // cause each new caller to start another process.
    try { active.child.kill('SIGKILL'); } catch { /* Close is the cleanup witness. */ }
  }

  function send(current, active, retry = true) {
    if (request !== current || worker !== active || active.retired) return;
    const sent = error => {
      if (!error || request !== current || worker !== active || active.retired) return;
      if (active.child.connected === false) retire(active, 'DeepSeek dependency verifier disconnected', VERIFIER_STOPPING);
      // Delivery may be ambiguous. Retry the same observation ID once. A
      // worker that received both messages shares the same underlying walk.
      else if (retry) queueMicrotask(() => send(current, active, false));
    };
    try { active.child.send({ id: current.id, cliRoot: current.cliRoot }, sent); }
    catch (error) { sent(error); }
  }

  async function submit(current) {
    if (!worker) {
      nodeLookup ??= Promise.resolve().then(resolveNode).catch(() => null).finally(() => { nodeLookup = null; });
      const node = await nodeLookup;
      if (request !== current) return;
      const child = startWorker(node);
      let confirmExit;
      const active = { child, retired: false, exited: new Promise(resolve => { confirmExit = resolve; }) };
      worker = active;
      child.unref();
      child.channel?.unref();
      child.once('close', () => {
        if (worker === active) {
          if (request) settle(request, 'DeepSeek dependency verifier exited');
          worker = null;
        }
        confirmExit(true);
      });
      child.on('error', () => retire(active, 'DeepSeek dependency verifier failed'));
      child.on('message', message => {
        const pending = request;
        if (worker !== active || active.retired || !pending) return;
        if (Number.isSafeInteger(message?.id) && message.id < pending.id) return;
        if (message?.id !== pending.id) {
          retire(active, 'DeepSeek dependency verifier returned an unexpected response');
        } else if (message.digest === null) {
          settle(pending, 'DeepSeek dependency verification failed');
        } else if (typeof message.digest === 'string' && /^[a-f0-9]{64}$/u.test(message.digest) &&
            message.digest.length === 64) {
          settle(pending, null, message.digest);
        } else {
          retire(active, 'DeepSeek dependency verifier returned an invalid digest');
        }
      });
    }
    send(current, worker);
  }

  function observe(cliRoot) {
    if (closed) return Promise.reject(Error('DeepSeek dependency verifier is unavailable'));
    if (worker?.retired) return Promise.reject(Object.assign(
      Error('The previous DeepSeek dependency verifier has not exited'), { code: VERIFIER_STOPPING }));
    if (request) return request.cliRoot === cliRoot ? request.promise :
      Promise.reject(Error('DeepSeek dependency verifier is checking a different installation'));
    const current = { id: ++nextId, cliRoot };
    current.promise = new Promise((resolve, reject) => Object.assign(current, { resolve, reject }));
    request = current;
    current.timer = setTimeout(() => retire(worker, 'DeepSeek dependency verification timed out',
      worker ? VERIFIER_STOPPING : undefined), timeoutMs);
    submit(current).catch(() => {
      if (request === current) retire(worker, 'DeepSeek dependency verifier could not start');
    });
    return current.promise;
  }

  async function close() {
    closed = true;
    const active = worker;
    retire(active, 'DeepSeek dependency verifier is shutting down');
    if (!active) return true;
    let timer;
    try {
      return await Promise.race([active.exited, new Promise(resolve => {
        timer = setTimeout(() => resolve(false), 1_000);
      })]);
    } finally { clearTimeout(timer); }
  }

  return { observe, close };
}

// The source files this runtime's identity binds: the modules its closure reaches.
// Feature files are read from the feature directory and core files from the ACP core
// directory, which the build stages under the feature's acp/ folder.
const DEEPSEEK_FEATURE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEEPSEEK_SOURCE_FILES = Object.freeze([
  "agent-failure-signals.mjs", "child-task-journal.mjs", "journal-lock-holds.mjs", "host-route-timing.mjs", "child-task-store-v2.mjs",
  "child-task-store.mjs", "host-bwrap-argv.mjs", "host-codex-system.mjs",
  "host-council-continuity.mjs", "host-council-demand.mjs",
  "contract.v1.json", "council-adapters.mjs", "council-demand.mjs", "council-judgment.mjs", "council-obligations.mjs",
  "host-council-admission.mjs", "host-council-attempts.mjs", "host-council-policy.mjs", "host-council-routes.mjs", "host-council-integration.mjs",
  "host-resource-identity.mjs", "host-council-scheduler.mjs", "host-council-store.mjs", "host-resource-custody.mjs", "host-council-phase4.mjs",
  "host-workspace-trust.mjs", "host-evidence-policy.mjs", "host-council-brief-compat.mjs", "host-council-view.mjs",
  "host-council-compat.mjs", "host-council-observation.mjs",
  "host-council-production.mjs", "host-council-production-routes.mjs", "host-council-capture.mjs", "host-council-rollout.mjs",
  "host-candidate-observation.mjs", "host-council-task-state.mjs", "host-owner-decisions.mjs", "host-deepseek-broker.mjs",
  "host-deepseek-custom-providers.mjs", "host-deepseek-prompt-budget.mjs", "host-deepseek-runtime.mjs",
  "host-deepseek-upstream.mjs", "host-input-staging.mjs", "host-live-usage-companion.mjs",
  "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs", "host-owner-mcp-config.mjs",
  "host-project-context.mjs", "host-release-contracts.mjs", "host-scope-gate-actor.mjs",
  "host-session-home.mjs", "host-system-runtime.mjs", "host-trusted-host-access.mjs", "host-browser-access.mjs", "browser-playwright.json",
  "host-trusted-host-launch.mjs", "host-trusted-host-scopes.mjs", "host-usage-tokens.mjs",
  "host-writer-release-producer.mjs", "host-writer-release.mjs", "host-writer-scope.mjs",
  "host-agent-config.mjs", "host-catalog-lease.mjs", "host-complete-result.mjs",
  "host-council-defaults.mjs", "host-native-sessions.mjs", "host-output-inventory.mjs",
  "host-project-folder-launch.mjs", "host-project-folder.mjs", "host-reconciliation-progress.mjs",
  "host-recovery-policy.mjs",
]);
export const DEEPSEEK_CORE_FILES = Object.freeze([
  "bubblewrap-argv.mjs", "opencode-shell-broker.mjs", "pi-tree-digest.mjs",
  "project-tools-bundle.mjs", "project-tools-client.c", "project-tools-provision.mjs",
  "project-tools-research-transport.mjs", "project-tools.mjs", "browser-broker.mjs", "browser-cdp.mjs", "browser-confinement.mjs", "browser-proof.mjs", "browser-playwright.mjs", "browser-page.mjs", "browser-playwright-child.mjs", "stdio-transport.mjs",
]);

// A digest over every bound file, by name and content, so that a change to any module
// the runtime can load moves the identity.
export async function collectDeepSeekSourceIdentity({ featureDir, coreDir }) {
  const hash = createHash('sha256');
  for (const [dir, list] of [[featureDir, DEEPSEEK_SOURCE_FILES], [coreDir, DEEPSEEK_CORE_FILES]]) {
    for (const name of list) {
      const bytes = await readFile(path.join(dir, name));
      hash.update(name + '\0' + createHash('sha256').update(bytes).digest('hex') + '\0');
    }
  }
  return hash.digest('hex');
}

// The adapter has just verified the pinned closure for this exact launch.
// Reuse that object at most once and only while it is still the runtime's
// current, very recent proof; every other case performs a fresh verification.
export function consumeDeepSeekLaunchProof(proof, cached, checkedAt, now, used) {
  if (proof === null || typeof proof !== 'object' || proof !== cached || proof.eligible !== true ||
      !Number.isFinite(checkedAt) || !Number.isFinite(now) || now < checkedAt || now - checkedAt > 5000 || used.has(proof)) return false;
  used.add(proof);
  return true;
}

export function deepSeekInstallPaths(home = os.homedir(), node = null, cliRoot = null) {
  return { cliRoot, node,
    bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat1',
    credential: path.join(home, '.dsh/.credentials.yaml') };
}

// Locate the package selected by the user's dsh executable and its system
// Node. The installed package is not copied into a Desktop-owned closure.
export async function resolveDeepSeekSystemInstall(home = os.homedir(), env = process.env) {
  const command = await resolveSystemExecutable('dsh', { home, env });
  let cliRoot = null, current = path.dirname(command);
  for (let depth = 0; depth < 10 && current !== path.dirname(current); depth++, current = path.dirname(current)) {
    try {
      const pkg = JSON.parse(await readFile(path.join(current, 'package.json'), 'utf8'));
      if (pkg?.name === '@deepseek-ai/dsh') { cliRoot = await realpath(current); break; }
    } catch { /* try the next parent */ }
  }
  if (!cliRoot || command !== path.join(cliRoot, 'lib/bin.js'))
    throw Error('DeepSeek system installation layout is unsupported');
  await assertSandboxRootExcludesHome(cliRoot, home, 'DeepSeek CLI');
  const packageFile = path.join(cliRoot, 'package.json');
  const pkg = JSON.parse(await readFile(packageFile, 'utf8'));
  // A global npm install can be tied to a newer Node than the desktop PATH.
  // Prefer the executable next to this verified package, then use PATH.
  const npmBin = path.resolve(cliRoot, '../../../../bin');
  const node = await resolveSystemExecutable('node', { home,
    env: { ...env, PATH: [npmBin, env.PATH].filter(Boolean).join(path.delimiter) } });
  const bwrap = await resolveSystemExecutable('bwrap', { home, env });
  let socat;
  try { socat = await resolveSystemExecutable('socat', { home, env }); }
  catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
  return { ...deepSeekInstallPaths(home, node, cliRoot), command, packageFile, bwrap, socat,
    cliVersion: typeof pkg.version === 'string' && pkg.version ? pkg.version : 'unknown' };
}

export function deepSeekProfilePatch({ writable = false, toolNetworkDisabled = false, teamwork = false,
  maxOutputTokens = DEEPSEEK_MAX_OUTPUT_TOKENS, baseURL = `http://127.0.0.1:${PORT}`,
  customProviders = {} } = {}) {
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > DEEPSEEK_MAX_OUTPUT_TOKENS)
    throw new TypeError('DeepSeek output limit must fit the supported model maximum');
  if (typeof toolNetworkDisabled !== 'boolean') throw TypeError('DeepSeek tool network policy must be boolean');
  if (typeof teamwork !== 'boolean') throw TypeError('DeepSeek teamwork must be boolean');
  // The outer bwrap namespace owns confinement. Native DSH tools run directly
  // inside it; nested bwrap would require reopening user namespaces to shells.
  const disabled = ['tool-web', 'tool-workflow', 'tool-goal', 'tool-ralph', 'plan-mode'];
  if (!teamwork) disabled.push('tool-agent-team', 'tool-subagent', 'tool-subagent-fork',
    'tool-subagent-control', 'tool-subagent-list-agents');
  if (!writable || toolNetworkDisabled) disabled.push('tool-bash', 'tool-pwsh', 'tool-jobs');
  // Native filesystem tools can edit the harness's own writable policy home.
  // The separately confined project shell remains available for file work.
  if (toolNetworkDisabled) disabled.push('tool-fs');
  const rows = disabled.map(id => ({ id, disabled: true })).concat([
    // Team mode is saved per root session by the harness. This default affects
    // new roots only; it does not change a resumed session's saved choice.
    { id: 'agent-team', disabled: false, config: { defaultEnabled: teamwork } },
    ...(teamwork ? [
    { id: 'tool-agent-team', disabled: false },
    { id: 'tool-subagent-control', disabled: false },
    // Pin in-process delegation to the selected parent route. A user's web
    // profile may otherwise set a different child model or provider.
    { id: 'tool-subagent', disabled: false, config: { provider: 'spawn', toolName: 'subagent',
      modelSelection: false, modelDiscovery: false } },
    { id: 'tool-subagent-fork', disabled: false, config: { provider: 'fork', toolName: 'subagent_fork',
      modelSelection: false, modelDiscovery: false } },
    ] : []),
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'llm-deepseek', config: { apiKeyEnv: 'DEEPSEEK_API_KEY',
      baseURL, maxTokens: maxOutputTokens,
      // Retry the harness's normal transient provider failures without
      // repeatedly restarting the whole ACP session.
      streamIdleTimeoutMs: DEEPSEEK_MAX_STREAM_IDLE_MS, retryPolicy: { mode: 'normal', maxRetries: 2 } } },
  ]);
  if (Object.keys(customProviders).length) rows.push({ id: 'llm-pi-ai', config: {
    providers: deepSeekGuestCustomProviders(customProviders, baseURL),
  } });
  return rows;
}

export function deepSeekSessionHomesRoot(home = os.homedir()) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw Error('DEEPSEEK_SESSION_HOME_INVALID');
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === 'string' && explicit.trim().length) return path.join(explicit.trim(), 'session-homes');
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === 'string' && xdg.trim().length) return path.join(xdg.trim(), 'codex-desktop/acp-child-tasks/session-homes');
    return path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes');
  }
}

const DEEPSEEK_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function deepSeekSessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== 'string' || !DEEPSEEK_CHILD_ID.test(childId)) throw Error('DEEPSEEK_SESSION_HOME_INVALID');
  const root = deepSeekSessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error('DEEPSEEK_SESSION_HOME_INVALID');
  return resolved;
}

export async function prepareDeepSeekSessionHome(home = os.homedir(), childId) {
  const sessionHome = deepSeekSessionHomePath(home, childId);
  return prepareDeepSeekSessionHomeAt(home, sessionHome);
}

export async function prepareDeepSeekSessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(deepSeekSessionHomesRoot(home), sessionHome,
    [['data'], ['dsh']], 'DEEPSEEK_SESSION_HOME_INVALID');
}

// Remove one launch's ephemeral runRoot (bridge socket / broker only) and
// report whether its durable per-child home was retained. The durable home
// itself is never removed here: retention is tied to the child-store
// lifecycle, not to one transport reap.
export async function removeDeepSeekRunRoot(runRoot, { sessionHome = null } = {}) {
  if (typeof runRoot !== 'string' || !path.isAbsolute(runRoot)) throw Error('DEEPSEEK_RUNROOT_INVALID');
  const info = await lstat(runRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(runRoot) !== runRoot)
    throw Error('DeepSeek cleanup is not quiescent');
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

// Write the guest's profile patch into the sandbox home so a relaunch
// overwrites it in place rather than failing on a prior launch's file.
// Atomic: a running guest never reads a torn profile.
export async function writeDeepSeekGuestProfile(sandboxHome, options = {}) {
  const contents = JSON.stringify(deepSeekProfilePatch(options));
  const target = path.join(sandboxHome, 'profile.json');
  const temporary = target + '.new';
  await rm(temporary, { force: true });
  const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try { await handle.writeFile(contents, { mode: 0o600 }); } finally { await handle.close(); }
  await rename(temporary, target);
}

export async function writeDeepSeekOfflinePolicy(runRoot, options = {}) {
  if (options.toolNetworkDisabled !== true) throw Error('DEEPSEEK_TOOL_NETWORK_POLICY_INVALID');
  const directory = path.join(runRoot, 'offline-policy');
  await mkdir(directory, { mode: 0o700 });
  await writeDeepSeekGuestProfile(directory, options);
  await writeFile(path.join(directory, 'neutral.patch'), '[]\n', { mode: 0o600, flag: 'wx' });
}

export async function assertDeepSeekOfflineMountpoints(sandboxHome) {
  for (const [relative, kind] of [['dsh/profiles', 'directory'], ['dsh/cordis.patch.yml', 'file']]) {
    let info;
    try { info = await lstat(path.join(sandboxHome, relative)); }
    catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    if (info.isSymbolicLink() || (kind === 'directory' ? !info.isDirectory() : !info.isFile()))
      throw Error('DEEPSEEK_TOOL_NETWORK_POLICY_TARGET_INVALID');
  }
}

export function deepSeekSandboxArgs(files, runRoot, { targetMode = 'read-only', projectRoot = null,
  target = '/workspace', worktree = null, checkoutWriterProof = null, sessionHome = null,
  toolNetworkDisabled = false, projectlessWorkspace = null } = {}) {
  if (typeof toolNetworkDisabled !== 'boolean') throw Error('DEEPSEEK_TOOL_NETWORK_POLICY_INVALID');
  if (toolNetworkDisabled && (typeof runRoot !== 'string' || !path.isAbsolute(runRoot) || path.normalize(runRoot) !== runRoot))
    throw Error('DEEPSEEK_RUNROOT_INVALID');
  if (![files?.cliRoot, files?.node, files?.socat].every(value => typeof value === 'string' && path.isAbsolute(value)))
    throw Error('DEEPSEEK_SYSTEM_RUNTIME_UNAVAILABLE');
  let workspace;
  if (targetMode === 'read-only') workspace = projectRoot ? projectReadOnlyMount(projectRoot) : ['--dir', '/workspace'];
  else if (targetMode === 'current-branch') workspace = currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  else if (targetMode === 'isolated-worktree' && worktree?.lifecycleState === 'active' &&
      path.isAbsolute(target) && target === worktree.path) {
    workspace = ['--bind', target, '/workspace', '--ro-bind', path.join(target, '.git'), '/workspace/.git'];
  } else throw new Error('DeepSeek target is not an active recorded isolated workspace');
  // A durable per-child home is mounted at /sandbox-home so the agent's
  // session store (DSH_HOME=/sandbox-home/dsh) survives reap. The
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
      throw Error('DEEPSEEK_SESSION_HOME_INVALID');
    homeBind = ['--bind', sessionHome, '/sandbox-home'];
    brokerBind = ['--bind', runRoot, '/sandbox-broker'];
    guestSocket = '/sandbox-broker/b';
  }
  const policyDir = path.join(runRoot, 'offline-policy');
  const policyGuest = sessionHome == null ? '/sandbox-home/offline-policy' : '/sandbox-broker/offline-policy';
  if (projectlessWorkspace !== null && (!toolNetworkDisabled || targetMode !== 'read-only' ||
      projectlessWorkspace !== path.join(runRoot, 'empty-workspace') || projectRoot !== projectlessWorkspace))
    throw Error('DEEPSEEK_PROJECTLESS_WORKSPACE_INVALID');
  const workspaceAlias = sessionHome == null ? '/sandbox-home/empty-workspace' : '/sandbox-broker/empty-workspace';
  const policyMounts = !toolNetworkDisabled ? [] : [
    // Hide the writable host path to the policy files and discard policy state
    // from prior launches without deleting the durable session transcript.
    '--ro-bind', policyDir, policyGuest,
    '--ro-bind', path.join(policyDir, 'profile.json'), '/sandbox-home/profile.json',
    '--ro-bind', path.join(policyDir, 'neutral.patch'), '/sandbox-home/dsh/cordis.patch.yml',
    '--tmpfs', '/sandbox-home/dsh/profiles',
    ...(projectlessWorkspace === null ? [] : ['--ro-bind', projectlessWorkspace, workspaceAlias]),
  ];
  return ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid',
    '--unshare-ipc', '--unshare-uts', '--unshare-net', '--clearenv', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/etc', '--dir', '/opt/node-bin',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind', '/lib64', '/lib64', '--ro-bind', '/etc/ssl', '/etc/ssl', '--remount-ro', '/etc',
    ...homeBind, ...brokerBind, ...policyMounts, '--ro-bind', files.cliRoot, '/opt/deepseek',
    '--ro-bind', files.node, '/opt/node-bin/node', '--ro-bind', files.socat, '/opt/deepseek-socat', ...workspace,
    '--setenv', 'HOME', '/sandbox-home', '--setenv', 'DSH_HOME', '/sandbox-home/dsh',
    '--setenv', 'PATH', '/opt/node-bin:/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'DEEPSEEK_API_KEY', 'desktop-parent-broker-placeholder',
    '--setenv', 'DSH_TELEMETRY_DISABLED', '1', '--setenv', 'DSH_PERMISSION_MODE', 'danger-full-access',
    ...(targetMode === 'current-branch' ? ['--setenv', 'GIT_OPTIONAL_LOCKS', '0'] : []),
    '--chdir', '/workspace', '--', '/bin/sh', '-c',
    `set -eu; /opt/deepseek-socat TCP-LISTEN:${PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:${guestSocket} >/dev/null 2>&1 & exec /opt/node-bin/node /opt/deepseek/lib/bin.js --profile acp --patch /sandbox-home/profile.json`];
}

export function deepSeekWriterScopeArgs(args, helperPath) {
  if (!Array.isArray(args) || typeof helperPath !== 'string' || !path.isAbsolute(helperPath) ||
      path.normalize(helperPath) !== helperPath) throw new TypeError('DEEPSEEK_WRITER_SCOPE_ARGS_INVALID');
  const separator = bwrapGrammarOrNull(args)?.separator ?? -1;
  if (separator < 0 || args[separator + 1] !== '/bin/sh' || args[separator + 2] !== '-c' ||
      typeof args[separator + 3] !== 'string' || args.length !== separator + 4)
    throw Error('DEEPSEEK_WRITER_SCOPE_COMMAND_CHANGED');
  return [...args.slice(0, separator), '--ro-bind', helperPath,
    '/opt/acp-writer-scope-gate', '--', '/opt/acp-writer-scope-gate',
    ...args.slice(separator + 1)];
}

// ---------------------------------------------------------------------------
// Trusted full-host route.
//
// The confined route above reaches the provider through a host-side broker that
// alone holds the API key; the harness sees a placeholder and a Unix-socket
// bridge. The generic trusted-host launcher starts a registry-pinned command,
// argument vector, working directory and environment over plain pipes, with no
// network namespace, no per-run mount and no per-run channel. A per-run broker
// endpoint therefore cannot reach the harness, and this route does not use the
// broker. The harness runs as the ordinary Desktop user and reads that user's
// own dsh credential store. The key is never read, parsed, copied into the
// descriptor, the arguments, the environment or an ACP frame by the host. The
// profile pins the official provider endpoint so a user-level base URL cannot
// redirect the stored key.
// ---------------------------------------------------------------------------
export const DEEPSEEK_OFFICIAL_BASE_URL = 'https://api.deepseek.com/anthropic';
// Keep the existing trusted-host profile location stable across CLI updates.
const DEEPSEEK_TRUSTED_HOST_STORAGE_VERSION = '0.2.2-rc.2';

export function deepSeekTrustedHostPaths(home = os.homedir()) {
  // This directory holds Desktop's generated profile and working directory;
  // the DeepSeek executable itself comes from the user's installation.
  const root = path.join(home, '.local/share/codex-desktop/acp-agents/deepseek',
    DEEPSEEK_TRUSTED_HOST_STORAGE_VERSION, 'trusted-host');
  return Object.freeze({ root, workdir: path.join(root, 'workdir') });
}

// The same profile as the confined route with native shell tools enabled,
// pointed at the official endpoint. It carries no per-run value.
export function deepSeekTrustedHostProfilePatch({ maxOutputTokens = DEEPSEEK_MAX_OUTPUT_TOKENS, teamwork = false } = {}) {
  return deepSeekProfilePatch({ writable: true, teamwork, maxOutputTokens, baseURL: DEEPSEEK_OFFICIAL_BASE_URL });
}

const ownedPrivately = info => info.uid === process.getuid?.() && (info.mode & 0o022) === 0;

// Create or verify the Desktop-owned profile and empty working directory. The
// profile name carries its content digest, so a changed file is a refusal and
// is never overwritten or trusted.
export async function ensureDeepSeekTrustedHostFiles(home = os.homedir(), { teamwork = false } = {}) {
  const paths = deepSeekTrustedHostPaths(home);
  for (const directory of [paths.root, paths.workdir]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || !ownedPrivately(info) ||
        await realpath(directory) !== directory)
      throw new Error('DeepSeek trusted-host directory must be private and canonical');
  }
  const content = JSON.stringify(deepSeekTrustedHostProfilePatch({ teamwork }));
  const profileSha256 = sha(content);
  const profile = path.join(paths.root, `profile-${profileSha256.slice(0, 16)}.json`);
  try { await writeFile(profile, content, { mode: 0o600, flag: 'wx' }); }
  catch (error) { if (error?.code !== 'EEXIST') throw error; }
  const info = await lstat(profile);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !ownedPrivately(info) ||
      await realpath(profile) !== profile || sha(await readFile(profile)) !== profileSha256)
    throw new Error('DeepSeek trusted-host profile differs from its pin');
  return Object.freeze({ ...paths, profile, profileSha256 });
}

// Keep the exact profile bytes that were checked when the route was minted.
// Updating the user's web profile cannot silently change an already selected
// launch. The private content-addressed copy is rechecked before each launch.
export async function snapshotDeepSeekTrustedHostProfile(trustedFiles, custom) {
  if (!custom.sourcePath) return null;
  if (!Buffer.isBuffer(custom.sourceBytes) || sha(custom.sourceBytes) !== custom.sourceDigest)
    throw Error('DeepSeek custom provider snapshot differs from its source');
  const file = path.join(trustedFiles.root, `web-profile-${custom.sourceDigest}.yml`);
  const temporary = path.join(trustedFiles.root, `.web-profile-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, custom.sourceBytes, { mode: 0o400, flag: 'wx' });
    try { await link(temporary, file); }
    catch (error) { if (error?.code !== 'EEXIST') throw error; }
  } finally { await unlink(temporary).catch(() => {}); }
  await verifyDeepSeekProfileSnapshot(file, custom.sourceDigest);
  return file;
}

async function verifyDeepSeekProfileSnapshot(file, digest) {
  const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o377) ||
        info.size > 256 * 1024 || await realpath(file) !== file || sha(await handle.readFile()) !== digest)
      throw Error('DeepSeek custom provider snapshot differs from its pin');
  } finally { await handle.close(); }
}

// The fixed launch identity handed to the generic descriptor minter. Every
// field is derived from the pinned closure and the Desktop-owned files above.
export function deepSeekTrustedHostLaunchIdentity({ files, home, trustedFiles, nodeSha256, launchDigest, cliVersion,
  customProfile = null, customProfileDigest = null }) {
  return {
    agentKind: 'deepseek',
    command: files.node,
    args: [path.join(files.cliRoot, 'lib/bin.js'), '--profile', 'acp',
      ...(customProfile === null ? [] : ['--patch', customProfile]), '--patch', trustedFiles.profile],
    // An empty Desktop-owned directory: the workspace is delivered through the
    // ACP session, and the process must never start inside the pinned closure.
    cwd: trustedFiles.workdir,
    env: {
      PATH: [path.dirname(files.node), path.join(home, '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
      LANG: 'C.UTF-8', HOME: home, DSH_TELEMETRY_DISABLED: '1',
      DSH_PERMISSION_MODE: 'danger-full-access', GIT_OPTIONAL_LOCKS: '0',
    },
    executableSha256: nodeSha256,
    dependencyClosureDigest: sha(JSON.stringify({ cliVersion, launchDigest, nodeSha256,
      profileSha256: trustedFiles.profileSha256, ...(customProfileDigest === null ? {} : { customProfileDigest }) })),
  };
}

// Read the scalar written by dsh without loading executable code from the
// owner's CLI installation into the Desktop host. Reject ambiguous YAML.
export function parseDeepSeekCredential(text, credentialRef = 'DEEPSEEK_API_KEY') {
  if (typeof credentialRef !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(credentialRef))
    throw Error('invalid credential reference');
  const lines = text.split(/\r?\n/u);
  let refs = false, seenRefs = false, indent = null, value = null;
  for (const line of lines) {
    if (!line.trim() || /^\s*#/u.test(line)) continue;
    if (/^refs:\s*(?:#.*)?$/u.test(line)) {
      if (seenRefs) throw Error('duplicate refs');
      seenRefs = refs = true; indent = null; continue;
    }
    if (!/^\s/u.test(line)) { refs = false; continue; }
    if (!refs) continue;
    const match = /^( +)([^:\s]+):\s*(.*?)\s*$/u.exec(line);
    if (!match) throw Error('unsupported credential mapping');
    indent ??= match[1].length;
    if (match[1].length !== indent || match[2] !== credentialRef) continue;
    if (value !== null) throw Error('duplicate credential');
    const raw = match[3];
    if (raw.startsWith('"')) value = JSON.parse(raw);
    else if (raw.startsWith("'")) {
      if (!/^'(?:[^']|'')*'$/u.test(raw)) throw Error('invalid quoted credential');
      value = raw.slice(1, -1).replaceAll("''", "'");
    } else {
      if (!/^[^\s#"'{}\[\],&*!|>%@`]+$/u.test(raw)) throw Error('invalid plain credential');
      value = raw;
    }
  }
  return value;
}

export async function readDeepSeekApiKey(files, credentialRef = 'DEEPSEEK_API_KEY', env = process.env) {
  let key;
  try {
    const info = await lstat(files.credential);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() ||
        info.mode & 0o077 || info.size > 256 * 1024 || await realpath(files.credential) !== files.credential)
      throw new Error('DeepSeek managed credential file must be private and canonical');
    key = parseDeepSeekCredential(await readFile(files.credential, 'utf8'), credentialRef);
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      if (error?.message === 'DeepSeek managed credential file must be private and canonical') throw error;
      throw new Error('DeepSeek managed credential file could not be parsed');
    }
  }
  key ||= env?.[credentialRef];
  if (typeof key !== 'string' || !key || Buffer.byteLength(key) > 65536 || /[\x00-\x20\x7f]/.test(key)) {
    throw new Error(credentialRef === 'DEEPSEEK_API_KEY'
      ? 'Configure the official DeepSeek API key in dsh web Settings → Models'
      : 'Configure the selected provider API key in dsh web Settings → Models');
  }
  return key;
}

export function createDeepSeekRuntime({ featureDir, coreDir = path.join(featureDir, 'acp'),
  home = os.homedir(), env = process.env, maxRequests = null, maxOutputTokens,
  writerScopeRootDir = null, writerScopeHelperPath = null } = {}) {
  if (![featureDir, coreDir, home].every(p => typeof p === 'string' && path.isAbsolute(p))) throw new TypeError('DeepSeek runtime requires absolute source paths');
  if ((writerScopeRootDir !== null && (typeof writerScopeRootDir !== 'string' ||
      !path.isAbsolute(writerScopeRootDir) || path.normalize(writerScopeRootDir) !== writerScopeRootDir)) ||
      (writerScopeHelperPath !== null && (typeof writerScopeHelperPath !== 'string' ||
        !path.isAbsolute(writerScopeHelperPath) || path.normalize(writerScopeHelperPath) !== writerScopeHelperPath)))
    throw new TypeError('DeepSeek writer-scope paths must be canonical absolute paths');
  if (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 1)) throw Error('DEEPSEEK_REQUEST_BOUND_INVALID');
  const credentialFiles = deepSeekInstallPaths(home), owned = new Set(), starts = new Set(), heldCleanup = new Set();
  const brokers = [];
  const dependencyVerifier = createDeepSeekDependencyVerifier();
  let trustedHostLaunchDigest = null, trustedHostProfileDigest = null;
  // What each minted launch was bound to, by its digest and least recently used
  // first. Holds paths and digests only, never profile content.
  const mintedLaunches = new Map();
  let closing = false, cached = null, checkedAt = 0, startupDiscoveryProofUsed = false;
  const usedLaunchProofs = new WeakSet();

  async function verifyRuntime({ fresh = true } = {}) {
    if (closing) return { eligible: false, reason: 'DeepSeek runtime is shutting down' };
    if (heldCleanup.size) return { eligible: false, reason: 'DeepSeek prior process or broker cleanup remains unproven' };
    if (!fresh && cached && Date.now() - checkedAt < 30000) return cached;
    try {
      const files = await resolveDeepSeekSystemInstall(home, env);
      const identities = [];
      for (const file of [files.node, files.bwrap, files.socat]) {
        const info = await lstat(file);
        if (!info.isFile() || !(info.mode & 0o111) || await realpath(file) !== file)
          throw Error('DeepSeek Node or sandbox helper is unavailable');
        identities.push(await systemFileDigest(file));
      }
      const launchDigest = sha(JSON.stringify(await Promise.all([
        systemFileDigest(path.join(files.cliRoot, 'lib/bin.js')), systemFileDigest(files.packageFile)])));
      const sourceDigest = await collectDeepSeekSourceIdentity({
        featureDir: DEEPSEEK_FEATURE_DIR,
        coreDir,
      });
      const runtimeDigest = sha(JSON.stringify([files.cliRoot, files.cliVersion, launchDigest, sourceDigest, ...identities]));
      // This fingerprint describes the checked runtime inputs.
      const runtimeRevision = runtimeDigest;
      cached = { eligible: true, prerequisitesVerified: true, runtimeIdentityVerified: true,
        sandboxConfigured: true, cliVersion: files.cliVersion, runtimeDigest, nodeSha256: identities[0],
        launchDigest, files, runtimeRevision: runtimeRevision, reason: null };
    } catch (error) { cached = { eligible: false, prerequisitesVerified: false, reason: error.message }; }
    checkedAt = Date.now(); return cached;
  }

  async function launch(options, startupDiscoveryProof = null) {
    if (closing) throw Error('DeepSeek runtime is shutting down');
    if (options.diagnostics != null &&
        (typeof options.projectRoot !== 'string' || !path.isAbsolute(options.projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    const proof = startupDiscoveryProof ?? await verifyRuntime({ fresh: true });
    if (!proof.eligible) throw Error(proof.reason);
    const files = proof.files;
    const custom = await readDeepSeekProviderProfiles({ home, files });
    const providerId = options.providerId ?? 'deepseek-official';
    const provider = providerId === 'deepseek-official' ? null : custom.providers[providerId];
    const selectedCustomRoute = deepSeekCustomModelRoute(provider, options.upstreamModelId);
    if (providerId !== 'deepseek-official' && (!provider ||
        typeof options.upstreamModelId !== 'string' || !selectedCustomRoute?.endpoint ||
        options.providerConfigDigest !== deepSeekProviderDigest(provider)))
      throw Error('DeepSeek custom provider settings changed; refresh models');
    await verifyCurrentCheckoutForLaunch(options);
    const writable = ['isolated-worktree', 'current-branch'].includes(options.targetMode);
    const toolNetworkDisabled = options.selection?.toolNetworkDisabled === true;
    if (options.selection?.toolNetworkDisabled != null && typeof options.selection.toolNetworkDisabled !== 'boolean')
      throw Error('ACP_TOOL_NETWORK_POLICY_INVALID');
    const teamwork = options.selection?.deepSeekTeamwork === true;
    if (options.selection?.deepSeekTeamwork != null && typeof options.selection.deepSeekTeamwork !== 'boolean')
      throw Error('ACP_DEEPSEEK_TEAMWORK_INVALID');
    const outputTokens = maxOutputTokens ?? DEEPSEEK_MAX_OUTPUT_TOKENS;
    // The selected custom route has its own documented output limit. The
    // official DeepSeek profile and its independent limit remain unchanged.
    const customOutputTokens = selectedCustomRoute?.maxTokens ?? null;
    if (provider && (!Number.isSafeInteger(customOutputTokens) || customOutputTokens < 1))
      throw Error('DeepSeek custom model output limit is invalid');
    const brokerOutputTokens = provider ? (maxOutputTokens === undefined ? customOutputTokens : Math.min(outputTokens, customOutputTokens)) : outputTokens;
    const writerScopeRequired = options.targetMode === 'isolated-worktree' && writerScopeRootDir !== null;
    const writerScopeAuthority = options.writerScopeAuthority ?? null;
    if (writerScopeAuthority !== null && !writerScopeRequired)
      throw Error('DEEPSEEK_WRITER_SCOPE_ROOT_UNAVAILABLE');
    if (writerScopeRequired &&
        (writerScopeAuthority?.schema !== 1 ||
          typeof writerScopeAuthority?.generationId !== 'string' ||
          !/^grant_[A-Za-z0-9_-]{1,96}$/u.test(writerScopeAuthority.generationId) ||
          typeof writerScopeAuthority?.isCurrent !== 'function' ||
          typeof options.childId !== 'string' || typeof options.parentTaskId !== 'string'))
      throw Error('DEEPSEEK_WRITER_SCOPE_AUTHORITY_REQUIRED');
    const writerScopeHelper = writerScopeRequired
      ? writerScopeHelperPath ?? path.join(featureDir, 'host-scope-gate') : null;
    const writerScopeHelperBytes = writerScopeHelper === null
      ? null : await readScopeGateBytes(writerScopeHelper);
    const writerScopeHelperSha256 = writerScopeHelperBytes === null
      ? null : sha(writerScopeHelperBytes);
    if (options.targetMode === 'isolated-worktree' && (await realpath(options.target) !== options.target || !(await lstat(path.join(options.target, '.git'))).isDirectory())) throw Error('DeepSeek writable workspace must have an independent Git directory');
    if (options.modelId != null && !isDeepSeekSelectionId(options.modelId) ||
        options.effortId != null && !isDeepSeekSelectionId(options.effortId)) throw Error('DeepSeek model or effort is invalid');
    // Resolve the durable per-child home before any launch directory exists.
    // Launches without a childId (discovery probes) stay fully ephemeral.
    // A resume reuses the prior child's home via priorChildId (the new
    // childId differs, so deriving from it would miss the session store).
    // Otherwise a same-childId launch reuses its own home.
    const sessionHome = options.sessionHome != null
      ? (typeof options.sessionHome === 'string' && path.isAbsolute(options.sessionHome) ? options.sessionHome : (() => { throw Error('DEEPSEEK_SESSION_HOME_INVALID'); })())
      : options.priorChildId != null
        ? deepSeekSessionHomePath(home, options.priorChildId)
        : options.childId == null ? null : deepSeekSessionHomePath(home, options.childId);
    const cacheRoot = path.join(home, '.cache/codex-desktop-dev');
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    const runRoot = await mkdtemp(path.join(cacheRoot, 'ds-'));
    let broker, transport, ownerMcp = null, usageHome = null;
    let writerScopeController = null, writerJobGate = null, writerJobRegistry = null;
    const promptBudget = createDeepSeekPromptBudget({ maxRequestsPerPrompt: maxRequests });
    try {
      if (!toolNetworkDisabled && options.childId != null && typeof options.projectRoot === 'string' &&
          path.isAbsolute(options.projectRoot)) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
          path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env: process.env,
          home,
          childId: options.childId,
          route: 'deepseek',
          targetMode: options.targetMode,
          target: options.projectRoot,
          bwrap: files.bwrap,
        });
      }
      // The guest's HOME is the durable home when one exists, else the
      // ephemeral runRoot. The profile patch lives at its top level so a
      // relaunch overwrites it in place rather than failing on a prior
      // launch's file.
      const sandboxHome = sessionHome ?? runRoot;
      if (sessionHome) await prepareDeepSeekSessionHomeAt(home, sessionHome);
      else {
        await mkdir(path.join(sandboxHome, 'data'), { recursive: true, mode: 0o700 });
        await mkdir(path.join(sandboxHome, 'dsh'), { recursive: true, mode: 0o700 });
      }
      await writeDeepSeekGuestProfile(sandboxHome, { writable, toolNetworkDisabled, teamwork, maxOutputTokens: outputTokens,
        customProviders: custom.providers });
      if (toolNetworkDisabled) {
        await assertDeepSeekOfflineMountpoints(sandboxHome);
        await writeDeepSeekOfflinePolicy(runRoot, { writable, toolNetworkDisabled, teamwork, maxOutputTokens: outputTokens,
          customProviders: custom.providers });
      }
      const projectlessWorkspace = toolNetworkDisabled && options.targetMode === 'read-only' &&
        options.projectRoot == null ? path.join(runRoot, 'empty-workspace') : null;
      if (projectlessWorkspace !== null) await mkdir(projectlessWorkspace, { mode: 0o700 });
      const credentialRef = provider?.apiKeyEnv ?? (provider ? null : 'DEEPSEEK_API_KEY');
      const key = options.discovery ? 'discovery-placeholder' : credentialRef === null ? ''
        : await readDeepSeekApiKey(files, credentialRef, env);
      const maxTokensField = selectedCustomRoute?.maxTokensField;
      const customRoute = provider === null ? null : { providerId, api: selectedCustomRoute.api,
        endpoint: selectedCustomRoute.endpoint, headers: provider.headers ?? {},
        ...(selectedCustomRoute.api === 'openai-completions' && ['max_tokens', 'max_completion_tokens'].includes(maxTokensField)
          ? { maxTokensField } : {}) };
      // The broker records the usage the provider reported in a host-owned
      // directory beside the run root, not inside it. The run root is mounted
      // writable at /sandbox-home, so anything under it can be replaced by the
      // harness; the broker's own record must not be reachable from there.
      usageHome = await mkdtemp(path.join(cacheRoot, 'ds-usage-'));
      const usageRoot = path.join(usageHome, 'usage');
      await mkdir(usageRoot, { mode: 0o700 });
      broker = await startDeepSeekBroker({ socketPath: path.join(runRoot, 'b'), key,
        usageRoot,
        modelId: provider ? options.upstreamModelId : options.modelId ?? null,
        customRoute, effortId: options.effortId ?? null,
        maxRequests: options.discovery ? 0 : maxRequests, maxOutputTokens: brokerOutputTokens,
        reserveRequest: async () => {
          try {
            if (provider) {
              const current = await readDeepSeekProviderProfiles({ home, files });
              if (deepSeekProviderDigest(current.providers[providerId]) !== options.providerConfigDigest)
                throw Error('DEEPSEEK_PROVIDER_CHANGED');
            }
            if (credentialRef !== null && await readDeepSeekApiKey(files, credentialRef, env) !== key)
              throw Error('DEEPSEEK_CREDENTIAL_CHANGED');
          }
          catch { promptBudget.revoke(); broker?.revokeRequests(); return false; }
          return promptBudget.reserve();
        } });
      brokers.push(broker);
      await verifyCurrentCheckoutForLaunch(options);
      let args = deepSeekSandboxArgs(files, runRoot, { ...options, sessionHome, toolNetworkDisabled,
        ...(projectlessWorkspace === null ? {} : { projectRoot: projectlessWorkspace, projectlessWorkspace }) });
      if (writerScopeRequired) {
        args = deepSeekWriterScopeArgs(args, writerScopeHelper);
        writerJobGate = await createWriterJobGateFacility({
          helperPath: writerScopeHelper,
          expectedSha256: writerScopeHelperSha256,
        });
        writerJobRegistry = createWriterJobRegistry({
          rootDir: writerScopeRootDir,
          childId: options.childId,
          parentTaskId: options.parentTaskId,
        });
      }
      const { StdioJsonRpcTransport } = await import(pathToFileURL(path.join(coreDir, 'stdio-transport.mjs')).href);
      const { createProjectToolsTransport } = await import(pathToFileURL(path.join(coreDir, 'project-tools-research-transport.mjs')).href);
      transport = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap,
        args, cwd: featureDir,
        maxFrameBytes: 16 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, expectedExecutables: [files.bwrap, files.node],
        ...(writerScopeRequired ? { captureBubblewrapInfo: true, observeScopeGate: true } : {}) },
      { enabled: true,
        diagnostics: options.diagnostics ?? null, ownerMcp, toolNetworkDisabled,
        ...(writerScopeRequired ? { writerJobRegistry, writerJobGate } : {}) });
      const originalReap = transport.reap.bind(transport);
      let cleanup;
      transport.reap = async (...args) => {
        if (cleanup) return cleanup;
        try {
          try { await writerScopeController?.retire(); } catch {}
          const result = await originalReap(...args);
          writerJobRegistry?.close();
          if (writerScopeController !== null) {
            try { result.writerScopeLifecycle = await writerScopeController.observe(); } catch {}
          }
          if (result.status !== 'CONFIRMED_EMPTY') { heldCleanup.add(transport); return result; }
          try {
            const providerEgress = await broker.close();
            if (providerEgress.activePeers !== 0) throw Error('DeepSeek cleanup is not quiescent');
            // Retain the durable per-child home; only the per-launch ephemeral
            // runRoot (bridge socket / broker) is removed.
            const removed = await removeDeepSeekRunRoot(runRoot, { sessionHome });
            // The usage directory holds the child's own provider record. It goes
            // with the run, so the record never outlives the child that owns it.
            // A failed removal keeps the lease, so the shutdown still retries.
            let usageRemoved = false;
            if (usageHome !== null) {
              if (await realpath(usageHome) !== usageHome) throw Error('DeepSeek usage cleanup is not quiescent');
              await rm(usageHome, { recursive: true, force: false });
              usageRemoved = true;
            }
            owned.delete(transport); heldCleanup.delete(transport);
            cleanup = { ...result, ...removed, usageRootRemoved: usageRemoved, credentialRemoved: true, providerEgress };
            return cleanup;
          } catch (error) { heldCleanup.add(transport); throw error; }
        } finally { await writerJobGate?.close(); }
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
      if (writerScopeRequired) {
        writerScopeController = await beginHeldWriterScope({
          transport,
          rootDir: writerScopeRootDir,
          childId: options.childId,
          creatorChildId: options.worktree?.creatorChildId ?? options.childId,
          parentTaskId: options.parentTaskId,
          ownerEpoch: options.worktree?.ownerEpoch ?? 1,
          targetMode: options.targetMode,
          targetPath: options.target,
          worktree: options.worktree,
          grantGenerationId: writerScopeAuthority.generationId,
          controllerGeneration: writerScopeAuthority.generationId,
          isCurrent: writerScopeAuthority.isCurrent,
          helperPath: writerScopeHelper,
          helperSha256: writerScopeHelperSha256,
          jobRegistry: writerJobRegistry,
        });
      }
      if (closing) throw Error('DeepSeek shutdown raced startup');
      return { transport, confined: true, workspace: '/workspace', runtimeRevision: proof.runtimeRevision,
        providerConfigDigests: custom.providerDigests, brokerSnapshot: broker.snapshot,
        ...(writerScopeController === null ? {} : { writerScopeController }),
        ...(writerJobRegistry === null ? {} : { writerJobRegistry }),
        ...(sessionHome ? { sessionHome } : {}),
        // The child's own host-side home for the broker's usage record. It is
        // the only place the host may look for this child's DeepSeek usage
        // artifact, and the harness cannot reach it.
        usageHome,
        async beginPrompt(jobId, beforeOpen) {
          try {
            const settled = await broker.settleQuiescence(PROMPT_QUIESCENCE_MS, async () => {
              broker.resetPromptRequests();
              if (typeof beforeOpen === 'function') await beforeOpen();
              broker.resetPromptRequests();
              return promptBudget.begin(jobId);
            });
            if (!settled.quiescent) throw Error('DEEPSEEK_PROMPT_UPSTREAM_NOT_QUIESCENT');
            return settled.value;
          } catch (error) { promptBudget.revoke(); broker.revokeRequests(); throw error; }
        },
        async endPrompt(token) {
          try {
            const settled = await broker.settleQuiescence(PROMPT_QUIESCENCE_MS,
              () => promptBudget.end(token, broker.snapshot().activeRequests));
            if (!settled.quiescent) throw Error('DEEPSEEK_PROMPT_UPSTREAM_NOT_QUIESCENT');
          } catch (error) { promptBudget.revoke(); broker.revokeRequests(); throw error; }
        },
        revokeBrokerRequests() { promptBudget.revoke(); return broker.revokeRequests(); } };
    } catch (error) {
      if (transport) await transport.reap({ allowEscalated: true });
      else {
        try { await ownerMcp?.close(); } catch {}
        await broker?.close();
        await rm(runRoot, { recursive: true, force: false });
        if (usageHome !== null) await rm(usageHome, { recursive: true, force: false }).catch(() => {});
      }
      await writerJobGate?.close();
      throw error;
    }
  }
  function createConfinedTransport(options = {}) {
    const pending = launch(options); starts.add(pending);
    pending.finally(() => starts.delete(pending)).catch(() => {}); return pending;
  }
  // The adapter can immediately use its own just-verified startup proof for
  // one zero-request metadata launch. Never reuse it for a child or a later
  // discovery; those launches retain their independent fresh verification.
  function createStartupDiscoveryTransport(proof) {
    if (startupDiscoveryProofUsed) return createConfinedTransport({ discovery: true });
    startupDiscoveryProofUsed = true;
    if (heldCleanup.size || proof !== cached || proof?.eligible !== true ||
        Date.now() < checkedAt || Date.now() - checkedAt > 5000)
      return createConfinedTransport({ discovery: true });
    const pending = launch({ discovery: true }, proof); starts.add(pending);
    pending.finally(() => starts.delete(pending)).catch(() => {}); return pending;
  }
  function createConfinedTransportWithProof(options, proof) {
    if (closing || heldCleanup.size ||
        !consumeDeepSeekLaunchProof(proof, cached, checkedAt, Date.now(), usedLaunchProofs))
      return createConfinedTransport(options);
    const pending = launch(options, proof); starts.add(pending);
    pending.finally(() => starts.delete(pending)).catch(() => {}); return pending;
  }
  async function shutdown() {
    closing = true;
    const verifierStopped = dependencyVerifier.close();
    await Promise.allSettled([...starts]);
    const results = await Promise.allSettled([...owned].map(t => t.reap({ allowEscalated: true })));
    return { confirmedEmpty: await verifierStopped && !owned.size && !starts.size && !heldCleanup.size &&
      results.every(r => r.status === 'fulfilled' && r.value.runRootRemoved) };
  }
  async function nativeRuntimeIdentity() {
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.prerequisitesVerified) throw Error('NATIVE_RUNTIME_UNAVAILABLE');
    const files = proof.files;
    return { runtimeRevision: proof.runtimeDigest, external: { cli: files.cliRoot, node: files.node, bwrap: files.bwrap, socat: files.socat } };
  }
  // The descriptor uses a passive dependency verifier. Minting it never
  // starts the harness or reads the provider credential.
  // The pinned closure and Node are verified first; a runtime that cannot be
  // proven yields no descriptor, so no route is ever registered for it.
  function unavailableTrustedHostDescriptor(reason, code) {
    return { ok: false, reason, descriptor: null, ...(code ? { code } : {}) };
  }

  // An inventory refresh can publish both modes from one closure observation.
  // Launch re-observes the closure through the same verifier, so an unchanged
  // tree takes its identity walk without another cold content walk.
  async function trustedHostRuntimeDescriptors({ fresh = false, teamworkModes = [false, true] } = {}) {
    const modes = Array.isArray(teamworkModes) ? [...teamworkModes] : [];
    if (modes.length < 1 || modes.length > 2 || modes.some(mode => typeof mode !== 'boolean') ||
        new Set(modes).size !== modes.length)
      throw new TypeError('invalid DeepSeek teamwork settings');
    const unavailable = (reason, code) => new Map(modes.map(mode => [mode, unavailableTrustedHostDescriptor(reason, code)]));
    const proof = await verifyRuntime({ fresh: fresh === true });
    if (proof.eligible !== true || proof.prerequisitesVerified !== true) {
      return unavailable(proof.reason ?? 'DeepSeek trusted-host runtime identity is unavailable');
    }
    let custom;
    try {
      custom = await readDeepSeekProviderProfiles({ home, files: proof.files, includeSourceBytes: true });
    } catch (error) {
      return unavailable(`DeepSeek trusted-host files are unavailable: ${error.message}`);
    }
    let dependencyDigest;
    try { dependencyDigest = await dependencyVerifier.observe(proof.files.cliRoot); }
    catch (error) {
      trustedHostLaunchDigest = null;
      return unavailable('DeepSeek dependencies could not be verified: ' + error.message,
        error.code === VERIFIER_STOPPING ? VERIFIER_STOPPING : undefined);
    }
    if (closing) return unavailable('DeepSeek runtime is shutting down');
    const launchDigest = sha(JSON.stringify([proof.launchDigest, dependencyDigest]));
    // The descriptor also binds the owner's provider profile. Include it in the
    // observation that tells a registered route from a stale one; without it a
    // profile edit leaves the route looking ready until the launch refuses it.
    trustedHostProfileDigest = custom.sourceDigest ?? null;
    const observationDigest = sha(JSON.stringify([launchDigest, trustedHostProfileDigest]));
    trustedHostLaunchDigest = observationDigest;
    const descriptors = new Map();
    let customProfile;
    for (const teamwork of modes) {
      let trustedFiles;
      try {
        trustedFiles = await ensureDeepSeekTrustedHostFiles(home, { teamwork });
        if (customProfile === undefined)
          customProfile = await snapshotDeepSeekTrustedHostProfile(trustedFiles, custom);
      } catch (error) {
        descriptors.set(teamwork, unavailableTrustedHostDescriptor(
          `DeepSeek trusted-host files are unavailable: ${error.message}`));
        continue;
      }
      const inputs = { files: proof.files, home, trustedFiles,
        nodeSha256: proof.nodeSha256, launchDigest, cliVersion: proof.cliVersion, customProfile,
        customProfileDigest: custom.sourceDigest ?? null };
      const minted = mintTrustedHostRuntimeDescriptor(deepSeekTrustedHostLaunchIdentity(inputs));
      if (minted.ok) {
        rememberMintedLaunch(minted.descriptor.runtimeDigest,
          { teamwork, inputs, providerSourceDigests: custom.providerSourceDigests ?? {},
            customProviders: new Set(Object.keys(custom.providerDigests)) });
      }
      descriptors.set(teamwork, minted.ok
        ? { ok: true, reason: null, descriptor: minted.descriptor, runtimeRevision: proof.runtimeRevision, launchDigest: observationDigest }
        : unavailableTrustedHostDescriptor(`DeepSeek trusted-host runtime descriptor is incomplete: ${minted.reason}`));
    }
    return descriptors;
  }

  // Forgetting a launch leaves its saved profile on disk: another host or a
  // running session may still use that file.
  function rememberMintedLaunch(digest, entry) {
    mintedLaunches.delete(digest);
    mintedLaunches.set(digest, entry);
    while (mintedLaunches.size > MAX_TRUSTED_HOST_APPROVALS)
      mintedLaunches.delete(mintedLaunches.keys().next().value);
  }

  // Whether one approved launch can still run exactly as approved. The owner's
  // profile may have been rewritten since: the launch reads its own snapshot, so
  // only an edit to the selected provider withdraws the approval. Every other
  // input must be unchanged. This never approves or returns a different launch.
  async function verifyApprovedTrustedHostLaunch({ runtimeDigest, teamwork = false, providerId } = {}) {
    const stale = changedInput => ({ state: 'stale', ...(changedInput ? { changedInput } : {}) });
    if (typeof providerId !== 'string' || !providerId)
      return { state: 'unavailable', reason: 'the selected DeepSeek provider is unknown; refresh models' };
    const live = await trustedHostRuntimeDescriptor({ teamwork });
    if (live?.ok !== true) return { state: 'unavailable', reason: live?.reason ?? null };
    const approved = mintedLaunches.get(runtimeDigest), current = mintedLaunches.get(live.descriptor.runtimeDigest);
    // A cached catalog can still offer a custom provider that neither profile
    // configures. Two absences are not evidence of unchanged settings.
    if (approved && current && providerId !== 'deepseek-official' &&
        !approved.customProviders.has(providerId) && !current.customProviders.has(providerId))
      return { state: 'unavailable', reason: 'the selected custom provider is not configured; refresh models' };
    if (approved && live.descriptor.runtimeDigest === runtimeDigest) return { state: 'current' };
    if (!approved || !current || approved.teamwork !== teamwork) return stale();
    const was = approved.inputs, now = current.inputs;
    if (was.files.node !== now.files.node || was.nodeSha256 !== now.nodeSha256) return stale('node');
    if (was.files.cliRoot !== now.files.cliRoot || was.cliVersion !== now.cliVersion ||
        was.launchDigest !== now.launchDigest) return stale('installation');
    if (was.trustedFiles.profile !== now.trustedFiles.profile || was.trustedFiles.workdir !== now.trustedFiles.workdir ||
        was.trustedFiles.profileSha256 !== now.trustedFiles.profileSha256) return stale('desktop-profile');
    const providerOf = entry => Object.hasOwn(entry.providerSourceDigests, providerId)
      ? entry.providerSourceDigests[providerId] : null;
    if (providerOf(approved) !== providerOf(current) || providerId !== 'deepseek-official' &&
        !(approved.customProviders.has(providerId) && current.customProviders.has(providerId)))
      return stale('provider-settings');
    // Rebuild the approved launch from the inputs observed now and its own
    // snapshot. Anything the comparisons above missed changes this digest.
    const rebuilt = mintTrustedHostRuntimeDescriptor(deepSeekTrustedHostLaunchIdentity({ ...now,
      customProfile: was.customProfile, customProfileDigest: was.customProfileDigest }));
    if (!rebuilt.ok || rebuilt.descriptor.runtimeDigest !== runtimeDigest) return stale();
    if (was.customProfile !== null) {
      try { await verifyDeepSeekProfileSnapshot(was.customProfile, was.customProfileDigest); }
      catch { return stale('approved-snapshot'); }
    }
    if (mintedLaunches.get(runtimeDigest) === approved) rememberMintedLaunch(runtimeDigest, approved);
    return { state: 'current' };
  }

  // A grant compares a retained observation with its registered route. Retire
  // that observation when the profile changed since, so the grant verifies the
  // runtime again instead of binding a digest the launch will refuse.
  async function recheckTrustedHostProfile() {
    if (trustedHostLaunchDigest === null) return;
    let observed;
    try {
      observed = (await readDeepSeekProviderProfiles({ home, parse: () => ({}) })).sourceDigest ?? null;
    } catch { observed = undefined; }
    if (observed !== trustedHostProfileDigest) trustedHostLaunchDigest = null;
  }

  async function trustedHostRuntimeDescriptor({ fresh = false, teamwork = false } = {}) {
    if (typeof teamwork !== 'boolean') return unavailableTrustedHostDescriptor('invalid DeepSeek teamwork setting');
    const descriptors = await trustedHostRuntimeDescriptors({ fresh, teamworkModes: [teamwork] });
    return descriptors.get(teamwork);
  }

  // The credential is the harness's own to read. The host only confirms that a
  // private canonical file exists, without parsing it or holding the key. It
  // therefore proves neither that the file holds a DeepSeek key, that the key is
  // valid, nor that dsh resolves it without the placeholder environment the
  // confined route sets; `verified` names that limit so no caller reads more
  // into an `ok` result.
  async function trustedHostPreflight({ providerId = 'deepseek-official', providerConfigDigest = null } = {}) {
    let ref = 'DEEPSEEK_API_KEY';
    if (providerId !== 'deepseek-official') {
      try {
        const proof = await verifyRuntime({ fresh: false });
        if (!proof.eligible) throw Error('runtime unavailable');
        const custom = await readDeepSeekProviderProfiles({ home, files: proof.files });
        const provider = custom.providers[providerId];
        if (!provider || deepSeekProviderDigest(provider) !== providerConfigDigest)
          return { ok: false, reason: 'DeepSeek custom provider settings changed; refresh models',
            verified: 'provider-metadata-only' };
        ref = provider.apiKeyEnv ?? null;
        if (ref === null)
          return { ok: true, reason: null, verified: 'provider-metadata-only' };
      } catch {
        return { ok: false, reason: 'DeepSeek custom provider settings could not be checked',
          verified: 'provider-metadata-only' };
      }
    }
    try {
      const info = await lstat(credentialFiles.credential);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077 ||
          info.size < 1 || info.size > 256 * 1024 || await realpath(credentialFiles.credential) !== credentialFiles.credential)
        return { ok: false, reason: 'DeepSeek managed credential file must be private and canonical',
          verified: 'file-metadata-only' };
      return { ok: true, reason: null, verified: 'file-metadata-only', referenceVerified: false };
    } catch {
      return { ok: false, reason: providerId === 'deepseek-official'
        ? 'Configure the official DeepSeek API key in dsh web Settings → Models'
        : 'Configure the selected provider API key in dsh web Settings → Models',
        verified: 'file-metadata-only' };
    }
  }
  return Object.freeze({ verifyRuntime, createConfinedTransport, createConfinedTransportWithProof, createStartupDiscoveryTransport, shutdown,
    nativeRuntimeIdentity, trustedHostRuntimeDescriptor, trustedHostRuntimeDescriptors, trustedHostPreflight,
    recheckTrustedHostProfile, verifyApprovedTrustedHostLaunch,
    get trustedHostLaunchDigest() { return trustedHostLaunchDigest; },
    usageSummary: () => ({ requests: brokers.reduce((n, b) => n + b.snapshot().requests, 0),
      rejected: brokers.reduce((n, b) => n + b.snapshot().rejected, 0),
      completed: brokers.reduce((n, b) => n + b.snapshot().completed, 0),
      upstreamErrors: brokers.reduce((n, b) => n + b.snapshot().upstreamErrors, 0) }),
    resolveReadOnlyTarget: async () => '/workspace' });
}

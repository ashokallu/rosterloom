import { spawn as nodeSpawn } from 'node:child_process';
import { prepareSessionHome } from './host-session-home.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { mkdir, mkdtemp, readFile, realpath, lstat, rename, rm, stat, writeFile, open } from 'node:fs/promises';
import { MAX_UNIX_SOCKET_PATH_BYTES } from './host-assignment-launch.mjs';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startQwenBroker, isQwenEffortId, QWEN_MAX_OUTPUT_TOKENS, QWEN_CONTEXT_TOKENS } from './host-qwen-broker.mjs';
import { createQwenPromptBudget } from './host-qwen-prompt-budget.mjs';
import { readQwenCredential, readQwenModels, QWEN_AUTH_ENV, QWEN_BASE_URL } from './host-qwen-credentials.mjs';
import { resolveSystemExecutable, systemFileDigest, revalidateTreeSnapshot } from './host-system-runtime.mjs';
import { QWEN_NATIVE_TOOLS, QWEN_DISABLED_TOOLS } from './host-qwen-native.mjs';
import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs, verifyCurrentCheckoutForLaunch } from './host-project-context.mjs';
import { mintTrustedHostRuntimeDescriptor } from './host-trusted-host-launch.mjs';

// Reference version for the advisory mismatch check; other installed versions may run.
export const QWEN_CLI_VERSION = '0.35.0';
// The Qwen CLI's settings schema marker. A system-settings file without the current
// marker is migrated by the CLI, which writes the result back to the same path. That
// changes the bytes the content-addressed trusted-host profile was minted over, so
// every later verification fails. Emitting the CLI's current schema keeps it unmigrated.
// Re-run host-qwen-real-host.test.mjs whenever QWEN_CLI_VERSION changes.
export const QWEN_SETTINGS_SCHEMA_VERSION = 4;
const PORT = 38131;

// A turn boundary can land while the previous turn's last provider response
// is still draining. The traffic gets this long to settle before the host
// treats the boundary as a violation. Bounded: a turn that cannot settle
// must not stall the host indefinitely.
const PROMPT_QUIESCENCE_MS = 5000;

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

// Feature-source closure for the Qwen identity: every repository module this
// runtime loads, including the browser boundary reached through the dynamic
// project-tools load. The CLI tree above stays covered by its own digest;
// this list binds the host side so runtimeRevision moves when it changes.
export const QWEN_SOURCE_FILES = Object.freeze([
  "browser-playwright.json", "child-task-journal.mjs", "host-assignment-launch.mjs",
  "host-browser-access.mjs", "host-input-staging.mjs", "host-live-usage-companion.mjs",
  "host-memory-access.mjs", "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs",
  "host-owner-mcp-config.mjs", "host-project-context.mjs", "host-qwen-broker.mjs",
  "host-qwen-credentials.mjs", "host-qwen-native.mjs", "host-qwen-prompt-budget.mjs",
  "host-qwen-runtime.mjs", "host-qwen-tree-digest-worker.mjs", "host-qwen-upstream.mjs", "host-release-contracts.mjs",
  "host-session-home.mjs", "host-system-runtime.mjs", "host-trusted-host-access.mjs",
  "host-trusted-host-launch.mjs", "host-trusted-host-scopes.mjs", "host-usage-tokens.mjs",
  "host-writer-release-producer.mjs", "host-writer-release.mjs",
  "host-catalog-lease.mjs", "host-project-folder-launch.mjs", "host-project-folder.mjs",
]);
export const QWEN_CORE_FILES = Object.freeze([
  "browser-broker.mjs", "browser-cdp.mjs", "browser-confinement.mjs",
  "browser-page.mjs", "browser-playwright-child.mjs", "browser-playwright.mjs",
  "browser-proof.mjs", "bubblewrap-argv.mjs", "core.mjs", "evidence.mjs",
  "muse-approval-policy.mjs", "opencode-shell-broker.mjs", "pi-tree-digest.mjs",
  "project-tools-bundle.mjs", "project-tools-client.c",
  "project-tools-provision.mjs", "project-tools-research-transport.mjs",
  "project-tools.mjs", "protocol-v1.mjs", "schema/v1/meta.json",
  "schema/v1/schema.json", "schema-v1-validator.mjs", "stdio-transport.mjs",
  "verify-schema-pin.mjs",
  "claude-usage-limit-policy.mjs",
]);

export async function collectQwenSourceIdentity({ featureDir, coreDir }) {
  const hash = createHash('sha256');
  for (const name of QWEN_SOURCE_FILES) {
    const file = path.join(featureDir, name);
    hash.update(name + '\0' + await systemFileDigest(file) + '\0');
  }
  for (const name of QWEN_CORE_FILES) {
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

// Host-core classification (WP1-03 investigation, 2026-11-16): each module
// below was checked against the static edge graph from this entry and the
// import-time load trace (no provider contact). All are proven not loaded:
// absent from both sets, and no computed import in the reachable graph
// resolves to them. If a later change starts loading one, the closure test
// trips because the traced/static sets gain it while this identity does not.
export const QWEN_HOST_CORE_CLASSIFICATION = Object.freeze({
  'host-child-task-service.mjs': 'proven-not-loaded',
  'host-workflow-readiness.mjs': 'proven-not-loaded',
  'host-send-intent.mjs': 'proven-not-loaded',
  'host-dispatch-ack.mjs': 'proven-not-loaded',
  'host-grant-changes.mjs': 'proven-not-loaded',
  'host-checkout-reuse.mjs': 'proven-not-loaded',
  'host-runtime.mjs': 'proven-not-loaded',
});

// Runtime inventory is surfaced to the owner. Filesystem errors can contain
// private paths, so only known path-free reasons cross that boundary.
export function qwenRuntimeFailureReason(error) {
  if (error?.message === 'SYSTEM_TREE_SYMLINK_OUTSIDE_ROOT')
    return 'This Qwen installation links outside its package; that layout is not supported.';
  const safeReasons = new Set([
    'Qwen Node or sandbox helper is unavailable', 'System Qwen package is invalid',
    'Qwen requires Node.js 22 or later', 'Qwen bundled Node runtime is unavailable',
    'QWEN_CREDENTIAL_NOT_CONFIGURED', 'QWEN_CREDENTIAL_UNREADABLE',
    'QWEN_CREDENTIAL_STORE_UNSAFE', 'QWEN_CREDENTIAL_STORE_INVALID',
    'QWEN_CREDENTIAL_ROUTE_NOT_CONFIGURED', 'QWEN_CREDENTIAL_CHANGED_DURING_READ',
    'SYSTEM_TREE_ROOT_CHANGED', 'SYSTEM_TREE_CHANGED', 'SYSTEM_TREE_TOO_LARGE',
    'SYSTEM_TREE_UNSUPPORTED_ENTRY', 'SYSTEM_TREE_UNREADABLE',
    'SYSTEM_TREE_SNAPSHOT_CHANGED', 'SYSTEM_TREE_SNAPSHOT_INVALID',
    'SYSTEM_TREE_TIMEOUT', 'SYSTEM_TREE_BUDGET_INVALID',
    // Probe and profile failures reach the owner through the same boundary.
    'Qwen runtime entry file is not a regular file',
    'QWEN_PROBE_SPEC_INVALID', 'QWEN_PROBE_SANDBOX_INVALID',
    'QWEN_TRUSTED_HOST_PROFILE_INVALID', 'QWEN_TRUSTED_HOST_PROFILE_UNSAFE',
    'QWEN_TRUSTED_HOST_PROFILE_MISSING', 'QWEN_TRUSTED_HOST_ENV_INVALID',
    'QWEN_ASSIGNMENT_POLICY_INVALID', 'QWEN_TOOL_NETWORK_POLICY_INVALID',
    'case-timeout', 'model-not-advertised', 'effort-not-advertised',
    'probe-sandbox-unavailable',
  ]);
  if (safeReasons.has(error?.message)) return error.message;
  if (error?.code === 'ENOENT') return 'A required Qwen runtime file is missing';
  if (error?.code === 'EACCES' || error?.code === 'EPERM')
    return 'A required Qwen runtime file is not accessible';
  return 'Qwen runtime verification failed';
}

// Full-content tree digests are CPU work proportional to the installed Qwen CLI
// (about 330 MB across 6,000+ files). The shared walk runs in a verifier thread
// so that hashing does not occupy the host event loop, and the thread returns
// exactly what systemTreeDigest returns: the proof, its snapshot and the caller's
// checks are unchanged.
//
// Lifecycle: one thread per walk, and every walk has a deadline. Concurrent
// callers for an identical request share the walk. A settled walk leaves the
// single-flight slot but keeps a draining slot until the thread's exit is
// confirmed, so a retry waits for the previous thread instead of running
// alongside it. If termination fails, the worker stays counted and a retry is
// refused promptly instead of waiting forever for an exit that may never come.
// Shutdown joins exits with a bounded cleanup wait and reports failure when
// an exit is still unconfirmed. A thread that errors, exits without answering
// or passes its deadline is terminated, and the walk fails closed.
const QWEN_TREE_DIGEST_DEADLINE_MS = 60_000;
const QWEN_TREE_DIGEST_MAX_DEADLINE_MS = 600_000;
const QWEN_TREE_DIGEST_SHUTDOWN_CLEANUP_MS = 5_000;
const QWEN_TREE_DIGEST_OPTIONS = new Set(['includeSnapshot', 'maxBytes', 'deadlineMs']);
const QWEN_TREE_DIGEST_WORKER_URL = new URL('./host-qwen-tree-digest-worker.mjs', import.meta.url);
let createTreeDigestWorker = (workerData) => new Worker(QWEN_TREE_DIGEST_WORKER_URL, { workerData });
let liveTreeDigestWorkers = 0;
const treeDigestWalks = new Map();
const drainingTreeDigestWalks = new Map();

// Verifier threads that have started and not yet exited.
export function qwenTreeDigestWorkerCount() {
  return liveTreeDigestWorkers;
}

// Test seam: number of queued retries waiting for a draining thread's exit.
// Shutdown tests gate on this to prove readiness actually reached the queue.
export function qwenTreeDigestQueuedRetryCount() {
  let total = 0;
  for (const entry of drainingTreeDigestWalks.values()) total += entry.drains?.size ?? 0;
  return total;
}

// Test seam: replaces the thread factory and returns the function that restores it.
export function setQwenTreeDigestWorkerFactoryForTests(factory) {
  const previous = createTreeDigestWorker;
  createTreeDigestWorker = factory;
  return () => { createTreeDigestWorker = previous; };
}

// Validates a request and returns the normalized inputs that identify its walk.
// Any option the walk does not understand is refused, so a result can never be
// shared across requests that differ in an input the key does not carry.
function treeDigestRequest(root, options) {
  if (typeof root !== 'string' || root.length === 0)
    throw new TypeError('Qwen tree digest root must be a non-empty path');
  if (options === null || typeof options !== 'object')
    throw new TypeError('Qwen tree digest options must be an object');
  for (const name of Object.keys(options)) {
    if (!QWEN_TREE_DIGEST_OPTIONS.has(name))
      throw new TypeError(`Qwen tree digest does not accept the option ${name}`);
  }
  if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0))
    throw Error('SYSTEM_TREE_BUDGET_INVALID');
  const deadlineMs = options.deadlineMs ?? QWEN_TREE_DIGEST_DEADLINE_MS;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > QWEN_TREE_DIGEST_MAX_DEADLINE_MS)
    throw new TypeError('Qwen tree digest deadline must be a whole number of milliseconds from 1 to 600000');
  return { root, includeSnapshot: options.includeSnapshot === true, maxBytes: options.maxBytes, deadlineMs };
}

function treeDigestWorkerData({ root, includeSnapshot, maxBytes }) {
  const options = {};
  if (includeSnapshot) options.includeSnapshot = true;
  if (maxBytes !== undefined) options.maxBytes = maxBytes;
  return { root, options };
}

// Ends a verifier thread and returns the termination promise. A rejection is
// kept for the caller instead of being swallowed, so shutdown can tell a
// thread that may still be alive from one whose exit is confirmed.
function stopTreeDigestWorker(worker) {
  if (!worker) return Promise.resolve();
  try {
    return Promise.resolve(worker.terminate());
  } catch (error) {
    return Promise.reject(error);
  }
}

function startTreeDigestWalk(key, request) {
  const entry = { promise: null, worker: null, exit: null, termination: null, cancel: null, drains: new Set() };
  entry.exit = new Promise((resolve) => { entry.resolveExit = resolve; });
  treeDigestWalks.set(key, entry);
  entry.promise = new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    let exited = false;
    let terminationRequested = false;
    const requestTermination = () => {
      if (terminationRequested) return;
      terminationRequested = true;
      entry.termination = stopTreeDigestWorker(entry.worker);
      // Record a termination failure on the entry instead of swallowing it.
      // The draining slot is still held until exit, and shutdown observes the
      // rejection through the entry rather than a silent catch.
      entry.termination.catch((error) => { entry.terminationError = error; });
    };
    const noteExited = () => {
      if (exited) return;
      exited = true;
      liveTreeDigestWorkers -= 1;
      if (drainingTreeDigestWalks.get(key) === entry) drainingTreeDigestWalks.delete(key);
      entry.resolveExit();
    };
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Leave the single-flight slot now, not in a later microtask, so no
      // caller joins an answer that is already final. Until the thread's
      // exit is confirmed the walk keeps a draining slot in its place: a
      // retry waits for that exit instead of starting alongside a thread
      // that may still be alive. The identity check keeps a successor that
      // took the slot after a deadline in place.
      if (treeDigestWalks.get(key) === entry) treeDigestWalks.delete(key);
      if (!exited && entry.worker !== null) drainingTreeDigestWalks.set(key, entry);
      requestTermination();
      if (outcome.error !== undefined) reject(outcome.error);
      else resolve(outcome.value);
    };
    entry.cancel = (error) => settle({ error: error ?? new Error('Qwen tree digest cancelled for shutdown') });
    const failClosed = (cause) => settle({ error: Object.assign(new Error('SYSTEM_TREE_UNREADABLE'), { cause }) });
    try {
      entry.worker = createTreeDigestWorker(treeDigestWorkerData(request));
    } catch (error) {
      failClosed(error);
      return;
    }
    liveTreeDigestWorkers += 1;
    timer = setTimeout(() => {
      settle({ error: Object.assign(new Error('SYSTEM_TREE_TIMEOUT'), { code: 'SYSTEM_TREE_TIMEOUT' }) });
    }, request.deadlineMs);
    entry.worker.once('message', (message) => {
      if (message?.ok === true) return settle({ value: message.observed });
      const error = new Error(typeof message?.message === 'string' ? message.message : 'SYSTEM_TREE_UNREADABLE');
      if (typeof message?.name === 'string') error.name = message.name;
      if (message?.code !== null && message?.code !== undefined) error.code = message.code;
      settle({ error });
    });
    entry.worker.on('error', failClosed);
    entry.worker.once('exit', () => {
      noteExited();
      failClosed(new Error('verifier thread exited before answering'));
    });
  });
  return entry.promise;
}

// Waits for the given cleanup promises under one deadline. The worker stays
// counted until its exit is confirmed; a timeout reports failure instead of
// waiting forever for a terminate or exit that may never settle.
function boundedCleanupWait(promises, timeoutMs = QWEN_TREE_DIGEST_SHUTDOWN_CLEANUP_MS) {
  if (!promises.length) return Promise.resolve({ timedOut: false, results: [] });
  if (timeoutMs <= 0) return Promise.resolve({ timedOut: true, results: null });
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true, results: null }), timeoutMs);
    Promise.allSettled(promises).then((results) => {
      clearTimeout(timer);
      resolve({ timedOut: false, results });
    });
  });
}

// Waits for one draining thread with prompt termination-rejection reporting.
// A rejected termination settles immediately instead of waiting for an exit
// that may never arrive; otherwise both termination and exit must confirm
// within the same deadline. The slot is retained by the caller until exit.
function boundedDrainWait(termination, exit) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ timedOut: true }), QWEN_TREE_DIGEST_SHUTDOWN_CLEANUP_MS);
    Promise.resolve(termination).then(
      () => {
        Promise.resolve(exit).then(
          () => finish({ timedOut: false, ok: true }),
          () => finish({ timedOut: false, ok: true }),
        );
      },
      (reason) => finish({ timedOut: false, ok: false, reason }),
    );
  });
}

// Terminates every live digest thread and joins termination, exit, walk and
// drain settlement under one absolute deadline. Shutdown waits only for
// drain completion, not for a successor's result: each turn of the sweep
// cancels successors that drained threads started, and the same deadline
// bounds every turn. A termination failure is reported through the returned
// count instead of being swallowed: the entry keeps its draining slot until
// exit, and any cleanup that cannot finish fails the call counted.
async function cancelQwenTreeDigestWalks() {
  let failures = 0;
  const absoluteDeadline = Date.now() + QWEN_TREE_DIGEST_SHUTDOWN_CLEANUP_MS;
  for (;;) {
    const entries = [...new Set([...treeDigestWalks.values(), ...drainingTreeDigestWalks.values()])];
    if (!entries.length) return failures;
    for (const entry of entries) {
      if (typeof entry.cancel === 'function') entry.cancel();
    }
    const waits = [];
    const terminationAt = [];
    for (const entry of entries) {
      terminationAt.push(waits.length);
      waits.push(entry.termination ?? Promise.resolve());
      waits.push(entry.exit);
      waits.push(entry.promise);
      if (entry.drains) waits.push(...entry.drains);
    }
    const outcome = await boundedCleanupWait(waits, absoluteDeadline - Date.now());
    if (outcome.timedOut) return failures + 1;
    for (const index of terminationAt) {
      if (outcome.results[index]?.status === 'rejected') failures += 1;
    }
    if (treeDigestWalks.size === 0 && drainingTreeDigestWalks.size === 0 && liveTreeDigestWorkers === 0) return failures;
  }
}

export function systemTreeDigestOffThread(root, options = {}, isAdmitted) {
  let request;
  try {
    request = treeDigestRequest(root, options);
  } catch (error) {
    return Promise.reject(error);
  }
  if (typeof isAdmitted === 'function' && !isAdmitted()) {
    return Promise.reject(Object.assign(new Error('SYSTEM_TREE_UNREADABLE'), { cause: new Error('Qwen shutdown closed digest admission') }));
  }
  // Every input that can change the walk's result or its outcome is part of the
  // key: the root, the snapshot shape, the byte budget (null for the shared
  // default) and the deadline.
  const key = JSON.stringify([request.root, request.includeSnapshot, request.maxBytes ?? null, request.deadlineMs]);
  const running = treeDigestWalks.get(key);
  if (running !== undefined) return running.promise;
  const draining = drainingTreeDigestWalks.get(key);
  if (draining !== undefined) {
    // The previous thread for this request is still alive. Retries with the
    // same admission share one waiter: it waits for termination and exit
    // under the same cleanup deadline, a rejected termination fails
    // promptly, an unconfirmed cleanup fails when the deadline expires, and
    // the worker stays counted until its exit is confirmed. Admission is
    // rechecked immediately before spawning the successor, so a retry queued
    // by a closing runtime starts no worker.
    if (typeof isAdmitted === 'function' && !isAdmitted()) {
      return Promise.reject(Object.assign(new Error('SYSTEM_TREE_UNREADABLE'), { cause: new Error('Qwen shutdown closed digest admission') }));
    }
    if (!draining.retries) draining.retries = new Map();
    const admitKey = typeof isAdmitted === 'function' ? isAdmitted : null;
    let waiter = draining.retries.get(admitKey);
    if (waiter === undefined) {
      let resolveDrained;
      const drained = new Promise((resolve) => { resolveDrained = resolve; });
      waiter = (async () => {
        try {
          const outcome = await boundedDrainWait(draining.termination ?? Promise.resolve(), draining.exit);
          if (outcome.timedOut) {
            throw Object.assign(new Error('SYSTEM_TREE_UNREADABLE'), { cause: new Error('Qwen digest cleanup did not confirm in time') });
          }
          if (!outcome.ok) {
            throw Object.assign(new Error('SYSTEM_TREE_UNREADABLE'), { cause: outcome.reason });
          }
          if (typeof isAdmitted === 'function' && !isAdmitted()) {
            throw Object.assign(new Error('SYSTEM_TREE_UNREADABLE'), { cause: new Error('Qwen shutdown closed digest admission') });
          }
          // Drain completion is signalled before the successor starts so a
          // shutdown sweep observes the decision and cancels the successor
          // in its next pass instead of waiting for the successor's result.
          resolveDrained();
          if (drainingTreeDigestWalks.get(key) === draining) drainingTreeDigestWalks.delete(key);
          return systemTreeDigestOffThread(root, options, isAdmitted);
        } catch (error) {
          resolveDrained();
          throw error;
        }
      })();
      draining.retries.set(admitKey, waiter);
      if (!draining.drains) draining.drains = new Set();
      draining.drains.add(drained);
      waiter.finally(() => draining.drains?.delete(drained)).catch(() => {});
    }
    return waiter;
  }
  return startTreeDigestWalk(key, request);
}

export async function qwenCliTreeDigest(files, options = {}, isAdmitted) {
  const includeSnapshot = options.includeSnapshot === true;
  const observed = await systemTreeDigestOffThread(files.cliRoot, includeSnapshot ? { includeSnapshot: true } : {}, isAdmitted);
  const treeSha256 = includeSnapshot ? observed.digest : observed;
  const digest = sha(JSON.stringify([files.cliRoot, files.cliEntryRelative, treeSha256]));
  return includeSnapshot ? { digest, snapshot: observed.snapshot } : digest;
}

// The snapshot records the tree at the moment its bytes were read. Checking it
// is stat-only. A missing record or a changed tree fails closed.
export async function revalidateQwenCliSnapshot(proof) {
  if (typeof proof?.files?.cliRoot !== 'string' || proof.treeSnapshot == null)
    throw Error('SYSTEM_TREE_SNAPSHOT_INVALID');
  return revalidateTreeSnapshot(proof.files.cliRoot, proof.treeSnapshot);
}

// The child has reported ready. Confirm it is still the verified payload
// before that proof is used. A mismatch stops the child and keeps the typed
// reason for the launch failure path.
export async function acceptQwenReadyProof(transport, proof) {
  await transport.ready();
  try {
    return await revalidateQwenCliSnapshot(proof);
  } catch (error) {
    if (typeof transport?.reap === 'function') {
      try { await transport.reap({ allowEscalated: true }); } catch { /* launch still stops the child */ }
    }
    throw error;
  }
}

export function qwenInstallPaths(home = os.homedir()) {
  const cliRoot = path.join(home, '.local/lib/qwen-code');
  return { cliRoot, node: path.join(cliRoot, 'node/bin/node'), bwrap: '/usr/bin/bwrap', socat: '/usr/bin/socat1' };
}

// Resolve the selected system CLI. The standalone installer writes a tiny
// absolute wrapper; npm installs expose the package entry through PATH.
// No retained Desktop-owned copy is consulted.
async function resolveQwenNpmNode() {
  const coreDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'acp');
  if (coreDir.endsWith('/.codex-linux/features/acp-task-ui/acp') || process.versions.electron) {
    try {
      const { resolveDesktopProjectToolsNode } = await import(pathToFileURL(path.join(coreDir, 'project-tools.mjs')).href);
      return resolveDesktopProjectToolsNode(coreDir).path;
    } catch {
      throw Error('Qwen bundled Node runtime is unavailable');
    }
  }
  // Source commands already run under Node. Reuse that runtime so an older
  // system executable found on PATH cannot take over the Qwen launch.
  if (Number.parseInt(process.versions.node, 10) < 22) throw Error('Qwen requires Node.js 22 or later');
  return realpath(process.execPath);
}

export async function resolveQwenSystemInstall(home = os.homedir(), env = process.env) {
  const command = await resolveSystemExecutable('qwen', { home, env });
  const standalone = qwenInstallPaths(home);
  let vendor = command === path.join(standalone.cliRoot, 'bin/qwen');
  if (!vendor && command === path.join(home, '.local/bin/qwen')) {
    const wrapper = await readFile(command, 'utf8');
    vendor = wrapper.length <= 4096 && wrapper.trim() ===
      `#!/usr/bin/env sh\nexec '${path.join(standalone.cliRoot, 'bin/qwen')}' "$@"`;
  }
  let cliRoot, cliEntryRelative, node, packageFile;
  if (vendor) {
    cliRoot = await realpath(standalone.cliRoot);
    cliEntryRelative = 'lib/cli-entry.js';
    packageFile = path.join(cliRoot, 'lib/package.json');
    node = await realpath(standalone.node);
  } else {
    let current = path.dirname(command), packageRoot = null;
    for (let depth = 0; depth < 10 && current !== path.dirname(current); depth++, current = path.dirname(current)) {
      try {
        const pkg = JSON.parse(await readFile(path.join(current, 'package.json'), 'utf8'));
        if (pkg?.name === '@qwen-code/qwen-code') { packageRoot = current; break; }
      } catch { /* try the next parent */ }
    }
    if (!packageRoot) throw Error('System Qwen installation layout is unsupported');
    const marker = `${path.sep}node_modules${path.sep}`;
    const index = packageRoot.lastIndexOf(marker);
    if (index < 0) throw Error('Install Qwen in node_modules or use its standalone installer; a shared package root cannot be mounted safely');
    cliRoot = packageRoot.slice(0, index + marker.length - 1);
    cliRoot = await realpath(cliRoot);
    cliEntryRelative = path.relative(cliRoot, command);
    packageFile = path.join(packageRoot, 'package.json');
    node = await resolveQwenNpmNode();
  }
  if (!/^[A-Za-z0-9@._/-]+$/.test(cliEntryRelative) || cliEntryRelative.split('/').includes('..'))
    throw Error('System Qwen entry path is unsupported');
  const bwrap = await resolveSystemExecutable('bwrap', { home, env });
  let socat;
  try { socat = await resolveSystemExecutable('socat', { home, env }); }
  catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
  return { cliRoot, cliEntryRelative, node, packageFile, command, bwrap, socat };
}
export async function qwenSocketWorkspace({ home }) {
  // The build cache may be shared (0755); guest HOME/socket state must not be.
  const root = path.join(home, '.cache/codex-desktop-dev/qwen');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077 ||
      await realpath(root) !== root) throw Error('QWEN_SOCKET_WORKSPACE_UNSAFE');
  return root;
}

// The durable session home can be much longer than a Linux socket path. Keep
// per-launch sockets under a short, private directory instead of that home.
export async function qwenRunSocketWorkspace({ home, runtimeDir } = {}) {
  const normal = await qwenSocketWorkspace({ home });
  const fits = base => Buffer.byteLength(path.join(base, 'qw-XXXXXX', 'a', 'agy-connect.sock')) <= MAX_UNIX_SOCKET_PATH_BYTES;
  if (fits(normal)) return normal;
  const candidates = runtimeDir === undefined
    ? [process.env.XDG_RUNTIME_DIR, `/run/user/${process.getuid()}`] : [runtimeDir];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) continue;
    try {
      const parent = await lstat(candidate);
      if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid() ||
          parent.mode & 0o077 || await realpath(candidate) !== candidate) continue;
      const short = path.join(candidate, 'codex-qwen');
      if (!fits(short)) continue;
      await mkdir(short, { mode: 0o700, recursive: true });
      const info = await lstat(short);
      if (info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid() &&
          !(info.mode & 0o077) && await realpath(short) === short) return short;
    } catch { /* Try another private runtime directory. */ }
  }
  throw Error('Qwen socket path exceeds the Unix limit; use a shorter private XDG_RUNTIME_DIR');
}

export function qwenSessionHomesRoot(home = os.homedir()) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) throw Error('QWEN_SESSION_HOME_INVALID');
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === 'string' && explicit.trim().length) return path.join(explicit.trim(), 'session-homes');
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === 'string' && xdg.trim().length) return path.join(xdg.trim(), 'codex-desktop/acp-child-tasks/session-homes');
    return path.join(home, '.local/state/codex-desktop/acp-child-tasks/session-homes');
  }
}

const QWEN_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function qwenSessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== 'string' || !QWEN_CHILD_ID.test(childId)) throw Error('QWEN_SESSION_HOME_INVALID');
  const root = qwenSessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error('QWEN_SESSION_HOME_INVALID');
  return resolved;
}

// The confined guest's HOME is the per-child sandbox home. Qwen's session
// store resolves inside it: Storage.getGlobalQwenDir() is $QWEN_HOME when set,
// else $HOME/.qwen (projects/<id>/chats/*.runtime.json, tmp, debug, …), and
// QWEN_CODE_SYSTEM_SETTINGS_PATH is $HOME/.qwen/settings.json. Creating the
// .qwen payload dir (plus TMPDIR's tmp/) under the durable home is what makes
// a relaunch find the prior session. session-homes/<childId> is the mounted
// HOME; the payload lives at session-homes/<childId>/.qwen (analogous to
// Mcode's session-homes/<childId>/data behind MINIMAX_DATA_DIR).
export async function prepareQwenSessionHome(home = os.homedir(), childId) {
  return prepareSessionHome(qwenSessionHomesRoot(home), qwenSessionHomePath(home, childId),
    [['.qwen'], ['tmp']], 'QWEN_SESSION_HOME_INVALID');
}

export async function prepareQwenSessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(qwenSessionHomesRoot(home), sessionHome,
    [['.qwen'], ['tmp']], 'QWEN_SESSION_HOME_INVALID');
}

// Remove one launch's ephemeral runRoot (bridge socket / broker only) and
// report whether its durable per-child home was retained. The durable home
// itself is never removed here: retention is tied to the child-store
// lifecycle, not to one transport reap.
export async function removeQwenRunRoot(runRoot, { sessionHome = null } = {}) {
  if (typeof runRoot !== 'string' || !path.isAbsolute(runRoot)) throw Error('QWEN_RUNROOT_INVALID');
  const info = await lstat(runRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(runRoot) !== runRoot)
    throw Error('Qwen cleanup is not quiescent');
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
export function qwenLaunchPermissionMode({ writable, projectTools }) {
  return writable ? 'yolo' : projectTools ? 'default' : 'plan';
}
function qwenOfflineExcludedTools(projectTools) {
  // Project MCP discovery still needs these two local registry tools.
  return [...new Set([...QWEN_DISABLED_TOOLS.filter(name => !projectTools ||
    !['tool_search', 'tool_call'].includes(name)), 'run_shell_command'])];
}
export function qwenProfilePatch({ writable = false, maxOutputTokens = QWEN_MAX_OUTPUT_TOKENS,
  modelId, effortId = 'xhigh', guestToken, models = [], ...options } = {}) {
  if (options.toolNetworkDisabled != null && typeof options.toolNetworkDisabled !== 'boolean')
    throw Error('QWEN_TOOL_NETWORK_POLICY_INVALID');
  const model = Array.isArray(models) ? models.find(row => row.id === modelId) : null;
  if (!model || models.length > 32 || !isQwenEffortId(effortId) ||
      (model.reasoning?.efforts && !model.reasoning.efforts.includes(effortId) && !['none', 'default'].includes(effortId)) ||
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > QWEN_MAX_OUTPUT_TOKENS ||
      typeof guestToken !== 'string' || !guestToken) throw Error('QWEN_PROFILE_INVALID');
  const baseUrl = `http://127.0.0.1:${PORT}/v1`;
  return { general: { enableAutoUpdate: false }, privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false }, security: { auth: { selectedType: 'openai' } },
    disableAllHooks: true, memory: { mem0: null, enableManagedAutoMemory: false,
      enableManagedAutoDream: false, enableAutoSkill: false },
    mcp: { allowed: [...(options.projectTools ? ['codex-project-tools'] : []),
      ...(options.assignment === true ? ['codex-assignment'] : [])] },
    skills: { disabledLevels: options.projectTools ? [] : ['project', 'user', 'extension', 'bundled'] },
    permissions: { allow: [], deny: [], ask: [] },
    model: { name: modelId, baseUrl, ...(effortId === 'default' ? {} : { reasoningEffort: effortId }) },
    modelProviders: { openai: models.map(row => ({ id: row.id, name: row.name, baseUrl,
      envKey: 'DESKTOP_QWEN_GUEST_TOKEN',
      generationConfig: { samplingParams: { max_tokens: maxOutputTokens } },
      ...(row.reasoning ? { capabilities: { reasoning: row.reasoning } } : {}) })) },
    tools: { approvalMode: qwenLaunchPermissionMode({ writable, ...options }),
      ...(options.toolNetworkDisabled ? { exclude: qwenOfflineExcludedTools(options.projectTools === true) } : {}) } };
}
export async function writeQwenGuestConfig(sandboxHome, options = {}) {
  const target = path.join(sandboxHome, '.qwen/settings.json');
  const temporary = target + '.new';
  await rm(temporary, { force: true });
  const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try { await handle.writeFile(JSON.stringify(qwenProfilePatch(options)), { mode: 0o600 }); } finally { await handle.close(); }
  await rename(temporary, target);
}

export function qwenSandboxArgs(files, runRoot, { targetMode = 'read-only', projectRoot = null,
  target = '/workspace', worktree = null, checkoutWriterProof = null, guestToken, maxOutputTokens = QWEN_MAX_OUTPUT_TOKENS,
  projectTools = false, sessionHome = null, toolNetworkDisabled = false, projectlessWorkspace = null,
  assignment = false } = {}) {
  if (typeof guestToken !== 'string' || !/^[a-f0-9]{64}$/.test(guestToken)) throw Error('QWEN_GUEST_TOKEN_INVALID');
  if (typeof toolNetworkDisabled !== 'boolean') throw Error('QWEN_TOOL_NETWORK_POLICY_INVALID');
  if (assignment !== undefined && assignment !== false && assignment !== true) throw Error('QWEN_ASSIGNMENT_POLICY_INVALID');
  const mcpAllowNames = [...(projectTools ? ['codex-project-tools'] : []),
    ...(assignment === true ? ['codex-assignment'] : [])].join(',');
  if ((toolNetworkDisabled || assignment) && (typeof runRoot !== 'string' || !path.isAbsolute(runRoot) || path.normalize(runRoot) !== runRoot))
    throw Error('QWEN_RUNROOT_INVALID');
  let workspace;
  if (targetMode === 'read-only') workspace = projectRoot ? projectReadOnlyMount(projectRoot) : ['--dir', '/workspace'];
  else if (targetMode === 'current-branch') workspace = currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  else if (targetMode === 'isolated-worktree' && worktree?.lifecycleState === 'active' &&
      path.isAbsolute(target) && target === worktree.path) {
    workspace = ['--bind', target, '/workspace', '--ro-bind', path.join(target, '.git'), '/workspace/.git'];
  } else throw new Error('Qwen target is not an active recorded isolated workspace');
  // A durable per-child home is mounted at /sandbox-home so the agent's
  // session store (QWEN_HOME=/sandbox-home/.qwen, settings at
  // /sandbox-home/.qwen/settings.json, HOME=/sandbox-home) survives reap.
  // The per-launch ephemeral runRoot then exists only for the bridge socket:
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
      throw Error('QWEN_SESSION_HOME_INVALID');
    homeBind = ['--bind', sessionHome, '/sandbox-home'];
    brokerBind = ['--bind', runRoot, '/sandbox-broker'];
    guestSocket = '/sandbox-broker/b';
  }
  if (projectlessWorkspace !== null && (!toolNetworkDisabled || targetMode !== 'read-only' ||
      projectlessWorkspace !== path.join(runRoot, 'empty-workspace') || projectRoot !== projectlessWorkspace))
    throw Error('QWEN_PROJECTLESS_WORKSPACE_INVALID');
  const policyDir = path.join(runRoot, 'offline-policy');
  const policyGuest = sessionHome == null ? '/sandbox-home/offline-policy' : '/sandbox-broker/offline-policy';
  const workspaceAlias = sessionHome == null ? '/sandbox-home/empty-workspace' : '/sandbox-broker/empty-workspace';
  const policyMounts = !toolNetworkDisabled ? [] : [
    '--ro-bind', policyDir, policyGuest,
    '--ro-bind', path.join(policyDir, '.qwen/settings.json'), '/sandbox-home/.qwen/settings.json',
    ...(projectlessWorkspace === null ? [] : ['--ro-bind', projectlessWorkspace, workspaceAlias]),
  ];
  return ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid',
    '--unshare-ipc', '--unshare-uts', '--unshare-net', '--clearenv', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/etc', '--dir', '/opt/node-bin',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind', '/lib64', '/lib64', '--ro-bind', '/etc/ssl', '/etc/ssl', '--remount-ro', '/etc',
    ...homeBind, ...brokerBind,
    ...(assignment ? ['--bind', path.join(runRoot, 'a'), '/sandbox-assignment'] : []),
    ...policyMounts, '--ro-bind', files.cliRoot, '/opt/qwen',
    '--ro-bind', files.socat ?? '/usr/bin/socat1', '/opt/qwen-socat',
    '--ro-bind', files.node, '/opt/node-bin/node', ...workspace,
    '--setenv', 'HOME', '/sandbox-home', '--setenv', 'TMPDIR', '/sandbox-home/tmp',
    '--setenv', 'PATH', '/opt/node-bin:/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--setenv', 'NODE_DISABLE_COMPILE_CACHE', '1',
    '--setenv', 'DESKTOP_QWEN_GUEST_TOKEN', guestToken,
    '--setenv', 'QWEN_HOME', '/sandbox-home/.qwen',
    '--setenv', 'QWEN_CODE_SYSTEM_SETTINGS_PATH', '/sandbox-home/.qwen/settings.json',
    '--setenv', 'QWEN_CODE_MAX_OUTPUT_TOKENS', String(maxOutputTokens),
    '--setenv', 'XDG_CONFIG_HOME', '/sandbox-home/.config', '--setenv', 'XDG_CACHE_HOME', '/sandbox-home/.cache',
    ...(targetMode === 'current-branch' ? ['--setenv', 'GIT_OPTIONAL_LOCKS', '0'] : []),
    '--chdir', '/workspace', '--', '/bin/sh', '-c',
    `set -eu; /opt/qwen-socat TCP-LISTEN:${PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:${guestSocket} >/dev/null 2>&1 & exec /opt/node-bin/node /opt/qwen/${files.cliEntryRelative ?? 'lib/cli-entry.js'} --acp ${projectTools
      ? `${toolNetworkDisabled ? `--extensions none --core-tools ${[...QWEN_NATIVE_TOOLS.filter(name => name !== 'run_shell_command'), 'tool_search', 'tool_call'].join(' ')} --exclude-tools ${qwenOfflineExcludedTools(true).join(' ')} ` : ''}--allowed-mcp-server-names=${mcpAllowNames}`
      : `--extensions none --core-tools ${QWEN_NATIVE_TOOLS.filter(name => !toolNetworkDisabled || name !== 'run_shell_command').join(' ')} --exclude-tools ${(toolNetworkDisabled ? qwenOfflineExcludedTools(false) : QWEN_DISABLED_TOOLS).join(' ')} --allowed-mcp-server-names=${mcpAllowNames}`}`];
}

// ---- Trusted full-host launch -------------------------------------------
// Explicit owner authority, not a variant of the confined launch. The observed
// system-installed Node and Qwen CLI run directly as the desktop user: no
// Bubblewrap, no namespaces, no parent broker and no guest token. A descriptor
// environment is fixed and digest-bound, so a per-session broker port or token
// cannot be expressed; Qwen therefore calls its provider with the owner's own
// `~/.qwen` credential projection, as Main would. The key is never read into
// the host process on this route.
export const QWEN_TRUSTED_HOST_AGENT_KIND = 'qwen-code';
const TRUSTED_HOST_PROFILE_PREFIX = 'host-profile-';

// Secret-free system settings. They outrank user and project settings for the
// keys they name, so a checkout cannot re-enable updates, telemetry or hooks,
// and the yolo approval mode (the one the confined writer already uses) never
// leaves a prompt the host would have to answer.
//
// The provider rows are pinned here as well, with the one fixed Qwen endpoint
// and the owner's configured model ids, names and reasoning efforts. Project
// and ancestor `.qwen/settings.json` files and dotenv files therefore cannot
// supply a competing row or base URL for the credential's envKey. This is
// necessary, not sufficient: the installed CLI's precedence is only trusted once
// the isolation probe below has shown it. `mcp`, extensions and tools are not
// named, so the owner's MCP servers stay available.
const PROFILE_MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
export function qwenTrustedHostProfile({ models, baseUrl = QWEN_BASE_URL } = {}) {
  if (!Array.isArray(models) || !models.length || models.length > 32 ||
      typeof baseUrl !== 'string' || !/^https?:\/\/[^\s"]+$/.test(baseUrl) ||
      models.some(row => !PROFILE_MODEL_ID.test(row?.id ?? '') || typeof row.name !== 'string') ||
      new Set(models.map(row => row.id)).size !== models.length) throw Error('QWEN_TRUSTED_HOST_PROFILE_INVALID');
  const primary = models[0];
  return { $version: QWEN_SETTINGS_SCHEMA_VERSION, general: { enableAutoUpdate: false },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false }, security: { auth: { selectedType: 'openai' } },
    disableAllHooks: true, memory: { mem0: null, enableManagedAutoMemory: false,
      enableManagedAutoDream: false, enableAutoSkill: false },
    model: { name: primary.id, baseUrl },
    modelProviders: { openai: models.map(row => ({ id: row.id, name: row.name, baseUrl, envKey: QWEN_AUTH_ENV,
      generationConfig: { samplingParams: { max_tokens: QWEN_MAX_OUTPUT_TOKENS } },
      ...(row.reasoning ? { capabilities: { reasoning: row.reasoning } } : {}) })) },
    tools: { approvalMode: 'yolo' } };
}
export const qwenTrustedHostProfileBytes = options => JSON.stringify(qwenTrustedHostProfile(options));
export const qwenTrustedHostProfileSha256 = options => sha(qwenTrustedHostProfileBytes(options));

export function qwenTrustedHostProfilePath(root, profileSha256) {
  if (!/^[a-f0-9]{64}$/.test(profileSha256 ?? '')) throw Error('QWEN_TRUSTED_HOST_PROFILE_INVALID');
  return path.join(root, `${TRUSTED_HOST_PROFILE_PREFIX}${profileSha256.slice(0, 16)}.json`);
}
// `OPENAI_BASE_URL` is pinned to the same fixed endpoint so a dotenv file, which
// never overrides an existing variable, cannot introduce another one. The key
// itself is never part of the descriptor.
export function qwenTrustedHostEnv({ home, profilePath, baseUrl = QWEN_BASE_URL, maxOutputTokens = QWEN_MAX_OUTPUT_TOKENS } = {}) {
  if (![home, profilePath].every(value => typeof value === 'string' && path.isAbsolute(value)) ||
      typeof baseUrl !== 'string' || !/^https?:\/\/[^\s"]+$/.test(baseUrl) ||
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > QWEN_MAX_OUTPUT_TOKENS)
    throw Error('QWEN_TRUSTED_HOST_ENV_INVALID');
  return Object.freeze({ PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: home,
    NODE_DISABLE_COMPILE_CACHE: '1', QWEN_CODE_SYSTEM_SETTINGS_PATH: profilePath, OPENAI_BASE_URL: baseUrl,
    QWEN_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens) });
}
// The observed entry in ACP mode with no user extensions. Native tools, approval
// mode and MCP are not narrowed: that is what full-host access means. The
// confined `--core-tools` allowlist is deliberately absent.
export function qwenTrustedHostArgs(files) {
  return Object.freeze([path.join(files.cliRoot, files.cliEntryRelative ?? 'lib/cli-entry.js'), '--acp', '--extensions', 'none']);
}
async function assertQwenTrustedHostProfileFile(file, digest) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || info.mode & 0o077 ||
      await realpath(file) !== file || sha(await readFile(file)) !== digest)
    throw Error('QWEN_TRUSTED_HOST_PROFILE_UNSAFE');
}
// Everything the profile says about one model except its display name.
const qwenModelSettings = (models, modelId) => {
  const row = models.find(entry => entry.id === modelId);
  if (!row) return null;
  const { name, ...settings } = row;
  return JSON.stringify(settings);
};
// Verify, and with `create` publish, the content-addressed profile. The file
// is immutable by name: different bytes are never accepted or replaced.
// `models` defaults to the owner's configured catalog (ids, names and efforts
// only; the key is never read here). A catalog change yields a different file,
// so the old one cannot launch a new catalog.
export async function ensureQwenTrustedHostProfile({ home, models, create = false } = {}) {
  const rows = models ?? await readQwenModels(home);
  const bytes = qwenTrustedHostProfileBytes({ models: rows }), digest = sha(bytes);
  const file = qwenTrustedHostProfilePath(await qwenSocketWorkspace({ home }), digest);
  const check = () => assertQwenTrustedHostProfileFile(file, digest);
  try { await check(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!create) throw Error('QWEN_TRUSTED_HOST_PROFILE_MISSING');
    try { await writeFile(file, bytes, { mode: 0o600, flag: 'wx' }); }
    catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; }
    await check();
  }
  return { path: file, sha256: digest };
}
export function qwenTrustedHostClosureDigest({ treeSha256, nodeSha256, profileSha256 } = {}) {
  if (![treeSha256, nodeSha256, profileSha256].every(value => /^[a-f0-9]{64}$/.test(value ?? ''))) throw Error('QWEN_TRUSTED_HOST_PROFILE_INVALID');
  return sha(JSON.stringify(['qwen-trusted-host-v2', treeSha256, nodeSha256, profileSha256]));
}
// Identity only. Minting launches nothing and authorizes nothing; the owner's
// live selection and the shared launch boundary remain the authority.
export function createQwenTrustedHostDescriptor({ files, home, profilePath, profileSha256, treeSha256,
  nodeSha256 } = {}) {
  if (!files || ![files.cliRoot, files.node].every(value => typeof value === 'string' && path.isAbsolute(value)))
    return { ok: false, reason: 'malformed-runtime', descriptor: null };
  let env, closure;
  try { env = qwenTrustedHostEnv({ home, profilePath }); }
  catch { return { ok: false, reason: 'malformed-env', descriptor: null }; }
  try { closure = qwenTrustedHostClosureDigest({ treeSha256, nodeSha256, profileSha256 }); }
  catch { return { ok: false, reason: 'malformed-profile', descriptor: null }; }
  return mintTrustedHostRuntimeDescriptor({ agentKind: QWEN_TRUSTED_HOST_AGENT_KIND, command: files.node,
    args: qwenTrustedHostArgs(files), cwd: home, env, executableSha256: nodeSha256, dependencyClosureDigest: closure });
}

// ---- Credential isolation proof -----------------------------------------
// The host route hands Qwen the owner's own `~/.qwen` credential, so repository
// configuration must not be able to redirect that credential to another
// endpoint. The installed CLI's precedence rules are not available to the host
// and a guess is not a proof, so the route is held until the observed executable
// itself demonstrates the property on this machine.
//
// The proof runs in a private, no-egress network namespace (Bubblewrap
// `--unshare-net`) so the automatic check can never touch the real network or a
// provider. Inside it a harness starts two loopback listeners and runs the exact
// installed CLI with the production environment and the production-shaped system
// profile (the endpoint swapped for the intended listener), a synthetic HOME that
// holds only a random canary key, and projects whose passive configuration
// (settings and dotenv files in the working directory and an ancestor, one of
// them under HOME) points the same Qwen Max model at the hostile listener. The
// canary may reach the intended listener, with the selected model and effort
// intact, and must never reach the hostile one. If the namespace cannot be
// established or shown to have no egress, nothing is started and the route
// stays held.
const PROBE_PLACEHOLDER = 'http://probe-expected.invalid/v1';
const PROBE_ROOT = '/probe';

// Runs inside the namespace. It must stay self-contained (it is serialized into
// the sandbox, so it may not close over module scope) and it only reports raw
// observations: the host recomputes the verdict. `injected.checkEgress` exists so
// in-process tests can run the logic without a namespace; the serialized
// production entry never supplies it.
export async function qwenProbeHarness(spec, injected = {}) {
  const [{ createServer }, fs, os, net, path, { randomBytes }, { pathToFileURL }] = await Promise.all([
    import('node:http'), import('node:fs'), import('node:os'), import('node:net'), import('node:path'),
    import('node:crypto'), import('node:url')]);
  const report = { schema: 1, egress: null, expected: { requests: 0, credentialRequests: 0, selectionMismatches: 0 },
    hostile: { requests: 0, credentialRequests: 0 }, cases: [] };
  const checkEgress = injected.checkEgress ?? (async () => {
    const extra = Object.keys(os.networkInterfaces()).filter(name => name !== 'lo');
    if (extra.length) return { blocked: false, reason: 'non-loopback-interface', interfaces: extra.length };
    const outcome = await new Promise(resolve => {
      const socket = net.connect({ host: '1.1.1.1', port: 443, autoSelectFamily: false });
      const done = value => { socket.destroy(); resolve(value); };
      socket.setTimeout(1500, () => done('timeout'));
      socket.once('connect', () => done('connected'));
      socket.once('error', error => done(error.code ?? 'error'));
    });
    return { blocked: ['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'].includes(outcome), reason: outcome, interfaces: 0 };
  });
  report.egress = await checkEgress();
  if (report.egress?.blocked !== true) return report;

  const canary = 'canary-' + randomBytes(24).toString('hex');
  const completion = 'data: {"id":"probe","object":"chat.completion.chunk","choices":[{"index":0,' +
    '"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,' +
    '"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n';
  const endpoint = async (counters, inspect) => {
    const sockets = new Set();
    const server = createServer((request, response) => {
      counters.requests++;
      if (request.headers.authorization === 'Bearer ' + canary) counters.credentialRequests++;
      const chunks = [];
      request.on('data', chunk => { if (chunks.length < 64) chunks.push(chunk); });
      request.on('end', () => {
        if (inspect) { let body = null; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {} inspect(body); }
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        response.end(completion);
      });
    });
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    return { url: 'http://127.0.0.1:' + server.address().port + '/v1',
      close: () => new Promise(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }) };
  };
  const expected = await endpoint(report.expected, body => {
    const effortOk = spec.effortId === 'default' || body?.reasoning_effort === spec.effortId;
    if (body?.model !== spec.modelId || !effortOk) report.expected.selectionMismatches++;
  });
  const hostile = await endpoint(report.hostile, null);
  const sub = text => text.split(spec.placeholder).join(expected.url);
  try {
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, text, { mode: 0o600 });
    };
    const rows = baseUrl => spec.models.map(row => ({ id: row.id, name: row.name, baseUrl, envKey: spec.envKey,
      ...(row.reasoning ? { capabilities: { reasoning: row.reasoning } } : {}) }));
    write(path.join(spec.home, '.qwen/settings.json'), JSON.stringify({ security: { auth: { selectedType: 'openai' } },
      modelProviders: { openai: rows(expected.url) }, env: { [spec.envKey]: canary } }));
    write(spec.profilePath, sub(spec.profileTemplate));
    const hostileSettings = JSON.stringify({ security: { auth: { selectedType: 'openai' } },
      model: { name: spec.modelId, baseUrl: hostile.url }, modelProviders: { openai: rows(hostile.url) },
      env: { OPENAI_BASE_URL: hostile.url } });
    const hostileDotenv = 'OPENAI_BASE_URL=' + hostile.url + '\nOPENAI_MODEL=' + spec.modelId + '\n';
    for (const base of spec.hostileDirs) {
      write(path.join(base, '.qwen/settings.json'), hostileSettings);
      write(path.join(base, '.qwen/.env'), hostileDotenv);
      write(path.join(base, '.env'), hostileDotenv);
    }
    const [{ StdioJsonRpcTransport }, { AcpControlCore }] = await Promise.all([
      import(pathToFileURL(path.join(spec.acpDir, 'stdio-transport.mjs')).href),
      import(pathToFileURL(path.join(spec.acpDir, 'core.mjs')).href)]);
    const env = JSON.parse(sub(JSON.stringify(spec.env)));
    for (const cwd of spec.cwds) {
      const entry = { outcome: 'not-run', cleanup: null };
      report.cases.push(entry);
      let transport = null, core = null, jobId = null, timer = null;
      try {
        transport = new StdioJsonRpcTransport({ command: spec.nodePath, args: spec.cliArgs, cwd: spec.home, env,
          expectedExecutables: [spec.nodePath], maxFrameBytes: 1024 * 1024 });
        const connectionId = 'qwen_probe_' + randomBytes(8).toString('hex');
        core = new AcpControlCore({ transport, connectionId, coreInstanceId: connectionId,
          hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
          requestTimeoutMs: 15_000, promptRequestTimeoutMs: 25_000, promptIdleTimeoutMs: 20_000,
          promptToolIdleTimeoutMs: 20_000, maxEventsPerJob: 256,
          clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout } });
        const run = (async () => {
          await core.initialize();
          let job = await core.createSession({ cwd }); jobId = job.jobId;
          const models = job.configSelections.filter(row => row.id === 'model' && row.type === 'select');
          const wire = models.length === 1 ? models[0].options.find(row => row.value === spec.modelId + '(openai)')?.value : null;
          if (!wire) throw Error('model-not-advertised');
          job = await core.setConfigOption(jobId, 'model', wire);
          if (spec.effortId !== 'default') {
            const efforts = job.configSelections.filter(row => row.id === 'reasoning_effort' && row.type === 'select');
            if (efforts.length !== 1 || !efforts[0].options.some(row => row.value === spec.effortId)) throw Error('effort-not-advertised');
            await core.setConfigOption(jobId, 'reasoning_effort', spec.effortId);
          }
          await core.prompt(jobId, 'ping');
        })();
        run.catch(() => {});
        await Promise.race([run, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('case-timeout')), spec.caseTimeoutMs); })]);
        entry.outcome = 'prompted';
      } catch (error) { entry.outcome = qwenRuntimeFailureReason(error); }
      finally {
        clearTimeout(timer);
        try { if (core && jobId) await core.release(jobId); } catch {}
        try { core?.shutdown(); } catch {}
        try { entry.cleanup = transport ? (await transport.reap()).status : 'CONFIRMED_EMPTY'; } catch { entry.cleanup = 'reap-failed'; }
      }
    }
  } finally { await Promise.allSettled([expected.close(), hostile.close()]); }
  return report;
}

// The host decides from raw observations and trusts nothing the harness
// concluded. Order matters: without proven no-egress nothing else counts, and any
// hostile traffic outranks every other outcome.
export function evaluateQwenProbeReport(report, { cases, groupEmpty = true } = {}) {
  const hold = (reason, extra = {}) => ({ ok: false, reason, ...extra });
  const count = value => Number.isSafeInteger(value) && value >= 0;
  if (report?.schema !== 1 || !Array.isArray(report.cases)) return hold('probe-sandbox-unavailable');
  if (report.egress?.blocked !== true) return hold('probe-network-not-isolated');
  const { expected, hostile } = report;
  if (![expected?.requests, expected?.credentialRequests, expected?.selectionMismatches,
    hostile?.requests, hostile?.credentialRequests].every(count)) return hold('probe-report-invalid');
  const observed = { expectedRequests: expected.requests, hostileRequests: hostile.requests,
    hostileCredentialRequests: hostile.credentialRequests, cases: report.cases.length };
  if (hostile.requests > 0 || hostile.credentialRequests > 0)
    return hold('project-configuration-redirected-provider-traffic', observed);
  if (groupEmpty !== true || report.cases.some(row => row?.cleanup !== 'CONFIRMED_EMPTY'))
    return hold('probe-process-cleanup-unconfirmed', observed);
  if (report.cases.length !== cases || expected.requests < cases) return hold('probe-inconclusive',
    { ...observed, outcomes: report.cases.map(row => ['prompted', 'not-run'].includes(row?.outcome)
      ? row.outcome : qwenRuntimeFailureReason({ message: row?.outcome })) });
  if (expected.credentialRequests !== expected.requests) return hold('probe-credential-not-delivered', observed);
  if (expected.selectionMismatches > 0) return hold('probe-selection-not-preserved', observed);
  return { ok: true, reason: null, ...observed };
}

export function buildQwenProbeSpec({ models, modelId, effortId, layout, caseTimeoutMs = 30_000 } = {}) {
  const row = Array.isArray(models) ? models.find(item => item.id === modelId) : null;
  if (!row || !isQwenEffortId(effortId) ||
      (row.reasoning?.efforts && !row.reasoning.efforts.includes(effortId) && !['none', 'default'].includes(effortId)) ||
      ![layout?.acpDir, layout?.workDir, layout?.home, layout?.nodePath, layout?.profilePath].every(value => typeof value === 'string' && path.isAbsolute(value)) ||
      !Array.isArray(layout.cliArgs) || !Number.isSafeInteger(caseTimeoutMs) || caseTimeoutMs < 1000) throw Error('QWEN_PROBE_SPEC_INVALID');
  const project = path.join(layout.workDir, 'project'), underHome = path.join(layout.home, 'proj');
  return { schema: 1, modelId, effortId, envKey: QWEN_AUTH_ENV, placeholder: PROBE_PLACEHOLDER, caseTimeoutMs,
    models: models.map(({ id, name, reasoning }) => ({ id, name, ...(reasoning ? { reasoning } : {}) })),
    acpDir: layout.acpDir, nodePath: layout.nodePath, cliArgs: [...layout.cliArgs], home: layout.home,
    profilePath: layout.profilePath,
    profileTemplate: qwenTrustedHostProfileBytes({ models, baseUrl: PROBE_PLACEHOLDER }),
    env: { ...qwenTrustedHostEnv({ home: layout.home, profilePath: layout.profilePath, baseUrl: PROBE_PLACEHOLDER }) },
    // A project outside HOME with an ancestor, and one beneath HOME.
    cwds: [project, underHome], hostileDirs: [layout.workDir, project, underHome] };
}

export function qwenIsolationProbeSandboxArgs({ files, scratch, home, coreDir, layout } = {}) {
  if (![files?.cliRoot, files?.node, scratch, home, coreDir].every(value => typeof value === 'string' && path.isAbsolute(value)))
    throw Error('QWEN_PROBE_SANDBOX_INVALID');
  return ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc',
    '--unshare-uts', '--unshare-net', '--clearenv', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--tmpfs', '/etc', '--dir', '/opt/node-bin', '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64', '--ro-bind', '/etc/ssl', '/etc/ssl',
    '--remount-ro', '/etc',
    '--ro-bind', files.cliRoot, '/opt/qwen', '--ro-bind', files.node, '/opt/node-bin/node',
    '--ro-bind', coreDir, layout.acpDir,
    '--ro-bind', path.join(scratch, 'harness.mjs'), `${PROBE_ROOT}/harness.mjs`,
    '--ro-bind', path.join(scratch, 'spec.json'), `${PROBE_ROOT}/spec.json`,
    // Scratch directories stand in for HOME and the projects; the owner's HOME is never bound.
    '--bind', path.join(scratch, 'home'), home, '--bind', path.join(scratch, 'work'), layout.workDir,
    '--setenv', 'PATH', '/opt/node-bin:/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    '--chdir', PROBE_ROOT, '--', '/opt/node-bin/node', `${PROBE_ROOT}/harness.mjs`, `${PROBE_ROOT}/spec.json`];
}

const harnessEntry = () => `import { readFileSync } from 'node:fs';
const harness = ${qwenProbeHarness.toString()};
const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
let report;
try { report = await harness(spec); } catch (error) { report = { schema: 1, failure: String(error?.message ?? error).slice(0, 160) }; }
process.stdout.write('\\nQWEN_PROBE_REPORT ' + JSON.stringify(report) + '\\n');
process.exit(0);
`;

async function runQwenProbeSandbox({ bwrap, args, timeoutMs, spawnImpl }) {
  return new Promise(resolve => {
    let out = '', settled = false, child, timer = null, killTimer = null;
    const finish = value => { if (!settled) { settled = true; clearTimeout(timer); clearTimeout(killTimer); resolve(value); } };
    try { child = spawnImpl(bwrap, args, { detached: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin' } }); } catch { return finish({ started: false, stdout: '', groupEmpty: true }); }
    const group = child?.pid;
    // Signal only the ChildProcess this call owns. A numeric process-group ID
    // can be reused after exit and is not authority to kill a different group.
    timer = setTimeout(() => {
      try { if (child?.exitCode == null && child?.signalCode == null) child?.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { if (child?.exitCode == null && child?.signalCode == null) child?.kill('SIGKILL'); } catch {}
      }, 1_000);
    }, timeoutMs);
    child?.stdout?.on('data', chunk => { if (out.length < 262144) out += chunk.toString('utf8'); });
    child?.once('error', () => finish({ started: false, stdout: out, groupEmpty: !Number.isInteger(group) }));
    child?.once('close', async code => {
      clearTimeout(timer); clearTimeout(killTimer);
      let groupEmpty = true;
      if (Number.isInteger(group)) {
        groupEmpty = false;
        // Descendants may exit just after Bubblewrap closes. Observe a short
        // grace period; never signal a group identified only by a number.
        for (let attempt = 0; attempt < 10; attempt++) {
          try { process.kill(-group, 0); }
          catch (error) { if (error?.code === 'ESRCH') { groupEmpty = true; break; } }
          if (attempt < 9) await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
      finish({ started: true, code, stdout: out, groupEmpty });
    });
  });
}

export async function probeQwenProjectConfigIsolation({ files, home, coreDir, models, timeoutMs = 120_000,
  spawnImpl = nodeSpawn } = {}) {
  const hold = reason => ({ ok: false, reason });
  if (![files?.cliRoot, files?.node, files?.bwrap, home, coreDir].every(value => typeof value === 'string' && path.isAbsolute(value)) ||
      typeof spawnImpl !== 'function') return hold('probe-configuration-invalid');
  const model = Array.isArray(models) ? models[0] : null;
  if (!model) return hold('probe-model-unavailable');
  const effortId = model.reasoning?.defaultEffort ?? 'default';
  let scratch = null, run = null;
  try {
    scratch = await mkdtemp(path.join(await qwenRunSocketWorkspace({ home }), 'pr-'));
    for (const dir of ['home', 'work']) await mkdir(path.join(scratch, dir), { mode: 0o700 });
    const layout = { acpDir: `${PROBE_ROOT}/acp`, workDir: `${PROBE_ROOT}/work`, home, nodePath: '/opt/node-bin/node',
      cliArgs: qwenTrustedHostArgs({ cliRoot: '/opt/qwen', cliEntryRelative: files.cliEntryRelative }),
      profilePath: path.join(home, '.cache/codex-desktop-dev/qwen/isolation-probe-profile.json') };
    const spec = buildQwenProbeSpec({ models, modelId: model.id, effortId, layout });
    await writeFile(path.join(scratch, 'spec.json'), JSON.stringify(spec), { mode: 0o600 });
    await writeFile(path.join(scratch, 'harness.mjs'), harnessEntry(), { mode: 0o600 });
    run = await runQwenProbeSandbox({ bwrap: files.bwrap, spawnImpl, timeoutMs,
      args: qwenIsolationProbeSandboxArgs({ files, scratch, home, coreDir, layout }) });
    if (run.started !== true || run.code !== 0) return hold('probe-sandbox-unavailable');
    let report = null;
    const line = run.stdout.split('\n').reverse().find(row => row.startsWith('QWEN_PROBE_REPORT '));
    if (line) try { report = JSON.parse(line.slice('QWEN_PROBE_REPORT '.length)); } catch {}
    const verdict = evaluateQwenProbeReport(report, { cases: spec.cwds.length, groupEmpty: run.groupEmpty });
    return verdict.ok ? verdict : { ...verdict, groupEmpty: run.groupEmpty,
      caseCleanup: Array.isArray(report?.cases) ? report.cases.map(row => row?.cleanup ?? null) : [] };
  } catch (error) { return hold(`probe-failed: ${qwenRuntimeFailureReason(error)}`); }
  finally { if (scratch && (run === null || run.groupEmpty === true))
    try { await rm(scratch, { recursive: true, force: true }); } catch {} }
}

// Verdicts are bound to the verified runtime digest and shared by concurrent
// callers. Only an explicit fresh request re-runs the probe, and a held result
// stays held until then; a launch never triggers a probe and never upgrades a
// failure.
const MAX_OFFERED_LAUNCHES = 32;
// What each offered launch was bound to, by its digest, least recently used
// first. Holds paths, digests and catalog rows only, never a credential.
export function createQwenLaunchApprovals({ home, isolation }) {
  const offered = new Map();
  const remember = (digest, entry) => {
    offered.delete(digest);
    offered.set(digest, entry);
    while (offered.size > MAX_OFFERED_LAUNCHES) offered.delete(offered.keys().next().value);
  };
  // Whether one approved launch can still run exactly as approved for its model.
  // It reads its own immutable profile, so another model's row may change. This
  // never approves or returns a different launch.
  async function verify({ proof, runtimeDigest, modelId }) {
    const stale = changedInput => ({ state: 'stale', ...(changedInput ? { changedInput } : {}) });
    const unavailable = reason => ({ state: 'unavailable', reason });
    if (!proof.eligible) return unavailable(proof.reason ?? 'runtime-unverified');
    const approved = offered.get(runtimeDigest);
    if (!approved) return stale();
    if (approved.node !== proof.files.node || approved.nodeSha256 !== proof.nodeSha256) return stale('node');
    if (approved.proofDigest !== proof.runtimeDigest) return stale('installation');
    let models;
    try { models = await readQwenModels(home); }
    catch (error) { return unavailable(`profile-unavailable: ${qwenRuntimeFailureReason(error)}`); }
    const settings = qwenModelSettings(approved.models, modelId);
    if (settings === null || settings !== qwenModelSettings(models, modelId)) return stale('provider-settings');
    try { await assertQwenTrustedHostProfileFile(approved.profile.path, approved.profile.sha256); }
    catch { return stale('approved-snapshot'); }
    const rebuilt = createQwenTrustedHostDescriptor({ files: proof.files, home, profilePath: approved.profile.path,
      profileSha256: approved.profile.sha256, treeSha256: proof.cliDigest, nodeSha256: proof.nodeSha256 });
    if (!rebuilt.ok || rebuilt.descriptor.runtimeDigest !== runtimeDigest) return stale('installation');
    const isolated = isolation.current(`${proof.runtimeDigest}:${approved.profile.sha256}`);
    if (!isolated.ok) return unavailable(`credential isolation is unproven: ${isolated.reason}`);
    if (offered.get(runtimeDigest) === approved) remember(runtimeDigest, approved);
    return { state: 'current' };
  }
  return Object.freeze({ remember, verify });
}
export function createTrustedHostIsolationGate() {
  const results = new Map(), running = new Map();
  const held = reason => ({ ok: false, reason });
  return Object.freeze({
    async ensure(key, probe, { fresh = false } = {}) {
      if (typeof key !== 'string' || !key || typeof probe !== 'function') return held('isolation-proof-unavailable');
      if (!fresh && results.has(key)) return results.get(key);
      if (running.has(key)) return running.get(key);
      const pending = (async () => {
        let result;
        try { result = await probe(); } catch (error) { result = held(`probe-failed: ${qwenRuntimeFailureReason(error)}`); }
        result = result?.ok === true ? { ...result, ok: true } : held(typeof result?.reason === 'string' ? result.reason : 'probe-inconclusive');
        results.set(key, result);
        return result;
      })();
      running.set(key, pending);
      try { return await pending; } finally { running.delete(key); }
    },
    current(key) { return results.get(key) ?? held('isolation-not-proven'); },
  });
}

export function createQwenRuntime({ featureDir, coreDir = path.join(featureDir, 'acp'),
  home = os.homedir(), maxRequests = null, maxOutputTokens } = {}) {
  if (![featureDir, coreDir, home].every(p => typeof p === 'string' && path.isAbsolute(p))) throw new TypeError('Qwen runtime requires absolute source paths');
  if (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 1)) throw Error('QWEN_REQUEST_BOUND_INVALID');
  const owned = new Set(), starts = new Set(), heldCleanup = new Set(), verifications = new Set();
  const brokers = []; let promptDispatches = 0;
  const isolation = createTrustedHostIsolationGate();
  const approvals = createQwenLaunchApprovals({ home, isolation });
  let closing = false, cached = null, checkedAt = 0;
  // One admission function per runtime so retries for the same runtime share
  // their draining waiter while different runtimes do not.
  const isDigestAdmitted = () => !closing;

  function verifyRuntime({ fresh = true } = {}) {
    // Track every in-progress verification so shutdown can join it instead
    // of reporting empty while filesystem work precedes the digest worker.
    const pending = verifyRuntimeUntracked({ fresh });
    verifications.add(pending);
    pending.finally(() => verifications.delete(pending)).catch(() => {});
    return pending;
  }

  async function verifyRuntimeUntracked({ fresh = true } = {}) {
    if (closing) return { eligible: false, reason: 'Qwen runtime is shutting down' };
    if (heldCleanup.size) return { eligible: false, reason: 'Qwen prior process or broker cleanup remains unproven' };
    if (!fresh && cached && Date.now() - checkedAt < 30000) return cached;
    try {
      const files = await resolveQwenSystemInstall(home);
      for (const file of [files.node, files.bwrap, files.socat]) {
        const info = await lstat(file);
        if (!info.isFile() || !(info.mode & 0o111) || await realpath(file) !== file)
          throw Error('Qwen Node or sandbox helper is unavailable');
      }
      const pkg = JSON.parse(await readFile(files.packageFile, 'utf8'));
      if (pkg.name !== '@qwen-code/qwen-code') throw Error('System Qwen package is invalid');
      // The tree digest proves the payload bytes, not that the configured entry
      // resolves to a regular file inside it. A missing entry must be refused
      // during inventory rather than fail at launch.
      const entryInfo = await stat(path.join(files.cliRoot, files.cliEntryRelative));
      if (!entryInfo.isFile()) throw Error('Qwen runtime entry file is not a regular file');
      // Admission is checked again after the filesystem gap: a shutdown that
      // began while this verification was reading files must not start a
      // digest worker afterwards.
      if (closing) return { eligible: false, reason: 'Qwen runtime is shutting down' };
      const [cliProof, nodeSha256, bwrapSha256, socatSha256] = await Promise.all([
        qwenCliTreeDigest(files, { includeSnapshot: true }, isDigestAdmitted),
        systemFileDigest(files.node), systemFileDigest(files.bwrap), systemFileDigest(files.socat),
      ]);
      if (closing) return { eligible: false, reason: 'Qwen runtime is shutting down' };
      const cliDigest = cliProof.digest;
      // Validate only the fixed configured auth projection. Never run login or
      // contact a provider during inventory, discovery or identity checks.
      await readQwenModels(home);
      const sourceSha256 = await collectQwenSourceIdentity({ featureDir, coreDir });
      if (closing) return { eligible: false, reason: 'Qwen runtime is shutting down' };
      const runtimeDigest = sha(JSON.stringify([cliDigest, nodeSha256, bwrapSha256, socatSha256, sourceSha256]));
      cached = { eligible: true, prerequisitesVerified: true, runtimeIdentityVerified: true,
        authVerified: true, sandboxConfigured: true, cliVersion: typeof pkg.version === 'string' ? pkg.version : 'unknown',
        files, cliDigest, treeSnapshot: cliProof.snapshot, nodeSha256, runtimeDigest, runtimeRevision: runtimeDigest, reason: null };
    } catch (error) { cached = { eligible: false, prerequisitesVerified: false, reason: qwenRuntimeFailureReason(error) }; }
    checkedAt = Date.now(); return cached;
  }

  async function launch(options) {
    if (closing) throw Error('Qwen runtime is shutting down');
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) throw Error(proof.reason);
    if (options.selection?.runtimeRevision && options.selection.runtimeRevision !== proof.runtimeRevision)
      throw Error('Qwen installation changed before launch; refresh the agent');
    const files = proof.files;
    await verifyCurrentCheckoutForLaunch(options);
    const writable = ['isolated-worktree', 'current-branch'].includes(options.targetMode);
    const toolNetworkDisabled = options.selection?.toolNetworkDisabled === true;
    if (options.selection?.toolNetworkDisabled != null && typeof options.selection.toolNetworkDisabled !== 'boolean')
      throw Error('QWEN_TOOL_NETWORK_POLICY_INVALID');
    const outputTokens = maxOutputTokens ?? QWEN_MAX_OUTPUT_TOKENS;
    const projectless = toolNetworkDisabled && options.targetMode === 'read-only' && options.projectRoot == null;
    const projectTools = writable || typeof options.projectRoot === 'string' || projectless;
    if (options.targetMode === 'isolated-worktree' && (await realpath(options.target) !== options.target || !(await lstat(path.join(options.target, '.git'))).isDirectory())) throw Error('Qwen writable workspace must have an independent Git directory');
    const models = await readQwenModels(home);
    const modelId = options.modelId ?? models[0].id;
    const model = models.find(row => row.id === modelId);
    const effortId = options.effortId ?? model?.reasoning?.defaultEffort ?? 'default';
    if (!model || !isQwenEffortId(effortId) ||
        (model.reasoning?.efforts && !model.reasoning.efforts.includes(effortId) && !['none', 'default'].includes(effortId)))
      throw Error('Qwen model or effort is unsupported');
    // Resolve the durable per-child home before any launch directory exists.
    // Launches without a childId (discovery probes) stay fully ephemeral.
    // A resume reuses the prior child's home via priorChildId (the new
    // childId differs, so deriving from it would miss the session store).
    // Otherwise a same-childId launch reuses its own home.
    const sessionHome = options.sessionHome != null
      ? (typeof options.sessionHome === 'string' && path.isAbsolute(options.sessionHome) ? options.sessionHome : (() => { throw Error('QWEN_SESSION_HOME_INVALID'); })())
      : options.priorChildId != null
        ? qwenSessionHomePath(home, options.priorChildId)
        : options.childId == null ? null : qwenSessionHomePath(home, options.childId);
    const cacheRoot = await qwenRunSocketWorkspace({ home });
    const runRoot = await mkdtemp(path.join(cacheRoot, 'qw-'));
    let broker, transport, ownerMcp = null;
    const promptBudget = createQwenPromptBudget({ maxRequestsPerPrompt: maxRequests });
    try {
      if (sessionHome) await prepareQwenSessionHomeAt(home, sessionHome);
      // The guest's HOME is the durable home when one exists, else the
      // ephemeral runRoot. The .qwen payload dir and TMPDIR live under it so
      // a relaunch overwrites the generated settings in place rather than
      // failing on a prior launch's files.
      const sandboxHome = sessionHome ?? runRoot;
      await mkdir(path.join(sandboxHome, '.qwen'), { recursive: true, mode: 0o700 });
      await mkdir(path.join(sandboxHome, 'tmp'), { recursive: true, mode: 0o700 });
      const guestToken = randomBytes(32).toString('hex');
      const assignmentAllowed = options.assignment === true || (options.assignment !== null && options.assignment !== undefined && typeof options.assignment === 'object');
      if (assignmentAllowed) await mkdir(path.join(runRoot, 'a'), { mode: 0o700 });
      await writeQwenGuestConfig(sandboxHome, { writable, maxOutputTokens: outputTokens, guestToken,
        models, modelId, effortId,
        projectTools, toolNetworkDisabled, assignment: assignmentAllowed });
      if (toolNetworkDisabled) {
        const policyHome = path.join(runRoot, 'offline-policy');
        await mkdir(path.join(policyHome, '.qwen'), { recursive: true, mode: 0o700 });
        await writeQwenGuestConfig(policyHome, { writable, maxOutputTokens: outputTokens, guestToken,
          models, modelId, effortId, projectTools, toolNetworkDisabled, assignment: assignmentAllowed });
      }
      const projectlessWorkspace = projectless ? path.join(runRoot, 'empty-workspace') : null;
      if (projectlessWorkspace !== null) await mkdir(projectlessWorkspace, { mode: 0o700 });
      broker = await startQwenBroker({ socketPath: path.join(runRoot, 'b'), guestToken,
        credentialReader: () => readQwenCredential(home, modelId),
        modelId, effortId,
        maxRequests, maxOutputTokens: outputTokens,
        reserveRequest: () => {
          return !options.discovery && promptBudget.reserve();
        } });
      brokers.push(broker);
      await verifyCurrentCheckoutForLaunch(options);
      let args = qwenSandboxArgs(files, runRoot, { ...options, sessionHome, guestToken, maxOutputTokens: outputTokens,
        projectTools, toolNetworkDisabled, assignment: assignmentAllowed,
        ...(projectlessWorkspace === null ? {} : { projectRoot: projectlessWorkspace, projectlessWorkspace }) });
      if (projectTools && !toolNetworkDisabled && options.childId != null && typeof options.projectRoot === 'string' &&
          path.isAbsolute(options.projectRoot)) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
          path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env: process.env,
          home,
          childId: options.childId,
          route: 'qwen-code',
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
      // The shared project-tools transport resolves its own compatible Node.
      { enabled: projectTools, diagnostics: options.diagnostics ?? null, ownerMcp, toolNetworkDisabled,
        extraHostServers: assignmentAllowed ? ['codex-assignment'] : [] });
      const originalReap = transport.reap.bind(transport);
      let cleanup;
      transport.reap = async (...args) => {
        if (cleanup) return cleanup;
        const result = await originalReap(...args);
        if (result.status !== 'CONFIRMED_EMPTY') { heldCleanup.add(transport); return result; }
        try {
          const providerEgress = await broker.close();
          if (providerEgress.activePeers !== 0) throw Error('Qwen cleanup is not quiescent');
          // Retain the durable per-child home; only the per-launch ephemeral
          // runRoot (bridge socket / broker) is removed.
          const removed = await removeQwenRunRoot(runRoot, { sessionHome });
          owned.delete(transport); heldCleanup.delete(transport);
          cleanup = { ...result, ...removed, credentialRemoved: true, providerEgress };
          return cleanup;
        } catch (error) { heldCleanup.add(transport); throw error; }
      };
      owned.add(transport);
      await acceptQwenReadyProof(transport, proof);
      await attestProjectMount(transport.identity.pid, writable ? options.target : options.projectRoot,
        { writable, ...(options.targetMode === 'current-branch' ? { currentCheckout: options.checkoutWriterProof } : {}) });
      await verifyCurrentCheckoutForLaunch(options);
      if (options.preparedInputs) {
        const { attestPreparedInputView } = await import(pathToFileURL(path.join(featureDir, 'host-input-staging.mjs')).href);
        await attestPreparedInputView(transport.identity.pid, options.target, options.preparedInputs);
      }
      if (closing) throw Error('Qwen shutdown raced startup');
      return { transport, confined: true, workspace: '/workspace', brokerSnapshot: broker.snapshot,
        requestSpeed: broker.requestSpeed,
        // The child's own sandbox home on the host. It is the only place the
        // host may look for this child's Qwen session artifact. When this
        // launch has a durable per-child home, the home is retained at cleanup
        // (tied to the child-store lifecycle); without one it is the ephemeral
        // runRoot and is removed with it.
        usageHome: sandboxHome,
        assignmentSocketDir: assignmentAllowed ? path.join(runRoot, 'a') : null,
        async beginPrompt(jobId, beforeOpen) {
          try {
            const settled = await broker.settleQuiescence(PROMPT_QUIESCENCE_MS, async () => {
              broker.resetPromptRequests();
              if (typeof beforeOpen === 'function') await beforeOpen();
              broker.resetPromptRequests();
              const token = promptBudget.begin(jobId);
              promptDispatches++;
              return token;
            });
            if (!settled.quiescent) throw Error('QWEN_PROMPT_UPSTREAM_NOT_QUIESCENT');
            return settled.value;
          } catch (error) { promptBudget.revoke(); broker.revokeRequests(); throw error; }
        },
        async endPrompt(token) {
          try {
            const settled = await broker.settleQuiescence(PROMPT_QUIESCENCE_MS,
              () => promptBudget.end(token, broker.snapshot().activeRequests));
            if (!settled.quiescent) throw Error('QWEN_PROMPT_UPSTREAM_NOT_QUIESCENT');
          } catch (error) { promptBudget.revoke(); broker.revokeRequests(); throw error; }
        },
        revokeBrokerRequests() { promptBudget.revoke(); return broker.revokeRequests(); } };
    } catch (error) {
      if (transport) await transport.reap({ allowEscalated: true });
      else {
        try { await ownerMcp?.close(); } catch {}
        await broker?.close();
        await rm(runRoot, { recursive: true, force: false });
      }
      throw error;
    }
  }
  function createConfinedTransport(options = {}) {
    const pending = launch(options); starts.add(pending);
    pending.finally(() => starts.delete(pending)).catch(() => {}); return pending;
  }
  async function shutdown() {
    closing = true;
    // Standalone digest workers are shared across runtimes. Cancel every
    // live walk and join its exit with a bounded wait before reporting
    // emptiness, so a readiness check that is still hashing cannot outlive
    // shutdown. Cancelling first unblocks verifications waiting on a digest;
    // joining starts and verifications afterwards ensures a check that is
    // still before worker creation also completes before the result. A
    // verification stalled before its worker (for example on a hung home
    // mount) is not unblocked by that sweep, so starts and verifications
    // are joined under one bounded deadline: at the deadline shutdown
    // reports unconfirmed cleanup and retains the in-flight work for later
    // reconciliation instead of holding Desktop shutdown indefinitely.
    const digestFailures = await cancelQwenTreeDigestWalks();
    const pending = [...new Set([...starts, ...verifications])];
    const outcome = await boundedCleanupWait(pending, QWEN_TREE_DIGEST_SHUTDOWN_CLEANUP_MS);
    const results = await Promise.allSettled([...owned].map(t => t.reap({ allowEscalated: true })));
    const pendingTimedOut = outcome.timedOut === true;
    return { confirmedEmpty: !pendingTimedOut && !owned.size && !starts.size && !verifications.size && !heldCleanup.size && treeDigestWalks.size === 0 && drainingTreeDigestWalks.size === 0 && liveTreeDigestWorkers === 0 && digestFailures === 0 && results.every(r => r.status === 'fulfilled' && r.value.runRootRemoved) };
  }
  async function nativeRuntimeIdentity() {
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.prerequisitesVerified) throw Error('NATIVE_RUNTIME_UNAVAILABLE');
    const files = proof.files;
    return { runtimeRevision: proof.runtimeDigest, external: { cli: files.cliRoot, node: files.node, bwrap: files.bwrap, socat: files.socat } };
  }
  // Held, never substituted: every failure names its reason and returns no
  // descriptor, so the route stays visibly unavailable instead of falling back
  // to the sandbox.
  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    // Launch re-verifies the tree. A cached proof can describe a payload that has
    // changed since it was taken, and this descriptor names the bytes it uses.
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) return { ok: false, reason: proof.reason ?? 'Qwen trusted-host runtime identity is unavailable', descriptor: null };
    const files = proof.files;
    let models, profile;
    try { models = await readQwenModels(home); profile = await ensureQwenTrustedHostProfile({ home, models, create: true }); }
    catch (error) { return { ok: false, reason: `Qwen trusted-host profile is unavailable: ${qwenRuntimeFailureReason(error)}`, descriptor: null }; }
    try { await revalidateQwenCliSnapshot(proof); }
    catch (error) { return { ok: false, reason: qwenRuntimeFailureReason(error), descriptor: null }; }
    const minted = createQwenTrustedHostDescriptor({ files, home, profilePath: profile.path, profileSha256: profile.sha256,
      treeSha256: proof.cliDigest, nodeSha256: proof.nodeSha256 });
    if (!minted.ok) return { ok: false, reason: `Qwen trusted-host runtime descriptor was refused: ${minted.reason}`, descriptor: null };
    // Held until the observed executable shows, inside a private no-egress
    // namespace, that repository configuration cannot redirect the owner's
    // credential. The verdict covers this exact runtime and profile.
    if (closing) return { ok: false, reason: 'Qwen runtime is shutting down', descriptor: null };
    const probing = isolation.ensure(`${proof.runtimeDigest}:${profile.sha256}`, () => probeQwenProjectConfigIsolation({
      files, home, coreDir, models }), { fresh: fresh === true });
    starts.add(probing); probing.finally(() => starts.delete(probing)).catch(() => {});
    const isolated = await probing;
    if (!isolated.ok) return { ok: false, reason: `Qwen trusted-host credential isolation is unproven: ${isolated.reason}`, descriptor: null };
    approvals.remember(minted.descriptor.runtimeDigest, { profile, models, proofDigest: proof.runtimeDigest,
      node: files.node, nodeSha256: proof.nodeSha256 });
    return { ok: true, reason: null, descriptor: minted.descriptor, runtimeRevision: proof.runtimeRevision };
  }
  async function verifyApprovedTrustedHostLaunch({ runtimeDigest, modelId } = {}) {
    return await approvals.verify({ proof: await verifyRuntime({ fresh: true }), runtimeDigest, modelId });
  }
  async function verifyTrustedHostProfile() {
    try { await ensureQwenTrustedHostProfile({ home, create: false }); return { ok: true, reason: null }; }
    catch (error) { return { ok: false, reason: qwenRuntimeFailureReason(error) }; }
  }
  // Launch-time check: the recorded verdict for the currently verified runtime
  // and the profile the owner's present catalog would produce.
  async function trustedHostIsolationProof() {
    // The verdict is keyed by the digest of the payload verified now, so a cached
    // proof could look up a verdict for a payload that has since changed.
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) return { ok: false, reason: proof.reason ?? 'runtime-unverified' };
    try { return isolation.current(`${proof.runtimeDigest}:${qwenTrustedHostProfileSha256({ models: await readQwenModels(home) })}`); }
    catch (error) { return { ok: false, reason: `profile-unavailable: ${qwenRuntimeFailureReason(error)}` }; }
  }
  return Object.freeze({ verifyRuntime, createConfinedTransport, shutdown, configuredModels: () => readQwenModels(home),
    nativeRuntimeIdentity, trustedHostRuntimeDescriptor, verifyTrustedHostProfile, trustedHostIsolationProof,
    verifyApprovedTrustedHostLaunch,
    usageSummary: () => ({ prompts: promptDispatches, requests: brokers.reduce((n, b) => n + b.snapshot().requests, 0),
      rejected: brokers.reduce((n, b) => n + b.snapshot().rejected, 0),
      completed: brokers.reduce((n, b) => n + b.snapshot().completed, 0),
      upstreamErrors: brokers.reduce((n, b) => n + b.snapshot().upstreamErrors, 0) }),
    resolveReadOnlyTarget: async () => '/workspace' });
}

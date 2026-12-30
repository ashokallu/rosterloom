import { prepareSessionHome } from "./host-session-home.mjs";
import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs, verifyCurrentCheckoutForLaunch } from "./host-project-context.mjs";
// Pi ACP runtime for API-key providers.

import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inspectSystemPi, piAdapterDependencyArgs, systemPiIdentityDigest,
  PI_TESTED_ADAPTER_VERSION as ADAPTER_VERSION, PI_TESTED_CLI_VERSION as TESTED_CLI_VERSION } from './host-pi-system.mjs';
import { systemFileDigest } from './host-system-runtime.mjs';
import { preparePiAcpSource } from './pi-acp-reply-source.mjs';
import { beginHeldWriterScope, createWriterJobGateFacility, createWriterJobRegistry,
  readScopeGateBytes, writerScopeSandboxArgs } from './host-writer-scope.mjs';

import { PI_API_KEY_PROVIDERS, piReadProbeOutputTokens, resolvePiProvider } from "./host-pi-api-key-providers.mjs";

const PI_PROJECT_WORKTREE_SHA256 = "2fe111483b68ea477d3d9da3abb334648ef65082bbbeb5298b1d0ab2232c7bdf";
const TARGET = "/workspace";
const PROXY_PORT = 38119;
const MAX_ACP_MODELS = 512;
const MAX_ACP_EFFORTS = 32;
const MAX_MODEL_ID_BYTES = 256;
const MAX_EFFORT_ID_BYTES = 64;
const MAX_OUTPUT_TOKENS = 128;
// Provider ceilings, not the 128-token read-probe budget.
export function piProductionOutputTokens(providerId) {
  const provider = resolvePiProvider(providerId);
  if (!provider) throw Error('PI_WORKHORSE_PROVIDER_UNSUPPORTED');
  return provider.outputTokens;
}
const SOURCE_FILES = Object.freeze([
  "host-output-folder.mjs",
  "host-pi-api-key-runtime.mjs", "host-pi-runtime.mjs", "host-pi-adapter.mjs", "host-pi-system.mjs", "host-codex-system.mjs", "host-system-runtime.mjs", "host-trusted-host-scopes.mjs", "host-session-home.mjs", "host-project-context.mjs", "host-pi-api-key-adapter.mjs",
  "host-trusted-host-access.mjs", "host-browser-access.mjs", "browser-playwright.json", "host-trusted-host-launch.mjs",
  "host-owner-mcp-config.mjs", "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs",
  "host-pi-provider-catalog.mjs", "host-pi-api-key-providers.mjs", "host-pi-trusted-host.mjs",
  "host-writer-scope.mjs", "host-scope-gate-actor.mjs", "host-writer-release-producer.mjs",
  "host-writer-release.mjs", "host-release-contracts.mjs", "journal-lock-holds.mjs", "host-route-timing.mjs", "child-task-store-v2.mjs",
  "host-isolated-worktree.mjs",
  "child-task-store.mjs", "child-task-journal.mjs", "agent-failure-signals.mjs",
  "host-council-continuity.mjs", "host-council-demand.mjs", "host-usage-tokens.mjs",
  "host-live-usage-companion.mjs",
  "pi-acp-reply-source.mjs",
  "acp/core.mjs", "acp/evidence.mjs", "acp/protocol-v1.mjs", "acp/muse-approval-policy.mjs",
  "acp/schema-v1-validator.mjs", "acp/verify-schema-pin.mjs",
  "acp/schema-pin.json", "acp/schema/v1/meta.json", "acp/schema/v1/schema.json",
  "acp/stdio-transport.mjs", "acp/pi-compat-transport.mjs",
  // The shared bubblewrap argv grammar decides every sandbox mount boundary.
  // Both the feature-local mirror and the staged core copy are bound: a digest
  // that skips either cannot distinguish two builds of this runtime.
  "host-bwrap-argv.mjs", "acp/bubblewrap-argv.mjs",
  'acp/project-tools.mjs', 'acp/browser-broker.mjs', 'acp/browser-cdp.mjs', 'acp/browser-confinement.mjs', 'acp/browser-proof.mjs', 'acp/browser-playwright.mjs', 'acp/browser-page.mjs', 'acp/browser-playwright-child.mjs', 'acp/project-tools-transport.mjs', 'acp/project-tools-client.c', 'acp/project-tools-provision.mjs', 'acp/project-tools-bundle.mjs', 'acp/project-search-worker.mjs', 'acp/project-tools-policy.mjs', 'acp/pi-project-tools.mjs', 'acp/opencode-shell-broker.mjs',
  "acp/pi-rpc-launcher.mjs", "acp/pi-project-readonly.mjs", "acp/pi-project-worktree.mjs", "acp/pi-tree-digest.mjs",
  "pi-host-adapter-loader.mjs", "acp/pi-host-launcher.mjs",
  "host-pi-api-key-auth.mjs", "host-pi-api-key-connect-proxy.mjs",
  // The Pi adapter reaches the shared ACP assignment plane through a literal
  // dynamic import. A digest that skips that edge would not change when the
  // modules the assignment plane loads change.
  "host-assignment-trusted.mjs", "host-assignment-lane.mjs", "host-assignment-launch.mjs",
  "host-assignment-mcp.mjs", "host-assignment-peer.mjs", "host-assignment-qwen-permission.mjs",
  "host-assignment-registration.mjs", "host-assignment-task-list-core.mjs", "host-assignment-witness.mjs",
  "host-qwen-assignment.mjs",
  "acp/claude-usage-limit-policy.mjs", "host-agent-config.mjs", "host-catalog-lease.mjs",
  "host-council-defaults.mjs", "host-input-staging.mjs", "host-native-sessions.mjs",
  "host-project-folder-launch.mjs", "host-project-folder.mjs", "host-reconciliation-progress.mjs",
  "host-recovery-policy.mjs",
]);
const PI_ROLES = Object.freeze(Object.fromEntries(PI_API_KEY_PROVIDERS.map(provider => [provider.id, provider])));

// Versions are informational. A real incompatibility is reported by the
// actual protocol or launch rather than rejected by a version allowlist.
export function acceptablePiApiKeyCliVersion(version) {
  return typeof version === "string" && version.trim().length > 0 && version.length <= 128;
}

// Durable per-child home split (same shape as Mcode's landed retention).
// The ephemeral runRoot holds only this launch's bridge socket and generated
// adapter file and is deleted on reap. The durable home under the child-task
// state root holds the Pi session store (~/.pi/agent/sessions under
// HOME=/sandbox-home) and is retained across reap for session/resume.
// Mcode's MINIMAX_DATA_DIR subdir (data/) maps to Pi's .pi/agent layout:
// both live under the durable HOME mounted at /sandbox-home.
export function piApiKeySessionHomesRoot(home = os.homedir()) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw Error("PI_SESSION_HOME_INVALID");
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === "string" && explicit.trim().length) return path.join(explicit.trim(), "session-homes");
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === "string" && xdg.trim().length) return path.join(xdg.trim(), "codex-desktop/acp-child-tasks/session-homes");
    return path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes");
  };
}

const PI_API_KEY_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function piApiKeySessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== "string" || !PI_API_KEY_CHILD_ID.test(childId)) throw Error("PI_SESSION_HOME_INVALID");
  const root = piApiKeySessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error("PI_SESSION_HOME_INVALID");
  return resolved;
}



export async function preparePiApiKeySessionHome(home = os.homedir(), childId) {
  return prepareSessionHome(piApiKeySessionHomesRoot(home), piApiKeySessionHomePath(home, childId), [[".pi", "agent"]], "PI_SESSION_HOME_INVALID");
}

export async function preparePiApiKeySessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(piApiKeySessionHomesRoot(home), sessionHome, [[".pi", "agent"]], "PI_SESSION_HOME_INVALID");
}

// Remove one launch's ephemeral runRoot (bridge socket / adapter only) and
// report whether its durable per-child home was retained. The durable home
// itself is never removed here: retention is tied to the child-store
// lifecycle, not to one transport reap.
export async function removePiApiKeyRunRoot(runRoot, { sessionHome = null } = {}) {
  if (typeof runRoot !== "string" || !path.isAbsolute(runRoot)) throw Error("PI_RUNROOT_INVALID");
  const info = await lstat(runRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(runRoot) !== runRoot)
    throw Error("Pi cleanup is not quiescent");
  await rm(runRoot, { recursive: true, force: false });
  let sessionHomeRetained = false;
  if (typeof sessionHome === "string" && path.isAbsolute(sessionHome)) {
    try {
      const durable = await lstat(sessionHome);
      sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
    } catch { sessionHomeRetained = false; }
  }
  return { runRootRemoved: true, sessionHomeRetained,
    ...(sessionHome ? { sessionHome } : {}) };
}

function boundedConfigId(value, maxBytes) {
  return typeof value === "string" && value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= maxBytes &&
    /^[\x21-\x7e]+$/.test(value);
}

function providerModelId(value, providerId) {
  return boundedConfigId(value, MAX_MODEL_ID_BYTES) &&
    value.startsWith(`${providerId}/`) && value.length > providerId.length + 1 &&
    /^[A-Za-z0-9._~:/-]+$/.test(value) &&
    value.split("/").every((part) => part && part !== "." && part !== "..");
}

// Pi updates its effort choices after every model selection. Read those choices
// for every advertised provider model instead of maintaining a qualification list.
export async function collectPiModelEfforts(core, job, modelOptionId, effortOptionId, routeModels) {
  const efforts = new Map();
  for (const selected of routeModels) {
    job = await core.setConfigOption(job.jobId, modelOptionId, selected.value);
    const options = job.configSelections.find(entry => entry.id === effortOptionId)?.options;
    if (!job.configSelections.some(entry => entry.id === modelOptionId && entry.currentValue === selected.value) ||
        !Array.isArray(options) || !options.length || options.length > MAX_ACP_EFFORTS ||
        options.some(entry => !boundedConfigId(entry.value, MAX_EFFORT_ID_BYTES)) ||
        new Set(options.map(entry => entry.value)).size !== options.length)
      throw Error('Pi model effort catalog is unavailable');
    efforts.set(selected.value, options);
  }
  return { job, efforts };
}

// Membership is the set of /proc entries whose stat group field equals groupId.
// Reads run with bounded asynchronous concurrency so one scan never holds the
// shared event loop for the whole process table. An entry that exits mid-scan
// (ENOENT/ESRCH) is absent; any other read failure rejects the scan, so
// attestation fails closed rather than accepting a partial table.
export const PI_API_KEY_PROCESS_SCAN_CONCURRENCY = 16;
export async function processGroupPids(groupId, {
  concurrency = PI_API_KEY_PROCESS_SCAN_CONCURRENCY,
  listEntries = () => readdir("/proc"),
  readStat = (entry) => readFile(`/proc/${entry}/stat`, "utf8"),
} = {}) {
  const entries = (await listEntries()).filter((entry) => /^\d+$/.test(entry));
  const matched = new Array(entries.length).fill(false);
  let next = 0, failure = null;
  const scanNext = async () => {
    while (next < entries.length && failure === null) {
      const index = next;
      next += 1;
      try {
        const statLine = await readStat(entries[index]);
        const tail = statLine.slice(statLine.lastIndexOf(") ") + 2).split(/\s+/);
        matched[index] = Number(tail[2]) === groupId;
      } catch (error) {
        if (!["ENOENT", "ESRCH"].includes(error?.code)) failure ??= error;
      }
    }
  };
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new TypeError("Pi process scan concurrency must be a positive integer");
  const workers = Math.min(concurrency, entries.length);
  await Promise.all(Array.from({ length: workers }, scanNext));
  if (failure !== null) throw failure;
  return entries.filter((_, index) => matched[index]).map(Number);
}

// The confined guest Node execs after the writer gate opens while the host
// may be restarting other sandboxes, and /proc probes race process exits.
// A member that vanishes or races the probe is absent, not a failure: keep
// polling until the startup deadline. A guest that never appears or a
// closed transport still fails closed via the null result.
export const PI_SANDBOX_ATTEST_MS = 10_000;

export async function waitForPiSandboxNode({ processGroupId, isClosed = () => false,
  timeoutMs = PI_SANDBOX_ATTEST_MS, pollMs = 20, now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  listMembers = () => processGroupPids(processGroupId),
  readExe = (member) => readlink(`/proc/${member}/exe`),
  readNet = (member) => readlink(`/proc/${member}/ns/net`),
  readWorkspace = (member) => readdir(`/proc/${member}/root/workspace`),
} = {}) {
  const deadline = now() + timeoutMs;
  // Every poll rescans the process table. Back off after the first quick checks,
  // as the subscription attest does, so a guest that never appears costs far
  // fewer scans while the original deadline still bounds the wait.
  let interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 20;
  const maxInterval = Math.max(interval, 200);
  while (now() < deadline && !isClosed()) {
    try {
      for (const member of await listMembers()) {
        try {
          if (await readExe(member) !== "/opt/node-bin/node") continue;
          const agentNet = await readNet(member);
          const workspace = await readWorkspace(member);
          return { agentNet, workspace };
        } catch { /* Member vanished or raced the probe; it is not the guest Node. */ }
      }
    } catch { /* /proc enumeration raced a process exit; retry until the deadline. */ }
    if (now() < deadline && !isClosed()) {
      await sleep(Math.min(interval, Math.max(1, deadline - now())));
      interval = Math.min(maxInterval, interval * 2);
    }
  }
  return null;
}

const digest = systemFileDigest;

async function exactFile(file, expected, executable = false) {
  if (await realpath(file) !== file) throw new Error("Pi prerequisite is a symlink: " + file);
  const info = await stat(file);
  if (!info.isFile() || (executable && (info.mode & 0o111) === 0) ||
      (expected && await digest(file) !== expected)) {
    throw new Error("Pi prerequisite identity mismatch: " + file);
  }
  return file;
}

function files(home, featureDir) {
  return {
    auth: path.join(home, ".pi/agent/auth.json"),
    launcher: path.join(featureDir, "acp/pi-rpc-launcher.mjs"),
    projectWorktreeGuard: path.join(featureDir, "acp/pi-project-worktree.mjs"),
    digestModule: path.join(featureDir, "acp/pi-tree-digest.mjs"),
    transportModule: path.join(featureDir, "acp/stdio-transport.mjs"),
    compatModule: path.join(featureDir, "acp/pi-compat-transport.mjs"),
    coreModule: path.join(featureDir, "acp/core.mjs"),
    proxyModule: path.join(featureDir, "host-pi-api-key-connect-proxy.mjs"),
    authModule: path.join(featureDir, "host-pi-api-key-auth.mjs"),
  };
}

function piWorkspaceArgs({ targetMode = "read-only", target = TARGET,
  worktree = null, projectRoot = null, checkoutWriterProof = null } = {}) {
  if (targetMode === "read-only") return projectRoot ? projectReadOnlyMount(projectRoot) : ["--dir", TARGET];
  if (targetMode === "current-branch") return currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  const refuse = (refusedPathClass, message) => {
    const error = new Error(message);
    error.code = "WRITE_TARGET_REFUSED";
    error.refusedPathClass = refusedPathClass;
    throw error;
  };
  if (targetMode !== "isolated-worktree") {
    refuse("unsupported-target-mode", "Pi write target mode is not admitted");
  }
  if (worktree === null || typeof worktree !== "object" || Array.isArray(worktree) ||
      worktree.lifecycleState !== "active") {
    refuse("inactive-worktree-record", "Pi write target record is not active");
  }
  if (typeof target !== "string" || !path.isAbsolute(target) ||
      typeof worktree.path !== "string" || target !== worktree.path) {
    refuse("outside-recorded-clone", "Pi write target does not match the recorded clone");
  }
  return ["--bind", target, TARGET,
    "--ro-bind", path.join(target, ".git"), TARGET + "/.git"];
}

export function piApiKeySandboxArgs(f, runRoot, role, options = {}) {
  // A durable per-child home is mounted at /sandbox-home so the Pi session
  // store (~/.pi/agent/sessions under HOME=/sandbox-home) survives reap.
  // The per-launch ephemeral runRoot then exists only for the bridge socket:
  // it is bound separately so the guest reaches it under /sandbox-broker.
  // Without a durable home (discovery probes) the ephemeral dir is the home
  // itself, preserving the legacy single-bind layout.
  const sessionHome = options.sessionHome ?? null;
  let homeMounts, bridgePrefix, brokerDir;
  if (sessionHome == null) {
    homeMounts = ["--bind", runRoot, "/sandbox-home"];
    bridgePrefix = "/sandbox-home";
    brokerDir = [];
  } else {
    if (typeof sessionHome !== "string" || !path.isAbsolute(sessionHome) ||
        typeof runRoot !== "string" || !path.isAbsolute(runRoot) || sessionHome === runRoot)
      throw Error("PI_SESSION_HOME_INVALID");
    homeMounts = ["--bind", sessionHome, "/sandbox-home", "--bind", runRoot, "/sandbox-broker"];
    bridgePrefix = "/sandbox-broker";
    brokerDir = ["--dir", "/sandbox-broker"];
  }
  return [
    "--die-with-parent", "--unshare-user", "--disable-userns", "--unshare-pid",
    "--unshare-ipc", "--unshare-uts", "--unshare-net", "--clearenv",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--dir", "/opt", "--dir", "/opt/node-bin", "--tmpfs", "/etc",
    "--dir", "/sandbox-home", ...brokerDir, ...piWorkspaceArgs(options),
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/etc/ssl", "/etc/ssl", "--remount-ro", "/etc",
    ...homeMounts,
    "--dir", "/opt/pi-acp", "--dir", "/opt/pi-acp/node_modules",
    "--ro-bind", path.join(f.adapterRoot, "node_modules/pi-acp"), "/opt/pi-acp/node_modules/pi-acp",
    ...piAdapterDependencyArgs(f.adapterDependencyMounts),
    "--ro-bind", f.piRoot, "/opt/pi-code",
    "--ro-bind", f.node, "/opt/node-bin/node",
    "--ro-bind", f.socat, "/opt/pi-socat",
    "--ro-bind", f.launcher, "/opt/pi-rpc-launcher.mjs",
    "--ro-bind", path.join(path.dirname(f.launcher), "pi-project-readonly.mjs"), "/opt/pi-project-readonly.mjs",
    "--ro-bind", path.join(path.dirname(f.launcher), "pi-project-worktree.mjs"), "/opt/pi-project-worktree.mjs",
    ...(options.adapterSource ? ['--ro-bind', path.join(runRoot, 'pi-adapter.js'), '/opt/pi-acp/node_modules/pi-acp/dist/index.js'] : []),
    "--setenv", "HOME", "/sandbox-home",
    "--setenv", "PI_CODING_AGENT_DIR", "/sandbox-home/.pi/agent",
    "--setenv", "PATH", "/opt/node-bin:/usr/bin:/bin",
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "NO_COLOR", "1",
    "--setenv", "PI_ACP_PI_COMMAND", "/opt/pi-rpc-launcher.mjs",
    "--setenv", "PI_ACP_ENABLE_EMBEDDED_CONTEXT", "false",
    "--setenv", "PI_ACP_TOOL_MODE",
    // A project-free session keeps no Pi tool. It carries the bounded memory
    // tools only, and the host decides whether that route is granted.
    ["isolated-worktree", "current-branch"].includes(options.targetMode) ? "project-worktree" : options.projectRoot ? "project-readonly" : "memory-only",
    "--setenv", "PI_OFFLINE", "1",
    "--setenv", "PI_TELEMETRY", "0",
    "--setenv", "NODE_OPTIONS", "--use-env-proxy",
    "--setenv", "HTTPS_PROXY", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "https_proxy", `http://127.0.0.1:${PROXY_PORT}`,
    ...(options.targetMode === "current-branch" ? ["--setenv", "GIT_OPTIONAL_LOCKS", "0"] : []),
    "--chdir", TARGET,
    "--", "/bin/sh", "-c",
    `set -eu; /opt/pi-socat TCP-LISTEN:${PROXY_PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:${bridgePrefix}/bridge/${role.socketName} >/dev/null 2>&1 & exec /opt/node-bin/node /opt/pi-acp/node_modules/pi-acp/dist/index.js`,
  ];
}

export function createPiApiKeyCandidateRuntime({ featureDir, home = os.homedir(),
  providerId = "deepseek", authFile = null, readProbe = false, providerFreeOnly = false,
  writerScopeRootDir = null, writerScopeHelperPath = null, role: explicitRole = null,
  authority: explicitAuthority = null, providerConfig = null } = {}) {
  const role = explicitRole ?? PI_ROLES[providerId] ?? resolvePiProvider(providerId, { home, authority: explicitAuthority, modelConfig: providerConfig });
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof home !== "string" || !path.isAbsolute(home) || !role ||
      typeof readProbe !== 'boolean' || typeof providerFreeOnly !== 'boolean' ||
      (providerFreeOnly && authFile !== null) ||
      (authFile !== null && (typeof authFile !== "string" || !path.isAbsolute(authFile))) ||
      (writerScopeRootDir !== null && (typeof writerScopeRootDir !== "string" ||
        !path.isAbsolute(writerScopeRootDir) || path.normalize(writerScopeRootDir) !== writerScopeRootDir)) ||
      (writerScopeHelperPath !== null && (typeof writerScopeHelperPath !== "string" ||
        !path.isAbsolute(writerScopeHelperPath) || path.normalize(writerScopeHelperPath) !== writerScopeHelperPath))) {
    throw new TypeError("Pi candidate runtime requires exact paths and a permitted provider");
  }
  const f = files(home, featureDir);
  let checkedAt = 0;
  let checked = null;
  let closing = false;
  const ownedInstances = new Set();
  const retainedInstances = new Set();
  const inFlightStarts = new Set();

  async function drainRetainedInstances() {
    for (const instance of retainedInstances) {
      const result = await instance.cleanup();
      if (result.status !== "CONFIRMED_EMPTY" || result.runRootRemoved !== true ||
          result.credentialRemoved !== true ||
          result.providerEgress?.closed !== true || result.providerEgress?.socketRemoved !== true) {
        throw new Error(`Pi prior owned cleanup is unproven; retained run root: ${result.retainedRunRoot ?? "unknown"}`);
      }
    }
  }

  async function sourceRevision() {
    const hash = createHash("sha256");
    for (const relative of SOURCE_FILES) {
      const file = path.join(featureDir, relative);
      if (await realpath(file) !== file) throw new Error(`Pi staged source is not exact: ${relative}`);
      hash.update(relative + "\0" + await digest(file) + "\0");
    }
    return hash.digest("hex");
  }

  async function prerequisites() {
    const [system, { StdioJsonRpcTransport }, { PiCompatTransport }, proxyModule] = await Promise.all([
      inspectSystemPi({ home }),
      import(pathToFileURL(f.transportModule).href),
      import(pathToFileURL(f.compatModule).href),
      import(pathToFileURL(f.proxyModule).href),
    ]);
    const launchFiles = Object.freeze({ ...f, ...system });
    const expectedAuthority = role?.authority ?? proxyModule.PI_API_KEY_CONNECT_AUTHORITIES?.[providerId];
    if (typeof StdioJsonRpcTransport !== "function" ||
        typeof PiCompatTransport !== "function" ||
        typeof proxyModule.startPiApiKeyConnectProxy !== "function" ||
        !role?.authority || expectedAuthority !== role.authority) {
      throw new Error("Pi API-key staged ACP support files are incomplete");
    }
    await Promise.all([
      exactFile(f.launcher, null, true), exactFile(f.coreModule, null),
      exactFile(f.projectWorktreeGuard, PI_PROJECT_WORKTREE_SHA256),
    ]);
    const rawAdapter = await readFile(system.adapter, 'utf8');
    if (createHash('sha256').update(rawAdapter).digest('hex') !== system.adapterSha256)
      throw Error('Pi ACP adapter changed during inspection');
    // Apply the known settlement correction when this adapter layout supports
    // it; otherwise let the installed adapter implement its own protocol.
    const adapterSource = preparePiAcpSource(rawAdapter);
    const source = await sourceRevision();
    const runtimeRevision = createHash('sha256').update(JSON.stringify({ role: role.roleId,
      authority: role.authority, source, system })).digest('hex');
    return { StdioJsonRpcTransport, PiCompatTransport, proxyModule, files: launchFiles,
      system, adapterSource, runtimeRevision };
  }

  async function providerFreeProof() {
    let instance = null;
    try {
      await drainRetainedInstances();
      const preflight = await prerequisites();
      instance = await startProviderFreeInstance(preflight);
      const confinement = await instance.attestContainment();
      const cleanup = await instance.cleanup();
      if (confinement.workspace !== "empty-readonly" || confinement.repositoryMounted !== false ||
          confinement.tools !== "denied" || confinement.directNetwork !== "unavailable" ||
          confinement.providerEgress.connectAuthority !== role.authority ||
          confinement.providerEgress.total !== 0 || cleanup.providerEgress?.total !== 0 ||
          confinement.providerEgress.acceptedConnections !== 0 ||
          confinement.providerEgress.rejectedAuthorities !== 0 ||
          cleanup.status !== "CONFIRMED_EMPTY" || cleanup.runRootRemoved !== true ||
          cleanup.credentialRemoved !== true ||
          cleanup.providerEgress?.closed !== true || cleanup.providerEgress?.socketRemoved !== true ||
          cleanup.providerEgress?.acceptedConnections !== 0) {
        throw new Error("Pi provider-free confinement or cleanup changed");
      }
      instance = null;
      return { candidateReady: true, providerId, roleId: role.roleId,
        adapterVersion: preflight.system.adapterVersion, cliVersion: preflight.system.cliVersion,
        observedCliWrapperSha256: preflight.system.cliSha256,
        systemIdentityDigest: systemPiIdentityDigest(preflight.system),
        cliDriftWarning: preflight.system.cliVersion !== TESTED_CLI_VERSION,
        runtimeIdentityVerified: true, confinementVerified: true, providerEgressVerified: true,
        eligible: true, runtimeRevision: preflight.runtimeRevision };
    } catch (error) {
      let cleanupError = null;
      if (instance) {
        try {
          const cleanup = await instance.cleanup();
          if (cleanup.status !== "CONFIRMED_EMPTY" || cleanup.runRootRemoved !== true ||
              cleanup.credentialRemoved !== true ||
              cleanup.providerEgress?.closed !== true || cleanup.providerEgress?.socketRemoved !== true) {
            cleanupError = `Pi owned cleanup is unproven; retained run root: ${cleanup.retainedRunRoot ?? "unknown"}`;
          }
        } catch (failure) { cleanupError = `Pi owned cleanup failed: ${failure.message}`; }
      }
      return { candidateReady: false, providerId, roleId: role.roleId,
        adapterVersion: ADAPTER_VERSION, cliVersion: null,
        runtimeIdentityVerified: false, confinementVerified: false, providerEgressVerified: false,
        eligible: false, reason: cleanupError ?? (error instanceof Error ? error.message : "Pi candidate prerequisite failed") };
    }
  }

  async function verifyRuntime({ fresh = false } = {}) {
    if (closing) return { eligible: false, reason: "Pi runtime is shutting down" };
    if (!fresh && checked && Date.now() - checkedAt < 30_000) return checked;
    const proof = await providerFreeProof();
    if (proof?.eligible === true) { checked = proof; checkedAt = Date.now(); }
    else { checked = null; checkedAt = 0; }
    return proof;
  }

  async function startProviderFreeInstance(preflight = null, selectionOverride = null) {
    if (closing) throw new Error("Pi runtime is shutting down");
    const started = startOwnedInstance(preflight, selectionOverride, { providerFree: true });
    inFlightStarts.add(started);
    try { return await started; }
    finally { inFlightStarts.delete(started); }
  }

  async function startOwnedInstance(preflight = null, selectionOverride = null,
    targetOptions = {}) {
    const { StdioJsonRpcTransport, PiCompatTransport, proxyModule, files: f } = preflight ?? await prerequisites();
    const maxOutputTokens = selectionOverride !== null && !readProbe
      ? (role.outputTokens ?? piProductionOutputTokens(providerId)) : readProbe && selectionOverride !== null ? piReadProbeOutputTokens(providerId) : MAX_OUTPUT_TOKENS;
    const runRoot = await mkdtemp(path.join(os.tmpdir(), "codex-pi-acp-"));
    // The guest's HOME is the durable per-child home when one exists, else
    // the ephemeral runRoot. The bridge socket and generated adapter stay in
    // the ephemeral runRoot (mounted at /sandbox-broker in durable mode).
    const sessionHome = targetOptions.sessionHome ?? null;
    if (sessionHome) await preparePiApiKeySessionHomeAt(home, sessionHome);
    const sandboxHome = sessionHome ?? runRoot;
    let transport = null;
    let proxy = null;
    let cleanupPending = null;
    let completedCleanup = null;
    let physicalCleanup = null;
    let writerScopeController = null, writerJobGate = null, writerJobRegistry = null;
    const instance = {
      get transport() { return transport; },
      // The child's own sandbox home on the host. It is the only place the
      // host may look for this child's Pi session artifact. With a durable
      // home it is the retained per-child dir (sessions survive reap); without
      // one it is the ephemeral runRoot, removed at cleanup with the artifact.
      // The typeof guards keep the VM-extracted cleanup fixture (which only
      // provides runRoot) valid: sessionHome/sandboxHome are fallback-safe.
      get usageHome() { return typeof sandboxHome !== "undefined" ? sandboxHome : runRoot; },
      async cleanup() {
        if (completedCleanup) return completedCleanup;
        if (cleanupPending) return cleanupPending;
        cleanupPending = (async () => {
          retainedInstances.add(instance);
          const effectiveSessionHome = typeof sessionHome !== "undefined" ? sessionHome : null;
          const effectiveSandboxHome = typeof sandboxHome !== "undefined" ? sandboxHome : runRoot;
          if (!physicalCleanup) {
            // Stop buffered forwarding before retiring its process-bound authority.
            let providerEgress = { closed: true, socketRemoved: true, acceptedConnections: 0,
              rejectedAuthorities: 0 };
            let proxyError = null;
            try { if (proxy) providerEgress = await proxy.close(); }
            catch (error) { proxyError = error; providerEgress = { closed: false, socketRemoved: false }; }
            try { await writerScopeController?.retire(); } catch {}
            transport?.close();
            let reaped = { status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false };
            let reapError = null;
            try { if (transport) reaped = await transport.reap(); }
            catch (error) { reapError = error; reaped = { status: "UNPROVEN", remainingMembers: null,
              escalated: false }; }
            writerJobRegistry?.close();
            await writerJobGate?.close();
            if (writerScopeController !== null) {
              try { reaped.writerScopeLifecycle = await writerScopeController.observe(); } catch {}
            }
            let credentialRemoved = false;
            let credentialError = null;
            if (reaped.status === "CONFIRMED_EMPTY" && reaped.remainingMembers === 0) {
              try {
                // The projected credential is per-launch secret material: it
                // must not outlive the run in the durable home.
                await rm(path.join(effectiveSandboxHome, ".pi/agent/auth.json"), { force: true });
                credentialRemoved = true;
              } catch (error) { credentialError = error; }
            }
            if (reaped.status !== "CONFIRMED_EMPTY" || reaped.remainingMembers !== 0 ||
                !credentialRemoved ||
                providerEgress.closed !== true || providerEgress.socketRemoved !== true) {
              retainedInstances.add(instance);
              return { ...reaped, providerEgress, credentialRemoved, runRootRemoved: false,
                retainedRunRoot: runRoot,
                cleanupError: reapError?.message ?? credentialError?.message ?? proxyError?.message ?? null };
            }
            try { await rm(runRoot, { recursive: true, force: false }); }
            catch (error) {
              retainedInstances.add(instance);
              return { ...reaped, providerEgress, credentialRemoved, runRootRemoved: false,
                retainedRunRoot: runRoot,
                cleanupError: error.message };
            }
            // Retain the durable per-child home (if any); only the per-launch
            // ephemeral runRoot (bridge socket / adapter) is removed.
            let sessionHomeRetained = false;
            if (effectiveSessionHome && typeof lstat !== "undefined") {
              try {
                const durable = await lstat(effectiveSessionHome);
                sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
              } catch { sessionHomeRetained = false; }
            } else if (effectiveSessionHome) {
              sessionHomeRetained = effectiveSessionHome != null;
            }
            // Retain the completed result so repeated cleanup never removes files twice.
            physicalCleanup = { ...reaped, providerEgress, credentialRemoved, runRootRemoved: true,
              sessionHomeRetained, ...(effectiveSessionHome ? { sessionHome: effectiveSessionHome } : {}) };
          }
          completedCleanup = physicalCleanup;
          ownedInstances.delete(instance);
          retainedInstances.delete(instance);
          return completedCleanup;
        })();
        try { return await cleanupPending; }
        finally { cleanupPending = null; }
      },
    };
    ownedInstances.add(instance);
    try {
      // Per-launch projections are refreshed in place: a retained home may
      // hold the previous launch's auth/settings/model files. Remove them so
      // the exclusive-create projections below do not collide; sessions/ is
      // never touched and survives for resume.
      for (const stale of [".pi/agent/auth.json", ".pi/agent/settings.json",
          ".pi/agent/models.json"])
        await rm(path.join(sandboxHome, stale), { force: true });
      if (providerFreeOnly) {
        // A provider-free check must not read or project an owner credential.
        const agentDir = path.join(sandboxHome, '.pi/agent');
        await mkdir(agentDir, { recursive: true, mode: 0o700 });
        await writeFile(path.join(agentDir, 'auth.json'), JSON.stringify({
          [providerId]: { type: 'api_key', key: 'pi-provider-free-synthetic-key' },
        }), { mode: 0o600, flag: 'wx' });
      } else {
        const authModule = await import(pathToFileURL(f.authModule).href);
        if (typeof authModule.projectPiApiKeyCredential !== "function")
          throw new Error("Pi API-key staged credential boundary is incomplete");
        await authModule.projectPiApiKeyCredential({ authFile: authFile ?? f.auth,
          runRoot: sandboxHome, providerId, expectedProvider: role });
      }
      await writeFile(path.join(sandboxHome, ".pi/agent/settings.json"), JSON.stringify({
        enableInstallTelemetry: false, checkForUpdates: false, quietStartup: true,
        sessionDir: "/sandbox-home/.pi/agent/sessions",
      }), { mode: 0o600, flag: "wx" });
      const baseModelConfig = role.modelConfig ? { ...role.modelConfig } : {};
      delete baseModelConfig.apiKey;
      delete baseModelConfig.key;
      delete baseModelConfig.token;
      delete baseModelConfig.secret;
      delete baseModelConfig.command;
      delete baseModelConfig.exec;
      delete baseModelConfig.shell;
      const projectedProviderConfig = { ...baseModelConfig };
      if (selectionOverride) {
        if (!providerModelId(selectionOverride.modelId, providerId) ||
            selectionOverride.maxOutputTokens !== maxOutputTokens) {
          throw new Error("Pi API-key output-token override is not exact");
        }
        const modelName = selectionOverride.modelId.slice(providerId.length + 1);
        projectedProviderConfig.modelOverrides = {
          ...(baseModelConfig.modelOverrides ?? {}),
          [modelName]: { maxTokens: maxOutputTokens },
        };
      }
      if (Object.keys(projectedProviderConfig).length) await writeFile(path.join(sandboxHome, '.pi/agent/models.json'),
        JSON.stringify({ providers: { [providerId]: projectedProviderConfig } }), { mode: 0o600, flag: 'wx' });
      await mkdir(path.join(runRoot, "bridge"), { mode: 0o700 });
      if (targetOptions.adapterSource) {
        await writeFile(path.join(runRoot, 'pi-adapter.js'), targetOptions.adapterSource, { mode: 0o400, flag: 'wx' });
      }
      proxy = await proxyModule.startPiApiKeyConnectProxy({
        socketPath: path.join(runRoot, "bridge", role.socketName), providerId,
        authority: role.authority,
        offline: targetOptions.providerFree === true,
      });
      await verifyCurrentCheckoutForLaunch(targetOptions);
      const { createProjectToolsTransport } = await import(pathToFileURL(path.join(path.dirname(f.coreModule), 'project-tools-transport.mjs')).href);
      const writerOptions = targetOptions.writerScope ?? null;
      let args = piApiKeySandboxArgs(f, runRoot, role, targetOptions);
      if (writerOptions !== null) {
        args = writerScopeSandboxArgs(args, writerOptions.helperPath);
        writerJobGate = await createWriterJobGateFacility({
          helperPath: writerOptions.helperPath,
          expectedSha256: writerOptions.helperSha256,
        });
        writerJobRegistry = createWriterJobRegistry({
          rootDir: writerOptions.rootDir,
          childId: writerOptions.childId,
          parentTaskId: writerOptions.parentTaskId,
        });
      }
      const wire = await createProjectToolsTransport(StdioJsonRpcTransport, { command: f.bwrap,
        args, cwd: featureDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        expectedExecutables: [f.bwrap, f.node], maxFrameBytes: selectionOverride !== null && !readProbe
          ? 16 * 1024 * 1024 : 1024 * 1024,
        ...(writerOptions === null ? {} : { captureBubblewrapInfo: true, observeScopeGate: true }) },
      { enabled: true, diagnostics: targetOptions.diagnostics ?? null,
        ownerMcp: targetOptions.ownerMcp ?? null,
        toolNetworkDisabled: targetOptions.toolNetworkDisabled === true && targetOptions.projectRoot != null,
        ...(writerOptions === null ? {} : { writerJobRegistry, writerJobGate }) });
      transport = new PiCompatTransport(wire);
      await wire.ready();
      const writable = ['isolated-worktree', 'current-branch'].includes(targetOptions.targetMode);
      await attestProjectMount(wire.identity?.pid,
        writable ? targetOptions.target : targetOptions.projectRoot,
        { writable,
          ...(targetOptions.targetMode === 'current-branch' ? { currentCheckout: targetOptions.checkoutWriterProof } : {}) });
      await verifyCurrentCheckoutForLaunch(targetOptions);
      if (writerOptions !== null) {
        writerScopeController = await beginHeldWriterScope({
          transport: wire,
          rootDir: writerOptions.rootDir,
          childId: writerOptions.childId,
          creatorChildId: writerOptions.worktree?.creatorChildId ?? writerOptions.childId,
          parentTaskId: writerOptions.parentTaskId,
          ownerEpoch: writerOptions.ownerEpoch,
          targetMode: 'isolated-worktree',
          targetPath: targetOptions.target,
          worktree: writerOptions.worktree,
          grantGenerationId: writerOptions.authority.generationId,
          controllerGeneration: writerOptions.authority.generationId,
          isCurrent: writerOptions.authority.isCurrent,
          helperPath: writerOptions.helperPath,
          helperSha256: writerOptions.helperSha256,
          jobRegistry: writerJobRegistry,
        });
      }
      return Object.assign(instance, {
        ...(writerScopeController === null ? {} : { writerScopeController }),
        ...(writerJobRegistry === null ? {} : { writerJobRegistry }),
        async attestContainment() {
          const pid = transport.identity?.pid;
          if (!Number.isInteger(pid) || transport.closed) throw new Error("Pi ACP process is not live");
          const hostNet = await readlink("/proc/self/ns/net");
          const found = await waitForPiSandboxNode({ processGroupId: pid,
            isClosed: () => transport.closed });
          if (found === null) {
            const members = [];
            for (const member of await processGroupPids(pid)) {
              try { members.push(await readlink(`/proc/${member}/exe`)); }
              catch { members.push("unreadable"); }
            }
            throw new Error(`Pi sandbox did not materialize (closed=${transport.closed}, stderrBytes=${transport.diagnostics.stderrBytes}, members=${members.join(",")})`);
          }
          const { agentNet, workspace } = found;
          const writable = ["isolated-worktree", "current-branch"].includes(targetOptions.targetMode);
          if (agentNet === hostNet || (!writable && !targetOptions.projectRoot && workspace.length !== 0)) {
            throw new Error("Pi ACP namespace or workspace changed");
          }
          if (selectionOverride) {
            const overrideFile = path.join(sandboxHome, ".pi/agent/models.json");
            const override = JSON.parse(await readFile(overrideFile, "utf8"));
            const info = await stat(overrideFile);
            const modelName = selectionOverride.modelId.slice(providerId.length + 1);
            if (!info.isFile() || (info.mode & 0o077) !== 0 ||
                override?.providers?.[providerId]?.modelOverrides?.[modelName]?.maxTokens !==
                  maxOutputTokens) {
              throw new Error("Pi API-key output-token cap is not projected privately");
            }
          }
          return { workspace: targetOptions.targetMode === "current-branch" ? "current-checkout" : writable ? "isolated-worktree" : targetOptions.projectRoot ? "project-readonly" : "empty-readonly",
            repositoryMounted: writable || targetOptions.projectRoot != null,
            tools: writable ? "workspace-write" : targetOptions.projectRoot ? "project-read" : "denied",
            directNetwork: "unavailable",
            maxOutputTokens: selectionOverride ? maxOutputTokens : null,
            providerEgress: proxy.snapshot() };
        },
      });
    } catch (error) {
      const cleanup = await instance.cleanup();
      if (cleanup.status !== "CONFIRMED_EMPTY" || cleanup.runRootRemoved !== true ||
          cleanup.credentialRemoved !== true ||
          cleanup.providerEgress?.closed !== true || cleanup.providerEgress?.socketRemoved !== true) {
        throw new AggregateError([error], `Pi candidate process cleanup is unproven; retained run root: ${cleanup.retainedRunRoot}`);
      }
      throw error;
    }
  }

  async function probeModelOptions({ proof: suppliedProof = null } = {}) {
    let proof = suppliedProof;
    if (proof !== null) {
      if (proof?.eligible !== true || proof?.providerId !== providerId ||
          proof?.roleId !== role.roleId ||
          proof?.runtimeIdentityVerified !== true ||
          proof?.confinementVerified !== true ||
          proof?.providerEgressVerified !== true ||
          !/^[0-9a-f]{64}$/.test(proof?.runtimeRevision ?? "")) {
        throw new Error("Pi probe requires an eligible proof for this provider role");
      }
    } else {
      proof = await verifyRuntime({ fresh: true });
      if (proof?.runtimeIdentityVerified !== true ||
          proof?.confinementVerified !== true ||
          proof?.providerEgressVerified !== true) {
        throw new Error("Pi probe requires an eligible proof for this provider role");
      }
    }
    if (!proof.eligible) throw new Error(proof.reason);
    const { AcpControlCore } = await import(pathToFileURL(f.coreModule).href);
    const preflight = await prerequisites();
    if (preflight.runtimeRevision !== proof.runtimeRevision)
      throw Error('Pi system installation changed before model discovery');
    const launchFiles = preflight.files;
    const instance = await startProviderFreeInstance(preflight);
    const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) };
    const core = new AcpControlCore({ transport: instance.transport, clock,
      connectionId: "pi-candidate-probe", coreInstanceId: "pi-candidate-probe",
      hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
      promptRequestTimeoutMs: 30_000 });
    let job = null;
    let clean = false;
    try {
      await core.initialize();
      job = await core.createSession({ cwd: TARGET });
      const model = job.configSelections.find((entry) => entry.id === "model" && entry.type === "select");
      const effort = job.configSelections.find((entry) => entry.id === "thought_level" && entry.type === "select");
      if (!Array.isArray(model?.options) || model.options.length > MAX_ACP_MODELS ||
          !Array.isArray(effort?.options) || effort.options.length > MAX_ACP_EFFORTS) {
        throw new Error("Pi API-key ACP model or effort catalog is unavailable or unbounded");
      }
      const routeModels = model.options.filter((entry) =>
        providerModelId(entry.value, providerId));
      const effortOptions = effort.options.filter((entry) =>
        boundedConfigId(entry.value, MAX_EFFORT_ID_BYTES));
      if (routeModels.length === 0 || effortOptions.length === 0 ||
          new Set(routeModels.map((entry) => entry.value)).size !== routeModels.length ||
          new Set(effortOptions.map((entry) => entry.value)).size !== effortOptions.length) {
        throw new Error("Pi API-key ACP catalog is empty or ambiguous");
      }
      const selectedModel = routeModels[0].value;
      job = await core.setConfigOption(job.jobId, model.id, selectedModel);
      // Pi recomputes reasoning choices when the model changes. Use that
      // model's fresh catalog rather than the previous model's effort.
      const selectedEfforts = job.configSelections.find((entry) =>
        entry.id === effort.id && entry.type === "select")?.options;
      if (!Array.isArray(selectedEfforts) || selectedEfforts.length === 0 ||
          selectedEfforts.length > MAX_ACP_EFFORTS ||
          selectedEfforts.some((entry) => !boundedConfigId(entry.value, MAX_EFFORT_ID_BYTES)) ||
          new Set(selectedEfforts.map((entry) => entry.value)).size !== selectedEfforts.length) {
        throw new Error("Pi selected model's effort catalog is unavailable or ambiguous");
      }
      const selectedEffort = selectedEfforts[0].value;
      job = await core.setConfigOption(job.jobId, effort.id, selectedEffort);
      const acpConfigEchoVerified = job.configSelections.some((entry) =>
        entry.id === model.id && entry.currentValue === selectedModel) &&
        job.configSelections.some((entry) => entry.id === effort.id &&
          entry.currentValue === selectedEffort);
      if (!acpConfigEchoVerified) throw new Error("Pi API-key ACP did not echo model and effort");
      const collected = await collectPiModelEfforts(core, job, model.id, effort.id, routeModels);
      job = collected.job;
      const exactEfforts = collected.efforts;
      const modelOptions = routeModels.map((entry) => ({ id: entry.value,
        label: entry.name, verificationStatus: "experimental",
        effortOptions: exactEfforts.get(entry.value).map((item) => ({ id: item.value,
          label: item.name, verificationStatus: "experimental" })) }));
      const released = await core.release(job.jobId);
      job = null;
      core.shutdown();
      const cleanup = await instance.cleanup();
      clean = released.released === true && cleanup.status === "CONFIRMED_EMPTY" &&
        cleanup.runRootRemoved === true && cleanup.escalated === false;
      if (!clean) throw new Error("Pi model probe cleanup is unproven");
      if (cleanup.providerEgress.total !== 0 || cleanup.providerEgress.acceptedConnections !== 0 ||
          cleanup.providerEgress.rejectedAuthorities !== 0) {
        throw new Error("Pi model catalog probe attempted provider egress");
      }
      return { providerId, modelOptions, acpConfigEchoVerified,
        runtimeIdentityVerified: proof.runtimeIdentityVerified,
        confinementVerified: proof.confinementVerified, promptCount: 0,
        cleanupComplete: true, providerEgress: cleanup.providerEgress,
        modelDiscovery: { source: "acp-session-config",
          observedAt: new Date().toISOString() }, runtimeRevision: proof.runtimeRevision };
    } finally {
      if (!clean) {
        try { if (job) await core.release(job.jobId); } catch {}
        try { core.shutdown(); } catch {}
        try { await instance.cleanup(); } catch {}
      }
    }
  }

  async function createConfinedInstance({ targetMode = "read-only", target, worktree = null, projectRoot = null,
    checkoutWriterProof = null, verifyCurrentCheckout = null, modelId, effortId = null,
    childId = null, parentTaskId = null, writerScopeAuthority = null, diagnostics = null, toolNetworkDisabled = false,
    sessionHome: explicitSessionHome = null, priorChildId = null } = {}) {
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    if (providerFreeOnly) throw Error('PI_PROVIDER_FREE_EXECUTION_FORBIDDEN');
    // Resolve the durable per-child home before any launch directory exists.
    // Launches without a childId (discovery/manual probes) stay fully
    // ephemeral. A resume reuses the prior child's home via priorChildId (the
    // new childId differs, so deriving from it would miss the session store).
    // An explicit sessionHome (host passthrough of the prior reap's home)
    // wins over both derivations.
    const sessionHome = explicitSessionHome != null
      ? (typeof explicitSessionHome === "string" && path.isAbsolute(explicitSessionHome)
        ? explicitSessionHome : (() => { throw Error("PI_SESSION_HOME_INVALID"); })())
      : priorChildId != null
        ? piApiKeySessionHomePath(home, priorChildId)
        : childId == null ? null : piApiKeySessionHomePath(home, childId);
    const directOptions = { targetMode, target, projectRoot, checkoutWriterProof, verifyCurrentCheckout, modelId, effortId };
    await verifyCurrentCheckoutForLaunch(directOptions);
    if (readProbe && targetMode !== 'read-only') throw Error('PI_READ_PROBE_WRITE_TARGET_REFUSED');
    const writerScopeRequired = targetMode === 'isolated-worktree' &&
      writerScopeRootDir !== null;
    if (writerScopeAuthority !== null && !writerScopeRequired)
      throw Error('PI_WRITER_SCOPE_ROOT_UNAVAILABLE');
    if (writerScopeRequired &&
        (writerScopeAuthority?.schema !== 1 ||
          typeof writerScopeAuthority?.generationId !== 'string' ||
          !/^grant_[A-Za-z0-9_-]{1,96}$/u.test(writerScopeAuthority.generationId) ||
          typeof writerScopeAuthority?.isCurrent !== 'function' ||
          typeof childId !== 'string' || typeof parentTaskId !== 'string'))
      throw Error('PI_WRITER_SCOPE_AUTHORITY_REQUIRED');
    const writerScopeHelper = writerScopeRequired
      ? writerScopeHelperPath ?? path.join(featureDir, 'host-scope-gate') : null;
    const writerScopeHelperBytes = writerScopeHelper === null
      ? null : await readScopeGateBytes(writerScopeHelper);
    const writerScopeHelperSha256 = writerScopeHelperBytes === null
      ? null : createHash('sha256').update(writerScopeHelperBytes).digest('hex');
    const readOnlyTarget = targetMode === "read-only" && target === TARGET;
    const worktreeTarget = targetMode === "isolated-worktree" &&
      worktree?.lifecycleState === "active" && typeof worktree.path === "string" &&
      path.isAbsolute(worktree.path) && target === worktree.path;
    const directTarget = targetMode === "current-branch" && target === projectRoot && target === checkoutWriterProof?.checkoutPath;
    if ((!readOnlyTarget && !worktreeTarget && !directTarget) || !providerModelId(modelId, providerId) ||
        (effortId !== null && !boundedConfigId(effortId, MAX_EFFORT_ID_BYTES))) {
      throw new Error("Pi requires an exact target and provider model");
    }
    const catalog = await probeModelOptions();
    const selectedModel = catalog.modelOptions.find((entry) => entry.id === modelId);
    if (!catalog.acpConfigEchoVerified || !catalog.cleanupComplete ||
        !selectedModel || (effortId !== null &&
          !selectedModel.effortOptions.some((entry) => entry.id === effortId))) {
      throw new Error("Pi selected model or effort is absent from the fresh ACP catalog");
    }
    // The catalog probe just verified fresh; reuse the short positive-proof window.
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    if (catalog.runtimeRevision !== proof.runtimeRevision) {
      throw new Error("Pi fresh ACP catalog changed before confined instance creation");
    }
    const preflight = await prerequisites();
    if (preflight.runtimeRevision !== proof.runtimeRevision)
      throw Error('Pi system installation changed before launch');
    const { files: f, adapterSource } = preflight;
    const maxOutputTokens = readProbe ? piReadProbeOutputTokens(providerId) : (role.outputTokens ?? piProductionOutputTokens(providerId));
    let ownerMcp = null;
    if (!toolNetworkDisabled && childId != null && typeof projectRoot === 'string' && path.isAbsolute(projectRoot)) {
      const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
        path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
      ownerMcp = await prepareOwnerMcpFromConfig({
        env: process.env,
        home,
        childId,
        route: 'pi',
        targetMode,
        target: projectRoot,
        bwrap: f.bwrap,
      });
    }
    const started = startOwnedInstance(preflight, {
      modelId, maxOutputTokens,
    }, { targetMode, target, worktree, projectRoot, checkoutWriterProof, verifyCurrentCheckout,
      childId, parentTaskId, adapterSource, diagnostics, ownerMcp, sessionHome, toolNetworkDisabled,
      ...(writerScopeRequired ? { writerScope: {
        authority: writerScopeAuthority, rootDir: writerScopeRootDir,
        helperPath: writerScopeHelper, helperSha256: writerScopeHelperSha256,
        childId, parentTaskId, worktree, ownerEpoch: worktree?.ownerEpoch ?? 1,
      } } : {}) });
    inFlightStarts.add(started);
    let instance;
    try { instance = await started; }
    catch (error) {
      try { await ownerMcp?.close(); } catch {}
      throw error;
    } finally { inFlightStarts.delete(started); }
    try {
      // A writer remains behind the scope gate until the adapter releases it.
      // The adapter checks containment and the output cap after release.
      if (instance.writerScopeController == null) {
        const confinement = await instance.attestContainment();
        if (confinement.maxOutputTokens !== maxOutputTokens) {
          throw new Error("Pi API-key output-token cap changed before selection");
        }
      }
      return Object.assign(instance, { selectionCatalog: Object.freeze({
        modelId, effortId, providerId, runtimeRevision: proof.runtimeRevision,
        observedAt: catalog.modelDiscovery.observedAt,
        maxOutputTokens,
      }) });
    }
    catch (error) {
      const cleanup = await instance.cleanup();
      if (cleanup.status !== "CONFIRMED_EMPTY" || cleanup.runRootRemoved !== true ||
          cleanup.credentialRemoved !== true ||
          cleanup.providerEgress?.closed !== true || cleanup.providerEgress?.socketRemoved !== true) {
        throw new AggregateError([error], `Pi candidate containment cleanup is unproven; retained run root: ${cleanup.retainedRunRoot}`);
      }
      throw error;
    }
  }

  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    const proof = await verifyRuntime({ fresh });
    if (proof?.eligible !== true) return { ok: false,
      reason: proof?.reason ?? "Pi trusted-host runtime proof is unavailable", descriptor: null };
    const module = await import("./host-pi-trusted-host.mjs");
    return module.createPiTrustedHostRuntimeDescriptor({ featureDir, home, proof });
  }
  async function trustedHostPreflight() {
    const module = await import("./host-pi-trusted-host.mjs");
    return module.verifyPiTrustedHostPreflight({ home, providerId, authority: role.authority });
  }
  async function shutdown() {
    closing = true;
    await Promise.allSettled([...inFlightStarts]);
    const attempted = [...ownedInstances];
    const results = await Promise.allSettled(attempted.map((instance) => instance.cleanup()));
    const confirmedEmpty = ownedInstances.size === 0 && inFlightStarts.size === 0 &&
      results.every((result) => result.status === "fulfilled" &&
        result.value.status === "CONFIRMED_EMPTY" && result.value.runRootRemoved === true &&
        result.value.credentialRemoved === true &&
        result.value.providerEgress?.closed === true &&
        result.value.providerEgress?.socketRemoved === true);
    return { confirmedEmpty, remainingOwnedInstances: ownedInstances.size,
      remainingStarts: inFlightStarts.size };
  }

  return Object.freeze({ verifyRuntime, probeModelOptions, createConfinedInstance, shutdown,
    trustedHostRuntimeDescriptor, trustedHostPreflight,
    resolveReadOnlyTarget: async () => TARGET,
    prerequisite: Object.freeze({ adapterVersion: ADAPTER_VERSION,
      testedCliVersion: TESTED_CLI_VERSION,
      providerId, roleId: role.roleId }) });
}

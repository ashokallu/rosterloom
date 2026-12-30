import { createHash, randomBytes } from "node:crypto";
import { execFile } from 'node:child_process';
import {
  lstat,
  realpath,
  readFile,
  mkdir,
  mkdtemp,
  writeFile,
  rm,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { promisify } from 'node:util';
import { resolveSystemExecutable, systemFileDigest } from './host-system-runtime.mjs';
import {
  MIMO_CLI_SHA256,
  MIMO_CLI_VERSION,
  parseMimoCliCatalog, validMimoModel,
  MIMO_API_BASE,
  MIMO_MAX_OUTPUT_TOKENS,
  MIMO_CONTEXT_TOKENS,
  MIMO_TRUSTED_HOST_CLOSURE_SCHEMA,
} from "./host-mimo-contract.mjs";
import { startMimoBroker, startMimoHostGateway } from "./host-mimo-broker.mjs";
import {
  validateProjectRoot,
  projectReadOnlyMount,
  attestProjectMount,
  currentCheckoutMountArgs,
  verifyCurrentCheckoutForLaunch,
} from "./host-project-context.mjs";

const PORT = 38129;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Feature-source closure for the MiMo identity: every repository module this
// runtime loads, including the browser boundary reached through the dynamic
// project-tools load. The binary and helper digests above stay as they are;
// this list binds the host side so runtimeRevision moves when it changes.
export const MIMO_SOURCE_FILES = Object.freeze([
  "browser-playwright.json", "child-task-journal.mjs", "host-browser-access.mjs",
  "host-input-staging.mjs", "host-mimo-broker.mjs", "host-mimo-contract.mjs",
  "host-mimo-runtime.mjs", "host-mimo-upstream.mjs", "host-owner-mcp-broker.mjs",
  "host-owner-mcp-client.mjs", "host-owner-mcp-config.mjs", "host-project-context.mjs",
  "host-release-contracts.mjs", "host-system-runtime.mjs", "host-trusted-host-access.mjs",
  "host-trusted-host-launch.mjs", "host-trusted-host-scopes.mjs",
  "host-writer-release-producer.mjs", "host-writer-release.mjs",
  "host-catalog-lease.mjs", "host-project-folder-launch.mjs", "host-project-folder.mjs",
]);
export const MIMO_CORE_FILES = Object.freeze([
  "browser-broker.mjs", "browser-cdp.mjs", "browser-confinement.mjs",
  "browser-page.mjs", "browser-playwright-child.mjs", "browser-playwright.mjs",
  "browser-proof.mjs", "bubblewrap-argv.mjs", "opencode-shell-broker.mjs",
  "pi-tree-digest.mjs", "project-tools-bundle.mjs", "project-tools-client.c",
  "project-tools-provision.mjs", "project-tools-transport.mjs", "project-tools.mjs",
  "stdio-transport.mjs",
]);

export async function collectMimoSourceIdentity({ featureDir, coreDir }) {
  const hash = createHash("sha256");
  for (const name of MIMO_SOURCE_FILES) {
    hash.update(name + "\0" + await systemFileDigest(path.join(featureDir, name)) + "\0");
  }
  for (const name of MIMO_CORE_FILES) {
    // Staged installs carry core files under coreDir (feature/acp); the
    // repository layout keeps them under scripts/acp. Try the staged path
    // first and fall back to the repository path when running in-tree.
    let digest;
    try { digest = await systemFileDigest(path.join(coreDir, name)); }
    catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      digest = await systemFileDigest(path.resolve(featureDir, '../../scripts/acp', name));
    }
    hash.update(name + "\0" + digest + "\0");
  }
  return hash.digest("hex");
}

// Host-core classification (WP1-03 investigation, 2026-11-16): same static
// graph + import-time trace method as Qwen. All seven modules are proven
// not loaded; no computed import in the reachable graph resolves to them.
export const MIMO_HOST_CORE_CLASSIFICATION = Object.freeze({
  'host-child-task-service.mjs': 'proven-not-loaded',
  'host-workflow-readiness.mjs': 'proven-not-loaded',
  'host-send-intent.mjs': 'proven-not-loaded',
  'host-dispatch-ack.mjs': 'proven-not-loaded',
  'host-grant-changes.mjs': 'proven-not-loaded',
  'host-checkout-reuse.mjs': 'proven-not-loaded',
  'host-runtime.mjs': 'proven-not-loaded',
});
const SHA256 = /^[a-f0-9]{64}$/;
const execFileAsync = promisify(execFile);

async function runConfinedMimo(binary, bwrap, command, maxBuffer) {
  const args = ['--die-with-parent', '--unshare-user', '--disable-userns', '--unshare-pid',
    '--unshare-ipc', '--unshare-uts', '--unshare-net', '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--dir', '/opt', '--dir', '/sandbox-home',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib',
    '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', binary, '/opt/mimo', '--clearenv',
    '--setenv', 'HOME', '/sandbox-home', '--setenv', 'PATH', '/usr/bin:/bin',
    '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'MIMOCODE_DISABLE_MODELS_FETCH', 'true',
    '--chdir', '/sandbox-home', '--', '/opt/mimo', ...command];
  const { stdout } = await execFileAsync(bwrap, args, { timeout: 15_000, maxBuffer,
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } });
  return stdout;
}
export async function readConfinedMimoCatalog(binary, bwrap) {
  return runConfinedMimo(binary, bwrap, ['models', 'xiaomi', '--verbose', '--pure'], 1024 * 1024);
}
export async function readConfinedMimoVersion(binary, bwrap) {
  const output = (await runConfinedMimo(binary, bwrap, ['--version'], 4096)).trim();
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(output) ? output : null;
}
const providerModels = (models, maxOutputTokens) => Object.fromEntries(
  models.map((model) => [
    model.id.split("/")[1],
    {
      name: model.label,
      reasoning: model.reasoning === true,
      limit: { context: model.contextLimit ?? MIMO_CONTEXT_TOKENS, output: Math.min(model.outputLimit ?? maxOutputTokens, maxOutputTokens) },
      variants: model.variants,
    },
  ]),
);

// The trusted-host configuration has the same keys as the confined one. It
// names only the parent's loopback gateway and a gateway capability, never the
// Xiaomi key. The owner's selection is the permission input for a full-host
// session, as Claude's bypassPermissions mode is; residual native questions
// are answered once by the adapter.
export function mimoTrustedHostConfig({ token, baseURL, models, maxOutputTokens = MIMO_MAX_OUTPUT_TOKENS } = {}) {
  if (typeof token !== "string" || !SHA256.test(token) ||
      typeof baseURL !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1$/.test(baseURL) ||
      !Array.isArray(models) || !models.length || models.some(model => !validMimoModel(model?.id)) ||
      !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MIMO_MAX_OUTPUT_TOKENS)
    throw Error("MIMO_TRUSTED_HOST_CONFIG_INVALID");
  return {
    enabled_providers: ["xiaomi"],
    plugin: [],
    provider: { xiaomi: { options: { apiKey: token, baseURL }, models: providerModels(models, maxOutputTokens) } },
    model: models[0].id,
    permission: { "*": "allow" },
    autoupdate: false,
  };
}

// Explicit environment for the host process. HOME is the desktop user's so
// host tools behave as they do for Main. MiMo's own XDG directories are a
// Desktop-owned private root, so it reads the pinned configuration above and
// never the owner's MiMo sign-in, global configuration or plugins. No
// credential or gateway capability is placed in the environment.
export function mimoTrustedHostEnv({ home, root } = {}) {
  if (![home, root].every((value) => typeof value === "string" && path.isAbsolute(value) &&
      path.normalize(value) === value)) throw Error("MIMO_TRUSTED_HOST_ENV_INVALID");
  return Object.freeze({
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, ".config"),
    XDG_DATA_HOME: path.join(root, ".local/share"),
    XDG_CACHE_HOME: path.join(root, ".cache"),
    XDG_STATE_HOME: path.join(root, ".local/state"),
    // The CLI otherwise writes project IDs and exclusions into the target's
    // .git, which for current-branch is the owner's checkout metadata.
    MIMOCODE_DISABLE_GIT: "true",
    MIMOCODE_DISABLE_PROJECT_CONFIG: "true",
    MIMOCODE_DISABLE_MODELS_FETCH: "true",
    GIT_OPTIONAL_LOCKS: "0",
  });
}

// The retained-runtime contract re-hashes only the executable at launch. The
// rest of the host closure is bound here: the pinned CLI version, the exact
// Desktop-written configuration bytes and the provider authority the parent
// broker will contact.
export function mimoTrustedHostClosureDigest({ configSha256, cliVersion = MIMO_CLI_VERSION, cliSha256 = MIMO_CLI_SHA256 } = {}) {
  if (!SHA256.test(configSha256 ?? "")) throw new TypeError("MiMo trusted-host closure needs its configuration digest");
  return sha(JSON.stringify({
    schema: MIMO_TRUSTED_HOST_CLOSURE_SCHEMA,
    cliVersion,
    cliSha256,
    configSha256,
    providerAuthority: MIMO_API_BASE,
    credentialPath: "parent-broker",
  }));
}

async function exactPrivate(file, { directory = false, mode = null } = {}) {
  const info = await lstat(file);
  if ((directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) || info.isSymbolicLink() ||
      info.uid !== process.getuid() || (info.mode & 0o077) !== 0 ||
      mode !== null && (info.mode & 0o777) !== mode || (await realpath(file)) !== file)
    throw Error("MIMO_TRUSTED_HOST_CLOSURE_CHANGED");
  return info;
}
export async function readMimoKey(home) {
  const file = path.join(home, ".local/share/mimocode/auth.json"),
    info = await lstat(file);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid() ||
    info.mode & 0o077 ||
    info.size > 65536 ||
    (await realpath(file)) !== file
  )
    throw Error("MIMO_PRIVATE_AUTH_REQUIRED");
  let key;
  try {
    const entry = JSON.parse(await readFile(file, "utf8")).xiaomi;
    if (entry?.type === "api" && entry.metadata?.base_url === MIMO_API_BASE)
      key = entry.key;
  } catch {}
  if (
    typeof key !== "string" ||
    !key ||
    key.length > 8192 ||
    /[\x00-\x20\x7f]/.test(key)
  )
    throw Error("MIMO_AUTH_UNAVAILABLE_NO_LOGIN_ATTEMPTED");
  return key;
}
export function mimoSandboxArgs(binary, runRoot, projectRoot = null, {
  targetMode = "read-only", target = "/workspace", worktree = null, checkoutWriterProof = null, socat = '/usr/bin/socat',
} = {}) {
  let workspace;
  if (targetMode === "read-only" && target === "/workspace")
    workspace = projectRoot ? projectReadOnlyMount(projectRoot) : ["--dir", "/workspace"];
  else if (targetMode === "current-branch") workspace = currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  else if (targetMode === "isolated-worktree" && worktree?.lifecycleState === "active" &&
      typeof worktree.path === "string" && path.isAbsolute(worktree.path) && target === worktree.path)
    workspace = ["--bind", target, "/workspace", "--ro-bind", path.join(target, ".git"), "/workspace/.git"];
  else throw Error("MIMO_EXACT_ISOLATED_TARGET_REQUIRED");
  return [
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-net",
    "--clearenv",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind",
    "/lib",
    "/lib",
    "--ro-bind",
    "/lib64",
    "/lib64",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/etc",
    "--ro-bind",
    "/etc/ssl",
    "/etc/ssl",
    "--remount-ro",
    "/etc",
    "--bind",
    runRoot,
    "/sandbox-home",
    "--ro-bind",
    binary,
    "/opt/mimo",
    "--ro-bind", socat, "/opt/mimo-socat",
    ...workspace,
    "--setenv",
    "HOME",
    "/sandbox-home",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "LANG",
    "C.UTF-8",
    // MiMo otherwise writes project IDs and exclusions into read-only .git.
    "--setenv",
    "MIMOCODE_DISABLE_GIT",
    "true",
    "--setenv",
    "XDG_CONFIG_HOME",
    "/sandbox-home/.config",
    "--setenv",
    "XDG_CACHE_HOME",
    "/sandbox-home/.cache",
    "--setenv",
    "XDG_DATA_HOME",
    "/sandbox-home/.local/share",
    "--setenv",
    "XDG_STATE_HOME",
    "/sandbox-home/.local/state",
    ...(targetMode === "current-branch" ? ["--setenv", "GIT_OPTIONAL_LOCKS", "0"] : []),
    "--chdir",
    "/workspace",
    "--",
    "/bin/sh",
    "-c",
    `set -eu; /opt/mimo-socat TCP-LISTEN:${PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/sandbox-home/b >/dev/null 2>&1 & exec /opt/mimo acp --pure --cwd /workspace`,
  ];
}
// A project-free session has no project tool. It carries the separately
// granted services only: the bounded memory tools, the read-only host
// diagnostics endpoint and the owner's MCP servers. When none of them is
// available the session keeps the plain transport it has today, so no granted
// service is silently dropped.
export function mimoProjectToolsOptions({ projectRoot = null, diagnostics = null, ownerMcp = null, toolNetworkDisabled = false } = {}) {
  if (projectRoot) return Object.freeze({ enabled: true, diagnostics, ownerMcp, ...(toolNetworkDisabled ? { toolNetworkDisabled } : {}) });
  // A project-free session carries the separately granted services only. The
  // transport decides which of them it can serve, and it never drops one.
  return Object.freeze({ enabled: false, diagnostics, ownerMcp });
}
// MiMo's own permission map. The bounded memory tools travel with the memory
// grant, not with the project: a project-free session with a current grant
// serves them, so its permission map has to allow them. Otherwise MiMo denies
// the calls its own transport advertises.
export function mimoPermissionMap({ projectRoot = null, diagnostics = null, ownerMcp = null,
  memoryGranted = false, writable = false } = {}) {
  return {
    "*": "deny",
    read: "allow",
    glob: "allow",
    grep: "allow",
    list: "allow",
    ...(projectRoot ? {
      "codex-project-tools_shell": "allow",
      "codex-project-tools_web_search": "allow",
      "codex-project-tools_memory_search": "allow",
      "codex-project-tools_memory_read": "allow",
      ...(diagnostics ? { "codex-project-tools_host_diagnostics": "allow" } : {}),
      ...Object.fromEntries((ownerMcp?.servers ?? []).map((server) => [`${server.name}_*`, "allow"])),
    } : memoryGranted ? {
      "codex-project-tools_memory_search": "allow",
      "codex-project-tools_memory_read": "allow",
      // Host diagnostics and owner MCP need a project root. A project-free
      // session keeps the default deny for both, even when those options are set.
    } : {}),
    // MiMo asks separately for shell deletes even when Bash is allowed.
    // Let the ACP host decide that request for a selected writer.
    ...(writable ? { edit: "allow", bash: "allow", bash_delete: "ask" } : {}),
  };
}
const HOST_REFRESH_WAIT_MS = 10_000;
export function createMimoRuntime({
  featureDir,
  coreDir = path.join(featureDir, "acp"),
  home = os.homedir(),
  env = process.env,
  maxRequests = null,
  maxOutputTokens = MIMO_MAX_OUTPUT_TOKENS,
} = {}) {
  if (
    ![featureDir, coreDir, home].every(
      (value) => typeof value === "string" && path.isAbsolute(value),
    )
  )
    throw Error("MIMO_RUNTIME_PATH_INVALID");
  if (maxRequests !== null && (!Number.isSafeInteger(maxRequests) || maxRequests < 1))
    throw Error("MIMO_REQUEST_BOUND_INVALID");
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MIMO_MAX_OUTPUT_TOKENS)
    throw Error("MIMO_OUTPUT_BOUND_INVALID");
  let executable = null, executableObservedAt = 0, systemCatalog = null;
  async function inspectSystemExecutable({ fresh = false } = {}) {
    if (!fresh && executable && Date.now() - executableObservedAt < 30_000) return executable;
    const binary = await resolveSystemExecutable('mimo', { home, env });
    let version = null;
    try { version = await readConfinedMimoVersion(binary, await resolveSystemExecutable('bwrap', { home, env })); }
    catch { /* Version information is advisory; runtime checks still apply. */ }
    executable = Object.freeze({ binary, sha256: await systemFileDigest(binary), version });
    executableObservedAt = Date.now();
    return executable;
  }
  async function readSystemCatalog(current) {
    if (systemCatalog && systemCatalog.sha256 === current.sha256 && Date.now() - systemCatalog.observedAt < 30_000)
      return systemCatalog.models;
    let stdout;
    try {
      const bwrap = await resolveSystemExecutable('bwrap', { home, env });
      stdout = await readConfinedMimoCatalog(current.binary, bwrap);
    } catch { throw Error('MiMo system model catalog could not be read in the sandbox'); }
    const models = parseMimoCliCatalog(stdout);
    systemCatalog = { sha256: current.sha256, observedAt: Date.now(), models };
    return models;
  }
  const owned = new Set(),
    pending = new Set(),
    held = new Set(),
    brokers = [];
  let closing = false;
  // One trusted-host state per runtime: a private XDG root, its pinned
  // configuration and the loopback gateway that configuration names. The
  // descriptor fixes the environment, so sessions share it one at a time.
  let hostState = null,
    hostStarting = null,
    hostRefreshing = null,
    hostHeld = null;
  async function verifyHostExecutable(current = null) {
    current ??= await inspectSystemExecutable();
    const binary = current.binary;
    const info = await lstat(binary);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      !(info.mode & 0o111) ||
      ![0, process.getuid()].includes(info.uid) ||
      info.mode & 0o6022 ||
      (await realpath(binary)) !== binary ||
      await systemFileDigest(binary) !== current.sha256
    )
      throw Error("MIMO_EXECUTABLE_IDENTITY_CHANGED");
    return binary;
  }
  async function verifyHostClosure(state) {
    await verifyHostExecutable(state.executable);
    await exactPrivate(state.root, { directory: true });
    await exactPrivate(path.dirname(state.configFile), { directory: true });
    await exactPrivate(state.configFile, { mode: 0o600 });
    if (sha(await readFile(state.configFile)) !== state.configSha256)
      throw Error("MIMO_TRUSTED_HOST_CLOSURE_CHANGED");
    if (state.gateway.snapshot().closed) throw Error("MIMO_TRUSTED_HOST_GATEWAY_CLOSED");
  }
  async function startHostState(observed = null) {
    const current = observed ?? await inspectSystemExecutable();
    const binary = await verifyHostExecutable(current);
    const models = await readSystemCatalog(current);
    const base = path.join(home, ".cache/codex-desktop-dev");
    await mkdir(base, { recursive: true, mode: 0o700 });
    const root = await mkdtemp(path.join(base, "mimo-host-"));
    let gateway = null;
    try {
      for (const directory of [".config/mimocode", ".local/share", ".local/state", ".cache"])
        await mkdir(path.join(root, directory), { recursive: true, mode: 0o700 });
      const token = randomBytes(32).toString("hex");
      gateway = await startMimoHostGateway({ token });
      const configFile = path.join(root, ".config/mimocode/mimocode.json");
      const bytes = JSON.stringify(mimoTrustedHostConfig({ token, baseURL: gateway.baseURL, models, maxOutputTokens }));
      await writeFile(configFile, bytes, { mode: 0o600, flag: "wx" });
      const configSha256 = sha(bytes);
      const { mintTrustedHostRuntimeDescriptor } = await import("./host-trusted-host-launch.mjs");
      const minted = mintTrustedHostRuntimeDescriptor({
        agentKind: "mimo",
        command: binary,
        args: ["acp", "--pure", "--cwd", root],
        cwd: root,
        cwdMode: "workspace",
        env: mimoTrustedHostEnv({ home, root }),
        executableSha256: current.sha256,
        dependencyClosureDigest: mimoTrustedHostClosureDigest({ configSha256, cliVersion: current.version, cliSha256: current.sha256 }),
      });
      if (!minted.ok) throw Error("MIMO_TRUSTED_HOST_DESCRIPTOR_INVALID: " + minted.reason);
      const state = { root, configFile, configSha256, gateway, descriptor: minted.descriptor, executable: current, models, active: null };
      await verifyHostClosure(state);
      if (closing) throw Error("MIMO_SHUTDOWN_RACED_START");
      return state;
    } catch (error) {
      try { await gateway?.close(); } catch {}
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }
  async function teardownHostState() {
    if (hostState === null) return null;
    const state = hostState;
    let gatewayClosed = false, rootRemoved = false;
    try { gatewayClosed = (await state.gateway.close()).closed === true; } catch {}
    // An unreleased session may still run its process; keep its root.
    if (state.active === null) {
      try {
        if ((await realpath(state.root)) === state.root) {
          await rm(state.root, { recursive: true, force: false });
          rootRemoved = true;
        }
      } catch {}
    }
    if (gatewayClosed && rootRemoved && state.active === null) hostState = null;
    return { gatewayClosed, rootRemoved, sessionReleased: state.active === null,
      held: hostHeld, completeHostScope: false };
  }
  // Mint the route descriptor for the shared trusted-host registry. A failed
  // proof yields no descriptor, so the route stays visibly unregistered; it
  // never substitutes the confined launcher.
  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    try {
      if (closing) throw Error("MIMO_RUNTIME_HELD");
      if (hostHeld) throw Error(hostHeld);
      if (fresh) {
        while (hostRefreshing !== null) await hostRefreshing.catch(() => {});
        if (hostStarting) await hostStarting.catch(() => {});
        if (closing) throw Error("MIMO_RUNTIME_HELD");
        if (hostHeld) throw Error(hostHeld);
        const refreshRun = (async () => {
          const current = await inspectSystemExecutable({ fresh: true });
          if (hostState !== null) {
            let closureMatches = hostState.executable?.sha256 === current.sha256 &&
              hostState.executable?.binary === current.binary;
            if (closureMatches) {
              try { await verifyHostClosure(hostState); }
              catch { closureMatches = false; }
            }
            if (!closureMatches) {
              // Keep live host state intact while an active session holds it.
              if (hostState.active !== null) throw Error("MIMO_EXECUTABLE_IDENTITY_CHANGED");
              const closed = await teardownHostState();
              if (hostState !== null || closed?.gatewayClosed !== true || closed?.rootRemoved !== true) {
                hostHeld = "MIMO_TRUSTED_HOST_TEARDOWN_FAILED";
                throw Error(hostHeld);
              }
            }
          }
          if (closing) throw Error("MIMO_RUNTIME_HELD");
          if (hostState === null)
            await (hostStarting ??= startHostState(current).then((state) => { hostState = state; })
              .finally(() => { hostStarting = null; }));
        })();
        hostRefreshing = refreshRun;
        try { await refreshRun; }
        finally { if (hostRefreshing === refreshRun) hostRefreshing = null; }
      } else {
        if (hostRefreshing) await hostRefreshing.catch(() => {});
        if (hostState === null)
          await (hostStarting ??= startHostState().then((state) => { hostState = state; })
            .finally(() => { hostStarting = null; }));
      }
      await verifyHostClosure(hostState);
      return { ok: true, reason: null, descriptor: hostState.descriptor };
    } catch (error) {
      return { ok: false, reason: error.message, descriptor: null };
    }
  }
  // A running refresh usually confirms the current launch. Wait for it within a
  // bound, and start only if that same launch is still the current one.
  async function settleHostRefresh() {
    const before = hostState;
    let timer, expired = false;
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => { expired = true; resolve(); }, HOST_REFRESH_WAIT_MS);
    });
    try {
      while (hostRefreshing !== null && !expired) await Promise.race([hostRefreshing.catch(() => {}), limit]);
    } finally { clearTimeout(timer); }
    if (closing) throw Error("MIMO_RUNTIME_HELD");
    if (hostHeld) throw Error("MIMO_TRUSTED_HOST_HELD: " + hostHeld);
    if (hostState !== before) throw Error("MIMO_TRUSTED_HOST_CLOSURE_CHANGED");
  }
  // Attach one session broker behind the gateway before the shared launcher
  // starts the host process. The key is read here, in the parent, and is
  // only ever sent by the broker to the pinned Xiaomi authority.
  async function prepareTrustedHostSession({ modelId, effortId = 'high' } = {}) {
    if (closing) throw Error("MIMO_RUNTIME_HELD");
    if (hostHeld) throw Error("MIMO_TRUSTED_HOST_HELD: " + hostHeld);
    if (hostRefreshing !== null) await settleHostRefresh();
    if (hostRefreshing !== null) throw Error("MIMO_TRUSTED_HOST_BUSY");
    const state = hostState;
    if (state === null) throw Error("MIMO_TRUSTED_HOST_ROUTE_UNAVAILABLE");
    const model = state.models.find(row => row.id === modelId);
    if (!model || (effortId !== 'default' && !Object.hasOwn(model.variants, effortId))) throw Error("MIMO_MODEL_OR_EFFORT_UNAVAILABLE");
    if (state.active !== null) throw Error("MIMO_TRUSTED_HOST_BUSY");
    const claim = Object.freeze({});
    state.active = claim;
    let sessionRoot = null,
      broker = null,
      detach = null,
      activeJob = null;
    try {
      await verifyHostClosure(state);
      const key = await readMimoKey(home);
      sessionRoot = await mkdtemp(path.join(home, ".cache/codex-desktop-dev", "mh-"));
      const socketPath = path.join(sessionRoot, "b");
      broker = await startMimoBroker({
        socketPath,
        key,
        modelId,
        effortId, requestEffort: model.variants[effortId]?.reasoningEffort ?? null,
        maxRequests,
        maxOutputTokens,
        reserve: async () => !!activeJob && !closing && state.active === claim &&
          (await readMimoKey(home)) === key,
      });
      brokers.push(broker);
      detach = state.gateway.attach({ socketPath });
      if (closing) throw Error("MIMO_SHUTDOWN_RACED_START");
    } catch (error) {
      detach?.();
      try {
        await broker?.close();
        if (sessionRoot !== null) await rm(sessionRoot, { recursive: true, force: true });
        if (state.active === claim) state.active = null;
      } catch (cleanup) {
        hostHeld = cleanup.message;
      }
      throw error;
    }
    const promptIds = new Set();
    let closed = null;
    return Object.freeze({
      usageHome: state.root,
      brokerSnapshot: broker.snapshot,
      beginPrompt(jobId) {
        if (activeJob || closing) throw Error("MIMO_PROMPT_OVERLAP");
        if (typeof jobId !== "string" || !jobId || jobId.length > 256 ||
            /[\x00-\x1f\x7f]/.test(jobId) || promptIds.has(jobId) || promptIds.size >= 4096)
          throw Error("MIMO_PROMPT_SCOPE_INVALID");
        broker.resetPromptRequests();
        promptIds.add(jobId);
        activeJob = jobId;
      },
      endPrompt() {
        activeJob = null;
        return broker.drainPrompt();
      },
      stopNewBrokerRequests() {
        activeJob = null;
        broker.quiesce();
      },
      revokeBrokerRequests() {
        activeJob = null;
        broker.revoke();
        detach();
      },
      // Provider egress ends whatever the process outcome. The next host
      // session is admitted only after the owned process group was observed
      // empty; that is not a whole-host cleanup proof, and the result says so.
      close({ ownedGroupEmpty = false } = {}) {
        return (closed ??= (async () => {
          activeJob = null;
          broker.revoke();
          detach();
          try {
            const providerEgress = await broker.close();
            if ((await realpath(sessionRoot)) !== sessionRoot) throw Error("MIMO_RUN_ROOT_CHANGED");
            await rm(sessionRoot, { recursive: true, force: false });
            if (ownedGroupEmpty === true) {
              if (state.active === claim) state.active = null;
            } else hostHeld = "MIMO_TRUSTED_HOST_CLEANUP_UNPROVEN";
            return { brokerClosed: true, sessionRootRemoved: true, providerEgress,
              admitsNextHostSession: ownedGroupEmpty === true, completeHostScope: false };
          } catch (error) {
            hostHeld = error.message;
            throw error;
          }
        })());
      },
    });
  }
  async function verifyRuntime({ fresh = false } = {}) {
    try {
      if (closing || held.size) throw Error("MIMO_RUNTIME_HELD");
      const current = await inspectSystemExecutable({ fresh });
      const bwrap = await resolveSystemExecutable('bwrap', { home, env });
      let socat;
      try { socat = await resolveSystemExecutable('socat', { home, env }); }
      catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
      const bwrapDigest = await systemFileDigest(bwrap);
      const socatDigest = await systemFileDigest(socat);
      const sourceSha256 = await collectMimoSourceIdentity({ featureDir, coreDir });
      const runtimeDigest = sha(JSON.stringify([current.sha256, bwrapDigest, socatDigest, MIMO_API_BASE, sourceSha256]));
      const binary = current.binary;
      for (const [file, pin] of [
        [binary, current.sha256],
        [bwrap, bwrapDigest],
        [socat, socatDigest],
      ]) {
        const info = await lstat(file);
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          !(info.mode & 0o111) ||
          (file === binary && (![0, process.getuid()].includes(info.uid) || info.mode & 0o022)) ||
          (await realpath(file)) !== file ||
          await systemFileDigest(file) !== pin
        )
          throw Error("MIMO_EXECUTABLE_IDENTITY_CHANGED");
      }
      return { eligible: true, cliVersion: current.version,
        prerequisitesVerified: true, runtimeIdentityVerified: true, sandboxConfigured: true,
        runtimeDigest, binary, bwrap, socat, runtimeRevision: runtimeDigest, reason: null };

    } catch (error) {
      return { eligible: false, reason: error.message };
    }
  }
  async function launch(options) {
    const {
      targetMode = "read-only",
      target = "/workspace",
      discovery = false,
    } = options;
    const proof = await verifyRuntime();
    if (!proof.eligible) throw Error(proof.reason);
    const models = await readSystemCatalog(executable);
    const modelId = options.modelId ?? models[0].id;
    const model = models.find(row => row.id === modelId);
    const effortId = options.effortId ?? Object.keys(model?.variants ?? {})[0];
    await verifyCurrentCheckoutForLaunch(options);
    const writable = ["isolated-worktree", "current-branch"].includes(targetMode);
    if (options.diagnostics != null && (typeof options.projectRoot !== "string" || !path.isAbsolute(options.projectRoot)))
      throw Error("ACP_DIAGNOSTICS_PROJECT_REQUIRED");
    if (
      !(targetMode === "read-only" && target === "/workspace" || targetMode === "isolated-worktree" &&
        options.worktree?.lifecycleState === "active" && path.isAbsolute(target) && target === options.worktree.path ||
        targetMode === "current-branch" && target === options.projectRoot && target === options.checkoutWriterProof?.checkoutPath) ||
      !model || (effortId !== 'default' && !Object.hasOwn(model.variants, effortId))
    )
      throw Error("MIMO_MODEL_OR_EFFORT_UNAVAILABLE");
    if (targetMode === "isolated-worktree" && ((await realpath(target)) !== target || !(await lstat(path.join(target, ".git"))).isDirectory()))
      throw Error("MIMO_INDEPENDENT_GIT_REQUIRED");
    await validateProjectRoot(options.projectRoot);
    const base = path.join(home, ".cache/codex-desktop-dev");
    await mkdir(base, { recursive: true, mode: 0o700 });
    const root = await mkdtemp(path.join(base, "mm-"));
    let broker,
      transport,
      ownerMcp = null,
      activeJob = null;
    const promptIds = new Set();
    try {
      if (options.selection?.toolNetworkDisabled !== true && options.childId != null && typeof options.projectRoot === 'string' &&
          path.isAbsolute(options.projectRoot)) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
          path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env: process.env,
          home,
          childId: options.childId,
          route: 'mimo',
          targetMode: options.targetMode,
          target: options.projectRoot,
          bwrap: proof.bwrap,
        });
      }
      // The bounded memory tools travel with the installed memory capability,
      // not with the project. This flag is store presence. The memory server
      // calls assertCurrent before any read, so a stale grant returns no data.
      const memoryGranted = process[Symbol.for('codex-desktop.acp.memory-access.v1')]?.getStore?.() != null;
      const config = {
        enabled_providers: ["xiaomi"],
        plugin: [],
        provider: {
          xiaomi: {
            options: {
              apiKey: "desktop-parent-broker-placeholder",
              baseURL: `http://127.0.0.1:${PORT}/v1`,
            },
            models: providerModels(models, maxOutputTokens),
          },
        },
        model: modelId,
        permission: mimoPermissionMap({ projectRoot: options.projectRoot, diagnostics: options.diagnostics ?? null,
          ownerMcp, memoryGranted, writable }),
        autoupdate: false,
      };
      await mkdir(path.join(root, ".config/mimocode"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        path.join(root, ".config/mimocode/mimocode.json"),
        JSON.stringify(config),
        { mode: 0o600, flag: "wx" },
      );
      const key = discovery
        ? "provider-free-placeholder"
        : await readMimoKey(home);
      broker = await startMimoBroker({
        socketPath: path.join(root, "b"),
        key,
        modelId,
        effortId, requestEffort: model.variants[effortId]?.reasoningEffort ?? null,
        maxRequests: discovery ? 0 : maxRequests,
        maxOutputTokens,
        reserve: async () => {
          return !!activeJob && !closing && (await readMimoKey(home)) === key;
        },
      });
      brokers.push(broker);
      const { StdioJsonRpcTransport } = await import(
        pathToFileURL(path.join(coreDir, "stdio-transport.mjs")).href
      );
      await verifyCurrentCheckoutForLaunch(options);
      const transportOptions = {
        command: proof.bwrap,
        args: mimoSandboxArgs(proof.binary, root, options.projectRoot, { ...options, socat: proof.socat }),
        cwd: featureDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        maxFrameBytes: 16 * 1024 * 1024,
        expectedExecutables: [proof.bwrap],
      };
      const { createProjectToolsTransport } = await import(
        pathToFileURL(path.join(coreDir, "project-tools-transport.mjs")).href);
      const projectTools = mimoProjectToolsOptions({ projectRoot: options.projectRoot,
        diagnostics: options.diagnostics ?? null, ownerMcp, toolNetworkDisabled: options.selection?.toolNetworkDisabled === true });
      transport = await createProjectToolsTransport(StdioJsonRpcTransport, transportOptions, projectTools);
      const original = transport.reap.bind(transport);
      let cleanup;
      transport.reap = async (...args) => {
        if (cleanup) return cleanup;
        activeJob = null;
        broker.revoke();
        const result = await original(...args);
        if (result.status !== "CONFIRMED_EMPTY") {
          held.add(transport);
          return result;
        }
        try {
          const providerEgress = await broker.close();
          if ((await realpath(root)) !== root)
            throw Error("MIMO_RUN_ROOT_CHANGED");
          await rm(root, { recursive: true, force: false });
          owned.delete(transport);
          held.delete(transport);
          cleanup = {
            ...result,
            runRootRemoved: true,
            credentialRemoved: true,
            providerEgress,
          };
          return cleanup;
        } catch (error) {
          held.add(transport);
          throw error;
        }
      };
      owned.add(transport);
      await transport.ready();
      await attestProjectMount(transport.identity.pid, writable ? target : options.projectRoot,
        { writable, ...(targetMode === 'current-branch' ? { currentCheckout: options.checkoutWriterProof } : {}) });
      await verifyCurrentCheckoutForLaunch(options);
      if (options.preparedInputs) {
        const { attestPreparedInputView } = await import(pathToFileURL(path.join(featureDir, "host-input-staging.mjs")).href);
        await attestPreparedInputView(transport.identity.pid, target, options.preparedInputs);
      }
      if (closing) throw Error("MIMO_SHUTDOWN_RACED_START");
      return {
        transport,
        confined: true,
        // The runtime this launch verified, which can be newer than the caller's.
        runtimeRevision: proof.runtimeRevision,
        usageHome: root,
        brokerSnapshot: broker.snapshot,
        beginPrompt(jobId) {
          if (activeJob || closing) throw Error("MIMO_PROMPT_OVERLAP");
          if (typeof jobId !== 'string' || !jobId || jobId.length > 256 ||
              /[\x00-\x1f\x7f]/.test(jobId) || promptIds.has(jobId) || promptIds.size >= 4096)
            throw Error("MIMO_PROMPT_SCOPE_INVALID");
          broker.resetPromptRequests();
          promptIds.add(jobId);
          activeJob = jobId;
        },
        endPrompt() {
          activeJob = null;
          return broker.drainPrompt();
        },
        stopNewBrokerRequests() {
          activeJob = null;
          broker.quiesce();
        },
        revokeBrokerRequests() {
          activeJob = null;
          broker.revoke();
        },
      };
    } catch (error) {
      if (transport) await transport.reap({ allowEscalated: true });
      else {
        try { await ownerMcp?.close(); } catch {}
        await broker?.close();
        await rm(root, { recursive: true, force: false });
      }
      throw error;
    }
  }
  async function nativeRuntimeIdentity({ fresh = false } = {}) {
    const proof = await verifyRuntime({ fresh });
    if (!proof.prerequisitesVerified) throw Error("NATIVE_RUNTIME_UNAVAILABLE");
    return { runtimeRevision: proof.runtimeDigest, external: { cli: proof.binary, bwrap: proof.bwrap, socat: proof.socat } };
  }
  async function closeHostState() {
    if (hostRefreshing) await hostRefreshing.catch(() => {});
    if (hostStarting) await hostStarting.catch(() => {});
    return teardownHostState();
  }
  return Object.freeze({
    verifyRuntime,
    nativeRuntimeIdentity,
    trustedHostRuntimeDescriptor,
    prepareTrustedHostSession,
    usageSummary: () => ({
      requests: brokers.reduce(
        (total, broker) => total + broker.snapshot().requests,
        0,
      ),
      rejected: brokers.reduce(
        (total, broker) => total + broker.snapshot().rejected,
        0,
      ),
      brokers: brokers.map((broker) => broker.snapshot()),
    }),
    createConfinedTransport(options = {}) {
      const start = launch(options);
      pending.add(start);
      start.finally(() => pending.delete(start)).catch(() => {});
      return start;
    },
    async shutdown() {
      closing = true;
      await Promise.allSettled([...pending]);
      await Promise.allSettled(
        [...owned].map((wire) => wire.reap({ allowEscalated: true })),
      );
      const trustedHost = await closeHostState();
      const hostClosed = trustedHost === null ||
        trustedHost.gatewayClosed && trustedHost.rootRemoved && trustedHost.sessionReleased;
      return { confirmedEmpty: !pending.size && !owned.size && !held.size && hostClosed,
        ...(trustedHost === null ? {} : { trustedHost }) };
    },
    resolveReadOnlyTarget: async () => "/workspace",
  });
}

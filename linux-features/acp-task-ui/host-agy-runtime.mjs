import { prepareSessionHome } from "./host-session-home.mjs";
import { createCredentialCleanupObligations } from "./host-credential-cleanup.mjs";
import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs } from "./host-project-context.mjs";
import { prepareAgyReadOnlyProjectView, applyAgyReadOnlyProjectView } from "./host-agy-project-view.mjs";
import { bwrapBoundaryIndex, bwrapGrammarOrNull } from "./host-bwrap-argv.mjs";
// The installed native AGY ACP server, its confined probe, owner-triggered
// Connect launch, and leased session transport.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, open, readFile, realpath, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { describeAgyCandidate, AGY_TESTED_SERVER_VERSION } from "./host-agy-candidate.mjs";
import { resolveSystemExecutable, systemFileDigest } from "./host-system-runtime.mjs";
import { mintTrustedHostRuntimeDescriptor } from "./host-trusted-host-launch.mjs";
import { AGY_PERSONAL_OAUTH_AUTHORITIES } from "./host-agy-connect-guard.mjs";
import { AGY_CONNECT_CAPABILITIES, AGY_CONNECT_SOCKET_NAME, startAgyConnectProxy }
  from "./host-agy-connect-proxy.mjs";
import { AGY_EGRESS_RELAY_PORT } from "./host-agy-sandbox-supervisor.mjs";

const execFileAsync = promisify(execFile);
async function pathIsAbsent(value) {
  try { await lstat(value); return false; }
  catch (error) { return error?.code === 'ENOENT'; }
}
const SERVER_VERSION = AGY_TESTED_SERVER_VERSION;
// AGY can emit a single large tool update; match the core's bounded update budget.
const AGY_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const EMPTY_TARGET = "/workspace";
const PERSONAL_OAUTH_METHOD = "oauth-personal";
export const AGY_CONNECT_OWNER_ACTION = "connect-google-antigravity";
export const AGY_ROLE_ID = "agy-readonly-contributor";
const EGRESS_PROXY_URL = `http://127.0.0.1:${AGY_EGRESS_RELAY_PORT}`;
// Loopback must stay direct: the SDK's websocket to the Go helper and the
// server's own credential proxy both live on 127.0.0.1, and Python has no
// implicit loopback bypass. websockets 15.1 consults the https proxy key even
// for ws:// URIs, so HTTPS_PROXY alone would send them into the tunnel.
const NO_PROXY = "localhost,127.0.0.1";
// Positive runtime cache. One child open checks readiness, launches its
// transport, and prompts within seconds; each check costs candidate
// description, digests, and a bwrap isolation spawn. A 30s eligible-proof
// window matches the other cached routes. Failures are never cached.
const AGY_PROOF_TTL_MS = 30_000;

// One model discovery asks for a fresh proof in the adapter, the host's catalog
// route and the runtime, with no other work between them. The scope carries no
// proof: it only tells a runtime that this operation already made it run one.
const discoveryOperation = new AsyncLocalStorage();

export function runAgyDiscoveryOperation(operation) {
  const scope = { active: true };
  return discoveryOperation.run(scope, async () => {
    try { return await operation(); } finally { scope.active = false; }
  });
}
// The egress proxy closes itself at this backstop even if release never runs.
// Sessions last hours, so it must not cut a live lease (formerly 15 minutes).
// Runtime sources used for local identity. The Cursor proxy carries the
// ClientHello parser used by the AGY connection relay.
const SOURCE_FILES = Object.freeze([
  "host-catalog-lease.mjs",
  "host-agy-runtime.mjs", "host-credential-cleanup.mjs", "child-task-journal.mjs", "host-session-home.mjs", "host-agy-project-view.mjs", "host-project-context.mjs", "host-agy-sandbox-supervisor.mjs", "host-agy-connect-proxy.mjs",
  "host-owner-mcp-config.mjs", "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs",
  "host-connect-tls.mjs", "host-agy-connect-guard.mjs",
  "host-agy-namespace-relay.mjs", "host-agy-callback-broker.mjs",
  "host-agy-connect-controller.mjs", "host-agy-owner-connect-capture.mjs",
  "host-agy-adapter.mjs", "host-memory-access.mjs", "host-browser-access.mjs", "browser-playwright.json", "agy-sandbox-group",
  "host-agy-candidate.mjs", "host-system-runtime.mjs", "host-trusted-host-access.mjs", "host-trusted-host-launch.mjs",
  "host-agy-connect-deadline.mjs", "host-diagnostics.mjs", "host-writer-release-producer.mjs", "host-writer-release.mjs", "host-trusted-host-scopes.mjs",
  // The AGY adapter reaches the shared ACP assignment plane through a literal
  // dynamic import. A digest that skips that edge would not change when the
  // modules the assignment plane loads change.
  "host-assignment-trusted.mjs", "host-assignment-lane.mjs", "host-assignment-launch.mjs",
  "host-assignment-mcp.mjs", "host-assignment-peer.mjs", "host-assignment-qwen-permission.mjs",
  "host-assignment-registration.mjs", "host-assignment-task-list-core.mjs", "host-assignment-witness.mjs",
  "host-qwen-assignment.mjs",
  // The shared bubblewrap argv grammar decides every sandbox mount boundary.
  // Both the feature-local mirror and the staged core copy are bound: a digest
  // that skips either cannot distinguish two builds of this runtime.
  "host-bwrap-argv.mjs",
  "host-agent-config.mjs", "host-output-folder.mjs", "host-project-folder-launch.mjs",
  "host-project-folder.mjs",
]);
const CORE_FILES = Object.freeze(["core.mjs", "protocol-v1.mjs", "stdio-transport.mjs", "evidence.mjs", "muse-approval-policy.mjs",
  "schema-v1-validator.mjs", "verify-schema-pin.mjs", "schema/v1/meta.json", "schema/v1/schema.json",
  'pi-tree-digest.mjs', 'project-tools.mjs', 'browser-broker.mjs', 'browser-cdp.mjs', 'browser-confinement.mjs', 'browser-proof.mjs', 'browser-playwright.mjs', 'browser-page.mjs', 'browser-playwright-child.mjs', 'project-tools-transport.mjs', 'project-tools-client.c', 'project-tools-provision.mjs', 'project-tools-bundle.mjs', 'project-search-worker.mjs', 'project-tools-policy.mjs', 'pi-project-tools.mjs', 'opencode-shell-broker.mjs', 'bubblewrap-argv.mjs',
  "claude-usage-limit-policy.mjs",
]);

export function requireAgyPersonalOAuthMethod(methods) {
  if (!Array.isArray(methods)) {
    throw new Error("AGY ACP did not advertise an authentication method inventory");
  }
  const matches = methods.filter((method) => method?.id === PERSONAL_OAUTH_METHOD);
  if (matches.length !== 1 ||
      ![undefined, "agent"].includes(matches[0].type) ||
      typeof matches[0].name !== "string" || !matches[0].name.trim()) {
    throw new Error("AGY ACP did not advertise exactly one agent-managed personal OAuth method");
  }
  return Object.freeze({ id: PERSONAL_OAUTH_METHOD, type: "agent", name: matches[0].name });
}

const digest = systemFileDigest;

async function verifyBwrap(home, env) {
  const file = await resolveSystemExecutable('bwrap', { home, env });
  return { file, digest: await systemFileDigest(file) };
}

export function createAgySandboxArgs(serverRoot, groupFile, command, { cliPath = null, legacyAvailable = true } = {}) {
  return [
    "--die-with-parent", "--unshare-user", "--disable-userns",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--dir", "/opt", "--dir", EMPTY_TARGET, "--dir", "/sandbox-home",
    "--dir", "/sys", "--dir", "/sys/devices", "--dir", "/sys/devices/system", "--tmpfs", "/etc",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/etc/ssl", "/etc/ssl",
    "--ro-bind", "/etc/passwd", "/etc/passwd",
    "--ro-bind", groupFile, "/etc/group", "--remount-ro", "/etc",
    "--ro-bind", "/sys/devices/system/cpu", "/sys/devices/system/cpu",
    "--dir", "/opt/agy",
    ...(legacyAvailable ? ["--ro-bind", path.join(serverRoot, "agy_acp_server.par"), "/opt/agy/agy_acp_server.par",
      "--ro-bind", path.join(serverRoot, "localharness_external"), "/opt/agy/localharness_external"] : []),
    ...(cliPath === null ? [] : ["--ro-bind", cliPath, "/opt/agy/agy"]),
    "--setenv", "HOME", "/sandbox-home",
    "--setenv", "XDG_CONFIG_HOME", "/sandbox-home/.config",
    "--setenv", "XDG_DATA_HOME", "/sandbox-home/.local/share",
    "--setenv", "XDG_CACHE_HOME", "/tmp/cache",
    "--setenv", "PATH", "/usr/bin:/bin",
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "NO_COLOR", "1",
    // AGY's agent-managed OAuth calls webbrowser.open before printing its
    // private sign-in URL to stderr. Suppress every browser launch inside the
    // namespace; the Connect supervisor hands the printed URL to the host.
    "--setenv", "BROWSER", "/bin/true",
    "--chdir", EMPTY_TARGET,
    "--", ...command,
  ];
}

// Owner Connect keeps this dedicated home for sign-in. Task and discovery
// launches replace the home bind with a session home and mount only app data
// from the enrolled sandbox profile into it.
export async function createAgyConnectSandboxArgs(serverRoot, groupFile, command, credentialHome,
  home = os.homedir(), { credentialScope = "trusted-host", ...sandboxOptions } = {}) {
  if (typeof credentialHome !== "string" || !path.isAbsolute(credentialHome)) {
    throw new TypeError("AGY Connect needs an absolute private credential home");
  }
  await verifyAgyCredentialHome(credentialHome, home, credentialScope);
  const args = createAgySandboxArgs(serverRoot, groupFile, command, sandboxOptions);
  const homeDir = args.findIndex((item, index) => item === "--dir" && args[index + 1] === "/sandbox-home");
  if (homeDir < 0) throw new Error("AGY Connect sandbox home contract changed");
  args.splice(homeDir, 2, "--bind", credentialHome, "/sandbox-home");
  const boundary = args.indexOf("--chdir");
  if (boundary < 0) throw new Error("AGY Connect sandbox environment contract changed");
  args.splice(boundary, 0, "--setenv", "GEMINI_HOME", "/sandbox-home/gemini",
    // The native server must use its isolated file-backed profile instead of
    // attempting a host desktop keyring or D-Bus service outside bwrap.
    "--setenv", "AGY_ACP_FORCE_FILE_STORAGE", "1",
    "--setenv", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "1");
  return args;
}

export function agyCredentialHome(home = os.homedir(), scope = "trusted-host") {
  if (!["sandbox", "trusted-host"].includes(scope)) throw new TypeError("Unknown AGY credential scope");
  return path.join(home, ".local", "share", "codex-desktop", "acp-agents",
    "antigravity-acp", scope === "sandbox" ? "sandbox-credentials" : "credentials");
}

export async function verifyAgyCredentialHome(credentialHome, home = os.homedir(), scope = "trusted-host") {
  const expected = agyCredentialHome(home, scope);
  if (typeof credentialHome !== "string" || credentialHome !== expected ||
      !path.isAbsolute(home)) {
    throw new Error("AGY Connect credential home is outside its exact private scope");
  }
  const info = await lstat(credentialHome);
  const resolved = await realpath(credentialHome);
  if (!info.isDirectory() || info.isSymbolicLink() || resolved !== credentialHome ||
      info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error("AGY Connect credential home failed its owner, path, or mode check");
  }
  return credentialHome;
}

// Creates the private credential home once, for the owner's first Connect.
// Existing content is never touched; a pre-existing wrong mode is an error,
// not something to repair silently.
export async function ensureAgyCredentialHome(home = os.homedir(), scope = "trusted-host") {
  const credentialHome = agyCredentialHome(home, scope);
  await mkdir(path.dirname(credentialHome), { recursive: true, mode: 0o700 });
  try { await lstat(credentialHome); }
  catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await mkdir(credentialHome, { mode: 0o700 });
    await chmod(credentialHome, 0o700);
  }
  return verifyAgyCredentialHome(credentialHome, home, scope);
}

const AGY_PROFILE_PATH = ["gemini", "antigravity-acp"];
const AGY_SESSION_DIRECTORIES = ["brain", "conversations", "log"];

async function verifyAgyCredentialProfile(credentialHome, home, useCli, scope = "sandbox") {
  await verifyAgyCredentialHome(credentialHome, home, scope);
  let directory = credentialHome;
  for (const part of AGY_PROFILE_PATH) {
    directory = path.join(directory, part);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) ||
        await realpath(directory) !== directory) {
      throw new Error("AGY profile is not an owner-controlled directory");
    }
  }
  const required = useCli ? ["antigravity-oauth-token"] : ["acp_token.json", "settings.json"];
  for (const name of required) {
    const info = await lstat(path.join(directory, name));
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 ||
        (info.mode & 0o077) || info.size < 1 || info.size > 65536) {
      throw new Error("AGY sign-in file is not owner-only and private");
    }
  }
  return directory;
}

async function agyProfileReady(home, scope, useCli) {
  try {
    await verifyAgyCredentialProfile(agyCredentialHome(home, scope), home, useCli, scope);
    return true;
  } catch {
    return false;
  }
}

// The members a token refresh replaces. Every other member of the sign-in file,
// including one this code does not know, has to stay as it was.
const AGY_REFRESHED_MEMBERS = new Set(["access_token", "id_token", "expiry", "expiry_date", "expires_at", "expires_in"]);

// Names the sign-in a private token file holds, as a value that survives a
// token refresh and that a new sign-in changes: a refresh keeps the refresh
// token, a sign-in issues another. A file without a readable refresh token
// proves only that it was not replaced. The result is hashed by the caller and
// token values never leave this module.
async function agySignInEvidence(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const place = info => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String);
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.uid !== BigInt(process.getuid()) || info.nlink !== 1n ||
        (info.mode & 0o077n) !== 0n || info.size < 1n || info.size > 65536n) {
      throw new Error("AGY sign-in file is not owner-only and private");
    }
    const text = await handle.readFile("utf8");
    if (JSON.stringify(place(await handle.stat({ bigint: true }))) !== JSON.stringify(place(info))) {
      throw new Error("AGY sign-in file changed while it was read");
    }
    let signIn = null;
    try { signIn = JSON.parse(text); } catch { /* only its place can be compared */ }
    const grant = signIn?.token?.refresh_token ?? signIn?.refresh_token;
    if (typeof grant !== "string" || grant.trim() === "") return ["file", ...place(info)];
    return ["sign-in", JSON.stringify(signIn, (key, value) => AGY_REFRESHED_MEMBERS.has(key) ? undefined
      : value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1)) : value)];
  } finally { await handle.close(); }
}

// Evidence for the shared retained-session update policy, on the CLI route.
// Sandboxed and host-access sessions sign in separately, so each is judged by
// the profile named in `scope`.
export async function agyUpdateIdentity(proof, { home = os.homedir(), scope = "trusted-host" } = {}) {
  if (!proof?.cliPath || !proof.cliDigest) return null;
  let owner;
  try { owner = (await stat(proof.cliPath)).uid; } catch { return null; }
  const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  let account = null;
  try {
    const profile = await verifyAgyCredentialProfile(agyCredentialHome(home, scope), home, true, scope);
    account = hash([profile, ...await agySignInEvidence(path.join(profile, "antigravity-oauth-token"))]);
  } catch { /* unproven */ }
  return { account,
    fixed: hash({ serverPath: proof.serverPath, server: proof.serverDigest,
      helperPath: proof.helperPath, helper: proof.helperDigest,
      bwrapPath: proof.bwrapPath, bwrap: proof.bwrapDigest, source: proof.sourceDigest }),
    components: [{ name: "cli", path: proof.cliPath, slot: proof.cliPath, owner, sha256: proof.cliDigest }] };
}

export function agyCliSignInGuidance(trustedHost) {
  const profile = trustedHost ? "Trusted full host" : "sandbox";
  const flags = trustedHost ? "--terminal-login --trusted-host" : "--terminal-login";
  return `Antigravity's ${profile} profile needs sign-in. In Auth help, run the command with ${flags}, then retry.`;
}

export async function createAgySessionHome(bridgeRoot, bridgeParent = agyBridgeParent()) {
  await verifyAgyConnectBridgeRoot(bridgeRoot, bridgeParent);
  return prepareSessionHome(bridgeRoot, path.join(bridgeRoot, "session-home"),
    AGY_SESSION_DIRECTORIES.map(name => [...AGY_PROFILE_PATH, name]), "AGY_SESSION_HOME_INVALID");
}

export function agySessionHomesRoot(home = os.homedir(), env = process.env) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw Error("AGY_SESSION_HOME_INVALID");
  {
    const explicit = env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === "string" && explicit.trim().length) return path.join(explicit.trim(), "session-homes");
    const xdg = env.XDG_STATE_HOME;
    if (typeof xdg === "string" && xdg.trim().length) return path.join(xdg.trim(), "codex-desktop/acp-child-tasks/session-homes");
    return path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes");
  };
}

const AGY_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function agySessionHomePath(home = os.homedir(), childId, env = process.env) {
  if (typeof childId !== "string" || !AGY_CHILD_ID.test(childId)) throw Error("AGY_SESSION_HOME_INVALID");
  const root = agySessionHomesRoot(home, env);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error("AGY_SESSION_HOME_INVALID");
  return resolved;
}

// The guest can mutate its durable home. Pin each directory without following
// symlinks before unlinking the re-seedable credential copies; keep transcripts.
export async function pruneAgyCredentialCopies(sessionHome) {
  if (typeof sessionHome !== "string" || !path.isAbsolute(sessionHome)) return false;
  const handles = [];
  try {
    let parent = sessionHome;
    for (const part of [null, "gemini", "antigravity-acp"]) {
      const directory = await open(part === null ? parent : `${parent}/${part}`,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(directory);
      parent = `/proc/self/fd/${directory.fd}`;
    }
    for (const name of ["acp_token.json", "settings.json", "antigravity-oauth-token"]) {
      await rm(`${parent}/${name}`, { force: true });
    }
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    return false;
  } finally { await Promise.all(handles.map(handle => handle.close())); }
}

// Each child keeps its own conversation and log trees. Its namespace mounts
// the AGY-owned login profile separately, so the host never seeds credentials.
export async function prepareAgySessionHome(home = os.homedir(), childId, env = process.env) {
  return prepareSessionHome(agySessionHomesRoot(home, env), agySessionHomePath(home, childId, env), AGY_SESSION_DIRECTORIES.map(name => [...AGY_PROFILE_PATH, name]), "AGY_SESSION_HOME_INVALID");
}

export async function prepareAgySessionHomeAt(home = os.homedir(), sessionHome, env = process.env) {
  return prepareSessionHome(agySessionHomesRoot(home, env), sessionHome, AGY_SESSION_DIRECTORIES.map(name => [...AGY_PROFILE_PATH, name]), "AGY_SESSION_HOME_INVALID");
}

// Bridge roots hold Unix sockets, and Linux caps a Unix socket path at 107
// bytes. A root under the credential tree overran that on an ordinary home
// path, so leases live in the per-user runtime directory (tmpfs, mode 0700,
// cleared at logout) or, without one, under the system temporary directory.
export function agyBridgeParent({ runtimeDir = process.env.XDG_RUNTIME_DIR,
  tmpDir = os.tmpdir(), uid = process.getuid() } = {}) {
  if (typeof runtimeDir === "string" && path.isAbsolute(runtimeDir)) {
    return path.join(runtimeDir, "codex-desktop-agy-bridges");
  }
  return path.join(tmpDir, `codex-desktop-agy-bridges-${uid}`);
}

export async function verifyAgyConnectBridgeRoot(bridgeRoot, bridgeParent = agyBridgeParent()) {
  if (typeof bridgeRoot !== "string" || !path.isAbsolute(bridgeRoot) ||
      typeof bridgeParent !== "string" || !path.isAbsolute(bridgeParent) ||
      path.dirname(bridgeRoot) !== bridgeParent ||
      !/^[a-z0-9-]{16,96}$/.test(path.basename(bridgeRoot))) {
    throw new Error("AGY Connect bridge is outside its per-session private scope");
  }
  if (Buffer.byteLength(path.join(bridgeRoot, AGY_CONNECT_SOCKET_NAME)) > 107) {
    throw new Error("AGY Connect bridge path is too long for a Unix socket");
  }
  const info = await lstat(bridgeRoot);
  if (!info.isDirectory() || info.isSymbolicLink() ||
      await realpath(bridgeRoot) !== bridgeRoot || info.uid !== process.getuid() ||
      (info.mode & 0o777) !== 0o700) {
    throw new Error("AGY Connect bridge failed its owner, path, or mode check");
  }
  return bridgeRoot;
}

// One fresh mode-0700 bridge directory per lease. Its two Unix sockets
// (`agy-connect.sock` from the host proxy, `agy-control.sock` and later
// `agy-callback.sock` from the supervisor) live only for that lease.
export async function createAgyBridgeRoot(bridgeParent = agyBridgeParent()) {
  await mkdir(bridgeParent, { recursive: true, mode: 0o700 });
  await chmod(bridgeParent, 0o700);
  const parentInfo = await lstat(bridgeParent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() ||
      parentInfo.uid !== process.getuid() || (parentInfo.mode & 0o777) !== 0o700) {
    throw new Error("AGY Connect bridge parent failed its owner, path, or mode check");
  }
  const bridgeRoot = path.join(bridgeParent, `lease-${randomBytes(8).toString("hex")}`);
  await mkdir(bridgeRoot, { mode: 0o700 });
  await chmod(bridgeRoot, 0o700);
  return verifyAgyConnectBridgeRoot(bridgeRoot, bridgeParent);
}

export async function createAgySupervisedConnectSandboxArgs(serverRoot, groupFile,
  featureDir, credentialHome, bridgeRoot, home = os.homedir(), bridgeParent = agyBridgeParent(),
  { debugStderr = false, targetMode = "read-only", target = EMPTY_TARGET,
    worktree = null, projectRoot = null, checkoutWriterProof = null, ownerConnect = false,
    sessionHome = null, cliPath = null, legacyAvailable = true, credentialScope = "sandbox" } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir)) {
    throw new TypeError("AGY Connect supervisor needs an absolute feature root");
  }
  await verifyAgyConnectBridgeRoot(bridgeRoot, bridgeParent);
  const args = await createAgyConnectSandboxArgs(serverRoot, groupFile,
    ["/usr/bin/node", "/opt/acp-feature/host-agy-sandbox-supervisor.mjs"], credentialHome, home,
    { cliPath, legacyAvailable, credentialScope });
  if (!ownerConnect) {
    if (credentialScope !== "sandbox") throw new Error("AGY sessions require a sandbox credential profile");
    const credentialBind = bwrapGrammarOrNull(args)?.options.find(option => option.flag === "--bind" &&
      option.values[0] === credentialHome && option.values[1] === "/sandbox-home")?.index ?? -1;
    if (credentialBind < 0) throw new Error("AGY credential mount contract changed");
    const profile = await verifyAgyCredentialProfile(credentialHome, home, cliPath !== null);
    const privateHome = sessionHome ?? await createAgySessionHome(bridgeRoot, bridgeParent);
    if (typeof privateHome !== "string" || !path.isAbsolute(privateHome) ||
        privateHome === bridgeRoot || privateHome === credentialHome) throw new Error("AGY_SESSION_HOME_INVALID");
    args[credentialBind + 1] = privateHome;
    const guestProfile = "/sandbox-home/" + AGY_PROFILE_PATH.join("/");
    args.splice(credentialBind + 3, 0, "--bind", profile, guestProfile,
      ...AGY_SESSION_DIRECTORIES.flatMap(name => [
        "--bind", path.join(privateHome, ...AGY_PROFILE_PATH, name), guestProfile + "/" + name,
      ]));
  }
  const browser = args.indexOf("BROWSER");
  if (browser < 1 || args[browser - 1] !== "--setenv" || args[browser + 1] !== "/bin/true") {
    throw new Error("AGY Connect sandbox browser contract changed");
  }
  // BROWSER stays /bin/true: the supervisor re-emits the vendor's own stderr
  // sign-in prompt as the one marked URL line the exact-child observer binds,
  // so nothing inside the namespace launches or impersonates a browser.
  const boundary = args.indexOf("--chdir");
  if (boundary < 0) throw new Error("AGY Connect sandbox launch contract changed");
  const targetArgs = agyWriteTargetArgs({ targetMode, target, worktree, projectRoot, checkoutWriterProof });
  args.splice(boundary, 0,
    "--dir", "/opt/acp-feature", "--ro-bind", featureDir, "/opt/acp-feature",
    "--dir", "/agy-bridge", ownerConnect ? "--bind" : "--ro-bind", bridgeRoot, "/agy-bridge",
    ...targetArgs,
    // Every egress stack in the pinned server honours these; none can use a
    // Unix-socket proxy, so the supervisor's TCP relay on this port is the
    // only path out of the unshared network namespace.
    "--setenv", "HTTPS_PROXY", EGRESS_PROXY_URL, "--setenv", "https_proxy", EGRESS_PROXY_URL,
    "--setenv", "NO_PROXY", NO_PROXY, "--setenv", "no_proxy", NO_PROXY,
    ...(cliPath === null ? [] : ["--setenv", "CODEX_AGY_CLI_ACP", "1"]),
    // Owner diagnostics only: the supervisor appends a redacted copy of agent
    // stderr to the lease's bridge root, which is removed with the lease.
    ...(debugStderr === true && ownerConnect ? ["--setenv", "AGY_ACP_DEBUG_STDERR", "1"] : []),
    ...(ownerConnect ? ["--setenv", "AGY_ACP_OWNER_CONNECT", "1"] : []),
    ...(targetMode === "current-branch" ? ["--setenv", "GIT_OPTIONAL_LOCKS", "0"] : []));
  return args;
}

export function agyWriteTargetArgs({ targetMode = "read-only", target = EMPTY_TARGET,
  worktree = null, projectRoot = null, checkoutWriterProof = null } = {}) {
  if (targetMode === "read-only") return projectReadOnlyMount(projectRoot);
  if (targetMode === "current-branch") return currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  const refuse = (refusedPathClass, message) => {
    const error = new Error(message);
    error.code = "WRITE_TARGET_REFUSED";
    error.refusedPathClass = refusedPathClass;
    throw error;
  };
  if (targetMode !== "isolated-worktree") {
    refuse("unsupported-target-mode", "AGY write target mode is not admitted");
  }
  if (worktree === null || typeof worktree !== "object" || Array.isArray(worktree) ||
      worktree.lifecycleState !== "active") {
    refuse("inactive-worktree-record", "AGY write target record is not active");
  }
  if (typeof target !== "string" || !path.isAbsolute(target) ||
      typeof worktree.path !== "string" || target !== worktree.path) {
    refuse("outside-recorded-clone", "AGY write target does not match the recorded clone");
  }
  return ["--bind", target, EMPTY_TARGET,
    "--ro-bind", path.join(target, ".git"), EMPTY_TARGET + "/.git"];
}

export function validAgyApprovedAuthorities(authorities) {
  return Array.isArray(authorities) && authorities.length >= 1 &&
    authorities.length <= AGY_PERSONAL_OAUTH_AUTHORITIES.length &&
    new Set(authorities).size === authorities.length &&
    authorities.every((authority) => AGY_PERSONAL_OAUTH_AUTHORITIES.includes(authority));
}

// A record must name the exact runtime revision and every live fact. The
// runtime additionally requires the proxy capability bits; record claims
// cannot substitute for missing bridge or SNI code.
export function createAgy111CandidateRuntime({ featureDir, coreDir, home = os.homedir(), env = process.env } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof home !== "string" || !path.isAbsolute(home)) {
    throw new TypeError("AGY candidate runtime needs absolute feature and home paths");
  }
  const resolvedCoreDir = coreDir ?? path.join(featureDir, "acp");
  if (typeof resolvedCoreDir !== "string" || !path.isAbsolute(resolvedCoreDir)) {
    throw new TypeError("AGY candidate runtime needs an absolute ACP core path");
  }
  const groupFile = path.join(featureDir, "agy-sandbox-group");
  const activeTransports = new Set();
  const retainedStarts = new Set();
  const bridgeParent = agyBridgeParent();
  const cleanupObligations = createCredentialCleanupObligations({ homesRoot: agySessionHomesRoot(home),
    profile: 'agy', runParent: bridgeParent });
  let initialCleanupRecovery = null;
  let positiveProof = null;
  let positiveUntil = 0;
  let pendingProof = null;
  let versionObservation = null;

  async function observeVersions({ serverRoot, serverDigest, bwrapPath, bwrapDigest, legacyAvailable }) {
    let cliPath = null, cliIdentity = null;
    try {
      cliPath = await resolveSystemExecutable('agy', { home, env });
      const info = await stat(cliPath);
      cliIdentity = [cliPath, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs];
    } catch { /* The separate terminal CLI is optional. */ }
    const key = JSON.stringify([serverDigest, bwrapDigest, cliIdentity]);
    if (versionObservation?.key === key &&
        ((versionObservation.versions.serverVersion !== null &&
          (cliPath === null || versionObservation.versions.cliVersion !== null)) ||
         Date.now() - versionObservation.checkedAt < AGY_PROOF_TTL_MS)) return versionObservation.versions;
    const probe = async (command, bind = null) => {
      try {
        const args = createAgySandboxArgs(serverRoot, groupFile, command, { legacyAvailable });
        if (bind) args.splice(bwrapBoundaryIndex(args), 0, '--ro-bind', bind, '/opt/agy/terminal-agy');
        const { stdout, stderr } = await execFileAsync(bwrapPath, args, {
          timeout: 5_000, maxBuffer: 8 * 1024, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        });
        return stdout + stderr;
      } catch { return ''; }
    };
    // Both probes run without the owner's home, credentials, or network.
    const [serverOutput, cliOutput, cliAcpHelp] = await Promise.all([
      legacyAvailable ? probe(['/opt/agy/agy_acp_server.par', '--version']) : '',
      cliPath ? probe(['/opt/agy/terminal-agy', '--version'], cliPath) : '',
      cliPath ? probe(['/opt/agy/terminal-agy', 'acp', '--help'], cliPath) : '',
    ]);
    const versionPattern = '(\\d+\\.\\d+\\.\\d+(?:[-+][A-Za-z0-9.-]+)?)';
    const versions = Object.freeze({
      cliAcpSupported: /Usage:\s*(?:terminal-)?agy\s+acp\b/.test(cliAcpHelp) && cliAcpHelp.includes('--stdio'),
      cliIdentity,
      serverVersion: new RegExp('^Build label: ' + versionPattern + '\\s*$', 'm').exec(serverOutput)?.[1] ?? null,
      cliVersion: new RegExp('^' + versionPattern + '\\s*$').exec(cliOutput)?.[1] ?? null,
    });
    versionObservation = { key, versions, checkedAt: Date.now() };
    return versions;
  }

  async function sourceRevision() {
    const hash = createHash("sha256");
    for (const name of SOURCE_FILES) {
      hash.update(name + "\0" + await digest(path.join(featureDir, name)) + "\0");
    }
    for (const name of CORE_FILES) {
      hash.update(name + "\0" + await digest(path.join(resolvedCoreDir, name)) + "\0");
    }
    return hash.digest("hex");
  }

  async function verifyRuntime({ fresh = false } = {}) {
    // Fresh requests may share fresh work, never an ordinary cached check.
    while (pendingProof !== null) {
      const running = pendingProof;
      const proof = await running.promise;
      if (!fresh || running.fresh) return proof;
    }
    if (!fresh && positiveProof && Date.now() < positiveUntil) return positiveProof;
    const job = { fresh, promise: freshProof() };
    pendingProof = job;
    try {
      const proof = await job.promise;
      if (proof.eligible) { positiveProof = proof; positiveUntil = Date.now() + AGY_PROOF_TTL_MS; }
      else { positiveProof = null; positiveUntil = 0; }
      return proof;
    } finally {
      if (pendingProof === job) pendingProof = null;
    }
  }

  // Later fresh requests in the same discovery accept the positive-proof window.
  // The operation's own proof opened it, so it is never older than that, and a
  // failed or expired check still runs again. Launches and descriptors do not
  // come through here.
  const provedOperations = new WeakSet();

  async function verifyForOperation({ fresh = false } = {}) {
    const scope = fresh ? discoveryOperation.getStore() : undefined;
    if (!scope?.active) return verifyRuntime({ fresh });
    if (provedOperations.has(scope)) return verifyRuntime();
    const proof = await verifyRuntime({ fresh: true });
    provedOperations.add(scope);
    return proof;
  }

  async function assertSystemServerCurrent(proof) {
    const candidate = await describeAgyCandidate({ home, env });
    const bwrap = await verifyBwrap(home, env);
    if (candidate.status !== 'not-ready' || candidate.serverPath !== proof.serverPath ||
        candidate.helperPath !== proof.helperPath ||
        (candidate.serverPath !== null && await systemFileDigest(candidate.serverPath) !== proof.serverDigest) ||
        (candidate.helperPath !== null && await systemFileDigest(candidate.helperPath) !== proof.helperDigest) ||
        (proof.cliPath !== null && (await resolveSystemExecutable('agy', { home, env }) !== proof.cliPath ||
          await systemFileDigest(proof.cliPath) !== proof.cliDigest)) ||
        bwrap.file !== proof.bwrapPath || bwrap.digest !== proof.bwrapDigest)
      throw Error('Antigravity ACP installation changed; refresh the agent');
  }

  async function freshProof() {
    try {
      const candidate = await describeAgyCandidate({ home, env });
      // The registry ACP server is a separate executable from the AGY TUI.
      // An unrelated TUI update must not invalidate native-server identity.
      if (candidate.status !== "not-ready") {
        throw new Error(candidate.reason || "AGY native ACP server is unavailable");
      }
      const { serverRoot, serverPath, helperPath } = candidate;
      const legacyAvailable = serverPath !== null && helperPath !== null;
      const [serverDigest, helperDigest] = await Promise.all([
        legacyAvailable ? systemFileDigest(serverPath) : null,
        legacyAvailable ? systemFileDigest(helperPath) : null,
      ]);
      const { file: bwrapPath, digest: bwrapDigest } = await verifyBwrap(home, env);
      if (await readFile(groupFile, "utf8") !== "nobody:x:65534:\n") {
        throw new Error("AGY minimal sandbox group inventory changed");
      }
      const { stdout } = await execFileAsync(bwrapPath, createAgySandboxArgs(serverRoot, groupFile,
        ["/bin/sh", "-c", legacyAvailable
          ? "test ! -e /home && test -z \"$(ls -A /workspace)\" && test -x /opt/agy/agy_acp_server.par && test -x /opt/agy/localharness_external && printf isolated"
          : "test ! -e /home && test -z \"$(ls -A /workspace)\" && printf isolated"], { legacyAvailable }),
      { timeout: 5_000, maxBuffer: 1_024, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
      if (stdout !== "isolated") throw new Error("AGY namespace did not prove an empty host-hidden workspace");
      const versions = await observeVersions({ serverRoot, serverDigest, bwrapPath, bwrapDigest, legacyAvailable });
      const cliPath = versions.cliAcpSupported ? await resolveSystemExecutable('agy', { home, env }) : null;
      const cliDigest = cliPath === null ? null : await systemFileDigest(cliPath);
      if (cliPath !== null) {
        const info = await stat(cliPath);
        const currentIdentity = [cliPath, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs];
        if (JSON.stringify(currentIdentity) !== JSON.stringify(versions.cliIdentity))
          throw Error('Antigravity CLI changed during its ACP capability check; refresh the agent.');
      }
      if (!legacyAvailable && cliPath === null) throw Error('The installed Antigravity CLI does not support ACP. Update it and retry.');
      if (legacyAvailable && (await systemFileDigest(serverPath) !== serverDigest || await systemFileDigest(helperPath) !== helperDigest))
        throw new Error('Antigravity ACP installation changed; refresh the agent');
      const sourceDigest = await sourceRevision();
      const runtimeRevision = createHash("sha256").update(JSON.stringify({
        role: AGY_ROLE_ID, serverPath, serverDigest, helperPath, helperDigest, cliPath, cliDigest,
        bwrap: bwrapDigest, source: sourceDigest,
        workspace: "empty-writable-mount-namespace",
        network: "unshared-agy-supervisor-relay-connect-v1",
      })).digest("hex");
      const credentialHomeReady = await agyProfileReady(home, "sandbox", cliPath !== null);
      const trustedHostReady = cliPath !== null && await agyProfileReady(home, "trusted-host", true);
      const sandboxReady = AGY_CONNECT_CAPABILITIES.bridgeBindingVerified &&
        AGY_CONNECT_CAPABILITIES.connectSniConsistencyVerified && credentialHomeReady;
      // Startup and model discovery are shared. Egress and descriptor admission
      // remain bound to the profile used by their respective transports.
      const eligible = sandboxReady || trustedHostReady;
      return { eligible,
        status: eligible ? "ready" : "authentication-required",
        serverVersion: versions.serverVersion, cliVersion: versions.cliVersion,
        runtimeIdentityVerified: true, confinementVerified: true,
        credentialHomeReady, trustedHostReady, egressVerified: sandboxReady,
        approvedAuthorities: sandboxReady ? [...AGY_PERSONAL_OAUTH_AUTHORITIES] : [],
        runtimeRevision, sourceDigest, serverRoot, serverPath, helperPath, serverDigest, helperDigest, cliPath, cliDigest, legacyAvailable, bwrapPath, bwrapDigest,
        reason: eligible ? null : credentialHomeReady
          ? "AGY's configured network bridge is unavailable"
          : cliPath ? "In Antigravity Auth help, use --terminal-login for sandbox or --terminal-login --trusted-host for Trusted full host."
          : "Sign in to the dedicated AGY sandbox profile using Antigravity Auth help." };
    } catch (error) {
      return { eligible: false, status: "prerequisite-failed", serverVersion: null,
        cliVersion: null, runtimeIdentityVerified: false, confinementVerified: false,
        credentialHomeReady: false, trustedHostReady: false, egressVerified: false,
        approvedAuthorities: [], runtimeRevision: null, sourceDigest: null,
        reason: error instanceof Error ? error.message : "AGY prerequisite verification failed" };
    }
  }

  async function createConfinedTransport() {
    const proof = await verifyRuntime();
    if (!proof.runtimeIdentityVerified || !proof.confinementVerified) throw new Error(proof.reason);
    await assertSystemServerCurrent(proof);
    const { StdioJsonRpcTransport } = await import(pathToFileURL(path.join(resolvedCoreDir, "stdio-transport.mjs")).href);
    return { confined: true, transport: new StdioJsonRpcTransport({
      command: proof.bwrapPath,
      // The official Linux registry command includes an empty --uid= argument.
      args: createAgySandboxArgs(proof.serverRoot, groupFile,
        proof.cliPath ? ["/opt/agy/agy", "acp", "--stdio", "--disable-telemetry"] : ["/opt/agy/agy_acp_server.par", "--uid="],
        { cliPath: proof.cliPath, legacyAvailable: proof.legacyAvailable }),
      cwd: proof.serverRoot,
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      expectedExecutables: [proof.bwrapPath],
      maxFrameBytes: AGY_MAX_FRAME_BYTES,
    }) };
  }

  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    const proof = await verifyRuntime({ fresh });
    if (!proof.runtimeIdentityVerified || !proof.confinementVerified ||
        !/^[a-f0-9]{64}$/.test(proof.sourceDigest ?? ""))
      return { ok: false, reason: proof.reason ?? "AGY system runtime is unavailable", descriptor: null };
    await assertSystemServerCurrent(proof);
    if (proof.cliPath && !await agyProfileReady(home, "trusted-host", true)) {
      return { ok: false, reason: agyCliSignInGuidance(true), descriptor: null };
    }
    const credentialHome = await verifyAgyCredentialHome(agyCredentialHome(home), home);
    const dependencyClosureDigest = createHash("sha256").update(JSON.stringify({
      server: proof.serverDigest, helper: proof.helperDigest, cli: proof.cliDigest, source: proof.sourceDigest,
    })).digest("hex");
    // An official CLI update rewrites only the bytes at the same path under the
    // same owner. Legacy-server routes have no such rollover.
    const updateAnchor = !proof.cliPath ? null : createHash("sha256").update(JSON.stringify({
      cliPath: proof.cliPath, cliOwner: (await stat(proof.cliPath)).uid,
      serverPath: proof.serverPath, server: proof.serverDigest,
      helperPath: proof.helperPath, helper: proof.helperDigest,
      bwrapPath: proof.bwrapPath, bwrap: proof.bwrapDigest, source: proof.sourceDigest,
    })).digest("hex");
    return mintTrustedHostRuntimeDescriptor({ agentKind: "agy", updateAnchor, runtimeRevision: proof.runtimeRevision,
      updateIdentity: await agyUpdateIdentity(proof, { home }),
      command: proof.cliPath ?? proof.serverPath,
      args: proof.cliPath ? ["acp", "--stdio", "--disable-telemetry", "--app-data-dir", "antigravity-acp",
        "--gemini-dir", path.join(credentialHome, "gemini")] : ["--uid="], cwd: proof.serverRoot,
      env: { HOME: credentialHome, GEMINI_HOME: path.join(credentialHome, "gemini"),
        AGY_ACP_FORCE_FILE_STORAGE: "1", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        XDG_CONFIG_HOME: path.join(credentialHome, ".config"),
        XDG_DATA_HOME: path.join(credentialHome, ".local/share"), XDG_CACHE_HOME: path.join(credentialHome, ".cache"),
        PATH: "/usr/bin:/bin", LANG: "C.UTF-8", NO_COLOR: "1", BROWSER: "/bin/true",
        ...(proof.cliPath && typeof env.DBUS_SESSION_BUS_ADDRESS === 'string'
          ? { DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS } : {}) },
      executableSha256: proof.cliDigest ?? proof.serverDigest, dependencyClosureDigest });
  }

  async function listHostModels() {
    const proof = await verifyForOperation({ fresh: true });
    if (!proof.runtimeIdentityVerified || !proof.confinementVerified || !proof.cliPath) {
      throw new Error("Antigravity catalog refresh requires the verified system agy CLI");
    }
    await assertSystemServerCurrent(proof);
    const modelEnv = { HOME: home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8",
      NO_COLOR: "1", TERM: "dumb", BROWSER: "/bin/false" };
    for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
      "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      if (typeof env[name] === "string" && env[name]) modelEnv[name] = env[name];
    }
    let stdout;
    try {
      const listing = execFileAsync(proof.cliPath, ["models"], {
        cwd: proof.serverRoot, env: modelEnv, encoding: "utf8",
        timeout: 12_000, killSignal: "SIGKILL", maxBuffer: 65_536,
      });
      listing.child.stdin?.end();
      ({ stdout } = await listing);
    } catch {
      // CLI diagnostics can contain account or local profile details.
      throw new Error("Antigravity host model listing failed. Check the owner's agy sign-in and retry.");
    }
    await assertSystemServerCurrent(proof);
    return { stdout, runtimeRevision: proof.runtimeRevision };
  }

  async function cleanupLease(entry, { allowEscalated = false } = {}) {
    retainedStarts.add(entry);
    try { entry.transport?.close(); } catch {}
    let result = { status: entry.transport == null && !entry.spawnPossible ? "CONFIRMED_EMPTY" : "UNPROVEN",
      remainingMembers: entry.transport == null && !entry.spawnPossible ? 0 : null, escalated: false };
    try { if (entry.transport) result = await entry.transport.reap(); } catch {}
    let providerEgress = { closed: entry.proxy == null, socketRemoved: entry.proxy == null,
      remainingPeers: entry.proxy == null ? 0 : null };
    try { if (entry.proxy) providerEgress = await entry.proxy.close(); } catch {}
    const resourcesClean = result.status === "CONFIRMED_EMPTY" && result.remainingMembers === 0 &&
      (allowEscalated || result.escalated === false) && providerEgress.closed === true &&
      providerEgress.socketRemoved === true && providerEgress.remainingPeers === 0;
    let obligationConfirmed = entry.obligation == null;
    if (resourcesClean && entry.obligation != null) {
      try { await entry.obligation.advance('confirmed-empty'); obligationConfirmed = true; } catch {}
    }
    const credentialCopiesRemoved = entry.sessionHome == null ||
      resourcesClean && obligationConfirmed && await pruneAgyCredentialCopies(entry.sessionHome);
    const clean = resourcesClean && obligationConfirmed && credentialCopiesRemoved;
    let bridgeRootRemoved = entry.bridgeRoot == null || await pathIsAbsent(entry.bridgeRoot);
    if (clean && !bridgeRootRemoved) {
      try { await rm(entry.bridgeRoot, { recursive: true }); } catch {}
      bridgeRootRemoved = await pathIsAbsent(entry.bridgeRoot);
    }
    let cleanupObligationRemoved = entry.obligation == null;
    if (clean && bridgeRootRemoved && entry.obligation != null) {
      try { await entry.obligation.settle(); entry.obligation = null; cleanupObligationRemoved = true; } catch {}
    }
    if (clean && bridgeRootRemoved && cleanupObligationRemoved) retainedStarts.delete(entry);
    let sessionHomeRetained = false;
    if (typeof entry.sessionHome === "string" && path.isAbsolute(entry.sessionHome)) {
      try {
        const durable = await lstat(entry.sessionHome);
        sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
      } catch { sessionHomeRetained = false; }
    }
    return { ...result, providerEgress, bridgeRootRemoved, credentialCopiesRemoved, cleanupObligationRemoved, sessionHomeRetained,
      ...(entry.sessionHome ? { sessionHome: entry.sessionHome } : {}) };
  }

  // One reap per lease. The bridge root is removed only after an exactly
  // empty process group and a closed proxy with its socket gone. The
  // durable per-child session home (when one backs the lease) is retained:
  // removal is tied to the child-store lifecycle, not one transport reap.
  function leasedTransport(inner, proxy, bridgeRoot, {
    sessionHome = null, obligation = null, onCleanup = null, restartProofAllowed = false,
  } = {}) {
    let pending = null;
    const transport = {
      get identity() { return inner.identity; },
      get diagnostics() { return inner.diagnostics; },
      get projectToolsEnabled() { return inner.projectToolsEnabled; },
      get ownerMcpServers() { return inner.ownerMcpServers; },
      get closed() { return inner.closed; },
      hasExactLiveIdentity: () => inner.hasExactLiveIdentity(),
      async bindCleanupSession({ sessionId, connectionId }) {
        if (!restartProofAllowed || obligation == null || !inner.hasExactLiveIdentity()) return false;
        return obligation.bindTransport({ sessionId, connectionId, identity: inner.identity });
      },
      onClose: (handler) => inner.onClose(handler),
      onLocalWrite: (handler) => inner.onLocalWrite(handler),
      onMessage: (handler) => inner.onMessage(handler),
      onAgyAuthStdout: (handler) => inner.onAgyAuthStdout(handler),
      clearAgyAuthStdout: () => inner.clearAgyAuthStdout(),
      onAgyBrowserStderr: (handler) => inner.onAgyBrowserStderr(handler),
      clearAgyBrowserStderr: () => inner.clearAgyBrowserStderr(),
      ready: (options) => inner.ready(options),
      send: (frame) => inner.send(frame),
      close: () => inner.close(),
      reap({ allowEscalated = false, ...options } = {}) {
        if (pending) return pending;
        pending = (async () => {
          let process;
          try { process = await inner.reap(options); }
          catch (error) { throw error; }
          let providerEgress;
          try { providerEgress = await proxy.close(); }
          catch { providerEgress = { closed: false, socketRemoved: false, remainingPeers: null }; }
          const resourcesClean = process.status === "CONFIRMED_EMPTY" && process.remainingMembers === 0 &&
            (allowEscalated || process.escalated === false) && providerEgress.closed === true &&
            providerEgress.socketRemoved === true && providerEgress.remainingPeers === 0;
          let obligationConfirmed = obligation == null;
          if (resourcesClean && obligation != null) {
            try { await obligation.advance('confirmed-empty'); obligationConfirmed = true; } catch {}
          }
          const credentialCopiesRemoved = sessionHome == null ||
            resourcesClean && obligationConfirmed && await pruneAgyCredentialCopies(sessionHome);
          const clean = resourcesClean && obligationConfirmed && credentialCopiesRemoved;
          if (clean) {
            try { await rm(bridgeRoot, { recursive: true }); } catch {}
          }
          const bridgeRootRemoved = await pathIsAbsent(bridgeRoot);
          let cleanupObligationRemoved = obligation == null;
          if (clean && bridgeRootRemoved && obligation != null) {
            try { await obligation.settle(); obligation = null; cleanupObligationRemoved = true; } catch {}
          }
          const complete = clean && bridgeRootRemoved && cleanupObligationRemoved;
          if (!complete) pending = null;
          else activeTransports.delete(transport);
          let sessionHomeRetained = false;
          if (typeof sessionHome === "string" && path.isAbsolute(sessionHome)) {
            try {
              const durable = await lstat(sessionHome);
              sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
            } catch { sessionHomeRetained = false; }
          }
          const result = { ...process, providerEgress, bridgeRootRemoved, credentialCopiesRemoved, cleanupObligationRemoved, sessionHomeRetained,
            ...(sessionHome ? { sessionHome } : {}) };
          await onCleanup?.(result);
          return result;
        })().catch((error) => { pending = null; throw error; });
        return pending;
      },
    };
    return transport;
  }

  // The one launch shape with a credential home and network: a fresh bridge
  // root, the host CONNECT proxy on its socket, then the supervised bwrap
  // namespace whose relay points at that socket. Owner Connect uses the same
  // transport with its diagnostic-only access mode.
  async function createLeasedTransport({ diagnosticOnly = false, childId = null,
    priorChildId = null, sessionHome: explicitSessionHome = null,
    observationAuthorities = [], debugStderr = false, targetMode = "read-only",
    target = EMPTY_TARGET, worktree = null, projectRoot = null, checkoutWriterProof = null, verifyCurrentCheckout = null,
    ownerConnect = false, trustedHostConnect = false, diagnostics = null, toolNetworkDisabled = false } = {}) {
    const currentCheckout = targetMode === 'current-branch';
    const verifyDirect = async () => {
      if (!currentCheckout) return;
      if (diagnosticOnly || ownerConnect || typeof verifyCurrentCheckout !== 'function' ||
          JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(checkoutWriterProof))
        throw Error('CURRENT_CHECKOUT_AUTHORIZATION_CHANGED');
      currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
    };
    await verifyDirect();
    if (trustedHostConnect && !ownerConnect) throw new Error("AGY trusted profile requires owner Connect");
    if (ownerConnect && (!diagnosticOnly || targetMode !== "read-only")) {
      throw new Error("AGY owner Connect cannot authorize a writable target");
    }
    if (debugStderr === true && diagnosticOnly !== true) {
      throw new Error("debugStderr is only valid for a diagnostic observation run");
    }
    if (!Array.isArray(observationAuthorities)) {
      throw new TypeError("observationAuthorities must be an array");
    }
    if (observationAuthorities.length > 0) {
      if (diagnosticOnly !== true) {
        throw new Error("observationAuthorities is only valid for a diagnostic observation run");
      }
      if (!validAgyApprovedAuthorities(observationAuthorities)) {
        throw new Error("observation authorities must be exact source-derived Google API hosts");
      }
    }
    const proof = await verifyRuntime();
    if (!proof.runtimeIdentityVerified || !proof.confinementVerified) throw new Error(proof.reason);
    if (trustedHostConnect && !proof.legacyAvailable)
      throw new Error("Sign in using the Antigravity CLI for Trusted full host.");
    await assertSystemServerCurrent(proof);
    if (!proof.egressVerified && diagnosticOnly !== true) {
      if (proof.cliPath && !proof.credentialHomeReady) throw new Error(agyCliSignInGuidance(false));
      throw new Error("AGY ACP sign-in or its configured network bridge is unavailable");
    }
    const authorities = proof.egressVerified ? proof.approvedAuthorities : [...observationAuthorities];
    if (authorities.length === 0) {
      throw new Error("AGY egress needs at least one exact approved or observation authority");
    }
    const useCli = proof.cliPath !== null && !trustedHostConnect;
    const credentialScope = trustedHostConnect ? "trusted-host" : "sandbox";
    const credentialHome = ownerConnect ? await ensureAgyCredentialHome(home, credentialScope)
      : await verifyAgyCredentialHome(agyCredentialHome(home, credentialScope), home, credentialScope);
    // Resolve the durable per-child home before any launch directory exists.
    // Launches without a childId (discovery/owner-connect probes) stay fully
    // ephemeral. A resume reuses the prior child's home via priorChildId (the
    // new childId differs, so deriving from it would miss the session store).
    // Otherwise a same-childId launch reuses its own home. Owner-connect
    // diagnostics share the owner's credential home and name no durable home.
    const durableSessionHome = ownerConnect ? null
      : explicitSessionHome != null
        ? (typeof explicitSessionHome === "string" && path.isAbsolute(explicitSessionHome)
            ? (await prepareAgySessionHomeAt(home, explicitSessionHome))
            : (() => { throw Error("AGY_SESSION_HOME_INVALID"); })())
        : priorChildId != null
          ? (await prepareAgySessionHome(home, priorChildId))
          : childId == null ? null : (await prepareAgySessionHome(home, childId));
    let bridgeRoot = null;
    let proxy = null;
    let inner = null;
    let projectView = null;
    let ownerMcp = null;
    let spawnPossible = false;
    let obligation = null;
    try {
      bridgeRoot = await createAgyBridgeRoot(bridgeParent);
      if (durableSessionHome != null) {
        if (initialCleanupRecovery === null) initialCleanupRecovery = cleanupObligations.recoverAll()
          .catch(error => { initialCleanupRecovery = null; throw error; });
        await initialCleanupRecovery;
        obligation = await cleanupObligations.begin(durableSessionHome, bridgeRoot);
      }
      const { StdioJsonRpcTransport } = await import(pathToFileURL(path.join(resolvedCoreDir, "stdio-transport.mjs")).href);
      proxy = await startAgyConnectProxy({ bridgeRoot,
        socketPath: path.join(bridgeRoot, AGY_CONNECT_SOCKET_NAME), authorities,
        lifetimeMs: null });
      await verifyDirect();
      const args = await createAgySupervisedConnectSandboxArgs(proof.serverRoot, groupFile,
        featureDir, credentialHome, bridgeRoot, home, bridgeParent,
        { debugStderr, targetMode, target, worktree, projectRoot, checkoutWriterProof, ownerConnect,
          sessionHome: durableSessionHome, cliPath: useCli ? proof.cliPath : null,
          legacyAvailable: proof.legacyAvailable, credentialScope });
      const { createProjectToolsTransport } = await import(pathToFileURL(path.join(resolvedCoreDir, 'project-tools-transport.mjs')).href);
      projectView = !ownerConnect && targetMode === 'read-only'
        ? await prepareAgyReadOnlyProjectView(projectRoot, bridgeRoot) : null;
      const ProjectTransport = projectView ? class extends StdioJsonRpcTransport {
        constructor(options) {
          super({ ...options, args: applyAgyReadOnlyProjectView(options.args, projectView),
            readOnlyMountFds: projectView.mountFds });
        }
      } : StdioJsonRpcTransport;
      if (!toolNetworkDisabled && !ownerConnect && childId != null && typeof projectRoot === 'string' && path.isAbsolute(projectRoot)) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
          path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env: process.env,
          home,
          childId,
          route: 'agy',
          targetMode,
          target: projectRoot,
          bwrap: proof.bwrapPath,
        });
      }
      if (obligation !== null) await obligation.advance('spawn-possible');
      spawnPossible = true;
      inner = await createProjectToolsTransport(ProjectTransport, {
        command: proof.bwrapPath, args, cwd: proof.serverRoot,
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        expectedExecutables: [proof.bwrapPath],
        maxFrameBytes: AGY_MAX_FRAME_BYTES,
        captureAgyAuthStdout: true,
        captureAgyBrowserStderr: true,
        // Observed 2026-09-17 on the live ladder: after a session the pinned
        // server does not exit within the grace period once stdin closes (its
        // SDK helper and telemetry threads stay up), so the exact-group
        // SIGTERM is this agent's designed stop, as it is for Cursor. Only a
        // SIGKILL beyond it counts as escalation.
        designedStopSignal: "SIGTERM",
      }, { enabled: !ownerConnect, diagnostics: !ownerConnect ? diagnostics : null, ownerMcp, toolNetworkDisabled: toolNetworkDisabled && projectRoot !== null });
      await inner.ready({ timeoutMs: 5_000 });
      const writable = ["isolated-worktree", "current-branch"].includes(targetMode);
      await attestProjectMount(inner.identity?.pid, writable ? target : projectView?.root ?? projectRoot,
        { writable, ...(projectView ? { projectView } : {}),
          ...(targetMode === 'current-branch' ? { currentCheckout: checkoutWriterProof } : {}) });
      await verifyDirect();
      await projectView?.close();
      projectView = null;
      const transport = leasedTransport(inner, proxy, bridgeRoot, {
        sessionHome: durableSessionHome, obligation,
        // Owner MCP helpers can own separate process groups outside this sandbox.
        restartProofAllowed: ownerMcp === null,
      });
      activeTransports.add(transport);
      return { confined: true, credentialHomeBound: true, egressBound: true,
        networkAvailable: proof.egressVerified, diagnosticOnly: !proof.egressVerified,
        observationOnly: observationAuthorities.length > 0,
        observationAuthorities: Object.freeze([...observationAuthorities]),
        workspace: EMPTY_TARGET, bridgeRoot,
        ...(durableSessionHome ? { sessionHome: durableSessionHome } : {}),
        // The lease's own session home on the host. It is the only place the
        // host may look for this child's Antigravity usage artifact. The
        // owner-authorised diagnostic shape shares the owner's credential
        // home with every other session, so it names no usage home at all.
        usageHome: ownerConnect ? null : (durableSessionHome ?? path.join(bridgeRoot, "session-home")),
        transport,
        providerEgress: () => proxy.snapshot(), runtimeRevision: proof.runtimeRevision };
    } catch (error) {
      if (inner === null) {
        try { await ownerMcp?.close(); } catch {}
      }
      error.startupCleanup = await cleanupLease({ transport: inner, proxy, bridgeRoot,
        sessionHome: obligation === null ? null : durableSessionHome, obligation, spawnPossible });
      throw error;
    } finally { await projectView?.close(); }
  }

  // The owner-action transport is the diagnostic lease under an explicit
  // action name. Model refresh and agent selection can never reach it.
  async function createOwnerConnectTransport({ ownerAction, approvedAuthorities, trustedHost = false,
    debugStderr = false } = {}) {
    if (ownerAction !== AGY_CONNECT_OWNER_ACTION) {
      throw new Error("AGY Connect requires an explicit owner action");
    }
    return createLeasedTransport({ diagnosticOnly: true, debugStderr: debugStderr === true,
      observationAuthorities: Array.isArray(approvedAuthorities) ? approvedAuthorities : [],
      ownerConnect: true, trustedHostConnect: trustedHost === true });
  }

  async function ownerTerminalLoginCommand(ownerAction, { trustedHost = false } = {}) {
    if (ownerAction !== AGY_CONNECT_OWNER_ACTION) {
      throw new Error("AGY Connect requires an explicit owner action");
    }
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.runtimeIdentityVerified || !proof.confinementVerified || !proof.cliPath) {
      throw new Error("AGY terminal sign-in requires a verified Antigravity CLI with ACP support");
    }
    await assertSystemServerCurrent(proof);
    const credentialHome = await ensureAgyCredentialHome(home, trustedHost ? "trusted-host" : "sandbox");
    const geminiHome = path.join(credentialHome, "gemini");
    let profile = credentialHome;
    for (const directory of AGY_PROFILE_PATH) {
      profile = path.join(profile, directory);
      await mkdir(profile, { recursive: true, mode: 0o700 });
      const info = await lstat(profile);
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o022) ||
          await realpath(profile) !== profile) {
        throw new Error("AGY profile is not an owner-controlled directory");
      }
    }
    const token = await lstat(path.join(profile, "antigravity-oauth-token")).catch(error => {
      if (error?.code !== "ENOENT") throw error;
      return null;
    });
    if (token && (!token.isFile() || token.uid !== process.getuid() || token.nlink !== 1 || (token.mode & 0o077))) {
      throw new Error("AGY sign-in file is not owner-only and private");
    }
    return {
      command: proof.cliPath,
      args: ["acp", "--login", "--disable-telemetry", "--app-data-dir", "antigravity-acp", "--gemini-dir", geminiHome],
      cwd: credentialHome,
      env: { HOME: credentialHome, GEMINI_HOME: geminiHome,
        PATH: "/usr/bin:/bin", LANG: env.LANG || "C.UTF-8", TERM: env.TERM || "dumb",
        XDG_CONFIG_HOME: path.join(credentialHome, ".config"),
        XDG_DATA_HOME: path.join(credentialHome, ".local/share"),
        XDG_CACHE_HOME: path.join(credentialHome, ".cache"),
        AGY_ACP_FORCE_FILE_STORAGE: "1", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
    };
  }

  async function verifyOwnerTerminalLogin(ownerAction, { trustedHost = false } = {}) {
    if (ownerAction !== AGY_CONNECT_OWNER_ACTION) {
      throw new Error("AGY Connect requires an explicit owner action");
    }
    const scope = trustedHost ? "trusted-host" : "sandbox";
    await verifyAgyCredentialProfile(agyCredentialHome(home, scope), home, true, scope);
  }

  async function probeAuthenticationMethods() {
    const { AcpControlCore } = await import(pathToFileURL(path.join(resolvedCoreDir, "core.mjs")).href);
    const launched = await createConfinedTransport();
    const core = new AcpControlCore({ transport: launched.transport,
      connectionId: "agy-auth-probe", coreInstanceId: "agy-auth-probe",
      hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
      promptRequestTimeoutMs: 10_000,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) } });
    let report = null;
    try {
      const initialized = await core.initialize();
      const personalOAuth = requireAgyPersonalOAuthMethod(initialized.authMethods);
      report = { authenticationMethods: initialized.authMethods, personalOAuth,
        capabilities: initialized.capabilities,
        credentialProjected: false, networkAvailable: false,
        sessionAndProviderPromptAttempted: false };
    } finally {
      core.shutdown();
      launched.transport.close();
      const cleanup = await launched.transport.reap();
      if (cleanup.status !== "CONFIRMED_EMPTY" || cleanup.remainingMembers !== 0) {
        throw new Error("AGY auth-method probe process cleanup is unproven");
      }
    }
    return { ...report, cleanupConfirmed: true };
  }

  async function shutdown() {
    for (const entry of [...retainedStarts]) {
      try { await cleanupLease(entry, { allowEscalated: true }); } catch {}
    }
    for (const transport of [...activeTransports]) {
      try { transport.close(); await transport.reap({ allowEscalated: true }); } catch {}
    }
    let persisted = 0;
    try { persisted = (await cleanupObligations.recoverAll()).pending; } catch { persisted = 1; }
    return { confirmedEmpty: retainedStarts.size === 0 && activeTransports.size === 0 && persisted === 0,
      pendingStartupCount: Math.max(retainedStarts.size, persisted), activeLeaseCount: activeTransports.size };
  }

  async function nativeRuntimeIdentity() {
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) throw Error('NATIVE_RUNTIME_UNAVAILABLE');
    return { runtimeRevision: proof.runtimeRevision, external: { ...(proof.legacyAvailable ? { server: proof.serverRoot } : {}),
      ...(proof.cliPath ? { cli: proof.cliPath } : {}), bwrap: proof.bwrapPath,
      node: await realpath('/usr/bin/node') } };
  }
  // The proof is cached, but the sign-in can change within its lifetime.
  async function observeRuntime(options) {
    const proof = await verifyForOperation(options);
    return proof.runtimeIdentityVerified
      ? { ...proof, updateIdentity: await agyUpdateIdentity(proof, { home }),
        sandboxUpdateIdentity: await agyUpdateIdentity(proof, { home, scope: "sandbox" }) } : proof;
  }

  return Object.freeze({ verifyRuntime: observeRuntime, createConfinedTransport, createOwnerConnectTransport,
    ownerTerminalLoginCommand, verifyOwnerTerminalLogin,
    nativeRuntimeIdentity,
    inspectConfinedRestartCleanup: ({ childId, sessionHome, sessionId, connectionId, expectedHomeIdentity, requireExactBinding } = {}) =>
      cleanupObligations.inspectTransportExit(sessionHome, { sessionId, connectionId, expectedHomeIdentity, requireExactBinding,
        originalHome: typeof sessionHome === "string" && AGY_CHILD_ID.test(childId ?? "") && path.basename(sessionHome) === childId }),
    createLeasedTransport, trustedHostRuntimeDescriptor, listHostModels, probeAuthenticationMethods, shutdown,
    resolveReadOnlyTarget: async () => EMPTY_TARGET,
    prerequisite: Object.freeze({ serverVersion: SERVER_VERSION, cliVersion: null,
      roleId: AGY_ROLE_ID }) });
}

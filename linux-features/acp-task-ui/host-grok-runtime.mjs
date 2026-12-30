import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs, verifyCurrentCheckoutForLaunch } from "./host-project-context.mjs";
import { bwrapGrammarOrNull } from "./host-bwrap-argv.mjs";
import { mintTrustedHostRuntimeDescriptor } from "./host-trusted-host-launch.mjs";
import { createGrokCleanupObligations } from "./host-grok-cleanup.mjs";
import { prepareSessionHome } from "./host-session-home.mjs";
import { resolveSystemExecutable, systemFileDigest } from "./host-system-runtime.mjs";
// Grok's local ACP candidate. Discovery can run without provider traffic;
// prompts remain blocked until a confined egress route is separately admitted.
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { chmodSync, closeSync, constants as fsConstantsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
// Tested baseline, used only for the version-drift indicator.
export const CLI_VERSION = "1.0.122";
// The fallback identity is the tested Linux x86-64 executable. Live routes
// bind the digest observed from the installed executable on this machine.
export const CLI_SHA256 = "ceafd11e39f97a608b7ff467bc7830a4f2102ae5ca2465445f032c12e2233145";
const WORKSPACE = "/workspace";
const PROXY_PORT = 38121;

async function pathIsAbsent(value) {
  try { await lstat(value); return false; }
  catch (error) { return error?.code === 'ENOENT'; }
}

async function credentialAbsent(grokHome) {
  for (const name of ["auth.json", "auth.json.host.tmp"]) {
    try { await lstat(path.join(grokHome, name)); return false; }
    catch (error) { if (error?.code !== "ENOENT") return false; }
  }
  return true;
}

async function removeProjectedCredential(grokHome) {
  for (const name of ["auth.json", "auth.json.host.tmp"]) {
    try { await rm(path.join(grokHome, name), { force: true }); }
    catch { /* The absence check below retains cleanup ownership. */ }
  }
  return credentialAbsent(grokHome);
}

// Durable per-child home (Mcode shape, Grok store). The ephemeral runRoot
// holds only the bridge socket/config for one launch and is deleted on reap.
// The durable home is session-homes/<childId>/ under
// ~/.local/state/codex-desktop/acp-child-tasks/ (0700, owner-only) and is
// retained across reap for session/resume. Grok's session store is
// GROK_HOME/sessions where GROK_HOME defaults to $HOME/.grok =
// /sandbox-home/.grok; the host grok-home directory is therefore mounted at
// /sandbox-home/.grok and is durable when a session home exists. The data/
// sub-directory under the session home mirrors Mcode's
// MINIMAX_DATA_DIR=/sandbox-home/data layout for parity; Grok's own store
// remains under grok-home/.
export function grokSessionHomesRoot(home = os.homedir()) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw Error("GROK_SESSION_HOME_INVALID");
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === "string" && explicit.trim().length) return path.join(explicit.trim(), "session-homes");
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === "string" && xdg.trim().length) return path.join(xdg.trim(), "codex-desktop/acp-child-tasks/session-homes");
    return path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes");
  };
}

const GROK_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function grokSessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== "string" || !GROK_CHILD_ID.test(childId)) throw Error("GROK_SESSION_HOME_INVALID");
  const root = grokSessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error("GROK_SESSION_HOME_INVALID");
  return resolved;
}

export async function prepareGrokSessionHome(home = os.homedir(), childId) {
  return prepareSessionHome(grokSessionHomesRoot(home), grokSessionHomePath(home, childId),
    [["data"], ["grok-home"]], 'GROK_SESSION_HOME_INVALID');
}

export async function prepareGrokSessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(grokSessionHomesRoot(home), sessionHome,
    [["data"], ["grok-home"]], 'GROK_SESSION_HOME_INVALID');
}

// Remove one launch's ephemeral runRoot (bridge only) and report whether its
// durable per-child home was retained. The durable home itself is never
// removed here: retention is tied to the child-store lifecycle, not to one
// transport reap.
export async function removeGrokRunRoot(runRoot, { sessionHome = null } = {}) {
  if (typeof runRoot !== "string" || !path.isAbsolute(runRoot)) throw Error("GROK_RUNROOT_INVALID");
  const info = await lstat(runRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(runRoot) !== runRoot)
    throw Error("Grok cleanup is not quiescent");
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
export function grokAcpConfig(modelId, targetMode = 'read-only',
  { projectTools = false, diagnostics = false, memoryTools = false, ownerMcpServers = [] } = {}) {
  if (!['read-only', 'isolated-worktree', 'current-branch'].includes(targetMode)) throw new TypeError('Invalid Grok target mode');
  if (modelId !== null && (typeof modelId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(modelId)))
    throw new TypeError("Invalid Grok configuration model");
  if (!Array.isArray(ownerMcpServers) || ownerMcpServers.length > 32 ||
      ownerMcpServers.some(name => typeof name !== 'string' ||
        !/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name) || name === 'codex-project-tools')) {
    throw new TypeError("Invalid Grok owner MCP server list");
  }
  const privateRoots = ['/sandbox-home', '/bridge', '/opt', '/proc', '/sys', '/dev', '/tmp', '/run', '/etc', '/usr', '/bin', '/lib', '/lib64', '/config', '/data', '/state', '/home', '/root', '/var', '/mnt', '/media'];
  const mcpAllowed = projectTools || memoryTools || ownerMcpServers.length > 0;
  // Pinned CLI permission rules follow symlinks for deny/ask. No project allow
  // can override them. The client still reads its credential as process I/O.
  // https://docs.x.ai/build/features/permissions
  const denied = [...(targetMode === 'read-only' ? ['Bash'] : []), ...(mcpAllowed ? [] : ['MCPTool']), 'WebFetch', 'WebSearch', 'Read(/)', 'Read(~/**)', 'Edit(~/**)',
    ...privateRoots.flatMap(root => ['Read', 'Edit'].flatMap(tool => [`${tool}(${root})`, `${tool}(${root}/**)`]))];
  // Each writable command still needs the active host's exact-once ACP decision.
  // The independently attested namespace confines its subprocesses and .git.
  const asked = ['Edit(/workspace/**)', ...(targetMode !== 'read-only' ? ['Bash'] : [])];
  const allowedMcp = [
    ...(projectTools ? ['MCPTool(codex-project-tools__shell)', 'MCPTool(codex-project-tools__web_search)',
      ...(diagnostics ? ['MCPTool(codex-project-tools__host_diagnostics)'] : [])] : []),
    // The bounded memory tools travel with the installed memory capability,
    // not with the project. The launch flag is store presence. The memory
    // server calls assertCurrent before any read, so a stale grant returns
    // no data.
    ...(memoryTools ? ['MCPTool(codex-project-tools__memory_search)', 'MCPTool(codex-project-tools__memory_read)'] : []),
    ...ownerMcpServers.map((server) => `MCPTool(${server}__*)`),
  ];
  return `[permission]\ndeny = ${JSON.stringify(denied)}\nask = ${JSON.stringify(asked)}\n` +
    (allowedMcp.length > 0 ? `allow = ${JSON.stringify(allowedMcp)}\n` : '') +
    `[ui]\npermission_mode = "ask"\n[cli]\nuse_leader = false\n` +
    (modelId === null ? "" : `[model."${modelId}"]\nmax_retries = 0\ninference_idle_timeout_secs = 1800\n`);
}

const GROK_AUTH_ISSUER_PREFIX = "https://auth.x.ai::";
// Grok OIDC access tokens last six hours. A sandboxed session cannot refresh
// its own: the IdP is outside the pinned CONNECT allowlist, and refresh stays
// with the owner's login. Each run therefore reads a private copy that the
// host replaces whenever the owner's login moves forward; Grok re-reads its
// auth file from disk before it would contact the IdP.
const GROK_AUTH_SYNC_MS = 30_000;
const GROK_AUTH_REFRESH_WINDOW_MS = 30 * 60_000;
const GROK_AUTH_REFRESH_COOLDOWN_MS = 10 * 60_000;
const GROK_AUTH_MAX_BYTES = 64 * 1024;
// Positive proof cache. One child open checks admission, launches its
// transport, and prompts within seconds; each check costs file digests plus a
// bwrap isolation spawn. A 30s eligible-proof window matches the other cached
// routes. Failures are never cached, and launch-identity checks still run
// fresh per launch.
const GROK_PROOF_TTL_MS = 30_000;

export function selectGrokSubscriptionLogin(store) {
  if (!store || typeof store !== "object" || Array.isArray(store)) return null;
  const entries = Object.entries(store).filter(([account, row]) =>
    account.startsWith(GROK_AUTH_ISSUER_PREFIX) && row?.auth_mode === "oidc");
  if (entries.length !== 1) return null;
  const [account, row] = entries[0];
  if (typeof row.expires_at !== "string") return null;
  const expiresAt = Date.parse(row.expires_at);
  return Number.isFinite(expiresAt) ? { account, row, expiresAt } : null;
}

export function projectGrokSubscriptionLogin(text) {
  try {
    if (Buffer.byteLength(text) > GROK_AUTH_MAX_BYTES) return null;
    const store = JSON.parse(text);
    const login = selectGrokSubscriptionLogin(store);
    if (!login) return null;
    const scopedText = Object.keys(store).length === 1
      ? text : JSON.stringify({ [login.account]: login.row });
    return { account: login.account, expiresAt: login.expiresAt, text: scopedText };
  } catch { return null; }
}

async function readOptional(file) {
  try { return await readFile(file, "utf8"); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

// One-way: the owner's login file is only read, and only a newer login for
// the same account replaces the run's copy. Nothing the sandbox writes into
// its copy is ever read back as a credential.
export function createGrokAuthMirror({ source, target, now = Date.now,
  refreshHostLogin = null, syncMs = GROK_AUTH_SYNC_MS,
  refreshWindowMs = GROK_AUTH_REFRESH_WINDOW_MS,
  refreshCooldownMs = GROK_AUTH_REFRESH_COOLDOWN_MS, watchSource = true } = {}) {
  let account = null;
  let expiresAt = 0;
  let lastRefreshAttempt = -Infinity;
  let refreshing = null;
  let closed = false;
  let timer = null;
  let watcher = null;
  let running = Promise.resolve();
  const replacements = { count: 0 };

  async function syncOnce() {
    const text = await readOptional(source);
    const identity = text === null ? null : projectGrokSubscriptionLogin(text);
    if (identity === null) {
      if (account === null) throw new Error("Grok subscription login is absent or invalid");
      return false;
    }
    if (account !== null && identity.account !== account) return false;
    if (account !== null && identity.expiresAt <= expiresAt) return false;
    const temporary = `${target}.host.tmp`;
    // Guest-writable durable home: never follow a planted symlink.
    rmSync(temporary, { force: true });
    try {
      const handle = openSync(temporary, fsConstantsSync.O_WRONLY | fsConstantsSync.O_NOFOLLOW | fsConstantsSync.O_CREAT | fsConstantsSync.O_EXCL, 0o600);
      try { writeFileSync(handle, identity.text); } finally { closeSync(handle); }
      renameSync(temporary, target);
    } finally { try { rmSync(temporary, { force: true }); } catch {} }
    if (account !== null) replacements.count += 1;
    account = identity.account;
    expiresAt = identity.expiresAt;
    return true;
  }

  async function maybeRefreshHost() {
    if (closed || typeof refreshHostLogin !== "function" || refreshing !== null ||
        expiresAt - now() > refreshWindowMs || now() - lastRefreshAttempt < refreshCooldownMs) return;
    lastRefreshAttempt = now();
    refreshing = Promise.resolve().then(refreshHostLogin).catch(() => {})
      .finally(() => { refreshing = null; });
    await refreshing;
  }

  function sync() {
    running = running.then(async () => {
      if (closed) return false;
      const changed = await syncOnce();
      await maybeRefreshHost();
      return (await syncOnce().catch(() => false)) || changed;
    });
    return running;
  }

  function start() {
    if (closed || timer !== null) return;
    timer = setInterval(() => { sync().catch(() => {}); }, syncMs);
    timer.unref?.();
    if (watchSource) {
      try {
        watcher = watch(path.dirname(source), { persistent: false }, (_event, name) => {
          if (name === null || name === path.basename(source)) sync().catch(() => {});
        });
        watcher.on("error", () => { try { watcher?.close(); } catch {} watcher = null; });
      } catch { watcher = null; }
    }
  }

  async function close() {
    closed = true;
    if (timer !== null) clearInterval(timer);
    timer = null;
    try { watcher?.close(); } catch {}
    watcher = null;
    await running.catch(() => {});
    if (refreshing !== null) await refreshing;
  }

  return Object.freeze({ sync, start, close,
    snapshot: () => ({ expiresAt, replacements: replacements.count }) });
}

// A negative-pid kill is only safe while the group still belongs to the
// leader it was spawned for. The leader's process group id and start ticks
// are re-read from /proc immediately before signalling; a reaped and
// recycled group no longer matches and must not be signalled.
function grokProcessIdentity(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(') ');
    if (close < 0) return null;
    const fields = raw.slice(close + 2).trim().split(/\s+/u);
    return { pid, processGroupId: Number(fields[2]), startTicks: fields[19] };
  } catch {
    return null;
  }
}

function grokSignalOwnedGroup(pid, processGroupId, startTicks, signal) {
  const current = grokProcessIdentity(pid);
  if (!current || current.processGroupId !== processGroupId || current.startTicks !== startTicks) return false;
  try {
    process.kill(-processGroupId, signal);
    return true;
  } catch (error) {
    return error?.code === 'ESRCH';
  }
}

// The group the leader created is probed on its own. A leader that was reaped
// leaves no identity behind, so the group itself is the only evidence left:
// a signal-0 probe says whether it still has members.
//
// A process group id is not reused while the group still has members, so a
// group whose id was taken over by another process was empty when it was
// taken over: our descendants are gone with it. If its identity is not
// established, a live group is unresolved cleanup, not signal authority.
export function grokGroupHasMembers(processGroupId) {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

export function grokGroupIsRecycled(processGroupId, leaderStartTicks) {
  if (leaderStartTicks === null || leaderStartTicks === undefined) return false;
  const holder = grokProcessIdentity(processGroupId);
  if (holder === null) return false;
  return holder.startTicks !== leaderStartTicks;
}

// Once the leader is reaped, a numeric process-group ID can be recycled
// between a probe and a signal. There is no owned handle for that group, so
// a probe may detect unresolved cleanup but must not authorize a signal.
export function grokSignalReapedGroup() { return false; }

export { grokProcessIdentity, grokSignalOwnedGroup };

// The owner's own Grok CLI holds the refresh token; running one bounded
// command lets it refresh near expiry exactly as an interactive use would.
export function runHostGrokCommand(launcher, args = ["models"], { timeoutMs = 20_000, home = os.homedir() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, args, { cwd: home, detached: true, stdio: "ignore",
      env: { HOME: home, LANG: "C.UTF-8", NO_COLOR: "1", PATH: "/usr/bin:/bin" } });
    const childIdentity = grokProcessIdentity(child.pid);
    const stopGroup = () => {
      // Node sets these synchronously when it reaps the child. A recycled pid
      // must not receive this group kill, and nothing may await between the
      // check and the signal.
      if (child.exitCode !== null || child.signalCode !== null) {
        const groupId = childIdentity?.processGroupId ?? child.pid;
        if (!Number.isSafeInteger(groupId) || groupId <= 0) return false;
        if (childIdentity && grokGroupIsRecycled(groupId, childIdentity.startTicks)) return true;
        return !grokGroupHasMembers(groupId);
      }
      if (!childIdentity) return false;
      return grokSignalOwnedGroup(child.pid, childIdentity.processGroupId, childIdentity.startTicks, "SIGKILL");
    };
    const timer = setTimeout(stopGroup, timeoutMs);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!stopGroup()) {
        const error = new Error("host Grok command cleanup could not be confirmed");
        error.code = "GROK_AUTH_CLEANUP_UNCONFIRMED";
        reject(error);
        return;
      }
      if (code === 0) resolve();
      else reject(new Error("host Grok command failed"));
    });
  });
}

export async function reapGrokResources(inner, proxy, options) {
  let process;
  try { process = await inner.reap(options); }
  catch (error) {
    process = { status: "UNPROVEN", remainingMembers: null, escalated: false,
      processCleanupError: /^[A-Z_]{1,64}$/.test(error?.code ?? "") ? error.code : "PROCESS_REAP_FAILED" };
  }
  // Process reaping and the proxy are separate owned resources. Never skip
  // proxy closure after an exception, or infer process proof from proxy proof.
  const providerEgress = await proxy.close();
  return { ...process, providerEgress };
}

const digest = systemFileDigest;

// Source-only identity shared by runtime verification and the packaging gate.
// This reads no credentials, launches no process, and proves no live admission.
export async function collectGrokReadOnlyIdentity({ featureDir,
  coreDir = path.join(featureDir, "acp"), cliVersion = CLI_VERSION,
  cliSha256 = CLI_SHA256, bwrapSha256 = null, socatSha256 = null }) {
  if (bwrapSha256 === null) bwrapSha256 = await systemFileDigest(await resolveSystemExecutable('bwrap'));
  if (socatSha256 === null) {
    let socat;
    try { socat = await resolveSystemExecutable('socat'); }
    catch { socat = await resolveSystemExecutable('socat1'); }
    socatSha256 = await systemFileDigest(socat);
  }
  const hash = createHash("sha256");
  for (const name of ["host-qwen-tree-digest-worker.mjs", "host-runtime.mjs", "host-browser-access.mjs", "browser-playwright.json", "host-memory-access.mjs", "host-trusted-host-scopes.mjs", "host-route-pause-policy.mjs", "host-grok-runtime.mjs", "host-system-runtime.mjs", "host-grok-cleanup.mjs", "host-credential-cleanup.mjs", "child-task-journal.mjs", "host-session-home.mjs", "host-grok-auth.mjs", "host-auth-refresh.mjs", "host-mcode-auth.mjs", "host-project-context.mjs",
    "host-grok-adapter.mjs", "host-grok-protocol.mjs", "host-grok-candidate.mjs",
    "host-mcode-runtime.mjs", "host-mcode-broker.mjs", "host-mcode-credential.mjs", "host-mcode-prompt-budget.mjs",
    "host-mcode-upstream.mjs", "host-deepseek-broker.mjs", "host-deepseek-custom-providers.mjs", "host-deepseek-upstream.mjs",
    "host-assignment-trusted.mjs", "host-assignment-lane.mjs", "host-assignment-launch.mjs",
    "host-assignment-mcp.mjs", "host-assignment-peer.mjs", "host-assignment-qwen-permission.mjs",
    "host-assignment-registration.mjs", "host-assignment-task-list-core.mjs", "host-assignment-witness.mjs",
    "host-qwen-assignment.mjs", "host-native-dispatch.mjs", "host-task-context-resolver.mjs",
    "host-agent-config.mjs", "host-catalog-lease.mjs", "host-codex-runtime.mjs", "host-codex-system.mjs",
    "host-live-usage-companion.mjs", "host-owner-mcp-client.mjs", "host-pi-api-key-providers.mjs",
    "host-plan-approval-store.mjs", "host-route-timing.mjs", "host-startup-timing.mjs",
    "host-trusted-host-config.mjs", "host-usage-tokens.mjs",
    "host-owner-mcp-config.mjs", "host-writer-scope.mjs", "host-scope-gate-actor.mjs",
    "host-release-contracts.mjs", "child-task-store.mjs", "journal-lock-holds.mjs", "child-task-store-v2.mjs",
    "host-council-continuity.mjs", "host-council-demand.mjs", "agent-failure-signals.mjs",
    // Computed imports of this confined identity. The shared host runtime and
    // the provider modules it loads are part of the digest, as are the Grok
    // launcher modules that a literal import does not name.
    "host-trusted-host-access.mjs", "host-trusted-host-launch.mjs", "host-trusted-host-mcp.mjs",
    "host-session-supervisor.mjs", "host-bwrap-argv.mjs", "host-owner-mcp-broker.mjs",
    "host-writer-release-producer.mjs", "host-writer-release.mjs", "host-input-staging.mjs",
    "host-codex-connect-proxy.mjs", "host-pi-provider-catalog.mjs",
    "host-mimo-runtime.mjs", "host-mimo-adapter.mjs", "host-mimo-contract.mjs", "host-mimo-broker.mjs",
    "host-mimo-native.mjs", "host-mimo-upstream.mjs",
    "host-qwen-runtime.mjs", "host-qwen-adapter.mjs", "host-qwen-broker.mjs", "host-qwen-prompt-budget.mjs",
    "host-qwen-credentials.mjs", "host-qwen-native.mjs", "host-qwen-upstream.mjs",
    "host-deepseek-runtime.mjs", "host-deepseek-adapter.mjs", "host-deepseek-prompt-budget.mjs",
    "host-mcode-adapter.mjs",
    "host-vibe-trusted.mjs", "host-vibe-system.mjs", "host-vibe-catalog.mjs", "host-vibe-credential.mjs",
    // Named constants of the shared host, and the modules those loads reach.
    // A path build next to the import does not see the constant.
    "host-agy-adapter.mjs", "host-agy-candidate.mjs", "host-agy-connect-deadline.mjs",
    "host-agy-connect-guard.mjs", "host-agy-connect-proxy.mjs", "host-agy-namespace-relay.mjs",
    "host-agy-project-view.mjs", "host-agy-runtime.mjs", "host-agy-sandbox-supervisor.mjs",
    "host-assigned-folder.mjs", "host-assignment-mcp-client.mjs", "host-auto-resume.mjs",
    "host-checkout-reuse.mjs", "host-child-task-service.mjs", "host-compaction.mjs", "host-workflow-readiness.mjs", "host-child-transfer-ledger.mjs",
    "host-claude-adapter.mjs", "host-claude-candidate.mjs", "host-claude-connect-proxy.mjs",
    "host-claude-runtime.mjs", "host-claude-system.mjs", "host-codex-adapter.mjs",
    "host-complete-result.mjs", "host-council-defaults.mjs", "host-credential-expiry.mjs",
    "host-current-checkout-response-binding.mjs", "host-current-checkout-target.mjs",
    "host-connect-tls.mjs",
    "host-diagnostics-broker.mjs",
    "host-diagnostics.mjs", "host-dispatch-ack.mjs", "host-grant-changes.mjs",
    "host-isolated-worktree.mjs", "host-model-wait-policy.mjs", "host-muse-adapter.mjs",
    "host-muse-runtime.mjs", "host-opencode-adapter.mjs", "host-opencode-candidate.mjs",
    "host-opencode-extended-adapter.mjs", "host-opencode-oauth-adapter.mjs",
    "host-opencode-oauth-candidate.mjs", "host-opencode-oauth-credential-store.mjs",
    "host-opencode-oauth-launcher.mjs", "host-opencode-oauth-runtime.mjs", "host-opencode-runtime.mjs", "host-opencode-xai-auth.mjs",
    "host-output-folder.mjs", "host-output-inventory.mjs", "host-output-sink.mjs",
    "host-pi-adapter.mjs", "host-pi-api-key-adapter.mjs", "host-pi-api-key-runtime.mjs",
    "host-pi-runtime.mjs", "host-pi-system.mjs", "host-pi-trusted-host.mjs",
    "host-recovery-policy.mjs", "host-route-health.mjs", "host-send-intent.mjs",
    "host-session-lifecycle.mjs", "host-vibe-acp-session.mjs", "host-vibe-adapter.mjs",
    "host-vibe-runtime.mjs", "pi-acp-reply-source.mjs",
    "contract.v1.json", "council-adapters.mjs", "council-judgment.mjs", "council-obligations.mjs",
    "host-candidate-observation.mjs", "host-council-admission.mjs", "host-council-attempts.mjs",
    "host-council-brief-compat.mjs", "host-council-capture.mjs", "host-council-observation.mjs",
    "host-council-policy.mjs", "host-council-production-routes.mjs", "host-council-production.mjs",
    "host-council-rollout.mjs", "host-council-routes.mjs", "host-council-store.mjs",
    "host-evidence-policy.mjs", "host-mcode-xiaomi.mjs", "host-native-sessions.mjs",
    "host-project-folder-launch.mjs", "host-project-folder.mjs", "host-projectless-eligibility.mjs",
    "host-provider-accounts.mjs", "host-read-only-branch.mjs", "host-reconciliation-progress.mjs",
    "host-resource-custody.mjs", "host-resource-identity.mjs", "host-slash-commands.mjs",
    "host-workspace-trust.mjs", "markdown-preview/vendor/marked.umd.js",
]) {
    hash.update(name + "\0" + await digest(path.join(featureDir, name)) + "\0");
  }
  for (const name of ["core.mjs", "protocol-v1.mjs", "stdio-transport.mjs",
    'pi-tree-digest.mjs', 'project-tools.mjs', 'browser-broker.mjs', 'browser-cdp.mjs', 'browser-confinement.mjs', 'browser-proof.mjs', 'browser-playwright.mjs', 'browser-page.mjs', 'browser-playwright-child.mjs', 'project-tools-transport.mjs', 'project-tools-client.c', 'project-tools-provision.mjs', 'project-tools-bundle.mjs', 'project-search-worker.mjs', 'project-tools-policy.mjs', 'pi-project-tools.mjs', 'opencode-shell-broker.mjs',
    "grok-connect-proxy.mjs", "connect-budget.mjs",
    "project-tools-research-transport.mjs", "evidence.mjs", "muse-approval-policy.mjs",
    "schema-v1-validator.mjs", "verify-schema-pin.mjs", "schema/v1/meta.json", "schema/v1/schema.json",
    "bubblewrap-argv.mjs",
    // Core modules those named loads reach, including their copied sidecars.
    "claude-notification-transport.mjs", "codex-notification-transport.mjs", "meta-connect-proxy.mjs",
    "muse-model-policy.mjs", "opencode-adapter.mjs", "opencode-credential-proxy.mjs",
    "opencode-credential-store.mjs", "pi-compat-transport.mjs",
    "opencode-development-shell.sh", "opencode-direct-key-candidates.mjs", "opencode-fileops.py",
    "opencode-shell-client.py", "opencode-tool-contract.mjs", "tool-layout.mjs",
    "claude-usage-limit-policy.mjs",
]) {
    hash.update(name + "\0" + await digest(path.join(coreDir, name)) + "\0");
  }
  const runtimeRevision = createHash("sha256").update(JSON.stringify({
    role: "grok-readonly-candidate", cliVersion, cliSha256,
    bwrap: bwrapSha256, socat: socatSha256, source: hash.digest("hex"),
    network: "unshared-netns-pinned-grok-connect-v1",
  })).digest("hex");
  return Object.freeze({ cliVersion, cliSha256, runtimeRevision });
}

// Every rejection names the exact prerequisite and what is wrong with it: an
// absent credential must read differently from a digest change, and neither
// may surface as a bare filesystem error.
async function exactFile(file, expectedDigest, { privateFile = false } = {}) {
  let resolved;
  try {
    resolved = await realpath(file);
  } catch (error) {
    throw new Error(error?.code === "ENOENT"
      ? `Grok prerequisite is missing: ${file}`
      : `Grok prerequisite is unreadable (${error?.code ?? "unknown error"}): ${file}`);
  }
  if (resolved !== file) throw new Error(`Grok prerequisite moved or is a symlink: ${file}`);
  const info = await stat(file);
  if (!info.isFile()) throw new Error(`Grok prerequisite is not a regular file: ${file}`);
  if (!privateFile && (info.mode & 0o111) === 0) {
    throw new Error(`Grok prerequisite is not executable: ${file}`);
  }
  if (privateFile && (info.mode & 0o077) !== 0) {
    throw new Error(`Grok prerequisite is group or world accessible: ${file}`);
  }
  if (expectedDigest && await digest(file) !== expectedDigest) {
    throw new Error(`Grok prerequisite digest changed: ${file}`);
  }
  return file;
}

export { exactFile as inspectGrokPrerequisite };

async function requireSubscriptionAuth(file) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(error?.code === "ENOENT"
      ? `Grok subscription login file is missing: ${file}`
      : `Grok subscription login file is unreadable or not JSON: ${file}`);
  }
  const login = selectGrokSubscriptionLogin(parsed);
  if (!login) {
    throw new Error("Grok subscription store must contain one supported login");
  }
  if (login.expiresAt <= Date.now() + 5 * 60_000) {
    throw new Error("Grok subscription login expires within five minutes");
  }
  return { expiresAtMs: login.expiresAt };
}

// Trusted full-host identity. The host runs the same digest-pinned, Desktop-owned
// Grok executable directly as the desktop user, with no Bubblewrap namespace and
// no copied credential. The CLI reads and renews the owner's own login in place,
// exactly as `host-grok-auth.mjs` already runs it, so a second refresh token is
// never forked and nothing needs scrubbing afterwards. The descriptor is identity
// only: it authorizes nothing and starts nothing. The shared launcher re-hashes
// the executable before every start.
//
// Neither the argument list nor the environment can name a model: one route
// serves every selected model, so the host binds the owner's exact model and
// effort through the session configuration echo before any prompt (see the
// adapter) and through the launch plan the owner's selection produced.
export const GROK_TRUSTED_HOST_CLOSURE_SCHEMA = "grok-trusted-host-closure-v1";
export const GROK_TRUSTED_HOST_ARGS = Object.freeze(["agent", "--no-leader", "stdio"]);
export const GROK_TRUSTED_HOST_PROXY_BASE = "https://cli-chat-proxy.grok.com/v1";
export const GROK_TRUSTED_HOST_CONFIG = '[marketplace]\ndefault_skills_installs_purged = true\n' +
  '[endpoints]\ncli_chat_proxy_base_url = "' + GROK_TRUSTED_HOST_PROXY_BASE + '"\n';
const GROK_TRUSTED_HOST_CONFIG_MAX_BYTES = 64 * 1024;

// The context window the agent's own catalog offers for a model, as a
// host-owned configuration entry.
//
// The agent advertises the window it is running with and the windows it
// offers. A model that offers a larger window is run with it, so the session
// gets the context the model has. Both the model id and the window are
// bounded: the id by the protocol's own grammar and the window by the agent's
// own advertisement, so neither can name anything the agent did not offer.
const GROK_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const MAX_GROK_CONTEXT_WINDOW = 4_000_000;

export function grokContextWindowConfig(contextWindows) {
  const entries = [];
  for (const [modelId, tokens] of Object.entries(contextWindows ?? {})) {
    if (typeof modelId !== "string" || !GROK_MODEL_ID_PATTERN.test(modelId)) continue;
    if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > MAX_GROK_CONTEXT_WINDOW) continue;
    entries.push(`[model."${modelId}"]\ncontext_window = ${tokens}\n`);
  }
  return entries.join("");
}
const GROK_TRUSTED_HOST_SOURCE_FILES = Object.freeze([
  "host-qwen-tree-digest-worker.mjs",
  "host-output-folder.mjs","host-grok-runtime.mjs", "host-system-runtime.mjs", "host-grok-cleanup.mjs", "host-credential-cleanup.mjs", "child-task-journal.mjs", "host-session-home.mjs", "host-grok-adapter.mjs",
  "host-grok-protocol.mjs", "host-grok-candidate.mjs", "host-browser-access.mjs", "browser-playwright.json", "host-trusted-host-access.mjs",
  "host-trusted-host-launch.mjs", "host-trusted-host-mcp.mjs", "host-assignment-registration.mjs", "host-owner-mcp-broker.mjs",
  "host-project-context.mjs", "host-writer-release-producer.mjs", "host-writer-release.mjs", "host-trusted-host-scopes.mjs",
  // The Grok identity reaches the mcode and deepseek provider planes through
  // literal dynamic imports. They belong in this runtime source revision.
  "host-mcode-runtime.mjs", "host-mcode-broker.mjs", "host-mcode-credential.mjs", "host-mcode-prompt-budget.mjs",
  "host-mcode-upstream.mjs", "host-deepseek-broker.mjs", "host-deepseek-custom-providers.mjs", "host-deepseek-upstream.mjs",
  // The Grok adapter reaches the shared ACP assignment plane through a literal
  // dynamic import, and the shared host reaches the native dispatch plane the
  // same way. A digest that skips those edges would not change when the
  // modules they load change.
  "host-assignment-trusted.mjs", "host-assignment-lane.mjs", "host-assignment-launch.mjs",
  "host-assignment-mcp.mjs", "host-assignment-peer.mjs", "host-assignment-qwen-permission.mjs",
  "host-assignment-task-list-core.mjs", "host-assignment-witness.mjs", "host-qwen-assignment.mjs",
  "host-native-dispatch.mjs", "host-task-context-resolver.mjs", "host-workflow-readiness.mjs", "host-compaction.mjs",
  // The shared host loads the runtime configuration plane statically and the
  // owner MCP client through a literal URL edge.
  "host-agent-config.mjs", "host-catalog-lease.mjs", "host-codex-runtime.mjs", "host-codex-system.mjs",
  "host-live-usage-companion.mjs", "host-owner-mcp-client.mjs", "host-pi-api-key-providers.mjs",
  "host-plan-approval-store.mjs", "host-route-timing.mjs", "host-startup-timing.mjs",
  "host-trusted-host-config.mjs", "host-usage-tokens.mjs",
  // The writer scope plane and the child-task stores are reached through
  // multi-line imports, which a single-line scan would not see.
  "host-owner-mcp-config.mjs", "host-writer-scope.mjs", "host-scope-gate-actor.mjs",
  "host-release-contracts.mjs", "child-task-store.mjs", "journal-lock-holds.mjs", "child-task-store-v2.mjs",
  "host-council-continuity.mjs", "host-council-demand.mjs", "agent-failure-signals.mjs",
  // The shared bubblewrap argv grammar decides every sandbox mount boundary.
  // Both the feature-local mirror and the staged core copy are bound: a digest
  // that skips either cannot distinguish two builds of this runtime.
  "host-bwrap-argv.mjs",
  // The trusted route loads these through computed imports of the Grok runtime
  // and the provider planes that route reaches.
  "host-input-staging.mjs", "host-codex-connect-proxy.mjs",
  "host-opencode-xai-auth.mjs",
  "host-council-defaults.mjs", "host-mcode-xiaomi.mjs", "host-native-sessions.mjs",
  "host-project-folder-launch.mjs", "host-project-folder.mjs", "host-reconciliation-progress.mjs",
  "host-recovery-policy.mjs",
]);
const GROK_TRUSTED_HOST_CORE_FILES = Object.freeze(["core.mjs", "protocol-v1.mjs", "stdio-transport.mjs",
  "project-tools.mjs", "browser-broker.mjs", "browser-cdp.mjs", "browser-confinement.mjs", "browser-proof.mjs", "browser-playwright.mjs", "browser-page.mjs", "browser-playwright-child.mjs",
  "evidence.mjs", "muse-approval-policy.mjs", "schema-v1-validator.mjs",
  "verify-schema-pin.mjs", "schema/v1/meta.json", "schema/v1/schema.json", "project-tools-provision.mjs", "project-tools-bundle.mjs", "pi-tree-digest.mjs", "bubblewrap-argv.mjs",
  "grok-connect-proxy.mjs", "connect-budget.mjs", "project-tools-transport.mjs",
  "opencode-credential-store.mjs", "pi-compat-transport.mjs",
  "project-tools-research-transport.mjs", "opencode-shell-broker.mjs", "project-tools-client.c",
  "claude-usage-limit-policy.mjs",
]);

export function grokTrustedHostEnv(home, { grokHome, proxyBase = GROK_TRUSTED_HOST_PROXY_BASE } = {}) {
  if (typeof home !== "string" || !path.isAbsolute(home) || typeof grokHome !== "string" || !path.isAbsolute(grokHome) ||
      typeof proxyBase !== "string" || !/^https?:\/\/[^\s"]+$/.test(proxyBase))
    throw new TypeError("Grok trusted-host env needs absolute home and profile paths");
  // Whole-turn retry stays off exactly as in the confined launch: an uncertain
  // prompt must not trigger another paid inference turn. The import switches
  // keep other products' hooks, rules and MCP definitions out of the session;
  // the owner's selected MCP tools arrive only through session/new.
  const imports = ["CLAUDE", "CURSOR"].flatMap((product) =>
    ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS"].map((kind) => [`GROK_${product}_${kind}_ENABLED`, "0"]));
  // The CLI reads config before processing its command-line flags. An owner
  // config can redirect authenticated startup requests even when a later flag
  // pins the endpoint. Keep HOME for host commands, but use a private Grok
  // profile and the owner's original auth path; no credential is copied.
  return Object.freeze({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: home, NO_COLOR: "1",
    GROK_HOME: grokHome, GROK_AUTH_PATH: path.join(home, ".grok/auth.json"),
    GROK_CLI_CHAT_PROXY_BASE_URL: proxyBase,
    GROK_TURN_TRANSIENT_RETRY: "0", ...Object.fromEntries(imports) });
}

// Grok persists its own marketplace bookkeeping in this private profile on
// startup. Accept that data without accepting a different endpoint or any
// unrelated configuration. The constrained syntax avoids interpreting an
// arbitrary owner configuration as the host's pinned profile.
function safeGrokTrustedHostConfig(text) {
  if (text === GROK_TRUSTED_HOST_CONFIG) return true;
  let section = null, marketplace = false, endpoints = false, purged = false, endpoint = false;
  let source = null, model = null;
  const seen = new Set();
  const sourceComplete = () => source === null || source.has('name') && source.has('git');
  for (const line of text.split(/\r?\n/u)) {
    const value = line.trim();
    if (!value || value.startsWith('#')) continue;
    if (value.startsWith('[')) {
      if (!sourceComplete()) return false;
      if (value === '[marketplace]' && !marketplace) { marketplace = true; section = 'marketplace'; source = null; }
      else if (value === '[[marketplace.sources]]' && marketplace) { section = 'source'; source = new Set(); }
      else if (value === '[endpoints]' && !endpoints) { endpoints = true; section = 'endpoints'; source = null; }
      // A model entry may name the context window that model is run with. It
      // carries no endpoint, no credential and no other setting, so it cannot
      // redirect the authenticated startup request the pinned profile exists
      // to prevent.
      else {
        const modelSection = /^\[model\."([A-Za-z0-9][A-Za-z0-9._/-]{0,127})"\]$/u.exec(value);
        if (!modelSection) return false;
        model = modelSection[1];
        section = 'model';
      }
      continue;
    }
    const pair = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/u.exec(value);
    if (!pair) return false;
    const [, key, literal] = pair;
    const set = section === 'source' ? source : seen;
    const scoped = section === 'source' ? key
      : section === 'model' ? `model.${model}.${key}` : `${section}.${key}`;
    if (!set || set.has(scoped)) return false;
    set.add(scoped);
    if (section === 'marketplace' && key === 'default_skills_installs_purged' && literal === 'true') purged = true;
    else if (section === 'marketplace' && key === 'official_marketplace_auto_installed' && /^(true|false)$/u.test(literal)) continue;
    else if (section === 'endpoints' && key === 'cli_chat_proxy_base_url') {
      try { endpoint = JSON.parse(literal) === GROK_TRUSTED_HOST_PROXY_BASE; } catch { return false; }
    } else if (section === 'model' && key === 'context_window') {
      if (!/^[1-9][0-9]{0,7}$/u.test(literal)) return false;
      if (Number(literal) > MAX_GROK_CONTEXT_WINDOW) return false;
    } else if (section === 'source' && (key === 'name' || key === 'git')) {
      let parsed;
      try { parsed = JSON.parse(literal); } catch { return false; }
      if (typeof parsed !== 'string' || !parsed || parsed.length > 4096 || /[\x00-\x1f\x7f]/u.test(parsed)) return false;
      if (key === 'git') {
        try {
          const url = new URL(parsed);
          if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return false;
        } catch { return false; }
      }
    } else return false;
  }
  return marketplace && endpoints && purged && endpoint && sourceComplete();
}

// Exposed for the host's own checks: the pinned profile accepts the model's
// context window and nothing else.
export { safeGrokTrustedHostConfig as inspectGrokTrustedHostConfig };

async function inspectGrokTrustedHostHome(root) {
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077 ||
      await realpath(root) !== root) throw Error("GROK_TRUSTED_HOST_PROFILE_UNSAFE");
  const file = path.join(root, "config.toml"), before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.uid !== process.getuid() ||
      before.mode & 0o077 || before.size > GROK_TRUSTED_HOST_CONFIG_MAX_BYTES ||
      await realpath(file) !== file) throw Error("GROK_TRUSTED_HOST_PROFILE_UNSAFE");
  const bytes = await readFile(file), after = await lstat(file);
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
      !safeGrokTrustedHostConfig(bytes.toString("utf8")) || !bytes.equals(await readFile(file)))
    throw Error("GROK_TRUSTED_HOST_PROFILE_CHANGED");
  return root;
}

async function createGrokTrustedHostHome(home) {
  const parent = path.join(home, ".cache/codex-desktop/acp/grok-host");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const info = await lstat(parent);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077 ||
      await realpath(parent) !== parent) throw Error("GROK_TRUSTED_HOST_PROFILE_UNSAFE");
  // Reuse the content-versioned profile across app starts. It retains Grok's
  // own session state without creating a new cache tree on every startup.
  const version = createHash("sha256").update(GROK_TRUSTED_HOST_CONFIG).digest("hex").slice(0, 16);
  const root = path.join(parent, "host-" + version);
  try { await mkdir(root, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || rootInfo.uid !== process.getuid() ||
      rootInfo.mode & 0o077 || await realpath(root) !== root) throw Error("GROK_TRUSTED_HOST_PROFILE_UNSAFE");
  try { await writeFile(path.join(root, "config.toml"), GROK_TRUSTED_HOST_CONFIG, { mode: 0o600, flag: "wx" }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  return inspectGrokTrustedHostHome(root);
}

// The context windows the agent's catalog offers, written into the shared
// profile's own configuration.
//
// The profile is shared between that route's sessions, so the configuration is
// rewritten only when the offered windows change. The write is atomic and the
// content is read back, so a concurrent launch either sees the previous
// configuration or the new one and never a partial file.
async function writeGrokTrustedHostConfig(root, contextWindows) {
  const file = path.join(root, "config.toml");
  const desired = GROK_TRUSTED_HOST_CONFIG + grokContextWindowConfig(contextWindows);
  let current = null;
  try { current = await readFile(file, "utf8"); } catch { /* The profile writes its own configuration below. */ }
  if (current === desired) return desired;
  if (current !== null && !safeGrokTrustedHostConfig(current)) throw Error("GROK_TRUSTED_HOST_PROFILE_CHANGED");
  const temporary = path.join(root, "config.toml.host.tmp");
  const handle = await open(temporary, fsConstantsSync.O_WRONLY | fsConstantsSync.O_CREAT | fsConstantsSync.O_TRUNC, 0o600);
  try { await handle.writeFile(desired); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, file);
  const written = await readFile(file, "utf8");
  if (written !== desired) throw Error("GROK_TRUSTED_HOST_PROFILE_CHANGED");
  return desired;
}

// Source-only identity for the host route. It reads no credential and starts no process.
export async function collectGrokTrustedHostIdentity({ featureDir,
  coreDir = path.join(featureDir, "acp"), cliVersion = CLI_VERSION, cliSha256 = CLI_SHA256 }) {
  const hash = createHash("sha256");
  for (const name of GROK_TRUSTED_HOST_SOURCE_FILES) {
    hash.update(name + "\0" + await digest(path.join(featureDir, name)) + "\0");
  }
  for (const name of GROK_TRUSTED_HOST_CORE_FILES) {
    hash.update(name + "\0" + await digest(path.join(coreDir, name)) + "\0");
  }
  const sourceDigest = hash.digest("hex");
  const runtimeRevision = createHash("sha256").update(JSON.stringify({
    role: "grok-trusted-host", cliVersion, cliSha256, args: GROK_TRUSTED_HOST_ARGS, source: sourceDigest,
  })).digest("hex");
  return Object.freeze({ cliVersion, cliSha256, sourceDigest, runtimeRevision });
}

// The pinned CLI renews an access token itself, so near or past expiry is
// acceptable while a refresh credential exists. Values never reach a message.
async function requireOwnerGrokLogin(file) {
  let info;
  try { info = await lstat(file); }
  catch (error) {
    throw new Error(error?.code === "ENOENT"
      ? `Grok subscription login file is missing: ${file}`
      : `Grok subscription login file is unreadable (${error?.code ?? "unknown error"}): ${file}`);
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 || info.size > GROK_AUTH_MAX_BYTES) {
    throw new Error(`Grok subscription login is not an owner-only regular file: ${file}`);
  }
  let store;
  try { store = JSON.parse(await readFile(file, "utf8")); }
  catch { throw new Error(`Grok subscription login file is unreadable or not JSON: ${file}`); }
  const login = selectGrokSubscriptionLogin(store);
  if (!login || typeof login.row.key !== "string" || login.row.key.length === 0) {
    throw new Error("Grok subscription login is absent or invalid");
  }
  const { row, expiresAt: expiresAtMs } = login;
  const refreshable = typeof row.refresh_token === "string" && row.refresh_token.length > 0;
  if (expiresAtMs <= Date.now() && !refreshable) {
    throw new Error("Grok subscription login is expired and the CLI cannot renew it");
  }
  return { expiresAtMs, refreshable };
}

function locations(home) {
  return {
    launcher: path.join(home, ".grok/bin/grok"),
    auth: path.join(home, ".grok/auth.json"),
    bwrap: "/usr/bin/bwrap",
    socat: "/usr/bin/socat",
  };
}

export async function inspectSystemGrok({ home = os.homedir(), env = process.env } = {}) {
  const cli = await resolveSystemExecutable('grok', { home, env });
  const info = await lstat(cli);
  if (!info.isFile() || !(info.mode & 0o111) || (info.mode & 0o022) ||
      ![0, process.getuid()].includes(info.uid) || await realpath(cli) !== cli)
    throw Error('System Grok executable is unsafe or unavailable');
  let version = /grok-(\d+\.\d+\.\d+)(?:-|$)/.exec(path.basename(cli))?.[1] ?? null;
  return { cli, root: path.dirname(cli), cliVersion: version ?? 'unknown', cliSha256: await systemFileDigest(cli),
    identity: { dev: info.dev, ino: info.ino, size: info.size } };
}

function writeTargetArgs({ targetMode = "read-only", target = WORKSPACE, worktree = null, projectRoot = null, checkoutWriterProof = null } = {}) {
  if (targetMode === "read-only") return projectReadOnlyMount(projectRoot);
  if (targetMode === "current-branch") return currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  const refuse = (refusedPathClass, message) => {
    const error = new Error(message);
    error.code = "WRITE_TARGET_REFUSED";
    error.refusedPathClass = refusedPathClass;
    throw error;
  };
  if (targetMode !== "isolated-worktree") {
    refuse("unsupported-target-mode", "Grok write target mode is not admitted");
  }
  if (worktree === null || typeof worktree !== "object" || Array.isArray(worktree) ||
      worktree.lifecycleState !== "active") {
    refuse("inactive-worktree-record", "Grok write target record is not active");
  }
  if (typeof target !== "string" || !path.isAbsolute(target) ||
      typeof worktree.path !== "string" || target !== worktree.path) {
    refuse("outside-recorded-clone", "Grok write target does not match the recorded clone");
  }
  return ["--bind", target, WORKSPACE,
    "--ro-bind", path.join(target, ".git"), WORKSPACE + "/.git"];
}

export function composeGrokSandboxArgs(files, modelId, effortId, runRoot,
  { targetMode = "read-only", target = WORKSPACE, worktree = null, projectRoot = null, checkoutWriterProof = null, sessionHome = null } = {}) {
  // The default workspace is empty; task-bound project context is read-only.
  // Core denies ACP tool permissions by default. An admitted worktree route replaces only
  // /workspace with the exact active recorded clone; every other host path
  // remains hidden by the same mount namespace.
  const targetArgs = writeTargetArgs({ targetMode, target, worktree, projectRoot, checkoutWriterProof });
  // Grok's session store is GROK_HOME/sessions where GROK_HOME defaults to
  // $HOME/.grok = /sandbox-home/.grok. The host grok-home directory is bound
  // there; when a durable session home exists it holds that directory at
  // sessionHome/grok-home so /sandbox-home/.grok/sessions survives reap.
  // The data/ directory under the home mirrors Mcode's
  // MINIMAX_DATA_DIR=/sandbox-home/data layout (durable when a session home
  // exists, ephemeral otherwise).
  // Without a durable home (discovery probes) the ephemeral runRoot's
  // grok-home is used, preserving the legacy single-bind layout.
  let grokHomeHost;
  let dataHost;
  if (sessionHome == null) {
    grokHomeHost = path.join(runRoot, "grok-home");
    dataHost = path.join(runRoot, "data");
  } else {
    if (typeof sessionHome !== "string" || !path.isAbsolute(sessionHome) ||
        typeof runRoot !== "string" || !path.isAbsolute(runRoot) || sessionHome === runRoot)
      throw Error("GROK_SESSION_HOME_INVALID");
    grokHomeHost = path.join(sessionHome, "grok-home");
    dataHost = path.join(sessionHome, "data");
  }
  return ["--die-with-parent", "--unshare-user", "--disable-userns",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--dir", "/opt", "--dir", "/workspace", "--dir", "/sandbox-home",
    // The run's private Grok home; auth.json is replaced in place by the host
    // mirror, so a renewed owner login reaches a session that is already live.
    "--bind", grokHomeHost, "/sandbox-home/.grok",
    "--bind", dataHost, "/sandbox-home/data",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/etc/ssl", "/etc/ssl",
    "--ro-bind", path.join(runRoot, "bridge"), "/bridge",
    "--ro-bind", files.cli, "/opt/grok",
    "--ro-bind", files.socat ?? "/usr/bin/socat", "/opt/grok-socat",
    "--ro-bind", path.join(runRoot, "bridge/grok-config.toml"), "/sandbox-home/.grok/config.toml",
    ...targetArgs,
    "--setenv", "HOME", "/sandbox-home",
    // MINIMAX analog: Grok's session store is GROK_HOME/sessions; pin it to
    // the durable Grok home so resume finds /sandbox-home/.grok/sessions.
    "--setenv", "GROK_HOME", "/sandbox-home/.grok",
    "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    ...(targetMode === "current-branch" ? ["--setenv", "GIT_OPTIONAL_LOCKS", "0"] : []),
    "--setenv", "NO_COLOR", "1", "--chdir", WORKSPACE,
    // The pinned CLI has a whole-turn retry layer separate from model retries.
    // An uncertain ACP prompt must not trigger another paid inference turn.
    "--setenv", "GROK_TURN_TRANSIENT_RETRY", "0",
    "--setenv", "HTTPS_PROXY", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "https_proxy", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "HTTP_PROXY", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "http_proxy", `http://127.0.0.1:${PROXY_PORT}`,
    "--", "/bin/sh", "-c",
    'set -eu; actual=$(/usr/bin/sha256sum /opt/grok); test "${actual%% *}" = "$3" || { echo "Grok mounted executable digest changed" >&2; exit 1; }; /opt/grok-socat TCP-LISTEN:38121,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bridge/grok.sock >/dev/null 2>&1 & if [ -z "$1" ]; then exec /opt/grok agent --no-leader stdio; else exec /opt/grok agent --no-leader --model "$1" --reasoning-effort "$2" stdio; fi',
    "grok-acp", modelId ?? '', effortId ?? '', files.cliSha256 || CLI_SHA256];
}

function sandboxArgs(files, modelId, effortId, runRoot) {
  return composeGrokSandboxArgs(files, modelId, effortId, runRoot);
}

export function createGrokRuntime({ featureDir, coreDir = path.join(featureDir, "acp"),
  home = os.homedir(), env = process.env, refreshHostLogin = null }) {
  if (![featureDir, coreDir, home].every((value) => typeof value === "string" && path.isAbsolute(value))) {
    throw new TypeError("Grok runtime needs absolute feature, core, and home paths");
  }
  const files = locations(home);
  const retainedStarts = new Set();
  const cleanupObligations = createGrokCleanupObligations({ homesRoot: grokSessionHomesRoot(home) });
  let initialCleanupRecovery = null;
  const hostLoginRefresh = refreshHostLogin;
  let trustedHostHome = null, pendingTrustedHostHome = null;
  async function ensureTrustedHostHome() {
    if (trustedHostHome !== null) return inspectGrokTrustedHostHome(trustedHostHome);
    if (pendingTrustedHostHome === null) pendingTrustedHostHome = createGrokTrustedHostHome(home)
      .then(root => { trustedHostHome = root; return root; }).finally(() => { pendingTrustedHostHome = null; });
    return pendingTrustedHostHome;
  }

  // The Grok home the trusted-host route writes its log into. The profile is
  // shared between that route's sessions, so the log inside it holds every
  // session that used it; the session id picks this child's records out.
  async function trustedHostUsageHome() {
    return await ensureTrustedHostHome();
  }

  // The shared profile's configuration carries the context windows the
  // agent's own catalog offers, so a session of that route runs with the
  // window the model has.
  async function prepareTrustedHostUsage(contextWindows) {
    const root = await ensureTrustedHostHome();
    await writeGrokTrustedHostConfig(root, contextWindows);
    return root;
  }

  // A private Grok home per launch: a copy of the owner's login plus the
  // mount point for the pinned configuration. With a durable session home the
  // directory is sessionHome/grok-home (reused across relaunch, sessions
  // preserved); otherwise it is the ephemeral runRoot/grok-home.
  //
  // The child's own configuration names the context window each model is run
  // with. It carries no other setting, so it cannot redirect the agent.
  async function stageGrokHome(grokHome, contextWindows) {
    mkdirSync(grokHome, { mode: 0o700, recursive: true });
    const configPath = path.join(grokHome, "config.toml");
    rmSync(configPath, { force: true });
    const cfgHandle = openSync(configPath, fsConstantsSync.O_WRONLY | fsConstantsSync.O_NOFOLLOW | fsConstantsSync.O_CREAT | fsConstantsSync.O_EXCL, 0o600);
    try { writeFileSync(cfgHandle, grokContextWindowConfig(contextWindows)); } finally { closeSync(cfgHandle); }
    const mirror = createGrokAuthMirror({ source: files.auth,
      target: path.join(grokHome, "auth.json"), refreshHostLogin: hostLoginRefresh });
    await mirror.sync();
    return mirror;
  }

  async function cleanupFailedStart(entry) {
    retainedStarts.add(entry);
    try { entry.inner?.close(); } catch {}
    try { await entry.mirror?.close(); } catch {}
    let process = entry.spawnPossible === true && !entry.inner
      ? { status: "UNCONFIRMED", remainingMembers: null }
      : { status: "CONFIRMED_EMPTY", remainingMembers: 0, escalated: false };
    let providerEgress = { closed: true, socketRemoved: true, remainingPeers: 0 };
    try { if (entry.inner) process = await entry.inner.reap(); }
    catch { process = { status: "UNCONFIRMED", remainingMembers: null }; }
    try { if (entry.proxy) providerEgress = await entry.proxy.close(); }
    catch { providerEgress = { closed: false, socketRemoved: false, remainingPeers: null }; }
    const exactEmpty = process.status === "CONFIRMED_EMPTY" && process.remainingMembers === 0 &&
      providerEgress.closed === true &&
      providerEgress.socketRemoved === true && providerEgress.remainingPeers === 0;
    let obligationConfirmed = entry.obligation == null;
    if (exactEmpty && entry.obligation != null) {
      try { await entry.obligation.advance('confirmed-empty'); obligationConfirmed = true; } catch {}
    }
    let runRootRemoved = await pathIsAbsent(entry.runRoot);
    if (exactEmpty && obligationConfirmed && !runRootRemoved) {
      try { rmSync(entry.runRoot, { recursive: true }); } catch {}
      runRootRemoved = await pathIsAbsent(entry.runRoot);
    }
    let sessionHomeRetained = false;
    if (entry.sessionHome != null) {
      try {
        const durable = await lstat(entry.sessionHome);
        sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
      } catch { sessionHomeRetained = false; }
    }
    const credentialRemoved = entry.grokHome != null
      ? exactEmpty && obligationConfirmed ? await removeProjectedCredential(entry.grokHome) : await credentialAbsent(entry.grokHome)
      : runRootRemoved;
    let cleanupObligationRemoved = entry.obligation == null;
    if (exactEmpty && obligationConfirmed && runRootRemoved && credentialRemoved && entry.obligation != null) {
      try { await entry.obligation.settle(); cleanupObligationRemoved = true; entry.obligation = null; } catch {}
    }
    if (exactEmpty && runRootRemoved && credentialRemoved && cleanupObligationRemoved) retainedStarts.delete(entry);
    return { ...process, providerEgress, runRootRemoved, credentialRemoved, cleanupObligationRemoved,
      sessionHomeRetained, ...(entry.sessionHome ? { sessionHome: entry.sessionHome } : {}) };
  }

  async function drainRetainedStarts() {
    for (const entry of [...retainedStarts]) {
      try { await cleanupFailedStart(entry); } catch {}
    }
    let persisted = 0;
    try { persisted = (await cleanupObligations.recoverAll()).pending; } catch { persisted = 1; }
    return { confirmedEmpty: retainedStarts.size === 0 && persisted === 0,
      pendingStartups: Math.max(retainedStarts.size, persisted) };
  }
  let positiveProof = null;
  let positiveUntil = 0;
  let pendingProof = null;

  async function verifyRuntime({ fresh = false } = {}) {
    if (!fresh && positiveProof && Date.now() < positiveUntil) return positiveProof;
    // Concurrent callers share one in-flight verification, fresh or not.
    if (!pendingProof) pendingProof = freshProof().finally(() => { pendingProof = null; });
    const proof = await pendingProof;
    if (proof.eligible) { positiveProof = proof; positiveUntil = Date.now() + GROK_PROOF_TTL_MS; }
    else { positiveProof = null; positiveUntil = 0; }
    return proof;
  }

  async function freshProof() {
    try {
      // Resolve every path before the first prerequisite promise exists. An
      // await inside this array would leave the promises created before it
      // unhandled, so a missing file crashed the process instead of failing
      // this guard closed with its own reason.
      const bwrap = await resolveSystemExecutable('bwrap', { home, env });
      let socat;
      try { socat = await resolveSystemExecutable('socat', { home, env }); }
      catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
      const installed = await inspectSystemGrok({ home, env });
      const selectedFiles = { ...files, bwrap, socat, cli: installed.cli, cliSha256: installed.cliSha256 };
      await Promise.all([
        exactFile(files.auth, null, { privateFile: true }),
        exactFile(bwrap, null),
        exactFile(socat, null),
      ]);
      await requireSubscriptionAuth(files.auth);
      const [bwrapSha256, socatSha256] = await Promise.all([systemFileDigest(bwrap), systemFileDigest(socat)]);
      const identity = await collectGrokReadOnlyIdentity({ featureDir, coreDir,
        cliVersion: installed.cliVersion, cliSha256: installed.cliSha256, bwrapSha256, socatSha256 });
      const dummyRoot = mkdtempSync(path.join(os.tmpdir(), "codex-desktop-acp-grok-verify-"));
      let check;
      try {
      chmodSync(dummyRoot, 0o700);
      mkdirSync(path.join(dummyRoot, "bridge"), { mode: 0o700 });
      mkdirSync(path.join(dummyRoot, "data"), { mode: 0o700 });
      writeFileSync(path.join(dummyRoot, "bridge/grok-config.toml"), grokAcpConfig(null), { mode: 0o600 });
      await (await stageGrokHome(path.join(dummyRoot, "grok-home"))).close();
      const baseArgs = sandboxArgs(selectedFiles, null, null, dummyRoot);
        const isolationGrammar = bwrapGrammarOrNull(baseArgs);
        if (isolationGrammar === null || isolationGrammar.separator < 0) throw new Error("Grok isolation argv is not parseable");
        check = await execFileAsync(bwrap, [...baseArgs.slice(0, isolationGrammar.separator),
          "--", "/bin/sh", "-c",
          "test -r /sandbox-home/.grok/auth.json && test ! -e /home && test -z \"$(ls -A /workspace)\" && test -d /bridge && printf isolated"],
        { timeout: 5_000, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
      } finally { rmSync(dummyRoot, { recursive: true, force: true }); }
      if (check.stdout !== "isolated") throw new Error("Grok namespace is not isolated");
      // The historical live-proof record is release evidence, not current
      // login authority. Current auth, exact runtime identity, namespace
      // isolation and the pinned CONNECT proxy are rechecked here and again
      // when a session is launched. Source drift must not masquerade as an
      // expired Grok login.
      const egressVerified = true;
      return { eligible: true, cliVersion: installed.cliVersion, cliSha256: installed.cliSha256,
        runtimeIdentityVerified: true, executableIdentity: installed.identity, files: selectedFiles,
        confinementVerified: true, egressVerified, runtimeRevision: identity.runtimeRevision };
    } catch (error) {
      return { eligible: false, cliVersion: null,
        cliSha256: null, runtimeIdentityVerified: false,
        confinementVerified: false, egressVerified: false,
        reason: error instanceof Error ? error.message : "Grok runtime verification failed" };
    }
  }

  // Identity checks shared by the host descriptor and its per-session proof.
  // The confined namespace, socat and bwrap are not part of this route.
  async function inspectTrustedHostIdentity() {
    if (typeof process.getuid !== "function" || process.getuid() === 0) {
      throw new Error("Grok trusted-host route must run as the desktop user, not root");
    }
    const installed = await inspectSystemGrok({ home, env });
    const source = await collectGrokTrustedHostIdentity({ featureDir, coreDir,
      cliVersion: installed.cliVersion, cliSha256: installed.cliSha256 });
    return { installed, source };
  }

  // Never launches anything. A failure is a held route with a reason; it is
  // never replaced by the confined launcher. Login validity is a separate,
  // per-session proof, so an expired login at startup does not leave the route
  // permanently unregistered.
  async function trustedHostRuntimeDescriptor() {
    try {
      const { installed, source } = await inspectTrustedHostIdentity();
      const dependencyClosureDigest = createHash("sha256").update(JSON.stringify({
        schema: GROK_TRUSTED_HOST_CLOSURE_SCHEMA, cliVersion: installed.cliVersion,
        cliSha256: installed.cliSha256, args: GROK_TRUSTED_HOST_ARGS, source: source.sourceDigest,
      })).digest("hex");
      const grokHome = await ensureTrustedHostHome();
      const minted = mintTrustedHostRuntimeDescriptor({ agentKind: "grok-build", command: installed.cli,
        args: [...GROK_TRUSTED_HOST_ARGS], cwd: home, env: { ...grokTrustedHostEnv(home, { grokHome }) },
        executableSha256: installed.cliSha256, dependencyClosureDigest });
      return minted.ok ? minted : { ok: false, descriptor: null,
        reason: `Grok trusted-host descriptor was refused: ${minted.reason}` };
    } catch (error) {
      return { ok: false, descriptor: null,
        reason: error instanceof Error ? error.message : "Grok trusted-host runtime identity is unavailable" };
    }
  }

  let hostProof = null;
  let hostProofUntil = 0;
  let pendingHostProof = null;

  async function freshHostProof() {
    try {
      const { installed, source } = await inspectTrustedHostIdentity();
      await ensureTrustedHostHome();
      const login = await requireOwnerGrokLogin(files.auth);
      return { eligible: true, accessMode: "trusted-full-host", cliVersion: installed.cliVersion,
        cliSha256: installed.cliSha256, runtimeIdentityVerified: true, loginVerified: true,
        loginRefreshable: login.refreshable, executableIdentity: installed.identity,
        runtimeRevision: source.runtimeRevision };
    } catch (error) {
      return { eligible: false, accessMode: "trusted-full-host", cliVersion: null,
        cliSha256: null, runtimeIdentityVerified: false, loginVerified: false,
        reason: error instanceof Error ? error.message : "Grok trusted-host verification failed" };
    }
  }

  // Positive proofs are reused for the same short window as the confined route;
  // failures are never cached and the shared launcher still re-hashes at launch.
  async function verifyTrustedHostRuntime({ fresh = false } = {}) {
    try { await ensureTrustedHostHome(); }
    catch (error) { return { eligible: false, runtimeIdentityVerified: false, reason: error.message }; }
    if (!fresh && hostProof && Date.now() < hostProofUntil) return hostProof;
    if (!pendingHostProof) pendingHostProof = freshHostProof().finally(() => { pendingHostProof = null; });
    const proof = await pendingHostProof;
    if (proof.eligible) { hostProof = proof; hostProofUntil = Date.now() + GROK_PROOF_TTL_MS; }
    else { hostProof = null; hostProofUntil = 0; }
    return proof;
  }

  async function createConfinedTransport({ modelId = null, effortId = null, childId, discovery = false,
    priorChildId = null, sessionHome = null, contextWindows = null,
    targetMode = "read-only", target = WORKSPACE, worktree = null, projectRoot = null,
    checkoutWriterProof = null, verifyCurrentCheckout = null, diagnostics = null, toolNetworkDisabled = false } = {}) {
    const directOptions = { targetMode, target, projectRoot, checkoutWriterProof, verifyCurrentCheckout, modelId, effortId };
    if (targetMode === 'current-branch' && (worktree !== null || !childId))
      throw Error('GROK_CURRENT_CHECKOUT_TARGET_INVALID');
    await verifyCurrentCheckoutForLaunch(directOptions);
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    const files = proof.files;
    if (!(discovery === true && modelId === null && effortId === null && childId == null) &&
        (typeof modelId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(modelId) ||
        typeof effortId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(effortId))) {
      throw new Error("Grok model or effort identity is invalid");
    }
    // Resolve the durable per-child home before any launch directory exists.
    // Launches without a childId (discovery probes) stay fully ephemeral.
    // A resume reuses the prior child's home via priorChildId (the new
    // childId differs, so deriving from it would miss the session store).
    // An explicit sessionHome takes precedence over derived paths.
    const resolvedSessionHome = sessionHome != null
      ? (typeof sessionHome === "string" && path.isAbsolute(sessionHome) ? sessionHome : (() => { throw Error("GROK_SESSION_HOME_INVALID"); })())
      : priorChildId != null
        ? grokSessionHomePath(home, priorChildId)
        : childId == null ? null : grokSessionHomePath(home, childId);
    const [{ StdioJsonRpcTransport }, { startGrokConnectProxy }] = await Promise.all([
      import(pathToFileURL(path.join(coreDir, "stdio-transport.mjs")).href),
      import(pathToFileURL(path.join(coreDir, "grok-connect-proxy.mjs")).href),
    ]);
    if (resolvedSessionHome) await prepareGrokSessionHomeAt(home, resolvedSessionHome);
    const runRoot = mkdtempSync(path.join(os.tmpdir(), "codex-desktop-acp-grok-"));
    const grokHomeHost = resolvedSessionHome
      ? path.join(resolvedSessionHome, "grok-home") : path.join(runRoot, "grok-home");
    let proxy;
    let inner;
    let mirror;
    let ownerMcp = null;
    const startupEntry = { runRoot, sessionHome: resolvedSessionHome,
      grokHome: resolvedSessionHome === null ? grokHomeHost : null, obligation: null, spawnPossible: false };
    try {
    if (resolvedSessionHome !== null) {
      if (initialCleanupRecovery === null) initialCleanupRecovery = cleanupObligations.recoverAll()
        .catch(error => { initialCleanupRecovery = null; throw error; });
      await initialCleanupRecovery;
      startupEntry.obligation = await cleanupObligations.begin(resolvedSessionHome, runRoot);
      startupEntry.grokHome = grokHomeHost;
    }
    if (!toolNetworkDisabled && childId != null && typeof projectRoot === 'string' && path.isAbsolute(projectRoot)) {
      const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
        path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
      ownerMcp = await prepareOwnerMcpFromConfig({
        env: process.env,
        home,
        childId,
        route: 'grok-build',
        targetMode,
        target: projectRoot,
        bwrap: files.bwrap,
      });
    }
    chmodSync(runRoot, 0o700);
    mkdirSync(path.join(runRoot, "bridge"), { mode: 0o700 });
    mkdirSync(path.join(runRoot, "data"), { mode: 0o700 });
    writeFileSync(path.join(runRoot, "bridge/grok-config.toml"), grokAcpConfig(modelId, targetMode,
      { projectTools: targetMode === 'isolated-worktree' || projectRoot !== null,
        diagnostics: diagnostics !== null,
        memoryTools: process[Symbol.for('codex-desktop.acp.memory-access.v1')]?.getStore?.() != null,
        ownerMcpServers: ownerMcp === null ? [] : ownerMcp.servers.map((server) => server.name) }), { mode: 0o600 });
      mirror = await stageGrokHome(grokHomeHost, contextWindows);
      mirror.start();
      proxy = await startGrokConnectProxy(path.join(runRoot, "bridge/grok.sock"));
      const { createProjectToolsTransport } = await import(pathToFileURL(path.join(coreDir, 'project-tools-transport.mjs')).href);
      await verifyCurrentCheckoutForLaunch(directOptions);
      if (startupEntry.obligation !== null) await startupEntry.obligation.advance('spawn-possible');
      startupEntry.spawnPossible = true;
      inner = await createProjectToolsTransport(StdioJsonRpcTransport, { command: files.bwrap,
        args: composeGrokSandboxArgs(files, modelId, effortId, runRoot,
          { targetMode, target, worktree, projectRoot, checkoutWriterProof, sessionHome: resolvedSessionHome }), cwd: runRoot,
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        // The pinned CLI can retain its stdio process after release and EOF.
        // SIGTERM is the explicit cleanup contract; SIGKILL still escalates.
        designedStopSignal: "SIGTERM",
        expectedExecutables: [files.bwrap], maxFrameBytes: 1024 * 1024 },
        { enabled: true, harness: 'grok', diagnostics, ownerMcp, toolNetworkDisabled: toolNetworkDisabled && projectRoot !== null });
      const checkLaunchIdentity = async () => {
        const current = await inspectSystemGrok({ home, env });
        if (current.cli !== files.cli || current.cliSha256 !== proof.cliSha256 ||
            ["dev", "ino", "size"].some(key => current.identity[key] !== proof.executableIdentity[key]))
          throw new Error("System Grok executable changed during launch");
      };
      await checkLaunchIdentity();
      let cleanupPromise = null;
      const transport = {
        get identity() { return inner.identity; },
        get diagnostics() { return inner.diagnostics; },
        get projectToolsEnabled() { return inner.projectToolsEnabled; },
        get ownerMcpServers() { return inner.ownerMcpServers; },
        get closed() { return inner.closed; },
        onClose: (handler) => inner.onClose(handler),
        onLocalWrite: (handler) => inner.onLocalWrite(handler),
        onMessage: (handler) => inner.onMessage(handler),
        ready: async (options) => {
          try { const result = await inner.ready(options); await checkLaunchIdentity(); return result; }
          catch (error) { error.startupCleanup = await cleanupFailedStart(Object.assign(startupEntry, { inner, proxy, mirror })); throw error; }
        },
        send: (frame) => inner.send(frame),
        close: () => inner.close(),
        reap({ allowEscalated = false, ...options } = {}) {
          if (cleanupPromise) return cleanupPromise;
          cleanupPromise = (async () => {
            await mirror.close();
            const { providerEgress, ...process } = await reapGrokResources(inner, proxy, options);
            const exactEmpty = process.status === "CONFIRMED_EMPTY" && process.remainingMembers === 0 &&
                providerEgress.closed === true &&
                providerEgress.socketRemoved === true && providerEgress.remainingPeers === 0;
            let obligationConfirmed = startupEntry.obligation === null;
            if (exactEmpty && startupEntry.obligation !== null) {
              try { await startupEntry.obligation.advance('confirmed-empty'); obligationConfirmed = true; } catch {}
            }
            if (exactEmpty && obligationConfirmed) {
              // Escalation remains in the result and fails strict live proof.
              // Retain the durable per-child home; only the ephemeral runRoot
              // (bridge) is removed. The mirrored credential copy is pruned
              // here so no provider token outlives the run in the durable home;
              // it is re-seeded on the next launch from the owner's login.
              rmSync(runRoot, { recursive: true, force: true });
              if (resolvedSessionHome != null) await removeProjectedCredential(grokHomeHost);
            }
            let sessionHomeRetained = false;
            if (resolvedSessionHome != null) {
              try {
                const durable = await lstat(resolvedSessionHome);
                sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
              } catch { sessionHomeRetained = false; }
            }
            const credentialRemoved = await credentialAbsent(grokHomeHost);
            const runRootRemoved = await pathIsAbsent(runRoot);
            let cleanupObligationRemoved = startupEntry.obligation === null;
            if (exactEmpty && obligationConfirmed && credentialRemoved && runRootRemoved && startupEntry.obligation !== null) {
              try { await startupEntry.obligation.settle(); startupEntry.obligation = null; cleanupObligationRemoved = true; } catch {}
            }
            const result = { ...process, providerEgress, cleanupObligationRemoved,
              credentialRemoved, runRootRemoved,
              sessionHomeRetained, ...(resolvedSessionHome ? { sessionHome: resolvedSessionHome } : {}) };
            if (result.status !== "CONFIRMED_EMPTY" || result.remainingMembers !== 0 ||
                (!allowEscalated && result.escalated) || !providerEgress.closed || !providerEgress.socketRemoved ||
                providerEgress.remainingPeers !== 0 || !result.runRootRemoved || !result.credentialRemoved ||
                !result.cleanupObligationRemoved) cleanupPromise = null;
            return result;
          })();
          cleanupPromise = cleanupPromise.catch((error) => {
            cleanupPromise = null;
            throw error;
          });
          return cleanupPromise;
        },
      };
      if (projectRoot !== null) {
        await transport.ready();
        const writable = targetMode !== 'read-only';
        await attestProjectMount(inner.identity?.pid, writable ? target : projectRoot,
          { writable, ...(targetMode === 'current-branch' ? { currentCheckout: checkoutWriterProof } : {}) });
        await verifyCurrentCheckoutForLaunch(directOptions);
      }
      const instance = { confined: true, networkAvailable: true, transport, runtimeIdentity: proof,
        // The child's own home on the host. With a durable session home it is
        // the retained sessionHome (usage artifact reads grok-home/logs from
        // there); otherwise it is this run's ephemeral root.
        usageHome: resolvedSessionHome ?? runRoot,
        providerEgress: () => proxy.snapshot(), authMirror: () => mirror.snapshot() };
      return instance;
    } catch (error) {
      if (inner === null) {
        try { await ownerMcp?.close(); } catch {}
      }
      error.startupCleanup = await cleanupFailedStart(Object.assign(startupEntry, { inner, proxy, mirror }));
      throw error;
    }
  }

  return Object.freeze({ verifyRuntime, createConfinedTransport, drainRetainedStarts,
    verifyTrustedHostRuntime, trustedHostRuntimeDescriptor, trustedHostUsageHome,
    prepareTrustedHostUsage,
    resolveReadOnlyTarget: async () => WORKSPACE,
    prerequisite: Object.freeze({ cliVersion: CLI_VERSION }) });
}

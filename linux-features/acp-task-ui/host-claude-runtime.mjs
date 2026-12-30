import { prepareSessionHome } from "./host-session-home.mjs";
import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs } from "./host-project-context.mjs";
// Exact local Claude ACP prerequisite and read-only namespace launcher.
// No provider process starts during module import or ordinary metadata reads.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { inspectSystemClaude, systemClaudeIdentityDigest } from './host-claude-system.mjs';
import { claudeRefreshDiagnostic, recordRouteTiming } from './host-route-timing.mjs';
import { assertSystemAdapterTree } from './host-codex-system.mjs';
import { systemFileDigest, TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';
import { mintTrustedHostRuntimeDescriptor } from "./host-trusted-host-launch.mjs";

const execFileAsync = promisify(execFile);
const { adapter: ADAPTER_VERSION, cli: CLI_VERSION } = TESTED_ACP_VERSIONS['claude-code'];
const ADAPTER_IN_NS = "/opt/claude-acp/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js";
const AUTH_IN_NS = "/sandbox-home/.claude/.credentials.json";
const EMPTY_TARGET = "/workspace";
// Claude ACP frames can exceed the 1 MiB default; keep a fixed 4 MiB bound
// for the confined transport, matching the trusted-host route.
const CLAUDE_MAX_FRAME_BYTES = 4 * 1024 * 1024;
// The model probe selects each advertised model to discover its effort
// options. Its connection allowance must grow with that bounded inventory.
export function claudeModelProbeNetworkWithinBudget(cleanup, modelCount) {
  if (!Number.isSafeInteger(modelCount) || modelCount < 1 || modelCount > 512) return false;
  const accepted = cleanup?.networkAccepted, denied = cleanup?.networkDenied, total = cleanup?.networkTotal;
  return [accepted, denied, total].every(value => Number.isSafeInteger(value) && value >= 0) &&
    accepted <= 64 + 8 * modelCount && denied <= 64 + 8 * modelCount &&
    total <= 128 + 16 * modelCount;
}

// Select one advertised model. A refusal that leaves the ACP core READY skips
// only that model. The numeric code does not establish why it failed (account,
// network or anything else), and provider text is never retained.
export async function selectClaudeDiscoveryModel(core, jobId, configId, value) {
  try {
    return { job: await core.setConfigOption(jobId, configId, value), selectionFailure: null };
  } catch (error) {
    if (error?.code !== "REMOTE_ERROR" || core.state !== "READY") throw error;
    const code = error.remoteCode;
    return { job: null, selectionFailure: { code: "REMOTE_ERROR",
      remoteCode: Number.isSafeInteger(code) && code >= -2147483648 && code <= 2147483647 ? code : null } };
  }
}

// Every advertised row, in order. Only this probe's failures are attached, so
// a later successful check carries no earlier failure.
export function claudeDiscoveryModelCatalog(options, selectionFailures) {
  return options.map((option) => {
    const selectionFailure = selectionFailures.get(option.value);
    return { id: option.value, label: option.name,
      ...(selectionFailure ? { selectionFailure } : {}) };
  });
}
// The child's own session artifact home. Claude Code files its session
// transcripts under the projects subtree of its config directory, so only
// that subtree is bound; the credential stays a read-only bind of the
// owner's file and the owner's own Claude history is never a candidate.
const USAGE_PROJECTS_SUBDIR = ".claude/projects";
const USAGE_PROJECTS_IN_NS = "/sandbox-home/.claude/projects";

export function claudeSessionHomesRoot(home = os.homedir()) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw Error("CLAUDE_SESSION_HOME_INVALID");
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === "string" && explicit.trim().length) return path.join(explicit.trim(), "session-homes");
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === "string" && xdg.trim().length) return path.join(xdg.trim(), "codex-desktop/acp-child-tasks/session-homes");
    return path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes");
  };
}

const CLAUDE_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function claudeSessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== "string" || !CLAUDE_CHILD_ID.test(childId)) throw Error("CLAUDE_SESSION_HOME_INVALID");
  const root = claudeSessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error("CLAUDE_SESSION_HOME_INVALID");
  return resolved;
}


// The child's own session artifact home. Durable per-child home holds the
// Claude transcript subtree (.claude/projects) across reap; without one
// (discovery) the per-launch scratch root is the usage home.
export async function prepareClaudeSessionHome(home = os.homedir(), childId) {
  return prepareSessionHome(claudeSessionHomesRoot(home), claudeSessionHomePath(home, childId), [[".claude", "projects"]], "CLAUDE_SESSION_HOME_INVALID");
}

export async function prepareClaudeSessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(claudeSessionHomesRoot(home), sessionHome, [[".claude", "projects"]], "CLAUDE_SESSION_HOME_INVALID");
}

export async function removeClaudeRunRoot(runRoot, { sessionHome = null } = {}) {
  if (typeof runRoot !== "string" || !path.isAbsolute(runRoot)) throw Error("CLAUDE_RUNROOT_INVALID");
  const info = await lstat(runRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(runRoot) !== runRoot)
    throw Error("Claude cleanup is not quiescent");
  await rm(runRoot, { recursive: true, force: false });
  let sessionHomeRetained = false;
  if (typeof sessionHome === "string" && path.isAbsolute(sessionHome)) {
    try {
      const durable = await lstat(sessionHome);
      sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
    } catch { sessionHomeRetained = false; }
  }
  return { runRootRemoved: true, sessionHomeRetained, ...(sessionHome ? { sessionHome } : {}) };
}

// The child's own usage home holds only this child's session artifact. For
// ephemeral launches it is removed with the run. For durable launches it is
// the retained per-child home for session/resume.
async function removeClaudeUsageRoot(root) {
  await rm(root, { recursive: true, force: false }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}

const digest = systemFileDigest;

function fileStamp(info) {
  return [info.dev, info.ino, info.mode, info.nlink, info.uid, info.gid,
    info.size, info.mtimeNs, info.ctimeNs].join(":");
}

function createDigestCache() {
  const entries = new Map();
  return async function cachedDigest(file) {
    // Check every file, not the tree root: nested edits do not change its mtime.
    const before = await lstat(file, { bigint: true });
    if (!before.isFile()) throw new Error("Claude hashed prerequisite is not a regular file: " + file);
    const stamp = fileStamp(before);
    const cached = entries.get(file);
    if (cached?.stamp === stamp) return cached.digest;
    entries.delete(file);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let result;
    try {
      if (fileStamp(await handle.stat({ bigint: true })) !== stamp) {
        throw new Error("Claude prerequisite changed before hashing: " + file);
      }
      const hash = createHash("sha256");
      for await (const bytes of handle.createReadStream({ highWaterMark: 65536, autoClose: false })) hash.update(bytes);
      if (fileStamp(await handle.stat({ bigint: true })) !== stamp ||
          fileStamp(await lstat(file, { bigint: true })) !== stamp) {
        throw new Error("Claude prerequisite changed while hashing: " + file);
      }
      result = hash.digest("hex");
    } finally { await handle.close(); }
    if (entries.size >= 16_384) entries.delete(entries.keys().next().value);
    entries.set(file, { stamp, digest: result });
    return result;
  };
}

async function exactFile(file, expectedDigest, { executable = false, privateFile = false, hashFile = digest } = {}) {
  const resolved = await realpath(file);
  if (resolved !== file) throw new Error("Claude prerequisite is a symlink or moved: " + file);
  const info = await stat(file);
  if (!info.isFile() || (executable && (info.mode & 0o111) === 0) ||
      (privateFile && (info.mode & 0o077) !== 0)) {
    throw new Error("Claude prerequisite has an invalid file type or mode: " + file);
  }
  if (expectedDigest && await hashFile(file) !== expectedDigest) {
    throw new Error("Claude prerequisite digest mismatch: " + file);
  }
  return file;
}

export const CLAUDE_TRUSTED_HOST_ROUTE_ID = "claude-code-trusted-host";

// The owner's Claude settings may add exactly one custom model row
// (https://code.claude.com/docs/en/model-config). The confined CLI never sees
// that settings file, so the three documented values are projected into the
// sandbox environment after validation. No other key of `env` is forwarded:
// the sandbox environment stays an exact allowlist.
const CUSTOM_MODEL_OPTION_ENV = "ANTHROPIC_CUSTOM_MODEL_OPTION";
const CUSTOM_MODEL_NAME_ENV = "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME";
const CUSTOM_MODEL_DESCRIPTION_ENV = "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION";
const CUSTOM_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/;
const CUSTOM_MODEL_LABEL = /^[\x20-\x7E]{1,64}$/;
const CUSTOM_MODEL_DESCRIPTION = /^[\x20-\x7E]{1,256}$/;
// A model the CLI offers without a thought-level selector still satisfies the
// exact model-and-effort grant through this one reserved option id. The route
// never invents an effort level for it.
export const CLAUDE_NO_EFFORT_OPTION_ID = "none";
// Every session control this route understands, and the exact value it pins
// when the control is present. Permission mode is target-specific: read-only
// uses default and an admitted isolated worktree uses acceptEdits. A trusted
// full-host session uses bypassPermissions whatever its workspace target, and
// is refused rather than downgraded when that mode is not advertised. `fast`
// switches the served model, so it is pinned rather than left at whatever the CLI
// remembers. Ultracode controls native dynamic workflows and retains the
// Claude session's setting; it does not choose a model or effort. The agent
// selector, when present, chooses a user-configured persona and retains the
// session's initial value. A select
// row matching no entry here could change what the owner
// granted, so the route fails closed instead of ignoring it. The same table is
// duplicated in host-claude-adapter.mjs and the two are compared by
// host-claude-controls.test.mjs.
export const CLAUDE_SESSION_CONTROLS = Object.freeze([
  Object.freeze({ id: "model", category: "model", pinned: null }),
  Object.freeze({ id: "mode", category: "mode", pinned: Object.freeze({
    readOnly: "default", isolatedWorktree: "acceptEdits", trustedHost: "bypassPermissions" }) }),
  Object.freeze({ id: "effort", category: "thought_level", pinned: null }),
  Object.freeze({ id: "fast", category: "speed", pinned: "off" }),
  Object.freeze({ id: "ultracode", category: "model_config", pinned: null }),
  Object.freeze({ id: "agent", category: undefined, pinned: "session" }),
]);

function selectRows(job) {
  return (job?.configSelections ?? []).filter((entry) => entry?.type === "select");
}

export function unclassifiedClaudeControls(job) {
  return selectRows(job)
    .filter((entry) => !CLAUDE_SESSION_CONTROLS.some((control) =>
      control.id === entry.id && control.category === entry.category))
    .map((entry) => `${entry.id}/${entry.category ?? "no-category"}`);
}

export function claudeEffortRows(job) {
  return selectRows(job).filter((entry) =>
    entry.id === "effort" || entry.category === "thought_level");
}

export function claudeFastRow(job) {
  return selectRows(job).find((entry) =>
    entry.id === "fast" && entry.category === "speed") ?? null;
}

const CUSTOM_MODEL_SETTINGS_MAX_BYTES = 1024 * 1024;

export async function readOwnerCustomModelOption(settingsFile) {
  let parsed;
  try {
    // Stat before opening: a directory, socket or FIFO on this path must not
    // suspend verification, and an unbounded file must not be read into it.
    const info = await stat(settingsFile);
    if (!info.isFile() || info.size > CUSTOM_MODEL_SETTINGS_MAX_BYTES) return null;
    parsed = JSON.parse(await readFile(settingsFile, "utf8"));
  } catch { return null; }
  const env = parsed?.env;
  if (env === null || typeof env !== "object" || Array.isArray(env)) return null;
  const id = env[CUSTOM_MODEL_OPTION_ENV];
  if (typeof id !== "string" || !CUSTOM_MODEL_ID.test(id.trim())) return null;
  const name = env[CUSTOM_MODEL_NAME_ENV];
  const description = env[CUSTOM_MODEL_DESCRIPTION_ENV];
  return Object.freeze({
    id: id.trim(),
    name: typeof name === "string" && CUSTOM_MODEL_LABEL.test(name.trim()) ? name.trim() : null,
    description: typeof description === "string" && CUSTOM_MODEL_DESCRIPTION.test(description.trim())
      ? description.trim() : null,
  });
}

// The owner's Claude Code picker can be curated with the documented
// `modelPicker` setting and restricted with `availableModels`. The confined
// CLI never sees the owner's settings file, so without projection ACP offers
// only the built-in session lineup and can disagree with the picker shown in
// the owner's terminal. Project exactly those two fields into a generated,
// read-only sandbox settings file. The CLI remains the authority: it resolves
// each row to the model and effort levels it actually offers, and the existing
// ACP probe reads those exact levels back.
//
// The served catalog is fetched by the CLI itself over the pinned CONNECT
// proxy and is surfaced through the ACP session config the probe reads. The
// CLI's own disk caches are never imported: reading them would bypass the
// CLI's fetch and would go stale against the live account.
const MODEL_SELECTION_SETTINGS_MAX_ROWS = 256;
const MODEL_SELECTION_SETTINGS_MAX_BYTES = 1024 * 1024;

function modelSelectionText(value, maxLength) {
  return typeof value === "string" && value.length <= maxLength &&
    !/[\x00-\x1F\x7F]/u.test(value);
}

export async function readOwnerModelSelectionSettings(settingsFile) {
  let parsed;
  try {
    const info = await stat(settingsFile);
    if (!info.isFile() || info.size > MODEL_SELECTION_SETTINGS_MAX_BYTES) return null;
    parsed = JSON.parse(await readFile(settingsFile, "utf8"));
  } catch { return null; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const projected = {};

  if (parsed.availableModels !== undefined) {
    const values = parsed.availableModels;
    if (!Array.isArray(values) || values.length > MODEL_SELECTION_SETTINGS_MAX_ROWS) return null;
    const ids = [];
    const seen = new Set();
    for (const value of values) {
      if (!modelSelectionText(value, 256)) return null;
      const id = value.trim();
      if (id.length === 0) continue;
      if (!/^[\x21-\x7E]+$/u.test(id)) return null;
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    // An empty allowlist still means "Default only" to the CLI and adapter,
    // so it is projected instead of being mistaken for "no allowlist".
    projected.availableModels = Object.freeze(ids);
  }

  if (parsed.modelPicker !== undefined) {
    const picker = parsed.modelPicker;
    if (picker === null || typeof picker !== "object" || Array.isArray(picker) ||
        !Array.isArray(picker.options) ||
        picker.options.length > MODEL_SELECTION_SETTINGS_MAX_ROWS ||
        (picker.replaceBuiltInOptions !== undefined && typeof picker.replaceBuiltInOptions !== "boolean")) {
      return null;
    }
    const options = [];
    const seen = new Set();
    for (const row of picker.options) {
      if (row === null || typeof row !== "object" || Array.isArray(row) ||
          !modelSelectionText(row.model, 256) ||
          !/^[\x21-\x7E]+$/u.test(row.model.trim())) return null;
      const model = row.model.trim();
      if (seen.has(model)) continue;
      seen.add(model);
      const option = { model };
      for (const [key, maxLength] of [["label", 256], ["description", 1024], ["behavesAs", 256]]) {
        if (row[key] === undefined) continue;
        if (!modelSelectionText(row[key], maxLength)) return null;
        const value = row[key].trim();
        if (value.length > 0) option[key] = value;
      }
      options.push(Object.freeze(option));
    }
    // An empty picker with the built-ins retained falls back to the built-in
    // lineup in the CLI, so an empty list projects nothing rather than an
    // empty picker.
    if (options.length > 0) {
      projected.modelPicker = Object.freeze({
        options: Object.freeze(options),
        ...(picker.replaceBuiltInOptions === undefined
          ? {} : { replaceBuiltInOptions: picker.replaceBuiltInOptions }),
      });
    }
  }

  return projected.availableModels === undefined && projected.modelPicker === undefined
    ? null : Object.freeze(projected);
}

// The served model catalog and its feature flags are resolved by the CLI
// against the signed-in account: without the account identifiers in its
// effective (config-directory) profile the confined CLI only advertises the
// built-in five, even when the flag fetch is enabled. Project exactly the
// identifiers the CLI needs to attribute the fetch (device ids and
// account/organization UUIDs) into a generated sandbox config profile; names,
// tiers, history and other private keys never leave the owner file, and only
// a digest of the projection enters the runtime revision. The CLI remains the
// authority for which models and effort levels the account is entitled to; its
// flag caches are never imported.
const ACCOUNT_PROFILE_MAX_BYTES = 1024 * 1024;

function accountIdentityText(value) {
  return typeof value === "string" && !/[\x00-\x1F\x7F]/u.test(value) &&
    value.trim().length > 0 && value.trim().length <= 128;
}

export async function readOwnerAccountIdentity(profileFile) {
  let parsed, file;
  try {
    file = await open(profileFile, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > ACCOUNT_PROFILE_MAX_BYTES) return null;
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) return null;
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch { return null; }
  finally { if (file) await file.close().catch(() => {}); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const account = parsed.oauthAccount;
  if (account === null || typeof account !== "object" || Array.isArray(account)) return null;
  const accountUuid = accountIdentityText(account.accountUuid) ? account.accountUuid.trim() : null;
  const organizationUuid =
    accountIdentityText(account.organizationUuid) ? account.organizationUuid.trim() : null;
  if (accountUuid === null && organizationUuid === null) return null;
  return Object.freeze({
    userID: accountIdentityText(parsed.userID) ? parsed.userID.trim() : null,
    machineID: accountIdentityText(parsed.machineID) ? parsed.machineID.trim() : null,
    accountUuid,
    organizationUuid,
  });
}

// A present primary profile owns the account, even when its identity is
// missing or invalid. Only a genuinely absent primary profile may fall back.
export async function readOwnerAccountIdentityFromProfiles(primaryProfile, fallbackProfile) {
  try { await lstat(primaryProfile); }
  catch (error) {
    return error?.code === "ENOENT" ? readOwnerAccountIdentity(fallbackProfile) : null;
  }
  return readOwnerAccountIdentity(primaryProfile);
}

function accountIdentityProfile(identity) {
  if (identity == null) return null;
  return Object.freeze({
    ...(identity.userID !== null ? { userID: identity.userID } : {}),
    ...(identity.machineID !== null ? { machineID: identity.machineID } : {}),
    oauthAccount: Object.freeze({
      ...(identity.accountUuid !== null ? { accountUuid: identity.accountUuid } : {}),
      ...(identity.organizationUuid !== null ? { organizationUuid: identity.organizationUuid } : {}),
    }),
  });
}

function customModelEnvArgs(option) {
  if (option == null) return [];
  return [
    "--setenv", CUSTOM_MODEL_OPTION_ENV, option.id,
    ...(option.name == null ? [] : ["--setenv", CUSTOM_MODEL_NAME_ENV, option.name]),
    ...(option.description == null ? [] : ["--setenv", CUSTOM_MODEL_DESCRIPTION_ENV, option.description]),
  ];
}

const PROXY_PORT = 38120;
function writeTargetArgs({ targetMode = "read-only", target = EMPTY_TARGET, worktree = null, projectRoot = null, checkoutWriterProof = null } = {}) {
  if (targetMode === "read-only") return projectReadOnlyMount(projectRoot);
  if (targetMode === "current-branch") return currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  const refuse = (refusedPathClass, message) => {
    const error = new Error(message);
    error.code = "WRITE_TARGET_REFUSED";
    error.refusedPathClass = refusedPathClass;
    throw error;
  };
  if (targetMode !== "isolated-worktree") {
    refuse("unsupported-target-mode", "Claude write target mode is not admitted");
  }
  if (worktree === null || typeof worktree !== "object" || Array.isArray(worktree) ||
      worktree.lifecycleState !== "active") {
    refuse("inactive-worktree-record", "Claude write target record is not active");
  }
  if (typeof target !== "string" || !path.isAbsolute(target) ||
      typeof worktree.path !== "string" || target !== worktree.path) {
    refuse("outside-recorded-clone", "Claude write target does not match the recorded clone");
  }
  return ["--bind", target, EMPTY_TARGET,
    "--ro-bind", path.join(target, ".git"), EMPTY_TARGET + "/.git"];
}

export function composeClaudeSandboxArgs(files, command, { bridgeRoot = null,
  customModelOption = null, modelSettingsFile = null, identityHome = null, targetMode = "read-only", target = EMPTY_TARGET, worktree = null, projectRoot = null, checkoutWriterProof = null, usageRoot = null } = {}) {
  if (modelSettingsFile !== null && (typeof modelSettingsFile !== "string" ||
      !path.isAbsolute(modelSettingsFile))) {
    throw new TypeError("Claude model settings projection needs an absolute file");
  }
  if (identityHome !== null && (typeof identityHome !== "string" ||
      !path.isAbsolute(identityHome))) {
    throw new TypeError("Claude account identity home needs an absolute directory");
  }
  const targetArgs = writeTargetArgs({ targetMode, target, worktree, projectRoot, checkoutWriterProof });
  // The identity projection is a writable directory bind, not a file bind: the
  // CLI migrates and atomically rewrites its profile at startup, and a rename
  // over a file mountpoint fails, so the stranded file is ignored and the
  // lineup drops back to the built-ins. The prepared directory holds the
  // generated throwaway copy as a regular file and its own config directory;
  // the owner file is never exposed.
  const homeArgs = identityHome === null
    ? ["--dir", "/sandbox-home", "--dir", "/sandbox-home/.claude"]
    : ["--bind", identityHome, "/sandbox-home"];
  const args = [
    "--die-with-parent", "--unshare-user", "--disable-userns",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--clearenv",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--dir", "/opt", "--dir", "/workspace", "--dir", "/bridge", ...homeArgs, "--tmpfs", "/etc",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/etc/ssl", "/etc/ssl", "--remount-ro", "/etc",
    "--dir", "/opt/claude-acp", "--ro-bind", path.join(files.root, "node_modules"), "/opt/claude-acp/node_modules",
    "--ro-bind", files.node, "/opt/claude-adapter-node",
    "--ro-bind", files.cli, "/opt/claude-code",
    "--ro-bind", files.socat, "/opt/claude-socat",
    "--ro-bind", files.credential, AUTH_IN_NS,
    ...(modelSettingsFile === null ? []
      : ["--ro-bind", modelSettingsFile, "/sandbox-home/.claude/settings.json"]),
    ...targetArgs,
    "--setenv", "HOME", "/sandbox-home",
    "--setenv", "CLAUDE_CONFIG_DIR", "/sandbox-home/.claude",
    "--setenv", "CLAUDE_CODE_EXECUTABLE", "/opt/claude-code",
    "--setenv", "PATH", "/usr/bin:/bin",
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "NO_COLOR", "1",
    ...(targetMode === "current-branch" ? ["--setenv", "GIT_OPTIONAL_LOCKS", "0"] : []),
    "--setenv", "HTTPS_PROXY", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "https_proxy", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "HTTP_PROXY", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "NO_PROXY", "",
    // Nonessential traffic and telemetry stay on: each alone gates the CLI's
    // account-aware flag and served-catalog fetch, so suppressing either drops
    // the ACP session-config lineup to the built-in five and hides the models
    // the owner is entitled to, with their effort levels. The CONNECT proxy
    // still pins every authority, the credential stays a read-only file bind,
    // and error reporting stays off.
    "--setenv", "DISABLE_ERROR_REPORTING", "1",
    "--setenv", "DISABLE_AUTOUPDATER", "1",
    // The namespace cannot reach claude.ai connectors; loading them only made
    // the CLI retry about a hundred refused CONNECTs in each session's first
    // minute (measured on 2.1.285).
    "--setenv", "ENABLE_CLAUDEAI_MCP_SERVERS", "false",
    ...customModelEnvArgs(customModelOption),
    "--chdir", EMPTY_TARGET,
    "--", ...command,
  ];
  if (bridgeRoot) args.splice(args.indexOf("--chdir"), 0, "--ro-bind", bridgeRoot, "/bridge");
  // The child's own session artifact home. Only the projects subtree is bound,
  // so the credential stays a read-only bind of the owner's file, the workspace
  // mount is unchanged, and the host sees nothing but this child's own
  // transcript.
  if (usageRoot) args.splice(args.indexOf("--chdir"), 0, "--bind",
    path.join(usageRoot, USAGE_PROJECTS_SUBDIR), USAGE_PROJECTS_IN_NS);
  return args;
}

function sandboxArgs(files, command, bridgeRoot = null, customModelOption = null) {
  return composeClaudeSandboxArgs(files, command, { bridgeRoot, customModelOption });
}

function processGroupGone(identity) {
  // Signal 0 is observation only. Never repeat the transport's TERM/KILL
  // sequence after an unproven result: the numeric group ID may be reused.
  try {
    process.kill(-identity.processGroupId, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

async function originalLeaderStillOwned(identity) {
  try {
    const raw = await readFile(`/proc/${identity.pid}/stat`, "utf8");
    const close = raw.lastIndexOf(") ");
    if (close < 0) return false;
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    return Number(fields[2]) === identity.processGroupId &&
      fields[19] === identity.startTicks &&
      await readlink(`/proc/${identity.pid}/exe`) === identity.executable;
  } catch { return false; }
}

export function attachClaudeCleanupLease(transport, proxy, bridgeRoot, usageRoot = null, sessionHome = null,
  cleanupFiles = []) {
  const identity = transport?.identity;
  if (typeof transport?.reap !== "function" || typeof proxy?.close !== "function" ||
      typeof proxy?.snapshot !== "function" || typeof bridgeRoot !== "string" ||
      !path.isAbsolute(bridgeRoot) || !Number.isSafeInteger(identity?.processGroupId) ||
      identity.processGroupId <= 1) {
    throw new TypeError("Claude cleanup lease requires exact transport, proxy, and bridge identities");
  }
  if (!Array.isArray(cleanupFiles) || cleanupFiles.some((file) =>
    typeof file !== "string" || !path.isAbsolute(file) || path.dirname(file) !== bridgeRoot)) {
    throw new TypeError("Claude cleanup files must stay in the bridge directory");
  }
  const originalReap = transport.reap.bind(transport);
  let processAttempted = false;
  let processResult = null;
  let bridgeRemoved = false;
  let usageRemoved = usageRoot === null;
  let inFlight = null;
  let confirmed = null;
  transport.reap = async (options) => {
    if (confirmed) return confirmed;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      if (!processAttempted) {
        processAttempted = true;
        try {
          const observed = await originalReap(options);
          processResult = observed?.status === "CONFIRMED_EMPTY" || observed?.status === "UNPROVEN"
            ? observed : { status: "UNPROVEN", remainingMembers: null,
              processErrorCode: "INVALID_REAP_RESULT" };
        }
        catch (error) {
          processResult = { status: "UNPROVEN", remainingMembers: null,
            processErrorCode: typeof error?.code === "string" ? error.code : "REAP_FAILED" };
        }
      } else if (processResult.status !== "CONFIRMED_EMPTY") {
        if (processGroupGone(identity)) {
          processResult = { ...processResult, status: "CONFIRMED_EMPTY", remainingMembers: 0,
            passiveReconciliation: true };
        } else if (await originalLeaderStillOwned(identity)) {
          try { processResult = await originalReap(options); }
          catch (error) { processResult = { status: "UNPROVEN", remainingMembers: null,
            processErrorCode: typeof error?.code === "string" ? error.code : "REAP_FAILED" }; }
        }
      }
      let networkResult;
      try { networkResult = await proxy.close(); }
      catch {
        networkResult = { ...proxy.snapshot(), closed: false, socketRemoved: false };
      }
      if (networkResult?.socketRemoved && !bridgeRemoved) {
        try {
          for (const file of cleanupFiles) await rm(file, { force: true, recursive: true });
          await rmdir(bridgeRoot);
          bridgeRemoved = true;
        } catch {}
      }
      // The usage home goes with the run for ephemeral leases. A durable
      // per-child home is retained across reap for session/resume instead.
      let sessionHomeRetained = false;
      if (typeof sessionHome === "string" && path.isAbsolute(sessionHome)) {
        try {
          const durable = await lstat(sessionHome);
          sessionHomeRetained = durable.isDirectory() && !durable.isSymbolicLink();
        } catch { sessionHomeRetained = false; }
      }
      if (!usageRemoved && sessionHomeRetained !== true) {
        try { await removeClaudeUsageRoot(usageRoot); usageRemoved = true; } catch {}
      }
      const status = processResult.status === "CONFIRMED_EMPTY" && networkResult?.closed &&
        bridgeRemoved && (usageRemoved || sessionHomeRetained) ? "CONFIRMED_EMPTY" : "UNPROVEN";
      const result = { ...processResult, status,
        bridgeRootRemoved: bridgeRemoved, usageRootRemoved: usageRemoved,
        runRootRemoved: bridgeRemoved && (usageRemoved || sessionHomeRetained),
        sessionHomeRetained, ...(sessionHome ? { sessionHome } : {}),
        // The credential is an owner file mounted read-only. Only its confined
        // projection is removed; the owner's sign-in remains untouched.
        credentialRemoved: processResult.status === 'CONFIRMED_EMPTY',
        providerEgress: { closed: networkResult?.closed === true, socketRemoved: networkResult?.socketRemoved === true },
        networkClosed: networkResult?.closed === true,
        networkDenied: networkResult?.denied ?? null,
        networkAccepted: networkResult?.accepted ?? null,
        networkTotal: networkResult?.total ?? null,
        networkAuthorities: networkResult?.acceptedByAuthority ?? {},
        networkDeniedAuthorities: networkResult?.deniedByAuthority ?? {},
        ...(status === "UNPROVEN" ? { processIdentity: identity,
          bridgeSocketPath: path.join(bridgeRoot, "claude.sock") } : {}) };
      if (status === "CONFIRMED_EMPTY") confirmed = result;
      return result;
    })();
    try { return await inFlight; }
    finally { inFlight = null; }
  };
  return transport;
}

function transientAuthFailure(error) {
  return error?.killed === true || ["ETIMEDOUT", "EAGAIN", "EINTR"].includes(error?.code);
}

function commandFailureCode(error) {
  return typeof error?.code === "number" && Number.isInteger(error.code) ? `exit ${error.code}` :
    /^[A-Z][A-Z0-9_]{1,39}$/.test(error?.code ?? "") ? error.code : "execution failed";
}

function claudeVerificationError(reason, message) {
  return Object.assign(new Error(message), { claudeRefreshReason: reason });
}

export async function hashClaudeSources(groups, hashFile) {
  const sourceHash = createHash("sha256");
  // These are independent file observations. Bound the filesystem fan-out,
  // and fold digests in declaration order so the binding stays deterministic.
  for (const [directory, names] of groups) {
    for (let offset = 0; offset < names.length; offset += 8) {
      const batch = names.slice(offset, offset + 8);
      const readings = await Promise.allSettled(batch.map(name => hashFile(path.join(directory, name))));
      for (const [index, reading] of readings.entries()) {
        if (reading.status === "rejected") throw reading.reason;
        sourceHash.update(batch[index] + "\0" + reading.value + "\0");
      }
    }
  }
  return sourceHash.digest("hex");
}

// Every module this runtime and its adapter load, in digest order. These are
// named lists so host-source-digest-closure.test.mjs can check them.
export const CLAUDE_SOURCE_FILES = Object.freeze([
  "host-claude-runtime.mjs", "host-claude-system.mjs", "host-codex-system.mjs", "host-system-runtime.mjs", "host-session-home.mjs", "host-project-context.mjs", "host-claude-connect-proxy.mjs",
  "host-claude-adapter.mjs", "host-recovery-policy.mjs", "host-memory-access.mjs", "host-browser-access.mjs", "browser-playwright.json", "host-trusted-host-access.mjs", "host-trusted-host-launch.mjs",
  // The Claude adapter reaches the shared ACP assignment plane through a
  // literal dynamic import, and the trusted host launcher reaches the
  // writer release plane statically. A digest that skips those edges
  // would not change when the modules they load change.
  "host-assignment-trusted.mjs", "host-assignment-lane.mjs", "host-assignment-launch.mjs",
  "host-assignment-mcp.mjs", "host-assignment-peer.mjs", "host-assignment-qwen-permission.mjs",
  "host-assignment-registration.mjs", "host-assignment-task-list-core.mjs", "host-assignment-witness.mjs",
  "host-qwen-assignment.mjs", "host-writer-release-producer.mjs", "host-writer-release.mjs",
  "host-trusted-host-scopes.mjs", "child-task-journal.mjs",
  // The shared bubblewrap argv grammar decides every sandbox mount
  // boundary. Both the feature-local mirror and the staged core copy are
  // bound: a digest that skips either cannot distinguish two builds.
  "host-bwrap-argv.mjs",
  "host-input-staging.mjs", "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs",
  "host-owner-mcp-config.mjs", "host-release-contracts.mjs", "host-route-timing.mjs",
  "host-agent-config.mjs", "host-catalog-lease.mjs", "host-output-folder.mjs",
  "host-project-folder-launch.mjs", "host-project-folder.mjs", "host-reconciliation-progress.mjs",
]);
export const CLAUDE_CORE_FILES = Object.freeze([
  "core.mjs", "protocol-v1.mjs", "stdio-transport.mjs", "bubblewrap-argv.mjs",
  'pi-tree-digest.mjs', 'project-tools.mjs', 'browser-broker.mjs', 'browser-cdp.mjs', 'browser-confinement.mjs', 'browser-proof.mjs', 'browser-playwright.mjs', 'browser-page.mjs', 'browser-playwright-child.mjs', 'project-tools-transport.mjs', 'project-tools-client.c', 'project-tools-provision.mjs', 'project-tools-bundle.mjs', 'project-search-worker.mjs', 'project-tools-policy.mjs', 'pi-project-tools.mjs', 'opencode-shell-broker.mjs',
  // The ACP core loads its evidence, approval policy and pinned schema
  // validator, and the validator loads the pinned schema itself.
  "evidence.mjs", "muse-approval-policy.mjs", "schema-v1-validator.mjs", "verify-schema-pin.mjs",
  "schema/v1/meta.json", "schema/v1/schema.json",
  "claude-notification-transport.mjs",
  "claude-usage-limit-policy.mjs",
]);

export async function collectClaudeSourceIdentity({ featureDir, coreDir = path.join(featureDir, "acp"), hashFile = digest }) {
  return hashClaudeSources([[featureDir, CLAUDE_SOURCE_FILES], [coreDir, CLAUDE_CORE_FILES]], hashFile);
}

// Retry a transient local execution failure once. Never retry rejected login
// or malformed output, and never publish the command, credential paths or stderr.
export async function verifyConfinedClaudeLogin(files, { execute = execFileAsync } = {}) {
  let auth;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      auth = await execute(files.bwrap, sandboxArgs(files,
        ["/opt/claude-code", "auth", "status", "--json"]),
      { timeout: 5_000, maxBuffer: 16 * 1024, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
      break;
    } catch (error) {
      if (attempt === 0 && transientAuthFailure(error)) continue;
      const reason = error?.killed === true || error?.code === "ETIMEDOUT" ? "timeout" :
        transientAuthFailure(error) ? "transient-execution" : "execution-failed";
      throw claudeVerificationError(reason, transientAuthFailure(error)
        ? "Claude sign-in readiness check did not finish after two bounded attempts. Refresh models to retry."
        : `Claude sign-in readiness check failed (${commandFailureCode(error)}). Refresh models to retry.`);
    }
  }
  let status;
  try { status = JSON.parse(auth.stdout); }
  catch { throw claudeVerificationError("invalid-response", "Claude sign-in readiness check returned invalid JSON. Refresh models to retry."); }
  if (status?.loggedIn !== true) {
    throw claudeVerificationError("not-signed-in", "The confined Claude CLI reports that it is not signed in. Sign in, then refresh models.");
  }
}

// Evidence for the shared retained-session update policy. Only the CLI and the
// ACP adapter package are replaceable; `config` carries the other inputs of
// the runtime revision. Null when a version is unknown, so an unidentified
// build is never offered as an update.
const CLAUDE_VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
// Picker labels, descriptions, order and plain rows only change what the picker
// shows. The settings that change what a model may do or resolve to are kept
// per model, so an edit for one model does not end an approval for another.
// Settings not understood here stay fixed.
function claudeModelSettings({ modelSelectionSettings, customModelOption, ...config } = {}) {
  const { availableModels, modelPicker, ...unknown } = modelSelectionSettings ?? {};
  return {
    fixed: { ...config, modelSelectionSettings: Object.keys(unknown).length > 0 ? unknown : null },
    modelSettings: { availableModels: availableModels ?? null, customModel: customModelOption?.id ?? null,
      behavesAs: (modelPicker?.options ?? []).filter(row => row.behavesAs !== undefined)
        .map(row => [row.model, row.behavesAs]) },
  };
}

export async function claudeUpdateIdentity(system, { home, config, account }) {
  if (!CLAUDE_VERSION.test(system.cliVersion) || !CLAUDE_VERSION.test(system.adapterVersion)) return null;
  const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const [cli, adapter] = await Promise.all([lstat(system.cli), lstat(system.adapter)]);
  if (!cli.isFile() || !adapter.isFile()) return null;
  // The native installer names each executable after its version, so an update
  // moves the path inside this one directory.
  const versions = path.join(home, ".local/share/claude/versions");
  const { fixed, modelSettings } = claudeModelSettings(config);
  return Object.freeze({
    modelSettings,
    fixed: hash({ config: fixed, root: system.root, node: system.node, nodeSha256: system.nodeSha256,
      bwrap: system.bwrap, bwrapSha256: system.bwrapSha256, socat: system.socat, socatSha256: system.socatSha256 }),
    account: account == null ? null : hash(account),
    components: [
      { name: "cli", path: system.cli, owner: cli.uid, sha256: system.cliSha256,
        slot: system.cli === path.join(versions, system.cliVersion) ? versions : system.cli },
      { name: "acp-adapter", path: system.adapter, owner: adapter.uid, sha256: system.adapterTreeSha256,
        slot: system.adapterPackage },
    ],
  });
}

export function claudeLaunchUpdateAnchor(identity) {
  if (identity?.account == null) return null;
  return createHash('sha256').update(JSON.stringify({
    fixed: identity.fixed, account: identity.account,
    locations: identity.components.map(({ name, slot, owner }) => [name, slot, owner]),
  })).digest('hex');
}

export function createClaudeRuntime({ featureDir, coreDir = path.join(featureDir, "acp"), home = os.homedir(),
  env = process.env, diagnosticsRoot = null }) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof coreDir !== "string" || !path.isAbsolute(coreDir) ||
      typeof home !== "string" || !path.isAbsolute(home)) {
    throw new TypeError("Claude runtime needs absolute feature and home paths");
  }
  let files = { root: null, credential: path.join(home, '.claude/.credentials.json'),
    settings: path.join(home, '.claude/settings.json'), profile: path.join(home, '.claude.json'),
    configProfile: path.join(home, '.claude', '.claude.json') };
  let observedSystem = null;
  const startupLeases = new Set();
  const activeLeases = new Set();
  let verifiedUntil = 0;
  let sourceDigest = null;
  let customModelOption = null;
  let modelSelectionSettings = null;
  let accountIdentity = null;
  let updateIdentity = null;
  const cachedDigest = createDigestCache();
  let verificationJob = null;
  let verificationStage = null;

  // The proof is cached and takes time to make, but the owner can sign in to
  // another account or sign out at any moment. A proof is returned only while
  // the account it was made under is still the one in the owner's profile.
  async function verifyRuntime({ fresh = false } = {}) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const proof = await verifiedProof(fresh);
      if (proof.runtimeIdentityVerified !== true) return proof;
      const account = JSON.stringify(projectedAccount());
      if (JSON.stringify(projectedAccount(
        await readOwnerAccountIdentityFromProfiles(files.profile, files.configProfile))) === account) return proof;
      verifiedUntil = 0;
    }
    return { eligible: false, runtimeIdentityVerified: false, confinementVerified: false,
      adapterVersion: observedSystem?.adapterVersion ?? null, cliVersion: observedSystem?.cliVersion ?? null,
      verificationFailure: claudeRefreshDiagnostic("auth", "proof-failed"),
      reason: "The Claude sign-in changed while it was being verified. Refresh models to retry." };
  }

  async function verifiedProof(fresh) {
    // Fresh requests may share fresh work, never an ordinary cached check.
    // This avoids serializing simultaneous native authorization boundaries.
    while (verificationJob !== null) {
      const running = verificationJob;
      const proof = await running.promise;
      if (!fresh || running.fresh) return { ...proof };
    }
    if (!fresh && Date.now() < verifiedUntil) return availableProof();
    const job = { fresh, promise: verifyNow(fresh) };
    verificationJob = job;
    try { return await job.promise; }
    finally { if (verificationJob === job) verificationJob = null; }
  }

  async function verifyNow(fresh) {
    const hashFile = fresh ? digest : cachedDigest;
    let stageStarted = performance.now();
    verificationStage = "installation";
    function finishStage(reason) {
      recordRouteTiming(diagnosticsRoot, "claude-trusted-host", verificationStage,
        performance.now() - stageStarted, { reason });
    }
    function enterStage(stage) {
      finishStage("completed");
      verificationStage = stage;
      stageStarted = performance.now();
    }
    try {
      observedSystem = null;
      observedSystem = await inspectSystemClaude({ home, env });
      files = { ...observedSystem, credential: path.join(home, '.claude/.credentials.json'),
        settings: path.join(home, '.claude/settings.json'), profile: path.join(home, '.claude.json'),
        configProfile: path.join(home, '.claude', '.claude.json') };
      enterStage("settings");
      customModelOption = await readOwnerCustomModelOption(files.settings);
      modelSelectionSettings = await readOwnerModelSelectionSettings(files.settings);
      // The ordinary Desktop launcher leaves CLAUDE_CONFIG_DIR unset, so the
      // home profile is authoritative. The confined CLI points at its own
      // generated config directory, which must use that same account identity.
      accountIdentity = await readOwnerAccountIdentityFromProfiles(files.profile, files.configProfile);
      enterStage("credential");
      await exactFile(files.credential, null, { privateFile: true });
      enterStage("source");
      sourceDigest = await collectClaudeSourceIdentity({ featureDir, coreDir, hashFile });
      updateIdentity = await claudeUpdateIdentity(observedSystem, { home,
        config: { source: sourceDigest, customModelOption: projectedModelOption(), modelSelectionSettings },
        account: accountIdentity?.accountUuid ? projectedAccount() : null });
      enterStage("confinement");
      const { stdout } = await execFileAsync(files.bwrap, sandboxArgs(files,
        ["/bin/sh", "-c", "test -r /sandbox-home/.claude/.credentials.json && test ! -e /home && test -z \"$(ls -A /workspace)\" && if (printf blocked > /home/.acp-claude-write-proof) 2>/dev/null; then exit 1; else printf isolated; fi"]),
      { timeout: 5_000, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
      if (stdout !== "isolated") throw claudeVerificationError("invalid-response",
        "Claude namespace did not prove an empty, host-hidden workspace");
      enterStage("auth");
      await verifyConfinedClaudeLogin(files);
      verifiedUntil = Date.now() + 30_000;
      finishStage("completed");
      return availableProof();
    } catch (error) {
      const verificationFailure = claudeRefreshDiagnostic(verificationStage, error?.claudeRefreshReason ??
        (error?.killed === true || error?.code === "ETIMEDOUT" ? "timeout" :
          typeof error?.cmd === "string" ? "execution-failed" : "proof-failed"));
      finishStage(verificationFailure.reason);
      verifiedUntil = 0;
      sourceDigest = null;
      customModelOption = null;
      modelSelectionSettings = null;
      accountIdentity = null;
      updateIdentity = null;
      return { eligible: false, adapterVersion: observedSystem?.adapterVersion ?? null,
        cliVersion: observedSystem?.cliVersion ?? null,
        runtimeIdentityVerified: false, confinementVerified: false, verificationFailure,
        reason: typeof error?.cmd === "string" || error?.killed === true
          ? `Claude confinement check failed (${commandFailureCode(error)}). Refresh models to retry.`
          : error instanceof Error ? error.message : "Claude prerequisite verification failed" };
    } finally { verificationStage = null; }
  }

  const projectedModelOption = () => customModelOption == null ? null : {
    id: customModelOption.id, name: customModelOption.name, description: customModelOption.description };
  const projectedAccount = (identity = accountIdentity) => identity == null ? null : {
    userID: identity.userID, machineID: identity.machineID,
    accountUuid: identity.accountUuid, organizationUuid: identity.organizationUuid };

  function availableProof() {
    const runtimeRevision = createHash("sha256").update(JSON.stringify({
      role: "claude-readonly-contributor", system: systemClaudeIdentityDigest(observedSystem), source: sourceDigest,
      network: "unshared-claude-connect-v1",
      // The whole projected option, not only its id: a label swap must
      // invalidate an open selection too.
      customModelOption: projectedModelOption(),
      modelSelectionSettings,
      // The whole projected identity, not only its presence: an account
      // change must invalidate an open selection and a cached catalog too.
      accountIdentity: projectedAccount(),
    })).digest("hex");
    return { eligible: true, adapterVersion: observedSystem.adapterVersion, cliVersion: observedSystem.cliVersion,
      runtimeIdentityVerified: true, confinementVerified: true, runtimeRevision,
      systemIdentityDigest: systemClaudeIdentityDigest(observedSystem), updateIdentity };
  }

  async function createConfinedTransport({ childId = null, priorChildId = null, sessionHome: explicitSessionHome = null, targetMode = "read-only", target = EMPTY_TARGET,
    worktree = null, projectRoot = null, checkoutWriterProof = null, verifyCurrentCheckout = null,
    preparedInputs = null, diagnostics = null, toolNetworkDisabled = false } = {}) {
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_PROJECT_REQUIRED');
    const currentCheckout = targetMode === 'current-branch';
    const verifyDirect = async () => {
      if (!currentCheckout) return;
      if (typeof verifyCurrentCheckout !== 'function' ||
          JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(checkoutWriterProof))
        throw Error('CURRENT_CHECKOUT_AUTHORIZATION_CHANGED');
      currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
    };
    await verifyDirect();
    // Reuse the short positive runtime-verification window.
    // Launch-identity, credential, and mount checks below still run fresh.
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    await assertSystemAdapterTree(files, 'Claude');
    const observed = await Promise.all([files.node, files.adapter, files.cli, files.bwrap, files.socat].map(systemFileDigest));
    if (observed.some((digest, index) => digest !== [files.nodeSha256, files.adapterSha256, files.cliSha256,
      files.bwrapSha256, files.socatSha256][index]))
      throw new Error('Claude system installation changed; refresh models before starting a session');
    const module = await import(pathToFileURL(path.join(coreDir, "stdio-transport.mjs")).href);
    const { createProjectToolsTransport } = await import(pathToFileURL(path.join(coreDir, 'project-tools-transport.mjs')).href);
    const { startClaudeConnectProxy } = await import(pathToFileURL(path.join(featureDir,
      "host-claude-connect-proxy.mjs")).href);
    const bridgeRoot = await mkdtemp(path.join(os.tmpdir(), "codex-acp-claude-"));
    // The child's own usage home. For ephemeral launches it holds this
    // child's session artifact and nothing else, removed with the run. For
    // durable launches it is the per-child session home, retained for resume.
    let usageRoot = null;
    let durableSessionHome = null;
    let proxy;
    let transport;
    let startup;
    let ownerMcp = null;
    let settingsFile = null;
    let identityHome = null;
    try {
      durableSessionHome = explicitSessionHome != null
        ? (typeof explicitSessionHome === "string" && path.isAbsolute(explicitSessionHome)
            ? (await prepareClaudeSessionHomeAt(home, explicitSessionHome))
            : (() => { throw Error("CLAUDE_SESSION_HOME_INVALID"); })())
        : priorChildId != null
          ? (await prepareClaudeSessionHome(home, priorChildId))
          : childId == null ? null : (await prepareClaudeSessionHome(home, childId));
      if (durableSessionHome != null) {
        usageRoot = durableSessionHome;
      } else {
        usageRoot = await mkdtemp(path.join(os.tmpdir(), "codex-acp-usage-"));
        await mkdir(path.join(usageRoot, USAGE_PROJECTS_SUBDIR), { recursive: true, mode: 0o700 });
      }
      if (!toolNetworkDisabled && childId != null && typeof projectRoot === 'string' && path.isAbsolute(projectRoot)) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
          path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env: process.env,
          home,
          childId,
          route: 'claude-code',
          targetMode,
          target: projectRoot,
          bwrap: files.bwrap,
        });
      }
      if (modelSelectionSettings !== null) {
        settingsFile = path.join(bridgeRoot, "claude-settings.json");
        await writeFile(settingsFile, JSON.stringify(modelSelectionSettings), { mode: 0o600 });
      }
      if (accountIdentity !== null) {
        identityHome = path.join(bridgeRoot, "claude-home");
        await mkdir(path.join(identityHome, ".claude"), { recursive: true, mode: 0o700 });
        // The effective profile lives inside the config directory.
        await writeFile(path.join(identityHome, ".claude", ".claude.json"),
          JSON.stringify(accountIdentityProfile(accountIdentity)), { mode: 0o600 });
      }
      proxy = await startClaudeConnectProxy({ socketPath: path.join(bridgeRoot, "claude.sock") });
      await verifyDirect();
      const args = composeClaudeSandboxArgs(files, ["/bin/sh", "-c",
        `set -eu; /opt/claude-socat TCP-LISTEN:${PROXY_PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bridge/claude.sock >/dev/null 2>&1 & exec /opt/claude-adapter-node ${ADAPTER_IN_NS}`],
        { bridgeRoot, customModelOption, modelSettingsFile: settingsFile, identityHome,
          targetMode, target, worktree, projectRoot, checkoutWriterProof, usageRoot });
      transport = await createProjectToolsTransport(module.StdioJsonRpcTransport, {
        command: files.bwrap,
        args,
        cwd: files.root,
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        expectedExecutables: [files.bwrap],
        maxFrameBytes: CLAUDE_MAX_FRAME_BYTES,
      }, { enabled: true, diagnostics, ownerMcp, toolNetworkDisabled: toolNetworkDisabled && projectRoot !== null });
      startup = { transport, proxy, bridgeRoot, usageRoot, sessionHome: durableSessionHome, settingsFile, identityHome };
      startupLeases.add(startup);
      await transport.ready();
      await attestProjectMount(transport.identity?.pid, targetMode === 'isolated-worktree' || targetMode === 'current-branch' ? target : projectRoot,
        { writable: targetMode === 'isolated-worktree' || targetMode === 'current-branch',
          ...(targetMode === 'current-branch' ? { currentCheckout: checkoutWriterProof } : {}) });
      await verifyDirect();
      // A prepared-input dispatch must prove the guest namespace before the
      // session can use the staged bytes. The route fails closed when the
      // guest view cannot be proved, exactly as the other prepared routes do.
      if (preparedInputs) {
        const { attestPreparedInputView } = await import(pathToFileURL(path.join(featureDir, 'host-input-staging.mjs')).href);
        await attestPreparedInputView(transport.identity?.pid, target, preparedInputs);
      }
      const leased = attachClaudeCleanupLease(transport, proxy, bridgeRoot, usageRoot,
        durableSessionHome, [settingsFile, identityHome].filter((file) => file !== null));
      startupLeases.delete(startup);
      activeLeases.add(leased);
      const originalReap = leased.reap.bind(leased);
      leased.reap = async (...args) => {
        const result = await originalReap(...args);
        if (result?.status === "CONFIRMED_EMPTY") {
          activeLeases.delete(leased);
        }
        return result;
      };
      return { confined: true, ...(durableSessionHome ? { sessionHome: durableSessionHome } : {}), usageHome: usageRoot, transport: leased };
    } catch (error) {
      if (startup) await reapStartup(startup);
      else {
        try { await ownerMcp?.close(); } catch {}
        for (const file of [settingsFile, identityHome]) {
          if (file !== null) {
            try { await rm(file, { force: true, recursive: true }); } catch {}
          }
        }
        if (proxy) {
          const closed = await proxy.close();
          if (closed.socketRemoved) await rmdir(bridgeRoot);
        } else await rmdir(bridgeRoot);
      }
      if (usageRoot !== null && durableSessionHome === null) {
        try { await removeClaudeUsageRoot(usageRoot); } catch {}
      }
      throw error;
    }
  }

  async function reapStartup(startup) {
    let processClean = false;
    let networkClean = false;
    // The usage home holds the child's own transcript. The lease is kept
    // until its removal is confirmed, so a failed removal is retried by the
    // shutdown instead of leaving an untracked transcript behind.
    let usageClean = startup.usageRoot == null;
    try { processClean = (await startup.transport.reap()).status === "CONFIRMED_EMPTY"; } catch {}
    try {
      const closed = await startup.proxy.close();
      networkClean = closed.closed === true && closed.socketRemoved === true;
      if (closed.socketRemoved) {
        try {
          for (const file of [startup.settingsFile, startup.identityHome]) {
            if (typeof file === "string" && path.dirname(file) === startup.bridgeRoot) {
              await rm(file, { force: true, recursive: true });
            }
          }
          await rmdir(startup.bridgeRoot);
        } catch {}
      }
    } catch {}
    // The usage home goes with the run even when the startup never became a
    // lease, so a failed launch leaves no child artifact behind. A durable
    // per-child home is retained across the failed launch too.
    if (!usageClean) {
      if (typeof startup.sessionHome === "string" && startup.sessionHome === startup.usageRoot) {
        try {
          const durable = await lstat(startup.usageRoot);
          usageClean = durable.isDirectory() && !durable.isSymbolicLink();
        } catch { usageClean = false; }
      } else {
        try { await removeClaudeUsageRoot(startup.usageRoot); usageClean = true; } catch {}
      }
    }
    if (processClean && networkClean && usageClean) startupLeases.delete(startup);
  }

  async function shutdown() {
    await Promise.all([...startupLeases].map(reapStartup));
    await Promise.all([...activeLeases].map(async (transport) => {
      try { await transport.reap(); } catch {}
    }));
    return { confirmedEmpty: startupLeases.size === 0 && activeLeases.size === 0,
      pendingStartupCount: startupLeases.size, activeLeaseCount: activeLeases.size };
  }

  async function probeModelOptions({ createTransport = createConfinedTransport } = {}) {
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) throw new Error(proof.reason);
    const [{ AcpControlCore }, { ClaudeNotificationTransport }, { CLAUDE_CONNECT_AUTHORITIES }] =
      await Promise.all([
        import(pathToFileURL(path.join(coreDir, "core.mjs")).href),
        import(pathToFileURL(path.join(coreDir, "claude-notification-transport.mjs")).href),
        import(pathToFileURL(path.join(featureDir, "host-claude-connect-proxy.mjs")).href),
      ]);
    const launched = await createTransport();
    const core = new AcpControlCore({
      transport: new ClaudeNotificationTransport(launched.transport),
      connectionId: "claude-config-probe", coreInstanceId: "claude-config-probe",
      hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
      promptRequestTimeoutMs: 30_000,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) },
    });
    let job = null;
    let clean = false;
    try {
      await core.initialize();
      job = await core.createSession({ cwd: EMPTY_TARGET });
      const unclassified = unclassifiedClaudeControls(job);
      if (unclassified.length > 0) {
        throw new Error(`Claude ACP advertised unclassified session controls: ${unclassified.join(", ")}`);
      }
      const agentValue = selectRows(job).find((entry) => entry.id === "agent" &&
        entry.category === undefined)?.currentValue ?? null;
      const model = job.configSelections.find((entry) => entry.id === "model" &&
        entry.category === "model" && entry.type === "select");
      const mode = job.configSelections.find((entry) => entry.id === "mode" && entry.type === "select");
      if (!model || !mode?.options.some((option) => option.value === "default") ||
          model.options.length === 0 || model.options.length > 512) {
        throw new Error("Claude ACP did not advertise bounded model and read-only mode options");
      }
      job = await core.setConfigOption(job.jobId, mode.id, "default");
      const models = [];
      const selectionFailures = new Map();
      for (const choice of model.options) {
        const selection = await selectClaudeDiscoveryModel(core, job.jobId, model.id, choice.value);
        if (selection.selectionFailure) {
          selectionFailures.set(choice.value, selection.selectionFailure);
          continue;
        }
        job = selection.job;
        // The control set is rebuilt per model, so classify every time: an
        // unrecognized select here could be the effort control under another
        // name, and admitting the reserved no-effort option for it would grant
        // a level the owner never chose.
        const drifted = unclassifiedClaudeControls(job);
        if (drifted.length > 0) {
          throw new Error(`Claude ACP advertised unclassified session controls: ${drifted.join(", ")}`);
        }
        const currentAgent = selectRows(job).find((entry) => entry.id === "agent" &&
          entry.category === undefined)?.currentValue ?? null;
        if (currentAgent !== agentValue) throw new Error("Claude ACP changed the session agent during model discovery");
        const fast = claudeFastRow(job);
        if (fast != null && fast.currentValue !== "off") {
          throw new Error("Claude ACP offered a model with fast mode already enabled");
        }
        const effortRows = claudeEffortRows(job);
        if (effortRows.length > 1) {
          throw new Error("Claude ACP advertised more than one thought-level control");
        }
        const effort = effortRows[0] ?? null;
        if (!job.configSelections.some((entry) => entry.id === mode.id && entry.currentValue === "default")) {
          throw new Error("Claude ACP lost read-only mode while discovering models");
        }
        // A model the CLI offers without a thought-level selector keeps the
        // exact model-and-effort grant through one reserved option id; the
        // route never invents a level the model does not advertise.
        if (!effort) {
          models.push({ id: choice.value, label: choice.name,
            effortOptions: [{ id: CLAUDE_NO_EFFORT_OPTION_ID, label: "Not adjustable" }] });
          continue;
        }
        if (effort.options.length === 0 || effort.options.length > 32) {
          throw new Error("Claude ACP advertised an unbounded effort inventory");
        }
        if (effort.options.some((option) => option.value === CLAUDE_NO_EFFORT_OPTION_ID)) {
          throw new Error("Claude ACP advertised the reserved no-effort option id as a real level");
        }
        models.push({ id: choice.value, label: choice.name,
          effortOptions: effort.options.map((option) => ({ id: option.value, label: option.name })) });
      }
      if (models.length === 0) throw new Error("Claude ACP offered no model with an exact effort selector");
      const released = await core.release(job.jobId);
      core.shutdown();
      const cleanup = await launched.transport.reap();
      // A denied CONNECT is the confined proxy refusing an unpinned
      // authority, which is proof rather than failure: the CLI probes
      // non-essential endpoints (for example the MCP proxy) while it resolves
      // an owner-added custom model. What must hold is that every accepted
      // authority is one of the reviewed pins and the whole attempt stays
      // bounded.
      // Denials prove the proxy refusing an unpinned authority, so they are
      // not failures; they still carry a budget, and both counters must be
      // fully accounted for by name so an unrecorded accept or a deny path
      // that still splices cannot hide inside a total.
      const accepted = Object.entries(cleanup.networkAuthorities ?? {});
      const denied = Object.entries(cleanup.networkDeniedAuthorities ?? {});
      const total = (entries) => entries.reduce((sum, [, count]) => sum + count, 0);
      clean = released.released === true && cleanup.status === "CONFIRMED_EMPTY" &&
        claudeModelProbeNetworkWithinBudget(cleanup, model.options.length) &&
        total(accepted) === cleanup.networkAccepted &&
        total(denied) === cleanup.networkDenied &&
        accepted.length > 0 &&
        accepted.every(([authority]) => CLAUDE_CONNECT_AUTHORITIES.includes(authority));
      if (!clean) throw new Error("Claude ACP model probe cleanup unproven: " + JSON.stringify({
        wireReleased: released.released === true, processStatus: cleanup.status,
        remainingMembers: cleanup.remainingMembers, networkClosed: cleanup.networkClosed,
        networkDenied: cleanup.networkDenied, networkAccepted: cleanup.networkAccepted,
        networkTotal: cleanup.networkTotal,
        networkAuthorities: cleanup.networkAuthorities,
      }));
      return { modelOptions: models,
        availableModelCatalog: claudeDiscoveryModelCatalog(model.options, selectionFailures),
        modelDiscovery: { source: "acp-session-config", observedAt: new Date().toISOString(),
          restricted: modelSelectionSettings?.availableModels !== undefined ||
            modelSelectionSettings?.modelPicker?.replaceBuiltInOptions === true,
          connectCount: cleanup.networkAccepted,
          authorities: cleanup.networkAuthorities,
          deniedCount: cleanup.networkDenied,
          deniedAuthorities: cleanup.networkDeniedAuthorities ?? {},
          customModelOption: customModelOption?.id ?? null,
          billing: "unverified" },
        runtimeRevision: proof.runtimeRevision };
    } finally {
      if (!clean) {
        try { if (job) await core.release(job.jobId); } catch {}
        try { core.shutdown(); } catch {}
        await launched.transport.reap();
      }
    }
  }

  async function nativeRuntimeIdentity() {
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.eligible) throw Error('NATIVE_RUNTIME_UNAVAILABLE');
    return { runtimeRevision: proof.runtimeRevision, external: { adapter: files.root, cli: files.cli,
      node: files.node, bwrap: files.bwrap, socat: files.socat } };
  }

  // Trusted host and confinement use the same observed system installation.
  // The descriptor binds the launch entry points and our source, not a claim
  // that every dependency in the user's installation was hashed.
  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    const proof = await verifyRuntime({ fresh });
    if (proof?.eligible !== true) {
      return { ok: false, reason: proof?.reason ?? "Claude trusted-host runtime identity is unavailable",
        descriptor: null, verificationFailure: proof?.verificationFailure };
    }
    const system = observedSystem;
    if (!system || systemClaudeIdentityDigest(system) !== proof.systemIdentityDigest)
      return { ok: false, reason: 'Claude system installation changed; refresh models', descriptor: null,
        verificationFailure: claudeRefreshDiagnostic("descriptor", "runtime-identity-changed") };
    const adapterTreeDigest = system.adapterTreeSha256;
    // Telemetry stays on for the same served-catalog reason as the confined
    // sandbox; error reporting and autoupdate stay off.
    const launchEnv = { PATH: [...new Set([...(env.PATH ?? '').split(':').filter(path.isAbsolute),
      '/usr/bin', '/bin'])].join(':'), LANG: 'C.UTF-8', HOME: home,
      CLAUDE_CODE_EXECUTABLE: system.cli, DISABLE_AUTOUPDATER: '1',
      DISABLE_ERROR_REPORTING: '1', NO_COLOR: '1', XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.local/state') };
    // Retain each account/configuration under its own route digest. Otherwise
    // a probe of the same installation could replace the grant's evidence.
    const updateAnchor = claudeLaunchUpdateAnchor(proof.updateIdentity);
    return mintTrustedHostRuntimeDescriptor({ agentKind: 'claude-code', command: system.node,
      args: [system.adapter], cwd: home, cwdMode: 'workspace', env: launchEnv,
      executableSha256: system.nodeSha256, runtimeRevision: proof.runtimeRevision,
      updateIdentity: proof.updateIdentity, updateAnchor, updateSystem: system,
      dependencyClosureDigest: createHash('sha256').update(JSON.stringify({ sourceDigest, updateAnchor,
        // One route digest per observed revision. Settings outside the anchor
        // still move the revision, and a retained launch keeps its own evidence.
        runtimeRevision: proof.runtimeRevision, systemIdentityDigest: proof.systemIdentityDigest, adapterTreeDigest })).digest('hex') });
  }
  return Object.freeze({ verifyRuntime, createConfinedTransport,
    nativeRuntimeIdentity, trustedHostRuntimeDescriptor, trustedHostVerificationStage: () => verificationStage,
    resolveReadOnlyTarget: async () => EMPTY_TARGET,
    probeModelOptions, shutdown,
    prerequisite: Object.freeze({ adapterVersion: ADAPTER_VERSION, cliVersion: CLI_VERSION,
      adapterRoot: null }) });
}

import { prepareSessionHome, sessionHomeIdentity } from "./host-session-home.mjs";
import { projectReadOnlyMount, attestProjectMount, currentCheckoutMountArgs } from "./host-project-context.mjs";
import { beginHeldWriterScope, createWriterJobGateFacility, createWriterJobRegistry,
  readScopeGateBytes } from "./host-writer-scope.mjs";
import { bwrapBoundaryIndex } from "./host-bwrap-argv.mjs";
import { normalizeRuntimeUpdateIdentity, TRUSTED_HOST_LAUNCH_READY } from "./host-trusted-host-access.mjs";
import { hostRetainedRuntimeDigest, packageUpdateEvidence } from "./host-trusted-host-launch.mjs";
import { assertSystemAdapterTree, CODEX_CODE_MODE_HOST_NAME, inspectSystemCodex,
  systemCodexIdentityDigest } from './host-codex-system.mjs';
import { systemFileDigest, TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';
// System Codex ACP prerequisite and namespace launcher. No adapter
// or provider process starts during module import or candidate discovery.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
export const CODEX_RUNTIME_VERSIONS = TESTED_ACP_VERSIONS['codex-acp'];
export const CODEX_READ_ONLY_VERIFIED_INPUTS_SCHEMA = "codex-acp-read-only-verified-inputs-v1";
const CODEX_READ_ONLY_NETWORK_PROFILE = "isolated-codex-connect-v1";
const CODEX_READ_ONLY_AUTH_PROFILE = "system-cli";
const CODEX_READ_ONLY_CREDENTIAL_FILE = "private";
const CODEX_READ_ONLY_WORKSPACE_PROFILE = "empty-read-only-host-hidden-write-denied";
const RUNTIME_IDENTITY_SHA256_FIELDS = Object.freeze([
  "adapterSha256", "cliSha256", "nodeSha256", "bwrapSha256", "socatSha256",
  "packageSha256", "commandSha256", "sourceDigest",
]);
const RUNTIME_IDENTITY_LABEL_FIELDS = Object.freeze([
  "adapterVersion", "cliVersion", "nodeVersion", "networkProfile", "authProfile",
  "credentialFile", "workspaceProfile",
]);
const RUNTIME_IDENTITY_FIELDS = Object.freeze([
  ...RUNTIME_IDENTITY_LABEL_FIELDS, ...RUNTIME_IDENTITY_SHA256_FIELDS,
]);
const RUNTIME_IDENTITY_FIELD_KEYS = RUNTIME_IDENTITY_FIELDS.slice().sort().join("\0");
const SHA256 = /^[a-f0-9]{64}$/u;
const IDENTITY_LABEL = /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,127}$/u;
const ADAPTER_IN_NS = "/opt/codex-acp/node_modules/@agentclientprotocol/codex-acp/dist/index.js";
const CODEX_IN_NS = "/opt/system-codex";
const CODEX_HOME_IN_NS = "/sandbox-home/.codex";
const CODEX_PROJECT_DOC_MAX_BYTES = 64 * 1024;
// The child's own session artifact home, on the host and inside the sandbox.
// The host side is a per-launch scratch root; the in-namespace side is the
// subtree the codex CLI writes its rollout under.
const USAGE_SESSIONS_SUBDIR = ".codex/sessions";
const USAGE_SESSIONS_IN_NS = "/sandbox-home/.codex/sessions";
const PROXY_PORT = 38124;
const EMPTY_TARGET = "/workspace";
const TRUSTED_HOST_RUNTIME_DESCRIPTORS = new WeakSet();
const FEATURE_SOURCE_FILES = Object.freeze(["host-catalog-lease.mjs", "host-codex-runtime.mjs", "host-codex-system.mjs", "host-system-runtime.mjs", "host-session-home.mjs", "host-project-context.mjs",
  "host-codex-connect-proxy.mjs", "host-codex-adapter.mjs", "host-memory-access.mjs", "host-browser-access.mjs", "browser-playwright.json",
  "host-owner-mcp-config.mjs", "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs",
  "host-writer-scope.mjs", "host-scope-gate-actor.mjs", "journal-lock-holds.mjs", "host-route-timing.mjs", "child-task-store-v2.mjs",
  "child-task-store.mjs", "agent-failure-signals.mjs", "child-task-journal.mjs",
  "host-send-intent.mjs", "host-release-contracts.mjs",
  "host-writer-release-producer.mjs", "host-writer-release.mjs", "host-bwrap-argv.mjs",
  "host-assignment-trusted.mjs", "host-assignment-task-list-core.mjs", "host-assignment-lane.mjs",
  "host-assignment-mcp.mjs", "host-assignment-witness.mjs", "host-assignment-launch.mjs",
  "host-assignment-qwen-permission.mjs", "host-assignment-peer.mjs", "host-qwen-assignment.mjs",
  "host-assignment-registration.mjs", "host-council-continuity.mjs", "host-council-demand.mjs",
  "contract.v1.json", "council-adapters.mjs", "council-demand.mjs", "council-judgment.mjs", "council-obligations.mjs",
  "host-council-admission.mjs", "host-council-attempts.mjs", "host-council-policy.mjs", "host-council-routes.mjs", "host-council-integration.mjs",
  "host-resource-identity.mjs", "host-council-scheduler.mjs", "host-council-store.mjs", "host-resource-custody.mjs", "host-council-phase4.mjs",
  "host-workspace-trust.mjs", "host-evidence-policy.mjs", "host-council-brief-compat.mjs", "host-council-view.mjs",
  "host-council-compat.mjs", "host-council-observation.mjs",
  "host-council-production.mjs", "host-council-production-routes.mjs", "host-council-capture.mjs", "host-council-rollout.mjs",
  "host-candidate-observation.mjs", "host-council-task-state.mjs", "host-owner-decisions.mjs",
  "host-input-staging.mjs", "host-live-usage-companion.mjs", "host-trusted-host-access.mjs",
  "host-trusted-host-launch.mjs", "host-trusted-host-scopes.mjs", "host-usage-tokens.mjs",
  "host-agent-config.mjs", "host-complete-result.mjs", "host-council-defaults.mjs",
  "host-native-sessions.mjs", "host-output-inventory.mjs", "host-project-folder-launch.mjs",
  "host-project-folder.mjs", "host-reconciliation-progress.mjs", "host-recovery-policy.mjs",
]);
const SOURCE_CORE_FILES = Object.freeze(["core.mjs", "protocol-v1.mjs", "stdio-transport.mjs",
  'pi-tree-digest.mjs', 'project-tools.mjs', 'browser-broker.mjs', 'browser-cdp.mjs', 'browser-confinement.mjs', 'browser-proof.mjs', 'browser-playwright.mjs', 'browser-page.mjs', 'browser-playwright-child.mjs', 'project-tools-transport.mjs', 'project-tools-client.c', 'project-tools-provision.mjs', 'project-tools-bundle.mjs', 'project-search-worker.mjs', 'project-tools-policy.mjs', 'pi-project-tools.mjs', 'opencode-shell-broker.mjs',
  "codex-notification-transport.mjs", "bubblewrap-argv.mjs",
  "evidence.mjs", "muse-approval-policy.mjs", "schema-v1-validator.mjs",
  "verify-schema-pin.mjs", "schema/v1/meta.json", "schema/v1/schema.json",
  "claude-usage-limit-policy.mjs",
]);

export function codexSessionHomesRoot(home = os.homedir()) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw Error("CODEX_SESSION_HOME_INVALID");
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === "string" && explicit.trim().length) return path.join(explicit.trim(), "session-homes");
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === "string" && xdg.trim().length) return path.join(xdg.trim(), "codex-desktop/acp-child-tasks/session-homes");
    return path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes");
  };
}

const CODEX_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function codexSessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== "string" || !CODEX_CHILD_ID.test(childId)) throw Error("CODEX_SESSION_HOME_INVALID");
  const root = codexSessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error("CODEX_SESSION_HOME_INVALID");
  return resolved;
}


// The child's own session artifact home. A durable per-child home holds the
// codex rollout (CODEX_HOME=/sandbox-home/.codex, sessions under
// .codex/sessions) across reap; the ephemeral bridge root holds only the
// proxy sockets. Without a durable home (discovery) the per-launch scratch
// root is the usage home itself.
export async function prepareCodexSessionHome(home = os.homedir(), childId) {
  return prepareSessionHome(codexSessionHomesRoot(home), codexSessionHomePath(home, childId), [[".codex", "sessions"]], "CODEX_SESSION_HOME_INVALID");
}

export async function prepareCodexSessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(codexSessionHomesRoot(home), sessionHome, [[".codex", "sessions"]], "CODEX_SESSION_HOME_INVALID");
}

export async function removeCodexRunRoot(runRoot, { sessionHome = null } = {}) {
  if (typeof runRoot !== "string" || !path.isAbsolute(runRoot)) throw Error("CODEX_RUNROOT_INVALID");
  const info = await lstat(runRoot);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(runRoot) !== runRoot)
    throw Error("Codex cleanup is not quiescent");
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

function canonicalIdentity(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalIdentity).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalIdentity(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

// Pure encoding for a component set produced by the real verifier below.
// Exported only for deterministic composition tests; it does not inspect files
// and is not an authority by itself. The resulting digest is a snapshot of the
// checked inputs, not a claim that those files stay unchanged, that OS
// libraries are covered, or that admission or route health is granted.
export function codexReadOnlyVerifiedInputsIdentity(inputs) {
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs) ||
      Object.keys(inputs).sort().join("\0") !== RUNTIME_IDENTITY_FIELD_KEYS) {
    throw new TypeError("Codex read-only runtime identity needs exact components");
  }
  for (const key of RUNTIME_IDENTITY_SHA256_FIELDS) {
    if (typeof inputs[key] !== "string" || !SHA256.test(inputs[key])) {
      throw new TypeError(`Codex read-only runtime identity needs ${key}`);
    }
  }
  for (const key of RUNTIME_IDENTITY_LABEL_FIELDS) {
    if (typeof inputs[key] !== "string" || !IDENTITY_LABEL.test(inputs[key])) {
      throw new TypeError(`Codex read-only runtime identity needs ${key}`);
    }
  }
  const components = Object.freeze({
    agentKind: "codex-acp",
    scope: "read-only",
    ...inputs,
  });
  const digest = createHash("sha256")
    .update(CODEX_READ_ONLY_VERIFIED_INPUTS_SCHEMA + "\0" + canonicalIdentity(components))
    .digest("hex");
  return Object.freeze({ schema: CODEX_READ_ONLY_VERIFIED_INPUTS_SCHEMA, digest, components });
}

function codexRuntimeRevision(sourceDigest, systemIdentityDigest) {
  return createHash("sha256").update(JSON.stringify({
    role: "codex-readonly-contributor", systemIdentityDigest,
    source: sourceDigest, network: "isolated-codex-connect-v1",
  })).digest("hex");
}

export async function collectCodexReadOnlySourceIdentity({ featureDir, coreDir }) {
  const sourceHash = createHash("sha256");
  for (const [dir, names] of [[featureDir, FEATURE_SOURCE_FILES], [coreDir, SOURCE_CORE_FILES]]) {
    for (const name of names) sourceHash.update(name + "\0" + await digest(path.join(dir, name)) + "\0");
  }
  const sourceDigest = sourceHash.digest("hex");
  return { sourceDigest };
}

// Applied only to the verified pinned bundle, inside our existing namespace.
// Preserve vendor approval modes; replace only the per-turn sandbox policy
// that would otherwise try to create a forbidden nested user namespace.
export function codexExternalSandboxSource(source) {
  const legacy = "sandboxPolicy: addAdditionalDirectoriesToSandboxPolicy(agentMode.sandboxPolicy, additionalDirectories)";
  // 2.16.1 sends workspace roots separately and can use a permission
  // profile instead of a sandbox policy. Replace both selectors together.
  const current = "...agentMode?.sandboxPolicy && { sandboxPolicy: agentMode.sandboxPolicy },\n" +
    "      ...agentMode?.permissionProfileId && { permissions: agentMode.permissionProfileId }";
  // 2.17.0 publishes the same two selectors from the agent mode's own
  // permission-settings getter, so the receiver is `this` instead of a
  // parameter. The published shape is otherwise identical, and the workspace
  // roots the turn sends stay untouched.
  const own = "...this.sandboxPolicy && { sandboxPolicy: this.sandboxPolicy },\n" +
    "      ...this.permissionProfileId && { permissions: this.permissionProfileId }";
  const matches = [legacy, current, own].filter(anchor => source.includes(anchor));
  if (matches.length !== 1 || source.split(matches[0]).length !== 2)
    throw new Error("Codex external sandbox compatibility anchor differs");
  return source.replace(matches[0], 'sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" }');
}
// Observe production file operations without changing the vendor's approval
// policy. Current-checkout evidence must describe the runtime actually used.
export function codexCurrentCheckoutSource(source) {
  const changes = [
    ["file-change start", [
      "      status: toToolStatus(item.status),\n      result: diffs",
      "      status: toToolStatus(item.status),\n      ...fileChangeLocations(item.changes),\n      result: diffs",
    ], anchor => anchor.replace("      result: diffs", "      input: { nativeFileChanges: item.changes },\n      result: diffs")],
    ["file-change approval", ["      toolCallId: params.itemId,\n      title: FILE_CHANGE_TITLE,"],
      () => "      toolCallId: params.itemId,\n      input: { nativeFileChanges: item?.changes },\n      title: FILE_CHANGE_TITLE,"],
    ["shell command input", [
      "input: { command: action.command, cwd },",
      "...action.kind === \"execute\" ? { input: { command, cwd }, terminal: { cwd } } : {}",
    ], anchor => anchor.includes("action.command")
      ? "input: { command: stripShellPrefix(action.command), cwd },"
      : anchor.replace("input: { command, cwd }", "input: { command: stripShellPrefix(command), cwd }")],
  ];
  let result = codexExternalSandboxSource(source);
  for (const [label, anchors, replacement] of changes) {
    const matches = anchors.filter(anchor => result.includes(anchor));
    if (matches.length !== 1 || result.split(matches[0]).length !== 2) {
      const code = "CODEX_CURRENT_CHECKOUT_INPUT_ANCHOR_CHANGED";
      throw Object.assign(Error(`${code}: ${label}`), { code });
    }
    result = result.replace(matches[0], replacement(matches[0]));
  }
  return result;
}
async function removeCodexBridge(root) {
  for (const ownedFile of ["adapter.mjs", "config.toml"]) {
    await unlink(path.join(root, ownedFile)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  await rmdir(root);
}

// The child's own usage home holds only this child's session artifact. It is
// removed with the run, so the artifact never outlives the child that owns it
// and the owner's own Codex history is never a candidate.
async function removeCodexUsageRoot(root) {
  await rm(root, { recursive: true, force: false }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}

const digest = systemFileDigest;

async function exactFile(file, expectedDigest, { executable = false, privateFile = false } = {}) {
  const resolved = await realpath(file);
  if (resolved !== file) throw new Error("Codex ACP prerequisite is a symlink or moved: " + file);
  const info = await stat(file);
  if (!info.isFile() || (executable && (info.mode & 0o111) === 0) ||
      (privateFile && (info.mode & 0o077) !== 0)) {
    throw new Error("Codex ACP prerequisite file type or mode differs: " + file);
  }
  let sha256 = null;
  if (expectedDigest || executable) {
    sha256 = await digest(file);
    if (expectedDigest && sha256 !== expectedDigest) throw new Error("Codex ACP prerequisite digest differs: " + file);
  }
  return { file, sha256 };
}

export function resolveCodexDesktopAppRoot(featureDir, appRoot = null) {
  const stagedRoot = path.resolve(featureDir, "../../..");
  const stagedFeature = path.basename(path.dirname(featureDir)) === "features" &&
    path.basename(path.dirname(path.dirname(featureDir))) === ".codex-linux";
  if (appRoot !== null && stagedFeature && path.resolve(appRoot) !== stagedRoot)
    throw Error("CODEX_APP_ROOT_MISMATCH");
  return appRoot ?? stagedRoot;
}

export function isCodexTrustedHostRuntimeDescriptor(value) {
  return value !== null && typeof value === "object" &&
    TRUSTED_HOST_RUNTIME_DESCRIPTORS.has(value);
}

// Extract a stable, non-secret account digest from ~/.codex/auth.json so
// routine same-account OAuth token refreshes preserve the grant identity while
// account switches, missing credentials, symlinks or lax permissions fail closed.
function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function nonEmptyIdentity(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 512
    ? value.trim() : null;
}

// The CLI rewrites this file in place when it renews a token, so one read can
// find it missing, empty or half written. Wait briefly for a complete read that
// nothing changed meanwhile. Undefined means it never settled; an unsafe file is
// refused at once with null.
const ACCOUNT_READ_ATTEMPTS = 10, ACCOUNT_READ_DELAY_MS = 50;
async function readSettledAccount(auth) {
  const stamp = file => [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
  for (let attempt = 0; attempt < ACCOUNT_READ_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, ACCOUNT_READ_DELAY_MS));
    try {
      const file = await lstat(auth, { bigint: true });
      if (!file.isFile() || file.uid !== BigInt(process.getuid()) || (file.mode & 0o077n) !== 0n ||
          file.size > 256n * 1024n || await realpath(auth) !== auth) return null;
      const parsed = JSON.parse(await readFile(auth, 'utf8'));
      if (stamp(await lstat(auth, { bigint: true })) === stamp(file)) return parsed;
    } catch (error) {
      if (!(error instanceof SyntaxError) && error?.code !== 'ENOENT') return null;
    }
  }
  return undefined;
}

async function codexAccountDigest(auth) {
  const parsed = await readSettledAccount(auth);
  if (parsed === undefined) return undefined;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const tokens = parsed.tokens && typeof parsed.tokens === 'object' && !Array.isArray(parsed.tokens)
    ? parsed.tokens : null;
  if (tokens) {
    const jwt = decodeJwtPayload(tokens.id_token);
    const jwtAuth = jwt?.['https://api.openai.com/auth'];
    const authClaims = jwtAuth && typeof jwtAuth === 'object' && !Array.isArray(jwtAuth) ? jwtAuth : null;
    const accountId = nonEmptyIdentity(tokens.account_id) ?? nonEmptyIdentity(authClaims?.chatgpt_account_id);
    const userId = nonEmptyIdentity(authClaims?.chatgpt_user_id) ?? nonEmptyIdentity(jwt?.sub);
    if (accountId || userId) {
      return createHash('sha256').update(JSON.stringify({
        schema: 'codex-chatgpt-account-v1',
        ...(accountId ? { accountId } : {}),
        ...(userId ? { userId } : {}),
      })).digest('hex');
    }
  }
  const apiKey = nonEmptyIdentity(parsed.OPENAI_API_KEY);
  if (apiKey) {
    return createHash('sha256').update(JSON.stringify({
      schema: 'codex-apikey-account-v1',
      keyDigest: createHash('sha256').update(`codex-apikey-v1:${apiKey}`).digest('hex'),
    })).digest('hex');
  }
  return null;
}

const codexPackageEntries = system => [system.adapterPackage, system.adapter, system.command,
  system.cli, ...(system.codeModeHost ? [system.codeModeHost] : [])];

// One reading of the signed-in account and the package owners. A launch
// descriptor derives its launch anchor and its live-session evidence from the
// same reading, so a sign-in file that changes in between cannot split them.
// The account is undefined while unreadable; owners are null when unproven.
async function readCodexInstallation(system, home) {
  let auth = null, account = null, owners = null;
  try {
    auth = path.join(home, '.codex/auth.json');
    account = await codexAccountDigest(auth);
    if (account) owners = new Map(await Promise.all(codexPackageEntries(system).map(async entry => {
      const info = await lstat(entry);
      if (entry === system.adapterPackage ? !info.isDirectory() : !info.isFile())
        throw new Error('Codex installation changed');
      return [entry, info.uid];
    })));
  } catch { /* unproven */ }
  return { auth, account, owners };
}

// The CLI package owns its wrapper, native binary and optional Code Mode
// host. An update may replace these and the ACP package in their existing
// locations. Bind only a stable non-secret account digest, never volatile file
// stat metadata that changes on routine OAuth token refresh. Null cannot follow
// an update; undefined means the account could not be read at all.
function codexLaunchUpdateAnchor(system, { sourceDigest, installation }) {
  const version = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
  if (!version.test(system.cliVersion) || !version.test(system.adapterVersion) ||
      !SHA256.test(sourceDigest)) return null;
  const { auth, account: accountDigest, owners } = installation;
  if (!accountDigest) return accountDigest;
  if (owners === null) return null;
  try {
    const locations = codexPackageEntries(system).map(entry => [entry, owners.get(entry)]);
    return systemCodexIdentityDigest({
      sourceDigest, root: system.root, locations,
      node: system.node, nodeSha256: system.nodeSha256, nodeVersion: system.nodeVersion,
      bwrap: system.bwrap, bwrapSha256: system.bwrapSha256,
      socat: system.socat, socatSha256: system.socatSha256,
      profile: [auth, accountDigest],
    });
  } catch { return null; } // Missing evidence requires a fresh grant after drift.
}

// Evidence for a session already live on this installation: the same account
// digest and inputs as the launch anchor, with each package file named as a
// component. Null when any of it is missing, which continues nothing.
export async function codexUpdateIdentity(system, { home, sourceDigest, installation = null }) {
  if (!system || !SHA256.test(sourceDigest ?? "") || packageUpdateEvidence(system) === null) return null;
  try {
    const { auth, account, owners } = installation ?? await readCodexInstallation(system, home);
    if (!account || owners === null) return null;
    const files = [["adapter-package", system.adapterPackage, system.adapterTreeSha256],
      ["adapter", system.adapter, system.adapterSha256], ["cli", system.cli, system.cliSha256],
      ...(system.command === system.cli ? [] : [["command", system.command, system.commandSha256]]),
      ...(system.codeModeHost ? [["code-mode-host", system.codeModeHost, system.codeModeHostSha256]] : [])];
    const components = files.map(([name, file, sha256]) =>
      ({ name, path: file, slot: file, owner: owners.get(file), sha256 }));
    return normalizeRuntimeUpdateIdentity({ account, components,
      fixed: createHash('sha256').update(JSON.stringify({ sourceDigest, auth, root: system.root,
        node: system.node, nodeSha256: system.nodeSha256, nodeVersion: system.nodeVersion,
        bwrap: system.bwrap, bwrapSha256: system.bwrapSha256,
        socat: system.socat, socatSha256: system.socatSha256 })).digest('hex') });
  } catch { return null; }
}

// Project the observed system installation and adapter dependency tree into
// a host launch descriptor. Runtime files are still the user's installation.
export async function createObservedCodexTrustedHostRuntimeDescriptor({ proof, system, home, systemEnv }) {
  if (systemCodexIdentityDigest(system) !== proof.systemIdentityDigest) return null;
  const installation = await readCodexInstallation(system, home);
  const updateAnchor = codexLaunchUpdateAnchor(system, { sourceDigest: proof.sourceDigest, installation });
  // Minting without the account would look like a different launch and end
  // approvals for nothing. The registered route stays until the next refresh.
  if (updateAnchor === undefined) return null;
  const updateIdentity = updateAnchor === null ? null
    : await codexUpdateIdentity(system, { home, sourceDigest: proof.sourceDigest, installation });
  return codexDescriptor({ proof, files: { ...system, codex: system.cli }, home, systemEnv }, updateAnchor, updateIdentity);
}

export function createCodexTrustedHostRuntimeDescriptor(options = {}) {
  return codexDescriptor(options, null);
}

function codexDescriptor({ proof, files, home, systemEnv = process.env }, updateAnchor, updateIdentity = null) {
  if (!proof || proof.prerequisitesVerified !== true ||
      !SHA256.test(proof.sourceDigest ?? "") || !SHA256.test(proof.systemIdentityDigest ?? "") ||
      !SHA256.test(proof.runtimeRevision ?? "") ||
      typeof proof.adapterVersion !== "string" || !proof.adapterVersion ||
      typeof proof.cliVersion !== "string" || !proof.cliVersion ||
      !SHA256.test(proof.nodeSha256 ?? "") ||
      !files || typeof files !== "object" || !SHA256.test(files.adapterSha256 ?? "") ||
      !SHA256.test(files.cliSha256 ?? "") ||
      typeof home !== "string" || !path.isAbsolute(home) ||
      !["root", "node", "adapter", "codex"].every((key) =>
        typeof files[key] === "string" && path.isAbsolute(files[key]))) {
    return null;
  }
  const env = Object.freeze({
    PATH: [...new Set([...(systemEnv.PATH ?? '').split(':').filter(path.isAbsolute), '/usr/bin', '/bin'])].join(':'),
    LANG: "C.UTF-8",
    HOME: home,
    CODEX_PATH: files.codex,
    INITIAL_AGENT_MODE: "agent-full-access",
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
  });
  const args = Object.freeze([files.adapter]);
  const updatePackages = updateAnchor ? packageUpdateEvidence(files) : null;
  if (updateAnchor && updatePackages === null) return null;
  const observedDigest = createHash('sha256').update(JSON.stringify({ sourceDigest: proof.sourceDigest,
    systemIdentityDigest: proof.systemIdentityDigest, ...(updateAnchor ? { updateAnchor } : {}) })).digest('hex');
  const identity = Object.freeze({
    schemaVersion: 1,
    agentKind: "codex-acp",
    ...(updateAnchor ? { updateAnchor, updatePackages } : {}),
    ...(updateIdentity === null ? {} : { updateIdentity }),
    adapterVersion: proof.adapterVersion,
    cliVersion: proof.cliVersion,
    nodeVersion: proof.nodeVersion,
    runtimeRevision: proof.runtimeRevision,
    sourceDigest: proof.sourceDigest,
    command: files.node,
    executableSha256: proof.nodeSha256,
    args,
    cwd: files.root,
    env,
    dependencyClosureDigest: observedDigest,
    adapterSha256: files.adapterSha256,
    cliSha256: files.cliSha256,
    nodeSha256: proof.nodeSha256,
    runtimeBindingComplete: false,
    launchState: "ready",
    launchReason: TRUSTED_HOST_LAUNCH_READY,
  });
  const runtimeDigest = hostRetainedRuntimeDigest(identity);
  const descriptor = Object.freeze({ ...identity, runtimeDigest });
  TRUSTED_HOST_RUNTIME_DESCRIPTORS.add(descriptor);
  return descriptor;
}

function codexWorkspaceArgs({ targetMode = "read-only", target = EMPTY_TARGET,
  worktree = null, projectRoot = null, checkoutWriterProof = null, historyReadOnly = false } = {}) {
  // A history query needs only the wire cwd; it never mounts the checkout.
  if (historyReadOnly) return ["--tmpfs", EMPTY_TARGET, "--remount-ro", EMPTY_TARGET];
  if (targetMode === "read-only") return projectRoot ? projectReadOnlyMount(projectRoot)
    : ["--tmpfs", EMPTY_TARGET, "--remount-ro", EMPTY_TARGET];
  if (targetMode === "current-branch") return currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
  const refuse = (refusedPathClass, message) => {
    const error = new Error(message);
    error.code = "WRITE_TARGET_REFUSED";
    error.refusedPathClass = refusedPathClass;
    throw error;
  };
  if (targetMode !== "isolated-worktree") {
    refuse("unsupported-target-mode", "Codex ACP write target mode is not admitted");
  }
  if (worktree === null || typeof worktree !== "object" || Array.isArray(worktree) ||
      worktree.lifecycleState !== "active") {
    refuse("inactive-worktree-record", "Codex ACP write target record is not active");
  }
  if (typeof target !== "string" || !path.isAbsolute(target) ||
      typeof worktree.path !== "string" || target !== worktree.path) {
    refuse("outside-recorded-clone", "Codex ACP write target does not match the recorded clone");
  }
  return ["--bind", target, EMPTY_TARGET,
    "--ro-bind", path.join(target, ".git"), EMPTY_TARGET + "/.git"];
}

export function codexSandboxArgs(files, command, bridgeRoot = null, options = {}) {
  const args = [
    "--die-with-parent", "--unshare-user", "--disable-userns",
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--clearenv",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--dir", "/opt", ...codexWorkspaceArgs(options), "--dir", "/bridge",
    "--dir", "/sandbox-home", "--dir", "/sandbox-home/.codex", "--tmpfs", "/etc",
    "--ro-bind", "/usr", "/usr", "--ro-bind", "/bin", "/bin",
    "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--ro-bind", "/etc/ssl", "/etc/ssl", "--remount-ro", "/etc",
    "--dir", "/opt/codex-acp", "--ro-bind", path.join(files.root, "node_modules"), "/opt/codex-acp/node_modules",
    "--ro-bind", files.node, "/opt/codex-adapter-node",
    "--ro-bind", files.codex, CODEX_IN_NS,
    ...(files.codeModeHost ? ["--ro-bind", files.codeModeHost, path.join(path.dirname(CODEX_IN_NS), CODEX_CODE_MODE_HOST_NAME)] : []),
    "--ro-bind", files.socat, "/opt/codex-socat",
    ...(["isolated-worktree", "current-branch"].includes(options.targetMode) ? ["--dir", "/opt/bin", "--ro-bind", files.node, "/opt/bin/node"] : []),
    "--ro-bind", files.auth, "/sandbox-home/.codex/auth.json",
    "--setenv", "HOME", "/sandbox-home",
    "--setenv", "CODEX_HOME", CODEX_HOME_IN_NS,
    "--setenv", "CODEX_PATH", CODEX_IN_NS,
    "--setenv", "INITIAL_AGENT_MODE",
    options.historyReadOnly ? "read-only" :
    ["isolated-worktree", "current-branch"].includes(options.targetMode) ? "agent" : "read-only",
    "--setenv", "NO_BROWSER", "1",
    "--setenv", "PATH", ["isolated-worktree", "current-branch"].includes(options.targetMode) ? "/opt/bin:/usr/bin:/bin" : "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    ...(options.targetMode === "current-branch" ? ["--setenv", "GIT_OPTIONAL_LOCKS", "0"] : []),
    "--setenv", "NO_COLOR", "1",
    "--setenv", "HTTPS_PROXY", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "https_proxy", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "HTTP_PROXY", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "http_proxy", `http://127.0.0.1:${PROXY_PORT}`,
    "--setenv", "NO_PROXY", "", "--setenv", "no_proxy", "",
    "--chdir", EMPTY_TARGET, "--", ...command,
  ];
  if (bridgeRoot) args.splice(args.indexOf("--chdir"), 0, "--ro-bind", bridgeRoot, "/bridge",
    "--ro-bind", path.join(bridgeRoot, "adapter.mjs"), ADAPTER_IN_NS,
    "--ro-bind", path.join(bridgeRoot, "config.toml"), path.join(CODEX_HOME_IN_NS, "config.toml"));
  // The child's own session artifact home. Only the sessions subtree is
  // bound, so the credential stays a read-only bind of the owner's file, the
  // workspace mount is unchanged, and the host sees nothing but this child's
  // own rollout.
  if (options.usageRoot) args.splice(args.indexOf("--chdir"), 0,
    options.historyReadOnly ? "--ro-bind" : "--bind",
    path.join(options.usageRoot, USAGE_SESSIONS_SUBDIR), USAGE_SESSIONS_IN_NS);
  return args;
}

function processGroupGone(identity) {
  try { process.kill(-identity.processGroupId, 0); return false; }
  catch (error) { return error?.code === "ESRCH"; }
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

export function attachCodexCleanupLease(transport, proxy, bridgeRoot, usageRoot = null, sessionHome = null) {
  const identity = transport?.identity;
  if (typeof transport?.reap !== "function" || typeof proxy?.close !== "function" ||
      !Number.isSafeInteger(identity?.processGroupId) || identity.processGroupId <= 1) {
    throw new TypeError("Codex ACP cleanup requires exact transport and proxy identities");
  }
  const originalReap = transport.reap.bind(transport);
  if (typeof transport.close === "function") {
    const originalClose = transport.close.bind(transport);
    transport.close = (...args) => {
      // Closing stdin can let the child exit before reap starts. Stop the
      // tunnel synchronously first, while its process identity is still live.
      try { void Promise.resolve(proxy.close()).catch(() => {}); } catch { /* reap reports an unconfirmed close */ }
      return originalClose(...args);
    };
  }
  // ACP 2.2.2's supervisor uses 2s EOF, 5s termination and 1s drain
  // windows. Let that orderly shutdown finish before our outer reaper acts.
  const reapOptions = options => ({ exitGraceMs: 10_000, ...options });
  let processResult = null;
  let bridgeRemoved = false;
  let usageRemoved = usageRoot === null;
  let confirmed = null;
  let inFlight = null;
  transport.reap = async (options) => {
    if (confirmed) return confirmed;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      // Stop forwarding before reap retires the process identity used by the
      // qualification meter. Late TLS data must not become an authority fault.
      let networkResult;
      try { networkResult = await proxy.close(); }
      catch { networkResult = { ...proxy.snapshot(), closed: false, socketRemoved: false }; }
      if (!processResult) {
        try { processResult = await originalReap(reapOptions(options)); }
        catch (error) { processResult = { status: "UNPROVEN", processErrorCode: error?.code ?? "REAP_FAILED" }; }
      } else if (processResult.status !== "CONFIRMED_EMPTY") {
        if (processGroupGone(identity)) {
          processResult = { ...processResult, status: "CONFIRMED_EMPTY", remainingMembers: 0,
            passiveReconciliation: true };
        } else if (await originalLeaderStillOwned(identity)) {
          try { processResult = await originalReap(reapOptions(options)); }
          catch (error) { processResult = { status: "UNPROVEN", remainingMembers: null,
            processErrorCode: error?.code ?? "REAP_FAILED" }; }
        }
      }
      if (networkResult.socketRemoved && !bridgeRemoved) {
        try { await removeCodexBridge(bridgeRoot); bridgeRemoved = true; } catch {}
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
        try { await removeCodexUsageRoot(usageRoot); usageRemoved = true; } catch {}
      }
      const status = processResult.status === "CONFIRMED_EMPTY" && networkResult.closed &&
        bridgeRemoved && (usageRemoved || sessionHomeRetained) ? "CONFIRMED_EMPTY" : "UNPROVEN";
      const result = { ...processResult, status,
        bridgeRootRemoved: bridgeRemoved, usageRootRemoved: usageRemoved,
        runRootRemoved: bridgeRemoved && (usageRemoved || sessionHomeRetained),
        sessionHomeRetained, ...(sessionHome ? { sessionHome } : {}),
        credentialRemoved: processResult.status === 'CONFIRMED_EMPTY',
        providerEgress: { closed: networkResult.closed === true, socketRemoved: networkResult.socketRemoved === true },
        networkClosed: networkResult.closed === true,
        networkAccepted: networkResult.accepted ?? null,
        networkDenied: networkResult.denied ?? null,
        networkTotal: networkResult.total ?? null,
        networkAuthorities: networkResult.acceptedByAuthority ?? {},
        networkDeniedAuthorities: networkResult.deniedByAuthority ?? {},
        ...(status === "UNPROVEN" ? { processIdentity: identity,
          bridgeSocketPath: path.join(bridgeRoot, "codex.sock") } : {}) };
      if (status === "CONFIRMED_EMPTY") confirmed = result;
      return result;
    })();
    try { return await inFlight; } finally { inFlight = null; }
  };
  return transport;
}

export function createCodexRuntime({ featureDir, coreDir = path.join(featureDir, "acp"),
  home = os.homedir(), env = process.env, writerScopeRootDir = null,
  writerScopeHelperPath = null, appRoot = null } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof coreDir !== "string" || !path.isAbsolute(coreDir) ||
      typeof home !== "string" || !path.isAbsolute(home) ||
      !env || typeof env !== "object" || Array.isArray(env) ||
      (writerScopeRootDir !== null && (typeof writerScopeRootDir !== "string" ||
        !path.isAbsolute(writerScopeRootDir) || path.normalize(writerScopeRootDir) !== writerScopeRootDir)) ||
      (writerScopeHelperPath !== null && (typeof writerScopeHelperPath !== "string" ||
        !path.isAbsolute(writerScopeHelperPath) || path.normalize(writerScopeHelperPath) !== writerScopeHelperPath))) {
    throw new TypeError("Codex ACP runtime requires absolute paths and an environment");
  }
  let files = { auth: path.join(home, '.codex/auth.json') };
  let observedSystem = null;
  const startupLeases = new Set();
  const activeLeases = new Set();
  let verifiedUntil = 0;
  let verified = null;
  let sourceDigest = null;
  let verificationJob = null;

  function availableProof() {
    if (verified === null) throw new Error("Codex runtime identity is unavailable");
    const runtimeRevision = codexRuntimeRevision(verified.sourceDigest, verified.systemIdentityDigest);
    return Object.freeze({ prerequisitesVerified: true, adapterVersion: verified.adapterVersion,
      cliVersion: verified.cliVersion, nodeVersion: verified.nodeVersion,
      nodeSha256: verified.nodeSha256, systemIdentityDigest: verified.systemIdentityDigest,
      runtimeIdentityVerified: true,
      confinementVerified: true, runtimeRevision, sourceDigest: verified.sourceDigest,
      cliSha256: verified.cliSha256, verifiedReadOnlyInputsIdentity: verified.inputsIdentity });
  }

  async function verifyRuntime({ fresh = false } = {}) {
    // Fresh requests may share an already-running fresh probe, never an
    // earlier non-fresh probe whose observation pre-dated the refresh request.
    while (verificationJob !== null) {
      const running = verificationJob;
      const proof = await running.promise;
      if (!fresh || running.fresh) return proof?.prerequisitesVerified ? Object.freeze({ ...proof }) : { ...proof };
    }
    if (!fresh && Date.now() < verifiedUntil) return availableProof();
    const job = { fresh, promise: probeRuntime() };
    verificationJob = job;
    try {
      return await job.promise;
    } finally {
      if (verificationJob === job) verificationJob = null;
    }
  }

  async function probeRuntime() {
    let failureStage = "runtime";
    try {
      observedSystem = null;
      observedSystem = await inspectSystemCodex({ home, env });
      files = { ...observedSystem, codex: observedSystem.cli, auth: path.join(home, '.codex/auth.json') };
      failureStage = "login";
      await exactFile(files.auth, null, { privateFile: true });
      failureStage = "source";
      const observedSourceDigest = (await collectCodexReadOnlySourceIdentity({ featureDir, coreDir })).sourceDigest;
      failureStage = "confinement";
      const { stdout } = await execFileAsync(files.bwrap, codexSandboxArgs(files,
        ["/bin/sh", "-c", "test -r /sandbox-home/.codex/auth.json && test ! -e /home && test -z \"$(ls -A /workspace)\" && if (printf denied >/home/.codex-acp-write) 2>/dev/null; then exit 1; else printf isolated; fi"]),
      { timeout: 5_000, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
      if (stdout !== "isolated") throw new Error("Codex ACP namespace did not prove host-hidden empty workspace");
      failureStage = "login";
      await execFileAsync(files.bwrap, codexSandboxArgs(files,
        [CODEX_IN_NS, "login", "status"]),
      { timeout: 8_000, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } });
      failureStage = "runtime";
      const inputsIdentity = codexReadOnlyVerifiedInputsIdentity({
        adapterVersion: observedSystem.adapterVersion,
        adapterSha256: observedSystem.adapterSha256,
        cliVersion: observedSystem.cliVersion,
        cliSha256: observedSystem.cliSha256,
        nodeVersion: observedSystem.nodeVersion,
        nodeSha256: observedSystem.nodeSha256,
        bwrapSha256: observedSystem.bwrapSha256,
        socatSha256: observedSystem.socatSha256,
        packageSha256: observedSystem.packageSha256,
        commandSha256: observedSystem.commandSha256,
        sourceDigest: observedSourceDigest,
        networkProfile: CODEX_READ_ONLY_NETWORK_PROFILE,
        authProfile: CODEX_READ_ONLY_AUTH_PROFILE,
        credentialFile: CODEX_READ_ONLY_CREDENTIAL_FILE,
        workspaceProfile: CODEX_READ_ONLY_WORKSPACE_PROFILE,
      });
      verified = { adapterVersion: observedSystem.adapterVersion, cliVersion: observedSystem.cliVersion,
        nodeVersion: observedSystem.nodeVersion, nodeSha256: observedSystem.nodeSha256,
        cliSha256: observedSystem.cliSha256, sourceDigest: observedSourceDigest,
        systemIdentityDigest: systemCodexIdentityDigest(observedSystem), inputsIdentity };
      sourceDigest = observedSourceDigest;
      verifiedUntil = Date.now() + 30_000;
      return availableProof();
    } catch (error) {
      verifiedUntil = 0; verified = null; sourceDigest = null;
      return { prerequisitesVerified: false, adapterVersion: observedSystem?.adapterVersion ?? null,
        cliVersion: observedSystem?.cliVersion ?? null, runtimeIdentityVerified: false, confinementVerified: false,
        failureStage,
        reason: error instanceof Error ? error.message : "Codex ACP prerequisite check failed" };
    }
  }

  async function verifiedReadOnlyInputsIdentity() {
    // No caller-supplied proof or digest is accepted; this always re-runs the
    // real verifier before returning the composite identity.
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.prerequisitesVerified || !proof.verifiedReadOnlyInputsIdentity) {
      throw new Error(proof.reason ?? "Codex verified read-only inputs are unavailable");
    }
    return proof.verifiedReadOnlyInputsIdentity;
  }

  async function createConfinedTransport({ targetMode = "read-only", target = EMPTY_TARGET,
    worktree = null, projectRoot = null, checkoutWriterProof = null, verifyCurrentCheckout = null,
    childId = null, priorChildId = null, sessionHome: explicitSessionHome = null, preparedInputs = null,
    diagnostics = null, parentTaskId = null, writerScopeAuthority = null, toolNetworkDisabled = false,
    historyReadOnly = false, sessionHomeChildId = null, sessionHomeIdentity: expectedSessionHomeIdentity = null } = {}) {
    if (diagnostics !== null && projectRoot === null)
      throw Error('ACP_DIAGNOSTICS_TRANSPORT_UNAVAILABLE');
    // A history query mounts exactly one already-verified recorded home,
    // read-only. It must never create that home: an absent or changed home
    // is unavailable, not a new empty history. Verification runs before any
    // runtime or bridge work so a missing home cannot be created by it.
    let verifiedHistoryHome = null;
    if (historyReadOnly) {
      if (typeof explicitSessionHome !== "string" || !path.isAbsolute(explicitSessionHome) ||
          typeof sessionHomeChildId !== "string" ||
          typeof expectedSessionHomeIdentity !== "string" ||
          !/^[0-9]+:[0-9]+$/u.test(expectedSessionHomeIdentity) ||
          explicitSessionHome !== codexSessionHomePath(home, sessionHomeChildId)) {
        throw Error("CODEX_SESSION_HOME_INVALID");
      }
      const homesRoot = codexSessionHomesRoot(home);
      if (await sessionHomeIdentity(homesRoot, explicitSessionHome) !== expectedSessionHomeIdentity) {
        throw Object.assign(Error("SESSION_HOME_CHANGED"), { code: "SESSION_HOME_CHANGED" });
      }
      verifiedHistoryHome = explicitSessionHome;
    } else if (sessionHomeChildId !== null || expectedSessionHomeIdentity !== null) {
      throw Error("CODEX_SESSION_HOME_INVALID");
    }
    const currentCheckout = targetMode === 'current-branch' && !historyReadOnly;
    const verifyDirect = async () => {
      if (!currentCheckout) return;
      if (typeof verifyCurrentCheckout !== 'function' ||
          JSON.stringify(await verifyCurrentCheckout()) !== JSON.stringify(checkoutWriterProof))
        throw Error('CURRENT_CHECKOUT_AUTHORIZATION_CHANGED');
      currentCheckoutMountArgs({ target, projectRoot, checkoutWriterProof });
    };
    await verifyDirect();
    const writerScopeRequired = !historyReadOnly && targetMode === 'isolated-worktree' && writerScopeRootDir !== null;
    if (writerScopeAuthority !== null && !writerScopeRequired)
      throw Error('ACP_WRITER_SCOPE_ROOT_UNAVAILABLE');
    if (writerScopeRequired &&
        (writerScopeAuthority?.schema !== 1 ||
          typeof writerScopeAuthority?.generationId !== 'string' ||
          !/^grant_[A-Za-z0-9_-]{1,96}$/u.test(writerScopeAuthority.generationId) ||
          typeof writerScopeAuthority?.isCurrent !== 'function' ||
          typeof childId !== 'string' || typeof parentTaskId !== 'string')) {
      throw Error('ACP_WRITER_SCOPE_AUTHORITY_REQUIRED');
    }
    const writerScopeHelper = writerScopeRequired
      ? writerScopeHelperPath ?? path.join(featureDir, 'host-scope-gate') : null;
    const writerScopeHelperBytes = writerScopeHelper === null
      ? null : await readScopeGateBytes(writerScopeHelper);
    const writerScopeHelperSha256 = writerScopeHelperBytes === null
      ? null : createHash('sha256').update(writerScopeHelperBytes).digest('hex');
    // Served proofs are fresh or at most 30s old; reuse the window instead of
    // re-verifying per launch. Adapter-digest, bridge, and transport-identity
    // checks below still run fresh per launch.
    const proof = await verifyRuntime();
    if (!proof.prerequisitesVerified) throw new Error(proof.reason);
    const [{ StdioJsonRpcTransport }, { startCodexConnectProxy }] = await Promise.all([
      import(pathToFileURL(path.join(coreDir, "stdio-transport.mjs")).href),
      import(pathToFileURL(path.join(featureDir, "host-codex-connect-proxy.mjs")).href),
    ]);
    const bridgeRoot = await mkdtemp(path.join(os.tmpdir(), "codex-acp-codex-"));
    // The child's own usage home. For ephemeral launches it holds this
    // child's session artifact and nothing else, removed with the run. For
    // durable launches it is the per-child session home, retained for resume.
    let usageRoot = null;
    let durableSessionHome = null;
    let proxy;
    let transport;
    let ownerMcp = null;
    let startup;
    let writerScopeController = null;
    let writerJobGate = null;
    let writerJobRegistry = null;
    try {
      writerJobGate = writerScopeRequired
        ? await createWriterJobGateFacility({
          helperPath: writerScopeHelper,
          expectedSha256: writerScopeHelperSha256,
        })
        : null;
      // Durable per-child home becomes the usage home. Launches without a
      // childId (discovery) stay ephemeral; resume reuses priorChildId home.
      // A history query reuses its verified home exactly and creates none.
      durableSessionHome = historyReadOnly ? verifiedHistoryHome
        : explicitSessionHome != null
        ? (typeof explicitSessionHome === "string" && path.isAbsolute(explicitSessionHome)
            ? (await prepareCodexSessionHomeAt(home, explicitSessionHome))
            : (() => { throw Error("CODEX_SESSION_HOME_INVALID"); })())
        : priorChildId != null
          ? (await prepareCodexSessionHome(home, priorChildId))
          : childId == null ? null : (await prepareCodexSessionHome(home, childId));
      if (durableSessionHome != null) {
        usageRoot = durableSessionHome;
      } else {
        usageRoot = await mkdtemp(path.join(os.tmpdir(), "codex-acp-usage-"));
        await mkdir(path.join(usageRoot, USAGE_SESSIONS_SUBDIR), { recursive: true, mode: 0o700 });
      }
      const source = await readFile(files.adapter, "utf8");
      await assertSystemAdapterTree(files, 'Codex');
      if (createHash("sha256").update(source).digest("hex") !== files.adapterSha256 ||
          await systemFileDigest(files.node) !== files.nodeSha256 ||
          await systemFileDigest(files.codex) !== files.cliSha256 ||
          (files.codeModeHost && await systemFileDigest(files.codeModeHost) !== files.codeModeHostSha256) ||
          await systemFileDigest(files.bwrap) !== files.bwrapSha256 ||
          await systemFileDigest(files.socat) !== files.socatSha256) {
        throw new Error("Codex adapter changed before compatibility preparation");
      }
      const prepared = currentCheckout ? codexCurrentCheckoutSource(source) : codexExternalSandboxSource(source);
      await writeFile(path.join(bridgeRoot, "adapter.mjs"), prepared,
        { mode: 0o400, flag: "wx" });
      // Preserve the isolated config boundary while admitting larger project instructions.
      await writeFile(path.join(bridgeRoot, "config.toml"),
        `project_doc_max_bytes = ${CODEX_PROJECT_DOC_MAX_BYTES}\n`, { mode: 0o400, flag: "wx" });
      if (!historyReadOnly && !toolNetworkDisabled && childId !== null) {
        const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(
          path.join(featureDir, 'host-owner-mcp-broker.mjs')).href);
        ownerMcp = await prepareOwnerMcpFromConfig({
          env,
          home,
          childId,
          targetMode,
          target: projectRoot,
          bwrap: files.bwrap,
        });
      }
      proxy = await startCodexConnectProxy({ socketPath: path.join(bridgeRoot, "codex.sock") });
      await verifyDirect();
      if (writerScopeRequired) {
        writerJobRegistry = createWriterJobRegistry({
          rootDir: writerScopeRootDir,
          childId,
          parentTaskId,
        });
      }
      const adapterCommand = ["/bin/sh", "-c",
        `set -eu; /opt/codex-socat TCP-LISTEN:${PROXY_PORT},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/bridge/codex.sock >/dev/null 2>&1 & exec /opt/codex-adapter-node ${ADAPTER_IN_NS}`];
      const sandboxCommand = writerScopeRequired
        ? ["/opt/acp-writer-scope-gate", ...adapterCommand] : adapterCommand;
      const args = codexSandboxArgs(files, sandboxCommand, bridgeRoot,
        { targetMode, target, worktree, projectRoot, checkoutWriterProof, usageRoot, historyReadOnly });
      if (writerScopeRequired)
        args.splice(bwrapBoundaryIndex(args), 0, '--ro-bind', writerScopeHelper, '/opt/acp-writer-scope-gate');
      const { createProjectToolsTransport } = await import(pathToFileURL(path.join(coreDir, 'project-tools-transport.mjs')).href);
      transport = await createProjectToolsTransport(StdioJsonRpcTransport, {
        command: files.bwrap,
        args,
        cwd: files.root,
        env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        expectedExecutables: [files.bwrap], maxFrameBytes: 1024 * 1024,
        ...(writerScopeRequired ? { captureBubblewrapInfo: true, observeScopeGate: true } : {}),
      }, { enabled: true, diagnostics, ownerMcp, writerJobRegistry, writerJobGate, toolNetworkDisabled: toolNetworkDisabled && projectRoot !== null });
      startup = { transport, proxy, bridgeRoot, usageRoot, sessionHome: durableSessionHome };
      startupLeases.add(startup);
      await transport.ready();
      if (!historyReadOnly) {
        await attestProjectMount(transport.identity?.pid, targetMode === 'isolated-worktree' || targetMode === 'current-branch' ? target : projectRoot,
          { writable: targetMode === 'isolated-worktree' || targetMode === 'current-branch',
            ...(targetMode === 'current-branch' ? { currentCheckout: checkoutWriterProof } : {}) });
      }
      await verifyDirect();
      if(preparedInputs) {
        const {attestPreparedInputView}=await import(pathToFileURL(path.join(featureDir,'host-input-staging.mjs')).href);
        await attestPreparedInputView(transport.identity?.pid,target,preparedInputs);
      }
      if (writerScopeRequired) {
        writerScopeController = await beginHeldWriterScope({
          transport,
          rootDir: writerScopeRootDir,
          childId,
          creatorChildId: worktree?.creatorChildId ?? childId,
          parentTaskId,
          ownerEpoch: worktree?.ownerEpoch ?? 1,
          targetMode,
          targetPath: target,
          worktree,
          grantGenerationId: writerScopeAuthority.generationId,
          controllerGeneration: writerScopeAuthority.generationId,
          isCurrent: writerScopeAuthority.isCurrent,
          helperPath: writerScopeHelper,
          helperSha256: writerScopeHelperSha256,
          jobRegistry: writerJobRegistry,
        });
      }
      const leased = attachCodexCleanupLease(transport, proxy, bridgeRoot, usageRoot, durableSessionHome);
      startupLeases.delete(startup);
      activeLeases.add(leased);
      const originalReap = leased.reap.bind(leased);
      leased.reap = async (...args) => {
        try {
          if (writerScopeController !== null) {
            try { await writerScopeController.retire(); } catch {}
          }
          const result = await originalReap(...args);
          writerJobRegistry?.close();
          if (writerScopeController !== null) {
            try { result.writerScopeLifecycle = await writerScopeController.observe(); } catch {}
          }
          if (result?.status === "CONFIRMED_EMPTY") activeLeases.delete(leased);
          return result;
        } finally {
          await writerJobGate?.close();
        }
      };
      return { confined: true, transport: leased,
        ...(writerScopeController === null ? {} : { writerScopeController }),
        ...(writerJobRegistry === null ? {} : { writerJobRegistry }),
        sandboxPolicy: "externalSandbox", sandboxNetworkAccess: "restricted",
        ...(durableSessionHome ? { sessionHome: durableSessionHome } : {}),
        // The child's own sandbox home on the host. It is the only place the
        // host may look for this child's Codex session artifact. For ephemeral
        // launches it is removed with the run; for durable launches it is the
        // retained per-child home for session/resume.
        usageHome: usageRoot,
        runtimeRevision: proof.runtimeRevision };
    } catch (error) {
      try { await writerScopeController?.retire?.(); } catch {}
      try { writerJobRegistry?.close(); } catch {}
      try { await writerJobGate?.close(); } catch {}
      if (startup) await reapStartup(startup);
      else if (proxy) {
        const closed = await proxy.close();
        if (closed.socketRemoved) await removeCodexBridge(bridgeRoot);
      } else await removeCodexBridge(bridgeRoot);
      if (!startup && ownerMcp !== null) {
        try { await ownerMcp.close(); } catch {}
      }
      if (usageRoot !== null && durableSessionHome === null) {
        try { await removeCodexUsageRoot(usageRoot); } catch {}
      }
      throw error;
    }
  }

  async function reapStartup(startup) {
    let processClean = false;
    let networkClean = false;
    let bridgeClean = false;
    let usageClean = startup.usageRoot === null;
    try { processClean = (await startup.transport.reap()).status === "CONFIRMED_EMPTY"; } catch {}
    try {
      const closed = await startup.proxy.close();
      networkClean = closed.closed === true && closed.socketRemoved === true;
      if (closed.socketRemoved) {
        try { await removeCodexBridge(startup.bridgeRoot); bridgeClean = true; } catch {}
      }
    } catch {}
    if (!usageClean) {
      // A durable per-child home is retained across the failed launch too.
      if (typeof startup.sessionHome === "string" && startup.sessionHome === startup.usageRoot) {
        try {
          const durable = await lstat(startup.usageRoot);
          usageClean = durable.isDirectory() && !durable.isSymbolicLink();
        } catch { usageClean = false; }
      } else {
        try { await removeCodexUsageRoot(startup.usageRoot); usageClean = true; } catch {}
      }
    }
    if (processClean && networkClean && bridgeClean && usageClean) startupLeases.delete(startup);
  }

  async function shutdown() {
    await Promise.all([...startupLeases].map(reapStartup));
    await Promise.all([...activeLeases].map(async (transport) => {
      try { await transport.reap(); } catch {}
    }));
    return { confirmedEmpty: startupLeases.size === 0 && activeLeases.size === 0,
      pendingStartupCount: startupLeases.size, activeLeaseCount: activeLeases.size };
  }

  async function nativeRuntimeIdentity() {
    const proof = await verifyRuntime({ fresh: true });
    if (!proof.prerequisitesVerified) throw Error('NATIVE_RUNTIME_UNAVAILABLE');
    return { runtimeRevision: proof.runtimeRevision, external: { adapter: files.root, cli: files.codex,
        node: files.node, bwrap: files.bwrap, socat: files.socat } };
  }
  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    const proof = await verifyRuntime({ fresh: fresh === true });
    if (proof.prerequisitesVerified !== true) {
      return { ok: false, reason: proof.reason ?? "Codex trusted-host runtime identity is unavailable",
        descriptor: null };
    }
    let current;
    try { current = await inspectSystemCodex({ home, env }); }
    catch (error) { return { ok: false, reason: error instanceof Error ? error.message : 'Codex system runtime is unavailable', descriptor: null }; }
    const descriptor = await createObservedCodexTrustedHostRuntimeDescriptor({
      proof, system: current, home, systemEnv: env });
    return descriptor === null
      ? { ok: false, reason: "Codex system installation changed or is incomplete; refresh models", descriptor: null }
      : { ok: true, reason: null, descriptor };
  }
  // The proof is cached, but the account can change within its lifetime.
  async function observeRuntime(observation) {
    const proof = await verifyRuntime(observation);
    const system = observedSystem;
    if (proof?.prerequisitesVerified !== true || !system ||
        systemCodexIdentityDigest(system) !== proof.systemIdentityDigest) return proof;
    return Object.freeze({ ...proof,
      updateIdentity: await codexUpdateIdentity(system, { home, sourceDigest: proof.sourceDigest }) });
  }
  return Object.freeze({ verifyRuntime: observeRuntime, verifiedReadOnlyInputsIdentity,
    createConfinedTransport, shutdown, nativeRuntimeIdentity, trustedHostRuntimeDescriptor });
}

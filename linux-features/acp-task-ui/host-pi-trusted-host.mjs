// Trusted full-host Pi identity and launch boundary.
//
// The ordinary Pi proof still owns provider/catalog readiness. This module owns
// the separate host runtime identity, owner-account preflight, exact workspace
// selection and the non-confined process cleanup vocabulary. It never copies a
// credential or substitutes a confined launch.

import { constants, realpathSync, statSync } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { isBeforeTransportRefusal, witnessLaunch } from "./host-catalog-lease.mjs";
import { isValidPiProviderId, parseHttpsAuthority, PI_API_KEY_PROVIDERS, resolveApiKeyMaterial } from "./host-pi-api-key-providers.mjs";
import { inspectSystemPi, systemPiIdentityDigest } from "./host-pi-system.mjs";
import { systemFileDigest } from "./host-system-runtime.mjs";
import { isTrustedHostSelection } from "./host-trusted-host-access.mjs";
import { mintTrustedHostRuntimeDescriptor } from "./host-trusted-host-launch.mjs";

export const PI_TRUSTED_HOST_ROUTE_ID = "pi-trusted-host";
export const PI_TRUSTED_HOST_TARGET_MODES = Object.freeze([
  "read-only", "isolated-worktree", "current-branch",
]);
export const PI_TRUSTED_HOST_ACCESS_MODE = "trusted-full-host";

// The usage locator of one Pi child.
//
// A confined session has its own private home, and that child's own Pi store
// lives inside it. A host-authority session has no private home: the CLI runs
// as the ordinary desktop user and writes into the owner's own Pi home, where
// every session lives. The session id names this child's own session file
// inside it, so the resolver selects this child's measurement and refuses to
// read another session's.
//
// The adapter only names the home. The host resolves the file and parses it,
// so the adapter never reads an artifact and never imports the reader.
export function piUsageArtifactLocator({ hostAccess = false, usageHome = null, ownerHome, sessionId = null } = {}) {
  if (hostAccess) {
    if (typeof ownerHome !== "string" || ownerHome.length === 0 ||
        typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 256) return null;
    return { agentKind: 'pi', root: ownerHome, sessionId };
  }
  return typeof usageHome === 'string' && usageHome.length > 0
    ? { agentKind: 'pi', root: usageHome, sessionId } : null;
}
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_AUTH_BYTES = 256 * 1024;
const MAX_MODEL_CONFIG_BYTES = 1024 * 1024;
const MAX_STORE_BYTES = 2 * 1024 * 1024;
const MIN_OAUTH_REMAINING_MS = 10 * 60_000;
const PROVIDERS = new Map([
  ["xai", { authType: "oauth", authority: "api.x.ai:443" }],
  ["meta", { authType: "oauth", authority: "api.meta.ai:443" }],
  ...PI_API_KEY_PROVIDERS.map(provider => [provider.id,
    { authType: "api_key", authority: provider.authority }]),
]);
const HOST_SOURCE_FILES = Object.freeze([
  "host-output-folder.mjs",
  "host-pi-trusted-host.mjs",
  "host-pi-adapter.mjs",
  "host-pi-api-key-adapter.mjs",
  "host-pi-runtime.mjs",
  "host-pi-api-key-runtime.mjs",
  "host-pi-system.mjs",
  "host-system-runtime.mjs",
  "host-pi-api-key-providers.mjs",
  "host-pi-provider-catalog.mjs",
  "host-codex-system.mjs",
  "host-trusted-host-scopes.mjs",
  "host-trusted-host-access.mjs", "host-browser-access.mjs", "browser-playwright.json",
  "host-trusted-host-launch.mjs",
  "child-task-journal.mjs", "host-isolated-worktree.mjs", "host-project-context.mjs", "host-session-home.mjs",
  "host-writer-release-producer.mjs", "host-writer-release.mjs",
  "pi-acp-reply-source.mjs",
  "acp/core.mjs",
  "acp/evidence.mjs", "acp/muse-approval-policy.mjs",
  "acp/stdio-transport.mjs",
  // The shared bubblewrap argv grammar decides every sandbox mount boundary.
  // Both the feature-local mirror and the staged core copy are bound: a digest
  // that skips either cannot distinguish two builds of this runtime.
  "host-bwrap-argv.mjs", "acp/bubblewrap-argv.mjs",
  "acp/pi-compat-transport.mjs",
  "pi-host-adapter-loader.mjs",
  "acp/pi-host-launcher.mjs",
  // The Pi adapter reaches the shared ACP assignment plane through a literal
  // dynamic import. A digest that skips that edge would not change when the
  // modules the assignment plane loads change.
  "host-assignment-trusted.mjs", "host-assignment-lane.mjs", "host-assignment-launch.mjs",
  "host-assignment-mcp.mjs", "host-assignment-peer.mjs", "host-assignment-qwen-permission.mjs",
  "host-assignment-registration.mjs", "host-assignment-task-list-core.mjs", "host-assignment-witness.mjs",
  "host-qwen-assignment.mjs",
  // The writer scope plane, the child-task stores and the pinned ACP schema
  // are reached through multi-line imports, which a single-line scan would
  // not see.
  "host-writer-scope.mjs", "host-scope-gate-actor.mjs", "host-release-contracts.mjs",
  "child-task-store.mjs", "journal-lock-holds.mjs", "host-route-timing.mjs", "child-task-store-v2.mjs", "child-task-journal.mjs",
  "host-council-continuity.mjs", "host-council-demand.mjs", "agent-failure-signals.mjs",
  "host-usage-tokens.mjs", "host-live-usage-companion.mjs",
  "acp/protocol-v1.mjs", "acp/schema-v1-validator.mjs", "acp/verify-schema-pin.mjs",
  "acp/schema/v1/meta.json", "acp/schema/v1/schema.json",
  "acp/opencode-shell-broker.mjs", "acp/pi-tree-digest.mjs", "acp/project-tools-bundle.mjs",
  "acp/project-tools-client.c", "acp/project-tools-provision.mjs", "acp/project-tools.mjs", "acp/browser-broker.mjs", "acp/browser-cdp.mjs", "acp/browser-confinement.mjs", "acp/browser-proof.mjs", "acp/browser-playwright.mjs", "acp/browser-page.mjs", "acp/browser-playwright-child.mjs",
  "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs", "host-owner-mcp-config.mjs",
  "acp/claude-usage-limit-policy.mjs", "host-agent-config.mjs", "host-catalog-lease.mjs",
  "host-council-defaults.mjs", "host-input-staging.mjs", "host-native-sessions.mjs",
  "host-project-folder-launch.mjs", "host-project-folder.mjs", "host-reconciliation-progress.mjs",
  "host-recovery-policy.mjs",
]);

function canonicalAbsolute(value) {
  return typeof value === "string" && path.isAbsolute(value) &&
    path.normalize(value) === value && !value.includes("\0");
}

function fixedError(code) {
  return Object.assign(new Error(code), { code });
}

const streamSha256 = systemFileDigest;

async function exactFile(file, { executable = false, sha256 = null } = {}) {
  if (!canonicalAbsolute(file) || await realpath(file) !== file) throw fixedError("PI_HOST_FILE_NOT_CANONICAL");
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
      ![0, process.getuid()].includes(info.uid) ||
      (info.mode & 0o022) !== 0 || (executable && (info.mode & 0o111) === 0) ||
      (sha256 !== null && await streamSha256(file) !== sha256)) {
    throw fixedError("PI_HOST_FILE_IDENTITY_INVALID");
  }
  return info;
}

async function sourceDigest(featureDir) {
  const hash = createHash("sha256");
  for (const relative of HOST_SOURCE_FILES) {
    const file = path.join(featureDir, relative);
    await exactFile(file);
    hash.update(relative + "\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function piTrustedHostClosureDigest({ sourceSha256, systemIdentityDigest } = {}) {
  if (!SHA256.test(sourceSha256 ?? "") || !SHA256.test(systemIdentityDigest ?? "")) {
    throw new TypeError("Pi trusted-host identity needs source and system installation digests");
  }
  return createHash("sha256").update(JSON.stringify({
    schema: "pi-trusted-host-closure-v1",
    sourceSha256, systemIdentityDigest,
  })).digest("hex");
}

// Identity only. The shared launcher re-hashes the executable before every
// launch; the adapter re-mints and compares this complete descriptor before
// each session so changed observed launch inputs do not reuse a route.
export async function createPiTrustedHostRuntimeDescriptor({ featureDir, home = os.homedir(), proof,
  env: systemEnv = process.env } = {}) {
  try {
    if (!canonicalAbsolute(featureDir) || !canonicalAbsolute(home) || await realpath(featureDir) !== featureDir ||
        await realpath(home) !== home || proof?.eligible !== true ||
        proof?.runtimeIdentityVerified !== true || proof?.confinementVerified !== true ||
        proof?.providerEgressVerified !== true || !SHA256.test(proof?.systemIdentityDigest ?? "") ||
        !SHA256.test(proof?.runtimeRevision ?? "")) {
      return { ok: false, reason: "Pi trusted-host runtime proof or paths are unavailable", descriptor: null };
    }
    const system = await inspectSystemPi({ home, env: systemEnv });
    if (systemPiIdentityDigest(system) !== proof.systemIdentityDigest)
      throw fixedError("PI_HOST_SYSTEM_INSTALLATION_CHANGED");
    await Promise.all([exactFile(system.node, { executable: true, sha256: system.nodeSha256 }),
      exactFile(system.adapter, { sha256: system.adapterSha256 }),
      exactFile(system.cli, { sha256: system.cliSha256 })]);
    const hostSourceSha256 = await sourceDigest(featureDir);
    const loader = path.join(featureDir, "pi-host-adapter-loader.mjs");
    const launcher = path.join(featureDir, "acp/pi-host-launcher.mjs");
    const env = Object.freeze({
      HOME: home,
      PATH: [...new Set([...(systemEnv.PATH ?? '').split(':').filter(path.isAbsolute), '/usr/bin', '/bin'])].join(':'),
      LANG: "C.UTF-8",
      NO_COLOR: "1",
      PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"),
      PI_ACP_PI_COMMAND: launcher,
      PI_ACP_ENABLE_EMBEDDED_CONTEXT: "false",
      PI_ACP_TOOL_MODE: PI_TRUSTED_HOST_ACCESS_MODE,
      PI_ACP_SYSTEM_ADAPTER: system.adapter,
      PI_ACP_SYSTEM_ADAPTER_SHA256: system.adapterSha256,
      PI_ACP_SYSTEM_CLI: system.cli,
      PI_ACP_SYSTEM_CLI_SHA256: system.cliSha256,
      PI_TELEMETRY: "0",
    });
    const minted = mintTrustedHostRuntimeDescriptor({
      agentKind: "pi",
      command: system.node,
      args: [loader],
      // The shared launcher replaces this placeholder with workspaceClaim.root.
      cwd: home,
      cwdMode: "workspace",
      env,
      executableSha256: system.nodeSha256,
      dependencyClosureDigest: piTrustedHostClosureDigest({
        sourceSha256: hostSourceSha256, systemIdentityDigest: proof.systemIdentityDigest,
      }),
    });
    return minted.ok ? { ok: true, reason: null, descriptor: minted.descriptor }
      : { ok: false, reason: `Pi trusted-host descriptor is invalid: ${minted.reason}`, descriptor: null };
  } catch (error) {
    // Errors contain fixed codes or local paths only, never auth/model contents.
    return { ok: false, reason: `Pi trusted-host runtime is unavailable: ${error?.code ?? error?.message ?? "unknown"}`,
      descriptor: null };
  }
}

async function readAccountJson(file, maxBytes = MAX_MODEL_CONFIG_BYTES, { privateOnly = true } = {}) {
  if (!canonicalAbsolute(file) || await realpath(file) !== file) throw fixedError("PI_HOST_ACCOUNT_FILE_NOT_CANONICAL");
  const before = await lstat(file);
  // Auth must be private. Pi's ordinary model configuration may be readable
  // by others, but it must not be writable by them and is never logged here.
  const forbiddenMode = privateOnly ? 0o077 : 0o022;
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() ||
      (before.mode & forbiddenMode) !== 0 || before.size < 1 || before.size > maxBytes) {
    throw fixedError("PI_HOST_ACCOUNT_FILE_NOT_PRIVATE");
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.uid !== before.uid || opened.mode !== before.mode || opened.size !== before.size) {
      throw fixedError("PI_HOST_ACCOUNT_FILE_CHANGED");
    }
    const bytes = await handle.readFile({ encoding: "utf8" });
    try { return JSON.parse(bytes); }
    catch { throw fixedError("PI_HOST_ACCOUNT_FILE_MALFORMED"); }
  } finally { await handle.close(); }
}

function validToken(value) {
  return typeof value === "string" && value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= 64 * 1024 && !/[\x00-\x1f\x7f]/u.test(value);
}

function checkCredential(stored, providerId, now, providerOverride = null, env = process.env) {
  const provider = providerOverride ?? PROVIDERS.get(providerId);
  const credential = stored?.[providerId];
  if (!credential || typeof credential !== "object" || Array.isArray(credential)) {
    throw fixedError("PI_HOST_CREDENTIAL_UNAVAILABLE");
  }
  if (provider.authType === "api_key") {
    if (Object.keys(credential).sort().join(",") !== "key,type" || credential.type !== "api_key" ||
        typeof credential.key !== "string") {
      throw fixedError("PI_HOST_CREDENTIAL_UNAVAILABLE");
    }
    const resolved = resolveApiKeyMaterial(credential.key, env);
    if (!resolved || !validToken(resolved) || resolved.startsWith("!")) {
      throw fixedError("PI_HOST_CREDENTIAL_UNAVAILABLE");
    }
  } else if (Object.keys(credential).sort().join(",") !== "access,expires,refresh,type" ||
      credential.type !== "oauth" || !validToken(credential.access) || !validToken(credential.refresh) ||
      !Number.isFinite(credential.expires) || credential.expires < now + MIN_OAUTH_REMAINING_MS) {
    throw fixedError("PI_HOST_CREDENTIAL_UNAVAILABLE");
  }
}

function checkEndpoint(value, provider) {
  if (value === undefined) return;
  let url;
  try { url = new URL(value); }
  catch { throw fixedError("PI_HOST_PROVIDER_ENDPOINT_REFUSED"); }
  const expected = new URL(`https://${provider.authority}`);
  if (url.protocol !== "https:" || url.username || url.password || url.host !== expected.host ||
      url.port !== expected.port || url.search || url.hash) throw fixedError("PI_HOST_PROVIDER_ENDPOINT_REFUSED");
}

function checkModelEndpoints(value, provider) {
  if (value === undefined) return;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw fixedError("PI_HOST_PROVIDER_CONFIG_INVALID");
  }
  checkEndpoint(value.baseUrl, provider);
  for (const model of Array.isArray(value.models) ? value.models : []) {
    if (model && typeof model === "object") checkEndpoint(model.baseUrl, provider);
  }
  for (const override of Object.values(value.modelOverrides ?? {})) {
    if (override && typeof override === "object") checkEndpoint(override.baseUrl, provider);
  }
}

async function storeAuthorityForProvider(home, providerId) {
  const file = path.join(home, ".pi/agent/models-store.json");
  let stored = null;
  try {
    stored = await readAccountJson(file, MAX_STORE_BYTES, { privateOnly: false });
  } catch {
    return null;
  }
  const entry = stored?.[providerId];
  if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
      !Array.isArray(entry.models) || entry.models.length === 0 || entry.models.length > 512) return null;
  let resolvedAuthority = null;
  for (const model of entry.models) {
    if (!model || typeof model !== "object" || Array.isArray(model)) return null;
    if (model.provider !== undefined && model.provider !== providerId) return null;
    if (typeof model.baseUrl !== "string") continue;
    const parsed = parseHttpsAuthority(model.baseUrl);
    if (!parsed) return null;
    if (resolvedAuthority === null) resolvedAuthority = parsed;
    else if (parsed !== resolvedAuthority) return null;
  }
  return resolvedAuthority;
}

async function resolveGenericTrustedHostProvider({ home, providerId, authority, env = process.env }) {
  if (!canonicalAbsolute(home)) return null;
  const agentDir = path.join(home, ".pi/agent");
  let auth = null;
  try {
    auth = await readAccountJson(path.join(agentDir, "auth.json"), MAX_AUTH_BYTES);
  } catch {}
  let cred = auth?.[providerId];
  if (!cred) {
    // Model-only check
    const file = path.join(agentDir, "models.json");
    let stored;
    try { stored = await readAccountJson(file, MAX_MODEL_CONFIG_BYTES, { privateOnly: false }); }
    catch {}
    const selected = stored?.providers?.[providerId];
    if (selected && typeof selected.apiKey === "string") {
      const resolved = resolveApiKeyMaterial(selected.apiKey, env);
      if (resolved) {
        cred = { type: "api_key", key: resolved };
      }
    }
  }
  if (!cred || typeof cred !== "object") return null;
  const authType = cred.type === "api_key" ? "api_key" : cred.type === "oauth" ? "oauth" : null;
  if (!authType) return null;

  let targetAuthority = authority;
  if (!targetAuthority) {
    const file = path.join(agentDir, "models.json");
    let stored;
    try { stored = await readAccountJson(file, MAX_MODEL_CONFIG_BYTES, { privateOnly: false }); }
    catch {}
    const selected = stored?.providers?.[providerId];
    // An explicitly present baseUrl is authoritative: an invalid one
    // fails closed without a store fallback.
    if (selected?.baseUrl !== undefined) {
      targetAuthority = parseHttpsAuthority(selected.baseUrl);
      if (!targetAuthority) return null;
    } else {
      targetAuthority = await storeAuthorityForProvider(home, providerId);
    }
  }
  if (!targetAuthority || typeof targetAuthority !== "string" || !targetAuthority.includes(":")) {
    return null;
  }
  return { authType, authority: targetAuthority };
}

// The host session reads the owner's account in place. Validate only the
// selected provider and endpoint fields; no token or config value is returned.
export async function verifyPiTrustedHostPreflight({ home = os.homedir(), providerId, now = Date.now(), authority = null, env = process.env } = {}) {
  let provider = PROVIDERS.get(providerId);
  if (provider && authority) {
    provider = { ...provider, authority };
  } else if (!provider && isValidPiProviderId(providerId)) {
    provider = await resolveGenericTrustedHostProvider({ home, providerId, authority, env });
  }
  if (!canonicalAbsolute(home) || !provider || !Number.isFinite(now)) {
    return { ok: false, reason: "Pi trusted-host provider or account path is unsupported", verified: null };
  }
  try {
    const agentDir = path.join(home, ".pi/agent");
    let auth = null;
    try {
      auth = await readAccountJson(path.join(agentDir, "auth.json"), MAX_AUTH_BYTES);
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
    let stored = auth;
    if (!stored?.[providerId]) {
      // Model-only check
      const modelsFile = path.join(agentDir, "models.json");
      let storedModels = null;
      try { storedModels = await readAccountJson(modelsFile, MAX_MODEL_CONFIG_BYTES, { privateOnly: false }); }
      catch {}
      const mProvider = storedModels?.providers?.[providerId];
      if (mProvider && typeof mProvider.apiKey === "string") {
        const resolved = resolveApiKeyMaterial(mProvider.apiKey, env);
        if (resolved) {
          stored = { ...(stored ?? {}), [providerId]: { type: "api_key", key: resolved } };
        }
      }
    }
    checkCredential(stored, providerId, now, provider, env);
    for (const name of ["models.json", "models-store.json"]) {
      const file = path.join(agentDir, name);
      const limit = name === "models-store.json" ? MAX_STORE_BYTES : MAX_MODEL_CONFIG_BYTES;
      let stored;
      try { stored = await readAccountJson(file, limit, { privateOnly: false }); }
      catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      const selected = name === "models.json" ? stored?.providers?.[providerId] : stored?.[providerId];
      checkModelEndpoints(selected, provider);
      if (name === "models-store.json" && selected !== undefined) {
        for (const model of Array.isArray(selected.models) ? selected.models : []) {
          if (model?.provider !== providerId) throw fixedError("PI_HOST_PROVIDER_CONFIG_INVALID");
          checkEndpoint(model?.baseUrl, provider);
        }
      }
    }
    return { ok: true, reason: null, verified: "owner-account-and-provider-endpoints" };
  } catch (error) {
    const refused = ["PI_HOST_PROVIDER_ENDPOINT_REFUSED", "PI_HOST_PROVIDER_CONFIG_INVALID"].includes(error?.code);
    return { ok: false, reason: refused ? "Pi trusted-host provider endpoint or model config is not approved"
      : "Pi trusted-host owner credential is unavailable or not private", verified: null };
  }
}

function hostRefusal(reason) {
  return Object.assign(new Error(`Pi trusted-host launch refused: ${reason}`), {
    code: "PI_TRUSTED_HOST_REFUSED", reason, accessMode: PI_TRUSTED_HOST_ACCESS_MODE,
  });
}

async function canonicalWorkspace(root) {
  if (!canonicalAbsolute(root)) throw hostRefusal("workspace-not-canonical");
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root) throw new Error("not canonical");
  } catch { throw hostRefusal("workspace-not-canonical"); }
  return root;
}

// Launch only through the host-injected authority boundary. A failed host start
// is returned as a refusal and is never retried through createConfinedInstance.
export async function launchPiTrustedHostInstance({
  trustedHost, selection, providerId, targetMode, target, projectRoot = null, worktree = null,
  checkoutWriterProof = null, verifyCurrentCheckout = null, writerScopeAuthority = null,
  childId, parentTaskId = null, diagnostics = null, createTrustedHostTransport,
  trustedHostRuntimeDescriptor, trustedHostPreflight, PiCompatTransport,
} = {}) {
  if (!isTrustedHostSelection(trustedHost?.selection) || typeof createTrustedHostTransport !== "function" ||
      typeof trustedHostRuntimeDescriptor !== "function" || typeof trustedHostPreflight !== "function" ||
      typeof PiCompatTransport !== "function") throw hostRefusal("adapter-route-unavailable");
  if (!PI_TRUSTED_HOST_TARGET_MODES.includes(targetMode)) throw hostRefusal("workspace-target-required");
  let root;
  if (targetMode === "isolated-worktree") {
    if (worktree?.lifecycleState !== "active" || !canonicalAbsolute(worktree.path) ||
        !["/workspace", worktree.path].includes(target)) {
      throw hostRefusal("isolated-workspace-mismatch");
    }
    root = worktree.path;
  } else if (targetMode === "current-branch") {
    if (target !== projectRoot || target !== checkoutWriterProof?.checkoutPath ||
        typeof verifyCurrentCheckout !== "function") throw hostRefusal("current-checkout-mismatch");
    root = target;
  } else {
    if (target !== "/workspace" || !canonicalAbsolute(projectRoot)) throw hostRefusal("read-only-workspace-required");
    root = projectRoot;
  }
  await canonicalWorkspace(root);
  let hostTargetIdentity;
  try {
    const info = statSync(root);
    if (!info.isDirectory() || realpathSync(root) !== root) throw Error("changed");
    hostTargetIdentity = `${info.dev}:${info.ino}`;
  } catch { throw Error("trusted-host workspace target changed"); }
  let selected;
  try { trustedHost.selection.assertCurrent(); selected = trustedHost.selection.snapshot(); }
  catch { throw hostRefusal("selection-changed"); }
  if (selected.accessMode !== PI_TRUSTED_HOST_ACCESS_MODE || selected.launchState !== "ready" ||
      selected.agentKind !== "pi" || selected.modelId !== selection?.modelId ||
      selected.effortId !== selection?.effortId || !selected.modelId.startsWith(`${providerId}/`)) {
    throw hostRefusal("selection-mismatch");
  }
  const assertTargetCurrent = () => {
    trustedHost.selection.assertCurrent();
    if (targetMode === "isolated-worktree" &&
        (writerScopeAuthority?.schema !== 1 || writerScopeAuthority.isCurrent?.() !== true)) {
      throw fixedError("ACP_WRITER_TARGET_AUTHORIZATION_CHANGED");
    }
    try {
      const info = statSync(root);
      if (!info.isDirectory() || realpathSync(root) !== root ||
          `${info.dev}:${info.ino}` !== hostTargetIdentity) throw Error("changed");
    } catch { throw Error("trusted-host workspace target changed"); }
  };
  assertTargetCurrent();
  if (targetMode === "current-branch") {
    const { assertCurrentCheckoutPrompt } = await import("./host-project-context.mjs");
    await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
  }
  const [identity, preflight] = await Promise.all([
    trustedHostRuntimeDescriptor({ fresh: false }), trustedHostPreflight({ providerId }),
  ]);
  if (identity?.ok !== true || identity.descriptor?.runtimeDigest !== selected.runtimeDigest) {
    throw hostRefusal("runtime-mismatch");
  }
  if (preflight?.ok !== true) throw hostRefusal("credential-or-provider-preflight-failed");
  assertTargetCurrent();
  const launched = await witnessLaunch(createTrustedHostTransport)({
    trustedHost, childId, parentTaskId, targetMode, target: root, projectRoot, worktree,
    workspaceClaim: Object.freeze({ targetMode, root }), assertTargetCurrent,
    ...(diagnostics === null ? {} : { diagnostics }),
  });
  if (launched?.ok !== true || launched?.hostAccess?.readHost !== true ||
      launched.hostAccess?.writeHost !== true || launched.hostAccess?.runHostCommands !== true ||
      launched.hostAccess?.useHostNetwork !== true || typeof launched.transport?.reap !== "function") {
    if (launched?.transport == null && isBeforeTransportRefusal(launched?.startupError))
      throw launched.startupError;
    try { await launched?.transport?.reap?.(); } catch {}
    throw Object.assign(hostRefusal(launched?.reason ?? "launch-unconfirmed"),
      { launchCleanup: launched?.cleanup ?? null });
  }
  if (targetMode === "current-branch") {
    try {
      const { assertCurrentCheckoutPrompt } = await import("./host-project-context.mjs");
      await assertCurrentCheckoutPrompt(checkoutWriterProof, verifyCurrentCheckout);
      assertTargetCurrent();
    } catch (error) {
      try { launched.transport.close(); } catch {}
      try { await launched.transport.reap(); } catch {}
      throw error;
    }
  }
  const raw = launched.transport;
  let transport;
  try { transport = new PiCompatTransport(raw); }
  catch (error) {
    try { raw.close(); } catch {}
    try { await raw.reap(); } catch {}
    throw error;
  }
  let cleanupPending = null;
  let confirmedCleanup = null;
  const instance = {
    transport,
    hostAccess: Object.freeze({ ...launched.hostAccess }),
    trustedHostSelection: trustedHost.selection,
    assertTargetCurrent,
    usageHome: null,
    async cleanup() {
      if (confirmedCleanup !== null) return confirmedCleanup;
      if (cleanupPending !== null) return cleanupPending;
      cleanupPending = (async () => {
        try { raw.close(); } catch {}
        const cleanup = await raw.reap();
        const ownedProcessGroupEmpty = cleanup?.status === "CONFIRMED_EMPTY" &&
          cleanup.trustedHost?.confirmed === true;
        const observed = Object.freeze({ ...cleanup,
          status: ownedProcessGroupEmpty ? "CONFIRMED_EMPTY" : "UNPROVEN",
          hostCleanup: Object.freeze({ scope: "owned-process-group", ownedProcessGroupEmpty,
            completeHostScope: false, descendantsOutsideScope: cleanup?.trustedHost?.descendantsOutsideScope ?? "not-observed",
            effectInventory: "unproven" }) });
        // An unconfirmed observation is not terminal evidence. A later caller
        // may retry when the underlying transport supports a fresh reap/scan.
        if (ownedProcessGroupEmpty) confirmedCleanup = observed;
        return observed;
      })();
      try { return await cleanupPending; }
      finally { cleanupPending = null; }
    },
  };
  return { instance, sessionCwd: root, hostAccess: instance.hostAccess };
}

export function piTrustedHostCleanupComplete(cleanup, hostMode) {
  return hostMode ? cleanup?.status === "CONFIRMED_EMPTY" &&
    cleanup.trustedHost?.confirmed === true && cleanup.hostCleanup?.ownedProcessGroupEmpty === true
    : cleanup?.status === "CONFIRMED_EMPTY" && cleanup.runRootRemoved === true &&
      cleanup.credentialRemoved === true && cleanup.providerEgress?.closed === true &&
      cleanup.providerEgress?.socketRemoved === true;
}

export function piTrustedHostTurnCleanup(session, cleanupComplete) {
  if (!session.hostAccess) return { sessionClosed: cleanupComplete, cleanupComplete };
  return { sessionClosed: cleanupComplete, cleanupComplete: false,
    reconciled: false, hostCleanup: session.lastCleanup?.hostCleanup ?? null };
}

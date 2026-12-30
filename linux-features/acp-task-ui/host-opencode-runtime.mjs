import { prepareSessionHome, sessionHomeIdentity, removeDisposableProbeHome } from "./host-session-home.mjs";
import { createCredentialCleanupObligations } from "./host-credential-cleanup.mjs";
import { validateProjectRoot, attestProjectMount, assignedReadOnlyMountProvider } from "./host-project-context.mjs";
import { observedOpenCodeCliVersion, resolveSystemExecutable, systemFileDigest, TESTED_ACP_VERSIONS } from './host-system-runtime.mjs';
import { openCodeEffortControl, OPENCODE_DEFAULT_EFFORT_OPTION } from './host-opencode-adapter.mjs';
// OpenCode runtimes for configured provider routes.

import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function openCodeSessionHomesRoot(home = os.homedir()) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw Error("OPENCODE_SESSION_HOME_INVALID");
  {
    const explicit = process.env.CODEX_LINUX_ACP_CHILD_TASK_ROOT;
    if (typeof explicit === "string" && explicit.trim().length) return path.join(explicit.trim(), "session-homes");
    const xdg = process.env.XDG_STATE_HOME;
    if (typeof xdg === "string" && xdg.trim().length) return path.join(xdg.trim(), "codex-desktop/acp-child-tasks/session-homes");
    return path.join(home, ".local/state/codex-desktop/acp-child-tasks/session-homes");
  };
}

const OPENCODE_CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function openCodeSessionHomePath(home = os.homedir(), childId) {
  if (typeof childId !== "string" || !OPENCODE_CHILD_ID.test(childId)) throw Error("OPENCODE_SESSION_HOME_INVALID");
  const root = openCodeSessionHomesRoot(home);
  const resolved = path.join(root, childId);
  if (!resolved.startsWith(root + path.sep)) throw Error("OPENCODE_SESSION_HOME_INVALID");
  return resolved;
}


// OpenCode sessions live under XDG_DATA_HOME (/data) and XDG_STATE_HOME
// (/state). The durable per-child home holds data/ + state/ across reap;
// config/cache/bridge stay ephemeral per launch.
export async function prepareOpenCodeSessionHome(home = os.homedir(), childId) {
  return prepareSessionHome(openCodeSessionHomesRoot(home), openCodeSessionHomePath(home, childId), [["data", "opencode"], ["state"]], "OPENCODE_SESSION_HOME_INVALID");
}

export async function prepareOpenCodeSessionHomeAt(home = os.homedir(), sessionHome) {
  return prepareSessionHome(openCodeSessionHomesRoot(home), sessionHome, [["data", "opencode"], ["state"]], "OPENCODE_SESSION_HOME_INVALID");
}


const VERSION = TESTED_ACP_VERSIONS.opencode.cli;
const ROUTES = Object.freeze({
  "kimi-code-plan-global": Object.freeze({ provider: "kimi-code-plan-global", authority: "api.kimi.ai:443", credential: "direct-key" }),
  "alibaba-token-plan": Object.freeze({ provider: "alibaba-token-plan", authority: "token-plan.ap-southeast-1.maas.aliyuncs.com:443", credential: "direct-key" }),
  "minimax-coding-plan": Object.freeze({ provider: "minimax-coding-plan", authority: "api.minimax.io:443", credential: "direct-key" }),
  "xiaomi-token-plan-sgp": Object.freeze({ provider: "xiaomi-token-plan-sgp", authority: "token-plan-sgp.xiaomimimo.com:443", credential: "direct-key" }),
  deepseek: Object.freeze({ provider: "deepseek", authority: "api.deepseek.com:443", credential: "direct-key" }),
  opencode: Object.freeze({ provider: "opencode", authority: "opencode.ai:443", credential: "direct-key" }),
  "opencode-go": Object.freeze({ provider: "opencode-go", authority: "opencode.ai:443", credential: "direct-key" }),
  longcat: Object.freeze({ provider: "longcat", authority: "api.longcat.chat:443", credential: "direct-key" }),
  "zai-coding-plan": Object.freeze({ provider: "zai-coding-plan", authority: "api.z.ai:443", credential: "direct-key" }),
  xai: Object.freeze({
    provider: "xai", authority: "api.x.ai:443", credential: "oauth-access",
  }),
});
const SOURCE_FILES = Object.freeze([
  "host-trusted-host-access.mjs", "host-browser-access.mjs", "browser-playwright.json", "host-trusted-host-launch.mjs", "host-trusted-host-scopes.mjs", "host-writer-release.mjs", "host-writer-release-producer.mjs", "host-child-task-service.mjs", "host-compaction.mjs", "host-workflow-readiness.mjs",
  "agent-failure-signals.mjs", "child-task-store.mjs", "journal-lock-holds.mjs", "child-task-store-v2.mjs", "host-diagnostics.mjs", "host-diagnostics-broker.mjs",
  "host-current-checkout-response-binding.mjs", "host-council-defaults.mjs", "host-council-demand.mjs", "host-council-continuity.mjs",
  "host-output-sink.mjs", "host-output-folder.mjs", "host-recovery-policy.mjs", "host-auto-resume.mjs", "host-grant-changes.mjs",
  "host-model-wait-policy.mjs", "host-startup-timing.mjs", "host-session-lifecycle.mjs", "host-route-timing.mjs",
  "host-child-transfer-ledger.mjs", "host-release-contracts.mjs", "host-input-staging.mjs", "host-dispatch-ack.mjs",
  "host-complete-result.mjs", "host-output-inventory.mjs", "host-route-pause-policy.mjs", "host-route-health.mjs",
  "host-writer-scope.mjs", "host-memory-access.mjs", "host-usage-tokens.mjs", "host-send-intent.mjs",
  "host-scope-gate-actor.mjs", "host-live-usage-companion.mjs",
  "host-catalog-lease.mjs",
  "host-owner-mcp-config.mjs", "host-owner-mcp-broker.mjs", "host-owner-mcp-client.mjs",
  "host-opencode-adapter.mjs", "host-opencode-runtime.mjs", "host-system-runtime.mjs", "host-credential-cleanup.mjs", "child-task-journal.mjs", "host-session-home.mjs", "host-project-context.mjs",
  "host-opencode-oauth-launcher.mjs", "host-opencode-oauth-credential-store.mjs", "host-opencode-oauth-candidate.mjs", "host-codex-connect-proxy.mjs",
  "host-opencode-xai-auth.mjs",
  // The shared child-task service loads the checkout inspector through a
  // literal dynamic import, and the OAuth candidate loads the OpenCode
  // candidate the same way. Bind them here: a source revision that omits a
  // module it actually runs cannot distinguish two builds of this runtime.
  "host-opencode-candidate.mjs", "host-current-checkout-target.mjs", "host-isolated-worktree.mjs",
  "acp/core.mjs", "acp/evidence.mjs", "acp/protocol-v1.mjs", "acp/muse-approval-policy.mjs",
  "acp/schema-v1-validator.mjs", "acp/verify-schema-pin.mjs",
  "acp/schema-pin.json", "acp/schema/v1/meta.json", "acp/schema/v1/schema.json",
  "acp/stdio-transport.mjs", "acp/opencode-adapter.mjs", "acp/opencode-fileops.py", "acp/opencode-tool-contract.mjs", "acp/opencode-development-shell.sh", "acp/opencode-shell-client.py", "acp/opencode-shell-broker.mjs",
  // The shared bubblewrap argv grammar decides every sandbox mount boundary.
  // Both the feature-local mirror and the staged core copy are bound: a digest
  // that skips either cannot distinguish two builds of this runtime.
  "host-bwrap-argv.mjs", "acp/bubblewrap-argv.mjs",
  'acp/pi-tree-digest.mjs', 'acp/project-tools.mjs', 'acp/browser-broker.mjs', 'acp/browser-cdp.mjs', 'acp/browser-confinement.mjs', 'acp/browser-proof.mjs', 'acp/browser-playwright.mjs', 'acp/browser-page.mjs', 'acp/browser-playwright-child.mjs', 'acp/project-tools-transport.mjs', 'acp/project-tools-client.c', 'acp/project-tools-provision.mjs', 'acp/project-tools-bundle.mjs', 'acp/project-search-worker.mjs', 'acp/project-tools-policy.mjs', 'acp/pi-project-tools.mjs',
  "acp/meta-connect-proxy.mjs", "acp/connect-budget.mjs", "acp/opencode-credential-store.mjs", "acp/opencode-credential-proxy.mjs",
  "acp/opencode-direct-key-candidates.mjs", "acp/tool-layout.mjs",
  // The OpenCode adapter reaches the shared ACP assignment plane through a
  // literal dynamic import. A digest that skips that edge would not change
  // when the modules the assignment plane loads change.
  "host-assignment-trusted.mjs", "host-assignment-lane.mjs", "host-assignment-launch.mjs",
  "host-assignment-mcp.mjs", "host-assignment-peer.mjs", "host-assignment-qwen-permission.mjs",
  "host-assignment-registration.mjs", "host-assignment-task-list-core.mjs", "host-assignment-witness.mjs",
  "host-qwen-assignment.mjs",
  // The assigned folder and the checkout reuse producer are reached through
  // multi-line imports, which a single-line scan would not see.
  "host-assigned-folder.mjs", "host-checkout-reuse.mjs",
  "acp/claude-usage-limit-policy.mjs", "contract.v1.json", "council-adapters.mjs", "council-judgment.mjs",
  "council-obligations.mjs", "host-agent-config.mjs", "host-candidate-observation.mjs",
  "host-council-admission.mjs", "host-council-attempts.mjs", "host-council-brief-compat.mjs",
  "host-council-capture.mjs", "host-council-observation.mjs", "host-council-policy.mjs",
  "host-council-production.mjs", "host-council-rollout.mjs", "host-council-store.mjs",
  "host-evidence-policy.mjs", "host-native-sessions.mjs", "host-project-folder-launch.mjs",
  "host-project-folder.mjs", "host-projectless-eligibility.mjs", "host-read-only-branch.mjs",
  "host-reconciliation-progress.mjs", "host-resource-custody.mjs", "host-resource-identity.mjs",
  "host-slash-commands.mjs", "host-task-context-resolver.mjs", "host-workspace-trust.mjs",
  "markdown-preview/vendor/marked.umd.js",
]);

export function openCodeCatalogPath(home = os.homedir()) {
  if (typeof home !== "string" || !path.isAbsolute(home)) throw Error("OPENCODE_CATALOG_PATH_INVALID");
  const cacheHome = home === os.homedir() && path.isAbsolute(process.env.XDG_CACHE_HOME ?? "")
    ? process.env.XDG_CACHE_HOME : path.join(home, ".cache");
  return path.join(cacheHome, "opencode/models.json");
}

function openCodeHttpsEndpoint(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (url.port && url.port !== "443")) return null;
  const hostname = url.hostname.toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname) || hostname.includes("..")) return null;
  return Object.freeze({ authority: `${hostname}:443`,
    baseURL: `${url.origin}${url.pathname.replace(/\/+$/, "")}` });
}

function openCodeProviderEnv(entry) {
  if (!Array.isArray(entry?.env)) return Object.freeze([]);
  return Object.freeze([...new Set(entry.env.filter((name) =>
    typeof name === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(name)))].slice(0, 8));
}

function openCodeProviderPackage(entry) {
  return typeof entry?.npm === "string" && /^@?[a-z0-9][a-z0-9._/-]{0,127}$/.test(entry.npm)
    ? entry.npm : null;
}

function openCodeModelProviders(models) {
  if (!Array.isArray(models)) return { status: "missing", providers: new Map() };
  if (models.length === 0) return { status: "empty", providers: new Map() };
  if (models.length > 512) return { status: "invalid", providers: new Map() };
  const providers = new Map();
  let observed = 0;
  for (const entry of models) {
    const modelId = typeof entry === "string" ? entry : entry?.id;
    if (typeof modelId !== "string" || modelId.length > 256 ||
        !/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(modelId) ||
        modelId.split("/").some((part) => part === "." || part === "..")) continue;
    const providerId = modelId.slice(0, modelId.indexOf("/"));
    if (!providers.has(providerId)) providers.set(providerId, []);
    providers.get(providerId).push(modelId);
    observed += 1;
  }
  if (observed === 0) return { status: "invalid", providers: new Map() };
  for (const modelIds of providers.values()) modelIds.sort((left, right) => left.localeCompare(right, "en"));
  return { status: "available", providers };
}

async function readOpenCodeInstalledCatalog(file) {
  if (typeof file !== "string" || !path.isAbsolute(file))
    return { status: "missing", providers: new Map(), reason: "OpenCode installed catalog path is invalid" };
  let info;
  try { info = await lstat(file); }
  catch (error) {
    return { status: "missing", providers: new Map(), reason: error?.code === "ENOENT"
      ? "OpenCode installed provider catalog is not present"
      : "OpenCode installed provider catalog is unavailable" };
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024)
    return { status: "invalid", providers: new Map(), reason: "OpenCode installed provider catalog is not a bounded regular file" };
  let parsed;
  try { parsed = JSON.parse((await readFile(file)).toString("utf8")); }
  catch { return { status: "invalid", providers: new Map(), reason: "OpenCode installed provider catalog is malformed" }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return { status: "invalid", providers: new Map(), reason: "OpenCode installed provider catalog has an invalid shape" };
  const providers = new Map();
  for (const [providerId, entry] of Object.entries(parsed)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(providerId) ||
        !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    providers.set(providerId, entry);
  }
  return providers.size === 0
    ? { status: "empty", providers, reason: "OpenCode installed provider catalog is empty" }
    : { status: "available", providers, reason: null };
}

function candidateMatchesInstalledEndpoint(candidate, endpoint) {
  if (!candidate || typeof candidate.authority !== "string" ||
      !/^[a-z0-9.-]+:443$/.test(candidate.authority)) return false;
  if (endpoint === null) return true;
  return candidate.authority === endpoint.authority &&
    typeof candidate.baseURL === "string" &&
    candidate.baseURL.replace(/\/+$/, "") === endpoint.baseURL;
}

function stripJsonComments(text) {
  let output = "";
  let state = "json";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index], next = text[index + 1];
    if (state === "string") {
      output += character;
      if (character === "\\") { output += next ?? ""; index += 1; }
      else if (character === '"') state = "json";
    } else if (state === "line") {
      output += character === "\n" || character === "\r" ? character : " ";
      if (character === "\n" || character === "\r") state = "json";
    } else if (state === "block") {
      if (character === "*" && next === "/") { output += "  "; index += 1; state = "json"; }
      else output += character === "\n" || character === "\r" ? character : " ";
    } else if (character === '"') { output += character; state = "string"; }
    else if (character === "/" && (next === "/" || next === "*")) {
      state = next === "/" ? "line" : "block";
      output += "  "; index += 1;
    } else output += character;
  }
  if (state === "block") throw new SyntaxError("unterminated block comment");
  return output;
}

function stripTrailingJsonCommas(text) {
  let output = "";
  let state = "json";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index], next = text[index + 1];
    if (state === "string") {
      output += character;
      if (character === "\\") { output += next ?? ""; index += 1; }
      else if (character === '"') state = "json";
    } else if (character === '"') { output += character; state = "string"; }
    else if (character === ",") {
      let lookahead = index + 1;
      while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1;
      output += text[lookahead] === "]" || text[lookahead] === "}" ? " " : character;
    } else output += character;
  }
  return output;
}

function parseOpenCodeConfigText(text) {
  const parsed = JSON.parse(stripTrailingJsonCommas(stripJsonComments(text)));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("OpenCode configuration document is not an object");
  return parsed;
}

function sanitizedProviderConfig(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const endpoint = value.settings?.baseURL ?? value.options?.baseURL ?? value.baseURL ?? value.api;
  const key = value.settings?.apiKey ?? value.options?.apiKey ?? value.apiKey ?? value.key;
  const keyEnvName = value.settings?.apiKeyEnv ?? value.options?.apiKeyEnv ?? value.apiKeyEnv;
  const result = {};
  if (endpoint !== undefined) {
    if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > 2_048)
      result.invalidEndpoint = true;
    else result.baseURL = endpoint;
  }
  if (typeof keyEnvName === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(keyEnvName)) {
    result.apiKeyEnv = keyEnvName;
  } else if (key !== undefined && key !== null) {
    const envKey = typeof key === "string" ? /^\{env:([A-Z][A-Z0-9_]{0,63})\}$/.exec(key.trim()) : null;
    if (envKey) result.apiKeyEnv = envKey[1];
    else result.credentialConfigured = true;
  }
  const sourceEnv = value.settings?.env ?? value.options?.env ?? value.env;
  if (Array.isArray(sourceEnv)) {
    const env = sourceEnv.filter((name) => typeof name === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(name));
    result.env = Object.freeze([...new Set(env)].slice(0, 8));
  }
  if (typeof value.npm === "string" && /^@?[a-z0-9][a-z0-9._/-]{0,127}$/.test(value.npm))
    result.npm = value.npm;
  return Object.keys(result).length ? result : null;
}

function mergeProviderConfig(providers, info, source) {
  if (!info || typeof info !== "object") return;
  for (const table of [info.provider, info.providers]) {
    if (!table || typeof table !== "object" || Array.isArray(table)) continue;
    for (const [providerId, value] of Object.entries(table)) {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(providerId)) continue;
      const sanitized = sanitizedProviderConfig(value);
      if (sanitized === null) continue;
      providers.set(providerId, Object.freeze({ ...(providers.get(providerId) ?? {}),
        ...sanitized, source }));
    }
  }
}

async function readBoundedConfigFile(file) {
  let info;
  try { info = await stat(file); }
  catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
  if (!info.isFile() || info.size < 1 || info.size > 1_024 * 1_024)
    throw new Error("OpenCode configuration file is not a bounded regular file");
  return parseOpenCodeConfigText((await readFile(file)).toString("utf8"));
}

// Resolve the provider overrides from the same user/project config sources
// OpenCode reads. Only the endpoint, credential source kind, env names and npm
// package are retained; credential values are never returned or logged.
export async function readOpenCodeEffectiveProviderConfig({ home = os.homedir(),
  projectRoot = null, env = process.env, loadEffectiveConfig = null, effectiveConfig = null } = {}) {
  if (loadEffectiveConfig !== null) {
    if (typeof loadEffectiveConfig !== "function")
      throw new TypeError("OpenCode effective config loader is invalid");
    effectiveConfig = await loadEffectiveConfig();
  }
  if (effectiveConfig !== null) {
    if (effectiveConfig instanceof Map) return { status: "available",
      providers: new Map(effectiveConfig), reason: null };
    if (typeof effectiveConfig.status === "string" && effectiveConfig.providers instanceof Map)
      return { status: effectiveConfig.status, providers: new Map(effectiveConfig.providers),
        reason: typeof effectiveConfig.reason === "string" ? effectiveConfig.reason : null };
    if (Array.isArray(effectiveConfig) || effectiveConfig && typeof effectiveConfig === "object") {
      const providers = new Map();
      const documents = Array.isArray(effectiveConfig) ? effectiveConfig : [effectiveConfig];
      for (const document of documents) {
        const info = document?.info ?? document;
        mergeProviderConfig(providers, info, typeof document?.path === "string" ? document.path : "effective-config");
      }
      return { status: "available", providers, reason: null };
    }
    throw new TypeError("OpenCode effective config snapshot is invalid");
  }
  if (typeof home !== "string" || !path.isAbsolute(home))
    return { status: "unavailable", providers: new Map(), reason: "OpenCode home path is invalid" };
  if (projectRoot !== null && (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)))
    return { status: "unavailable", providers: new Map(), reason: "OpenCode project path is invalid" };
  const providers = new Map();
  try {
    const configDir = typeof env.OPENCODE_CONFIG_DIR === "string" && path.isAbsolute(env.OPENCODE_CONFIG_DIR)
      ? env.OPENCODE_CONFIG_DIR : path.join(home, ".config/opencode");
    const groups = [];
    if (typeof env.OPENCODE_CONFIG === "string" && path.isAbsolute(env.OPENCODE_CONFIG))
      groups.push([env.OPENCODE_CONFIG]);
    groups.push([path.join(configDir, "opencode.json"), path.join(configDir, "opencode.jsonc")]);
    if (projectRoot !== null) groups.push([
      path.join(projectRoot, "opencode.json"), path.join(projectRoot, "opencode.jsonc"),
      path.join(projectRoot, ".opencode/opencode.json"), path.join(projectRoot, ".opencode/opencode.jsonc"),
    ]);
    for (const group of groups) {
      let document = null, source = null;
      for (const file of group) {
        document = await readBoundedConfigFile(file);
        if (document !== null) { source = file; break; }
      }
      if (document !== null) mergeProviderConfig(providers, document, source);
    }
    if (typeof env.OPENCODE_CONFIG_CONTENT === "string" && env.OPENCODE_CONFIG_CONTENT.trim())
      mergeProviderConfig(providers, parseOpenCodeConfigText(env.OPENCODE_CONFIG_CONTENT), "OPENCODE_CONFIG_CONTENT");
    return { status: "available", providers, reason: null };
  } catch (error) {
    return { status: "unavailable", providers: new Map(),
      reason: "OpenCode user/project provider configuration is unavailable: " +
        (error instanceof Error ? error.message : "unknown error") };
  }
}

// Read the installed OpenCode model metadata and report which configured
// providers have a real source-bound route. A missing/unknown catalog is not
// an empty one: callers must keep their previous routes and may reuse the
// launcher's exact source-bound endpoints.
export async function discoverOpenCodeProviderRoutes({ featureDir = null,
  home = os.homedir(), projectRoot = null, env = process.env, models = null,
  catalogFile = null, launcher = null, directKey = null,
  loadEffectiveConfig = null, effectiveConfig = null } = {}) {
  if (typeof home !== "string" || !path.isAbsolute(home))
    throw new TypeError("OpenCode provider discovery requires an absolute home path");
  const listing = openCodeModelProviders(models);
  const catalog = await readOpenCodeInstalledCatalog(catalogFile ?? openCodeCatalogPath(home));
  const effective = await readOpenCodeEffectiveProviderConfig({ home, projectRoot, env,
    loadEffectiveConfig, effectiveConfig });
  const authFile = path.join(home, ".local/share/opencode/auth.json");
  const dbPath = path.join(home, ".local/share/opencode/opencode.db");
  let launcherModule = launcher;
  let directKeyModule = directKey;
  if (launcherModule === null && typeof featureDir === "string" && path.isAbsolute(featureDir)) {
    try { launcherModule = await import(pathToFileURL(path.join(featureDir, "acp/opencode-adapter.mjs")).href); }
    catch { launcherModule = null; }
  }
  if (directKeyModule === null && typeof featureDir === "string" && path.isAbsolute(featureDir)) {
    try { directKeyModule = await import(pathToFileURL(path.join(featureDir, "acp/opencode-direct-key-candidates.mjs")).href); }
    catch { directKeyModule = null; }
  }
  const dynamicLauncher = typeof launcherModule?.startOpenCode2012DynamicDirectKey === "function";
  const candidates = directKeyModule?.DIRECT_KEY_CANDIDATES &&
    typeof directKeyModule.DIRECT_KEY_CANDIDATES === "object" &&
    !Array.isArray(directKeyModule.DIRECT_KEY_CANDIDATES) ? directKeyModule.DIRECT_KEY_CANDIDATES : {};
  const providers = [];
  const routes = [];
  for (const [providerId, modelIds] of [...listing.providers].sort(([left], [right]) => left.localeCompare(right, "en"))) {
    const entry = catalog.providers.get(providerId) ?? null;
    const catalogEndpoint = openCodeHttpsEndpoint(entry?.api);
    const override = effective.status === "available"
      ? effective.providers.get(providerId) ?? null : null;
    let endpoint = catalogEndpoint;
    let endpointError = null;
    if (override?.invalidEndpoint) {
      endpoint = null;
      endpointError = `Effective OpenCode provider configuration has an invalid HTTPS endpoint for ${providerId}`;
    } else if (override?.baseURL !== undefined) {
      endpoint = openCodeHttpsEndpoint(override.baseURL);
      if (endpoint === null)
        endpointError = `Effective OpenCode provider configuration has an invalid HTTPS endpoint for ${providerId}`;
    }
    const configAvailable = effective.status === "available";
    const credentialOverride = override?.credentialConfigured === true;
    const envNames = override?.apiKeyEnv ? Object.freeze([override.apiKeyEnv])
      : override?.env ?? openCodeProviderEnv(entry);
    const credentialSource = override?.apiKeyEnv !== undefined || override?.env !== undefined
      ? "environment" : "stored";
    const npm = override?.npm ?? openCodeProviderPackage(entry);
    const candidate = Object.hasOwn(candidates, providerId) ? candidates[providerId] : null;
    const label = typeof entry?.name === "string" && entry.name.trim() && entry.name.length <= 128
      ? entry.name.trim() : providerId;
    let credentialKind = null;
    if (dynamicLauncher && endpoint !== null && configAvailable &&
        typeof directKeyModule?.inspectInstalledCredentialKind === "function") {
      try {
        credentialKind = await directKeyModule.inspectInstalledCredentialKind(providerId,
          { dbPath, authFile, envNames });
      } catch { credentialKind = null; }
    }
    const canUseSourceBound = endpointError === null && !credentialOverride &&
      credentialSource === "stored" &&
      candidateMatchesInstalledEndpoint(candidate, configAvailable ? endpoint : null);
    const canUseDynamic = dynamicLauncher && endpoint !== null && !endpointError &&
      configAvailable && !credentialOverride && credentialKind !== "oauth" &&
      (credentialSource !== "environment" || envNames.length > 0);
    let dispatch = "unsupported";
    let reason = null;
    let route = null;
    if (canUseSourceBound) {
      dispatch = "source-bound";
      route = { provider: providerId, authority: candidate.authority, baseURL: candidate.baseURL,
        credential: "direct-key", dynamic: false, source: "source-bound-launcher" };
      if (endpoint === null && catalog.status === "available")
        route.source = "source-bound-launcher+catalog-without-endpoint";
    } else if (canUseDynamic) {
      dispatch = "dynamic";
      route = { provider: providerId, authority: endpoint.authority, baseURL: endpoint.baseURL,
        credential: "direct-key", dynamic: true, source: "installed-catalog",
        env: envNames, npm, credentialSource };
    } else if (credentialOverride) {
      reason = `Effective OpenCode configuration supplies its own credential for ${providerId}; no dynamic route can prove the stored credential binding`;
    } else if (endpointError !== null) {
      reason = endpointError;
    } else if (!configAvailable && candidate === null) {
      reason = effective.reason ??
        "OpenCode user/project provider configuration is unavailable; refusing to infer a route";
    } else if (credentialSource === "environment" && envNames.length === 0) {
      reason = `Effective OpenCode configuration selects an environment credential for ${providerId}, but publishes no valid variable name`;
    } else if (credentialSource === "environment") {
      reason = `Effective OpenCode configuration selects an environment credential for ${providerId}; no source-bound route can honor that binding`;
    } else if (endpoint === null) {
      reason = catalog.status === "missing"
        ? "OpenCode installed provider catalog is unavailable, so this provider has no source-bound HTTPS endpoint"
        : catalog.status === "invalid"
          ? "OpenCode installed provider catalog is unreadable, so this provider has no source-bound HTTPS endpoint"
          : `Installed OpenCode catalog does not publish an HTTPS API endpoint for ${providerId}`;
    } else if (dynamicLauncher && credentialKind === "oauth") {
      reason = `OpenCode provider ${providerId} uses OAuth; no dynamic direct-key route is available`;
    } else if (candidate !== null) {
      reason = `Effective OpenCode endpoint ${endpoint.baseURL} differs from the source-bound launcher endpoint; refusing to infer a route`;
    } else {
      reason = `OpenCode provider ${providerId} is configured, but this Desktop build has no source-bound dynamic launcher for it`;
    }
    const authority = route?.authority ?? endpoint?.authority ?? null;
    const baseURL = route?.baseURL ?? endpoint?.baseURL ?? null;
    providers.push(Object.freeze({ id: providerId, label, authority, baseURL, modelIds: Object.freeze([...modelIds]),
      dispatch, reason }));
    if (route !== null) routes.push(Object.freeze({ modelId: modelIds[0], providerId,
      authority: route.authority, baseURL: route.baseURL, dispatch,
      modelIds: Object.freeze([...modelIds]), route: Object.freeze(route) }));
  }
  const status = listing.status === "empty" ? "empty"
    : listing.status !== "available" ? `models-${listing.status}`
    : catalog.status === "missing" ? "catalog-missing"
      : catalog.status === "invalid" ? "catalog-invalid"
        : catalog.status === "empty" ? "catalog-empty" : "available";
  const reason = status === "models-missing"
    ? "OpenCode CLI model listing is unavailable; keep the previous routes"
    : status === "models-invalid"
      ? "OpenCode CLI model listing is malformed; keep the previous routes"
      : status === "empty" ? "OpenCode CLI reports no configured provider models"
        : status === "catalog-missing" ? catalog.reason
          : status === "catalog-invalid" ? catalog.reason
            : status === "catalog-empty" ? catalog.reason : null;
  const providerOptions = providers.map((provider) => ({ id: provider.id, label: provider.label,
    eligible: false, reason: provider.reason ?? "Catalog only; availability requires an independently admitted OpenCode provider route" }));
  return Object.freeze({ status, modelsStatus: listing.status, catalogStatus: catalog.status, reason,
    observedAt: new Date().toISOString(), providers: Object.freeze(providers),
    routes: Object.freeze(routes), providerOptions: Object.freeze(providerOptions) });
}

const digest = systemFileDigest;

async function exactExecutable(file, expected) {
  const resolved = await realpath(file);
  const info = await stat(resolved);
  if (!info.isFile() || (info.mode & 0o111) === 0 || (expected && await systemFileDigest(resolved) !== expected)) {
    throw new Error(`OpenCode prerequisite identity mismatch: ${file}`);
  }
  return resolved;
}

function exactInstalledRouteOverride(value, modelId, providerId) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value) ||
      value.provider !== undefined && value.provider !== providerId ||
      typeof value.authority !== "string" || !/^[a-z0-9.-]+:443$/.test(value.authority) ||
      (value.credential !== undefined && value.credential !== "direct-key"))
    throw new TypeError("OpenCode installed route override is invalid");
  const fixed = ROUTES[providerId];
  if (value.dynamic !== true) {
    const endpoint = value.baseURL === undefined ? null : openCodeHttpsEndpoint(value.baseURL);
    if (!fixed || fixed.authority !== value.authority ||
        (value.baseURL !== undefined && (!endpoint || endpoint.authority !== value.authority)))
      throw new TypeError("OpenCode source-bound route override does not match the launcher");
    return fixed;
  }
  const endpoint = openCodeHttpsEndpoint(value.baseURL);
  if (!endpoint || endpoint.authority !== value.authority || modelId === undefined)
    throw new TypeError("OpenCode dynamic route requires one exact HTTPS endpoint");
  const env = value.env === undefined ? [] : value.env;
  if (!Array.isArray(env) || env.length > 8 ||
      env.some((name) => typeof name !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(name)))
    throw new TypeError("OpenCode dynamic route environment names are invalid");
  const npm = value.npm === undefined || value.npm === null ? null : value.npm;
  if (npm !== null && (typeof npm !== "string" || !/^@?[a-z0-9][a-z0-9._/-]{0,127}$/.test(npm)))
    throw new TypeError("OpenCode dynamic route provider package is invalid");
  const credentialSource = value.credentialSource ?? "stored";
  if (credentialSource !== "stored" && credentialSource !== "environment")
    throw new TypeError("OpenCode dynamic route credential source is invalid");
  return Object.freeze({ provider: providerId, authority: endpoint.authority, baseURL: endpoint.baseURL,
    credential: "direct-key", dynamic: true, credentialSource,
    env: Object.freeze([...new Set(env)]),
    ...(npm ? { npm } : {}),
    source: typeof value.source === "string" && value.source.length <= 128 ? value.source : "installed-catalog" });
}

function completeCleanup(cleanup, { allowEscalated = false } = {}) {
  return cleanup?.status === "CONFIRMED_EMPTY" && cleanup.remainingMembers === 0 &&
    (allowEscalated || cleanup.escalated === false) && cleanup.runRootRemoved === true &&
    cleanup.providerEgress?.closed === true && cleanup.providerEgress?.socketRemoved === true;
}

function exactContainment(value, authority, projectRoot = null) {
  return value?.workspace === (projectRoot ? "project-readonly" : "synthetic-empty-repository-readonly") &&
    value.repositoryMounted === (projectRoot != null) &&
    value.directNetwork === "unavailable" && value.tools === (projectRoot ? "project-read" : "denied") &&
    value.permissions === (projectRoot ? "project-read" : "denied") && value.bootstrapNetwork === "disabled" &&
    value.providerEgress?.connectAuthority === authority &&
    value.providerEgress?.acceptedConnections === 0 &&
    value.providerEgress?.rejectedAuthorities === 0 &&
    value.providerEgress?.rejectedNonConnect === 0 &&
    value.providerEgress?.overflow === false;
}

export async function collectOpenCodeModelOptions(core, initialJob, mode, model, candidates) {
  let job = initialJob;
  const modelOptions = [];
  for (const candidate of candidates) {
    if (typeof candidate.name !== "string" || !candidate.name.trim() || candidate.name.length > 256) continue;
    job = await core.setConfigOption(job.jobId, model.id, candidate.value);
    if (!job.configSelections.some((entry) => entry.id === mode.id && entry.currentValue === "readonly-contributor") ||
        !job.configSelections.some((entry) => entry.id === model.id && entry.currentValue === candidate.value)) {
      throw new Error("OpenCode ACP did not echo the selected mode and model");
    }
    const effort = openCodeEffortControl(job, candidate.value);
    const effortOptions = effort?.type === "select" && effort.options?.length > 0 && effort.options.length <= 32 &&
      effort.options.every((entry) => typeof entry.value === "string" && entry.value.length > 0 &&
        entry.value.length <= 256 && typeof entry.name === "string" && entry.name.trim() &&
        entry.name.length <= 256)
      ? effort.options.map((entry) => ({ id: entry.value, label: entry.name })) : [OPENCODE_DEFAULT_EFFORT_OPTION];
    modelOptions.push({ id: candidate.value, label: candidate.name, effortOptions });
  }
  return modelOptions;
}

export function createOpenCode2012RouteRuntime({ featureDir, modelId,
  listedModelIds = null, getListedModelIds = null, rootDir = null, home = os.homedir(),
  route: routeOverride = null } = {}) {
  if (typeof featureDir !== "string" || !path.isAbsolute(featureDir) ||
      typeof home !== "string" || !path.isAbsolute(home)) {
    throw new TypeError("OpenCode candidate runtime requires absolute feature and home paths");
  }
  const validModel = typeof modelId === "string" && modelId.length <= 256 &&
    /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(modelId) &&
    !modelId.split("/").some(part => part === "." || part === "..");
  const providerId = validModel ? modelId.split("/")[0] : "";
  const fixedRoute = validModel && Object.hasOwn(ROUTES, providerId) ? ROUTES[providerId] : null;
  const installedRoute = validModel ? exactInstalledRouteOverride(routeOverride, modelId, providerId) : null;
  const experimentalOpenRouter = !fixedRoute && !installedRoute &&
    typeof modelId === "string" && modelId.length <= 256 &&
    /^openrouter\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(modelId) &&
    Array.isArray(listedModelIds) && listedModelIds.length > 0 &&
    listedModelIds.length <= 512 && listedModelIds.includes(modelId) &&
    new Set(listedModelIds).size === listedModelIds.length;
  const route = experimentalOpenRouter
    ? Object.freeze({ provider: "openrouter", authority: "openrouter.ai:443",
      credential: "openrouter-db", experimental: true }) : installedRoute ?? fixedRoute;
  if (!route) {
    throw new TypeError("OpenCode runtime requires a configured provider route");
  }
  const isProviderModel = value => typeof value === "string" && value.length <= 256 &&
    value.startsWith(`${route.provider}/`) &&
    /^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(value) &&
    !value.split("/").some(part => part === "." || part === "..");
  const credentialDb = path.join(home, ".local/share/opencode/opencode.db");
  const launcherFile = path.join(featureDir, "acp/opencode-adapter.mjs");
  const credentialFile = path.join(featureDir, "acp/opencode-credential-store.mjs");
  const directKeyFile = path.join(featureDir, "acp/opencode-direct-key-candidates.mjs");
  const xaiAuthFile = path.join(featureDir, "host-opencode-xai-auth.mjs");
  const authFile = path.join(home, ".local/share/opencode/auth.json");
  const catalogFile = openCodeCatalogPath(home);
  let positiveProof = null;
  let positiveUntil = 0;
  let pendingProof = null;
  const pendingCleanup = new Set();
  const probeHomes = new WeakMap();
  const credentialCleanup = createCredentialCleanupObligations({ homesRoot: openCodeSessionHomesRoot(home), profile: 'opencode',
    removeDatabaseCredential: async (sessionHome, id, identity) => {
      const launcher = await import(pathToFileURL(path.join(featureDir, 'host-opencode-oauth-launcher.mjs')).href);
      return launcher.removeOpenCodeOauthCredential(sessionHome, id, identity);
    } });
  let initialCleanupRecovery = null;

  async function cleanupOwned(instance, { allowEscalated = false } = {}) {
    pendingCleanup.add(instance);
    try { instance.transport.close(); } catch {}
    const cleanup = await instance.cleanup({ allowEscalated });
    if (!completeCleanup(cleanup, { allowEscalated })) {
      throw new Error("OpenCode exact runtime cleanup is incomplete; instance retained for reconciliation");
    }
    const probe = probeHomes.get(instance);
    if (probe) {
      try { await removeDisposableProbeHome(probe.root, probe.home, probe.identity); } catch {}
      probeHomes.delete(instance);
    }
    pendingCleanup.delete(instance);
    return cleanup;
  }

  async function reconcilePendingCleanup() {
    for (const instance of pendingCleanup) await cleanupOwned(instance);
  }

  async function drainRetainedInstances() {
    // The route runtime owns proof/model-probe instances that never reached
    // the child adapter. A clean child map alone cannot prove host exit safe.
    for (const instance of [...pendingCleanup]) {
      try { await cleanupOwned(instance, { allowEscalated: true }); } catch {}
    }
    let failedStarts;
    try {
      const launcher = await import(pathToFileURL(launcherFile).href);
      failedStarts = await launcher.drainFailedOpenCodeStartups();
    } catch {}
    let persisted = 0;
    try { persisted = (await credentialCleanup.recoverAll({ excludeCurrentOwner: true })).pending; } catch { persisted = 1; }
    return { confirmedEmpty: pendingCleanup.size === 0 && pendingProof === null &&
        failedStarts?.confirmedEmpty === true && persisted === 0,
      pendingInstances: pendingCleanup.size, pendingProof: pendingProof !== null,
      pendingStartups: Math.max(failedStarts?.pendingStartups ?? 0, persisted) };
  }

  async function sourceRevision() {
    const hash = createHash("sha256");
    for (const relative of SOURCE_FILES) {
      const file = path.join(featureDir, relative);
      if (await realpath(file) !== file) throw new Error(`OpenCode staged source is not an exact file: ${relative}`);
      hash.update(relative + "\0" + await digest(file) + "\0");
    }
    return hash.digest("hex");
  }

  async function prerequisites() {
    const binaryLink = await resolveSystemExecutable('opencode', { home });
    const bwrap = await resolveSystemExecutable('bwrap', { home });
    let socat;
    try { socat = await resolveSystemExecutable('socat', { home }); }
    catch { socat = await resolveSystemExecutable('socat1', { home }); }
    const [observedBinary, source, launcher, credentialStore, directKey, xaiAuth, bwrapSha256, socatSha256] = await Promise.all([
      exactExecutable(binaryLink, null).then(async binary =>
        ({ path: binary, sha256: await systemFileDigest(binary) })),
      sourceRevision(),
      import(pathToFileURL(launcherFile).href),
      import(pathToFileURL(credentialFile).href),
      import(pathToFileURL(directKeyFile).href),
      import(pathToFileURL(xaiAuthFile).href),
      exactExecutable(bwrap, null).then(systemFileDigest),
      exactExecutable(socat, null).then(systemFileDigest),
    ]);
    const cliVersion = await observedOpenCodeCliVersion(observedBinary.path) ?? 'unknown';
    if (route.dynamic && typeof launcher.startOpenCode2012DynamicDirectKey !== "function") {
      throw new Error(`OpenCode provider ${route.provider} is configured, but this Desktop build has no source-bound dynamic launcher for it`);
    }
    if (typeof credentialStore.readActiveOpenRouterCredential !== "function" ||
        typeof launcher.startOpenCode2012OpenRouterModelCandidateForDiscovery !== "function" ||
        typeof launcher.startOpenCode2012DirectKey !== "function" ||
        typeof launcher.startOpenCode2012XaiOauth !== "function" ||
        typeof launcher.readOpenCodePrivateAuthFile !== "function" ||
        typeof directKey.readDirectKeyCredential !== "function" ||
        typeof xaiAuth.readFreshXaiOauthAccess !== "function") {
      throw new Error("OpenCode staged confined launcher is incomplete");
    }
    if (route.credential === "openrouter-db") {
      await credentialStore.readActiveOpenRouterCredential(credentialDb);
    } else if (route.credential === "direct-key" && route.dynamic) {
      // A dynamic launcher owns its provider-specific credential read. When it
      // publishes a reader, validate the credential before proving the route;
      // otherwise the launcher still validates it before any prompt.
      if (typeof launcher.readOpenCodeDynamicProviderCredential === "function")
        await launcher.readOpenCodeDynamicProviderCredential({ provider: route.provider, model: modelId,
          authority: route.authority, baseURL: route.baseURL, envNames: route.env, npm: route.npm,
          credentialSource: route.credentialSource,
          authFile, dbPath: credentialDb, environment: process.env });
    } else if (route.credential === "direct-key") {
      await directKey.readDirectKeyCredential(route.provider, { authFile, dbPath: credentialDb });
    } else {
      xaiAuth.readFreshXaiOauthAccess(authFile, launcher.readOpenCodePrivateAuthFile);
    }
    return { binary: observedBinary.path, binarySha256: observedBinary.sha256,
      cliVersion, source, launcher, credentialStore, directKey, xaiAuth, bwrap, socat, bwrapSha256, socatSha256 };
  }

  async function startCandidate(preflight, projectRoot = null, selectedModel = modelId, diagnostics = null,
    ownerMcp = null, sessionHome = null, toolNetworkDisabled = false) {
    let probe = null;
    if (sessionHome === null) {
      sessionHome = await prepareOpenCodeSessionHome(home, `probe-${randomUUID()}`);
      const root = openCodeSessionHomesRoot(home);
      probe = { root, home: sessionHome, identity: await sessionHomeIdentity(root, sessionHome) };
    }
    if (initialCleanupRecovery === null) initialCleanupRecovery = credentialCleanup.recoverAll()
      .catch(error => { initialCleanupRecovery = null; throw error; });
    await initialCleanupRecovery;
    const launch = async () => {
      const projectMountProvider = projectRoot == null ? null : assignedReadOnlyMountProvider(projectRoot);
      const runtimeIdentity = { bwrap: preflight.bwrap, socat: preflight.socat,
        expectedVersion: preflight.cliVersion === 'unknown' ? null : preflight.cliVersion,
        expectedBinarySha256: preflight.binarySha256 };
      if (route.dynamic) {
        // The staged launcher owns the provider-specific credential and config
        // projection. This host passes only the installed catalog's exact HTTPS
        // endpoint and provider id; it never infers a callable route.
        return preflight.launcher.startOpenCode2012DynamicDirectKey({
          projectRoot, sessionHome, binary: preflight.binary, provider: route.provider, model: selectedModel,
          authority: route.authority, baseURL: route.baseURL, credential: "direct-key", dynamic: true,
          env: route.env, source: route.source, npm: route.npm, credentialSource: route.credentialSource,
          route: Object.freeze({ provider: route.provider, authority: route.authority,
            baseURL: route.baseURL, credential: "direct-key", dynamic: true, source: route.source,
            env: route.env, credentialSource: route.credentialSource,
            ...(route.npm ? { npm: route.npm } : {}) }),
          listedModelIds: typeof getListedModelIds === 'function' ? getListedModelIds() : listedModelIds,
          diagnostics, credentialCleanup, authFile, dbPath: credentialDb, catalogFile, ownerMcp, toolNetworkDisabled, projectMountProvider,
          ...runtimeIdentity,
        });
      }
      if (route.credential === "openrouter-db") {
        const credential = await preflight.credentialStore.readActiveOpenRouterCredential(credentialDb);
        return preflight.launcher.startOpenCode2012OpenRouterModelCandidateForDiscovery({
          projectRoot, binary: preflight.binary, credential, model: selectedModel, listedModelIds, diagnostics,
          sessionHome, ownerMcp, credentialCleanup, projectMountProvider, toolNetworkDisabled, ...runtimeIdentity,
        });
      }
      if (route.credential === "oauth-access") {
        return preflight.launcher.startOpenCode2012XaiOauth({
          projectRoot, sessionHome, binary: preflight.binary, model: selectedModel, diagnostics, ownerMcp, toolNetworkDisabled, credentialCleanup, projectMountProvider, ...runtimeIdentity,
          credential: preflight.xaiAuth.readFreshXaiOauthAccess(authFile,
            preflight.launcher.readOpenCodePrivateAuthFile),
        });
      }
      return preflight.launcher.startOpenCode2012DirectKey({
        projectRoot, sessionHome, binary: preflight.binary, provider: route.provider, model: selectedModel,
        listedModelIds: typeof getListedModelIds === 'function' ? getListedModelIds() : listedModelIds,
        diagnostics, credentialCleanup, authFile, dbPath: credentialDb, catalogFile, ownerMcp, toolNetworkDisabled, projectMountProvider, ...runtimeIdentity,
      });
    };
    const instance = await launch();
    if (probe) probeHomes.set(instance, probe);
    return instance;
  }

  function revisionFor(preflight) {
    // Bind this provider's containment and executable, independently of
    // whether the other OpenCode provider routes are ready.
    return createHash("sha256").update(JSON.stringify({
      role: "opencode-readonly-contributor", version: VERSION, model: modelId,
      binary: preflight.binarySha256, bwrap: preflight.bwrapSha256, socat: preflight.socatSha256,
      source: preflight.source, authority: route.authority,
      ...(route.dynamic ? { baseURL: route.baseURL, dynamicProvider: route.provider } : {}),
      network: "isolated-netns-unix-connect-proxy",
    })).digest("hex");
  }

  async function freshProof() {
    let instance = null;
    try {
      await reconcilePendingCleanup();
      const preflight = await prerequisites();
      instance = await startCandidate(preflight);
      const containment = await instance.attestContainment();
      const cleanup = await cleanupOwned(instance);
      instance = null;
      if (!exactContainment(containment, route.authority) || !completeCleanup(cleanup) ||
          cleanup.providerEgress.acceptedConnections !== 0) {
        throw new Error("OpenCode provider-free confinement or exact cleanup is unproven");
      }
      instance = null;
      // This is a capability-contract revision, not a global harness version
      // lock. The current canonical executable is observed and exercised by
      // the provider-free protocol/confinement probe above on every proof.
      return { eligible: true, adapterVersion: VERSION, cliVersion: preflight.cliVersion,
        executableSha256: preflight.binarySha256,
        runtimeIdentityVerified: true, confinementVerified: true,
        providerEgressVerified: true, runtimeRevision: revisionFor(preflight) };
    } catch (error) {
      if (instance) {
        try { await cleanupOwned(instance); } catch {}
      }
      return { eligible: false, adapterVersion: VERSION, cliVersion: null,
        executableSha256: null,
        runtimeIdentityVerified: false, confinementVerified: false,
        providerEgressVerified: false,
        reason: error instanceof Error ? error.message : "OpenCode prerequisite verification failed" };
    }
  }

  async function verifyRuntime({ fresh = false } = {}) {
    if (!fresh && positiveProof && Date.now() < positiveUntil) return positiveProof;
    if (!pendingProof) pendingProof = freshProof().finally(() => { pendingProof = null; });
    const proof = await pendingProof;
    if (proof.eligible) { positiveProof = proof; positiveUntil = Date.now() + 30_000; }
    else { positiveProof = null; positiveUntil = 0; }
    return proof;
  }

  // The host route uses the same pinned Desktop-owned binary, but the native
  // account's OpenCode profile and provider store instead of the sandbox's
  // temporary profile. Descriptor creation never sends a provider prompt.
  async function trustedHostRuntimeDescriptor({ fresh = false } = {}) {
    const proof = await verifyRuntime({ fresh });
    if (!proof.eligible || !proof.runtimeIdentityVerified) return { ok: false, reason: proof.reason, descriptor: null };
    try {
      const binary = await exactExecutable(await resolveSystemExecutable('opencode', { home }), null);
      if (await realpath(home) !== home) throw Error('OpenCode host paths are not canonical');
      const binarySha256 = await systemFileDigest(binary);
      const source = await sourceRevision();
      const { mintTrustedHostRuntimeDescriptor } = await import('./host-trusted-host-launch.mjs');
      return mintTrustedHostRuntimeDescriptor({ agentKind: 'opencode', command: binary, args: ['acp'], cwd: home,
        cwdMode: 'workspace', env: { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', NO_COLOR: '1',
          OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_FILEWATCHER: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
          OPENCODE_DISABLE_PROJECT_CONFIG: '1' },
        executableSha256: binarySha256,
        dependencyClosureDigest: createHash('sha256').update(JSON.stringify({ source, binary: binarySha256 })).digest('hex') });
    } catch (error) { return { ok: false, reason: `OpenCode trusted-host runtime is unavailable: ${error.message}`, descriptor: null }; }
  }

  async function createConfinedInstance({ childId = null, priorChildId = null, sessionHome: explicitSessionHome = null, target, modelId: selectedModel,
    projectRoot = null, diagnostics = null, toolNetworkDisabled = false } = {}) {
    if (diagnostics !== null && (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)))
      throw Error('ACP_DIAGNOSTICS_READ_ONLY_PROJECT_REQUIRED');
    if (target !== "/workspace" || (route.credential === "direct-key"
      ? !isProviderModel(selectedModel) : selectedModel !== modelId)) {
      throw new Error("OpenCode requires a model from its configured provider and read-only target");
    }
    await reconcilePendingCleanup();
    // Reuse the short runtime-readiness window.
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    const preflight = await prerequisites();
    await validateProjectRoot(projectRoot);
    // Durable per-child home: resolve before the launch (same shape as Qwen).
    const sessionHome = explicitSessionHome != null
      ? (typeof explicitSessionHome === "string" && path.isAbsolute(explicitSessionHome)
          ? (await prepareOpenCodeSessionHomeAt(home, explicitSessionHome))
          : (() => { throw Error("OPENCODE_SESSION_HOME_INVALID"); })())
      : priorChildId != null
        ? (await prepareOpenCodeSessionHome(home, priorChildId))
        : childId == null ? null : (await prepareOpenCodeSessionHome(home, childId));
    let ownerMcp = null;
    if (!toolNetworkDisabled && childId != null && typeof projectRoot === 'string' && path.isAbsolute(projectRoot)) {
      const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(path.join(featureDir,
        'host-owner-mcp-broker.mjs')).href);
      ownerMcp = await prepareOwnerMcpFromConfig({
        env: process.env,
        home,
        childId,
        route: 'opencode',
        targetMode: 'read-only',
        target: projectRoot,
        bwrap: preflight.bwrap,
      });
    }
    let instance;
    try {
      instance = await startCandidate(preflight, projectRoot, selectedModel, diagnostics, ownerMcp, sessionHome, toolNetworkDisabled);
    } catch (error) {
      try { await ownerMcp?.close(); } catch {}
      throw error;
    }
    try {
      await attestProjectMount(instance.transport.identity?.pid, projectRoot);
      if (!exactContainment(await instance.attestContainment(), route.authority, projectRoot)) {
        throw new Error("OpenCode candidate confinement changed before session creation");
      }
      return instance;
    } catch (error) {
      await cleanupOwned(instance);
      throw error;
    }
  }

  async function createConfinedWriter({ childId, priorChildId = null, target, worktree, modelId: selectedModel, effortId,
    targetMode = 'isolated-worktree', projectRoot = null, checkoutWriterProof = null,
    verifyCurrentCheckout = null, diagnostics = null, toolNetworkDisabled = false } = {}) {
    if ((route.credential === "direct-key" ? !isProviderModel(selectedModel) : selectedModel !== modelId) ||
        typeof rootDir !== "string" || !path.isAbsolute(rootDir))
      throw new Error("OpenCode writer requires its configured provider route and host root");
    if (!['isolated-worktree', 'current-branch'].includes(targetMode) || targetMode === 'current-branch' &&
        (target !== projectRoot || target !== checkoutWriterProof?.checkoutPath ||
         typeof verifyCurrentCheckout !== 'function')) throw Error('OPENCODE_CURRENT_CHECKOUT_AUTHORIZATION_UNAVAILABLE');
    if (targetMode === 'current-branch') {
      const { assertHostCurrentCheckoutVerifier } = await import('./host-child-task-service.mjs');
      assertHostCurrentCheckoutVerifier({ verifyCurrentCheckout, childId, agentKind: 'opencode',
        modelId: selectedModel, effortId, target });
    }
    await reconcilePendingCleanup();
    // Reuse the short runtime-readiness window.
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    const preflight = await prerequisites();
    const sessionHome = await prepareOpenCodeSessionHome(home, priorChildId ?? childId);
    if (initialCleanupRecovery === null) initialCleanupRecovery = credentialCleanup.recoverAll()
      .catch(error => { initialCleanupRecovery = null; throw error; });
    await initialCleanupRecovery;
    const configTarget = projectRoot ?? target;
    let ownerMcp = null;
    if (!toolNetworkDisabled && typeof configTarget === 'string' && path.isAbsolute(configTarget)) {
      const { prepareOwnerMcpFromConfig } = await import(pathToFileURL(path.join(featureDir,
        'host-owner-mcp-broker.mjs')).href);
      ownerMcp = await prepareOwnerMcpFromConfig({
        env: process.env,
        home,
        childId,
        route: 'opencode',
        targetMode,
        target: configTarget,
        bwrap: preflight.bwrap,
      });
    }
    const launcher = await import(pathToFileURL(launcherFile).href);
    try {
      if (route.dynamic) {
        if (typeof launcher.startOpenCodeDynamicExactHostWriter !== "function")
          throw new Error(`OpenCode provider ${route.provider} is configured, but this Desktop build has no source-bound dynamic writer launcher; read-only use remains available`);
        return await launcher.startOpenCodeDynamicExactHostWriter({ binary: preflight.binary,
          provider: route.provider, authority: route.authority, baseURL: route.baseURL,
          credential: "direct-key", dynamic: true,
          env: route.env, source: route.source, npm: route.npm, credentialSource: route.credentialSource,
          route: Object.freeze({ provider: route.provider, authority: route.authority,
            baseURL: route.baseURL, credential: "direct-key", dynamic: true, source: route.source,
            env: route.env, credentialSource: route.credentialSource,
            ...(route.npm ? { npm: route.npm } : {}) }),
          authFile, dbPath: credentialDb, catalogFile, rootDir, childId, target, worktree,
          modelId: selectedModel, effortId, diagnostics, ownerMcp, sessionHome, credentialCleanup, toolNetworkDisabled,
          bwrap: preflight.bwrap, socat: preflight.socat,
          expectedVersion: preflight.cliVersion === 'unknown' ? null : preflight.cliVersion,
          expectedBinarySha256: preflight.binarySha256,
          ...(targetMode === 'current-branch' ? { targetMode, projectRoot, checkoutWriterProof, verifyCurrentCheckout } : {}) });
      }
      return await launcher.startOpenCodeExactHostWriter({ binary: preflight.binary,
        authFile, dbPath: credentialDb, catalogFile, rootDir, childId, target, worktree, modelId: selectedModel, effortId,
        diagnostics, ownerMcp, sessionHome, credentialCleanup, toolNetworkDisabled, bwrap: preflight.bwrap, socat: preflight.socat,
        expectedVersion: preflight.cliVersion === 'unknown' ? null : preflight.cliVersion,
        expectedBinarySha256: preflight.binarySha256,
        ...(targetMode === 'current-branch' ? { targetMode, projectRoot, checkoutWriterProof, verifyCurrentCheckout } : {}) });
    } catch (error) {
      try { await ownerMcp?.close(); } catch {}
      throw error;
    }
  }

  async function probeModelOptions() {
    await reconcilePendingCleanup();
    const proof = await verifyRuntime();
    if (!proof.eligible) throw new Error(proof.reason);
    const { AcpControlCore } = await import(pathToFileURL(path.join(featureDir, "acp/core.mjs")).href);
    const preflight = await prerequisites();
    if (revisionFor(preflight) !== proof.runtimeRevision) {
      positiveUntil = 0;
      throw new Error("OpenCode runtime changed before model discovery");
    }
    const instance = await startCandidate(preflight);
    let core = null;
    let job = null;
    let clean = false;
    try {
      const clock = { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (id) => clearTimeout(id) };
      core = new AcpControlCore({ transport: instance.transport, clock,
        connectionId: "opencode-model-probe", coreInstanceId: "opencode-model-probe",
        hostCapabilities: ["session.new", "session.prompt", "session.cancel", "session.update", "session.close"],
        promptRequestTimeoutMs: 30_000 });
      await core.initialize();
      job = await core.createSession({ cwd: "/workspace" });
      const { waitForOpenCodeSessionConfig } = await import(pathToFileURL(path.join(featureDir, 'acp/opencode-adapter.mjs')).href);
      job = await waitForOpenCodeSessionConfig(core, job, { mode: 'readonly-contributor', model: modelId });
      const mode = job.configSelections.find((entry) => entry.id === "mode" && entry.type === "select");
      const model = job.configSelections.find((entry) => entry.id === "model" && entry.type === "select");
      const selectedModel = model?.options?.find((entry) => entry.value === modelId);
      if (!mode?.options?.some((entry) => entry.value === "readonly-contributor") ||
          !Array.isArray(model?.options) || model.options.length > 512 ||
          typeof selectedModel?.name !== "string" || !selectedModel.name.trim() ||
          selectedModel.name.length > 256) {
        throw new Error("OpenCode ACP did not advertise the exact restricted mode and model");
      }
      job = await core.setConfigOption(job.jobId, mode.id, "readonly-contributor");
      const cliModels = typeof getListedModelIds === 'function' ? getListedModelIds() : listedModelIds;
      const listed = Array.isArray(cliModels) ? new Set(cliModels) : null;
      const availableModels = route.credential === "direct-key"
        ? model.options.filter(entry => isProviderModel(entry.value) && (listed === null || listed.has(entry.value)))
        : [selectedModel];
      const modelOptions = await collectOpenCodeModelOptions(core, job, mode, model, availableModels);
      const released = await core.release(job.jobId);
      job = null;
      core.shutdown();
      core = null;
      const cleanup = await cleanupOwned(instance);
      clean = released.released === true && completeCleanup(cleanup) &&
        cleanup.providerEgress.acceptedConnections === 0;
      if (!clean) throw new Error("OpenCode ACP model probe release or provider-free cleanup is unproven");
      return { modelOptions,
        modelDiscovery: { source: route.experimental
          ? "acp-session-config-experimental" : "acp-session-config",
          observedAt: new Date().toISOString() },
        ...(route.experimental ? { liveVerified: false } : {}),
        runtimeRevision: proof.runtimeRevision };
    } finally {
      if (!clean) {
        try { if (job) await core?.release(job.jobId); } catch {}
        try { core?.shutdown(); } catch {}
        await cleanupOwned(instance);
      }
    }
  }

  return Object.freeze({ verifyRuntime, trustedHostRuntimeDescriptor, createConfinedInstance, createConfinedWriter, probeModelOptions,
    drainRetainedInstances,
    resolveReadOnlyTarget: async () => "/workspace",
    prerequisite: Object.freeze({ adapterVersion: VERSION, cliVersion: VERSION,
      modelId, provider: route.provider, connectAuthority: route.authority,
      ...(route.baseURL ? { baseURL: route.baseURL } : {}),
      ...(route.dynamic ? { dynamic: true, authority: route.authority } : {}),
      ...(route.experimental ? { candidateOnly: true } : {}) }) });
}

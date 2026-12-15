#!/usr/bin/env node
// Refresh a project-local reference through the same provider-free discovery
// routes as the owner inventory probe. Never changes council configuration.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fork } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { INSTALLED_FEATURE_PATH, resolveToolLayout } from "./tool-layout.mjs";
import { CATALOG_AGENT_KINDS, catalogAgent, catalogEnvelope } from "./council-catalog-worker.mjs";

export const CATALOG_BASENAME = "model-catalog.jsonc";
export const LOCAL_IGNORE = "/local.jsonc\n/model-catalog.json\n/model-catalog.jsonc\n";
// Discovery covers enabled project agents, verified inventory, and shutdown.
export const DEFAULT_CATALOG_TIMEOUT_MS = 600000;
const MAX_PREVIOUS_CATALOG_BYTES = 8 * 1024 * 1024;

export function renderCatalog(catalog) {
  return [
    "// Generated Codex Council model catalog. Local reference only; not a grant.",
    "// Regenerate this project catalog from its enabled agents:",
    "//   /opt/rosterloom/.codex-linux/features/acp-task-ui/acp/codex-desktop-acp council-catalog --project-root \"$PWD\"",
    "// Refresh may query provider metadata; it sends no inference prompts.",
    "// Disabled or omitted agents are skipped. Paused agents are shown without discovery.",
    "// Refresh replaces this file, including comments, but preserves config.jsonc and local.jsonc.",
    "// Copy exact model slugs and effort IDs into config.jsonc; null efforts mean unknown.",
    "// Check generatedAt and per-agent discovery status. Visibility is not admission.",
    "", JSON.stringify(catalog, null, 2), "",
  ].join("\n");
}

function safePath(target) {
  const absolute = path.resolve(target);
  let cursor = path.parse(absolute).root;
  for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`refusing symbolic link: ${cursor}`);
    if (!stat) break;
  }
  return absolute;
}
function regularOrMissing(file) {
  safePath(file);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`not a regular file: ${file}`);
}
export function catalogDestination(projectRoot = process.cwd()) {
  const root = safePath(projectRoot);
  if (!fs.statSync(root).isDirectory()) throw new Error("project root is not a directory");
  const directory = path.join(root, ".codex-council");
  safePath(directory);
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("initialize .codex-council before refreshing its catalog");
  }
  for (const name of [CATALOG_BASENAME, ".gitignore"]) regularOrMissing(path.join(directory, name));
  return directory;
}
function atomicWrite(file, text) {
  regularOrMissing(file);
  const temporary = path.join(path.dirname(file), `.catalog-${randomBytes(12).toString("hex")}.tmp`);
  let created = false;
  try {
    fs.writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    created = true;
    regularOrMissing(file);
    fs.renameSync(temporary, file);
    created = false;
  } finally { if (created) fs.unlinkSync(temporary); }
}
export function publishCatalog(projectRoot, catalog) {
  const directory = catalogDestination(projectRoot);
  if (catalog?.version !== 1 || !Array.isArray(catalog.agents) || typeof catalog.generatedAt !== "string") {
    throw new Error("invalid catalog result");
  }
  const ignorePath = path.join(directory, ".gitignore");
  let existing = "";
  if (fs.existsSync(ignorePath)) {
    const fd = fs.openSync(ignorePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error("council .gitignore is not a regular file");
      existing = fs.readFileSync(fd, "utf8");
    } finally { fs.closeSync(fd); }
  }
  // A council with a config/ folder also keeps the personal overlay private there.
  const organized = fs.lstatSync(path.join(directory, "config"), { throwIfNoEntry: false })?.isDirectory();
  // Append after existing patterns so a previous negation cannot expose this
  // account-specific catalog. Preserve every existing byte and user pattern.
  const needed = [...(organized ? ["/config/local.jsonc"] : []), ...LOCAL_IGNORE.trimEnd().split("\n")];
  const effectiveLines = existing.split(/\r?\n/).filter(line => line && !line.startsWith('#'));
  const tail = effectiveLines.slice(-needed.length);
  const alreadyFinal = tail.length === needed.length && needed.every(pattern => tail.includes(pattern));
  if (!alreadyFinal) {
    atomicWrite(ignorePath, existing + (existing && !existing.endsWith("\n") ? "\n" : "") + needed.join("\n") + "\n");
  }
  const destination = path.join(directory, CATALOG_BASENAME);
  atomicWrite(destination, renderCatalog(catalog));
  return destination;
}

// Only the generated catalog is read here. It has a JSONC header followed by
// JSON; an invalid or oversized previous file must not stop a fresh refresh.
export function readPreviousCatalog(projectRoot) {
  const file = path.join(catalogDestination(projectRoot), CATALOG_BASENAME);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > MAX_PREVIOUS_CATALOG_BYTES) return { status: "invalid" };
    // Read one byte past the observed length so concurrent growth is rejected
    // without allocating the full maximum for every normal refresh.
    const data = Buffer.alloc(info.size + 1);
    let used = 0;
    while (used < data.length) {
      const count = fs.readSync(fd, data, used, data.length - used, null);
      if (count === 0) break;
      used += count;
    }
    if (used > info.size) return { status: "invalid" };
    const text = data.subarray(0, used).toString("utf8")
      .replace(/^(?:\s*\/\/[^\r\n]*(?:\r?\n|$))+/, "");
    const catalog = JSON.parse(text);
    if (catalog?.version !== 1 || !Array.isArray(catalog.agents)) return { status: "invalid" };
    return { status: "available", catalog };
  } catch (error) {
    return { status: error?.code === "ENOENT" ? "missing" : "invalid" };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const safeCatalogText = value => typeof value === "string" && value.length > 0 &&
  value.length <= 256 && !/[\x00-\x1f\x7f-\x9f]/u.test(value);
const safeEffortId = value => value === "" || safeCatalogText(value);

function catalogRows(catalog) {
  if (catalog?.version !== 1 || !Array.isArray(catalog.agents)) return null;
  const rows = new Map();
  for (const row of catalog.agents) {
    if (!safeCatalogText(row?.agent) || rows.has(row.agent) || !Array.isArray(row.models)) return null;
    const models = new Map();
    for (const model of row.models) {
      if (!safeCatalogText(model?.slug) || models.has(model.slug)) return null;
      const effortIds = Array.isArray(model.reasoningEfforts)
        ? model.reasoningEfforts.map(effort => effort?.id) : null;
      const efforts = effortIds && effortIds.every(safeEffortId) ? effortIds : null;
      models.set(model.slug, efforts);
    }
    rows.set(row.agent, { discovery: row.discovery, models });
  }
  return rows;
}

// Compare only agents successfully refreshed in both snapshots. In particular,
// a paused, failed, or empty discovery is not evidence that its models vanished.
export function renderCatalogChanges(previous, current, { color = false } = {}) {
  if (previous?.status === "missing") return "No previous catalog; changes will be shown after the next refresh.\n";
  const before = previous?.status === "available" ? catalogRows(previous.catalog) : null;
  const after = catalogRows(current);
  if (!before || !after) return "Previous catalog unavailable or invalid; model changes cannot be compared.\n";
  const lines = [], skipped = [];
  const paint = (code, line) => color ? `\u001b[${code}m${line}\u001b[0m` : line;
  const comparisonIssue = row => {
    if (!row) return "absent";
    if (row.discovery === "paused") return "paused";
    if (row.discovery !== "refreshed") return "refresh unavailable";
    if (row.models.size === 0) return "no models";
    return null;
  };
  const agents = [...new Set([...before.keys(), ...after.keys()])].sort();
  for (const agent of agents) {
    const old = before.get(agent), next = after.get(agent);
    const previousIssue = comparisonIssue(old);
    const currentIssue = comparisonIssue(next);
    if (currentIssue || previousIssue) {
      const status = currentIssue
        ? `current catalog ${currentIssue}`
        : `refreshed with ${next.models.size} model${next.models.size === 1 ? "" : "s"}; previous catalog ${previousIssue}`;
      skipped.push(`  ${agent} (${status})`);
      continue;
    }
    for (const slug of [...next.models.keys()].sort()) {
      if (!old.models.has(slug)) lines.push(paint("32", `+ ${agent}  ${slug}`));
      else {
        const a = old.models.get(slug), b = next.models.get(slug);
        if (!a || !b) continue;
        const display = id => id === "" ? '""' : id;
        const added = b.filter(id => !a.includes(id)).map(id => `+${display(id)}`);
        const removed = a.filter(id => !b.includes(id)).map(id => `-${display(id)}`);
        if (added.length || removed.length) lines.push(paint("33", `~ ${agent}  ${slug}  efforts ${[...added, ...removed].join(" ")}`));
      }
    }
    for (const slug of [...old.models.keys()].sort()) {
      if (!next.models.has(slug)) lines.push(paint("31", `- ${agent}  ${slug}`));
    }
  }
  return "Catalog changes since previous refresh:\n" +
    (lines.length ? lines.join("\n") : "  No model or effort changes in comparable agents.") + "\n" +
    (skipped.length ? `Not compared:\n${skipped.join("\n")}\n` : "");
}

export function runCatalogWorker({ featureDir, projectRoot, timeoutMs = DEFAULT_CATALOG_TIMEOUT_MS, onProgress = () => {} }) {
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) throw new Error("an exact project root is required");
  return new Promise((resolve, reject) => {
    const cache = path.isAbsolute(process.env.XDG_CACHE_HOME ?? "") ? process.env.XDG_CACHE_HOME : path.join(os.homedir(), ".cache");
    const scratch = safePath(path.join(cache, "codex-desktop-dev", "council-catalog"));
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    const rootDir = fs.mkdtempSync(path.join(scratch, "codex-council-catalog-"));
    const child = fork(fileURLToPath(new URL("./council-catalog-worker.mjs", import.meta.url)),
      [featureDir, rootDir, projectRoot], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    let message;
    let problem;
    let killTimer;
    const killGroup = (signal) => { try { process.kill(-child.pid, signal); } catch { /* already exited */ } };
    const stop = (reason) => {
      if (problem) return;
      problem = reason;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), 6000);
    };
    const deadline = setTimeout(() => stop("catalog discovery deadline exceeded; previous catalog retained"), timeoutMs);
    const onSignal = () => stop("catalog discovery interrupted; previous catalog retained");
    process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal);
    child.on("message", (value) => {
      if (JSON.stringify(value).length > 8 * 1024 * 1024) stop("catalog output exceeds size bound");
      else if (value?.type === "progress") onProgress(value.event);
      else message = value;
    });
    child.on("error", () => { problem = "catalog discovery worker could not start"; });
    child.on("close", (code) => {
      clearTimeout(deadline); clearTimeout(killTimer);
      process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal);
      // Some adapter transports own detached groups. Killing this worker's
      // group is not proof they drained; retain evidence unless the router
      // explicitly confirmed cleanup.
      killGroup("SIGKILL");
      const cleanupConfirmed = message?.cleanupConfirmed === true;
      if (cleanupConfirmed) fs.rmSync(rootDir, { recursive: true, force: true });
      if (problem || code !== 0 || message?.ok !== true || !cleanupConfirmed) {
        const reason = problem ?? message?.error ?? "catalog discovery did not complete";
        const error = new Error(reason + (cleanupConfirmed ? "" : `; cleanup unconfirmed, state retained at ${rootDir}`));
        if (!cleanupConfirmed) error.retainedStateDirectory = rootDir;
        reject(error);
      } else resolve(message.catalog);
    });
  });
}

// Resolve settings through the host that will run discovery. A host without
// folder support would see no agents.json there and check every agent.
async function agentSettingsPath(directory, featureDir) {
  const module = path.join(featureDir, "host-agent-config.mjs");
  const resolve = fs.existsSync(module) ? (await import(pathToFileURL(module).href)).resolveAgentConfigPath : undefined;
  if (resolve) return resolve(directory);
  if (fs.existsSync(path.join(directory, "config", "agents.json"))) {
    throw new Error("this ACP build cannot read .codex-council/config/agents.json; refresh with an updated build");
  }
  return path.join(directory, "agents.json");
}

// With nothing enabled there is nothing to discover, so the host router and
// every provider adapter stay unloaded. Anything this strict read does not
// recognize goes to the host, which owns validation and its diagnostics.
function agentStatesWithNoneEnabled(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > 16384) return null;
    const value = JSON.parse(fs.readFileSync(fd, "utf8"));
    const isMap = entry => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry);
    if (!isMap(value) || value.schemaVersion !== 1 || !isMap(value.agents) ||
        Object.keys(value).some(key => !["schemaVersion", "agents"].includes(key)) ||
        Object.entries(value.agents).some(([kind, state]) =>
          !CATALOG_AGENT_KINDS.includes(kind) || !["disabled", "paused"].includes(state))) return null;
    return Object.fromEntries(CATALOG_AGENT_KINDS.map(kind => [kind, value.agents[kind] ?? "disabled"]));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  } finally { fs.closeSync(fd); }
}

function describeProgress(event, settingsName) {
  const known = kind => CATALOG_AGENT_KINDS.includes(kind);
  const list = kinds => Array.isArray(kinds) && kinds.every(known) ? kinds.join(", ") || "none" : null;
  if (event?.phase === "plan") {
    const enabled = list(event.enabled), paused = list(event.paused), disabled = list(event.disabled);
    if (enabled === null || paused === null || disabled === null) return "";
    return `Enabled (will check): ${enabled}\nPaused (not checked): ${paused}\nDisabled or omitted (not checked): ${disabled}\n` +
      (event.enabled.length ? "" : `No agents are enabled. Edit ${settingsName} or run council-agents to detect installations.\n`);
  }
  if (event?.phase === "waiting") {
    const kinds = list(event.kinds);
    return kinds === null ? "" : `Waiting for startup: ${kinds}\n`;
  }
  if (event?.phase === "checking" && known(event.kind) && ["models", "login-and-models"].includes(event.operation)) {
    const operation = event.operation === "login-and-models" ? "checking the existing login and model options" :
      "discovering models and reasoning efforts";
    return `Checking ${event.kind}: enabled in agents.json; ${operation}.\n`;
  }
  if (event?.phase === "result" && known(event.kind) && ["refreshed", "unavailable", "failed"].includes(event.status))
    return `${event.kind}: ${event.status}.\n`;
  return "";
}

const shellQuote = value => `'${value.replaceAll("'", `'\\''`)}'`;

// Commands for the tools this run resolved. The initializer ships with the app's
// skill, not with the ACP core, and neither command is assumed to be on PATH.
function councilCommands({ featureDir, coreDir }) {
  const suffix = path.join(path.sep, INSTALLED_FEATURE_PATH);
  const appRoot = featureDir.endsWith(suffix) ? featureDir.slice(0, -suffix.length) : null;
  const init = appRoot === null
    ? `node ${shellQuote(fileURLToPath(new URL("./council-config.mjs", import.meta.url)))} --init`
    : `${shellQuote(path.join(appRoot, "resources/cua_node/bin/node"))} ${shellQuote(path.join(appRoot,
      "resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-config.mjs"))} --init`;
  const launcher = path.join(coreDir, "codex-desktop-acp");
  const acp = fs.existsSync(launcher) ? shellQuote(launcher) : `node ${shellQuote(`${launcher}.mjs`)}`;
  return { init, acp };
}

export async function runCouncilCatalogCli(argv = process.argv.slice(2)) {
  const layout = resolveToolLayout(import.meta.url, argv, { preferInstalled: true });
  if (argv.includes("--help") || argv.includes("-h")) {
    const { init, acp } = councilCommands(layout);
    process.stdout.write("usage: codex-desktop-acp council-catalog [--project-root <directory>] [--timeout-ms <1000..600000>] [--feature-dir <directory>] [--core-dir <directory>]\n");
    process.stdout.write("Checks only agents enabled in the project council's agents.json and reports the selection and discovery progress.\n"
      + "That file is .codex-council/config/agents.json, or .codex-council/agents.json in a flat council.\n"
      + `Start a council:     ${init} <project-root>\n`
      + `Refresh its guides:  ${init} <project-root> --refresh-docs --refresh-briefs\n`
      + `Select agents:       ${acp} council-agents --project-root <project-root>\n`
      + `Refresh the catalog: ${acp} council-catalog --project-root <project-root>\n`);
    return;
  }
  // The host router binds adapters to featureDir/acp; it has no independent
  // core-directory override. Do not silently ignore an explicit different one.
  if (argv.includes("--core-dir") && layout.coreDir !== path.join(layout.featureDir, "acp")) {
    throw new Error("council catalog uses the host's staged <feature-dir>/acp core; a different --core-dir is unsupported");
  }
  let projectRoot = process.cwd();
  let timeoutMs = DEFAULT_CATALOG_TIMEOUT_MS;
  for (let index = 0; index < layout.argv.length; index += 1) {
    const arg = layout.argv[index];
    if (arg === "--project-root" && layout.argv[index + 1]) projectRoot = layout.argv[++index];
    else if (arg === "--timeout-ms" && /^\d+$/.test(layout.argv[index + 1] ?? "")) timeoutMs = Number(layout.argv[++index]);
    else throw new Error(`unknown or incomplete option: ${arg}`);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) throw new Error("timeout-ms must be 1000..600000");
  const requested = path.resolve(projectRoot);
  if (fs.statSync(requested, { throwIfNoEntry: false })?.isDirectory()
      && !fs.lstatSync(path.join(requested, ".codex-council"), { throwIfNoEntry: false })) {
    throw new Error(`initialize .codex-council before refreshing its catalog: ${councilCommands(layout).init} ${shellQuote(requested)}`);
  }
  projectRoot = path.dirname(catalogDestination(projectRoot)); // Reject unsafe destinations before discovery.
  const settings = await agentSettingsPath(path.join(projectRoot, ".codex-council"), layout.featureDir);
  const settingsName = path.relative(projectRoot, settings);
  regularOrMissing(settings);
  if (!fs.existsSync(settings)) {
    throw new Error(`council-catalog needs ${settingsName} to select agents; ordinary ACP use does not. `
      + `Create it with: ${councilCommands(layout).acp} council-agents --project-root ${shellQuote(projectRoot)}`);
  }
  process.stdout.write(`Reading project agent settings: ${settings}\n`);
  const idle = agentStatesWithNoneEnabled(settings);
  let catalog;
  if (idle) {
    const withState = state => CATALOG_AGENT_KINDS.filter(kind => idle[kind] === state);
    process.stdout.write(describeProgress({ phase: "plan", enabled: [], paused: withState("paused"),
      disabled: withState("disabled") }, settingsName));
    catalog = catalogEnvelope(withState("paused").map(kind =>
      catalogAgent({ kind, status: "paused" }, "paused")), new Date());
  } else {
    catalog = await runCatalogWorker({ featureDir: layout.featureDir, projectRoot, timeoutMs,
      onProgress: event => process.stdout.write(describeProgress(event, settingsName)) });
  }
  const previous = readPreviousCatalog(projectRoot);
  const destination = publishCatalog(projectRoot, catalog);
  const enabledAgents = catalog.agents.filter(agent => agent.discovery !== "paused");
  const pausedCount = catalog.agents.length - enabledAgents.length;
  const models = enabledAgents.reduce((total, agent) => total + agent.models.length, 0);
  process.stdout.write(`${destination}: ${models} models from ${enabledAgents.length} enabled agents; ${pausedCount} paused (not checked); reference only\n`);
  const unavailable = catalog.agents.filter((agent) => agent.discovery !== "paused" &&
    (agent.discovery !== "refreshed" || !agent.models.length));
  if (unavailable.length) process.stdout.write(`Discovery unavailable or empty: ${unavailable.map((agent) => agent.agent).join(", ")}. See per-agent status; unknown efforts remain null.\n`);
  process.stdout.write(renderCatalogChanges(previous, catalog, {
    color: process.stdout.isTTY === true && !Object.hasOwn(process.env, "NO_COLOR") && process.env.TERM !== "dumb",
  }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCouncilCatalogCli().catch((error) => { process.stderr.write(`council catalog: ${error.message}\n`); process.exitCode = 1; });
}

"use strict";

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Declarations express preferences, never runtime eligibility or authority.
export const COUNCIL_DIRECTORY = ".codex-council";
export const CONFIG_BASENAME = "config.jsonc";
const ROLE_POLICY_BASENAME = "role-policy.jsonc";
const CONFIG_EXAMPLE = `${CONFIG_BASENAME}.example`;
export const LEGACY_BASENAME = ".codex-council.jsonc";
export const MIGRATION_HINT = "Migrate .codex-council.jsonc to .codex-council/config.jsonc "
  + "(version: 2, roles): use one seat per role with quorum: 1 and width: 1; "
  + "copy architect to both planner and architect, and carry critic, workhorse and code-reviewer "
  + "over unchanged; add investigator with empty seats, quorum 1 and width 1. Add the six role briefs with --init in an empty project directory; "
  + "move personal choices to .codex-council/local.jsonc. Migration is never automatic.";
export const CONFIG_VERSION = 2;
export const VERSION_MIGRATION_HINT = "Council version 2 is required: preserve existing role seats and custom brief bodies; "
  + "add investigator with {quorum: 1, width: 1, seats: []}; preserve existing role instruction files "
  + "and create investigator.md from the owner's requirements if needed; "
  + "set base and any local overlay version to 2. See references/council-setup.md#version-1-migration. "
  + "Migration never selects agents or grants a parent fallback.";
export const AGENT_KINDS = Object.freeze([
  "agy", "claude-code", "codex-acp", "deepseek", "grok-build", "mcode", "qwen-code", "mimo", "muse", "opencode", "pi", "vibe",
]);

function role(order, access, takes, verdicts, dispatch, fallback, mayWriteOwnWorktree = false) {
  return Object.freeze({ order, access, takes: Object.freeze(takes), verdicts: Object.freeze(verdicts),
    dispatch, fallback, mayWriteOwnWorktree });
}
import { ROLE_ENTRY_HINTS } from "./council-adapters.mjs";

export const ROLES = Object.freeze({
  investigator: role(0, "read-only", ["task"], [], "fan-out", "bounded recovery, then local fallback"),
  planner: role(1, "read-only", ["task", "investigation"], [], "fan-out", "bounded recovery, then local fallback", true),
  critic: role(2, "read-only", ["investigation", "plan", "architecture"], ["accept", "revise", "reject"],
    "fan-out", "bounded recovery, then labeled self-review; never independent approval", true),
  architect: role(3, "read-only", ROLE_ENTRY_HINTS.architect, [], "fan-out", "recover unavailable capability; disabled seat requires policy resolution", true),
  workhorse: role(4, "write", ROLE_ENTRY_HINTS.workhorse, [], "partition", "bounded recovery, then local fallback", true),
  "code-reviewer": role(5, "read-only", ROLE_ENTRY_HINTS["code-reviewer"], ["approve", "changes-requested", "blocking"],
    "fan-out", "local self-review fallback; independent-approval effects held", true),
});
export const ROLE_NAMES = Object.freeze(Object.keys(ROLES));

// Replace comments with whitespace, never join adjacent JSON tokens.
export function stripJsonComments(text) {
  if (typeof text !== "string") throw new TypeError("council config must be text");
  let out = "";
  let state = "json";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (state === "string") {
      out += char;
      if (char === "\\") { out += next ?? ""; index += 1; }
      else if (char === '"') state = "json";
    } else if (state === "line") {
      out += char === "\n" || char === "\r" ? char : " ";
      if (char === "\n" || char === "\r") state = "json";
    } else if (state === "block") {
      if (char === "*" && next === "/") { out += "  "; index += 1; state = "json"; }
      else out += char === "\n" || char === "\r" ? char : " ";
    } else if (char === '"') { out += char; state = "string"; }
    else if (char === "/" && (next === "/" || next === "*")) {
      state = next === "/" ? "line" : "block";
      out += "  "; index += 1;
    } else out += char;
  }
  if (state === "block") throw new SyntaxError("unterminated block comment");
  return out;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function unknownFields(value, allowed, label, errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${label}: unknown field ${JSON.stringify(key)}`);
  }
}
const ACCESS_MODES = Object.freeze(["sandboxed", "trusted-full-host"]);
const ACCESS_TARGETS = Object.freeze(["read-only", "isolated-worktree", "current-branch"]);
// A seat's optional access preference. It never carries a path, route or grant.
function validAccess(value) {
  return isObject(value) && Object.keys(value).length === 2 &&
    ACCESS_MODES.includes(value.mode) && ACCESS_TARGETS.includes(value.target);
}
const ROLE_POLICY_FIELDS = ["quorum", "width", "parallel-agents", "auto-writes"];
const DEFAULT_ROLE_POLICY = Object.fromEntries(ROLE_NAMES.map((role) => [role, {
  quorum: 1,
  width: role === "investigator" ? 6 : role === "critic" ? 2 : 4,
  "parallel-agents": role === "critic" ? 2 : 4,
  ...(role === "workhorse" ? { "auto-writes": false } : {}),
}]));

export function parseCouncilRolePolicy(text) {
  if (text === null) return { ok: true, roles: DEFAULT_ROLE_POLICY, errors: [] };
  let parsed;
  try { parsed = parseCouncilJson(text); }
  catch (error) { return { ok: false, roles: {}, errors: [`not valid JSONC: ${error.message}`] }; }
  const errors = [], roles = {};
  if (!isObject(parsed)) return { ok: false, roles, errors: ["top level must be an object"] };
  unknownFields(parsed, ["version", "roles"], "role policy", errors);
  if (parsed.version !== 1) errors.push("version must be 1");
  if (!isObject(parsed.roles)) return { ok: false, roles, errors: [...errors, "roles must be an object"] };
  unknownFields(parsed.roles, ROLE_NAMES, "roles", errors);
  for (const name of ROLE_NAMES) {
    const block = parsed.roles[name];
    if (!isObject(block)) { errors.push(`${name}: role policy is required`); continue; }
    unknownFields(block, ROLE_POLICY_FIELDS, name, errors);
    const { width, quorum, "parallel-agents": parallel } = block;
    if (!Number.isSafeInteger(width) || width < 1)
      errors.push(`${name}: width must be an integer at least 1`);
    if (!Number.isSafeInteger(quorum) || quorum < 0 || quorum > width)
      errors.push(`${name}: quorum must be a non-negative integer no greater than width`);
    if (!Number.isSafeInteger(parallel) || parallel < 1 || parallel > width) {
      const current = Number.isSafeInteger(parallel) ? ` (currently ${parallel})` : "";
      const max = Number.isSafeInteger(width) && width > 0 ? `${width} (the role width)` : "width";
      errors.push(`${name}: parallel-agents${current} must be an integer from 1 through ${max}`);
    }
    if (Object.hasOwn(block, "auto-writes") && (name !== "workhorse" || typeof block["auto-writes"] !== "boolean"))
      errors.push(`${name}: auto-writes must be a boolean on the workhorse role only`);
    roles[name] = { quorum, width, "parallel-agents": parallel,
      ...(name === "workhorse" ? { "auto-writes": block["auto-writes"] === true } : {}) };
  }
  return { ok: !errors.length, roles: errors.length ? {} : roles, errors };
}

function parseCouncilJson(text) {
  const json = stripJsonComments(text);
  const parsed = JSON.parse(json);
  // JSON.parse accepts duplicate keys. Reject them rather than hiding an
  // earlier owner declaration behind a later value (including escaped keys).
  const scopes = [];
  for (const token of json.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === "{") scopes.push(new Set());
    else if (value === "[") scopes.push(null);
    else if (value === "}" || value === "]") scopes.pop();
    else if (/^\s*:/.test(json.slice(token.index + value.length))) {
      const key = JSON.parse(value);
      const keys = scopes.at(-1);
      if (keys.has(key)) throw new SyntaxError(`duplicate field ${JSON.stringify(key)}`);
      keys.add(key);
    }
  }
  return parsed;
}

export function parseCouncilConfig(text, { overlay = false, rolePolicy = DEFAULT_ROLE_POLICY } = {}) {
  let parsed;
  try { parsed = parseCouncilJson(text); }
  catch (error) { return { ok: false, roles: {}, errors: [`not valid JSONC: ${error.message}`] }; }
  const errors = [];
  const roles = {};
  if (!isObject(parsed)) return { ok: false, roles: {}, errors: ["top level must be an object"] };
  unknownFields(parsed, ["version", "roles"], "config", errors);
  if (parsed.version !== CONFIG_VERSION) errors.push(VERSION_MIGRATION_HINT);
  if (!isObject(parsed.roles)) errors.push("roles must be an object");
  else {
    unknownFields(parsed.roles, ROLE_NAMES, "roles", errors);
    for (const name of ROLE_NAMES) {
      if (!Object.hasOwn(parsed.roles, name)) {
        if (!overlay) errors.push(`${name}: role is required`);
        continue;
      }
      const block = parsed.roles[name];
      if (!isObject(block)) { errors.push(`${name}: must be an object`); continue; }
      // Obsolete policy keys can remain in owner files during manual cleanup.
      unknownFields(block, ["reuse-from", "seats", ...ROLE_POLICY_FIELDS], name, errors);
      if (Object.hasOwn(block, "reuse-from")) {
        const producers = ["investigator", "planner", "architect"];
        if (!producers.includes(name) || !Array.isArray(block["reuse-from"]) ||
            block["reuse-from"].some((role) => !producers.includes(role) || role === name) ||
            new Set(block["reuse-from"]).size !== block["reuse-from"].length) {
          errors.push(`${name}: reuse-from must list distinct other read-only producer roles`);
        }
      }
      if (!Array.isArray(block.seats)) { errors.push(`${name}: seats must be an array`); continue; }
      const identities = new Set();
      block.seats.forEach((seat, index) => {
        const label = `${name}.seats[${index}]`;
        if (!isObject(seat)) { errors.push(`${label}: must be an object`); return; }
        unknownFields(seat, ["agent", "model", "reasoning-effort", "rank", "access"], label, errors);
        if (Object.hasOwn(seat, "access") && !validAccess(seat.access)) {
          errors.push(`${label}: access must contain only mode (${ACCESS_MODES.join(" or ")}) and target (${ACCESS_TARGETS.join(", ")})`);
        }
        if (seat.agent !== "cursor" && !AGENT_KINDS.includes(seat.agent))
          errors.push(`${label}: unknown agent ${JSON.stringify(seat.agent)}`);
        if (typeof seat.model !== "string" || !seat.model.trim()) errors.push(`${label}: model is required`);
        if (typeof seat["reasoning-effort"] !== "string") errors.push(`${label}: reasoning-effort is required (use "" when none)`);
        if (Object.hasOwn(seat, "rank") && (!Number.isSafeInteger(seat.rank) || seat.rank < 1)) {
          errors.push(`${label}: rank must be an integer at least 1`);
        }
        const identity = JSON.stringify([seat.agent, seat.model, seat["reasoning-effort"]]);
        if (identities.has(identity)) errors.push(`${label}: duplicate seat cannot count toward quorum`);
        identities.add(identity);
      });
      roles[name] = { ...rolePolicy[name],
        ...(Object.hasOwn(block, "reuse-from") ? { "reuse-from": block["reuse-from"] } : {}),
        seats: block.seats.map((seat) => isObject(seat)
          ? { agent: seat.agent, model: seat.model, "reasoning-effort": seat["reasoning-effort"],
            ...(Object.hasOwn(seat, "rank") ? { rank: seat.rank } : {}),
            ...(validAccess(seat.access) ? { access: { mode: seat.access.mode, target: seat.access.target } } : {}) } : seat) };
    }
  }
  return { ok: errors.length === 0, roles: errors.length ? {} : roles, errors };
}

// The skill and the ACP tools ship in one app tree.
// Packaged templates are written for the generic root; localizeInstallPrefix
// writes this package's own root into what a project receives.
const TEMPLATE_APP_ROOT = "/opt/rosterloom";
export const INSTALLED_APP_ROOT = "/opt/rosterloom";
const SKILL_IN_APP = "resources/plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration";
const CATALOG_IN_APP = ".codex-linux/features/acp-task-ui/acp/codex-desktop-acp";
export const INSTALLED_INIT_COMMAND = `${INSTALLED_APP_ROOT}/resources/cua_node/bin/node \\\n`
  + `  ${INSTALLED_APP_ROOT}/${SKILL_IN_APP}/scripts/council-config.mjs \\\n  --init "$PWD"`;

// Strict JSON, so the explanation lives in config.jsonc and ACP-INSTALL.md.
export function renderAgentConfigTemplate() {
  const agents = Object.fromEntries([...AGENT_KINDS].sort().map((kind) => [kind, "disabled"]));
  return JSON.stringify({ schemaVersion: 1, agents }, null, 2) + "\n";
}

function renderRolePolicy() {
  return `// Project Council policy. Set role limits here for both project and favourite choices.
// quorum: minimum number of selected, eligible seats needed to use a role.
//   If fewer qualify, the role is below quorum. A quorum of 0 disables only
//   Architect. Quorum does not let you skip results from seats already started.
// width: maximum number of ranked eligible seats to consider for a role.
// parallel-agents: maximum number that can run together. The picker calls this
//   "Maximum at once". It ranges from 1 through width. Set it at least as high
//   as quorum if the role needs to meet quorum in one dispatch.
//
// Example: quorum 1, width 4, and parallel-agents 2 means at least one seat
// must qualify, up to four are considered, and up to two run together.
// Candidates that are not started can serve as standbys.
//
// Set workhorse.auto-writes to true to preselect isolated-worktree edits for eligible
// Workhorse, Planner, Architect, and Critic choices. Explicit read-only choices stay
// read-only. Use the picker for current-checkout edits and Trusted full host.
// With auto-writes off, select access in the picker or load a saved choice.
// Each Send still requires a fresh ACP grant.
${JSON.stringify({ version: 1, roles: DEFAULT_ROLE_POLICY }, null, 2)}
`;
}

export function renderTemplate(catalog = {}) {
  const template = readRegular(path.join(DEFAULT_BRIEFS, CONFIG_EXAMPLE));
  const { ok, errors } = parseCouncilConfig(template);
  if (!ok) throw new Error(`${CONFIG_EXAMPLE}: ${errors.join("\n")}`);
  const lines = [];
  for (const agent of AGENT_KINDS) {
    for (const model of Array.isArray(catalog[agent]) ? catalog[agent] : []) {
      if (typeof model?.id !== "string" || !model.id.trim()) continue;
      for (const effort of Array.isArray(model.efforts) && model.efforts.length ? model.efforts : [""]) {
        if (typeof effort === "string") lines.push(`// Offered seat: ${JSON.stringify({ agent, model: model.id, "reasoning-effort": effort })}`);
      }
    }
  }
  return localizeInstallPrefix(lines.length ? `${template}\n${lines.join("\n")}\n` : template);
}

// Project role files are owner-authored instructions, not a copy of a template.
// Role packet metadata comes from the runtime contract, independently of the
// file's text or frontmatter. Even an empty file is a valid instruction file.
function parseBrief(text, name) {
  return { role: name, takes: [...ROLES[name].takes], verdicts: [...ROLES[name].verdicts], body: text, text };
}

function assertNoSymlinks(target) {
  const absolute = path.resolve(target);
  let cursor = path.parse(absolute).root;
  for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error(`symbolic links are not allowed: ${cursor}`);
  }
  return absolute;
}
function readRegular(file) {
  assertNoSymlinks(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`not a regular file: ${file}`);
    return fs.readFileSync(fd, "utf8");
  } finally { fs.closeSync(fd); }
}
function rejectLegacy(projectRoot, target) {
  if (path.basename(target) === LEGACY_BASENAME
      || fs.lstatSync(path.join(projectRoot, LEGACY_BASENAME), { throwIfNoEntry: false })) {
    throw new Error(MIGRATION_HINT);
  }
}

// Organized councils keep role guidance in roles/, settings in config/ and the
// install guide in setup/. Other names, and earlier councils, use the top level.
function councilFolder(name) {
  if (name === INSTALL_GUIDE) return "setup";
  if ([CONFIG_BASENAME, CONFIG_EXAMPLE, ROLE_POLICY_BASENAME, "local.jsonc", "local.jsonc.example", "agents.json", BRIEF_BASELINES].includes(name)) return "config";
  return ROLE_GUIDANCE_FILES.includes(name) || name === "<role>.md" ? "roles" : null;
}

// Two copies are an error so a stale one never silently wins. A missing file
// belongs in its folder only when the project already has that folder.
export function councilFilePath(directory, name) {
  const flat = path.join(directory, name);
  const folder = councilFolder(name);
  if (!folder) return flat;
  const parent = assertNoSymlinks(path.join(directory, folder));
  const info = fs.lstatSync(parent, { throwIfNoEntry: false });
  if (!info) return flat;
  if (!info.isDirectory()) throw new Error(`not a directory: ${parent}`);
  const organized = assertNoSymlinks(path.join(parent, name));
  if (!fs.lstatSync(flat, { throwIfNoEntry: false })) return organized;
  if (fs.lstatSync(organized, { throwIfNoEntry: false })) {
    throw new Error(`both ${name} and ${folder}/${name} exist; keep only one`);
  }
  return flat;
}

export function loadCouncilDirectory(target = process.cwd()) {
  const absolute = path.resolve(target);
  const directory = path.basename(absolute) === COUNCIL_DIRECTORY ? absolute : path.join(absolute, COUNCIL_DIRECTORY);
  const projectRoot = path.dirname(directory);
  const result = { ok: false, roles: {}, errors: [], warnings: [], directory, configText: null, localText: null, briefs: {} };
  try {
    rejectLegacy(projectRoot, absolute);
    assertNoSymlinks(directory);
    if (!fs.statSync(directory).isDirectory()) throw new Error(`not a directory: ${directory}`);
    result.configText = readRegular(councilFilePath(directory, CONFIG_BASENAME));
    const policyPath = councilFilePath(directory, ROLE_POLICY_BASENAME);
    const policyText = fs.lstatSync(policyPath, { throwIfNoEntry: false }) ? readRegular(policyPath) : null;
    const rolePolicy = parseCouncilRolePolicy(policyText);
    result.errors.push(...rolePolicy.errors.map((error) => `${ROLE_POLICY_BASENAME}: ${error}`));
    const base = parseCouncilConfig(result.configText, { rolePolicy: rolePolicy.roles });
    result.errors.push(...base.errors.map((error) => `config.jsonc: ${error}`));
    let local = { ok: true, roles: {} };
    const localPath = councilFilePath(directory, "local.jsonc");
    if (fs.lstatSync(localPath, { throwIfNoEntry: false })) {
      result.localText = readRegular(localPath);
      local = parseCouncilConfig(result.localText, { overlay: true, rolePolicy: rolePolicy.roles });
      result.errors.push(...local.errors.map((error) => `local.jsonc: ${error}`));
    }
    for (const name of ROLE_NAMES) {
      try { result.briefs[name] = parseBrief(readRegular(councilFilePath(directory, `${name}.md`)), name); }
      catch (error) { result.errors.push(error.message); }
    }
    // Files this check does not read must still have only one copy.
    for (const name of ["agents.json", ...ROLE_GUIDANCE_FILES.filter((file) => !ROLE_NAMES.includes(path.basename(file, ".md")))]) {
      try { councilFilePath(directory, name); }
      catch (error) { result.errors.push(error.message); }
    }
    if (!["orchestrator.md", "roles/orchestrator.md"].some((file) => fs.existsSync(path.join(directory, file)))) {
      result.warnings.push("orchestrator.md is missing; declaration validation is separate from required Main policy loading before council coordination");
    }
    if (!result.errors.length && base.ok && local.ok) result.roles = { ...base.roles, ...local.roles };
  } catch (error) { result.errors.push(error.message); }
  result.ok = result.errors.length === 0;
  return result;
}

function readMainPolicy(file) {
  const text = readRegular(file);
  if (!text.trim()) throw new Error("orchestrator.md: Main policy must be nonempty");
  return { path: file, text };
}

// Main consumes the returned text; declaration validity never implies this read.
export function loadOrchestratorPolicy(projectRoot = process.cwd()) {
  const root = assertNoSymlinks(projectRoot);
  return readMainPolicy(councilFilePath(path.join(root, COUNCIL_DIRECTORY), "orchestrator.md"));
}

const DEFAULT_BRIEFS = fileURLToPath(new URL("../briefs/", import.meta.url));
const INSTALL_GUIDE = "ACP-INSTALL.md";
const BRIEF_BASELINES = ".brief-baselines.json";
const ROLE_GUIDANCE_FILES = [
  "orchestrator.md",
  ...ROLE_NAMES.map((role) => `${role}.md`),
  "principles.md",
  "references/parallel-dispatch.md",
  "references/workhorse-recovery.md",
  "references/paired-role-workflow.md",
  "references/authority-and-targets.md",
];

function readCouncilTemplates(names) {
  return names.map((name) => {
    if (name === CONFIG_EXAMPLE) return [name, renderTemplate()];
    if (name === ROLE_POLICY_BASENAME) return [name, renderRolePolicy()];
    const file = path.join(DEFAULT_BRIEFS, name);
    const text = name === "orchestrator.md" ? readMainPolicy(file).text : readRegular(file);
    if (!text.trim()) throw new Error(`${name}: council template must be nonempty`);
    const role = path.basename(name, ".md");
    if (ROLE_NAMES.includes(role)) parseBrief(text, role);
    return [name, localizeInstallPrefix(text)];
  });
}

function templateDigest(text) {
  return createHash("sha256").update(text).digest("hex");
}

function serializeBriefBaselines(briefs) {
  return JSON.stringify({ version: 1, briefs }, null, 2) + "\n";
}

// Packaged text describes the top-level layout. Generated copies link to the
// layout of the project that receives them.
function relocateTemplate(directory, name, text, locate = (file) => councilFilePath(directory, file)) {
  const posix = (from, file) => path.relative(from, locate(file)).split(path.sep).join("/");
  text = text.replace(/\]\(((?:references\/)?[\w.-]+)(#[^\s)]*)?\)/g,
    (match, file, anchor = "") => councilFolder(file)
      ? `](${posix(path.dirname(locate(name)), file)}${anchor})`
      : match);
  return text.replace(/\.codex-council\/((?:references\/)?\.?(?:<role>|[\w-]+)(?:\.[\w-]+)+)/g,
    (match, file) => `${COUNCIL_DIRECTORY}/${posix(directory, file)}`);
}

function templateUpdate(directory, name, text) {
  const destination = assertNoSymlinks(councilFilePath(directory, name));
  const info = fs.lstatSync(destination, { throwIfNoEntry: false });
  const previous = info ? readRegular(destination) : null;
  return { name, text, destination, previous, mode: info ? info.mode & 0o777 : 0o644 };
}

function refreshCouncilTemplates(directory, names) {
  const templates = readCouncilTemplates(names).map(([name, source]) =>
    ({ ...templateUpdate(directory, name, relocateTemplate(directory, name, source)), source }));
  const conflicts = [];
  const updates = [];
  const state = names.some((name) => ROLE_GUIDANCE_FILES.includes(name))
    ? templateUpdate(directory, BRIEF_BASELINES, null) : null;
  const saved = state?.previous == null ? { version: 1, briefs: {} } : JSON.parse(state.previous);
  if (!saved || saved.version !== 1 || !saved.briefs || Array.isArray(saved.briefs) ||
      typeof saved.briefs !== "object" || Object.values(saved.briefs).some(
        (hash) => typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash))) {
    throw new Error(`${BRIEF_BASELINES}: invalid brief baselines`);
  }

  for (const template of templates) {
    const { name, text, source, previous } = template;
    if ((name === CONFIG_EXAMPLE || name === ROLE_POLICY_BASENAME) && previous !== null) continue;
    if (ROLE_GUIDANCE_FILES.includes(name)) {
      const incoming = templateDigest(text);
      const local = previous === null ? null : templateDigest(previous);
      const base = Object.hasOwn(saved.briefs, name) ? saved.briefs[name] : null;
      // The baseline may record the packaged text from before the project moved
      // its files, so compare the unrelocated source as well.
      const packaged = templateDigest(source);
      if (local !== null && local !== incoming && local !== base && local !== packaged) {
        if (incoming !== base && packaged !== base) conflicts.push({ name, unknownBaseline: base === null });
        continue;
      }
      saved.briefs[name] = incoming;
    }
    if (text !== previous) updates.push(template);
  }
  if (state) {
    const text = serializeBriefBaselines(saved.briefs);
    if (text !== state.previous) updates.push({ ...state, text });
  }
  writeTemplateUpdates(directory, updates);
  return conflicts;
}

function writeTemplateUpdates(directory, updates) {
  if (!updates.length) return;

  const staging = fs.mkdtempSync(path.join(directory, ".acp-refresh-"));
  try {
    const staged = updates.map(({ text, mode }, index) => {
      const file = path.join(staging, String(index));
      fs.writeFileSync(file, text, { flag: "wx", mode });
      return file;
    });
    for (const [index, { name, destination, previous }] of updates.entries()) {
      assertNoSymlinks(destination);
      if (councilFilePath(directory, name) !== destination ||
          (fs.existsSync(destination) ? readRegular(destination) : null) !== previous)
        throw new Error(`${name}: changed during refresh`);
      if (previous === null) {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.linkSync(staged[index], destination);
      } else {
        fs.renameSync(staged[index], destination);
      }
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function isFavouriteOnlyCouncil(directory) {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false;
  const entries = fs.readdirSync(directory);
  if (entries.length !== 1 || entries[0] !== "config") return false;
  const config = path.join(directory, "config");
  if (!fs.lstatSync(config, { throwIfNoEntry: false })?.isDirectory()) return false;
  const files = fs.readdirSync(config);
  return files.length === 1 && files[0] === "favourite-council-config.jsonc" &&
    fs.lstatSync(path.join(config, files[0]), { throwIfNoEntry: false })?.isFile() === true;
}

export function initCouncilDirectory(projectRoot = process.cwd()) {
  const root = assertNoSymlinks(projectRoot);
  rejectLegacy(root, root);
  if (!fs.statSync(root).isDirectory()) throw new Error(`not a directory: ${root}`);
  const directory = path.join(root, COUNCIL_DIRECTORY);
  const favouriteOnly = isFavouriteOnlyCouncil(directory);
  if (!favouriteOnly && fs.lstatSync(directory, { throwIfNoEntry: false }))
    throw new Error(`refusing to overwrite existing ${directory}`);
  // Validate every source before creating anything in the project.
  const locate = (name) => path.join(directory, councilFolder(name) ?? "", name);
  const readOrganizedTemplates = (names) => readCouncilTemplates(names).map(([name, text]) =>
    [name, relocateTemplate(directory, name, text, locate)]);
  const roleTemplates = readOrganizedTemplates(ROLE_GUIDANCE_FILES);
  const config = renderTemplate();
  const files = [[CONFIG_BASENAME, config], [CONFIG_EXAMPLE, config],
    [ROLE_POLICY_BASENAME, renderRolePolicy()],
    ["agents.json", renderAgentConfigTemplate()],
    [".gitignore", "/config/local.jsonc\n/model-catalog.json\n/model-catalog.jsonc\n"],
    ...readOrganizedTemplates(["README.md", INSTALL_GUIDE, "local.jsonc.example"]),
    ...roleTemplates,
    [BRIEF_BASELINES, serializeBriefBaselines(Object.fromEntries(
      roleTemplates.map(([name, text]) => [name, templateDigest(text)])))]];
  const written = [];
  const directories = favouriteOnly ? [] : [directory];
  if (!favouriteOnly) fs.mkdirSync(directory);
  try {
    for (const [name, text] of files) {
      const file = locate(name);
      if (path.dirname(file) !== directory && !fs.existsSync(path.dirname(file))) {
        fs.mkdirSync(path.dirname(file));
        directories.push(path.dirname(file));
      }
      fs.writeFileSync(file, text, { flag: "wx", mode: 0o644 });
      written.push(file);
    }
  } catch (error) {
    for (const file of written) fs.unlinkSync(file);
    for (const created of directories.reverse()) fs.rmdirSync(created);
    throw error;
  }
  return loadCouncilDirectory(directory);
}

// Compare preferences with one local discovery snapshot. A match is never a
// live grant or an admission proof, and this diagnostic never rewrites seats.
export function checkCouncilCatalog(config, catalog) {
  const result = { ok: false, generatedAt: catalog?.generatedAt ?? null,
    authority: "catalog snapshot only; runtime eligibility not checked", errors: [], warnings: [], seats: [] };
  if (config?.ok !== true) { result.errors.push("invalid council declaration"); return result; }
  if (catalog?.version !== 1 || typeof catalog.generatedAt !== "string" ||
      !Number.isFinite(Date.parse(catalog.generatedAt)) || !Array.isArray(catalog.agents)) {
    result.errors.push("invalid model catalog; refresh with codex-desktop-acp council-catalog"); return result;
  }
  const agents = new Map();
  for (const row of catalog.agents) {
    if (!AGENT_KINDS.includes(row?.agent) || agents.has(row.agent) || !Array.isArray(row.models)) {
      result.errors.push("unknown, duplicate, or malformed catalog agent"); continue;
    }
    const models = new Map();
    for (const model of row.models) {
      if (typeof model?.slug !== "string" || !model.slug.trim() || models.has(model.slug)) {
        result.errors.push(`duplicate or malformed model in ${row.agent}`); continue;
      }
      const efforts = model.reasoningEfforts;
      if (efforts !== null && (!Array.isArray(efforts) || efforts.some((effort) =>
        typeof effort?.id !== "string") || new Set(efforts.map((effort) => effort.id)).size !== efforts.length)) {
        result.errors.push(`malformed or duplicate reasoning efforts for ${row.agent}/${model.slug}`); continue;
      }
      models.set(model.slug, model);
    }
    agents.set(row.agent, { row, models });
  }
  if (result.errors.length) return result;
  for (const role of ROLE_NAMES) for (const seat of config.roles[role].seats) {
    const agent = agents.get(seat.agent);
    const model = agent?.models.get(seat.model);
    const label = `${role}: ${seat.agent}/${seat.model} effort=${JSON.stringify(seat["reasoning-effort"])}`;
    let status = "matched";
    if (!agent || !model) status = "model-not-in-snapshot";
    else if (agent.row.discovery !== "refreshed" || agent.row.freshness !== "freshly-discovered") status = "discovery-unverified";
    else if (!model.reasoningEfforts?.length) status = "efforts-unknown";
    else if (!model.reasoningEfforts.some((effort) => effort.id === seat["reasoning-effort"])) status = "effort-not-in-snapshot";
    if (status !== "matched") result.errors.push(`${label}: ${status}; refresh the catalog or correct the preference`);
    else {
      if (agent.row.eligible !== true || model.selectable !== true) {
        result.warnings.push(`${label}: tuple known but host selection unavailable in this snapshot`);
      }
      if (model.verificationStatus !== "live-verified") {
        result.warnings.push(`${label}: model is not individually verified in this snapshot`);
      }
    }
    result.seats.push({ role, ...seat, status });
  }
  result.ok = result.errors.length === 0;
  return result;
}

function installedAppRoot(scriptDirectory = path.dirname(fileURLToPath(import.meta.url))) {
  const suffix = path.join(path.sep, SKILL_IN_APP, "scripts");
  // A skill running from a plugin cache or checkout uses the installed package.
  const launcherRoot = process.env.CODEX_LINUX_APP_DIR;
  return scriptDirectory.endsWith(suffix) ? scriptDirectory.slice(0, -suffix.length)
    : launcherRoot && path.isAbsolute(launcherRoot) ? launcherRoot : INSTALLED_APP_ROOT;
}

// A package installed under another /opt name writes its own root, so a refresh
// does not restore the generic one. Only the package name is taken: a build
// directory or an AppImage mount path never reaches a project's tracked files.
export function localizeInstallPrefix(text, appRoot = installedAppRoot()) {
  const name = path.basename(appRoot);
  const root = path.basename(path.dirname(appRoot)) === "opt" && /^[\w.-]+$/.test(name)
    ? `/opt/${name}` : INSTALLED_APP_ROOT;
  return text.replaceAll(TEMPLATE_APP_ROOT, () => root);
}

export function installedCatalogCommand(scriptDirectory) {
  return path.join(installedAppRoot(scriptDirectory), CATALOG_IN_APP);
}

// The scaffold already exists at this point, so a catalog problem is reported
// with its retry command and never turns a successful init into a failure.
function refreshInitialCatalog(projectRoot) {
  const command = installedCatalogCommand();
  const retry = `${command} council-catalog --project-root '${projectRoot.replaceAll("'", `'\\''`)}'`;
  let reason = `installed command not found: ${command}`;
  if (fs.existsSync(command)) {
    const run = spawnSync(command, ["council-catalog", "--project-root", projectRoot], { stdio: "inherit" });
    if (run.status === 0) return;
    reason = run.error?.message ?? (run.signal ? `stopped by ${run.signal}` : `exit code ${run.status}`);
  }
  process.stderr.write(`council catalog not refreshed (${reason}). The council was created.\n`
    + `Retry: ${retry}\n`);
}

export function runCouncilConfigCli(args = process.argv.slice(2)) {
  const initOptions = new Set(["--no-catalog", "--refresh-docs", "--refresh-briefs"]);
  const flags = args[0] === "--init" ? new Set(args.slice(1).filter((arg) => initOptions.has(arg))) : new Set();
  const [mode, target, ...extra] = args.filter((arg) => !flags.has(arg));
  try {
    if (extra.length) throw new Error("too many arguments");
    if (mode === "--template") {
      process.stdout.write(renderTemplate(target ? JSON.parse(readRegular(target)) : {}));
    } else if (mode === "--check-catalog") {
      const config = loadCouncilDirectory(target);
      if (!config.ok) throw new Error(config.errors.join("\n"));
      // Prefer JSONC; malformed or unsafe new files must not fall back to stale JSON.
      const jsonc = path.join(config.directory, "model-catalog.jsonc");
      const file = fs.lstatSync(jsonc, { throwIfNoEntry: false })
        ? jsonc : path.join(config.directory, "model-catalog.json");
      const catalog = JSON.parse(stripJsonComments(readRegular(file)));
      const result = checkCouncilCatalog(config, catalog);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (!result.ok) process.exitCode = 1;
    } else if (mode === "--init" || mode === "--check") {
      const directory = mode === "--init"
        ? assertNoSymlinks(path.join(path.resolve(target ?? process.cwd()), COUNCIL_DIRECTORY))
        : null;
      const existing = directory !== null && fs.existsSync(directory) && !isFavouriteOnlyCouncil(directory);
      const names = [
        ...(flags.has("--refresh-docs") ? [INSTALL_GUIDE, CONFIG_EXAMPLE, ROLE_POLICY_BASENAME] : []),
        ...(flags.has("--refresh-briefs") ? ROLE_GUIDANCE_FILES : []),
      ];
      if (existing && names.length) {
        rejectLegacy(path.dirname(directory), directory);
        if (!fs.statSync(directory).isDirectory()) throw new Error(`not a directory: ${directory}`);
        const conflicts = refreshCouncilTemplates(directory, names);
        if (conflicts.length) {
          for (const { name, unknownBaseline } of conflicts) {
            process.stderr.write(`Council brief conflict: ${name} (${unknownBaseline
              ? "no matching packaged baseline" : "project and packaged copies both changed"}); kept the project copy.\n`);
          }
          process.stderr.write(`Compare the listed files with the packaged templates in ${DEFAULT_BRIEFS}.\n`);
          process.exitCode = 1;
        } else {
          process.stdout.write("Council refresh complete. Review project changes before committing.\n");
        }
      }
      const result = mode === "--init" && !existing ? initCouncilDirectory(target) : loadCouncilDirectory(directory ?? target);
      if (!result.ok) throw new Error(result.errors.join("\n"));
      process.stdout.write(`${result.directory}: valid declaration (runtime eligibility not checked)\n`);
      for (const warning of result.warnings) process.stdout.write(`  advisory: ${warning}\n`);
      for (const name of ROLE_NAMES) {
        const block = result.roles[name];
        process.stdout.write(`  ${name}: ${block.seats.length} declared seat(s), quorum ${block.quorum}, width ${block.width}, parallel-agents ${block["parallel-agents"] ?? "default"}\n`);
      }
      if (mode === "--init") {
        if (existing) {
          if (!names.length) {
            process.stdout.write("Council already initialized. Use --refresh-docs for the install guide and missing config example, or --refresh-briefs for role guidance.\n");
            if (councilFilePath(result.directory, CONFIG_BASENAME) === path.join(result.directory, CONFIG_BASENAME)) {
              process.stdout.write("To preview grouping this flat council, run council-migrate-layout.mjs from the same scripts directory.\n");
            }
          }
        } else {
          process.stdout.write(`All agents start disabled. See ${councilFilePath(result.directory, INSTALL_GUIDE)} to install and enable them.\n`);
          if (!flags.has("--no-catalog")) refreshInitialCatalog(path.dirname(result.directory));
        }
      }
    } else {
      process.stderr.write("usage: council-config.mjs --init [project-root] [--no-catalog] [--refresh-docs] [--refresh-briefs] | --check [project-root-or-.codex-council-dir] | --check-catalog [project-root-or-.codex-council-dir] | --template [catalog.json]\n");
      process.exitCode = 2;
    }
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCouncilConfigCli();
}

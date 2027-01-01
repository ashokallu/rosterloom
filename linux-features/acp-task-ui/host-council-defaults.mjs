import { parseAgentConfig, validAllowedReasoningEfforts } from "./host-agent-config.mjs";
"use strict";

// Read project council preferences for the owner-facing ACP picker. This is a
// preference import only: it never grants ACP access, admits an agent, or
// invokes a provider. The renderer still checks every tuple against the live
// host catalog before changing the draft.

import { constants as fsConstants, accessSync, lstatSync, realpathSync, openSync, closeSync, fstatSync, readSync, readdirSync } from "node:fs";
import { mkdir, open, lstat, realpath, rename, unlink } from "node:fs/promises";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {classifyDeclaredCouncil} from "./host-council-demand.mjs";
import { councilMemberSelected } from "./host-council-continuity.mjs";

const execFileAsync = promisify(execFile);
const COUNCIL_DIRECTORY = ".codex-council";
const CONFIG_BASENAME = "config.jsonc";
const ROLE_POLICY_BASENAME = "role-policy.jsonc";
const LOCAL_BASENAME = "local.jsonc";
const SETTINGS_BASENAMES = new Set([CONFIG_BASENAME, ROLE_POLICY_BASENAME, LOCAL_BASENAME, "agents.json"]);
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_GIT_INPUT_BYTES = 1024 * 1024;
// Variables that point Git at a repository other than the one found on disk.
const GIT_REDIRECTS = Object.freeze(["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]);
// Generated, git-ignored model lists. Git leaves them behind when it checks out
// a commit without the council; they carry no policy. Nothing else may remain.
const GENERATED_CATALOGS = Object.freeze(["model-catalog.json", "model-catalog.jsonc"]);
const ROLE_NAMES = Object.freeze([
  "investigator", "planner", "critic", "architect", "workhorse", "code-reviewer",
]);
const AGENT_KINDS = Object.freeze([
  "agy", "claude-code", "codex-acp", "cursor", "deepseek", "grok-build", "mcode", "qwen-code", "mimo", "muse", "opencode", "pi", "vibe",
]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const ACCESS_MODES = Object.freeze(["sandboxed", "trusted-full-host"]);
const ACCESS_TARGETS = Object.freeze(["read-only", "isolated-worktree", "current-branch"]);

// Optional portable access preference for one choice. It names no path, branch,
// route or grant, so any other field is rejected rather than carried along.
function councilAccess(value) {
  return isObject(value) && Object.keys(value).length === 2 &&
    ACCESS_MODES.includes(value.mode) && ACCESS_TARGETS.includes(value.target)
    ? { mode: value.mode, target: value.target } : null;
}

function unknownFields(value, allowed, label, errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${label}: unknown field ${JSON.stringify(key)}`);
  }
}

function councilEntry(directory, relative) {
  const parts = relative.split("/");
  let cursor = directory;
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    const info = lstatSync(cursor, { throwIfNoEntry: false });
    if (!info) return false;
    if (index < parts.length - 1 && !info.isDirectory())
      throw new Error(`${parts.slice(0, index + 1).join("/")} is not a real council directory`);
  }
  return true;
}

// Settings live in config/ and role guidance in roles/. Earlier councils keep
// both at the top level. Two copies are an error, so a stale one never wins.
export function councilFileName(directory, name) {
  const organized = `${SETTINGS_BASENAMES.has(name) ? "config" : "roles"}/${name}`;
  if (!councilEntry(directory, organized)) return name;
  if (councilEntry(directory, name)) throw new Error(`both ${name} and ${organized} exist; keep only one`);
  return organized;
}

// Keep comments as whitespace so removing them cannot join adjacent JSON
// tokens. This mirrors the shipped council parser's JSONC behavior.
export function stripJsonComments(text) {
  if (typeof text !== "string") throw new TypeError("council config must be text");
  let output = "";
  let state = "json";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    const next = text[index + 1];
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
      output += "  ";
      index += 1;
    } else output += character;
  }
  if (state === "block") throw new SyntaxError("unterminated block comment");
  return output;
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
    if (Object.hasOwn(block, "auto-writes") && typeof block["auto-writes"] !== "boolean")
      errors.push(`${name}: auto-writes must be a boolean`);
    roles[name] = { quorum, width, "parallel-agents": parallel,
      // Every role may opt in. The key stays absent elsewhere unless set, so the
      // policy revision that saved preferences bind to does not move.
      ...(name === "workhorse" || block["auto-writes"] === true
        ? { "auto-writes": block["auto-writes"] === true } : {}) };
  }
  return { ok: !errors.length, roles: errors.length ? {} : roles, errors };
}

function parseCouncilJson(text) {
  const json = stripJsonComments(text);
  const parsed = JSON.parse(json);
  // JSON.parse accepts duplicate object keys. Reject them instead of hiding
  // an earlier owner declaration behind a later value.
  const scopes = [];
  for (const token of json.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === "{") scopes.push(new Set());
    else if (value === "[") scopes.push(null);
    else if (value === "}" || value === "]") scopes.pop();
    else if (/^\s*:/.test(json.slice(token.index + value.length))) {
      const key = JSON.parse(value);
      const keys = scopes.at(-1);
      if (!(keys instanceof Set)) throw new SyntaxError("object field outside an object");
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
  if (!isObject(parsed)) return { ok: false, roles, errors: ["top level must be an object"] };
  unknownFields(parsed, ["version", "roles"], "config", errors);
  if (parsed.version !== 2) errors.push("version must be 2; explicitly migrate base and overlay, preserving seats and adding an unselected investigator; see council-setup.md#version-1-migration");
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
      const seats = [];
      block.seats.forEach((seat, index) => {
        const label = `${name}.seats[${index}]`;
        if (!isObject(seat)) { errors.push(`${label}: must be an object`); return; }
        unknownFields(seat, ["agent", "model", "reasoning-effort", "rank", "access"], label, errors);
        const access = councilAccess(seat.access);
        if (Object.hasOwn(seat, "access") && !access) {
          errors.push(`${label}: access must contain only mode (${ACCESS_MODES.join(" or ")}) and target (${ACCESS_TARGETS.join(", ")})`);
        }
        if (!AGENT_KINDS.includes(seat.agent)) errors.push(`${label}: unknown agent ${JSON.stringify(seat.agent)}`);
        if (typeof seat.model !== "string" || !seat.model.trim()) errors.push(`${label}: model is required`);
        if (typeof seat["reasoning-effort"] !== "string") {
          errors.push(`${label}: reasoning-effort is required (use \"\" when none)`);
        }
        if (Object.hasOwn(seat, "rank") && (!Number.isSafeInteger(seat.rank) || seat.rank < 1)) {
          errors.push(`${label}: rank must be an integer at least 1`);
        }
        const identity = JSON.stringify([seat.agent, seat.model, seat["reasoning-effort"]]);
        if (identities.has(identity)) errors.push(`${label}: duplicate seat cannot count toward quorum`);
        identities.add(identity);
        seats.push({ agent: seat.agent, model: seat.model,
          "reasoning-effort": seat["reasoning-effort"],
          ...(Object.hasOwn(seat, "rank") ? { rank: seat.rank } : {}),
          ...(access ? { access } : {}) });
      });
      roles[name] = { ...rolePolicy[name],
        ...(Object.hasOwn(block, "reuse-from") ? { "reuse-from": block["reuse-from"] } : {}), seats };
    }
  }
  return { ok: errors.length === 0, roles: errors.length ? {} : roles, errors };
}

async function assertNoSymlinks(target) {
  const absolute = path.resolve(target);
  let cursor = path.parse(absolute).root;
  for (const part of absolute.slice(cursor.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    let item;
    try { item = await lstat(cursor); } catch (error) {
      if (error?.code === "ENOENT") break;
      throw error;
    }
    if (item.isSymbolicLink()) throw new Error(`symbolic links are not allowed in ${path.basename(target)}`);
  }
  return absolute;
}

async function readRegular(filePath, { optional = false } = {}) {
  await assertNoSymlinks(filePath);
  let handle;
  try {
    handle = await open(filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (optional && error?.code === "ENOENT") return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${path.basename(filePath)} is not a regular file`);
    if (info.size > MAX_CONFIG_BYTES) throw new Error(`${path.basename(filePath)} exceeds 64 KiB`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function canonicalCouncilDirectoryRoot(projectRoot) {
  if (typeof projectRoot !== "string" || projectRoot.length === 0 || projectRoot.length > 4096 ||
      !path.isAbsolute(projectRoot) || /[\0\r\n]/.test(projectRoot)) {
    throw new Error("the current task did not provide an absolute local project checkout");
  }
  const absolute = await assertNoSymlinks(projectRoot);
  const canonical = await realpath(absolute);
  if (canonical !== absolute) throw new Error("the project checkout must use its canonical path");
  if (!(await lstat(canonical)).isDirectory()) throw new Error("the current project must be a directory");
  return canonical;
}

async function canonicalProjectRoot(projectRoot) {
  const canonical = await canonicalCouncilDirectoryRoot(projectRoot);
  let stdout;
  try {
    ({ stdout } = await execFileAsync("git", ["-C", canonical, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024,
    }));
  } catch {
    throw new Error("the project checkout is not a readable Git repository");
  }
  const topLevel = stdout.trim();
  if (!path.isAbsolute(topLevel) || await realpath(topLevel) !== canonical) {
    throw new Error("the project checkout must be the repository top level");
  }
  return canonical;
}

// Presence is advisory for the picker and does not load or create a council.
// Unlike role-policy loading, it also works for a non-Git project directory.
async function councilFileRevisions(directory) {
  async function statEntry(file) {
    try { return await lstat(file, { bigint: true }); }
    catch (error) { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null; throw error; }
  }
  const info = await statEntry(directory);
  if (!info?.isDirectory()) return { present: false };
  const organized = path.join(directory, "config");
  const configInfo = await statEntry(organized);
  // Fingerprint both supported layouts. Stat the directories before visiting
  // children so an invalid link is noticed without following it.
  async function revision(names) {
    const entries = await Promise.all(names.map(async (name) => {
      const flat = await statEntry(path.join(directory, name));
      const nested = configInfo?.isDirectory() ? await statEntry(path.join(organized, name)) : configInfo;
      return [flat, nested].map((file) => file ?
        [file.dev, file.ino, file.mode, file.size, file.mtimeNs, file.ctimeNs].join(":") : "");
    }));
    return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  }
  const [roster, policy, favourite] = await Promise.all([
    revision([CONFIG_BASENAME, LOCAL_BASENAME]),
    revision([ROLE_POLICY_BASENAME]),
    revision([PROJECT_FAVOURITE_FILE]),
  ]);
  return { present: true, councilFiles: { roster, policy, favourite } };
}

export async function projectCouncilPresence({ projectRoot, checkFiles = false } = {}) {
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot) ||
      projectRoot.length > 4096 || /[\0\r\n]/.test(projectRoot))
    throw new Error("an absolute project directory is required");
  const root = await assertNoSymlinks(projectRoot);
  if (await realpath(root) !== root) throw new Error("the project directory must use its canonical path");
  if (checkFiles === true) return councilFileRevisions(path.join(root, COUNCIL_DIRECTORY));
  // Advisory picker copy only. Launch still verifies the checkout and route.
  const gitCheckout = await lstat(path.join(root, ".git"))
    .then(info => info.isDirectory() || info.isFile(), () => false);
  const checkout = { gitCheckout };
  if (gitCheckout) {
    // `symbolic-ref -q` separates the three honest answers: a named branch
    // (exit 0), a detached HEAD (silent exit 1) and a Git failure or timeout.
    const head = await execFileAsync("git", ["-C", root, "symbolic-ref", "-q", "--short", "HEAD"], {
      timeout: 3000, maxBuffer: 4096, encoding: "utf8",
    }).then(({ stdout }) => ({ state: "branch", name: stdout.trim() }),
      (error) => ({ state: error?.code === 1 && !error?.killed ? "detached" : "unavailable" }));
    if (head.state === "branch" && head.name && head.name.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(head.name)) {
      checkout.projectBranch = head.name; checkout.branchState = "branch";
    } else checkout.branchState = head.state === "branch" ? "unavailable" : head.state;
  }
  const directory = path.join(root, COUNCIL_DIRECTORY);
  try {
    const info = await lstat(directory);
    return { present: info.isDirectory() && !info.isSymbolicLink(), ...checkout };
  } catch (error) {
    if (error?.code === "ENOENT") return { present: false, ...checkout };
    throw error;
  }
}

function collectDefaults(roles) {
  const byAgent = new Map();
  for (const role of ROLE_NAMES) {
    for (const seat of roles[role].seats) {
      const key = JSON.stringify([seat.agent, seat.model, seat["reasoning-effort"]]);
      let entry = byAgent.get(key);
      if (entry) entry.roles.push(role);
      else byAgent.set(key, entry = { kind: seat.agent, modelId: seat.model,
        effortId: seat["reasoning-effort"], roles: [role] });
      // One agent/model/effort is one runtime choice with one access setting.
      // Roles that disagree leave it for the owner instead of picking a winner.
      if (!seat.access || entry.accessConflict) continue;
      if (!entry.access) entry.access = seat.access;
      else if (entry.access.mode !== seat.access.mode || entry.access.target !== seat.access.target) {
        delete entry.access;
        entry.accessConflict = true;
      }
    }
  }
  return Array.from(byAgent.values());
}

export function councilPreferencesPolicy(roles) {
  return {
    revision: createHash("sha256").update(JSON.stringify(roles)).digest("hex"),
    roles: Object.fromEntries(ROLE_NAMES.map(role => [role, {
      quorum: roles[role].quorum, width: roles[role].width,
      parallelAgents: roles[role]["parallel-agents"] ?? roles[role].width,
      ...(roles[role]["auto-writes"] === true ? { autoWrites: true } : {}),
    }])),
  };
}

// Dispatch must recheck the selected project's policy after every asynchronous
// host read. The lease never trusts renderer state or a cached declaration.
export function createCouncilPolicyGuard(projectRoot, expectedRevision) {
  const directory = path.join(projectRoot, COUNCIL_DIRECTORY);
  const identity = stat => `${stat.dev}:${stat.ino}`;
  const signature = stat => stat === null ? null :
    `${identity(stat)}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const optionalStat = file => {
    try { return lstatSync(file, { bigint: true }); }
    catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  };
  // Everything `git rev-parse` consults to resolve this checkout, read afresh
  // on every call. Null means the layout or environment is not fully accounted
  // for here, so Git itself must answer again. Contents are hashed as well as
  // stat-signed, because a same-size rewrite can share a timestamp tick.
  const gitResolutionInputs = ([, gitPath, commonPath]) => {
    try {
      if (GIT_REDIRECTS.some(name => process.env[name] !== undefined)) return null;
      const environment = Object.entries(process.env)
        .filter(([name]) => name === "PATH" || name.startsWith("GIT_")).sort(([a], [b]) => a < b ? -1 : 1);
      const uid = BigInt(process.geteuid()), entryPath = path.join(projectRoot, ".git");
      const files = [];
      const read = (file, optional = false) => {
        const before = optionalStat(file);
        if (!before && optional) { files.push(null); return null; }
        if (!before?.isFile() || before.size > BigInt(MAX_GIT_INPUT_BYTES)) throw new Error("Unsupported Git input");
        const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
        try {
          const data = Buffer.alloc(Number(before.size) + 1); let count = 0, size;
          while (count < data.length && (size = readSync(fd, data, count, data.length - count, count)) > 0) count += size;
          if (count !== Number(before.size) || signature(fstatSync(fd, { bigint: true })) !== signature(before))
            throw new Error("Git input changed while reading");
          const text = data.subarray(0, count);
          files.push([signature(before), createHash("sha256").update(text).digest("hex")]);
          return text.toString("utf8");
        } finally { closeSync(fd); }
      };
      const gitDir = realpathSync(gitPath), commonDir = realpathSync(path.resolve(projectRoot, commonPath));
      // Follow the pointers independently: a retargeted link in either one must
      // not leave a remembered directory looking current.
      const entry = lstatSync(entryPath, { bigint: true });
      const pointer = entry.isFile() ? /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(read(entryPath))?.[1] : entryPath;
      if (!pointer || realpathSync(path.resolve(projectRoot, pointer)) !== gitDir) return null;
      const common = read(path.join(gitDir, "commondir"), true);
      if (realpathSync(path.resolve(gitDir, common?.replace(/[\r\n]+$/, "") ?? ".")) !== commonDir) return null;
      read(path.join(gitDir, "HEAD"));
      // core.worktree can move the top level through paths not tracked here.
      for (const file of [path.join(commonDir, "config"), path.join(gitDir, "config.worktree")])
        if (/(?:^|\])\s*worktree\s*(?:=|$|[#;])/im.test(read(file, true) ?? "")) return null;
      const directories = [projectRoot, gitDir, commonDir, path.join(commonDir, "objects"), path.join(commonDir, "refs")]
        .map(directory => {
          const stat = lstatSync(directory, { bigint: true });
          if (!stat.isDirectory()) throw new Error("Unsupported Git directory");
          accessSync(directory, fsConstants.X_OK);
          return [identity(stat), String(stat.mode), String(stat.uid), stat.uid];
        });
      // For another owner's repository Git also consults safe.directory.
      if (entry.uid !== uid || directories.slice(0, 2).some(directory => directory[3] !== uid)) return null;
      return JSON.stringify([environment, files, directories.map(directory => directory.slice(0, 3))]);
    } catch { return null; }
  };
  // Git's last answer with the inputs read after it. It is reusable only once
  // the same inputs were also read before a Git run that gave that answer.
  let resolved = null;
  const resolveGit = () => {
    const before = resolved && gitResolutionInputs(resolved.output);
    if (before && resolved.proven && before === resolved.inputs) return resolved.output;
    const previous = resolved;
    resolved = null;
    const output = execFileSync("git", ["-C", projectRoot, "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
      { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024, stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n");
    if (output.length === 3) {
      const inputs = gitResolutionInputs(output);
      resolved = { output, inputs, proven: inputs !== null && inputs === before &&
        JSON.stringify(output) === JSON.stringify(previous.output) };
    }
    return output;
  };
  const gitIdentity = () => {
    const entryPath = path.join(projectRoot, ".git"), entry = lstatSync(entryPath, { bigint: true });
    if (entry.isSymbolicLink() || !entry.isDirectory() && !entry.isFile())
      throw new Error("Council Git metadata is invalid");
    let entryProof = identity(entry);
    if (entry.isFile()) {
      if (entry.size > 8192n) throw new Error("Council Git metadata is invalid");
      const fd = openSync(entryPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      try {
        if (signature(fstatSync(fd, { bigint: true })) !== signature(entry)) throw new Error("Council Git metadata changed");
        const data = Buffer.alloc(8193); let count = 0, size;
        while (count < data.length && (size = readSync(fd, data, count, data.length - count, count)) > 0) count += size;
        if (count > 8192 || signature(fstatSync(fd, { bigint: true })) !== signature(entry)) throw new Error("Council Git metadata changed");
        entryProof += ":" + createHash("sha256").update(data.subarray(0, count)).digest("hex");
      } finally { closeSync(fd); }
    }
    const output = resolveGit();
    if (output.length !== 3 || !path.isAbsolute(output[0]) || realpathSync(output[0]) !== projectRoot || !path.isAbsolute(output[1]))
      throw new Error("Council checkout is not a readable Git top level");
    const gitDir = realpathSync(output[1]), commonDir = realpathSync(path.resolve(projectRoot, output[2]));
    const gitStat = lstatSync(gitDir, { bigint: true }), commonStat = lstatSync(commonDir, { bigint: true });
    if (!gitStat.isDirectory() || !commonStat.isDirectory() ||
        (entry.isFile() ? signature(lstatSync(entryPath, { bigint: true })) !== signature(entry) :
          identity(lstatSync(entryPath, { bigint: true })) !== identity(entry)))
      throw new Error("Council Git metadata changed");
    return JSON.stringify([entryProof, gitDir, identity(gitStat), commonDir, identity(commonStat)]);
  };
  const readPolicy = () => {
    const root = lstatSync(projectRoot, { bigint: true });
    const dir = lstatSync(directory, { bigint: true });
    if (!root.isDirectory() || root.isSymbolicLink() || realpathSync(projectRoot) !== projectRoot ||
        !dir.isDirectory() || dir.isSymbolicLink() || realpathSync(directory) !== directory)
      throw new Error("Council checkout or policy directory changed");
    let git;
    try { git = gitIdentity(); }
    catch { throw new Error("Council checkout is not a readable Git top level"); }
    const read = (name, optional) => {
      const file = path.join(directory, councilFileName(directory, name)), before = optionalStat(file);
      if (!before && optional) return { text: null, file, before };
      if (!before || !before.isFile() || before.isSymbolicLink() || before.size > BigInt(MAX_CONFIG_BYTES))
        throw new Error("Council policy is absent or invalid");
      const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (signature(opened) !== signature(before)) throw new Error("Council policy changed while opening");
        const data = Buffer.alloc(MAX_CONFIG_BYTES + 1);
        let count = 0, size;
        while (count < data.length && (size = readSync(fd, data, count, data.length - count, count)) > 0) count += size;
        if (count > MAX_CONFIG_BYTES || signature(fstatSync(fd, { bigint: true })) !== signature(before))
          throw new Error("Council policy changed while reading");
        return { text: data.subarray(0, count).toString("utf8"), file, before };
      } finally { closeSync(fd); }
    };
    const base = read(CONFIG_BASENAME, false), overlay = read(LOCAL_BASENAME, true);
    const policy = read(ROLE_POLICY_BASENAME, true);
    const rolePolicy = parseCouncilRolePolicy(policy.text);
    if (!rolePolicy.ok) throw new Error(`${ROLE_POLICY_BASENAME}: ${rolePolicy.errors[0]}`);
    const parsed = parseCouncilConfig(base.text, { rolePolicy: rolePolicy.roles });
    if (!parsed.ok) throw new Error("Council policy is invalid");
    let roles = parsed.roles;
    if (overlay.text !== null) {
      const local = parseCouncilConfig(overlay.text, { overlay: true, rolePolicy: rolePolicy.roles });
      if (!local.ok) throw new Error("Council overlay is invalid");
      roles = { ...roles, ...local.roles };
    }
    if (signature(optionalStat(base.file)) !== signature(base.before) ||
        signature(optionalStat(policy.file)) !== signature(policy.before) ||
        path.join(directory, councilFileName(directory, ROLE_POLICY_BASENAME)) !== policy.file ||
        signature(optionalStat(overlay.file)) !== signature(overlay.before) ||
        path.join(directory, councilFileName(directory, CONFIG_BASENAME)) !== base.file ||
        path.join(directory, councilFileName(directory, LOCAL_BASENAME)) !== overlay.file ||
        identity(lstatSync(projectRoot, { bigint: true })) !== identity(root) ||
        identity(lstatSync(directory, { bigint: true })) !== identity(dir) ||
        gitIdentity() !== git ||
        classifyDeclaredCouncil({ ok: true, roles }).held ||
        councilPreferencesPolicy(roles).revision !== expectedRevision)
      throw new Error("Council policy changed or is held");
    return { root: identity(root), directory: identity(dir), git, roles };
  };
  // Git proofs below ignore ambient Git variables, replacement objects and
  // file-system monitors, so only this checkout's own data can answer.
  const runGit = (...args) => {
    if (GIT_REDIRECTS.some(name => process.env[name] !== undefined)) throw new Error("Council Git environment is redirected");
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    return execFileSync("git", ["-C", projectRoot, "-c", "core.fsmonitor=false", ...args], {
      encoding: "utf8", timeout: 5000, maxBuffer: MAX_GIT_INPUT_BYTES, stdio: ["ignore", "pipe", "ignore"],
      env: { ...env, GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" } });
  };
  // The branch and commit whose tracked, unmodified council directory is the
  // policy on disk. Null when the policy is untracked, edited, hidden from Git
  // by an index flag, overridden locally, or not on a branch.
  const readBaseline = () => {
    try {
      const [commit, ref] = runGit("rev-parse", "HEAD^{commit}", "--symbolic-full-name", "HEAD").trim().split("\n");
      if (!/^[0-9a-f]{40,64}$/.test(commit) || !ref?.startsWith("refs/heads/")) return null;
      const tree = /^040000 tree ([0-9a-f]{40,64})\t/.exec(runGit("ls-tree", "-z", commit, "--", COUNCIL_DIRECTORY))?.[1];
      if (!tree) return null;
      const generated = GENERATED_CATALOGS.map(name => `!! ${COUNCIL_DIRECTORY}/${name}`);
      if (runGit("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--", COUNCIL_DIRECTORY)
        .split("\0").some(entry => entry !== "" && !generated.includes(entry))) return null;
      const files = runGit("ls-files", "-v", "-z", "--", COUNCIL_DIRECTORY).split("\0").filter(Boolean);
      if (files.length === 0 || files.some(entry => !entry.startsWith("H "))) return null;
      // Without its agents.json a checkout would offer agents this project disabled or paused.
      const settings = files.map(entry => entry.slice(2)).filter(file =>
        [`${COUNCIL_DIRECTORY}/agents.json`, `${COUNCIL_DIRECTORY}/config/agents.json`].includes(file));
      if (settings.length > 1) return null;
      const agentStates = settings.length === 0 ? null : parseAgentConfig(runGit("cat-file", "blob", `${commit}:${settings[0]}`));
      if (runGit("rev-parse", "HEAD^{commit}", "--symbolic-full-name", "HEAD").trim() !== `${commit}\n${ref}`) return null;
      return { commit, ref, tree, agentStates };
    } catch { return null; }
  };
  const sameCheckout = (current, other) => current.root === other.root && current.git === other.git;
  let captured = readPolicy();
  const baseline = readBaseline();
  {
    const settled = readPolicy();
    if (!sameCheckout(settled, captured) || settled.directory !== captured.directory)
      throw new Error("Council checkout or policy directory was replaced");
  }
  const assertPolicy = () => {
    const current = readPolicy();
    if (sameCheckout(current, captured) && current.directory === captured.directory) return;
    // Checking the original branch out again recreates the directory. Accept the
    // new one only while it is exactly the committed policy this grant started from.
    const returned = baseline && sameCheckout(current, captured) ? readBaseline() : null;
    if (!returned || returned.commit !== baseline.commit || returned.ref !== baseline.ref || returned.tree !== baseline.tree)
      throw new Error("Council checkout or policy directory was replaced");
    const settled = readPolicy();
    if (!sameCheckout(settled, current) || settled.directory !== current.directory)
      throw new Error("Council checkout or policy directory was replaced");
    captured = settled;
  };
  // No council entry may remain except a generated catalog, so a local override,
  // a partial deletion or an unrelated file is never read as a missing policy.
  const assertNoPolicyOnDisk = () => {
    const directoryStat = optionalStat(directory);
    if (directoryStat === null) return;
    if (!directoryStat.isDirectory() || readdirSync(directory).some(name => !GENERATED_CATALOGS.includes(name) ||
        !lstatSync(path.join(directory, name)).isFile())) throw new Error("Council policy is changed on disk");
  };
  // Everything the three Git answers below depend on. Null means Git must answer again.
  const policyFreeInputs = () => {
    const resolution = resolved && gitResolutionInputs(resolved.output);
    if (!resolution) return null;
    try {
      const gitDir = realpathSync(resolved.output[1]), commonDir = realpathSync(path.resolve(projectRoot, resolved.output[2]));
      if (optionalStat(path.join(commonDir, "reftable"))) return null;
      const contents = (file, tail = false) => {
        const before = optionalStat(file);
        if (!before) return null;
        if (!before.isFile() || !tail && before.size > BigInt(MAX_GIT_INPUT_BYTES)) throw new Error("Unsupported Git input");
        const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
        try {
          const length = tail ? Math.min(32, Number(before.size)) : Number(before.size), data = Buffer.alloc(length);
          if (readSync(fd, data, 0, length, Number(before.size) - length) !== length ||
              signature(fstatSync(fd, { bigint: true })) !== signature(before)) throw new Error("Git input changed while reading");
          return { stat: signature(before), data };
        } finally { closeSync(fd); }
      };
      const head = contents(path.join(gitDir, "HEAD")).data.toString("utf8").trim();
      const refs = [baseline.ref, ...(head.startsWith("ref: ") ? [head.slice(5)] : [])].map(ref => {
        if (!/^refs\/heads\/[^\0]+$/.test(ref) || ref.split("/").includes("..")) throw new Error("Unsupported Git reference");
        const value = contents(path.join(commonDir, ref))?.data.toString("utf8") ?? null;
        if (value?.startsWith("ref:")) throw new Error("Unsupported Git reference");
        return value;
      });
      const packed = contents(path.join(commonDir, "packed-refs")), index = contents(path.join(gitDir, "index"), true);
      // An index written without its checksum cannot be told apart by its tail.
      if (index && index.data.every(byte => byte === 0)) return null;
      return JSON.stringify([resolution, head, refs, packed && [packed.stat, createHash("sha256").update(packed.data).digest("hex")],
        index && [index.stat, index.data.toString("hex")]]);
    } catch { return null; }
  };
  let policyFreeProof = null;
  // A clean switch to another commit that has no council at all. The original
  // branch must still hold the exact policy this grant was checked against.
  const assertPolicyFreeCheckout = () => {
    if (!baseline) throw new Error("Council policy has no committed baseline");
    const root = lstatSync(projectRoot, { bigint: true });
    if (!root.isDirectory() || identity(root) !== captured.root || realpathSync(projectRoot) !== projectRoot ||
        gitIdentity() !== captured.git) throw new Error("Council checkout was replaced");
    assertNoPolicyOnDisk();
    const before = policyFreeInputs();
    if (before === null || before !== policyFreeProof) {
      policyFreeProof = null;
      const [head, original] = runGit("rev-parse", "HEAD^{commit}", `${baseline.ref}^{commit}`).trim().split("\n");
      if (original !== baseline.commit || head === baseline.commit ||
          runGit("ls-tree", "-z", head, "--", COUNCIL_DIRECTORY) !== "" ||
          runGit("ls-files", "--stage", "-z", "--", COUNCIL_DIRECTORY) !== "" ||
          runGit("rev-parse", "HEAD^{commit}").trim() !== head) throw new Error("Council policy changed or is missing");
      if (before !== null && policyFreeInputs() === before) policyFreeProof = before;
    }
    assertNoPolicyOnDisk();
  };
  const onPolicyFreeCheckout = () => {
    try { assertPolicy(); return false; } catch { /* prove the switch instead */ }
    try { assertPolicyFreeCheckout(); return true; } catch { return false; }
  };
  return Object.freeze({
    // Council roles always need the policy on disk. Only a caller whose work
    // carries no role may accept a proven policy-free checkout.
    assertCurrent({ unassigned = false } = {}) {
      try { assertPolicy(); } catch (error) {
        if (!unassigned) throw error;
        try { assertPolicyFreeCheckout(); } catch { throw error; }
      }
    },
    // The policy and agent settings this grant was checked against, for a
    // checkout that cannot supply them. Null everywhere else.
    policyFreeCheckout: () => onPolicyFreeCheckout()
      ? { council: councilDescription(projectRoot, captured.roles), agentStates: baseline.agentStates } : null,
  });
}

function councilDescription(projectRoot, roles) {
  return Object.freeze({ projectRoot, defaults: Object.freeze(collectDefaults(roles)),
    roles, turnPolicy: councilPreferencesPolicy(roles), workflowVersion:3, declaration:classifyDeclaredCouncil({ok:true,roles}),
    autoWorkhorseWrites: ROLE_NAMES.some(name => roles[name]?.["auto-writes"] === true), roleCount: ROLE_NAMES.length });
}

// Explicit task/turn membership may include other exact granted choices.
// It never changes project files, quorum, access or the policy revision.
export function selectedCouncilRoles(roles, preferences) {
  return Object.fromEntries(Object.entries(roles).map(([role, block]) => {
    const seats = preferences?.mainRoles?.includes(role) || preferences?.parallelAgents?.[role] === 0 ? [] : preferences?.selectedMembers?.[role]?.map((member, index) =>
      block.seats.find(seat => seat.agent === member.kind && seat.model === member.modelId &&
        seat['reasoning-effort'] === member.effortId) ?? { agent: member.kind, model: member.modelId,
        'reasoning-effort': member.effortId, rank: (index + 1) * 10 }) ?? block.seats;
    return [role, { ...block, seats }];
  }));
}

// Validate only the active turn, after the exact selected tuples are known.
// Off roles and Main-owned roles deliberately pause their saved ACP members.
// Saved seats whose model is not selected are dormant as well.
export function councilChoiceScope(choice) {
  const folder = choice?.projectFolder;
  const relative = typeof folder === "string" ? folder : folder?.relativePath;
  const workspace = choice?.assignedWorkspace ?? choice?.workspace;
  return {
    accessMode: choice?.accessMode === "trusted-full-host" ? "trusted-full-host" : "sandboxed",
    targetMode: choice?.targetMode ?? "read-only",
    ...(relative == null ? {} : { projectFolder: relative }),
    ...(workspace?.path == null ? {} : { workspace: { path: workspace.path, access: workspace.access } }),
  };
}

export function councilMemberMatches(member, choice) {
  if (!choice || member.kind !== choice.kind || member.modelId !== choice.modelId || member.effortId !== choice.effortId) return false;
  if (member.accessMode === undefined && member.targetMode === undefined) return true;
  const scope = councilChoiceScope(choice);
  return member.accessMode === scope.accessMode && member.targetMode === scope.targetMode &&
    member.projectFolder === scope.projectFolder &&
    member.workspace?.path === scope.workspace?.path && member.workspace?.access === scope.workspace?.access;
}

function validCouncilMemberScope(member) {
  if (member.accessMode === undefined && member.targetMode === undefined)
    return member.projectFolder === undefined && member.workspace === undefined;
  if (!["sandboxed", "trusted-full-host"].includes(member.accessMode) ||
      !["read-only", "isolated-worktree", "current-branch"].includes(member.targetMode)) return false;
  if (member.projectFolder !== undefined && (typeof member.projectFolder !== "string" ||
      member.projectFolder.length === 0 || member.projectFolder.length > 4096 || /[\0\r\n]/.test(member.projectFolder))) return false;
  return member.workspace === undefined || member.projectFolder === undefined && isObject(member.workspace) &&
    Object.keys(member.workspace).length === 2 && typeof member.workspace.path === "string" &&
    member.workspace.path.length > 0 && member.workspace.path.length <= 4096 && !/[\0\r\n]/.test(member.workspace.path) &&
    ["read-only", "read-write"].includes(member.workspace.access);
}

export function validateActiveRoleSelection(preferences, roles, selectedConfigs) {
  if (preferences === null) return { ok: true, blockers: [] };
  if (!isObject(preferences) || !isObject(preferences.parallelAgents) || !isObject(roles) ||
      !Array.isArray(selectedConfigs) ||
      (preferences.mainRoles !== undefined && !Array.isArray(preferences.mainRoles)) ||
      (preferences.selectedMembers !== undefined && !isObject(preferences.selectedMembers)) ||
      selectedConfigs.some(config => !isObject(config) || !['kind', 'modelId', 'effortId'].every(key =>
        typeof config[key] === 'string' && config[key].length > 0)))
    throw new TypeError('active council selection is invalid');
  const configsByKey = new Map();
  for (const config of selectedConfigs) {
    const key = JSON.stringify([config.kind, config.modelId, config.effortId]);
    const list = configsByKey.get(key);
    if (list) list.push(config);
    else configsByKey.set(key, [config]);
  }
  const blockers = [];
  for (const role of ROLE_NAMES) {
    if (!Number.isSafeInteger(preferences.parallelAgents[role]) || preferences.parallelAgents[role] < 0)
      throw new TypeError(`${role}: invalid parallel count`);
    if (preferences.mainRoles?.includes(role)) continue;
    const enabled = preferences.parallelAgents[role] > 0;
    const explicit = preferences.selectedMembers !== undefined;
    const members = explicit ? preferences.selectedMembers[role] : (roles[role]?.seats ?? []).map(seat =>
      ({ kind: seat.agent, modelId: seat.model, effortId: seat['reasoning-effort'] }));
    if (!Array.isArray(members) || members.some(member => !isObject(member) ||
        !['kind', 'modelId', 'effortId'].every(key => typeof member[key] === 'string' && member[key].length > 0)))
      throw new TypeError(`${role}: invalid member selection`);
    const selectedConfigsForRole = [];
    for (const member of members) {
      const choices = (configsByKey.get(JSON.stringify([member.kind, member.modelId, member.effortId])) ?? [])
        .filter(config => councilMemberMatches(member, config));
      if (choices.length === 1) selectedConfigsForRole.push(choices[0]);
      else if (enabled && choices.length > 1)
        blockers.push({ code: "council_role_choice_ambiguous", role,
          message: `${role}: the model and effort identify multiple access choices; select an exact choice` });
    }
    const selected = selectedConfigsForRole.length > 0;
    if (enabled && !selected) blockers.push({ code: 'council_role_model_required', role,
      message: `${role}: this role is enabled but no model is selected for it; select a model or turn the role off` });
  }
  return { ok: blockers.length === 0, blockers };
}

export function validateCouncilPreferences(value, roles, eligibleSelectedConfigs = []) {
  if (!isObject(value) || Object.keys(value).some(key => !["version", "revision", "parallelAgents", "rankWorkhorses", "newPlanningTask", "selectedMembers", "mainRoles", "autoApprovePlans"].includes(key)) ||
      value.version !== 1 || value.revision !== councilPreferencesPolicy(roles).revision ||
      typeof value.rankWorkhorses !== "boolean" || !isObject(value.parallelAgents) ||
      (value.newPlanningTask !== undefined && typeof value.newPlanningTask !== "boolean") ||
      (value.autoApprovePlans !== undefined && typeof value.autoApprovePlans !== "boolean") ||
      Object.keys(value.parallelAgents).length !== ROLE_NAMES.length ||
      Object.keys(value.parallelAgents).some(role => !ROLE_NAMES.includes(role)))
    throw new Error("Council turn settings are invalid or project policy changed; load project council again");
  let selectedMembers;
  if (value.selectedMembers !== undefined) {
    if (!isObject(value.selectedMembers) || Object.keys(value.selectedMembers).length !== ROLE_NAMES.length ||
        Object.keys(value.selectedMembers).some(role => !ROLE_NAMES.includes(role)))
      throw new Error("Council member selection must name every role");
    selectedMembers = Object.fromEntries(ROLE_NAMES.map(role => {
      const members = value.selectedMembers[role], seen = new Set();
      if (!Array.isArray(members) || members.length > 64) throw new Error(`${role}: invalid member selection`);
      return [role, members.map((member, index) => {
        if (!isObject(member) || Object.keys(member).some(key => ![
              "kind", "modelId", "effortId", "accessMode", "targetMode", "projectFolder", "workspace",
            ].includes(key)) || !validCouncilMemberScope(member) ||
            !AGENT_KINDS.includes(member.kind) || typeof member.modelId !== "string" ||
            member.modelId.length < 1 || member.modelId.length > 256 || /[\0\r\n]/.test(member.modelId) ||
            typeof member.effortId !== "string" || member.effortId.length > 64 || /[\0\r\n]/.test(member.effortId))
          throw new Error(`${role}, choice ${index + 1}: invalid saved member. Remove and reselect this choice in Council roles.`);
        const name = `${member.kind} ${member.modelId} / ${member.effortId || "provider default"}`;
        const scope = member.accessMode === undefined ? "" : ` (${member.accessMode}, ${member.targetMode})`;
        const choiceName = `${role}, choice ${index + 1}: ${name}${scope}`;
        // Saved members of an inactive role are preferences, not seats in this
        // turn. Recheck their current grant when that role becomes active.
        const dormant = value.parallelAgents[role] === 0 ||
          Array.isArray(value.mainRoles) && value.mainRoles.includes(role);
        const legacy = member.accessMode === undefined;
        if (!dormant && !(eligibleSelectedConfigs.some(config => councilMemberMatches(member, config)) ||
            legacy && roles[role].seats.some(seat => seat.agent === member.kind && seat.model === member.modelId &&
              seat["reasoning-effort"] === member.effortId))) {
          const sameModelAndEffort = eligibleSelectedConfigs.some(config =>
            config.kind === member.kind && config.modelId === member.modelId && config.effortId === member.effortId);
          const reason = sameModelAndEffort ? "is selected with different access or workspace settings"
            : "is unavailable in this turn’s agent selection";
          throw new Error(`${choiceName} ${reason}. Select the matching choice in Agent cards or remove it from Council roles.`);
        }
        const normalized = { kind: member.kind, modelId: member.modelId, effortId: member.effortId,
          ...(legacy ? {} : councilChoiceScope(member)) };
        const key = JSON.stringify(normalized);
        if (seen.has(key)) throw new Error(`${choiceName} is assigned twice. Remove the duplicate from Council roles.`);
        seen.add(key);
        return normalized;
      })];
    }));
  }
  const parallelAgents = Object.fromEntries(ROLE_NAMES.map(role => {
    const count = value.parallelAgents[role], configuredCap = roles[role]["parallel-agents"] ?? roles[role].width;
    const cap = value.mainRoles?.includes(role) ? Math.max(1, configuredCap) : configuredCap;
    if (!Number.isSafeInteger(count) || count < 0 || count > cap)
      throw new Error(`${role}: requested parallel agents must be from 0 through ${cap}`);
    return [role, count];
  }));
  let mainRoles;
  if (value.mainRoles !== undefined) {
    if (!Array.isArray(value.mainRoles) || value.mainRoles.length > ROLE_NAMES.length ||
        new Set(value.mainRoles).size !== value.mainRoles.length || value.mainRoles.some(role =>
          !ROLE_NAMES.includes(role) || parallelAgents[role] === 0))
      throw new Error('Main ownership must name distinct enabled council roles');
    mainRoles = ROLE_NAMES.filter(role => value.mainRoles.includes(role));
    if (mainRoles.includes('planner') && value.newPlanningTask)
      throw new Error('Main ownership pauses agent-only planning');
  }
  const newPlanningTask = value.newPlanningTask === true;
  if (newPlanningTask) {
    // The host supplies current admission-checked choices, never the roster alone.
    const plannerSeats = new Set(selectedCouncilRoles(roles, value).planner.seats.map(seat =>
      JSON.stringify([seat.agent, seat.model, seat["reasoning-effort"]])));
    const selectedPlanners = new Set(eligibleSelectedConfigs.filter(config => councilMemberSelected(value, "planner", config) && plannerSeats.has(
      JSON.stringify([config.kind, config.modelId, config.effortId]))).map(config =>
      JSON.stringify([config.kind, config.modelId, config.effortId])));
    if (parallelAgents.planner <= 2 || selectedPlanners.size <= 2)
      throw new Error("New planning task requires at least three eligible selected Planner choices and Planner parallel agents above two");
  }
  // Older saved settings may carry this retired preference. Keep the wire
  // field for compatibility, but never let it reactivate the benchmark.
  return { version: 1, revision: value.revision, parallelAgents, rankWorkhorses: false, newPlanningTask,
    ...(Object.hasOwn(value, "autoApprovePlans") ? { autoApprovePlans: value.autoApprovePlans } : {}),
    ...(selectedMembers ? { selectedMembers } : {}),
    ...(mainRoles ? { mainRoles } : {}) };
}

const PROJECT_FAVOURITE_FILE = "favourite-council-config.jsonc";
// One primary choice plus nine alternatives: ten model choices per provider, the same cap the picker enforces.
const PROJECT_FAVOURITE_MAX_ALTERNATIVES = 63;
const favouriteText = (value, max, empty = false) => typeof value === "string" &&
  (empty || value.length > 0) && value.length <= max && !/[\0\r\n]/.test(value);
const favouriteRevision = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

// A project favourite is shared with whoever opens the project, so it never
// carries additional reasoning efforts; a malformed list is still refused.
function projectFavouriteChoice(value, nested = false) {
  if (!value || !favouriteText(value.modelId, 256) || !favouriteText(value.effortId, 128, true) ||
      !favouriteRevision(value.catalogRevision) || !favouriteRevision(value.runtimeRevision) ||
      !validAllowedReasoningEfforts(value.allowedReasoningEfforts) ||
      (value.providerId != null && !favouriteText(value.providerId, 64, true)) ||
      (value.alternatives != null && (nested || !Array.isArray(value.alternatives) || value.alternatives.length > PROJECT_FAVOURITE_MAX_ALTERNATIVES)))
    throw new Error("Project favourite contains an invalid model choice");
  const access = councilAccess(value.access);
  if (value.access != null && !access) throw new Error("Project favourite contains invalid access settings");
  const { modelId, effortId, catalogRevision, runtimeRevision, providerId, fastMode, alternatives } = value;
  return { modelId, effortId, catalogRevision, runtimeRevision,
    ...(providerId ? { providerId } : {}), ...(fastMode === true ? { fastMode: true } : {}),
    // An explicit null is an unchecked choice; omitting it would read as sandboxed.
    ...(access ? { access } : value.access === null ? { access: null } : {}),
    ...(alternatives?.length ? { alternatives: alternatives.map(choice => projectFavouriteChoice(choice, true)) } : {}) };
}

function projectFavouritePreferences(value) {
  if (value == null) return null;
  if (value.version !== 1) throw new Error("Project favourite contains invalid role settings");
  const preferences = { version: 1, newPlanningTask: value.newPlanningTask === true };
  for (const field of ["enabledRoles", "mainRoles"]) {
    if (value[field] == null) continue;
    const roles = value[field];
    if (!Array.isArray(roles) || new Set(roles).size !== roles.length || roles.some(role => !ROLE_NAMES.includes(role)))
      throw new Error(`Project favourite contains invalid ${field}`);
    preferences[field] = roles;
  }
  if (preferences.enabledRoles && preferences.mainRoles?.some(role => !preferences.enabledRoles.includes(role)))
    throw new Error("Project favourite contains a Main role that is disabled");
  if (value.selectedMembers != null) {
    preferences.selectedMembers = Object.fromEntries(ROLE_NAMES.map(role => {
      const members = value.selectedMembers[role];
      if (!Array.isArray(members) || members.length > 64 || members.some(member => !member ||
          !favouriteText(member.kind, 64) || !favouriteText(member.modelId, 256) || !favouriteText(member.effortId, 128) ||
          !validCouncilMemberScope(member)))
        throw new Error("Project favourite contains invalid role members");
      return [role, members.filter(member => member.workspace === undefined).map(member => ({
        kind: member.kind, modelId: member.modelId, effortId: member.effortId,
        ...(member.accessMode === undefined ? {} : councilChoiceScope(member)),
      }))];
    }));
  }
  return preferences;
}

function normalizeProjectFavourite(value) {
  if (value?.version !== 1 || !Array.isArray(value.configs) || value.configs.length === 0 || value.configs.length > 64)
    throw new Error("Project favourite has an unsupported format or no choices");
  const seen = new Set();
  const configs = value.configs.map(pair => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
        !/^[a-z][a-z0-9-]{0,63}$/.test(pair[0]) || seen.has(pair[0]))
      throw new Error("Project favourite contains an invalid or repeated agent");
    seen.add(pair[0]);
    return [pair[0], projectFavouriteChoice(pair[1])];
  });
  const preferences = projectFavouritePreferences(value.preferences);
  return { version: 1, configs, ...(preferences ? { preferences } : {}) };
}

export async function projectCouncilFavourite({ projectRoot, preset } = {}) {
  const root = await canonicalCouncilDirectoryRoot(projectRoot);
  const council = path.join(root, COUNCIL_DIRECTORY);
  const directory = path.join(council, "config");
  const file = path.join(directory, PROJECT_FAVOURITE_FILE);
  if (preset === undefined) {
    const text = await readRegular(file, { optional: true });
    if (text === null) return { preset: null };
    let saved;
    try { saved = JSON.parse(stripJsonComments(text)); }
    catch { throw new Error("Project favourite contains invalid JSONC"); }
    return { preset: normalizeProjectFavourite(saved) };
  }
  const normalized = normalizeProjectFavourite(preset);
  const contents = JSON.stringify(normalized, null, 2) + "\n";
  if (Buffer.byteLength(contents) > MAX_CONFIG_BYTES) throw new Error("Project favourite exceeds 64 KiB");
  for (const folder of [council, directory]) {
    await assertNoSymlinks(folder);
    await mkdir(folder).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(folder)).isDirectory()) throw new Error("Project council settings need a real directory");
  }
  await readRegular(file, { optional: true });
  const temporary = path.join(directory, `.${PROJECT_FAVOURITE_FILE}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(contents, "utf8"); } finally { await handle.close(); }
    await assertNoSymlinks(file);
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  return { preset: normalized };
}

export async function loadProjectCouncilDefaults({ projectRoot } = {}) {
  const root = await canonicalProjectRoot(projectRoot);
  const directory = path.join(root, COUNCIL_DIRECTORY);
  await assertNoSymlinks(directory);
  let directoryInfo;
  try { directoryInfo = await lstat(directory); }
  catch (error) {
    if (error?.code === "ENOENT") throw new Error("no .codex-council/config.jsonc was found in this project");
    throw error;
  }
  if (!directoryInfo.isDirectory()) throw new Error(".codex-council is not a real directory");
  let configText;
  try { configText = await readRegular(path.join(directory, councilFileName(directory, CONFIG_BASENAME))); }
  catch (error) {
    if (error?.code === "ENOENT") throw new Error("no .codex-council/config.jsonc was found in this project");
    throw error;
  }
  const policyText = await readRegular(path.join(directory, councilFileName(directory, ROLE_POLICY_BASENAME)), { optional: true });
  const rolePolicy = parseCouncilRolePolicy(policyText);
  if (!rolePolicy.ok) throw new Error(`${ROLE_POLICY_BASENAME}: ${rolePolicy.errors.slice(0, 4).join("; ")}`);
  const base = parseCouncilConfig(configText, { rolePolicy: rolePolicy.roles });
  if (!base.ok) throw new Error(`config.jsonc: ${base.errors.slice(0, 4).join("; ")}`);
  const localText = await readRegular(path.join(directory, councilFileName(directory, LOCAL_BASENAME)), { optional: true });
  let roles = base.roles;
  if (localText !== null) {
    const local = parseCouncilConfig(localText, { overlay: true, rolePolicy: rolePolicy.roles });
    if (!local.ok) throw new Error(`local.jsonc: ${local.errors.slice(0, 4).join("; ")}`);
    roles = { ...roles, ...local.roles };
  }
  return councilDescription(root, roles);
}

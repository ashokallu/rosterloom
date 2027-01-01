#!/usr/bin/env node
// Move a project council from the top-level layout into roles/, setup/ and
// config/. File bytes are preserved. Without --apply this only previews.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const into = (folder, files) => files.map((file) => Object.freeze([file, `${folder}/${file}`]));
// README.md, .gitignore and the generated model catalog stay where they are.
export const MIGRATION_MAP = Object.freeze([
  ...into("roles", [
    "orchestrator.md", "principles.md", "investigator.md", "planner.md", "critic.md",
    "architect.md", "workhorse.md", "code-reviewer.md",
    "references/authority-and-targets.md", "references/paired-role-workflow.md",
    "references/parallel-dispatch.md", "references/workhorse-recovery.md",
  ]),
  ...into("setup", ["ACP-INSTALL.md"]),
  ...into("config", [
    "config.jsonc", "config.jsonc.example", "local.jsonc", "local.jsonc.example",
    "agents.json", "role-policy.jsonc", ".brief-baselines.json",
  ]),
]);
const IGNORE_LINE = "/config/local.jsonc";
const shown = (relative) => `.codex-council/${relative}`;

// Check every component, so a link can never redirect a read, move or removal.
function present(directory, relative) {
  const parts = relative.split("/");
  let cursor = directory;
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    const info = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!info) return false;
    const last = index === parts.length - 1;
    if (last ? !info.isFile() : !info.isDirectory()) {
      throw new Error(`${shown(parts.slice(0, index + 1).join("/"))} is not a ${last ? "regular file" : "real directory"}`);
    }
  }
  return true;
}

function read(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`not a regular file: ${file}`);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
const digest = (file) => createHash("sha256").update(read(file)).digest("hex");

function ignoreRuleWins(text, rule) {
  const lines = text.split(/\r?\n/);
  const lastRule = lines.lastIndexOf(rule);
  return lastRule !== -1 && !lines.slice(lastRule + 1).some(line => line.startsWith("!"));
}

// Inspect every candidate before anything changes.
export function planCouncilMigration(projectRoot = process.cwd()) {
  const root = path.resolve(projectRoot);
  if (fs.realpathSync(root) !== root) throw new Error("give the project root by its real path, without links");
  const directory = path.join(root, ".codex-council");
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`no real .codex-council directory in ${root}`);
  }
  const steps = [];
  const conflicts = [];
  for (const [from, to] of MIGRATION_MAP) {
    const source = present(directory, from);
    const destination = present(directory, to);
    if (!source) continue;
    const sha256 = digest(path.join(directory, from));
    if (destination && digest(path.join(directory, to)) !== sha256) conflicts.push({ from, to });
    else steps.push({ from, to, sha256, duplicate: destination });
  }
  const usesConfig = steps.some((step) => step.to.startsWith("config/"))
    || fs.lstatSync(path.join(directory, "config"), { throwIfNoEntry: false })?.isDirectory() === true;
  const ignored = present(directory, ".gitignore")
    && ignoreRuleWins(read(path.join(directory, ".gitignore")).toString("utf8"), IGNORE_LINE);
  const nested = usesConfig && present(directory, "config/.gitignore") ?
    read(path.join(directory, "config", ".gitignore")).toString("utf8") : "";
  const protectNested = /^!/m.test(nested) && !ignoreRuleWins(nested, "/local.jsonc");
  return { directory, steps, conflicts, addIgnore: usesConfig && !ignored, protectNested };
}

// Append only, so every existing byte and pattern is kept.
function appendIgnore(directory, rule = IGNORE_LINE) {
  const file = path.join(directory, ".gitignore");
  const existing = present(directory, ".gitignore") ? read(file) : Buffer.alloc(0);
  const separator = existing.length && existing.at(-1) !== 0x0a ? "\n" : "";
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
    | fs.constants.O_NOFOLLOW, 0o644);
  try { fs.writeFileSync(fd, `${separator}${rule}\n`); }
  finally { fs.closeSync(fd); }
}

function makeParents(directory, relative) {
  let cursor = directory;
  for (const part of relative.split("/").slice(0, -1)) {
    cursor = path.join(cursor, part);
    try { fs.mkdirSync(cursor); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (!fs.lstatSync(cursor).isDirectory()) throw new Error(`not a real directory: ${cursor}`);
  }
}

export function applyCouncilMigration({ directory, steps, conflicts, addIgnore, protectNested }) {
  if (conflicts.length) throw new Error("resolve the conflicting files first");
  const current = planCouncilMigration(path.dirname(directory));
  if (current.conflicts.length) {
    const paths = current.conflicts.map(({ from, to }) => `${shown(from)} and ${shown(to)}`).join(", ");
    throw new Error(`Council migration conflicts: ${paths}`);
  }
  if (current.addIgnore !== addIgnore || current.protectNested !== protectNested ||
      JSON.stringify(current.steps) !== JSON.stringify(steps))
    throw new Error("Council files changed after planning; preview the migration again");
  // Ignore the personal overlay at its new path before it can appear there.
  if (addIgnore) appendIgnore(directory);
  if (protectNested) appendIgnore(path.join(directory, "config"), "/local.jsonc");
  for (const { from, to, sha256, duplicate } of steps) {
    const source = path.join(directory, from);
    const destination = path.join(directory, to);
    makeParents(directory, to);
    present(directory, from);
    // A hard link is atomic on one filesystem and never replaces a file.
    if (!duplicate) fs.linkSync(source, destination);
    present(directory, to);
    // Remove the old name only while both paths hold the reviewed bytes.
    if (digest(destination) !== sha256 || digest(source) !== sha256) {
      throw new Error(`${shown(from)} or ${shown(to)} changed during migration; both were kept`);
    }
    fs.unlinkSync(source);
  }
  if (steps.some((step) => step.from.startsWith("references/"))) {
    try { fs.rmdirSync(path.join(directory, "references")); }
    // Unrelated files keep the old directory in place.
    catch (error) { if (!["ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
  }
}

export function runCouncilMigrationCli(argv = process.argv.slice(2)) {
  let projectRoot = process.cwd();
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--apply") apply = true;
    else if (arg === "--project-root" && argv[index + 1]) projectRoot = argv[++index];
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write("usage: node council-migrate-layout.mjs [--project-root <directory>] [--apply]\n");
      return 0;
    } else throw new Error(`unknown or incomplete option: ${arg}`);
  }
  const plan = planCouncilMigration(projectRoot);
  if (plan.conflicts.length) {
    for (const { from, to } of plan.conflicts) {
      process.stderr.write(`conflict: ${shown(from)} and ${shown(to)} differ\n`);
    }
    process.stderr.write("No files were changed. Keep one version of each conflicting file, then rerun.\n");
    return 1;
  }
  if (!plan.steps.length && !plan.addIgnore && !plan.protectNested) {
    process.stdout.write("Nothing to migrate.\n");
    return 0;
  }
  if (plan.addIgnore) process.stdout.write(`ignore: add ${IGNORE_LINE} to ${shown(".gitignore")}\n`);
  if (plan.protectNested) process.stdout.write(`ignore: add /local.jsonc to ${shown("config/.gitignore")}\n`);
  for (const { from, to, duplicate } of plan.steps) {
    process.stdout.write(duplicate
      ? `remove duplicate: ${shown(from)} (identical file at ${shown(to)})\n`
      : `move: ${shown(from)} -> ${shown(to)}\n`);
  }
  if (plan.steps.length) {
    process.stdout.write("Warning: builds without folder support read only top-level files and treat a moved agents.json "
      + "as every agent enabled. Apply only after installing an updated build.\n"
      + "File contents are not edited; review relative links afterwards.\n");
  }
  if (!apply) {
    process.stdout.write("Preview only. Rerun with --apply to make these changes.\n");
    return 0;
  }
  applyCouncilMigration(plan);
  process.stdout.write("Migration applied.\n");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = runCouncilMigrationCli(); }
  catch (error) {
    process.stderr.write(`council migration: ${error.message}\n`);
    process.exitCode = 1;
  }
}

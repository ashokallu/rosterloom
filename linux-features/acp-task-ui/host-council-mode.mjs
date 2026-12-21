// The owner's private switch for the Council mode.
//
// The host reads one file: `council-production/config.json` under its child task
// root. This helper reads and writes exactly that file and nothing else.
//
// The write is atomic and private, so the host never reads a half-written config
// while it re-reads the mode for every decision. A symlinked or foreign file is
// never written through, and an existing protocol pin is kept when the owner
// changes the mode.
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_PRODUCTION_CONFIG_BYTES, PRODUCTION_CONFIG_FILE, PRODUCTION_DIR, PRODUCTION_MODES, isOwnerPrivate,
  readOwnerPrivate, readProductionMode } from "./host-council-policy.mjs";

export { PRODUCTION_MODES };

/** The mode the host would use right now. A missing or unsafe config reads as off. */
export function currentMode({ rootDir } = {}) {
  return readProductionMode({ rootDir });
}

/** The folder must be a real directory that only this user can read. */
function ensurePrivateDirectory(directory) {
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if (error?.code !== "EEXIST") throw error; }
  const stat = lstatSync(directory);
  if (!stat.isDirectory()) throw new Error("the Council folder is not a directory");
  if (!isOwnerPrivate(stat)) throw new Error("the Council folder must belong to you and be closed to group and others");
}

/** The protocol an existing version 2 config pins, so a mode change keeps it. */
function pinnedProtocolDigest(directory) {
  try {
    const text = readOwnerPrivate(directory, PRODUCTION_CONFIG_FILE, MAX_PRODUCTION_CONFIG_BYTES).toString("utf8");
    const config = JSON.parse(text);
    if (config && typeof config === "object" && config.version === 2 && typeof config.protocolDigest === "string"
      && /^[0-9a-f]{64}$/u.test(config.protocolDigest)) return config.protocolDigest;
  } catch { /* an unreadable or unsafe config is replaced by a plain one */ }
  return null;
}

/** Replaces the file in one step, so a reader sees the old mode or the new one. */
function writeAtomic(file, text) {
  const temporary = `${file}.${process.pid}.tmp`;
  rmSync(temporary, { force: true });
  const bytes = Buffer.from(text, "utf8");
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    if (writeSync(fd, bytes) !== bytes.length) throw new Error("the mode file was not written completely");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(temporary, file); }
  finally { rmSync(temporary, { force: true }); }
}

/**
 * Writes the owner's mode and answers the mode now in force. The file keeps the
 * version 2 protocol pin when one is there, so a mode change does not silently
 * drop the capture protocol.
 */
export function writeProductionMode({ rootDir, mode } = {}) {
  if (typeof rootDir !== "string" || rootDir === "") throw new Error("a root directory is required");
  if (!PRODUCTION_MODES.includes(mode)) throw new Error(`the mode must be one of ${PRODUCTION_MODES.join(", ")}`);
  const directory = join(rootDir, PRODUCTION_DIR), file = join(directory, PRODUCTION_CONFIG_FILE);
  ensurePrivateDirectory(directory);
  const pinned = pinnedProtocolDigest(directory);
  const body = pinned === null ? { version: 1, mode } : { version: 2, mode, protocolDigest: pinned };
  writeAtomic(file, `${JSON.stringify(body)}\n`);
  const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  return readProductionMode({ rootDir });
}

const USAGE = "usage: host-council-mode.mjs <child-task-root> [off|observe|enforce]";

/** The command line form: with a mode it writes it, without one it only reads. */
function main(argv) {
  const [rootDir, mode] = argv;
  if (!rootDir) { process.stderr.write(`${USAGE}\n`); return 2; }
  if (mode === undefined) { process.stdout.write(`mode=${currentMode({ rootDir })}\n`); return 0; }
  try { process.stdout.write(`mode=${writeProductionMode({ rootDir, mode })}\n`); }
  catch (error) { process.stderr.write(`${error?.message ?? "the mode could not be written"}\n`); return 1; }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));

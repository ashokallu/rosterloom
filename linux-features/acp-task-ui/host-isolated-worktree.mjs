// Host-owned lifecycle for the product's "isolated worktree" target.  The
// product term is intentionally retained, but its implementation is an
// isolated local clone, never `git worktree add`: the clone owns its `.git`,
// objects, refs, and index and therefore cannot mutate the source checkout.

import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { access, lstat, mkdir, mkdtemp, open, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { openVerifiedRoot, openVerifiedRelative } from "./host-input-staging.mjs";
import { verifyProjectFolderForLaunch } from "./host-project-folder.mjs";
import { normalizeWriteScope } from "./host-release-contracts.mjs";

const execFile = promisify(execFileCallback);
const SHA = /^[0-9a-f]{40,64}$/;
const CHILD_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const BRANCH = /^acp\/child\/[a-zA-Z0-9._-]{1,96}$/;
const SOURCE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;
const REFRESH_MARKER = "codex-acp-workspace-refresh.pending";
let trustedGit;
async function hostGitExecutable() {
  if (trustedGit) return trustedGit;
  for (const candidate of ["/usr/bin/git", "/run/current-system/sw/bin/git", "/nix/var/nix/profiles/default/bin/git"]) {
    try {
      const resolved = await realpath(candidate), info = await lstat(resolved);
      if ((resolved === "/usr/bin/git" || resolved.startsWith("/nix/store/")) &&
          info.isFile() && info.uid === 0 && !(info.mode & 0o022) && (info.mode & 0o111)) {
        trustedGit = resolved;
        return resolved;
      }
    } catch {}
  }
  fail("GIT_UNAVAILABLE", "No trusted system or Nix Git executable is available");
}

export class IsolatedWorktreeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "IsolatedWorktreeError";
    this.code = code;
  }
}

function fail(code, message) { throw new IsolatedWorktreeError(code, message); }

function absolute(value, label) {
  if (typeof value !== "string" || !path.isAbsolute(value)) fail("INVALID_INPUT", `${label} must be absolute`);
  return path.resolve(value);
}

const MAX_GIT_CONFIG_BYTES = 1024 * 1024;
const MAX_CONFIG_VERDICTS = 128;
const MAX_ANCESTRY_VERDICTS = 256;
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UNSAFE_CONFIG_KEY = /^(include\.|includeif\.|filter\.|diff\..*\.(command|textconv)$|diff\.external$|core\.(sshcommand|gitproxy|worktree)$)/i;
const configVerdicts = new Map();
const ancestryVerdicts = new Map();
const configDigest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const GIT_CONFIG_STDIN_ARGS = Object.freeze(["config", "--file", "-", "--no-includes", "--name-only", "--null", "--list"]);

// Git's key list is a pure function of the configuration bytes, so only that
// parse is remembered. Callers reread the bytes for every command; a path,
// timestamp or earlier check never stands in for the current content.
export function knownGitConfigVerdict(bytes) { return configVerdicts.get(configDigest(bytes)) ?? null; }
export function recordGitConfigVerdict(bytes, names) {
  const keys = names.split("\0");
  const verdict = Object.freeze({ unsafe: keys.some((key) => UNSAFE_CONFIG_KEY.test(key)),
    shared: keys.some((key) => key.toLowerCase() === "core.sharedrepository") });
  if (configVerdicts.size >= MAX_CONFIG_VERDICTS) configVerdicts.delete(configVerdicts.keys().next().value);
  configVerdicts.set(configDigest(bytes), verdict);
  return verdict;
}

// Returns null for anything but a bounded regular file. O_NONBLOCK keeps a
// FIFO swapped into place from stalling the host.
function readGitMetadata(file, limit) {
  let fd;
  try { fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); }
  catch { return null; }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) return null;
    // One spare byte detects growth without an unbounded read.
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    return offset === info.size ? buffer.subarray(0, offset) : null;
  } catch { return null; }
  finally { closeSync(fd); }
}

// Resolves a `gitdir:` or `commondir` pointer from its canonical directory.
// Git lets the kernel walk it, so `link/..` leaves the symlink's target rather
// than cancelling out as text. Only leading `..` parts are the same either way;
// return null for any other `..` and for bytes that are not exact UTF-8.
function resolveMetadataPointer(base, file, prefix) {
  const bytes = readGitMetadata(file, 16 * 1024), text = bytes?.toString("utf8");
  if (!bytes || !Buffer.from(text, "utf8").equals(bytes) || !text.startsWith(prefix)) return null;
  const value = text.slice(prefix.length).replace(/\n$/, "");
  if (!value || /[\0\r\n]/.test(value)) return null;
  const parts = value.split("/").filter((part) => part && part !== ".");
  const named = path.isAbsolute(value) ? 0 : parts.findIndex((part) => part !== "..");
  if (named !== -1 && parts.indexOf("..", named) !== -1) return null;
  return realpathSync(path.resolve(base, value));
}

function readLocalGitLayout(root) {
  try {
    if (realpathSync(root) !== root) return null;
    const dotGit = path.join(root, ".git"), entry = lstatSync(dotGit);
    let gitDirectory = dotGit;
    if (entry.isFile()) {
      gitDirectory = resolveMetadataPointer(root, dotGit, "gitdir: ");
      if (!gitDirectory) return null;
    } else if (!entry.isDirectory()) return null;
    const head = readGitMetadata(path.join(gitDirectory, "HEAD"), 4096)?.toString("utf8") ?? "";
    if (!/^(?:ref: refs\/[^\0-\x20\x7f]+|[0-9a-f]{40}|[0-9a-f]{64})\n?$/.test(head)) return null;
    let commonDirectory = gitDirectory, linked = true;
    try { lstatSync(path.join(gitDirectory, "commondir")); }
    catch (error) { if (error?.code !== "ENOENT") return null; linked = false; }
    if (linked) {
      commonDirectory = resolveMetadataPointer(gitDirectory, path.join(gitDirectory, "commondir"), "");
      if (!commonDirectory) return null;
    }
    for (const name of ["objects", "refs"]) {
      const directory = path.join(commonDirectory, name);
      if (!statSync(directory).isDirectory()) return null;
      accessSync(directory, fsConstants.X_OK);
    }
    const objectsDirectory = realpathSync(path.join(commonDirectory, "objects"));
    const bytes = readGitMetadata(path.join(commonDirectory, "config"), MAX_GIT_CONFIG_BYTES);
    return bytes && {
      bytes,
      worktreeConfig: path.join(gitDirectory, "config.worktree"),
      gitDirectory,
      commonDirectory,
      objectsDirectory,
    };
  } catch { return null; }
}

// Locates the configuration Git will use for a canonical checkout root without
// starting Git. This accepts less than Git's own repository discovery does:
// where Git might skip `.git` and pick another repository, return null so the
// caller asks Git itself.
export function readLocalGitConfig(root) {
  const layout = readLocalGitLayout(root);
  return layout && { bytes: layout.bytes, worktreeConfig: layout.worktreeConfig };
}

// Git runs on the host, not inside the agent sandbox. Never inherit injected
// Git configuration, helpers, tracing paths or an agent-selected executable.
// Callers supply commands, not an agent-provided argv. Commits are host-owned.
export async function isolatedGit(cwd, args, { encoding = "utf8", maxBuffer = 1024 * 1024, input, indexFile } = {}) {
  if (!["utf8", "buffer"].includes(encoding) || !Number.isSafeInteger(maxBuffer) ||
      maxBuffer < 1 || maxBuffer > 8 * 1024 * 1024)
    fail("INVALID_INPUT", "Host Git output options are invalid");
  const executable = await hostGitExecutable();
  if (args.includes("commit") && !["user.name=", "user.email="].every(prefix =>
    args.some((arg, i) => i > 0 && args[i - 1] === "-c" && arg.startsWith(prefix) && arg.length > prefix.length)))
    fail("GIT_IDENTITY_REQUIRED", "Host commits require explicit user.name and user.email");
  const options = { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 30_000,
    env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", HOME: "/nonexistent",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
      ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: absolute(indexFile, "private repair index") }) } };
  const flags = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false", "-c", "core.attributesFile=/dev/null",
    "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false",
    "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "protocol.allow=never",
    "-c", "protocol.file.allow=always"];
  // Inspect names without following includes. Arbitrary filters/textconv cannot
  // be globally disabled by one Git setting, so refuse those repositories.
  // Git discovers a checkout above cwd too. Inspect that same repository
  // instead of skipping the guard when a caller starts in a subdirectory.
  let directory = await realpath(cwd);
  let marker = null;
  for (;;) {
    try { marker = await lstat(path.join(directory, ".git")); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    if (marker) break;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (marker) {
    if (marker.isSymbolicLink() || !(marker.isFile() || marker.isDirectory()))
      fail("UNSAFE_GIT_CONFIG", "host Git refuses unsafe repository configuration links");
    // --local checks the common config without following includes. Inspect
    // config.worktree separately; enabling that layer is harmless by itself.
    const inspectFlags = [...flags, "-c", "extensions.worktreeConfig=false"];
    const refuseUnsafe = (verdict) => {
      if (verdict.unsafe)
        fail("UNSAFE_GIT_CONFIG", "host Git refuses executable filters, diff drivers or included configuration");
    };
    const inspectBytes = async (bytes) => {
      const known = knownGitConfigVerdict(bytes);
      if (known) return known;
      // Git parses these exact bytes from stdin, so a concurrent rewrite of the
      // file cannot attach one version's verdict to another version's content.
      const parse = execFile(executable, ["-C", cwd, ...inspectFlags, ...GIT_CONFIG_STDIN_ARGS], options);
      parse.child.stdin.on("error", () => {});
      parse.child.stdin.end(bytes);
      return recordGitConfigVerdict(bytes, (await parse).stdout);
    };
    // A caller below the checkout root can sit inside another repository that
    // Git would select first, so only the root itself is read directly.
    const local = directory === await realpath(cwd) ? readLocalGitConfig(directory) : null;
    let worktreeConfig;
    if (local) {
      refuseUnsafe(await inspectBytes(local.bytes));
      worktreeConfig = marker.isDirectory() ? path.resolve(cwd, ".git", "config.worktree") : local.worktreeConfig;
    } else {
      const { stdout } = await execFile(executable, ["-C", cwd, ...inspectFlags,
        "config", "--local", "--no-includes", "--name-only", "--null", "--list"], options);
      if (stdout.split("\0").some((key) => UNSAFE_CONFIG_KEY.test(key))) refuseUnsafe({ unsafe: true });
      const reported = (await execFile(executable, ["-C", cwd, ...inspectFlags,
        "rev-parse", "--git-path", "config.worktree"], options)).stdout.trim();
      worktreeConfig = path.resolve(cwd, reported);
    }
    let configInfo;
    try { configInfo = await lstat(worktreeConfig); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    if (configInfo) {
      const bytes = !configInfo.isFile() || configInfo.isSymbolicLink() || configInfo.nlink !== 1 ||
        await realpath(worktreeConfig) !== worktreeConfig ? null : readGitMetadata(worktreeConfig, MAX_GIT_CONFIG_BYTES);
      if (!bytes) fail("UNSAFE_GIT_CONFIG", "host Git refuses unsafe worktree configuration");
      refuseUnsafe(await inspectBytes(bytes));
    }
  }
  const command = execFile(executable, ["-C", cwd, ...flags, ...args], { ...options, encoding, maxBuffer });
  if (input !== undefined) {
    command.child.stdin.on("error", () => {}); // The process result reports early exit.
    command.child.stdin.end(input);
  }
  return command;
}

async function git(cwd, args) {
  try {
    const { stdout } = await isolatedGit(cwd, args);
    return stdout.trim();
  } catch (error) {
    fail("GIT_FAILED", `Git refused isolated-worktree lifecycle operation: ${error?.stderr?.trim() || error?.message || "unknown failure"}`);
  }
}

async function gitOptional(cwd, args) {
  try {
    const { stdout } = await isolatedGit(cwd, args);
    return stdout.trim();
  } catch (error) {
    // Optional keys and quiet ref lookups report absence with status 1.
    if (error?.code === 1) return "";
    fail("GIT_FAILED", `Git refused isolated-worktree lifecycle operation: ${error?.stderr?.trim() || error?.message || "unknown failure"}`);
  }
}

async function gitPath(cwd, name) {
  const reported = await git(cwd, ["rev-parse", "--git-path", name]);
  return resolveGitPath(cwd, reported);
}

function resolveGitPath(cwd, reported) {
  return path.isAbsolute(reported) ? reported : path.resolve(cwd, reported);
}

// A single Git process answers several read-only queries, one line each. A
// different line count means the answer cannot be trusted, so it fails closed.
async function gitLines(cwd, args, expected) {
  const lines = (await git(cwd, args)).split("\n");
  if (lines.length !== expected) fail("GIT_FAILED", "Git returned an unexpected isolated-worktree readback");
  return lines;
}

// Runs the queries, then reports the HEAD commit and the full HEAD ref (or
// "HEAD" when detached) as the last two values. A branch or tag that is itself
// named HEAD makes Git omit only the ref name, so ask for that one directly.
async function gitLinesWithHead(cwd, queries) {
  const expected = queries.filter(query => query !== "--git-path").length + 2;
  const lines = (await git(cwd, ["rev-parse", "--revs-only", ...queries,
    "HEAD^{commit}", "--symbolic-full-name", "HEAD", "--"])).split("\n");
  if (lines.length === expected - 1 && SHA.test(lines.at(-1)))
    lines.push(await gitOptional(cwd, ["symbolic-ref", "--quiet", "HEAD"]) || "HEAD");
  if (lines.length !== expected) fail("GIT_FAILED", "Git returned an unexpected isolated-worktree readback");
  return lines;
}

// Reads core.sharedRepository only when the current configuration can set it.
async function sharedRepositoryMode(checkout) {
  const local = readLocalGitConfig(checkout);
  if (local && knownGitConfigVerdict(local.bytes)?.shared === false) {
    try { await lstat(local.worktreeConfig); }
    catch (error) { if (error?.code === "ENOENT") return ""; }
  }
  return gitOptional(checkout, ["config", "--get", "core.sharedRepository"]);
}

function pathMissingSync(candidate) {
  try { lstatSync(candidate); return false; }
  catch (error) { return error?.code === "ENOENT"; }
}

function fileWitnessSync(file) {
  try {
    const info = lstatSync(file, { bigint: true });
    if (!info.isFile()) return null;
    return { file, dev: info.dev, ino: info.ino, size: info.size, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs };
  } catch { return null; }
}

function matchesFileWitnessSync(witness) {
  const current = fileWitnessSync(witness.file);
  return current !== null &&
    current.dev === witness.dev &&
    current.ino === witness.ino &&
    current.size === witness.size &&
    current.mtimeNs === witness.mtimeNs &&
    current.ctimeNs === witness.ctimeNs;
}

// Memoized ancestry is restricted strictly to successful checks on identical
// canonical commit OIDs (never distinct endpoints, so multi-commit walks always
// revalidate intermediate commits) backed by a loose-object witness, safe local
// config, and absence of alternates, shallow boundaries, or grafts.
function inspectSafeLocalSameOidRepo(cwd, oid) {
  if (typeof oid !== "string" || !FULL_OID.test(oid)) return null;
  let canonicalRoot;
  try { canonicalRoot = realpathSync(cwd); } catch { return null; }
  const layout = readLocalGitLayout(canonicalRoot);
  if (!layout || knownGitConfigVerdict(layout.bytes)?.unsafe !== false) return null;
  let worktreeInfo = null;
  try { worktreeInfo = lstatSync(layout.worktreeConfig); }
  catch (error) { if (error?.code !== "ENOENT") return null; }
  if (worktreeInfo) {
    if (!worktreeInfo.isFile() || worktreeInfo.isSymbolicLink() || worktreeInfo.nlink !== 1) return null;
    try { if (realpathSync(layout.worktreeConfig) !== layout.worktreeConfig) return null; } catch { return null; }
    const worktreeBytes = readGitMetadata(layout.worktreeConfig, MAX_GIT_CONFIG_BYTES);
    if (!worktreeBytes || knownGitConfigVerdict(worktreeBytes)?.unsafe !== false) return null;
  }
  if (!pathMissingSync(path.join(layout.objectsDirectory, "info", "alternates")) ||
      !pathMissingSync(path.join(layout.gitDirectory, "shallow")) ||
      !pathMissingSync(path.join(layout.commonDirectory, "shallow")) ||
      !pathMissingSync(path.join(layout.commonDirectory, "info", "grafts"))) return null;
  const rawObjectsPath = path.join(layout.commonDirectory, "objects");
  let objectsInfo;
  try { objectsInfo = lstatSync(rawObjectsPath, { bigint: true }); } catch { return null; }
  if (!objectsInfo.isDirectory() || objectsInfo.isSymbolicLink()) return null;
  return {
    objectsDirectory: layout.objectsDirectory,
    key: `${objectsInfo.dev}:${objectsInfo.ino}\0${oid}`,
  };
}

async function gitIsAncestor(cwd, ancestor, descendant) {
  const sameOid = ancestor === descendant;
  const repo = sameOid ? inspectSafeLocalSameOidRepo(cwd, ancestor) : null;
  if (repo) {
    const cached = ancestryVerdicts.get(repo.key);
    if (cached && matchesFileWitnessSync(cached)) {
      ancestryVerdicts.delete(repo.key);
      ancestryVerdicts.set(repo.key, cached);
      return true;
    }
    if (cached) ancestryVerdicts.delete(repo.key);
  }
  try {
    await isolatedGit(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
  } catch (error) {
    // This command uses status 1 only for the ordinary "not an ancestor"
    // result; every other failure remains a lifecycle failure.
    if (error?.code === 1) return false;
    fail("GIT_FAILED", `Git refused isolated-worktree ancestry verification: ${error?.stderr?.trim() || error?.message || "unknown failure"}`);
  }
  if (sameOid) {
    const verifiedRepo = inspectSafeLocalSameOidRepo(cwd, ancestor);
    if (verifiedRepo) {
      const witness = fileWitnessSync(path.join(verifiedRepo.objectsDirectory, ancestor.slice(0, 2), ancestor.slice(2)));
      if (witness) {
        if (ancestryVerdicts.size >= MAX_ANCESTRY_VERDICTS) {
          ancestryVerdicts.delete(ancestryVerdicts.keys().next().value);
        }
        ancestryVerdicts.set(verifiedRepo.key, witness);
      }
    }
  }
  return true;
}

async function exists(candidate) {
  try { await access(candidate); return true; } catch { return false; }
}

async function refreshPending(gitDir) {
  try { await lstat(path.join(gitDir, REFRESH_MARKER)); return true; }
  catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}

export async function assertNoPendingIsolatedRefresh(worktreePath) {
  const checkout = absolute(worktreePath, "isolated worktree");
  if (await refreshPending(path.join(checkout, ".git")))
    fail("REFRESH_PENDING", "an interrupted workspace refresh needs reconciliation before reuse");
}

async function unresolvedIsolatedWorktree(checkout) {
  for (const entry of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
    if (await exists(path.join(checkout.gitDir, entry))) return true;
  }
  return (await git(checkout.path, ["ls-files", "--unmerged", "-z"])).length !== 0;
}

async function hashRepairBundle(file) {
  const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 128n * 1024n * 1024n)
      fail("REPAIR_BACKUP_INVALID", "workspace repair bundle is unavailable or oversized");
    const digest = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) digest.update(chunk);
    const after = await handle.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
      fail("REPAIR_BACKUP_INVALID", "workspace repair bundle changed during verification");
    return { digest: digest.digest("hex"), bytes: Number(before.size), identity: `${before.dev}:${before.ino}` };
  } finally { await handle.close(); }
}

export async function verifyIsolatedRepairBackup(backupRoot, backup) {
  if (!/^bundle-[A-Za-z0-9]{6}$/.test(backup?.token ?? "") || !SHA.test(backup.commit ?? ""))
    fail("REPAIR_BACKUP_INVALID", "workspace repair backup evidence is missing");
  const directory = path.join(backupRoot, backup.token);
  await canonicalDirectory(directory, "workspace repair backup directory");
  const observed = await hashRepairBundle(path.join(directory, "saved.bundle"));
  if (observed.digest !== backup.digest || observed.bytes !== backup.bytes || observed.identity !== backup.identity)
    fail("REPAIR_BACKUP_INVALID", "workspace repair backup no longer matches the recorded custody");
}

export async function backUpIsolatedWorktreeForRepair(proof, expectedHead, backupRoot, assertCurrent) {
  const checkout = await verifyRecordedCheckout(proof);
  if (checkout.head !== expectedHead || await unresolvedIsolatedWorktree(checkout))
    fail("REFRESH_CHANGED", "the retained checkout cannot be backed up for repair");
  const { stdout: visibility } = await isolatedGit(checkout.path, ["ls-files", "-v", "-z"], { maxBuffer: 8 * 1024 * 1024 });
  if (visibility.split("\0").some(entry => /^[a-zS] /.test(entry)))
    fail("REFRESH_UNSUPPORTED_PATH", "hidden index entries prevent a verified repair backup");
  await mkdir(backupRoot, { recursive: true, mode: 0o700 });
  await canonicalDirectory(backupRoot, "workspace repair backup root");
  const directory = await mkdtemp(path.join(backupRoot, "bundle-"));
  const indexFile = path.join(directory, "untracked-index");
  const bundle = path.join(directory, "saved.bundle");
  const ref = "refs/acp/workspace-repair/" + randomUUID();
  const identify = ["-c", "user.name=ACP workspace repair", "-c", "user.email=acp-repair@localhost"];
  const commitTree = (tree, ...parents) => git(checkout.path, [...identify, "commit-tree", tree,
    ...parents.flatMap(parent => ["-p", parent]), "-m", "ACP retained workspace repair"]);
  let commit, complete = false;
  try {
    await assertCurrent();
    // A stash-shaped snapshot keeps the current index and files in place.
    const tracked = await git(checkout.path, [...identify, "stash", "create", "ACP retained workspace repair"]);
    const { stdout: untracked } = await isolatedGit(checkout.path, ["ls-files", "--others", "--exclude-standard", "-z"],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
    commit = tracked || expectedHead;
    if (untracked.length) {
      await isolatedGit(checkout.path, ["--literal-pathspecs", "add", "--force",
        "--pathspec-from-file=-", "--pathspec-file-nul"], { indexFile, input: untracked });
      const untrackedTree = (await isolatedGit(checkout.path, ["write-tree"], { indexFile })).stdout.trim();
      const indexCommit = tracked ? await git(checkout.path, ["rev-parse", tracked + "^2"]) :
        await commitTree(await git(checkout.path, ["write-tree"]), expectedHead);
      const workTree = await git(checkout.path, ["rev-parse", commit + "^{tree}"]);
      commit = await commitTree(workTree, expectedHead, indexCommit, await commitTree(untrackedTree));
    }
    if (await git(checkout.path, ["rev-parse", "HEAD"]) !== expectedHead)
      fail("REFRESH_CHANGED", "the checkout moved during repair backup");
    // Exclude only the immutable creation baseline, never the writer's own commits.
    const baseline = proof.expectedScopedHead ?? proof.scopedHead ?? proof.baseHead;
    if (commit === baseline) return null;
    await git(checkout.path, ["update-ref", ref, commit, ""]);
    await git(checkout.path, ["bundle", "create", bundle, ref, "^" + baseline]);
    const refs = await git(checkout.path, ["bundle", "list-heads", bundle]);
    if (refs !== `${commit} ${ref}`) fail("REPAIR_BACKUP_INVALID", "workspace repair bundle has the wrong ref");
    await git(checkout.path, ["bundle", "verify", bundle]);
    const handle = await open(bundle, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
    if (commit !== expectedHead) await git(checkout.path, [...identify, "stash", "store", "-m", "ACP retained workspace repair", commit]);
    const backup = { token: path.basename(directory), commit, stash: commit === expectedHead ? null : commit,
      ...(await hashRepairBundle(bundle)) };
    for (const parent of [directory, backupRoot]) {
      const opened = await open(parent, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
      try { await opened.sync(); } finally { await opened.close(); }
    }
    complete = true;
    return backup;
  } finally {
    if (commit) await git(checkout.path, ["update-ref", "-d", ref, commit]).catch(() => {});
    await unlink(indexFile).catch(() => {});
    if (!complete) await rmdir(directory).catch(() => {}); // Preserve any bundle already written.
  }
}

async function directory(candidate, label) {
  let info;
  try { info = await lstat(candidate); } catch { fail("PATH_MISSING", `${label} is missing`); }
  if (!info.isDirectory() || info.isSymbolicLink()) fail("UNSAFE_PATH", `${label} must be a real directory`);
}

async function canonicalDirectory(candidate, label) {
  await directory(candidate, label);
  const canonical = await realpath(candidate);
  if (canonical !== candidate) fail("UNSAFE_PATH", `${label} must be canonical`);
  return canonical;
}

async function worktreesRoot(root, { create = false } = {}) {
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  await canonicalDirectory(root, "child-task root");
  const worktrees = path.join(root, "worktrees");
  if (create) await mkdir(worktrees, { recursive: true, mode: 0o700 });
  await canonicalDirectory(worktrees, "worktrees root");
  return worktrees;
}

async function pinnedSource(sourcePath, expectedHead) {
  await directory(sourcePath, "source checkout");
  const source = await realpath(sourcePath);
  if (source !== sourcePath) fail("SOURCE_IDENTITY", "source checkout path must be canonical");
  const [topLevel, head, symbolicHead] = await gitLinesWithHead(source, ["--show-toplevel"]);
  if (topLevel !== source) fail("SOURCE_IDENTITY", "source checkout must be the repository top level");
  if (!SHA.test(head) || head !== expectedHead) fail("SOURCE_IDENTITY", "source HEAD no longer matches the recorded base");
  if (!symbolicHead.startsWith("refs/heads/"))
    fail("DETACHED_SOURCE", "an isolated worktree requires a non-detached source HEAD");
  const branch = symbolicHead.slice("refs/heads/".length);
  // The clone checks out the recorded commit, never the source index or work
  // files. Concurrent staged, unstaged and untracked edits stay in the source.
  return { source, head, branch };
}

async function recordedSource(sourcePath, expectedHead, sourceBranch) {
  await directory(sourcePath, "recorded source checkout");
  const source = await realpath(sourcePath);
  const assertTopLevel = (topLevel) => {
    if (source !== sourcePath || topLevel !== source)
      fail("SOURCE_IDENTITY", "recorded source checkout identity is invalid");
  };
  if (source !== sourcePath) assertTopLevel(null);
  if (typeof sourceBranch !== "string" || !SOURCE_BRANCH.test(sourceBranch)) {
    fail("SOURCE_IDENTITY", "recorded source branch is invalid");
  }
  let topLevel, objectPath, sourceHead, descends;
  try {
    [topLevel, objectPath, sourceHead] = await gitLines(source, ["rev-parse", "--revs-only", "--show-toplevel",
      "--git-path", "objects", `refs/heads/${sourceBranch}^{commit}`, "--"], 3);
    // Peeling to ^{commit} proves the branch ref exists and resolves to a real
    // commit, so equal commit IDs need no merge-base subprocess.
    descends = topLevel === source && (expectedHead === sourceHead ||
      await gitIsAncestor(source, expectedHead, sourceHead));
  } catch (error) {
    // Name the specific failure: repository, then base commit, then branch.
    assertTopLevel(await git(source, ["rev-parse", "--show-toplevel"]));
    try { await isolatedGit(source, ["cat-file", "-e", `${expectedHead}^{commit}`]); }
    catch { fail("SOURCE_IDENTITY", "recorded source does not contain the recorded base commit"); }
    throw error;
  }
  assertTopLevel(topLevel);
  if (!descends) fail("SOURCE_IDENTITY", "recorded base is not an ancestor of the recorded source branch");
  return { source, sourceHead, objectPath: resolveGitPath(source, objectPath) };
}

async function verifyClone({ sourcePath, destination, expectedHead, branch, requireExactHead = true,
  sourceObjectPath = null }) {
  await directory(destination, "isolated worktree");
  const gitDir = path.join(destination, ".git");
  await directory(gitDir, "isolated worktree .git");
  // One Git process reports the clone's Git, object and ref directories with its
  // HEAD and branch. Each value is still resolved and checked where it is used.
  const [cloneGitDir, cloneObjectPath, cloneRefPath, head, symbolicHead] = await gitLinesWithHead(destination,
    ["--absolute-git-dir", "--git-path", "objects", "--git-path", "refs"]);
  const cloneObjectDirectory = resolveGitPath(destination, cloneObjectPath);
  const cloneRefDirectory = resolveGitPath(destination, cloneRefPath);
  const sourceObjects = await realpath(sourceObjectPath ?? await gitPath(sourcePath, "objects"));
  const cloneObjects = await realpath(path.join(cloneGitDir, "objects"));
  if (cloneGitDir !== gitDir || cloneObjects !== path.join(gitDir, "objects"))
    fail("REDIRECTED_OBJECTS", "isolated clone metadata or objects are redirected");
  if (sourceObjects === cloneObjects) fail("SHARED_OBJECTS", "isolated clone shares the source object database");
  const alternates = path.join(cloneObjects, "info", "alternates");
  if (await exists(alternates)) fail("ALTERNATES", "isolated clone has object alternates");
  if (requireExactHead ? head !== expectedHead :
      (head !== expectedHead && !await gitIsAncestor(destination, expectedHead, head))) {
    fail(requireExactHead ? "HEAD_MISMATCH" : "BASE_NOT_ANCESTOR",
      requireExactHead ? "isolated clone HEAD differs from the recorded source base" :
        "recorded source base is not an ancestor of the isolated clone HEAD");
  }
  if (symbolicHead !== `refs/heads/${branch}`) {
    fail("BRANCH_MISMATCH", "isolated clone branch differs from its recorded child branch");
  }
  const shared = await sharedRepositoryMode(destination);
  if (shared && !["false", "0"].includes(shared.toLowerCase())) {
    fail("SHARED_REPOSITORY", "isolated clone enables shared Git repository mode");
  }
  if (await realpath(cloneObjectDirectory) !== cloneObjects) fail("REDIRECTED_OBJECTS", "isolated clone redirects object writes");
  const refDirectory = cloneRefDirectory;
  const relativeRefs = path.relative(await realpath(gitDir), await realpath(refDirectory));
  if (relativeRefs === "" || relativeRefs.startsWith("..") || path.isAbsolute(relativeRefs)) {
    fail("REDIRECTED_REFS", "isolated clone redirects ref writes outside its own .git");
  }
  const cloneRoot = await realpath(destination);
  return Object.freeze({ path: cloneRoot, gitDir: await realpath(gitDir), objectDirectory: cloneObjects,
    refDirectory: await realpath(refDirectory), head, branch });
}

export async function inspectRecordedCheckoutParent({ rootDir, creatorChildId, worktreePath, rootIdentity, occupied = false }) {
  if (!CHILD_ID.test(creatorChildId ?? '') || !/^[0-9]+:[0-9]+$/u.test(rootIdentity ?? '')) return null;
  try {
    const parent = await worktreesRoot(rootDir);
    if (worktreePath !== path.join(parent, creatorChildId)) return null;
    const parentStat = await lstat(parent, { bigint: true });
    if (!parentStat.isDirectory() || rootIdentity.split(':')[0] !== String(parentStat.dev)) return null;
    try {
      const root = await lstat(worktreePath, { bigint: true });
      if (occupied && root.isDirectory() && `${root.dev}:${root.ino}` === rootIdentity)
        return `${parentStat.dev}:${parentStat.ino}`;
    } catch (error) {
      if (!occupied && error?.code === 'ENOENT') return `${parentStat.dev}:${parentStat.ino}`;
    }
    return null;
  } catch { return null; }
}

export async function createIsolatedWorktree({ rootDir, childId, sourcePath, baseHead, branch,
  expectedWorktreesIdentity = null, reconstructionSourceHead = null }) {
  const root = absolute(rootDir, "child-task root");
  if (typeof childId !== "string" || !CHILD_ID.test(childId)) fail("INVALID_INPUT", "childId is malformed");
  if (typeof baseHead !== "string" || !SHA.test(baseHead)) fail("INVALID_INPUT", "baseHead is malformed");
  if (typeof branch !== "string" || !BRANCH.test(branch)) fail("INVALID_INPUT", "child branch is malformed");
  const source = absolute(sourcePath, "source checkout");
  const worktrees = path.join(root, "worktrees");
  const destination = path.join(worktrees, childId);
  if (path.dirname(destination) !== worktrees) fail("PATH_ESCAPE", "child worktree escapes the worktrees subtree");
  if (reconstructionSourceHead !== null &&
      (expectedWorktreesIdentity === null || !SHA.test(reconstructionSourceHead))) {
    fail("INVALID_INPUT", "checkout reconstruction requires a verified source HEAD and worktrees parent");
  }
  const sourceState = await pinnedSource(source, reconstructionSourceHead ?? baseHead);
  if (sourceState.head !== baseHead && !await gitIsAncestor(source, baseHead, sourceState.head)) {
    fail("SOURCE_IDENTITY", "recorded base is not an ancestor of the authorized source HEAD");
  }
  const verifyParent = async () => {
    await worktreesRoot(root, { create: expectedWorktreesIdentity === null });
    if (expectedWorktreesIdentity !== null) {
      const info = await lstat(worktrees, { bigint: true });
      if (!info.isDirectory() || `${info.dev}:${info.ino}` !== expectedWorktreesIdentity)
        fail("WORKTREE_PARENT_CHANGED", "the verified worktrees parent changed");
    }
  };
  await verifyParent();
  let created = false, createdIdentity = null;
  try {
    try {
      // Reserving the final directory atomically makes every later byte under
      // it invocation-owned, including a partial clone left by a failed Git.
      await mkdir(destination, { mode: 0o700 });
      created = true;
      if (expectedWorktreesIdentity !== null) {
        const info = await lstat(destination, { bigint: true });
        createdIdentity = `${info.dev}:${info.ino}`;
      }
    } catch (error) {
      if (error?.code === "EEXIST") fail("PATH_COLLISION", "the isolated worktree path already exists");
      throw error;
    }
    // --no-local is essential: local clone optimisations can hard-link or
    // borrow objects. The file transport creates an independent object store.
    await isolatedGit(sourceState.source, ["clone", "--no-local", "--no-checkout", sourceState.source, destination]);
    await git(destination, ["checkout", "--force", "-B", branch, baseHead]);
    const clone = await verifyClone({ sourcePath: sourceState.source, destination, expectedHead: baseHead, branch });
    if (reconstructionSourceHead !== null &&
        (await pinnedSource(source, reconstructionSourceHead)).branch !== sourceState.branch) {
      fail("SOURCE_IDENTITY", "source branch changed during checkout reconstruction");
    }
    if (expectedWorktreesIdentity !== null) await verifyParent();
    const rootStat = await lstat(clone.path, { bigint: true });
    if (expectedWorktreesIdentity !== null && `${rootStat.dev}:${rootStat.ino}` !== createdIdentity)
      fail("PATH_COLLISION", "the newly reserved checkout changed during clone");
    const gitStat = await lstat(clone.gitDir, { bigint: true });
    const objectsStat = await lstat(clone.objectDirectory, { bigint: true });
    return Object.freeze({ sourcePath: sourceState.source, sourceBranch: sourceState.branch, baseHead,
      childId, branch, worktreePath: clone.path, gitDir: clone.gitDir,
      objectDirectory: clone.objectDirectory, refDirectory: clone.refDirectory,
      rootIdentity: `${rootStat.dev}:${rootStat.ino}`,
      gitIdentity: `${gitStat.dev}:${gitStat.ino}`,
      objectsIdentity: `${objectsStat.dev}:${objectsStat.ino}` });
  } catch (error) {
    // We only remove the path this invocation just created. An existing path is
    // rejected before this point and is never adopted or deleted.
    if (created) {
      if (expectedWorktreesIdentity !== null) {
        await verifyParent();
        const info = await lstat(destination, { bigint: true });
        if (`${info.dev}:${info.ino}` !== createdIdentity) throw error;
      }
      if (await worktreesRoot(root) !== worktrees) {
        fail("UNSAFE_PATH", "worktrees root changed before failed-clone cleanup");
      }
      await directory(destination, "failed isolated worktree");
      await rm(destination, { recursive: true, force: false });
    }
    throw error;
  }
}

export async function verifyRecordedIsolatedWorktree({ rootDir, childId, creatorChildId, sourcePath, sourceBranch,
  baseHead, branch, worktreePath, expectedRootIdentity = null, expectedGitIdentity = null,
  expectedObjectsIdentity = null, scopeKind = undefined, inspectRefreshMarker = false }) {
  // A scoped snapshot has independent history; the full-clone ancestry proof
  // can never accept it, so fail closed rather than mis-verify.
  if (scopeKind !== undefined) fail("SCOPED_VERIFIER_REQUIRED", "a scoped isolated checkout needs the scoped verifier");
  const root = absolute(rootDir, "child-task root");
  if (typeof childId !== "string" || !CHILD_ID.test(childId)) fail("INVALID_INPUT", "childId is malformed");
  if (creatorChildId !== undefined && creatorChildId !== null &&
      (typeof creatorChildId !== "string" || !CHILD_ID.test(creatorChildId))) {
    fail("INVALID_INPUT", "creatorChildId is malformed");
  }
  const ownerChildId = creatorChildId ?? childId;
  if (typeof baseHead !== "string" || !SHA.test(baseHead)) fail("INVALID_INPUT", "baseHead is malformed");
  if (typeof branch !== "string" || !BRANCH.test(branch)) fail("INVALID_INPUT", "child branch is malformed");
  if (ownerChildId !== childId && branch !== `acp/child/${ownerChildId}`) {
    fail("BRANCH_MISMATCH", "reused isolated clone branch differs from its creator child branch");
  }
  absolute(worktreePath, "recorded isolated worktree path");
  const worktrees = await worktreesRoot(root);
  const expected = path.join(worktrees, ownerChildId);
  if (path.resolve(worktreePath) !== expected) fail("PATH_MISMATCH", "recorded isolated worktree path is not its child-root path");
  const before = await lstat(expected, { bigint: true });
  if (expectedRootIdentity !== null && `${before.dev}:${before.ino}` !== expectedRootIdentity)
    fail("ROOT_IDENTITY_CHANGED", "recorded isolated checkout directory was replaced");
  if (!inspectRefreshMarker && await refreshPending(path.join(expected, ".git")))
    fail("REFRESH_PENDING", "an interrupted workspace refresh needs reconciliation before reuse");
  const { source, objectPath: sourceObjectPath } = await recordedSource(absolute(sourcePath, "source checkout"), baseHead, sourceBranch);
  const verified = await verifyClone({ sourcePath: source, sourceObjectPath, destination: expected,
    expectedHead: baseHead, branch, requireExactHead: false });
  if (verified.path !== expected || path.dirname(verified.path) !== worktrees) {
    fail("PATH_MISMATCH", "isolated worktree is not directly beneath its canonical worktrees root");
  }
  const after = await lstat(expected, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino)
    fail("ROOT_IDENTITY_CHANGED", "isolated checkout directory changed during verification");
  for (const [dir, identity] of [[verified.gitDir, expectedGitIdentity],
    [verified.objectDirectory, expectedObjectsIdentity]]) {
    if (identity !== null) {
      const info = await lstat(dir, { bigint: true });
      if (`${info.dev}:${info.ino}` !== identity)
        fail("GIT_IDENTITY_CHANGED", "recorded isolated checkout Git storage was replaced");
    }
  }
  return verified;
}

// --no-overwrite-ignore protects existing ignored files, but Git still creates
// new files inside an ignored directory that belongs to another repository.
// Refuse that before the merge. The walk reads metadata only, and a symlink
// ends it because Git will not write through an untracked link.
async function assertNoIncomingNestedRepository(root, head, targetHead, changed) {
  const present = async (candidate) => {
    try { return await lstat(candidate); }
    catch (error) { if (["ENOENT", "ENOTDIR"].includes(error?.code)) return null; throw error; }
  };
  const tree = (revision, ...names) => git(root, ["ls-tree", revision, "--", ...names.map(name => ":(literal)" + name)]);
  // Tracked files beside repository metadata do not make it this checkout's.
  // Git never tracks a ".git" entry, so only a gitlink at exactly this path
  // owns one, and then only while the revision leaves the path a gitlink or
  // drops it. A tracked bare fixture has its own metadata tracked, and any
  // untracked entry in that metadata is somebody's local repository state.
  const ownedRepository = async (prefix, name, hasGitEntry) => {
    if (hasGitEntry) return name === prefix && /^160000 /.test(await tree(head, prefix)) &&
      /^(160000 |$)/.test(await tree(targetHead, prefix));
    const metadata = ["HEAD", "objects", "refs"].map(entry => `${prefix}/${entry}`);
    if ((await tree(head, ...metadata)).split("\n").filter(Boolean).length !== metadata.length) return false;
    return await git(root, ["ls-files", "--others", "--directory", "--no-empty-directory", "--",
      ...[...metadata, `${prefix}/packed-refs`].map(entry => ":(literal)" + entry)]) === "";
  };
  const refuse = () => fail("REFRESH_NESTED_REPOSITORY", "the project revision would change a path inside a separate Git repository");
  const walkable = new Map(), gitlinks = new Set();
  for (const name of changed) {
    const parts = name.split("/").filter(Boolean);
    for (let length = 1; length <= parts.length; length++) {
      const prefix = parts.slice(0, length).join("/");
      if (!walkable.has(prefix)) {
        const directory = path.join(root, prefix);
        const isDirectory = (await present(directory))?.isDirectory() === true;
        if (isDirectory) {
          const entries = await Promise.all([".git", "HEAD", "objects", "refs"].map(entry => present(path.join(directory, entry))));
          const repository = entries[0] !== null ||
            (entries[1] !== null && entries[2]?.isDirectory() && entries[3]?.isDirectory());
          if (repository && !await ownedRepository(prefix, name, entries[0] !== null)) refuse();
          if (entries[0] !== null) gitlinks.add(prefix);
        }
        walkable.set(prefix, isDirectory);
      }
      if (!walkable.get(prefix)) break;
      // The gitlink itself was accepted; a later path below it is not.
      if (gitlinks.has(prefix) && name !== prefix) refuse();
    }
  }
}

// Refresh an idle, host-owned checkout without changing its path or provider
// session. Tracked edits are temporarily stashed only after both the index and
// working copies are proved identical to the destination commit. Untracked
// files are stashed only if they already match the destination; all other
// untracked and ignored files are left in place. A durable marker fences an
// interrupted operation until its retained Git stash is reconciled.
export async function refreshRecordedIsolatedWorktree({ rootDir, childId, creatorChildId, sourcePath, sourceBranch,
  baseHead, branch, worktreePath, rootIdentity, gitIdentity, objectsIdentity, targetHead: sourceHead,
  assertCurrent = () => {}, recordRefresh = async () => {}, refreshId = null,
  projectFolder, relativePath, subtreeOid, scopedHead, scopeKind, scopedRefresh = null }) {
  const scoped = scopeKind === "scoped-isolated";
  if (!scoped && (projectFolder !== undefined || relativePath !== undefined ||
      subtreeOid !== undefined || scopedHead !== undefined || scopeKind !== undefined)) {
    fail("SCOPED_REFRESH_UNSUPPORTED", "refresh of a scoped isolated worktree is explicitly unsupported; there is no fallback to the ordinary full clone");
  }
  if (typeof sourceHead !== "string" || !SHA.test(sourceHead) || typeof assertCurrent !== "function" ||
      typeof recordRefresh !== "function")
    fail("INVALID_INPUT", "workspace refresh requires an exact source commit and current authority");
  const args = { rootDir, childId, creatorChildId, sourcePath, sourceBranch, baseHead, branch, worktreePath,
    expectedRootIdentity: rootIdentity, expectedGitIdentity: gitIdentity, expectedObjectsIdentity: objectsIdentity };
  if (![rootIdentity, gitIdentity, objectsIdentity].every(value => typeof value === "string" && /^[0-9]+:[0-9]+$/.test(value)))
    fail("ROOT_IDENTITY_MISSING", "workspace refresh requires the recorded checkout identities");
  if (scoped) Object.assign(args, { scopeKind, projectFolder, scopedHead, subtreeOid, scopedRefresh });
  const verified = await verifyRecordedCheckout(args);
  const verifySource = async () => {
    const source = await pinnedSource(absolute(sourcePath, "source checkout"), sourceHead);
    if (source.branch !== sourceBranch || (baseHead !== sourceHead && !await gitIsAncestor(source.source, baseHead, sourceHead)))
      fail("SOURCE_IDENTITY", "the selected source no longer descends from the recorded baseline");
    return source;
  };
  const source = await verifySource();
  await assertCurrent();
  let checkpoint = null;
  if (scoped) checkpoint = await prepareScopedRefresh(args, verified, source, assertCurrent);
  const targetHead = checkpoint?.head ?? sourceHead;
  const record = () => recordRefresh({ previousHead: verified.head, head: targetHead,
    ...(checkpoint === null ? {} : { scopedRefresh: checkpoint }) });
  // Fetch only the exact local commit. The scoped import above copies only
  // tree and blob objects belonging to the approved folder.
  if (!scoped && verified.head !== targetHead)
    await git(verified.path, ["fetch", "--no-tags", "--no-write-fetch-head", source.source, targetHead]);
  const conflict = (code, message) => {
    const error = new Error(message);
    Object.assign(error, { code, repairTarget: targetHead, scopedRefresh: checkpoint });
    throw error;
  };
  if (await unresolvedIsolatedWorktree(verified))
    conflict("REFRESH_CONFLICT", "the checkout has an unfinished Git operation or unresolved index entries");
  if (targetHead === verified.head || await gitIsAncestor(verified.path, targetHead, verified.head)) {
    await verifySource();
    await assertCurrent();
    await record();
    return Object.freeze({ head: verified.head, rootIdentity, changed: false });
  }
  if (!await gitIsAncestor(verified.path, verified.head, targetHead))
    conflict("REFRESH_NOT_FAST_FORWARD", "the new project revision does not descend from this workspace");

  const snapshot = async (paths = []) => {
    const options = { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 };
    const scope = paths.length ? ["--", ...paths.map(name => ":(literal)" + name)] : [];
    const status = (await isolatedGit(verified.path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", ...scope], options)).stdout;
    const work = (await isolatedGit(verified.path, ["diff", "--binary", "--no-ext-diff", "HEAD", ...scope], options)).stdout;
    const index = (await isolatedGit(verified.path, ["diff", "--cached", "--binary", "--no-ext-diff", "HEAD", ...scope], options)).stdout;
    return { status, work, index };
  };
  const before = await snapshot();
  const decoded = before.status.toString("utf8");
  if (!Buffer.from(decoded).equals(before.status)) fail("REFRESH_UNSUPPORTED_PATH", "workspace paths must be valid UTF-8");
  const tracked = [], untracked = [];
  for (const entry of decoded.split("\0").filter(Boolean)) {
    if (entry.length < 4 || entry[2] !== " ") fail("REFRESH_UNSUPPORTED_PATH", "workspace status is not supported");
    const code = entry.slice(0, 2), name = entry.slice(3);
    if (code === "??") { untracked.push(name); continue; }
    if (/[RCU]/.test(code) || !name || tracked.length >= 1024)
      fail("REFRESH_UNMERGED_CHANGES", "rename, copy, conflict or oversized changes need reconciliation");
    tracked.push({ name, staged: code[0] !== " " });
  }
  if (tracked.length) {
    const index = (await isolatedGit(verified.path, ["ls-files", "--stage", "-z", "--",
      ...tracked.map(entry => ":(literal)" + entry.name)], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 })).stdout;
    if (index.toString("utf8").split("\0").some(entry => entry.startsWith("160000 ")))
      fail("REFRESH_UNMERGED_CHANGES", "modified submodules require separate reconciliation");
    for (const commit of [verified.head, targetHead]) {
      const tree = (await isolatedGit(verified.path, ["ls-tree", "-z", commit, "--",
        ...tracked.map(entry => ":(literal)" + entry.name)], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 })).stdout;
      if (tree.toString("utf8").split("\0").some(entry => entry.startsWith("160000 ")))
        fail("REFRESH_UNMERGED_CHANGES", "modified submodules require separate reconciliation");
    }
  }
  const equalToTarget = async (flags, paths) => {
    if (!paths.length) return true;
    try {
      await isolatedGit(verified.path, ["diff", "--quiet", "--no-ext-diff", ...flags, targetHead, "--",
        ...paths.map(name => ":(literal)" + name)]);
      return true;
    } catch (error) {
      if (error?.code === 1) return false;
      fail("GIT_FAILED", "could not compare workspace edits with the project revision");
    }
  };
  const commitEqualsTarget = async (commit, paths) => {
    if (!paths.length) return true;
    try {
      await isolatedGit(verified.path, ["diff", "--quiet", "--no-ext-diff", commit, targetHead, "--",
        ...paths.map(name => ":(literal)" + name)]);
      return true;
    } catch (error) {
      if (error?.code === 1) return false;
      fail("GIT_FAILED", "could not verify the workspace backup against the project revision");
    }
  };
  // A detected rename lists only its destination, but the merge removes the
  // source as well.
  const changed = (await isolatedGit(verified.path, ["diff", "--no-renames", "--name-only", "-z", verified.head, targetHead],
    { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 })).stdout.toString("utf8").split("\0");
  const changedPaths = new Set(changed);
  await assertNoIncomingNestedRepository(verified.path, verified.head, targetHead, changed);
  // Git can keep edits to paths untouched by the incoming commit. Only
  // overlapping edits need proof that their exact content landed upstream.
  const touching = name => changed.some(incoming => incoming &&
    (incoming === name || incoming.startsWith(name + "/") || name.startsWith(incoming + "/")));
  const integratedTracked = tracked.filter(entry => touching(entry.name));
  const preservedPaths = tracked.filter(entry => !touching(entry.name)).map(entry => entry.name);
  const keptBefore = preservedPaths.length ? await snapshot(preservedPaths) : null;
  if (!await equalToTarget([], integratedTracked.map(entry => entry.name)) ||
      !await equalToTarget(["--cached"], integratedTracked.filter(entry => entry.staged).map(entry => entry.name)))
    conflict("REFRESH_UNMERGED_CHANGES", "workspace edits overlap the selected project revision and need reconciliation");
  // Only new files that collide with the incoming revision require attention.
  // Compare object IDs and modes; unrelated untracked files stay in place.
  const candidates = untracked.filter(name => changedPaths.has(name));
  if (candidates.length > 1024) fail("REFRESH_UNMERGED_CHANGES", "too many untracked collisions need reconciliation");
  const integratedUntracked = [];
  if (candidates.length) {
    const entries = (await isolatedGit(verified.path, ["ls-tree", "-z", targetHead, "--",
      ...candidates.map(name => ":(literal)" + name)], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 })).stdout;
    const byName = new Map();
    for (const item of entries.toString("utf8").split("\0").filter(Boolean)) {
      const tab = item.indexOf("\t"), header = item.slice(0, tab).split(" ");
      if (tab < 0 || header.length !== 3 || header[1] !== "blob" || !SHA.test(header[2])) continue;
      byName.set(item.slice(tab + 1), { mode: header[0], object: header[2] });
    }
    for (const name of candidates) {
      const expected = byName.get(name);
      if (!expected) continue;
      const filename = path.join(verified.path, name), info = await lstat(filename);
      let object = null;
      if (info.isFile() && !info.isSymbolicLink() &&
          ((expected.mode === "100755") === !!(info.mode & 0o111)) &&
          (expected.mode === "100644" || expected.mode === "100755")) {
        object = await git(verified.path, ["hash-object", "--no-filters", "--", name]);
      } else if (info.isSymbolicLink() && expected.mode === "120000") {
        const link = await readlink(filename, { encoding: "buffer" });
        object = createHash(expected.object.length === 64 ? "sha256" : "sha1")
          .update(`blob ${link.length}\0`).update(link).digest("hex");
      }
      if (object === expected.object) integratedUntracked.push({ name, object: expected.object });
    }
  }
  const same = (a, b) => a.status.equals(b.status) && a.work.equals(b.work) && a.index.equals(b.index);
  if (!same(before, await snapshot())) fail("REFRESH_CHANGED", "the workspace changed during refresh preparation");
  await verifySource();
  await assertCurrent();
  const marker = path.join(verified.gitDir, REFRESH_MARKER);
  const backupName = "ACP workspace refresh " + randomUUID();
  let priorStash = null;
  try { priorStash = (await isolatedGit(verified.path, ["rev-parse", "--quiet", "--verify", "refs/stash"])).stdout.trim(); }
  catch (error) { if (error?.code !== 1) fail("GIT_FAILED", "could not inspect existing workspace backups"); }
  let handle;
  try {
    handle = await open(marker, "wx", 0o600);
    await handle.writeFile(JSON.stringify({ schema: 1, refreshId, previousHead: verified.head, targetHead, backupName, priorStash }));
    await handle.sync();
  } catch (error) {
    if (error?.code === "EEXIST") fail("REFRESH_PENDING", "another workspace refresh needs reconciliation");
    if (handle) fail("REFRESH_UNCERTAIN", "workspace refresh safety marker could not be prepared");
    throw error;
  } finally { await handle?.close(); }
  let saved = null, finished = false;
  try {
    if (integratedTracked.length || integratedUntracked.length) {
      await git(verified.path, ["-c", "user.name=ACP workspace refresh", "-c", "user.email=acp-refresh@localhost",
        "stash", "push", ...(integratedUntracked.length ? ["--include-untracked"] : []), "--message", backupName,
        "--", ...[...integratedTracked, ...integratedUntracked].map(entry => ":(literal)" + entry.name)]);
      const created = await git(verified.path, ["rev-parse", "--verify", "refs/stash"]);
      if (!SHA.test(created) || created === priorStash)
        fail("REFRESH_UNCERTAIN", "workspace backup could not be verified");
      saved = created;
      if (!await commitEqualsTarget(saved, integratedTracked.map(entry => entry.name)) ||
          !await commitEqualsTarget(`${saved}^2`, integratedTracked.filter(entry => entry.staged).map(entry => entry.name)))
        fail("REFRESH_CHANGED", "tracked workspace files changed during refresh preparation");
      for (const entry of integratedUntracked) {
        if (await git(verified.path, ["rev-parse", "--verify", `${saved}^3:${entry.name}`]) !== entry.object)
          fail("REFRESH_CHANGED", "an untracked file changed during workspace refresh preparation");
      }
    }
    await verifySource();
    await assertCurrent();
    try { await isolatedGit(verified.path, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", targetHead]); }
    catch (error) {
      if (error?.code === 1 && /would be overwritten|not uptodate|not up to date|cannot merge/i.test(error.stderr ?? ""))
        conflict("REFRESH_CONFLICT", "the project revision conflicts with local or untracked workspace files");
      fail("REFRESH_GIT_FAILED", "Git refused the workspace fast-forward");
    }
    const after = scoped ? await verifyScopedClone({ sourcePath: source.source, destination: verified.path,
      expectedScopedHead: scopedHead, expectedBranch: branch, subtreeOid, allowDescendants: true }) :
      await verifyClone({ sourcePath: source.source, destination: verified.path, expectedHead: targetHead, branch });
    if (after.head !== targetHead) fail("REFRESH_UNCERTAIN", "workspace HEAD changed during refresh");
    for (const [directory, expected] of [[after.path, rootIdentity], [after.gitDir, gitIdentity], [after.objectDirectory, objectsIdentity]]) {
      const info = await lstat(directory, { bigint: true });
      if (`${info.dev}:${info.ino}` !== expected) fail("REFRESH_UNCERTAIN", "workspace identity changed during refresh");
    }
    if (!await equalToTarget([], integratedTracked.map(entry => entry.name)) ||
        !await equalToTarget(["--cached"], integratedTracked.filter(entry => entry.staged).map(entry => entry.name)) ||
        (keptBefore && !same(keptBefore, await snapshot(preservedPaths))))
      fail("REFRESH_UNCERTAIN", "workspace contents changed during refresh; the backup was retained");
    // Keep the marker until the host has durably recorded the new inventory
    // baseline. A crash or failed record must not expose an ambiguous refresh.
    await record();
    // Keep the Git backup. Its blobs are already in the fetched object store,
    // and retaining it avoids racing an unrelated stash created by the agent.
    finished = true;
    return Object.freeze({ previousHead: verified.head, head: targetHead, rootIdentity, changed: true,
      backupRetained: saved !== null });
  } catch (error) {
    let restored = false;
    try {
      if (await git(verified.path, ["rev-parse", "--verify", "HEAD"]) === verified.head) {
        if (saved) await git(verified.path, ["stash", "apply", "--index", saved]);
        restored = same(before, await snapshot());
      }
    } catch { restored = false; }
    if (!restored) fail("REFRESH_UNCERTAIN", "workspace refresh was interrupted; the retained backup needs reconciliation");
    finished = true;
    throw error;
  } finally {
    if (finished) {
      try { await unlink(marker); }
      catch { fail("REFRESH_UNCERTAIN", "workspace refresh finished but its safety marker could not be removed"); }
    }
  }
}

export async function reuseRecordedIsolatedWorktree({ rootDir, childId, creatorChildId, reusedFromChildId, resumeSameChild = false,
  ownerEpoch, sourcePath, sourceBranch, baseHead, branch, worktreePath, rootIdentity, gitIdentity, objectsIdentity,
  projectFolder, relativePath, subtreeOid, scopedHead, scopeKind }) {
  const scoped = isScopedRecord({ scopeKind, projectFolder, relativePath, subtreeOid, scopedHead });
  if (scoped && (scopeKind !== "scoped-isolated" || !resumeSameChild || !projectFolder || !subtreeOid || !scopedHead))
    fail("SCOPED_REUSE_UNSUPPORTED", "a scoped checkout can only reopen the exact recorded child and folder");
  if (typeof childId !== "string" || !CHILD_ID.test(childId)) fail("INVALID_INPUT", "childId is malformed");
  if (typeof creatorChildId !== "string" || !CHILD_ID.test(creatorChildId)) {
    fail("INVALID_INPUT", "creatorChildId is malformed");
  }
  if (typeof reusedFromChildId !== "string" || !CHILD_ID.test(reusedFromChildId) ||
      (reusedFromChildId === childId && resumeSameChild !== true) ||
      (resumeSameChild === true && reusedFromChildId !== childId)) {
    fail("INVALID_INPUT", "reusedFromChildId is malformed");
  }
  if (!Number.isSafeInteger(ownerEpoch) || ownerEpoch < 2) {
    fail("INVALID_INPUT", "reused isolated worktree requires ownerEpoch >= 2");
  }
  if (![rootIdentity, gitIdentity, objectsIdentity].every((v) => typeof v === "string" && /^[0-9]+:[0-9]+$/.test(v)))
    fail("ROOT_IDENTITY_MISSING", "reusing a checkout requires its creation-time directory and Git identities");
  const verified = await verifyRecordedCheckout({
    rootDir, childId, creatorChildId, sourcePath, sourceBranch, baseHead, branch, worktreePath,
    expectedRootIdentity: rootIdentity, expectedGitIdentity: gitIdentity, expectedObjectsIdentity: objectsIdentity,
    ...(scoped ? { scopeKind, projectFolder, subtreeOid, scopedHead } : {}),
  });
  return Object.freeze({
    sourcePath: absolute(sourcePath, "source checkout"),
    sourceBranch,
    baseHead,
    childId,
    creatorChildId,
    reusedFromChildId,
    ownerEpoch,
    rootIdentity,
    gitIdentity,
    objectsIdentity,
    branch,
    worktreePath: verified.path,
    gitDir: verified.gitDir,
    objectDirectory: verified.objectDirectory,
    ...(scoped ? { scopeKind, projectFolder, subtreeOid, scopedHead } : {}),
    refDirectory: verified.refDirectory,
    head: verified.head,
  });
}

export async function removeCreatedIsolatedWorktree(created, { rootDir } = {}) {
  if (created === null || typeof created !== "object" || Array.isArray(created)) {
    fail("INVALID_INPUT", "created isolated worktree receipt is required");
  }
  const verifyCreated = created.scopeKind === "scoped-isolated" ? verifyRecordedScopedIsolatedWorktree : verifyRecordedIsolatedWorktree;
  const verified = await verifyCreated({ rootDir, childId: created.childId,
    sourcePath: created.sourcePath, sourceBranch: created.sourceBranch,
    baseHead: created.baseHead, branch: created.branch,
    worktreePath: created.worktreePath, expectedRootIdentity: created.rootIdentity ?? null,
    expectedGitIdentity: created.gitIdentity ?? null, expectedObjectsIdentity: created.objectsIdentity ?? null,
    ...(created.scopeKind === "scoped-isolated" ? { projectFolder: created.projectFolder ?? null,
      expectedScopedHead: created.scopedHead ?? null, expectedSubtreeOid: created.subtreeOid ?? null } : {}) });
  await rm(verified.path, { recursive: true, force: false });
  return Object.freeze({ removed: verified.path });
}

export async function removeRecordedIsolatedWorktree(record, { rootDir } = {}) {
  if (record?.targetMode !== "isolated-worktree" || record?.worktree?.cleanupEligible !== true) {
    fail("CLEANUP_UNAUTHORIZED", "only a cleanup-eligible isolated-worktree record authorizes removal");
  }
  if (record?.worktree?.reusedByChildId !== undefined) {
    fail("CLEANUP_UNAUTHORIZED", "a worktree transferred to a successor child cannot be removed through the former child");
  }
  // A successor record is an alias of the creator's directory. Until removal
  // has a ledger-bound current-owner check, never delete through that alias.
  if (record.worktree.creatorChildId != null && record.worktree.creatorChildId !== record.childId) {
    fail("CLEANUP_UNAUTHORIZED", "a reused checkout cannot be removed through a successor alias");
  }
  const scopedRecord = record.worktree.scopeKind === "scoped-isolated";
  const verifyRecord = scopedRecord ? verifyRecordedScopedIsolatedWorktree : verifyRecordedIsolatedWorktree;
  const verified = await verifyRecord({ rootDir, childId: record.childId,
    ...(scopedRecord ? { projectFolder: record.worktree.projectFolder ?? null,
      expectedScopedHead: record.worktree.scopedHead ?? null, expectedSubtreeOid: record.worktree.subtreeOid ?? null } : {}),
    creatorChildId: record.worktree.creatorChildId,
    sourcePath: record.worktree.sourcePath, sourceBranch: record.worktree.sourceBranch,
    baseHead: record.worktree.baseHead,
    branch: record.worktree.branch, worktreePath: record.worktree.path,
    expectedRootIdentity: record.worktree.rootIdentity ?? null,
    expectedGitIdentity: record.worktree.gitIdentity ?? null,
    expectedObjectsIdentity: record.worktree.objectsIdentity ?? null });
  await rm(verified.path, { recursive: true, force: false });
  return Object.freeze({ removed: verified.path });
}

const DEFAULT_MIGRATION_LIMITS = Object.freeze({
  maxFiles: 512,
  maxFileBytes: 8 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
});
const IDENTITY_RE = /^[0-9]+:[0-9]+$/u;
const GIT_IN_PROGRESS_MARKERS = Object.freeze([
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
]);

function splitZBuffer(buffer) {
  const items = [];
  let start = 0;
  while (start < buffer.length) {
    const end = buffer.indexOf(0, start);
    if (end === -1) {
      if (start < buffer.length) items.push(buffer.subarray(start).toString("utf8"));
      break;
    }
    if (end > start) items.push(buffer.subarray(start, end).toString("utf8"));
    start = end + 1;
  }
  return items;
}

function safeMigrationPath(rel) {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 512) return false;
  if (rel.includes("\\") || rel.includes("\0") || rel.includes("\r") || rel.includes("\n")) return false;
  if (path.posix.isAbsolute(rel)) return false;
  return rel.split("/").every((part) => part.length > 0 && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function pathInWriteScope(rel, prefixes) {
  if (!Array.isArray(prefixes) || prefixes.length === 0) return false;
  for (const raw of prefixes) {
    if (raw === ".") return true;
    const prefix = String(raw).replace(/^\.\//, "").replace(/\/+$/, "");
    if (!prefix || prefix === ".") return true;
    if (rel === prefix || rel.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function gitBlobOid(bytes, oidHexLength) {
  const algorithm = oidHexLength === 64 ? "sha256" : "sha1";
  return createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function sha256Buffer(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sameTreeEntry(left, right) {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return left.mode === right.mode && left.type === right.type && left.oid === right.oid;
}

function desiredMatchesTreeEntry(desired, treeEntry) {
  if (desired.kind === "missing") return !treeEntry;
  return Boolean(treeEntry && treeEntry.type === "blob" && desired.mode === treeEntry.mode && desired.blobOid === treeEntry.oid);
}

async function assertDirIdentity(candidate, expectedIdentity, label) {
  const canonical = await canonicalDirectory(candidate, label);
  const info = await lstat(canonical, { bigint: true });
  const observed = `${info.dev}:${info.ino}`;
  if (expectedIdentity !== null && expectedIdentity !== undefined && observed !== expectedIdentity) {
    fail("WORKTREE_IDENTITY_CHANGED", `${label} identity mismatch`);
  }
  return { path: canonical, identity: observed };
}

async function inspectMigrationCheckoutRepo({ worktreePath, expectedRootIdentity, expectedGitIdentity, expectedObjectsIdentity, sourcePath, label }) {
  const root = await assertDirIdentity(worktreePath, expectedRootIdentity, label);
  const gitDir = await assertDirIdentity(path.join(root.path, ".git"), expectedGitIdentity, `${label} .git`);
  const objectsDir = await assertDirIdentity(path.join(gitDir.path, "objects"), expectedObjectsIdentity, `${label} objects`);
  if (await refreshPending(gitDir.path)) {
    fail("REFRESH_PENDING", `an interrupted workspace refresh on ${label} needs reconciliation`);
  }
  const [reportedGitDir, reportedObjectPath, reportedRefPath] = await gitLines(root.path,
    ["rev-parse", "--absolute-git-dir", "--git-path", "objects", "--git-path", "refs"], 3);
  const cloneObjects = await realpath(resolveGitPath(root.path, reportedObjectPath));
  const sourceObjects = await realpath(await gitPath(sourcePath, "objects"));
  if (await realpath(reportedGitDir) !== gitDir.path || cloneObjects !== objectsDir.path) {
    fail("REDIRECTED_OBJECTS", `${label} metadata or objects are redirected`);
  }
  if (sourceObjects === cloneObjects) fail("SHARED_OBJECTS", `${label} shares the source object database`);
  if (await exists(path.join(cloneObjects, "info", "alternates"))) {
    fail("ALTERNATES", `${label} has object alternates`);
  }
  const shared = await gitOptional(root.path, ["config", "--get", "core.sharedRepository"]);
  if (shared && !["false", "0"].includes(shared.toLowerCase())) {
    fail("SHARED_REPOSITORY", `${label} enables shared Git repository mode`);
  }
  const refDirectory = resolveGitPath(root.path, reportedRefPath);
  const relativeRefs = path.relative(gitDir.path, await realpath(refDirectory));
  if (relativeRefs === "" || relativeRefs.startsWith("..") || path.isAbsolute(relativeRefs)) {
    fail("REDIRECTED_REFS", `${label} redirects ref writes outside its own .git`);
  }
  const head = await git(root.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (!SHA.test(head)) fail("GIT_FAILED", `${label} HEAD is invalid`);
  return Object.freeze({ path: root.path, gitDir: gitDir.path, objectsDir: objectsDir.path, head,
    rootIdentity: root.identity, gitIdentity: gitDir.identity, objectsIdentity: objectsDir.identity });
}

async function lsTreeMap(cwd, rev) {
  const { stdout } = await isolatedGit(cwd, ["ls-tree", "-r", "-z", rev], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
  const records = splitZBuffer(stdout);
  const map = new Map();
  for (const record of records) {
    const tab = record.indexOf("\t");
    if (tab === -1) fail("GIT_FAILED", "Git returned a malformed ls-tree record");
    const meta = record.slice(0, tab).split(" ");
    if (meta.length !== 3) fail("GIT_FAILED", "Git returned malformed ls-tree metadata");
    const [mode, type, oid] = meta;
    const rel = record.slice(tab + 1);
    map.set(rel, Object.freeze({ mode, type, oid }));
  }
  return map;
}

async function indexStageEntriesMap(cwd) {
  const { stdout } = await isolatedGit(cwd, ["ls-files", "-s", "-z"], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
  const records = splitZBuffer(stdout);
  const map = new Map();
  for (const record of records) {
    const tab = record.indexOf("\t");
    if (tab === -1) fail("GIT_FAILED", "Git returned a malformed ls-files record");
    const meta = record.slice(0, tab).split(" ");
    if (meta.length !== 3) fail("GIT_FAILED", "Git returned malformed ls-files metadata");
    const [mode, oid, stage] = meta;
    const rel = record.slice(tab + 1);
    const list = map.get(rel) ?? [];
    list.push({ mode, oid, stage });
    map.set(rel, list);
  }
  return map;
}

async function readOpenedFdBounded(handle, maxBytes, rel) {
  const info = await handle.stat({ bigint: true });
  if (!info.isFile()) fail("MIGRATION_UNSUPPORTED_ENTRY", `Non-regular file cannot be migrated: ${rel}`);
  if (info.size > BigInt(maxBytes)) fail("MIGRATION_LIMIT_EXCEEDED", `File exceeds migration size limit: ${rel}`);
  const expected = Number(info.size);
  const bytes = Buffer.alloc(expected);
  let offset = 0;
  while (offset < expected) {
    const { bytesRead } = await handle.read(bytes, offset, expected - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  const extra = Buffer.alloc(1);
  const tail = await handle.read(extra, 0, 1, offset);
  if (offset !== expected || tail.bytesRead !== 0) {
    fail("MIGRATION_SOURCE_CHANGED", `File changed while reading during migration: ${rel}`);
  }
  return { bytes, info };
}

async function inspectOldEntryAnchored(rootHandle, rel, { baseEntry, oidHexLength, maxFileBytes }) {
  const parts = rel.split("/");
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC;
  let parent = rootHandle;
  const held = [];
  try {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const last = i === parts.length - 1;
      const fdTarget = `/proc/self/fd/${parent.fd}/${part}`;
      let info;
      try {
        info = await lstat(fdTarget, { bigint: true });
      } catch (error) {
        if (error?.code === "ENOENT") return { kind: "missing", identity: null };
        throw error;
      }
      if (info.isSymbolicLink()) {
        fail("MIGRATION_UNSUPPORTED_ENTRY", `Symbolic links cannot be migrated: ${rel}`);
      }
      if (!last) {
        if (!info.isDirectory()) return { kind: "missing", identity: null };
        const dirHandle = await open(fdTarget, flags | fsConstants.O_DIRECTORY);
        const openedDir = await dirHandle.stat({ bigint: true });
        if (openedDir.dev !== info.dev || openedDir.ino !== info.ino || !openedDir.isDirectory()) {
          await dirHandle.close();
          fail("MIGRATION_SOURCE_CHANGED", `Directory changed during migration inspection: ${rel}`);
        }
        held.push(dirHandle);
        parent = dirHandle;
        continue;
      }
      if (info.isDirectory()) {
        if (baseEntry !== null) return { kind: "missing", identity: null };
        fail("MIGRATION_UNSUPPORTED_ENTRY", `Directory entry cannot be migrated directly: ${rel}`);
      }
      if (!info.isFile()) {
        fail("MIGRATION_UNSUPPORTED_ENTRY", `Special file cannot be migrated: ${rel}`);
      }
      const fileHandle = await open(fdTarget, flags | fsConstants.O_NONBLOCK);
      try {
        const { bytes, info: openedInfo } = await readOpenedFdBounded(fileHandle, maxFileBytes, rel);
        if (openedInfo.dev !== info.dev || openedInfo.ino !== info.ino) {
          fail("MIGRATION_SOURCE_CHANGED", `File identity changed during read: ${rel}`);
        }
        const mode = (openedInfo.mode & 0o111n) !== 0n ? "100755" : "100644";
        return {
          kind: "file",
          mode,
          bytes,
          size: bytes.length,
          sha256: sha256Buffer(bytes),
          blobOid: gitBlobOid(bytes, oidHexLength),
          identity: `${openedInfo.dev}:${openedInfo.ino}`,
        };
      } finally {
        await fileHandle.close();
      }
    }
  } finally {
    for (const h of held.reverse()) await h.close().catch(() => {});
  }
  return { kind: "missing", identity: null };
}

async function openExistingDirChain(rootHandle, parts) {
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC | fsConstants.O_DIRECTORY;
  let parent = rootHandle;
  const held = [];
  try {
    for (const part of parts) {
      const target = `/proc/self/fd/${parent.fd}/${part}`;
      const next = await open(target, flags);
      held.push(next);
      parent = next;
    }
    return held;
  } catch (error) {
    for (const h of held.reverse()) await h.close().catch(() => {});
    throw error;
  }
}

async function ensureFreshSubdir(parentHandle, name) {
  const dirTarget = `/proc/self/fd/${parentHandle.fd}/${name}`;
  try {
    await mkdir(dirTarget, { mode: 0o755 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  try {
    return await open(dirTarget, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC);
  } catch (error) {
    if (["ELOOP", "ENOTDIR"].includes(error?.code)) {
      fail("MIGRATION_PATH_CONFLICT", `Target parent component is not a safe directory: ${name}`);
    }
    throw error;
  }
}

async function deleteFreshAnchored(rootHandle, rel) {
  const parts = rel.split("/");
  let held = [];
  try {
    held = await openExistingDirChain(rootHandle, parts.slice(0, -1));
    const parent = held.length > 0 ? held.at(-1) : rootHandle;
    const leaf = parts.at(-1);
    const leafTarget = `/proc/self/fd/${parent.fd}/${leaf}`;
    let info;
    try {
      info = await lstat(leafTarget, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (info.isSymbolicLink() || info.isDirectory()) {
      fail("MIGRATION_PATH_CONFLICT", `Fresh checkout contains non-file entry at delete target: ${rel}`);
    }
    await unlink(leafTarget);
    for (let i = held.length - 1; i >= 0; i--) {
      const ancestorParent = i === 0 ? rootHandle : held[i - 1];
      const dirName = parts[i];
      await held[i].close().catch(() => {});
      held[i] = null;
      try {
        await rmdir(`/proc/self/fd/${ancestorParent.fd}/${dirName}`);
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error?.code)) throw error;
        break;
      }
    }
  } finally {
    for (const h of held.reverse()) {
      if (h) await h.close().catch(() => {});
    }
  }
}

async function writeFreshFileAtomic(rootHandle, op) {
  const parts = op.rel.split("/");
  const held = [];
  let parent = rootHandle;
  let tempTarget = null;
  try {
    for (const part of parts.slice(0, -1)) {
      parent = await ensureFreshSubdir(parent, part);
      held.push(parent);
    }
    const leaf = parts.at(-1);
    const destTarget = `/proc/self/fd/${parent.fd}/${leaf}`;
    try {
      const existing = await lstat(destTarget, { bigint: true });
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        fail("MIGRATION_PATH_CONFLICT", `Fresh checkout destination is blocked by non-file entry: ${op.rel}`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const modeNum = op.mode === "100755" ? 0o755 : 0o644;
    const tempName = `.acp-migrate-${randomUUID()}`;
    tempTarget = `/proc/self/fd/${parent.fd}/${tempName}`;
    const fh = await open(tempTarget,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC,
      modeNum);
    try {
      await fh.writeFile(op.bytes);
      await fh.chmod(modeNum);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tempTarget, destTarget);
    tempTarget = null;
  } finally {
    if (tempTarget) await unlink(tempTarget).catch(() => {});
    for (const h of held.reverse()) await h.close().catch(() => {});
  }
}

export async function migrateIsolatedWorktreeChanges({
  rootDir,
  oldWorktree,
  freshWorktree,
  scopePrefixes = null,
  limits = {},
} = {}) {
  if (isScopedRecord({ oldWorktree, freshWorktree })) {
    fail("SCOPED_MIGRATION_UNSUPPORTED", "handoff of a scoped isolated worktree via migration is explicitly unsupported; there is no fallback to the ordinary full clone");
  }
  if (oldWorktree && (oldWorktree.scopeKind === "scoped-isolated" || oldWorktree.projectFolder !== undefined || oldWorktree.relativePath !== undefined || oldWorktree.subtreeOid !== undefined)) {
    fail("SCOPED_MIGRATION_UNSUPPORTED", "handoff of a scoped isolated worktree is explicitly unsupported");
  }
  if (freshWorktree && (freshWorktree.scopeKind === "scoped-isolated" || freshWorktree.projectFolder !== undefined || freshWorktree.relativePath !== undefined || freshWorktree.subtreeOid !== undefined)) {
    fail("SCOPED_MIGRATION_UNSUPPORTED", "handoff of a scoped isolated worktree is explicitly unsupported");
  }
  const root = absolute(rootDir, "child-task root");
  const worktrees = await worktreesRoot(root);
  if (!oldWorktree || typeof oldWorktree !== "object" || !freshWorktree || typeof freshWorktree !== "object") {
    fail("INVALID_INPUT", "migration requires both old and fresh worktree descriptors");
  }
  const oldPath = absolute(oldWorktree.path, "old worktree");
  const freshPath = absolute(freshWorktree.path, "fresh worktree");
  if (oldPath === freshPath) fail("INVALID_INPUT", "migration source and destination paths must differ");
  if (path.dirname(oldPath) !== worktrees || path.dirname(freshPath) !== worktrees) {
    fail("PATH_ESCAPE", "migration worktrees must live directly under worktrees root");
  }
  const sourcePath = absolute(oldWorktree.sourcePath, "source checkout");
  if (absolute(freshWorktree.sourcePath, "fresh source checkout") !== sourcePath ||
      typeof oldWorktree.sourceBranch !== "string" || !SOURCE_BRANCH.test(oldWorktree.sourceBranch) ||
      freshWorktree.sourceBranch !== oldWorktree.sourceBranch ||
      typeof oldWorktree.baseHead !== "string" || !SHA.test(oldWorktree.baseHead) ||
      typeof freshWorktree.baseHead !== "string" || !SHA.test(freshWorktree.baseHead) ||
      typeof freshWorktree.branch !== "string" || !BRANCH.test(freshWorktree.branch)) {
    fail("INVALID_INPUT", "migration worktree baselines are invalid");
  }
  for (const [label, value] of [
    ["oldWorktree.rootIdentity", oldWorktree.rootIdentity],
    ["oldWorktree.gitIdentity", oldWorktree.gitIdentity],
    ["oldWorktree.objectsIdentity", oldWorktree.objectsIdentity],
    ["freshWorktree.rootIdentity", freshWorktree.rootIdentity],
    ["freshWorktree.gitIdentity", freshWorktree.gitIdentity],
    ["freshWorktree.objectsIdentity", freshWorktree.objectsIdentity],
  ]) {
    if (value !== undefined && value !== null && !IDENTITY_RE.test(String(value))) {
      fail("INVALID_INPUT", `${label} is malformed`);
    }
  }
  const normalizedScope = scopePrefixes === null ? null : normalizeWriteScope({ prefixes: scopePrefixes });
  const effectiveLimits = {
    maxFiles: Number.isSafeInteger(limits.maxFiles) && limits.maxFiles > 0 ? limits.maxFiles : DEFAULT_MIGRATION_LIMITS.maxFiles,
    maxFileBytes: Number.isSafeInteger(limits.maxFileBytes) && limits.maxFileBytes > 0 ? limits.maxFileBytes : DEFAULT_MIGRATION_LIMITS.maxFileBytes,
    maxTotalBytes: Number.isSafeInteger(limits.maxTotalBytes) && limits.maxTotalBytes > 0 ? limits.maxTotalBytes : DEFAULT_MIGRATION_LIMITS.maxTotalBytes,
  };

  await canonicalDirectory(sourcePath, "source checkout");
  const oldRepo = await inspectMigrationCheckoutRepo({
    worktreePath: oldPath,
    expectedRootIdentity: oldWorktree.rootIdentity ?? null,
    expectedGitIdentity: oldWorktree.gitIdentity ?? null,
    expectedObjectsIdentity: oldWorktree.objectsIdentity ?? null,
    sourcePath,
    label: "old isolated worktree",
  });
  const freshRepo = await inspectMigrationCheckoutRepo({
    worktreePath: freshPath,
    expectedRootIdentity: freshWorktree.rootIdentity ?? null,
    expectedGitIdentity: freshWorktree.gitIdentity ?? null,
    expectedObjectsIdentity: freshWorktree.objectsIdentity ?? null,
    sourcePath,
    label: "fresh isolated worktree",
  });
  const verifiedFresh = await verifyClone({
    sourcePath,
    destination: freshRepo.path,
    expectedHead: freshWorktree.baseHead,
    branch: freshWorktree.branch,
    requireExactHead: true,
  });
  const freshPorcelain = (await isolatedGit(verifiedFresh.path, ["status", "--porcelain=v1", "-z"],
    { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 })).stdout;
  if (freshPorcelain.length > 0) {
    fail("MIGRATION_FRESH_NOT_CLEAN", "Fresh isolated checkout must be clean before migration");
  }

  for (const marker of GIT_IN_PROGRESS_MARKERS) {
    if (await exists(path.join(oldRepo.gitDir, marker))) {
      fail("MIGRATION_IN_PROGRESS_GIT_OP", `Old isolated checkout has an in-progress Git operation (${marker})`);
    }
  }
  const unmerged = (await isolatedGit(oldRepo.path, ["ls-files", "-u", "-z"],
    { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 })).stdout;
  if (unmerged.length > 0) {
    fail("MIGRATION_IN_PROGRESS_GIT_OP", "Old isolated checkout has unmerged index entries");
  }

  if (oldWorktree.baseHead !== oldRepo.head && !await gitIsAncestor(oldRepo.path, oldWorktree.baseHead, oldRepo.head)) {
    fail("BASE_NOT_ANCESTOR", "Recorded old base commit is not an ancestor of the old checkout HEAD");
  }
  try {
    await isolatedGit(verifiedFresh.path, ["cat-file", "-e", `${oldWorktree.baseHead}^{commit}`]);
  } catch {
    fail("BASE_NOT_ANCESTOR", "Recorded old base commit is not in the fresh checkout ancestry");
  }
  if (oldWorktree.baseHead !== freshWorktree.baseHead && !await gitIsAncestor(verifiedFresh.path, oldWorktree.baseHead, freshWorktree.baseHead)) {
    fail("BASE_NOT_ANCESTOR", "Recorded old base commit is not an ancestor of the fresh checkout base commit");
  }

  const [committedBuf, cachedBuf, unstagedBuf, untrackedBuf] = await Promise.all([
    oldRepo.head === oldWorktree.baseHead
      ? Promise.resolve(Buffer.alloc(0))
      : isolatedGit(oldRepo.path, ["diff", "--no-renames", "--name-only", "-z", oldWorktree.baseHead, oldRepo.head],
          { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }).then((r) => r.stdout),
    isolatedGit(oldRepo.path, ["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD"],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }).then((r) => r.stdout),
    isolatedGit(oldRepo.path, ["diff", "--no-renames", "--name-only", "-z"],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }).then((r) => r.stdout),
    isolatedGit(oldRepo.path, ["ls-files", "--others", "--exclude-standard", "-z"],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 }).then((r) => r.stdout),
  ]);

  const stagedList = splitZBuffer(cachedBuf);
  const unstagedSet = new Set(splitZBuffer(unstagedBuf));
  for (const stagedRel of stagedList) {
    if (unstagedSet.has(stagedRel)) {
      fail("MIGRATION_STAGED_DIVERGENCE", `Staged and unstaged changes diverge on ${stagedRel}`);
    }
  }

  const candidateSet = new Set([
    ...splitZBuffer(committedBuf),
    ...stagedList,
    ...unstagedSet,
    ...splitZBuffer(untrackedBuf),
  ]);
  const sortedCandidates = [...candidateSet].sort();
  for (const rel of sortedCandidates) {
    if (!safeMigrationPath(rel)) fail("MIGRATION_UNSAFE_PATH", `Unsafe relative path in checkout: ${rel}`);
  }

  const [oldBaseTree, freshBaseTree, oldIndexMap] = await Promise.all([
    lsTreeMap(oldRepo.path, oldWorktree.baseHead),
    lsTreeMap(verifiedFresh.path, freshWorktree.baseHead),
    indexStageEntriesMap(oldRepo.path),
  ]);
  const oidHexLength = oldWorktree.baseHead.length;

  const ops = [];
  const snapshotChecks = [];
  const alreadyLandedFiles = [];
  let totalReadBytes = 0;

  const oldRootHandle = await openVerifiedRoot(oldRepo.path);
  try {
    if (oldRootHandle.identity !== oldRepo.rootIdentity) {
      fail("MIGRATION_SOURCE_CHANGED", "Old checkout root identity changed during snapshot");
    }
    for (const rel of sortedCandidates) {
      const baseEntry = oldBaseTree.get(rel) ?? null;
      const freshEntry = freshBaseTree.get(rel) ?? null;
      if (baseEntry && (baseEntry.type !== "blob" || !["100644", "100755"].includes(baseEntry.mode))) {
        fail("MIGRATION_UNSUPPORTED_ENTRY", `Unsupported base tree entry in old checkout: ${rel}`);
      }
      if (freshEntry && (freshEntry.type !== "blob" || !["100644", "100755"].includes(freshEntry.mode))) {
        fail("MIGRATION_UNSUPPORTED_ENTRY", `Unsupported base tree entry in fresh checkout: ${rel}`);
      }
      const indexEntries = oldIndexMap.get(rel) ?? [];
      for (const idxEntry of indexEntries) {
        if (!["100644", "100755"].includes(idxEntry.mode)) {
          fail("MIGRATION_UNSUPPORTED_ENTRY", `Unsupported index entry in old checkout: ${rel}`);
        }
      }
      const desired = await inspectOldEntryAnchored(oldRootHandle.handle, rel, {
        baseEntry,
        oidHexLength,
        maxFileBytes: effectiveLimits.maxFileBytes,
      });
      if (desiredMatchesTreeEntry(desired, baseEntry)) continue;
      if (normalizedScope !== null && !pathInWriteScope(rel, normalizedScope.prefixes)) {
        fail("MIGRATION_OUT_OF_SCOPE", `Modified path is outside the allowed write scope: ${rel}`);
      }
      if (desiredMatchesTreeEntry(desired, freshEntry)) {
        alreadyLandedFiles.push(rel);
        snapshotChecks.push({ rel, desired });
        continue;
      }
      if (!sameTreeEntry(baseEntry, freshEntry)) {
        fail("MIGRATION_CONFLICT", `3-way migration conflict on ${rel}`);
      }
      if (desired.kind === "file") {
        totalReadBytes += desired.size;
        if (totalReadBytes > effectiveLimits.maxTotalBytes) {
          fail("MIGRATION_LIMIT_EXCEEDED", "Total migrated bytes exceed limit");
        }
      }
      if (ops.length + 1 > effectiveLimits.maxFiles) {
        fail("MIGRATION_LIMIT_EXCEEDED", "Migrated file count exceeds limit");
      }
      ops.push({
        kind: desired.kind === "missing" ? "delete" : "write",
        rel,
        ...(desired.kind === "file" ? { mode: desired.mode, bytes: desired.bytes, sha256: desired.sha256, identity: desired.identity } : {}),
      });
      snapshotChecks.push({ rel, desired });
    }

    // Reject file/directory prefix collisions in the resulting fresh tree.
    const postPaths = new Map();
    for (const [rel, entry] of freshBaseTree.entries()) {
      postPaths.set(rel, entry.type);
    }
    for (const op of ops) {
      if (op.kind === "delete") postPaths.delete(op.rel);
      else postPaths.set(op.rel, "blob");
    }
    const dirPrefixes = new Set();
    for (const rel of postPaths.keys()) {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i++) {
        dirPrefixes.add(parts.slice(0, i).join("/"));
      }
    }
    for (const rel of postPaths.keys()) {
      if (dirPrefixes.has(rel)) {
        fail("MIGRATION_PATH_CONFLICT", `File/directory collision in migrated tree at ${rel}`);
      }
    }

    // Re-verify old checkout stability before applying any change to fresh.
    const oldStable = await inspectMigrationCheckoutRepo({
      worktreePath: oldRepo.path,
      expectedRootIdentity: oldRepo.rootIdentity,
      expectedGitIdentity: oldRepo.gitIdentity,
      expectedObjectsIdentity: oldRepo.objectsIdentity,
      sourcePath,
      label: "old isolated worktree",
    });
    if (oldStable.head !== oldRepo.head) {
      fail("MIGRATION_SOURCE_CHANGED", "Old checkout HEAD changed before migration apply");
    }
    for (const check of snapshotChecks) {
      const rechecked = await inspectOldEntryAnchored(oldRootHandle.handle, check.rel, {
        baseEntry: oldBaseTree.get(check.rel) ?? null,
        oidHexLength,
        maxFileBytes: effectiveLimits.maxFileBytes,
      });
      const unchanged = check.desired.kind === "missing"
        ? rechecked.kind === "missing"
        : rechecked.kind === "file" && rechecked.identity === check.desired.identity &&
          rechecked.mode === check.desired.mode && rechecked.sha256 === check.desired.sha256;
      if (!unchanged) fail("MIGRATION_SOURCE_CHANGED", `Old checkout file changed before apply: ${check.rel}`);
    }

    if (ops.length > 0) {
      const freshRootHandle = await openVerifiedRoot(verifiedFresh.path);
      try {
        if (freshRootHandle.identity !== freshRepo.rootIdentity) {
          fail("WORKTREE_IDENTITY_CHANGED", "Fresh checkout root identity changed before apply");
        }
        const deletes = ops.filter((op) => op.kind === "delete")
          .sort((a, b) => b.rel.split("/").length - a.rel.split("/").length || b.rel.localeCompare(a.rel));
        const writes = ops.filter((op) => op.kind === "write")
          .sort((a, b) => a.rel.localeCompare(b.rel));
        for (const op of deletes) await deleteFreshAnchored(freshRootHandle.handle, op.rel);
        for (const op of writes) await writeFreshFileAtomic(freshRootHandle.handle, op);
      } finally {
        await freshRootHandle.handle.close().catch(() => {});
      }
    }

    // Verify old checkout was left completely intact after apply.
    const oldAfter = await inspectMigrationCheckoutRepo({
      worktreePath: oldRepo.path,
      expectedRootIdentity: oldRepo.rootIdentity,
      expectedGitIdentity: oldRepo.gitIdentity,
      expectedObjectsIdentity: oldRepo.objectsIdentity,
      sourcePath,
      label: "old isolated worktree",
    });
    if (oldAfter.head !== oldRepo.head) {
      fail("MIGRATION_SOURCE_CHANGED", "Old checkout HEAD changed unexpectedly during migration");
    }
    for (const check of snapshotChecks) {
      const afterEntry = await inspectOldEntryAnchored(oldRootHandle.handle, check.rel, {
        baseEntry: oldBaseTree.get(check.rel) ?? null,
        oidHexLength,
        maxFileBytes: effectiveLimits.maxFileBytes,
      });
      const intact = check.desired.kind === "missing"
        ? afterEntry.kind === "missing"
        : afterEntry.kind === "file" && afterEntry.identity === check.desired.identity &&
          afterEntry.mode === check.desired.mode && afterEntry.sha256 === check.desired.sha256;
      if (!intact) fail("MIGRATION_SOURCE_CHANGED", `Old checkout file mutated during migration: ${check.rel}`);
    }
  } finally {
    await oldRootHandle.handle.close().catch(() => {});
  }

  await inspectMigrationCheckoutRepo({
    worktreePath: verifiedFresh.path,
    expectedRootIdentity: freshRepo.rootIdentity,
    expectedGitIdentity: freshRepo.gitIdentity,
    expectedObjectsIdentity: freshRepo.objectsIdentity,
    sourcePath,
    label: "fresh isolated worktree",
  });
  await verifyClone({
    sourcePath,
    destination: verifiedFresh.path,
    expectedHead: freshWorktree.baseHead,
    branch: freshWorktree.branch,
    requireExactHead: true,
  });

  const migratedFiles = Object.freeze(ops.filter((op) => op.kind === "write").map((op) => op.rel));
  const deletedFiles = Object.freeze(ops.filter((op) => op.kind === "delete").map((op) => op.rel));
  const frozenAlreadyLanded = Object.freeze([...alreadyLandedFiles]);
  const summaryOps = ops.map((op) => op.kind === "delete"
    ? { kind: "delete", rel: op.rel }
    : { kind: "write", rel: op.rel, mode: op.mode, sha256: op.sha256 });
  const migrationDigest = createHash("sha256").update(JSON.stringify({
    schema: 1,
    oldPath: oldRepo.path,
    oldBaseHead: oldWorktree.baseHead,
    oldHead: oldRepo.head,
    freshPath: verifiedFresh.path,
    freshBaseHead: freshWorktree.baseHead,
    ops: summaryOps,
    alreadyLandedFiles: frozenAlreadyLanded,
  })).digest("hex");

  return Object.freeze({
    migrated: true,
    oldPath: oldRepo.path,
    oldHead: oldRepo.head,
    oldBaseHead: oldWorktree.baseHead,
    freshPath: verifiedFresh.path,
    freshBaseHead: freshWorktree.baseHead,
    migratedFiles,
    deletedFiles,
    alreadyLandedFiles: frozenAlreadyLanded,
    migratedCount: migratedFiles.length + deletedFiles.length,
    migrationDigest,
  });
}

// ---------------------------------------------------------------------------
// Scoped isolated-worktree mechanism
//
// A scoped isolated worktree materializes only the tracked files of a single
// directory inside the real source checkout at a pinned revision. The files
// are laid flat at the root of a new, independently-owned Git repository whose
// object store contains only that subtree. There is no clone of the parent
// repository, no remote to the source, no alternates, and no embedded parent
// history.
//
// Contract dependency note: the optional `projectFolder` binding
// ({ relativePath, projectRoot, rootIdentity, identity }) originates from a
// host-owned folder binder. Reverify the directory identities against the
// pinned source before constructing or reopening the isolated snapshot.
//
// Durable metadata returned by `createScopedIsolatedWorktree` (frozen) and
// accepted by `verifyRecordedScopedIsolatedWorktree`:
//   - scopeKind: "scoped-isolated"
//   - sourcePath, sourceBranch, baseHead, subtreeOid, relativePath, projectRoot
//   - childId, branch
//   - worktreePath, gitDir, objectDirectory, refDirectory
//   - rootIdentity, gitIdentity, objectsIdentity
//   - scopedHead (synthetic isolated commit)
//   - fileCount
//
// Scoped refresh and same-child reopen keep this synthetic root and the
// original folder binding. Cross-child handoff and migration require a
// separate scoped custody contract.

function isSafeScopedRelative(rel) {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 512) return false;
  if (rel.includes("\\") || rel.includes("\0") || rel.includes("\r") || rel.includes("\n")) return false;
  if (path.posix.isAbsolute(rel)) return false;
  if (rel.endsWith("/") || rel.startsWith("./") || rel.startsWith("/")) return false;
  const parts = rel.split("/");
  for (const part of parts) {
    if (part.length === 0 || part === "." || part === "..") return false;
    if (part.toLowerCase() === ".git") return false;
  }
  return true;
}

function isSymlinkTargetSafe(flatPath, target) {
  if (typeof target !== "string" || target.length === 0 || target.length > 512) return false;
  if (target.includes("\0") || target.includes("\r") || target.includes("\n") || target.includes("\\")) return false;
  if (path.posix.isAbsolute(target)) return false;
  const linkDir = path.posix.dirname(flatPath);
  const joined = path.posix.normalize(path.posix.join(linkDir, target));
  if (joined === ".." || joined.startsWith("../") || path.posix.isAbsolute(joined)) return false;
  // A link may not point into the snapshot's own Git metadata (or name .git
  // anywhere along the way), in any letter case.
  if ([...target.split("/"), ...joined.split("/")].some(segment => segment.toLowerCase() === ".git")) return false;
  return true;
}

// `live: false` is for a recorded snapshot. Its content is re-derived from the
// pinned commit and its own scoped repository, so the live source folder is
// provenance only: replacing or renaming it must not strand committed work.
// Creation always uses the live check.
async function scopedValidateProjectFolderBinding(projectFolder, sourceState, { live = true } = {}) {
  if (projectFolder === undefined || projectFolder === null) {
    // Allow explicit undefined to mean the caller omitted it in tests that do
    // not exercise the binding, but production callers must supply it. Callers
    // that omit it get a deterministic INVALID_SCOPE rather than a fallback.
    fail("INVALID_SCOPE", "projectFolder binding is required for scoped isolated worktree");
  }
  if (typeof projectFolder !== "object" || Array.isArray(projectFolder)) {
    fail("INVALID_SCOPE", "projectFolder binding is malformed");
  }
  if (projectFolder.schema === "acp-project-folder-v1") {
    if (!isSafeScopedRelative(projectFolder.relativePath))
      fail("INVALID_SCOPE", "projectFolder.relativePath does not select a subtree");
    const verified = live ? await verifyProjectFolderForLaunch(projectFolder)
      : { projectRoot: projectFolder.projectRoot };
    if (verified.projectRoot !== sourceState.source)
      fail("SOURCE_IDENTITY", "projectFolder.projectRoot does not match the pinned source checkout");
    if (!live) {
      const root = await lstat(sourceState.source, { bigint: true });
      if (String(root.dev) !== projectFolder.rootIdentity?.dev || String(root.ino) !== projectFolder.rootIdentity?.ino)
        fail("SOURCE_IDENTITY", "the recorded source checkout root was replaced");
    }
    return projectFolder;
  }
  const { relativePath, projectRoot, rootIdentity, identity } = projectFolder;
  if (typeof relativePath !== "string" || !isSafeScopedRelative(relativePath)) {
    fail("INVALID_SCOPE", "projectFolder.relativePath is invalid or contains a .git alias or escape");
  }
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) {
    fail("INVALID_SCOPE", "projectFolder.projectRoot must be absolute");
  }
  if (typeof rootIdentity !== "string" || !/^[0-9]+:[0-9]+$/.test(rootIdentity)) {
    fail("INVALID_SCOPE", "projectFolder.rootIdentity is malformed");
  }
  if (typeof identity !== "string" || !/^[0-9]+:[0-9]+$/.test(identity)) {
    fail("INVALID_SCOPE", "projectFolder.identity is malformed");
  }
  if (!live) {
    if (projectRoot !== sourceState.source)
      fail("SOURCE_IDENTITY", "projectFolder.projectRoot does not match the pinned source checkout");
    const root = await lstat(sourceState.source, { bigint: true });
    if (`${root.dev}:${root.ino}` !== rootIdentity)
      fail("SOURCE_IDENTITY", "the recorded source checkout root was replaced");
    return projectFolder;
  }
  // projectRoot must be the real source checkout toplevel, canonical.
  let canonicalProjectRoot;
  try {
    canonicalProjectRoot = await realpath(projectRoot);
  } catch {
    fail("INVALID_SCOPE", "projectFolder.projectRoot is missing");
  }
  if (canonicalProjectRoot !== projectRoot) {
    fail("INVALID_SCOPE", "projectFolder.projectRoot must be canonical");
  }
  if (canonicalProjectRoot !== sourceState.source) {
    fail("SOURCE_IDENTITY", "projectFolder.projectRoot does not match the pinned source checkout");
  }
  let projectRootInfo;
  try {
    projectRootInfo = await lstat(projectRoot, { bigint: true });
  } catch {
    fail("INVALID_SCOPE", "projectFolder.projectRoot is missing");
  }
  if (!projectRootInfo.isDirectory() || projectRootInfo.isSymbolicLink()) {
    fail("INVALID_SCOPE", "projectFolder.projectRoot must be a real directory");
  }
  if (`${projectRootInfo.dev}:${projectRootInfo.ino}` !== rootIdentity) {
    fail("SOURCE_IDENTITY", "projectFolder.rootIdentity does not match the project root directory");
  }
  // Resolve scoped directory.
  const scopedPath = path.join(projectRoot, relativePath);
  // Containment (relativePath safe already, but double-check).
  if (!scopedPath.startsWith(projectRoot + path.sep)) {
    fail("INVALID_SCOPE", "projectFolder.relativePath escapes the project root");
  }
  let scopedInfo;
  try {
    scopedInfo = await lstat(scopedPath, { bigint: true });
  } catch {
    fail("INVALID_SCOPE", "scoped project folder does not exist at the pinned source");
  }
  if (!scopedInfo.isDirectory() || scopedInfo.isSymbolicLink()) {
    fail("INVALID_SCOPE", "scoped project folder must be a real directory");
  }
  let canonicalScopedPath;
  try {
    canonicalScopedPath = await realpath(scopedPath);
  } catch {
    fail("INVALID_SCOPE", "scoped project folder is unreadable");
  }
  if (canonicalScopedPath !== scopedPath) {
    fail("INVALID_SCOPE", "scoped project folder must be canonical");
  }
  if (`${scopedInfo.dev}:${scopedInfo.ino}` !== identity) {
    fail("SOURCE_IDENTITY", "projectFolder.identity does not match the scoped directory");
  }
  try {
    await lstat(path.join(scopedPath, ".git"));
    fail("INVALID_SCOPE", "scoped subtree contains a .git alias");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { relativePath, projectRoot: canonicalProjectRoot, scopedPath, rootIdentity, identity };
}

async function scopedGetSubtreeOid(sourcePath, baseHead, relativePath) {
  let buffer;
  try {
    const result = await isolatedGit(sourcePath, ["ls-tree", "-z", baseHead, "--", `:(literal)${relativePath}`], { encoding: "buffer", maxBuffer: 1024 * 1024 });
    buffer = result.stdout;
  } catch {
    fail("INVALID_SCOPE", "scoped subtree cannot be resolved at the pinned revision");
  }
  const records = splitZBuffer(buffer);
  if (records.length !== 1) {
    fail("INVALID_SCOPE", "scoped subtree not found at the pinned revision");
  }
  const record = records[0];
  const tab = record.indexOf("\t");
  if (tab <= 0) fail("INVALID_SCOPE", "scoped subtree ls-tree record is malformed");
  const meta = record.slice(0, tab).split(" ");
  if (meta.length !== 3) fail("INVALID_SCOPE", "scoped subtree ls-tree metadata is malformed");
  const [mode, type, oid] = meta;
  const name = record.slice(tab + 1);
  if (type !== "tree" || mode !== "040000") {
    fail("SCOPE_NOT_DIRECTORY", "scoped subtree is not a tracked directory at the pinned revision");
  }
  if (!SHA.test(oid)) fail("INVALID_SCOPE", "scoped subtree OID is invalid");
  if (name !== relativePath) {
    fail("INVALID_SCOPE", "scoped subtree name mismatch");
  }
  return oid;
}

async function scopedLsTreeEntries(sourcePath, subtreeOid) {
  const map = await lsTreeMap(sourcePath, subtreeOid);
  // lsTreeMap(root) already recursed; ensure we only have blobs.
  for (const [rel, entry] of map.entries()) {
    if (!safeMigrationPath(rel)) {
      fail("INVALID_SCOPE", `scoped subtree contains an unsafe path: ${rel}`);
    }
    if (entry.type !== "blob") {
      fail("INVALID_SCOPE", `scoped subtree contains an unsupported entry type at ${rel}`);
    }
    if (!["100644", "100755", "120000"].includes(entry.mode)) {
      fail("INVALID_SCOPE", `scoped subtree contains an unsupported mode at ${rel}`);
    }
    if (rel.split("/").some((p) => p.toLowerCase() === ".git")) {
      fail("INVALID_SCOPE", `scoped subtree contains a .git alias at ${rel}`);
    }
  }
  return map;
}

async function scopedReadBlobs(sourcePath, entriesMap, limits) {
  const blobs = new Map();
  let total = 0;
  if (entriesMap.size > limits.maxFiles) {
    fail("SCOPE_LIMIT_EXCEEDED", "scoped subtree file count exceeds limit");
  }
  for (const [rel, entry] of entriesMap.entries()) {
    let stdout;
    try {
      const result = await isolatedGit(sourcePath, ["cat-file", "-p", entry.oid], { encoding: "buffer", maxBuffer: 8 * 1024 * 1024 });
      stdout = result.stdout;
    } catch {
      fail("GIT_FAILED", `cannot read scoped subtree blob ${entry.oid}`);
    }
    if (!Buffer.isBuffer(stdout)) {
      fail("GIT_FAILED", "scoped subtree blob is not a buffer");
    }
    if (stdout.length > limits.maxFileBytes) {
      fail("SCOPE_LIMIT_EXCEEDED", `scoped subtree file exceeds size limit: ${rel}`);
    }
    total += stdout.length;
    if (total > limits.maxTotalBytes) {
      fail("SCOPE_LIMIT_EXCEEDED", "scoped subtree total size exceeds limit");
    }
    if (entry.mode === "120000") {
      let target;
      try {
        target = stdout.toString("utf8");
      } catch {
        fail("UNSAFE_SYMLINK", `scoped symlink target is not valid UTF-8: ${rel}`);
      }
      // Strict UTF-8 round-trip check; Buffer to string then back must be equal.
      if (!Buffer.from(target, "utf8").equals(stdout)) {
        fail("UNSAFE_SYMLINK", `scoped symlink target is not valid UTF-8: ${rel}`);
      }
      if (!isSymlinkTargetSafe(rel, target)) {
        fail("UNSAFE_SYMLINK", `scoped symlink escapes the subtree root: ${rel}`);
      }
    }
    blobs.set(rel, { bytes: stdout, mode: entry.mode, oid: entry.oid });
  }
  return { blobs, total };
}

async function ensureScopedSubdir(parentHandle, name) {
  const dirTarget = `/proc/self/fd/${parentHandle.fd}/${name}`;
  try {
    await mkdir(dirTarget, { mode: 0o755 });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  try {
    return await open(dirTarget, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC);
  } catch (error) {
    if (["ELOOP", "ENOTDIR"].includes(error?.code)) {
      fail("MIGRATION_PATH_CONFLICT", `Target parent component is not a safe directory: ${name}`);
    }
    throw error;
  }
}

async function writeScopedFileAtomic(rootHandle, rel, bytes, mode) {
  const parts = rel.split("/");
  const held = [];
  let parent = rootHandle;
  let tempTarget = null;
  try {
    for (const part of parts.slice(0, -1)) {
      parent = await ensureScopedSubdir(parent, part);
      held.push(parent);
    }
    const leaf = parts.at(-1);
    const destTarget = `/proc/self/fd/${parent.fd}/${leaf}`;
    try {
      const existing = await lstat(destTarget);
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        fail("MIGRATION_PATH_CONFLICT", `Scoped destination is blocked by non-file entry: ${rel}`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const modeNum = mode === "100755" ? 0o755 : 0o644;
    const tempName = `.acp-scoped-${randomUUID()}`;
    tempTarget = `/proc/self/fd/${parent.fd}/${tempName}`;
    const fh = await open(tempTarget,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC,
      modeNum);
    try {
      await fh.writeFile(bytes);
      await fh.chmod(modeNum);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tempTarget, destTarget);
    tempTarget = null;
  } finally {
    if (tempTarget) await unlink(tempTarget).catch(() => {});
    for (const h of held.reverse()) await h.close().catch(() => {});
  }
}

async function createScopedSymlinkAtomic(rootHandle, rel, targetBytes) {
  const target = targetBytes.toString("utf8");
  const parts = rel.split("/");
  const held = [];
  let parent = rootHandle;
  try {
    for (const part of parts.slice(0, -1)) {
      parent = await ensureScopedSubdir(parent, part);
      held.push(parent);
    }
    const leaf = parts.at(-1);
    const destTarget = `/proc/self/fd/${parent.fd}/${leaf}`;
    try {
      const existing = await lstat(destTarget);
      fail("MIGRATION_PATH_CONFLICT", `Scoped destination already exists: ${rel}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await symlink(target, destTarget);
  } finally {
    for (const h of held.reverse()) await h.close().catch(() => {});
  }
}

async function deleteScopedPath(rootHandle, rel) {
  const parts = rel.split("/");
  let held = [];
  try {
    held = await (async () => {
      const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_CLOEXEC | fsConstants.O_DIRECTORY;
      let parent = rootHandle;
      const collected = [];
      for (const part of parts.slice(0, -1)) {
        const target = `/proc/self/fd/${parent.fd}/${part}`;
        const next = await open(target, flags);
        collected.push(next);
        parent = next;
      }
      return collected;
    })();
    const parent = held.length > 0 ? held.at(-1) : rootHandle;
    const leaf = parts.at(-1);
    const leafTarget = `/proc/self/fd/${parent.fd}/${leaf}`;
    try {
      const info = await lstat(leafTarget);
      if (info.isDirectory() && !info.isSymbolicLink()) {
        fail("MIGRATION_PATH_CONFLICT", `Scoped delete target is a directory: ${rel}`);
      }
      await unlink(leafTarget);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    for (let i = held.length - 1; i >= 0; i--) {
      const ancestorParent = i === 0 ? rootHandle : held[i - 1];
      const dirName = parts[i];
      await held[i].close().catch(() => {});
      held[i] = null;
      try {
        await rmdir(`/proc/self/fd/${ancestorParent.fd}/${dirName}`);
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error?.code)) throw error;
        break;
      }
    }
  } finally {
    for (const h of held.reverse()) {
      if (h) await h.close().catch(() => {});
    }
  }
}

async function verifyScopedClone({ sourcePath, destination, expectedScopedHead, expectedBranch, subtreeOid, allowDescendants = false,
  sourceObjectPath = null }) {
  await directory(destination, "scoped isolated worktree");
  const gitDir = path.join(destination, ".git");
  await directory(gitDir, "scoped isolated worktree .git");
  const [cloneGitDir, cloneObjectPath, cloneRefPath, head, symbolicHead] = await gitLinesWithHead(destination,
    ["--absolute-git-dir", "--git-path", "objects", "--git-path", "refs"]);
  const cloneObjectDirectory = resolveGitPath(destination, cloneObjectPath);
  const cloneRefDirectory = resolveGitPath(destination, cloneRefPath);
  const sourceObjects = await realpath(sourceObjectPath ?? await gitPath(sourcePath, "objects"));
  const cloneObjects = await realpath(path.join(cloneGitDir, "objects"));
  if (cloneGitDir !== gitDir || cloneObjects !== path.join(gitDir, "objects"))
    fail("REDIRECTED_OBJECTS", "scoped isolated clone metadata or objects are redirected");
  if (sourceObjects === cloneObjects) fail("SHARED_OBJECTS", "scoped isolated clone shares the source object database");
  const alternates = path.join(cloneObjects, "info", "alternates");
  if (await exists(alternates)) fail("ALTERNATES", "scoped isolated clone has object alternates");
  // The writer may commit on top of the synthetic baseline. Its history must
  // still start at the recorded scoped head and never borrow parent history.
  let descendant = false;
  if (expectedScopedHead !== null && expectedScopedHead !== undefined && head !== expectedScopedHead) {
    if (!allowDescendants) fail("HEAD_MISMATCH", "scoped isolated clone HEAD differs from the recorded scoped head");
    try {
      await isolatedGit(destination, ["merge-base", "--is-ancestor", expectedScopedHead, head]);
      const roots = (await git(destination, ["rev-list", "--max-parents=0", "HEAD"])).trim().split("\n");
      if (roots.length !== 1 || roots[0] !== expectedScopedHead) throw new Error("foreign root");
      // The synthetic baseline itself must still be the pinned subtree.
      if (subtreeOid != null && await git(destination, ["rev-parse", `${expectedScopedHead}^{tree}`]) !== subtreeOid)
        throw new Error("baseline tree changed");
    } catch {
      fail("HEAD_MISMATCH", "scoped isolated clone HEAD differs from the recorded scoped head and does not descend from it");
    }
    descendant = true;
  }
  if (symbolicHead !== `refs/heads/${expectedBranch}`) {
    fail("BRANCH_MISMATCH", "scoped isolated clone branch differs from the recorded branch");
  }
  const shared = await sharedRepositoryMode(destination);
  if (shared && !["false", "0"].includes(shared.toLowerCase())) {
    fail("SHARED_REPOSITORY", "scoped isolated clone enables shared Git repository mode");
  }
  if (await realpath(cloneObjectDirectory) !== cloneObjects) fail("REDIRECTED_OBJECTS", "scoped isolated clone redirects object writes");
  const refDirectory = cloneRefDirectory;
  const relativeRefs = path.relative(await realpath(gitDir), await realpath(refDirectory));
  if (relativeRefs === "" || relativeRefs.startsWith("..") || path.isAbsolute(relativeRefs)) {
    fail("REDIRECTED_REFS", "scoped isolated clone redirects ref writes outside its own .git");
  }
  // No remotes: a scoped isolated repository never carries a remote to the source.
  const remotes = await git(destination, ["remote"]);
  if (remotes.trim() !== "") {
    fail("REMOTE_PRESENT", "scoped isolated clone carries a Git remote");
  }
  if (descendant) {
    const cloneRootEarly = await realpath(destination);
    return Object.freeze({ path: cloneRootEarly, gitDir: await realpath(gitDir), objectDirectory: cloneObjects,
      refDirectory: await realpath(refDirectory), head, branch: expectedBranch, treeOid: null });
  }
  // Fresh history: only a single synthetic root commit, never borrowed parent history.
  try {
    const count = await git(destination, ["rev-list", "--count", "HEAD"]);
    if (count.trim() !== "1") {
      fail("BORROWED_HISTORY", "scoped isolated clone does not have a fresh single-commit history");
    }
  } catch (error) {
    if (error?.code === "BORROWED_HISTORY") throw error;
    fail("BORROWED_HISTORY", "scoped isolated clone history cannot be verified");
  }
  try {
    await isolatedGit(destination, ["rev-parse", "--verify", "HEAD^"]);
    fail("BORROWED_HISTORY", "scoped isolated clone has a parent commit and therefore borrowed history");
  } catch (error) {
    if (error?.code === "BORROWED_HISTORY") throw error;
    // A single-commit scoped repository has no parent, so `HEAD^` fails.
    // Any failure here is the fresh-history case (exit 1 or 128 on some Git
    // versions); only a successful resolution proved borrowed history above.
    // Other verifications (rev-list count and tree equality) still gate a
    // fresh single commit, so swallowing rev-parse parent-absence is safe.
  }
  const treeOid = await git(destination, ["rev-parse", "HEAD^{tree}"]);
  if (treeOid !== subtreeOid) {
    fail("TREE_MISMATCH", "scoped isolated clone tree does not match the pinned subtree");
  }
  const cloneRoot = await realpath(destination);
  return Object.freeze({ path: cloneRoot, gitDir: await realpath(gitDir), objectDirectory: cloneObjects,
    refDirectory: await realpath(refDirectory), head, branch: expectedBranch, treeOid });
}

export async function createScopedIsolatedWorktree({ rootDir, childId, sourcePath, baseHead, branch,
  projectFolder, expectedWorktreesIdentity = null }) {
  const root = absolute(rootDir, "child-task root");
  if (typeof childId !== "string" || !CHILD_ID.test(childId)) fail("INVALID_INPUT", "childId is malformed");
  if (typeof baseHead !== "string" || !SHA.test(baseHead)) fail("INVALID_INPUT", "baseHead is malformed");
  if (typeof branch !== "string" || !BRANCH.test(branch)) fail("INVALID_INPUT", "scoped child branch is malformed");
  const source = absolute(sourcePath, "source checkout");
  const worktrees = path.join(root, "worktrees");
  const destination = path.join(worktrees, childId);
  if (path.dirname(destination) !== worktrees) fail("PATH_ESCAPE", "scoped child worktree escapes the worktrees subtree");
  if (projectFolder !== undefined && (projectFolder === null || typeof projectFolder !== "object" || Array.isArray(projectFolder))) {
    fail("INVALID_SCOPE", "projectFolder binding is malformed");
  }
  const verifyParent = async () => {
    await worktreesRoot(root, { create: expectedWorktreesIdentity === null });
    if (expectedWorktreesIdentity !== null) {
      const info = await lstat(worktrees, { bigint: true });
      if (!info.isDirectory() || `${info.dev}:${info.ino}` !== expectedWorktreesIdentity)
        fail("WORKTREE_PARENT_CHANGED", "the verified worktrees parent changed");
    }
  };
  // Pin and prove the real source checkout on the host before touching the target.
  const sourceState = await pinnedSource(source, baseHead);
  const binding = await scopedValidateProjectFolderBinding(projectFolder, sourceState);
  const relativePath = binding.relativePath;
  // Re-resolve the subtree at the pinned revision. Reject invalid HEAD.
  try {
    await isolatedGit(sourceState.source, ["cat-file", "-e", `${baseHead}^{commit}`]);
  } catch {
    fail("SOURCE_IDENTITY", "scoped subtree base is not a valid commit");
  }
  const subtreeOid = await scopedGetSubtreeOid(sourceState.source, baseHead, relativePath);
  const entriesMap = await scopedLsTreeEntries(sourceState.source, subtreeOid);
  if (entriesMap.size === 0) {
    fail("INVALID_SCOPE", "scoped subtree contains no tracked files at the pinned revision");
  }
  const limits = {
    maxFiles: DEFAULT_MIGRATION_LIMITS.maxFiles,
    maxFileBytes: DEFAULT_MIGRATION_LIMITS.maxFileBytes,
    maxTotalBytes: DEFAULT_MIGRATION_LIMITS.maxTotalBytes,
  };
  const { blobs } = await scopedReadBlobs(sourceState.source, entriesMap, limits);
  await verifyParent();
  let created = false, createdIdentity = null;
  try {
    try {
      await mkdir(destination, { mode: 0o700 });
      created = true;
      // Always retain the reserved leaf's identity: failed-creation cleanup may
      // remove only the directory this call created.
      const info = await lstat(destination, { bigint: true });
      createdIdentity = `${info.dev}:${info.ino}`;
    } catch (error) {
      if (error?.code === "EEXIST") fail("PATH_COLLISION", "the scoped isolated worktree path already exists");
      throw error;
    }
    // Include the branch in the initial init so HEAD is on the recorded child branch.
    try {
      await isolatedGit(destination, ["init", "-q", "-b", branch]);
    } catch {
      fail("GIT_INIT_FAILED", "could not initialize the scoped checkout branch");
    }
    const rootHandle = await openVerifiedRoot(destination);
    try {
      // Materialize only the subtree, flat at the scoped root.
      const sortedRels = [...blobs.keys()].sort();
      for (const rel of sortedRels) {
        const entry = blobs.get(rel);
        const mode = entriesMap.get(rel).mode;
        if (mode === "120000") {
          await createScopedSymlinkAtomic(rootHandle.handle, rel, entry.bytes);
        } else {
          await writeScopedFileAtomic(rootHandle.handle, rel, entry.bytes, mode);
        }
      }
      // Hide .gitattributes before staging so the add cannot execute an
      // untrusted clean filter. The file is restored and staged separately.
      const gitAttrRels = [];
      for (const rel of sortedRels) {
        if (path.posix.basename(rel) === ".gitattributes") {
          gitAttrRels.push(rel);
        }
      }
      const hiddenAttrs = [];
      for (const rel of gitAttrRels) {
        const entry = blobs.get(rel);
        hiddenAttrs.push({ rel, bytes: entry.bytes, mode: entriesMap.get(rel).mode });
        await deleteScopedPath(rootHandle.handle, rel);
      }
      // Every materialized path came from the committed subtree, including
      // tracked files that a .gitignore rule would exclude from a fresh add.
      await isolatedGit(destination, ["add", "-f", "-A"]);
      for (const { rel, bytes, mode } of hiddenAttrs) {
        // A tracked symlink named .gitattributes must come back as a symlink.
        if (mode === "120000") await createScopedSymlinkAtomic(rootHandle.handle, rel, bytes);
        else await writeScopedFileAtomic(rootHandle.handle, rel, bytes, mode);
        // Stage the restored attributes file individually.
        await isolatedGit(destination, ["add", "-f", "--", rel]);
      }
      await isolatedGit(destination, ["-c", "user.name=ACP scoped isolated worktree",
        "-c", "user.email=acp-scoped@localhost", "commit", "-qm", "scoped isolated snapshot"]);
    } finally {
      await rootHandle.handle.close().catch(() => {});
    }
    const scopedHead = await git(destination, ["rev-parse", "HEAD"]);
    if (!SHA.test(scopedHead)) fail("GIT_FAILED", "scoped isolated clone HEAD is invalid");
    const clone = await verifyScopedClone({
      sourcePath: sourceState.source,
      destination,
      expectedScopedHead: scopedHead,
      expectedBranch: branch,
      subtreeOid,
    });
    if (expectedWorktreesIdentity !== null) await verifyParent();
    const rootStat = await lstat(clone.path, { bigint: true });
    if (expectedWorktreesIdentity !== null && `${rootStat.dev}:${rootStat.ino}` !== createdIdentity)
      fail("PATH_COLLISION", "the newly reserved scoped checkout changed during creation");
    const gitStat = await lstat(clone.gitDir, { bigint: true });
    const objectsStat = await lstat(clone.objectDirectory, { bigint: true });
    return Object.freeze({
      scopeKind: "scoped-isolated",
      sourcePath: sourceState.source,
      sourceBranch: sourceState.branch,
      baseHead,
      subtreeOid,
      relativePath,
      projectRoot: binding.projectRoot,
      projectFolder: Object.freeze({ ...(binding.schema ? { schema: binding.schema } : {}),
        relativePath, projectRoot: binding.projectRoot, rootIdentity: binding.rootIdentity, identity: binding.identity }),
      childId,
      branch,
      worktreePath: clone.path,
      gitDir: clone.gitDir,
      objectDirectory: clone.objectDirectory,
      refDirectory: clone.refDirectory,
      rootIdentity: `${rootStat.dev}:${rootStat.ino}`,
      gitIdentity: `${gitStat.dev}:${gitStat.ino}`,
      objectsIdentity: `${objectsStat.dev}:${objectsStat.ino}`,
      scopedHead,
      fileCount: blobs.size,
    });
  } catch (error) {
    if (created) {
      if (expectedWorktreesIdentity !== null) { try { await verifyParent(); } catch { throw error; } }
      // Both checks must pass before removal. A replaced or unprovable leaf is
      // left for reconciliation, and the original failure is reported.
      let current = null;
      try { current = await lstat(destination, { bigint: true }); } catch { throw error; }
      if (createdIdentity === null || createdIdentity !== `${current.dev}:${current.ino}`) throw error;
      if (await worktreesRoot(root).catch(() => "") !== worktrees) {
        fail("UNSAFE_PATH", "worktrees root changed before failed-scoped cleanup");
      }
      await rm(destination, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function verifyRecordedScopedIsolatedWorktree({ rootDir, childId, creatorChildId, sourcePath, sourceBranch,
  baseHead, branch, worktreePath, projectFolder, expectedRootIdentity = null, expectedGitIdentity = null,
  expectedObjectsIdentity = null, expectedScopedHead = null, expectedSubtreeOid = null, inspectRefreshMarker = false }) {
  const root = absolute(rootDir, "child-task root");
  if (typeof childId !== "string" || !CHILD_ID.test(childId)) fail("INVALID_INPUT", "childId is malformed");
  if (creatorChildId !== undefined && creatorChildId !== null &&
      (typeof creatorChildId !== "string" || !CHILD_ID.test(creatorChildId))) {
    fail("INVALID_INPUT", "creatorChildId is malformed");
  }
  const ownerChildId = creatorChildId ?? childId;
  if (typeof baseHead !== "string" || !SHA.test(baseHead)) fail("INVALID_INPUT", "baseHead is malformed");
  if (typeof branch !== "string" || !BRANCH.test(branch)) fail("INVALID_INPUT", "scoped child branch is malformed");
  if (ownerChildId !== childId && branch !== `acp/child/${ownerChildId}`) {
    fail("BRANCH_MISMATCH", "reused scoped isolated clone branch differs from its creator child branch");
  }
  if (projectFolder === undefined || projectFolder === null) {
    // A caller that recorded a scoped checkout must supply the same binding.
    // Callers that omitted it are trying a widened verify; fail closed.
    fail("INVALID_SCOPE", "verifyRecordedScopedIsolatedWorktree requires projectFolder binding");
  }
  if (typeof projectFolder !== "object" || Array.isArray(projectFolder)) {
    fail("INVALID_SCOPE", "projectFolder binding is malformed");
  }
  absolute(worktreePath, "recorded scoped isolated worktree path");
  const worktrees = await worktreesRoot(root);
  const expected = path.join(worktrees, ownerChildId);
  if (path.resolve(worktreePath) !== expected) fail("PATH_MISMATCH", "recorded scoped isolated worktree path is not its child-root path");
  const before = await lstat(expected, { bigint: true });
  if (expectedRootIdentity !== null && `${before.dev}:${before.ino}` !== expectedRootIdentity)
    fail("ROOT_IDENTITY_CHANGED", "recorded scoped isolated checkout directory was replaced");
  if (!inspectRefreshMarker && await refreshPending(path.join(expected, ".git")))
    fail("REFRESH_PENDING", "an interrupted refresh needs reconciliation before scoped reuse");
  const { source, objectPath: sourceObjectPath } = await recordedSource(absolute(sourcePath, "source checkout"), baseHead, sourceBranch);
  // Revalidate the binding against the recorded source. The source proof is
  // performed on the host, not by the scoped repository.
  const binding = await scopedValidateProjectFolderBinding(projectFolder, { source, branch: sourceBranch }, { live: false });
  const relativePath = binding.relativePath;
  // Re-derive the expected subtree OID from the pinned parent commit. This
  // closes the loop between the host pin and the scoped HEAD.
  const subtreeOid = await scopedGetSubtreeOid(source, baseHead, relativePath);
  if (expectedSubtreeOid !== null && expectedSubtreeOid !== undefined) {
    if (typeof expectedSubtreeOid !== "string" || !SHA.test(expectedSubtreeOid) || expectedSubtreeOid !== subtreeOid) {
      fail("TREE_MISMATCH", "recorded scoped subtree OID does not match the pinned parent subtree");
    }
  }
  const verified = await verifyScopedClone({
    sourcePath: source,
    sourceObjectPath,
    destination: expected,
    expectedScopedHead,
    expectedBranch: branch,
    subtreeOid,
    allowDescendants: true,
  });
  if (verified.path !== expected || path.dirname(verified.path) !== worktrees) {
    fail("PATH_MISMATCH", "scoped isolated worktree is not directly beneath its canonical worktrees root");
  }
  const after = await lstat(expected, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino)
    fail("ROOT_IDENTITY_CHANGED", "scoped isolated checkout directory changed during verification");
  for (const [dir, identity] of [[verified.gitDir, expectedGitIdentity],
    [verified.objectDirectory, expectedObjectsIdentity]]) {
    if (identity !== null) {
      const info = await lstat(dir, { bigint: true });
      if (`${info.dev}:${info.ino}` !== identity)
        fail("GIT_IDENTITY_CHANGED", "recorded scoped isolated checkout Git storage was replaced");
    }
  }
  return verified;
}

// Scoped reuse, refresh and handoff are explicitly unsupported. These guards
// keep the ordinary isolated lifecycle from silently widening to a scoped
// subtree. Callers must use the scoped verify path, not these entry points.
function isScopedRecord(input) {
  if (!input || typeof input !== "object") return false;
  if (input.scopeKind === "scoped-isolated") return true;
  if (input.projectFolder !== undefined && input.projectFolder !== null) return true;
  if (input.relativePath !== undefined || input.subtreeOid !== undefined || input.scopedHead !== undefined) return true;
  if (input.worktree && (input.worktree.scopeKind === "scoped-isolated" || input.worktree.projectFolder !== undefined ||
      input.worktree.relativePath !== undefined || input.worktree.subtreeOid !== undefined)) return true;
  if (input.oldWorktree && (input.oldWorktree.scopeKind === "scoped-isolated" || input.oldWorktree.projectFolder !== undefined ||
      input.oldWorktree.relativePath !== undefined)) return true;
  if (input.freshWorktree && (input.freshWorktree.scopeKind === "scoped-isolated" || input.freshWorktree.projectFolder !== undefined ||
      input.freshWorktree.relativePath !== undefined)) return true;
  return false;
}


// Exact custody verification for any consumer holding a recorded isolated
// checkout. The durable scope marker selects the verifier, so a runtime handed
// a scoped record can never fall back to the full-clone proof.
export async function verifyRecordedCheckout(input) {
  if (input === null || typeof input !== "object") fail("INVALID_INPUT", "recorded checkout is required");
  const { scopeKind, scopedHead, subtreeOid, projectFolder, relativePath: _relativePath, projectRoot: _projectRoot,
    fileCount: _fileCount, ...rest } = input;
  if (scopeKind === "scoped-isolated") {
    return verifyRecordedScopedIsolatedWorktree({ ...rest, projectFolder: projectFolder ?? null,
      expectedScopedHead: input.expectedScopedHead ?? scopedHead ?? null,
      expectedSubtreeOid: input.expectedSubtreeOid ?? subtreeOid ?? null });
  }
  if (scopeKind !== undefined || scopedHead !== undefined || subtreeOid !== undefined || projectFolder != null) {
    fail("INVALID_SCOPE", "scoped checkout fields require scopeKind scoped-isolated");
  }
  return verifyRecordedIsolatedWorktree(rest);
}

export async function reconcileIsolatedRefresh(proof, { id, beforeHead, recordedHead, verifyOriginal }) {
  const checkout = await verifyRecordedCheckout({ ...proof, inspectRefreshMarker: true });
  if (await unresolvedIsolatedWorktree(checkout)) return false;
  const marker = path.join(checkout.gitDir, REFRESH_MARKER);
  let handle;
  try { handle = await open(marker, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
  catch (error) { if (error.code === "ENOENT") return true; throw error; }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || info.size > 4096n || info.nlink !== 1n) return false;
    const row = JSON.parse(await handle.readFile("utf8"));
    if (row.schema !== 1 || row.refreshId !== id || beforeHead !== row.previousHead || !SHA.test(row.targetHead ?? ""))
      return false;
    const published = recordedHead === row.targetHead && checkout.head === row.targetHead;
    if (!published && (checkout.head !== beforeHead || !await verifyOriginal())) return false;
    const rechecked = await lstat(marker, { bigint: true });
    if (info.dev !== rechecked.dev || info.ino !== rechecked.ino ||
        info.mtimeNs !== rechecked.mtimeNs || info.size !== rechecked.size ||
        (await verifyRecordedCheckout({ ...proof, inspectRefreshMarker: true })).head !== checkout.head) return false;
    await unlink(marker);
    return true;
  } finally { await handle.close(); }
}

async function verifyScopedRefresh(input, checkout, sourceHead) {
  const checkpoint = input.scopedRefresh;
  if (checkpoint == null) return { sourceHead: input.baseHead,
    subtreeOid: input.expectedSubtreeOid ?? input.subtreeOid, head: input.expectedScopedHead ?? input.scopedHead };
  const scopedBaseHead = input.expectedScopedHead ?? input.scopedHead;
  if (![checkpoint.sourceHead, checkpoint.subtreeOid, checkpoint.head].every(value => SHA.test(value ?? "")) ||
      (input.baseHead !== checkpoint.sourceHead && !await gitIsAncestor(input.sourcePath, input.baseHead, checkpoint.sourceHead)) ||
      (checkpoint.sourceHead !== sourceHead && !await gitIsAncestor(input.sourcePath, checkpoint.sourceHead, sourceHead)) ||
      await scopedGetSubtreeOid(input.sourcePath, checkpoint.sourceHead, input.projectFolder.relativePath) !== checkpoint.subtreeOid ||
      (scopedBaseHead !== checkpoint.head && !await gitIsAncestor(checkout.path, scopedBaseHead, checkpoint.head)) ||
      (checkpoint.head !== checkout.head && !await gitIsAncestor(checkout.path, checkpoint.head, checkout.head)) ||
      await git(checkout.path, ["rev-parse", `${checkpoint.head}^{tree}`]) !== checkpoint.subtreeOid) {
    fail("SCOPE_REFRESH_UNVERIFIED", "the scoped refresh checkpoint no longer matches the retained checkout");
  }
  return checkpoint;
}

async function prepareScopedRefresh(input, checkout, source, assertCurrent) {
  await scopedValidateProjectFolderBinding(input.projectFolder, source, { live: false });
  const prior = await verifyScopedRefresh(input, checkout, source.head);
  const subtreeOid = await scopedGetSubtreeOid(source.source, source.head, input.projectFolder.relativePath);
  if (subtreeOid === prior.subtreeOid) return { sourceHead: source.head, subtreeOid, head: prior.head };
  const entries = await scopedLsTreeEntries(source.source, subtreeOid);
  const { blobs } = await scopedReadBlobs(source.source, entries, DEFAULT_MIGRATION_LIMITS);
  const trees = (await git(source.source, ["ls-tree", "-rt", "--format=%(objecttype) %(objectname)", subtreeOid]))
    .split("\n").filter(line => line.startsWith("tree ")).map(line => line.slice(5));
  await assertCurrent();
  const writeObject = async (type, oid, input) => {
    const { stdout } = await isolatedGit(checkout.path, ["hash-object", "-w", "-t", type, "--stdin"], { input });
    if (stdout.trim() !== oid) fail("TREE_MISMATCH", "the scoped refresh object does not match the pinned subtree");
  };
  for (const [name, blob] of blobs) await writeObject("blob", entries.get(name).oid, blob.bytes);
  for (const tree of new Set([subtreeOid, ...trees])) {
    if (!SHA.test(tree)) fail("TREE_MISMATCH", "invalid scoped tree object");
    const { stdout } = await isolatedGit(source.source, ["cat-file", "tree", tree], { encoding: "buffer" });
    await writeObject("tree", tree, stdout);
  }
  const head = await git(checkout.path, ["-c", "user.name=ACP scoped refresh", "-c", "user.email=acp-scoped@localhost",
    "commit-tree", subtreeOid, "-p", prior.head, "-m", "Scoped workspace snapshot"]);
  return { sourceHead: source.head, subtreeOid, head };
}

// Compare only committed source and the durable checkout. In particular, local
// work on either side is not a new source revision. A child that already
// contains the source tip is fresh even if it has additional commits of its own.
export async function inspectIsolatedWorktreeFreshness(input) {
  const checkout = await verifyRecordedCheckout(input);
  // This also proves the current source tip descends from the recorded base.
  const { source, sourceHead } = await recordedSource(input.sourcePath, input.baseHead, input.sourceBranch);
  if ((await pinnedSource(source, sourceHead)).branch !== input.sourceBranch)
    fail("SOURCE_IDENTITY", "the recorded source branch is no longer selected");
  const unresolved = await unresolvedIsolatedWorktree(checkout);
  if (input.scopeKind === "scoped-isolated") {
    await scopedValidateProjectFolderBinding(input.projectFolder, { source, branch: input.sourceBranch }, { live: false });
    const checkpoint = await verifyScopedRefresh(input, checkout, sourceHead);
    const relativePath = input.projectFolder?.relativePath ?? input.relativePath;
    let subtree = null;
    try { subtree = await scopedGetSubtreeOid(source, sourceHead, relativePath); }
    catch (error) { if (error?.code !== "INVALID_SCOPE") throw error; }
    return { current: !unresolved && subtree === checkpoint.subtreeOid,
      sourceHead, checkoutHead: checkout.head, scoped: true };
  }
  if (input.inventoryBaseHead != null && (
      (input.inventoryBaseHead !== sourceHead && !await gitIsAncestor(source, input.inventoryBaseHead, sourceHead)) ||
      (input.inventoryBaseHead !== checkout.head && !await gitIsAncestor(checkout.path, input.inventoryBaseHead, checkout.head))))
    fail("SOURCE_IDENTITY", "the retained checkout or source no longer contains the verified inventory baseline");
  const sourcePresent = sourceHead === checkout.head ||
    await gitOptional(checkout.path, ["rev-parse", "--verify", "--quiet", `${sourceHead}^{commit}`]) === sourceHead;
  const current = sourcePresent && (sourceHead === checkout.head || await gitIsAncestor(checkout.path, sourceHead, checkout.head));
  return { current: current && !unresolved, sourceHead, checkoutHead: checkout.head, scoped: false };
}

// The scope fields a custody check needs from a recorded checkout; empty for
// an ordinary full clone so existing callers are unchanged.
export function scopedCustodyFields(worktree) {
  if (worktree?.scopeKind !== "scoped-isolated") return {};
  return { scopeKind: worktree.scopeKind, scopedHead: worktree.scopedHead, subtreeOid: worktree.subtreeOid,
    projectFolder: worktree.projectFolder, relativePath: worktree.relativePath ?? worktree.projectFolder?.relativePath,
    projectRoot: worktree.projectRoot ?? worktree.projectFolder?.projectRoot, fileCount: worktree.fileCount };
}

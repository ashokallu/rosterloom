// Read-only branch projection: materialize a complete committed tree at a
// pinned object ID as an independent detached clone under a host-owned
// private directory. This module never moves the live HEAD, never writes its
// index, never executes repository hooks or filters, and never borrows mutable
// live Git metadata. The caller mounts the returned directory read-only; this
// module only creates and owns the projection directory.
import { lstat, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { isolatedGit } from "./host-isolated-worktree.mjs";

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PROJECTION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class ReadOnlyBranchProjectionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ReadOnlyBranchProjectionError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new ReadOnlyBranchProjectionError(code, message);
}

function absolute(value, label) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    fail("INVALID_INPUT", `${label} must be absolute`);
  }
  return path.resolve(value);
}

async function directory(candidate, label) {
  let info;
  try {
    info = await lstat(candidate);
  } catch {
    fail("PATH_MISSING", `${label} is missing`);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail("UNSAFE_PATH", `${label} must be a real directory`);
  }
}

async function canonicalDirectory(candidate, label) {
  await directory(candidate, label);
  const canonical = await realpath(candidate);
  if (canonical !== candidate) fail("UNSAFE_PATH", `${label} must be canonical`);
  return canonical;
}

async function gitTrim(cwd, args) {
  try {
    const { stdout } = await isolatedGit(cwd, args);
    return stdout.trim();
  } catch (error) {
    fail("GIT_FAILED", `Git refused read-only branch projection: ${error?.stderr?.trim() || error?.message || "unknown failure"}`);
  }
}

async function gitOptional(cwd, args) {
  try {
    const { stdout } = await isolatedGit(cwd, args);
    return stdout.trim();
  } catch (error) {
    if (error?.code === 1) return "";
    fail("GIT_FAILED", `Git refused read-only branch projection: ${error?.stderr?.trim() || error?.message || "unknown failure"}`);
  }
}

function resolveGitPath(cwd, reported) {
  return path.isAbsolute(reported) ? reported : path.resolve(cwd, reported);
}

function contained(root, value) {
  return value === root || value.startsWith(root + path.sep);
}

async function identityOf(candidate, label) {
  let info;
  try {
    info = await lstat(candidate, { bigint: true });
  } catch {
    fail("PATH_MISSING", `${label} is missing`);
  }
  return `${info.dev}:${info.ino}`;
}

async function projectionsParent(root, { create = false } = {}) {
  const parent = path.join(root, "read-only-projections");
  if (create) await mkdir(parent, { recursive: true, mode: 0o700 }).catch(() => {});
  await canonicalDirectory(parent, "read-only projections root");
  return parent;
}

async function verifyClone({ sourcePath, destination, expectedCommit }) {
  const gitDir = path.join(destination, ".git");
  const gitEntry = await lstat(gitDir).catch(() => null);
  if (!gitEntry || gitEntry.isSymbolicLink() || !gitEntry.isDirectory()) {
    fail("CLONE_INVALID", "read-only branch projection must own an independent .git directory");
  }
  const reportedPaths = (await gitTrim(destination,
    ["rev-parse", "--absolute-git-dir", "--git-path", "objects", "--git-path", "refs"])).split("\n");
  if (reportedPaths.length !== 3) fail("GIT_FAILED", "Git returned an unexpected projection readback");
  const [cloneGitDir, cloneObjectPath, cloneRefPath] = reportedPaths;
  const cloneObjectDirectory = resolveGitPath(destination, cloneObjectPath);
  const cloneRefDirectory = resolveGitPath(destination, cloneRefPath);
  if (cloneGitDir !== gitDir) fail("CLONE_INVALID", "projection Git directory is redirected");
  let sourceObjects;
  let cloneObjects;
  try {
    sourceObjects = await realpath(path.join(sourcePath, ".git", "objects"));
  } catch {
    sourceObjects = await realpath(resolveGitPath(sourcePath,
      await gitTrim(sourcePath, ["rev-parse", "--git-path", "objects"])));
  }
  cloneObjects = await realpath(path.join(cloneGitDir, "objects"));
  if (cloneObjects !== path.join(cloneGitDir, "objects")) fail("CLONE_INVALID", "projection object directory is redirected");
  if (sourceObjects === cloneObjects) fail("SHARED_OBJECTS", "projection shares the source object database");
  if (await lstat(path.join(cloneObjects, "info", "alternates")).then(() => true, () => false)) {
    fail("ALTERNATES", "projection object database has alternates");
  }
  const cloneRefReal = await realpath(cloneRefDirectory);
  const relativeRefs = path.relative(await realpath(gitDir), cloneRefReal);
  if (relativeRefs === "" || relativeRefs.startsWith("..") || path.isAbsolute(relativeRefs)) {
    fail("CLONE_INVALID", "projection refs directory is redirected");
  }
  const shared = await gitOptional(destination, ["config", "--get", "core.sharedRepository"]);
  if (shared && !["false", "0"].includes(shared.toLowerCase())) {
    fail("SHARED_REPOSITORY", "projection enables shared Git repository mode");
  }
  const head = await gitTrim(destination, ["rev-parse", "HEAD"]);
  if (head !== expectedCommit) fail("HEAD_MISMATCH", "projection HEAD differs from the pinned commit");
  const branch = await gitOptional(destination, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch) fail("BRANCH_NOT_DETACHED", "projection must be detached at the pinned commit");
  return Object.freeze({ gitDir: await realpath(gitDir), objectDirectory: cloneObjects });
}

// Publish one independent clone per project and commit so a closed session can
// resume even after the original repository prunes that commit.
export async function openReadOnlyBranchProjection({ rootDir, projectRoot, expectedCommit }) {
  const root = absolute(rootDir, "child-task root");
  const source = absolute(projectRoot, "source checkout");
  if (typeof expectedCommit !== "string" || !SHA.test(expectedCommit))
    fail("INVALID_INPUT", "expectedCommit must be a full Git object ID");
  await canonicalDirectory(root, "child-task root");
  await canonicalDirectory(source, "source checkout");
  const key = createHash("sha256").update(JSON.stringify([source, expectedCommit])).digest("hex");
  const parent = path.join(root, "read-only-projections");
  if (contained(source, parent) || contained(parent, source))
    fail("PROJECTION_AMBIGUITY", "projection and source checkout must be disjoint");
  await projectionsParent(root, { create: true });
  const destination = path.join(parent, `pin-${key}`);
  const inspect = async () => {
    const info = await lstat(destination).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (info === null) return null;
    await canonicalDirectory(destination, "retained read-only branch projection");
    await verifyClone({ sourcePath: source, destination, expectedCommit });
    if (await gitTrim(destination, ["config", "--local", "--get", "remote.origin.url"]) !== source)
      fail("SOURCE_IDENTITY", "retained read-only branch projection belongs to a different checkout");
    if (await gitTrim(destination, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored"]))
      fail("PROJECTION_DIRTY", "retained read-only branch projection differs from its committed files");
    return { projectionPath: destination };
  };

  // A crash before publication can leave a partial clone. Reclaim only the
  // host's staging names whose creating process is gone.
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = /^building-[a-f0-9]{64}-(\d+)-[a-f0-9]{32}$/.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid < 2 || pid > 2 ** 31 - 1) continue;
    try { process.kill(pid, 0); continue; }
    catch (error) { if (error.code !== "ESRCH") continue; }
    await rm(path.join(parent, entry.name), { recursive: true, force: true });
  }
  const existing = await inspect();
  if (existing) return existing;
  const staged = await materializeReadOnlyBranchProjection({ rootDir: root, projectRoot: source, expectedCommit,
    projectionId: `building-${key}-${process.pid}-${randomUUID().replaceAll("-", "")}` });
  try {
    await rename(staged.projectionPath, destination);
  } catch (error) {
    await staged.close();
    if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
  }
  const published = await inspect();
  if (published) return published;
  fail("PATH_MISSING", "retained read-only branch projection disappeared before dispatch");
}

export async function materializeReadOnlyBranchProjection({ rootDir, projectionId, projectRoot, expectedCommit } = {}) {
  const root = absolute(rootDir, "child-task root");
  if (typeof projectionId !== "string" || !PROJECTION_ID.test(projectionId)) {
    fail("INVALID_INPUT", "projectionId is malformed");
  }
  const source = absolute(projectRoot, "source checkout");
  if (typeof expectedCommit !== "string" || !SHA.test(expectedCommit)) {
    fail("INVALID_INPUT", "expectedCommit must be a full Git object ID");
  }
  await canonicalDirectory(root, "child-task root");
  await directory(source, "source checkout");
  const canonicalSource = await realpath(source);
  if (canonicalSource !== source) fail("SOURCE_IDENTITY", "source checkout path must be canonical");
  if (await gitTrim(source, ["rev-parse", "--show-toplevel"]) !== source) {
    fail("SOURCE_IDENTITY", "source checkout must be the repository top level");
  }
  try {
    await isolatedGit(source, ["cat-file", "-e", `${expectedCommit}^{commit}`]);
  } catch {
    fail("SOURCE_IDENTITY", "source does not contain the pinned commit object");
  }
  // Check ambiguity before creating anything so a host root placed inside the
  // live checkout is rejected without dirtying it.
  const plannedParent = path.join(root, "read-only-projections");
  const plannedDestination = path.join(plannedParent, projectionId);
  if (path.dirname(plannedDestination) !== plannedParent) fail("PATH_ESCAPE", "projection escapes its private root");
  if (contained(source, plannedDestination) || contained(plannedDestination, source)) {
    fail("PROJECTION_AMBIGUITY", "projection and source checkout must be disjoint");
  }
  const parent = await projectionsParent(root, { create: true });
  const parentIdentity = await identityOf(parent, "read-only projections root");
  const destination = plannedDestination;
  let created = false;
  let createdIdentity = null;
  try {
    try {
      await mkdir(destination, { mode: 0o700 });
      created = true;
      createdIdentity = await identityOf(destination, "read-only branch projection");
    } catch (error) {
      if (error?.code === "EEXIST") fail("PATH_COLLISION", "read-only branch projection already exists");
      throw error;
    }
    // Independent clone: --no-local avoids hardlinks/borrowed objects and
    // --no-checkout keeps the live index untouched until the detached checkout.
    await isolatedGit(parent, ["clone", "--no-local", "--no-checkout", source, destination]);
    // A resumed session can pin a commit that is still in the local object
    // store after its branch moved. Fetch that exact object if cloning the
    // currently advertised refs did not copy it.
    if (await gitOptional(destination, ["rev-parse", "--verify", "--quiet", `${expectedCommit}^{commit}`]) !== expectedCommit)
      await isolatedGit(destination, ["fetch", "--no-tags", "--no-recurse-submodules", source, expectedCommit]);
    // Detached checkout of the pinned commit only. Repository filters and
    // hooks are guarded by isolatedGit (hooks disabled; executable filter
    // drivers are refused), so no repository code executes here.
    await isolatedGit(destination, ["checkout", "--force", "--detach", expectedCommit]);
    const clone = await verifyClone({ sourcePath: source, destination, expectedCommit });
    const rootIdentity = await identityOf(destination, "read-only branch projection");
    const gitIdentity = await identityOf(clone.gitDir, "projection Git directory");
    const objectsIdentity = await identityOf(clone.objectDirectory, "projection object directory");
    if (rootIdentity !== createdIdentity) fail("IDENTITY_CHANGED", "projection directory changed during creation");
    let closed = false;
    const close = async () => {
      if (closed) return;
      await canonicalDirectory(parent, "read-only projections root");
      if (await identityOf(parent, "read-only projections root") !== parentIdentity) {
        fail("IDENTITY_CHANGED", "projection parent changed before close");
      }
      let current;
      try {
        current = await lstat(destination, { bigint: true });
      } catch (error) {
        if (error?.code === "ENOENT") {
          closed = true;
          return;
        }
        throw error;
      }
      if (current.isSymbolicLink() || !current.isDirectory()) {
        fail("IDENTITY_CHANGED", "projection path is no longer the created directory");
      }
      if (`${current.dev}:${current.ino}` !== rootIdentity) {
        fail("IDENTITY_CHANGED", "projection directory changed before close");
      }
      await directory(destination, "read-only branch projection");
      await rm(destination, { recursive: true, force: false });
      closed = true;
    };
    return Object.freeze({
      rootDir: root,
      projectionId,
      projectRoot: source,
      expectedCommit,
      projectionPath: destination,
      gitDir: clone.gitDir,
      objectDirectory: clone.objectDirectory,
      rootIdentity,
      gitIdentity,
      objectsIdentity,
      close,
    });
  } catch (error) {
    if (created) {
      try {
        await canonicalDirectory(parent, "read-only projections root");
        if (await identityOf(parent, "read-only projections root") !== parentIdentity) throw error;
        const current = await lstat(destination, { bigint: true }).catch(() => null);
        if (current && `${current.dev}:${current.ino}` === createdIdentity) {
          await directory(destination, "failed read-only branch projection");
          await rm(destination, { recursive: true, force: false });
        }
      } catch {
        // Preserve the original failure; only ever remove the directory this
        // invocation created and still owns.
      }
    }
    throw error;
  }
}

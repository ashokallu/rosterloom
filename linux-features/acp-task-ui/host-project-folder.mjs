// Subtree-only binding for an ACP project folder. The folder is a descendant of
// the owner-selected project root; agents see the descendant at /workspace and
// sibling folders and parent Git metadata stay hidden. This module never walks
// upward for Git, never mounts anything, and never writes the folder.
//
// Exact public shapes (frozen):
//   normalizeProjectFolderPath(relativePath)
//     -> string: the normalized POSIX relative path, or ProjectFolderError.
//   bindProjectFolder({ projectRoot, relativePath })
//     -> frozen { schema: "acp-project-folder-v1", projectRoot, relativePath,
//                 rootIdentity: { dev, ino }, identity: { dev, ino } }
//        where identities are decimal strings from bigint lstat.
//   verifyProjectFolderForLaunch(binding)
//     -> frozen { projectRoot, relativePath, rootIdentity, identity, targetPath }
//        proving the stored root and folder identities still hold.
//
// This binding identifies a strict descendant. Direct mounts recheck both
// identities before launch and expose only the selected directory.

import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const PROJECT_FOLDER_SCHEMA = "acp-project-folder-v1";

const MAX_PATH_BYTES = 4096;
const MAX_RELATIVE_BYTES = 512;
const MAX_DEPTH = 32;
const CONTROL = /[\0\r\n]/;
const AMBIENT_ROOTS = ["/", "/home", "/tmp", "/var", "/usr", "/etc", os.homedir()];
const BINDING_KEYS = Object.freeze(["schema", "projectRoot", "relativePath", "rootIdentity", "identity"]);

export class ProjectFolderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProjectFolderError";
    this.code = code;
    this.details = null;
  }
}

function fail(code, message) { throw new ProjectFolderError(code, message); }

const identityOf = info => ({ dev: info.dev.toString(), ino: info.ino.toString() });
const frozenIdentity = info => Object.freeze(identityOf(info));
const sameIdentity = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;

function rootStringCheck(value, code, message, ambientMessage) {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > MAX_PATH_BYTES ||
      !path.isAbsolute(value) || CONTROL.test(value) || path.normalize(value) !== value ||
      (value !== path.parse(value).root && value.endsWith(path.sep)))
    fail(code, message);
  if (AMBIENT_ROOTS.includes(value))
    fail(code, ambientMessage);
  return value;
}

function projectRootValue(value) {
  return rootStringCheck(value, "PROJECT_FOLDER_ROOT_INVALID",
    "project root must be an exact absolute directory path",
    "project root must be an exact checkout directory, not an ambient filesystem root");
}

// POSIX relative grammar. Pure string check; no filesystem access. Rejects
// empty, absolute, `.`/`..`/`.git` segments, doubled or trailing separators,
// and control characters. The backslash is rejected so a Windows-style
// separator cannot slip through as a literal filename character.
export function normalizeProjectFolderPath(relativePath) {
  if (typeof relativePath !== "string" || Buffer.byteLength(relativePath) === 0 ||
      Buffer.byteLength(relativePath) > MAX_RELATIVE_BYTES || CONTROL.test(relativePath) ||
      relativePath.includes("\\") || path.isAbsolute(relativePath) ||
      relativePath.startsWith("/") || relativePath.endsWith("/") ||
      path.posix.normalize(relativePath) !== relativePath)
    fail("PROJECT_FOLDER_PATH_INVALID", "project folder must be a normalized POSIX relative path");
  const segments = relativePath.split("/");
  if (segments.length > MAX_DEPTH ||
      segments.some(segment => segment === "" || segment === "." || segment === ".." || segment === ".git"))
    fail("PROJECT_FOLDER_PATH_INVALID", "project folder must be a normalized POSIX relative path");
  return relativePath;
}

async function canonicalDirectory(target, { missingCode, invalidCode }) {
  let info;
  try { info = await lstat(target, { bigint: true }); }
  catch (error) {
    if (error?.code === "ENOENT") fail(missingCode, "selected folder does not exist");
    fail("PROJECT_FOLDER_UNAVAILABLE", "selected folder cannot be inspected");
  }
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(target).catch(() => null) !== target)
    fail(invalidCode, "selected folder must be a canonical directory without symlink aliases");
  return { info, identity: frozenIdentity(info) };
}

// Every component under `root` must be a real directory. Any symlink, escape
// via realpath mismatch, cross-device subtree, or nested `.git` entry fails
// closed. The root's own canonicality and device are checked by the caller.
async function walkFolder(root, relativePath, rootDevice) {
  const segments = relativePath.split("/");
  let current = root;
  let info = null;
  for (const [position, segment] of segments.entries()) {
    current = path.join(current, segment);
    let entry;
    try { entry = await lstat(current, { bigint: true }); }
    catch (error) {
      if (error?.code === "ENOENT") fail("PROJECT_FOLDER_NOT_FOUND", "selected folder does not exist");
      fail("PROJECT_FOLDER_UNAVAILABLE", "selected folder cannot be inspected");
    }
    if (entry.isSymbolicLink()) fail("PROJECT_FOLDER_ALIAS", "selected folder must not contain symlink aliases");
    if (!entry.isDirectory()) fail("PROJECT_FOLDER_NOT_DIRECTORY", "selected folder must be a directory");
    if (entry.dev.toString() !== rootDevice)
      fail("PROJECT_FOLDER_CROSS_DEVICE", "selected folder must be on the same device as the project root");
    // An intermediate directory holding its own Git entry is a nested repository
    // or submodule; the leaf's own entry is checked below.
    if (position < segments.length - 1) {
      try { await lstat(path.join(current, ".git"), { bigint: true }); }
      catch (gitError) {
        if (gitError?.code !== "ENOENT") fail("PROJECT_FOLDER_GIT_ENTRY_INVALID", "a project subfolder must not sit inside a nested Git repository");
        info = entry; continue;
      }
      fail("PROJECT_FOLDER_GIT_ENTRY_INVALID", "a project subfolder must not sit inside a nested Git repository");
    }
    info = entry;
  }
  if (await realpath(current).catch(() => null) !== current)
    fail("PROJECT_FOLDER_ALIAS", "selected folder must be a canonical directory without symlink aliases");
  if (info.dev.toString() !== rootDevice)
    fail("PROJECT_FOLDER_CROSS_DEVICE", "selected folder must be on the same device as the project root");
  try {
    await lstat(path.join(current, ".git"), { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { target: current, identity: frozenIdentity(info) };
    fail("PROJECT_FOLDER_GIT_ENTRY_INVALID", "a project subfolder must not contain a nested Git repository");
  }
  fail("PROJECT_FOLDER_GIT_ENTRY_INVALID", "a project subfolder must not contain a nested Git repository");
}

function assertBinding(binding) {
  if (binding === null || typeof binding !== "object" || Array.isArray(binding) ||
      Object.keys(binding).length !== BINDING_KEYS.length ||
      Object.keys(binding).some(key => !BINDING_KEYS.includes(key)) ||
      binding.schema !== PROJECT_FOLDER_SCHEMA)
    fail("PROJECT_FOLDER_INVALID", "project folder binding is malformed");
  for (const key of ["rootIdentity", "identity"]) {
    const identity = binding[key];
    if (identity === null || typeof identity !== "object" || Array.isArray(identity) ||
        typeof identity.dev !== "string" || typeof identity.ino !== "string" ||
        !/^[0-9]+$/.test(identity.dev) || !/^[0-9]+$/.test(identity.ino))
      fail("PROJECT_FOLDER_INVALID", "project folder binding is malformed");
  }
  projectRootValue(binding.projectRoot);
  if (normalizeProjectFolderPath(binding.relativePath) !== binding.relativePath)
    fail("PROJECT_FOLDER_PATH_INVALID", "project folder must be a normalized POSIX relative path");
  return binding;
}

// Binds a canonical project descendant. No Git metadata is read; the parent
// repository is never inspected.
export async function bindProjectFolder(request) {
  if (request === null || typeof request !== "object" || Array.isArray(request) ||
      Object.keys(request).length !== 2 ||
      Object.keys(request).some(key => key !== "projectRoot" && key !== "relativePath"))
    fail("PROJECT_FOLDER_INVALID", "project folder request must contain only projectRoot and relativePath");
  const relativePath = normalizeProjectFolderPath(request.relativePath);
  const projectRoot = projectRootValue(request.projectRoot);
  const root = await canonicalDirectory(projectRoot, {
    missingCode: "PROJECT_FOLDER_NOT_FOUND", invalidCode: "PROJECT_FOLDER_ALIAS",
  });
  const folder = await walkFolder(projectRoot, relativePath, root.identity.dev);
  return Object.freeze({
    schema: PROJECT_FOLDER_SCHEMA, projectRoot, relativePath,
    rootIdentity: root.identity, identity: folder.identity,
  });
}

// Re-validates a stored binding immediately before a launch. Any root or
// folder replacement (missing, substituted, or re-pathed) refuses the launch
// as an identity change. A newly appearing nested `.git` stays specific.
export async function verifyProjectFolderForLaunch(binding) {
  assertBinding(binding);
  let root;
  try {
    root = await canonicalDirectory(binding.projectRoot, {
      missingCode: "PROJECT_FOLDER_NOT_FOUND", invalidCode: "PROJECT_FOLDER_ALIAS",
    });
  } catch (error) {
    if (error instanceof ProjectFolderError &&
        error.code === "PROJECT_FOLDER_GIT_ENTRY_INVALID") throw error;
    fail("PROJECT_FOLDER_IDENTITY_CHANGED", "project folder changed after it was bound; choose it again");
  }
  if (!sameIdentity(root.identity, binding.rootIdentity))
    fail("PROJECT_FOLDER_IDENTITY_CHANGED", "project folder changed after it was bound; choose it again");
  let folder;
  try {
    folder = await walkFolder(binding.projectRoot, binding.relativePath, root.identity.dev);
  } catch (error) {
    if (error instanceof ProjectFolderError &&
        error.code === "PROJECT_FOLDER_GIT_ENTRY_INVALID") throw error;
    fail("PROJECT_FOLDER_IDENTITY_CHANGED", "project folder changed after it was bound; choose it again");
  }
  if (!sameIdentity(folder.identity, binding.identity))
    fail("PROJECT_FOLDER_IDENTITY_CHANGED", "project folder changed after it was bound; choose it again");
  return Object.freeze({
    projectRoot: binding.projectRoot, relativePath: binding.relativePath,
    rootIdentity: Object.freeze({ ...root.identity }),
    identity: Object.freeze({ ...folder.identity }),
    targetPath: path.join(binding.projectRoot, binding.relativePath),
  });
}

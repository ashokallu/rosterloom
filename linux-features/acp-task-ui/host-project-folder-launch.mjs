// Host-side grant and launch checks for a project subfolder.
import path from "node:path";
import { bindProjectFolder, verifyProjectFolderForLaunch } from "./host-project-folder.mjs";

export const PROJECT_FOLDER_SCHEMA = "acp-project-folder-v1";
export const PROJECT_FOLDER_TARGET_MODES = Object.freeze([
  "read-only",
  "isolated-worktree",
  "current-branch",
]);

export class ProjectFolderLaunchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProjectFolderLaunchError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new ProjectFolderLaunchError(code, message);
}

const contained = (root, value) => value === root || value.startsWith(root + path.sep);

function isCanonicalAbsolute(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 &&
    path.isAbsolute(value) && path.normalize(value) === value && !/[\0\r\n]/.test(value);
}

// Stable sanitized error surface. Messages never carry absolute paths,
// thread/turn ids, or credential material; they carry only the relative
// shape needed for operator action.
function assertRelativeString(value) {
  if (typeof value !== "string") {
    fail("PROJECT_FOLDER_RELATIVE_INVALID", "project folder must be a project-relative string");
  }
  if (value.length === 0 || /\0/.test(value)) {
    fail("PROJECT_FOLDER_RELATIVE_INVALID", "project folder must be a non-empty relative string without NUL bytes");
  }
  if (/[\r\n]/.test(value)) {
    fail("PROJECT_FOLDER_RELATIVE_INVALID", "project folder must not contain line breaks");
  }
  if (path.isAbsolute(value)) {
    fail("PROJECT_FOLDER_RELATIVE_INVALID", "project folder must be relative to the selected project");
  }
  return value;
}

function assertBindingShape(binding) {
  if (binding === null || typeof binding !== "object" || Array.isArray(binding)) {
    fail("PROJECT_FOLDER_BINDING_INVALID", "project folder binding is malformed");
  }
  if (binding.schema !== PROJECT_FOLDER_SCHEMA) {
    fail("PROJECT_FOLDER_BINDING_INVALID", "project folder binding schema is not recognized");
  }
  if (!isCanonicalAbsolute(binding.projectRoot)) {
    fail("PROJECT_FOLDER_BINDING_INVALID", "project folder binding project root is malformed");
  }
  if (typeof binding.relativePath !== "string" || binding.relativePath.length === 0) {
    fail("PROJECT_FOLDER_BINDING_INVALID", "project folder binding relative path is malformed");
  }
  if (binding.relativePath === "." || binding.relativePath === "") {
    fail("PROJECT_FOLDER_BINDING_INVALID", "project folder must select a strict descendant of the project");
  }
  if (binding.rootIdentity == null || binding.identity == null) {
    fail("PROJECT_FOLDER_BINDING_INVALID", "project folder binding identity is missing");
  }
  // Binding identity may be {dev, ino} or "dev:ino"; both are accepted but
  // must be present and non-empty so launch can pin it.
  const identityOk = (v) =>
    (v !== null && typeof v === "object" && typeof v.dev === "string" && typeof v.ino === "string") ||
    (typeof v === "string" && /^[0-9]+:[0-9]+$/.test(v));
  if (!identityOk(binding.rootIdentity) || !identityOk(binding.identity)) {
    fail("PROJECT_FOLDER_BINDING_INVALID", "project folder binding identity is malformed");
  }
  return binding;
}

// Host-validates a manual project-relative selection and returns its
// immutable binding. The caller must already have validated projectRoot
// as the exact selected grant project. Never falls back to the whole
// project on failure.
export async function resolveProjectFolderBinding({ projectRoot, relativePath }) {
  if (!isCanonicalAbsolute(projectRoot)) {
    fail("PROJECT_FOLDER_PROJECT_ROOT_REQUIRED", "a selected canonical project is required for a project folder");
  }
  const raw = assertRelativeString(relativePath);
  let binding;
  try {
    binding = await bindProjectFolder({ projectRoot, relativePath: raw });
  } catch (error) {
    if (error instanceof ProjectFolderLaunchError) throw error;
    const code = typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code)
      ? error.code
      : "PROJECT_FOLDER_BINDING_INVALID";
    throw new ProjectFolderLaunchError(code, "project folder cannot be bound to the selected project");
  }
  assertBindingShape(binding);
  if (binding.projectRoot !== projectRoot || binding.relativePath !== raw) {
    fail("PROJECT_FOLDER_SCOPE_MISMATCH", "project folder binding does not match the selected project scope");
  }
  return binding;
}

// Scoped to the exact selected grant project/mode. Any mismatch,
// ambiguity, or unsafe retarget refuses closed.
export function assertProjectFolderMatchesGrant(binding, { projectRoot, targetMode } = {}) {
  assertBindingShape(binding);
  if (binding.projectRoot !== projectRoot) {
    fail("PROJECT_FOLDER_SCOPE_MISMATCH", "project folder is not scoped to the selected grant project");
  }
  if (targetMode != null && !PROJECT_FOLDER_TARGET_MODES.includes(targetMode)) {
    fail("PROJECT_FOLDER_SCOPE_MISMATCH", "project folder target mode is not recognized");
  }
  // Strict descendant check on the relative spelling. This mirrors the
  // binding worker's containment guarantee without trusting the renderer.
  const rel = binding.relativePath;
  if (typeof rel !== "string" || rel === "." || rel === "" || path.isAbsolute(rel)) {
    fail("PROJECT_FOLDER_SCOPE_MISMATCH", "project folder must select a strict descendant of the project");
  }
  const segments = rel.split(path.sep);
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    fail("PROJECT_FOLDER_SCOPE_MISMATCH", "project folder relative path is not normalized");
  }
  return true;
}

// Pins and rechecks the binding at launch. Returns the verified absolute
// targetPath. Never falls back to the whole project.
export async function verifyProjectFolderForLaunchBinding(binding) {
  assertBindingShape(binding);
  let verified;
  try {
    verified = await verifyProjectFolderForLaunch(binding);
  } catch (error) {
    if (error instanceof ProjectFolderLaunchError) throw error;
    const code = typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code)
      ? error.code
      : "PROJECT_FOLDER_TARGET_MISMATCH";
    throw new ProjectFolderLaunchError(code, "project folder changed after it was granted; choose it again");
  }
  const targetPath = verified?.targetPath ?? verified?.target ?? null;
  if (!isCanonicalAbsolute(targetPath)) {
    fail("PROJECT_FOLDER_TARGET_MISMATCH", "project folder launch target is malformed");
  }
  if (!contained(binding.projectRoot, targetPath) || targetPath === binding.projectRoot) {
    fail("PROJECT_FOLDER_TARGET_MISMATCH", "project folder launch target is outside the granted scope");
  }
  // The verified target must carry the binding's relative spelling.
  // Re-derive from the project root and compare exactly; normalization
  // drift is a retarget and must refuse.
  const rel = path.relative(binding.projectRoot, targetPath);
  if (rel !== binding.relativePath && path.normalize(rel) !== path.normalize(binding.relativePath)) {
    fail("PROJECT_FOLDER_TARGET_MISMATCH", "project folder launch target spelling changed");
  }
  return Object.freeze({ targetPath, binding });
}

// Read-only mount authority for a project-folder launch. Mounts ONLY the
// verified subfolder as /workspace. Parent .git, linked auxiliary
// metadata, and sibling directories are never mounted.
export function projectFolderReadOnlyMountArgs({ targetPath, projectRoot }) {
  if (!isCanonicalAbsolute(targetPath) || !isCanonicalAbsolute(projectRoot)) {
    fail("PROJECT_FOLDER_TARGET_MISMATCH", "project folder mount target is malformed");
  }
  if (!contained(projectRoot, targetPath) || targetPath === projectRoot) {
    fail("PROJECT_FOLDER_TARGET_MISMATCH", "project folder mount target is outside the granted scope");
  }
  return Object.freeze(["--ro-bind", targetPath, "/workspace"]);
}

// Trusted full-host cwd authority. Path is cwd only; sandbox policy is
// unchanged. Callers must already hold a launch-ready trusted selection.
export function projectFolderTrustedCwd({ targetPath, projectRoot }) {
  if (!isCanonicalAbsolute(targetPath) || !isCanonicalAbsolute(projectRoot)) {
    fail("PROJECT_FOLDER_TARGET_MISMATCH", "trusted host project folder cwd is malformed");
  }
  if (!contained(projectRoot, targetPath) || targetPath === projectRoot) {
    fail("PROJECT_FOLDER_TARGET_MISMATCH", "trusted host project folder cwd is outside the granted scope");
  }
  return targetPath;
}

// Host-only explicit journal approval. Returns true only when the injected
// host function returns === true for the exact tuple. Automatic plan,
// ordinary plan approval, booleans, and renderer-provided identity are
// never consulted. Missing function or any non-true value fails closed.
export function checkProjectFolderApproval({ threadId, turnId, relativePath, targetMode, agentKind, modelId, effortId }, checkFn) {
  if (typeof threadId !== "string" || threadId.length === 0 || threadId.length > 512) return false;
  if (typeof turnId !== "string" || turnId.length === 0 || turnId.length > 512) return false;
  if (typeof relativePath !== "string" || relativePath.length === 0 || relativePath === ".") return false;
  if (path.isAbsolute(relativePath)) return false;
  if (!PROJECT_FOLDER_TARGET_MODES.includes(targetMode)) return false;
  if (typeof agentKind !== "string" || agentKind.length === 0) return false;
  if (typeof modelId !== "string" || modelId.length === 0) return false;
  if (typeof effortId !== "string" || effortId.length === 0) return false;
  if (typeof checkFn !== "function") return false;
  try {
    const approved = checkFn(
      { sourceThreadId: threadId, sourceTurnId: turnId },
      { relativePath, targetMode, agentKind, modelId, effortId },
    );
    return approved === true;
  } catch {
    return false;
  }
}

// Same exact-tuple check, but returns the approval generation (a sha256 string)
// or null. Callers hold this value across awaits and compare it again before
// provider contact, so a different matching approval can never stand in.
export function projectFolderApprovalGeneration({ threadId, turnId, relativePath, targetMode, agentKind, modelId, effortId }, checkFn) {
  // Shape validation only; the stub never grants anything by itself.
  const tuple = { threadId, turnId, relativePath, targetMode, agentKind, modelId, effortId };
  if (typeof checkFn !== "function" || !checkProjectFolderApproval(tuple, () => true)) return null;
  try {
    const generation = checkFn({ sourceThreadId: threadId, sourceTurnId: turnId },
      { relativePath, targetMode, agentKind, modelId, effortId, wantGeneration: true });
    return typeof generation === "string" && /^sha256:[a-f0-9]{64}$/.test(generation) ? generation : null;
  } catch { return null; }
}

// Prompt-free reuse / resume / replacement / refresh guard. Confinement
// must be provable from the stored immutable binding; any absence,
// mismatch, or scope change refuses closed and never falls back to the
// whole project. Legacy unscoped (null/null) preserves behavior.
export function assertProjectFolderPreserved({ stored, requested }) {
  const hasStored = stored !== null && stored !== undefined;
  const hasRequested = requested !== null && requested !== undefined;
  if (!hasStored && !hasRequested) return true;
  if (hasStored && !hasRequested) {
    fail("PROJECT_FOLDER_SCOPE_MISSING", "the granted project folder scope is required for reuse and resume");
  }
  if (!hasStored && hasRequested) {
    fail("PROJECT_FOLDER_SCOPE_MISMATCH", "a project folder cannot be added to an unscoped session without a grant");
  }
  // Both present: byte-exact binding equality. Retargets, spelling
  // drift, and identity changes all refuse.
  if (JSON.stringify(stored) !== JSON.stringify(requested)) {
    fail("PROJECT_FOLDER_SCOPE_MISMATCH", "the project folder scope changed; the granted scope remains binding");
  }
  assertBindingShape(stored);
  return true;
}

// Scoped isolated binding: the exact canonical acp-project-folder-v1
// binding is passed unchanged to create/verify scoped entry points.
// The scoped store builds the subtree-only leaf; baseHead stays the
// parent HEAD provenance while scopedHead is the leaf HEAD.
export function isolatedProjectFolderScopeArg({ binding, targetPath }) {
  assertBindingShape(binding);
  if (targetPath !== undefined && targetPath !== null) {
    if (!isCanonicalAbsolute(targetPath) || !isCanonicalAbsolute(binding.projectRoot)) {
      fail("PROJECT_FOLDER_TARGET_MISMATCH", "isolated project folder scope is malformed");
    }
    if (targetPath !== path.join(binding.projectRoot, binding.relativePath)) {
      fail("PROJECT_FOLDER_TARGET_MISMATCH", "isolated project folder scope is outside the granted scope");
    }
  }
  return binding;
}

export function isScopedIsolatedRecord(record) {
  if (record === null || typeof record !== "object") return false;
  if (record.scopeKind === "scoped-isolated") return true;
  if (record.projectFolder !== undefined && record.projectFolder !== null) return true;
  if (record.worktree?.scopeKind === "scoped-isolated") return true;
  if (record.worktree?.projectFolder !== undefined && record.worktree.projectFolder !== null) return true;
  return false;
}

export function assertScopedAutomaticPathRefused(record) {
  if (isScopedIsolatedRecord(record)) {
    fail(
      "PROJECT_FOLDER_ISOLATED_SCOPE_UNSUPPORTED",
      "scoped isolated reuse, migration, and refresh are refused",
    );
  }
  return true;
}

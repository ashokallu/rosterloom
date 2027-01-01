// The host-capable launch path for a trusted full-host route.
//
// `host-trusted-host-access.mjs` decides whether a session may act with host
// authority and refuses to claim a process stopped without a scan. This module
// supplies the host-retained runtime and piped ACP launch mechanics consumed by
// the configured Codex adapter. A route is launch-ready only after the host
// owns a live owner selection for its exact retained runtime.
//
// Three properties matter more than the mechanics:
//
//   * a host launch is never silently substituted for a confined one, and a
//     failed host launch never falls back to a confined one;
//   * the launched process is bound by pid, start ticks, boot and process group,
//     so a recycled pid is not mistaken for the original;
//   * termination is observed, not asserted. Complete cleanup remains
//     unconfirmed for descendants that leave the owned process group.

import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { open, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  assertLaunchAccess, authorizeTrustedHost, createTrustedHostSession, normalizeRuntimeUpdateIdentity,
  isTrustedHostAuthorization, isTrustedHostSelection, isTrustedHostSession,
  TRUSTED_HOST_LAUNCH_READY, trustedHostCheckoutClaimForLaunch,
} from "./host-trusted-host-access.mjs";
import { beforeTransportRefusal } from "./host-catalog-lease.mjs";
import { DEFAULT_PROC_ROOT, parseProcStat } from "./host-writer-release-producer.mjs";

export const LAUNCH_SCHEMA = 1;
export const HOST_LAUNCH_MODE = "trusted-full-host";
export const TERMINATION_SIGNALS = Object.freeze(["SIGTERM", "SIGKILL"]);
const MAX_SCAN = 65_536;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
// A group write or a world write lets another account replace the executable
// between the check and the exec.
const FOREIGN_WRITE_BITS = 0o022;
// A setuid or setgid executable runs with authority the session does not have.
// `trusted-full-host` is the ordinary desktop account and explicitly does not
// imply root, so such a binary is outside the mode it claims.
const PRIVILEGE_BITS = 0o6000;
// AGY's pinned native ACP server is about 788 MiB. Hash through a stream so
// supporting that Desktop-owned executable does not allocate its full size.
const MAX_EXECUTABLE_BYTES = 1024 * 1024 * 1024;
const MAX_ARG_BYTES = 1024 * 1024;
const MAX_TOTAL_ARG_BYTES = 2 * 1024 * 1024;
const AGY_MAX_FRAME_BYTES = 16 * 1024 * 1024;
// Claude ACP frames can exceed the 1 MiB default on the trusted-host route;
// other agents keep the default bound.
const CLAUDE_MAX_FRAME_BYTES = 4 * 1024 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9_./:@+\[\]-]{0,127}$/u;
const HASH = /^[a-f0-9]{64}$/u;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Only a plan this module built may be launched. A plain object with the right
// schema and mode is a caller's claim, not an authorization.
const LAUNCH_PLANS = new WeakSet();
const RETAINED_RUNTIMES = new WeakSet();
const REUSED_HOST_CERTIFICATES = new WeakMap();

export function isHostLaunchPlan(value) {
  return value !== null && typeof value === "object" && LAUNCH_PLANS.has(value);
}

function reusedTrustedHostCertificate(plan, spawnTuple) {
  if (!isHostLaunchPlan(plan)) throw Error('ACP_REUSED_TRUSTED_HOST_PROOF_INVALID');
  const certificate = Object.freeze({});
  REUSED_HOST_CERTIFICATES.set(certificate, { plan, spawnTuple });
  return certificate;
}

// Called by the shared transport, which binds the returned authority to its
// own single-use proof and rechecks it at the synchronous spawn boundary.
export function consumeReusedTrustedHostCertificate(certificate, spawnTuple) {
  const claim = REUSED_HOST_CERTIFICATES.get(certificate);
  if (!claim) return false;
  REUSED_HOST_CERTIFICATES.delete(certificate);
  return claim.spawnTuple === spawnTuple && isHostLaunchPlan(claim.plan);
}

export function isHostRetainedRuntime(value) {
  return value !== null && typeof value === "object" && RETAINED_RUNTIMES.has(value);
}

function refuse(reason, detail) {
  return { ok: false, reason, detail: detail ?? null, plan: null };
}

function refuseLaunchAdmission(result, activeSessions) {
  const blocking = result.blocking ?? [];
  const refusal = { ...refuse(result.reason, result.detail), blocking };
  if (result.reason !== "concurrency-refused") return refusal;
  const cleanupHeld = blocking.some(conflict => activeSessions.some(session =>
    session.sessionId === conflict.sessionId && session.state === "cleanup-unconfirmed"));
  let detail = "Desktop could not verify that the trusted-host workspace reservations are separate.";
  if (cleanupHeld) detail = "A conflicting trusted-host reservation is waiting for process cleanup to be verified.";
  else if (blocking.some(conflict => conflict.reason === "session-already-active"))
    detail = "This session already holds a trusted-host reservation.";
  else if (blocking.some(conflict => conflict.reason === "workspace-overlap"))
    detail = "Another trusted-host session holds an overlapping workspace reservation.";
  // Both admission checks precede scope creation and the transport constructor.
  const error = Object.assign(new Error(detail), { code: "ACP_TRUSTED_HOST_CONCURRENCY_REFUSED" });
  return { ...refusal, startupError: beforeTransportRefusal(error) };
}

// The owner can replace or revoke a selection while its session is starting.
// That stays a refusal. Callers use this only where nothing was launched, so the
// host can report the message as unsent instead of holding the session.
function refuseRetiredSelection(reason, selection, cause = null) {
  const { revokedAt, revokedReason } = selection.snapshot();
  const detail = revokedAt !== null ? `the selection was revoked (${revokedReason})`
    : cause instanceof Error ? cause.message : "the selection is no longer current";
  const error = Object.assign(new Error(
    `Trusted host access changed before launch: ${detail}. No agent process was started.`),
  { code: "ACP_TRUSTED_HOST_SELECTION_RETIRED", launchReason: reason });
  return { ...refuse(reason, detail), startupError: beforeTransportRefusal(error) };
}

function validateLaunchFields({ command, args, cwd, env }) {
  if (typeof command !== "string" || !path.isAbsolute(command)) return "command-not-absolute";
  if (path.normalize(command) !== command || command.includes("..")) return "command-not-canonical";
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) return "malformed-args";
  if (args.length > 256) return "too-many-args";
  let argBytes = 0;
  for (const arg of args) {
    const bytes = Buffer.byteLength(arg);
    if (bytes > MAX_ARG_BYTES) return "argument-too-large";
    argBytes += bytes;
    if (argBytes > MAX_TOTAL_ARG_BYTES) return "arguments-too-large";
  }
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return "cwd-not-absolute";
  if (path.normalize(cwd) !== cwd || cwd.includes("..")) return "cwd-not-canonical";
  if (!isObject(env)) return "malformed-env";
  for (const key of Object.keys(env)) {
    if (!ENV_KEY.test(key)) return "malformed-env-key";
    if (typeof env[key] !== "string") return "malformed-env-value";
  }
  if (typeof env.PATH !== "string" || !env.PATH.split(":").every((part) => part.startsWith("/"))) {
    return "env-path-required";
  }
  return null;
}

async function sha256File(file, { hashFileImpl = null } = {}) {
  if (typeof hashFileImpl === "function") return hashFileImpl(file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
  const before = await handle.stat();
  if (!before.isFile() || before.size > MAX_EXECUTABLE_BYTES) throw new Error("retained executable is not a bounded regular file");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of handle.createReadStream({ autoClose: false })) {
    bytes += chunk.length;
    if (bytes > MAX_EXECUTABLE_BYTES) throw new Error("retained executable exceeds its byte bound");
    hash.update(chunk);
  }
  const after = await handle.stat();
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
    throw new Error("retained executable changed during hashing");
  return hash.digest("hex");
  } finally { await handle.close(); }
}

function runtimeDigest(runtime) {
  return createHash("sha256").update(JSON.stringify({
    schema: LAUNCH_SCHEMA,
    command: runtime.command,
    args: runtime.args,
    cwd: runtime.cwd,
    ...(runtime.cwdMode === "workspace" ? { cwdMode: "workspace" } : {}),
    env: Object.fromEntries(Object.keys(runtime.env).sort().map((key) => [key, runtime.env[key]])),
    executableSha256: runtime.executableSha256,
    dependencyClosureDigest: runtime.dependencyClosureDigest,
  })).digest("hex");
}

export function hostRetainedRuntimeDigest(runtime) {
  if (!isObject(runtime)) throw new TypeError("retained runtime identity is required");
  return runtimeDigest(runtime);
}

// The generic, harness-neutral runtime descriptor. Each ACP adapter owner calls
// `mintTrustedHostRuntimeDescriptor` with the pinned Desktop-owned runtime it
// already launches (executable, arguments, working directory, environment,
// executable digest and dependency-closure digest). The digest is recomputed
// here from those fields, so a descriptor cannot carry a digest for a different
// runtime, and the descriptor is branded so request-shaped data cannot stand in
// for one.
const RUNTIME_DESCRIPTORS = new WeakSet();

export function isTrustedHostRuntimeDescriptor(value) {
  return value !== null && typeof value === "object" && RUNTIME_DESCRIPTORS.has(value);
}

// Package updates are independent. A CLI upgrade cannot excuse a changed
// adapter dependency tree at the previous version, or vice versa.
const PACKAGE_VERSION = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
export function packageUpdateEvidence(system) {
  if (!isObject(system) || !PACKAGE_VERSION.test(system.cliVersion ?? "") ||
      !PACKAGE_VERSION.test(system.adapterVersion ?? "") ||
      !HASH.test(system.cliSha256 ?? "") || !HASH.test(system.adapterTreeSha256 ?? "")) {
    return null;
  }
  const optionalDigests = [system.commandSha256, system.codeModeHostSha256,
    system.adapterSha256, system.packageSha256];
  if (optionalDigests.some(value => value !== undefined && !HASH.test(value ?? ""))) {
    return null;
  }
  const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
  return Object.freeze({
    cliVersion: system.cliVersion,
    cliDigest: digest([system.cliSha256, system.commandSha256, system.codeModeHostSha256]),
    adapterVersion: system.adapterVersion,
    adapterDigest: digest([system.adapterSha256, system.packageSha256, system.adapterTreeSha256]),
  });
}

export function mintTrustedHostRuntimeDescriptor({ agentKind, command, args = [], cwd, env = {},
  cwdMode = "fixed", executableSha256, dependencyClosureDigest, updateAnchor = null, runtimeRevision = null,
  updateIdentity = null, updateSystem = null } = {}) {
  const identityEvidence = updateIdentity === null ? null : normalizeRuntimeUpdateIdentity(updateIdentity);
  if (updateIdentity !== null && identityEvidence === null) {
    return { ok: false, reason: "malformed-runtime", descriptor: null };
  }
  if ([updateAnchor, runtimeRevision].some(value => value !== null && !HASH.test(value))) {
    return { ok: false, reason: "malformed-runtime", descriptor: null };
  }
  const updatePackages = updateSystem === null ? null : packageUpdateEvidence(updateSystem);
  if (updateAnchor !== null && updateSystem !== null && updatePackages === null) {
    return { ok: false, reason: "malformed-runtime", descriptor: null };
  }
  if (!ID.test(agentKind ?? "") || !HASH.test(executableSha256 ?? "") ||
      !HASH.test(dependencyClosureDigest ?? "") || !["fixed", "workspace"].includes(cwdMode)) {
    return { ok: false, reason: "malformed-runtime", descriptor: null };
  }
  const malformed = validateLaunchFields({ command, args, cwd, env });
  if (malformed !== null) return { ok: false, reason: malformed, descriptor: null };
  const identity = { command, args: Object.freeze([...args]), cwd, env: Object.freeze({ ...env }),
    ...(cwdMode === "workspace" ? { cwdMode } : {}), executableSha256, dependencyClosureDigest };
  const descriptor = Object.freeze({
    schemaVersion: 1, agentKind, ...identity, runtimeDigest: runtimeDigest(identity),
    runtimeBindingComplete: false, launchState: "ready", launchReason: TRUSTED_HOST_LAUNCH_READY,
    // Not part of the launch identity. Digest of everything that must stay
    // fixed for a verified in-place executable update.
    ...(updateAnchor === null ? {} : { updateAnchor }),
    ...(updatePackages === null ? {} : { updatePackages }),
    // Lets a session already live on this runtime outlast an official update.
    ...(identityEvidence === null ? {} : { updateIdentity: identityEvidence }),
    // The adapter runtime revision observed with exactly these bytes.
    ...(runtimeRevision === null ? {} : { runtimeRevision }),
  });
  RUNTIME_DESCRIPTORS.add(descriptor);
  return { ok: true, reason: null, descriptor };
}

// A route is ready only after the retained executable has been resolved and
// hashed against its descriptor. A descriptor that cannot be proven registers a
// *held* route carrying the reason; it is never ready and never replaced by a
// sandbox. Registration stays path-bound: `runtimeBindingComplete` is false.
export async function registerTrustedHostRuntimeRoute({ routes, descriptor, routeId = null,
  authorizedUid = process.getuid?.(), realpathImpl = realpath, statImpl = stat,
  hashFileImpl = null, mayRegister = null, replaceExisting = false } = {}) {
  if (typeof routes?.register !== "function") return { ok: false, state: "unregistered", reason: "route-registry-unavailable", route: null };
  if (!isTrustedHostRuntimeDescriptor(descriptor)) {
    return { ok: false, state: "unregistered", reason: "descriptor-not-host-minted", route: null };
  }
  if (runtimeDigest(descriptor) !== descriptor.runtimeDigest) {
    return { ok: false, state: "unregistered", reason: "runtime-was-altered", route: null };
  }
  const id = routeId ?? `${descriptor.agentKind}-trusted-host`;
  let proof = { ok: false, reason: "invalid-authorized-uid" };
  if (Number.isSafeInteger(authorizedUid) && authorizedUid >= 0) {
    const executable = await resolveTrustedExecutable({ command: descriptor.command, authorizedUid,
      realpathImpl, statImpl });
    if (!executable.ok) proof = { ok: false, reason: executable.reason };
    // The launch digest covers the resolved path, so a descriptor naming a
    // symlink would be ready here and refused at launch. Hold it instead.
    else if (executable.resolvedCommand !== descriptor.command) {
      proof = { ok: false, reason: "command-not-resolved" };
    } else {
      try {
        const observed = await sha256File(executable.resolvedCommand, { hashFileImpl });
        proof = observed === descriptor.executableSha256 ? { ok: true, reason: null }
          : { ok: false, reason: "command-digest-mismatch" };
      } catch { proof = { ok: false, reason: "command-unreadable" }; }
    }
  }
  const ready = proof.ok === true;
  if (typeof mayRegister === "function" && mayRegister() !== true)
    return { ok: false, state: "unregistered", reason: "registration-retired", route: null };
  // A failed refresh is evidence about the candidate, not permission to
  // replace a working route and break grants that already use it.
  const previous = replaceExisting ? routes.get?.(id) : null;
  if (!ready && previous?.launchReady === true)
    return { ok: false, state: "held", reason: proof.reason, route: previous };
  let route;
  try {
    route = routes.register(descriptor.agentKind, {
      routeId: id, accessModes: [HOST_LAUNCH_MODE], runtimeDigest: descriptor.runtimeDigest,
      runtimeDescriptor: descriptor, launchReady: ready,
      replace: replaceExisting,
      launchReason: ready ? TRUSTED_HOST_LAUNCH_READY : `the retained runtime is not proven: ${proof.reason}`,
    });
  } catch (error) {
    return { ok: false, state: "unregistered", reason: "route-registration-refused",
      detail: error instanceof Error ? error.message : String(error), route: null };
  }
  return { ok: ready, state: ready ? "ready" : "held", reason: ready ? null : proof.reason, route };
}

// A host runtime registry mints this descriptor after resolving and hashing the
// exact retained executable. The descriptor is opaque so request-shaped data
// cannot substitute a different command, environment or digest.
export async function createHostRetainedRuntime({
  routeId, agentKind, modelId, effortId, command, args = [], cwd, env = {},
  cwdMode = "fixed", executableSha256, dependencyClosureDigest, expiresAt = null,
  authorizedUid = process.getuid?.(),
  realpathImpl = realpath, statImpl = stat, hashFileImpl = null,
} = {}) {
  if (![routeId, agentKind, effortId].every((value) => ID.test(value ?? '')) ||
      !MODEL_ID.test(modelId ?? '') || !HASH.test(executableSha256 ?? '') ||
      !HASH.test(dependencyClosureDigest ?? '') || !["fixed", "workspace"].includes(cwdMode) ||
      !Number.isSafeInteger(authorizedUid) || authorizedUid < 0 ||
      expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt < 1)) {
    return { ok: false, reason: "malformed-runtime", runtime: null };
  }
  const malformed = validateLaunchFields({ command, args, cwd, env });
  if (malformed !== null) return { ok: false, reason: malformed, runtime: null };
  const executable = await resolveTrustedExecutable({ command, authorizedUid, realpathImpl, statImpl });
  if (!executable.ok) return { ok: false, reason: executable.reason,
    detail: executable.detail ?? null, runtime: null };
  let observedSha256;
  try { observedSha256 = await sha256File(executable.resolvedCommand, { hashFileImpl }); }
  catch (error) {
    return { ok: false, reason: "command-unreadable",
      detail: error instanceof Error ? error.message : String(error), runtime: null };
  }
  if (observedSha256 !== executableSha256) {
    return { ok: false, reason: "command-digest-mismatch", runtime: null };
  }
  const base = Object.freeze({
    routeId, agentKind, modelId, effortId, accessMode: HOST_LAUNCH_MODE,
    command: executable.resolvedCommand, args: Object.freeze([...args]), cwd,
    env: Object.freeze({ ...env }), ...(cwdMode === "workspace" ? { cwdMode } : {}),
    executableSha256, dependencyClosureDigest,
    authorizedUid, expiresAt,
    executableIdentity: Object.freeze({ ...executable.identity }),
  });
  const runtime = Object.freeze({ ...base, runtimeDigest: runtimeDigest(base) });
  RETAINED_RUNTIMES.add(runtime);
  return { ok: true, reason: null, runtime };
}

export async function verifyHostRetainedRuntime({ runtime, now = () => Date.now(),
  realpathImpl = realpath, statImpl = stat, hashFileImpl = null } = {}) {
  if (!isHostRetainedRuntime(runtime)) return { ok: false, reason: "runtime-not-host-owned" };
  if (runtime.expiresAt !== null && now() >= runtime.expiresAt) {
    return { ok: false, reason: "runtime-expired" };
  }
  if (runtimeDigest(runtime) !== runtime.runtimeDigest) return { ok: false, reason: "runtime-was-altered" };
  const executable = await resolveTrustedExecutable({ command: runtime.command,
    authorizedUid: runtime.authorizedUid, realpathImpl, statImpl });
  if (!executable.ok) return executable;
  if (executable.resolvedCommand !== runtime.command ||
      executable.identity.dev !== runtime.executableIdentity.dev ||
      executable.identity.ino !== runtime.executableIdentity.ino ||
      executable.identity.size !== runtime.executableIdentity.size ||
      executable.identity.mode !== runtime.executableIdentity.mode ||
      executable.identity.uid !== runtime.executableIdentity.uid) {
    return { ok: false, reason: "runtime-identity-changed", executable };
  }
  let observedSha256;
  try { observedSha256 = await sha256File(runtime.command, { hashFileImpl }); }
  catch (error) {
    return { ok: false, reason: "runtime-unreadable",
      detail: error instanceof Error ? error.message : String(error) };
  }
  if (observedSha256 !== runtime.executableSha256) {
    return { ok: false, reason: "runtime-digest-changed" };
  }
  return { ok: true, reason: null, runtime, executable };
}

// Check the executable and launch the resolved path, so repointing the original
// symlink does not redirect the launch. This does not pin the resolved inode;
// a production caller must also bind the Desktop-owned runtime closure.
export async function resolveTrustedExecutable({ command, authorizedUid,
  realpathImpl = realpath, statImpl = stat } = {}) {
  if (typeof command !== "string" || !path.isAbsolute(command)) {
    return { ok: false, reason: "command-not-absolute", resolvedCommand: null, identity: null };
  }
  let resolved;
  try {
    resolved = await realpathImpl(command);
  } catch (error) {
    const code = error?.code ?? "UNKNOWN";
    return { ok: false, reason: code === "ENOENT" ? "command-not-found" : "command-unreadable",
      resolvedCommand: null, identity: null, detail: code };
  }
  if (typeof resolved !== "string" || !path.isAbsolute(resolved) || path.normalize(resolved) !== resolved) {
    return { ok: false, reason: "command-not-canonical", resolvedCommand: null, identity: null };
  }
  let info;
  try {
    info = await statImpl(resolved);
  } catch (error) {
    return { ok: false, reason: "command-unreadable", resolvedCommand: resolved, identity: null,
      detail: error?.code ?? "UNKNOWN" };
  }
  if (typeof info?.isFile !== "function" || !info.isFile()) {
    return { ok: false, reason: "command-not-a-regular-file", resolvedCommand: resolved, identity: null };
  }
  // The executable belongs to root or to the account the session is authorized
  // as. Any other owner could replace it without the desktop user's consent.
  if (info.uid !== 0 && info.uid !== authorizedUid) {
    return { ok: false, reason: "command-not-owned", resolvedCommand: resolved, identity: null,
      detail: `uid ${info.uid}` };
  }
  if ((info.mode & FOREIGN_WRITE_BITS) !== 0) {
    return { ok: false, reason: "command-writable-by-others", resolvedCommand: resolved, identity: null,
      detail: (info.mode & 0o7777).toString(8) };
  }
  if ((info.mode & PRIVILEGE_BITS) !== 0) {
    return { ok: false, reason: "command-escalates-privilege", resolvedCommand: resolved, identity: null,
      detail: (info.mode & 0o7777).toString(8) };
  }
  return { ok: true, reason: null, resolvedCommand: resolved,
    identity: { uid: info.uid, mode: info.mode & 0o7777, size: info.size, dev: info.dev, ino: info.ino } };
}

// The identity the kernel reports for the launched process. The authorization
// names the OS account the session may act as; the launch proves the process
// actually runs as that account.
function parseProcessUid(text) {
  const match = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/mu.exec(String(text));
  if (!match) return null;
  return { realUid: Number(match[1]), effectiveUid: Number(match[2]),
    savedUid: Number(match[3]), fsUid: Number(match[4]) };
}

async function readProcessOsIdentity({ pid, procRoot = DEFAULT_PROC_ROOT, readFileImpl = readFile } = {}) {
  const text = await readFileImpl(`${procRoot}/${pid}/status`, "utf8");
  const parsed = parseProcessUid(text);
  if (!parsed) throw new Error("process OS identity is unreadable");
  return parsed;
}

// A launch plan is derived from a host authorization and a host-minted retained
// runtime. Request data can name neither the executable nor its environment.
export function createHostLaunchPlan({ authorized, runtime, now = () => Date.now() } = {}) {
  // A plan must be derived from an authorization this host granted. Checking
  // only `ok`, `accessMode` and a few identifiers accepts a caller-built object
  // that never passed the access checks.
  if (!isTrustedHostAuthorization(authorized)) return refuse("not-authorized");
  if (authorized.ok !== true) return refuse("not-authorized");
  const access = assertLaunchAccess({ authorized, attempted: HOST_LAUNCH_MODE });
  if (!access.ok) return refuse(access.reason, access.authorizedMode ?? null);
  if (!isHostRetainedRuntime(runtime)) return refuse("runtime-not-host-owned");
  if (runtime.expiresAt !== null && now() >= runtime.expiresAt) return refuse("runtime-expired");
  for (const field of ["routeId", "agentKind", "modelId", "effortId", "accessMode"]) {
    if (runtime[field] !== authorized[field]) return refuse("runtime-route-mismatch", field);
  }
  if (runtime.runtimeDigest !== authorized.runtimeDigest) return refuse("runtime-digest-mismatch");
  if (runtime.authorizedUid !== authorized.osUid) return refuse("runtime-os-mismatch");
  if (runtime.cwdMode === "workspace" && !authorized.workspaceClaim)
    return refuse("workspace-claim-required");
  const plan = Object.freeze({
      schema: LAUNCH_SCHEMA,
      accessMode: HOST_LAUNCH_MODE,
      selectionId: authorized.selectionId,
      routeId: authorized.routeId,
      taskId: authorized.taskId,
      turnId: authorized.turnId,
      sessionId: authorized.sessionId,
      bootId: authorized.bootId,
      ownerEpoch: authorized.ownerEpoch,
      agentKind: authorized.agentKind,
      modelId: authorized.modelId,
      effortId: authorized.effortId,
      osUid: authorized.osUid,
      runtime,
      runtimeDigest: runtime.runtimeDigest,
      command: runtime.command,
      args: runtime.args,
      cwd: runtime.cwdMode === "workspace" ? authorized.workspaceClaim.root : runtime.cwd,
      ...(authorized.workspaceClaim ? { workspaceClaim: authorized.workspaceClaim } : {}),
      env: runtime.env,
      // Recorded so the activity view can say what the OS account can actually
      // do, not what the mode is called.
      effectiveAccess: Object.freeze({ ...authorized.authority }),
      runtimeBindingComplete: false,
  });
  LAUNCH_PLANS.add(plan);
  return { ok: true, reason: null, plan };
}

// Bind the owner's host-derived selection to the configured retained runtime,
// then start the existing ACP stdio transport without Bubblewrap. The adapter
// remains responsible only for its normal ACP session protocol.
export async function createTrustedHostTransportForSelection({
  selection, routes, sessionId, StdioJsonRpcTransport,
  now = () => Date.now(), assertSelectionCurrent = null, activeSessions = [],
  resolveCurrentSelection = null,
  procRoot = DEFAULT_PROC_ROOT, readFileImpl = readFile,
  realpathImpl = realpath, statImpl = stat, scan = null, readyTimeoutMs = 5_000,
  activeRegistry = null, workspaceClaim = null, hostAdmission = null,
  prepareLaunch = null, cleanupLaunch = null, scopeManager = null, resumeAttemptId = null,
} = {}) {
  if (!isTrustedHostSelection(selection)) return refuse("no-selection");
  if (typeof routes?.get !== "function" || typeof routes?.runtime !== "function") {
    return refuse("route-registry-unavailable");
  }
  if (typeof StdioJsonRpcTransport !== "function") return refuse("acp-transport-unavailable");
  if (resolveCurrentSelection !== null && typeof resolveCurrentSelection !== "function")
    return refuse("current-selection-unavailable");
  if (typeof sessionId !== "string" || !ID.test(sessionId)) return refuse("malformed-session-id");
  if ((prepareLaunch !== null || cleanupLaunch !== null) &&
      (typeof prepareLaunch !== "function" || typeof cleanupLaunch !== "function")) {
    return refuse("host-launch-lifecycle-unavailable");
  }

  const selected = selection.snapshot();
  if (selected.launchState !== "ready") return refuseRetiredSelection("selection-not-ready", selection);
  if (selected.revokedAt !== null) return refuseRetiredSelection("grant-revoked", selection);
  if (now() >= selected.expiresAt)
    return refuseRetiredSelection("selection-expired", selection, new Error("the selection expired"));
  const route = routes.get(selected.routeId, selected.runtimeDigest);
  if (route === null || route.launchReady !== true) {
    return refuse("route-unavailable");
  }
  if (route.kind !== selected.agentKind || route.runtimeDigest !== selected.runtimeDigest) {
    return refuse("route-mismatch");
  }
  const runtimeDescriptor = routes.runtime(selected.routeId, selected.runtimeDigest);
  if (!isObject(runtimeDescriptor) || runtimeDescriptor.runtimeDigest !== selected.runtimeDigest ||
      runtimeDescriptor.agentKind !== selected.agentKind ||
      typeof runtimeDescriptor.command !== "string" || !path.isAbsolute(runtimeDescriptor.command) ||
      !Array.isArray(runtimeDescriptor.args) ||
      typeof runtimeDescriptor.cwd !== "string" || !path.isAbsolute(runtimeDescriptor.cwd) ||
      !isObject(runtimeDescriptor.env) ||
      !HASH.test(runtimeDescriptor.executableSha256 ?? "") ||
      !HASH.test(runtimeDescriptor.dependencyClosureDigest ?? "")) {
    return refuse("runtime-descriptor-unavailable");
  }

  const retained = await createHostRetainedRuntime({
    routeId: selected.routeId,
    agentKind: selected.agentKind,
    modelId: selected.modelId,
    effortId: selected.effortId,
    command: runtimeDescriptor.command,
    args: [...runtimeDescriptor.args],
    cwd: runtimeDescriptor.cwd,
    cwdMode: runtimeDescriptor.cwdMode ?? "fixed",
    env: { ...runtimeDescriptor.env },
    executableSha256: runtimeDescriptor.executableSha256,
    dependencyClosureDigest: runtimeDescriptor.dependencyClosureDigest,
    expiresAt: selected.expiresAt,
    authorizedUid: selected.osUid,
    realpathImpl,
    statImpl,
  });
  if (!retained.ok) return refuse(retained.reason, retained.detail ?? null);
  if (retained.runtime.runtimeDigest !== selected.runtimeDigest) {
    return refuse("runtime-digest-mismatch");
  }
  // Verifying the runtime yields, and nothing is reserved or prepared yet.
  try { selection.assertCurrent(); }
  catch (error) { return refuseRetiredSelection("selection-changed", selection, error); }

  workspaceClaim = trustedHostCheckoutClaimForLaunch(workspaceClaim, resolveCurrentSelection, sessionId);
  const liveSelection = { ...selected, revoked: selected.revokedAt !== null };
  const liveSession = {
    sessionId,
    selectionId: selected.selectionId,
    routeId: selected.routeId,
    agentKind: selected.agentKind,
    modelId: selected.modelId,
    effortId: selected.effortId,
    taskId: selected.taskId,
    turnId: selected.turnId,
    ownerEpoch: selected.ownerEpoch,
    bootId: selected.bootId,
    osIdentity: { uid: selected.osUid },
    // The workspace the owner chose for this model. It is declared by the host
    // and is independent of the process authority being launched.
    workspaceClaim,
  };
  // Authorization and the registry reservation run back to back with no await,
  // so a concurrent launch cannot be admitted between the check and the claim.
  const checkoutStartupDeadline = performance.now() + Math.min(30_000, selected.expiresAt - now());
  const currentActive = () => [...(Array.isArray(activeSessions) ? activeSessions : []),
    ...(activeRegistry?.list?.({ sessionId, workspaceClaim }) ?? [])];
  const authorize = (active) => authorizeTrustedHost({
    selection: liveSelection,
    session: liveSession,
    request: {
      operation: "launch",
      accessMode: "trusted-full-host",
      osIdentity: liveSession.osIdentity,
    },
    routes,
    now,
    activeSessions: active,
    hostAdmission,
  });
  let active = currentActive();
  let authorized = authorize(active);
  // The host admits verified shared checkouts after the peer has bound its
  // process. Give that short startup phase a chance to finish without
  // weakening the overlap or cleanup checks. A launch admitted before its
  // session record existed joins that peer directly and never waits here.
  while (authorized.reason === "concurrency-refused" &&
      await activeRegistry?.waitForCheckoutStartup?.(workspaceClaim, authorized.blocking,
        checkoutStartupDeadline - performance.now())) {
    try { selection.assertCurrent(); }
    catch (error) {
      return { ...refuse("selection-changed"), startupError: beforeTransportRefusal(error) };
    }
    active = currentActive();
    authorized = authorize(active);
  }
  if (!authorized.ok) return refuseLaunchAdmission(authorized, active);
  let lease = null;
  if (activeRegistry !== null) {
    if (typeof activeRegistry.reserve !== "function") return refuse("active-registry-unavailable");
    const reserved = activeRegistry.reserve({ sessionId, workspaceClaim,
      routeId: selected.routeId, agentKind: selected.agentKind, modelId: selected.modelId });
    if (!reserved.ok) return refuseLaunchAdmission(reserved, active);
    lease = reserved.lease;
  }
  // Nothing has spawned until the stdio launcher says so; a refusal before then
  // releases the claim, and a failure after it keeps the claim until cleanup is
  // confirmed.
  const releaseUnstarted = (reason) => { lease?.settle({ confirmed: true, reason }); };

  let hostSession;
  let plan;
  try {
    hostSession = createTrustedHostSession({
      selection: liveSelection,
      session: liveSession,
      now,
    });
    plan = createHostLaunchPlan({ authorized, runtime: retained.runtime, now });
  } catch (error) {
    releaseUnstarted("launch-contract-error");
    return refuse("launch-contract-error", error instanceof Error ? error.message : String(error));
  }
  if (!plan.ok) { releaseUnstarted(plan.reason); return plan; }
  let transportStarted = false;
  const assertCurrent = (current) => {
    const active = transportStarted && resolveCurrentSelection !== null
      ? resolveCurrentSelection() : selection;
    if (!isTrustedHostSelection(active)) throw new Error("trusted-host current selection unavailable");
    active.assertCurrent();
    const observed = active.snapshot();
    const observedRoute = routes.get(observed.routeId, selected.runtimeDigest);
    if (["routeId", "agentKind", "modelId", "effortId", "taskId", "bootId", "osUid", "accessMode"]
        .some(field => observed[field] !== selected[field]) ||
        observed.launchState !== "ready" ||
        observedRoute?.launchReady !== true ||
        observedRoute?.runtimeDigest !== selected.runtimeDigest) {
      throw new Error("trusted-host route changed");
    }
    if (typeof assertSelectionCurrent === "function") assertSelectionCurrent(current);
    return active;
  };
  if (prepareLaunch !== null) {
    try {
      assertCurrent(hostSession.snapshot());
      await prepareLaunch();
    } catch (error) {
      try { await cleanupLaunch({ evidence: { executionPossible: false } }); } catch {}
      releaseUnstarted("host-launch-preparation-failed");
      return refuse("host-launch-preparation-failed", error instanceof Error ? error.message : String(error));
    }
  }
  let scopeHandle = null;
  if (scopeManager !== null) {
    try { scopeHandle = await scopeManager.prepare(sessionId, { resumeAttemptId }); }
    catch (error) {
      try { await cleanupLaunch?.({ evidence: { executionPossible: false } }); } catch {}
      releaseUnstarted('host-scope-preparation-failed');
      return refuse('host-scope-preparation-failed', error instanceof Error ? error.message : String(error));
    }
  }
  let started;
  try {
    started = await createTrustedHostStdioTransport({
      plan: plan.plan,
      session: hostSession,
      StdioJsonRpcTransport,
      assertCurrent,
      readyTimeoutMs,
      procRoot,
      readFileImpl,
      realpathImpl,
      statImpl,
      scan,
      lease,
      scopeManager,
      scopeHandle,
    });
  } catch (error) {
    // The launcher reports its own failures; an exception means it could not
    // say whether anything ran, so the claim stays until the owner resolves it.
    lease?.settle({ confirmed: false, reason: "launcher-threw" });
    return refuse("launch-contract-error", error instanceof Error ? error.message : String(error));
  }
  // A refusal before the transport constructor ran spawned nothing. A failure
  // after it already settled the lease inside the launcher, so this is a no-op.
  if (started.ok) transportStarted = true;
  if (!started.ok && started.cleanup?.executionPossible !== true) {
    let unstartedConfirmed = scopeHandle === null;
    if (scopeHandle) {
      try { unstartedConfirmed = await scopeManager.abandonUnstarted(scopeHandle) === true; }
      catch { unstartedConfirmed = false; }
    }
    if (unstartedConfirmed) releaseUnstarted(started.reason);
    else lease?.settle({ confirmed: false, reason: 'scope-abandon-unconfirmed' });
    let cleanupConfirmed = unstartedConfirmed;
    if (cleanupLaunch !== null) {
      try { await cleanupLaunch({ evidence: { executionPossible: false } }); }
      catch { cleanupConfirmed = false; }
    }
    if (cleanupConfirmed) started = { ...started, cleanup: { ...started.cleanup,
      confirmed: true, executionPossible: false } };
    if (cleanupConfirmed) {
      try { selection.assertCurrent(); }
      catch (error) {
        started = { ...started, startupError: refuseRetiredSelection(started.reason, selection, error).startupError };
      }
    }
  } else if (!started.ok && started.cleanup?.wireCleanup?.status === "CONFIRMED_EMPTY" && cleanupLaunch !== null) {
    try { await cleanupLaunch({ evidence: started.cleanup.wireCleanup }); } catch {}
  }
  return { ...started, workspaceClaim, coexisting: authorized.coexisting,
    overlapBasis: authorized.overlapBasis, hostWideNonOverlapProven: false };
}

// Read one process identity from the host. The same parse the release producer
// uses, so a launch and a release cannot disagree about what a pid is.
export async function readProcessIdentity({ pid, procRoot = DEFAULT_PROC_ROOT, readFileImpl = readFile } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new TypeError("process identity needs a pid");
  const text = await readFileImpl(`${procRoot}/${pid}/stat`, "utf8");
  const parsed = parseProcStat(text);
  if (!parsed || parsed.pid !== pid) throw new Error("process identity is unreadable");
  return parsed;
}

async function readBootId({ procRoot = DEFAULT_PROC_ROOT, readFileImpl = readFile } = {}) {
  const raw = await readFileImpl(`${procRoot}/sys/kernel/random/boot_id`, "utf8");
  const value = String(raw).trim();
  if (!/^[a-f0-9-]{8,64}$/u.test(value)) throw new Error("host boot identity is unreadable");
  return value;
}

// A numeric pid from a failed launch is not proof that the same process group
// still exists. Without a bound, race-safe process handle, neither signaling
// that group nor an empty scan proves cleanup. Keep the failure visible until
// a gated launch and scoped termination can account for the process.
export async function reapSpawned({ pid } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return { confirmed: false, reason: "no-pid" };
  return { confirmed: false, reason: "identity-unbound", signalAttempted: false };
}

// Launch with host authority. `detached: true` puts the child in its own
// process group and session, which is what makes the owned-group scan possible;
// `shell: false` keeps an argument from becoming a command.
export async function launchTrustedHost({ plan, session, spawnImpl = nodeSpawn,
  procRoot = DEFAULT_PROC_ROOT, readFileImpl = readFile, realpathImpl = realpath, statImpl = stat } = {}) {
  // A plan is only launchable if this module minted it. Re-checking the shape
  // would accept a caller-built object with the same fields.
  if (!isHostLaunchPlan(plan)) return refuse("plan-not-authorized");
  if (plan.schema !== LAUNCH_SCHEMA) return refuse("malformed-plan");
  if (plan.accessMode !== HOST_LAUNCH_MODE) return refuse("access-mode-mismatch", plan.accessMode);
  // Defence in depth: the plan was validated at creation, and the values that
  // decide what runs are checked again here.
  if (typeof plan.command !== "string" || !path.isAbsolute(plan.command)) return refuse("command-not-absolute");
  if (typeof plan.cwd !== "string" || !path.isAbsolute(plan.cwd)) return refuse("cwd-not-absolute");
  if (!isTrustedHostSession(session) || typeof session.bindProcess !== "function" ||
      typeof session.snapshot !== "function" || typeof session.mayStartWork !== "function") return refuse("no-session");
  const snapshot = session.snapshot();
  for (const field of ["selectionId", "routeId", "taskId", "turnId", "sessionId", "bootId", "ownerEpoch",
    "agentKind", "modelId", "effortId", "accessMode", "osUid"]) {
    if (snapshot?.[field] !== plan[field]) return refuse("session-binding-changed", field);
  }
  if (snapshot.workspaceClaim?.root !== plan.workspaceClaim?.root ||
      snapshot.workspaceClaim?.targetMode !== plan.workspaceClaim?.targetMode ||
      plan.runtime.cwdMode === "workspace" && snapshot.workspaceClaim?.root !== plan.cwd)
    return refuse("workspace-binding-changed");
  const allowed = session.mayStartWork();
  if (!allowed.ok) return refuse(allowed.reason);

  // Recheck the retained runtime immediately before launch. This is still a
  // path-bound verification, not an at-exec object binding, so the plan keeps
  // runtimeBindingComplete=false.
  const retained = await verifyHostRetainedRuntime({ runtime: plan.runtime, realpathImpl, statImpl });
  if (!retained.ok) return refuse(retained.reason, retained.detail ?? null);
  if (plan.runtime.cwdMode === "workspace") {
    try {
      const root = await realpathImpl(plan.cwd), info = await statImpl(root);
      if (root !== plan.cwd || !info.isDirectory()) return refuse("workspace-not-canonical");
    } catch { return refuse("workspace-not-canonical"); }
  }
  const executable = retained.executable;

  let child;
  try {
    child = spawnImpl(executable.resolvedCommand, plan.args, {
      cwd: plan.cwd, env: plan.env, detached: true, shell: false, stdio: "ignore",
    });
  } catch (error) {
    return refuse("spawn-failed", error instanceof Error ? error.message : String(error));
  }
  // A spawn that fails asynchronously (ENOENT, EACCES) emits `error` on the
  // child. Without a listener that becomes an unhandled event and takes the
  // host process down.
  const spawnError = await new Promise((resolve) => {
    if (!child || typeof child.once !== "function") { resolve(null); return; }
    let settled = false;
    const done = (error) => { if (!settled) { settled = true; resolve(error); } };
    child.once("error", done);
    child.once("spawn", () => done(null));
    // A mock spawner may not emit either event; the pid check below covers it.
    setTimeout(() => done(null), 0).unref?.();
  });
  if (spawnError) return refuse("spawn-failed", spawnError?.code ?? String(spawnError));
  if (!Number.isSafeInteger(child?.pid) || child.pid < 1) return refuse("spawn-failed", "no-pid");

  // The child may exit before its identity is readable. That is a launch that
  // produced no bindable process, not a successful one.
  // An unbound failure may leave a process running. Do not signal a group that
  // might have been recycled; report the unresolved cleanup to the caller.
  const abandon = async (reason, detail) => {
    const cleanup = await reapSpawned({ pid: child.pid, procRoot, readFileImpl });
    // Keep the original ChildProcess object so a host owner can observe its
    // later exit. It is not a pidfd or permission to signal a recycled group.
    return { ok: false, reason, detail: detail ?? null, plan, pid: child.pid, process: null, handle: child, cleanup };
  };
  let identity;
  let bootId;
  let osIdentity;
  try {
    identity = await readProcessIdentity({ pid: child.pid, procRoot, readFileImpl });
    bootId = await readBootId({ procRoot, readFileImpl });
    osIdentity = await readProcessOsIdentity({ pid: child.pid, procRoot, readFileImpl });
  } catch (error) {
    return abandon("identity-unavailable", error instanceof Error ? error.message : String(error));
  }
  // The authorization names the OS account the session may act as. The kernel
  // reports what the launched process actually is, and a difference means the
  // launch is not the session it was authorized for.
  if (osIdentity.effectiveUid !== plan.osUid) {
    return abandon("os-identity-mismatch", `${osIdentity.effectiveUid} != ${plan.osUid}`);
  }
  // `detached: true` is supposed to make the child its own group and session
  // leader. If it did not, the owned-group scan would be measuring someone
  // else's group, so the launch is refused rather than bound.
  if (identity.pgrp !== child.pid || identity.session !== child.pid) {
    return abandon("group-not-owned", `${identity.pgrp}/${identity.session}`);
  }
  let bound;
  try {
    bound = session.bindProcess({
      pid: child.pid, startTicks: identity.startTicks, bootId,
      processGroupId: identity.pgrp, sessionId: identity.session,
    });
  } catch (error) {
    return abandon("bind-refused", error instanceof Error ? error.message : String(error));
  }
  return { ok: true, reason: null, plan, pid: child.pid, process: bound, handle: child,
    resolvedCommand: executable.resolvedCommand, commandIdentity: executable.identity,
    runtimeDigest: plan.runtimeDigest, runtimeBindingComplete: false };
}

// Start the retained runtime through the production piped ACP transport. The
// transport class is injected by the host runtime so this module does not make
// a new dependency available to renderer data. No path exists here to spawn a
// caller-supplied command or to fall back to the generic ignored-stdio launch.
export async function createTrustedHostStdioTransport({ plan, session, StdioJsonRpcTransport,
  assertCurrent, readyTimeoutMs = 5_000, procRoot = DEFAULT_PROC_ROOT,
  readFileImpl = readFile, realpathImpl = realpath, statImpl = stat, scan = null,
  lease = null, scopeManager = null, scopeHandle = null } = {}) {
  if (!isHostLaunchPlan(plan) || plan.schema !== LAUNCH_SCHEMA) return refuse("plan-not-authorized");
  if (!isTrustedHostSession(session)) return refuse("no-session");
  if (typeof StdioJsonRpcTransport !== "function") return refuse("acp-transport-unavailable");
  if (typeof assertCurrent !== "function") return refuse("host-current-check-unavailable");
  const featureDir = path.dirname(fileURLToPath(import.meta.url));
  const stagedTransport = path.join(featureDir, 'acp/stdio-transport.mjs');
  const sourceTransport = path.resolve(featureDir, '../../scripts/acp/stdio-transport.mjs');
  let observeReusedHost, prepareReusedHost, issueReusedHostProof;
  try {
    ({ assertReusedTrustedHostBeforeSpawn: observeReusedHost, prepareReusedTrustedHostSpawn: prepareReusedHost } = await import(pathToFileURL(
      existsSync(stagedTransport) ? stagedTransport : sourceTransport).href));
    if (typeof observeReusedHost !== 'function' || typeof prepareReusedHost !== 'function')
      return refuse('reused-writer-guard-unavailable');
    issueReusedHostProof = await prepareReusedHost();
  } catch { return refuse('reused-writer-guard-unavailable'); }
  const snapshot = session.snapshot();
  for (const field of ["selectionId", "routeId", "taskId", "turnId", "sessionId", "bootId",
    "ownerEpoch", "agentKind", "modelId", "effortId", "accessMode", "osUid"]) {
    if (snapshot?.[field] !== plan[field]) return refuse("session-binding-changed", field);
  }
  if (snapshot.workspaceClaim?.root !== plan.workspaceClaim?.root ||
      snapshot.workspaceClaim?.targetMode !== plan.workspaceClaim?.targetMode ||
      plan.runtime.cwdMode === "workspace" && snapshot.workspaceClaim?.root !== plan.cwd)
    return refuse("workspace-binding-changed");
  let allowed = session.mayStartWork();
  if (!allowed.ok) return refuse(allowed.reason);
  try { assertCurrent(snapshot); } catch (error) {
    return refuse("host-current-check-failed", error instanceof Error ? error.message : String(error));
  }
  const retained = await verifyHostRetainedRuntime({ runtime: plan.runtime, realpathImpl, statImpl });
  if (!retained.ok) return refuse(retained.reason, retained.detail ?? null);
  if (plan.runtime.cwdMode === "workspace") {
    try {
      const root = await realpathImpl(plan.cwd), info = await statImpl(root);
      if (root !== plan.cwd || !info.isDirectory()) return refuse("workspace-not-canonical");
    } catch { return refuse("workspace-not-canonical"); }
  }
  // The retained check yields. Recheck the live grant and session immediately
  // before the transport constructor can spawn.
  allowed = session.mayStartWork();
  if (!allowed.ok) return refuse(allowed.reason);
  try { assertCurrent(session.snapshot()); } catch (error) {
    return refuse("host-current-check-failed", error instanceof Error ? error.message : String(error));
  }

  let launchGate = null;
  const closeLaunchGate = async () => {
    const gate = launchGate; launchGate = null;
    if (gate) await gate.close();
  };
  if (scopeHandle) {
    try {
      launchGate = await scopeManager.acquireLaunchGate();
      await scopeManager.markSpawnPossible(scopeHandle, { launchGate });
      allowed = session.mayStartWork();
      if (!allowed.ok) { await closeLaunchGate(); return refuse(allowed.reason); }
      assertCurrent(session.snapshot());
    } catch (error) {
      try { await closeLaunchGate(); } catch {}
      return refuse('host-scope-preparation-failed', error instanceof Error ? error.message : String(error));
    }
  }

  let transport;
  let spawned = false;
  try {
    const gateExecutable = launchGate ? `/proc/${process.pid}/fd/${launchGate.fd}` : null;
    const scopeBus = scopeHandle ? `unix:path=${scopeHandle.env.XDG_RUNTIME_DIR}/bus` : null;
    // Vibe and the AGY CLI can use the owner's desktop keyring. Retain the session bus only
    // when the descriptor selected that exact bus; systemd-run itself uses
    // the same bus to create the owned scope. Other routes keep it removed.
    const keepAgentBus = ['vibe', 'agy'].includes(plan.agentKind) && scopeBus !== null &&
      plan.env.DBUS_SESSION_BUS_ADDRESS === scopeBus;
    const spawnClaim = session.snapshot().workspaceClaim;
    const transportOptions = {
      command: scopeHandle?.run ?? plan.command,
      args: scopeHandle ? [...scopeHandle.args, '/usr/bin/env', ...(keepAgentBus ? [] : ['-u', 'DBUS_SESSION_BUS_ADDRESS']),
        ...(gateExecutable ? [gateExecutable] : []), plan.command, ...plan.args] : [...plan.args],
      cwd: plan.cwd,
      env: scopeHandle ? { ...plan.env, XDG_RUNTIME_DIR: scopeHandle.env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: scopeBus } : { ...plan.env },
      expectedExecutables: scopeHandle ? [scopeHandle.run, '/usr/bin/env',
        ...(gateExecutable ? [gateExecutable, launchGate.executablePath] : []), plan.command] : [plan.command],
      observeTrustedHostGate: gateExecutable !== null,
      maxFrameBytes: plan.agentKind === 'agy' ? AGY_MAX_FRAME_BYTES : plan.agentKind === 'claude-code' ? CLAUDE_MAX_FRAME_BYTES : 1024 * 1024,
    };
    const reusedTrustedHostProof = issueReusedHostProof?.({
      certificate: reusedTrustedHostCertificate(plan, transportOptions), spawnTuple: transportOptions,
    });
    observeReusedHost({ cwd: plan.cwd, cwdMode: plan.runtime.cwdMode,
      targetMode: spawnClaim?.targetMode, workspaceRoot: spawnClaim?.root });
    transport = new StdioJsonRpcTransport({ ...transportOptions,
      ...(reusedTrustedHostProof === undefined ? {} : { reusedTrustedHostProof }) });
    spawned = true;
  } catch (error) {
    try { await closeLaunchGate(); } catch {}
    // A constructor can throw after spawning; without its handle neither the
    // process nor its credential projection can be declared cleaned up unless
    // the pre-recorded systemd scope is independently located and drained.
    let scopeReceipt = null;
    if (scopeHandle) try { scopeReceipt = await scopeManager.abortUnbound(scopeHandle); } catch {}
    lease?.settle({ confirmed: scopeReceipt !== null,
      reason: scopeReceipt ? "owned-process-scope-empty" : "transport-constructor-threw" });
    return { ...refuse("transport-creation-failed", error instanceof Error ? error.message : String(error)),
      cleanup: { confirmed: false, executionPossible: true, reason: "transport-constructor-outcome-unknown",
        ...(scopeReceipt ? { wireCleanup: { status: "CONFIRMED_EMPTY", scope: "systemd-user-scope" } } : {}) } };
  }

  const fail = async (reason, detail = null) => {
    try { await closeLaunchGate(); } catch {}
    try { transport.close(); } catch {}
    // Keep a failed startup's transport capable of reporting later cleanup.
    // The lease remains blocked until the same owned group is observed empty.
    const reapFailedTransport = typeof transport.reap === 'function' ? transport.reap.bind(transport) :
      async () => { throw new Error('trusted-host transport cannot report cleanup'); };
    let failedCleanupPromise = null;
    transport.reap = (...args) => {
      if (failedCleanupPromise !== null) return failedCleanupPromise;
      const pending = (async () => {
        let result;
        try { result = await reapFailedTransport(...args); }
        catch (error) {
          if (!scopeHandle) throw error;
          result = { status: 'UNPROVEN', reason: 'reap-failed' };
        }
        let scopeReceipt = scopeHandle ? await scopeManager.drain(scopeHandle).catch(() => null) : null;
        if (scopeHandle && !scopeReceipt)
          scopeReceipt = await scopeManager.abortUnbound(scopeHandle,
            { launcherReaped: result?.status === 'CONFIRMED_EMPTY' }).catch(() => null);
        const confirmed = scopeHandle ? scopeReceipt !== null : result?.status === 'CONFIRMED_EMPTY';
        lease?.settle({ confirmed, reason: confirmed ? (scopeHandle ? 'owned-process-scope-empty' : 'owned-process-group-empty') : reason });
        return scopeHandle ? { ...result, status: confirmed ? 'CONFIRMED_EMPTY' : 'UNPROVEN',
          trustedHost: { confirmed, scope: 'systemd-user-scope', scopeEmpty: confirmed,
            completeHostScope: false, hostWideNonOverlapProven: false } } : result;
      })();
      failedCleanupPromise = pending;
      pending.then(result => {
        if (result?.status !== 'CONFIRMED_EMPTY' && failedCleanupPromise === pending) failedCleanupPromise = null;
      }, () => { if (failedCleanupPromise === pending) failedCleanupPromise = null; });
      return pending;
    };
    let wireCleanup = null;
    try { wireCleanup = await transport.reap(); } catch (error) {
      wireCleanup = { status: "UNPROVEN", reason: "reap-failed",
        detail: error instanceof Error ? error.message : String(error) };
    }
    // The claim is released only when the owned process group is observed
    // empty; otherwise it keeps blocking overlapping sessions.
    lease?.settle({ confirmed: wireCleanup?.status === "CONFIRMED_EMPTY",
      reason: wireCleanup?.status === "CONFIRMED_EMPTY" ? "owned-process-group-empty" : reason });
    return {
      ...refuse(reason, detail),
      transport,
      runtimeDigest: plan.runtimeDigest,
      runtimeBindingComplete: false,
      cleanup: { confirmed: false, reason: "trusted-host-scope-unproven",
        executionPossible: spawned, wireCleanup },
    };
  };

  try {
    await transport.ready({ timeoutMs: readyTimeoutMs });
    const pid = transport.identity?.pid;
    if (!Number.isSafeInteger(pid) || pid < 1) return await fail("process-identity-unavailable");
    if (scopeHandle) {
      try { await scopeManager.bind(scopeHandle, pid); }
      catch (error) { return await fail('host-scope-binding-failed', error instanceof Error ? error.message : String(error)); }
    }
    allowed = session.mayStartWork();
    if (!allowed.ok) return await fail(allowed.reason);
    try { assertCurrent(session.snapshot()); } catch (error) {
      return await fail("host-current-check-failed",
        error instanceof Error ? error.message : String(error));
    }
    const identity = await readProcessIdentity({ pid, procRoot, readFileImpl });
    // The transport bound the exact process it started, with the start time it
    // observed at that moment. A number can name another process now, so the
    // start time must still be the one the transport bound.
    const bound = transport.identity;
    if (!bound || bound.pid !== pid || String(bound.startTicks) !== String(identity.startTicks))
      return await fail("process-identity-mismatch");
    const bootId = await readBootId({ procRoot, readFileImpl });
    const osIdentity = await readProcessOsIdentity({ pid, procRoot, readFileImpl });
    if (osIdentity.effectiveUid !== plan.osUid) {
      return await fail("os-identity-mismatch", `${osIdentity.effectiveUid} != ${plan.osUid}`);
    }
    if (identity.pgrp !== pid || identity.session !== pid) {
      return await fail("group-not-owned", `${identity.pgrp}/${identity.session}`);
    }
    const process = session.bindProcess({
      pid, startTicks: identity.startTicks, bootId,
      processGroupId: identity.pgrp, sessionId: identity.session,
    });

    if (launchGate) {
      await transport.readScopeGateReady({ timeoutMs: readyTimeoutMs });
      transport.attachScopeGateActor(controls => ({
        async prepare() { return { prepared: true }; },
        async release() {
          const active = assertCurrent(session.snapshot());
          const current = session.mayStartWork(isTrustedHostSelection(active) ? { currentSelection: active } : undefined);
          if (!current.ok) return { ok: false, reason: current.reason, intentRecorded: false,
            writeCompleted: false, noExecutionProven: false, authoritative: false };
          const completed = await controls.writeRelease();
          return { ok: completed, intentRecorded: true, writeCompleted: completed,
            noExecutionProven: false, authoritative: false };
        },
        async retire() { await controls.closeGate(); return { ok: false, retired: true }; },
      }));
      await transport.prepareScopeGate();
      const released = await transport.releaseScopeGate();
      if (!released?.ok || released.writeCompleted !== true) return await fail('host-scope-gate-release-unconfirmed');
      await closeLaunchGate();
    }

    lease?.running();
    const send = transport.send.bind(transport);
    const assertWorkAuthority = () => {
      try {
        const active = assertCurrent(session.snapshot());
        const current = session.mayStartWork(isTrustedHostSelection(active) ? { currentSelection: active } : undefined);
        if (!current.ok) throw new Error(`trusted-host authority changed: ${current.reason}`);
      } catch (error) {
        const refused = new Error(error instanceof Error ? error.message : "trusted-host authority changed", { cause: error });
        refused.code = "TRUSTED_HOST_AUTHORITY_CHANGED";
        throw refused;
      }
    };
    // The MCP wrapper checks this before acquiring either turn lease. The
    // send check below remains the final check immediately before the wire.
    transport.assertPromptAuthority = assertWorkAuthority;
    transport.send = (frame) => {
      // Cancellation and wire release remain available after revocation.
      // Responses are not new host work; requests and notifications are.
      const cleanupFrame = frame?.method === "session/cancel" || frame?.method === "session/close";
      if (typeof frame?.method === "string" && !cleanupFrame) {
        assertWorkAuthority();
      }
      return send(frame);
    };

    let cleanupPromise = null;
    const reap = transport.reap.bind(transport);
    transport.reap = (...args) => {
      if (cleanupPromise !== null) return cleanupPromise;
      const pending = (async () => {
        let wireCleanup, termination;
        const retainLease = args[0]?.retainLeaseOnConfirm === true;
        try {
          wireCleanup = await reap(...args);
          termination = await observeTrustedHostTermination({ session, scan, procRoot });
        } catch (error) {
          // A failed wire/group observation must not strand a separately
          // tracked scope. Preserve the failure for the adapter even if the
          // best-effort scope stop succeeds.
          if (scopeHandle) try {
            const proof = await scopeManager.drain(scopeHandle);
            if (proof) lease?.settle({ confirmed: !retainLease,
              reason: retainLease ? "broker-cleanup-unconfirmed" : "owned-process-scope-empty" });
          } catch {}
          throw error;
        }
        const ownedGroupEmpty = wireCleanup.status === "CONFIRMED_EMPTY";
        const scopeReceipt = scopeHandle ? await scopeManager.drain(scopeHandle).catch(() => null) : null;
        const confirmed = scopeHandle ? scopeReceipt !== null : ownedGroupEmpty;
        lease?.settle({ confirmed: confirmed && !retainLease,
          reason: retainLease ? "broker-cleanup-unconfirmed" : confirmed ? (scopeHandle ? "owned-process-scope-empty" : "owned-process-group-empty") :
            termination.reason ?? "trusted-host-scope-unproven" });
        const cleanup = {
          ...wireCleanup,
          status: confirmed ? "CONFIRMED_EMPTY" : "UNPROVEN",
          wireStatus: wireCleanup.status,
          trustedHost: Object.freeze({
            confirmed,
            reason: confirmed ? (scopeHandle ? "owned-process-scope-empty" : "owned-process-group-empty") :
              termination.reason ?? "trusted-host-scope-unproven",
            wireProcessGroupEmpty: ownedGroupEmpty,
            scope: scopeHandle ? "systemd-user-scope" : "owned-process-group",
            ...(scopeHandle ? { scopeEmpty: confirmed, hostWideNonOverlapProven: false } : {}),
            completeHostScope: false,
            descendantsOutsideScope: "not-observed",
            executionPossible: true,
          }),
        };
        // In-process authority only. Keep the receipt out of serialized cleanup diagnostics.
        if (scopeReceipt) Object.defineProperty(cleanup, 'scopeReceipt', { value: scopeReceipt });
        return Object.freeze(cleanup);
      })();
      cleanupPromise = pending;
      // Share an in-flight check, but only keep a positive result. An
      // inconclusive observation must be checked again rather than becoming
      // a permanent workspace lock.
      pending.then(result => {
        if (result?.status !== 'CONFIRMED_EMPTY' && cleanupPromise === pending) cleanupPromise = null;
      }, () => { if (cleanupPromise === pending) cleanupPromise = null; });
      return pending;
    };
    return {
      ok: true,
      reason: null,
      plan,
      session,
      transport,
      process,
      runtimeDigest: plan.runtimeDigest,
      executableIdentity: { ...retained.executable.identity },
      runtimeBindingComplete: false,
      hostAccess: { ...plan.effectiveAccess },
      cleanup: { confirmed: false, reason: "not-closed", scope: "owned-process-group" },
    };
  } catch (error) {
    return await fail("transport-start-failed", error instanceof Error ? error.message : String(error));
  }
}

// The owned-group observation the session needs. A process that shares the
// group but not the session is a conflict: it is not ours to kill and not ours
// to count as clean.
export async function scanOwnedGroup({ processGroupId, sessionId, procRoot = DEFAULT_PROC_ROOT,
  readdirImpl = readdir, readFileImpl = readFile, bootId = null } = {}) {
  if (!Number.isSafeInteger(processGroupId) || processGroupId < 1) {
    throw new TypeError("owned-group scan needs a process group");
  }
  if (!Number.isSafeInteger(sessionId) || sessionId < 1) {
    throw new TypeError("owned-group scan needs a session");
  }
  const observedBoot = bootId ?? await readBootId({ procRoot, readFileImpl });
  const entries = await readdirImpl(procRoot, { withFileTypes: true });
  const members = [];
  const conflicts = [];
  const escaped = [];
  let scanned = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9]+$/u.test(entry.name)) continue;
    // The bound applies to entries examined, not to matches: a host with many
    // unrelated processes must not turn the scan into an unbounded read.
    scanned += 1;
    if (scanned > MAX_SCAN) throw new Error("owned-group scan exceeds its bound");
    const pid = Number(entry.name);
    let text;
    try {
      text = await readFileImpl(`${procRoot}/${pid}/stat`, "utf8");
    } catch (error) {
      // A process may exit between readdir and read. Other failures leave an
      // unknown process that cannot safely be classified as outside the group.
      if (error?.code === 'ENOENT') continue;
      throw Object.assign(new Error('owned-group observation incomplete'), { code: 'PROCESS_SCAN_INCOMPLETE' });
    }
    const parsed = parseProcStat(text);
    if (!parsed || parsed.pid !== pid) {
      throw Object.assign(new Error('owned-group observation incomplete'), { code: 'PROCESS_SCAN_INCOMPLETE' });
    }
    // A job-control child can share the session while owning its own group.
    // It is not ours to signal and not ours to count as clean.
    if (parsed.pgrp !== processGroupId) {
      if (parsed.session === sessionId && parsed.state !== "Z") {
        escaped.push({ pid, pgid: parsed.pgrp, sid: parsed.session,
          startTicks: parsed.startTicks, bootId: observedBoot, state: parsed.state });
      }
      continue;
    }
    const identity = { pid, pgid: parsed.pgrp, sid: parsed.session, startTicks: parsed.startTicks,
      bootId: observedBoot, state: parsed.state };
    // A zombie has exited; it holds no writer and no file. Counting it would
    // keep every termination permanently unconfirmed.
    if (parsed.state === "Z") continue;
    if (parsed.session === sessionId) members.push(identity);
    else conflicts.push(identity);
  }
  return { members, conflicts, escaped, bootId: observedBoot };
}

// `observeTermination` is synchronous: it judges one observation. The host scan
// is asynchronous, so this adapter awaits it and hands over the result. Passing
// a promise straight in would be reported as a malformed observation, which is
// correct but useless.
export async function observeTrustedHostTermination({ session, scan = null, procRoot = DEFAULT_PROC_ROOT } = {}) {
  const snapshot = session.snapshot();
  if (!snapshot.process) return { confirmed: false, reason: "no-bound-process", observedAt: null };
  const scanFn = scan ?? ((args) => scanOwnedGroup({ ...args, procRoot }));
  let result;
  try {
    result = await scanFn({ processGroupId: snapshot.process.processGroupId,
      sessionId: snapshot.process.sessionId, procRoot });
  } catch (error) {
    return { confirmed: false, reason: "observation-failed",
      detail: error instanceof Error ? error.message : String(error), observedAt: new Date().toISOString() };
  }
  return session.observeTermination({ scan: () => result, procRoot });
}

// Revoke new work, but never signal a numeric group using a sampled identity.
// A leader can exit and its group can be reused between that sample and kill.
// The route stays held until a host-owned race-safe handle and complete scope
// can bind signaling and cleanup to this exact launch.
export async function terminateTrustedHost({ session, signal = "SIGTERM",
  scan = null, procRoot = DEFAULT_PROC_ROOT, readFileImpl = readFile } = {}) {
  if (!TERMINATION_SIGNALS.includes(signal)) return { ok: false, reason: "unsupported-signal" };
  session.revoke();
  const snapshot = session.snapshot();
  if (!snapshot.process) return { ok: false, reason: "no-bound-process", signaled: false };
  // The bound identity is re-observed before any signal. A group id whose
  // original process exited can be reused, and signalling it would hit an
  // unrelated group.
  let live;
  try {
    live = await readProcessIdentity({ pid: snapshot.process.pid, procRoot, readFileImpl });
  } catch (error) {
    if (error?.code !== "ENOENT") {
      return { ok: false, reason: "identity-unreadable", signaled: false, detail: error?.code ?? String(error) };
    }
    live = null;
  }
  if (live === null) return { ok: false, reason: "identity-unavailable", signaled: false };
  if (live !== null) {
    let bootNow;
    try { bootNow = await readBootId({ procRoot, readFileImpl }); }
    catch (error) { return { ok: false, reason: "identity-unreadable", signaled: false,
      detail: error?.code ?? String(error) }; }
    if (live.startTicks !== snapshot.process.startTicks || bootNow !== snapshot.process.bootId ||
        live.pgrp !== snapshot.process.processGroupId || live.session !== snapshot.process.sessionId) {
      // The pid now belongs to another process. Do not signal; report the
      // ambiguity so the caller reconciles instead of assuming a kill.
      const termination = await observeTrustedHostTermination({ session, scan, procRoot });
      return { ok: false, reason: "identity-reused", signaled: false, termination };
    }
  }
  // The exact missing primitive is named so the holder of this route knows what
  // to provide: a handle that cannot be recycled. A numeric pid is not one,
  // because the kernel frees it as soon as the leader is reaped.
  return { ok: false, reason: "signal-authority-unavailable", signaled: false,
    missing: "race-safe-signal-handle",
    termination: { confirmed: false, reason: "confinement-unproven", observedAt: null } };
}

// The truthful preview the owner sees before selecting the mode. It names what
// the OS account can do and what the mode still does not imply.
export function describeHostLaunch({ authorized, osUser = null, uid = null } = {}) {
  if (!isTrustedHostAuthorization(authorized) || authorized.ok !== true) {
    return { available: false, reason: "not-authorized", accessMode: null };
  }
  if (authorized.accessMode !== HOST_LAUNCH_MODE) {
    return { available: false, reason: "access-mode-mismatch", accessMode: authorized.accessMode };
  }
  if (uid !== null && (!Number.isSafeInteger(uid) || uid < 0 || uid !== authorized.osUid)) {
    return { available: false, reason: "os-identity-mismatch", accessMode: authorized.accessMode };
  }
  return {
    available: true,
    reason: null,
    accessMode: authorized.accessMode,
    osUser,
    authority: { ...authorized.authority },
    // Root status is derived from the observed identity. A constant would be a
    // claim about the account rather than a fact about it.
    runsAsRoot: Number.isSafeInteger(uid) ? uid === 0 : null,
    canReadHostFiles: authorized.authority.readHost === true,
    canWriteHostFiles: authorized.authority.writeHost === true,
    canRunHostCommands: authorized.authority.runHostCommands === true,
    canUseHostNetwork: authorized.authority.useHostNetwork === true,
    // Host authority can reach the checkout under normal OS permissions.
    mayWriteCurrentCheckout: authorized.authority.writeHost === true,
  };
}

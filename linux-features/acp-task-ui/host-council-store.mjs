// Durable single-owner coordination store for Phase 4 Council custody.
// Plain ESM (Node 18+ compatible). No live activation on import.
//
// Guarantees within one qualified coordination domain (Design-04 §§3, 5, 6, 9.3, 10):
// - Exclusive root identity (dev/ino + domainId) on allowlisted local filesystem.
// - Single live owner verified by bootId, pidNs, pid and process startTime;
//   takeover requires positive proof of dead owner or changed bootId (never time alone).
// - Immutable numbered commit chain with prevDigest + SHA-256 checksum and directory fsync.
// - One in-process serialization gate with priority lane for post-contact reconciliation
//   and control commits (revocation, stop, closing), plus per-claim drain fences.
// - Synchronous final check / mutation-permit opening with no await before effect.
// - Bounded pre-contact retry (2 retries -> RETURN_TO_QUEUE) and unbounded idempotent
//   post-contact reconciliation (never drops evidence or requeues dispatch).
// - Fail-closed publishUnresolved and read-only integrity corruption handling.
import { randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { digest, stable } from "./host-council-policy.mjs";
import {
  compatible as identityCompatible,
  isCanonicalResource,
  overlaps as identityOverlaps,
} from "./host-resource-identity.mjs";

export const STORE_SCHEMA = 1;
export const DEFAULT_LOCAL_FS_TYPES = Object.freeze([
  "ext2", "ext3", "ext4", "xfs", "btrfs", "tmpfs", "zfs", "f2fs",
]);

export const COLLECTIONS = Object.freeze([
  "intents",
  "claims",
  "capacities",
  "dirtyCustody",
  "effects",
  "demands",
  "attempts",
  "ledgers",
  "rounds",
  "decisions",
  "grants",
  "tasks",
  "transfers",
  "observations",
  "phase3State",
]);

const CLAIM_TRANSITIONS = Object.freeze({
  reserved: new Set(["reserved", "active", "uncertain", "released", "transferred"]),
  active: new Set(["active", "uncertain", "released", "transferred"]),
  uncertain: new Set(["uncertain", "released", "transferred", "active"]),
  released: new Set(["released"]),
  transferred: new Set(["transferred"]),
});

const STRICTER_ROUND_STATES = new Set(["closing", "stopped", "superseded", "closed"]);
const STRICTER_CLAIM_STATES = new Set(["uncertain", "released", "transferred"]);

export const STORE_CODES = Object.freeze({
  QUALIFICATION_REQUIRED: "G04.a:unsupported",
  UNCERTAIN: "G04.a:uncertain",
  CONFLICT: "S02.a:conflict",
  DIRTY_UNCERTAIN: "S02.b:uncertain",
  STALE: "S02.c:stale",
  GRANT_MISSING: "G01.a:missing",
  GRANT_STALE: "G01.b:stale",
  DIRECTION_MISSING: "S01.c:missing",
  REVISION_CONFLICT: "REVISION_CONFLICT",
  RETURN_TO_QUEUE: "RETURN_TO_QUEUE",
  GATE_BLOCKED: "GATE_BLOCKED",
  DRAINING: "DRAINING",
  OWNER_STALE: "OWNER_EPOCH_STALE",
  DOMAIN_CHANGED: "DOMAIN_CHANGED",
  INTEGRITY_ERROR: "INTEGRITY_ERROR",
  LOCK_HELD: "LOCK_HELD",
  PERMITS_OPEN: "PERMITS_OPEN",
  STORAGE_FAULT: "STORAGE_FAULT",
  MANDATORY_BUDGET: "MANDATORY_BUDGET_RESERVED",
  PROTECTED_BYPASS: "PROTECTED_BYPASS",
});

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = value => typeof value === "string" && value.length > 0;
const clone = value => value === undefined ? undefined : structuredClone(value);
const commitFileName = seq => `${String(seq).padStart(12, "0")}.json`;
const snapshotFileName = seq => `snap-${String(seq).padStart(12, "0")}.json`;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function createEmptyCollections() {
  const out = {};
  for (const name of COLLECTIONS) out[name] = {};
  return out;
}

function createEmptyState(domain = null) {
  return {
    domain,
    ...createEmptyCollections(),
  };
}

function computeCommitChecksum(payload) {
  return digest({
    schema: payload.schema,
    seq: payload.seq,
    prevDigest: payload.prevDigest,
    domainId: payload.domainId,
    ownerEpoch: payload.ownerEpoch,
    kind: payload.kind,
    timestamp: payload.timestamp,
    records: payload.records,
    meta: payload.meta,
  });
}

function computeSnapshotChecksum(payload) {
  return digest({
    schema: payload.schema,
    upToSeq: payload.upToSeq,
    headDigest: payload.headDigest,
    domainId: payload.domainId,
    state: payload.state,
  });
}

/** Normalize Phase 3/4 and identity module access mode aliases (unknown => "write"). */
export function normalizeAccessMode(mode) {
  if (mode === "read" || mode === "ordinary-read") return "ordinary-read";
  if (mode === "stable_read" || mode === "stable-read") return "stable-read";
  return "write";
}

/** C7.2 compatibility table delegated to Sonnet's host-resource-identity.mjs. */
export function isCompatibleMode(heldMode, requestedMode) {
  const valid = new Set(["read", "stable_read", "exclusive_write", "ordinary-read", "stable-read", "write"]);
  if (!valid.has(heldMode) || !valid.has(requestedMode)) {
    return { allow: false, allowed: false, unstable: false, reason: "unknown-mode" };
  }
  const result = identityCompatible(normalizeAccessMode(heldMode), normalizeAccessMode(requestedMode));
  return { allow: result.allowed, unstable: result.unstable };
}

/**
 * Default overlap check: uses Sonnet's host-resource-identity.mjs `overlaps` for
 * canonical resources (and mixed/invalid inputs); falls back to conservativeOverlaps
 * for legacy test objects carrying `canonicalKey`.
 */
export function defaultOverlaps(a, b) {
  if (isCanonicalResource(a) || isCanonicalResource(b) ||
      (isObject(a) && "canonical" in a) || (isObject(b) && "canonical" in b)) {
    return identityOverlaps(a, b);
  }
  return conservativeOverlaps(a, b);
}

/** Safe fallback overlap predicate when host-resource-identity.mjs is not injected. */
export function conservativeOverlaps(a, b) {
  if (!isObject(a) || !isObject(b)) return true;
  if (!isNonEmptyString(a.canonicalKey) || !isNonEmptyString(b.canonicalKey)) return true;
  if (a.unknown === true || b.unknown === true) return true;
  if (a.wholeWorkspace === true || b.wholeWorkspace === true) return true;
  if (a.canonicalKey === b.canonicalKey) return true;
  if (a.class === "fs" && b.class === "fs" && isNonEmptyString(a.objectId) && a.objectId === b.objectId) {
    return true;
  }
  if (a.class === "git-ref" && b.class === "git-ref" && a.gitDirId === b.gitDirId) {
    if (a.ref === "*" || b.ref === "*" || a.ref === b.ref) return true;
  }
  if (a.class === "test" && b.class === "test" && a.environment === b.environment) {
    if (!isNonEmptyString(a.slot) || !isNonEmptyString(b.slot) || a.slot === b.slot) return true;
  }
  return false;
}

export function isLegalClaimTransition(from, to) {
  const allowed = CLAIM_TRANSITIONS[from];
  return Boolean(allowed && allowed.has(to));
}

function unescapeMountPath(raw) {
  return raw.replace(/\\([0-7]{3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)));
}

async function defaultReadBootId() {
  try {
    const value = (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    return value || null;
  } catch {
    return null;
  }
}

async function defaultReadPidNs() {
  try {
    const value = await fs.readlink("/proc/self/ns/pid");
    return value || null;
  } catch {
    return null;
  }
}

async function defaultReadStartTime(pid) {
  try {
    const statText = await fs.readFile(`/proc/${pid}/stat`, "utf8");
    const closeIdx = statText.lastIndexOf(")");
    if (closeIdx < 0) return null;
    const fields = statText.slice(closeIdx + 2).trim().split(/\s+/);
    // field[0] is state (index 2 in full stat); field[19] is starttime (index 21 in full stat).
    const state = fields[0];
    const startTime = fields[19];
    if (!startTime || !/^\d+$/.test(startTime)) return null;
    return { state, startTime };
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ESRCH")) return { dead: true };
    return null;
  }
}

export async function readLocalFsType(targetPath, probe = {}) {
  if (typeof probe.readFsType === "function") {
    return await probe.readFsType(targetPath);
  }
  try {
    const resolved = await fs.realpath(targetPath);
    const mountinfo = await fs.readFile("/proc/self/mountinfo", "utf8");
    let bestMount = "";
    let bestType = "unknown";
    for (const line of mountinfo.split("\n")) {
      if (!line) continue;
      const sep = line.indexOf(" - ");
      if (sep < 0) continue;
      const left = line.slice(0, sep).split(" ");
      const right = line.slice(sep + 3).split(" ");
      if (left.length < 5 || right.length < 1) continue;
      const mountPoint = unescapeMountPath(left[4]);
      const fsType = right[0];
      const matches = resolved === mountPoint ||
        (mountPoint === "/" ? resolved.startsWith("/") : resolved.startsWith(mountPoint + "/"));
      if (matches && mountPoint.length >= bestMount.length) {
        bestMount = mountPoint;
        bestType = fsType;
      }
    }
    return bestType || "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Inspect whether a recorded owner process is alive, dead, or unknown.
 * Time alone never proves death; stopped/suspended (T/t) processes count as alive.
 * Different pidNs or unreadable startTime yields 'unknown' (blocks takeover).
 */
export async function inspectProcessIdentity(owner, probe = {}) {
  if (!isObject(owner)) return { status: "unknown", reason: "missing-owner-record" };
  const currentBootId = typeof probe.readBootId === "function"
    ? await probe.readBootId()
    : await defaultReadBootId();
  const currentPidNs = typeof probe.readPidNs === "function"
    ? await probe.readPidNs()
    : await defaultReadPidNs();

  if (isNonEmptyString(owner.bootId) && isNonEmptyString(currentBootId) && owner.bootId !== currentBootId) {
    return { status: "boot_changed", currentBootId, currentPidNs };
  }
  if (!isNonEmptyString(owner.bootId) || !isNonEmptyString(currentBootId)) {
    return { status: "unknown", reason: "boot-id-unavailable" };
  }
  if (!isNonEmptyString(owner.pidNs) || !isNonEmptyString(currentPidNs)) {
    return { status: "unknown", reason: "pid-ns-unavailable" };
  }
  if (owner.pidNs !== currentPidNs) {
    return { status: "unknown", reason: "pid-ns-mismatch" };
  }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    return { status: "unknown", reason: "invalid-pid" };
  }
  if (!isNonEmptyString(owner.startTime)) {
    return { status: "unknown", reason: "start-time-missing" };
  }

  if (typeof probe.inspectProcess === "function") {
    const info = await probe.inspectProcess(owner.pid, owner);
    if (!isObject(info)) return { status: "unknown", reason: "probe-invalid" };
    if (info.status === "dead") return { status: "dead", currentBootId, currentPidNs };
    if (info.status === "alive") {
      if (isNonEmptyString(info.pidNs) && info.pidNs !== owner.pidNs) {
        return { status: "unknown", reason: "pid-ns-mismatch" };
      }
      if (!isNonEmptyString(info.startTime)) {
        return { status: "unknown", reason: "start-time-unreadable" };
      }
      if (info.startTime !== owner.startTime) {
        // PID reused by a different process => original owner is dead.
        return { status: "dead", reason: "pid-reused", currentBootId, currentPidNs };
      }
      return { status: "alive", state: info.state || "running", currentBootId, currentPidNs };
    }
    return { status: "unknown", reason: info.reason || "probe-unknown" };
  }

  // Default Linux /proc inspection.
  let liveInfo;
  try {
    liveInfo = await defaultReadStartTime(owner.pid);
  } catch {
    return { status: "unknown", reason: "proc-read-error" };
  }
  if (!liveInfo) return { status: "unknown", reason: "start-time-unreadable" };
  if (liveInfo.dead) return { status: "dead", currentBootId, currentPidNs };
  // A zombie (Z) or dead (X/x) process has exited; stopped/traced (T/t) is alive.
  if (liveInfo.startTime !== owner.startTime) {
    return { status: "dead", reason: "pid-reused", currentBootId, currentPidNs };
  }
  if (liveInfo.state === "Z" || liveInfo.state === "X" || liveInfo.state === "x") {
    return { status: "dead", reason: "process-exited", currentBootId, currentPidNs };
  }
  // Double-check PID namespace of target process.
  try {
    const targetPidNs = await fs.readlink(`/proc/${owner.pid}/ns/pid`);
    if (targetPidNs !== owner.pidNs) return { status: "unknown", reason: "pid-ns-mismatch" };
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ESRCH")) {
      return { status: "dead", reason: "proc-gone", currentBootId, currentPidNs };
    }
    return { status: "unknown", reason: "target-pid-ns-unreadable" };
  }
  return { status: "alive", state: liveInfo.state, currentBootId, currentPidNs };
}

async function readSelfIdentity(probe = {}) {
  const bootId = typeof probe.readBootId === "function"
    ? await probe.readBootId()
    : await defaultReadBootId();
  const pidNs = typeof probe.readPidNs === "function"
    ? await probe.readPidNs()
    : await defaultReadPidNs();
  let startTime = null;
  if (typeof probe.readSelfStartTime === "function") {
    startTime = await probe.readSelfStartTime();
  } else if (typeof probe.inspectProcess === "function") {
    const info = await probe.inspectProcess(process.pid);
    startTime = isObject(info) && isNonEmptyString(info.startTime) ? info.startTime : null;
  } else {
    const info = await defaultReadStartTime(process.pid);
    startTime = info && !info.dead ? info.startTime : null;
  }
  return { bootId, pidNs, pid: process.pid, startTime };
}

async function syncDir(dirPath) {
  let handle;
  try {
    handle = await fs.open(dirPath, "r");
    await handle.sync();
  } finally {
    if (handle) await handle.close();
  }
}

async function writeExclusiveSynced(filePath, content, { beforeSync } = {}) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  const handle = await fs.open(filePath, flags, 0o600);
  try {
    const buf = Buffer.from(content, "utf8");
    let written = 0;
    while (written < buf.length) {
      const { bytesWritten } = await handle.write(buf, written, buf.length - written);
      written += bytesWritten;
    }
    if (typeof beforeSync === "function") await beforeSync({ filePath });
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function atomicWriteFile(filePath, content) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  const handle = await fs.open(tmpPath, flags, 0o600);
  try {
    const buf = Buffer.from(content, "utf8");
    let written = 0;
    while (written < buf.length) {
      const { bytesWritten } = await handle.write(buf, written, buf.length - written);
      written += bytesWritten;
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmpPath, filePath);
  await syncDir(path.dirname(filePath));
}

async function readJsonFile(filePath) {
  const text = await fs.readFile(filePath, "utf8");
  return JSON.parse(text);
}

/**
 * Evaluate §9.3 mandatory call and spend budget headroom against current demand
 * and ledger revisions inside commit 2.
 * Returns { ok: true } or { ok: false, code, ledgerId, reason }.
 */
export function checkBudgetHeadroom({ ledgers, demands, reservations = [], isOptional = false } = {}) {
  if (!isOptional) return { ok: true };
  if (!Array.isArray(reservations) || reservations.length === 0) return { ok: true };
  const readyMandatory = Object.values(demands || {}).filter(d =>
    isObject(d) &&
    d.mandatory === true &&
    d.ready === true &&
    (d.status === "waiting" || d.status === "protected")
  );
  for (const res of reservations) {
    const ledger = ledgers?.[res.ledgerId];
    if (!isObject(ledger)) {
      return { ok: false, code: STORE_CODES.UNCERTAIN, ledgerId: res.ledgerId, reason: "missing-ledger" };
    }
    const callAdd = Number.isSafeInteger(res.calls) && res.calls >= 0 ? res.calls : 0;
    const spendAdd = typeof res.spend === "number" && Number.isFinite(res.spend) && res.spend >= 0 ? res.spend : 0;

    const matchingMandatory = readyMandatory.filter(d =>
      !d.ceilingId || d.ceilingId === res.ledgerId || (Array.isArray(d.ledgerIds) && d.ledgerIds.includes(res.ledgerId))
    );
    const reqCalls = matchingMandatory.reduce((sum, d) => sum + (Number.isSafeInteger(d.minCalls) && d.minCalls > 0 ? d.minCalls : 0), 0);
    const reqSpend = matchingMandatory.reduce((sum, d) => sum + (typeof d.boundedSpend === "number" && d.boundedSpend > 0 ? d.boundedSpend : 0), 0);

    if (typeof ledger.maxCalls === "number" && Number.isFinite(ledger.maxCalls)) {
      const committed = (ledger.usedCalls || 0) + (ledger.reservedCalls || 0) + (ledger.uncertainCalls || 0);
      const remainingAfter = ledger.maxCalls - committed - callAdd;
      if (remainingAfter < reqCalls) {
        return {
          ok: false,
          code: STORE_CODES.MANDATORY_BUDGET,
          ledgerId: res.ledgerId,
          reason: "mandatory-calls-headroom",
          remainingAfter,
          requiredMandatoryCalls: reqCalls,
        };
      }
    }
    if (typeof ledger.maxSpend === "number" && Number.isFinite(ledger.maxSpend)) {
      const committed = (ledger.usedSpend || 0) + (ledger.reservedSpend || 0) + (ledger.uncertainSpend || 0);
      const remainingAfter = ledger.maxSpend - committed - spendAdd;
      if (remainingAfter + 1e-9 < reqSpend) {
        return {
          ok: false,
          code: STORE_CODES.MANDATORY_BUDGET,
          ledgerId: res.ledgerId,
          reason: "mandatory-spend-headroom",
          remainingAfter,
          requiredMandatorySpend: reqSpend,
        };
      }
    }
  }
  return { ok: true };
}

function normalizeResourceList(resources) {
  if (!Array.isArray(resources)) return [];
  return resources;
}

function claimCoversResource(claim, targetResource, overlapsFn) {
  const heldResources = normalizeResourceList(claim?.resources);
  if (heldResources.length === 0) return false;
  for (const held of heldResources) {
    if (overlapsFn(held, targetResource)) return true;
  }
  return false;
}

function checkClaimConflicts(state, candidateClaim, overlapsFn) {
  const liveStates = new Set(["reserved", "active", "uncertain"]);
  if (!liveStates.has(candidateClaim?.state)) return { ok: true };
  const candidateResources = normalizeResourceList(candidateClaim.resources);
  const candidateMode = candidateClaim.mode || "exclusive_write";

  for (const other of Object.values(state.claims || {})) {
    if (!isObject(other) || other.claimId === candidateClaim.claimId) continue;
    if (!liveStates.has(other.state)) continue;
    // Borrowed claims share their parent's custody explicitly.
    if (candidateClaim.borrowedFromClaimId && candidateClaim.borrowedFromClaimId === other.claimId) continue;
    if (other.borrowedFromClaimId && other.borrowedFromClaimId === candidateClaim.claimId) continue;

    const otherMode = other.mode || "exclusive_write";
    const compat = isCompatibleMode(otherMode, candidateMode);
    if (compat.allow) continue;

    for (const rA of normalizeResourceList(other.resources)) {
      for (const rB of candidateResources) {
        if (overlapsFn(rA, rB)) {
          return {
            ok: false,
            code: STORE_CODES.CONFLICT,
            detail: other.state === "uncertain" ? "uncertain" : "active",
            conflictingClaimId: other.claimId,
            conflictingState: other.state,
            conflictingHolder: other.holder || null,
            conflictingCodes: other.state === "uncertain" ? [STORE_CODES.UNCERTAIN] : [],
          };
        }
      }
    }
  }
  return { ok: true };
}

function checkUniqueUnsettledAttempt(state) {
  const seen = new Map();
  const settledStates = new Set(["settled", "cancelled", "failed_no_contact", "closed", "withdrawn"]);
  for (const attempt of Object.values(state.attempts || {})) {
    if (!isObject(attempt)) continue;
    if (settledStates.has(attempt.state)) continue;
    if (!isNonEmptyString(attempt.intentId) || !isNonEmptyString(attempt.purpose)) continue;
    const key = `${attempt.intentId}\0${attempt.purpose}`;
    if (seen.has(key) && seen.get(key) !== attempt.attemptId) {
      return { ok: false, code: STORE_CODES.CONFLICT, reason: "duplicate-unsettled-attempt", key };
    }
    seen.set(key, attempt.attemptId);
  }
  return { ok: true };
}

function checkProtectedFairness(state, meta, overlapsFn) {
  if (!isObject(meta?.admissionCheck)) return { ok: true };
  const { demandId, resources = [], isMandatory = false } = meta.admissionCheck;
  for (const other of Object.values(state.demands || {})) {
    if (!isObject(other) || other.demandId === demandId) continue;
    // Protection applies only while waiting on reserved or active holders (not uncertain/decision).
    if (other.status !== "protected") continue;
    if (other.waitingOn !== "capacity" && other.waitingOn !== "resource") continue;
    for (const pRes of normalizeResourceList(other.resources)) {
      for (const cRes of normalizeResourceList(resources)) {
        if (overlapsFn(pRes, cRes)) {
          // Among protected items, oldest order goes first.
          if (isMandatory && isObject(meta.admissionCheck.demand) && meta.admissionCheck.demand.status === "protected") {
            const ownOrder = meta.admissionCheck.demand.order ?? Infinity;
            const otherOrder = other.order ?? Infinity;
            if (ownOrder < otherOrder) continue;
          }
          return {
            ok: false,
            code: STORE_CODES.PROTECTED_BYPASS,
            reason: "protected-demand-resource",
            protectedDemandId: other.demandId,
          };
        }
      }
    }
  }
  return { ok: true };
}

function mergeDeltaIntoState(state, recordsDelta) {
  if (!isObject(recordsDelta)) return;
  if (recordsDelta.domain !== undefined) {
    state.domain = recordsDelta.domain === null ? null : clone(recordsDelta.domain);
  }
  for (const col of COLLECTIONS) {
    const patch = recordsDelta[col];
    if (!isObject(patch)) continue;
    for (const [id, record] of Object.entries(patch)) {
      if (record === null) {
        delete state[col][id];
      } else {
        state[col][id] = clone(record);
      }
    }
  }
}

function computeDelta(beforeState, afterState) {
  const delta = {};
  let changed = false;
  if (stable(beforeState.domain) !== stable(afterState.domain)) {
    delta.domain = afterState.domain === null ? null : clone(afterState.domain);
    changed = true;
  }
  for (const col of COLLECTIONS) {
    const beforeCol = beforeState[col] || {};
    const afterCol = afterState[col] || {};
    const colDelta = {};
    let colChanged = false;
    const keys = new Set([...Object.keys(beforeCol), ...Object.keys(afterCol)]);
    for (const id of keys) {
      const hasBefore = Object.prototype.hasOwnProperty.call(beforeCol, id);
      const hasAfter = Object.prototype.hasOwnProperty.call(afterCol, id);
      if (!hasAfter && hasBefore) {
        colDelta[id] = null;
        colChanged = true;
      } else if (hasAfter && (!hasBefore || stable(beforeCol[id]) !== stable(afterCol[id]))) {
        colDelta[id] = clone(afterCol[id]);
        colChanged = true;
      }
    }
    if (colChanged) {
      delta[col] = colDelta;
      changed = true;
    }
  }
  return { delta, changed };
}

/**
 * Create a durable single-owner Council coordination store.
 * Must call `await store.open()` before committing.
 */
export function createCouncilStore({
  root,
  mode = "enforce",
  declaredTopology = null,
  probe = {},
  overlaps = defaultOverlaps,
  clock = Date.now,
  faultHooks = {},
  lockTimeoutMs = 2000,
  lockRetryMs = 15,
  allowedFsTypes = DEFAULT_LOCAL_FS_TYPES,
} = {}) {
  if (!isNonEmptyString(root) || !path.isAbsolute(root)) {
    throw new TypeError("store root must be an absolute path");
  }
  if (!["off", "observe", "enforce"].includes(mode)) {
    throw new TypeError("store mode must be off, observe or enforce");
  }
  if (typeof overlaps !== "function") {
    throw new TypeError("overlaps must be a function");
  }

  const allowedFs = allowedFsTypes instanceof Set ? allowedFsTypes : new Set(allowedFsTypes);
  const commitsDir = path.join(root, "commits");
  const snapshotsDir = path.join(root, "snapshots");
  const domainPath = path.join(root, "domain.json");
  const ownerPath = path.join(root, "owner.json");
  const lockPath = path.join(root, "store.lock");

  let configuredMode = mode;
  let state = createEmptyState(null);
  let headSeq = 0;
  let headDigest = null;
  let domainMeta = null;
  let ownerMeta = null;
  let rootIdentity = null;
  let readOnly = false;
  let domainChanged = false;
  let integrityError = null;
  let qualification = { qualified: false, reason: "not-opened", fsType: "unknown" };
  let opened = false;
  let needsRecovery = false;

  // Common in-process serialization boundary (§5.2).
  let commitInFlight = false;
  let publishUnresolved = false;
  let gateBusy = false;
  let activeLockToken = null;
  const priorityQueue = [];
  const normalQueue = [];
  const gateWaiters = [];
  const drainFences = new Map(); // claimId -> Set<fenceId>
  const openPermits = new Map(); // claimId -> Set<permitId>
  let permitSeq = 0;
  let fenceSeq = 0;

  function notifyGateWaiters() {
    if (commitInFlight || gateBusy) return;
    while (gateWaiters.length > 0) {
      const resolve = gateWaiters.shift();
      resolve();
    }
  }

  async function enterGate(priority = false) {
    if (!gateBusy) {
      gateBusy = true;
      return;
    }
    await new Promise(resolve => {
      if (priority) priorityQueue.push(resolve);
      else normalQueue.push(resolve);
    });
  }

  function leaveGate() {
    if (priorityQueue.length > 0) {
      const next = priorityQueue.shift();
      next();
      return;
    }
    if (normalQueue.length > 0) {
      const next = normalQueue.shift();
      next();
      return;
    }
    gateBusy = false;
    notifyGateWaiters();
  }

  /** Wait until any in-flight commit finishes directory sync and in-memory update. */
  async function waitForGateClear() {
    while (commitInFlight || gateBusy) {
      await new Promise(resolve => gateWaiters.push(resolve));
    }
  }

  async function readRootStat() {
    const resolved = await fs.realpath(root);
    const stat = await fs.stat(resolved, { bigint: true });
    return { resolved, dev: String(stat.dev), ino: String(stat.ino) };
  }

  async function acquireFileLock() {
    // Wall-clock deadline: a frozen/logical test `clock()` must never stall lock timeout.
    const deadline = Date.now() + Math.max(0, lockTimeoutMs);
    const self = await readSelfIdentity(probe);
    const token = randomBytes(12).toString("hex");
    const payload = JSON.stringify({
      schema: STORE_SCHEMA,
      token,
      bootId: self.bootId,
      pidNs: self.pidNs,
      pid: self.pid,
      startTime: self.startTime,
      acquiredAt: clock(),
    });

    while (true) {
      try {
        await writeExclusiveSynced(lockPath, payload);
        activeLockToken = token;
        return { token, self };
      } catch (err) {
        if (!err || err.code !== "EEXIST") throw err;
      }

      // Lock exists: inspect holder identity. Time alone never permits stealing.
      let existing = null;
      let existingStat = null;
      try {
        existingStat = await fs.stat(lockPath, { bigint: true });
        existing = JSON.parse(await fs.readFile(lockPath, "utf8"));
      } catch (readErr) {
        if (readErr && readErr.code === "ENOENT") continue;
        // Unreadable/partial lock file => treat as unknown (fail closed).
        if (Date.now() >= deadline) {
          throw makeError(STORE_CODES.LOCK_HELD, "store lock exists with unreadable holder");
        }
        await sleep(lockRetryMs);
        continue;
      }

      // Same live process (another store handle in same process)? Retry until deadline.
      if (isObject(existing) && existing.pid === self.pid && existing.pidNs === self.pidNs && existing.bootId === self.bootId) {
        if (Date.now() >= deadline) {
          throw makeError(STORE_CODES.LOCK_HELD, "store lock is currently held");
        }
        await sleep(lockRetryMs);
        continue;
      }

      const liveness = await inspectProcessIdentity(existing, probe);
      if (liveness.status === "dead" || liveness.status === "boot_changed") {
        // Confirm inode hasn't changed before unlinking dead owner's lock.
        try {
          const checkStat = await fs.stat(lockPath, { bigint: true });
          if (existingStat && checkStat.ino === existingStat.ino && checkStat.dev === existingStat.dev) {
            await fs.unlink(lockPath);
            await syncDir(root);
            continue;
          }
        } catch (unlinkErr) {
          if (unlinkErr && unlinkErr.code === "ENOENT") continue;
        }
      }
      if (liveness.status === "unknown") {
        throw makeError(STORE_CODES.QUALIFICATION_REQUIRED, `cannot safely steal lock: ${liveness.reason || "unknown-owner"}`);
      }
      // Lock holder is alive (possibly suspended). Wait briefly up to deadline for short hold, else fail.
      if (Date.now() >= deadline) {
        throw makeError(STORE_CODES.LOCK_HELD, "store lock is held by another live owner");
      }
      await sleep(lockRetryMs);
    }
  }

  async function releaseFileLock(token) {
    if (!token) return;
    try {
      const current = JSON.parse(await fs.readFile(lockPath, "utf8"));
      if (current && current.token === token) {
        await fs.unlink(lockPath);
      }
    } catch (err) {
      if (err && err.code !== "ENOENT") {
        // Leave lock file untouched on unexpected error rather than removing another holder's lock.
      }
    } finally {
      if (activeLockToken === token) activeLockToken = null;
    }
  }

  async function verifyRootUnchanged() {
    const current = await readRootStat();
    if (!rootIdentity || current.dev !== rootIdentity.dev || current.ino !== rootIdentity.ino) {
      domainChanged = true;
      readOnly = true;
      integrityError = makeError(STORE_CODES.DOMAIN_CHANGED, "store root moved or replaced");
      throw integrityError;
    }
    let diskDomain;
    try {
      diskDomain = await readJsonFile(domainPath);
    } catch {
      domainChanged = true;
      readOnly = true;
      integrityError = makeError(STORE_CODES.DOMAIN_CHANGED, "domain identity file missing or unreadable");
      throw integrityError;
    }
    if (!isObject(diskDomain) || !domainMeta || diskDomain.domainId !== domainMeta.domainId) {
      domainChanged = true;
      readOnly = true;
      integrityError = makeError(STORE_CODES.DOMAIN_CHANGED, "domainId changed (root replaced or restored)");
      throw integrityError;
    }
  }

  async function verifyOwnerUnchanged(expectedEpoch = null) {
    let diskOwner;
    try {
      diskOwner = await readJsonFile(ownerPath);
    } catch {
      throw makeError(STORE_CODES.OWNER_STALE, "owner record missing or unreadable");
    }
    if (!isObject(diskOwner) || diskOwner.domainId !== domainMeta?.domainId) {
      throw makeError(STORE_CODES.DOMAIN_CHANGED, "owner record domain mismatch");
    }
    if (!ownerMeta || diskOwner.ownerEpoch !== ownerMeta.ownerEpoch || diskOwner.pid !== ownerMeta.pid || diskOwner.startTime !== ownerMeta.startTime) {
      throw makeError(STORE_CODES.OWNER_STALE, "store owner or ownerEpoch superseded", {
        expectedEpoch: ownerMeta?.ownerEpoch ?? null,
        actualEpoch: diskOwner.ownerEpoch ?? null,
      });
    }
    if (expectedEpoch !== null && diskOwner.ownerEpoch !== expectedEpoch) {
      throw makeError(STORE_CODES.OWNER_STALE, "expected ownerEpoch does not match current epoch", {
        expectedEpoch,
        actualEpoch: diskOwner.ownerEpoch,
      });
    }
  }

  async function loadLatestVerifiedSnapshot(expectedDomainId) {
    let entries;
    try {
      entries = await fs.readdir(snapshotsDir);
    } catch (err) {
      if (err && err.code === "ENOENT") return null;
      throw err;
    }
    const snapFiles = entries.filter(name => /^snap-\d+\.json$/.test(name)).sort();
    if (snapFiles.length === 0) return null;
    const latestName = snapFiles[snapFiles.length - 1];
    const snap = await readJsonFile(path.join(snapshotsDir, latestName));
    if (!isObject(snap) || snap.schema !== STORE_SCHEMA) {
      throw makeError(STORE_CODES.INTEGRITY_ERROR, "unknown or invalid snapshot schema");
    }
    if (snap.domainId !== expectedDomainId) {
      throw makeError(STORE_CODES.DOMAIN_CHANGED, "snapshot domainId mismatch");
    }
    if (!Number.isSafeInteger(snap.upToSeq) || snap.upToSeq < 1) {
      throw makeError(STORE_CODES.INTEGRITY_ERROR, "invalid snapshot sequence");
    }
    const expectedSum = computeSnapshotChecksum(snap);
    if (snap.checksum !== expectedSum) {
      throw makeError(STORE_CODES.INTEGRITY_ERROR, "snapshot checksum mismatch");
    }
    return snap;
  }

  async function readAndVerifyChain() {
    const snap = await loadLatestVerifiedSnapshot(domainMeta.domainId);
    const nextState = snap ? clone(snap.state) : createEmptyState(null);
    let seqCursor = snap ? snap.upToSeq : 0;
    let prevDigest = snap ? snap.headDigest : null;

    let entries;
    try {
      entries = await fs.readdir(commitsDir);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        if (snap) {
          return { state: nextState, headSeq: seqCursor, headDigest: prevDigest };
        }
        return { state: createEmptyState(null), headSeq: 0, headDigest: null };
      }
      throw err;
    }

    const commitFiles = entries
      .filter(name => /^\d+\.json$/.test(name))
      .map(name => ({ name, seq: Number(name.slice(0, -5)) }))
      .sort((a, b) => a.seq - b.seq);

    // Filter out commits already folded into snapshot (keep verifying boundary if present).
    for (const entry of commitFiles) {
      if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) {
        throw makeError(STORE_CODES.INTEGRITY_ERROR, "invalid commit filename sequence");
      }
      if (entry.seq <= seqCursor) {
        // If snapshot boundary commit is still kept on disk, verify its digest matches.
        if (snap && entry.seq === snap.upToSeq) {
          const boundaryCommit = await readJsonFile(path.join(commitsDir, entry.name));
          if (!isObject(boundaryCommit) || boundaryCommit.schema !== STORE_SCHEMA ||
              boundaryCommit.checksum !== computeCommitChecksum(boundaryCommit) ||
              boundaryCommit.checksum !== snap.headDigest) {
            throw makeError(STORE_CODES.INTEGRITY_ERROR, "snapshot boundary commit mismatch");
          }
        }
        continue;
      }
      if (entry.seq !== seqCursor + 1) {
        throw makeError(STORE_CODES.INTEGRITY_ERROR, `commit sequence gap: expected ${seqCursor + 1}, got ${entry.seq}`);
      }
      let record;
      try {
        record = await readJsonFile(path.join(commitsDir, entry.name));
      } catch {
        throw makeError(STORE_CODES.INTEGRITY_ERROR, `unreadable commit file at seq ${entry.seq}`);
      }
      if (!isObject(record) || record.schema !== STORE_SCHEMA) {
        throw makeError(STORE_CODES.INTEGRITY_ERROR, `unknown commit schema at seq ${entry.seq}`);
      }
      if (record.seq !== entry.seq) {
        throw makeError(STORE_CODES.INTEGRITY_ERROR, `commit seq mismatch at ${entry.seq}`);
      }
      if (record.domainId !== domainMeta.domainId) {
        throw makeError(STORE_CODES.DOMAIN_CHANGED, `commit domainId mismatch at seq ${entry.seq}`);
      }
      if (record.prevDigest !== prevDigest) {
        throw makeError(STORE_CODES.INTEGRITY_ERROR, `commit prevDigest mismatch at seq ${entry.seq}`);
      }
      const expectedChecksum = computeCommitChecksum(record);
      if (record.checksum !== expectedChecksum) {
        throw makeError(STORE_CODES.INTEGRITY_ERROR, `commit checksum mismatch at seq ${entry.seq}`);
      }
      mergeDeltaIntoState(nextState, record.records);
      seqCursor = entry.seq;
      prevDigest = record.checksum;
    }

    return { state: nextState, headSeq: seqCursor, headDigest: prevDigest };
  }

  function evaluateQualification(fsType, topology) {
    if (!isNonEmptyString(fsType) || !allowedFs.has(fsType)) {
      return { qualified: false, reason: `filesystem-not-allowlisted:${fsType || "unknown"}`, fsType: fsType || "unknown" };
    }
    if (!isObject(topology) || topology.singleOwner !== true || !Array.isArray(topology.routes) || topology.routes.length === 0) {
      return { qualified: false, reason: "declared-topology-missing-or-incomplete", fsType };
    }
    if (topology.undeclaredWriterFound === true) {
      return { qualified: false, reason: "undeclared-mediated-writer-found", fsType };
    }
    return { qualified: true, reason: null, fsType };
  }

  async function open() {
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    await fs.mkdir(commitsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(snapshotsDir, { recursive: true, mode: 0o700 });

    rootIdentity = await readRootStat();
    const fsType = await readLocalFsType(rootIdentity.resolved, probe);
    qualification = evaluateQualification(fsType, declaredTopology);

    const lock = await acquireFileLock();
    try {
      // Load or initialize domain.json.
      let existingDomain = null;
      try {
        existingDomain = await readJsonFile(domainPath);
      } catch (err) {
        if (!err || err.code !== "ENOENT") {
          readOnly = true;
          integrityError = makeError(STORE_CODES.INTEGRITY_ERROR, "domain metadata unreadable");
          throw integrityError;
        }
      }

      if (!existingDomain) {
        const domainId = `dom-${randomBytes(16).toString("hex")}`;
        domainMeta = {
          schema: STORE_SCHEMA,
          domainId,
          rootDev: rootIdentity.dev,
          rootIno: rootIdentity.ino,
          fsType,
          declaredTopology: declaredTopology ? clone(declaredTopology) : null,
          qualification: clone(qualification),
          createdAt: clock(),
        };
        await writeExclusiveSynced(domainPath, JSON.stringify(domainMeta, null, 2));
        await syncDir(root);
      } else {
        if (existingDomain.schema !== STORE_SCHEMA || !isNonEmptyString(existingDomain.domainId)) {
          readOnly = true;
          integrityError = makeError(STORE_CODES.INTEGRITY_ERROR, "invalid or unknown domain schema");
          throw integrityError;
        }
        if (existingDomain.rootDev !== rootIdentity.dev || existingDomain.rootIno !== rootIdentity.ino) {
          domainChanged = true;
          readOnly = true;
          integrityError = makeError(STORE_CODES.DOMAIN_CHANGED, "store root dev/ino differs from domain record");
          throw integrityError;
        }
        domainMeta = existingDomain;
        if (existingDomain.qualification?.qualified === false) {
          qualification = clone(existingDomain.qualification);
        }
      }

      // Check existing owner record and enforce single-owner takeover rule (§3.2).
      let existingOwner = null;
      try {
        existingOwner = await readJsonFile(ownerPath);
      } catch (err) {
        if (!err || err.code !== "ENOENT") {
          readOnly = true;
          integrityError = makeError(STORE_CODES.QUALIFICATION_REQUIRED, "owner record unreadable");
          throw integrityError;
        }
      }

      const self = lock.self;
      if (!isNonEmptyString(self.bootId) || !isNonEmptyString(self.pidNs) || !isNonEmptyString(self.startTime)) {
        readOnly = true;
        qualification = { qualified: false, reason: "owner-identity-unavailable", fsType };
      }

      let nextEpoch = 1;
      let takeoverOccurred = false;
      if (existingOwner) {
        if (existingOwner.domainId !== domainMeta.domainId) {
          domainChanged = true;
          readOnly = true;
          integrityError = makeError(STORE_CODES.DOMAIN_CHANGED, "owner domainId mismatch");
          throw integrityError;
        }
        const isSameProcess =
          existingOwner.bootId === self.bootId &&
          existingOwner.pidNs === self.pidNs &&
          existingOwner.pid === self.pid &&
          existingOwner.startTime === self.startTime;

        if (!isSameProcess) {
          const check = await inspectProcessIdentity(existingOwner, probe);
          if (check.status === "alive") {
            readOnly = true;
            throw makeError(STORE_CODES.QUALIFICATION_REQUIRED, "second live owner exists on this root", {
              existingOwnerPid: existingOwner.pid,
              existingOwnerEpoch: existingOwner.ownerEpoch,
            });
          }
          if (check.status === "unknown") {
            readOnly = true;
            throw makeError(STORE_CODES.QUALIFICATION_REQUIRED, `owner takeover blocked: ${check.reason || "unknown-owner"}`);
          }
          // Proof of dead owner or changed bootId => takeover bumps ownerEpoch.
          nextEpoch = (existingOwner.ownerEpoch || 0) + 1;
          takeoverOccurred = true;
          needsRecovery = true;
        } else {
          nextEpoch = existingOwner.ownerEpoch || 1;
        }
      }

      // Verify full commit chain before accepting ownership.
      try {
        const verified = await readAndVerifyChain();
        state = verified.state;
        headSeq = verified.headSeq;
        headDigest = verified.headDigest;
      } catch (chainErr) {
        readOnly = true;
        integrityError = chainErr;
        throw chainErr;
      }

      // If not read-only, persist updated owner record (takeover or first owner).
      if (!readOnly && (!existingOwner || takeoverOccurred)) {
        ownerMeta = {
          schema: STORE_SCHEMA,
          domainId: domainMeta.domainId,
          ownerEpoch: nextEpoch,
          bootId: self.bootId,
          pidNs: self.pidNs,
          pid: self.pid,
          startTime: self.startTime,
          acquiredAt: clock(),
          previousEpoch: existingOwner ? existingOwner.ownerEpoch : 0,
          takeoverReason: takeoverOccurred ? "prior-owner-gone-or-boot-changed" : "initial-owner",
        };
        await atomicWriteFile(ownerPath, JSON.stringify(ownerMeta, null, 2));
      } else if (existingOwner) {
        ownerMeta = existingOwner;
      }

      opened = true;
      return getStatus();
    } finally {
      await releaseFileLock(lock.token);
    }
  }

  /**
   * Mark domain unqualified (e.g. second root or undeclared writer discovered).
   * Loss of qualification NEVER silently changes `enforce` to `observe` (§3.3).
   */
  function markUnqualified(reason) {
    qualification = {
      qualified: false,
      reason: isNonEmptyString(reason) ? reason : "topology-changed",
      fsType: qualification.fsType,
    };
  }

  function getStatus() {
    return {
      opened,
      root,
      domainId: domainMeta?.domainId ?? null,
      ownerEpoch: ownerMeta?.ownerEpoch ?? 0,
      configuredMode,
      qualification: clone(qualification),
      headSeq,
      headDigest,
      readOnly,
      domainChanged,
      integrityError: integrityError ? { code: integrityError.code, message: integrityError.message } : null,
      commitInFlight,
      publishUnresolved,
      needsRecovery,
      openPermitCount: countAllOpenPermits(),
    };
  }

  function countAllOpenPermits() {
    let total = 0;
    for (const set of openPermits.values()) total += set.size;
    return total;
  }

  function getOpenPermitCount(claimId) {
    const set = openPermits.get(claimId);
    return set ? set.size : 0;
  }

  function isDraining(claimId) {
    const set = drainFences.get(claimId);
    return Boolean(set && set.size > 0);
  }

  /**
   * Set an in-process drain fence on `claimId`, immediately blocking new mutation permits.
   * Returns an idempotent `release()` handle.
   */
  function beginDrainFence(claimId) {
    if (!isNonEmptyString(claimId)) throw new TypeError("claimId required");
    const fenceId = `fence-${++fenceSeq}`;
    let set = drainFences.get(claimId);
    if (!set) {
      set = new Set();
      drainFences.set(claimId, set);
    }
    set.add(fenceId);
    let released = false;
    return {
      fenceId,
      claimId,
      release() {
        if (released) return;
        released = true;
        const current = drainFences.get(claimId);
        if (current) {
          current.delete(fenceId);
          if (current.size === 0) drainFences.delete(claimId);
        }
      },
    };
  }

  /**
   * Wait outside the store lock until all open mutation permits on `claimId` close.
   */
  async function waitForPermitsDrained(claimId, { timeoutMs = 5000, pollMs = 5 } = {}) {
    // Wall-clock deadline: a frozen/logical test `clock()` must never stall permit draining.
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (getOpenPermitCount(claimId) > 0) {
      if (Date.now() >= deadline) {
        return { ok: false, code: STORE_CODES.PERMITS_OPEN, openPermits: getOpenPermitCount(claimId) };
      }
      await sleep(pollMs);
    }
    return { ok: true, openPermits: 0 };
  }

  /**
   * Register a drain fence, wait outside the lock for open permits to drain,
   * execute `fn`, and always clear the fence on exit if not kept explicitly.
   */
  async function withDrainFence(claimId, fn, { timeoutMs = 5000, pollMs = 5 } = {}) {
    const fence = beginDrainFence(claimId);
    try {
      const drained = await waitForPermitsDrained(claimId, { timeoutMs, pollMs });
      if (!drained.ok) return drained;
      return await fn(fence);
    } finally {
      fence.release();
    }
  }

  /**
   * Synchronous final check with NO await.
   * Must be called immediately after `await waitForGateClear()` and with no `await`
   * between this call and the protected action.
   */
  function checkSyncFinalBoundary({
    claimId,
    token,
    holder,
    expectedOwnerEpoch,
    grantId,
    taskId,
    roundId,
    expectedRoundRevision,
    requireDrainClear = true,
    requireLiveClaim = true,
    allowedClaimStates = ["active"],
    requireTransferClear = true,
    requireSessionStageReady = false,
    attemptId,
  } = {}) {
    if (!opened) return { ok: false, code: STORE_CODES.GATE_BLOCKED, reason: "store-not-open" };
    if (domainChanged) return { ok: false, code: STORE_CODES.DOMAIN_CHANGED, reason: "domain-changed" };
    if (readOnly) return { ok: false, code: STORE_CODES.INTEGRITY_ERROR, reason: integrityError?.message || "read-only" };
    if (commitInFlight || publishUnresolved) {
      return {
        ok: false,
        code: STORE_CODES.GATE_BLOCKED,
        reason: publishUnresolved ? "publish-unresolved" : "commit-in-flight",
      };
    }
    if (expectedOwnerEpoch !== undefined && ownerMeta?.ownerEpoch !== expectedOwnerEpoch) {
      return { ok: false, code: STORE_CODES.OWNER_STALE, reason: "owner-epoch-mismatch" };
    }
    if (requireDrainClear && claimId && isDraining(claimId)) {
      return { ok: false, code: STORE_CODES.DRAINING, reason: "claim-drain-fence-active" };
    }

    if (grantId) {
      const grant = state.grants[grantId];
      if (!grant || grant.status === "missing") {
        return { ok: false, code: STORE_CODES.GRANT_MISSING, reason: "grant-missing" };
      }
      if (grant.status !== "current") {
        return { ok: false, code: STORE_CODES.GRANT_STALE, reason: "grant-revoked-or-stale" };
      }
    }

    if (taskId) {
      const task = state.tasks[taskId];
      if (task && task.stopped === true) {
        return { ok: false, code: STORE_CODES.GRANT_STALE, reason: "task-stopped" };
      }
    }

    if (roundId) {
      const round = state.rounds[roundId];
      if (!round) return { ok: false, code: STORE_CODES.STALE, reason: "round-missing" };
      if (STRICTER_ROUND_STATES.has(round.state)) {
        return { ok: false, code: STORE_CODES.GRANT_STALE, reason: `round-${round.state}` };
      }
      if (expectedRoundRevision !== undefined && round.revision !== expectedRoundRevision) {
        return { ok: false, code: STORE_CODES.STALE, reason: "round-revision-changed" };
      }
    }

    if (requireLiveClaim && claimId) {
      const claim = state.claims[claimId];
      if (!claim) return { ok: false, code: STORE_CODES.STALE, reason: "claim-missing" };
      if (token !== undefined && claim.token !== token) {
        return { ok: false, code: STORE_CODES.STALE, reason: "claim-token-superseded" };
      }
      if (holder !== undefined && claim.holder !== holder) {
        return { ok: false, code: STORE_CODES.STALE, reason: "claim-holder-mismatch" };
      }
      if (claim.state === "uncertain") {
        return { ok: false, code: STORE_CODES.UNCERTAIN, reason: "claim-uncertain" };
      }
      if (!allowedClaimStates.includes(claim.state)) {
        return { ok: false, code: STORE_CODES.STALE, reason: `claim-${claim.state}` };
      }
      if (requireTransferClear && claim.transferAligning === true) {
        return { ok: false, code: STORE_CODES.UNCERTAIN, reason: "transfer-aligning" };
      }
    }

    if (requireTransferClear && claimId) {
      for (const custody of Object.values(state.dirtyCustody || {})) {
        if (!isObject(custody) || custody.state !== "aligning") continue;
        if (custody.sourceClaimId === claimId || custody.destinationClaimId === claimId) {
          return { ok: false, code: STORE_CODES.UNCERTAIN, reason: "dirty-custody-aligning" };
        }
      }
    }

    if (requireSessionStageReady && attemptId) {
      const attempt = state.attempts[attemptId];
      if (!attempt) return { ok: false, code: STORE_CODES.STALE, reason: "attempt-missing" };
      if (attempt.sessionStep === "inapplicable") {
        if (attempt.sessionContact !== "inapplicable") {
          return { ok: false, code: STORE_CODES.STALE, reason: "session-stage-inapplicable-mismatch" };
        }
      } else {
        if (attempt.sessionContact !== "confirmed") {
          return { ok: false, code: STORE_CODES.UNCERTAIN, reason: "session-contact-not-committed" };
        }
      }
    }

    return { ok: true, seq: headSeq, ownerEpoch: ownerMeta?.ownerEpoch ?? 0 };
  }

  /**
   * Synchronously verify the final boundary AND open an in-process mutation permit
   * in the same synchronous step (no await between check and permit registration).
   */
  function acquireMutationPermitSync(params = {}) {
    const check = checkSyncFinalBoundary(params);
    if (!check.ok) return check;
    const { claimId, token, effectId } = params;
    if (!isNonEmptyString(claimId)) {
      return { ok: false, code: STORE_CODES.STALE, reason: "claimId-required-for-permit" };
    }
    const permitId = `permit-${++permitSeq}`;
    let set = openPermits.get(claimId);
    if (!set) {
      set = new Set();
      openPermits.set(claimId, set);
    }
    set.add(permitId);
    let closed = false;
    return {
      ok: true,
      permit: {
        permitId,
        claimId,
        token,
        effectId: effectId || null,
        isClosed: () => closed,
        close() {
          if (closed) return false;
          closed = true;
          const current = openPermits.get(claimId);
          if (current) {
            current.delete(permitId);
            if (current.size === 0) openPermits.delete(claimId);
          }
          return true;
        },
      },
    };
  }

  function validateExpectedRevisions(currentState, expectedRevisions) {
    if (!Array.isArray(expectedRevisions)) return { ok: true };
    for (const item of expectedRevisions) {
      if (!isObject(item) || !COLLECTIONS.includes(item.collection) || !isNonEmptyString(item.id)) {
        return { ok: false, code: STORE_CODES.STALE, reason: "malformed-expected-revision" };
      }
      const existing = currentState[item.collection]?.[item.id];
      const actualRev = existing ? (existing.revision || 0) : 0;
      const expectedRev = item.revision === null || item.revision === undefined ? 0 : item.revision;
      if (actualRev !== expectedRev) {
        return {
          ok: false,
          code: STORE_CODES.REVISION_CONFLICT,
          collection: item.collection,
          id: item.id,
          expectedRevision: expectedRev,
          actualRevision: actualRev,
        };
      }
    }
    return { ok: true };
  }

  function validateInvariants(beforeState, afterState, { requiresZeroPermitsFor, meta, isPostContact }) {
    // 1. openPermits === 0 for any claim being released, transferred or reconciled.
    if (Array.isArray(requiresZeroPermitsFor)) {
      for (const claimId of requiresZeroPermitsFor) {
        const count = getOpenPermitCount(claimId);
        if (count > 0) {
          return { ok: false, code: STORE_CODES.PERMITS_OPEN, claimId, openPermits: count };
        }
      }
    }

    // 2. Legal claim state transitions and no conflicting live claims.
    for (const [claimId, afterClaim] of Object.entries(afterState.claims || {})) {
      const beforeClaim = beforeState.claims?.[claimId];
      if (beforeClaim && !isLegalClaimTransition(beforeClaim.state, afterClaim.state)) {
        return {
          ok: false,
          code: STORE_CODES.STALE,
          reason: `illegal-claim-transition:${beforeClaim.state}->${afterClaim.state}`,
          claimId,
        };
      }
      // Post-contact merges must never weaken stricter claim states.
      if (isPostContact && beforeClaim && STRICTER_CLAIM_STATES.has(beforeClaim.state) && afterClaim.state === "active") {
        return {
          ok: false,
          code: STORE_CODES.UNCERTAIN,
          reason: `cannot-weaken-claim-state:${beforeClaim.state}->${afterClaim.state}`,
          claimId,
        };
      }
      // Check conflicts only for newly created or newly live/changed claims.
      if (!beforeClaim || stable(beforeClaim.resources) !== stable(afterClaim.resources) ||
          beforeClaim.mode !== afterClaim.mode || beforeClaim.state !== afterClaim.state) {
        const conflict = checkClaimConflicts(afterState, afterClaim, overlaps);
        if (!conflict.ok) return conflict;
      }
    }

    // 3. Post-contact merges must never weaken stricter round states.
    if (isPostContact) {
      for (const [roundId, beforeRound] of Object.entries(beforeState.rounds || {})) {
        const afterRound = afterState.rounds?.[roundId];
        if (!afterRound) continue;
        if (STRICTER_ROUND_STATES.has(beforeRound.state) && afterRound.state === "open") {
          return { ok: false, code: STORE_CODES.STALE, reason: `cannot-weaken-round-state:${beforeRound.state}`, roundId };
        }
      }
    }

    // 4. One unsettled attempt per (intentId, purpose).
    const attemptUnique = checkUniqueUnsettledAttempt(afterState);
    if (!attemptUnique.ok) return attemptUnique;

    // 5. Protected fairness (§9.3).
    const fairness = checkProtectedFairness(afterState, meta, overlaps);
    if (!fairness.ok) return fairness;

    // 6. Mandatory call/spend budget headroom in commit 2 (§9.3).
    // Compare against beforeState.ledgers because apply() already added reservations to afterState.ledgers.
    if (isObject(meta?.budgetCheck)) {
      const budget = checkBudgetHeadroom({
        ledgers: beforeState.ledgers,
        demands: afterState.demands,
        reservations: meta.budgetCheck.reservations,
        isOptional: meta.budgetCheck.isOptional === true,
      });
      if (!budget.ok) return budget;
    }

    return { ok: true };
  }

  /**
   * Sync in-memory state forward from disk if newer valid commits exist.
   * Rejects gaps, bad checksums, unknown schemas, or domain changes.
   */
  async function syncFromDiskLocked() {
    await verifyRootUnchanged();
    const verified = await readAndVerifyChain();
    state = verified.state;
    headSeq = verified.headSeq;
    headDigest = verified.headDigest;
  }

  /**
   * Execute one atomic multi-record commit through the shared serialization gate
   * and innermost file lock (§5.2).
   */
  async function commit({
    kind,
    lane = "pre_contact",
    expectedRevisions = [],
    expectedOwnerEpoch,
    requiresZeroPermitsFor = [],
    requireQualified = false,
    allowUnrecovered = false,
    apply,
    meta = {},
  } = {}) {
    if (!opened) return { ok: false, code: STORE_CODES.GATE_BLOCKED, reason: "store-not-open" };
    if (!isNonEmptyString(kind) || typeof apply !== "function") {
      throw new TypeError("commit requires kind and apply function");
    }
    if (domainChanged) return { ok: false, code: STORE_CODES.DOMAIN_CHANGED, reason: "domain-changed" };
    if (readOnly) return { ok: false, code: STORE_CODES.INTEGRITY_ERROR, reason: integrityError?.message || "read-only" };
    if (publishUnresolved) {
      return { ok: false, code: STORE_CODES.GATE_BLOCKED, reason: "publish-unresolved" };
    }
    if (needsRecovery && !allowUnrecovered && kind !== "takeover_recovery") {
      return { ok: false, code: STORE_CODES.UNCERTAIN, reason: "recovery-required-after-takeover" };
    }
    if (requireQualified && configuredMode === "enforce" && !qualification.qualified) {
      return { ok: false, code: STORE_CODES.QUALIFICATION_REQUIRED, reason: qualification.reason };
    }

    const isPriority = lane === "post_contact" || lane === "control";
    // Acquire synchronously when free so an immediate sync boundary check sees
    // commitInFlight === true with no microtask gap (P4-18 / R4-35).
    if (!gateBusy) {
      gateBusy = true;
      commitInFlight = true;
    } else {
      await enterGate(isPriority);
      commitInFlight = true;
    }
    let lock = null;
    try {
      if (domainChanged) return { ok: false, code: STORE_CODES.DOMAIN_CHANGED, reason: "domain-changed" };
      if (readOnly) return { ok: false, code: STORE_CODES.INTEGRITY_ERROR, reason: integrityError?.message || "read-only" };
      if (publishUnresolved) {
        return { ok: false, code: STORE_CODES.GATE_BLOCKED, reason: "publish-unresolved" };
      }

      if (typeof faultHooks.beforeLock === "function") await faultHooks.beforeLock({ kind, lane });
      lock = await acquireFileLock();
      await verifyRootUnchanged();
      await verifyOwnerUnchanged(expectedOwnerEpoch ?? null);

      // Detect if an external commit advanced the chain unexpectedly (should not happen with single owner).
      const entries = await fs.readdir(commitsDir);
      let diskMaxSeq = headSeq;
      for (const name of entries) {
        if (/^\d+\.json$/.test(name)) {
          const n = Number(name.slice(0, -5));
          if (n > diskMaxSeq) diskMaxSeq = n;
        }
      }
      if (diskMaxSeq > headSeq) {
        return { ok: false, code: STORE_CODES.REVISION_CONFLICT, reason: "disk-head-advanced", diskMaxSeq, headSeq };
      }

      const revCheck = validateExpectedRevisions(state, expectedRevisions);
      if (!revCheck.ok) return revCheck;

      const seq = headSeq + 1;
      const now = clock();
      const draft = clone(state);
      const applyResult = apply(draft, {
        seq,
        now,
        domainId: domainMeta.domainId,
        ownerEpoch: ownerMeta.ownerEpoch,
        overlaps,
        digest,
        mode: configuredMode,
        qualification: clone(qualification),
      });
      if (applyResult && applyResult.ok === false) {
        return applyResult;
      }

      // Bump revision on every modified record automatically if not already bumped by apply.
      for (const col of COLLECTIONS) {
        const beforeCol = state[col] || {};
        const afterCol = draft[col] || {};
        for (const [id, rec] of Object.entries(afterCol)) {
          if (!isObject(rec)) continue;
          const prev = beforeCol[id];
          if (!prev) {
            if (!Number.isSafeInteger(rec.revision) || rec.revision < 1) rec.revision = 1;
          } else if (stable(prev) !== stable(rec)) {
            if ((rec.revision || 0) <= (prev.revision || 0)) {
              rec.revision = (prev.revision || 0) + 1;
            }
          }
        }
      }

      const invariants = validateInvariants(state, draft, {
        requiresZeroPermitsFor,
        meta: isObject(applyResult?.meta) ? { ...meta, ...applyResult.meta } : meta,
        isPostContact: lane === "post_contact",
      });
      if (!invariants.ok) return invariants;

      const { delta, changed } = computeDelta(state, draft);
      if (!changed) {
        if (kind === "takeover_recovery") needsRecovery = false;
        return { ok: true, seq: headSeq, headDigest, noOp: true, value: applyResult?.value ?? null };
      }

      const commitRecord = {
        schema: STORE_SCHEMA,
        seq,
        prevDigest: headDigest,
        domainId: domainMeta.domainId,
        ownerEpoch: ownerMeta.ownerEpoch,
        kind,
        timestamp: now,
        records: delta,
        meta: isObject(applyResult?.commitMeta) ? applyResult.commitMeta : {},
      };
      commitRecord.checksum = computeCommitChecksum(commitRecord);

      if (typeof faultHooks.beforePublish === "function") {
        await faultHooks.beforePublish({ seq, kind, lane, commitRecord });
      }

      const targetPath = path.join(commitsDir, commitFileName(seq));
      try {
        await writeExclusiveSynced(targetPath, JSON.stringify(commitRecord), {
          beforeSync: faultHooks.duringPublish
            ? () => faultHooks.duringPublish({ seq, kind, lane, targetPath })
            : undefined,
        });
      } catch (pubErr) {
        // Any failure during exclusive write/sync leaves publish outcome unknown!
        publishUnresolved = true;
        return {
          ok: false,
          code: STORE_CODES.STORAGE_FAULT,
          publishUnresolved: true,
          reason: pubErr?.code || pubErr?.message || "publish-error",
        };
      }

      if (typeof faultHooks.afterPublishBeforeSync === "function") {
        try {
          await faultHooks.afterPublishBeforeSync({ seq, kind, lane, targetPath });
        } catch (syncFault) {
          publishUnresolved = true;
          return {
            ok: false,
            code: STORE_CODES.STORAGE_FAULT,
            publishUnresolved: true,
            reason: syncFault?.message || "post-publish-sync-fault",
          };
        }
      }

      try {
        await syncDir(commitsDir);
      } catch (dirSyncErr) {
        publishUnresolved = true;
        return {
          ok: false,
          code: STORE_CODES.STORAGE_FAULT,
          publishUnresolved: true,
          reason: dirSyncErr?.code || dirSyncErr?.message || "dir-sync-error",
        };
      }

      if (typeof faultHooks.afterPublishBeforeMemoryUpdate === "function") {
        await faultHooks.afterPublishBeforeMemoryUpdate({ seq, kind, lane, targetPath, commitRecord });
      }

      // Publish + dir sync succeeded: advance in-memory copy while commitInFlight is still true.
      state = draft;
      headSeq = seq;
      headDigest = commitRecord.checksum;
      if (kind === "takeover_recovery") needsRecovery = false;

      return {
        ok: true,
        seq,
        headDigest,
        ownerEpoch: ownerMeta.ownerEpoch,
        commit: clone(commitRecord),
        value: applyResult?.value ?? null,
      };
    } catch (err) {
      return {
        ok: false,
        code: err?.code || STORE_CODES.STORAGE_FAULT,
        reason: err?.message || "commit-error",
      };
    } finally {
      if (lock) await releaseFileLock(lock.token);
      commitInFlight = false;
      leaveGate();
    }
  }

  /**
   * Resolve a `publishUnresolved` state by rereading the commit chain by commit ID,
   * verifying checksums, syncing the directory and restoring verified in-memory state.
   */
  async function resolveUnresolvedPublish() {
    if (!gateBusy) {
      gateBusy = true;
      commitInFlight = true;
    } else {
      await enterGate(true);
      commitInFlight = true;
    }
    let lock = null;
    try {
      lock = await acquireFileLock();
      await verifyRootUnchanged();
      await syncDir(commitsDir);
      const verified = await readAndVerifyChain();
      state = verified.state;
      headSeq = verified.headSeq;
      headDigest = verified.headDigest;
      publishUnresolved = false;
      return { ok: true, headSeq, headDigest };
    } catch (err) {
      readOnly = true;
      integrityError = err;
      return { ok: false, code: err?.code || STORE_CODES.INTEGRITY_ERROR, reason: err?.message || "recovery-failed" };
    } finally {
      if (lock) await releaseFileLock(lock.token);
      commitInFlight = false;
      leaveGate();
    }
  }

  /**
   * Pre-contact admission commit with strictly bounded retry (at most 2 retries,
   * i.e. 3 total attempts). On repeated REVISION_CONFLICT, returns RETURN_TO_QUEUE.
   * Never bypasses a refusal or hold (§5.2).
   */
  async function commitPreContact({ build, kind, requireQualified = true, meta = {}, expectedOwnerEpoch } = {}) {
    if (typeof build !== "function") throw new TypeError("build function required");
    const maxAttempts = 3; // initial + at most 2 retries
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const snapshot = clone(state);
      const plan = await build(snapshot, {
        headSeq,
        headDigest,
        ownerEpoch: ownerMeta?.ownerEpoch ?? 0,
        attempt,
        overlaps,
        digest,
      });
      if (!plan || plan.ok === false) {
        return plan || { ok: false, code: STORE_CODES.CONFLICT, reason: "proposal-rejected" };
      }
      const res = await commit({
        kind: kind || plan.kind || "pre_contact",
        lane: "pre_contact",
        expectedRevisions: plan.expectedRevisions || [],
        expectedOwnerEpoch,
        requireQualified,
        apply: plan.apply,
        meta: { ...meta, ...(plan.meta || {}) },
      });
      if (res.ok) return { ...res, attempts: attempt };
      if (res.code !== STORE_CODES.REVISION_CONFLICT) return { ...res, attempts: attempt };
      // Allow tests to inject concurrent changes between retries (not after final attempt).
      if (attempt < maxAttempts && typeof faultHooks.onPreContactRetry === "function") {
        await faultHooks.onPreContactRetry({ attempt, kind, res });
      }
    }
    return {
      ok: false,
      code: STORE_CODES.RETURN_TO_QUEUE,
      reason: "revision-conflict-exhausted",
      attempts: maxAttempts,
    };
  }

  /**
   * Post-contact / reconciliation idempotent commit (§5.2, P4-20).
   * Takes priority at the serialization gate. NEVER uses the two-retry queue return
   * and NEVER returns work to dispatch. Retries revision conflicts until committed
   * or an already-recorded identical observation is found.
   */
  async function commitReconciliation({
    kind,
    observationKey,
    observationDigest,
    build,
    requiresZeroPermitsFor = [],
    allowUnrecovered = false,
    expectedOwnerEpoch,
    maxConflicts = 64,
    onStorageFault,
    meta = {},
  } = {}) {
    if (!isNonEmptyString(kind) || typeof build !== "function") {
      throw new TypeError("reconciliation requires kind and build");
    }
    let conflicts = 0;
    while (true) {
      // Idempotent short-circuit if already recorded with matching digest.
      if (isNonEmptyString(observationKey) && state.observations[observationKey]) {
        const existing = state.observations[observationKey];
        if (!observationDigest || existing.observationDigest === observationDigest) {
          return {
            ok: true,
            idempotentNoOp: true,
            seq: existing.seq,
            headSeq,
            observation: clone(existing),
          };
        }
      }

      const snapshot = clone(state);
      const plan = await build(snapshot, {
        headSeq,
        headDigest,
        ownerEpoch: ownerMeta?.ownerEpoch ?? 0,
        conflicts,
        overlaps,
        digest,
      });
      if (!plan || plan.ok === false) {
        return plan || { ok: false, code: STORE_CODES.UNCERTAIN, reason: "reconciliation-rejected" };
      }

      const res = await commit({
        kind,
        lane: "post_contact",
        expectedRevisions: plan.expectedRevisions || [],
        expectedOwnerEpoch,
        requiresZeroPermitsFor: plan.requiresZeroPermitsFor || requiresZeroPermitsFor,
        allowUnrecovered,
        meta: { ...meta, ...(plan.meta || {}) },
        apply(draft, ctx) {
          if (isNonEmptyString(observationKey) && draft.observations[observationKey]) {
            const existing = draft.observations[observationKey];
            if (!observationDigest || existing.observationDigest === observationDigest) {
              return { ok: true, value: { idempotentNoOp: true, existingSeq: existing.seq } };
            }
          }
          const inner = plan.apply(draft, ctx);
          if (inner && inner.ok === false) return inner;
          if (isNonEmptyString(observationKey)) {
            draft.observations[observationKey] = {
              observationKey,
              observationDigest: observationDigest || null,
              kind,
              seq: ctx.seq,
              recordedAt: ctx.now,
              revision: 1,
            };
          }
          return inner;
        },
      });

      if (res.ok) {
        return {
          ...res,
          conflicts,
          idempotentNoOp: Boolean(res.value?.idempotentNoOp || res.noOp),
        };
      }
      if (res.code === STORE_CODES.REVISION_CONFLICT) {
        conflicts += 1;
        if (conflicts > maxConflicts) {
          return {
            ok: false,
            code: STORE_CODES.UNCERTAIN,
            reason: "reconciliation-conflict-limit",
            conflicts,
            retainedEvidence: { kind, observationKey, observationDigest },
          };
        }
        // Sync if disk head moved ahead during concurrent fault test.
        if (res.reason === "disk-head-advanced") {
          await enterGate(true);
          try {
            const lock = await acquireFileLock();
            try { await syncFromDiskLocked(); } finally { await releaseFileLock(lock.token); }
          } finally { leaveGate(); }
        }
        if (typeof faultHooks.onReconciliationRetry === "function") {
          await faultHooks.onReconciliationRetry({ conflicts, kind, observationKey });
        }
        continue;
      }

      // Non-conflict storage or integrity fault: halt contact, retain evidence, never drop or requeue.
      if (typeof onStorageFault === "function") {
        onStorageFault({ kind, observationKey, observationDigest, error: res });
      }
      return {
        ok: false,
        code: res.code || STORE_CODES.STORAGE_FAULT,
        reason: res.reason,
        publishUnresolved: Boolean(res.publishUnresolved),
        conflicts,
        retainedEvidence: { kind, observationKey, observationDigest },
      };
    }
  }

  /**
   * Write a verified snapshot while keeping unsettled work and the highest commit number.
   */
  async function createSnapshot() {
    if (!gateBusy) {
      gateBusy = true;
      commitInFlight = true;
    } else {
      await enterGate(true);
      commitInFlight = true;
    }
    let lock = null;
    try {
      lock = await acquireFileLock();
      await verifyRootUnchanged();
      const verified = await readAndVerifyChain();
      if (verified.headSeq < 1) return { ok: false, reason: "no-commits" };
      const snap = {
        schema: STORE_SCHEMA,
        upToSeq: verified.headSeq,
        headDigest: verified.headDigest,
        domainId: domainMeta.domainId,
        state: verified.state,
      };
      snap.checksum = computeSnapshotChecksum(snap);
      const target = path.join(snapshotsDir, snapshotFileName(verified.headSeq));
      try {
        await writeExclusiveSynced(target, JSON.stringify(snap));
        await syncDir(snapshotsDir);
      } catch (err) {
        if (!err || err.code !== "EEXIST") throw err;
      }
      // Keep the highest commit number file on disk; only older commits strictly below upToSeq could be pruned.
      return { ok: true, upToSeq: verified.headSeq, headDigest: verified.headDigest };
    } finally {
      if (lock) await releaseFileLock(lock.token);
      commitInFlight = false;
      leaveGate();
    }
  }

  /** Read-only snapshot of a collection or single record (never exposes mutable internal state). */
  function getRecord(collection, id) {
    if (!COLLECTIONS.includes(collection)) return null;
    const rec = state[collection]?.[id];
    return rec ? clone(rec) : null;
  }

  function getCollection(collection) {
    if (!COLLECTIONS.includes(collection)) return {};
    return clone(state[collection] || {});
  }

  function getStateSnapshot() {
    return {
      headSeq,
      headDigest,
      ownerEpoch: ownerMeta?.ownerEpoch ?? 0,
      domainId: domainMeta?.domainId ?? null,
      state: clone(state),
    };
  }

  /**
   * Read-only recovery view for Main after compaction (§10.3).
   * Returns safe labels, statuses, counts and revisions (no file contents or private account IDs).
   */
  function getRecoveryView() {
    const tasks = Object.values(state.tasks || {}).map(t => ({
      taskId: t.taskId,
      state: t.state,
      stopped: Boolean(t.stopped),
      objective: t.objective || null,
      duties: clone(t.duties || []),
      revision: t.revision || 0,
    }));
    const grants = Object.values(state.grants || {}).map(g => ({
      grantId: g.grantId,
      status: g.status,
      taskId: g.taskId || null,
      revision: g.revision || 0,
    }));
    const decisions = Object.values(state.decisions || {}).map(d => ({
      decisionId: d.decisionId,
      kind: d.kind || null,
      status: d.status,
      consumedBy: d.consumedBy || null,
      digest: d.digest || null,
      revision: d.revision || 0,
    }));
    const claims = Object.values(state.claims || {}).map(c => ({
      claimId: c.claimId,
      intentId: c.intentId || null,
      state: c.state,
      token: c.token,
      mode: c.mode,
      resourceCount: Array.isArray(c.resources) ? c.resources.length : 0,
      openPermits: getOpenPermitCount(c.claimId),
      draining: isDraining(c.claimId),
      transferAligning: Boolean(c.transferAligning),
      revision: c.revision || 0,
    }));
    const uncertainOperations = [
      ...Object.values(state.attempts || {})
        .filter(a => a.state === "uncertain")
        .map(a => ({ kind: "attempt", id: a.attemptId, intentId: a.intentId, code: STORE_CODES.UNCERTAIN, revision: a.revision || 0 })),
      ...Object.values(state.effects || {})
        .filter(e => e.outcome === "uncertain" || e.outcome === "may_have_happened")
        .map(e => ({ kind: "effect", id: e.effectId, claimId: e.claimId, outcome: e.outcome, revision: e.revision || 0 })),
    ];
    const queue = Object.values(state.demands || {})
      .filter(d => d.status === "waiting" || d.status === "protected" || d.status === "suspended")
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map(d => ({
        demandId: d.demandId,
        role: d.role || null,
        mandatory: Boolean(d.mandatory),
        status: d.status,
        waitingOn: d.waitingOn || null,
        order: d.order ?? 0,
        bypassCount: d.bypassCount || 0,
        revision: d.revision || 0,
      }));
    const dirtyCustody = Object.values(state.dirtyCustody || {}).map(d => ({
      workspaceId: d.workspaceId,
      state: d.state,
      custodian: d.custodian || null,
      author: d.author || null,
      entryCount: Array.isArray(d.changedEntries) ? d.changedEntries.length : 0,
      inventoryDigest: d.inventoryDigest || null,
      transferId: d.transferId || null,
      revision: d.revision || 0,
    }));

    return {
      revision: headSeq,
      headDigest,
      domain: getStatus(),
      tasks,
      grants,
      decisions,
      claims,
      uncertainOperations,
      queue,
      dirtyCustody,
    };
  }

  /**
   * Simulate crash/test reset of in-memory state by forcing a reread from disk.
   * Useful for verifying recovery without destroying disk history.
   */
  async function reloadForTestOnly() {
    await enterGate(true);
    commitInFlight = true;
    try {
      const verified = await readAndVerifyChain();
      state = verified.state;
      headSeq = verified.headSeq;
      headDigest = verified.headDigest;
      publishUnresolved = false;
      return { ok: true, headSeq, headDigest };
    } finally {
      commitInFlight = false;
      leaveGate();
    }
  }

  return {
    open,
    getStatus,
    markUnqualified,
    waitForGateClear,
    beginDrainFence,
    waitForPermitsDrained,
    withDrainFence,
    isDraining,
    getOpenPermitCount,
    checkSyncFinalBoundary,
    acquireMutationPermitSync,
    commit,
    commitPreContact,
    commitReconciliation,
    resolveUnresolvedPublish,
    createSnapshot,
    getRecord,
    getCollection,
    getStateSnapshot,
    getRecoveryView,
    reloadForTestOnly,
    // Expose internal test helpers safely? Only pure flags/counts:
    _debugFlags: () => ({
      commitInFlight,
      publishUnresolved,
      readOnly,
      domainChanged,
      drainFenceCount: drainFences.size,
      priorityQueueLength: priorityQueue.length,
      normalQueueLength: normalQueue.length,
      openPermitCount: countAllOpenPermits(),
    }),
  };
}

export async function openCouncilStore(options = {}) {
  const store = createCouncilStore(options);
  await store.open();
  return store;
}

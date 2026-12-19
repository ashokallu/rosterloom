// Authoritative workspace-trust provider for Phase 5A (Design-04 §§3.1, 3.3, 4.1).
// Completely separate from host-trusted-host-config.mjs (agent-route approvals).
// Approving an agent route NEVER establishes workspace trust and NEVER turns
// repository text into instructions or active policy.
import { createHash } from "node:crypto";
import { isCanonicalResource } from "./host-resource-identity.mjs";

export const TRUST_STATES = Object.freeze(["trusted", "untrusted", "revoked", "unavailable"]);

export const WORKSPACE_TRUST_CODES = Object.freeze({
  TRUSTED: "workspace_trust:trusted",
  UNTRUSTED: "workspace_trust:untrusted",
  REVOKED: "workspace_trust:revoked",
  UNAVAILABLE: "workspace_trust:unavailable",
  INVALID_ROOT: "workspace_trust:invalid_root",
  ROUTE_APPROVAL_REJECTED: "workspace_trust:route_approval_not_workspace_trust",
  MISSING_DECISION: "workspace_trust:missing_owner_decision",
  STORE_UNREADABLE: "workspace_trust:store_unreadable",
});

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const safeInt = value => Number.isSafeInteger(value) && value >= 0;

/**
 * Returns true when an object looks like an agent-route approval payload
 * (e.g., trusted-host-routes.v1) rather than an explicit workspace-trust record.
 */
export function isRouteApprovalShape(value) {
  if (!isObject(value)) return false;
  if (typeof value.routeId === "string" && value.routeId.trim().length > 0) return true;
  if (typeof value.agentKind === "string" && value.agentKind.trim().length > 0) return true;
  if (value.schema === "trusted-host-routes.v1" || value.kind === "route_approval") return true;
  if (value.source === "trusted-host-routes.v1.json" || value.routeApproval === true) return true;
  return false;
}

/**
 * Extracts a stable canonical project-root key bound to Phase 4 canonical fs
 * identity (mount + dev + ino). Never accepts relative, symlinked, or
 * uncanonicalized strings.
 */
export function canonicalProjectRootKey(projectRootCanonical) {
  if (!isObject(projectRootCanonical)) return null;
  if (isRouteApprovalShape(projectRootCanonical)) return null;

  // Phase 4 host-resource-identity.mjs canonical fs shape.
  if (isCanonicalResource(projectRootCanonical) && projectRootCanonical.class === "fs") {
    if (projectRootCanonical.unknown === true) return null;
    const loc = projectRootCanonical.locations?.[0];
    if (loc && typeof loc.device === "string" && Array.isArray(loc.path) && nonEmpty(projectRootCanonical.object)) {
      const mountPath = `/${loc.path.join("/")}`;
      return `fs:${loc.device}:${mountPath}:${projectRootCanonical.object}`;
    }
    if (nonEmpty(projectRootCanonical.fingerprint)) {
      return `fs:${projectRootCanonical.fingerprint}`;
    }
  }

  // Direct canonical fs descriptor { dev, ino, mount } (or { class: "fs", dev, ino, mount }).
  if (projectRootCanonical.class !== undefined && projectRootCanonical.class !== "fs") {
    return null;
  }
  const hasMount = nonEmpty(projectRootCanonical.mount);
  const hasDev = projectRootCanonical.dev !== undefined && projectRootCanonical.dev !== null && String(projectRootCanonical.dev).length > 0;
  const hasIno = projectRootCanonical.ino !== undefined && projectRootCanonical.ino !== null && String(projectRootCanonical.ino).length > 0;
  if (!hasMount || !hasDev || !hasIno) return null;
  const mount = projectRootCanonical.mount.trim();
  if (!mount.startsWith("/") || mount.split("/").includes("..")) return null;
  return `fs:${mount}:${String(projectRootCanonical.dev)}:${String(projectRootCanonical.ino)}`;
}

/**
 * Computes a disclosure-safe opaque handle for a canonical root key.
 * Never embeds the underlying filesystem path, dev, or ino.
 */
export function opaqueRootHandle(projectRootKey, salt = "rosterloom.workspace-trust.v1") {
  if (!nonEmpty(projectRootKey)) return null;
  return `root:${createHash("sha256").update(`${salt}\0${projectRootKey}`).digest("hex").slice(0, 24)}`;
}

/**
 * Builds the disclosure-safe push invalidation payload required by Design-04 §4.1
 * and §11.1 (Astra-03 #2): carries only authzGeneration with zero root identities.
 */
export function buildOpaqueInvalidationEvent(authzGeneration) {
  if (!safeInt(authzGeneration)) {
    throw new TypeError("authzGeneration must be a non-negative safe integer");
  }
  return Object.freeze({ authzGeneration });
}

export function isWorkspaceTrusted(result) {
  return isObject(result) && result.state === "trusted" && safeInt(result.trustEpoch) && nonEmpty(result.acceptingDecisionId);
}

export function isWorkspaceTrustAvailable(result) {
  return isObject(result) && result.state !== "unavailable";
}

/**
 * Creates an authoritative host-owned workspace-trust store.
 * Maintains monotonic per-root trustEpoch and a single host-wide monotonic
 * authzGeneration that advances on every grant or revocation.
 */
export function createWorkspaceTrustStore({
  initialEntries = [],
  now = Date.now,
  onAuthzInvalidated = null,
  initialAuthzGeneration = 0,
  readable = true,
} = {}) {
  const entries = new Map();
  const listeners = new Set();
  let isReadable = readable !== false;
  let authzGeneration = safeInt(initialAuthzGeneration) ? initialAuthzGeneration : 0;

  const notifyInvalidation = () => {
    const event = buildOpaqueInvalidationEvent(authzGeneration);
    if (typeof onAuthzInvalidated === "function") {
      try { onAuthzInvalidated(event); } catch { /* notification errors never roll back revocation */ }
    }
    for (const listener of listeners) {
      try { listener(event); } catch { /* listener errors never roll back revocation */ }
    }
    return event;
  };

  for (const item of Array.isArray(initialEntries) ? initialEntries : []) {
    if (!isObject(item) || isRouteApprovalShape(item)) continue;
    const key = canonicalProjectRootKey(item.projectRootCanonical);
    if (!key) continue;
    const state = TRUST_STATES.includes(item.state) && item.state !== "unavailable" ? item.state : "untrusted";
    if (state === "trusted" && !nonEmpty(item.acceptingDecisionId)) continue;
    entries.set(key, {
      projectRootKey: key,
      state,
      trustEpoch: safeInt(item.trustEpoch) ? item.trustEpoch : (state === "untrusted" ? 0 : 1),
      acceptingDecisionId: state === "trusted" ? item.acceptingDecisionId : null,
      ownerActor: nonEmpty(item.ownerActor) ? item.ownerActor : null,
      note: nonEmpty(item.note) ? item.note : null,
      updatedAt: safeInt(item.updatedAt) ? item.updatedAt : now(),
    });
  }

  function resolve({ projectRootCanonical, routeApproval = undefined } = {}) {
    if (!isReadable) {
      return Object.freeze({
        state: "unavailable",
        trustEpoch: 0,
        acceptingDecisionId: null,
        authzGeneration,
        projectRootKey: null,
        reason: WORKSPACE_TRUST_CODES.STORE_UNREADABLE,
      });
    }
    if (routeApproval !== undefined && !projectRootCanonical) {
      return Object.freeze({
        state: "untrusted",
        trustEpoch: 0,
        acceptingDecisionId: null,
        authzGeneration,
        projectRootKey: null,
        reason: WORKSPACE_TRUST_CODES.ROUTE_APPROVAL_REJECTED,
      });
    }
    if (isRouteApprovalShape(projectRootCanonical)) {
      return Object.freeze({
        state: "untrusted",
        trustEpoch: 0,
        acceptingDecisionId: null,
        authzGeneration,
        projectRootKey: null,
        reason: WORKSPACE_TRUST_CODES.ROUTE_APPROVAL_REJECTED,
      });
    }
    const key = canonicalProjectRootKey(projectRootCanonical);
    if (!key) {
      return Object.freeze({
        state: "unavailable",
        trustEpoch: 0,
        acceptingDecisionId: null,
        authzGeneration,
        projectRootKey: null,
        reason: WORKSPACE_TRUST_CODES.INVALID_ROOT,
      });
    }
    const record = entries.get(key);
    if (!record) {
      return Object.freeze({
        state: "untrusted",
        trustEpoch: 0,
        acceptingDecisionId: null,
        authzGeneration,
        projectRootKey: key,
        reason: WORKSPACE_TRUST_CODES.UNTRUSTED,
      });
    }
    if (record.state === "trusted" && !nonEmpty(record.acceptingDecisionId)) {
      return Object.freeze({
        state: "unavailable",
        trustEpoch: record.trustEpoch,
        acceptingDecisionId: null,
        authzGeneration,
        projectRootKey: key,
        reason: WORKSPACE_TRUST_CODES.MISSING_DECISION,
      });
    }
    return Object.freeze({
      state: record.state,
      trustEpoch: record.trustEpoch,
      acceptingDecisionId: record.state === "trusted" ? record.acceptingDecisionId : null,
      authzGeneration,
      projectRootKey: key,
      reason: record.state === "trusted"
        ? WORKSPACE_TRUST_CODES.TRUSTED
        : record.state === "revoked"
          ? WORKSPACE_TRUST_CODES.REVOKED
          : WORKSPACE_TRUST_CODES.UNTRUSTED,
    });
  }

  function grant({ projectRootCanonical, acceptingDecisionId, ownerActor = "owner", note = null, at = now() } = {}) {
    if (!isReadable) {
      return Object.freeze({ ok: false, code: WORKSPACE_TRUST_CODES.STORE_UNREADABLE });
    }
    if (isRouteApprovalShape(projectRootCanonical) || isRouteApprovalShape(acceptingDecisionId)) {
      return Object.freeze({ ok: false, code: WORKSPACE_TRUST_CODES.ROUTE_APPROVAL_REJECTED });
    }
    const key = canonicalProjectRootKey(projectRootCanonical);
    if (!key) {
      return Object.freeze({ ok: false, code: WORKSPACE_TRUST_CODES.INVALID_ROOT });
    }
    if (!nonEmpty(acceptingDecisionId)) {
      return Object.freeze({ ok: false, code: WORKSPACE_TRUST_CODES.MISSING_DECISION });
    }
    const prev = entries.get(key);
    const nextEpoch = (prev ? prev.trustEpoch : 0) + 1;
    authzGeneration += 1;
    const record = {
      projectRootKey: key,
      state: "trusted",
      trustEpoch: nextEpoch,
      acceptingDecisionId: acceptingDecisionId.trim(),
      ownerActor: nonEmpty(ownerActor) ? ownerActor.trim() : "owner",
      note: nonEmpty(note) ? note : null,
      updatedAt: safeInt(at) ? at : now(),
    };
    entries.set(key, record);
    notifyInvalidation();
    return Object.freeze({
      ok: true,
      state: "trusted",
      trustEpoch: nextEpoch,
      acceptingDecisionId: record.acceptingDecisionId,
      authzGeneration,
      projectRootKey: key,
    });
  }

  function revoke({ projectRootCanonical, reason = "owner_revoked", at = now() } = {}) {
    if (!isReadable) {
      return Object.freeze({ ok: false, code: WORKSPACE_TRUST_CODES.STORE_UNREADABLE });
    }
    const key = canonicalProjectRootKey(projectRootCanonical);
    if (!key) {
      return Object.freeze({ ok: false, code: WORKSPACE_TRUST_CODES.INVALID_ROOT });
    }
    const prev = entries.get(key);
    const nextEpoch = (prev ? prev.trustEpoch : 0) + 1;
    authzGeneration += 1;
    entries.set(key, {
      projectRootKey: key,
      state: "revoked",
      trustEpoch: nextEpoch,
      acceptingDecisionId: null,
      ownerActor: prev?.ownerActor ?? null,
      note: nonEmpty(reason) ? reason : "owner_revoked",
      updatedAt: safeInt(at) ? at : now(),
    });
    notifyInvalidation();
    return Object.freeze({
      ok: true,
      state: "revoked",
      trustEpoch: nextEpoch,
      acceptingDecisionId: null,
      authzGeneration,
      projectRootKey: key,
    });
  }

  function setReadable(value) {
    const next = Boolean(value);
    if (next !== isReadable) {
      isReadable = next;
      authzGeneration += 1;
      notifyInvalidation();
    }
    return isReadable;
  }

  function getAuthzGeneration() {
    return authzGeneration;
  }

  /**
   * 5B coordination export (Design-04 §4.1, §11.1 Astra-03 #2):
   * Returns G02-filtered trust epochs containing ONLY roots the host-derived
   * viewer is expressly authorized to inspect. Never exposes unauthorized roots.
   */
  function getAuthorizedTrustEpochs({ authorizedRootKeys = [], allowRootKey = null } = {}) {
    if (!isReadable) {
      return Object.freeze({ available: false, authzGeneration, epochs: Object.freeze({}) });
    }
    const allowed = new Set(Array.isArray(authorizedRootKeys) ? authorizedRootKeys.filter(nonEmpty) : []);
    const epochs = {};
    for (const [key, record] of entries.entries()) {
      const permitted = typeof allowRootKey === "function"
        ? Boolean(allowRootKey(key, record))
        : allowed.has(key);
      if (!permitted) continue;
      epochs[key] = Object.freeze({
        state: record.state,
        trustEpoch: record.trustEpoch,
        handle: opaqueRootHandle(key),
      });
    }
    return Object.freeze({
      available: true,
      authzGeneration,
      epochs: Object.freeze(epochs),
    });
  }

  function subscribeAuthzInvalidation(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("listener must be a function");
    }
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return Object.freeze({
    resolve,
    grant,
    revoke,
    setReadable,
    getAuthzGeneration,
    getAuthorizedTrustEpochs,
    subscribeAuthzInvalidation,
  });
}

/**
 * Design-04 §3.1 top-level interface. Never throws; fails closed to
 * `unavailable` on missing/broken trust store or invalid canonical root.
 */
export function resolveWorkspaceTrust({ projectRootCanonical, trustStore } = {}) {
  if (!trustStore || typeof trustStore.resolve !== "function") {
    return Object.freeze({
      state: "unavailable",
      trustEpoch: 0,
      acceptingDecisionId: null,
      authzGeneration: 0,
      projectRootKey: null,
      reason: WORKSPACE_TRUST_CODES.STORE_UNREADABLE,
    });
  }
  try {
    const result = trustStore.resolve({ projectRootCanonical });
    if (!isObject(result) || !TRUST_STATES.includes(result.state)) {
      return Object.freeze({
        state: "unavailable",
        trustEpoch: 0,
        acceptingDecisionId: null,
        authzGeneration: 0,
        projectRootKey: null,
        reason: WORKSPACE_TRUST_CODES.STORE_UNREADABLE,
      });
    }
    return Object.freeze({
      state: result.state,
      trustEpoch: safeInt(result.trustEpoch) ? result.trustEpoch : 0,
      acceptingDecisionId: result.state === "trusted" && nonEmpty(result.acceptingDecisionId)
        ? result.acceptingDecisionId
        : null,
      authzGeneration: safeInt(result.authzGeneration) ? result.authzGeneration : 0,
      projectRootKey: nonEmpty(result.projectRootKey) ? result.projectRootKey : null,
      reason: nonEmpty(result.reason) ? result.reason : WORKSPACE_TRUST_CODES.UNAVAILABLE,
    });
  } catch {
    return Object.freeze({
      state: "unavailable",
      trustEpoch: 0,
      acceptingDecisionId: null,
      authzGeneration: 0,
      projectRootKey: null,
      reason: WORKSPACE_TRUST_CODES.STORE_UNREADABLE,
    });
  }
}

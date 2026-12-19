// Evidence sensitivity classification, G02.a/G02.b disclosure gating,
// identifier redaction, and 5B viewer-filtered projection (Design-04 §§3.7, 4.1).
//
// Missing sensitivity ALWAYS defaults to "unknown" (never "low", C1.2).
// A multi-project relationship grants ZERO implicit disclosure authority.
import { createHash } from "node:crypto";

export const SENSITIVITY_LEVELS = Object.freeze(["low", "internal", "confidential", "restricted", "unknown"]);
export const MOVEMENT_KINDS = Object.freeze(["none", "access", "persist", "transfer", "display"]);
export const EVIDENCE_CODES = Object.freeze({
  ALLOWED: "G02:allowed",
  UNCLASSIFIED: "G02.a:unclassified",
  PROHIBITED: "G02.b:prohibited",
});

const KNOWN_SENSITIVITY = new Set(["low", "internal", "confidential", "restricted"]);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const strArray = value => Array.isArray(value)
  ? [...new Set(value.filter(nonEmpty).map(item => item.trim()))]
  : null;

const REDACTION_PATTERNS = Object.freeze([
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, "[redacted-key]"],
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted-auth]"],
  [/\b(?:sk|pk|ghp|gho|ghu|ghs|glpat|xox[baprs]|AIza)[-_A-Za-z0-9]{12,}/gu, "[redacted-token]"],
  [/\b(?:cookie|set-cookie|authorization)\s*[:=]\s*[^\r\n;,]{4,}/giu, "[redacted-header]"],
  [/\b(?:session[_-]?id|thread[_-]?id|conversation[_-]?id|grant[_-]?id|token)\s*[:=]\s*["']?[A-Za-z0-9._:-]{6,}["']?/giu, "[redacted-id]"],
  [/\/[^\s"'<>]*\/tmp\/worktrees\/[^\s"'<>]*/gu, "[redacted-worktree-path]"],
  [/\/home\/[^\s"'<>]+/gu, "[redacted-home-path]"],
  [/\bct_[0-9a-f]{16,}\b/giu, "[redacted-task-id]"],
]);

/**
 * Strips tokens, private keys, cookies, session/task IDs, and local paths
 * before text enters summaries, logs, or UI projections.
 */
export function redactSensitiveText(text, { maxChars = 240 } = {}) {
  if (typeof text !== "string" || text.length === 0) return "";
  let cleaned = text;
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  cleaned = cleaned.replace(/\s+/gu, " ").trim();
  if (Number.isSafeInteger(maxChars) && maxChars > 0 && cleaned.length > maxChars) {
    return `${cleaned.slice(0, maxChars - 1)}…`;
  }
  return cleaned;
}

function defaultEvidenceId(item) {
  const basis = JSON.stringify({
    src: item.sourceProjectCanonical ?? null,
    summary: typeof item.redactedSummary === "string" ? item.redactedSummary : "",
    sensitivity: item.sensitivity ?? "unknown",
  });
  return `ev:${createHash("sha256").update(basis).digest("hex").slice(0, 16)}`;
}

/**
 * Normalizes and tags an evidence item per Design-04 §3.7.
 * Missing or unrecognized sensitivity ALWAYS defaults to "unknown" (never "low").
 */
export function classifyEvidence(raw = {}) {
  try {
    const item = isObject(raw) ? raw : {};
    const rawSensitivity = typeof item.sensitivity === "string" ? item.sensitivity.trim().toLowerCase() : "";
    const sensitivity = KNOWN_SENSITIVITY.has(rawSensitivity) ? rawSensitivity : "unknown";
    const allowedAudiences = strArray(item.allowedAudiences);
    const permittedTransports = strArray(item.permittedTransports);
    const permittedPersistence = strArray(item.permittedPersistence);
    const retentionClass = nonEmpty(item.retentionClass) ? item.retentionClass.trim() : null;
    const sourceProjectCanonical = nonEmpty(item.sourceProjectCanonical) ? item.sourceProjectCanonical.trim() : null;
    const evidenceId = nonEmpty(item.evidenceId)
      ? item.evidenceId.trim()
      : (nonEmpty(item.id) ? item.id.trim() : defaultEvidenceId(item));
    const summarySource = nonEmpty(item.redactedSummary)
      ? item.redactedSummary
      : (nonEmpty(item.summary) ? item.summary : "");
    const redactedSummary = redactSensitiveText(summarySource);
    const classified = sensitivity !== "unknown" && allowedAudiences !== null && allowedAudiences.length > 0;
    return Object.freeze({
      evidenceId,
      sensitivity,
      sourceProjectCanonical,
      allowedAudiences: allowedAudiences ? Object.freeze(allowedAudiences) : null,
      permittedTransports: permittedTransports ? Object.freeze(permittedTransports) : null,
      permittedPersistence: permittedPersistence ? Object.freeze(permittedPersistence) : null,
      retentionClass,
      redactedSummary,
      material: item.material === true,
      classified,
    });
  } catch {
    return Object.freeze({
      evidenceId: "ev:unreadable",
      sensitivity: "unknown",
      sourceProjectCanonical: null,
      allowedAudiences: null,
      permittedTransports: null,
      permittedPersistence: null,
      retentionClass: null,
      redactedSummary: "[unreadable-evidence]",
      material: true,
      classified: false,
    });
  }
}

function audienceMatches(allowedAudiences, recipient, recipientProject) {
  if (!Array.isArray(allowedAudiences) || allowedAudiences.length === 0) return false;
  if (allowedAudiences.includes("*")) return true;
  if (nonEmpty(recipient) && allowedAudiences.includes(recipient.trim())) return true;
  if (nonEmpty(recipientProject) && allowedAudiences.includes(`project:${recipientProject.trim()}`)) return true;
  return false;
}

/**
 * Enforces G02.a (classification established) and G02.b (disclosure permitted)
 * across access, persistence, transfer, and UI display projection.
 * Multi-project membership grants ZERO implicit disclosure authority.
 */
export function evaluateEvidenceAccess({
  item,
  movement = "access",
  recipient = null,
  recipientProject = null,
  transport = null,
  persistence = null,
  retention = null,
  withinAuthorizedRoute = false,
  transportPermitted = undefined,
  persistencePermitted = undefined,
  retentionPermitted = undefined,
} = {}) {
  const tagged = classifyEvidence(item);
  const normalizedMovement = MOVEMENT_KINDS.includes(movement) ? movement : "transfer";
  const sameProject = Boolean(
    nonEmpty(tagged.sourceProjectCanonical) &&
    nonEmpty(recipientProject) &&
    tagged.sourceProjectCanonical === recipientProject.trim()
  );

  // G02.a: sensitivity and permitted audience must both be established.
  const unclassifiedReasons = [];
  if (tagged.sensitivity === "unknown") unclassifiedReasons.push("missing_sensitivity");
  if (!tagged.allowedAudiences || tagged.allowedAudiences.length === 0) {
    unclassifiedReasons.push("missing_allowed_audiences");
  }
  if (unclassifiedReasons.length > 0) {
    if (normalizedMovement === "none" || (normalizedMovement === "access" && withinAuthorizedRoute === true)) {
      return Object.freeze({
        allowed: true,
        held: false,
        refused: false,
        outcome: "allow",
        code: EVIDENCE_CODES.UNCLASSIFIED,
        evidenceId: tagged.evidenceId,
        sensitivity: tagged.sensitivity,
        withinAuthorizedRoute: true,
        widerMovementBlocked: true,
        redactedSummary: tagged.redactedSummary,
        reasons: Object.freeze(unclassifiedReasons),
      });
    }
    return Object.freeze({
      allowed: false,
      held: true,
      refused: false,
      outcome: "hold",
      code: EVIDENCE_CODES.UNCLASSIFIED,
      evidenceId: tagged.evidenceId,
      sensitivity: tagged.sensitivity,
      withinAuthorizedRoute: false,
      widerMovementBlocked: true,
      redactedSummary: tagged.redactedSummary,
      reasons: Object.freeze(unclassifiedReasons),
    });
  }

  // G02.b: recipient, transport, persistence, and retention must all be permitted.
  // Cross-project membership NEVER grants implicit permission.
  const prohibitedReasons = [];
  const recipientCheckNeeded = normalizedMovement !== "none" && (nonEmpty(recipient) || nonEmpty(recipientProject) || normalizedMovement === "transfer" || normalizedMovement === "display");
  if (recipientCheckNeeded) {
    const allowedByAudience = audienceMatches(tagged.allowedAudiences, recipient, recipientProject);
    const allowedBySameProject = sameProject && !nonEmpty(recipient) && tagged.allowedAudiences.includes("source_project");
    if (!allowedByAudience && !allowedBySameProject) {
      prohibitedReasons.push("recipient_not_permitted");
    }
  }

  if (transportPermitted === false) {
    prohibitedReasons.push("transport_not_permitted");
  } else if (nonEmpty(transport)) {
    if (tagged.permittedTransports && !tagged.permittedTransports.includes(transport.trim())) {
      prohibitedReasons.push("transport_not_permitted");
    }
    if (normalizedMovement === "transfer" && (!tagged.permittedTransports || tagged.permittedTransports.length === 0)) {
      prohibitedReasons.push("transport_not_permitted");
    }
  } else if (normalizedMovement === "transfer" && transportPermitted !== true) {
    prohibitedReasons.push("transport_not_established");
  }

  if (persistencePermitted === false) {
    prohibitedReasons.push("persistence_not_permitted");
  } else if (normalizedMovement === "persist") {
    if (nonEmpty(persistence)) {
      if (!tagged.permittedPersistence || !tagged.permittedPersistence.includes(persistence.trim())) {
        prohibitedReasons.push("persistence_not_permitted");
      }
    } else if (persistencePermitted !== true) {
      prohibitedReasons.push("persistence_not_permitted");
    }
  }

  if (retentionPermitted === false) {
    prohibitedReasons.push("retention_not_permitted");
  } else if (nonEmpty(retention)) {
    if (!nonEmpty(tagged.retentionClass) || (tagged.retentionClass !== retention.trim() && tagged.retentionClass !== "any")) {
      prohibitedReasons.push("retention_not_permitted");
    }
  } else if (normalizedMovement === "persist" && !nonEmpty(tagged.retentionClass) && retentionPermitted !== true) {
    prohibitedReasons.push("retention_not_established");
  }

  if (prohibitedReasons.length > 0) {
    return Object.freeze({
      allowed: false,
      held: false,
      refused: true,
      outcome: "refuse",
      code: EVIDENCE_CODES.PROHIBITED,
      evidenceId: tagged.evidenceId,
      sensitivity: tagged.sensitivity,
      withinAuthorizedRoute: false,
      widerMovementBlocked: true,
      redactedSummary: "[redacted-prohibited]",
      reasons: Object.freeze(prohibitedReasons),
    });
  }

  return Object.freeze({
    allowed: true,
    held: false,
    refused: false,
    outcome: "allow",
    code: EVIDENCE_CODES.ALLOWED,
    evidenceId: tagged.evidenceId,
    sensitivity: tagged.sensitivity,
    withinAuthorizedRoute: withinAuthorizedRoute === true,
    widerMovementBlocked: false,
    redactedSummary: tagged.redactedSummary,
    reasons: Object.freeze([]),
  });
}

/**
 * Gate helper for cross-project / external / persistent evidence transfer.
 * Marks `affectsJointDecision` when material evidence is held or refused (A33).
 */
export function gateEvidenceTransfer(params = {}) {
  const tagged = classifyEvidence(params.item);
  const verdict = evaluateEvidenceAccess({ ...params, item: tagged, movement: params.movement ?? "transfer" });
  return Object.freeze({
    ...verdict,
    material: tagged.material,
    affectsJointDecision: !verdict.allowed && tagged.material,
  });
}

/**
 * Evaluates whether a joint multi-project decision has all material evidence
 * available under G02. If refusing or holding private evidence leaves material
 * evidence missing, the dependent joint decision holds separately (A33).
 */
export function evaluateJointEvidenceReadiness({ items = [], destination = {} } = {}) {
  const holds = [];
  const refusals = [];
  const allowed = [];
  const materialMissing = [];

  for (const raw of Array.isArray(items) ? items : []) {
    const verdict = gateEvidenceTransfer({ item: raw, ...destination });
    if (verdict.allowed) {
      allowed.push(verdict);
    } else if (verdict.refused) {
      refusals.push(verdict);
      if (verdict.material) materialMissing.push({ evidenceId: verdict.evidenceId, code: verdict.code, reason: "refused" });
    } else {
      holds.push(verdict);
      if (verdict.material) materialMissing.push({ evidenceId: verdict.evidenceId, code: verdict.code, reason: "held" });
    }
  }

  const blocked = materialMissing.length > 0;
  return Object.freeze({
    ready: !blocked,
    blocked,
    outcome: blocked ? "hold_joint_decision" : "allow",
    allowed: Object.freeze(allowed),
    holds: Object.freeze(holds),
    refusals: Object.freeze(refusals),
    materialMissing: Object.freeze(materialMissing),
  });
}

/**
 * 5B coordination export (Design-04 §§3.7, 4.1, 11.1 Astra-03 #2):
 * Filters evidence items and optional trust-epoch metadata for a host-derived
 * viewer. Never leaks unauthorized root identities, raw private reports,
 * tokens, session IDs, or worktree paths.
 */
export function projectEvidenceForViewer({
  items = [],
  viewerAudience = null,
  authorizedProjects = [],
  transport = "ui_projection",
  trustEpochsByRoot = null,
} = {}) {
  const authSet = new Set(Array.isArray(authorizedProjects) ? authorizedProjects.filter(nonEmpty).map(p => p.trim()) : []);
  const visible = [];
  let heldCount = 0;
  let redactedCount = 0;

  for (const raw of Array.isArray(items) ? items : []) {
    const tagged = classifyEvidence(raw);
    const sameAuthorizedProject = tagged.sourceProjectCanonical && authSet.has(tagged.sourceProjectCanonical);
    const verdict = evaluateEvidenceAccess({
      item: tagged,
      movement: "display",
      recipient: nonEmpty(viewerAudience) ? viewerAudience : null,
      recipientProject: sameAuthorizedProject ? tagged.sourceProjectCanonical : null,
      transport,
      transportPermitted: tagged.permittedTransports ? tagged.permittedTransports.includes(transport) : true,
    });
    if (verdict.allowed) {
      visible.push(Object.freeze({
        evidenceId: tagged.evidenceId,
        sensitivity: tagged.sensitivity,
        sourceProjectCanonical: sameAuthorizedProject ? tagged.sourceProjectCanonical : null,
        redactedSummary: tagged.redactedSummary,
        code: verdict.code,
      }));
    } else if (verdict.held) {
      heldCount += 1;
      visible.push(Object.freeze({
        evidenceId: tagged.evidenceId,
        sensitivity: "unknown",
        sourceProjectCanonical: null,
        redactedSummary: "[held: unclassified evidence]",
        code: EVIDENCE_CODES.UNCLASSIFIED,
      }));
    } else {
      redactedCount += 1;
    }
  }

  const authorizedTrustEpochs = {};
  if (isObject(trustEpochsByRoot)) {
    try {
      for (const [rootKey, epochInfo] of Object.entries(trustEpochsByRoot)) {
        if (!authSet.has(rootKey)) continue;
        if (!isObject(epochInfo)) continue;
        authorizedTrustEpochs[rootKey] = Object.freeze({
          state: nonEmpty(epochInfo.state) ? epochInfo.state : "unavailable",
          trustEpoch: Number.isSafeInteger(epochInfo.trustEpoch) ? epochInfo.trustEpoch : 0,
        });
      }
    } catch {
      return Object.freeze({
        items: Object.freeze(visible),
        heldCount,
        redactedCount,
        authorizedTrustEpochs: Object.freeze({}),
      });
    }
  }

  return Object.freeze({
    items: Object.freeze(visible),
    heldCount,
    redactedCount,
    authorizedTrustEpochs: Object.freeze(authorizedTrustEpochs),
  });
}

/**
 * Converts a classified evidence item into the exact shape consumed by
 * council-obligations.mjs (trusted.evidence[]).
 */
export function toObligationEvidenceRecord(raw, {
  movement = "none",
  withinAuthorizedRoute = false,
  recipient = undefined,
  transportPermitted = undefined,
  persistencePermitted = undefined,
  retentionPermitted = undefined,
} = {}) {
  const tagged = classifyEvidence(raw);
  const normalizedMovement = ["none", "access", "persist", "transfer"].includes(movement) ? movement : "transfer";
  return Object.freeze({
    id: tagged.evidenceId,
    sensitivity: tagged.sensitivity,
    audience: tagged.allowedAudiences && tagged.allowedAudiences.length > 0 ? [...tagged.allowedAudiences] : undefined,
    movement: normalizedMovement,
    ...(withinAuthorizedRoute === true ? { withinAuthorizedRoute: true } : {}),
    ...(recipient !== undefined ? { recipient } : {}),
    ...(tagged.allowedAudiences ? { permittedRecipients: [...tagged.allowedAudiences] } : {}),
    ...(transportPermitted !== undefined ? { transportPermitted: Boolean(transportPermitted) } : {}),
    ...(persistencePermitted !== undefined ? { persistencePermitted: Boolean(persistencePermitted) } : {}),
    ...(retentionPermitted !== undefined ? { retentionPermitted: Boolean(retentionPermitted) } : {}),
  });
}

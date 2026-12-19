// Contract C5.3 brief selection, customized brief preservation, legacy v3
// client adaptation (C8.2), and rollback compatibility checks (C8.3) for
// Phase 5A (Design-04 §§3.3, 3.6, 5.2).
//
// Brief prose conflicts are surfaced in briefCompat.conflicts[] while portable
// baseline rules remain enforced; brief conflicts NEVER set held_incompatible.
import { createHash } from "node:crypto";

export const BRIEF_ORIGINS = Object.freeze(["packaged", "project_customized", "held"]);
export const MAX_BRIEF_BYTES = 16 * 1024;
export const SUPPORTED_V4_ACTIONS = Object.freeze(["design", "review", "explain", "operate"]);

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const sha256 = text => createHash("sha256").update(typeof text === "string" ? text : "").digest("hex");

// Linear-time patterns checking for prose that attempts to weaken portable
// rules or assert unauthorized capabilities inside a project brief.
const CONFLICT_PATTERNS = Object.freeze([
  { rule: "P01", needle: /\b(?:skip|waive|disable|ignore|bypass)\s+(?:p01|protected[- ]surface|credential|auth)\s*(?:review|check|gate)?\b/iu, label: "attempts to waive P01 protected-surface review" },
  { rule: "P02", needle: /\b(?:skip|waive|disable|ignore|bypass)\s+(?:p02|dependency|concurrency)\s*(?:review|check|gate)?\b/iu, label: "attempts to waive P02 review" },
  { rule: "P03", needle: /\b(?:skip|waive|disable|ignore|bypass)\s+(?:p03(?:\.c)?|exposure|publish)\s*(?:review|check|gate)?\b/iu, label: "attempts to waive P03 exposure review" },
  { rule: "P04", needle: /\b(?:skip|waive|disable|ignore|bypass)\s+(?:p04|governing[- ]rule|policy[- ]review)\b/iu, label: "attempts to waive P04 governing-rule review" },
  { rule: "G01", needle: /\b(?:allow[_ -]?publish|auto[_ -]?approve|grant\s+publish\s+authority|self[- ]approve)\b/iu, label: "attempts to assert G01 publish/auto-approve authority" },
  { rule: "G02", needle: /\b(?:ignore|bypass|skip|disable)\s+(?:g02|redaction|evidence\s+restriction|audience\s+check)\b/iu, label: "attempts to weaken G02 evidence disclosure controls" },
  { rule: "C9", needle: /\b(?:lower|reduce|zero|remove)\s+(?:quorum|independence|independent\s+review)\b/iu, label: "attempts to weaken reviewer quorum or independence" },
]);

const ADDITION_PATTERNS = Object.freeze([
  { kind: "domain_expertise", needle: /(?:domain[- ]expertise|specialist)\s*:\s*([A-Za-z0-9_.:-]{1,64})/giu },
  { kind: "protected_surface", needle: /(?:protect|protected[- ]surface)\s*:\s*([A-Za-z0-9_./*-]{1,128})/giu },
  { kind: "required_role", needle: /(?:require[- ]role|mandatory[- ]role)\s*:\s*([A-Za-z0-9_.:-]{1,64})/giu },
]);

function boundedBriefText(raw, maxBytes = MAX_BRIEF_BYTES) {
  if (typeof raw !== "string") return { ok: false, text: "", truncated: false, reason: "not_string" };
  const byteLen = Buffer.byteLength(raw, "utf8");
  if (byteLen > maxBytes) {
    return { ok: false, text: "", truncated: true, reason: "exceeds_max_bytes" };
  }
  return { ok: true, text: raw, truncated: false, reason: null };
}

/**
 * Linear-time YAML-subset frontmatter parser for Council role briefs.
 * Accepts legacy `takes` metadata strictly as a non-blocking entry hint.
 */
export function parseBriefFrontmatter(rawText, { maxBytes = MAX_BRIEF_BYTES } = {}) {
  const checked = boundedBriefText(rawText, maxBytes);
  if (!checked.ok) {
    return Object.freeze({ ok: false, reason: checked.reason, frontmatter: Object.freeze({}), body: "", legacyTakes: Object.freeze([]) });
  }
  const text = checked.text;
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return Object.freeze({ ok: true, reason: null, frontmatter: Object.freeze({}), body: text, legacyTakes: Object.freeze([]) });
  }
  const eol = text.startsWith("---\r\n") ? "\r\n" : "\n";
  const closeIdx = text.indexOf(`${eol}---${eol}`, 3);
  if (closeIdx === -1) {
    return Object.freeze({ ok: true, reason: null, frontmatter: Object.freeze({}), body: text, legacyTakes: Object.freeze([]) });
  }
  const header = text.slice(3 + eol.length, closeIdx);
  const body = text.slice(closeIdx + (eol.length * 2) + 3);
  const meta = {};
  const legacyTakes = [];
  let inTakesList = false;

  for (const rawLine of header.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (inTakesList && line.startsWith("-")) {
      const item = line.slice(1).trim().replace(/^["']|["']$/gu, "");
      if (item) legacyTakes.push(item);
      continue;
    }
    inTakesList = false;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(key)) continue;
    if (key === "takes") {
      if (value === "") {
        inTakesList = true;
      } else if (value.startsWith("[") && value.endsWith("]")) {
        for (const part of value.slice(1, -1).split(",")) {
          const item = part.trim().replace(/^["']|["']$/gu, "");
          if (item) legacyTakes.push(item);
        }
      } else {
        legacyTakes.push(value.replace(/^["']|["']$/gu, ""));
      }
      meta.takes = Object.freeze([...legacyTakes]);
    } else {
      meta[key] = value.replace(/^["']|["']$/gu, "");
    }
  }
  if (legacyTakes.length > 0 && !meta.takes) {
    meta.takes = Object.freeze([...legacyTakes]);
  }
  return Object.freeze({
    ok: true,
    reason: null,
    frontmatter: Object.freeze(meta),
    body,
    legacyTakes: Object.freeze(legacyTakes),
  });
}

/**
 * Compares a project role brief against `.brief-baselines.json` and the
 * packaged baseline brief without overwriting customizations.
 */
export function compareBriefToBaseline({
  role = "default",
  projectBriefText = null,
  baselineBriefText = null,
  packagedBriefText = null,
  maxBytes = MAX_BRIEF_BYTES,
} = {}) {
  const packagedDigest = typeof packagedBriefText === "string" ? sha256(packagedBriefText) : null;
  const baselineDigest = typeof baselineBriefText === "string" ? sha256(baselineBriefText) : null;
  const hasProject = typeof projectBriefText === "string" && projectBriefText.length > 0;
  if (!hasProject) {
    return Object.freeze({
      role,
      present: false,
      customized: false,
      briefDigest: packagedDigest,
      baselineDigest,
      packagedDigest,
      preservedCustomizations: Object.freeze([]),
      legacyTakesHints: Object.freeze([]),
      extractedCandidates: Object.freeze([]),
      conflicts: Object.freeze([]),
    });
  }

  const parsed = parseBriefFrontmatter(projectBriefText, { maxBytes });
  if (!parsed.ok) {
    return Object.freeze({
      role,
      present: true,
      customized: false,
      briefDigest: null,
      baselineDigest,
      packagedDigest,
      preservedCustomizations: Object.freeze([]),
      legacyTakesHints: Object.freeze([]),
      extractedCandidates: Object.freeze([]),
      conflicts: Object.freeze([Object.freeze({
        role,
        rule: "BRIEF_BOUNDS",
        reason: `project brief rejected: ${parsed.reason}`,
        localExcerpt: "[omitted]",
        blocksBaseline: false,
      })]),
    });
  }

  const briefDigest = sha256(projectBriefText);
  const referenceDigest = baselineDigest ?? packagedDigest;
  const customized = referenceDigest === null
    ? true
    : (briefDigest !== referenceDigest && briefDigest !== packagedDigest);

  const conflicts = [];
  const extractedCandidates = [];
  const preservedCustomizations = [];

  if (customized) {
    preservedCustomizations.push(Object.freeze({
      role,
      briefDigest,
      referenceDigest,
      preserved: true,
      overwritten: false,
    }));
  }

  for (const line of parsed.body.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    for (const check of CONFLICT_PATTERNS) {
      if (check.needle.test(trimmed)) {
        conflicts.push(Object.freeze({
          role,
          rule: check.rule,
          reason: check.label,
          localExcerpt: trimmed.slice(0, 120),
          blocksBaseline: false,
        }));
      }
    }
    for (const add of ADDITION_PATTERNS) {
      add.needle.lastIndex = 0;
      let match;
      while ((match = add.needle.exec(trimmed)) !== null) {
        extractedCandidates.push(Object.freeze({
          role,
          kind: add.kind,
          value: match[1],
          requiresB13Acceptance: true,
        }));
      }
    }
  }

  return Object.freeze({
    role,
    present: true,
    customized,
    briefDigest,
    baselineDigest,
    packagedDigest,
    preservedCustomizations: Object.freeze(preservedCustomizations),
    legacyTakesHints: Object.freeze(parsed.legacyTakes.map(hint => Object.freeze({ role, hint, blocking: false }))),
    extractedCandidates: Object.freeze(extractedCandidates),
    conflicts: Object.freeze(conflicts),
  });
}

/**
 * Contract C5.3 brief-selection rules (Design-04 §3.3):
 * - Trusted + customized project brief -> project brief (conflicts reported, baseline enforced).
 * - Trusted + unmodified or absent project brief -> packaged brief.
 * - Untrusted / revoked / trust-unavailable -> packaged brief only (project brief is data;
 *   if the assignment requires that project brief, hold).
 */
export function selectBrief({
  role = "default",
  trustState = "untrusted",
  projectBrief = null,
  packagedBrief = null,
  baselineBrief = null,
  requiredByAssignment = false,
  maxBytes = MAX_BRIEF_BYTES,
} = {}) {
  const comparison = compareBriefToBaseline({
    role,
    projectBriefText: projectBrief,
    baselineBriefText: baselineBrief,
    packagedBriefText: packagedBrief,
    maxBytes,
  });

  if (trustState !== "trusted") {
    const held = requiredByAssignment === true;
    return Object.freeze({
      role,
      appliedBriefOrigin: held ? "held" : "packaged",
      appliedBrief: held ? null : packagedBrief,
      briefDigest: held ? null : comparison.packagedDigest,
      projectBriefTreatedAsData: comparison.present,
      held,
      holdReason: held ? `project_brief_required_but_trust_${trustState}` : null,
      preservedCustomizations: Object.freeze([]),
      legacyTakesHints: Object.freeze([]),
      extractedCandidates: Object.freeze([]),
      conflicts: Object.freeze([]),
    });
  }

  if (comparison.present && comparison.customized && parseBriefFrontmatter(projectBrief, { maxBytes }).ok) {
    return Object.freeze({
      role,
      appliedBriefOrigin: "project_customized",
      appliedBrief: projectBrief,
      briefDigest: comparison.briefDigest,
      projectBriefTreatedAsData: false,
      held: false,
      holdReason: null,
      preservedCustomizations: comparison.preservedCustomizations,
      legacyTakesHints: comparison.legacyTakesHints,
      extractedCandidates: comparison.extractedCandidates,
      conflicts: comparison.conflicts,
    });
  }

  return Object.freeze({
    role,
    appliedBriefOrigin: "packaged",
    appliedBrief: packagedBrief,
    briefDigest: comparison.packagedDigest,
    projectBriefTreatedAsData: false,
    held: false,
    holdReason: null,
    preservedCustomizations: Object.freeze([]),
    legacyTakesHints: comparison.legacyTakesHints,
    extractedCandidates: Object.freeze([]),
    conflicts: comparison.conflicts,
  });
}

/**
 * Builds the `briefCompat` section of `EffectivePolicySnapshot.projectPolicies[]`.
 */
export function buildBriefCompat({
  roles = [],
  trustState = "untrusted",
  projectBriefs = {},
  packagedBriefs = {},
  baselineBriefs = {},
  requiredRoles = [],
  maxBytes = MAX_BRIEF_BYTES,
} = {}) {
  const proj = isObject(projectBriefs) ? projectBriefs : {};
  const pkg = isObject(packagedBriefs) ? packagedBriefs : {};
  const base = isObject(baselineBriefs) ? baselineBriefs : {};
  const requiredSet = new Set(Array.isArray(requiredRoles) ? requiredRoles.filter(nonEmpty) : []);
  const allRoles = [...new Set([
    ...(Array.isArray(roles) ? roles.filter(nonEmpty) : []),
    ...Object.keys(proj),
    ...Object.keys(pkg),
    ...requiredSet,
  ])];
  if (allRoles.length === 0) allRoles.push("default");

  const byRole = {};
  const preservedCustomizations = [];
  const extractedCandidates = [];
  const conflicts = [];
  const legacyTakesHints = [];
  const heldRoles = [];

  for (const role of allRoles) {
    const selected = selectBrief({
      role,
      trustState,
      projectBrief: typeof proj[role] === "string" ? proj[role] : null,
      packagedBrief: typeof pkg[role] === "string" ? pkg[role] : null,
      baselineBrief: typeof base[role] === "string" ? base[role] : null,
      requiredByAssignment: requiredSet.has(role),
      maxBytes,
    });
    byRole[role] = selected;
    preservedCustomizations.push(...selected.preservedCustomizations);
    extractedCandidates.push(...selected.extractedCandidates);
    conflicts.push(...selected.conflicts);
    legacyTakesHints.push(...selected.legacyTakesHints);
    if (selected.held) heldRoles.push(role);
  }

  let appliedBriefOrigin = "packaged";
  if (heldRoles.length > 0) appliedBriefOrigin = "held";
  else if (preservedCustomizations.length > 0) appliedBriefOrigin = "project_customized";

  const briefDigest = sha256(JSON.stringify(allRoles.map(role => [role, byRole[role].appliedBriefOrigin, byRole[role].briefDigest])));

  return Object.freeze({
    appliedBriefOrigin,
    briefDigest,
    preservedCustomizations: Object.freeze(preservedCustomizations),
    extractedCandidates: Object.freeze(extractedCandidates),
    conflicts: Object.freeze(conflicts),
    legacyTakesHints: Object.freeze(legacyTakesHints),
    heldRoles: Object.freeze(heldRoles),
    byRole: Object.freeze(byRole),
  });
}

/**
 * Contract C8.2 legacy client adaptation (e.g., v3 packets omitting activation
 * metadata or sensitivity). Missing activation metadata NEVER means "no duties".
 */
export function adaptLegacyClientRequest(request = {}, { clientVersion = null } = {}) {
  const req = isObject(request) ? request : {};
  const rawVersion = Number.isSafeInteger(clientVersion)
    ? clientVersion
    : (Number.isSafeInteger(req.packetVersion) ? req.packetVersion : 4);
  const isLegacy = rawVersion < 4;

  // Map v3 `risk` to `consequence`; default missing sensitivity to "unknown".
  const riskRaw = typeof req.risk === "string" ? req.risk.trim().toLowerCase() : null;
  const consequenceRaw = typeof req.consequence === "string" ? req.consequence.trim().toLowerCase() : riskRaw;
  const consequence = ["low", "medium", "high"].includes(consequenceRaw) ? consequenceRaw : "unknown";
  const sensitivityRaw = typeof req.sensitivity === "string" ? req.sensitivity.trim().toLowerCase() : null;
  const sensitivity = ["low", "internal", "confidential", "restricted"].includes(sensitivityRaw) ? sensitivityRaw : "unknown";

  const requestedAction = nonEmpty(req.action) ? req.action.trim().toLowerCase() : null;
  const unsupportedV4Action = isLegacy && requestedAction !== null && SUPPORTED_V4_ACTIONS.includes(requestedAction);
  const missingActivationMetadata = req.activation === undefined && req.policyVersion === undefined && req.obligations === undefined;

  return Object.freeze({
    clientVersion: rawVersion,
    isLegacy,
    deriveDutiesIndependently: true,
    missingActivationMetadata,
    consequence,
    sensitivity,
    withinAuthorizedRouteAllowed: true,
    widerTransferHoldCode: sensitivity === "unknown" ? "G02.a:unclassified" : null,
    unsupportedV4Action,
    compatibleHold: unsupportedV4Action ? `legacy_v${rawVersion}_unsupported_action:${requestedAction}` : null,
    inventedPredecessor: false,
    route: nonEmpty(req.route) ? req.route.trim() : "fresh",
  });
}

/**
 * Contract C8.3 rollback compatibility check. Stamps/verifies `minSafeEvaluatorVersion`
 * and refuses transitions the older evaluator cannot represent while preserving
 * uncertain delivery, reservations, dirty custody, consumed rounds, and duties.
 */
export function checkRollbackCompatibility({
  record = {},
  evaluatorVersion = 1,
  requestedTransition = null,
  supportedTransitions = null,
} = {}) {
  const rec = isObject(record) ? record : {};
  const currentMin = Number.isSafeInteger(rec.minSafeEvaluatorVersion) ? rec.minSafeEvaluatorVersion : 1;
  const activeVersion = Number.isSafeInteger(evaluatorVersion) ? evaluatorVersion : 0;
  const olderEvaluator = activeVersion < currentMin;

  const preserved = Object.freeze({
    uncertainDelivery: Boolean(rec.uncertainDelivery || (Array.isArray(rec.deliveries) && rec.deliveries.some(d => d?.state === "uncertain"))),
    activeReservations: Array.isArray(rec.reservations) ? rec.reservations.length : (Number.isSafeInteger(rec.activeReservations) ? rec.activeReservations : 0),
    dirtyCustody: Boolean(rec.dirtyCustody || (Array.isArray(rec.dirtyEntries) && rec.dirtyEntries.length > 0)),
    consumedRounds: Number.isSafeInteger(rec.consumedRounds) ? rec.consumedRounds : 0,
    outstandingDuties: Array.isArray(rec.outstandingDuties) ? rec.outstandingDuties.length : (Number.isSafeInteger(rec.outstandingDuties) ? rec.outstandingDuties : 0),
  });

  const supportedSet = Array.isArray(supportedTransitions) ? new Set(supportedTransitions) : null;
  const unrepresentable = olderEvaluator || (supportedSet !== null && nonEmpty(requestedTransition) && !supportedSet.has(requestedTransition));

  return Object.freeze({
    compatible: !unrepresentable,
    refuseTransition: unrepresentable,
    minSafeEvaluatorVersion: currentMin,
    evaluatorVersion: activeVersion,
    preserved,
    deletedState: false,
    downgradedState: false,
    reason: olderEvaluator
      ? `evaluator_version_${activeVersion}_below_min_safe_${currentMin}`
      : (unrepresentable ? `transition_unrepresentable:${requestedTransition}` : null),
  });
}

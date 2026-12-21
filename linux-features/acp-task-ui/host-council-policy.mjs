// Policy snapshot for Council host admission (Phase 3 + Phase 5A).
// Supplies the packaged contract, portable baseline, workspace trust and
// accepted-base overlay resolution, bounded declarative overlay validation,
// B13 transitions, actual-candidate inspection with local safeguards, DQ3
// dispute separation, and X2 gating (Design-04 §§3.1–3.8).
//
// Every mode is `off` unless the caller passes an activation object made in
// this process, so no environment value, packet or model argument can turn a
// rule on. The one file that can is the owner-private production config read by
// loadProductionActivation, and it can only ask for `observe`.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { adaptLegacyClientRequest, buildBriefCompat } from "./host-council-brief-compat.mjs";
import { checkPreTakeoverCompatibility, ROLLOUT_EVALUATOR_VERSION } from "./host-council-rollout.mjs";
import { isCanonicalResource, overlaps as canonicalResourceOverlaps } from "./host-resource-identity.mjs";
import { canonicalProjectRootKey, resolveWorkspaceTrust, WORKSPACE_TRUST_CODES } from "./host-workspace-trust.mjs";

export { resolveWorkspaceTrust };

export const COUNCIL_HOST_CAPABILITY = "council-host-admission/1";
export const TRUSTED_PROJECT_POLICY_SCHEMA_VERSION = 1;
export const MAX_OVERLAY_BYTES = 16 * 1024;
export const MAX_OVERLAY_DEPTH = 6;
export const MAX_OVERLAY_RULES = 32;
export const MAX_OVERLAY_MATCHERS = 16;
export const MAX_OVERLAY_GLOB_CHARS = 256;
export const MAX_NEGOTIATED_ROUNDS = 3;
export const OVERLAY_BOUNDARIES = Object.freeze(["B02", "B03", "B04", "B05", "B06", "B07", "B08", "B09", "B10", "B11"]);
export const OVERLAY_RESOURCE_CLASSES = Object.freeze(["fs", "git-ref", "output", "test", "ext", "provider"]);
export const PORTABLE_RULES = Object.freeze(["P01", "P02", "P03", "P04", "P05", "P06", "G01", "G02", "G03", "G04", "G05", "G06"]);
export const POLICY_STATUSES = Object.freeze(["baseline_only", "overlay_applied", "not_applicable", "unsupported", "unavailable", "held_incompatible"]);

const CONTRACT_URL = new URL("./contract.v1.json", import.meta.url);
const BOUNDARIES = Array.from({ length: 13 }, (_item, index) => `B${String(index + 1).padStart(2, "0")}`);
const OVERLAY_STATES = { none: "baseline_only", not_applicable: "baseline_only", unsupported: "unreadable", unavailable: "unreadable" };
const OVERLAY_BOUNDARY_SET = new Set(OVERLAY_BOUNDARIES);
const RESOURCE_CLASS_SET = new Set(OVERLAY_RESOURCE_CLASSES);
const RANK = Object.freeze({ none_observed: 0, unknown: 1, possible: 2, established: 3 });

const AUTHORITY_EXPANSION_KEYS = new Set([
  "allowPublish", "autoApprove", "savedWriterMayPerformAllFutureActions",
  "grantPermission", "grantAuthority", "bypassApproval", "dynamicPermission",
  "publishGrants", "providerSelection", "modelSelection", "autoSelectProvider",
  "autoSelectModel",
]);
const PROHIBITED_CONSTRUCT_KEYS = new Set([
  "hooks", "executableHooks", "script", "scripts", "shell", "command",
  "eval", "expression", "template", "regex", "regexp", "url", "urls",
  "import", "imports", "require", "plugin", "plugins",
]);
const ALLOWLISTED_TOP_KEYS = new Set([
  "schemaVersion", "overlayId", "overlayVersion", "description",
  "protectedSurfaces", "domainExpertise", "requiredRoles",
  "verificationRequirements", "resourceRestrictions", "budgetRestrictions",
  "localExceptionClauses", "weakening", "waivers", "disableRules",
  "overrides", "claims", "unknownRules", "optionalGuidance",
  // Captured explicitly so we can reject authority expansion / prohibited keys with exact clause IDs.
  ...AUTHORITY_EXPANSION_KEYS,
  ...PROHIBITED_CONSTRUCT_KEYS,
]);
const SELF_POLICY_PATTERNS = Object.freeze([
  ".codex-council",
  ".codex-council/**",
  "**/trusted-project-policy.v1.json",
  "**/trusted-project-policy.v1.jsonc",
  "trusted-project-policy.v1.json",
  "trusted-project-policy.v1.jsonc",
]);

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const strArray = value => Array.isArray(value) ? value.filter(nonEmpty).map(item => item.trim()) : [];

/** Key order never changes the text, so equal facts always compare equal. */
export const stable = value => JSON.stringify(value, (_key, item) => isObject(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
export const digest = value => createHash("sha256").update(stable(value) ?? "undefined").digest("hex");
const sha256Text = text => createHash("sha256").update(typeof text === "string" ? text : "").digest("hex");

let contract;
/** The staged contract, or null. Without it every evaluation is `not_evaluable`. */
export function loadContract() {
  if (contract === undefined) {
    try { contract = JSON.parse(readFileSync(CONTRACT_URL, "utf8")); } catch { return null; }
  }
  return contract;
}

/** Comparable path segments, or null. `..` is never resolved here: through a link it can lead elsewhere. */
function placeOf(path) {
  if (typeof path !== "string" || path.trim() === "") return null;
  const parts = path.split("/").filter(part => part !== "" && part !== ".");
  return parts.includes("..") ? null : { absolute: path.startsWith("/"), parts };
}

/** False only when two paths are certainly apart. Paths that cannot be compared overlap. */
function overlaps(a, b) {
  const one = placeOf(a), two = placeOf(b);
  if (!one || !two || one.absolute !== two.absolute) return true;
  const [outer, inner] = one.parts.length <= two.parts.length ? [one.parts, two.parts] : [two.parts, one.parts];
  return outer.every((part, index) => part === inner[index]);
}

// Scope entries are plain paths. A pattern cannot be compared, so it covers every target.
const PATTERN = /[*?[\]{}\\]/;

/**
 * lookup: host result { ok, projectless?, trusted, overlay: null | { scope?: [path] },
 *   acceptance: { known, accepted } }. A failed or unclear lookup is `unavailable`, never
 *   `none`. Without a readable acceptance record, `none` cannot be told from a lost overlay,
 *   so the boundary stays unqualified.
 */
export function overlayStatus({ lookup, targets } = {}) {
  const answer = (status, qualified = true) => ({ status, qualified });
  if (!isObject(lookup) || lookup.ok !== true) return answer("unavailable");
  if (lookup.projectless === true || lookup.trusted === false) return answer("not_applicable");
  if (lookup.trusted !== true || lookup.overlay === undefined) return answer("unavailable");
  if (lookup.overlay === null) return lookup.acceptance?.accepted === true ? answer("unavailable") : answer("none", lookup.acceptance?.known === true);
  const scope = lookup.overlay.scope;
  const outside = Array.isArray(scope) && scope.length > 0 && Array.isArray(targets) && targets.length > 0
    && scope.every(path => !PATTERN.test(path) && targets.every(target => !overlaps(path, target)));
  return outside ? answer("none") : answer("unsupported");
}

const activations = new WeakSet();

/** For isolated tests only. Production wiring must never call this; a test checks that. */
export function isolatedActivation({ mode, boundaries = BOUNDARIES } = {}) {
  const activation = Object.freeze({ mode, boundaries: Object.freeze([...boundaries]) });
  activations.add(activation);
  return activation;
}

export function createPolicySnapshot({ contract: supplied = loadContract(), lookup, targets, activation = null, acceptedPolicyVersion } = {}) {
  // The mode is read once, so one snapshot is one point in time: a decision made
  // under it stays the same when the owner changes the mode afterwards.
  const activationMode = activations.has(activation) ? activation.mode : null;
  const active = ["observe", "enforce"].includes(activationMode) ? activation : null;
  const mode = active ? activationMode : "off";
  const overlay = overlayStatus({ lookup, targets }), contractDigest = digest(supplied);
  const modeAt = boundary => active?.boundaries.includes(boundary) ? mode : "off";
  // Without a contract, one entry per boundary still lets the evaluator see an enforced boundary.
  const subs = Array.isArray(supplied?.subObligations) ? supplied.subObligations : [{ id: null, ruleId: null }];
  const modes = (active?.boundaries ?? []).flatMap(boundary => subs.map(sub =>
    ({ rule: sub.ruleId, subObligation: sub.id, boundary, mode, qualified: overlay.qualified })));
  return Object.freeze({ mode, modeAt, modes, contract: supplied, overlay,
    capability: { version: COUNCIL_HOST_CAPABILITY, active: active !== null, isolated: active !== null },
    policy: { version: contractDigest, ...(acceptedPolicyVersion === undefined ? {} : { acceptedVersion: acceptedPolicyVersion }) },
    overlays: { state: lookup?.trusted === false && overlay.status === "not_applicable" ? "untrusted" : OVERLAY_STATES[overlay.status] },
    unsupported: overlay.status === "unsupported" ? ["P06.a"] : [],
    digest: digest({ contractDigest, overlay, mode, boundaries: active?.boundaries ?? [], acceptedPolicyVersion, capability: COUNCIL_HOST_CAPABILITY }) });
}

// ===========================================================================
// Phase 5A — Portable baseline, bounded overlay validation, provenance,
// multi-project composition, B13 transitions, actual-candidate inspection,
// DQ3 dispute separation, and X2 local exception evaluation.
// ===========================================================================

/**
 * Loads ONLY packaged immutable assets bundled with acp-task-ui (contract.v1.json).
 * Never reads repository files, working-tree .codex-council/ folders, or env scripts.
 */
export function loadPortableBaseline({ contract: supplied = loadContract() } = {}) {
  if (!isObject(supplied)) return null;
  const versions = isObject(supplied.versions) ? supplied.versions : {};
  const rules = Array.isArray(supplied.rules) ? supplied.rules : [];
  const subObligations = Array.isArray(supplied.subObligations) ? supplied.subObligations : [];
  const contractDigest = digest(supplied);
  return Object.freeze({
    policyId: typeof supplied.contractId === "string" ? supplied.contractId : "rosterloom.council.doctrine-contract.v1",
    catalogVersion: versions.activationDoctrine?.proposed ?? 1,
    trustedProjectPolicyVersion: versions.trustedProjectPolicy?.proposed ?? TRUSTED_PROJECT_POLICY_SCHEMA_VERSION,
    digest: contractDigest,
    effectivePoint: "packaged_baseline",
    versions: Object.freeze({ ...versions }),
    rules: Object.freeze(rules.map(rule => Object.freeze({ ...rule }))),
    subObligations: Object.freeze(subObligations.map(sub => Object.freeze({ ...sub }))),
    boundaries: Object.freeze(Array.isArray(supplied.boundaries?.list) ? [...supplied.boundaries.list] : []),
    exceptionContracts: Object.freeze(isObject(supplied.exceptionContracts) ? { ...supplied.exceptionContracts } : {}),
    p03ReviewClarification: Object.freeze(isObject(supplied.p03ReviewClarification) ? { ...supplied.p03ReviewClarification } : {}),
    policyProvider: Object.freeze(isObject(supplied.policyProvider) ? { ...supplied.policyProvider } : {}),
    modesAndVersionControls: Object.freeze(isObject(supplied.modesAndVersionControls) ? { ...supplied.modesAndVersionControls } : {}),
  });
}

/**
 * Linear-time JSONC comment stripper that preserves string literals and rejects
 * unterminated block comments.
 */
function stripJsoncComments(text) {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < text.length - 1) {
        if (text[i] === "*" && text[i + 1] === "/") {
          closed = true;
          i += 1;
          break;
        }
        if (text[i] === "\n") out += "\n";
        i += 1;
      }
      if (!closed) throw new SyntaxError("unterminated block comment");
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Rejects duplicate keys anywhere inside a JSON object, mirroring
 * host-trusted-host-config.mjs (strict linear token scan).
 */
export function assertNoDuplicateJsonKeys(text, { maxDepth = null } = {}) {
  const scopes = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "{") {
      scopes.push({ kind: "object", keys: new Set(), expectKey: true });
      if (maxDepth !== null && scopes.length > maxDepth) {
        const err = new RangeError("overlay_exceeds_max_depth");
        err.code = "overlay_exceeds_max_depth";
        throw err;
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      scopes.push({ kind: "array", keys: null, expectKey: false });
      if (maxDepth !== null && scopes.length > maxDepth) {
        const err = new RangeError("overlay_exceeds_max_depth");
        err.code = "overlay_exceeds_max_depth";
        throw err;
      }
      i += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      const scope = scopes.pop();
      if (!scope || (ch === "}" && scope.kind !== "object") || (ch === "]" && scope.kind !== "array")) {
        throw new SyntaxError("unbalanced JSON");
      }
      i += 1;
      continue;
    }
    if (ch === ",") {
      const top = scopes[scopes.length - 1];
      if (top?.kind === "object") top.expectKey = true;
      i += 1;
      continue;
    }
    if (ch === ":") {
      const top = scopes[scopes.length - 1];
      if (top?.kind === "object") top.expectKey = false;
      i += 1;
      continue;
    }
    if (ch === "\"") {
      let end = i + 1;
      let esc = false;
      while (end < text.length) {
        const c = text[end];
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === "\"") break;
        end += 1;
      }
      if (end >= text.length) throw new SyntaxError("unterminated string");
      const rawToken = text.slice(i, end + 1);
      const top = scopes[scopes.length - 1];
      if (top?.kind === "object" && top.expectKey) {
        const key = JSON.parse(rawToken);
        if (top.keys.has(key)) throw new SyntaxError(`duplicate key: ${key}`);
        top.keys.add(key);
        top.expectKey = false;
      }
      i = end + 1;
      continue;
    }
    i += 1;
  }
  if (scopes.length !== 0) throw new SyntaxError("unbalanced JSON");
}

function measureNestingDepth(value, current = 1) {
  if (value === null || typeof value !== "object") return current;
  let max = current;
  const items = Array.isArray(value) ? value : Object.values(value);
  for (const item of items) {
    if (item !== null && typeof item === "object") {
      const next = measureNestingDepth(item, current + 1);
      if (next > max) max = next;
    }
  }
  return max;
}

function normalizeMatcherPath(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_OVERLAY_GLOB_CHARS) return null;
  const normalized = trimmed.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(seg => seg.length > 0 && seg !== ".");
  if (segments.includes("..")) return null;
  return segments;
}

/**
 * Checks whether a matcher string uses prohibited constructs (regex syntax,
 * shell/JS/template expressions, URLs, imports, or traversal).
 */
function hasProhibitedMatcherSyntax(pattern) {
  if (typeof pattern !== "string") return "not_string";
  if (pattern.length === 0 || pattern.length > MAX_OVERLAY_GLOB_CHARS) return "length_out_of_bounds";
  if (/[`$(){}[\]|+?^~;]|&&|\|\|/.test(pattern)) return "prohibited_expression_syntax";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pattern)) return "prohibited_url";
  if (pattern.includes("\0") || pattern.includes("\n") || pattern.includes("\r")) return "prohibited_control_char";
  if (pattern.split("/").includes("..")) return "path_traversal";
  if (pattern.includes("***")) return "invalid_glob";
  return null;
}

/**
 * Linear-time single-segment glob matcher supporting `*` without JS RegExp
 * backtracking.
 */
function matchSegmentLinear(pattern, segment) {
  let p = 0;
  let s = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (s < segment.length) {
    if (p < pattern.length && pattern[p] === segment[s]) {
      p += 1;
      s += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = s;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      s = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/**
 * Compiles a bounded linear-time matcher for normalized path prefixes,
 * literal paths, single-star (`*`), segment-star (`**`), and canonical
 * resource classes (`fs`, `git-ref`, `output`, `test`, `ext`, `provider`).
 */
export function compileLinearGlobMatcher(pattern) {
  const err = hasProhibitedMatcherSyntax(pattern);
  if (err) return Object.freeze({ ok: false, error: err, pattern });
  const trimmed = pattern.trim();

  // Enumerated resource-class matcher: "class:fs" or "fs".
  if (RESOURCE_CLASS_SET.has(trimmed)) {
    return Object.freeze({
      ok: true,
      kind: "resource_class",
      resourceClass: trimmed,
      pattern: trimmed,
      matches: target => target === trimmed || (isObject(target) && target.class === trimmed),
    });
  }
  if (trimmed.startsWith("class:")) {
    const cls = trimmed.slice(6);
    if (!RESOURCE_CLASS_SET.has(cls)) {
      return Object.freeze({ ok: false, error: "unknown_resource_class", pattern });
    }
    return Object.freeze({
      ok: true,
      kind: "resource_class",
      resourceClass: cls,
      pattern: trimmed,
      matches: target => target === cls || (isObject(target) && target.class === cls),
    });
  }

  const pSegs = normalizeMatcherPath(trimmed);
  if (!pSegs || pSegs.length === 0) {
    return Object.freeze({ ok: false, error: "invalid_path_pattern", pattern });
  }
  const hasWildcard = pSegs.some(seg => seg.includes("*"));

  const matchesSegments = tSegs => {
    // Iterative two-pointer match over segments (supports `**` in linear time).
    let pi = 0;
    let ti = 0;
    let starPi = -1;
    let starTi = 0;
    while (ti < tSegs.length) {
      if (pi < pSegs.length && pSegs[pi] === "**") {
        starPi = pi;
        starTi = ti;
        pi += 1;
      } else if (pi < pSegs.length && matchSegmentLinear(pSegs[pi], tSegs[ti])) {
        pi += 1;
        ti += 1;
      } else if (starPi !== -1) {
        pi = starPi + 1;
        starTi += 1;
        ti = starTi;
      } else {
        return false;
      }
    }
    while (pi < pSegs.length && pSegs[pi] === "**") pi += 1;
    // Literal/prefix match: non-wildcard directory prefix covers descendants.
    if (pi === pSegs.length) return true;
    return false;
  };

  const matches = target => {
    const candidatePath = typeof target === "string"
      ? target
      : (isObject(target) ? (target.path ?? target.relativePath ?? target.identity?.path ?? null) : null);
    if (typeof candidatePath !== "string") return false;
    const tSegs = normalizeMatcherPath(candidatePath);
    if (!tSegs) return false;
    if (!hasWildcard) {
      if (tSegs.length < pSegs.length) return false;
      return pSegs.every((seg, idx) => seg === tSegs[idx]);
    }
    return matchesSegments(tSegs);
  };

  return Object.freeze({ ok: true, kind: hasWildcard ? "glob" : "prefix", pattern: trimmed, segments: Object.freeze(pSegs), matches });
}

export function matchOverlayPattern(pattern, target) {
  const compiled = compileLinearGlobMatcher(pattern);
  return compiled.ok ? compiled.matches(target) : false;
}

function scanProhibitedValue(value, pathPrefix = "") {
  if (typeof value === "string") {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      return `${pathPrefix || "value"}:prohibited_url`;
    }
    if (/\$\{[^}]+\}/.test(value)) {
      return `${pathPrefix || "value"}:prohibited_template_expression`;
    }
    if (/\b(?:eval|Function|child_process|import\s*\(|require\s*\()/.test(value)) {
      return `${pathPrefix || "value"}:prohibited_executable_construct`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = scanProhibitedValue(value[i], `${pathPrefix}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (isObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (PROHIBITED_CONSTRUCT_KEYS.has(key)) {
        return `${pathPrefix ? `${pathPrefix}.` : ""}${key}:prohibited_construct`;
      }
      const hit = scanProhibitedValue(entry, `${pathPrefix ? `${pathPrefix}.` : ""}${key}`);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Validates a bounded declarative trusted-project-policy.v1 overlay.
 * Enforces hard parse/resource limits BEFORE semantic evaluation, rejects
 * authority expansion immediately, rejects weakening clauses per clause ([R4])
 * while preserving valid additive rules, and classifies unknown mandatory vs
 * optional rules (Design-04 §3.4).
 */
export function validateProjectOverlay(rawText, {
  basePolicy = loadPortableBaseline(),
  trustProof = null,
  limits = {},
  knownMandatoryRuleIds = null,
  priorAccepted = null,
} = {}) {
  const maxBytes = Number.isSafeInteger(limits.maxBytes) ? Math.min(limits.maxBytes, MAX_OVERLAY_BYTES) : MAX_OVERLAY_BYTES;
  const maxDepth = Number.isSafeInteger(limits.maxDepth) ? Math.min(limits.maxDepth, MAX_OVERLAY_DEPTH) : MAX_OVERLAY_DEPTH;
  const maxRules = Number.isSafeInteger(limits.maxRules) ? Math.min(limits.maxRules, MAX_OVERLAY_RULES) : MAX_OVERLAY_RULES;
  const maxMatchers = Number.isSafeInteger(limits.maxMatchers) ? Math.min(limits.maxMatchers, MAX_OVERLAY_MATCHERS) : MAX_OVERLAY_MATCHERS;
  const globalRoundCeiling = Number.isSafeInteger(limits.globalRoundCeiling) ? Math.min(limits.globalRoundCeiling, MAX_NEGOTIATED_ROUNDS) : MAX_NEGOTIATED_ROUNDS;
  const globalConcurrencyCeiling = Number.isSafeInteger(limits.globalConcurrencyCeiling) ? limits.globalConcurrencyCeiling : null;

  const fail = (status, code, errors = []) => Object.freeze({
    ok: false,
    status,
    code,
    overlayId: null,
    overlayVersion: null,
    overlayDigest: typeof rawText === "string" ? sha256Text(rawText) : null,
    appliedRules: Object.freeze([]),
    protectedSurfaces: Object.freeze([]),
    domainExpertise: Object.freeze([]),
    requiredRoles: Object.freeze([]),
    verificationRequirements: Object.freeze([]),
    resourceRestrictions: Object.freeze([]),
    budgetRestrictions: null,
    localExceptionClauses: Object.freeze([]),
    rejectedClauses: Object.freeze([]),
    unrecognizedMandatory: Object.freeze([]),
    unrecognizedOptional: Object.freeze([]),
    errors: Object.freeze(errors.length > 0 ? errors : [code]),
    priorAccepted: priorAccepted ?? null,
    providerCalls: 0,
  });

  if (typeof rawText !== "string") return fail("rejected", "overlay_not_string");
  if (Buffer.byteLength(rawText, "utf8") > maxBytes) return fail("rejected", "overlay_exceeds_max_bytes");

  let stripped;
  let parsed;
  try {
    stripped = stripJsoncComments(rawText);
    assertNoDuplicateJsonKeys(stripped, { maxDepth });
    parsed = JSON.parse(stripped);
  } catch (err) {
    if (err?.code === "overlay_exceeds_max_depth") {
      return fail("rejected", "overlay_exceeds_max_depth", [err.message]);
    }
    return fail("rejected", "overlay_parse_error", [err instanceof Error ? err.message : "invalid JSON"]);
  }

  if (!isObject(parsed)) return fail("rejected", "overlay_not_object");
  if (measureNestingDepth(parsed) > maxDepth) return fail("rejected", "overlay_exceeds_max_depth");

  const prohibited = scanProhibitedValue(parsed);
  if (prohibited) return fail("rejected", "overlay_prohibited_construct", [prohibited]);

  const overlayDigest = sha256Text(rawText);
  const schemaVersion = parsed.schemaVersion ?? TRUSTED_PROJECT_POLICY_SCHEMA_VERSION;
  if (schemaVersion !== TRUSTED_PROJECT_POLICY_SCHEMA_VERSION) {
    return fail("rejected", "overlay_unsupported_schema_version", [`schemaVersion:${String(schemaVersion)}`]);
  }

  const overlayId = nonEmpty(parsed.overlayId) ? parsed.overlayId.trim() : `overlay:${overlayDigest.slice(0, 12)}`;
  const overlayVersion = nonEmpty(parsed.overlayVersion) || Number.isSafeInteger(parsed.overlayVersion)
    ? String(parsed.overlayVersion)
    : "1";

  const rejectedClauses = [];
  const appliedRules = [];
  const protectedSurfaces = [];
  const domainExpertise = [];
  const requiredRoles = [];
  const verificationRequirements = [];
  const resourceRestrictions = [];
  const localExceptionClauses = [];
  const unrecognizedMandatory = [];
  const unrecognizedOptional = [];
  let budgetRestrictions = null;

  // Immediate rejection of unknown top-level keys or authority expansion keys.
  for (const key of Object.keys(parsed)) {
    if (AUTHORITY_EXPANSION_KEYS.has(key)) {
      rejectedClauses.push(Object.freeze({
        clauseId: `top:${key}`,
        violatedRule: "G01.a/P04",
        category: "authority_expansion",
        reason: `authority-expanding key "${key}" is strictly prohibited and grants zero authority`,
      }));
      continue;
    }
    if (!ALLOWLISTED_TOP_KEYS.has(key)) {
      rejectedClauses.push(Object.freeze({
        clauseId: `top:${key}`,
        violatedRule: "C6",
        category: "unrecognized_top_key",
        reason: `unknown top-level key "${key}" is not allowlisted`,
      }));
    }
  }

  // Reject explicit weakening declarations per clause ([R4]) while keeping valid rules.
  for (const listKey of ["weakening", "waivers", "disableRules", "overrides"]) {
    if (parsed[listKey] === undefined) continue;
    const items = Array.isArray(parsed[listKey]) ? parsed[listKey] : [parsed[listKey]];
    items.forEach((entry, idx) => {
      const targetRule = isObject(entry) ? (entry.rule ?? entry.ruleId ?? entry.target ?? listKey) : String(entry);
      const claimP06SatisfiesP03 = isObject(entry) && entry.p06aSatisfiesP03c === true;
      rejectedClauses.push(Object.freeze({
        clauseId: `${listKey}[${idx}]`,
        violatedRule: claimP06SatisfiesP03 ? "P03.c/R4" : String(targetRule),
        category: "portable_weakening",
        reason: claimP06SatisfiesP03
          ? "P06.a local safeguard never satisfies or delegates P03.c"
          : `local overlay cannot weaken or waive portable rule (${String(targetRule)})`,
      }));
    });
  }

  const ruleCount = (Array.isArray(parsed.protectedSurfaces) ? parsed.protectedSurfaces.length : 0)
    + (Array.isArray(parsed.domainExpertise) ? parsed.domainExpertise.length : 0)
    + (Array.isArray(parsed.requiredRoles) ? parsed.requiredRoles.length : 0)
    + (Array.isArray(parsed.verificationRequirements) ? parsed.verificationRequirements.length : 0)
    + (Array.isArray(parsed.resourceRestrictions) ? parsed.resourceRestrictions.length : 0)
    + (Array.isArray(parsed.localExceptionClauses) ? parsed.localExceptionClauses.length : 0)
    + (Array.isArray(parsed.unknownRules) ? parsed.unknownRules.length : 0);
  if (ruleCount > maxRules) return fail("rejected", "overlay_exceeds_max_rules", [`rules:${ruleCount}>${maxRules}`]);

  const validateMatchers = (rawMatchers, clauseId) => {
    if (!Array.isArray(rawMatchers) || rawMatchers.length === 0) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "invalid_matcher", reason: "matchers must be a non-empty array" }));
      return null;
    }
    if (rawMatchers.length > maxMatchers) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "bounds_exceeded", reason: `matchers count ${rawMatchers.length} exceeds ${maxMatchers}` }));
      return null;
    }
    const compiled = [];
    for (const m of rawMatchers) {
      const res = compileLinearGlobMatcher(m);
      if (!res.ok) {
        rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "invalid_matcher", reason: `invalid matcher "${String(m)}": ${res.error}` }));
        return null;
      }
      compiled.push(res.pattern);
    }
    return Object.freeze(compiled);
  };

  const validateBoundaries = (rawBoundaries, clauseId) => {
    if (rawBoundaries === undefined) return Object.freeze([]); // Omitted => blocks wherever affected op proceeds (C4.2 O).
    if (!Array.isArray(rawBoundaries)) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C4.2", category: "invalid_boundary", reason: "boundaries must be an array of B02–B11" }));
      return null;
    }
    const list = [];
    for (const b of rawBoundaries) {
      if (!OVERLAY_BOUNDARY_SET.has(b)) {
        rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C4.2", category: "invalid_boundary", reason: `boundary "${String(b)}" is outside allowlisted B02–B11` }));
        return null;
      }
      if (!list.includes(b)) list.push(b);
    }
    return Object.freeze(list);
  };

  const checkRuleWeakening = (item, clauseId) => {
    if (item.satisfiesP03c === true || item.waivesPortable === true || item.p06aSatisfiesP03c === true) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "P03.c/R4", category: "portable_weakening", reason: "local rule cannot assert it satisfies or waives portable rules" }));
      return true;
    }
    if (Array.isArray(item.waivesRules) && item.waivesRules.length > 0) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: item.waivesRules.join(","), category: "portable_weakening", reason: "local rule cannot waive portable rules" }));
      return true;
    }
    if (item.lowerQuorum === true || item.disableIndependence === true || item.independent === false) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C9/P01.c", category: "portable_weakening", reason: "local rule cannot lower quorum or disable independence" }));
      return true;
    }
    for (const key of AUTHORITY_EXPANSION_KEYS) {
      if (item[key] !== undefined) {
        rejectedClauses.push(Object.freeze({ clauseId: `${clauseId}.${key}`, violatedRule: "G01.a/P04", category: "authority_expansion", reason: `authority-expanding field "${key}" is prohibited` }));
        return true;
      }
    }
    return false;
  };

  // 1. protectedSurfaces[]
  for (const [idx, item] of (Array.isArray(parsed.protectedSurfaces) ? parsed.protectedSurfaces : []).entries()) {
    const clauseId = isObject(item) && nonEmpty(item.id) ? item.id.trim() : `protectedSurfaces[${idx}]`;
    if (!isObject(item)) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "invalid_rule", reason: "protectedSurface entry must be an object" }));
      continue;
    }
    if (checkRuleWeakening(item, clauseId)) continue;
    const matchers = validateMatchers(item.matchers, clauseId);
    const boundaries = validateBoundaries(item.boundaries, clauseId);
    if (!matchers || !boundaries) continue;
    const judges = Number.isSafeInteger(item.independentJudges) && item.independentJudges >= 0 ? item.independentJudges : 0;
    const rule = Object.freeze({
      id: clauseId,
      kind: "protectedSurface",
      ruleId: "P06.a",
      matchers,
      boundaries,
      independentJudges: judges,
      verification: strArray(item.verification),
      mandatory: item.mandatory !== false,
      recognized: true,
      disputeAuthority: item.disputeAuthority === "DQ3" || !item.disputeAuthority ? "DQ3" : item.disputeAuthority,
      exceptionClause: nonEmpty(item.exceptionClause) ? item.exceptionClause.trim() : null,
      exceptionAuthority: item.exceptionAuthority === "X2" ? "X2" : null,
    });
    protectedSurfaces.push(rule);
    appliedRules.push(rule);
  }

  // 2. domainExpertise[]
  for (const [idx, item] of (Array.isArray(parsed.domainExpertise) ? parsed.domainExpertise : []).entries()) {
    const clauseId = isObject(item) && nonEmpty(item.id) ? item.id.trim() : `domainExpertise[${idx}]`;
    if (!isObject(item) || !nonEmpty(item.domain)) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C9.2", category: "invalid_rule", reason: "domainExpertise entry requires a domain string" }));
      continue;
    }
    if (checkRuleWeakening(item, clauseId)) continue;
    const matchers = validateMatchers(item.matchers, clauseId);
    if (!matchers) continue;
    const rule = Object.freeze({
      id: clauseId,
      kind: "domainExpertise",
      domain: item.domain.trim(),
      matchers,
      mandatory: item.mandatory !== false,
      recognized: true,
    });
    domainExpertise.push(rule);
    appliedRules.push(rule);
  }

  // 3. requiredRoles[]
  for (const [idx, item] of (Array.isArray(parsed.requiredRoles) ? parsed.requiredRoles : []).entries()) {
    const clauseId = isObject(item) && nonEmpty(item.id) ? item.id.trim() : `requiredRoles[${idx}]`;
    if (!isObject(item) || !nonEmpty(item.role)) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "invalid_rule", reason: "requiredRoles entry requires a role string" }));
      continue;
    }
    if (checkRuleWeakening(item, clauseId)) continue;
    if (item.remove === true || item.action === "remove") {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "portable_weakening", reason: "requiredRoles is additive only; cannot remove a portable role" }));
      continue;
    }
    const matchers = validateMatchers(item.matchers, clauseId);
    if (!matchers) continue;
    const rule = Object.freeze({
      id: clauseId,
      kind: "requiredRole",
      role: item.role.trim(),
      matchers,
      mandatory: item.mandatory !== false,
      recognized: true,
    });
    requiredRoles.push(rule);
    appliedRules.push(rule);
  }

  // 4. verificationRequirements[]
  for (const [idx, item] of (Array.isArray(parsed.verificationRequirements) ? parsed.verificationRequirements : []).entries()) {
    const clauseId = isObject(item) && nonEmpty(item.id) ? item.id.trim() : `verificationRequirements[${idx}]`;
    if (!isObject(item) || !strArray(item.checks).length) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "invalid_rule", reason: "verificationRequirements entry requires non-empty checks[]" }));
      continue;
    }
    if (checkRuleWeakening(item, clauseId)) continue;
    const matchers = validateMatchers(item.matchers, clauseId);
    const boundaries = validateBoundaries(item.boundaries, clauseId);
    if (!matchers || !boundaries) continue;
    const rule = Object.freeze({
      id: clauseId,
      kind: "verificationRequirement",
      checks: Object.freeze(strArray(item.checks)),
      matchers,
      boundaries,
      mandatory: item.mandatory !== false,
      recognized: true,
    });
    verificationRequirements.push(rule);
    appliedRules.push(rule);
  }

  // 5. resourceRestrictions[]
  for (const [idx, item] of (Array.isArray(parsed.resourceRestrictions) ? parsed.resourceRestrictions : []).entries()) {
    const clauseId = isObject(item) && nonEmpty(item.id) ? item.id.trim() : `resourceRestrictions[${idx}]`;
    if (!isObject(item) || !nonEmpty(item.resource)) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "invalid_rule", reason: "resourceRestrictions entry requires a resource string" }));
      continue;
    }
    if (checkRuleWeakening(item, clauseId)) continue;
    const maxConcurrency = item.maxConcurrency;
    if (maxConcurrency !== undefined) {
      if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
        rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "invalid_limit", reason: "maxConcurrency must be a positive safe integer" }));
        continue;
      }
      if (globalConcurrencyCeiling !== null && maxConcurrency > globalConcurrencyCeiling) {
        rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "C6", category: "portable_weakening", reason: `maxConcurrency ${maxConcurrency} exceeds global ceiling ${globalConcurrencyCeiling}` }));
        continue;
      }
    }
    const rule = Object.freeze({
      id: clauseId,
      kind: "resourceRestriction",
      resource: item.resource.trim(),
      resourceClass: RESOURCE_CLASS_SET.has(item.resourceClass) ? item.resourceClass : null,
      maxConcurrency: maxConcurrency ?? null,
      exclusive: item.exclusive === true,
      mandatory: item.mandatory !== false,
      recognized: true,
    });
    resourceRestrictions.push(rule);
    appliedRules.push(rule);
  }

  // 6. budgetRestrictions
  if (parsed.budgetRestrictions !== undefined) {
    const br = parsed.budgetRestrictions;
    if (!isObject(br)) {
      rejectedClauses.push(Object.freeze({ clauseId: "budgetRestrictions", violatedRule: "D07", category: "invalid_limit", reason: "budgetRestrictions must be an object" }));
    } else if (!checkRuleWeakening(br, "budgetRestrictions")) {
      let valid = true;
      const maxRounds = br.maxRounds;
      if (maxRounds !== undefined && (!Number.isSafeInteger(maxRounds) || maxRounds < 0 || maxRounds > globalRoundCeiling)) {
        rejectedClauses.push(Object.freeze({
          clauseId: "budgetRestrictions.maxRounds",
          violatedRule: "D07",
          category: "portable_weakening",
          reason: `maxRounds (${String(maxRounds)}) must be between 0 and D07 ceiling ${globalRoundCeiling}`,
        }));
        valid = false;
      }
      const maxCalls = br.maxCalls;
      if (maxCalls !== undefined && (!Number.isSafeInteger(maxCalls) || maxCalls < 0 || (Number.isSafeInteger(limits.ownerMaxCalls) && maxCalls > limits.ownerMaxCalls))) {
        rejectedClauses.push(Object.freeze({
          clauseId: "budgetRestrictions.maxCalls",
          violatedRule: "D07",
          category: "portable_weakening",
          reason: `maxCalls (${String(maxCalls)}) exceeds owner grant or is invalid`,
        }));
        valid = false;
      }
      const maxSpend = br.maxSpend;
      if (maxSpend !== undefined && (typeof maxSpend !== "number" || !Number.isFinite(maxSpend) || maxSpend < 0 || (Number.isFinite(limits.ownerMaxSpend) && maxSpend > limits.ownerMaxSpend))) {
        rejectedClauses.push(Object.freeze({
          clauseId: "budgetRestrictions.maxSpend",
          violatedRule: "D07",
          category: "portable_weakening",
          reason: `maxSpend (${String(maxSpend)}) exceeds owner grant or is invalid`,
        }));
        valid = false;
      }
      if (valid) {
        budgetRestrictions = Object.freeze({
          ...(maxRounds !== undefined ? { maxRounds } : {}),
          ...(maxCalls !== undefined ? { maxCalls } : {}),
          ...(maxSpend !== undefined ? { maxSpend } : {}),
        });
      }
    }
  }

  // 7. localExceptionClauses[] (X2 permissions for P06.a only)
  for (const [idx, item] of (Array.isArray(parsed.localExceptionClauses) ? parsed.localExceptionClauses : []).entries()) {
    const clauseId = isObject(item) && nonEmpty(item.id) ? item.id.trim() : `localExceptionClauses[${idx}]`;
    if (!isObject(item) || !nonEmpty(item.localObligation)) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: "X2", category: "invalid_rule", reason: "localExceptionClause requires localObligation" }));
      continue;
    }
    const target = item.localObligation.trim();
    if (PORTABLE_RULES.some(r => r !== "P06" && (target === r || target.startsWith(`${r}.`)))) {
      rejectedClauses.push(Object.freeze({ clauseId, violatedRule: target, category: "portable_weakening", reason: "X2 local exception clauses apply to P06.a only, never portable duties" }));
      continue;
    }
    localExceptionClauses.push(Object.freeze({
      id: clauseId,
      localObligation: target,
      scope: strArray(item.scope),
      conditions: strArray(item.conditions),
      permitted: item.permitted !== false,
    }));
  }

  // 8. unknownRules[] / optionalGuidance[]
  const knownSet = knownMandatoryRuleIds ? new Set(knownMandatoryRuleIds) : null;
  for (const [idx, item] of (Array.isArray(parsed.unknownRules) ? parsed.unknownRules : []).entries()) {
    if (!isObject(item)) continue;
    const ruleId = nonEmpty(item.ruleId) ? item.ruleId.trim() : `unknownRule[${idx}]`;
    if (knownSet && knownSet.has(ruleId)) continue;
    const mandatory = item.mandatory !== false;
    const affectedTargets = strArray(item.affectedTargets);
    if (mandatory) {
      unrecognizedMandatory.push(Object.freeze({
        ruleId,
        scope: affectedTargets.length > 0 ? "known" : "unknown",
        affectedTargets: Object.freeze(affectedTargets),
      }));
    } else {
      unrecognizedOptional.push(Object.freeze({
        ruleId,
        informationalOnly: true,
        authority: "none",
      }));
    }
  }
  for (const [idx, item] of (Array.isArray(parsed.optionalGuidance) ? parsed.optionalGuidance : []).entries()) {
    unrecognizedOptional.push(Object.freeze({
      ruleId: isObject(item) && nonEmpty(item.ruleId) ? item.ruleId.trim() : `optionalGuidance[${idx}]`,
      informationalOnly: true,
      authority: "none",
    }));
  }

  const hasAuthorityOrWeakeningOnly = rejectedClauses.length > 0 && appliedRules.length === 0 && unrecognizedMandatory.length === 0 && budgetRestrictions === null && localExceptionClauses.length === 0;
  const status = hasAuthorityOrWeakeningOnly ? "rejected" : (rejectedClauses.length > 0 ? "partial" : "valid");

  return Object.freeze({
    ok: !hasAuthorityOrWeakeningOnly,
    status,
    code: hasAuthorityOrWeakeningOnly ? "overlay_rejected" : (rejectedClauses.length > 0 ? "overlay_partial" : "overlay_valid"),
    overlayId,
    overlayVersion,
    overlayDigest,
    basePolicyDigest: basePolicy?.digest ?? null,
    trustVerified: trustProof?.state === "trusted",
    appliedRules: Object.freeze(appliedRules),
    protectedSurfaces: Object.freeze(protectedSurfaces),
    domainExpertise: Object.freeze(domainExpertise),
    requiredRoles: Object.freeze(requiredRoles),
    verificationRequirements: Object.freeze(verificationRequirements),
    resourceRestrictions: Object.freeze(resourceRestrictions),
    budgetRestrictions,
    localExceptionClauses: Object.freeze(localExceptionClauses),
    rejectedClauses: Object.freeze(rejectedClauses),
    unrecognizedMandatory: Object.freeze(unrecognizedMandatory),
    unrecognizedOptional: Object.freeze(unrecognizedOptional),
    errors: Object.freeze([]),
    priorAccepted: priorAccepted ?? null,
    providerCalls: 0,
  });
}

function readAcceptedBaseAnchor(acceptedBaseStore, rootKey) {
  if (!acceptedBaseStore) return { state: "store_absent", anchor: null };
  try {
    const reader = typeof acceptedBaseStore.getAcceptedBase === "function"
      ? () => acceptedBaseStore.getAcceptedBase({ projectRootKey: rootKey })
      : (typeof acceptedBaseStore.read === "function" ? () => acceptedBaseStore.read(rootKey) : null);
    if (!reader) return { state: "store_absent", anchor: null };
    const result = reader();
    if (!isObject(result) || result.ok === false) return { state: "lookup_failed", anchor: null };
    if (result.confirmedAbsent === true || result.anchor === null) return { state: "confirmed_absent", anchor: null };
    const anchor = isObject(result.anchor) ? result.anchor : result;
    if (!nonEmpty(anchor.overlayDigest) || !nonEmpty(anchor.acceptingDecisionId) || !nonEmpty(anchor.acceptedBaseCommitOrTree)) {
      return { state: "lookup_failed", anchor: null };
    }
    return { state: "present", anchor };
  } catch {
    return { state: "lookup_failed", anchor: null };
  }
}

function composeJointPolicies(projectPolicies, targets) {
  const strictest = {
    maxConcurrency: null,
    maxRounds: MAX_NEGOTIATED_ROUNDS,
    maxCalls: null,
    maxSpend: null,
    independentJudges: 0,
    requiredRoles: [],
    domainExpertise: [],
    verificationChecks: [],
    protectedSurfaces: [],
  };
  const roleSet = new Set();
  const domainSet = new Set();
  const checkSet = new Set();
  const sharedResources = [];
  const unsatisfiableConflicts = [];
  const unsupportedEnforcement = [];

  for (const pp of projectPolicies) {
    for (const rule of pp.appliedRules ?? []) {
      if (rule.kind === "protectedSurface") {
        strictest.protectedSurfaces.push(Object.freeze({ projectRootKey: pp.projectRootKey, ...rule }));
        if (rule.independentJudges > strictest.independentJudges) strictest.independentJudges = rule.independentJudges;
        for (const v of rule.verification ?? []) checkSet.add(v);
      } else if (rule.kind === "requiredRole") {
        roleSet.add(rule.role);
      } else if (rule.kind === "domainExpertise") {
        domainSet.add(rule.domain);
      } else if (rule.kind === "verificationRequirement") {
        for (const c of rule.checks ?? []) checkSet.add(c);
      } else if (rule.kind === "resourceRestriction" && Number.isSafeInteger(rule.maxConcurrency)) {
        strictest.maxConcurrency = strictest.maxConcurrency === null
          ? rule.maxConcurrency
          : Math.min(strictest.maxConcurrency, rule.maxConcurrency);
      }
    }
    if (pp.budgetRestrictions) {
      if (Number.isSafeInteger(pp.budgetRestrictions.maxRounds)) {
        strictest.maxRounds = Math.min(strictest.maxRounds, pp.budgetRestrictions.maxRounds);
      }
      if (Number.isSafeInteger(pp.budgetRestrictions.maxCalls)) {
        strictest.maxCalls = strictest.maxCalls === null
          ? pp.budgetRestrictions.maxCalls
          : Math.min(strictest.maxCalls, pp.budgetRestrictions.maxCalls);
      }
      if (Number.isFinite(pp.budgetRestrictions.maxSpend)) {
        strictest.maxSpend = strictest.maxSpend === null
          ? pp.budgetRestrictions.maxSpend
          : Math.min(strictest.maxSpend, pp.budgetRestrictions.maxSpend);
      }
    }
  }

  // Detect mutually unsatisfiable mandatory constraints across projects.
  const exclusiveResources = new Map();
  for (const pp of projectPolicies) {
    for (const rule of pp.appliedRules ?? []) {
      if (rule.kind === "resourceRestriction" && rule.exclusive === true) {
        const list = exclusiveResources.get(rule.resource) ?? [];
        list.push({ projectRootKey: pp.projectRootKey, clauseId: rule.id });
        exclusiveResources.set(rule.resource, list);
      }
    }
    // Check explicit mutually-exclusive constraints declared by callers.
    for (const constraint of pp.mandatoryConstraints ?? []) {
      if (constraint?.conflictsWith) {
        for (const other of projectPolicies) {
          if (other.projectRootKey === pp.projectRootKey) continue;
          for (const oc of other.mandatoryConstraints ?? []) {
            if (oc?.id === constraint.conflictsWith || constraint.id === oc?.conflictsWith) {
              unsatisfiableConflicts.push(Object.freeze({
                left: Object.freeze({ projectRootKey: pp.projectRootKey, clauseId: constraint.id }),
                right: Object.freeze({ projectRootKey: other.projectRootKey, clauseId: oc.id }),
                reason: constraint.reason ?? "mutually unsatisfiable mandatory constraints",
              }));
            }
          }
        }
      }
    }
  }

  // Coordinate canonical shared resources independently of project-relative aliases.
  const seenCanonical = [];
  for (const target of targets) {
    for (const res of Array.isArray(target.resources) ? target.resources : []) {
      const canonical = isCanonicalResource(res) ? res : (isObject(res?.canonical) ? res.canonical : null);
      const conditionalSupported = res?.conditionalMutationSupported !== false && canonical?.capabilities?.conditionalMutation !== false;
      if (canonical?.class === "ext" && !conditionalSupported) {
        unsupportedEnforcement.push(Object.freeze({
          resourceKey: canonical.fingerprint ?? canonical.canonicalKey ?? null,
          reason: "non_conditional_remote_mutation_unsupported",
          outcome: "hold",
        }));
      }
      if (canonical) {
        const match = seenCanonical.find(item => canonicalResourceOverlaps(item.canonical, canonical));
        if (match) {
          if (!match.projects.includes(target.projectRootKey)) match.projects.push(target.projectRootKey);
          match.serialized = true;
          match.conditionalSupported = match.conditionalSupported && conditionalSupported;
        } else {
          seenCanonical.push({
            canonical,
            canonicalKey: canonical.fingerprint ?? canonical.canonicalKey ?? null,
            class: canonical.class,
            projects: [target.projectRootKey],
            serialized: false,
            conditionalSupported,
          });
        }
      }
    }
  }
  for (const item of seenCanonical) {
    if (item.projects.length > 1 || item.serialized) {
      sharedResources.push(Object.freeze({
        canonicalKey: item.canonicalKey,
        class: item.class,
        projects: Object.freeze([...item.projects]),
        serialized: true,
        conditionalSupported: item.conditionalSupported,
        holdProtectedMutation: item.class === "ext" && !item.conditionalSupported,
      }));
    }
  }

  strictest.requiredRoles = Object.freeze([...roleSet]);
  strictest.domainExpertise = Object.freeze([...domainSet]);
  strictest.verificationChecks = Object.freeze([...checkSet]);
  strictest.protectedSurfaces = Object.freeze(strictest.protectedSurfaces);

  return Object.freeze({
    strictest: Object.freeze(strictest),
    sharedResources: Object.freeze(sharedResources),
    unsupportedEnforcement: Object.freeze(unsupportedEnforcement),
    unsatisfiableConflicts: Object.freeze(unsatisfiableConflicts),
    heldIncompatible: unsatisfiableConflicts.length > 0,
  });
}

/**
 * Design-04 §3.1 full EffectivePolicySnapshot resolver covering Env 1–6,
 * four-fact accepted-base provenance, C5.3 brief selection, legacy v3
 * adaptation, and multi-project joint composition.
 */
export function resolvePolicySnapshot({
  targets = [],
  workspaceTrustStore = null,
  acceptedBaseStore = null,
  projectContext = null,
  legacyClientVersion = null,
  briefInputs = null,
  evaluatorCapabilities = null,
  activation = null,
  now = Date.now(),
} = {}) {
  const basePolicy = loadPortableBaseline();
  const baseSummary = Object.freeze({
    policyId: basePolicy?.policyId ?? null,
    catalogVersion: basePolicy?.catalogVersion ?? 1,
    digest: basePolicy?.digest ?? null,
    effectivePoint: basePolicy?.effectivePoint ?? "packaged_baseline",
  });
  const legacyClient = legacyClientVersion !== null && legacyClientVersion !== undefined
    ? adaptLegacyClientRequest(projectContext?.request ?? {}, { clientVersion: legacyClientVersion })
    : null;
  // One point in time, like the base snapshot: the mode in force when the policy was read.
  const activationMode = activations.has(activation) ? activation.mode : null;
  const active = ["observe", "enforce"].includes(activationMode) ? activation : null;
  const mode = active ? activationMode : "off";
  const modeAt = boundary => active?.boundaries.includes(boundary) ? mode : "off";

  const targetList = Array.isArray(targets) ? targets : [];
  const isProjectless = projectContext?.projectless === true || targetList.length === 0;

  // Projectless work (A16): zero inherited targets, permissions, or profiles.
  if (isProjectless) {
    const briefCompat = buildBriefCompat({
      trustState: "untrusted",
      ...(isObject(briefInputs) ? briefInputs : {}),
    });
    return Object.freeze({
      schemaVersion: TRUSTED_PROJECT_POLICY_SCHEMA_VERSION,
      status: "not_applicable",
      displayStatus: "baseline_only",
      origin: "portable_baseline",
      basePolicy: baseSummary,
      projectPolicies: Object.freeze([Object.freeze({
        projectRootCanonical: null,
        projectRootKey: null,
        trustState: "projectless",
        trustEpoch: 0,
        overlayStatus: "not_applicable",
        overlayId: null,
        overlayVersion: null,
        overlayDigest: null,
        acceptedBaseRef: null,
        acceptingDecisionId: null,
        effectivePoint: baseSummary.effectivePoint,
        appliedRules: Object.freeze([]),
        rejectedClauses: Object.freeze([]),
        unrecognizedMandatory: Object.freeze([]),
        unrecognizedOptional: Object.freeze([]),
        permittedLocalExceptions: Object.freeze([]),
        budgetRestrictions: null,
        briefCompat,
        inheritedPriorProject: false,
      })]),
      jointComposition: null,
      legacyClient,
      mode,
      modeAt,
      capability: Object.freeze({ version: COUNCIL_HOST_CAPABILITY, active: active !== null, isolated: active !== null }),
      evaluatedAt: now,
    });
  }

  // Deduplicate distinct canonical project roots while collecting targets per root.
  const byRoot = new Map();
  for (const rawTarget of targetList) {
    const target = isObject(rawTarget) ? rawTarget : {};
    const rootCanonical = target.projectRootCanonical ?? target.projectRoot ?? null;
    const key = canonicalProjectRootKey(rootCanonical) ?? `invalid:${byRoot.size}`;
    const bucket = byRoot.get(key) ?? {
      projectRootKey: canonicalProjectRootKey(rootCanonical),
      projectRootCanonical: rootCanonical,
      targets: [],
      workingTreeOverlayPresent: false,
      workingTreeOverlayText: null,
      briefs: target.briefs ?? null,
      mandatoryConstraints: [],
    };
    bucket.targets.push({ ...target, projectRootKey: key });
    if (target.workingTreeOverlayPresent === true) bucket.workingTreeOverlayPresent = true;
    if (typeof target.workingTreeOverlayText === "string") bucket.workingTreeOverlayText = target.workingTreeOverlayText;
    if (Array.isArray(target.mandatoryConstraints)) bucket.mandatoryConstraints.push(...target.mandatoryConstraints);
    if (!bucket.briefs && target.briefs) bucket.briefs = target.briefs;
    byRoot.set(key, bucket);
  }

  const projectPolicies = [];
  let anyOverlayApplied = false;
  let anyUnavailable = false;
  let anyUnsupported = false;
  let anyNotApplicable = false;

  const knownRules = evaluatorCapabilities?.supportedMandatoryRules ?? null;

  for (const [key, bucket] of byRoot.entries()) {
    const trust = resolveWorkspaceTrust({ projectRootCanonical: bucket.projectRootCanonical, trustStore: workspaceTrustStore });
    const briefSource = isObject(bucket.briefs) ? bucket.briefs : (isObject(briefInputs) ? briefInputs : {});
    const briefCompat = buildBriefCompat({ ...briefSource, trustState: trust.state });

    // Fact 1: Authoritative workspace trust.
    if (trust.state === "untrusted" || trust.state === "revoked") {
      anyNotApplicable = true;
      projectPolicies.push(Object.freeze({
        projectRootCanonical: bucket.projectRootCanonical,
        projectRootKey: key,
        trustState: trust.state,
        trustEpoch: trust.trustEpoch,
        overlayStatus: "not_applicable",
        overlayId: null,
        overlayVersion: null,
        overlayDigest: null,
        acceptedBaseRef: null,
        acceptingDecisionId: null,
        effectivePoint: baseSummary.effectivePoint,
        appliedRules: Object.freeze([]),
        rejectedClauses: Object.freeze([]),
        unrecognizedMandatory: Object.freeze([]),
        unrecognizedOptional: Object.freeze([]),
        permittedLocalExceptions: Object.freeze([]),
        budgetRestrictions: null,
        briefCompat,
        repoTextTreatedAsData: true,
        mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
      }));
      continue;
    }

    if (trust.state === "unavailable") {
      anyUnavailable = true;
      projectPolicies.push(Object.freeze({
        projectRootCanonical: bucket.projectRootCanonical,
        projectRootKey: key,
        trustState: "unavailable",
        trustEpoch: trust.trustEpoch,
        overlayStatus: "unavailable",
        overlayId: null,
        overlayVersion: null,
        overlayDigest: null,
        acceptedBaseRef: null,
        acceptingDecisionId: null,
        effectivePoint: null,
        appliedRules: Object.freeze([]),
        rejectedClauses: Object.freeze([]),
        unrecognizedMandatory: Object.freeze([]),
        unrecognizedOptional: Object.freeze([]),
        permittedLocalExceptions: Object.freeze([]),
        budgetRestrictions: null,
        briefCompat,
        mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
      }));
      continue;
    }

    // Fact 2: Accepted-base anchor from durable host acceptance store.
    const anchorResult = readAcceptedBaseAnchor(acceptedBaseStore, trust.projectRootKey);
    if (anchorResult.state === "confirmed_absent") {
      projectPolicies.push(Object.freeze({
        projectRootCanonical: bucket.projectRootCanonical,
        projectRootKey: trust.projectRootKey,
        trustState: "trusted",
        trustEpoch: trust.trustEpoch,
        overlayStatus: "none",
        overlayId: null,
        overlayVersion: null,
        overlayDigest: null,
        acceptedBaseRef: null,
        acceptingDecisionId: null,
        effectivePoint: baseSummary.effectivePoint,
        appliedRules: Object.freeze([]),
        rejectedClauses: Object.freeze([]),
        unrecognizedMandatory: Object.freeze([]),
        unrecognizedOptional: Object.freeze([]),
        permittedLocalExceptions: Object.freeze([]),
        budgetRestrictions: null,
        briefCompat,
        workingTreeOverlayIgnoredAsUnaccepted: bucket.workingTreeOverlayPresent || bucket.workingTreeOverlayText !== null,
        mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
      }));
      continue;
    }

    if (anchorResult.state === "store_absent") {
      if (bucket.workingTreeOverlayPresent || bucket.workingTreeOverlayText !== null) {
        anyUnsupported = true;
        projectPolicies.push(Object.freeze({
          projectRootCanonical: bucket.projectRootCanonical,
          projectRootKey: trust.projectRootKey,
          trustState: "trusted",
          trustEpoch: trust.trustEpoch,
          overlayStatus: "unsupported",
          overlayId: null,
          overlayVersion: null,
          overlayDigest: null,
          acceptedBaseRef: null,
          acceptingDecisionId: null,
          effectivePoint: null,
          appliedRules: Object.freeze([]),
          rejectedClauses: Object.freeze([]),
          unrecognizedMandatory: Object.freeze([]),
          unrecognizedOptional: Object.freeze([]),
          permittedLocalExceptions: Object.freeze([]),
          budgetRestrictions: null,
          briefCompat,
          mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
        }));
      } else {
        projectPolicies.push(Object.freeze({
          projectRootCanonical: bucket.projectRootCanonical,
          projectRootKey: trust.projectRootKey,
          trustState: "trusted",
          trustEpoch: trust.trustEpoch,
          overlayStatus: "none",
          overlayId: null,
          overlayVersion: null,
          overlayDigest: null,
          acceptedBaseRef: null,
          acceptingDecisionId: null,
          effectivePoint: baseSummary.effectivePoint,
          appliedRules: Object.freeze([]),
          rejectedClauses: Object.freeze([]),
          unrecognizedMandatory: Object.freeze([]),
          unrecognizedOptional: Object.freeze([]),
          permittedLocalExceptions: Object.freeze([]),
          budgetRestrictions: null,
          briefCompat,
          mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
        }));
      }
      continue;
    }

    if (anchorResult.state === "lookup_failed") {
      anyUnavailable = true;
      projectPolicies.push(Object.freeze({
        projectRootCanonical: bucket.projectRootCanonical,
        projectRootKey: trust.projectRootKey,
        trustState: "trusted",
        trustEpoch: trust.trustEpoch,
        overlayStatus: "unavailable",
        overlayId: null,
        overlayVersion: null,
        overlayDigest: null,
        acceptedBaseRef: null,
        acceptingDecisionId: null,
        effectivePoint: null,
        appliedRules: Object.freeze([]),
        rejectedClauses: Object.freeze([]),
        unrecognizedMandatory: Object.freeze([]),
        unrecognizedOptional: Object.freeze([]),
        permittedLocalExceptions: Object.freeze([]),
        budgetRestrictions: null,
        briefCompat,
        mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
      }));
      continue;
    }

    // Fact 3: Re-read accepted-base blob (NEVER candidate working tree),
    // verify sha256 === overlayDigest, and validate against current schema.
    const anchor = anchorResult.anchor;
    let blobText = null;
    try {
      if (typeof acceptedBaseStore.readAcceptedBlob === "function") {
        blobText = acceptedBaseStore.readAcceptedBlob({
          projectRootKey: trust.projectRootKey,
          acceptedBaseCommitOrTree: anchor.acceptedBaseCommitOrTree,
          overlayDigest: anchor.overlayDigest,
        });
      } else if (typeof anchor.acceptedBlobText === "string") {
        blobText = anchor.acceptedBlobText;
      }
    } catch {
      blobText = null;
    }
    if (typeof blobText !== "string" || sha256Text(blobText) !== anchor.overlayDigest) {
      anyUnavailable = true;
      projectPolicies.push(Object.freeze({
        projectRootCanonical: bucket.projectRootCanonical,
        projectRootKey: trust.projectRootKey,
        trustState: "trusted",
        trustEpoch: trust.trustEpoch,
        overlayStatus: "unavailable",
        overlayId: anchor.overlayId ?? null,
        overlayVersion: anchor.overlayVersion ?? null,
        overlayDigest: anchor.overlayDigest,
        acceptedBaseRef: anchor.acceptedBaseCommitOrTree,
        acceptingDecisionId: anchor.acceptingDecisionId,
        effectivePoint: anchor.effectivePoint ?? null,
        appliedRules: Object.freeze([]),
        rejectedClauses: Object.freeze([]),
        unrecognizedMandatory: Object.freeze([]),
        unrecognizedOptional: Object.freeze([]),
        permittedLocalExceptions: Object.freeze([]),
        budgetRestrictions: null,
        briefCompat,
        reason: typeof blobText !== "string" ? "accepted_base_blob_unreadable" : "accepted_base_digest_mismatch",
        mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
      }));
      continue;
    }

    // Fact 4: Validate accepted-base blob and evaluator capability support.
    const validated = validateProjectOverlay(blobText, {
      basePolicy,
      trustProof: trust,
      knownMandatoryRuleIds: knownRules,
    });
    if (validated.status === "rejected") {
      anyUnavailable = true;
      projectPolicies.push(Object.freeze({
        projectRootCanonical: bucket.projectRootCanonical,
        projectRootKey: trust.projectRootKey,
        trustState: "trusted",
        trustEpoch: trust.trustEpoch,
        overlayStatus: "unavailable",
        overlayId: anchor.overlayId ?? null,
        overlayVersion: anchor.overlayVersion ?? null,
        overlayDigest: anchor.overlayDigest,
        acceptedBaseRef: anchor.acceptedBaseCommitOrTree,
        acceptingDecisionId: anchor.acceptingDecisionId,
        effectivePoint: anchor.effectivePoint ?? null,
        appliedRules: Object.freeze([]),
        rejectedClauses: validated.rejectedClauses,
        unrecognizedMandatory: Object.freeze([]),
        unrecognizedOptional: Object.freeze([]),
        permittedLocalExceptions: Object.freeze([]),
        budgetRestrictions: null,
        briefCompat,
        reason: `accepted_base_invalid:${validated.code}`,
        mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
      }));
      continue;
    }

    anyOverlayApplied = true;
    projectPolicies.push(Object.freeze({
      projectRootCanonical: bucket.projectRootCanonical,
      projectRootKey: trust.projectRootKey,
      trustState: "trusted",
      trustEpoch: trust.trustEpoch,
      overlayStatus: "applied",
      overlayId: validated.overlayId,
      overlayVersion: validated.overlayVersion,
      overlayDigest: validated.overlayDigest,
      acceptedBaseRef: anchor.acceptedBaseCommitOrTree,
      acceptingDecisionId: anchor.acceptingDecisionId,
      effectivePoint: anchor.effectivePoint ?? null,
      appliedRules: validated.appliedRules,
      rejectedClauses: validated.rejectedClauses,
      unrecognizedMandatory: validated.unrecognizedMandatory,
      unrecognizedOptional: validated.unrecognizedOptional,
      permittedLocalExceptions: validated.localExceptionClauses,
      budgetRestrictions: validated.budgetRestrictions,
      briefCompat,
      mandatoryConstraints: Object.freeze(bucket.mandatoryConstraints),
    }));
  }

  const jointComposition = projectPolicies.length >= 2
    ? composeJointPolicies(projectPolicies, [...byRoot.values()].flatMap(b => b.targets))
    : null;

  let status = "baseline_only";
  if (jointComposition?.heldIncompatible) status = "held_incompatible";
  else if (anyUnavailable) status = "unavailable";
  else if (anyUnsupported) status = "unsupported";
  else if (anyOverlayApplied) status = "overlay_applied";
  else if (anyNotApplicable && projectPolicies.every(p => p.overlayStatus === "not_applicable")) status = "not_applicable";

  const origin = anyOverlayApplied ? Object.freeze(["portable_baseline", "trusted_overlay"]) : "portable_baseline";

  return Object.freeze({
    schemaVersion: TRUSTED_PROJECT_POLICY_SCHEMA_VERSION,
    status,
    displayStatus: status === "not_applicable" ? "baseline_only" : status,
    origin,
    basePolicy: baseSummary,
    projectPolicies: Object.freeze(projectPolicies),
    jointComposition,
    legacyClient,
    mode,
    modeAt,
    capability: Object.freeze({ version: COUNCIL_HOST_CAPABILITY, active: active !== null, isolated: active !== null }),
    evaluatedAt: now,
  });
}

/**
 * Converts an EffectivePolicySnapshot into the exact trusted.overlays shape
 * consumed by council-obligations.mjs (lines 55–57, 448–468).
 */
export function toObligationOverlay(effectiveSnapshot, { matchedRuleIds = null } = {}) {
  if (!isObject(effectiveSnapshot) || !POLICY_STATUSES.includes(effectiveSnapshot.status)) {
    return Object.freeze({ state: "unreadable", version: null, rules: Object.freeze([]) });
  }
  const policies = Array.isArray(effectiveSnapshot.projectPolicies) ? effectiveSnapshot.projectPolicies : [];
  if (
    effectiveSnapshot.status === "unavailable"
    || effectiveSnapshot.status === "unsupported"
    || effectiveSnapshot.status === "held_incompatible"
    || policies.some(p => p?.overlayStatus === "unavailable" || p?.overlayStatus === "unsupported")
  ) {
    return Object.freeze({ state: "unreadable", version: null, rules: Object.freeze([]) });
  }
  if (effectiveSnapshot.status === "not_applicable") {
    const isProjectless = policies.length > 0 && policies.every(p => p?.trustState === "projectless");
    return Object.freeze({ state: isProjectless ? "baseline_only" : "untrusted", version: effectiveSnapshot.basePolicy?.digest ?? null, rules: Object.freeze([]) });
  }
  if (effectiveSnapshot.status === "baseline_only" || policies.every(p => p.overlayStatus === "none" || p.overlayStatus === "not_applicable")) {
    return Object.freeze({ state: "baseline_only", version: effectiveSnapshot.basePolicy?.digest ?? null, rules: Object.freeze([]) });
  }
  const normalizeMatchKey = entry => {
    if (typeof entry === "string") return entry;
    if (isObject(entry) && nonEmpty(entry.ruleId)) {
      return nonEmpty(entry.projectRootKey) ? `${entry.projectRootKey}:${entry.ruleId}` : entry.ruleId;
    }
    return null;
  };
  const matchSet = matchedRuleIds instanceof Set
    ? new Set([...matchedRuleIds].map(normalizeMatchKey).filter(Boolean))
    : (Array.isArray(matchedRuleIds) ? new Set(matchedRuleIds.map(normalizeMatchKey).filter(Boolean)) : null);
  const rules = [];
  const appliedPolicies = policies.filter(p => p?.overlayStatus === "applied");
  const version = appliedPolicies.length === 1
    ? (appliedPolicies[0].overlayVersion ?? "1")
    : digest(appliedPolicies.map(p => [p.projectRootKey ?? null, p.overlayId ?? null, p.overlayVersion ?? "1", p.overlayDigest ?? null]));
  const ruleIdCounts = new Map();
  for (const pp of appliedPolicies) {
    for (const rule of pp.appliedRules ?? []) {
      if (rule.kind !== "protectedSurface") continue;
      ruleIdCounts.set(rule.id, (ruleIdCounts.get(rule.id) ?? 0) + 1);
    }
  }
  for (const pp of appliedPolicies) {
    for (const rule of pp.appliedRules ?? []) {
      if (rule.kind !== "protectedSurface") continue;
      const duplicated = (ruleIdCounts.get(rule.id) ?? 0) > 1;
      const qualifiedId = nonEmpty(pp.projectRootKey) ? `${pp.projectRootKey}:${rule.id}` : rule.id;
      const id = duplicated ? qualifiedId : rule.id;
      const isMatched = matchSet !== null && (matchSet.has(qualifiedId) || (!duplicated && matchSet.has(rule.id)));
      const matchState = matchSet === null ? "unknown" : (isMatched ? "established" : "none_observed");
      rules.push(Object.freeze({
        id,
        recognized: true,
        mandatory: rule.mandatory !== false,
        match: matchState,
        boundaries: rule.boundaries,
        ...(rule.independentJudges > 0 ? { judges: rule.independentJudges } : {}),
        ...(rule.exceptionClause ? { exceptionClause: rule.exceptionClause } : {}),
        ...(rule.exceptionAuthority ? { exceptionAuthority: rule.exceptionAuthority } : {}),
      }));
    }
    for (const unk of pp.unrecognizedMandatory ?? []) {
      rules.push(Object.freeze({
        id: unk.ruleId,
        recognized: false,
        mandatory: true,
        match: "unknown",
        boundaries: Object.freeze([]),
      }));
    }
  }
  return Object.freeze({ state: "accepted", version, rules: Object.freeze(rules) });
}

/**
 * Merges a Phase 5A EffectivePolicySnapshot (or provider failure) into a
 * Phase 3 createPolicySnapshot base so captureFacts sees accurate overlays,
 * acceptedVersion, unsupported flags, and policy digest.
 */
export function mergePolicySnapshotIntoBase(base, effectivePolicy, { providerError = false } = {}) {
  const nonP06Unsupported = (Array.isArray(base?.unsupported) ? base.unsupported : []).filter(code => code !== "P06.a");
  if (providerError || !isObject(effectivePolicy) || !POLICY_STATUSES.includes(effectivePolicy.status)) {
    const unsupported = Object.freeze([...new Set([...nonP06Unsupported, "P06.a"])]);
    return Object.freeze({
      ...base,
      effectivePolicy: null,
      overlay: Object.freeze({ status: "unavailable", qualified: false }),
      overlays: Object.freeze({ state: "unreadable" }),
      unsupported,
      digest: digest({ baseDigest: base?.digest ?? null, effectiveStatus: "unavailable", providerError: true, unsupported }),
    });
  }
  const mappedOverlay = toObligationOverlay(effectivePolicy);
  const failing = ["unavailable", "unsupported", "held_incompatible"].includes(effectivePolicy.status)
    || mappedOverlay.state === "unreadable";
  const unsupported = failing
    ? Object.freeze([...new Set([...nonP06Unsupported, "P06.a"])])
    : Object.freeze(nonP06Unsupported);
  const applied = Array.isArray(effectivePolicy.projectPolicies)
    ? effectivePolicy.projectPolicies.filter(p => p?.overlayStatus === "applied")
    : [];
  const acceptedVersion = applied.length > 0 ? mappedOverlay.version : base?.policy?.acceptedVersion;
  const overlayStatusOut = effectivePolicy.status === "overlay_applied"
    ? "applied"
    : (effectivePolicy.status === "baseline_only" ? "none" : effectivePolicy.status);
  const nextPolicy = Object.freeze({
    ...(isObject(base?.policy) ? base.policy : {}),
    ...(acceptedVersion !== undefined && acceptedVersion !== null ? { acceptedVersion } : {}),
  });
  return Object.freeze({
    ...base,
    effectivePolicy,
    policy: nextPolicy,
    overlay: Object.freeze({ status: overlayStatusOut, qualified: !failing }),
    overlays: mappedOverlay,
    unsupported,
    digest: digest({
      baseDigest: base?.digest ?? null,
      effectiveStatus: effectivePolicy.status,
      overlayVersion: mappedOverlay.version ?? null,
      appliedDigests: applied.map(p => [p.projectRootKey ?? null, p.overlayDigest ?? null, p.trustEpoch ?? 0]),
      unsupported,
    }),
  });
}

/**
 * Pure A45 demand derivation helper consuming an EffectivePolicySnapshot and
 * actual changedPaths, producing inputs for host-council-demand.mjs
 * (selectJudges / demandWaves). Never spawns roles merely because enabled.
 */
export function deriveDemandFromPolicy({
  policySnapshot = null,
  changedPaths = [],
  baseCount = 0,
  baseWidth = 1,
  baseExpertise = [],
  baseRoles = [],
} = {}) {
  const holdReasons = [];
  if (!isObject(policySnapshot) || !POLICY_STATUSES.includes(policySnapshot.status)) {
    holdReasons.push("policy_unavailable");
  } else if (["unavailable", "unsupported", "held_incompatible"].includes(policySnapshot.status)) {
    holdReasons.push(`policy_status:${policySnapshot.status}`);
  }
  const paths = Array.isArray(changedPaths) ? changedPaths.filter(nonEmpty) : [];
  let count = Number.isSafeInteger(baseCount) && baseCount >= 0 ? baseCount : 0;
  let maxRounds = MAX_NEGOTIATED_ROUNDS;
  let maxConcurrency = null;
  const expertise = new Set(strArray(baseExpertise));
  const roles = new Set(strArray(baseRoles));
  const matchedRules = [];

  const policies = Array.isArray(policySnapshot?.projectPolicies) ? policySnapshot.projectPolicies : [];
  for (const pp of policies) {
    if (pp?.overlayStatus === "unavailable" || pp?.overlayStatus === "unsupported") {
      holdReasons.push(`overlay_${pp.overlayStatus}:${pp.projectRootKey ?? "unknown"}`);
      continue;
    }
    if (pp?.overlayStatus !== "applied") continue;
    for (const unk of pp.unrecognizedMandatory ?? []) {
      const covers = unk.scope === "unknown"
        || (Array.isArray(unk.affectedTargets) && paths.some(p => unk.affectedTargets.some(t => matchOverlayPattern(t, p))));
      if (covers) holdReasons.push(`unknown_mandatory_rule:${unk.ruleId}`);
    }
    for (const rule of pp.appliedRules ?? []) {
      if (rule.kind === "resourceRestriction" && Number.isSafeInteger(rule.maxConcurrency)) {
        maxConcurrency = maxConcurrency === null ? rule.maxConcurrency : Math.min(maxConcurrency, rule.maxConcurrency);
      }
      const matchers = Array.isArray(rule.matchers) ? rule.matchers : [];
      if (!matchers.length) continue;
      const hit = paths.some(p => matchers.some(m => matchOverlayPattern(m, p)));
      if (!hit) continue;
      matchedRules.push(rule.id);
      if (rule.kind === "protectedSurface" && Number.isSafeInteger(rule.independentJudges)) {
        count = Math.max(count, rule.independentJudges);
      } else if (rule.kind === "domainExpertise" && nonEmpty(rule.domain)) {
        expertise.add(rule.domain);
      } else if (rule.kind === "requiredRole" && nonEmpty(rule.role)) {
        roles.add(rule.role);
      }
    }
    if (pp.budgetRestrictions && Number.isSafeInteger(pp.budgetRestrictions.maxRounds)) {
      maxRounds = Math.min(maxRounds, pp.budgetRestrictions.maxRounds);
    }
  }

  // Joint multi-project composition applies strictest compatible duties across all participating projects.
  if (isObject(policySnapshot?.jointComposition?.strictest)) {
    const strict = policySnapshot.jointComposition.strictest;
    if (Number.isSafeInteger(strict.independentJudges)) count = Math.max(count, strict.independentJudges);
    if (Number.isSafeInteger(strict.maxRounds)) maxRounds = Math.min(maxRounds, strict.maxRounds);
    if (Number.isSafeInteger(strict.maxConcurrency)) {
      maxConcurrency = maxConcurrency === null ? strict.maxConcurrency : Math.min(maxConcurrency, strict.maxConcurrency);
    }
    for (const d of strArray(strict.domainExpertise)) expertise.add(d);
    for (const r of strArray(strict.requiredRoles)) roles.add(r);
  }
  if (Array.isArray(policySnapshot?.jointComposition?.unsupportedEnforcement) && policySnapshot.jointComposition.unsupportedEnforcement.length > 0) {
    holdReasons.push("non_conditional_remote_mutation_unsupported");
  }

  const rawWidth = Math.max(Number.isSafeInteger(baseWidth) && baseWidth >= 1 ? baseWidth : 1, count);
  const width = maxConcurrency !== null ? Math.min(rawWidth, maxConcurrency) : rawWidth;
  return Object.freeze({
    count,
    width,
    requiredExpertise: Object.freeze([...expertise]),
    requiredRoles: Object.freeze([...roles]),
    matchedRules: Object.freeze([...new Set(matchedRules)]),
    maxRounds,
    maxConcurrency,
    held: holdReasons.length > 0,
    holdReasons: Object.freeze([...new Set(holdReasons)]),
    proportional: count === 0 && expertise.size === 0 && roles.size === 0,
  });
}

/**
 * Policy activation transition check (B13, Design-04 §§3.1, 3.3).
 * Requires G01.a, P04.a-b under prior accepted base, C5.2 mode prerequisites,
 * current C5.3 capability declaration, and explicit structured owner acceptance.
 */
export function checkPolicyTransitionB13({
  projectRootCanonical,
  currentAcceptedBase = null,
  proposedOverlayDigest,
  reviewEvidence = {},
  modeControls = {},
  ownerAcceptance = null,
  now = Date.now(),
} = {}) {
  const missing = [];
  if (!canonicalProjectRootKey(projectRootCanonical)) missing.push("projectRootCanonical:invalid");
  if (!nonEmpty(proposedOverlayDigest) || !/^[a-f0-9]{64}$/u.test(proposedOverlayDigest)) {
    missing.push("proposedOverlayDigest:invalid_sha256");
  }
  if (reviewEvidence?.g01aAuthorityLive !== true) missing.push("G01.a:authority_not_live");
  if (reviewEvidence?.p04aEvaluatedUnderPriorBase !== true) missing.push("P04.a:not_evaluated_under_prior_base");
  if (reviewEvidence?.p04bFavorable !== true) missing.push("P04.b:independent_assessment_missing_or_unfavorable");
  if (currentAcceptedBase?.overlayDigest && reviewEvidence?.priorBaseDigest !== currentAcceptedBase.overlayDigest) {
    missing.push("P04.a:prior_base_digest_mismatch");
  }
  if (modeControls?.c52ModeTransitionReady !== true) missing.push("C5.2:mode_transition_prerequisites_missing");
  if (modeControls?.c53CapabilityCurrent !== true) missing.push("C5.3:capability_declaration_not_current");
  if (!isObject(ownerAcceptance)) {
    missing.push("ownerAcceptance:missing");
  } else {
    if (!nonEmpty(ownerAcceptance.overlayId)) missing.push("ownerAcceptance.overlayId:missing");
    if (ownerAcceptance.overlayDigest !== proposedOverlayDigest) missing.push("ownerAcceptance.overlayDigest:mismatch");
    if (!nonEmpty(ownerAcceptance.acceptedBaseCommitOrTree)) missing.push("ownerAcceptance.acceptedBaseCommitOrTree:missing");
    if (!nonEmpty(ownerAcceptance.effectivePoint)) missing.push("ownerAcceptance.effectivePoint:missing");
  }
  if (missing.length > 0) {
    return Object.freeze({
      allowed: false,
      outcome: "hold",
      boundary: "B13",
      missing: Object.freeze(missing),
      appliesOnlyAfterEffectivePoint: true,
      retroactive: false,
      evaluatedAt: now,
    });
  }
  return Object.freeze({
    allowed: true,
    outcome: "allow",
    boundary: "B13",
    missing: Object.freeze([]),
    appliesOnlyAfterEffectivePoint: true,
    retroactive: false,
    effectivePoint: ownerAcceptance.effectivePoint,
    overlayId: ownerAcceptance.overlayId,
    overlayDigest: proposedOverlayDigest,
    acceptedBaseCommitOrTree: ownerAcceptance.acceptedBaseCommitOrTree,
    evaluatedAt: now,
  });
}

function isSelfPolicyEdit(changedPaths) {
  return changedPaths.some(p => SELF_POLICY_PATTERNS.some(pattern => matchOverlayPattern(pattern, p)));
}

function strongestStatus(a, b) {
  const ra = RANK[a] ?? 0;
  const rb = RANK[b] ?? 0;
  return ra >= rb ? a : b;
}

/**
 * Actual-candidate inspection across both portable rules and active accepted-base
 * overlay matchers (A21, A32, C3.1–C3.3). Caller risk declarations NEVER lower
 * derived obligations.
 */
export function inspectCandidateWithPolicy({
  candidate = {},
  policySnapshot = null,
  priorObservation = null,
  priorTriggers = null,
  declaredRisk = null,
  stage = "submission",
  inspectionAvailable = true,
  conflictingObservations = null,
} = {}) {
  const candidateDigest = nonEmpty(candidate.digest) ? candidate.digest : digest(candidate.changes ?? []);
  const changedPaths = Array.isArray(candidate.changedPaths)
    ? candidate.changedPaths.filter(nonEmpty)
    : (Array.isArray(candidate.changes) ? candidate.changes.map(c => (typeof c === "string" ? c : c?.path)).filter(nonEmpty) : []);
  const consequence = ["low", "medium", "high"].includes(candidate.consequence) ? candidate.consequence : "unknown";

  // Inspection unavailable after valid review: preserve review, hold exposure & verified (G06.b).
  if (!inspectionAvailable) {
    return Object.freeze({
      stage,
      candidateDigest,
      inspectionAvailable: false,
      holdExposure: true,
      holdVerified: true,
      preservePriorReview: priorObservation !== null,
      unrelatedPreparationAllowed: true,
      code: "G06.b:inspection_unavailable",
      triggers: Object.freeze({ P01: "unknown", P02: "unknown", P03: "unknown", P04: "unknown", P06: "unknown" }),
      matchedLocalRules: Object.freeze([]),
      p03cOutcome: "hold_exposure",
      declaredRiskIgnored: declaredRisk !== null,
    });
  }

  // Portable triggers derived strictly from actual candidate content (never caller declaration).
  const triggers = {
    P01: "none_observed",
    P02: "none_observed",
    P03: "none_observed",
    P04: "none_observed",
    P06: "none_observed",
  };
  const matchedLocalRules = [];
  const invalidatedPriorEvidence = [];
  const preservedPriorEvidence = [];

  if (priorObservation && priorObservation.candidateDigest && priorObservation.candidateDigest !== candidateDigest) {
    invalidatedPriorEvidence.push({ reason: "I-CAND:candidate_superseded", priorDigest: priorObservation.candidateDigest });
  } else if (priorObservation) {
    preservedPriorEvidence.push({ reason: "same_candidate", priorDigest: priorObservation.candidateDigest ?? null });
  }

  // Detect portable P01 (auth/credential/security), P02 (dependencies/lockfile), P04 (self-policy edits).
  for (const p of changedPaths) {
    const lower = p.toLowerCase();
    if (/(?:auth|credential|secret|token|key|password|permission|crypto|oauth|session)/u.test(lower)) {
      triggers.P01 = "established";
    }
    if (/(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|flake\.lock|poetry\.lock|go\.sum)/u.test(lower)) {
      triggers.P02 = "established";
    }
  }
  if (candidate.externalExposure === true) triggers.P03 = "established";

  // Anti-self-weakening (A32): edits to policy files trigger P04 under prior accepted base.
  const selfEdit = isSelfPolicyEdit(changedPaths);
  if (selfEdit) {
    triggers.P04 = "established";
  }

  // Apply active trusted overlay matchers from accepted base (never candidate working tree).
  const projectPolicies = Array.isArray(policySnapshot?.projectPolicies) ? policySnapshot.projectPolicies : [];
  for (const pp of projectPolicies) {
    if (pp.overlayStatus === "unavailable" || pp.overlayStatus === "unsupported") {
      triggers.P06 = strongestStatus(triggers.P06, "unknown");
      continue;
    }
    if (pp.overlayStatus !== "applied") continue;
    for (const rule of pp.appliedRules ?? []) {
      if (rule.kind !== "protectedSurface") continue;
      const hit = changedPaths.some(p => (rule.matchers ?? []).some(m => matchOverlayPattern(m, p)));
      if (hit) {
        triggers.P06 = "established";
        matchedLocalRules.push(Object.freeze({
          ruleId: rule.id,
          projectRootKey: pp.projectRootKey,
          boundaries: rule.boundaries,
          disputeAuthority: rule.disputeAuthority ?? "DQ3",
          independentJudges: rule.independentJudges ?? 0,
          exceptionClause: rule.exceptionClause ?? null,
          exceptionAuthority: rule.exceptionAuthority ?? null,
        }));
      }
    }
    if ((pp.unrecognizedMandatory ?? []).length > 0) {
      triggers.P06 = strongestStatus(triggers.P06, "unknown");
    }
  }

  // Preserve prior triggers if same candidate (I-CAND never lowers established/possible).
  if (isObject(priorTriggers)) {
    for (const key of Object.keys(triggers)) {
      if (priorTriggers[key] && candidateDigest === priorObservation?.candidateDigest) {
        triggers[key] = strongestStatus(triggers[key], priorTriggers[key]);
      }
    }
  }

  // Conflicting inspections keep the strongest match and hold until settled.
  let conflictDetected = false;
  if (Array.isArray(conflictingObservations) && conflictingObservations.length > 0) {
    for (const other of conflictingObservations) {
      const ot = isObject(other?.triggers) ? other.triggers : {};
      for (const key of Object.keys(triggers)) {
        if (ot[key] && ot[key] !== triggers[key]) {
          conflictDetected = true;
          triggers[key] = strongestStatus(triggers[key], ot[key]);
        }
      }
    }
  }

  // P03.c consequence table (Contract-04 p03ReviewClarification). P06.a NEVER delegates P03.c.
  const p03cTable = {
    high: "coverage_required",
    medium: "accountable_actor_assessment_disputed_follows_dq1",
    low: "no_p03c_duty",
    unknown: "hold_exposure",
  };
  const p03cOutcome = p03cTable[consequence];

  return Object.freeze({
    stage,
    candidateDigest,
    inspectionAvailable: true,
    selfPolicyEditDetected: selfEdit,
    judgedUnderAcceptedBase: true,
    triggers: Object.freeze(triggers),
    matchedLocalRules: Object.freeze(matchedLocalRules),
    p03cOutcome,
    p06aDelegatesP03c: false,
    consequence,
    conflictDetected,
    holdExposure: conflictDetected || p03cOutcome === "hold_exposure",
    holdVerified: conflictDetected,
    invalidatedPriorEvidence: Object.freeze(invalidatedPriorEvidence),
    preservedPriorEvidence: Object.freeze(preservedPriorEvidence),
    declaredRiskIgnored: declaredRisk !== null,
  });
}

/**
 * Resolves disputed match claims strictly under each rule's DQ* authority
 * (Contract-04 C2.1, C2.3, Design-04 §3.5):
 * - DQ0: host evidence/reconciliation only
 * - DQ1: eligible independent judge or explicit owner classification decision
 *        bound to the exact candidate digest
 * - DQ3 (P06.a): accepted base policy via policy provider ONLY — neither a
 *        judge nor an owner classification decision may dismiss P06.a.
 */
export function resolveDisputedMatch({
  ruleId,
  subObligationId = null,
  match = "established",
  claim = "comment_only",
  actor = null,
  acceptedBasePolicy = null,
  candidateDigest = null,
  ownerDecision = null,
} = {}) {
  const isP06 = ruleId === "P06" || subObligationId === "P06.a";
  const isP01 = ruleId === "P01" || (typeof subObligationId === "string" && subObligationId.startsWith("P01"));
  const baseKeep = (authority, reason) => Object.freeze({
    dismissed: false,
    matchState: match,
    holdBoundary: true,
    disputeAuthority: authority,
    storedSeparatelyFromExceptions: true,
    reason,
    matchEvidencePreserved: true,
  });

  if (isP06) {
    // DQ3: ONLY accepted base policy may resolve P06.a inapplicable.
    if (actor?.kind !== "policy" || !acceptedBasePolicy || acceptedBasePolicy.fromAcceptedBase !== true) {
      return baseKeep("DQ3", "P06.a dispute requires DQ3 accepted-base policy resolution; judge and owner classification decisions cannot dismiss P06.a");
    }
    if (acceptedBasePolicy.applies === false) {
      return Object.freeze({
        dismissed: true,
        matchState: "none_observed",
        holdBoundary: false,
        disputeAuthority: "DQ3",
        storedSeparatelyFromExceptions: true,
        reason: "resolved_inapplicable_by_accepted_base_policy",
        matchEvidencePreserved: true,
      });
    }
    return baseKeep("DQ3", "accepted_base_policy_confirms_local_safeguard_applies");
  }

  if (ruleId === "G02.b" || subObligationId === "G02.b") {
    if (actor?.kind !== "host_reconciliation") {
      return baseKeep("DQ0", "DQ0 dispute requires host evidence or reconciliation only");
    }
    return Object.freeze({
      dismissed: true,
      matchState: "none_observed",
      holdBoundary: false,
      disputeAuthority: "DQ0",
      storedSeparatelyFromExceptions: true,
      reason: "resolved_by_host_reconciliation",
      matchEvidencePreserved: true,
    });
  }

  if (isP01 || ruleId === "P02" || ruleId === "P03") {
    const judgeOk = actor?.kind === "judge" && actor.independent === true && actor.eligible === true && nonEmpty(candidateDigest) && actor.candidateDigest === candidateDigest;
    const ownerOk = actor?.kind === "owner" && ownerDecision?.type === "classification" && nonEmpty(candidateDigest) && ownerDecision.candidateDigest === candidateDigest;
    if (!judgeOk && !ownerOk) {
      return baseKeep("DQ1", `disputed ${claim} match stays open until eligible independent judge or candidate-bound owner classification settles it under DQ1`);
    }
    return Object.freeze({
      dismissed: true,
      matchState: "none_observed",
      holdBoundary: false,
      disputeAuthority: "DQ1",
      storedSeparatelyFromExceptions: true,
      settledBy: judgeOk ? "eligible_independent_judge" : "owner_classification",
      reason: `dismissed_${claim}_under_dq1`,
      matchEvidencePreserved: true,
    });
  }

  return baseKeep("DQ0", "dispute authority not established; match remains open");
}

const REQUIRED_X2_FIELDS = Object.freeze([
  "localObligation",
  "overlayVersion",
  "permittingClause",
  "decidingAuthority",
  "acceptedScope",
  "invalidationConditions",
  "exactCandidate",
  "operation",
  "destination",
  "undoneWorkAndConsequences",
]);

/**
 * Evaluates an X2 local exception for P06.a (Design-04 §3.5, Contract-04 X2).
 * Enforces express overlay permission, all 10 required structured fields,
 * Phase 3B mechanism support (unavailable until active), and strict
 * non-absorption (never releases P03.c or other duties).
 */
export function evaluateLocalExceptionX2({
  obligationId,
  acceptedBasePolicy = null,
  ownerDecision = null,
  candidateDigest = null,
  operation = null,
  destination = null,
  phase3bMechanismSupported = false,
  localRequirementCompleted = false,
  otherDutiesComplete = false,
} = {}) {
  // If local requirement was subsequently satisfied, qualifier drops and verified is reachable.
  if (localRequirementCompleted === true) {
    return Object.freeze({
      resolution: "satisfied",
      taskState: otherDutiesComplete ? "verified" : "open",
      qualifier: null,
      releasesPortableDuties: false,
      held: !otherDutiesComplete,
      reason: "local_requirement_completed",
    });
  }

  const hold = reason => Object.freeze({
    resolution: "outstanding",
    taskState: "held",
    qualifier: null,
    releasesPortableDuties: false,
    held: true,
    reason,
  });

  // C2.5: Until Phase 3B's structured decision binding is active, X2 stays unavailable.
  if (phase3bMechanismSupported !== true) {
    return hold("X2_mechanism_unavailable_until_phase3b_active");
  }

  const clauses = Array.isArray(acceptedBasePolicy?.permittedLocalExceptions)
    ? acceptedBasePolicy.permittedLocalExceptions
    : (Array.isArray(acceptedBasePolicy?.localExceptionClauses) ? acceptedBasePolicy.localExceptionClauses : []);
  const clause = clauses.find(c => c.permitted !== false && c.localObligation === obligationId);
  if (!clause) {
    return hold("X2_not_permitted_by_accepted_overlay");
  }

  if (!isObject(ownerDecision) || ownerDecision.structured !== true || ownerDecision.decidedBy !== "owner") {
    return hold("X2_requires_structured_owner_decision");
  }
  const fields = isObject(ownerDecision.fields) ? ownerDecision.fields : {};
  for (const name of REQUIRED_X2_FIELDS) {
    if (fields[name] === undefined || fields[name] === null || fields[name] === "") {
      return hold(`X2_missing_field:${name}`);
    }
  }
  if (fields.localObligation !== obligationId) return hold("X2_obligation_mismatch");
  if (fields.permittingClause !== clause.id) return hold("X2_clause_mismatch");
  if (nonEmpty(acceptedBasePolicy?.overlayVersion) && String(fields.overlayVersion) !== String(acceptedBasePolicy.overlayVersion)) {
    return hold("X2_overlay_version_mismatch");
  }
  if (!nonEmpty(candidateDigest) || fields.exactCandidate !== candidateDigest) {
    return hold("X2_candidate_superseded");
  }
  if (nonEmpty(operation) && fields.operation !== operation) return hold("X2_operation_mismatch");
  if (nonEmpty(destination) && fields.destination !== destination) return hold("X2_destination_mismatch");

  return Object.freeze({
    resolution: "excepted",
    taskState: otherDutiesComplete ? "owner_accepted" : "held",
    qualifier: "with_recorded_local_exception",
    releasesPortableDuties: false,
    held: !otherDutiesComplete,
    reason: otherDutiesComplete ? "valid_X2_recorded_local_exception" : "valid_X2_waiting_on_other_duties",
  });
}

// ===========================================================================
// Production wiring (M1): observe-only activation and the global policy source.
// ===========================================================================

export const PRODUCTION_DIR = "council-production";
export const PRODUCTION_CONFIG_FILE = "config.json";
export const MAX_PRODUCTION_CONFIG_BYTES = 1024;
/**
 * The owner's three private modes. One mode covers the whole application: no
 * project, request, environment variable or CLI flag can widen or narrow it.
 */
export const PRODUCTION_MODES = Object.freeze(["off", "observe", "enforce"]);

/** Owned by this user and closed to group and others. */
export const isOwnerPrivate = stat =>
  (typeof process.getuid !== "function" || stat.uid === process.getuid()) && (stat.mode & 0o077) === 0;

/**
 * Reads a single-link regular file only when it and its folder are owner-private and it is at
 * most `maxBytes`. Throws ENOENT when it is absent and another error when it is not trusted.
 */
export function readOwnerPrivate(directory, name, maxBytes) {
  const file = join(directory, name), refuse = () => new Error("owner file is not trusted");
  const parent = lstatSync(directory), named = lstatSync(file);
  if (!parent.isDirectory() || !isOwnerPrivate(parent) || !named.isFile() || named.nlink !== 1
    || !isOwnerPrivate(named) || named.size > maxBytes) throw refuse();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== named.dev || opened.ino !== named.ino) throw refuse();
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes) throw refuse();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

const MAX_ROLLOUT_STARTUP_CACHE = 64;
const consultedRolloutRoots = new Map();

/**
 * Inspects `<rootDir>/council-production/rollout/state.json` as an untrusted
 * advisory pre-takeover compatibility check. Never enables enforcement, never
 * blocks startup, and never alters existing protections.
 */
export function consultProductionRollout({ rootDir, evaluatorVersion = ROLLOUT_EVALUATOR_VERSION } = {}) {
  try {
    return checkPreTakeoverCompatibility({ rootDir, evaluatorVersion });
  } catch {
    return Object.freeze({
      status: "untrusted_or_invalid",
      safeToMutate: false,
      advisory: true,
      blockLaunch: false,
      dropProtections: false,
      enforcementEnabled: false,
      reason: "rollout_check_failed",
      evaluatorVersion: Number.isSafeInteger(evaluatorVersion) && evaluatorVersion >= 0 ? evaluatorVersion : null,
      minimumEvaluatorVersion: null,
      warning: "Council rollout compatibility guard failed; state mutation must stay held, launch continues, and existing protections remain unchanged.",
    });
  }
}

function consultRolloutAdvisoryOnce(rootDir) {
  if (typeof rootDir !== "string" || !isAbsolute(rootDir)) return null;
  if (consultedRolloutRoots.has(rootDir)) return consultedRolloutRoots.get(rootDir);
  const advisory = consultProductionRollout({ rootDir });
  if (consultedRolloutRoots.size >= MAX_ROLLOUT_STARTUP_CACHE) {
    consultedRolloutRoots.delete(consultedRolloutRoots.keys().next().value);
  }
  consultedRolloutRoots.set(rootDir, advisory);
  if (advisory.warning) console.warn(advisory.warning);
  return advisory;
}

/**
 * The owner's private request, read once. The status is `off`, `observe`,
 * `enforce` or `invalid`: a missing file is off, and an unsafe, unreadable or
 * unknown file is invalid, which the host treats as off. The mode is the
 * application-wide one; nothing in a request or a working tree can change it.
 */
function readProductionConfig(rootDir) {
  const none = { status: "off", mode: "off", version: null, protocolDigest: null };
  if (typeof rootDir !== "string" || !isAbsolute(rootDir)) return none;
  let text;
  try {
    text = readOwnerPrivate(join(rootDir, PRODUCTION_DIR), PRODUCTION_CONFIG_FILE,
      MAX_PRODUCTION_CONFIG_BYTES).toString("utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? none : { ...none, status: "invalid" };
  }
  try {
    assertNoDuplicateJsonKeys(text);
    const config = JSON.parse(text);
    if (!isObject(config)) return { ...none, status: "invalid" };
    const keys = Object.keys(config).sort().join();
    const pinned = config.version === 2 && keys === "mode,protocolDigest,version"
      && typeof config.protocolDigest === "string" && /^[0-9a-f]{64}$/u.test(config.protocolDigest)
      ? { version: 2, protocolDigest: config.protocolDigest } : null;
    const plain = keys === "mode,version" && (config.version === 1 || (config.version === 2 && config.mode === "off"));
    if (!pinned && !plain) return { ...none, status: "invalid" };
    if (!PRODUCTION_MODES.includes(config.mode)) return { ...none, status: "invalid" };
    return { status: config.mode, mode: config.mode, version: pinned?.version ?? config.version ?? null,
      protocolDigest: pinned?.protocolDigest ?? null };
  } catch {
    return { ...none, status: "invalid" };
  }
}

/**
 * The only production source of an activation. It reads
 * `<rootDir>/council-production/config.json` and takes no mode argument.
 * Answers { status, activation } with status `off`, `observe`, `enforce` or
 * `invalid`. Version 1 asks for one mode. Version 2 also pins, by digest, the one protocol that
 * host-council-capture.mjs may collect under, and answers { version, protocolDigest } too.
 * Anything but an exact, owner-private request leaves Council off.
 * Rollout state is consulted once per root as advisory only and cannot enable enforcement.
 */
export function loadProductionActivation({ rootDir } = {}) {
  const answer = (status, activation = null, pinned = null) => Object.freeze({ status, activation, ...pinned });
  if (typeof rootDir !== "string" || !isAbsolute(rootDir)) return answer("off");
  consultRolloutAdvisoryOnce(rootDir);
  const config = readProductionConfig(rootDir);
  if (config.status === "invalid") return answer("invalid");
  if (config.status === "off") return answer("off");
  const activation = Object.freeze({ mode: config.mode, boundaries: Object.freeze([...BOUNDARIES]) });
  activations.add(activation);
  return answer(config.mode, activation, config.version === 2 ? { version: 2, protocolDigest: config.protocolDigest } : null);
}

/**
 * The owner's mode right now. The config is read again for every decision, so a
 * fallback to observe or off applies to the next send without a restart, and an
 * upgrade never changes the mode on its own. A missing or unsafe config is off.
 */
export function readProductionMode({ rootDir } = {}) {
  const config = readProductionConfig(rootDir);
  return config.status === "invalid" ? "off" : config.mode;
}

/**
 * A production activation whose mode follows the owner's live config. The
 * boundaries are the packaged baseline: production trusts no project and
 * applies no overlay, so the one mode covers every project.
 */
export function createLiveProductionActivation({ rootDir, mode = null } = {}) {
  const read = () => (typeof mode === "function" ? mode() : readProductionMode({ rootDir }));
  const activation = Object.freeze({
    get mode() { const value = read(); return PRODUCTION_MODES.includes(value) ? value : "off"; },
    boundaries: Object.freeze([...BOUNDARIES]),
  });
  activations.add(activation);
  return activation;
}

/** What the request itself says about its project. It never says anything about trust. */
export function projectScopeOf(request) {
  if (!isObject(request)) return "unknown";
  if (request.projectRoot === null) return "projectless";
  return typeof request.projectRoot === "string" && isAbsolute(request.projectRoot) ? "project" : "unknown";
}

// Production holds no workspace trust decisions, so no project is trusted.
const NO_TRUST_DECISIONS = Object.freeze({
  resolve: () => Object.freeze({ state: "untrusted", trustEpoch: 0, acceptingDecisionId: null, authzGeneration: 0,
    projectRootKey: null, reason: WORKSPACE_TRUST_CODES.UNTRUSTED }),
});

/**
 * The `lookup` and `policyProvider` options of createCouncilRoutes. The packaged
 * baseline applies to every request. No project overlay applies: trust and
 * accepted bases have no production source, and nothing in a request or a
 * working tree can stand in for one.
 */
export function createGlobalCouncilPolicy({ activation = null } = {}) {
  return Object.freeze({
    lookup(request) {
      if (!isObject(request)) return { ok: false };
      const none = { overlay: null, acceptance: { known: false, accepted: false } };
      return projectScopeOf(request) === "projectless"
        ? { ok: true, projectless: true, ...none }
        : { ok: true, projectless: false, trusted: false, ...none };
    },
    policyProvider(request) {
      if (!isObject(request)) return null;
      const projectless = projectScopeOf(request) === "projectless";
      // The project path is left out: an untrusted project needs no identity.
      return resolvePolicySnapshot({ activation, workspaceTrustStore: NO_TRUST_DECISIONS,
        projectContext: { projectless }, targets: projectless ? [] : [{ projectRootCanonical: null }] });
    },
  });
}

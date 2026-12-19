// Contract C8 version, migration and rollback compatibility checks for Phase 6
// (Design-04 §3.1 `M01`–`M06`, §3.2, §4.2).
//
// Every check is fail-closed and side-effect free: it reads a caller-supplied
// context and returns a decision. It never contacts a provider, never mutates
// durable state and never invents a predecessor record. An absent or
// unrecognised input is `not_evaluable`, never `compatible`.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { digestOf } from "./host-candidate-observation.mjs";
import { createRevisionLog } from "./host-owner-decisions.mjs";

export const CLIENT_VERSIONS = Object.freeze({ legacy: 3, current: 4 });
export const COMPATIBILITY_COMBINATIONS = Object.freeze(["M01", "M02", "M03", "M04", "M05", "M06"]);
export const COMPATIBILITY_OUTCOMES = Object.freeze(["compatible", "hold", "not_evaluable"]);
export const MIGRATION_STAGES = Object.freeze(["fenced", "watermarked", "reconciled", "revalidated"]);

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = value => Number.isInteger(value) && value >= 0;
const nonEmpty = value => typeof value === "string" && value.trim().length > 0;
const sha256 = text => createHash("sha256").update(typeof text === "string" ? text : "").digest("hex");
const failure = (code, extra = {}) => ({ ok: false, code, ...extra });

// Opaque, non-sensitive identity for a durable record. Raw paths, prompts and
// session identifiers never enter a compatibility decision or its evidence.
export function compatRecordKey(...parts) {
  return sha256(parts.map(part => (typeof part === "string" ? part : JSON.stringify(part ?? null))).join("\u0000")).slice(0, 32);
}

export function classifyClientVersion(version) {
  if (!Number.isInteger(version) || version < CLIENT_VERSIONS.legacy) {
    return { version: null, legacy: false, supported: false, reason: "C8.unsupported_client_version" };
  }
  return { version, legacy: version < CLIENT_VERSIONS.current, supported: true, reason: null };
}

// `M05`: when lineages merge, the remaining shared allowance is the LOWEST
// remaining allowance among the inherited responsibilities governing the shared
// decision. Independently established allowance applies only to a proven
// separate scope, so a caller must pass only the inherited responsibilities.
export function mergedCritiqueAllowance(inherited) {
  if (!Array.isArray(inherited) || inherited.length === 0) {
    return { result: "not_evaluable", remaining: null, code: "C8.no_inherited_responsibility", basis: "C8.no_inherited_responsibility" };
  }
  const rows = [];
  for (const entry of inherited) {
    if (!isObject(entry) || !nonEmpty(entry.responsibilityId) || !isCount(entry.consumedRounds) || !isCount(entry.roundLimitEffective)) {
      return { result: "not_evaluable", remaining: null, code: "C8.incomplete_inherited_accounting", basis: "C8.incomplete_inherited_accounting" };
    }
    rows.push({ responsibilityId: entry.responsibilityId, remaining: entry.roundLimitEffective - entry.consumedRounds });
  }
  const lowest = rows.reduce((best, row) => (row.remaining < best.remaining ? row : best), rows[0]);
  return {
    result: "compatible",
    remaining: Math.max(0, lowest.remaining),
    basis: "C8.lowest_inherited_allowance",
    governingResponsibility: compatRecordKey(lowest.responsibilityId),
  };
}

// `M03`: fence old admissions and writers BEFORE establishing the migration
// watermark, then preserve durable evidence and reconcile uncertain survivors
// fail-closed. A watermark written before the fence is not a safe migration.
export function checkMigrationFence(state) {
  if (!isObject(state)) return { result: "not_evaluable", code: "C8.migration_state_absent" };
  const { fencedAt, watermarkAt, preservedEvidence, uncertainSurvivors } = state;
  if (typeof fencedAt !== "number" || typeof watermarkAt !== "number") {
    return { result: "not_evaluable", code: "C8.migration_watermark_absent" };
  }
  if (watermarkAt < fencedAt) return { result: "hold", code: "C8.migration_unfenced_watermark" };
  if (!Array.isArray(preservedEvidence) || preservedEvidence.length === 0) {
    return { result: "hold", code: "C8.migration_evidence_not_preserved" };
  }
  if (!Array.isArray(uncertainSurvivors)) return { result: "not_evaluable", code: "C8.migration_survivors_absent" };
  const held = uncertainSurvivors.filter(entry => isObject(entry) && entry.outcome === "uncertain");
  return {
    result: held.length > 0 ? "hold" : "compatible",
    code: held.length > 0 ? "G04.a:uncertain" : "C8.migration_reconciled",
    held: held.map(entry => compatRecordKey(entry.recordId ?? entry.deliveryId ?? "survivor")),
  };
}

// `M06`: a rollback build must be able to represent every durable transition.
// Anything it cannot represent is held, never deleted, truncated or downgraded.
export function checkRollbackSafety(state) {
  if (!isObject(state)) return { result: "not_evaluable", code: "C8.rollback_state_absent" };
  const { durableState, evaluatorVersion, minSafeEvaluatorVersion, unrepresentableTransitions } = state;
  if (!isObject(durableState) || !Number.isInteger(evaluatorVersion) || !Number.isInteger(minSafeEvaluatorVersion)) {
    return { result: "not_evaluable", code: "C8.rollback_identity_absent" };
  }
  if (evaluatorVersion < minSafeEvaluatorVersion) return { result: "hold", code: "C8.rollback_below_min_safe_version" };
  if (!Array.isArray(unrepresentableTransitions)) return { result: "not_evaluable", code: "C8.rollback_transitions_absent" };
  if (unrepresentableTransitions.length > 0) {
    return {
      result: "hold",
      code: "C8.rollback_unrepresentable_transition",
      held: unrepresentableTransitions.map(entry => compatRecordKey(typeof entry === "string" ? entry : entry?.transitionId ?? "transition")),
    };
  }
  return { result: "compatible", code: "C8.rollback_representable" };
}

// `M02`: an upgraded client queries the host capability declaration before
// relying on any protection. Absent declarations report `unqualified` /
// `unsupported`; the client never claims enforcement it cannot verify.
export function checkCapabilityDeclaration(declaration) {
  if (!isObject(declaration)) return { result: "not_evaluable", code: "C5.3:absent", qualified: false };
  const declared = declaration.boundaries;
  // An empty map declares no boundary, so it is absent support, never "all qualified".
  if (!isObject(declared) || Object.keys(declared).length === 0) return { result: "not_evaluable", code: "C5.3:absent", qualified: false };
  const unqualified = Object.entries(declared)
    .filter(([, entry]) => !isObject(entry) || entry.mode !== "enforce" || entry.qualified !== true)
    .map(([boundary]) => boundary)
    .sort();
  return {
    result: unqualified.length > 0 ? "hold" : "compatible",
    code: unqualified.length > 0 ? "C5.3:unqualified" : "C5.3:qualified",
    qualified: unqualified.length === 0,
    unqualified,
  };
}

// `M01`: an existing client and an upgraded host. Missing activation fields or
// logical intent never mean "no duties"; the host derives portable duties and
// holds only what it cannot bind or revalidate.
export function checkLegacyClientAdaptation(context) {
  if (!isObject(context)) return { result: "not_evaluable", code: "C8.legacy_context_absent" };
  const version = classifyClientVersion(context.clientVersion);
  if (!version.supported) return { result: "not_evaluable", code: version.reason };
  if (!version.legacy) return { result: "compatible", code: "C8.current_client" };
  const holds = [];
  if (context.logicalIntentBound !== true) {
    holds.push(context.intentBindingSupported === true ? "G04.a:uncertain" : "G04.a:unsupported");
  }
  if (context.grantReestablished !== true) holds.push("G01.a:missing");
  if (context.sensitivity === undefined) holds.push("G02.a:unclassified");
  return {
    result: holds.length > 0 ? "hold" : "compatible",
    code: holds[0] ?? "C8.legacy_adapted",
    holds: [...new Set(holds)],
    derivedDuties: Array.isArray(context.derivedDuties) ? context.derivedDuties.length : 0,
  };
}

// `M04`: older project customization is preserved without silent rewriting.
// Brief conflicts are surfaced, never resolved by overwriting project text.
export function checkProjectCustomization(context) {
  if (!isObject(context)) return { result: "not_evaluable", code: "C8.customization_context_absent" };
  if (context.projectBriefPreserved !== true) return { result: "hold", code: "C8.project_brief_overwritten" };
  const conflicts = Array.isArray(context.conflicts) ? context.conflicts : [];
  return {
    result: "compatible",
    code: conflicts.length > 0 ? "C8.brief_conflicts_reported" : "C8.customization_preserved",
    conflicts: conflicts.length,
    overlaySuggestions: Array.isArray(context.overlaySuggestions) ? context.overlaySuggestions.length : 0,
  };
}

const CHECKS = Object.freeze({
  M01: checkLegacyClientAdaptation,
  M02: checkCapabilityDeclaration,
  M03: checkMigrationFence,
  M04: checkProjectCustomization,
  M05: mergedCritiqueAllowance,
  M06: checkRollbackSafety,
});

// Single entry point for the integrated `6.1` compatibility suite. An unknown
// combination or a check that cannot decide is `not_evaluable`, never a pass.
export function evaluateCompatibility(combination, context) {
  if (typeof combination !== "string" || !COMPATIBILITY_COMBINATIONS.includes(combination)) {
    return { combination: null, result: "not_evaluable", code: "C8.unknown_combination" };
  }
  const outcome = CHECKS[combination](context);
  const result = COMPATIBILITY_OUTCOMES.includes(outcome?.result) ? outcome.result : "not_evaluable";
  return { combination, result, code: outcome?.code ?? "C8.not_evaluable", ...outcome };
}

// `M05` reservation gate: refuse only when established consumption proves the
// request would exceed the effective limit. Ambiguous history holds instead.
export function reserveCritiqueRound({ remaining, requested = 1 }) {
  if (!isCount(remaining) || !isCount(requested)) return { result: "not_evaluable", code: "S01.b:uncertain" };
  if (requested <= 0) return { result: "not_evaluable", code: "S01.b:uncertain" };
  if (requested > remaining) return { result: "hold", code: "S01.b:prohibited" };
  return { result: "compatible", code: "S01.b:reserved", remaining: remaining - requested };
}

// ---------------------------------------------------------------------------
// Durable, reversible migration and restart recovery (`M03`, `M06`, `C8.3`).
//
// The classifiers above decide; this journal executes. Every transition is an
// append-only, digest-chained revision, so an interrupted migration is
// recoverable after a restart and a rollback never deletes, truncates or
// downgrades recorded evidence.
// ---------------------------------------------------------------------------

export const MIGRATION_STATES = Object.freeze(["planned", "fenced", "watermarked", "stepped", "applied", "verified", "rolling_back", "rolled_back"]);
export const MIGRATION_ACTIONS = Object.freeze(["none", "resume", "apply", "verify", "rollback"]);

const MIGRATION_TRANSITIONS = Object.freeze({
  planned: ["fenced", "rolling_back"],
  fenced: ["watermarked", "rolling_back"],
  watermarked: ["stepped", "rolling_back"],
  stepped: ["stepped", "applied", "rolling_back"],
  applied: ["verified", "rolling_back"],
  rolling_back: ["rolled_back"],
  verified: [],
  rolled_back: [],
});

const MIGRATION_TERMINAL = new Set(["verified", "rolled_back"]);
const REVISION_FILE = /^\d{8}\.json$/u;
const PLAN_FOLDER = /^[0-9a-f]{64}$/u;
const corruptJournal = () => Object.assign(new Error("the migration journal is not intact"), { code: "C8.migration_journal_corrupt" });
const journalFailure = error => {
  if (error?.code !== "C8.migration_journal_corrupt") throw error;
  return failure(error.code);
};
const samePlan = (plan, requested) =>
  ["fromVersion", "toVersion", "evaluatorVersion", "minSafeEvaluatorVersion"].every(field => plan[field] === requested[field])
  && plan.stepIds.length === requested.stepIds.length && plan.stepIds.every((stepId, index) => stepId === requested.stepIds[index]);

export function createMigrationJournal({ root, clock = Date.now } = {}) {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new TypeError("a migration journal needs an absolute root");
  const log = createRevisionLog(root);

  // The revision log's `load` checks only the latest file. A migration decides
  // what to replay or undo from its history, so every revision `1..N` and each
  // `previous` link is verified before any of it is trusted. A folder with no
  // revision is a write that never landed.
  async function verified(folder) {
    const directory = path.join(root, folder);
    let names, latest = null;
    try { names = await readdir(directory); } catch (error) { if (error.code === "ENOENT") return null; throw corruptJournal(); }
    try {
      for (const [index, file] of names.filter(name => REVISION_FILE.test(name)).sort().entries()) {
        const { digest, ...body } = JSON.parse(await readFile(path.join(directory, file), "utf8"));
        const intact = Number(file.slice(0, 8)) === index + 1 && body.revision === index + 1
          && body.previous === (latest?.digest ?? null) && body.key === folder && digest === digestOf(body)
          && nonEmpty(body.planId) && digestOf(body.planId) === folder;
        if (!intact) throw corruptJournal();
        latest = { ...body, digest };
      }
    } catch { throw corruptJournal(); }
    return latest;
  }

  const read = planId => verified(digestOf(planId));

  async function write(planId, previous, fields) {
    const saved = await log.append(planId, previous, { schema: 1, planId, ...fields }, clock());
    return saved ? { planId, ...saved } : null;
  }

  // The revision log keys its folders by a digest, so a plan id is read back
  // from each verified record. One unreadable plan fails the whole listing:
  // skipping it would report an interrupted migration as none at all.
  async function list() {
    let names;
    try { names = await readdir(root); } catch (error) { if (error.code === "ENOENT") return []; throw corruptJournal(); }
    const plans = [];
    for (const name of names.filter(entry => PLAN_FOLDER.test(entry)).sort()) {
      const plan = await verified(name);
      if (plan) plans.push(plan);
    }
    return plans;
  }

  // The revision log owns its envelope fields. A transition carries the plan's
  // own fields forward, so a fenced or watermarked record still describes the
  // migration it belongs to and a rollback keeps its reason.
  const LOG_FIELDS = new Set(["schema", "key", "revision", "previous", "at", "digest", "planId"]);
  const payloadOf = plan => Object.fromEntries(Object.entries(plan).filter(([key]) => !LOG_FIELDS.has(key)));

  async function transition(planId, to, extra = {}) {
    const plan = await read(planId);
    if (!plan) return failure("C8.migration_plan_absent");
    if (plan.state === to) return { ok: true, plan, unchanged: true };
    if (!MIGRATION_TRANSITIONS[plan.state]?.includes(to)) return failure("C8.migration_transition_refused", { from: plan.state, to });
    const next = await write(planId, plan, { ...payloadOf(plan), state: to, ...extra });
    if (!next) return failure("C8.migration_write_conflict");
    return { ok: true, plan: next };
  }

  const operations = {
    async begin({ planId, fromVersion, toVersion, stepIds, evaluatorVersion, minSafeEvaluatorVersion }) {
      if (!nonEmpty(planId)) return failure("C8.migration_plan_invalid");
      if (!Number.isInteger(fromVersion) || !Number.isInteger(toVersion) || toVersion <= fromVersion) return failure("C8.migration_versions_invalid");
      if (!Array.isArray(stepIds) || stepIds.length === 0 || !stepIds.every(nonEmpty)) return failure("C8.migration_steps_invalid");
      if (!Number.isInteger(evaluatorVersion) || !Number.isInteger(minSafeEvaluatorVersion)) return failure("C8.migration_identity_absent");
      if (evaluatorVersion < minSafeEvaluatorVersion) return failure("C8.rollback_below_min_safe_version");
      const existing = await read(planId);
      if (existing) {
        const requested = { fromVersion, toVersion, stepIds, evaluatorVersion, minSafeEvaluatorVersion };
        if (!samePlan(existing, requested)) return failure("C8.migration_plan_conflict");
        if (MIGRATION_TERMINAL.has(existing.state)) return failure("C8.migration_plan_terminal", { state: existing.state });
        return { ok: true, plan: existing, reused: true };
      }
      const plan = await write(planId, null, {
        state: "planned", fromVersion, toVersion, stepIds: [...stepIds], completedSteps: [],
        evaluatorVersion, minSafeEvaluatorVersion, reversible: true, startedAt: clock(),
      });
      if (!plan) return failure("C8.migration_journal_conflict");
      return { ok: true, plan };
    },

    fence: planId => transition(planId, "fenced", { fencedAt: clock() }),
    watermark: planId => transition(planId, "watermarked", { watermarkedAt: clock() }),

    async step(planId, stepId) {
      const plan = await read(planId);
      if (!plan) return failure("C8.migration_plan_absent");
      if (!nonEmpty(stepId) || !plan.stepIds.includes(stepId)) return failure("C8.migration_step_unknown");
      if (plan.completedSteps.includes(stepId)) return { ok: true, plan, unchanged: true };
      if (!["watermarked", "stepped"].includes(plan.state)) return failure("C8.migration_step_before_watermark", { from: plan.state });
      const next = await write(planId, plan, {
        ...payloadOf(plan), state: "stepped", completedSteps: [...plan.completedSteps, stepId],
      });
      if (!next) return failure("C8.migration_write_conflict");
      return { ok: true, plan: next };
    },

    async apply(planId) {
      const plan = await read(planId);
      if (!plan) return failure("C8.migration_plan_absent");
      const remainingSteps = plan.stepIds.filter(stepId => !plan.completedSteps.includes(stepId));
      if (remainingSteps.length > 0) return failure("C8.migration_steps_incomplete", { remainingSteps });
      return transition(planId, "applied", { appliedAt: clock() });
    },

    verify: planId => transition(planId, "verified", { verifiedAt: clock() }),

    async rollback(planId, reason) {
      const plan = await read(planId);
      if (!plan) return failure("C8.migration_plan_absent");
      if (plan.state === "rolled_back") return { ok: true, plan, unchanged: true };
      if (MIGRATION_TERMINAL.has(plan.state)) return failure("C8.migration_rollback_refused", { from: plan.state });
      const rolling = plan.state === "rolling_back" ? { ok: true, plan } : await transition(planId, "rolling_back", { rollbackReason: reason ?? null, rollingBackAt: clock() });
      if (!rolling.ok) return rolling;
      return transition(planId, "rolled_back", { rolledBackAt: clock() });
    },

    async status(planId) {
      const plan = await read(planId);
      return plan ? { ok: true, plan } : failure("C8.migration_plan_absent");
    },

    async recover() {
      const plans = [];
      for (const plan of await list()) {
        const { planId } = plan;
        const remainingSteps = plan.stepIds.filter(stepId => !plan.completedSteps.includes(stepId));
        let action = "none";
        if (plan.state === "applied") action = "verify";
        else if (plan.state === "stepped") action = remainingSteps.length > 0 ? "resume" : "apply";
        else if (plan.state === "rolling_back") action = "rollback";
        else if (!MIGRATION_TERMINAL.has(plan.state)) action = "rollback";
        plans.push({ planId, state: plan.state, action, remainingSteps, reversible: plan.reversible === true });
      }
      return { ok: true, plans, interrupted: plans.filter(entry => entry.action !== "none").length };
    },
  };
  return Object.freeze(Object.fromEntries(Object.entries(operations)
    .map(([name, operation]) => [name, async (...args) => operation(...args).catch(journalFailure)])));
}

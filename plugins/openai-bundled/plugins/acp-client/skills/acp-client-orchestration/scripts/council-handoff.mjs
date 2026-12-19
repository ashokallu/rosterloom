#!/usr/bin/env node
// Offline bootstrap, handoff and judge-packet checks. No provider calls, grant
// creation, admission, budget reservation or runtime effects. A passing result
// still requires Main to refresh live authority before acting.
"use strict";

import * as adapters from "./council-adapters.mjs";
import * as obligations from "./council-obligations.mjs";
import * as judgment from "./council-judgment.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { AGENT_KINDS, ROLE_NAMES, ROLES, loadCouncilDirectory } from "./council-config.mjs";
import { writerHandoff } from "./council-continuity.mjs";
import { PHASE_ROUTES } from "./council-round.mjs";

export const BOOTSTRAP_SCHEMA = "council-bootstrap/1";
export const HANDOFF_SCHEMA = "council-handoff/1";
export const BUDGET_SCHEMA = "council-budget/1";
export const JUDGE_PACKET_SCHEMA = "council-judge-packet/1";
export const EVIDENCE_BOUNDARY = "offline check; refresh live grant, runtime readiness, artifact and effect authority before acting";
export const NOMINATION_ONLY_RULE = "Nominations name a next role and questions only. They do not dispatch, grant, admit, or authorize effects.";
export const COST_CLASSES = Object.freeze(["economy", "standard", "premium", "unknown"]);
export const HANDOFF_STATUSES = Object.freeze(["complete", "blocked", "needs-input"]);
export const EFFECT_NAMES = Object.freeze(["read", "write"]);
export const JUDGE_ROLES = Object.freeze(["critic", "code-reviewer"]);
export const ARTIFACT_PROOF_FILE = "file-verified";
export const ARTIFACT_PROOF_CALLER = "caller-asserted";
export const MAX_ENVELOPE_UTF8_BYTES = 2000;
export const DEFAULT_OUTPUT_BYTE_CAP = 12000;
export const MAX_JSON_INPUT_BYTES = 64 * 1024;
export const MAX_ARTIFACT_REFS = 32;
export const MAX_QUESTIONS = 8;
export const MAX_QUESTION_CHARS = 500;
export const MAX_BOOTSTRAP_LIST = 16;
export const MAX_BOOTSTRAP_TEXT_CHARS = 500;
export const MAX_QUESTION_TEXT_CHARS = 2000;
export const MAX_CANDIDATE_TUPLES = 32;
export const MAX_JUDGE_LIST = 32;
export const MAX_JUDGE_TEXT_CHARS = 2000;
export const MAX_OWNED_PATHS = 64;

export const ARTIFACT_REF_FIELDS = Object.freeze(["id", "sha256", "bytes"]);
export const TUPLE_FIELDS = Object.freeze(["agent", "model", "reasoning-effort"]);
export const CANDIDATE_TUPLE_FIELDS = Object.freeze(["role", "tuple"]);
export const BOOTSTRAP_FIELDS = Object.freeze([
  "schema", "taskId", "phaseId", "sourceRevision", "lineageId", "acceptedInputs",
  "question", "acceptance", "stopRules", "candidateTuples", "effects", "ownedPaths",
]);
export const HANDOFF_FIELDS = Object.freeze([
  "schema", "phaseId", "sourceRevision", "artifact", "inputs", "status", "nextRequest",
]);
export const NEXT_REQUEST_FIELDS = Object.freeze([
  "role", "preferredTuple", "fallbackTuple", "questions", "requestedCalls",
  "requestedWidth", "costClass", "budgetId", "outputByteCap",
]);
export const BUDGET_FIELDS = Object.freeze([
  "schema", "budgetId", "remainingCalls", "maxWidth", "allowedCostClasses",
  "maxOutputBytes", "deadline",
]);
export const JUDGE_FIELDS = Object.freeze([
  "schema", "judgeRole", "phase", "scope", "acceptance", "mandatoryChecks",
  "artifact", "sourceRevision", "producerEnvelope",
]);
export const CHECK_OPTS_FIELDS = Object.freeze(["artifactFile", "grant", "nowMs"]);
export const SCHEMA_FIELDS = Object.freeze({
  artifactRef: ARTIFACT_REF_FIELDS,
  tuple: TUPLE_FIELDS,
  candidateTuple: CANDIDATE_TUPLE_FIELDS,
  bootstrap: BOOTSTRAP_FIELDS,
  handoff: HANDOFF_FIELDS,
  nextRequest: NEXT_REQUEST_FIELDS,
  budget: BUDGET_FIELDS,
  judge: JUDGE_FIELDS,
  checkOpts: CHECK_OPTS_FIELDS,
});

const SHA256 = /^[0-9a-f]{64}$/;
const DEADLINE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value) => typeof value === "string" && value.length > 0;

export function roleFamily(role) {
  if (role === "critic" || role === "code-reviewer") return role;
  if (ROLE_NAMES.includes(role)) return "producer";
  return null;
}

function finish(schema, errors, warnings, extra = {}) {
  return {
    ...extra,
    ok: errors.length === 0,
    schema,
    dispatchAuthorized: false,
    dispatchBlocked: errors.length > 0,
    evidenceBoundary: EVIDENCE_BOUNDARY,
    errors: errors.slice(),
    warnings: warnings.slice(),
  };
}

function rejectUnknown(value, allowed, label, errors) {
  if (!isObject(value)) {
    errors.push(`${label} must be an object`);
    return false;
  }
  let known = true;
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      errors.push(`${label}: unknown field ${JSON.stringify(key)}`);
      known = false;
    }
  }
  return known;
}

function requireFields(value, fields, label, errors) {
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) errors.push(`${label}: missing ${JSON.stringify(field)}`);
  }
}

function configFailure(config) {
  if (isObject(config) && config.ok === true && isObject(config.roles)) return [];
  const details = Array.isArray(config?.errors) && config.errors.length
    ? config.errors
    : ["config must be a valid loaded council directory"];
  return details.map((error) => `config: ${error}`);
}

function validateStringList(value, label, errors, { minItems, maxItems, maxChars }) {
  if (!Array.isArray(value)) {
    errors.push(`${label} must be an array`);
    return;
  }
  if (value.length < minItems) errors.push(`${label} must contain at least ${minItems}`);
  if (value.length > maxItems) errors.push(`${label} exceeds ${maxItems}`);
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      errors.push(`${label}[${index}] is missing`);
      continue;
    }
    const item = value[index];
    if (typeof item !== "string" || item.length < 1) errors.push(`${label}[${index}] must be a nonempty string`);
    else if (item.length > maxChars) errors.push(`${label}[${index}] exceeds ${maxChars} characters`);
  }
}

function validateArtifact(value, label, errors) {
  if (!rejectUnknown(value, ARTIFACT_REF_FIELDS, label, errors)) return false;
  requireFields(value, ARTIFACT_REF_FIELDS, label, errors);
  if (!nonempty(value.id)) errors.push(`${label}.id must be a nonempty string`);
  if (typeof value.sha256 !== "string" || !SHA256.test(value.sha256)) {
    errors.push(`${label}.sha256 must be 64 lowercase hex characters`);
  }
  if (!Number.isSafeInteger(value.bytes) || value.bytes < 0) errors.push(`${label}.bytes must be a safe integer >= 0`);
  return nonempty(value.id) && typeof value.sha256 === "string" && SHA256.test(value.sha256)
    && Number.isSafeInteger(value.bytes) && value.bytes >= 0;
}

function validateArtifactList(value, label, errors) {
  if (!Array.isArray(value)) {
    errors.push(`${label} must be an array`);
    return;
  }
  if (value.length > MAX_ARTIFACT_REFS) errors.push(`${label} exceeds ${MAX_ARTIFACT_REFS}`);
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) errors.push(`${label}[${index}] is missing`);
    else validateArtifact(value[index], `${label}[${index}]`, errors);
  }
}

function validateTuple(value, label, errors) {
  if (!rejectUnknown(value, TUPLE_FIELDS, label, errors)) return false;
  requireFields(value, TUPLE_FIELDS, label, errors);
  const agentOk = nonempty(value.agent) && AGENT_KINDS.includes(value.agent);
  if (!agentOk) errors.push(`${label}.agent must be a declared agent kind`);
  if (!nonempty(value.model)) errors.push(`${label}.model must be a nonempty string`);
  if (!nonempty(value["reasoning-effort"])) errors.push(`${label}.reasoning-effort must be a nonempty string`);
  return agentOk && nonempty(value.model) && nonempty(value["reasoning-effort"]);
}

function tupleDeclared(config, role, tuple) {
  const seats = isObject(config) ? config.roles?.[role]?.seats : undefined;
  return Array.isArray(seats) && seats.some((seat) => seat?.agent === tuple.agent
    && seat?.model === tuple.model && seat?.["reasoning-effort"] === tuple["reasoning-effort"]);
}

function roleCeiling(config, role) {
  if (!isObject(config)) return null;
  const block = config.roles?.[role];
  if (!block || !Number.isSafeInteger(block.width) || block.width < 1) return null;
  if (Object.hasOwn(block, "parallel-agents")) {
    return Number.isSafeInteger(block["parallel-agents"]) && block["parallel-agents"] >= 1
      ? block["parallel-agents"] : null;
  }
  return block.width;
}

// Reuse writerHandoff's path predicate without its objective bundle. One path
// at a time keeps the array-length rule local to this module's ownedPaths cap.
function ownedPathAllowed(filePath) {
  if (typeof filePath !== "string") return false;
  try {
    writerHandoff({
      objective: "bounded",
      sourceRevision: "revision",
      acceptedArtifacts: ["artifact"],
      ownedPaths: [filePath],
      acceptance: "focused checks",
    });
    return true;
  } catch {
    return false;
  }
}

function copyArtifact(artifact) {
  return { id: artifact.id, sha256: artifact.sha256, bytes: artifact.bytes };
}

function copyTuple(tuple) {
  return { agent: tuple.agent, model: tuple.model, "reasoning-effort": tuple["reasoning-effort"] };
}

function envelopeUtf8Bytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function deadlineMillis(value) {
  if (typeof value !== "string") return null;
  const match = DEADLINE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millis = match[7] === undefined ? 0 : Number(match[7]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const stamp = Date.UTC(year, month - 1, day, hour, minute, second, millis);
  const date = new Date(stamp);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
    || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second
    || date.getUTCMilliseconds() !== millis) return null;
  return stamp;
}

function validateCandidateTuples(config, value, errors) {
  if (!Array.isArray(value)) {
    errors.push("candidateTuples must be an array");
    return;
  }
  if (value.length > MAX_CANDIDATE_TUPLES) errors.push(`candidateTuples exceeds ${MAX_CANDIDATE_TUPLES}`);
  for (let index = 0; index < value.length; index += 1) {
    const label = `candidateTuples[${index}]`;
    const item = value[index];
    if (!rejectUnknown(item, CANDIDATE_TUPLE_FIELDS, label, errors)) continue;
    requireFields(item, CANDIDATE_TUPLE_FIELDS, label, errors);
    if (!ROLE_NAMES.includes(item.role)) errors.push(`${label}.role must be a council role`);
    if (!validateTuple(item.tuple, `${label}.tuple`, errors)) continue;
    if (ROLE_NAMES.includes(item.role) && !tupleDeclared(config, item.role, item.tuple)) {
      errors.push(`${label}.tuple is not a declared seat of ${item.role}`);
    }
  }
}

export function renderBootstrap(config, role, ctx, context = {}) {
  const hold = adapters.packetVersionHold({ packet: ctx, roundVersion: context.roundVersion });
  if (hold) return hold;
  if (ctx?.schema === adapters.BOOTSTRAP_SCHEMA_V2) {
    return adapters.renderBootstrapV2({
      ...context, obligations, judgment, packet: ctx, role,
      renderLegacy: (name, legacy) => renderBootstrap(config, name, legacy),
    });
  }
  const errors = configFailure(config);
  const warnings = [];
  if (!ROLE_NAMES.includes(role)) errors.push("role must be a council role");
  if (!rejectUnknown(ctx, BOOTSTRAP_FIELDS, "ctx", errors)) return finish(BOOTSTRAP_SCHEMA, errors, warnings, { mayDispatch: false });
  requireFields(ctx, BOOTSTRAP_FIELDS.filter((field) => field !== "ownedPaths"), "ctx", errors);
  if (ctx.schema !== BOOTSTRAP_SCHEMA) errors.push(`schema must be ${JSON.stringify(BOOTSTRAP_SCHEMA)}`);
  for (const field of ["taskId", "phaseId", "sourceRevision", "lineageId"]) {
    if (!nonempty(ctx[field])) errors.push(`${field} must be a nonempty string`);
  }
  validateArtifactList(ctx.acceptedInputs, "acceptedInputs", errors);
  if (typeof ctx.question !== "string" || ctx.question.length < 1 || ctx.question.length > MAX_QUESTION_TEXT_CHARS) {
    errors.push(`question must be a nonempty string of at most ${MAX_QUESTION_TEXT_CHARS} characters`);
  }
  validateStringList(ctx.acceptance, "acceptance", errors, {
    minItems: 1, maxItems: MAX_BOOTSTRAP_LIST, maxChars: MAX_BOOTSTRAP_TEXT_CHARS,
  });
  validateStringList(ctx.stopRules, "stopRules", errors, {
    minItems: 1, maxItems: MAX_BOOTSTRAP_LIST, maxChars: MAX_BOOTSTRAP_TEXT_CHARS,
  });
  if (errors.some((error) => error.startsWith("config:"))) return finish(BOOTSTRAP_SCHEMA, errors, warnings, { mayDispatch: false });
  validateCandidateTuples(config, ctx.candidateTuples, errors);
  if (!Array.isArray(ctx.effects)) errors.push("effects must be an array");
  else {
    ctx.effects.forEach((effect, index) => {
      if (!EFFECT_NAMES.includes(effect)) errors.push(`effects[${index}] must be read or write`);
    });
  }
  const writes = Array.isArray(ctx.effects) && ctx.effects.includes("write");
  // A reviewer may be explicitly assigned a scoped fix. This offline packet
  // does not grant writes; dispatch still checks the current live grant.
  const scopedReviewerWrite = role === "code-reviewer" && writes;
  if (writes && ROLE_NAMES.includes(role) && ROLES[role].access !== "write" && !scopedReviewerWrite) {
    errors.push(`effects include write but ${role} access is ${ROLES[role].access}`);
  }
  const hasOwned = isObject(ctx) && Object.hasOwn(ctx, "ownedPaths");
  const canOwnPaths = role === "workhorse" || scopedReviewerWrite;
  if (hasOwned && !canOwnPaths) errors.push("ownedPaths is allowed only for workhorse or an explicitly writable code-reviewer");
  if (writes && canOwnPaths && (!hasOwned || !Array.isArray(ctx.ownedPaths) || ctx.ownedPaths.length < 1)) {
    errors.push("ownedPaths is required and nonempty when effects include write");
  }
  if (hasOwned && canOwnPaths) {
    if (!Array.isArray(ctx.ownedPaths)) errors.push("ownedPaths must be an array");
    else {
      if (ctx.ownedPaths.length > MAX_OWNED_PATHS) errors.push(`ownedPaths exceeds ${MAX_OWNED_PATHS}`);
      ctx.ownedPaths.forEach((filePath, index) => {
        if (!ownedPathAllowed(filePath)) errors.push(`ownedPaths[${index}] fails writer handoff path rules`);
      });
    }
  }
  if (errors.length || !ROLE_NAMES.includes(role)) return finish(BOOTSTRAP_SCHEMA, errors, warnings, { mayDispatch: false });
  const packet = {
    mayDispatch: false,
    nominationOnly: NOMINATION_ONLY_RULE,
    role,
    family: roleFamily(role),
    takes: [...ROLES[role].takes],
    verdicts: [...ROLES[role].verdicts],
    access: scopedReviewerWrite ? "write" : ROLES[role].access,
    taskId: ctx.taskId,
    phaseId: ctx.phaseId,
    sourceRevision: ctx.sourceRevision,
    lineageId: ctx.lineageId,
    acceptedInputs: ctx.acceptedInputs.map(copyArtifact),
    question: ctx.question,
    acceptance: ctx.acceptance.slice(),
    stopRules: ctx.stopRules.slice(),
    candidateTuples: ctx.candidateTuples.map((item) => ({ role: item.role, tuple: copyTuple(item.tuple) })),
    effects: ctx.effects.slice(),
  };
  if (hasOwned) packet.ownedPaths = ctx.ownedPaths.slice();
  return finish(BOOTSTRAP_SCHEMA, errors, warnings, packet);
}

function validateNextRequest(config, value, errors, label = "nextRequest") {
  if (!rejectUnknown(value, NEXT_REQUEST_FIELDS, label, errors)) return null;
  requireFields(value, NEXT_REQUEST_FIELDS.filter((field) => field !== "fallbackTuple" && field !== "outputByteCap"), label, errors);
  if (!ROLE_NAMES.includes(value.role)) errors.push(`${label}.role must be a council role`);
  const preferredOk = validateTuple(value.preferredTuple, `${label}.preferredTuple`, errors);
  if (preferredOk && ROLE_NAMES.includes(value.role) && !tupleDeclared(config, value.role, value.preferredTuple)) {
    errors.push(`${label}.preferredTuple is not a declared seat of ${value.role}`);
  }
  let fallbackOk = true;
  if (Object.hasOwn(value, "fallbackTuple")) {
    fallbackOk = validateTuple(value.fallbackTuple, `${label}.fallbackTuple`, errors);
    if (fallbackOk && ROLE_NAMES.includes(value.role) && !tupleDeclared(config, value.role, value.fallbackTuple)) {
      errors.push(`${label}.fallbackTuple is not a declared seat of ${value.role}`);
    }
  }
  validateStringList(value.questions, `${label}.questions`, errors, { minItems: 0, maxItems: MAX_QUESTIONS, maxChars: MAX_QUESTION_CHARS });
  if (!Number.isSafeInteger(value.requestedCalls) || value.requestedCalls < 1) {
    errors.push(`${label}.requestedCalls must be an integer >= 1`);
  }
  if (!Number.isSafeInteger(value.requestedWidth) || value.requestedWidth < 1) {
    errors.push(`${label}.requestedWidth must be an integer >= 1`);
  }
  if (!COST_CLASSES.includes(value.costClass)) {
    errors.push(`${label}.costClass must be one of economy, standard, premium, or unknown`);
  }
  if (!nonempty(value.budgetId)) errors.push(`${label}.budgetId must be a nonempty string`);
  if (Object.hasOwn(value, "outputByteCap") && (!Number.isSafeInteger(value.outputByteCap) || value.outputByteCap < 1)) {
    errors.push(`${label}.outputByteCap must be an integer >= 1`);
  }
  if (!preferredOk || (Object.hasOwn(value, "fallbackTuple") && !fallbackOk)) return null;
  return value;
}

function validateHandoffObject(config, envelope, errors, label = "envelope") {
  if (!rejectUnknown(envelope, HANDOFF_FIELDS, label, errors)) return null;
  requireFields(envelope, HANDOFF_FIELDS, label, errors);
  if (envelope.schema !== HANDOFF_SCHEMA) errors.push(`${label}.schema must be ${JSON.stringify(HANDOFF_SCHEMA)}`);
  if (!nonempty(envelope.phaseId)) errors.push(`${label}.phaseId must be a nonempty string`);
  if (!nonempty(envelope.sourceRevision)) errors.push(`${label}.sourceRevision must be a nonempty string`);
  const artifactOk = validateArtifact(envelope.artifact, `${label}.artifact`, errors);
  validateArtifactList(envelope.inputs, `${label}.inputs`, errors);
  if (!HANDOFF_STATUSES.includes(envelope.status)) {
    errors.push(`${label}.status must be complete, blocked, or needs-input`);
  }
  const nextRequest = validateNextRequest(config, envelope.nextRequest, errors, `${label}.nextRequest`);
  // Envelope-local limits do not need a budget. Budget ceilings stay in applyBudget.
  if (isObject(envelope.nextRequest) && isObject(envelope.artifact)) {
    const next = envelope.nextRequest;
    if (Number.isSafeInteger(next.requestedCalls) && next.requestedCalls >= 1
      && Number.isSafeInteger(next.requestedWidth) && next.requestedWidth >= 1
      && next.requestedCalls < next.requestedWidth) {
      errors.push(`${label}.nextRequest.requestedCalls must be >= requestedWidth`);
    }
    const cap = Object.hasOwn(next, "outputByteCap") ? next.outputByteCap : DEFAULT_OUTPUT_BYTE_CAP;
    if (Number.isSafeInteger(cap) && cap >= 1 && Number.isSafeInteger(envelope.artifact.bytes)
      && envelope.artifact.bytes >= 0 && envelope.artifact.bytes > cap) {
      errors.push(`${label}.artifact.bytes exceeds outputByteCap`);
    }
  }
  if (!artifactOk || !nextRequest) return null;
  return { artifact: envelope.artifact, nextRequest };
}

function effectiveCap(nextRequest) {
  return Object.hasOwn(nextRequest, "outputByteCap") ? nextRequest.outputByteCap : DEFAULT_OUTPUT_BYTE_CAP;
}

function validateBudget(budget, errors) {
  if (!rejectUnknown(budget, BUDGET_FIELDS, "budget", errors)) return false;
  requireFields(budget, BUDGET_FIELDS.filter((field) => field !== "deadline"), "budget", errors);
  if (budget.schema !== BUDGET_SCHEMA) errors.push(`budget.schema must be ${JSON.stringify(BUDGET_SCHEMA)}`);
  if (!nonempty(budget.budgetId)) errors.push("budget.budgetId must be a nonempty string");
  if (!Number.isSafeInteger(budget.remainingCalls) || budget.remainingCalls < 0) {
    errors.push("budget.remainingCalls must be a safe integer >= 0");
  }
  if (!Number.isSafeInteger(budget.maxWidth) || budget.maxWidth < 1) errors.push("budget.maxWidth must be an integer >= 1");
  if (!Array.isArray(budget.allowedCostClasses) || budget.allowedCostClasses.length < 1) {
    errors.push("budget.allowedCostClasses must be a nonempty array");
  } else {
    budget.allowedCostClasses.forEach((item, index) => {
      if (!COST_CLASSES.includes(item)) errors.push(`budget.allowedCostClasses[${index}] must be a cost class`);
    });
  }
  if (!Number.isSafeInteger(budget.maxOutputBytes) || budget.maxOutputBytes < 1) {
    errors.push("budget.maxOutputBytes must be an integer >= 1");
  }
  if (Object.hasOwn(budget, "deadline") && deadlineMillis(budget.deadline) === null) {
    errors.push("deadline must be strict UTC RFC3339");
  }
  return budget.schema === BUDGET_SCHEMA && nonempty(budget.budgetId);
}

function applyBudget(config, nextRequest, budget, nowMs, errors) {
  if (nonempty(nextRequest.budgetId) && nonempty(budget.budgetId) && nextRequest.budgetId !== budget.budgetId) {
    errors.push("budgetId does not match");
  }
  if (Number.isSafeInteger(nextRequest.requestedCalls) && nextRequest.requestedCalls >= 1
    && Number.isSafeInteger(budget.remainingCalls) && budget.remainingCalls >= 0
    && nextRequest.requestedCalls > budget.remainingCalls) {
    errors.push("requestedCalls exceeds remainingCalls");
  }
  if (Number.isSafeInteger(nextRequest.requestedWidth) && nextRequest.requestedWidth >= 1
    && Number.isSafeInteger(budget.maxWidth) && nextRequest.requestedWidth > budget.maxWidth) {
    errors.push("requestedWidth exceeds budget maxWidth");
  }
  if (Number.isSafeInteger(nextRequest.requestedWidth) && nextRequest.requestedWidth >= 1 && ROLE_NAMES.includes(nextRequest.role)) {
    const ceiling = roleCeiling(config, nextRequest.role);
    if (ceiling !== null && nextRequest.requestedWidth > ceiling) {
      errors.push("requestedWidth exceeds configured parallel-agents or width");
    }
  }
  if (COST_CLASSES.includes(nextRequest.costClass) && Array.isArray(budget.allowedCostClasses)
    && budget.allowedCostClasses.every((item) => COST_CLASSES.includes(item))
    && !budget.allowedCostClasses.includes(nextRequest.costClass)) {
    errors.push("costClass is not in allowedCostClasses");
  }
  const cap = effectiveCap(nextRequest);
  if (Number.isSafeInteger(cap) && cap >= 1 && Number.isSafeInteger(budget.maxOutputBytes)
    && budget.maxOutputBytes >= 1 && cap > budget.maxOutputBytes) {
    errors.push("outputByteCap exceeds maxOutputBytes");
  }
  if (Object.hasOwn(budget, "deadline") && Number.isSafeInteger(nowMs) && nowMs >= 0) {
    const deadline = deadlineMillis(budget.deadline);
    if (deadline !== null && nowMs >= deadline) errors.push("deadline is expired");
  }
}

function grantWarnings(grant, nextRequest, warnings, errors) {
  if (!isObject(grant) || !Array.isArray(grant.agents)) {
    errors.push("grant.agents must be an array");
    return;
  }
  const named = [["preferredTuple", nextRequest.preferredTuple]];
  if (Object.hasOwn(nextRequest, "fallbackTuple")) named.push(["fallbackTuple", nextRequest.fallbackTuple]);
  for (const [name, tuple] of named) {
    if (!isObject(tuple) || !nonempty(tuple.agent) || !nonempty(tuple.model) || !nonempty(tuple["reasoning-effort"])) continue;
    const found = grant.agents.some((agent) => isObject(agent) && agent.kind === tuple.agent
      && agent.modelId === tuple.model && agent.effortId === tuple["reasoning-effort"]);
    if (!found) warnings.push(`${name} is missing from the supplied grant snapshot; missing membership is not an admission`);
  }
}

function verifyArtifactFile(file, artifact, byteCap, errors) {
  if (!nonempty(file)) {
    errors.push("artifactFile must be a nonempty path");
    return false;
  }
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      errors.push("artifact file must be a regular file");
      return false;
    }
    if (!Number.isSafeInteger(stat.size) || stat.size > byteCap) {
      errors.push("artifact file exceeds outputByteCap or maxOutputBytes");
      return false;
    }
    if (!Number.isSafeInteger(artifact?.bytes) || stat.size !== artifact.bytes) {
      errors.push("artifact file byte length or sha256 does not match the claim");
      return false;
    }
    const hash = createHash("sha256");
    const data = Buffer.alloc(Math.min(stat.size, 64 * 1024));
    let offset = 0;
    while (offset < stat.size) {
      const read = fs.readSync(fd, data, 0, Math.min(data.length, stat.size - offset), offset);
      if (read <= 0) break;
      hash.update(data.subarray(0, read));
      offset += read;
    }
    const after = fs.fstatSync(fd);
    if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs
      || after.ctimeMs !== stat.ctimeMs || hash.digest("hex") !== artifact.sha256) {
      errors.push("artifact file byte length or sha256 does not match the claim");
      return false;
    }
    return true;
  } catch (error) {
    if (error.code === "ELOOP") errors.push("artifact file must be a regular file");
    else errors.push("artifact file is not readable");
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function measureEnvelope(envelope, errors, label = "envelope") {
  try {
    if (envelopeUtf8Bytes(envelope) > MAX_ENVELOPE_UTF8_BYTES) errors.push(`${label} exceeds ${MAX_ENVELOPE_UTF8_BYTES} UTF-8 bytes`);
  } catch {
    errors.push(`${label} is not serializable`);
  }
}

export function checkHandoff(config, envelope, budget, opts = {}, context = {}) {
  const hold = adapters.packetVersionHold({ packet: envelope, roundVersion: context.roundVersion });
  if (hold) return hold;
  if (envelope?.schema === adapters.HANDOFF_SCHEMA_V2) {
    return adapters.checkHandoffV2({
      packet: envelope, budget, options: opts, judgment, obligations,
      checkLegacy: (old, limits, options) => checkHandoff(config, old, limits, options),
    });
  }
  const errors = configFailure(config);
  const warnings = [];
  if (opts === undefined) opts = {};
  if (!rejectUnknown(opts, CHECK_OPTS_FIELDS, "opts", errors)) {
    return finish(HANDOFF_SCHEMA, errors, warnings, { budgetEffect: "none" });
  }
  const nowMs = Object.hasOwn(opts, "nowMs") ? opts.nowMs : Date.now();
  if (Object.hasOwn(opts, "nowMs") && (!Number.isSafeInteger(opts.nowMs) || opts.nowMs < 0)) {
    errors.push("nowMs must be a safe integer >= 0");
  }
  const budgetOk = validateBudget(budget, errors);
  if (errors.some((error) => error.startsWith("config:"))) {
    return finish(HANDOFF_SCHEMA, errors, warnings, { budgetEffect: "none" });
  }
  const parsed = validateHandoffObject(config, envelope, errors);
  if (isObject(envelope)) measureEnvelope(envelope, errors);
  if (parsed && budgetOk) applyBudget(config, parsed.nextRequest, budget, nowMs, errors);
  if (parsed && Object.hasOwn(opts, "grant")) grantWarnings(opts.grant, parsed.nextRequest, warnings, errors);
  let fileVerified = false;
  if (parsed && errors.length === 0 && Object.hasOwn(opts, "artifactFile")) {
    fileVerified = verifyArtifactFile(opts.artifactFile, parsed.artifact,
      Math.min(effectiveCap(parsed.nextRequest), budget.maxOutputBytes), errors);
  }
  if (errors.length || !parsed) return finish(HANDOFF_SCHEMA, errors, warnings, { budgetEffect: "none" });
  return finish(HANDOFF_SCHEMA, errors, warnings, {
    budgetEffect: "none",
    artifactProof: fileVerified ? ARTIFACT_PROOF_FILE : ARTIFACT_PROOF_CALLER,
    effectiveOutputByteCap: effectiveCap(parsed.nextRequest),
    status: envelope.status,
    nominatedRole: parsed.nextRequest.role,
  });
}

export function renderJudgePacket(config, input) {
  const errors = configFailure(config);
  const warnings = [];
  if (!rejectUnknown(input, JUDGE_FIELDS, "judge", errors)) {
    return finish(JUDGE_PACKET_SCHEMA, errors, warnings, { producerBudgetAuthorized: false });
  }
  requireFields(input, JUDGE_FIELDS.filter((field) => field !== "producerEnvelope"), "judge", errors);
  if (input.schema !== JUDGE_PACKET_SCHEMA) errors.push(`schema must be ${JSON.stringify(JUDGE_PACKET_SCHEMA)}`);
  if (!JUDGE_ROLES.includes(input.judgeRole)) errors.push("judgeRole must be critic or code-reviewer");
  const route = PHASE_ROUTES.find((item) => item.name === input.phase);
  if (typeof input.phase !== "string" || !route) errors.push("phase must be a council phase");
  else if (JUDGE_ROLES.includes(input.judgeRole) && input.judgeRole !== route.judge) {
    errors.push(`judgeRole ${input.judgeRole} does not judge phase ${input.phase}`);
  }
  if (!nonempty(input.scope)) errors.push("scope must be a nonempty string");
  validateStringList(input.acceptance, "acceptance", errors, {
    minItems: 1, maxItems: MAX_JUDGE_LIST, maxChars: MAX_JUDGE_TEXT_CHARS,
  });
  validateStringList(input.mandatoryChecks, "mandatoryChecks", errors, {
    minItems: 1, maxItems: MAX_JUDGE_LIST, maxChars: MAX_JUDGE_TEXT_CHARS,
  });
  const artifactOk = validateArtifact(input.artifact, "artifact", errors);
  if (!nonempty(input.sourceRevision)) errors.push("sourceRevision must be a nonempty string");
  let questions = [];
  if (Object.hasOwn(input, "producerEnvelope")) {
    if (errors.some((error) => error.startsWith("config:"))) {
      return finish(JUDGE_PACKET_SCHEMA, errors, warnings, { producerBudgetAuthorized: false });
    }
    const local = [];
    const parsed = validateHandoffObject(config, input.producerEnvelope, local, "producerEnvelope");
    if (isObject(input.producerEnvelope)) measureEnvelope(input.producerEnvelope, local, "producerEnvelope");
    errors.push(...local);
    if (parsed && artifactOk) {
      if (ARTIFACT_REF_FIELDS.some((field) => parsed.artifact[field] !== input.artifact[field])) {
        errors.push("producerEnvelope.artifact does not match judge artifact");
      }
      if (input.producerEnvelope.sourceRevision !== input.sourceRevision) {
        errors.push("producerEnvelope.sourceRevision does not match judge sourceRevision");
      }
    }
    if (parsed && Array.isArray(parsed.nextRequest.questions)) questions = parsed.nextRequest.questions.slice();
  }
  if (errors.some((error) => error.startsWith("config:"))) {
    return finish(JUDGE_PACKET_SCHEMA, errors, warnings, { producerBudgetAuthorized: false });
  }
  const brief = JUDGE_ROLES.includes(input.judgeRole) && isObject(config) ? config.briefs?.[input.judgeRole] : null;
  let briefSha256 = null;
  if (typeof brief?.text !== "string") errors.push("loaded judge brief text is unavailable");
  else briefSha256 = createHash("sha256").update(brief.text).digest("hex");
  if (errors.length || !artifactOk || !Array.isArray(input.mandatoryChecks)) {
    return finish(JUDGE_PACKET_SCHEMA, errors, warnings, { producerBudgetAuthorized: false });
  }
  return finish(JUDGE_PACKET_SCHEMA, errors, warnings, {
    producerBudgetAuthorized: false,
    judgeRole: input.judgeRole,
    phase: input.phase,
    scope: input.scope,
    acceptance: input.acceptance.slice(),
    mandatoryChecks: input.mandatoryChecks.slice(),
    verdicts: [...ROLES[input.judgeRole].verdicts],
    briefSha256,
    artifact: copyArtifact(input.artifact),
    sourceRevision: input.sourceRevision,
    artifactProof: ARTIFACT_PROOF_CALLER,
    untrustedProducerQuestions: questions,
  });
}

function assertNoDuplicateKeys(json) {
  const scopes = [];
  for (const token of json.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const value = token[0];
    if (value === "{") scopes.push(new Set());
    else if (value === "[") scopes.push(null);
    else if (value === "}" || value === "]") scopes.pop();
    else if (scopes.at(-1) && /^\s*:/.test(json.slice(token.index + value.length))) {
      const key = JSON.parse(value);
      const keys = scopes.at(-1);
      if (keys.has(key)) throw new SyntaxError(`duplicate field ${JSON.stringify(key)}`);
      keys.add(key);
    }
  }
}

export function readBoundedJson(file) {
  if (typeof file !== "string" || file.length === 0) throw new Error("input path must be a nonempty string");
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("input must be a regular file");
    if (stat.size > MAX_JSON_INPUT_BYTES) throw new Error(`input exceeds ${MAX_JSON_INPUT_BYTES} bytes`);
    const text = fs.readFileSync(fd, "utf8");
    assertNoDuplicateKeys(text);
    const value = JSON.parse(text);
    if (!isObject(value)) throw new Error("input must be a JSON object");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("input file is missing");
    if (error.code === "ELOOP") throw new Error("input must be a regular file");
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeResult(result) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}

export function runCouncilHandoffCli(args = process.argv.slice(2), context = {}) {
  const usage = "usage: council-handoff.mjs --bootstrap <project> <role> <ctx.json> | --check-handoff <project> <envelope.json> <budget.json> [--artifact-file <path>] | --judge-packet <project> <input.json>\n";
  const mode = args[0];
  const bootstrap = mode === "--bootstrap" && args.length === 4;
  const judge = mode === "--judge-packet" && args.length === 3;
  const check = mode === "--check-handoff" && (args.length === 4 || (args.length === 6 && args[4] === "--artifact-file" && nonempty(args[5])));
  if (!bootstrap && !judge && !check) {
    process.stderr.write(usage);
    process.exitCode = 2;
    return;
  }
  try {
    if (bootstrap) {
      const ctx = readBoundedJson(args[3]);
      writeResult(renderBootstrap(loadCouncilDirectory(args[1]), args[2], ctx, context));
    } else if (judge) {
      const input = readBoundedJson(args[2]);
      writeResult(renderJudgePacket(loadCouncilDirectory(args[1]), input));
    } else {
      const envelope = readBoundedJson(args[2]);
      const budget = readBoundedJson(args[3]);
      const opts = args.length === 6 ? { artifactFile: args[5] } : {};
      writeResult(checkHandoff(loadCouncilDirectory(args[1]), envelope, budget, opts, context));
    }
  } catch (error) {
    writeResult(finish(mode === "--bootstrap" ? BOOTSTRAP_SCHEMA : mode === "--judge-packet" ? JUDGE_PACKET_SCHEMA : HANDOFF_SCHEMA, [error.message], []));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCouncilHandoffCli();
}

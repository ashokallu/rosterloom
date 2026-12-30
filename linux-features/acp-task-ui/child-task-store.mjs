// Durable ACP child-task record store (Phase D, passive).
//
// API:
//   const store = createChildTaskStore({ rootDir });
//   await store.create({ parentTaskId, agentKind, targetMode, accessMode?, target, label?, reopenedFromChildId?, actor, text })
//     -> { childId, messageId, child }
//   await store.appendMessage({ childId, messageId, actor, text })
//     -> { childId, messageId, deduplicated }
//   await store.setBinding({ childId, sessionId, connectionId, provider, model, runtimeDigest? })
//     -> { childId }
//   await store.setStatus({ childId, status, usageUsd?, usageSource?, usageObservedAt?, usageTokens? })
//     -> { childId }
//   await store.setUsageLive({ childId, usageLive })
//     -> { childId }
//   await store.setWorktree({ childId, sourcePath, sourceBranch, baseHead, branch, path,
//     lifecycleState, cleanupEligible, proofKind }) -> { childId }
//   await store.setWorktreeState({ childId, lifecycleState, cleanupEligible?, ownerAuthorized? }) -> { childId }
//   await store.recordActivity({ childId, messageId, stage }) -> { childId, messageId, deduplicated }
//   await store.read({ childId }) -> { child: { childId, parentTaskId, agentKind,
//     targetMode, accessMode?, target, label?, reopenedFromChildId?, branch?, status, messages, activity, lastActivity, binding?, usageUsd?,
//     usageSource?, usageObservedAt?, usageTokens?, usageLive? } }
//   await store.list({ parentTaskId }) -> { children: [{ childId, parentTaskId,
//     agentKind, targetMode, status, lastActivity }] }
//
// Passive: never starts, resumes, cancels, or trusts an ACP session. One
// main-process writer. Mutations are serialized and persisted atomically
// (tmp file + fsync + rename). Crash recovery deletes stale *.tmp files and never
// fabricates completed work: a record keeps its last fully persisted status.
import { validAllowedReasoningEfforts } from "./host-agent-config.mjs";
import { validateContinuity, nextContinuity, councilAssignments } from "./host-council-continuity.mjs";
import { RECONCILIATION_PROGRESS, isAppRestartReconciliation, isResumeClaimAwaitingRetirement } from "./host-reconciliation-progress.mjs";
import { CLAUDE_USAGE_METHOD, MCODE_USAGE_METHOD, MCODE_SPEED_METHOD, MCODE_REQUEST_DURATION_SPEED_METHOD, QWEN_SPEED_METHOD, QWEN_REQUEST_DURATION_SPEED_METHOD, PI_SPEED_METHOD, AGY_SPEED_METHOD, MUSE_SPEED_METHOD, MIMO_SPEED_METHOD, CODEX_SPEED_METHOD, VIBE_SPEED_METHOD, USAGE_SPEED_METHODS, agentReportedUsageMeaning, mergeUsageSpeed, mergeUsageTokens, USAGE_TOKEN_NUMERIC_FIELDS, USAGE_TOKEN_SOURCES } from "./host-usage-tokens.mjs";
import { randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

// Shared with the journal-backed store. Keep one validator for persisted
// ownership, target, activity and admission evidence across both formats.
export { validateRecord, snapshot, childSummary, hasDurableResume, messageTiming, requireId, requireText,
  requireActor, requireStatus, requireProgress, requireWorktree, requireActivity };

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PARENT_ID_RE = /^[A-Za-z0-9:._-]{1,256}$/;
const ACTORS = new Set(["user", "codex", "agent"]);
// Explicit lifecycle only; absent usageUsd stays absent (never zero).
const STATUSES = new Set(["starting", "running", "cancelling", "reconciliation-required", "succeeded", "failed", "cancelled"]);
const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
export const CHILD_TASK_STATUSES = STATUSES;
export const CHILD_TASK_TERMINAL_STATUSES = TERMINAL_STATUSES;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_FIELD_CHARS = 512;
const MAX_LABEL_CHARS = 160;
const MAX_TARGET_CHARS = 1024;
const MAX_MESSAGES = 2048;
const MAX_ACTIVITY = 8192;
const TASK_SCAN_TIMEOUT_MS = 30_000;
const ACTIVITY_STAGES = new Set(["recorded", "steered", "adapter-invoked", "write-denied", "local-write-complete", "local-write-unconfirmed", "response-observed", "complete", "failed-unconfirmed", "failed-after-response"]);
// A prompt's reasoning effort is recorded on its own dispatch rows, so a later
// effort switch never relabels it. Counts are cumulative on those rows: they
// stay exact after older messages leave the projection.
const EFFORT_SOURCES = new Set(["confirmed", "requested"]);
const EFFORT_DELIVERY_STAGES = new Set(["local-write-complete", "response-observed", "steered"]);
const MAX_EFFORT_COUNT_KEYS = 16;
// A record whose older activity rows are gone: the capped single-file record,
// or a journal projection that its holder marks. Nothing here is persisted.
const partialActivityRecords = new WeakSet();
export function markPartialActivityHistory(record) {
  if (record !== null && typeof record === "object") partialActivityRecords.add(record);
  return record;
}
function effortCountState(record) {
  const activity = record?.activity ?? [];
  const latest = activity.findLast((entry) =>
    entry.promptEffortCounts !== undefined || entry.promptEffortCountsLowerBound === true);
  if (latest !== undefined) {
    return { counts: latest.promptEffortCounts, lowerBound: latest.promptEffortCountsLowerBound === true };
  }

  // Old cumulative counts included replies. Recover sent prompts from the
  // retained delivery evidence, at most once per request. The journal keeps no
  // other per-effort total, so when older legacy rows are gone the recovered
  // counts are only a lower bound, and later rows say so.
  const seen = new Set();
  const counts = new Map();
  for (const entry of activity) {
    if (entry.effortDelivered !== true || seen.has(entry.messageId)) continue;
    seen.add(entry.messageId);
    if (counts.has(entry.effortId) || counts.size < MAX_EFFORT_COUNT_KEYS) {
      counts.set(entry.effortId, (counts.get(entry.effortId) ?? 0) + 1);
    }
  }
  const lowerBound = (partialActivityRecords.has(record) || activity.length >= MAX_ACTIVITY) &&
    activity.some((entry) => entry.effortCounts !== undefined);
  return { counts: counts.size === 0 ? undefined : Object.fromEntries(counts), lowerBound };
}
const carriedEffortCounts = (record) => {
  const { counts, lowerBound } = effortCountState(record);
  return { ...(counts === undefined ? {} : { promptEffortCounts: { ...counts } }),
    ...(lowerBound ? { promptEffortCountsLowerBound: true } : {}) };
};
const promptEffort = (activity, messageId) =>
  (activity ?? []).findLast((entry) => entry.messageId === messageId && entry.effortId !== undefined);
const validEffortId = (value) => typeof value === "string" && value.length > 0 && value.length <= 256;
const validEffortCounts = (value) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length <= MAX_EFFORT_COUNT_KEYS &&
  Object.entries(value).every(([key, count]) => validEffortId(key) && Number.isSafeInteger(count) && count > 0);

// The measurements a summary and a detail read both publish: the counts, and
// the effort the provider confirmed for the newest dispatched prompt.
function effortSummary(record) {
  const { counts, lowerBound } = effortCountState(record);
  const latest = (record.activity ?? []).findLast((entry) => entry.effortId !== undefined);
  return {
    ...(counts === undefined ? {} : { effortCounts: { ...counts }, ...(lowerBound ? { effortCountsLowerBound: true } : {}) }),
    ...(latest?.effortSource === "confirmed" ? { currentEffortId: latest.effortId } : {}),
  };
}

function observedSessionConfig(binding) {
  if (binding?.observedModelId === undefined) return {};
  return {
    observedModelId: binding.observedModelId,
    observedEffortId: binding.observedEffortId,
    observedConfigSource: binding.observedConfigSource,
    observedConfigAt: binding.observedConfigAt,
  };
}
// The activity stage that says the agent's reply was observed for that prompt.
const PROMPT_REPLY_STAGE = "response-observed";
const REFUSED_PATH_CLASSES = new Set([
  "unsupported-target-mode", "inactive-worktree-record", "outside-recorded-clone",
]);
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/;
const USAGE_SOURCES = new Set(["provider-reported", "estimated"]);
const PROGRESS_KINDS = new Set(["tool-call", "status", "extension-rejected"]);
const REVISION_RE = /^[0-9a-f]{64}$/;
const COMMIT_RE = /^[0-9a-f]{40,64}$/;
const WORKTREE_LIFECYCLE_STATES = new Set([
  "created", "active", "interrupted", "invalid", "cleanup-eligible", "removed",
]);
const WORKTREE_FIELDS = Object.freeze([
  "sourcePath", "sourceBranch", "baseHead", "branch", "path",
  "lifecycleState", "cleanupEligible", "proofKind",
]);
const WORKTREE_OPTIONAL_FIELDS = new Set([
  "creatorChildId", "reusedFromChildId", "reusedByChildId",
  "ownerEpoch", "retainedStateDigest", "scopeDigest", "resumeEvidenceDigest",
  "transferId", "rootIdentity", "gitIdentity", "objectsIdentity",
  "reconstructed",
  "relocated",
  "relocatedFromPath",
  "relocatedFromCreatorChildId",
  "relocatedFromBaseHead",
  "relocatedFromRootIdentity",
  "relocationMigrationDigest",
  "relocationMigratedCount",
  "scopeKind", "scopedHead", "subtreeOid", "relativePath", "projectRoot", "projectFolder", "fileCount",
]);

export class ChildTaskStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ChildTaskStoreError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new ChildTaskStoreError(code, message);
}

function observedConfigProvenance(source, agentKind) {
  // An ACP echo may name the exact surface that echoed the selection, e.g.
  // `acp-session-config-echo:agent-current-mode-update`, as a short slug.
  return (typeof source === "string" && /^acp-session-config-echo(:[a-z][a-z0-9-]{0,63})?$/.test(source)) ||
    (agentKind === "grok-build" && source === "grok-initialize-model-state");
}

function allowsObservedModelOnly(agentKind, effortId, source, observedEffortId) {
  return agentKind === "agy" && effortId === "default" &&
    source === "acp-session-config-echo:model-only" && observedEffortId === undefined;
}

function requireId(value, label, pattern = ID_RE) {
  if (typeof value !== "string" || !pattern.test(value)) fail("INVALID_INPUT", `${label} is malformed`);
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) {
    fail("INVALID_INPUT", `${label} must not contain path separators`);
  }
  return value;
}

function requireBoundedString(value, label, maxChars) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) {
    fail("INVALID_INPUT", `${label} must be a non-empty string of at most ${maxChars} chars`);
  }
  return value;
}

function requireOptionalLabel(value, field = "label") {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > MAX_LABEL_CHARS ||
      value.includes("\u0000") || /[\r\n]/.test(value)) {
    fail("INVALID_INPUT", `${field} must be a single-line string of at most ${MAX_LABEL_CHARS} chars when present`);
  }
  return value.trim();
}

function requireText(value) {
  if (typeof value !== "string" || value.length === 0) fail("INVALID_INPUT", "text must be non-empty");
  if (Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES) fail("TEXT_TOO_LARGE", `text exceeds ${MAX_TEXT_BYTES} bytes`);
  return value;
}

function requireActor(value) {
  if (!ACTORS.has(value)) fail("INVALID_INPUT", "actor must be one of user/codex/agent");
  return value;
}

function requireStatus(value) {
  if (!STATUSES.has(value)) fail("INVALID_INPUT", "status must be an explicit lifecycle state");
  return value;
}

function requireTargetMode(value) {
  if (value !== "read-only" && value !== "isolated-worktree" && value !== "current-branch") {
    fail("INVALID_INPUT", "targetMode must be an explicit supported mode");
  }
  return value;
}

// The owner-selected workspace folder bound to a child. Its shape mirrors the
// host-assigned-folder binding plus the writer proof, and its invariants tie it to
// the child's target. The helper is shared by create and record validation.
function requireAssignedWorkspace(value, record, code = "INVALID_INPUT") {
  const bad = (message) => fail(code, `assigned workspace ${message}`);
  const numeric = (text) => typeof text === "string" && /^[0-9]+$/.test(text);
  const identity = (entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
    numeric(entry.dev) && numeric(entry.ino);
  const absolute = (entry) => typeof entry === "string" && entry.length > 0 && entry.length <= MAX_TARGET_CHARS &&
    path.isAbsolute(entry) && path.normalize(entry) === entry && !/[\0\r\n]/.test(entry);
  if (value === null || typeof value !== "object" || Array.isArray(value)) bad("is malformed");
  if (value.schema !== "acp-assigned-folder-v1") bad("schema is unsupported");
  if (!absolute(value.path)) bad("path is malformed");
  if (!["read-only", "read-write"].includes(value.access)) bad("access is invalid");
  if (!["directory", "git-repository", "git-worktree"].includes(value.kind) ||
      (value.kind === "directory") !== (value.git === null)) bad("kind is inconsistent");
  if (!identity(value.identity)) bad("identity is malformed");
  if (value.git !== null && (!identity(value.git?.gitDirectoryIdentity) || !identity(value.git?.gitCommonIdentity) ||
      !absolute(value.git?.gitDirectory) || !absolute(value.git?.gitCommonDirectory))) bad("Git binding is malformed");
  if (value.proof !== null && (value.proof === undefined || typeof value.proof !== "object" || Array.isArray(value.proof)))
    bad("proof is malformed");
  if (record.targetMode !== (value.access === "read-write" ? "current-branch" : "read-only"))
    bad("targetMode does not match its access");
  if (record.projectRoot !== value.path || value.access === "read-write" && record.target !== value.path)
    bad("path must equal the child's project root and, for writers, its target");
  if (record.accessMode !== undefined && record.accessMode !== "trusted-full-host") bad("access mode is invalid");
  if (value.access === "read-write") {
    if (value.proof === null) bad("a writable binding needs its writer proof");
    if (record.currentCheckout !== undefined && JSON.stringify(record.currentCheckout) !== JSON.stringify(value.proof))
      bad("currentCheckout does not match the writer proof");
  } else if (value.proof !== null || record.currentCheckout !== undefined) {
    bad("a read-only binding carries no writer proof");
  }
}

function requireProjectFolder(value, record, code = "INVALID_INPUT") {
  const bad = (message) => fail(code, `project folder ${message}`);
  const numeric = (text) => typeof text === "string" && /^[0-9]+$/.test(text);
  const identity = (entry) => (entry !== null && typeof entry === "object" && !Array.isArray(entry) &&
    numeric(entry.dev) && numeric(entry.ino)) ||
    (typeof entry === "string" && /^[0-9]+:[0-9]+$/.test(entry));
  const absolute = (entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 4096 &&
    path.isAbsolute(entry) && path.normalize(entry) === entry && !/[\0\r\n]/.test(entry);
  // One limit for every project-folder surface: 512 bytes, 32 segments.
  const relative = (entry) => typeof entry === "string" && entry.length > 0 && Buffer.byteLength(entry) <= 512 &&
    entry.split("/").length <= 32 && !path.isAbsolute(entry) && !/[\0\r\n]/.test(entry);
  if (value === null || typeof value !== "object" || Array.isArray(value)) bad("is malformed");
  if (value.schema !== "acp-project-folder-v1") bad("schema is unsupported");
  if (!absolute(value.projectRoot)) bad("project root is malformed");
  if (!relative(value.relativePath) || value.relativePath === ".") bad("relative path is malformed");
  if (!identity(value.rootIdentity)) bad("root identity is malformed");
  if (!identity(value.identity)) bad("identity is malformed");
  if (record.projectRoot !== undefined && record.projectRoot !== value.projectRoot) bad("project root does not match the record");
  if (record.assignedWorkspace !== undefined && record.assignedWorkspace !== null) bad("cannot combine with an external workspace");
  const targetPath = path.join(value.projectRoot, value.relativePath);
  if (!targetPath.startsWith(value.projectRoot + path.sep) || value.relativePath !== path.posix.normalize(value.relativePath))
    bad("relative path must identify a strict descendant");
  if (record.targetMode === "current-branch" && record.currentCheckout !== undefined) {
    const proof = record.currentCheckout;
    const rootIdentity = typeof value.identity === "string" ? value.identity : `${value.identity.dev}:${value.identity.ino}`;
    const emptyGitFields = ["headCommit", "gitEntryIdentity", "gitEntrySha256", "gitDirectory",
      "gitDirectoryIdentity", "gitCommonDirectory", "gitCommonIdentity"];
    // A scoped plain-directory proof carries exactly the writer-proof fields.
    const exactProofKeys = "checkoutPath,gitCommonDirectory,gitCommonIdentity,gitDirectory,gitDirectoryIdentity,gitEntryIdentity,gitEntrySha256,headCommit,linkedWorktree,rootIdentity,writerId";
    if (!proof || typeof proof !== "object" || Object.keys(proof).sort().join(",") !== exactProofKeys ||
        record.target !== targetPath || proof.checkoutPath !== targetPath ||
        proof.rootIdentity !== rootIdentity || proof.linkedWorktree !== false ||
        !emptyGitFields.every(field => proof[field] === null) ||
        typeof proof.writerId !== "string" || !proof.writerId || proof.writerId.length > 256 ||
        /[\0\r\n]/.test(proof.writerId)) bad("current checkout is malformed");
  }
}

function requireAccessMode(value, targetMode) {
  if (value !== undefined && (value !== "trusted-full-host" ||
      !["read-only", "isolated-worktree", "current-branch"].includes(targetMode))) {
    fail("INVALID_INPUT", "accessMode must be trusted-full-host with a supported targetMode when present");
  }
  return value;
}

function requireUsage(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail("INVALID_INPUT", "usageUsd must be a finite number >= 0 when present");
  }
  return value;
}

function requireUsageEvidence(usageUsd, source, observedAt) {
  if (source === undefined && observedAt === undefined) return;
  if (usageUsd === undefined || !USAGE_SOURCES.has(source) ||
      typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) {
    fail("INVALID_INPUT", "usage provenance requires an amount, source, and observedAt timestamp");
  }
}

// Token counts are validated per bucket. A bucket that was never reported
// stays absent; an explicit zero is a reported zero and is preserved.
function requireUsageTokens(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("INVALID_INPUT", "usageTokens must be an object when present");
  }
  const out = {};
  let present = false;
  for (const field of USAGE_TOKEN_NUMERIC_FIELDS) {
    const count = value[field];
    if (count === undefined || count === null) {
      out[field] = null;
      continue;
    }
    if (!Number.isSafeInteger(count) || count < 0) {
      fail("INVALID_INPUT", `usageTokens.${field} must be a non-negative integer when present`);
    }
    out[field] = count;
    present = true;
  }
  // A record with no usable count is not evidence; storing it would create a
  // token record that says nothing.
  if (!present) fail("INVALID_INPUT", "usageTokens must carry at least one count");
  if (value.source !== undefined && value.source !== null && !USAGE_TOKEN_SOURCES.includes(value.source)) {
    fail("INVALID_INPUT", "usageTokens.source must be a known usage source when present");
  }
  if (value.observedAt !== undefined && value.observedAt !== null &&
      (typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt)))) {
    fail("INVALID_INPUT", "usageTokens.observedAt must be a parseable timestamp when present");
  }
  out.source = value.source ?? null;
  out.observedAt = value.observedAt ?? null;
  if ([CLAUDE_USAGE_METHOD, MCODE_USAGE_METHOD].includes(value.method)) out.method = value.method;
  return out;
}

// The request-rate summary is validated as a whole. It is a measurement of
// the child's own requests, so a malformed rate is refused rather than
// repaired: a repaired rate would be a number nobody measured.
function requireUsageSpeed(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("INVALID_INPUT", "usageSpeed must be an object when present");
  }
  const out = {};
  // A rate is only a measurement with the mean, the median and the sample
  // size together. A partial record is refused rather than completed.
  for (const field of ["meanTokensPerSecond", "medianTokensPerSecond"]) {
    const rate = value[field];
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
      fail("INVALID_INPUT", `usageSpeed.${field} must be a finite non-negative rate`);
    }
    out[field] = rate;
  }
  if (!Number.isSafeInteger(value.requestCount) || value.requestCount < 1) {
    fail("INVALID_INPUT", "usageSpeed.requestCount must be a positive integer");
  }
  out.requestCount = value.requestCount;
  if (value.source !== undefined && value.source !== null && !["agent-artifact", "broker-observed", "agent-session"].includes(value.source)) {
    fail("INVALID_INPUT", "usageSpeed.source must be an observed usage source when present");
  }
  if (value.observedAt !== undefined && value.observedAt !== null &&
      (typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt)))) {
    fail("INVALID_INPUT", "usageSpeed.observedAt must be a parseable timestamp when present");
  }
  // The non-reasoning split travels only where the route states how its
  // reasoning count relates to its output count. A malformed rate is refused
  // rather than repaired.
  for (const field of ["meanNonReasoningTokensPerSecond", "medianNonReasoningTokensPerSecond"]) {
    const rate = value[field];
    if (rate === undefined || rate === null) continue;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
      fail("INVALID_INPUT", `usageSpeed.${field} must be a finite non-negative rate`);
    }
    out[field] = rate;
  }
  if (value.nonReasoningRequestCount !== undefined && value.nonReasoningRequestCount !== null) {
    if (!Number.isSafeInteger(value.nonReasoningRequestCount) || value.nonReasoningRequestCount < 1) {
      fail("INVALID_INPUT", "usageSpeed.nonReasoningRequestCount must be a positive integer");
    }
    out.nonReasoningRequestCount = value.nonReasoningRequestCount;
  }
  // The host's own reconstruction of the last request's size.
  if (value.lastRequestTokens !== undefined && value.lastRequestTokens !== null) {
    if (!Number.isSafeInteger(value.lastRequestTokens) || value.lastRequestTokens < 1) {
      fail("INVALID_INPUT", "usageSpeed.lastRequestTokens must be a positive integer");
    }
    out.lastRequestTokens = value.lastRequestTokens;
  }
  out.source = value.source ?? null;
  out.observedAt = value.observedAt ?? null;
  if (USAGE_SPEED_METHODS.includes(value.method)) out.method = value.method;
  return out;
}

// The in-progress measurement of a turn that is still running.
//
// It is a partial view of the same artifact tier the settled record holds, so
// it lives beside the settled record and is never merged into it: a settled
// measurement is never replaced by a partial one, and a partial one never
// withdraws a settled bucket.
//
// A live record with no measurement says nothing, so it is refused rather
// than stored as an empty observation.
function requireUsageLive(value) {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    fail("INVALID_INPUT", "usageLive must be an object when present");
  }
  const tokens = requireUsageTokens(value.tokens ?? undefined);
  const speed = requireUsageSpeed(value.speed ?? undefined);
  if (tokens === undefined && speed === undefined) {
    fail("INVALID_INPUT", "usageLive must carry a token or a rate measurement");
  }
  if (value.observedAt !== undefined && value.observedAt !== null &&
      (typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt)))) {
    fail("INVALID_INPUT", "usageLive.observedAt must be a parseable timestamp when present");
  }
  return {
    ...(tokens === undefined ? {} : { tokens }),
    ...(speed === undefined ? {} : { speed }),
    observedAt: value.observedAt ?? null,
  };
}

export function isStorableBranch(value) {
  return typeof value === "string" && BRANCH_RE.test(value) && !value.includes("..") && !value.endsWith(".");
}

function requireBranch(value) {
  if (value === undefined) return;
  if (!isStorableBranch(value)) {
    fail("INVALID_INPUT", "branch must be a bounded plain Git branch name when present");
  }
}

function hasGitCheckoutProofFields(proof) {
  return proof != null && typeof proof === "object" && !Array.isArray(proof) &&
    Object.keys(proof).filter(key => key !== "branchRef" && key !== "checkoutIncarnation").sort().join(",") ===
      "checkoutPath,gitCommonDirectory,gitCommonIdentity,gitDirectory,gitDirectoryIdentity,gitEntryIdentity,gitEntrySha256,headCommit,linkedWorktree,rootIdentity,writerId" &&
    (proof.branchRef == null || (typeof proof.branchRef === "string" && /^refs\/heads\/[^\x00-\x20\x7f]+$/u.test(proof.branchRef))) &&
    (proof.checkoutIncarnation == null || (typeof proof.checkoutIncarnation === "string" &&
      /^[1-9][0-9]*:[1-9][0-9]*$/.test(proof.checkoutIncarnation)));
}

function requireWorktree(value, label = "record.worktree") {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("STORE_CORRUPT", `${label} must be an object when present`);
  }
  const keys = Object.keys(value);
  if (WORKTREE_FIELDS.some((field) => !Object.hasOwn(value, field)) ||
      keys.some((key) => !WORKTREE_FIELDS.includes(key) && !WORKTREE_OPTIONAL_FIELDS.has(key))) {
    fail("STORE_CORRUPT", `${label} has an invalid shape`);
  }
  for (const field of ["sourcePath", "path"]) {
    const candidate = value[field];
    if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > MAX_TARGET_CHARS ||
        !path.isAbsolute(candidate) || path.normalize(candidate) !== candidate) {
      fail("STORE_CORRUPT", `${label}.${field} must be an absolute normalized path`);
    }
  }
  requireBranch(value.sourceBranch);
  requireBranch(value.branch);
  if (!COMMIT_RE.test(value.baseHead)) fail("STORE_CORRUPT", `${label}.baseHead is malformed`);
  if (!WORKTREE_LIFECYCLE_STATES.has(value.lifecycleState)) {
    fail("STORE_CORRUPT", `${label}.lifecycleState is invalid`);
  }
  if (typeof value.cleanupEligible !== "boolean") {
    fail("STORE_CORRUPT", `${label}.cleanupEligible must be boolean`);
  }
  if (value.cleanupEligible && value.lifecycleState !== "cleanup-eligible") {
    fail("STORE_CORRUPT", `${label}.cleanupEligible requires cleanup-eligible lifecycle state`);
  }
  if (!["owner-panel-selection", "native-core-project", "native-projectless-workspace"].includes(value.proofKind)) {
    fail("STORE_CORRUPT", `${label}.proofKind is invalid`);
  }
  for (const field of ["creatorChildId", "reusedFromChildId", "reusedByChildId", "transferId"]) {
    if (value[field] !== undefined) requireId(value[field], `${label}.${field}`);
  }
  if (value.ownerEpoch !== undefined &&
      (!Number.isSafeInteger(value.ownerEpoch) || value.ownerEpoch < 1)) {
    fail("STORE_CORRUPT", `${label}.ownerEpoch must be a positive safe integer`);
  }
  for (const field of ["rootIdentity", "gitIdentity", "objectsIdentity"])
    if (value[field] !== undefined && !/^[0-9]+:[0-9]+$/.test(value[field]))
      fail("STORE_CORRUPT", `${label}.${field} is malformed`);
  if (value.reconstructed !== undefined && value.reconstructed !== true)
    fail("STORE_CORRUPT", `${label}.reconstructed is malformed`);
  if (value.relocated !== undefined && (value.relocated !== true || value.reconstructed !== true))
    fail("STORE_CORRUPT", `${label}.relocated is malformed`);
  for (const field of [
    "relocatedFromPath", "relocatedFromCreatorChildId", "relocatedFromBaseHead",
    "relocatedFromRootIdentity", "relocationMigrationDigest", "relocationMigratedCount",
  ]) {
    if (value[field] !== undefined && value.relocated !== true) {
      fail("STORE_CORRUPT", `${label}.${field} requires relocated worktree state`);
    }
  }
  if (value.relocatedFromPath !== undefined &&
      (typeof value.relocatedFromPath !== "string" || !path.isAbsolute(value.relocatedFromPath) ||
        value.relocatedFromPath.length > 4096 || /[\0\r\n]/.test(value.relocatedFromPath) ||
        value.relocatedFromPath === value.path)) {
    fail("STORE_CORRUPT", `${label}.relocatedFromPath is malformed`);
  }
  if (value.relocatedFromCreatorChildId !== undefined) {
    requireId(value.relocatedFromCreatorChildId, `${label}.relocatedFromCreatorChildId`);
  }
  if (value.relocatedFromBaseHead !== undefined &&
      (typeof value.relocatedFromBaseHead !== "string" || !COMMIT_RE.test(value.relocatedFromBaseHead))) {
    fail("STORE_CORRUPT", `${label}.relocatedFromBaseHead is malformed`);
  }
  if (value.relocatedFromRootIdentity !== undefined &&
      !/^[0-9]+:[0-9]+$/.test(value.relocatedFromRootIdentity)) {
    fail("STORE_CORRUPT", `${label}.relocatedFromRootIdentity is malformed`);
  }
  if (value.relocationMigrationDigest !== undefined &&
      (typeof value.relocationMigrationDigest !== "string" || !REVISION_RE.test(value.relocationMigrationDigest))) {
    fail("STORE_CORRUPT", `${label}.relocationMigrationDigest must be a SHA-256 hex digest`);
  }
  if (value.relocationMigratedCount !== undefined &&
      (!Number.isSafeInteger(value.relocationMigratedCount) || value.relocationMigratedCount < 0 ||
        value.relocationMigratedCount > 100000)) {
    fail("STORE_CORRUPT", `${label}.relocationMigratedCount is malformed`);
  }
  if (value.retainedStateDigest !== undefined &&
      (typeof value.retainedStateDigest !== "string" || !REVISION_RE.test(value.retainedStateDigest))) {
    fail("STORE_CORRUPT", `${label}.retainedStateDigest must be a SHA-256 hex digest`);
  }
  if (value.scopeDigest !== undefined &&
      (typeof value.scopeDigest !== "string" || !REVISION_RE.test(value.scopeDigest))) {
    fail("STORE_CORRUPT", `${label}.scopeDigest must be a SHA-256 hex digest`);
  }
  if (value.resumeEvidenceDigest !== undefined &&
      (typeof value.resumeEvidenceDigest !== "string" || !REVISION_RE.test(value.resumeEvidenceDigest))) {
    fail("STORE_CORRUPT", `${label}.resumeEvidenceDigest must be a SHA-256 hex digest`);
  }
  if (value.scopeKind !== undefined && value.scopeKind !== "scoped-isolated") {
    fail("STORE_CORRUPT", `${label}.scopeKind is malformed`);
  }
  if (value.scopedHead !== undefined && !COMMIT_RE.test(value.scopedHead)) {
    fail("STORE_CORRUPT", `${label}.scopedHead is malformed`);
  }
  if (value.subtreeOid !== undefined && !(COMMIT_RE.test(value.subtreeOid) || /^[0-9a-f]{40,64}$/.test(value.subtreeOid))) {
    fail("STORE_CORRUPT", `${label}.subtreeOid is malformed`);
  }
  if (value.relativePath !== undefined &&
      (typeof value.relativePath !== "string" || value.relativePath.length === 0 || value.relativePath.length > 512 ||
        value.relativePath === "." || path.isAbsolute(value.relativePath) || /[\0\r\n]/.test(value.relativePath))) {
    fail("STORE_CORRUPT", `${label}.relativePath is malformed`);
  }
  if (value.projectRoot !== undefined &&
      (typeof value.projectRoot !== "string" || !path.isAbsolute(value.projectRoot) || path.normalize(value.projectRoot) !== value.projectRoot)) {
    fail("STORE_CORRUPT", `${label}.projectRoot is malformed`);
  }
  if (value.fileCount !== undefined && (!Number.isSafeInteger(value.fileCount) || value.fileCount < 0)) {
    fail("STORE_CORRUPT", `${label}.fileCount is malformed`);
  }
  if (value.projectFolder !== undefined) {
    requireProjectFolder(value.projectFolder, { projectRoot: value.projectRoot }, "STORE_CORRUPT");
  }
  const scoped = value.scopeKind === "scoped-isolated";
  if (scoped && (value.scopedHead === undefined || value.subtreeOid === undefined || value.relativePath === undefined ||
      value.projectFolder === undefined)) {
    fail("STORE_CORRUPT", `${label} scoped state is incomplete`);
  }
  if (!scoped && (value.scopedHead !== undefined || value.subtreeOid !== undefined)) {
    fail("STORE_CORRUPT", `${label} scoped state without scopeKind`);
  }
  return value;
}

function requireAgentConfig(value) {
  const fields = ["modelId", "effortId", "catalogRevision", "runtimeRevision"];
  // Older task journals stored this historical identity under a different
  // key. Accept it as data only; dispatch still requires current readiness.
  const recordedRevision = value.runtimeRevision === undefined ? value.admissionRevision : value.runtimeRevision;
  if (fields.every((field) => value[field] === undefined) && recordedRevision === undefined) return;
  for (const field of ["modelId", "effortId"]) {
    if (typeof value[field] !== "string" || value[field].length === 0 || value[field].length > 256) {
      fail("INVALID_INPUT", `${field} must be a bounded exact ACP option`);
    }
  }
  for (const [field, revision] of [["catalogRevision", value.catalogRevision], ["runtimeRevision", recordedRevision]]) {
    if (typeof revision !== "string" || !REVISION_RE.test(revision)) {
      fail("INVALID_INPUT", `${field} must be an exact revision digest`);
    }
  }
}

function requireProgress(value) {
  if (value === undefined) return;
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      !PROGRESS_KINDS.has(value.kind) || typeof value.title !== "string" ||
      value.title.length === 0 || value.title.length > 120 ||
      typeof value.status !== "string" || value.status.length === 0 || value.status.length > 32 ||
      typeof value.observedAt !== "string" || !Number.isFinite(Date.parse(value.observedAt))) {
    fail("INVALID_INPUT", "progress must be a bounded observed tool/status summary");
  }
}

function requireActivity(value, messageIds) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > MAX_ACTIVITY) fail("STORE_CORRUPT", "record.activity is malformed");
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry) ||
        !messageIds.has(entry.messageId) || !ACTIVITY_STAGES.has(entry.stage) ||
        typeof entry.at !== "string" || !Number.isFinite(Date.parse(entry.at))) {
      fail("STORE_CORRUPT", "record.activity contains an invalid event");
    }
    if (entry.steeredTurnMessageId !== undefined &&
        (entry.stage !== "steered" || entry.steeredTurnMessageId === entry.messageId ||
          !messageIds.has(entry.steeredTurnMessageId))) {
      fail("STORE_CORRUPT", "steering activity has an invalid target");
    }
    if (entry.sourceTurnId !== undefined) requireId(entry.sourceTurnId, "activity.sourceTurnId", PARENT_ID_RE);
    if ((entry.effortId === undefined) !== (entry.effortSource === undefined) ||
        entry.effortId !== undefined && (!validEffortId(entry.effortId) || !EFFORT_SOURCES.has(entry.effortSource)) ||
        entry.effortDelivered !== undefined && (entry.effortDelivered !== true || entry.effortId === undefined) ||
        entry.effortCounts !== undefined && !validEffortCounts(entry.effortCounts) ||
        entry.promptEffortCounts !== undefined && !validEffortCounts(entry.promptEffortCounts) ||
        entry.promptEffortCountsLowerBound !== undefined && entry.promptEffortCountsLowerBound !== true) {
      fail("STORE_CORRUPT", "activity effort attribution is malformed");
    }
    if (entry.stage === "local-write-complete" &&
        (!Number.isSafeInteger(entry.transportRequestId) || entry.transportRequestId < 0 ||
         typeof entry.transportObservedAt !== "string" || !Number.isFinite(Date.parse(entry.transportObservedAt)))) {
      fail("STORE_CORRUPT", "local write activity lacks an exact request and observation time");
    }
    if (entry.stage === "local-write-unconfirmed" &&
        (typeof entry.transportObservedAt !== "string" || !Number.isFinite(Date.parse(entry.transportObservedAt)) ||
         !["callback-error", "callback-timeout"].includes(entry.transportResult) ||
         (entry.transportResult === "callback-error" &&
           (!Number.isSafeInteger(entry.transportRequestId) || entry.transportRequestId < 0)) ||
         (entry.transportResult === "callback-timeout" && entry.transportRequestId !== undefined))) {
      fail("STORE_CORRUPT", "unconfirmed write activity has invalid evidence");
    }
    if (entry.stage !== "local-write-complete" && entry.stage !== "local-write-unconfirmed" &&
        (entry.transportRequestId !== undefined || entry.transportObservedAt !== undefined || entry.transportResult !== undefined)) {
      fail("STORE_CORRUPT", "non-write activity contains transport evidence");
    }
    if (entry.stage === "local-write-complete" && entry.transportResult !== undefined) {
      fail("STORE_CORRUPT", "completed local write has a failure reason");
    }
    if (entry.sourceCallId !== undefined &&
        (typeof entry.sourceCallId !== "string" || entry.sourceCallId.length === 0 ||
        entry.sourceCallId.length > 256 || entry.sourceCallId.includes("\u0000"))) {
      fail("STORE_CORRUPT", "activity.sourceCallId is malformed");
    }
    if (entry.prelaunchInterrupted !== undefined &&
        (entry.prelaunchInterrupted !== true || entry.stage !== "failed-unconfirmed")) {
      fail("STORE_CORRUPT", "prelaunch interruption evidence is malformed");
    }
    if (entry.stage === "write-denied") {
      if (!REFUSED_PATH_CLASSES.has(entry.refusedPathClass)) {
        fail("STORE_CORRUPT", "denied write activity has an invalid path class");
      }
    } else if (entry.refusedPathClass !== undefined) {
      fail("STORE_CORRUPT", "refused path class only belongs to denied write activity");
    }
  }
}

function activityEvent(record, entry, messagesById) {
  const message = messagesById?.get(entry.messageId) ?? record.messages.find((item) => item.messageId === entry.messageId);
  const { effortCounts, promptEffortCounts, promptEffortCountsLowerBound, ...row } = entry;
  return {
    ...row,
    actor: message.actor,
    method: "session/prompt",
    agent: record.agentKind,
    requestedModel: record.modelId ?? null,
    requestedEffort: record.effortId ?? null,
    runTarget: record.targetMode,
    targetPath: record.target,
  };
}

function lastActivity(record) {
  return record.activity?.length ? activityEvent(record, record.activity.at(-1)) : null;
}

function supportsOutputFolder(record) {
  return record.accessMode !== "trusted-full-host" && record.assignedWorkspace === undefined &&
    (record.targetMode === "isolated-worktree" ||
      (record.targetMode === "read-only" && typeof record.projectRoot === "string"));
}

function requireOutputFolder(value, code = "INVALID_INPUT") {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== "childIdentity,name,parentIdentity,parentPath" ||
      typeof value.parentPath !== "string" || !path.isAbsolute(value.parentPath) ||
      path.normalize(value.parentPath) !== value.parentPath || value.parentPath === "/" ||
      Buffer.byteLength(value.parentPath) > 4096 || /[\0\r\n]/.test(value.parentPath) ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.name ?? "") ||
      !/^[0-9]+:[0-9]+$/.test(value.parentIdentity ?? "") ||
      !/^[0-9]+:[0-9]+$/.test(value.childIdentity ?? ""))
    fail(code, "output folder identity is malformed");
}

function messageTiming(messages, previous) {
  const timing = { lastMessageAt: null, lastMessageActor: null, lastPromptAt: null, lastReplyAt: null, ...previous };
  for (const message of messages) {
    timing.lastMessageAt = message.createdAt;
    timing.lastMessageActor = message.actor;
    timing[message.actor === "agent" ? "lastReplyAt" : "lastPromptAt"] = message.createdAt;
  }
  return timing;
}

// The request durations of one child task.
//
// A request is one prompt the host sent and the agent's reply to it. Its
// duration is measured from the prompt the host indexed to the reply the
// agent returned, which is the wait the owner actually experiences. It is a
// stored-timestamp duration: it includes the provider's own queueing and the
// agent's tool work, so it is not pure model-generation time.
//
// The window is split where the host's own evidence splits it. The request
// leaves the host at the local write, so the time before that is the host's
// own wait and the time after it is the agent's work. A request with no local
// write evidence keeps its total and reports no split rather than a guessed
// one.
//
// Only completed requests are counted. A prompt with no reply yet is a request
// in flight, and the panel reports that as a running turn instead.
export function requestTiming(messages, activity) {
  // The per-prompt activity evidence. A prompt's own stages say what happened
  // to it: whether the request left the host, whether the agent's reply was
  // observed for it, and how the turn settled.
  //
  // The moment the request left the host. The adapter invocation is the
  // fallback for a request whose local write was never recorded.
  const stagesByMessage = new Map();
  const dispatchByMessage = new Map();
  for (const entry of activity ?? []) {
    if (!entry || typeof entry.messageId !== "string" || typeof entry.stage !== "string") continue;
    if (!stagesByMessage.has(entry.messageId)) stagesByMessage.set(entry.messageId, new Set());
    stagesByMessage.get(entry.messageId).add(entry.stage);
    if (entry.stage !== "local-write-complete" && entry.stage !== "adapter-invoked") continue;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at)) continue;
    const previous = dispatchByMessage.get(entry.messageId);
    if (previous === undefined || (entry.stage === "local-write-complete" && previous.stage !== "local-write-complete")) {
      dispatchByMessage.set(entry.messageId, { stage: entry.stage, at });
    }
  }
  const stagesOf = (messageId) => stagesByMessage.get(messageId) ?? new Set();

  // A prompt is a request of its own only when the request actually left the
  // host. A message that was never dispatched is not a request: a steer was
  // folded into a live turn, and a follow-up that was accepted but never sent
  // has no request to measure.
  //
  // A prompt that settled with a failure and no observed reply must never
  // absorb a later reply. That is the recovery case: a turn fails without a
  // reply, a queued follow-up is delivered after the session is reopened, and
  // the follow-up's reply belongs to the follow-up. Pairing the oldest
  // unanswered prompt would measure the failed turn and hide the follow-up.
  const isRequest = (message) => {
    if (!message || typeof message.messageId !== "string" || message.actor === "agent") return false;
    const stages = stagesOf(message.messageId);
    // A prompt with no activity evidence at all is a request: nothing proves
    // otherwise, and an older record carries no stages.
    if (stages.size === 0) return true;
    // A steer was folded into a live turn and a denied write never left the
    // host. Neither is a request of its own, so neither may absorb a reply.
    if (stages.has("steered") || stages.has("write-denied")) return false;
    // A prompt that settled with a failure and never produced an observed
    // reply is not waiting for one. This is the recovery case: a turn fails
    // without a reply, the session is reopened, and the queued follow-up is
    // delivered and answered. Pairing the oldest prompt would measure the
    // failed turn and hide the follow-up that actually ran.
    const settledWithFailure = stages.has("failed-unconfirmed") ||
      (stages.has("failed-after-response") && !stages.has(PROMPT_REPLY_STAGE));
    if (settledWithFailure) return false;
    return true;
  };

  const open = [];
  const consumed = new Set();
  const totals = [];
  const queueWaits = [];
  let last = null;
  for (const message of messages ?? []) {
    if (!message || typeof message.createdAt !== "string") continue;
    const at = Date.parse(message.createdAt);
    if (!Number.isFinite(at)) continue;
    if (message.actor === "agent") {
      // The reply answers the prompt whose own activity says its reply was
      // observed. That identity is exact. The oldest unanswered request is
      // only the fallback for a record whose activity evidence is missing.
      let prompt = open.find((entry) => entry.replyObserved && !consumed.has(entry.messageId));
      if (prompt === undefined) prompt = open.find((entry) => !consumed.has(entry.messageId));
      if (prompt === undefined) continue;
      consumed.add(prompt.messageId);
      const total = at - prompt.at;
      if (!Number.isSafeInteger(total) || total < 0) continue;
      const dispatch = dispatchByMessage.get(prompt.messageId);
      let queueWait = null;
      let solve = null;
      if (dispatch !== undefined) {
        const wait = dispatch.at - prompt.at;
        const work = at - dispatch.at;
        // A split that would run backwards is not a measurement, so the total
        // is kept and the split is dropped rather than reported negative.
        if (Number.isSafeInteger(wait) && wait >= 0 && Number.isSafeInteger(work) && work >= 0) {
          queueWait = wait;
          solve = work;
        }
      }
      totals.push(total);
      if (queueWait !== null) queueWaits.push(queueWait);
      last = { total, queueWait, solve, at: message.createdAt, startedAt: prompt.createdAt };
    } else if (isRequest(message)) {
      open.push({ messageId: message.messageId, at, createdAt: message.createdAt,
        replyObserved: stagesOf(message.messageId).has(PROMPT_REPLY_STAGE) });
    }
  }
  if (totals.length === 0) return null;
  const sorted = [...totals].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  const mean = totals.reduce((sum, value) => sum + value, 0) / totals.length;
  return {
    requestCount: totals.length,
    meanTotalMs: Math.round(mean),
    medianTotalMs: Math.round(median),
    // The mean host wait is over the requests that have a split, so it is
    // never divided by a request that could not be split.
    meanQueueWaitMs: queueWaits.length === 0 ? null
      : Math.round(queueWaits.reduce((sum, value) => sum + value, 0) / queueWaits.length),
    queueWaitCount: queueWaits.length,
    lastTotalMs: last.total,
    lastQueueWaitMs: last.queueWait,
    lastSolveMs: last.solve,
    observedAt: last.at,
    // The two moments that bound the last completed request: the prompt the
    // host sent and the reply the agent returned. They are the request's own
    // start and end, not the session's.
    lastStartedAt: last.startedAt,
    lastEndedAt: last.at,
  };
}

// The context information of one child task.
//
// The agent reports two numbers of its own: the tokens it is holding and the
// size of the window it holds them in. They arrive in the ACP session's
// `usage_update` notification, and the host keeps them apart from the artifact
// tier because the agents define their own token counts differently.
//
// **The reported value is not a context occupancy.** Its meaning is
// agent-defined and differs per route: Claude Code reports the turn total,
// Codex ACP the last request total, AGY a context delta that resets on
// compaction, OpenCode the session token count. Dividing one of those by the
// window and reporting the result as a filled context reports a number the
// agent never measured: Pi's cumulative session count against its window is
// not a share of the context, and it renders as more than a thousand percent.
//
// So the value is reported with the meaning its route gives it, and no
// occupancy is derived from it. The window the agent names is the selected
// model's own advertised limit, and it is reported as that.
//
// A route can also supply a host reconstruction without reporting a pair.
export function contextWindow(record) {
  const tokens = record?.usageTokens;
  const reportedTokens = nonNegativeCount(tokens?.agentReportedTokens);
  // A window of zero tokens is not a window. The reported value itself keeps
  // a zero, because AGY's context delta resets to zero.
  const windowTokens = nonNegativeCount(tokens?.agentReportedWindowTokens);
  const reportedWindowTokens = windowTokens !== null && windowTokens > 0 ? windowTokens : null;
  // The host's own reconstruction of the size of the last request the agent
  // measured. It is an estimate: a request's prompt and output are not the
  // agent's current context after a compaction or a run of tool calls.
  const speed = record ? visibleUsageSpeed(record) : null;
  const estimatedTokens = nonNegativeCount(speed?.lastRequestTokens);
  if (reportedTokens === null && reportedWindowTokens === null && estimatedTokens === null) return null;
  return {
    reportedTokens,
    // The window the agent names for the model it is running.
    reportedWindowTokens,
    // The meaning the route gives its own reported value.
    reportedMeaning: agentReportedUsageMeaning(record?.agentKind),
    // No route's reported value is a known context occupancy, so the panel has
    // no occupancy to report and never derives one from the pair.
    occupancyKnown: false,
    ratio: null,
    // The reconstructed size of the last measured request, when the host has
    // one. It is labelled an estimate wherever it is shown.
    estimatedTokens,
    estimateBasis: estimatedTokens === null ? null : "last-request-prompt-plus-output",
    source: reportedTokens !== null || reportedWindowTokens !== null ? "agent-reported" : "host-estimate",
    observedAt: typeof tokens?.observedAt === "string" ? tokens.observedAt
      : typeof speed?.observedAt === "string" ? speed.observedAt : null,
  };
}

// A count that is a finite whole number of tokens. Anything else is not a
// measurement, so it is absent rather than repaired.
function nonNegativeCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// The request-rate methods each agent kind is allowed to publish.
//
// A rate that names another method was produced by a different measurement
// and is hidden rather than shown under the wrong label.
//
// MiniMax Code has two: the broker measures the provider request from the
// host on a confined route, and the CLI's own record of the same request is
// the measurement on a trusted-host route, where no proxy is in the path.
const USAGE_SPEED_METHODS_BY_KIND = Object.freeze({
  'claude-code': [CLAUDE_USAGE_METHOD],
  mcode: [MCODE_SPEED_METHOD, MCODE_REQUEST_DURATION_SPEED_METHOD],
  'qwen-code': [QWEN_SPEED_METHOD, QWEN_REQUEST_DURATION_SPEED_METHOD],
  pi: [PI_SPEED_METHOD],
  agy: [AGY_SPEED_METHOD],
  'codex-acp': [CODEX_SPEED_METHOD],
  vibe: [VIBE_SPEED_METHOD],
});

function visibleSpeed(agentKind, speed) {
  const allowed = USAGE_SPEED_METHODS_BY_KIND[agentKind];
  return speed && (!allowed || allowed.includes(speed.method)) ? speed : undefined;
}

function visibleUsageSpeed(record) {
  return visibleSpeed(record.agentKind, record.usageSpeed);
}

// The in-progress measurement, projected for a consumer.
//
// A rate that names another method was produced by a different measurement and
// is hidden rather than shown under the wrong label, exactly as the settled
// rate is.
function visibleUsageLive(record) {
  const live = record.usageLive;
  if (live === undefined) return undefined;
  const speed = visibleSpeed(record.agentKind, live.speed);
  return {
    ...(live.tokens === undefined ? {} : { tokens: { ...live.tokens } }),
    ...(speed === undefined ? {} : { speed: { ...speed } }),
    observedAt: live.observedAt ?? null,
  };
}

function visibleUsageCost(record) {
  if (record.agentKind !== 'opencode' || record.usageSource !== 'provider-reported') return {
    usageUsd: record.usageUsd, usageSource: record.usageSource, usageObservedAt: record.usageObservedAt,
  };
  // Older OpenCode adapters treated the CLI's locally calculated session
  // cost as a provider bill, including zero when no rate was configured.
  if (record.usageUsd === 0) return {};
  return { usageUsd: record.usageUsd, usageSource: 'estimated', usageObservedAt: record.usageObservedAt };
}

const MAX_RESUME_TURN_IDS = 64;

function normalizeResumeTurnIds(...lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const value of list) {
      if (typeof value !== "string" || !PARENT_ID_RE.test(value)) continue;
      if (seen.has(value)) out.splice(out.indexOf(value), 1);
      seen.add(value);
      out.push(value);
    }
  }
  return out.length > MAX_RESUME_TURN_IDS ? out.slice(-MAX_RESUME_TURN_IDS) : out;
}

function recordResumeTurnIds(record) {
  if (!hasDurableResume(record)) return [];
  return normalizeResumeTurnIds(record.resumeTurnIds);
}

function resumeSummaryFields(record) {
  if (!hasDurableResume(record)) return {};
  const resumeTurnIds = recordResumeTurnIds(record);
  return {
    resumed: true,
    ...(resumeTurnIds.length > 0 ? { resumeTurnIds } : {}),
  };
}

function hasDurableResume(child, extra = null) {
  if (!child || typeof child !== "object") return false;
  if (child.resumeOpened === true || child.resumeState?.phase === "open") return true;
  const resumedFromChildId = extra?.resumedFromChildId ?? child.resumedFromChildId;
  if (typeof resumedFromChildId === "string" && resumedFromChildId.length > 0 &&
      typeof child.binding?.sessionId === "string" && child.binding.sessionId.length > 0) {
    return true;
  }
  return child.resumed === true;
}

// A session the app restart closed carries a reconciliation stamp, not a
// session outcome. The stamp names the turn that happened to be current when
// the host wrote it, so a session that turn never used must not be published
// as one of that turn's sessions. A turn the row has an event of its own in -
// its origin, its activity, its resume - stays.
function restartOnlyStatusTurns(record) {
  // The confirmed-complete settlement closes a restart orphan as failed, not
  // as reconciliation-required. Both stamps are host bookkeeping, so both
  // stay out of the published attribution; genuine failures keep their turn.
  const isRestartStatus = record.status === "reconciliation-required" ||
    (record.status === "failed" &&
     record.progress?.title === RECONCILIATION_PROGRESS.APP_RESTART_INTERRUPTED_COMPLETE);
  if (!isRestartStatus) return [];
  if (!isAppRestartReconciliation(record.progress)) return [];
  const statusTurns = Array.isArray(record.statusTurnIds) ? record.statusTurnIds : [];
  if (statusTurns.length === 0) return [];
  const activityTurns = new Set((record.activity || []).map((entry) => entry && entry.sourceTurnId));
  const resumeTurns = new Set(Array.isArray(record.resumeTurnIds) ? record.resumeTurnIds : []);
  const isRestartOnly = (turnId) => typeof turnId === "string" && turnId.length > 0 &&
    turnId !== record.originTurnId && !activityTurns.has(turnId) && !resumeTurns.has(turnId);
  // New hosts record exactly which turn (if any) they stamped, or null when
  // they suppressed the stamp. Strip only that recorded turn.
  if (record.restartStampTurnId === null) return [];
  if (typeof record.restartStampTurnId === "string")
    return isRestartOnly(record.restartStampTurnId) ? [record.restartStampTurnId] : [];
  // Legacy hosts stamped the restart turn as the record's latest status
  // event. Strip at most that trailing entry: earlier entries are genuine
  // failure/closure/cancellation turns and must stay published.
  const last = statusTurns[statusTurns.length - 1];
  if (!isRestartOnly(last)) return [];
  return [last];
}

// The turns a record's own status events name. A restart stamp is a host
// bookkeeping event: it is not one of them.
function statusEventTurnIds(record) {
  const statusTurns = Array.isArray(record.statusTurnIds) ? record.statusTurnIds : [];
  const restartOnly = new Set(restartOnlyStatusTurns(record));
  if (!restartOnly.size) return statusTurns;
  return statusTurns.filter((turnId) => !restartOnly.has(turnId));
}

function childSummary(record) {
  const turnIds = [...new Set([...(record.activity || []).map((entry) => entry.sourceTurnId),
    ...statusEventTurnIds(record), ...recordResumeTurnIds(record)]
    .filter((value) => typeof value === "string" && value.length > 0))].slice(-64);
  const timing = requestTiming(record.messages, record.activity);
  const context = contextWindow(record);
  return {
    childId: record.childId,
    parentTaskId: record.parentTaskId,
    agentKind: record.agentKind,
    targetMode: record.targetMode,
    ...(record.accessMode === undefined ? {} : { accessMode: record.accessMode }),
    ...(record.trustedHostRouteId === undefined ? {} : { trustedHostRouteId: record.trustedHostRouteId }),
    ...(record.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
    ...(record.deepSeekTeamwork === true ? { deepSeekTeamwork: true } : {}),
    ...(record.fastMode === true ? { fastMode: true } : {}),
    target: record.target,
    ...(record.projectRoot === undefined ? {} : { projectRoot: record.projectRoot }),
    ...(record.trustedWorkspaceIdentity === undefined ? {} : { trustedWorkspaceIdentity: record.trustedWorkspaceIdentity }),
    ...(record.assignedWorkspace === undefined ? {} : { assignedWorkspace: structuredClone(record.assignedWorkspace) }),
    ...(record.projectFolder === undefined ? {} : { projectFolder: structuredClone(record.projectFolder) }),
    ...(record.outputFolder === undefined ? {} : { outputFolder: structuredClone(record.outputFolder) }),
    ...(record.continuity === undefined ? {} : { continuity: structuredClone(record.continuity) }),
    ...(record.label === undefined ? {} : { label: record.label }),
    ...(record.currentPurpose === undefined ? {} : { currentPurpose: record.currentPurpose }),
    ...(record.reopenedFromChildId === undefined ? {} : { reopenedFromChildId: record.reopenedFromChildId }),
    ...(record.resumedFromChildId === undefined ? {} : { resumedFromChildId: record.resumedFromChildId }),
    ...(record.resumeState === undefined ? {} : { resumeState: { ...record.resumeState } }),
    ...(record.autoBoundResumeKey === undefined ? {} : { autoBoundResumeKey: record.autoBoundResumeKey }),
    ...(record.resumeOpened === true ? { resumeOpened: true } : {}),
    ...resumeSummaryFields(record),
    ...(record.sessionHomeChildId === undefined ? {} : { sessionHomeChildId: record.sessionHomeChildId }),
    ...(record.binding?.sessionHomeIdentity === undefined ? {} : { resumeHomeVerified: true }),
    createdAt: record.messages[0].createdAt,
    messageTiming: record.messageTiming ?? messageTiming(record.messages),
    // The request durations the host's own journal holds. It is derived from
    // the stored messages and activity, so it is never a second record of the
    // same fact.
    ...(timing === null ? {} : { requestTiming: timing }),
    // The context window the agent itself reported. It is derived from the
    // reported pair the usage record already holds, so the store keeps one
    // record of the same fact.
    ...(context === null ? {} : { contextWindow: context }),
    ...(record.originTurnId === undefined ? {} : { originTurnId: record.originTurnId }),
    turnIds,
    councilAssignments: councilAssignments(record),
    ...(record.modelId === undefined ? {} : {
      modelId: record.modelId, effortId: record.effortId,
      ...(record.allowedReasoningEfforts === undefined ? {} : { allowedReasoningEfforts: record.allowedReasoningEfforts.slice() }),
      catalogRevision: record.catalogRevision, runtimeRevision: record.runtimeRevision,
    }),
    ...(record.branch === undefined ? {} : { branch: record.branch }),
    ...(record.readOnlyBranch === undefined ? {} : { readOnlyBranch: { ...record.readOnlyBranch } }),
    ...(record.currentCheckout === undefined ? {} : { currentCheckout: { ...record.currentCheckout } }),
    ...(record.worktree === undefined ? {} : { worktree: Object.freeze({ ...record.worktree }) }),
    status: record.status,
    ...Object.fromEntries(Object.entries(visibleUsageCost(record)).filter(([, value]) => value !== undefined)),
    ...(record.usageTokens === undefined ? {} : { usageTokens: { ...record.usageTokens } }),
    ...(visibleUsageSpeed(record) === undefined ? {} : { usageSpeed: { ...visibleUsageSpeed(record) } }),
    ...(record.usageLive === undefined ? {} : { usageLive: visibleUsageLive(record) }),
    ...(record.progress === undefined ? {} : { progress: { ...record.progress } }),
    lastActivity: lastActivity(record),
    ...observedSessionConfig(record.binding),
    ...effortSummary(record),
  };
}

async function assertNotSymlink(p, label) {
  const st = await fs.lstat(p);
  if (st.isSymbolicLink()) fail("INVALID_ROOT", `${label} must not be a symlink: ${p}`);
  return st;
}

function childPath(dir, childId) {
  requireId(childId, "childId");
  return path.join(dir, `${childId}.json`);
}

function snapshot(record, { includeMessages = true } = {}) {
  const messagesById = includeMessages
    ? new Map(record.messages.map((message) => [message.messageId, message]))
    : null;
  const child = {
    childId: record.childId,
    parentTaskId: record.parentTaskId,
    createdAt: record.messages[0].createdAt,
    agentKind: record.agentKind,
    targetMode: record.targetMode,
    ...(record.accessMode === undefined ? {} : { accessMode: record.accessMode }),
    ...(record.trustedHostRouteId === undefined ? {} : { trustedHostRouteId: record.trustedHostRouteId }),
    ...(record.toolNetworkDisabled === true ? { toolNetworkDisabled: true } : {}),
    ...(record.deepSeekTeamwork === true ? { deepSeekTeamwork: true } : {}),
    ...(record.fastMode === true ? { fastMode: true } : {}),
    target: record.target,
    ...(record.projectRoot === undefined ? {} : { projectRoot: record.projectRoot }),
    ...(record.trustedWorkspaceIdentity === undefined ? {} : { trustedWorkspaceIdentity: record.trustedWorkspaceIdentity }),
    ...(record.assignedWorkspace === undefined ? {} : { assignedWorkspace: structuredClone(record.assignedWorkspace) }),
    ...(record.projectFolder === undefined ? {} : { projectFolder: structuredClone(record.projectFolder) }),
    ...(record.outputFolder === undefined ? {} : { outputFolder: structuredClone(record.outputFolder) }),
    ...(record.continuity === undefined ? {} : { continuity: structuredClone(record.continuity) }),
    ...(record.label === undefined ? {} : { label: record.label }),
    ...(record.assignmentSummary === undefined ? {} : { assignmentSummary: record.assignmentSummary }),
    ...(record.currentPurpose === undefined ? {} : { currentPurpose: record.currentPurpose }),
    ...(record.reopenedFromChildId === undefined ? {} : { reopenedFromChildId: record.reopenedFromChildId }),
    ...(record.resumedFromChildId === undefined ? {} : { resumedFromChildId: record.resumedFromChildId }),
    ...(record.resumeState === undefined ? {} : { resumeState: { ...record.resumeState } }),
    ...(record.retiredResumeAttemptId === undefined ? {} : { retiredResumeAttemptId: record.retiredResumeAttemptId }),
    ...(record.autoBoundResumeKey === undefined ? {} : { autoBoundResumeKey: record.autoBoundResumeKey }),
    ...(record.resumeOpened === true ? { resumeOpened: true } : {}),
    ...resumeSummaryFields(record),
    ...(record.sessionHomeChildId === undefined ? {} : { sessionHomeChildId: record.sessionHomeChildId }),
    ...(record.originTurnId === undefined ? {} : { originTurnId: record.originTurnId }),
    ...(record.statusTurnIds === undefined ? {} : { statusTurnIds: record.statusTurnIds.slice() }),
    ...(record.restartStampTurnId === undefined ? {} : { restartStampTurnId: record.restartStampTurnId }),
    ...(record.modelId === undefined ? {} : {
      modelId: record.modelId,
      effortId: record.effortId,
      ...(record.allowedReasoningEfforts === undefined ? {} : { allowedReasoningEfforts: record.allowedReasoningEfforts.slice() }),
      catalogRevision: record.catalogRevision,
      runtimeRevision: record.runtimeRevision,
    }),
    ...(record.progress === undefined ? {} : { progress: { ...record.progress } }),
    ...(record.branch === undefined ? {} : { branch: record.branch }),
    ...(record.readOnlyBranch === undefined ? {} : { readOnlyBranch: { ...record.readOnlyBranch } }),
    ...(record.currentCheckout === undefined ? {} : { currentCheckout: { ...record.currentCheckout } }),
    ...(record.worktree === undefined ? {} : { worktree: Object.freeze({ ...record.worktree }) }),
    status: record.status,
    ...(includeMessages ? {
      messages: record.messages.map((m) => ({ ...m })),
      activity: (record.activity ?? []).map((entry) => activityEvent(record, entry, messagesById)),
    } : {}),
    lastActivity: lastActivity(record),
    ...effortSummary(record),
  };
  // The request durations the host's own journal holds. It is derived from the
  // stored messages and activity, so it is never a second record of the same
  // fact.
  const timing = requestTiming(record.messages, record.activity);
  if (timing !== null) child.requestTiming = timing;
  // The context window the agent itself reported, derived from the reported
  // pair the usage record already holds.
  const context = contextWindow(record);
  if (context !== null) child.contextWindow = context;
  if (record.binding !== undefined) child.binding = { ...record.binding };
  Object.assign(child, observedSessionConfig(record.binding));
  for (const [key, value] of Object.entries(visibleUsageCost(record))) if (value !== undefined) child[key] = value;
  if (record.usageTokens !== undefined) child.usageTokens = { ...record.usageTokens };
  const speed = visibleUsageSpeed(record);
  if (speed !== undefined) child.usageSpeed = { ...speed };
  // The in-progress measurement is published beside the settled one. The
  // consumer decides which one is current by their observation times.
  if (record.usageLive !== undefined) {
    child.usageLive = visibleUsageLive(record);
  }
  return Object.freeze(child);
}

function requireReadOnlyBranch(value, { targetMode, accessMode, projectRoot }, code = "INVALID_INPUT") {
  if (targetMode !== "read-only" || accessMode === "trusted-full-host" || typeof projectRoot !== "string" ||
      value == null || typeof value !== "object" || Array.isArray(value) ||
      typeof value.name !== "string" || value.name.length === 0 || value.name.length > 255 ||
      typeof value.commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.commit) ||
      (value.checkoutIdentity !== undefined && (typeof value.checkoutIdentity !== "string" ||
        value.checkoutIdentity.length === 0 || value.checkoutIdentity.length > 20000)))
    fail(code, "read-only branch pin is malformed");
}

function validateRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("STORE_CORRUPT", "record must be an object");
  requireId(value.childId, "record.childId");
  if (typeof value.parentTaskId !== "string" || !PARENT_ID_RE.test(value.parentTaskId)) {
    fail("STORE_CORRUPT", "record.parentTaskId is malformed");
  }
  requireBoundedString(value.agentKind, "record.agentKind", MAX_FIELD_CHARS);
  requireTargetMode(value.targetMode);
  requireAccessMode(value.accessMode, value.targetMode);
  if (value.trustedHostRouteId !== undefined) {
    if (value.accessMode !== "trusted-full-host") fail("STORE_CORRUPT", "record.trustedHostRouteId requires trusted host access");
    requireBoundedString(value.trustedHostRouteId, "record.trustedHostRouteId", MAX_FIELD_CHARS);
  }
  if (value.toolNetworkDisabled !== undefined &&
      (value.toolNetworkDisabled !== true || value.accessMode === "trusted-full-host"))
    fail("STORE_CORRUPT", "record.toolNetworkDisabled is malformed");
  if (value.deepSeekTeamwork !== undefined && (value.deepSeekTeamwork !== true || value.agentKind !== "deepseek"))
    fail("STORE_CORRUPT", "record.deepSeekTeamwork is malformed");
  if (!validAllowedReasoningEfforts(value.allowedReasoningEfforts)) fail("STORE_CORRUPT", "invalid reasoning effort allowlist");
  if (value.fastMode !== undefined && (value.fastMode !== true || value.agentKind !== "codex-acp"))
    fail("STORE_CORRUPT", "record.fastMode is malformed");
  requireOptionalLabel(value.label, "record.label");
  requireOptionalLabel(value.currentPurpose, "record.currentPurpose");
  validateContinuity(value.continuity);
  if (value.reopenedFromChildId !== undefined) requireId(value.reopenedFromChildId, "record.reopenedFromChildId");
  if (value.resumedFromChildId !== undefined) requireId(value.resumedFromChildId, "record.resumedFromChildId");
  if (value.sessionHomeChildId !== undefined) requireId(value.sessionHomeChildId, "record.sessionHomeChildId");
  if (value.assignedWorkspace !== undefined) requireAssignedWorkspace(value.assignedWorkspace, value, "STORE_CORRUPT");
  if (value.projectFolder !== undefined) requireProjectFolder(value.projectFolder, value, "STORE_CORRUPT");
  if (value.readOnlyBranch !== undefined) requireReadOnlyBranch(value.readOnlyBranch, value, "STORE_CORRUPT");
  if (value.outputFolder !== undefined) {
    requireOutputFolder(value.outputFolder, "STORE_CORRUPT");
    if (!supportsOutputFolder(value))
      fail("STORE_CORRUPT", "output folder requires a sandboxed read-only project checkout or isolated worktree");
  }
  if (value.trustedWorkspaceIdentity !== undefined &&
      (value.accessMode !== "trusted-full-host" || !(value.targetMode === "read-only" ||
        value.targetMode === "current-branch" && (value.assignedWorkspace?.access === "read-write" || value.projectFolder !== undefined)) ||
       !/^[0-9]+:[0-9]+$/.test(value.trustedWorkspaceIdentity)))
    fail("STORE_CORRUPT", "record trusted workspace identity is malformed");
  if (typeof value.target !== "string" || value.target.length > MAX_TARGET_CHARS) {
    fail("STORE_CORRUPT", "record.target is malformed");
  }
  requireBranch(value.branch);
  if (value.currentCheckout !== undefined && !(value.targetMode === "current-branch" && value.projectFolder !== undefined) &&
      (value.targetMode !== "current-branch" || !hasGitCheckoutProofFields(value.currentCheckout) ||
       value.currentCheckout.checkoutPath !== value.target || value.currentCheckout.checkoutPath !== value.projectRoot ||
       !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.currentCheckout.headCommit ?? "") ||
       !/^[0-9]+:[0-9]+$/.test(value.currentCheckout.rootIdentity ?? "") ||
       !/^[0-9]+:[0-9]+$/.test(value.currentCheckout.gitEntryIdentity ?? "") ||
       !/^[0-9]+:[0-9]+$/.test(value.currentCheckout.gitDirectoryIdentity ?? "") ||
       !/^[0-9]+:[0-9]+$/.test(value.currentCheckout.gitCommonIdentity ?? "") ||
       typeof value.currentCheckout.linkedWorktree !== "boolean" ||
       (value.currentCheckout.linkedWorktree ? !/^[a-f0-9]{64}$/.test(value.currentCheckout.gitEntrySha256 ?? "") : value.currentCheckout.gitEntrySha256 !== null) ||
       ![value.currentCheckout.gitDirectory, value.currentCheckout.gitCommonDirectory].every(value =>
         typeof value === "string" && path.isAbsolute(value) && path.normalize(value) === value && !/[\0\r\n]/.test(value)) ||
       typeof value.currentCheckout.writerId !== "string" || !value.currentCheckout.writerId ||
       value.currentCheckout.writerId.length > 256 || /[\0\r\n]/.test(value.currentCheckout.writerId)))
    fail("STORE_CORRUPT", "record.currentCheckout is malformed");
  if (value.worktree !== undefined) {
    requireWorktree(value.worktree);
    if (value.targetMode !== "isolated-worktree") {
      fail("STORE_CORRUPT", "record.worktree requires isolated-worktree targetMode");
    }
  }
  if (value.originTurnId !== undefined) requireId(value.originTurnId, "record.originTurnId", PARENT_ID_RE);
  if (value.statusTurnIds !== undefined) {
    if (!Array.isArray(value.statusTurnIds) || value.statusTurnIds.length > 64)
      fail("STORE_CORRUPT", "record.statusTurnIds is malformed");
    for (const turnId of value.statusTurnIds) requireId(turnId, "record.statusTurnIds entry", PARENT_ID_RE);
  }
  if (value.restartStampTurnId !== undefined && value.restartStampTurnId !== null)
    requireId(value.restartStampTurnId, "record.restartStampTurnId", PARENT_ID_RE);
  if (value.projectRoot !== undefined && (typeof value.projectRoot !== "string" ||
      !path.isAbsolute(value.projectRoot) || value.projectRoot.length > 4096 || /[\0\r\n]/.test(value.projectRoot)))
    fail("STORE_CORRUPT", "record.projectRoot is malformed");
  requireAgentConfig(value);
  requireProgress(value.progress);
  requireStatus(value.status);
  if (value.resumeTurnIds !== undefined) {
    if (!Array.isArray(value.resumeTurnIds) || value.resumeTurnIds.length === 0 ||
        value.resumeTurnIds.length > MAX_RESUME_TURN_IDS || !hasDurableResume(value)) {
      fail("STORE_CORRUPT", "record.resumeTurnIds is malformed");
    }
    for (const turnId of value.resumeTurnIds) {
      requireId(turnId, "record.resumeTurnIds entry", PARENT_ID_RE);
    }
  }
  if (value.retiredResumeAttemptId !== undefined)
    requireId(value.retiredResumeAttemptId, "record.retiredResumeAttemptId");
  if (value.autoBoundResumeKey !== undefined && !/^[a-f0-9]{64}$/.test(value.autoBoundResumeKey))
    fail("INVALID_INPUT", "invalid automatic resume key");
  if (value.resumeState !== undefined) {
    const resume = value.resumeState;
    if (!resume || typeof resume !== "object" || Array.isArray(resume) ||
        !["starting", "bound", "open"].includes(resume.phase) ||
        !["succeeded", "failed", "cancelled", "running"].includes(resume.previousStatus))
      fail("STORE_CORRUPT", "record.resumeState is malformed");
    requireId(resume.attemptId, "record.resumeState.attemptId");
    if (resume.contactPossible !== undefined && typeof resume.contactPossible !== "boolean" ||
        resume.promptFree !== undefined && typeof resume.promptFree !== "boolean" ||
        resume.automaticBoundResume !== undefined && (resume.automaticBoundResume !== true || resume.promptFree !== true))
      fail("STORE_CORRUPT", "record.resumeState contact evidence is malformed");
    if (resume.boundTrustedHostRouteId !== undefined) {
      requireBoundedString(resume.boundTrustedHostRouteId, "record.resumeState.boundTrustedHostRouteId", MAX_FIELD_CHARS);
    }
    if (resume.priorCurrentCheckout !== undefined && resume.priorCurrentCheckout !== null) {
      const prior = resume.priorCurrentCheckout;
      if (!hasGitCheckoutProofFields(prior) ||
          typeof prior.checkoutPath !== "string" || !path.isAbsolute(prior.checkoutPath) ||
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(prior.headCommit ?? "") ||
          typeof prior.writerId !== "string" || !prior.writerId || prior.writerId.length > 256)
        fail("STORE_CORRUPT", "record.resumeState prior checkout is malformed");
    }
    if (resume.priorProjectRoot !== undefined && resume.priorProjectRoot !== null) {
      const priorRoot = resume.priorProjectRoot;
      if (typeof priorRoot !== "string" || !path.isAbsolute(priorRoot) ||
          priorRoot.length > 4096 || /[\0\r\n]/.test(priorRoot))
        fail("STORE_CORRUPT", "record.resumeState prior project root is malformed");
    }
    for (const key of ["previousRuntimeRevision", "previousCatalogRevision"]) {
      if (resume[key] !== undefined && !REVISION_RE.test(resume[key]))
        fail("STORE_CORRUPT", "record.resumeState revision is malformed");
    }
    if (resume.sourceTurnId !== undefined) requireId(resume.sourceTurnId, "record.resumeState.sourceTurnId", PARENT_ID_RE);
    if (resume.promptMessageId !== undefined) requireId(resume.promptMessageId, "record.resumeState.promptMessageId");
    if (resume.phase === "open") {
      requireId(resume.lastPromptMessageId, "record.resumeState.lastPromptMessageId");
      requireBoundedString(resume.connectionId, "record.resumeState.connectionId", MAX_FIELD_CHARS);
    } else if (resume.lastPromptMessageId !== undefined || resume.connectionId !== undefined) {
      fail("STORE_CORRUPT", "incomplete resume has an open marker");
    }
  }
  if (value.resumeOpened !== undefined && value.resumeOpened !== true) {
    fail("STORE_CORRUPT", "record.resumeOpened is malformed");
  }
  if (value.messageTiming !== undefined) {
    const timing = value.messageTiming;
    if (!timing || typeof timing !== "object" || Array.isArray(timing) ||
        Object.keys(timing).sort().join(",") !== "lastMessageActor,lastMessageAt,lastPromptAt,lastReplyAt" ||
        !ACTORS.has(timing.lastMessageActor) ||
        ![timing.lastMessageAt, timing.lastPromptAt, timing.lastReplyAt].every((at) =>
          at === null || typeof at === "string" && Number.isFinite(Date.parse(at))) ||
        timing.lastMessageAt === null) fail("STORE_CORRUPT", "record.messageTiming is malformed");
  }
  if (!Array.isArray(value.messages) || value.messages.length === 0 || value.messages.length > MAX_MESSAGES) {
    fail("STORE_CORRUPT", "record.messages is malformed");
  }
  const seen = new Set();
  for (const m of value.messages) {
    if (m === null || typeof m !== "object") fail("STORE_CORRUPT", "record message must be an object");
    requireId(m.messageId, "record message.messageId");
    if (seen.has(m.messageId)) fail("STORE_CORRUPT", "record has duplicate messageId");
    seen.add(m.messageId);
    if (!ACTORS.has(m.actor)) fail("STORE_CORRUPT", "record message.actor is malformed");
    if (typeof m.text !== "string" || m.text.length === 0 || Buffer.byteLength(m.text, "utf8") > MAX_TEXT_BYTES) {
      fail("STORE_CORRUPT", "record message.text is malformed");
    }
    if (typeof m.createdAt !== "string" || !Number.isFinite(Date.parse(m.createdAt))) {
      fail("STORE_CORRUPT", "record message.createdAt is malformed");
    }
  }
  requireActivity(value.activity, seen);
  if (value.binding !== undefined) {
    if (value.binding === null || typeof value.binding !== "object" || Array.isArray(value.binding)) {
      fail("STORE_CORRUPT", "record.binding must be an object when present");
    }
    for (const key of ["sessionId", "connectionId", "provider", "model"]) {
      requireBoundedString(value.binding[key], `record.binding.${key}`, MAX_FIELD_CHARS);
    }
    const observed = ["observedModelId", "observedEffortId", "observedConfigSource", "observedConfigAt"];
    if (observed.some((key) => value.binding[key] !== undefined)) {
      requireBoundedString(value.binding.observedModelId, "record.binding.observedModelId", 256);
      if (!allowsObservedModelOnly(value.agentKind, value.effortId, value.binding.observedConfigSource, value.binding.observedEffortId))
        requireBoundedString(value.binding.observedEffortId, "record.binding.observedEffortId", 256);
      if (!observedConfigProvenance(value.binding.observedConfigSource, value.agentKind) ||
          typeof value.binding.observedConfigAt !== "string" ||
          !Number.isFinite(Date.parse(value.binding.observedConfigAt))) {
        fail("STORE_CORRUPT", "record.binding observed config needs ACP echo provenance and timestamp");
      }
    }
    if (value.binding.runtimeDigest !== undefined) {
      requireBoundedString(value.binding.runtimeDigest, "record.binding.runtimeDigest", 64);
      if (!REVISION_RE.test(value.binding.runtimeDigest)) {
        fail("STORE_CORRUPT", "record.binding.runtimeDigest must be a SHA-256 hex digest");
      }
    }
    if (value.binding.sessionHomeIdentity !== undefined &&
        !/^[0-9]+:[0-9]+$/u.test(value.binding.sessionHomeIdentity)) {
      fail("STORE_CORRUPT", "record.binding.sessionHomeIdentity must be a device and inode");
    }
  }
  if (value.usageUsd !== undefined) requireUsage(value.usageUsd);
  requireUsageEvidence(value.usageUsd, value.usageSource, value.usageObservedAt);
  if (value.usageTokens !== undefined) value.usageTokens = requireUsageTokens(value.usageTokens);
  if (value.usageSpeed !== undefined) value.usageSpeed = requireUsageSpeed(value.usageSpeed);
  if (value.usageLive !== undefined) value.usageLive = requireUsageLive(value.usageLive);
  return value;
}

function mint(prefix) {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

// Legacy records have no sidecar index. Their first two JSON fields were
// written by this store in fixed order, so the worker can skip unrelated
// records from a small header read. Any unfamiliar layout is fully parsed in
// the worker before deciding ownership; no valid format is silently skipped.
async function scanTaskSummaries(dir, parentTaskId) {
  const directory = await fs.lstat(dir);
  if (directory.isSymbolicLink() || !directory.isDirectory()) fail("STORE_CORRUPT", "records directory is unsafe");
  const children = [];
  for (const name of await fs.readdir(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    const handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      if (!(await handle.stat()).isFile()) fail("STORE_CORRUPT", "child record is not a regular file");
      const header = Buffer.alloc(1024);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      const match = /^\{"childId":"([A-Za-z0-9_-]{1,128})","parentTaskId":"([A-Za-z0-9:._-]{1,256})",/.exec(
        header.toString("utf8", 0, bytesRead));
      if (match && name === `${match[1]}.json` && match[2] !== parentTaskId) continue;
      let record;
      try { record = validateRecord(JSON.parse(await handle.readFile("utf8"))); }
      catch { fail("STORE_CORRUPT", "unreadable child record"); }
      if (name !== `${record.childId}.json`) fail("STORE_CORRUPT", "record identity does not match filename");
      if (record.parentTaskId === parentTaskId) children.push(childSummary(record));
    } finally {
      await handle.close();
    }
  }
  children.sort((a, b) => a.childId.localeCompare(b.childId));
  return children;
}

if (!isMainThread && workerData?.kind === "acp-task-summary-scan") {
  scanTaskSummaries(workerData.dir, workerData.parentTaskId).then(
    (children) => parentPort.postMessage({ ok: true, children }),
    (error) => parentPort.postMessage({ ok: false, code: error?.code ?? "STORE_CORRUPT",
      reason: error instanceof Error ? error.message : "task summary scan failed" }),
  );
}

export function createChildTaskStore({ rootDir, storageBackend } = {}) {
  if (typeof rootDir !== "string" || !path.isAbsolute(rootDir)) fail("INVALID_ROOT", "rootDir must be an absolute path");
  const root = path.resolve(rootDir);
  const dir = path.join(root, "children");
  let ready = null;
  let tail = Promise.resolve();
  const taskSummaries = new Map();

  async function ensureTaskSummaries(parentTaskId) {
    if (taskSummaries.has(parentTaskId)) return;
    await ensureReady();
    await assertNotSymlink(root, "rootDir");
    await assertNotSymlink(dir, "records directory");
    const children = await new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { kind: "acp-task-summary-scan", dir, parentTaskId },
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        worker.terminate().catch(() => {});
        reject(new ChildTaskStoreError("SCAN_TIMEOUT", "ACP task summary scan timed out; no partial list was returned"));
      }, TASK_SCAN_TIMEOUT_MS);
      function settle(action, value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        action(value);
      }
      worker.once("message", (result) => {
        if (result?.ok === true && Array.isArray(result.children) &&
            result.children.every((item) => item?.parentTaskId === parentTaskId)) {
          settle(resolve, result.children);
        } else {
          settle(reject, new ChildTaskStoreError(result?.code ?? "STORE_CORRUPT",
            result?.reason ?? "ACP task summary scan returned no verified list"));
        }
      });
      worker.once("error", (error) => settle(reject, error));
      worker.once("exit", () => settle(reject,
        new ChildTaskStoreError("SCAN_FAILED", "ACP task summary worker exited before a verified list")));
    });
    taskSummaries.set(parentTaskId, new Map(children.map((item) => [item.childId, item])));
  }

  async function ensureSafeDirectory(p) {
    const parsed = path.parse(p);
    let current = parsed.root;
    for (const part of p.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      let st;
      try {
        st = await fs.lstat(current);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        await fs.mkdir(current, { mode: 0o700 });
        st = await fs.lstat(current);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        fail("INVALID_ROOT", `store path component is not a plain directory: ${current}`);
      }
    }
  }

  async function ensureReady() {
    if (!ready) {
      ready = (async () => {
        await ensureSafeDirectory(dir);
        await assertNotSymlink(root, "rootDir");
        await assertNotSymlink(dir, "records directory");
        // Crash recovery: drop unlinked partial writes; never promote them.
        const entries = await fs.readdir(dir);
        for (const name of entries.filter((n) => n.endsWith(".tmp"))) {
          const file = path.join(dir, name);
          if ((await fs.lstat(file)).isSymbolicLink()) fail("STORE_CORRUPT", "symlinked temporary record");
          await fs.unlink(file);
        }
      })();
    }
    return ready;
  }

  function serialize(fn) {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  }

  async function load(childId) {
    if (storageBackend) return validateRecord(await storageBackend.load(childId));
    await ensureReady();
    await assertNotSymlink(root, "rootDir");
    await assertNotSymlink(dir, "records directory");
    const file = childPath(dir, childId);
    await assertNotSymlink(file, "record").catch((error) => {
      if (error?.code === "ENOENT") fail("NOT_FOUND", `unknown childId: ${childId}`);
      throw error;
    });
    let raw;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") fail("NOT_FOUND", `unknown childId: ${childId}`);
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail("STORE_CORRUPT", `record is not valid JSON: ${childId}`);
    }
    const record = validateRecord(parsed);
    if (record.childId !== childId) fail("STORE_CORRUPT", "record identity does not match filename");
    return record;
  }

  async function save(record, options) {
    validateRecord(record);
    if (storageBackend) return storageBackend.save(record, options);
    const serializedRecord = `${JSON.stringify(record)}\n`;
    await assertNotSymlink(root, "rootDir");
    await assertNotSymlink(dir, "records directory");
    const file = childPath(dir, record.childId);
    const tmp = `${file}.${process.pid}.tmp`;
    let published = false;
    try {
      const handle = await fs.open(tmp, "wx", 0o600);
      try {
        await handle.writeFile(serializedRecord, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, file);
      published = true;
      const directory = await fs.open(dir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      taskSummaries.get(record.parentTaskId)?.set(record.childId, childSummary(record));
    } catch (error) {
      // A published rename followed by a failed durability step leaves the
      // cached task view uncertain. Force its next list back through the worker.
      if (published) taskSummaries.delete(record.parentTaskId);
      throw error;
    } finally {
      if (!published) await fs.unlink(tmp).catch(() => {});
    }
  }

  async function create({ parentTaskId, agentKind, targetMode, accessMode, trustedHostRouteId, target, label, assignmentSummary, reopenedFromChildId, resumedFromChildId, sessionHomeChildId, branch, originTurnId, originCallId,
    modelId, effortId, allowedReasoningEfforts, catalogRevision, runtimeRevision, projectRoot, currentCheckout, trustedWorkspaceIdentity, toolNetworkDisabled, deepSeekTeamwork, fastMode, actor, text, councilAssignment, priorContinuity,
    reservedChildId, reservedMessageId, assignedWorkspace, projectFolder, readOnlyBranch }) {
    return serialize(async () => {
      await ensureReady();
      if (typeof parentTaskId !== "string" || !PARENT_ID_RE.test(parentTaskId)) {
        fail("INVALID_INPUT", "parentTaskId is malformed");
      }
      requireBoundedString(agentKind, "agentKind", MAX_FIELD_CHARS);
      requireTargetMode(targetMode);
      requireAccessMode(accessMode, targetMode);
      if (readOnlyBranch !== undefined) requireReadOnlyBranch(readOnlyBranch, { targetMode, accessMode, projectRoot });
      if (trustedHostRouteId !== undefined) {
        if (accessMode !== "trusted-full-host") fail("INVALID_INPUT", "trustedHostRouteId requires trusted host access");
        requireBoundedString(trustedHostRouteId, "trustedHostRouteId", MAX_FIELD_CHARS);
      }
      if (toolNetworkDisabled !== undefined && (toolNetworkDisabled !== true || accessMode === "trusted-full-host"))
        fail("INVALID_INPUT", "toolNetworkDisabled requires ordinary sandbox access");
      if (deepSeekTeamwork !== undefined && (deepSeekTeamwork !== true || agentKind !== "deepseek"))
        fail("INVALID_INPUT", "deepSeekTeamwork requires a DeepSeek session");
      if (fastMode !== undefined && (fastMode !== true || agentKind !== "codex-acp"))
        fail("INVALID_INPUT", "fastMode requires a Codex session");
      if (assignedWorkspace !== undefined) {
        requireAssignedWorkspace(assignedWorkspace, { accessMode, targetMode, projectRoot, target, currentCheckout });
      }
      if (projectFolder !== undefined) {
        requireProjectFolder(projectFolder, { accessMode, targetMode, projectRoot, target, currentCheckout, assignedWorkspace });
      }
      if (trustedWorkspaceIdentity !== undefined &&
          (accessMode !== "trusted-full-host" || !(targetMode === "read-only" ||
            targetMode === "current-branch" && (assignedWorkspace?.access === "read-write" || projectFolder !== undefined)) ||
           !/^[0-9]+:[0-9]+$/.test(trustedWorkspaceIdentity))) fail("INVALID_INPUT", "trusted workspace identity is malformed");
      const normalizedLabel = requireOptionalLabel(label);
      const normalizedAssignmentSummary = (() => {
        if (assignmentSummary === undefined) return undefined;
        if (typeof assignmentSummary !== 'string' || assignmentSummary.trim().length === 0 || Buffer.byteLength(assignmentSummary) > 1500 || assignmentSummary.includes('\0')) fail("INVALID_INPUT", "assignmentSummary is malformed");
        // Validate UTF-8 roundtrip
        if (Buffer.from(assignmentSummary, 'utf8').toString('utf8') !== assignmentSummary) fail("INVALID_INPUT", "assignmentSummary is not valid UTF-8");
        return assignmentSummary.trim();
      })();
      if (reopenedFromChildId !== undefined) requireId(reopenedFromChildId, "reopenedFromChildId");
      if (resumedFromChildId !== undefined) requireId(resumedFromChildId, "resumedFromChildId");
      if (sessionHomeChildId !== undefined) requireId(sessionHomeChildId, "sessionHomeChildId");
      if (typeof target !== "string" || target.length === 0 || target.length > MAX_TARGET_CHARS) {
        fail("INVALID_INPUT", `target must be a non-empty string of at most ${MAX_TARGET_CHARS} chars`);
      }
      requireActor(actor);
      requireBranch(branch);
      if (originTurnId !== undefined) requireId(originTurnId, "originTurnId", PARENT_ID_RE);
      if (originCallId !== undefined && (typeof originCallId !== "string" || originCallId.length === 0 ||
          originCallId.length > 256 || originCallId.includes("\u0000"))) fail("INVALID_INPUT", "originCallId is malformed");
      requireAgentConfig({ modelId, effortId, catalogRevision, runtimeRevision });
      if (!validAllowedReasoningEfforts(allowedReasoningEfforts)) fail("INVALID_INPUT", "invalid reasoning effort allowlist");
      requireText(text);
      if (reservedChildId !== undefined) requireId(reservedChildId, "reservedChildId");
      if (reservedMessageId !== undefined) requireId(reservedMessageId, "reservedMessageId");
      let childId;
      for (let attempt = 0; attempt < (reservedChildId === undefined ? 3 : 1); attempt += 1) {
        const candidate = reservedChildId ?? mint("ct");
        try {
          await fs.lstat(childPath(dir, candidate));
        } catch (error) {
          if (error?.code === "ENOENT") {
            childId = candidate;
            break;
          }
          throw error;
        }
      }
      if (!childId) fail("CONFLICT", "could not mint a unique childId");
      const messageId = reservedMessageId ?? mint("m");
      const createdAt = new Date().toISOString();
      const record = {
        childId,
        parentTaskId,
        agentKind,
        targetMode,
        ...(accessMode === undefined ? {} : { accessMode }),
        ...(trustedHostRouteId === undefined ? {} : { trustedHostRouteId }),
        ...(toolNetworkDisabled === undefined ? {} : { toolNetworkDisabled }),
        ...(deepSeekTeamwork === undefined ? {} : { deepSeekTeamwork }),
        ...(fastMode === undefined ? {} : { fastMode }),
        target,
        ...(projectRoot === undefined ? {} : { projectRoot }),
        ...(trustedWorkspaceIdentity === undefined ? {} : { trustedWorkspaceIdentity }),
        ...(assignedWorkspace === undefined ? {} : { assignedWorkspace: structuredClone(assignedWorkspace) }),
        ...(projectFolder === undefined ? {} : { projectFolder: structuredClone(projectFolder) }),
        ...(currentCheckout === undefined ? {} : { currentCheckout: { ...currentCheckout } }),
        ...(normalizedLabel === undefined ? {} : { label: normalizedLabel }),
        ...(normalizedAssignmentSummary === undefined ? {} : { assignmentSummary: normalizedAssignmentSummary }),
        ...(reopenedFromChildId === undefined ? {} : { reopenedFromChildId }),
        ...(resumedFromChildId === undefined ? {} : { resumedFromChildId }),
        ...(sessionHomeChildId === undefined ? {} : { sessionHomeChildId }),
        ...(branch === undefined ? {} : { branch }),
        ...(readOnlyBranch === undefined ? {} : { readOnlyBranch: {
          name: readOnlyBranch.name, commit: readOnlyBranch.commit,
          ...(readOnlyBranch.checkoutIdentity === undefined ? {} : { checkoutIdentity: readOnlyBranch.checkoutIdentity }),
        } }),
        ...(originTurnId === undefined ? {} : { originTurnId }),
        ...(modelId === undefined ? {} : { modelId, effortId, catalogRevision, runtimeRevision }),
        ...(allowedReasoningEfforts?.length ? { allowedReasoningEfforts: allowedReasoningEfforts.slice() } : {}),
        status: "starting",
        messages: [{ messageId, actor, text, createdAt }],
        activity: actor === "agent" ? [] : [{ messageId, stage: "recorded", at: createdAt,
          ...(originTurnId === undefined ? {} : { sourceTurnId: originTurnId }),
          ...(originCallId === undefined ? {} : { sourceCallId: originCallId }) }],
      };
      const continuity = nextContinuity(priorContinuity, councilAssignment, { childId, messageId, turnId: originTurnId, at: createdAt });
      if (continuity) record.continuity = continuity;
      await save(record);
      return { childId, messageId, child: snapshot(record) };
    });
  }

  async function appendMessage({ childId, messageId, actor, text, sourceTurnId, sourceCallId, councilAssignment, currentPurpose,
    replyToMessageId }) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireId(messageId, "messageId");
      requireActor(actor);
      requireText(text);
      if (replyToMessageId !== undefined) {
        requireId(replyToMessageId, "replyToMessageId");
        if (actor !== "agent") fail("INVALID_INPUT", "only an agent reply can answer a prompt");
      }
      const normalizedPurpose = requireOptionalLabel(currentPurpose, "currentPurpose");
      if (actor === "agent" && normalizedPurpose !== undefined) fail("INVALID_INPUT", "agent cannot set a current purpose");
      if (sourceTurnId !== undefined) requireId(sourceTurnId, "sourceTurnId", PARENT_ID_RE);
      if (sourceCallId !== undefined && (typeof sourceCallId !== "string" || sourceCallId.length === 0 ||
          sourceCallId.length > 256 || sourceCallId.includes("\u0000"))) fail("INVALID_INPUT", "sourceCallId is malformed");
      const record = await load(childId);
      const existing = record.messages.find((m) => m.messageId === messageId);
      if (existing) {
        if (existing.actor === actor && existing.text === text) {
          return { childId, messageId, deduplicated: true };
        }
        fail("CONFLICT", `conflicting duplicate messageId: ${messageId}`);
      }
      if (record.messages.length >= MAX_MESSAGES) fail("INVALID_INPUT", "message bound exceeded");
      const createdAt = new Date().toISOString();
      if (actor === "agent" && councilAssignment) fail("INVALID_INPUT", "agent cannot assign a council role");
      const continuity = nextContinuity(record.continuity, councilAssignment, { childId, messageId, turnId: sourceTurnId, at: createdAt });
      if (continuity) record.continuity = continuity;
      // The reply keeps the effort of the exact prompt it answers. A prompt
      // with no recorded effort leaves its reply unlabeled.
      const answered = replyToMessageId === undefined ? undefined : promptEffort(record.activity, replyToMessageId);
      record.messages.push({ messageId, actor, text, createdAt,
        ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
        ...(answered === undefined ? {} : { effortId: answered.effortId, effortSource: answered.effortSource }) });
      if (actor !== "agent") {
        if (normalizedPurpose !== undefined) record.currentPurpose = normalizedPurpose;
        record.activity ??= [];
        record.activity.push({ messageId, stage: "recorded", at: createdAt, ...carriedEffortCounts(record),
          ...(sourceTurnId === undefined ? {} : { sourceTurnId }),
          ...(sourceCallId === undefined ? {} : { sourceCallId }) });
        if (record.activity.length > MAX_ACTIVITY) record.activity.shift();
      }
      await save(record);
      return { childId, messageId, deduplicated: false };
    });
  }

  // Claim the existing record before opening a new transport. The old prompt,
  // reply, failure and provider session are retained as history.
  async function claimResume({ childId, parentTaskId, expectedBinding, actor, text,
    sourceTurnId, sourceCallId, councilAssignment, reservedMessageId, newCurrentCheckout, trustedHostRouteId,
    allowRetainedFailure = false, retainedFailureProven = false, explicitPromptFreeRetry = false,
    autoBoundResume }) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireActor(actor);
      if (text !== "") requireText(text);
      if (sourceTurnId !== undefined) requireId(sourceTurnId, "sourceTurnId", PARENT_ID_RE);
      if (sourceCallId !== undefined && (typeof sourceCallId !== "string" || !sourceCallId ||
          sourceCallId.length > 256 || sourceCallId.includes("\u0000"))) fail("INVALID_INPUT", "sourceCallId is malformed");
      if (reservedMessageId !== undefined) requireId(reservedMessageId, "reservedMessageId");
      const record = await load(childId);
      if (autoBoundResume !== undefined) {
        const retry = autoBoundResume.retryAfterAttemptId != null &&
          record.retiredResumeAttemptId === autoBoundResume.retryAfterAttemptId &&
          record.autoBoundResumeKey === autoBoundResume.key;
        if (text !== "" || record.status !== "failed" || explicitPromptFreeRetry ||
            !/^[a-f0-9]{64}$/.test(autoBoundResume.key) ||
            (autoBoundResume.retryAfterAttemptId != null ? !retry : record.autoBoundResumeKey === autoBoundResume.key) ||
            autoBoundResume.assertCurrent?.() !== true)
          fail("RESUME_PRIOR_CHANGED", "the automatic resume claim was consumed or its authority changed");
        record.autoBoundResumeKey = autoBoundResume.key;
      }
      // A retained failed turn keeps the child running with its provider session
      // still bound. The host proves that exact cleanup before it asks for this
      // claim, so the same child may be reopened without replaying a prompt.
      const retainedFailure = allowRetainedFailure === true && record.status === "running" &&
        (retainedFailureProven === true || record.lastFailure?.diagnostic?.sessionRetained === true);
      if (record.parentTaskId !== parentTaskId ||
          (!["succeeded", "failed", "cancelled"].includes(record.status) && !retainedFailure) ||
          (record.resumeState?.phase === "starting" && record.resumeState.contactPossible === true) ||
          !record.binding || JSON.stringify(record.binding) !== JSON.stringify(expectedBinding))
        fail("RESUME_PRIOR_CHANGED", "the original session changed before it could be reopened");
      if (record.retiredResumeAttemptId !== undefined &&
          (text !== "" || (explicitPromptFreeRetry !== true && autoBoundResume?.retryAfterAttemptId !== record.retiredResumeAttemptId)))
        fail("RESUME_PROMPT_FREE_REQUIRED", "retry the retired attempt with an explicit prompt-free Resume");
      // A legacy session may bind its first route in this claim. Record that
      // fact so a verified no-contact rollback can undo only this binding.
      if (trustedHostRouteId !== undefined) {
        if (record.accessMode !== "trusted-full-host") fail("INVALID_INPUT", "trusted host route binding requires trusted host access");
        requireBoundedString(trustedHostRouteId, "trustedHostRouteId", MAX_FIELD_CHARS);
        if (record.trustedHostRouteId !== undefined && record.trustedHostRouteId !== trustedHostRouteId)
          fail("CONFLICT", "the saved session is already bound to a different trusted-host route");
      }
      const bindTrustedHostRoute = trustedHostRouteId !== undefined && record.trustedHostRouteId === undefined;
      const boundTrustedHostRouteId = bindTrustedHostRoute ? trustedHostRouteId : undefined;
      // Capture exact pre-claim custody so a no-contact rollback can undo
      // a rebaseline instead of persisting a checkout the launch never used.
      const priorCurrentCheckout = record.currentCheckout === undefined ? null :
        { ...record.currentCheckout };
      const priorProjectRoot = record.projectRoot === undefined ? null : record.projectRoot;
      if (newCurrentCheckout !== undefined) {
        if (record.targetMode !== "current-branch" || !hasGitCheckoutProofFields(newCurrentCheckout) ||
            newCurrentCheckout.checkoutPath !== record.target)
          fail("INVALID_INPUT", "current-checkout rebaseline is malformed");
        record.currentCheckout = { ...newCurrentCheckout };
        record.projectRoot = newCurrentCheckout.checkoutPath;
      }
      const attemptId = mint("resume");
      let messageId = null;
      if (text !== "") {
        if (record.messages.length >= MAX_MESSAGES) fail("INVALID_INPUT", "message bound exceeded");
        messageId = reservedMessageId ?? mint("m");
        if (record.messages.some(message => message.messageId === messageId)) fail("CONFLICT", "duplicate resume message");
        const createdAt = new Date().toISOString();
        const continuity = nextContinuity(record.continuity, councilAssignment,
          { childId, messageId, turnId: sourceTurnId, at: createdAt });
        if (continuity) record.continuity = continuity;
        record.messages.push({ messageId, actor, text, createdAt });
        if (actor !== "agent") {
          record.activity ??= [];
          record.activity.push({ messageId, stage: "recorded", at: createdAt, ...carriedEffortCounts(record),
            ...(sourceTurnId === undefined ? {} : { sourceTurnId }),
            ...(sourceCallId === undefined ? {} : { sourceCallId }) });
          if (record.activity.length > MAX_ACTIVITY) record.activity.shift();
        }
      }
      if (record.resumeState?.phase === "open") record.resumeOpened = true;
      record.resumeState = { attemptId, previousStatus: record.status, phase: "starting",
        contactPossible: false, promptFree: text === "",
        ...(autoBoundResume === undefined ? {} : { automaticBoundResume: true }),
        ...(boundTrustedHostRouteId === undefined ? {} : { boundTrustedHostRouteId }),
        ...(newCurrentCheckout === undefined ? {} : { priorCurrentCheckout, priorProjectRoot }),
        ...(messageId === null ? {} : { promptMessageId: messageId }),
        ...(sourceTurnId === undefined ? {} : { sourceTurnId }) };
      record.status = "starting";
      if (bindTrustedHostRoute) record.trustedHostRouteId = trustedHostRouteId;
      const saveOptions = {
        ...(newCurrentCheckout === undefined ? {} : { rebaselineCurrentCheckout: attemptId }),
        ...(bindTrustedHostRoute ? { bindTrustedHostRoute: attemptId } : {}),
      };
      await save(record, Object.keys(saveOptions).length === 0 ? undefined : saveOptions);
      return { childId, messageId, attemptId, child: snapshot(record) };
    });
  }

  async function markResumeContact({ childId, attemptId }) {
    return serialize(async () => {
      requireId(childId, "childId"); requireId(attemptId, "attemptId");
      const record = await load(childId), resume = record.resumeState;
      if (record.status !== "starting" || resume?.phase !== "starting" ||
          resume.attemptId !== attemptId || typeof resume.contactPossible !== "boolean")
        fail("CONFLICT", "resume contact marker no longer matches the claimed session");
      if (resume.contactPossible === false) { resume.contactPossible = true; await save(record); }
      return { childId };
    });
  }

  async function restorePrelaunchResume(args) {
    return releaseResumeClaim(args, false);
  }

  // Retire an owner-cancelled, prompt-free claim whose adapter the dispatching
  // host never invoked. The child settles as cancelled, not as its previous
  // status, and an ordinary later claim can reopen it. The proof exists only in
  // the live dispatching process: after a restart the claim stays held.
  async function cancelUninvokedResume(args) {
    return releaseResumeClaim(args, true);
  }

  async function releaseResumeClaim({ childId, attemptId, expectedBinding, verifyResumeHome,
    verifyDrainedRefusal, verifyQuiescentResume, verifyAdapterNeverInvoked, allowAttemptFailure = false,
    confinedResumeDrainVerified = false, resumeAttemptRetirement = undefined, verifiedStartupFence = false },
    cancelled) {
    return serialize(async () => {
      requireId(childId, "childId"); requireId(attemptId, "attemptId");
      const record = await load(childId), resume = record.resumeState;
      const claimed = cancelled
        ? resume?.phase === "starting" && ["starting", "cancelling"].includes(record.status)
        : isResumeClaimAwaitingRetirement(record, { allowAttemptFailure: allowAttemptFailure === true,
          verifiedStartupFence: verifiedStartupFence === true && resumeAttemptRetirement?.attemptId === attemptId });
      if (!claimed || resume.attemptId !== attemptId || typeof resume.promptFree !== "boolean" ||
          JSON.stringify(record.binding) !== JSON.stringify(expectedBinding))
        fail("CONFLICT", "resume no longer has an unlaunched claim");
      if (cancelled && (resume.promptFree !== true || typeof verifyAdapterNeverInvoked !== "function" ||
          await verifyAdapterNeverInvoked() !== true))
        fail("CONFLICT", "resume adapter invocation has not been ruled out");
      const refused = !cancelled && record.status === "starting" && resume.contactPossible === true && resume.promptFree === true &&
        record.targetMode === "read-only" &&
        await verifyDrainedRefusal?.() === true;
      const quiescent = !cancelled && (resume.contactPossible === true ||
        (allowAttemptFailure === true && record.status === "reconciliation-required")) &&
        resume.promptFree === true &&
        ((record.accessMode === "trusted-full-host" &&
          ["read-only", "isolated-worktree", "current-branch"].includes(record.targetMode)) ||
         (record.accessMode !== "trusted-full-host" && confinedResumeDrainVerified === true &&
          ["read-only", "isolated-worktree"].includes(record.targetMode))) &&
        await verifyQuiescentResume?.() === true;
      if (!cancelled && !quiescent && !(record.status === "starting" && (resume.contactPossible === false || refused)))
        fail("CONFLICT", "resume contact has not been reconciled");
      if (verifyResumeHome !== undefined && await verifyResumeHome() !== true)
        fail("RESUME_PRIOR_CHANGED", "the retained session home changed");
      if (!resume.promptFree) {
        const message = record.messages.find(item => item.messageId === resume.promptMessageId);
        const prior = [...(record.activity ?? [])].reverse().find(item => item.messageId === resume.promptMessageId);
        if (!message || message.actor === "agent" || prior?.stage !== "recorded")
          fail("CONFLICT", "the interrupted resume prompt no longer has pre-dispatch evidence");
        // Keep the existing failure stage for rollback compatibility. The
        // host-owned marker records why this particular prompt was not sent.
        record.activity.push({ messageId: message.messageId, stage: "failed-unconfirmed",
          prelaunchInterrupted: true, at: new Date().toISOString(),
          ...(prior.sourceTurnId === undefined ? {} : { sourceTurnId: prior.sourceTurnId }),
          ...(prior.sourceCallId === undefined ? {} : { sourceCallId: prior.sourceCallId }) });
        if (record.activity.length > MAX_ACTIVITY) record.activity.shift();
      }
      // This attempt proved no contact, so the route it bound is undone with
      // the claim it made. A binding the session already had is immutable and
      // stays, and a route that changed under the claim is refused.
      const unbindTrustedHostRoute = resume.boundTrustedHostRouteId !== undefined;
      if (unbindTrustedHostRoute) {
        if (record.trustedHostRouteId !== resume.boundTrustedHostRouteId)
          fail("CONFLICT", "the trusted-host route changed after the resume claim");
        delete record.trustedHostRouteId;
      }
      // A rebaseline installed a checkout this attempt never launched on.
      // Restore the exact custody captured at claim; anything else changed
      // under the claim is refused.
      const restoreRebaseline = Object.hasOwn(resume, "priorCurrentCheckout") ||
        Object.hasOwn(resume, "priorProjectRoot");
      if (restoreRebaseline) {
        if (resume.priorCurrentCheckout === null) {
          if (record.currentCheckout !== undefined &&
              JSON.stringify(record.currentCheckout) !== JSON.stringify(resume.priorCurrentCheckout))
            delete record.currentCheckout;
        } else if (JSON.stringify(record.currentCheckout) !== JSON.stringify(resume.priorCurrentCheckout)) {
          record.currentCheckout = { ...resume.priorCurrentCheckout };
        }
        if (resume.priorProjectRoot === null) {
          if (record.projectRoot !== undefined && record.projectRoot !== resume.priorProjectRoot)
            delete record.projectRoot;
        } else if (record.projectRoot !== resume.priorProjectRoot) {
          record.projectRoot = resume.priorProjectRoot;
        }
      }
      record.status = cancelled ? "cancelled" : resume.previousStatus;
      record.progress = { kind: "status", title: cancelled ? "Resume was cancelled before the agent started"
        : quiescent ? "The interrupted resume transport was retired"
        : refused ? "The agent refused to reopen the saved session"
        : resume.promptFree
        ? "Resume was interrupted before the session started; it can be retried"
        : "Resume was interrupted before the session started; the recorded prompt was not dispatched",
        status: record.status, observedAt: new Date().toISOString() };
      delete record.resumeState;
      if (quiescent) record.retiredResumeAttemptId = attemptId;
      const saveOptions = {
        ...(unbindTrustedHostRoute ? { unbindTrustedHostRoute: attemptId } : {}),
        ...((refused || quiescent) && unbindTrustedHostRoute ? { restoreDrainedRefusal: attemptId } : {}),
        ...(restoreRebaseline ? { restoreRebaseline: attemptId } : {}),
        ...(quiescent ? { retireQuiescentResume: attemptId } : {}),
        ...(cancelled ? { cancelUninvokedResume: attemptId } : {}),
        ...(quiescent && resumeAttemptRetirement ? { resumeAttemptRetirement } : {}),
      };
      await save(record, Object.keys(saveOptions).length === 0 ? undefined : saveOptions);
      return { childId, status: record.status };
    });
  }

  async function settleInterruptedResumeForReplacement({ childId, parentTaskId, attemptId,
    expectedBinding, scopeDigest = "confined-drained", neverLaunched = false, verifyQuiescent } = {}) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireId(attemptId, "attemptId");
      const record = await load(childId), resume = record.resumeState;
      if (record.parentTaskId !== parentTaskId || resume?.phase !== "starting" ||
          resume.attemptId !== attemptId || !["starting", "reconciliation-required"].includes(record.status) ||
          JSON.stringify(record.binding) !== JSON.stringify(expectedBinding))
        fail("CONFLICT", "interrupted resume claim changed before verified closure");
      if (typeof verifyQuiescent !== "function" || await verifyQuiescent() !== true)
        fail("CONFLICT", "interrupted resume transport is not verified drained");
      if (resume.promptFree === false && typeof resume.promptMessageId === "string") {
        const message = record.messages.find(item => item.messageId === resume.promptMessageId);
        const prior = [...(record.activity ?? [])].reverse().find(item => item.messageId === resume.promptMessageId);
        // Proof that the attempt never launched also settles a prompt that an
        // earlier host marked unconfirmed: it cannot have been sent.
        const unsent = neverLaunched === true && prior?.stage === "failed-unconfirmed" &&
          prior.prelaunchInterrupted !== true && record.activity.every(item =>
            item.messageId !== resume.promptMessageId || ["recorded", "failed-unconfirmed"].includes(item.stage));
        if (message && message.actor !== "agent" && (prior?.stage === "recorded" || unsent)) {
          record.activity.push({
            messageId: message.messageId,
            stage: "failed-unconfirmed",
            ...(resume.contactPossible === false || neverLaunched === true ? { prelaunchInterrupted: true } : {}),
            at: new Date().toISOString(),
            ...(prior.sourceTurnId === undefined ? {} : { sourceTurnId: prior.sourceTurnId }),
            ...(prior.sourceCallId === undefined ? {} : { sourceCallId: prior.sourceCallId }),
          });
          if (record.activity.length > MAX_ACTIVITY) record.activity.shift();
        }
      }
      const unbindTrustedHostRoute = resume.boundTrustedHostRouteId !== undefined;
      if (unbindTrustedHostRoute) {
        if (record.trustedHostRouteId !== resume.boundTrustedHostRouteId)
          fail("CONFLICT", "the trusted-host route changed after the resume claim");
        delete record.trustedHostRouteId;
      }
      const restoreRebaseline = Object.hasOwn(resume, "priorCurrentCheckout") ||
        Object.hasOwn(resume, "priorProjectRoot");
      if (restoreRebaseline) {
        if (resume.priorCurrentCheckout === null) {
          if (record.currentCheckout !== undefined) delete record.currentCheckout;
        } else if (JSON.stringify(record.currentCheckout) !== JSON.stringify(resume.priorCurrentCheckout)) {
          record.currentCheckout = { ...resume.priorCurrentCheckout };
        }
        if (resume.priorProjectRoot === null) {
          if (record.projectRoot !== undefined) delete record.projectRoot;
        } else if (record.projectRoot !== resume.priorProjectRoot) {
          record.projectRoot = resume.priorProjectRoot;
        }
      }
      const retiredNoPrompt = resume.promptFree === true;
      delete record.resumeState;
      record.retiredResumeAttemptId = attemptId;
      record.status = "failed";
      record.progress = {
        kind: "status",
        title: retiredNoPrompt
          ? "Interrupted resume closed for replacement; prior session preserved"
          : "Interrupted resume closed for replacement; unconfirmed resume prompt will not be replayed",
        status: "failed",
        observedAt: new Date().toISOString(),
      };
      const saveOptions = {
        ...(unbindTrustedHostRoute ? { unbindTrustedHostRoute: attemptId, restoreDrainedRefusal: attemptId } : {}),
        ...(restoreRebaseline ? { restoreRebaseline: attemptId } : {}),
        retireQuiescentResume: attemptId,
        settleResumeForReplacement: attemptId,
        resumeAttemptRetirement: { schema: 1, attemptId, scopeDigest },
      };
      await save(record, saveOptions);
      return { childId, status: record.status };
    });
  }

  async function recordActivity({ childId, messageId, stage, transportRequestId, transportObservedAt,
    transportResult, refusedPathClass, prelaunchInterrupted, steeredTurnMessageId, effortId, effortSource }) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireId(messageId, "messageId");
      if (!ACTIVITY_STAGES.has(stage) || stage === "recorded") fail("INVALID_INPUT", "activity stage is invalid");
      if (stage === "local-write-complete" &&
          (!Number.isSafeInteger(transportRequestId) || transportRequestId < 0 ||
           typeof transportObservedAt !== "string" || !Number.isFinite(Date.parse(transportObservedAt)) ||
           transportResult !== undefined)) {
        fail("INVALID_INPUT", "local write requires an exact request and observation time");
      }
      if (stage === "local-write-unconfirmed" &&
          (typeof transportObservedAt !== "string" || !Number.isFinite(Date.parse(transportObservedAt)) ||
           !["callback-error", "callback-timeout"].includes(transportResult) ||
           (transportResult === "callback-error" &&
             (!Number.isSafeInteger(transportRequestId) || transportRequestId < 0)) ||
           (transportResult === "callback-timeout" && transportRequestId !== undefined))) {
        fail("INVALID_INPUT", "unconfirmed local write requires a bounded failure reason");
      }
      if (stage !== "local-write-complete" && stage !== "local-write-unconfirmed" &&
          (transportRequestId !== undefined || transportObservedAt !== undefined || transportResult !== undefined)) {
        fail("INVALID_INPUT", "transport evidence only belongs to a local write");
      }
      if (stage === "write-denied") {
        if (!REFUSED_PATH_CLASSES.has(refusedPathClass)) {
          fail("INVALID_INPUT", "denied write activity requires a bounded path class");
        }
      } else if (refusedPathClass !== undefined) {
        fail("INVALID_INPUT", "refused path class only belongs to denied write activity");
      }
      if (effortId !== undefined || effortSource !== undefined) {
        if (stage !== "adapter-invoked" || !validEffortId(effortId) || !EFFORT_SOURCES.has(effortSource))
          fail("INVALID_INPUT", "effort attribution only belongs to a dispatch with a known source");
      }
      const record = await load(childId);
      const message = record.messages.find((item) => item.messageId === messageId);
      if (message == null || message.actor === "agent") fail("INVALID_INPUT", "activity requires an owner prompt message");
      if (steeredTurnMessageId !== undefined &&
          (stage !== "steered" || !record.messages.slice(0, record.messages.indexOf(message))
            .some(item => item.actor !== "agent" && item.messageId === steeredTurnMessageId))) {
        fail("INVALID_INPUT", "steering activity requires an earlier owner prompt");
      }
      record.activity ??= [];
      const prior = [...record.activity].reverse().find((item) => item.messageId === messageId);
      if (prelaunchInterrupted !== undefined &&
          (prelaunchInterrupted !== true || stage !== "failed-unconfirmed" || prior?.stage !== "recorded")) {
        fail("CONFLICT", "pre-dispatch interruption requires an undispatched recorded prompt");
      }
      if (prior?.stage === stage) {
        if (stage === "steered" && prior.steeredTurnMessageId !== steeredTurnMessageId) {
          fail("CONFLICT", "conflicting steering target for the same prompt");
        }
        if ((stage === "local-write-complete" || stage === "local-write-unconfirmed") &&
            (prior.transportRequestId !== transportRequestId || prior.transportObservedAt !== transportObservedAt ||
             prior.transportResult !== transportResult)) {
          fail("CONFLICT", "conflicting local write observation for the same prompt");
        }
        return { childId, messageId, deduplicated: true };
      }
      if (["steered", "complete", "failed-unconfirmed", "failed-after-response"].includes(prior?.stage)) {
        fail("CONFLICT", "terminal message activity cannot change");
      }
      if ((stage === "adapter-invoked" && prior?.stage !== "recorded") ||
          (stage === "steered" && prior?.stage !== "recorded") ||
          (stage === "write-denied" && prior?.stage !== "recorded") ||
          ((stage === "local-write-complete" || stage === "local-write-unconfirmed") && prior?.stage !== "adapter-invoked") ||
          (stage === "response-observed" && prior?.stage !== "adapter-invoked" &&
            prior?.stage !== "local-write-complete" && prior?.stage !== "local-write-unconfirmed") ||
          (stage === "failed-after-response" && prior?.stage !== "response-observed") ||
          (stage === "failed-unconfirmed" && prior?.stage === "response-observed")) {
        fail("CONFLICT", "message activity cannot skip dispatch evidence");
      }
      // A steered prompt joins a running turn, so it runs at that turn's effort.
      const attributed = effortId !== undefined ? { effortId, effortSource }
        : stage === "steered" ? promptEffort(record.activity, steeredTurnMessageId)
          : promptEffort(record.activity, messageId);
      const countState = effortCountState(record);
      let counts = countState.counts ?? {};
      let delivered = prior?.effortDelivered === true;
      // Count each outgoing prompt once, at its first delivery evidence.
      if (attributed !== undefined && !delivered && EFFORT_DELIVERY_STAGES.has(stage)) {
        delivered = true;
        const effort = attributed.effortId;
        if (Object.hasOwn(counts, effort) || Object.keys(counts).length < MAX_EFFORT_COUNT_KEYS) {
          counts = { ...counts, [effort]: (Object.hasOwn(counts, effort) ? counts[effort] : 0) + 1 };
        }
      }
      record.activity.push({ messageId, stage, at: new Date().toISOString(),
        ...(attributed === undefined ? {} : { effortId: attributed.effortId, effortSource: attributed.effortSource }),
        ...(delivered ? { effortDelivered: true } : {}),
        ...(Object.keys(counts).length === 0 ? {} : { promptEffortCounts: counts }),
        ...(countState.lowerBound ? { promptEffortCountsLowerBound: true } : {}),
        ...(steeredTurnMessageId === undefined ? {} : { steeredTurnMessageId }),
        ...(prelaunchInterrupted === true ? { prelaunchInterrupted: true } : {}),
        ...(["local-write-complete", "local-write-unconfirmed"].includes(stage) ? {
          ...(transportRequestId === undefined ? {} : { transportRequestId }), transportObservedAt,
          ...(transportResult === undefined ? {} : { transportResult }),
        } : {}),
        ...(stage === "write-denied" ? { refusedPathClass } : {}),
        ...(prior?.sourceTurnId === undefined ? {} : { sourceTurnId: prior.sourceTurnId }),
        ...(prior?.sourceCallId === undefined ? {} : { sourceCallId: prior.sourceCallId }) });
      if (record.activity.length > MAX_ACTIVITY) record.activity.shift();
      await save(record);
      return { childId, messageId, deduplicated: false };
    });
  }

  async function setBinding({ childId, sessionId, connectionId, provider, model, runtimeDigest, sessionHomeIdentity,
    observedModelId, observedEffortId, observedConfigSource, observedConfigAt, resumeAttemptId,
    activeRuntimeRevision, activeCatalogRevision }) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireBoundedString(sessionId, "sessionId", MAX_FIELD_CHARS);
      requireBoundedString(connectionId, "connectionId", MAX_FIELD_CHARS);
      requireBoundedString(provider, "provider", MAX_FIELD_CHARS);
      requireBoundedString(model, "model", MAX_FIELD_CHARS);
      if (runtimeDigest !== undefined) {
        requireBoundedString(runtimeDigest, "runtimeDigest", 64);
        if (!REVISION_RE.test(runtimeDigest)) {
          fail("INVALID_INPUT", "runtimeDigest must be a SHA-256 hex digest");
        }
      }
      if (sessionHomeIdentity !== undefined && !/^[0-9]+:[0-9]+$/u.test(sessionHomeIdentity)) {
        fail("INVALID_INPUT", "sessionHomeIdentity must be a device and inode");
      }
      const record = await load(childId);
      const hasActiveRevisions = activeRuntimeRevision !== undefined || activeCatalogRevision !== undefined;
      if (hasActiveRevisions) {
        if (resumeAttemptId === undefined) fail("INVALID_INPUT", "active revisions require a resumed binding");
        requireAgentConfig({ modelId: record.modelId, effortId: record.effortId,
          runtimeRevision: activeRuntimeRevision, catalogRevision: activeCatalogRevision });
      }
      if ([observedModelId, observedEffortId, observedConfigSource, observedConfigAt].some((value) => value !== undefined)) {
        requireBoundedString(observedModelId, "observedModelId", 256);
        if (!allowsObservedModelOnly(record.agentKind, record.effortId, observedConfigSource, observedEffortId))
          requireBoundedString(observedEffortId, "observedEffortId", 256);
        if (!observedConfigProvenance(observedConfigSource, record.agentKind) ||
            typeof observedConfigAt !== "string" || !Number.isFinite(Date.parse(observedConfigAt))) {
          fail("INVALID_INPUT", "observed config needs ACP echo provenance and timestamp");
        }
      }
      const next = { sessionId, connectionId, provider, model,
        ...(runtimeDigest === undefined ? {} : { runtimeDigest }),
        ...(sessionHomeIdentity === undefined ? {} : { sessionHomeIdentity }),
        ...(observedModelId === undefined ? {} : { observedModelId,
          ...(observedEffortId === undefined ? {} : { observedEffortId }), observedConfigSource, observedConfigAt }) };
      if (record.binding !== undefined) {
        if (resumeAttemptId !== undefined) {
          requireId(resumeAttemptId, "resumeAttemptId");
          if (record.status !== "starting" || record.resumeState?.phase !== "starting" ||
              record.resumeState.attemptId !== resumeAttemptId ||
              ["sessionId", "provider", "model", "sessionHomeIdentity"].some(key => record.binding[key] !== next[key]))
            fail("CONFLICT", "resumed transport does not match the claimed provider session");
          record.binding = next;
          if (hasActiveRevisions) {
            const previousRuntime = record.runtimeRevision ?? record.admissionRevision;
            if (previousRuntime !== undefined) record.resumeState.previousRuntimeRevision = previousRuntime;
            if (record.catalogRevision !== undefined) record.resumeState.previousCatalogRevision = record.catalogRevision;
            record.runtimeRevision = activeRuntimeRevision;
            record.catalogRevision = activeCatalogRevision;
          }
          record.resumeState.phase = "bound";
          await save(record, { resumeBindingUpdate: resumeAttemptId });
          return { childId };
        }
        const same = ["sessionId", "connectionId", "provider", "model", "runtimeDigest", "sessionHomeIdentity",
          "observedModelId", "observedEffortId", "observedConfigSource", "observedConfigAt"]
          .every((key) => record.binding[key] === next[key]);
        if (!same) fail("CONFLICT", "conflicting binding replacement rejected");
        return { childId };
      }
      record.binding = next;
      await save(record);
      return { childId };
    });
  }

  async function markResumeOpen({ childId, attemptId, promptMessageId, sourceTurnId }) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireId(attemptId, "attemptId");
      if (sourceTurnId !== undefined) requireId(sourceTurnId, "sourceTurnId", PARENT_ID_RE);
      const record = await load(childId);
      const lastPrompt = promptMessageId === undefined
        ? record.messages.findLast(message => message.actor !== "agent")
        : record.messages.find(message => message.actor !== "agent" && message.messageId === promptMessageId);
      if (record.status !== "running" || record.resumeState?.phase !== "bound" ||
          record.resumeState.attemptId !== attemptId || !record.binding || !lastPrompt)
        fail("CONFLICT", "resume is not bound to an open session");
      if (promptMessageId !== undefined && (record.resumeState.promptMessageId !== promptMessageId ||
          record.activity?.filter(entry => entry.messageId === promptMessageId).at(-1)?.stage !== "complete"))
        fail("CONFLICT", "resumed prompt has not completed on this attempt");
      if (record.resumeState.sourceTurnId !== undefined && sourceTurnId !== undefined &&
          record.resumeState.sourceTurnId !== sourceTurnId)
        fail("CONFLICT", "resumed turn does not match resume attempt");
      const openTurnId = record.resumeState.sourceTurnId ?? sourceTurnId;
      const resumeTurnIds = normalizeResumeTurnIds(
        record.resumeTurnIds,
        openTurnId === undefined ? [] : [openTurnId],
      );
      record.resumeOpened = true;
      if (resumeTurnIds.length > 0) record.resumeTurnIds = resumeTurnIds;
      record.resumeState = { ...record.resumeState, phase: "open", lastPromptMessageId: lastPrompt.messageId,
        connectionId: record.binding.connectionId,
        ...(openTurnId === undefined ? {} : { sourceTurnId: openTurnId }) };
      delete record.retiredResumeAttemptId;
      record.progress = { kind: "status", title: "Session resumed; ready for a message",
        status: "idle", observedAt: new Date().toISOString() };
      await save(record);
      return {
        childId,
        ...(resumeTurnIds.length > 0 ? { resumeTurnIds } : {}),
      };
    });
  }

  async function settleStoppedWorkspaceResume({ childId, attemptId, expectedBinding, expectedEpoch }) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireId(attemptId, "attemptId");
      const record = await load(childId);
      const resume = record.resumeState;
      if (record.targetMode !== "isolated-worktree" || resume?.phase !== "bound" || resume.attemptId !== attemptId ||
          record.worktree?.ownerEpoch !== expectedEpoch || JSON.stringify(record.binding) !== JSON.stringify(expectedBinding) ||
          !["running", "reconciliation-required"].includes(record.status))
        fail("CONFLICT", "the stopped workspace repair no longer names this resume attempt");
      if (resume.promptMessageId && record.activity?.some(entry => entry.messageId === resume.promptMessageId &&
          ["adapter-invoked", "response-observed", "complete"].includes(entry.stage)))
        fail("CONFLICT", "the original resume prompt may have been dispatched");
      record.status = "failed";
      delete record.resumeState;
      record.retiredResumeAttemptId = attemptId;
      record.progress = { kind: "status", title: "Workspace repair held; the retained transport was stopped",
        status: "failed", observedAt: new Date().toISOString() };
      await save(record);
      return { childId, status: record.status };
    });
  }

  async function setStatus({ childId, status, usageUsd, usageSource, usageObservedAt, usageTokens, usageSpeed, messageId, activityStage, progress, sourceTurnId }) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireStatus(status);
      if (sourceTurnId !== undefined) requireId(sourceTurnId, "sourceTurnId", PARENT_ID_RE);
      const usage = requireUsage(usageUsd);
      requireUsageEvidence(usage, usageSource, usageObservedAt);
      const tokens = requireUsageTokens(usageTokens);
      const speed = requireUsageSpeed(usageSpeed);
      const record = await load(childId);
      if ((messageId === undefined) !== (activityStage === undefined)) {
        fail("INVALID_INPUT", "message status activity requires both messageId and stage");
      }
      if (messageId !== undefined) {
        requireId(messageId, "messageId");
        if (!["complete", "failed-unconfirmed", "failed-after-response"].includes(activityStage)) {
          fail("INVALID_INPUT", "status activity must settle the prompt");
        }
        if (!record.messages.some((item) => item.messageId === messageId && item.actor !== "agent")) {
          fail("INVALID_INPUT", "status activity requires an owner prompt message");
        }
      }
      if (TERMINAL_STATUSES.has(record.status) && status !== record.status) {
        fail("CONFLICT", "terminal child status cannot be replaced");
      }
      if (progress !== undefined) {
        requireProgress(progress);
        if (TERMINAL_STATUSES.has(record.status)) fail("CONFLICT", "terminal child progress cannot change");
        if (record.progress !== undefined && Date.parse(progress.observedAt) < Date.parse(record.progress.observedAt))
          fail("CONFLICT", "observed progress cannot move backward");
        record.progress = progress;
      }
      // Estimates may be corrected when a model's price becomes known. A
      // provider-reported cumulative amount still must not move backwards.
      const revisedEstimate = record.usageSource === "estimated" && usageSource === "estimated" &&
        Date.parse(usageObservedAt) >= Date.parse(record.usageObservedAt);
      if (record.usageUsd !== undefined && usage !== undefined && usage < record.usageUsd && !revisedEstimate) {
        fail("CONFLICT", "observed cumulative usage cannot decrease");
      }
      record.status = status;
      if (sourceTurnId !== undefined && ["succeeded", "failed", "cancelled", "reconciliation-required"].includes(status)) {
        record.statusTurnIds ??= [];
        if (!record.statusTurnIds.includes(sourceTurnId)) {
          record.statusTurnIds.push(sourceTurnId);
          if (record.statusTurnIds.length > 64) record.statusTurnIds.shift();
        }
      }
      // Record exactly which turn (if any) this restart write stamped, so
      // publication can strip only that turn. An earlier recorded stamp for
      // the same session is kept: it is still restart-only bookkeeping.
      const isRestartWrite = isAppRestartReconciliation(progress) &&
        (status === "reconciliation-required" ||
         (status === "failed" &&
          progress.title === RECONCILIATION_PROGRESS.APP_RESTART_INTERRUPTED_COMPLETE));
      if (isRestartWrite) {
        if (sourceTurnId !== undefined) record.restartStampTurnId = sourceTurnId;
        else if (record.restartStampTurnId === undefined) record.restartStampTurnId = null;
      }
      // Absent usage stays absent; explicit usage (including 0) is preserved.
      if (usage !== undefined) record.usageUsd = usage;
      if (usageSource !== undefined) {
        record.usageSource = usageSource;
        record.usageObservedAt = usageObservedAt;
      }
      // Token counts merge rather than replace: cumulative artifact buckets
      // never decrease, and the agent-reported pair is last-observation-wins.
      if (tokens !== undefined) {
        record.usageTokens = mergeUsageTokens(record.usageTokens, tokens);
      }
      // The request-rate summary merges the same way: the larger sample wins,
      // and an equal sample is last-observation-wins.
      if (speed !== undefined) {
        record.usageSpeed = mergeUsageSpeed(record.usageSpeed, speed);
      }
      if (messageId !== undefined) {
        record.activity ??= [];
        const prior = [...record.activity].reverse().find((item) => item.messageId === messageId);
        if (["steered", "complete", "failed-unconfirmed", "failed-after-response"].includes(prior?.stage)) {
          fail("CONFLICT", "terminal message activity cannot change");
        }
        if (prior?.stage !== "adapter-invoked" && prior?.stage !== "local-write-complete" &&
            prior?.stage !== "local-write-unconfirmed" && prior?.stage !== "response-observed") {
          fail("CONFLICT", "message status cannot settle without adapter invocation");
        }
        if ((activityStage === "failed-after-response") !== (prior.stage === "response-observed") &&
            activityStage !== "complete") {
          fail("CONFLICT", "failure activity must preserve response evidence");
        }
        record.activity.push({ messageId, stage: activityStage, at: new Date().toISOString(),
          ...(prior?.sourceTurnId === undefined ? {} : { sourceTurnId: prior.sourceTurnId }),
          ...(prior?.sourceCallId === undefined ? {} : { sourceCallId: prior.sourceCallId }) });
        if (record.activity.length > MAX_ACTIVITY) record.activity.shift();
      }
      await save(record);
      return { childId };
    });
  }

  async function setProgress({ childId, progress }) {
    return serialize(async () => {
      requireId(childId, "childId");
      if (progress === undefined) fail("INVALID_INPUT", "progress is required");
      requireProgress(progress);
      const record = await load(childId);
      if (TERMINAL_STATUSES.has(record.status)) fail("CONFLICT", "terminal child progress cannot change");
      if (record.progress !== undefined && Date.parse(progress.observedAt) < Date.parse(record.progress.observedAt)) {
        fail("CONFLICT", "observed progress cannot move backward");
      }
      record.progress = { kind: progress.kind, title: progress.title,
        status: progress.status, observedAt: progress.observedAt };
      await save(record);
      return { childId };
    });
  }

  // Store or clear the in-progress measurement of a running turn.
  //
  // The live record is separate from the settled one, so a partial read can
  // never overwrite a settled measurement. A settled child has no turn in
  // flight, so a late sample is refused instead of being shown as current.
  async function setUsageLive({ childId, usageLive }) {
    return serialize(async () => {
      requireId(childId, "childId");
      const record = await load(childId);
      if (usageLive === null || usageLive === undefined) {
        if (record.usageLive === undefined) return { childId };
        delete record.usageLive;
        await save(record);
        return { childId };
      }
      const live = requireUsageLive(usageLive);
      if (TERMINAL_STATUSES.has(record.status)) {
        fail("CONFLICT", "a settled child task cannot take a live usage sample");
      }
      record.usageLive = live;
      await save(record);
      return { childId };
    });
  }

  async function setOutputFolder({ childId, outputFolder }) {
    return serialize(async () => {
      requireId(childId, "childId");
      requireOutputFolder(outputFolder);
      const record = await load(childId);
      if (!supportsOutputFolder(record) || record.status !== "starting")
        fail("CONFLICT", "output folder requires a starting sandboxed read-only project checkout or isolated worktree");
      if (record.outputFolder !== undefined && JSON.stringify(record.outputFolder) !== JSON.stringify(outputFolder))
        fail("CONFLICT", "output folder identity is already bound for this child");
      if (record.outputFolder === undefined) { record.outputFolder = structuredClone(outputFolder); await save(record); }
      return { childId };
    });
  }

  async function setWorktree({ childId, sourcePath, sourceBranch, baseHead, branch, path: worktreePath,
    lifecycleState, cleanupEligible, proofKind, creatorChildId, reusedFromChildId,
    reusedByChildId, ownerEpoch, retainedStateDigest, transferId, rootIdentity, gitIdentity, objectsIdentity,
    reconstructed, relocated, relocatedFromPath, relocatedFromCreatorChildId, relocatedFromBaseHead,
    relocatedFromRootIdentity, relocationMigrationDigest, relocationMigratedCount,
    scopeKind, scopedHead, subtreeOid, relativePath, projectRoot, projectFolder, fileCount }) {
    return serialize(async () => {
      requireId(childId, "childId");
      const worktree = { sourcePath, sourceBranch, baseHead, branch, path: worktreePath,
        lifecycleState, cleanupEligible, proofKind,
        ...(creatorChildId === undefined ? {} : { creatorChildId }),
        ...(reusedFromChildId === undefined ? {} : { reusedFromChildId }),
        ...(reusedByChildId === undefined ? {} : { reusedByChildId }),
        ...(ownerEpoch === undefined ? {} : { ownerEpoch }),
        ...(rootIdentity === undefined ? {} : { rootIdentity }),
        ...(gitIdentity === undefined ? {} : { gitIdentity }),
        ...(objectsIdentity === undefined ? {} : { objectsIdentity }),
        ...(reconstructed === undefined ? {} : { reconstructed }),
        ...(relocated === undefined ? {} : { relocated }),
        ...(relocatedFromPath === undefined ? {} : { relocatedFromPath }),
        ...(relocatedFromCreatorChildId === undefined ? {} : { relocatedFromCreatorChildId }),
        ...(relocatedFromBaseHead === undefined ? {} : { relocatedFromBaseHead }),
        ...(relocatedFromRootIdentity === undefined ? {} : { relocatedFromRootIdentity }),
        ...(relocationMigrationDigest === undefined ? {} : { relocationMigrationDigest }),
        ...(relocationMigratedCount === undefined ? {} : { relocationMigratedCount }),
        ...(retainedStateDigest === undefined ? {} : { retainedStateDigest }),
        // Durable scope marker: later reads, follow-ups, resume and removal
        // choose the scoped verifier from these fields, so they must persist.
        ...(scopeKind === undefined ? {} : { scopeKind }),
        ...(scopedHead === undefined ? {} : { scopedHead }),
        ...(subtreeOid === undefined ? {} : { subtreeOid }),
        ...(relativePath === undefined ? {} : { relativePath }),
        ...(projectRoot === undefined ? {} : { projectRoot }),
        ...(projectFolder === undefined ? {} : { projectFolder }),
        ...(fileCount === undefined ? {} : { fileCount }),
        ...(transferId === undefined ? {} : { transferId }) };
      requireWorktree(worktree, "worktree");
      if (cleanupEligible !== false) {
        fail("INVALID_INPUT", "a new worktree is not cleanup-eligible without an explicit owner action");
      }
      const record = await load(childId);
      if (record.targetMode !== "isolated-worktree") {
        fail("CONFLICT", "worktree state requires an isolated-worktree child");
      }
      if (record.worktree !== undefined) {
        if (JSON.stringify(record.worktree) === JSON.stringify(worktree)) return { childId };
        fail("CONFLICT", "worktree identity is already bound for this child");
      }
      record.worktree = worktree;
      record.target = worktree.path;
      await save(record);
      return { childId };
    });
  }

  async function reconstructMissingWorktree({ childId, expectedBinding, expectedWorktree, identities, relocation }) {
    return serialize(async () => {
      const record = await load(childId);
      if (record.targetMode !== "isolated-worktree" || record.accessMode !== "trusted-full-host" ||
          !["succeeded", "failed", "cancelled"].includes(record.status) ||
          record.resumeState?.phase === "starting" ||
          !record.worktree || record.worktree.reusedByChildId || record.worktree.cleanupEligible ||
          !["active", "invalid"].includes(record.worktree.lifecycleState) ||
          JSON.stringify(record.binding) !== JSON.stringify(expectedBinding) ||
          JSON.stringify(record.worktree) !== JSON.stringify(expectedWorktree))
        fail("CONFLICT", "the saved checkout or session changed before reconstruction");
      const { rootIdentity, gitIdentity, objectsIdentity } = identities;
      if (![rootIdentity, gitIdentity, objectsIdentity].every(value => /^[0-9]+:[0-9]+$/u.test(value ?? '')) ||
          rootIdentity === record.worktree.rootIdentity)
        fail("CONFLICT", "fresh isolated checkout identity was not established");
      const { retainedStateDigest: _oldState, resumeEvidenceDigest: _oldResumeEvidence, ...worktree } = record.worktree;
      if (relocation) {
        if (worktree.lifecycleState !== "invalid" || worktree.relocated === true ||
            relocation.creatorChildId === (worktree.creatorChildId ?? childId) ||
            relocation.path === worktree.path ||
            relocation.path !== path.join(path.dirname(worktree.path), relocation.creatorChildId))
          fail("CONFLICT", "fresh isolated checkout relocation changed its expected identity");
        record.worktree = {
          sourcePath: worktree.sourcePath, sourceBranch: worktree.sourceBranch,
          proofKind: worktree.proofKind, lifecycleState: "active", cleanupEligible: false,
          ownerEpoch: 1, creatorChildId: relocation.creatorChildId, path: relocation.path,
          branch: relocation.branch, baseHead: relocation.baseHead,
          rootIdentity, gitIdentity, objectsIdentity, reconstructed: true, relocated: true,
          relocatedFromPath: worktree.path,
          relocatedFromCreatorChildId: worktree.creatorChildId ?? childId,
          relocatedFromBaseHead: worktree.baseHead,
          ...(worktree.rootIdentity === undefined ? {} : { relocatedFromRootIdentity: worktree.rootIdentity }),
          ...(relocation.migrationDigest === undefined ? {} : { relocationMigrationDigest: relocation.migrationDigest }),
          ...(relocation.migratedCount === undefined ? {} : { relocationMigratedCount: relocation.migratedCount }),
        };
        record.target = relocation.path;
      } else {
        record.worktree = { ...worktree, lifecycleState: "active", rootIdentity, gitIdentity, objectsIdentity,
          reconstructed: true };
      }
      requireWorktree(record.worktree);
      await save(record);
      return { childId };
    });
  }

  async function setWorktreeState({ childId, lifecycleState, cleanupEligible = false, ownerAuthorized = false,
    reusedByChildId, ownerEpoch, scopeDigest, retainedStateDigest, resumeEvidenceDigest }) {
    return serialize(async () => {
      requireId(childId, "childId");
      if (!WORKTREE_LIFECYCLE_STATES.has(lifecycleState)) {
        fail("INVALID_INPUT", "worktree lifecycleState is invalid");
      }
      if (typeof cleanupEligible !== "boolean") {
        fail("INVALID_INPUT", "worktree cleanupEligible must be boolean");
      }
      if (cleanupEligible && (lifecycleState !== "cleanup-eligible" || ownerAuthorized !== true)) {
        fail("INVALID_INPUT", "cleanup eligibility requires an explicit owner action");
      }
      const record = await load(childId);
      if (record.worktree === undefined) fail("CONFLICT", "child has no bound worktree");
      if (cleanupEligible && record.worktree.reusedByChildId !== undefined) {
        fail("CONFLICT", "a worktree transferred to a successor child is not cleanup-eligible on the former child");
      }
      if (scopeDigest !== undefined &&
          (typeof scopeDigest !== "string" || !REVISION_RE.test(scopeDigest))) {
        fail("INVALID_INPUT", "worktree scopeDigest must be a SHA-256 hex digest");
      }
      if (retainedStateDigest !== undefined &&
          (typeof retainedStateDigest !== "string" || !REVISION_RE.test(retainedStateDigest))) {
        fail("INVALID_INPUT", "worktree retainedStateDigest must be a SHA-256 hex digest");
      }
      if (resumeEvidenceDigest !== undefined &&
          (typeof resumeEvidenceDigest !== "string" || !REVISION_RE.test(resumeEvidenceDigest))) {
        fail("INVALID_INPUT", "worktree resumeEvidenceDigest must be a SHA-256 hex digest");
      }
      const updated = { ...record.worktree, lifecycleState, cleanupEligible,
        ...(reusedByChildId === undefined || reusedByChildId === null ? {} : { reusedByChildId }),
        ...(ownerEpoch === undefined ? {} : { ownerEpoch }),
        ...(scopeDigest === undefined ? {} : { scopeDigest }),
        ...(retainedStateDigest === undefined ? {} : { retainedStateDigest }),
        ...(resumeEvidenceDigest === undefined ? {} : { resumeEvidenceDigest }) };
      if (reusedByChildId === null) delete updated.reusedByChildId;
      requireWorktree(updated, "worktree");
      record.worktree = updated;
      await save(record);
      return { childId };
    });
  }

  async function read({ childId } = {}) {
    requireId(childId, "childId");
    const record = await load(childId);
    return { child: snapshot(record) };
  }

  async function list({ parentTaskId } = {}) {
    if (typeof parentTaskId !== "string" || !PARENT_ID_RE.test(parentTaskId)) {
      fail("INVALID_INPUT", "parentTaskId is malformed");
    }
    return serialize(async () => {
      await ensureTaskSummaries(parentTaskId);
      const children = [...taskSummaries.get(parentTaskId).values()]
        .sort((a, b) => a.childId.localeCompare(b.childId))
        .map((entry) => structuredClone(entry));
      return { children };
    });
  }

  return Object.freeze({ create, claimResume, markResumeContact, restorePrelaunchResume, cancelUninvokedResume, settleInterruptedResumeForReplacement, markResumeOpen, settleStoppedWorkspaceResume, appendMessage, recordActivity, setBinding, setStatus, setProgress,
    setUsageLive, setOutputFolder, setWorktree, setWorktreeState, reconstructMissingWorktree,
    read, list, supportsAtomicResumeRebaseline: true });
}

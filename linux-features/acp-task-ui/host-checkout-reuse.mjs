// Host-owned isolated checkout reuse inspection, coordinator reconciliation,
// and main-checkout read-only review window verification.
//
// Staged alongside `host-child-task-service.mjs` under
// `.codex-linux/features/acp-task-ui/host-checkout-reuse.mjs`.

import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, readFile, readlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { verifyRecordedIsolatedWorktree, verifyRecordedScopedIsolatedWorktree, isolatedGit } from "./host-isolated-worktree.mjs";
import { bindingRecord, isPromptResponseBinding } from "./host-current-checkout-response-binding.mjs";
import { readVersionedRecord } from "./host-release-contracts.mjs";
import { openVerifiedRoot } from "./host-input-staging.mjs";
import { ignoredDirectoryCoverage } from "./host-output-inventory.mjs";
import { normalizeWriteScope, sha256 } from "./host-release-contracts.mjs";
import {
  checkoutTargetId,
  commitHostRelease,
  isHostProducedRelease,
  sameChildResumeBindingProblem,
  transferableWriterBindingProblem,
  writerBindingFingerprint,
  writerBindingProblem,
} from "./host-writer-release-producer.mjs";

const TRANSFER_SOURCE_LIMIT = 8 * 1024 * 1024;

function trimmed(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  return s.length === 0 ? null : s;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}

function reviewWindowDigest(record) {
  return sha256(stable({
    schema: record.schema,
    childId: record.childId,
    checkoutPath: record.checkoutPath,
    baseHead: record.baseHead,
    contentSha256: record.contentSha256,
    indexDigest: record.indexDigest,
    statDigest: record.statDigest,
    baseline: record.baseline,
    mutationEpoch: record.mutationEpoch,
    capturedAt: record.capturedAt,
    checkoutIdentity: record.checkoutIdentity ?? null,
    readOnlyMount: record.readOnlyMount ?? null,
  }));
}

async function observeReviewCheckoutIdentity(options) {
  const { openPhysicalCheckoutObservation } =
    await import("./host-current-checkout-target.mjs");
  return openPhysicalCheckoutObservation(options);
}

const HOST_STATE_ROOT_ENTRIES = new Set([
  "children",
  "transfers",
  "send-inputs",
  "review-windows",
  "artifacts",
  "worktrees",
  "send-intents.json",
  "send-intents.lock",
  "checkout-locks.json",
  "checkout-locks.lock",
  "startup-phases.json",
  "readiness-cache.json",
  "plan-approvals.json",
]);

function isExcludedHostStatePath(relPath, rootReal, excludeRootReal) {
  if (!relPath || !excludeRootReal) return false;
  if (excludeRootReal === rootReal) {
    const first = relPath.split("/", 1)[0];
    return HOST_STATE_ROOT_ENTRIES.has(first) || first.endsWith(".lock") || first.startsWith(".tmp-");
  }
  if (excludeRootReal.startsWith(rootReal + path.sep)) {
    const relExclude = path.relative(rootReal, excludeRootReal).split(path.sep).join("/");
    return relPath === relExclude || relPath.startsWith(relExclude + "/");
  }
  return false;
}

export async function inspectMainCheckoutReviewSnapshot(projectRoot, { excludeRootDir = null } = {}) {
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot))
    throw new Error("Transfer source checkout is unavailable");
  const rootReal = await realpath(projectRoot);
  if (rootReal !== projectRoot) throw new Error("Transfer source checkout is not canonical");
  let excludeRootReal = null;
  if (typeof excludeRootDir === "string" && path.isAbsolute(excludeRootDir)) {
    try { excludeRootReal = await realpath(excludeRootDir); }
    catch { excludeRootReal = path.resolve(excludeRootDir); }
  }
  const run = async (args) => (await isolatedGit(projectRoot, args,
    { encoding: "buffer", maxBuffer: TRANSFER_SOURCE_LIMIT })).stdout;
  const head = (await run(["rev-parse", "--verify", "HEAD"])).toString("utf8").trim();
  if (!/^[a-f0-9]{40,64}$/.test(head)) throw new Error("Transfer source HEAD is invalid");
  const diff = await run(["diff", "--binary", "--no-textconv", "--no-ext-diff", "HEAD", "--"]);
  const stagedDiff = await run(["diff", "--cached", "--binary", "--no-textconv", "--no-ext-diff", "HEAD", "--"]);
  const untracked = await run(["ls-files", "--others", "--exclude-standard", "-z"]);
  const tracked = await run(["ls-files", "-z"]);
  const hash = createHash("sha256");
  const indexHash = createHash("sha256");
  const statHash = createHash("sha256");
  const frame = (targetHash, value) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    targetHash.update(String(bytes.length)).update(":").update(bytes);
  };
  frame(hash, head);
  frame(hash, diff);
  frame(indexHash, head);
  frame(indexHash, stagedDiff);
  let total = diff.length + untracked.length;
  const parseNullList = (buf, label) => {
    const list = [];
    for (let start = 0; start < buf.length;) {
      const end = buf.indexOf(0, start);
      if (end < 0) throw new Error(`Transfer source has malformed ${label} names`);
      const raw = buf.subarray(start, end);
      const name = raw.toString("utf8");
      if (!Buffer.from(name).equals(raw)) throw new Error(`Transfer source has a non-UTF8 ${label} name`);
      list.push(name);
      start = end + 1;
    }
    return list;
  };
  const names = parseNullList(untracked, "untracked")
    .filter((name) => !isExcludedHostStatePath(name, rootReal, excludeRootReal))
    .sort();
  const trackedNames = parseNullList(tracked, "tracked").sort();
  for (const name of names) {
    if (path.isAbsolute(name) ||
        name.split("/").includes("..")) throw new Error("Transfer source has an unsafe untracked name");
    const file = path.resolve(projectRoot, name);
    const parent = await realpath(path.dirname(file));
    if (!file.startsWith(projectRoot + path.sep) ||
        (parent !== projectRoot && !parent.startsWith(projectRoot + path.sep)))
      throw new Error("Transfer source escapes checkout");
    const stat = await lstat(file, { bigint: true });
    let content;
    if (stat.isSymbolicLink()) content = Buffer.from(await readlink(file));
    else if (stat.isFile()) {
      total += Number(stat.size);
      if (total > TRANSFER_SOURCE_LIMIT) throw new Error("Transfer source identity exceeds 8 MiB");
      content = await readFile(file);
    } else throw new Error("Transfer source has unsupported untracked content");
    total += stat.isSymbolicLink() ? content.length : 0;
    if (total > TRANSFER_SOURCE_LIMIT) throw new Error("Transfer source identity exceeds 8 MiB");
    frame(hash, name);
    frame(hash, content);
    frame(indexHash, name);
  }
  const allNames = [...new Set([...trackedNames, ...names])].sort();
  for (const name of allNames) {
    if (path.isAbsolute(name) || name.split("/").includes("..")) continue;
    const file = path.resolve(projectRoot, name);
    try {
      const stat = await lstat(file, { bigint: true });
      frame(statHash, `${name}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`);
    } catch (error) {
      if (error?.code === "ENOENT") frame(statHash, `${name}:deleted`);
      else throw error;
    }
  }
  return {
    head,
    contentSha256: hash.digest("hex"),
    indexDigest: indexHash.digest("hex"),
    statDigest: statHash.digest("hex"),
  };
}

export function createReviewWindowTracker({ rootDir }) {
  const reviewWindows = new Map();
  let hostCheckoutMutationEpoch = 0;

  function bumpCheckoutMutationEpoch() {
    hostCheckoutMutationEpoch += 1;
  }

  async function persistReviewWindow(childId, windowRecord) {
    reviewWindows.set(childId, windowRecord);
    try {
      const dir = path.join(rootDir, "review-windows");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(path.join(dir, `${childId}.json`), JSON.stringify(windowRecord), { mode: 0o600 });
    } catch { /* in-memory review window remains authoritative for this run */ }
    return windowRecord;
  }

  async function readReviewWindow(childId) {
    if (reviewWindows.has(childId)) return reviewWindows.get(childId);
    try {
      const text = await readFile(path.join(rootDir, "review-windows", `${childId}.json`), "utf8");
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && parsed.childId === childId) {
        reviewWindows.set(childId, parsed);
        return parsed;
      }
    } catch {}
    return null;
  }

  async function captureReviewWindow(childId, request, resolvedTarget, onPhase = null) {
    if (request.targetMode !== "read-only" || request.accessMode === "trusted-full-host") return null;
    const candidateRoot = trimmed(request.projectRoot) ?? resolvedTarget;
    const mark = phase => { try { onPhase?.(phase); } catch { /* Diagnostics never control capture. */ } };
    mark("review-snapshot-begin");
    try {
      if (!candidateRoot || !path.isAbsolute(candidateRoot)) throw new Error("review checkout unavailable");
      const snapshot = await inspectMainCheckoutReviewSnapshot(candidateRoot, { excludeRootDir: rootDir });
      let checkoutIdentity = null;
      let identityReason = null;
      mark("review-identity-begin");
      try {
        const observed = await observeReviewCheckoutIdentity({
          checkoutPath: candidateRoot,
          headCommit: snapshot.head,
          writerId: childId,
        });
        try { checkoutIdentity = structuredClone(observed.observation); }
        finally { await observed.close(); }
      } catch {
        identityReason = "review-checkout-identity-unverifiable";
      }
      const baseline = {
        head: snapshot.head,
        contentSha256: snapshot.contentSha256,
        indexDigest: snapshot.indexDigest,
        statDigest: snapshot.statDigest,
      };
      const record = {
        schema: 1,
        childId,
        checkoutPath: candidateRoot,
        baseHead: snapshot.head,
        contentSha256: snapshot.contentSha256,
        indexDigest: snapshot.indexDigest,
        statDigest: snapshot.statDigest,
        baseline,
        checkoutIdentity,
        checkoutIdentityReason: identityReason,
        readOnlyMount: {
          schema: 1,
          mode: "read-only",
          adapterTarget: resolvedTarget ?? null,
          verified: false,
          reason: "read-only-mount-observation-unavailable",
        },
        mutationEpoch: hostCheckoutMutationEpoch,
        capturedAt: new Date().toISOString(),
        verifiedAt: new Date().toISOString(),
        continuousStability: false,
        stable: false,
        verdictStatus: "unverifiable",
        status: "unverifiable",
        reason: identityReason ?? "continuous-review-monitor-unavailable",
        staleReason: identityReason ?? "continuous-review-monitor-unavailable",
        statChanged: false,
      };
      record.windowDigest = reviewWindowDigest(record);
      mark("review-persist-begin");
      return await persistReviewWindow(childId, record);
    } catch {
      mark("review-persist-begin");
      return await persistReviewWindow(childId, { schema: 1, childId, checkoutPath: candidateRoot ?? null,
        stable: false, verdictStatus: "unverifiable", status: "unverifiable",
        reason: "review-checkout-unverifiable", staleReason: "review-checkout-unverifiable" });
    }
  }

  async function verifyReviewWindow(child) {
    if (!child || child.targetMode !== "read-only" ||
        (child.accessMode ?? child.binding?.accessMode) === "trusted-full-host") return null;
    const existing = await readReviewWindow(child.childId);
    if (!existing) {
      return await persistReviewWindow(child.childId, { schema: 1, childId: child.childId,
        stable: false, verdictStatus: "unverifiable", status: "unverifiable",
        reason: "review-window-missing", staleReason: "review-window-missing" });
    }
    if (existing.status === "stale" || ["review-checkout-unverifiable", "review-window-missing"].includes(existing.reason)) return existing;
    try {
      if (existing.windowDigest && reviewWindowDigest(existing) !== existing.windowDigest) {
        return await persistReviewWindow(child.childId, {
          ...existing,
          verifiedAt: new Date().toISOString(),
          continuousStability: false,
          stable: false,
          verdictStatus: "stale",
          status: "stale",
          reason: "review-window-record-changed",
          staleReason: "review-window-record-changed",
          statChanged: false,
        });
      }
      const current = await inspectMainCheckoutReviewSnapshot(existing.checkoutPath, { excludeRootDir: rootDir });
      let identityChanged = false;
      if (existing.checkoutIdentity?.physicalKey) {
        let observed;
        try {
          observed = await observeReviewCheckoutIdentity({
            checkoutPath: existing.checkoutPath,
            headCommit: current.head,
            writerId: child.childId,
          });
          identityChanged = observed.observation.physicalKey !== existing.checkoutIdentity.physicalKey ||
            observed.observation.rootIdentity !== existing.checkoutIdentity.rootIdentity ||
            stable(observed.observation.context) !== stable(existing.checkoutIdentity.context);
        } finally {
          await observed?.close();
        }
      }
      const unchanged = !identityChanged &&
        existing.mutationEpoch === hostCheckoutMutationEpoch &&
        current.head === existing.baseHead &&
        current.contentSha256 === existing.contentSha256 &&
        current.indexDigest === existing.indexDigest &&
        current.statDigest === existing.statDigest;
      if (!unchanged) {
        const reason = identityChanged
          ? "review-checkout-identity-changed"
          : existing.mutationEpoch !== hostCheckoutMutationEpoch
          ? "review-checkout-mutated-during-window"
          : current.head !== existing.baseHead
            ? "review-checkout-head-changed"
            : current.contentSha256 !== existing.contentSha256 || current.indexDigest !== existing.indexDigest
              ? "review-checkout-changed"
              : "review-checkout-intermediate-change-detected";
        const statChanged = current.statDigest !== existing.statDigest;
        return await persistReviewWindow(child.childId, {
          ...existing,
          verifiedAt: new Date().toISOString(),
          stable: false,
          verdictStatus: "stale",
          status: "stale",
          reason,
          staleReason: reason,
          statChanged,
          observedHead: current.head,
          observedContentSha256: current.contentSha256,
          observedIndexDigest: current.indexDigest,
          observedStatDigest: current.statDigest,
        });
      }
      return await persistReviewWindow(child.childId, {
        ...existing,
        verifiedAt: new Date().toISOString(),
        // Equal endpoints do not prove that a file was not changed and restored.
        continuousStability: false,
        stable: false,
        verdictStatus: "unverifiable",
        status: "unverifiable",
        reason: existing.checkoutIdentityReason ?? "continuous-review-monitor-unavailable",
        staleReason: existing.checkoutIdentityReason ?? "continuous-review-monitor-unavailable",
        statChanged: false,
      });
    } catch {
      return await persistReviewWindow(child.childId, {
        ...existing,
        verifiedAt: new Date().toISOString(),
        stable: false,
        verdictStatus: "stale",
        status: "stale",
        reason: "review-checkout-unverifiable",
        staleReason: "review-checkout-unverifiable",
        statChanged: false,
      });
    }
  }

  async function recordReviewCompletion(childId, {
    promptMessageId,
    jobId,
    sessionId,
    coreResult,
    responseBinding,
    responseReason = "transport-response-missing",
    resultDigest = null,
  } = {}) {
    if (typeof childId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(childId) ||
        typeof promptMessageId !== "string" || !/^[A-Za-z0-9:._-]{1,256}$/u.test(promptMessageId)) return null;
    const existing = await readReviewWindow(childId);
    if (!existing) return null;
    let response;
    if (isPromptResponseBinding(responseBinding)) {
      const snapshot = responseBinding.snapshot();
      if (snapshot.jobId !== jobId || snapshot.sessionId !== sessionId) {
        response = {
          schema: 1,
          requestId: snapshot.requestId,
          jobId,
          sessionId,
          bound: false,
          reason: "transport-response-target-mismatch",
          wireStopReason: snapshot.stopReason,
          bindingDigest: snapshot.digest,
          expected: null,
          actual: null,
        };
      } else {
        try {
          response = bindingRecord(responseBinding.reconcile({ coreResult }));
          if (response.bound !== true && responseReason !== "response-missing") {
            response = { ...response, reason: responseReason };
          }
        }
        catch {
          response = {
            schema: 1,
            requestId: snapshot.requestId,
            jobId,
            sessionId,
            bound: false,
            reason: "transport-response-observation-malformed",
            wireStopReason: snapshot.stopReason,
            bindingDigest: snapshot.digest,
            expected: null,
            actual: null,
          };
        }
      }
    } else {
      response = {
        schema: 1,
        requestId: null,
        jobId,
        sessionId,
        bound: false,
        reason: responseReason,
        wireStopReason: null,
        bindingDigest: null,
        expected: null,
        actual: null,
      };
    }
    const verified = await verifyReviewWindow({ childId, targetMode: "read-only" });
    const completion = {
      schema: 1,
      childId,
      promptMessageId,
      jobId,
      sessionId,
      resultDigest,
      response,
      responseBound: response.bound === true,
      checkoutIdentityDigest: verified.checkoutIdentity?.physicalKey ?? null,
      windowDigest: verified.windowDigest ?? null,
      continuousStability: false,
      completedAt: new Date().toISOString(),
    };
    return await persistReviewWindow(childId, { ...verified, completion });
  }

  return Object.freeze({
    bumpCheckoutMutationEpoch,
    captureReviewWindow,
    recordReviewCompletion,
    verifyReviewWindow,
    readReviewWindow,
  });
}

export async function computeRetainedWorktreeStateDigest(worktreePath, inventory) {
  const run = async (args) => (await isolatedGit(worktreePath, args)).stdout;
  const currentHead = (await run(["rev-parse", "--verify", "HEAD"])).trim();
  const porcelain = await run(["status", "--porcelain=v1", "-z", "--ignored=matching", "-uall"]);
  // The ignored set is enumerated with collapsed directories, so a checkout
  // with a large ignored tree costs one entry instead of one entry per file.
  const ignoredRaw = await run(["ls-files", "--others", "-i", "--exclude-standard",
    "--directory", "--no-empty-directory", "-z"]);
  const ignoredPaths = ignoredRaw.split("\0").filter(Boolean).sort();
  const ignoredSummaries = [];
  let ignoredBytes = 0n;
  for (const rel of ignoredPaths) {
    const directory = rel.endsWith("/");
    const name = directory ? rel.slice(0, -1) : rel;
    if (path.isAbsolute(name) || name.split("/").includes("..")) throw new Error("unsafe ignored-file path");
    const fullPath = path.resolve(worktreePath, name);
    if (!fullPath.startsWith(worktreePath + path.sep)) throw new Error("ignored-file path escapes checkout");
    if (directory) {
      // An ignored directory is covered by a metadata digest of its whole tree.
      // A nested Git repository inside it is not this inventory's to attest,
      // so the handoff refuses it instead of hashing what it cannot prove.
      const coverage = await ignoredDirectoryCoverage(worktreePath, name);
      if (coverage.nested.length > 0)
        throw Object.assign(new Error("ignored-file handoff contains unsupported or oversized content"),
          { code: "IGNORED_HANDOFF_UNSUPPORTED" });
      ignoredSummaries.push({ path: name, kind: "directory", entries: coverage.entries,
        sha256: coverage.digest });
      continue;
    }
    {
      const st = await lstat(fullPath, { bigint: true });
      if (st.isFile() && st.size <= 8n * 1024n * 1024n && (ignoredBytes += st.size) <= 64n * 1024n * 1024n) {
        const bytes = await readFile(fullPath);
        ignoredSummaries.push({ path: rel, kind: "file", mode: Number(st.mode & 0o7777n),
          bytes: Number(st.size), sha256: sha256(bytes) });
      } else {
        throw Object.assign(new Error("ignored-file handoff contains unsupported or oversized content"),
          { code: "IGNORED_HANDOFF_UNSUPPORTED" });
      }
    }
  }
  return sha256(JSON.stringify({
    baseHead: inventory.baseHead,
    currentHead,
    inventoryDigest: inventory.digest,
    porcelainSha256: sha256(porcelain),
    ignoredSummaries,
  }));
}

// The release and successor may have different requested scopes. Bind the
// entire retained checkout using a canonical unscoped inventory; scope checks
// remain a separate prerequisite for the successor.
export async function captureRetainedWorktreeStateDigest(worktreePath, worktree, collectInventory) {
  return computeRetainedWorktreeStateDigest(worktreePath,
    await collectCanonicalInventory(worktreePath, worktree, collectInventory));
}

// A same-session refresh keeps ignored files in place and never transfers
// them, so its proof binds HEAD, the index, tracked files and unignored
// untracked files only. refreshRecordedIsolatedWorktree separately refuses an
// incoming revision that would touch an ignored path. Handoff, reopen and
// recovery must keep using captureRetainedWorktreeStateDigest.
export async function captureWorkspaceRefreshStateDigest(worktreePath, worktree, collectInventory) {
  const inventory = await collectCanonicalInventory(worktreePath, worktree, collectInventory);
  const run = async (args) => (await isolatedGit(worktreePath, args)).stdout;
  const currentHead = (await run(["rev-parse", "--verify", "HEAD"])).trim();
  const porcelain = await run(["status", "--porcelain=v1", "-z", "-uall"]);
  return sha256(JSON.stringify({
    kind: "workspace-refresh",
    baseHead: inventory.baseHead,
    currentHead,
    inventoryDigest: inventory.digest,
    porcelainSha256: sha256(porcelain),
  }));
}

// A refresh that must re-prove released state records the stronger retained
// digest, as did every refresh fence written before the refresh proof existed.
// A workspace whose ignored files cannot be digested has no retained digest, so
// it did not record one: that is a mismatch. Any other failure is still raised.
export async function workspaceRefreshStateMatches(worktreePath, worktree, collectInventory, expected) {
  if (await captureWorkspaceRefreshStateDigest(worktreePath, worktree, collectInventory) === expected) return true;
  try { return await captureRetainedWorktreeStateDigest(worktreePath, worktree, collectInventory) === expected; }
  catch (error) {
    if (error?.code === "IGNORED_HANDOFF_UNSUPPORTED") return false;
    throw error;
  }
}

async function collectCanonicalInventory(worktreePath, worktree, collectInventory) {
  const baseline = {
    schema: 1, head: worktree.scopedHead ?? worktree.baseHead, states: {}, indexStates: {}, inputDigests: {},
    ignoredPrefixes: [], rootIdentity: worktree.rootIdentity,
  };
  const inventory = await collectInventory(worktreePath, baseline, {
    scopePrefixes: null, writerActive: false, commitsAllowed: true,
  });
  if (!inventory.ok || !inventory.complete || inventory.unstable) {
    throw new Error(`canonical retained checkout inventory is incomplete (${inventory.reason ?? 'unstable'})`);
  }
  return inventory;
}

// A release counts for handoff only when the durable lock says the host
// released this exact writer. `priorChild.releaseContracts` is caller-supplied
// state: a record on the child object is a shape check, not evidence.
function summarizeReleaseInspection(inspection) {
  if (!inspection || typeof inspection !== "object") return null;
  return {
    verdict: inspection.verdict ?? "held",
    holds: Array.isArray(inspection.holds) ? [...inspection.holds] : [],
    firstHold: Array.isArray(inspection.holds) ? inspection.holds[0] ?? null : null,
    nextAction: inspection.nextAction ?? "retain-and-inspect",
    evidenceDigest: inspection.evidenceDigest ?? null,
  };
}

// A retained checkout stays bound to the scope of its last settled turn. A
// scoped follow-up rebinds it only when that follow-up settles, so a failed
// follow-up leaves the earlier binding in force. Name that recovery path.
export const RETAINED_SCOPE_MISMATCH =
  "The supplied write_scope differs from the scope this retained checkout is bound to by its last " +
  "settled turn; a follow-up that did not settle never rebinds it. Resume the exact session without " +
  "write_scope to reopen it as-is, then send a follow-up with intent_id and the new write_scope to rebind it.";
export const RETAINED_SCOPE_REQUIRED =
  "This retained checkout is bound to the write_scope of its last settled turn. Supply exactly that " +
  "write_scope, or resume the exact session without write_scope to reopen it as-is and then send a " +
  "follow-up with intent_id and the new write_scope to rebind it.";

export function releaseRecoveryFor(inspection, reason = null) {
  const observed = inspection && typeof inspection === "object" ? inspection : null;
  const fallbackAction = { "host-job-scope-unproven": "retain-and-inspect",
    "host-job-effect-unproven": "retain-and-inspect" }[reason] ?? null;
  if (!observed && !fallbackAction) return null;
  const nextAction = observed && typeof observed.nextAction === "string"
    ? observed.nextAction : fallbackAction ?? "retain-and-inspect";
  const firstHold = observed && Array.isArray(observed.holds) ? observed.holds[0] ?? null : reason;
  const recovery = {
    "retain-and-inspect": "The host needs to verify the named writer, scope, output or effect before handoff; the checkout is preserved.",
    "await-output-drain": "Wait for output to flush and for the host to verify any partial output; no prompt is replayed.",
    "owner-reconcile-effect": "The named effect needs owner reconciliation before the checkout can be released.",
    "reconcile-ownership": "The checkout owner changed; reconcile the new owner before handoff.",
    "requalify-route": "The release route cannot prove containment for this writer; route requalification is required and the checkout stays held.",
    none: "",
  }[nextAction] ?? null;
  return { firstHold, nextAction, recovery };
}

function hasDurableOutputInvalidation(child) {
  const diagnostic = child?.lastFailure?.diagnostic;
  return Boolean(
    child?.outputReconciliation ||
    child?.durableOutput?.invalidated === true ||
    child?.durableOutput?.invalidationUnverified === true ||
    diagnostic?.outputInvalidated === true ||
    ["OUTPUT_INVALID", "OUTPUT_LATE", "POST_TERMINAL_UPDATE",
      "OUTPUT_PERSISTENCE_FAILED", "OUTPUT_IDENTITY_MISMATCH"].includes(diagnostic?.reason),
  );
}

// Durable output invalidation (such as terminal OUTPUT_INVALID or OUTPUT_LATE)
// cannot clear by waiting, so it requires inspection/reconciliation rather than
// await-output-drain. Other evidence names no action; neither schedules
// automatic resume retries.
function unresolvedEvidenceHold(child) {
  const detail = hasDurableOutputInvalidation(child)
    ? releaseRecoveryFor({ nextAction: "retain-and-inspect" }) : null;
  return { error: "prior writer has unresolved output or recovery evidence; checkout remains held",
    code: "prior_writer_unreconciled",
    ...(detail ? { releaseNextAction: detail.nextAction, releaseRecovery: detail.recovery } : {}) };
}

export function durableReleaseRecorded({ lock, childId } = {}) {
  if (!lock || typeof lock !== "object") return false;
  if (typeof childId !== "string" || childId.length === 0) return false;
  // This recognizes a durable released state for fencing and holds. A later
  // handoff reservation separately requires the complete scope-bearing writer
  // binding and the exact digest recorded by the release transition.
  const bindingRecorded = writerBindingProblem(lock.writerBinding) === null &&
    /^[a-f0-9]{64}$/.test(lock.releaseWriterBindingDigest ?? "") &&
    writerBindingFingerprint(lock.writerBinding) === lock.releaseWriterBindingDigest;
  return bindingRecorded && lock.state === "released" && lock.reconciledByChildId === childId &&
    /^[a-f0-9]{64}$/.test(lock.releaseEvidenceDigest ?? "") &&
    /^[a-f0-9]{64}$/.test(lock.releasedStateDigest ?? "");
}

function durableReleaseReserved({ lock, childId, successorId }) {
  let bindingComplete = false;
  try {
    bindingComplete = transferableWriterBindingProblem(lock?.priorWriterBinding, lock?.priorTrustedHostRelease) === null &&
      /^[a-f0-9]{64}$/.test(lock?.priorReleaseWriterBindingDigest ?? "") &&
      writerBindingFingerprint(lock.priorWriterBinding) === lock.priorReleaseWriterBindingDigest;
  } catch {
    bindingComplete = false;
  }
  return bindingComplete && successorId !== null && lock?.state === "reserved" && lock.activeChildId === childId &&
    lock.reservedForChildId === successorId && lock.priorReleaseChildId === childId &&
    lock.priorReleaseEpoch === lock.ownerEpoch && lock.reservedEpoch === lock.ownerEpoch + 1 &&
    /^[a-f0-9]{64}$/.test(lock.priorReleaseEvidenceDigest ?? "") &&
    /^[a-f0-9]{64}$/.test(lock.priorRetainedStateDigest ?? "");
}

function sameChildResumeReserved({ lock, childId, attemptId }) {
  try {
    const isManual = lock?.sameChildResume?.manualAsIs === true;
    const digestOk = isManual
      ? (lock.sameChildResume.retainedStateDigest === null || /^[a-f0-9]{64}$/.test(lock.sameChildResume.retainedStateDigest ?? ''))
      : /^[a-f0-9]{64}$/.test(lock.sameChildResume.retainedStateDigest ?? '');
    return typeof attemptId === 'string' && lock?.state === 'reserved' &&
      lock.activeChildId === childId && lock.reservedForChildId === childId &&
      lock.reservedEpoch === lock.ownerEpoch + 1 && lock.sameChildResume?.attemptId === attemptId &&
      digestOk &&
      lock.retainedStateDigest === lock.sameChildResume.retainedStateDigest &&
      sameChildResumeBindingProblem(lock.writerBinding) === null &&
      writerBindingFingerprint(lock.writerBinding) === lock.sameChildResume.writerBindingDigest;
  } catch { return false; }
}

export function createCheckoutReuseInspector({
  store,
  transferLedger,
  collectInventory,
  recordedCloneRoot,
  isChildUnsettled,
  isChildLive,
  clearReconciliationFlag,
  hasUnresolvedRecoveryEvidence = null,
  acquireReleaseAuthority = null,
  commitTrustedHostRelease = null,
  checkReleasedWriterJobs = null,
  autoReleaseWriter = false,
  proveSameChildStopped = null,
  recoverPrecontactHandoff = null,
}) {
  async function reconcileAndInspectPriorIsolatedWorktree(
    priorChild,
    request,
    { allowSelfReservationForChildId = null } = {},
  ) {
    if (!priorChild || priorChild.targetMode !== "isolated-worktree") {
      return { error: "prior child is not an isolated-worktree writer", code: "invalid_target_mode" };
    }
    const priorId = priorChild.childId;
    // Owner manual no-prompt reopen (prompt-free resume of the exact
    // retained checkout/session) opens the worktree as-is. The host still
    // identifies the exact checkout/session and binds it to the same task,
    // but skips content/clean-status/baseline/inventory and proven
    // write-scope policing for this reopen. Subsequent prompts retain
    // write checks; no new write authority is granted by opening.
    // The resume admission owns this decision (an owner panel resume, or the
    // host-verified Codex trusted-host resume of the same exact session) and
    // names the exact child; recomputing it here from the actor alone refused
    // a resume that the host had already admitted.
    const hostAdmittedAsIs = request?.asIsReopenChildId === undefined
      ? request?.actor === 'user' : request.asIsReopenChildId === priorId;
    const isOwnerManualNoPromptReopen = hostAdmittedAsIs &&
      request?.resumeWithoutPrompt === true && request?.resumeChildId === priorId &&
      !request?.automaticResumeGuard;
    // Same-child recovery (the successor IS the prior child) is declared
    // here so every later hold in this inspection can consult it.
    const sameChild = allowSelfReservationForChildId === priorId && allowSelfReservationForChildId !== null;
    // Manual as-is reopen must be same-child only and exclude
    // automatic resume (guard). It never calls content inventory nor
    // derives a fresh retained digest; it preserves the prior durable
    // binding and writer-fencing only.
    const isManualSameChildAsIsReopen = isOwnerManualNoPromptReopen && sameChild && !request?.automaticResumeGuard;
    let sameChildStopped = false;
    if (typeof hasUnresolvedRecoveryEvidence === "function" && hasUnresolvedRecoveryEvidence(priorChild)) {
      return unresolvedEvidenceHold(priorChild);
    }
    if (typeof transferLedger?.readCheckoutOwnership !== "function" ||
        typeof transferLedger?.reserveCheckoutHandoff !== "function" ||
        typeof transferLedger?.assertCheckoutReservationCurrent !== "function") {
      return { error: "checkout ownership ledger is unavailable; handoff remains held",
        code: "checkout_release_unavailable" };
    }
    // A host-owned, exact pre-contact reservation may be retired after its
    // owner stopped. The hook does nothing for an active or uncertain writer.
    if (typeof recoverPrecontactHandoff === "function")
      await recoverPrecontactHandoff(priorChild);
    // The durable lock is the only release evidence a handoff may consume. A
    // record on the child object is caller-supplied and cannot bypass the
    // reconciliation hold.
    let earlyLock = transferLedger?.readCheckoutOwnership && priorChild.worktree?.path
      ? await transferLedger.readCheckoutOwnership({
          parentTaskId: priorChild.parentTaskId,
          creatorChildId: trimmed(priorChild.worktree.creatorChildId) ?? priorId,
          worktreePath: priorChild.worktree.path,
        })
      : null;
    let coordinatorReconciled = durableReleaseRecorded({ lock: earlyLock, childId: priorId }) ||
      durableReleaseReserved({ lock: earlyLock, childId: priorId, successorId: allowSelfReservationForChildId });
    if (coordinatorReconciled && typeof checkReleasedWriterJobs === "function") {
      let checked;
      try { checked = await checkReleasedWriterJobs({ child: priorChild, lock: earlyLock }); } catch { /* Keep the checkout held. */ }
      if (checked?.ok !== true) return {
        error: "previously released writer has an unresolved recorded job; its checkout remains held",
        code: "prior_writer_unreconciled", releaseFirstHold: "writer-job-scope-unproven",
      };
    }
    const ownResumeReservation = sameChild && sameChildResumeReserved({ lock: earlyLock,
      childId: priorId, attemptId: request.resumeAttemptId });
    if (ownResumeReservation) {
      let stopped = null;
      try { stopped = await proveSameChildStopped?.({ child: priorChild, lock: earlyLock,
        resumeAttemptId: request.resumeAttemptId }); } catch { /* Keep the checkout held. */ }
      if (stopped?.ok !== true) return { error: `same-child recovery is held: ${stopped?.reason ?? 'stopped proof unavailable'}`,
        code: 'prior_writer_unreconciled' };
      sameChildStopped = true;
    }
    let sameChildReason = null;
    if (sameChild && !ownResumeReservation && (!coordinatorReconciled || isManualSameChildAsIsReopen)) {
      let stopped = null;
      try { stopped = await proveSameChildStopped?.({ child: priorChild, lock: earlyLock }); } catch { stopped = null; }
      sameChildStopped = stopped?.ok === true;
      if (!sameChildStopped) sameChildReason = stopped?.reason ?? "same-child stopped proof is unavailable";
    }
    // An unsettled prior writer is held because it may still be writing. That
    // hold is a proxy, and the host-owned durable release is the positive proof
    // that supersedes it. The release must therefore be attempted BEFORE the
    // unsettled hold is applied, or a writer whose transport already closed can
    // never reach the release that would reconcile it.
    const priorUnsettled = Boolean(isChildUnsettled(priorChild)) && !ownResumeReservation;
    const autoRelease = typeof autoReleaseWriter === "function"
      ? autoReleaseWriter(priorChild) === true : autoReleaseWriter === true;
    let releasedHere = false;
    if (!coordinatorReconciled && !ownResumeReservation && !sameChildStopped && autoRelease && typeof acquireReleaseAuthority === "function") {
      const released = await reconcileRetainedCheckout({
        child: priorChild,
        reason: "completed writer release required before successor inspection",
      });
      if (released?.ok !== true) {
        const { ok: _ok, ...failure } = released ?? {};
        if (!priorUnsettled) {
          const detail = releaseRecoveryFor(failure.releaseInspection, failure.releaseReason);
          return {
            ...failure,
            error: failure.error ?? "host writer release is required before successor inspection",
            code: failure.code ?? "prior_writer_unreconciled",
            ...(detail ? { releaseFirstHold: detail.firstHold, releaseNextAction: detail.nextAction,
              releaseRecovery: detail.recovery } : {}),
          };
        }
        // The prior writer stays unreconciled. The automatic release failure is
        // why it stays unreconciled, so it is reported as detail on the same
        // hold instead of as a different outcome: a live writer, an unknown
        // descendant or job state and a missing host input all keep the
        // checkout held, and none of them releases a writer.
        //
        // A fenced checkout is a materially different outcome: the writer is
        // not the problem, the ownership record is. That keeps its own code so
        // the caller does not read a conflict as an unreconciled writer.
        const fenced = failure.code === "checkout_ownership_fenced";
        const detail = releaseRecoveryFor(failure.releaseInspection, failure.releaseReason);
        return {
          error: fenced
            ? (failure.error ?? "isolated checkout ownership is fenced")
            : "prior writer session is still running or needs reconciliation; its writable target has not been released",
          code: fenced ? "checkout_ownership_fenced" : "prior_writer_unreconciled",
          releaseReason: failure.releaseReason ?? failure.error ?? null,
          ...(failure.code ? { releaseCode: failure.code } : {}),
          ...(Array.isArray(failure.missingHostInputs)
            ? { missingHostInputs: [...failure.missingHostInputs] } : {}),
          ...(failure.releaseInspection ? { releaseInspection: failure.releaseInspection } : {}),
          ...(detail ? { releaseFirstHold: detail.firstHold, releaseNextAction: detail.nextAction,
            releaseRecovery: detail.recovery } : {}),
          ...(failure.writerScopeObservation
            ? { writerScopeObservation: failure.writerScopeObservation } : {}),
        };
      }
      earlyLock = await transferLedger.readCheckoutOwnership({
        parentTaskId: priorChild.parentTaskId,
        creatorChildId: trimmed(priorChild.worktree.creatorChildId) ?? priorId,
        worktreePath: priorChild.worktree.path,
      });
      coordinatorReconciled = durableReleaseRecorded({ lock: earlyLock, childId: priorId }) ||
        durableReleaseReserved({ lock: earlyLock, childId: priorId,
          successorId: allowSelfReservationForChildId });
      if (!coordinatorReconciled) {
        // The release reported success but the durable lock does not carry it.
        // A handoff consumes the durable record, never the report, so this
        // stays held rather than trusting the returned receipt.
        return {
          error: "host writer release did not produce a durable checkout transition",
          code: "prior_writer_unreconciled",
        };
      }
      releasedHere = true;
    }
    // The unsettled hold survives every case the host could not prove: no
    // release route, a live writer, an unproven scope or an unresolved effect.
    // Only a durable host-owned release lifts it.
    if (!coordinatorReconciled && !sameChildStopped && priorUnsettled) {
      return {
        error: "prior writer session is still running or needs reconciliation; its writable target has not been released",
        code: "prior_writer_unreconciled",
      };
    }
    // The durable host-owned release is the positive proof that supersedes the
    // unsettled proxy. It is reported so the service can apply its own
    // reconciliation gate and its own intent accounting; the helper decides
    // neither.
    const writerRelease = coordinatorReconciled ? {
      released: true,
      source: releasedHere ? "host-writer-release" : "durable-checkout-lock",
      evidenceDigest: earlyLock?.releaseEvidenceDigest ?? earlyLock?.priorReleaseEvidenceDigest ?? null,
      retainedStateDigest: earlyLock?.releasedStateDigest ?? earlyLock?.priorRetainedStateDigest ?? null,
      lockState: earlyLock?.state ?? null,
    } : null;
    // Same-child recovery: prove stopped-ness before the delivery holds
    // below, so a stopped writer with an unconfirmed prompt can resume
    // without a cross-owner release. The successor path still requires
    // the durable release (coordinatorReconciled).
    const latestPrompt = [...(priorChild.messages ?? [])].reverse().find((m) => m?.actor !== "agent");
    const latestPromptId = latestPrompt?.messageId ?? null;
    // A proven-stopped same-child writer cannot produce new output, and the
    // retained checkout is re-observed below, so the unconfirmed-delivery
    // holds do not apply. The durable-release-successor path still enforces
    // them through `coordinatorReconciled`.
    if (latestPromptId !== null && !coordinatorReconciled && !sameChildStopped) {
      if (sameChildReason !== null) {
        return { error: `same-child recovery is held: ${sameChildReason}`,
          code: "prior_writer_unreconciled", sameChildStopped: false };
      }
      const stage = priorChild.lastActivity?.messageId === latestPromptId ? priorChild.lastActivity?.stage : null;
      if (["invoked-unconfirmed", "local-write-unconfirmed"].includes(stage) ||
          (stage === "failed-unconfirmed" && priorChild.status !== "failed" && priorChild.status !== "cancelled")) {
        return {
          error: "prior writer prompt delivery or process release is unconfirmed; reconcile before handoff",
          code: "prior_writer_unreconciled",
        };
      }
      if (priorChild.status !== "cancelled" && priorChild.lastFailure?.promptMessageId === latestPromptId) {
        const diag = priorChild.lastFailure.diagnostic;
        if (diag?.sessionClosed !== true || diag?.cleanupComplete !== true || diag?.sessionRetained === true) {
          return {
            error: "prior writer session or descendant cleanup is not confirmed; checkout remains held",
            code: "prior_writer_unreconciled",
          };
        }
      }
    }
    const worktree = priorChild.worktree;
    if (!worktree || typeof worktree !== "object" || Array.isArray(worktree) ||
        worktree.lifecycleState !== "active" || worktree.cleanupEligible === true) {
      return {
        error: "prior child does not have an active retained isolated checkout",
        code: "checkout_not_active",
      };
    }
    if (worktree.reusedByChildId && worktree.reusedByChildId !== allowSelfReservationForChildId) {
      return {
        error: `isolated checkout was already transferred to ${worktree.reusedByChildId}`,
        code: "checkout_already_transferred",
      };
    }
    if (![worktree.rootIdentity, worktree.gitIdentity, worktree.objectsIdentity]
      .every((v) => typeof v === "string" && /^[0-9]+:[0-9]+$/.test(v))) {
      return { error: "retained checkout has no creation-time directory and Git identities; reuse requires verified migration",
        code: "checkout_identity_unavailable" };
    }
    const creatorChildId = trimmed(worktree.creatorChildId) ?? priorId;
    let cloneRootForPrior;
    try {
      cloneRootForPrior = recordedCloneRoot(priorChild);
      if (worktree.scopeKind === "scoped-isolated") {
        if (!sameChild) {
          return {
            error: "scoped isolated reuse is refused",
            code: "PROJECT_FOLDER_ISOLATED_SCOPE_UNSUPPORTED",
          };
        }
        await verifyRecordedScopedIsolatedWorktree({
          rootDir: cloneRootForPrior,
          childId: priorId,
          creatorChildId,
          sourcePath: worktree.sourcePath,
          sourceBranch: worktree.sourceBranch,
          baseHead: worktree.baseHead,
          branch: worktree.branch,
          worktreePath: worktree.path,
          projectFolder: worktree.projectFolder,
          expectedRootIdentity: worktree.rootIdentity,
          expectedGitIdentity: worktree.gitIdentity,
          expectedObjectsIdentity: worktree.objectsIdentity,
          expectedScopedHead: worktree.scopedHead,
          expectedSubtreeOid: worktree.subtreeOid,
        });
      } else {
        await verifyRecordedIsolatedWorktree({
          rootDir: cloneRootForPrior,
          childId: priorId,
          creatorChildId,
          sourcePath: worktree.sourcePath,
          sourceBranch: worktree.sourceBranch,
          baseHead: worktree.baseHead,
          branch: worktree.branch,
          worktreePath: worktree.path,
          expectedRootIdentity: worktree.rootIdentity,
          expectedGitIdentity: worktree.gitIdentity,
          expectedObjectsIdentity: worktree.objectsIdentity,
        });
      }
    } catch (error) {
      try { await store.setWorktreeState({ childId: priorId, lifecycleState: "invalid" }); } catch {}
      return {
        error: "recorded isolated checkout failed verification: " + errorMessage(error),
        code: "checkout_verification_failed",
      };
    }
    const priorLock = transferLedger?.readCheckoutOwnership
      ? await transferLedger.readCheckoutOwnership({
          parentTaskId: priorChild.parentTaskId,
          creatorChildId,
          worktreePath: worktree.path,
        })
      : null;
    if (!priorLock) {
      return { error: "checkout ownership record is missing; handoff remains held", code: "checkout_ownership_fenced" };
    }
    if (priorLock) {
      const selfReserved = durableReleaseReserved({ lock: priorLock, childId: priorId,
        successorId: allowSelfReservationForChildId });
      // An exact same-owner prompt-free resume that proved the writer stopped
      // may reconcile a retained checkout left in reconciliation-required by
      // a failed writerSessionAttempted reservation and continue on the same
      // session. Any other owner or live writer stays fenced.
      const sameOwnerQuiescentReconciliation = Boolean(
        sameChild && sameChildStopped && priorLock.activeChildId === priorId);
      if (priorLock.activeChildId !== priorId ||
          (priorLock.state === "reserved" && !selfReserved && !ownResumeReservation) ||
          (priorLock.state === "reconciliation-required" && !sameOwnerQuiescentReconciliation) ||
          (worktree.ownerEpoch !== undefined && priorLock.ownerEpoch !== worktree.ownerEpoch)) {
        return {
          error: "isolated checkout ownership is already reserved, transferred, or fenced",
          code: "checkout_ownership_fenced",
        };
      }
      if (!selfReserved && !ownResumeReservation && !durableReleaseRecorded({ lock: priorLock, childId: priorId })) {
        if (sameChild && sameChildStopped) {
          // Proven stopped above; the inspection below re-observes state.
        } else if (sameChild && typeof proveSameChildStopped === "function") {
          let stopped = null;
          try { stopped = await proveSameChildStopped({ child: priorChild, lock: priorLock }); } catch { stopped = null; }
          if (!stopped || stopped.ok !== true) {
            const reason = stopped?.reason ?? "same-child stopped proof is unavailable";
            return { error: `same-child recovery is held: ${reason}`,
              code: "prior_writer_unreconciled", sameChildStopped: stopped?.ok === true };
          }
          sameChildStopped = true;
        } else {
          return { error: "prior writer has no complete durable release", code: "prior_writer_unreconciled" };
        }
      }
    }
    let normalizedScope = null;
    if (request.writeScope != null) {
      try {
        normalizedScope = normalizeWriteScope(request.writeScope);
      } catch (error) {
        // A malformed scope is a diagnosability failure, not a scope change:
        // keep it distinguishable from a well-formed but different scope.
        return { error: errorMessage(error), code: "scope_invalid" };
      }
    }
    const priorScopeDigest = priorChild.releaseContracts?.["target-binding"]?.scopeDigest ??
      priorLock?.scopeDigest ?? null;
    const requestedScopeDigest = normalizedScope ? sha256(JSON.stringify(normalizedScope)) : null;
    // For owner manual no-prompt same-child as-is reopen, proven
    // write-scope policing is skipped; the handoff retains the prior
    // bound digest and does not grant new write authority. Subsequent
    // prompts and automatic/transfer paths still check it.
    // An as-is reopen grants no write authority, so even it may not carry a
    // caller-supplied different scope into the reopened binding. A scope the
    // host recovered from the session's own proof keeps the as-is exemption.
    if (priorScopeDigest !== null && requestedScopeDigest !== null && priorScopeDigest !== requestedScopeDigest &&
        !(isManualSameChildAsIsReopen && request.resumeScopeRecovered === true)) {
      return { error: RETAINED_SCOPE_MISMATCH, code: "scope_changed" };
    }
    if (!isManualSameChildAsIsReopen && priorScopeDigest !== null && requestedScopeDigest === null) {
      return { error: RETAINED_SCOPE_REQUIRED, code: "scope_changed" };
    }
    let rootOpened;
    try {
      rootOpened = await openVerifiedRoot(worktree.path);
    } catch (error) {
      return {
        error: "isolated checkout root could not be opened safely: " + errorMessage(error),
        code: "checkout_verification_failed",
      };
    }
    let rootIdentity;
    try {
      rootIdentity = rootOpened.identity;
    } finally {
      await rootOpened.handle.close();
    }
    if (rootIdentity !== worktree.rootIdentity)
      return { error: "retained checkout directory identity changed during verification", code: "checkout_verification_failed" };
    const inventoryBaseHead = priorLock.scopedRefresh?.head ?? priorLock.inventoryBaseHead ?? worktree.scopedHead ?? worktree.baseHead;
    // Owner manual no-prompt same-child as-is reopen opens the worktree
    // as-is: skip baseline ancestry, diff/inventory and conflict policing.
    if (!isManualSameChildAsIsReopen && inventoryBaseHead !== (worktree.scopedHead ?? worktree.baseHead)) {
      try { await isolatedGit(worktree.path, ['merge-base', '--is-ancestor', inventoryBaseHead, 'HEAD']); }
      catch { return { error: 'the refreshed workspace baseline is not an ancestor of the retained checkout',
        code: 'retained_work_invalid' }; }
    }
    let inventory = null;
    let retainedStateDigest = null;
    let hasConflict = false;
    if (isManualSameChildAsIsReopen) {
      // Manual same-child as-is: do not call any content inventory, hash
      // or snapshot at any stage. Preserve the prior durable binding and
      // writer-fencing; never synthesize or claim a fresh content digest.
      // Any existing digest stays only as historical metadata; it is
      // carried in the reservation with manualAsIs:true and is never
      // re-certified as fresh release proof. No inventory ran, so no
      // inventory summary is invented.
      const priorDigest = earlyLock?.retainedStateDigest ?? priorLock?.retainedStateDigest ?? priorLock?.priorRetainedStateDigest;
      retainedStateDigest = typeof priorDigest === 'string' && /^[a-f0-9]{64}$/.test(priorDigest) ? priorDigest : null;
      inventory = null;
    } else {
      const baseline = {
        schema: 1,
        head: inventoryBaseHead,
        states: {},
        indexStates: {},
        inputDigests: {},
        ignoredPrefixes: normalizedScope?.ignoredPrefixes ?? [],
        rootIdentity,
      };
      const scopePrefixes = normalizedScope?.prefixes ?? null;
      inventory = await collectInventory(worktree.path, baseline, {
        scopePrefixes,
        writerActive: false,
        commitsAllowed: true,
      });
      // The one-shot, prompt-free AGY reopen may carry existing review
      // artifacts through the same checkout. They still participate in the
      // retained digest and never become part of the next prompt's scope.
      const retainsPlaywrightArtifacts = sameChild && sameChildStopped &&
        request.automaticBoundResume && priorChild.agentKind === 'agy' &&
        priorChild.lastFailure?.diagnostic?.reason === 'UPDATE_BOUND_EXCEEDED' &&
        inventory.unsupported?.length === 0 && inventory.outsideEffectCeiling?.length === 0 &&
        inventory.outsideScope?.length > 0 && inventory.outsideScope.every(name =>
          /^output\/playwright\/(?:[\w-][\w.-]*\/)*(?:[\w-][\w.-]*\.(?:png|jpe?g|webp|ya?ml|html|aria\.txt)|manifest\.json|report\.json)$/u.test(name) &&
          inventory.changes.some(change => change.path === name && change.kind === 'untracked' &&
            change.working?.kind === 'file' && change.mode === '100644' &&
            change.index.length === 0 && change.committed === null));
      if (!inventory.ok || inventory.unstable || (!inventory.complete && !retainsPlaywrightArtifacts)) {
        return {
          error: `retained checkout work could not be verified cleanly (${inventory.reason ?? (inventory.outsideScope?.length ? "outside-scope" : inventory.unsupported?.length ? "unsupported-content" : "unstable")})`,
          code: inventory.outsideScope?.length ? "retained_work_outside_scope" : "retained_work_invalid",
        };
      }
      hasConflict = !isManualSameChildAsIsReopen && (inventory.changes ?? []).some((change) =>
        Array.isArray(change.index) && change.index.some((entry) => entry && Number(entry.stage) !== 0));
      if (hasConflict) {
        return {
          error: "retained checkout contains unresolved Git index merge conflicts",
          code: "retained_work_conflict",
        };
      }
      try {
        retainedStateDigest = await captureRetainedWorktreeStateDigest(worktree.path, worktree, collectInventory);
      } catch (error) {
        return {
          error: "retained checkout state digest could not be computed: " + errorMessage(error),
          code: "retained_work_invalid",
        };
      }
    }
    const checkedLock = await transferLedger.readCheckoutOwnership({
      parentTaskId: priorChild.parentTaskId, creatorChildId, worktreePath: worktree.path,
    });
    if (!checkedLock || checkedLock.activeChildId !== priorId ||
        (checkedLock.scopedRefresh?.head ?? checkedLock.inventoryBaseHead ?? worktree.scopedHead ?? checkedLock.baseHead) !== inventoryBaseHead)
      return { error: 'workspace ownership or its refreshed baseline changed during inspection',
        code: 'checkout_ownership_fenced' };
    if (ownResumeReservation && retainedStateDigest !== earlyLock.sameChildResume.retainedStateDigest)
      return { error: 'retained checkout changed during same-child recovery', code: 'retained_work_invalid' };
    // A release recorded earlier cannot override a later output or recovery
    // hold. Re-read after the asynchronous checkout inspection as well as at
    // entry, so a hold arriving during inspection cannot be consumed.
    if (typeof hasUnresolvedRecoveryEvidence === "function") {
      let current;
      try { current = (await store.read({ childId: priorId })).child; }
      catch { return { error: "prior writer recovery state could not be verified",
        code: "prior_writer_unreconciled" }; }
      if (!current || current.childId !== priorId || hasUnresolvedRecoveryEvidence(current)) {
        return unresolvedEvidenceHold(current?.childId === priorId ? current : null);
      }
    }
    const currentEpoch = priorLock?.ownerEpoch ?? worktree.ownerEpoch ?? 1;
    const handoff = {
      creatorChildId,
      sourceChildId: priorId,
      cloneRoot: cloneRootForPrior,
      worktree,
      proofKind: worktree.proofKind,
      priorEpoch: currentEpoch,
      ownerEpoch: currentEpoch,
      nextEpoch: currentEpoch + 1,
      retainedStateDigest,
      ...(isManualSameChildAsIsReopen ? {
        manualAsIs: true,
        retainedStateDigestFresh: false,
      } : {}),
      ...(sameChildStopped && (!coordinatorReconciled || isManualSameChildAsIsReopen) ? {
        sameChildRecovery: true,
        sameChildWriterBindingDigest: writerBindingFingerprint(priorLock.writerBinding),
      } : {}),
      scopeDigest: requestedScopeDigest ?? priorScopeDigest,
      // Only a digest derived from independently proven scope evidence may
      // authorize a scoped Resume/re-arm. The prior-lock fallback is metadata
      // and must never be re-certified as live scope.
      scopeDigestProven: requestedScopeDigest !== null,
      inventorySummary: isManualSameChildAsIsReopen ? null : {
        head: inventory.head,
        baseHead: inventory.baseHead,
        changedFiles: inventory.changes?.length ?? 0,
        commits: inventory.commits?.length ?? 0,
        nonempty: inventory.nonempty === true,
        digest: inventory.digest,
      },
    };
    return {
      ok: true,
      handoff,
      ...handoff,
      // The host proves the writer release; the service decides what its own
      // reconciliation gate and intent accounting do with that proof.
      writerRelease,
    };
  }

  async function reconcileRetainedCheckout({ child, reason, releaseDecision, releaseAuthority = null,
    releaseEvidence = null }) {
    const cleanReason = trimmed(reason);
    if (!cleanReason || cleanReason.length > 1024)
      return { error: "a bounded reconciliation reason (1-1024 chars) is required", code: "invalid_reconciliation_reason" };
    if (!child || child.targetMode !== "isolated-worktree")
      return { error: "child task is not an isolated-worktree writer", code: "invalid_target_mode" };
    if (isChildLive(child.childId))
      return { error: "writer session is still live; cleanup cannot be inferred", code: "prior_writer_unreconciled" };
    // A reason, a filesystem inventory, and absence from this host's in-memory
    // maps cannot prove that an old process and its descendants stopped or that
    // their effects were reconciled.
    //
    // A caller-supplied record is not host evidence either. Version-one
    // release-shaped records remain held even when their fields look complete;
    // their shape does not establish a durable host-owned release.
    //
    // The record is still inspected so the refusal can say why, but it can never
    // produce a release.
    if (releaseDecision !== null && releaseDecision !== undefined) {
      const read = readVersionedRecord("release-record", releaseDecision);
      return {
        error: "a caller-supplied release record cannot release this checkout; a host-owned release result and a durable lock transition are required",
        code: "checkout_release_requires_host_evidence",
        recordState: read.ok ? (read.executable === true ? "shape-valid" : "not-executable") : "unreadable",
        recordReason: read.reason ?? null,
      };
    }
    async function releaseContext() {
      const worktree = child.worktree;
      if (!worktree || typeof worktree.path !== "string" || !worktree.path.startsWith("/")) {
        return { error: "child task has no retained checkout to release", code: "checkout_not_active" };
      }
      if (!transferLedger || typeof transferLedger.readCheckoutOwnership !== "function" ||
          typeof transferLedger.reconcileCheckoutLock !== "function") {
        return { error: "checkout ownership ledger is unavailable; the release cannot be recorded durably",
          code: "checkout_release_unavailable" };
      }
      const creatorChildId = trimmed(worktree.creatorChildId) ?? child.childId;
      const lock = await transferLedger.readCheckoutOwnership({
        parentTaskId: child.parentTaskId, creatorChildId, worktreePath: worktree.path,
      });
      if (!lock) return { error: "checkout ownership lock is missing", code: "checkout_ownership_fenced" };
      return { worktree, creatorChildId, lock };
    }

    let effectiveReleaseAuthority = releaseAuthority;
    let effectiveRetainedStateDigest = null;
    let context = null;
    if (effectiveReleaseAuthority === null || effectiveReleaseAuthority === undefined) {
      if (child.accessMode === "trusted-full-host" && typeof commitTrustedHostRelease === "function") {
        context = await releaseContext();
        if (context.error) return context;
        return await commitTrustedHostRelease({ child, lock: context.lock,
          captureRetainedStateDigest: () => captureRetainedWorktreeStateDigest(
            context.worktree.path, context.worktree, collectInventory) });
      }
      if (typeof acquireReleaseAuthority !== "function")
        return { error: "verified process release and effect reconciliation are required before this checkout can be released",
          code: "checkout_reconciliation_evidence_required" };
      context = await releaseContext();
      if (context.error) return context;
      let acquired;
      try {
        acquired = await acquireReleaseAuthority({
          child,
          lock: context.lock,
          captureRetainedStateDigest: () => captureRetainedWorktreeStateDigest(
            context.worktree.path, context.worktree, collectInventory),
        });
      } catch (error) {
        return {
          error: `host writer release could not be observed (${errorMessage(error).slice(0, 256)})`,
          code: "checkout_reconciliation_evidence_required",
        };
      }
      if (!acquired || acquired.ok !== true || !isHostProducedRelease(acquired.authority)) {
        if (acquired && acquired.ok === false) {
          const { ok: _ok, ...failure } = acquired;
          return failure;
        }
        return {
          error: "host writer release did not produce release authority",
          code: "checkout_release_requires_host_evidence",
        };
      }
      effectiveReleaseAuthority = acquired.authority;
      effectiveRetainedStateDigest = acquired.retainedStateDigest ?? null;
    }
    // A shape-only IPC value cannot forge the producer's in-process brand.
    // Service production obtains it only through the host-only acquisition
    // callback; a renderer-supplied authority is still refused.
    if (effectiveReleaseAuthority !== null && effectiveReleaseAuthority !== undefined) {
      if (!isHostProducedRelease(effectiveReleaseAuthority)) {
        return {
          error: "this release authority was not produced by the host; a caller cannot release its own writer",
          code: "checkout_release_requires_host_evidence",
        };
      }
      context ??= await releaseContext();
      if (context.error) return context;
      const { worktree, creatorChildId, lock } = context;
      let currentStateDigest = effectiveRetainedStateDigest;
      if (!/^[a-f0-9]{64}$/.test(currentStateDigest ?? "")) try {
        currentStateDigest = await captureRetainedWorktreeStateDigest(worktree.path, worktree, collectInventory);
      } catch {
        return { error: "retained checkout state cannot be re-observed", code: "checkout_release_requires_fresh_evidence" };
      }
      const committed = await commitHostRelease({
        authority: effectiveReleaseAuthority, ledger: transferLedger,
        parentTaskId: child.parentTaskId, creatorChildId, worktreePath: worktree.path,
        childId: child.childId, targetId: checkoutTargetId(worktree.path), ownerEpoch: lock.ownerEpoch,
        retainedStateDigest: currentStateDigest,
        reason: `checkout release: ${cleanReason}`,
      });
      if (!committed.ok) {
        const detail = releaseRecoveryFor(committed.inspection ? summarizeReleaseInspection(committed.inspection) : null);
        return {
          error: `host release could not be committed (${committed.reason})`,
          code: committed.reason === "lock-reserved-for-successor" || committed.reason === "lock-owned-by-another-child"
            ? "checkout_ownership_fenced"
            : "checkout_release_requires_host_evidence",
          releaseReason: committed.reason,
          ...(committed.inspection
            ? { releaseInspection: summarizeReleaseInspection(committed.inspection),
                releaseFirstHold: detail?.firstHold ?? null, releaseNextAction: detail?.nextAction ?? null,
                releaseRecovery: detail?.recovery ?? null }
            : {}),
        };
      }
      return { ok: true, released: true, lock: committed.lock,
        evidenceDigest: effectiveReleaseAuthority.evidenceDigest };
    }
    return { error: "verified process release and effect reconciliation are required before this checkout can be released",
      code: "checkout_reconciliation_evidence_required" };
  }

  return Object.freeze({
    reconcileAndInspectPriorIsolatedWorktree,
    reconcileRetainedCheckout,
  });
}

// Versioned S0 readers for dispatch intent, inputs, results, targets and
// release evidence. Unknown versions stay readable and are not executable.
// Logical intent is never derived from prompt text, tuple or digest.
import { createHash } from "node:crypto";

export const CONTRACT_SCHEMA = 1;
export const NATIVE_PROMPT_CHAR_LIMIT = 32_768;
export const SERIALIZED_PROMPT_BYTE_LIMIT = 64 * 1024;
export const DISPATCH_ACK_TIMEOUT_MS = 15_000;
// An adapter whose own setup legitimately costs more than the shared default
// declares its own dispatch acknowledgement window. The bound keeps a declared
// budget from turning into an unbounded dispatch.
export const MAX_DISPATCH_ACK_TIMEOUT_MS = 300_000;
export const INPUT_LIMITS = Object.freeze({
  maxEntries: 256,
  maxEntryBytes: 8 * 1024 * 1024,
  maxTotalBytes: 32 * 1024 * 1024,
  maxManifestBytes:128*1024,
});
export const DISPATCH_CAPABILITIES = Object.freeze({
  schema: CONTRACT_SCHEMA,
  completion: Object.freeze(["settled", "dispatch"]),
  intentRead: true,
  completeResult: true,
  outputInventory: true,
  // Writer release and same-path transfer stay held in this increment.
  releaseCommit: false,
  targetTransfer: false,
  currentBranch: false,
  preStartPermit: false,
  dispatchTargets: Object.freeze(["read-only"]),
  // Every route whose adapter declares preparedInputs: true. A stale list
  // misleads the orchestrator about which routes accept a prepared target.
  preparedInputRoutes: Object.freeze(["codex-acp", "claude-code", "deepseek", "mimo", "mcode", "qwen-code"]),
  preparedInputCompletion: "settled",
  sealedEvidence: false,
});

const HASH = /^[a-f0-9]{64}$/;
const INTENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const OPERATIONS = new Set(["reserved", "preparing", "contact-possible", "prompt-invoked", "settling", "settled", "held", "expired"]);
const DELIVERIES = new Set(["not-dispatched", "invoked-unconfirmed", "local-write-complete", "response-observed"]);
const DIGEST_FIELDS = Object.freeze([
  "message", "targetMode", "accessMode", "agentKind", "modelId", "effortId", "allowedReasoningEfforts", "sessionEffortId", "councilRole", "phaseId",
  "sourceRevision", "childId", "reopenChildId", "resumeChildId", "sourceCheckout", "inputDeclarations", "inputBytes",
  "completion", "sourceBaseHead", "catalogRevision", "runtimeRevision",
  "configurationDigest", "briefRevision", "writeScope", "purposeLabel", "toolNetworkDisabled", "deepSeekTeamwork", "refreshWorkspace", "projectFolderScope", "readOnlyBranch",
]);

export function sha256(value) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  return createHash("sha256").update(data).digest("hex");
}

function text(value, pattern = ID) {
  return typeof value === "string" && pattern.test(value);
}

export function declaredFieldDigests(fields) {
  const digests = {};
  for (const key of DIGEST_FIELDS) {
    if (fields[key] === undefined) continue;
    digests[key] = sha256(stable(fields[key]));
  }
  return digests;
}

export function requestDigest(fieldDigests) {
  const ordered = {};
  for (const key of DIGEST_FIELDS) if (fieldDigests[key] !== undefined) ordered[key] = fieldDigests[key];
  return sha256(stable(ordered));
}

export function differingDigestFields(left, right) {
  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
  return [...keys].filter((key) => left?.[key] !== right?.[key]).sort();
}

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
}

function unknownVersion(body) {
  return {
    ok: true, readable: true, executable: false, held: true,
    reason: "unknown-version", schema: body?.schema ?? null, record: body,
  };
}

function malformed(reason) {
  return { ok: false, readable: false, executable: false, held: true, reason };
}

export function readVersionedRecord(kind, body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return malformed("malformed");
  if (body.schema !== CONTRACT_SCHEMA) {
    const unknown = unknownVersion(body);
    // Preserve the journal frame, but never project an unrecognized release
    // version as a committed release before its authority can be verified.
    return kind === "release-record"
      ? { ...unknown, record: { ...body, releaseCommit: false } }
      : unknown;
  }
  const validator = VALIDATORS[kind];
  if (!validator) return { ok: true, readable: true, executable: false, held: true, reason: "unknown-kind", record: body };
  const checked = validator(body);
  if (!checked.ok) return { ok: false, readable: true, executable: false, held: true, reason: checked.reason, record: body };
  return { ok: true, readable: true, executable: checked.executable !== false, held: checked.held === true,
    ...(checked.reason ? { reason: checked.reason } : {}), record: checked.value };
}

function requireCommon(body, fields) {
  for (const field of fields) if (!text(body[field])) return `${field} is malformed`;
  return null;
}

const VALIDATORS = {
  "dispatch-operation"(body) {
    const problem = requireCommon(body, ["intentId", "operationId", "parentTaskId"]);
    if (problem) return { ok: false, reason: problem };
    if (!INTENT_ID.test(body.intentId) || !OPERATIONS.has(body.state) || !DELIVERIES.has(body.delivery)) {
      return { ok: false, reason: "dispatch operation fields are invalid" };
    }
    if (!HASH.test(body.requestDigest ?? "")) return { ok: false, reason: "request digest is malformed" };
    const executable = body.state !== "held" && body.state !== "expired" && body.tombstone !== true;
    return { ok: true, executable, held: !executable, value: body };
  },
  "input-manifest"(body) {
    if (!Array.isArray(body.entries) || body.entries.length > INPUT_LIMITS.maxEntries) {
      return { ok: false, reason: "input manifest entries are invalid" };
    }
    if (!HASH.test(body.inputsDigest ?? "")) return { ok: false, reason: "inputs digest is malformed" };
    const safe=value=>typeof value==="string" && value && !value.includes("\\") && !value.includes("\0") && !value.startsWith("/") && value.split("/").every(p=>p && p!=="." && p!==".." && p.toLowerCase()!==".git");
    let total=0;const names=[];
    for(const e of body.entries){
      if(!e || !safe(e.destination) || !["working-baseline","evidence"].includes(e.purpose) || !HASH.test(e.sha256??"") ||
        !Number.isSafeInteger(e.bytes) || e.bytes<0 || e.bytes>INPUT_LIMITS.maxEntryBytes ||
        names.some(n=>n===e.destination||n.startsWith(e.destination+"/")||e.destination.startsWith(n+"/")))return {ok:false,reason:"input manifest entry is malformed"};
      names.push(e.destination);total+=e.bytes;
    }
    if(total>INPUT_LIMITS.maxTotalBytes || total!==body.totalBytes)return {ok:false,reason:"input manifest total is invalid"};
    // A record's sealedMount boolean is not a mount capability.
    const executable=body.sealedClaim!==true && !body.entries.some(e=>e.purpose==="evidence");
    return {ok:true,executable,held:!executable,value:body};
  },
  "result-edition"(body) {
    if (!HASH.test(body.sha256 ?? "") || !Number.isSafeInteger(body.bytes) || body.bytes < 0) {
      return { ok: false, reason: "result identity is malformed" };
    }
    if (!["partial", "reference-only", "verified-delivered", "unavailable"].includes(body.delivery)) {
      return { ok: false, reason: "result delivery is invalid" };
    }
    const executable = body.delivery === "verified-delivered" && body.complete === true && body.verdict === true;
    return { ok: true, executable, held: !executable, value: body };
  },
  "target-binding"(body) {
    // Legacy or incomplete provenance stays inspectable and is not writer admission.
    if (typeof body.creatorPath !== "string" || !body.creatorPath.startsWith("/") || /[\0\r\n]/.test(body.creatorPath) ||
        typeof body.branch !== "string" || !body.branch || /[\0\r\n]/.test(body.branch) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(body.baseHead ?? "") ||
        !Number.isSafeInteger(body.ownerEpoch) || body.ownerEpoch < 1) {
      return { ok: true, executable: false, held: true, value: { ...body, legacyHeld: true } };
    }
    if (body.transfer === true) {
      const verifiedTransfer = body.ownerEpoch >= 2 &&
        text(body.creatorChildId) &&
        text(body.reusedFromChildId) &&
        HASH.test(body.retainedStateDigest ?? "");
      return { ok: true, executable: verifiedTransfer, held: !verifiedTransfer, value: body };
    }
    return { ok: true, executable: true, value: body };
  },
  "release-record"(body) {
    // Version 1 can be made from caller-controlled fields or an informational
    // handoff; its shape does not prove a host-owned durable transition. Keep
    // the original journal frame intact and expose a held projection until a
    // separately verified release format is implemented.
    return { ok: true, executable: false, held: true, reason: "release-authority-unverified",
      value: { ...body, releaseCommit: false } };
  },
};

export function classifyFailureView(facts) {
  if (facts?.tombstone === true || facts?.state === "expired") return "expired";
  if (facts?.conflict === true) return "conflict";
  if (facts?.state === "settled") return "settled";
  if (facts?.contactPossible === true && facts?.state !== "settled") return "contact-held";
  if (facts?.delivery === "invoked-unconfirmed") return "invoked-unconfirmed";
  if (facts?.delivery === "local-write-complete" || facts?.delivery === "response-observed") {
    return facts.state === "settled" ? "settled" : facts.delivery;
  }
  if (facts?.state === "reserved" || facts?.state === "preparing") return "preparing";
  return "not-dispatched";
}

export function healthyContinuationDecision({
  requestedMode, recordedMode, busy, tupleMatches, readOnlyToWrite,
} = {}) {
  if (tupleMatches === false) return { ok: false, reason: "tuple-mismatch" };
  if (busy === true) return { ok: false, reason: "busy" };
  if (readOnlyToWrite === true || (recordedMode === "read-only" && ["isolated-worktree", "current-branch"].includes(requestedMode))) {
    return { ok: false, reason: "read-only-upgrade" };
  }
  if (requestedMode && recordedMode && requestedMode !== recordedMode) return { ok: false, reason: "mode-mismatch" };
  return { ok: true, mode: requestedMode || recordedMode || "read-only", inferred: !requestedMode && !!recordedMode };
}

export function serializedPromptExceeds(message) {
  if (typeof message !== "string") return { ok: false, reason: "message" };
  if (message.length > NATIVE_PROMPT_CHAR_LIMIT) {
    return { ok: false, reason: "native-char-limit", chars: message.length, limit: NATIVE_PROMPT_CHAR_LIMIT };
  }
  const bytes = Buffer.byteLength(JSON.stringify({message}));
  if (bytes > SERIALIZED_PROMPT_BYTE_LIMIT) {
    return { ok: false, reason: "serialized-byte-limit", bytes, limit: SERIALIZED_PROMPT_BYTE_LIMIT };
  }
  return { ok: true, chars: message.length, bytes };
}

// Describes the bounded assignment inside an already admitted target. It grants
// no filesystem access or commit authority.
export function normalizeWriteScope(scope) {
  const safe=p=>typeof p==="string"&&p.length>0&&p.length<=512&&!p.includes("\\")&&!/[\x00-\x1f]/.test(p)&&!p.startsWith("/")&&
    (p==="."||p.split("/").every(s=>s&&s!=="."&&s!==".."&&s.toLowerCase()!==".git"));
  if(!scope||typeof scope!=="object"||Array.isArray(scope)||Object.keys(scope).some(k=>!["prefixes","ignoredPrefixes"].includes(k))||
    !Array.isArray(scope.prefixes)||!scope.prefixes.length||scope.prefixes.length>64||scope.prefixes.some(p=>!safe(p))||
    scope.ignoredPrefixes!==undefined&&(!Array.isArray(scope.ignoredPrefixes)||scope.ignoredPrefixes.length>64||scope.ignoredPrefixes.some(p=>!safe(p))))
    throw new Error("write_scope requires 1-64 safe relative prefixes and at most 64 declared ignored prefixes");
  const prefixes=[...new Set(scope.prefixes)].sort(),ignoredPrefixes=[...new Set(scope.ignoredPrefixes??[])].sort();
  if(ignoredPrefixes.some(p=>!prefixes.some(s=>s==="."||p===s||p.startsWith(s+"/"))))throw new Error("ignored prefix is outside write_scope");
  return {prefixes,ignoredPrefixes};
}

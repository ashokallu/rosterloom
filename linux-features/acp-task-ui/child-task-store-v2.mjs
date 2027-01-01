// Journal-backed store. The legacy state-machine validators remain authoritative;
// only a bounded projection is passed to them. All history stays in the journal.
import fsSync, { constants as fsConstants, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { validAgentSignals } from './agent-failure-signals.mjs';
import { readVersionedRecord } from './host-release-contracts.mjs';
import { isSettledTransportLoss } from './host-recovery-policy.mjs';
import { isTrustedHostScopeReceipt, trustedHostBindingDigest, trustedHostUnboundScopeDigest, trustedHostUnlaunchedResumeDigest,
  trustedHostScopeProvesResumeDrain, trustedHostScopeProvesHistoricalResumeDrain } from './host-trusted-host-scopes.mjs';
import { codexResumeScope, isDrainedResumeRefusal } from './host-catalog-lease.mjs';
import { RECONCILIATION_PROGRESS, isResumeClaimAwaitingRetirement } from './host-reconciliation-progress.mjs';
import { nativeSessionHomeInUse, recordedSessionHome } from './host-native-sessions.mjs';
import { classifyDeliveryProof, isCleanCompletedTurn, isBoundStartupRecoveryHold, isBoundExceededCleanupFailure, isDrainedFailureSettlementReason, isLegacyTrustedHostPreWriteRefusal, isManualPromptFreeRecoveryFailure, isOutputInvalidatedFailure, isPreWritePromptRefusalFailure, isProvenUnboundPrePromptFailure } from './host-recovery-policy.mjs';
import { createLockHoldRecorder } from './journal-lock-holds.mjs';
import { createChildTaskStore as createLegacyStore, validateRecord, childSummary, hasDurableResume, messageTiming, requireId, snapshot, markPartialActivityHistory } from './child-task-store.mjs';
import { createChildJournal, withJournalLock, journalQueueDepth, withJournalSharedLock, journalLockHeldInContext, journalSharedLockHeldInContext, publishFile, safeDirectory, syncDirectory,
  readFileBounded, digest, journalError } from './child-task-journal.mjs';
import { isHistoricalCleanupStatus } from './host-reconciliation-progress.mjs';
const MAX_PROJECTION_BYTES = 512 * 1024;
// A task can legitimately have hundreds of retained sessions. Eight entries
// made each sorted list evict the previous list's entire working set.
const MAX_CACHE = 256;
// Activity polls for different chats share the store. Small list projections
// need room for several chats even when the full state cache is at capacity.
const MAX_LIST_SUMMARIES = 4096;
// A list can contain more children than the state cache, and one child can
// have both an output and reconciliation view. Keep these small verdicts
// across state eviction while retaining the existing total byte limit.
const MAX_VIEW_MEMO = 4096;
// The entry limit alone is not a memory bound when sessions contain long
// prompts. Bound serialized state as well; unusually large states are read
// from the journal without being retained.
const MAX_CACHE_SERIALIZED_BYTES = 32 * 1024 * 1024;
const LIST_READ_CONCURRENCY = 4;
// A list checks remembered records with blocking stats. It yields after this many,
// or sooner once they have held the event loop this long. One slow stat can still take longer.
const LIST_STAT_BATCH = 128;
const LIST_STAT_BUDGET_MS = 4;
const LIST_INDEX_LIFETIME_MS = 60_000;
const LIST_INDEX_SETTLED_MS = 2_000;
// A streamed chunk is durable once its journal frame is. The record file is
// only a checkpoint of that journal, and every reader replays the frames after
// it, so a stream of chunks replaces the record once per this many frames.
// Every other kind of write still publishes its own checkpoint.
const CHUNK_CHECKPOINT_FRAMES = 16;
// What tells a record file apart from the one that was read before.
const recordSignatureOf = info => `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
const MAX_OUTPUT_LOOKBACK_PAGES = 64;
const MAX_SCOPE_GATES = 128;
const GATE_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const CONTRACT_KINDS = ['dispatch-operation', 'input-manifest', 'result-edition', 'target-binding', 'release-record'];
const metadataKeys = ['childId','parentTaskId','agentKind','targetMode','accessMode','trustedHostRouteId','target','projectRoot','label','assignmentSummary',
  'reopenedFromChildId','originTurnId','statusTurnIds','restartStampTurnId','modelId','effortId','allowedReasoningEfforts','catalogRevision','runtimeRevision','admissionRevision','toolNetworkDisabled','deepSeekTeamwork','fastMode',
  'continuity','progress','branch','readOnlyBranch','currentCheckout','assignedWorkspace','projectFolder','outputFolder','worktree','status','binding','resumeState','retiredResumeAttemptId','autoBoundResumeKey','resumeOpened','resumeTurnIds','usageUsd','usageSource','usageObservedAt','usageTokens','usageSpeed','usageLive','messageTiming'];
const projectedOutput = (output) => {
  if (!output || output.pending === undefined) return output;
  if (output.lastOrdinal === -1 && output.bytes === 0 && output.preview === '' && output.finalObserved !== true)
    return undefined;
  const { pending, ...value } = output;
  return value;
};
const pendingOutputView = (state) => {
  const pending = state.pendingOutput;
  if (!pending) return null;
  const output = state.output?.promptMessageId === pending.promptMessageId ? state.output : null;
  const base = output ? { ...output } : { promptMessageId: pending.promptMessageId,
    jobId: pending.jobId, lastOrdinal: -1, bytes: 0, preview: '', partial: true };
  delete base.pending;
  const held = pending.finalObserved === true || pending.conflict === true || output?.finalObserved === true;
  return { ...base, partial: true, pendingCharacter: true, pendingOrdinal: pending.ordinal,
    ...(held ? { finalObserved: true, invalidated: true } : {}) };
};
const publicOutput = (output) => {
  if (!output?.pending) return output;
  const { pending, ...value } = output;
  return { ...value, partial: true, pendingCharacter: true, pendingOrdinal: pending.ordinal };
};
const latestPromptMessageId = (state) => state.record?.messages?.findLast((message) => message.actor !== 'agent')?.messageId;
const INVOKED_OR_OBSERVED_PROMPT_STAGES = new Set([
  'adapter-invoked',
  'local-write-complete',
  'local-write-unconfirmed',
  'response-observed',
  'complete',
  'failed-after-response',
]);
function validateProvenNotDispatchedPromptIds(ids) {
  if (ids === undefined || ids === null) return null;
  if (!Array.isArray(ids) || ids.length > 64) {
    throw journalError('INVALID_INPUT', 'Proven non-dispatched prompt list is invalid');
  }
  for (const id of ids) requireId(id, 'prompt message');
  return new Set(ids);
}
function promptRecordForSettlement(state, promptMessageId) {
  if (typeof promptMessageId !== 'string' || !promptMessageId.length) return undefined;
  return state.record?.messages?.find(
    (message) => message?.actor !== 'agent' && message?.messageId === promptMessageId,
  ) ?? { messageId: promptMessageId };
}
function latestActivePromptMessageId(state, provenNotDispatchedIds = null) {
  const messages = state.record?.messages ?? [];
  const activity = state.record?.activity ?? [];
  const failurePromptId = state.failure?.promptMessageId ?? null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.actor === 'agent') continue;
    if (failurePromptId !== null && message.messageId === failurePromptId) return message.messageId;
    const hasAgentReplyAfter = messages.slice(i + 1).some((entry) => entry?.actor === 'agent');
    const stages = activity.filter((entry) => entry?.messageId === message.messageId);
    const latestStage = stages.at(-1);
    const anyInvokedOrObserved = stages.some((entry) => INVOKED_OR_OBSERVED_PROMPT_STAGES.has(entry?.stage));
    const isOutputOwner = state.output?.promptMessageId === message.messageId;
    if (!hasAgentReplyAfter && !isOutputOwner && !anyInvokedOrObserved &&
        (latestStage?.stage === 'steered' ||
          (latestStage?.stage === 'failed-unconfirmed' && latestStage?.prelaunchInterrupted === true) ||
          (provenNotDispatchedIds?.has(message.messageId) && latestStage?.stage === 'failed-unconfirmed'))) {
      continue;
    }
    return message.messageId;
  }
  return undefined;
}
// The current prompt of a child for the status route. It names the prompt,
// its last recorded activity stage and its prompt-bound durable output, so a
// lifecycle phase can be scoped to the prompt instead of to the whole child.
function currentPromptSummary(state) {
  const promptMessageId = latestActivePromptMessageId(state);
  if (!promptMessageId) return null;
  const stages = (state.record?.activity ?? []).filter((entry) => entry?.messageId === promptMessageId);
  const last = stages.at(-1);
  const prompt = (state.record?.messages ?? []).find((message) => message.messageId === promptMessageId);
  const durable = state.output?.promptMessageId === promptMessageId ? state.output : null;
  return { messageId: promptMessageId, createdAt: prompt?.createdAt ?? null,
    stage: typeof last?.stage === 'string' ? last.stage : null, at: last?.at ?? null,
    ...(state.failure?.promptMessageId === promptMessageId && state.failure?.diagnostic?.outcome === 'CANCELLED'
      ? { cancelled: true } : {}),
    durableBytes: Number.isSafeInteger(durable?.bytes) ? durable.bytes : 0 };
}
// The projection keeps only recent activity; the journal keeps the rest. A
// projection missing rows is marked so counts recovered from its legacy rows
// are published as a lower bound.
const countedRecord = (state, record = state.record) =>
  Number.isSafeInteger(state.totalActivity) && state.totalActivity <= (record?.activity?.length ?? 0)
    ? record : markPartialActivityHistory(record);
const projectionValue = (state, { includeOutputReconciliation = false } = {}) => {
  const output = projectedOutput(state.output);
  return { record: state.record, totalMessages: state.totalMessages, totalActivity: state.totalActivity, createdAt: state.createdAt, ...(state.objective ? { objective: state.objective } : {}), ...(output ? { output } : {}), ...(includeOutputReconciliation && state.outputReconciliation ? { outputReconciliation: state.outputReconciliation } : {}), ...(state.checkpoint ? { checkpoint: state.checkpoint } : {}), ...(state.failure ? { failure: state.failure } : {}), ...(state.scopeGates ? { scopeGates: state.scopeGates } : {}), ...(state.legacyDigest ? { legacyDigest: state.legacyDigest } : {}) };
};
// Keep new checkpoints readable by earlier hosts, while accepting checkpoints
// written by the short-lived projection format that included the hold.
const projectionMatches = (state, expected) =>
  digest(JSON.stringify(projectionValue(state))) === expected ||
  Boolean(state.outputReconciliation &&
    digest(JSON.stringify(projectionValue(state, { includeOutputReconciliation: true }))) === expected);
const metadata = (record) => Object.fromEntries(metadataKeys.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]));

function sessionCleanupFromFrame(body) {
  const receipt = (body.kind === 'record' ? body.ownerSessionCleanup : null) ?? body.retainedSessionCleanup;
  if (![1, 2].includes(receipt?.schema) || !['confirmed', 'unconfirmed'].includes(receipt.transport) ||
      ![null, 'abandoned'].includes(receipt.disposition)) return null;
  // Earlier observations could accept a legacy home/boot proof without a
  // connection match. Keep the owner's disposition and recheck the transport.
  const transport = receipt.schema === 2 ? receipt.transport : 'unconfirmed';
  if (transport === 'unconfirmed' && receipt.disposition === null) return null;
  return { transport, disposition: receipt.disposition };
}

function sealProjection(body, state) {
  body.projectionDigest = digest(JSON.stringify(projectionValue(state)));
  // Carry the display receipt in the authenticated frame without changing
  // the projection digest understood by earlier hosts.
  if (state.cleanupReconciliation && !body.ownerSessionCleanup)
    body.retainedSessionCleanup = { schema: 2, ...state.cleanupReconciliation };
}
const RESUME_BINDING_FIELDS = ['resumedFromChildId', 'sessionHomeChildId', 'trustedWorkspaceIdentity'];
const resumeBindingFor = record => Object.fromEntries(RESUME_BINDING_FIELDS
  .filter(key => record?.[key] !== undefined).map(key => [key, record[key]]));
function objectiveExcerpt(text) {
  if (typeof text !== 'string') return undefined;
  let value = text.slice(0, 6000);
  while (Buffer.byteLength(JSON.stringify(value)) > 6000) value = value.slice(0, Math.floor(value.length * 0.8));
  return value.replace(/[\uD800-\uDBFF]$/, '');
}
function trimProjection(record) {
  const latestPrompt = record.messages.findLast((message) => message.actor !== 'agent');
  const keep = []; let bytes = 0;
  // Always retain the current prompt for activity validation, within the same
  // byte budget. Other messages are selected newest first without truncation.
  if (latestPrompt) { keep.push(latestPrompt); bytes += Buffer.byteLength(JSON.stringify(latestPrompt)); }
  const steeringTargetId = record.activity?.findLast((entry) =>
    entry.stage === 'steered' && entry.messageId === latestPrompt?.messageId)?.steeredTurnMessageId;
  const steeringTarget = steeringTargetId && record.messages.find((message) => message.messageId === steeringTargetId);
  if (steeringTarget && steeringTarget !== latestPrompt) {
    const size = Buffer.byteLength(JSON.stringify(steeringTarget));
    if (bytes + size <= MAX_PROJECTION_BYTES) {
      keep.push(steeringTarget);
      bytes += size;
    }
  }
  for (const message of [...record.messages].reverse()) {
    if (keep.includes(message)) continue;
    const size = Buffer.byteLength(JSON.stringify(message));
    if (keep.length >= 16 || bytes + size > MAX_PROJECTION_BYTES) break;
    keep.push(message); bytes += size;
  }
  const ids = new Set(keep.map((message) => message.messageId));
  const evictedIds = new Set(record.messages.filter((message) => !ids.has(message.messageId))
    .map((message) => message.messageId));
  record.messages = record.messages.filter((message) => ids.has(message.messageId));
  record.activity = (record.activity ?? []).filter((entry) => ids.has(entry.messageId)).slice(-128).map((entry) => {
    if (entry.stage !== 'steered' || !evictedIds.has(entry.steeredTurnMessageId)) return entry;
    // The journal keeps the full edge. A projection cannot carry a reference
    // to a message it has just evicted, and unknown references still fail validation.
    const { steeredTurnMessageId, ...projected } = entry;
    return projected;
  });
  return record;
}

// This is journal state, not a grant or evidence that a helper did not exec.
// In particular, a prepared or retired record cannot account for duplicate
// gate writers, another history root, an old host, or a crashed controller.
function checkedScopeGates(state) {
  if (state.scopeGates === undefined) return [];
  if (!Array.isArray(state.scopeGates) || state.scopeGates.length > MAX_SCOPE_GATES)
    throw journalError('STORE_CORRUPT', 'Invalid scope-gate state');
  const ids = new Set();
  for (const gate of state.scopeGates) {
    if (!gate || typeof gate !== 'object' || Array.isArray(gate) ||
        Object.keys(gate).sort().join(',') !== 'gateId,grantGenerationId,intentRecorded,retired,scopeDigest' ||
        typeof gate.gateId !== 'string' || !GATE_ID.test(gate.gateId) || ids.has(gate.gateId) ||
        typeof gate.grantGenerationId !== 'string' || !GATE_ID.test(gate.grantGenerationId) ||
        typeof gate.scopeDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(gate.scopeDigest) ||
        typeof gate.intentRecorded !== 'boolean' || typeof gate.retired !== 'boolean')
      throw journalError('STORE_CORRUPT', 'Invalid scope-gate state');
    ids.add(gate.gateId);
  }
  return state.scopeGates;
}

function applyScopeGate(state, body) {
  const fields = Object.keys(body)
    .filter(key => !['kind', 'evidenceId', 'projectionDigest', 'retainedSessionCleanup'].includes(key))
    .sort().join(',');
  if (fields !== 'gateId,grantGenerationId,schema,scopeDigest,stage' || body.schema !== 1 ||
      typeof body.gateId !== 'string' || !GATE_ID.test(body.gateId) ||
      typeof body.grantGenerationId !== 'string' || !GATE_ID.test(body.grantGenerationId) ||
      typeof body.scopeDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(body.scopeDigest) ||
      !['prepared', 'execution-possible', 'retired'].includes(body.stage))
    throw journalError('INVALID_INPUT', 'Invalid scope-gate transition');
  const gates = checkedScopeGates(state), index = gates.findIndex(gate => gate.gateId === body.gateId);
  if (body.stage === 'prepared') {
    if (index !== -1) throw journalError('CONFLICT', 'Scope gate already prepared');
    if (gates.length >= MAX_SCOPE_GATES) throw journalError('HISTORY_FULL', 'Scope-gate history is full');
    state.scopeGates = [...gates, { gateId: body.gateId, grantGenerationId: body.grantGenerationId,
      scopeDigest: body.scopeDigest, intentRecorded: false, retired: false }];
    return;
  }
  const prior = index === -1 ? null : gates[index];
  if (!prior || prior.grantGenerationId !== body.grantGenerationId || prior.scopeDigest !== body.scopeDigest || prior.retired)
    throw journalError('CONFLICT', 'Scope-gate transition is stale or unprepared');
  if (body.stage === 'execution-possible' && prior.intentRecorded)
    throw journalError('CONFLICT', 'Scope-gate intent already recorded');
  const next = { ...prior, ...(body.stage === 'execution-possible' ? { intentRecorded: true } : { retired: true }) };
  state.scopeGates = gates.map((gate, at) => at === index ? next : gate);
}

const WRITER_JOB_KEYS = Object.freeze([
  'schema', 'scopeId', 'scopeDigest', 'writerJobId', 'phase', 'jobKind', 'jobId',
  'callerSessionId', 'callerCallId', 'commandDigest', 'timeoutMs', 'pid', 'startTicks',
  'processGroupId', 'processSessionId', 'bootId', 'exitCode', 'terminationSignal',
  'reason', 'sandboxKind', 'sandboxInitPid', 'sandboxInitStartTicks',
  'sandboxPidNamespace', 'sandboxMountNamespace', 'sandboxNetworkNamespace',
  'sandboxNamespaceClosed', 'observedAt',
]);

export function validateWriterJobEvidence(body) {
  const jobId = /^[A-Za-z0-9:._-]{1,256}$/u;
  const identityPresent = body?.pid !== null && body?.startTicks !== null &&
    body?.processGroupId !== null && body?.processSessionId !== null && body?.bootId !== null;
  const identityAbsent = body?.pid === null && body?.startTicks === null &&
    body?.processGroupId === null && body?.processSessionId === null && body?.bootId === null;
  const sandboxAbsent = body?.sandboxKind === null && body?.sandboxInitPid === null &&
    body?.sandboxInitStartTicks === null && body?.sandboxPidNamespace === null &&
    body?.sandboxMountNamespace === null && body?.sandboxNetworkNamespace === null &&
    body?.sandboxNamespaceClosed === null;
  const sandboxStarted = body?.sandboxKind === 'bubblewrap-pid-namespace' &&
    Number.isSafeInteger(body?.sandboxInitPid) && body.sandboxInitPid > 1 &&
    Number.isSafeInteger(body?.sandboxInitStartTicks) && body.sandboxInitStartTicks > 1 &&
    Number.isSafeInteger(body?.sandboxPidNamespace) && body.sandboxPidNamespace > 0 &&
    Number.isSafeInteger(body?.sandboxMountNamespace) && body.sandboxMountNamespace > 0 &&
    Number.isSafeInteger(body?.sandboxNetworkNamespace) && body.sandboxNetworkNamespace > 0;
  if (Object.keys(body ?? {}).sort().join(',') !== WRITER_JOB_KEYS.slice().sort().join(',') ||
      body.schema !== 1 || !/^scope_[a-f0-9]{32}$/u.test(body.scopeId ?? '') ||
      !/^[a-f0-9]{64}$/u.test(body.scopeDigest ?? '') ||
      !/^wj_[a-f0-9]{32}$/u.test(body.writerJobId ?? '') ||
      !['intent', 'started', 'settled', 'failed'].includes(body.phase) ||
      !['shell', 'web-search'].includes(body.jobKind) ||
      !jobId.test(body.jobId ?? '') || !jobId.test(body.callerSessionId ?? '') ||
      !jobId.test(body.callerCallId ?? '') || !/^[a-f0-9]{64}$/u.test(body.commandDigest ?? '') ||
      !Number.isSafeInteger(body.timeoutMs) || body.timeoutMs < 1 || body.timeoutMs > 1_800_000 ||
      typeof body.observedAt !== 'string' || !Number.isFinite(Date.parse(body.observedAt)))
    throw journalError('INVALID_INPUT', 'Invalid writer-job evidence');
  if (identityPresent &&
      (!Number.isSafeInteger(body.pid) || body.pid < 2 ||
       !Number.isSafeInteger(body.startTicks) || body.startTicks < 1 ||
       !Number.isSafeInteger(body.processGroupId) || body.processGroupId < 1 ||
       !Number.isSafeInteger(body.processSessionId) || body.processSessionId < 1 ||
       !/^[a-f0-9-]{8,64}$/u.test(body.bootId ?? '')))
    throw journalError('INVALID_INPUT', 'Invalid writer-job process identity');
  if (body.phase === 'intent') {
    if (!identityAbsent || !sandboxAbsent || body.exitCode !== null ||
        body.terminationSignal !== null || body.reason !== null)
      throw journalError('INVALID_INPUT', 'Invalid writer-job intent');
    return;
  }
  if (body.phase === 'started') {
    if (!identityPresent ||
        (sandboxAbsent ? body.sandboxNamespaceClosed !== null :
          !sandboxStarted || body.sandboxNamespaceClosed !== false) ||
        body.exitCode !== null || body.terminationSignal !== null || body.reason !== null)
      throw journalError('INVALID_INPUT', 'Invalid writer-job start');
    return;
  }
  if (body.phase === 'settled') {
    if (!identityPresent || (!sandboxAbsent && (!sandboxStarted || body.sandboxNamespaceClosed !== true)) ||
        body.reason !== null ||
        !((Number.isSafeInteger(body.exitCode) && body.exitCode >= 0 && body.exitCode <= 255 &&
          body.terminationSignal === null) ||
          (body.exitCode === null && /^SIG[A-Z0-9]{1,12}$/u.test(body.terminationSignal ?? ''))))
      throw journalError('INVALID_INPUT', 'Invalid writer-job settlement');
    return;
  }
  if ((!identityPresent && !identityAbsent) ||
      (sandboxAbsent ? body.sandboxNamespaceClosed !== null :
        !sandboxStarted || ![true, false, null].includes(body.sandboxNamespaceClosed)) ||
      body.exitCode !== null ||
      body.terminationSignal !== null || !/^[a-z][a-z0-9-]{1,63}$/u.test(body.reason ?? ''))
    throw journalError('INVALID_INPUT', 'Invalid writer-job failure');
}

// The trusted-host route of a session is immutable. Two transitions are
// allowed, and both belong to one resume claim: a session recorded before the
// route existed adopts the route it launches on, and the verified no-contact
// rollback undoes exactly that adoption. Every other route change stays
// refused, and the undo requires the same claim to have proved no contact.
export function allowsResumeRouteBinding(previous, next, drainedRefusalAttempt = null) {
  if (previous?.trustedHostRouteId === undefined && next?.trustedHostRouteId !== undefined) {
    const claim = next.resumeState;
    return claim?.phase === 'starting' && claim.boundTrustedHostRouteId === next.trustedHostRouteId;
  }
  if (previous?.trustedHostRouteId !== undefined && next?.trustedHostRouteId === undefined) {
    const claim = previous.resumeState;
    return claim?.phase === 'starting' && (claim.contactPossible === false ||
      (claim.contactPossible === true && claim.attemptId === drainedRefusalAttempt &&
        (claim.promptFree === true || (next?.status === 'failed' && next?.retiredResumeAttemptId === claim.attemptId)))) &&
      claim.boundTrustedHostRouteId === previous.trustedHostRouteId;
  }
  return false;
}

const CHECKOUT_IDENTITY = /^\d+:\d+$/u;

function checkoutWriterMayBeIdle(record) {
  return record.status === 'running' && record.binding != null && record.recoveryFence == null &&
    record.progress?.kind === 'status' && record.progress.status === 'idle';
}

function hasActiveCheckoutAttempt(record) {
  if (record?.targetMode !== 'current-branch' ||
      !['starting', 'running', 'cancelling', 'reconciliation-required'].includes(record.status)) return false;
  if (!checkoutWriterMayBeIdle(record)) return true;
  let prompt = record.messages?.findLast(message => message.actor !== 'agent');
  if (!prompt) return true;
  // A steered follow-up is journaled as its own human message, but it belongs
  // to the turn it steered. Resolve it to that owning prompt; without an
  // exact earlier owning prompt, fail closed and keep the reservation.
  const promptActivity = record.activity?.filter(entry => entry.messageId === prompt.messageId) ?? [];
  const steeredTargetId = promptActivity.at(-1)?.stage === 'steered'
    ? promptActivity.at(-1)?.steeredTurnMessageId : null;
  if (steeredTargetId != null) {
    const target = typeof steeredTargetId === 'string'
      ? record.messages.find(message => message.actor !== 'agent' && message.messageId === steeredTargetId)
      : null;
    if (!target || target === prompt) return true;
    prompt = target;
  }
  const resume = record.resumeState;
  if (resume?.phase === 'open' && resume.connectionId === record.binding.connectionId &&
      resume.lastPromptMessageId === prompt.messageId) return false;
  const activity = record.activity?.filter(entry => entry.messageId === prompt.messageId) ?? [];
  const stage = activity.at(-1)?.stage;
  if (stage === 'complete' || stage === 'failed-after-response') return false;
  // A new prompt starts with a recorded entry. Only a refusal before any
  // invocation can put that prompt back in the idle state without a reply.
  return !(stage === 'failed-unconfirmed' && activity.length === 2 && activity[0].stage === 'recorded');
}

function recordedCheckoutIdentity(record) {
  const assigned = record.assignedWorkspace;
  if (assigned?.kind === 'directory') {
    const identity = `${assigned.identity?.dev}:${assigned.identity?.ino}`;
    if (assigned.access !== 'read-write' || assigned.path !== record.target || !CHECKOUT_IDENTITY.test(identity))
      throw Error('assigned checkout identity is invalid');
    return identity;
  }
  const identity = record.currentCheckout?.rootIdentity ?? null;
  if (identity !== null && !CHECKOUT_IDENTITY.test(identity)) throw Error('checkout identity is invalid');
  return identity;
}

async function verifyCheckoutTarget(record) {
  const target = record.target;
  if (typeof target !== 'string' || !path.isAbsolute(target)) throw Error('checkout target is not absolute');
  const before = await fs.stat(target, { bigint: true });
  const canonical = await fs.realpath(target);
  const after = await fs.stat(canonical, { bigint: true });
  const current = await fs.stat(target, { bigint: true });
  const identity = `${after.dev}:${after.ino}`;
  const expected = recordedCheckoutIdentity(record);
  if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino ||
      current.dev !== after.dev || current.ino !== after.ino ||
      (expected !== null && expected !== identity) ||
      (record.assignedWorkspace?.kind === 'directory' && canonical !== target))
    throw Error('checkout target identity could not be verified');
}

export function createChildTaskStore({ rootDir, fault, pollLockWaitMs } = {}) {
  if (!path.isAbsolute(rootDir ?? '')) throw journalError('INVALID_ROOT', 'An absolute store root is required');
  const root = path.resolve(rootDir); const cache = new Map(); const journals = new Map();
  const ioRecoveryPending = new Set();
  const ioRecoveryEpoch = new Map();
  const beginIoRecovery = (id) => { ioRecoveryPending.add(id); ioRecoveryEpoch.set(id, (ioRecoveryEpoch.get(id) ?? 0) + 1); };
  const endIoRecovery = (id) => { if (ioRecoveryPending.delete(id)) ioRecoveryEpoch.set(id, (ioRecoveryEpoch.get(id) ?? 0) + 1); };
  const cacheSizes = new Map(); let cacheBytes = 0;
  const resumeBindingCache = new Map();
  // The activity panel polls every child of a conversation every few seconds.
  // Deriving each summary from the journal costs the record size of every
  // child, so keep the derived summary and reuse it while the child's record
  // and journal head are unchanged. The authoritative read path still
  // verifies every record; this cache only serves the list projection.
  const listSummaryCache = new Map(); const listSummarySizes = new Map(); let listSummaryBytes = 0;
  // A child keeps its parent for its whole life. Remembering the parent with
  // the record identity lets a poll skip a child of another parent without
  // reading its header, its journal head and its genesis frame again. The
  // store keeps every task's children in one directory, so a poll otherwise
  // touches every task on the machine to find this task's own.
  const listParentCache = new Map(); const LIST_PARENT_CACHE_LIMIT = 4096;
  const recordsDir = path.join(root, 'children');
  let membership = null;

  // Writers publish pointers by rename. Check the directory identity on every
  // use, even if watch events are delayed. Also invalidate on in-place edits.
  // Only repeated lists pay for a watcher. Drop it on the first change and
  // periodically rebuild even on quiet stores (lost events / idle readers).
  async function rawDirectoryVersion() {
    const info = await fs.lstat(recordsDir, { bigint: true });
    if (!info.isDirectory()) throw journalError('STORE_CORRUPT', 'Unsafe records directory');
    return { info, version: `${info.dev}:${recordSignatureOf(info)}` };
  }
  // A new child always adds its own history directory; replacing a record
  // never does. The link count and size change with the entry even when two
  // writes share a timestamp tick.
  async function historyVersion() {
    try {
      const info = await fs.lstat(path.join(root, 'history'), { bigint: true });
      return info.isDirectory() ? `${info.dev}:${info.nlink}:${recordSignatureOf(info)}` : null;
    } catch { return null; }
  }
  // The directory identity this store left behind after its own last record
  // replacement, with the history identity of that moment. While both still
  // match, nobody else has added a child, however recent the replacement is.
  let ownPublication = null;
  async function directoryVersion() {
    const { info, version } = await rawDirectoryVersion();
    if (ownPublication !== null && ownPublication.version === version &&
        ownPublication.history === await historyVersion()) return version;
    // Two writes can share a timestamp tick on a coarse filesystem. Wait
    // for the directory to settle before trusting a cross-process version.
    const now = Date.now();
    if (now - Number(info.mtimeMs) < LIST_INDEX_SETTLED_MS || now - Number(info.ctimeMs) < LIST_INDEX_SETTLED_MS) return null;
    return version;
  }
  function observeMembership(version) {
    const entry = { version, byParent: null, members: null, history: null };
    let watcher, timer;
    function discard() {
      if (membership !== entry) return;
      membership = null;
      clearTimeout(timer);
      watcher.close();
    }
    try {
      // Replacing the record of a known child keeps its owner. The directory
      // identity checked on every use still catches another writer.
      watcher = fsSync.watch(recordsDir, { persistent: false }, (event, name) => {
        if (entry.members !== null && typeof name === 'string' && (name.startsWith('.pending-') ||
            (event === 'rename' && entry.members.has(name)))) return;
        discard();
      });
    } catch {
      // No watch capacity: keep the full, stat-validated scan.
      return null;
    }
    watcher.on('error', discard);
    watcher.once('close', discard);
    timer = setTimeout(discard, LIST_INDEX_LIFETIME_MS);
    timer.unref();
    entry.discard = discard;
    membership = entry;
    return membership;
  }
  // Views derived from the journal are reused while the committed head that
  // produced them stands. The journal is append-only and hash-chained, so a
  // committed head names immutable content and a view derived from it cannot
  // change. Two views are derived this way: the durable output view, which
  // walks the journal back to the frame that carried the output's prompt, and
  // the reconciliation view, which walks it back to recover a hold that a
  // compatible checkpoint omits. Both walks read every frame in between, so
  // for a child with a long journal one read cost its whole history and a
  // poll of many children serialized behind the journal lock.
  const viewMemo = new Map(); const viewMemoSizes = new Map(); let viewMemoBytes = 0;
  // The pending-character verdict a locked load derived at one committed
  // head, keyed with the reservation marker that produced it. A lock-free
  // read reuses the verdict for that exact head instead of scanning again;
  // any other head is derived under the lock and remembered there.
  const pendingMemo = new Map(); const pendingMemoSizes = new Map(); let pendingMemoBytes = 0;
  // The activity panel polls this list every few seconds, and the poll shares
  // the root journal lock with the agents' writers. The poll waits for the
  // lock for a bounded time. When the lock stays busy the poll serves the
  // last projection that a locked poll produced, so a slow writer cannot
  // stall the panel. Freshness suffers; consistency does not.
  const POLL_LOCK_WAIT_MS = Number.isFinite(pollLockWaitMs) && pollLockWaitMs >= 0 ? pollLockWaitMs : 1000;
  const lastListProjection = new Map();
  // Each kept projection holds a copy of that task's rows, so the cache stays
  // small enough for a long-running host.
  const LIST_PROJECTION_CACHE_LIMIT = 8;
  const emptyListSummary = { reused: 0, derived: 0, scanned: 0, skipped: 0,
    deriveWorkerMs: 0, slowestChildMs: 0, poisoned: 0 };
  const pointer = (id) => path.join(root, 'children', `${id}.json`);
  const genesisFrame = (id) => path.join(root, 'history', id, '000000', '000000000001.json');
  // The identity of the child's genesis frame changes whenever the frame is
  // rewritten. The list projection uses it to notice a changed resume
  // binding without reading the frame itself.
  async function genesisIdentity(id) {
    try {
      const info = await fs.lstat(genesisFrame(id), { bigint: true });
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    } catch (error) {
      if (error.code === 'ENOENT') return 'missing';
      throw error;
    }
  }
  const pendingIndex = (id) => path.join(root, 'pending-output-index', `${id}.json`);
  const journal = (id) => {
    let value = journals.get(id);
    if (!value) {
      value = createChildJournal({ rootDir: root, childId: id, ...(fault ? { fault } : {}) });
      journals.set(id, value);
      if (journals.size > MAX_CACHE) journals.delete(journals.keys().next().value);
    }
    return value;
  };
  // These fields live in the immutable, hash-chained genesis frame, outside
  // the legacy projection. Older writers can update the projection without
  // erasing a resumed session's identity or changing its digest contract.
  async function readResumeBinding(id, { cacheable = false, committedHeadSeq = null } = {}) {
    const genesis = genesisFrame(id);
    const signature = async () => {
      const info = await fs.lstat(genesis, { bigint: true });
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.uid !== BigInt(process.getuid()) ||
          (info.mode & 0o077n) !== 0n) throw journalError('STORE_CORRUPT', 'Unsafe journal genesis');
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    };
    const before = cacheable ? await signature() : null;
    const cached = cacheable ? resumeBindingCache.get(id) : null;
    if (cached && cached.signature === before) return cached.value;
    const frame = committedHeadSeq === null ? await journal(id).readEntry(1) : await journal(id).readGenesis(committedHeadSeq);
    const value = frame.body.resumeBinding ?? resumeBindingFor(frame.body.meta);
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(key => !RESUME_BINDING_FIELDS.includes(key)))
      throw journalError('STORE_CORRUPT', 'Invalid resume binding');
    for (const key of ['resumedFromChildId', 'sessionHomeChildId'])
      if (value[key] !== undefined) requireId(value[key], key);
    if (value.trustedWorkspaceIdentity !== undefined &&
        !/^[0-9]+:[0-9]+$/.test(value.trustedWorkspaceIdentity))
      throw journalError('STORE_CORRUPT', 'Invalid trusted workspace binding');
    if (cacheable && before === await signature()) {
      resumeBindingCache.delete(id);
      resumeBindingCache.set(id, { signature: before, value: Object.freeze({ ...value }) });
      if (resumeBindingCache.size > 512) resumeBindingCache.delete(resumeBindingCache.keys().next().value);
    }
    return value;
  }
  function forget(id) {
    cacheBytes -= cacheSizes.get(id) ?? 0;
    cacheSizes.delete(id);
    cache.delete(id);
  }
  function remember(id, value) {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    forget(id);
    if (bytes > MAX_CACHE_SERIALIZED_BYTES) return;
    cache.set(id, value); cacheSizes.set(id, bytes); cacheBytes += bytes;
    while (cache.size > MAX_CACHE || cacheBytes > MAX_CACHE_SERIALIZED_BYTES) {
      forget(cache.keys().next().value);
    }
  }
  function forgetListSummary(id) {
    listSummaryBytes -= listSummarySizes.get(id) ?? 0;
    listSummarySizes.delete(id);
    listSummaryCache.delete(id);
  }
  function rememberListSummary(id, signature, summary) {
    const bytes = Buffer.byteLength(JSON.stringify(summary));
    forgetListSummary(id);
    if (bytes > MAX_CACHE_SERIALIZED_BYTES) return;
    listSummaryCache.set(id, { signature, summary });
    listSummarySizes.set(id, bytes); listSummaryBytes += bytes;
    while (listSummaryCache.size > MAX_LIST_SUMMARIES || listSummaryBytes > MAX_CACHE_SERIALIZED_BYTES) {
      forgetListSummary(listSummaryCache.keys().next().value);
    }
  }
  // A streaming child commits a new head several times a second, and a derived
  // view is only asked for at the current one. Each child keeps the views of
  // its newest head, so an idle host does not hold superseded copies up to the
  // byte limit.
  // The two caches keep separate owners, so eviction in one cannot drop what
  // the other still needs to retire. Returns false for a view of a superseded
  // head, which no later read asks for.
  const viewMemoOwners = new Map();
  const pendingMemoOwners = new Map();
  function retireOlderMemos(memoOwners, forgetMemo, owner, seq, key) {
    let current = memoOwners.get(owner);
    if (current !== undefined && seq < current.seq) return false;
    if (current === undefined || seq > current.seq) {
      for (const stale of current?.keys ?? []) forgetMemo(stale);
      current = { seq, keys: new Set() };
      memoOwners.delete(owner);
      memoOwners.set(owner, current);
      if (memoOwners.size > MAX_VIEW_MEMO) memoOwners.delete(memoOwners.keys().next().value);
    }
    current.keys.add(key);
    return true;
  }
  function forgetViewMemo(key) {
    viewMemoBytes -= viewMemoSizes.get(key) ?? 0;
    viewMemoSizes.delete(key);
    viewMemo.delete(key);
  }
  function rememberViewMemo(key, view) {
    const bytes = Buffer.byteLength(JSON.stringify(view));
    forgetViewMemo(key);
    if (bytes > MAX_CACHE_SERIALIZED_BYTES) return;
    const [kind, id, seq] = key.split('\u0000', 3);
    if (!retireOlderMemos(viewMemoOwners, forgetViewMemo, `${kind}\u0000${id}`, Number(seq), key)) return;
    viewMemo.set(key, view);
    viewMemoSizes.set(key, bytes); viewMemoBytes += bytes;
    while (viewMemo.size > MAX_VIEW_MEMO || viewMemoBytes > MAX_CACHE_SERIALIZED_BYTES) {
      forgetViewMemo(viewMemo.keys().next().value);
    }
  }
  function forgetPendingMemo(key) {
    pendingMemoBytes -= pendingMemoSizes.get(key) ?? 0;
    pendingMemoSizes.delete(key);
    pendingMemo.delete(key);
  }
  function rememberPendingMemo(key, verdict) {
    const bytes = Buffer.byteLength(JSON.stringify(verdict));
    forgetPendingMemo(key);
    if (bytes > MAX_CACHE_SERIALIZED_BYTES) return;
    const [id, seq] = key.split('\u0000', 2);
    if (!retireOlderMemos(pendingMemoOwners, forgetPendingMemo, id, Number(seq), key)) return;
    pendingMemo.set(key, verdict);
    pendingMemoSizes.set(key, bytes); pendingMemoBytes += bytes;
    while (pendingMemo.size > MAX_VIEW_MEMO || pendingMemoBytes > MAX_CACHE_SERIALIZED_BYTES) {
      forgetPendingMemo(pendingMemo.keys().next().value);
    }
  }
  async function messageIndex(id, messageId) {
    const hash = digest(messageId);
    return path.join(root, 'message-index', id, hash.slice(0, 2), `${hash}.json`);
  }
  async function indexMessages(id, frame) {
    for (const message of frame.body.messages ?? []) {
      const file = await messageIndex(id, message.messageId);
      const index = { messageId: message.messageId, seq: frame.seq, frameHash: frame.hash };
      try {
        const prior = JSON.parse(await readFileBounded(file, 1024));
        if (JSON.stringify(prior) !== JSON.stringify(index)) throw journalError('CONFLICT', 'Conflicting durable message index');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await publishFile(file, JSON.stringify(index));
      }
    }
  }
  function applyContract(state,body) {
    if (CONTRACT_KINDS.includes(body.kind)) {
      const read = readVersionedRecord(body.kind, body);
      if (!read.readable && !read.ok) throw journalError('INVALID_INPUT', 'Unreadable versioned evidence');
      if (body.schema === 1 && !read.ok) throw journalError('INVALID_INPUT', read.reason || 'Invalid versioned evidence');
      const effective = read.record ?? body;
      state.contracts = {
        ...(state.contracts ?? {}),
        [body.kind]: {
          schema: body.schema ?? null,
          ...(typeof body.inputsDigest === 'string' ? { inputsDigest: body.inputsDigest } : {}),
          ...(typeof body.scopeDigest === 'string' ? { scopeDigest: body.scopeDigest } : {}),
          ...(Number.isSafeInteger(body.ownerEpoch) ? { ownerEpoch: body.ownerEpoch } : {}),
          ...(typeof body.creatorChildId === 'string' ? { creatorChildId: body.creatorChildId } : {}),
          ...(typeof body.reusedFromChildId === 'string' ? { reusedFromChildId: body.reusedFromChildId } : {}),
          ...(typeof body.retainedStateDigest === 'string' ? { retainedStateDigest: body.retainedStateDigest } : {}),
          ...(typeof body.transfer === 'boolean' ? { transfer: body.transfer } : {}),
          ...(typeof effective.releaseCommit === 'boolean' ? { releaseCommit: effective.releaseCommit } : {}),
          executable: read.executable === true,
          held: read.held === true,
          reason: read.reason ?? null,
        },
      };
    }
  }
  const contractIndex = (id) => path.join(root, 'contract-index', `${id}.json`);
  // At most five authenticated frame references, independent of journal length.
  // Publish a reservation BEFORE appending a contract frame. A crash can then
  // leave either the previous reference or this exact committed frame, never
  // an unindexed committed contract hidden by a subsequent legacy-reader write.
  async function readContractIndex(id, log, head, state, { readCommitted = false } = {}) {
    // A caller that already knows the committed head reads its frames without
    // re-deriving that head under the lock; the frames are verified the same.
    const readFrame = readCommitted ? (seq) => log.readCommitted(seq, head.seq) : (seq) => log.readEntry(seq);
    let index;
    try { index = JSON.parse(await readFileBounded(contractIndex(id), 8192)); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    if (index.schema !== 1 || index.childId !== id || !index.refs || typeof index.refs !== 'object' || Array.isArray(index.refs) ||
        Object.keys(index.refs).some(kind => !CONTRACT_KINDS.includes(kind))) throw journalError('STORE_CORRUPT', 'Invalid contract index');
    const refs = {};
    for (const [kind, reserved] of Object.entries(index.refs)) {
      const validate = ref => {
        if (!ref || !Number.isSafeInteger(ref.seq) || ref.seq < 1 || ref.seq > head.seq + 1 ||
            !/^[a-f0-9]{64}$/.test(ref.evidenceId ?? '')) throw journalError('STORE_CORRUPT', 'Invalid contract reference');
      };
      validate(reserved);
      let ref = reserved;
      let frame = ref.seq <= head.seq ? await readFrame(ref.seq) : null;
      if (!frame || frame.body.kind !== kind || frame.body.evidenceId !== ref.evidenceId) {
        if (ref.pending !== true) throw journalError('STORE_CORRUPT', 'Contract reference diverged from journal');
        ref = ref.previous;
        if (ref === null) continue;
        validate(ref);
        if (ref.pending !== undefined || ref.previous !== undefined || ref.seq >= reserved.seq) throw journalError('STORE_CORRUPT', 'Invalid previous contract reference');
        frame = await readFrame(ref.seq);
        if (frame.body.kind !== kind || frame.body.evidenceId !== ref.evidenceId) throw journalError('STORE_CORRUPT', 'Previous contract reference diverged');
      }
      applyContract(state, frame.body);
      refs[kind] = { seq: ref.seq, evidenceId: ref.evidenceId };
    }
    return refs;
  }
  const publishContractIndex = (id, refs) => publishFile(contractIndex(id), JSON.stringify({ schema: 1, childId: id, refs }), { replace: true });
  // The journal frame that recorded a message is indexed next to the journal.
  // Resolving it turns a backward page walk into a bounded range read: the
  // walk used to read a whole page per step, so every read and every list
  // cost grew with the whole history of the child instead of with the turn
  // under inspection. A missing or unreadable index falls back to the walk.
  async function indexedMessageSeq(id, messageId) {
    if (typeof messageId !== 'string' || messageId.length === 0) return null;
    let ref;
    try { ref = JSON.parse(await readFileBounded(await messageIndex(id, messageId), 1024)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (ref?.messageId !== messageId || !Number.isSafeInteger(ref?.seq) || ref.seq < 1) return null;
    return ref.seq;
  }
  function projectionMessageCounts(value) {
    const { hostMessages, agentReplies, totalMessages } = value;
    return Number.isSafeInteger(hostMessages) && hostMessages >= 0 &&
      Number.isSafeInteger(agentReplies) && agentReplies >= 0 && hostMessages + agentReplies === totalMessages
      ? { hostMessages, agentReplies } : { hostMessages: null, agentReplies: null };
  }

  function countByActor(messages) {
    const agent = messages.filter(message => message?.actor === 'agent').length;
    return { host: messages.length - agent, agent };
  }

  // The authoritative per-actor split for a journal whose projection
  // predates the counters. It counts exactly the frames apply() counts, so
  // the caller can cross-check the split against the digested total; any
  // scan that cannot finish leaves the split unknown instead of estimated.
  async function countMessagesFromJournal(id) {
    let host = 0, agent = 0, beforeSeq;
    try {
      for (;;) {
        const page = await journal(id).readPage({ beforeSeq, limit: 128 });
        for (const frame of page.entries ?? []) {
          if (frame?.body?.kind !== 'record') continue;
          const counts = countByActor(frame.body.messages ?? []);
          host += counts.host; agent += counts.agent;
        }
        const next = page.nextBeforeSeq;
        if (next === null || next === undefined) break;
        if (next === beforeSeq) return null;
        beforeSeq = next;
      }
    } catch {
      return null;
    }
    return { host, agent };
  }

  async function evidenceIndex(id, evidenceId) {
    return path.join(root, 'evidence-index', id, evidenceId.slice(0, 2), `${evidenceId}.json`);
  }
  async function indexEvidence(id, frame) {
    if (!frame.body.evidenceId) return;
    const file = await evidenceIndex(id, frame.body.evidenceId);
    const value = { seq: frame.seq, hash: frame.hash };
    try { await publishFile(file, JSON.stringify(value)); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (JSON.stringify(JSON.parse(await readFileBounded(file, 1024))) !== JSON.stringify(value)) throw journalError('CONFLICT', 'Evidence index conflict');
    }
  }
  function validatePendingOutput(state, body) {
    requireId(body.promptMessageId, 'prompt message');
    requireId(body.jobId, 'job ID', /^[A-Za-z0-9:._-]{1,256}$/);
    if (typeof body.text !== 'string' || body.text.length !== 1 ||
        body.text.charCodeAt(0) < 0xD800 || body.text.charCodeAt(0) > 0xDBFF ||
        !Number.isSafeInteger(body.ordinal) || body.ordinal < 0 ||
        digest(body.text) !== body.sha256)
      throw journalError('INVALID_INPUT', 'Invalid pending output character');
    if (!state.record.messages.some((message) => message.messageId === body.promptMessageId && message.actor !== 'agent'))
      throw journalError('CONFLICT', 'Output does not name an owner prompt');
    if (body.promptMessageId !== latestPromptMessageId(state))
      throw journalError('CONFLICT', 'Pending output does not name the active prompt');
  }
  function applyPendingOutput(state, body) {
    validatePendingOutput(state, body);
    if (state.pendingOutput?.promptMessageId === body.promptMessageId) {
      const pending = state.pendingOutput;
      if (pending.jobId !== body.jobId || pending.ordinal !== body.ordinal ||
          pending.text !== body.text || pending.sha256 !== body.sha256)
        throw journalError('CONFLICT', 'Output already has a pending character');
      return;
    }
    if (state.output?.promptMessageId === body.promptMessageId) {
      if (state.output.jobId !== body.jobId || state.output.finalObserved === true)
        throw journalError('CONFLICT', 'Output identity/finality conflict');
      if (body.ordinal !== state.output.lastOrdinal + 1)
        throw journalError('CONFLICT', 'Pending output character does not follow durable output');
    } else if (body.ordinal !== 0) {
      throw journalError('CONFLICT', 'Pending output character does not start its output');
    }
    state.pendingOutput = { promptMessageId: body.promptMessageId, jobId: body.jobId,
      ordinal: body.ordinal, text: body.text, sha256: body.sha256 };
  }
  function fragmentResolvesPending(pending, fragment) {
    return Boolean(fragment) && fragment.ordinal === pending.ordinal &&
      typeof fragment.text === 'string' && fragment.text.startsWith(pending.text) &&
      fragment.text.length > pending.text.length &&
      fragment.text.charCodeAt(pending.text.length) >= 0xDC00 &&
      fragment.text.charCodeAt(pending.text.length) <= 0xDFFF;
  }
  function resolvePendingOutput(state, body, fragment) {
    const pending = state.pendingOutput;
    if (!pending || pending.promptMessageId !== body.promptMessageId || pending.jobId !== body.jobId) return;
    if (pending.conflict === true) return;
    if (fragmentResolvesPending(pending, fragment)) state.pendingOutput = undefined;
    else pending.conflict = true;
  }
  function apply(state, frame) {
    const body = frame.body;
    if (body.kind === 'record' &&
        (!isHistoricalCleanupStatus(body.meta?.status) ||
          JSON.stringify(body.meta?.binding) !== JSON.stringify(state.record?.binding) ||
          body.messages?.some(message => message.actor !== 'agent') ||
          (body.meta?.resumeState?.phase === 'starting' &&
            body.meta.resumeState.attemptId !== state.record?.resumeState?.attemptId))) {
      state.cleanupReconciliation = null;
    }
    const cleanup = sessionCleanupFromFrame(body);
    if (cleanup) state.cleanupReconciliation = cleanup;
    if (body.kind === 'record') {
      if (body.hostScopeRecovery !== undefined) {
        const recovery = body.hostScopeRecovery;
        const bindingValid = recovery?.unbound === true
          ? recovery.bindingDigest === null
          : /^[a-f0-9]{64}$/u.test(recovery?.bindingDigest ?? '');
        if (!recovery || recovery.schema !== 1 || !bindingValid ||
            !/^[a-f0-9]{64}$/u.test(recovery.scopeDigest ?? '') ||
            ((recovery.checkoutInventoryDigest !== undefined || recovery.checkoutScopeOperation !== undefined) &&
              (body.meta?.targetMode !== 'current-branch' || !/^[a-f0-9]{64}$/u.test(recovery.checkoutInventoryDigest ?? '') ||
                !validScopeOperation(recovery.checkoutScopeOperation))) ||
            body.meta?.status !== 'failed')
          throw journalError('STORE_CORRUPT', 'Invalid trusted-host scope recovery');
        state.recoveryFence = undefined;
      }
      if (body.resumeAttemptRetirement !== undefined) {
        const retired = body.resumeAttemptRetirement;
        const keys = retired && typeof retired === 'object' && !Array.isArray(retired)
          ? Object.keys(retired).sort().join(',') : '';
        const scopeValid = retired?.scopeDigest === 'confined-drained' ||
          /^[a-f0-9]{64}$/u.test(retired?.scopeDigest ?? '');
        if (!retired || keys !== 'attemptId,schema,scopeDigest' || retired.schema !== 1 ||
            !scopeValid || body.meta?.resumeState !== undefined ||
            body.meta?.retiredResumeAttemptId !== retired.attemptId ||
            !['succeeded', 'failed', 'cancelled'].includes(body.meta?.status))
          throw journalError('STORE_CORRUPT', 'Invalid resume attempt retirement');
        requireId(retired.attemptId, 'resume attempt');
        state.recoveryFence = undefined;
      }
      if (body.drainedFailureSettlement !== undefined) {
        const settled = body.drainedFailureSettlement;
        const keys = settled && typeof settled === 'object' && !Array.isArray(settled)
          ? Object.keys(settled).sort().join(',') : '';
        const preDispatchVerified = settled?.preDispatchVerified === true;
        if (!settled || settled.schema !== 1 || body.meta?.status !== 'failed' ||
            !['promptMessageId,reason,schema', 'preDispatchVerified,promptMessageId,reason,schema'].includes(keys) ||
            !isDrainedFailureSettlementReason(settled.reason, { preDispatchVerified }))
          throw journalError('STORE_CORRUPT', 'Invalid drained failure settlement');
        requireId(settled.promptMessageId, 'prompt message');
        state.recoveryFence = undefined;
      }
      if (body.shutdownRetainedSettlement !== undefined) {
        const settled = body.shutdownRetainedSettlement;
        const keys = settled && typeof settled === 'object' && !Array.isArray(settled)
          ? Object.keys(settled).sort().join(',') : '';
        if (!settled || settled.schema !== 1 || keys !== 'cleanupProofSeq,promptMessageId,schema' ||
            body.meta?.status !== 'failed' || body.recoveryFence !== undefined ||
            !Number.isSafeInteger(settled.cleanupProofSeq) || settled.cleanupProofSeq <= 0)
          throw journalError('STORE_CORRUPT', 'Invalid shutdown retained failure settlement');
        requireId(settled.promptMessageId, 'prompt message');
        state.recoveryFence = undefined;
      }
      if (body.outputReconciliation !== undefined) {
        const hold = body.outputReconciliation;
        const keys = hold && typeof hold === 'object' && !Array.isArray(hold)
          ? Object.keys(hold).sort().join(',') : '';
        const unknown = keys === 'reason,schema' && hold.reason === 'OUTPUT_IDENTITY_MISMATCH';
        const known = keys === 'jobId,promptMessageId,reason,schema' && hold.reason === 'OUTPUT_LATE';
        if (hold?.schema !== 1 || body.meta?.status !== 'reconciliation-required' || (!unknown && !known))
          throw journalError('STORE_CORRUPT', 'Invalid output reconciliation record');
        if (known) {
          requireId(hold.promptMessageId, 'prompt message');
          requireId(hold.jobId, 'job ID', /^[A-Za-z0-9:._-]{1,256}$/);
        }
        // Project the hold so recovery checks can see that this fence was
        // an output reconciliation, not a restart.
        state.outputReconciliation = hold;
      }
      if (body.scopeCustodyRelease !== undefined) {
        const release = body.scopeCustodyRelease;
        if (!release || Object.keys(release).sort().join(',') !== 'schema,scopeOperation' || release.schema !== 1 ||
            !validScopeOperation(release.scopeOperation) || body.recoveryFence !== undefined ||
            !CUSTODY_HOLD_STATUSES.includes(body.meta?.status))
          throw journalError('STORE_CORRUPT', 'Invalid scope custody release');
        // A compatible checkpoint may not carry the hold at all. A release
        // only ever clears the hold for its own operation.
        if (sameScopeOperation(state.recoveryFence?.scopeOperation, release.scopeOperation))
          state.recoveryFence = undefined;
      }
      if (body.scopeCustodyHold !== undefined &&
          (!validScopeCustodyHold(body.scopeCustodyHold) || body.recoveryFence?.scopeOperation === undefined))
        throw journalError('STORE_CORRUPT', 'Invalid scope custody hold');
      if (body.recoveryFence !== undefined) {
        const fence = body.recoveryFence;
        if (!fence || typeof fence !== 'object' || Array.isArray(fence) ||
            !['reason,schema', 'reason,schema,scopeOperation'].includes(Object.keys(fence).sort().join(',')) ||
            (Object.hasOwn(fence, 'scopeOperation') && !validScopeOperation(fence.scopeOperation)) || fence.schema !== 1 ||
            !['IN_PROCESS_RECONCILIATION', 'TRUSTED_HOST_SCOPE_CLEANUP'].includes(fence.reason) ||
            body.meta?.status !== 'reconciliation-required')
          throw journalError('STORE_CORRUPT', 'Invalid recovery fence');
        state.recoveryFence = fence;
      }
      state.record = { ...metadata(body.meta), messages: [...(state.record?.messages ?? []), ...(body.messages ?? [])],
        activity: [...(state.record?.activity ?? []), ...(body.activity ?? [])] };
      // The journal position of each message this frame added. It is not part
      // of the projection value, so the committed digest is unchanged.
      const positions = state.messagePositions ?? {};
      (body.messages ?? []).forEach((message, index) => {
        if (message && typeof message.messageId === 'string') positions[message.messageId] = { seq: frame.seq, index };
      });
      state.messagePositions = positions;
      state.totalMessages += (body.messages ?? []).length;
      // The authoritative per-actor split stays out of the digested
      // projection value so checkpoints stay readable by earlier hosts; it
      // is a summary of the same journal frames counted above. A state
      // whose counters are unknown (a retained record) is never incremented
      // from a partial replay: loadState backfills it from the journal.
      if (Number.isSafeInteger(state.hostMessages) && Number.isSafeInteger(state.agentReplies)) {
        for (const message of body.messages ?? []) {
          if (message?.actor === 'agent') state.agentReplies += 1;
          else state.hostMessages += 1;
        }
      }
      state.totalActivity += (body.activity ?? []).length;
      state.createdAt ??= body.messages?.[0]?.createdAt;
      state.objective ??= objectiveExcerpt(body.messages?.find((message) => message.actor !== 'agent')?.text);
      if (body.legacyDigest) state.legacyDigest = body.legacyDigest;
      trimProjection(state.record); validateRecord(state.record);
      // A discarded row takes its journal position with it.
      pruneMessagePositions(state);
      if (state.pendingOutput && (body.messages ?? []).some((message) =>
        message.actor !== 'agent' && message.messageId !== state.pendingOutput.promptMessageId))
        state.pendingOutput = undefined;
    } else if (body.kind === 'migration-activity') {
      state.totalActivity += body.activity.length;
      state.record.activity.push(...body.activity); trimProjection(state.record); validateRecord(state.record);
    }
    if (body.kind === 'output-pending') {
      applyPendingOutput(state, body);
    }
    if (body.kind === 'chunk' || body.kind === 'turn-final') {
      requireId(body.promptMessageId, 'prompt message');
      // Core job IDs are protocol identities (coreInstanceId:job-N), not file names.
      // Keep the stricter child/message path validators unchanged.
      requireId(body.jobId, 'job ID', /^[A-Za-z0-9:._-]{1,256}$/);
      if (!state.record.messages.some((m) => m.messageId === body.promptMessageId && m.actor !== 'agent')) throw journalError('CONFLICT', 'Output does not name an owner prompt');
      if (state.pendingOutput && state.pendingOutput.promptMessageId !== body.promptMessageId &&
          body.promptMessageId === latestPromptMessageId(state))
        state.pendingOutput = undefined;
      if (state.pendingOutput?.promptMessageId === body.promptMessageId &&
          state.pendingOutput.jobId !== body.jobId)
        throw journalError('CONFLICT', 'Output identity/finality conflict');
      if (state.output?.promptMessageId !== body.promptMessageId) state.output = {
        promptMessageId: body.promptMessageId, jobId: body.jobId, lastOrdinal: -1, bytes: 0, preview: '', partial: true,
      };
      if (state.output.jobId !== body.jobId || state.output.finalObserved === true) throw journalError('CONFLICT', 'Output identity/finality conflict');
      if (body.kind === 'chunk') {
        if (!Array.isArray(body.fragments) || !body.fragments.length || body.fragments.length > 8192) throw journalError('INVALID_INPUT', 'Invalid output fragment batch');
        for (const fragment of body.fragments) {
          if (fragment.ordinal !== state.output.lastOrdinal + 1 || typeof fragment.text !== 'string' ||
              Buffer.byteLength(fragment.text) > 32 * 1024 || digest(fragment.text) !== fragment.sha256) throw journalError('CONFLICT', 'Output fragment identity/digest mismatch');
          resolvePendingOutput(state, body, fragment);
          state.output.lastOrdinal = fragment.ordinal; state.output.bytes += Buffer.byteLength(fragment.text);
          if (state.output.bytes > 16 * 1024 * 1024) throw journalError('HISTORY_FULL', 'Output turn bound exceeded');
          state.output.preview = (state.output.preview + fragment.text).slice(-8000);
        }
      } else {
        if (state.pendingOutput?.promptMessageId === body.promptMessageId) {
          if (state.pendingOutput.jobId !== body.jobId)
            throw journalError('CONFLICT', 'Final output has a pending character');
          state.pendingOutput.finalObserved = true;
        }
        if (typeof body.complete !== 'boolean' || !/^[a-f0-9]{64}$/.test(body.sha256 ?? '') ||
            (state.output.lastOrdinal >= 0 && (body.fragments !== state.output.lastOrdinal + 1 || body.bytes !== state.output.bytes))) throw journalError('CONFLICT', 'Final output does not match durable fragment count/length');
        state.output.partial = !body.complete; state.output.finalObserved = true;
        state.output.sha256 = body.sha256; state.output.finalMessageId = body.finalMessageId;
      }
    }
    if (body.kind === 'turn-failure') {
      requireId(body.promptMessageId, 'prompt message');
      if (body.jobId !== null) requireId(body.jobId, 'job ID', /^[A-Za-z0-9:._-]{1,256}$/);
      if (body.outputInvalidated !== undefined && body.outputInvalidated !== true) {
        throw journalError('INVALID_INPUT', 'Invalid output failure annotation');
      }
      const diagnostic = body.diagnostic;
      const diagnosticKeys = Object.keys(diagnostic ?? {}).filter(key => key !== 'agentSignals').sort().join(',');
      if (!state.record.messages.some((m) => m.messageId === body.promptMessageId && m.actor !== 'agent') ||
          !diagnostic || typeof diagnostic !== 'object' || Array.isArray(diagnostic) ||
          !['cleanupComplete,completeness,detail,outcome,reason,sessionClosed',
            'cleanupComplete,completeness,detail,outcome,reason,sessionClosed,sessionRetained']
            .includes(diagnosticKeys) ||
          (Object.hasOwn(diagnostic, 'agentSignals') && !validAgentSignals(diagnostic.agentSignals)) ||
          !['outcome','completeness','reason'].every((key) => /^[A-Z][A-Z0-9_]{1,63}$/.test(diagnostic[key] ?? '')) ||
          typeof diagnostic.sessionClosed !== 'boolean' || typeof diagnostic.cleanupComplete !== 'boolean' ||
          (diagnostic.sessionRetained !== undefined && typeof diagnostic.sessionRetained !== 'boolean') ||
          typeof diagnostic.detail !== 'string' ||
          // Keep this aligned with formatAcpFailureDetail's emission order:
          // phase=…, rpc=, session=unknown, stderr-class=, refusal=, cause=, exit=.
          !/^(?:; phase=(?:session\/new|session\/prompt|session\/set_config_option|authenticate|initialize); deadline=(?:idle|absolute|cancel|none); updates=(?:unknown|\d{1,5}); replay=unsafe)?(?:; rpc=-?\d{1,10})?(?:; session=unknown)?(?:; stderr-class=[a-z][a-z0-9-]{0,31})?(?:; refusal=[a-z][a-z0-9-]{0,31})?(?:; cause=[a-z][a-z0-9-]{1,47})?(?:; exit=(?:SIG[A-Z0-9]{1,12}|\d{1,3}))?$/.test(diagnostic.detail)) {
        throw journalError('INVALID_INPUT', 'Invalid bounded turn failure evidence');
      }
      state.failure = { promptMessageId: body.promptMessageId, jobId: body.jobId, diagnostic };
      if (body.outputInvalidated === true && state.pendingOutput &&
          state.pendingOutput.promptMessageId === body.promptMessageId &&
          (body.jobId === null || body.jobId === state.pendingOutput.jobId))
        state.pendingOutput = undefined;
      // Keep the persisted projection unchanged for older readers. The public
      // output view resolves annotated failures from the journal on read.
    }
    if (body.kind === 'checkpoint') state.checkpoint = body.checkpoint;
    if (body.kind === 'scope-gate') applyScopeGate(state, body);
    applyContract(state,body);
    if (body.projectionDigest) {
      if (!projectionMatches(state, body.projectionDigest)) throw journalError('STORE_CORRUPT', 'Projection digest mismatch');
      state.checkpointIncludesOutputReconciliation =
        digest(JSON.stringify(projectionValue(state))) !== body.projectionDigest;
      state.checkpointSeq = frame.seq; state.checkpointHash = frame.hash;
    }
    state.seq = frame.seq; state.hash = frame.hash;
  }
  async function publishProjection(state) {
    // The counters ride outside the digested value (see apply) so earlier
    // hosts keep reading new checkpoints; earlier hosts ignore them.
    const value = { schema: 2, childId: state.record.childId, parentTaskId: state.record.parentTaskId,
      seq: state.checkpointSeq, hash: state.checkpointHash,
      ...projectionValue(state, { includeOutputReconciliation: state.checkpointIncludesOutputReconciliation === true }),
      ...(Number.isSafeInteger(state.hostMessages) ? { hostMessages: state.hostMessages } : {}),
      ...(Number.isSafeInteger(state.agentReplies) ? { agentReplies: state.agentReplies } : {}) };
    // The legacy adapter saves and migrates through this publisher too.
    // Drop any index built before or during the asynchronous replacement.
    // Replacing the record of an already indexed child changes no owner, so
    // the index moves to the new directory identity instead. Only the holder
    // of the root lock can know that nothing else changed in between.
    const index = membership;
    const held = journalLockHeldInContext(root);
    const before = held ? { version: (await rawDirectoryVersion()).version, history: await historyVersion() } : null;
    const keep = index?.members?.has(`${state.record.childId}.json`) === true && before !== null &&
      before.history !== null && index.version === before.version && index.history === before.history;
    if (!keep) membership?.discard();
    let published = false;
    try { await publishFile(pointer(state.record.childId), JSON.stringify(value), { replace: true }); published = true; }
    finally {
      if (!published || !keep) membership?.discard();
      ownPublication = published && before !== null && before.history !== null
        ? { version: (await rawDirectoryVersion()).version, history: before.history } : null;
      if (keep && published && membership === index) index.version = ownPublication.version;
    }
    state.projectedSeq = state.checkpointSeq;
    state.projectionIdentity = await fileIdentity(pointer(state.record.childId));
  }
  async function importLegacy(id, raw, legacy) {
    validateRecord(legacy);
    if (legacy.childId !== id) throw journalError('STORE_CORRUPT', 'Legacy child identity mismatch');
    const hash = digest(raw);
    const migrations = path.join(root, 'migration');
    await safeDirectory(migrations);
    // Only incomplete stages for this exact unchanged legacy input are ours
    // to retry. They are never an alternative source of committed history.
    for (const name of await fs.readdir(migrations)) {
      if (name.slice(0, -37) !== id || name.at(-37) !== '-' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(name.slice(-36))) continue;
      const old = path.join(migrations, name);
      const stat = await fs.lstat(old);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw journalError('STORE_CORRUPT', 'Unsafe migration stage');
      let marker;
      try { marker = JSON.parse(await readFileBounded(path.join(old, 'migration.json'), 1024)); }
      catch (error) { if (error.code === 'ENOENT') throw journalError('MIGRATION_FAILED', `Unidentified stage requires inspection: ${old}`); throw error; }
      if (marker.childId !== id || marker.legacyDigest !== hash) throw journalError('MIGRATION_FAILED', 'Migration input changed; preserved stage needs inspection');
      await fs.rm(old, { recursive: true }); await syncDirectory(migrations);
    }
    const stagedRoot = path.join(migrations, `${id}-${randomUUID()}`);
    await safeDirectory(stagedRoot);
    await publishFile(path.join(stagedRoot, 'migration.json'), JSON.stringify({ childId: id, legacyDigest: hash }));
    const stage = createChildJournal({ rootDir: stagedRoot, childId: id });
    const meta = metadata(legacy);
    // Each migration frame remains page-readable. Activity always follows the
    // message it references; original timestamps remain unchanged.
    let first = true;
    const stagedState = { seq: 0, totalMessages: 0, totalActivity: 0, hostMessages: 0, agentReplies: 0, record: null };
    async function stageBody(body) {
      apply(stagedState, { seq: stagedState.seq + 1, body });
      sealProjection(body, stagedState);
      return stage.append(body);
    }
    for (const message of legacy.messages) {
      await stageBody({ kind: 'record', meta, messages: [message], activity: [],
        ...(first ? { legacyDigest: hash, resumeBinding: resumeBindingFor(legacy) } : {}) });
      first = false;
    }
    for (let offset = 0; offset < (legacy.activity ?? []).length; offset += 64) {
      await stageBody({ kind: 'migration-activity', activity: legacy.activity.slice(offset, offset + 64) });
    }
    const head = await stage.recover();
    let count = 0; const messageDigest = []; const activityDigest = [];
    for (let seq = 1; seq <= head.seq; seq++) {
      const frame = await stage.readEntry(seq);
      for (const message of frame.body.messages ?? []) { count++; messageDigest.push(digest(JSON.stringify(message))); }
      for (const entry of frame.body.activity ?? []) activityDigest.push(digest(JSON.stringify(entry)));
    }
    if (count !== legacy.messages.length || digest(messageDigest.join('')) !== digest(legacy.messages.map((message) => digest(JSON.stringify(message))).join(''))) throw journalError('MIGRATION_FAILED', 'Legacy message verification failed');
    if (digest(activityDigest.join('')) !== digest((legacy.activity ?? []).map((entry) => digest(JSON.stringify(entry))).join(''))) throw journalError('MIGRATION_FAILED', 'Legacy activity verification failed');
    await safeDirectory(path.join(root, 'legacy-archive'));
    const archive = path.join(root, 'legacy-archive', `${id}-${hash}.json`);
    try { await publishFile(archive, raw); } catch (error) {
      if (error.code !== 'EEXIST' || digest(await readFileBounded(archive, 160 * 1024 * 1024)) !== hash) throw error;
    }
    await safeDirectory(path.join(root, 'history'));
    await fs.rename(path.join(stagedRoot, 'history', id), path.join(root, 'history', id));
    await syncDirectory(path.join(root, 'history'));
    // Original v1 file stays in place until loadState publishes its verified
    // v2 projection. Crash here is reconciled by matching the legacy digest.
  }
  // A read-only load is safe only while the committed projection already
  // stands: it can verify frames, but it must never repair, index or publish.
  // Any cold or drifted store requests the ordinary locked path instead.
  const needRepair = () => journalError('NEED_LOCKED_REPAIR', 'The projection needs a locked repair pass');
  const isNeedRepair = (error) => error?.code === 'NEED_LOCKED_REPAIR';
  // The pending-output index is the bounded cross-process proof that no
  // pending character is reserved. Reading and validating it is pure, so
  // the lock-free path shares it with the repairing path; only the frame
  // check behind a non-empty reservation stays on the locked path.
  async function readPendingMarker(id) {
    let index;
    try { index = JSON.parse(await readFileBounded(pendingIndex(id), 1024)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (index === undefined) return { marker: 'missing', index };
    if (index?.schema !== 1 || index.childId !== id ||
        Object.keys(index).sort().join(',') !== 'childId,evidenceId,schema,seq' ||
        !((index.seq === null && index.evidenceId === null) ||
          (Number.isSafeInteger(index.seq) && index.seq > 0 && /^[a-f0-9]{64}$/u.test(index.evidenceId ?? ''))))
      throw journalError('STORE_CORRUPT', 'Invalid pending output index');
    return { marker: index.seq === null ? 'none' : `${index.seq}:${index.evidenceId}`, index };
  }
  async function recoverPending(id, state) {
    // Reserve the index before appending a pending frame. Older writers leave
    // it alone, so an initialized empty index is a bounded proof that this
    // store has not written a pending character. A missing index (old store
    // or deleted sidecar) falls back to the journal, never to an empty result.
    const { marker, index: parsedIndex } = await readPendingMarker(id);
    let index = parsedIndex;
    if (index !== undefined) {
      if (index.seq !== null) {
        const frame = index.seq <= state.seq ? await journal(id).readEntry(index.seq) : null;
        if (!frame || frame.body.kind !== 'output-pending' || frame.body.evidenceId !== index.evidenceId) {
          state.pendingChecked = false;
          state.pendingScanExhausted = true;
          return;
        }
        index = { ...index, promptMessageId: frame.body.promptMessageId };
      }
    }
    // The memo is process-local; re-read the marker even at an unchanged head
    // so another process's interrupted reservation cannot be missed.
    if (state.pendingChecked === true && state.pendingIndexMarker === marker) return;
    state.pendingChecked = true;
    state.pendingIndexMarker = marker;
    state.pendingScanExhausted = false;
    if (state.pendingOutput) return;
    const promptMessageId = latestPromptMessageId(state);
    if (!promptMessageId) return;
    if (index && (index.seq === null || index.promptMessageId !== promptMessageId)) return;
    const collected = [];
    // The prompt's own frame is indexed. Start the walk at that frame instead
    // of one whole page at a time from the head; the frames below it are not
    // part of this scan and re-reading them made every load cost grow with
    // the child's whole history.
    const floorSeq = await indexedMessageSeq(id, promptMessageId);
    const headSeq = Number.isSafeInteger(state.seq) ? state.seq : null;
    let beforeSeq, foundPrompt = false;
    for (let pageNumber = 0; pageNumber < MAX_OUTPUT_LOOKBACK_PAGES; pageNumber++) {
      let page;
      const remaining = floorSeq === null || headSeq === null ? null
        : (beforeSeq ?? headSeq + 1) - floorSeq;
      try {
        page = await journal(id).readPage({ beforeSeq,
          ...(remaining === null || remaining <= 0 ? {} : { limit: Math.min(128, remaining) }) });
      }
      catch (error) {
        if (error.code === 'PAGE_TOO_SMALL') { state.pendingScanExhausted = true; return; }
        throw error;
      }
      for (const frame of [...page.entries].reverse()) {
        collected.push(frame);
        if (frame.body.kind === 'record' && Array.isArray(frame.body.messages) &&
            frame.body.messages.some((message) => message.messageId === promptMessageId && message.actor !== 'agent')) {
          foundPrompt = true;
          break;
        }
      }
      if (foundPrompt) break;
      if (page.nextBeforeSeq === null) break;
      beforeSeq = page.nextBeforeSeq;
    }
    if (!foundPrompt) {
      // The latest turn extends beyond the bounded scan. It is not safe to
      // infer that no pending character exists; expose a partial hold instead.
      state.pendingScanExhausted = true;
      return;
    }
    const ascending = collected.reverse();
    let pendingFrame = null;
    for (const frame of ascending)
      if (frame.body.kind === 'output-pending') pendingFrame = frame;
    if (!pendingFrame) return;
    const pending = pendingFrame.body;
    let finalObserved = false, conflict = false;
    for (const frame of ascending) {
      if (frame.seq <= pendingFrame.seq) continue;
      const body = frame.body;
      if (body.kind === 'record' && Array.isArray(body.messages) &&
          body.messages.some((message) => message.actor !== 'agent' && message.messageId !== pending.promptMessageId))
        return;
      if (body.kind === 'turn-failure' && body.promptMessageId === pending.promptMessageId &&
          (body.jobId === null || body.jobId === pending.jobId) && body.outputInvalidated === true)
        return;
      if (body.kind === 'turn-final' && body.promptMessageId === pending.promptMessageId &&
          body.jobId === pending.jobId) {
        finalObserved = true;
        continue;
      }
      if (body.kind === 'chunk' && body.promptMessageId === pending.promptMessageId &&
          body.jobId === pending.jobId && !finalObserved) {
        const first = body.fragments?.[0];
        if (first && !conflict && fragmentResolvesPending(pending, first) &&
            typeof first.sha256 === 'string' && digest(first.text) === first.sha256) return;
        if (first) conflict = true;
      }
    }
    validatePendingOutput(state, pending);
    state.pendingOutput = { promptMessageId: pending.promptMessageId, jobId: pending.jobId,
      ordinal: pending.ordinal, text: pending.text, sha256: pending.sha256,
      ...(finalObserved ? { finalObserved: true } : {}), ...(conflict ? { conflict: true } : {}) };
  }
  // The panel projection reads every child of a conversation on every poll.
  // A child's record is the checkpoint of its journal, and the journal's head
  // cache says which sequence is committed. When the record is that committed
  // head, the record already carries the whole state, so the projection only
  // has to tie the record to the committed frame instead of deriving the head
  // and replaying the chain of every child. Anything else takes the full path.
  async function loadProjection(id) {
    let parsed;
    try { parsed = JSON.parse(await readFileBounded(pointer(id), 160 * 1024 * 1024)); }
    catch (error) { if (error.code === 'ENOENT') throw journalError('NOT_FOUND', `Unknown child: ${id}`); throw error; }
    if (parsed.schema !== 2) return null;
    if (parsed.childId !== id) throw journalError('STORE_CORRUPT', 'Invalid projection head');
    const log = journal(id);
    const head = await log.headCache();
    // A record that is not the committed head is behind the journal, and the
    // full path has to replay it.
    if (!head || parsed.seq !== head.seq || parsed.hash !== head.hash) return null;
    if (!Number.isSafeInteger(parsed.seq) || parsed.seq < 1) throw journalError('STORE_CORRUPT', 'Invalid projection head');
    const frame = await log.readCommitted(parsed.seq, head.seq);
    if (frame.hash !== parsed.hash) throw journalError('STORE_CORRUPT', 'Projection diverges from journal');
    validateRecord(parsed.record);
    const value = projectionValue(parsed);
    // The projection digest is computed once: the hold below compares the same
    // bytes, and a projection that carries a hold is the rare case.
    const valueDigest = digest(JSON.stringify(value));
    if (valueDigest !== frame.body.projectionDigest && !projectionMatches(parsed, frame.body.projectionDigest))
      throw journalError('STORE_CORRUPT', 'Projection bytes do not match committed digest');
    const projectedHold = valueDigest !== frame.body.projectionDigest ? parsed.outputReconciliation : undefined;
    // Counters outside the digested value: a retained projection that
    // predates them reads back as unknown, never as zero, until the locked
    // load backfills them from the journal.
    const state = { ...value, ...(projectedHold ? { outputReconciliation: projectedHold } : {}),
      ...projectionMessageCounts(parsed),
      cleanupReconciliation: sessionCleanupFromFrame(frame.body),
      checkpointIncludesOutputReconciliation: Boolean(projectedHold), projectedSeq: parsed.seq,
      seq: parsed.seq, hash: parsed.hash, checkpointSeq: parsed.seq, checkpointHash: parsed.hash };
    state.projectionIdentity = await fileIdentity(pointer(id));
    return { state, headSeq: head.seq };
  }

  async function loadState(id, { resolvePositions = true, backfillMessageCounts = true } = {}) {
    requireId(id, 'childId');
    await safeDirectory(path.join(root, 'children'));
    let parsed; let raw;
    try { raw = await readFileBounded(pointer(id), 160 * 1024 * 1024); parsed = JSON.parse(raw); }
    catch (error) { if (error.code === 'ENOENT') throw journalError('NOT_FOUND', `Unknown child: ${id}`); throw error; }
    const log = journal(id);
    let head;
    try { head = await log.head(); }
    catch (error) {
      if (error.code !== 'WRITER_POISONED') throw error;
      // Rebuild the verified journal after storage recovers. This does not
      // replay a provider operation; an in-flight child is held below.
      beginIoRecovery(id);
      head = await log.recover();
    }
    if (parsed.schema !== 2) {
      validateRecord(parsed);
      if (!head.seq) { await importLegacy(id, raw, parsed); head = await log.recover(); }
      const first = await log.readEntry(1);
      if (first.body.legacyDigest !== digest(raw)) throw journalError('STORE_CORRUPT', 'Legacy record changed during migration');
    }
    let state = cache.has(id) ? structuredClone(cache.get(id)) : null;
    if (state && state.seq === head.seq && state.hash !== head.hash) throw journalError('STORE_CORRUPT', 'Cached child head changed');
    if (!state || state.seq > head.seq) {
      state = { seq: 0, totalMessages: 0, totalActivity: 0, hostMessages: 0, agentReplies: 0, record: null };
      if (parsed.schema === 2) {
        if (parsed.childId !== id || !Number.isSafeInteger(parsed.seq) || parsed.seq < 1 || parsed.seq > head.seq) throw journalError('STORE_CORRUPT', 'Invalid projection head');
        const frame = await log.readEntry(parsed.seq);
        if (frame.hash !== parsed.hash) throw journalError('STORE_CORRUPT', 'Projection diverges from journal');
        validateRecord(parsed.record);
        const value = projectionValue(parsed);
        if (!projectionMatches(parsed, frame.body.projectionDigest)) throw journalError('STORE_CORRUPT', 'Projection bytes do not match committed digest');
        const projectedHold = digest(JSON.stringify(value)) !== frame.body.projectionDigest
          ? parsed.outputReconciliation : undefined;
        // Counters outside the digested value: a retained projection that
        // predates them reads back as unknown, never as zero, until
        // loadState backfills them from the journal.
        state = { ...value, ...(projectedHold ? { outputReconciliation: projectedHold } : {}),
          ...projectionMessageCounts(parsed),
          cleanupReconciliation: sessionCleanupFromFrame(frame.body),
          checkpointIncludesOutputReconciliation: Boolean(projectedHold),
          seq: parsed.seq, hash: parsed.hash, checkpointSeq: parsed.seq, checkpointHash: parsed.hash };
        state.projectionIdentity = await fileIdentity(pointer(id));
        await readContractIndex(id, log, head, state);
      }
    }
    if (state.seq < head.seq) {
      state.pendingChecked = false;
      state.pendingScanExhausted = false;
    }
    let replayedCheckpointFrame = false;
    for (let seq = state.seq + 1; seq <= head.seq; seq++) {
      const frame = await log.readEntry(seq);
      if (!['chunk', 'output-pending'].includes(frame.body.kind)) replayedCheckpointFrame = true;
      if (state.seq && frame.prev !== state.hash) throw journalError('STORE_CORRUPT', 'Checkpoint replay chain mismatch');
      apply(state, frame);
      await indexMessages(id, frame); await indexEvidence(id, frame);
    }
    if (!state.record) throw journalError('STORE_CORRUPT', 'Missing record genesis');
    if (state.record.childId !== id) throw journalError('STORE_CORRUPT', 'Journal record identity mismatch');
    // A retained record that predates the counters backfills them the first
    // time the locked load reaches it. A record that still holds every message
    // answers by itself; only a truncated one needs the journal. The totals are
    // cross-checked against the digested total; a mismatch, or a scan that
    // cannot finish, leaves them unknown rather than estimated.
    let countsBackfilled = false;
    if (backfillMessageCounts && state.hostMessages == null) {
      const retained = state.record.messages ?? [];
      const counts = retained.length === state.totalMessages ? countByActor(retained) : await countMessagesFromJournal(id);
      if (counts && counts.host + counts.agent === state.totalMessages) {
        state.hostMessages = counts.host;
        state.agentReplies = counts.agent;
        countsBackfilled = true;
      }
    }
    await recoverPending(id, state);
    if (state.pendingIndexMarker !== undefined)
      rememberPendingMemo(`${id}\u0000${state.seq}\u0000${state.pendingIndexMarker}`,
        { pendingOutput: state.pendingOutput ? structuredClone(state.pendingOutput) : undefined,
          scanExhausted: state.pendingScanExhausted === true });
    if (ioRecoveryPending.has(id) && ['starting', 'running', 'cancelling'].includes(state.record.status)) {
      const payload = { kind: 'record', meta: { ...metadata(state.record), status: 'reconciliation-required' },
        messages: [], activity: [] };
      const candidate = structuredClone(state);
      apply(candidate, { seq: state.seq + 1, body: payload });
      sealProjection(payload, candidate);
      const ack = await log.append(payload);
      candidate.seq = ack.seq; candidate.hash = ack.hash;
      candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
      candidate.checkpointIncludesOutputReconciliation = false;
      await publishProjection(candidate); remember(id, candidate);
      endIoRecovery(id);
      return candidate;
    }
    // This store may have left the record a few chunks behind on purpose. Any
    // other frame publishes at once, so replaying one means that publication
    // failed and the record on disk still needs its repair.
    const deferredCheckpoint = !replayedCheckpointFrame && parsed.schema === 2 && parsed.seq === state.projectedSeq &&
      state.checkpointSeq - parsed.seq < CHUNK_CHECKPOINT_FRAMES;
    if (state.output?.pending === undefined && (parsed.schema !== 2 || countsBackfilled ||
        (parsed.seq !== state.checkpointSeq && !deferredCheckpoint)))
      await publishProjection(state);
    // The journal positions of the retained messages are resolved once here,
    // so every later read of this child carries them without another index
    // read.
    if (resolvePositions) await resolveMessagePositions(id, state);
    remember(id, state);
    endIoRecovery(id);
    return state;
  }
  // The read-only load behind every lock-free read. The committed projection
  // and the prepared cache already name every byte of the answer, so this
  // path verifies but never replays, indexes or publishes. A projection
  // behind the committed head, a missing or reserved pending index, or a
  // cold child requests the locked load instead (NEED_LOCKED_REPAIR).
  async function loadStateFast(id) {
    requireId(id, 'childId');
    const log = journal(id);
    const head = await log.headCache();
    if (!head) throw needRepair();
    let state;
    const cached = cache.get(id);
    if (cached && cached.seq === head.seq && cached.hash === head.hash) {
      const identity = await fileIdentity(pointer(id));
      if (identity === 'missing' || cached.projectionIdentity !== identity) throw needRepair();
      let tip;
      try { tip = await log.readCommitted(head.seq, head.seq); }
      catch { throw needRepair(); }
      if (tip.hash !== head.hash) throw journalError('STORE_CORRUPT', 'Committed journal tip changed');
      // Shallow clone top-level per-read flags while treating cached.record as
      // immutable, avoiding deep structuredClone of up to 512 KiB of messages.
      state = { ...cached };
    } else {
      const projection = await loadProjection(id);
      if (!projection) throw needRepair();
      state = projection.state;
      await readContractIndex(id, log, { seq: state.seq }, state, { readCommitted: true });
    }
    if (!state.record) throw journalError('STORE_CORRUPT', 'Missing record genesis');
    if (state.record.childId !== id) throw journalError('STORE_CORRUPT', 'Journal record identity mismatch');
    // A retained projection without the counters is cold state the
    // lock-free path cannot prove; the locked load backfills it once.
    if (!Number.isSafeInteger(state.hostMessages) || !Number.isSafeInteger(state.agentReplies)) throw needRepair();
    const { marker } = await readPendingMarker(id);
    // Mirror recoverPending at an unchanged marker: a verdict from the
    // prepared cache or from a locked load at this exact head already
    // stands, and a fresh state with no reservation needs no scan. Anything
    // else is derived under the lock.
    const verdict = pendingMemo.get(`${id}\u0000${state.seq}\u0000${marker}`);
    if (verdict !== undefined) {
      state.pendingChecked = true;
      state.pendingIndexMarker = marker;
      state.pendingScanExhausted = verdict.scanExhausted === true;
      state.pendingOutput = verdict.pendingOutput ? structuredClone(verdict.pendingOutput) : undefined;
    } else if (!(state.pendingChecked === true && state.pendingIndexMarker === marker)) {
      if (marker !== 'none') throw needRepair();
      state.pendingChecked = true;
      state.pendingIndexMarker = marker;
      state.pendingScanExhausted = false;
    }
    return state;
  }
  async function save(record, options) {
    const id = record.childId;
    let previous = cache.get(id);
    if (!previous) {
      try { previous = await loadState(id); } catch (error) { if (error.code !== 'NOT_FOUND') throw error; }
    }
    if (previous) {
      const allowRebaseline = options?.rebaselineCurrentCheckout &&
        ['succeeded', 'failed', 'cancelled'].includes(previous.record.status) &&
        record.resumeState?.attemptId === options.rebaselineCurrentCheckout &&
        record.resumeState?.phase === 'starting' && record.resumeState?.contactPossible === false &&
        record.status === 'starting';
      const allowTrustedHostRouteBinding = options?.bindTrustedHostRoute &&
        previous.record.trustedHostRouteId === undefined && typeof record.trustedHostRouteId === 'string' &&
        record.resumeState?.attemptId === options.bindTrustedHostRoute &&
        record.resumeState?.phase === 'starting' && record.resumeState?.contactPossible === false &&
        record.status === 'starting';
      // A never-invoked cancellation undoes its claim but settles as cancelled,
      // whether or not the contact marker was already written.
      const cancelRetirement = typeof options?.cancelUninvokedResume === 'string' &&
        previous.record.resumeState?.attemptId === options.cancelUninvokedResume &&
        previous.record.resumeState?.phase === 'starting' &&
        record.resumeState === undefined && record.status === 'cancelled';
      const allowTrustedHostRouteRestore = options?.unbindTrustedHostRoute &&
        previous.record.resumeState?.attemptId === options.unbindTrustedHostRoute &&
        record.resumeState === undefined &&
        (cancelRetirement
          ? previous.record.resumeState.boundTrustedHostRouteId === previous.record.trustedHostRouteId &&
            record.trustedHostRouteId === undefined
          : (record.status === previous.record.resumeState?.previousStatus ||
              (options?.settleResumeForReplacement === options.unbindTrustedHostRoute && record.status === 'failed')) &&
            allowsResumeRouteBinding(previous.record, record, options.restoreDrainedRefusal));
      const allowRebaselineRestore = options?.restoreRebaseline &&
        previous.record.resumeState?.attemptId === options.restoreRebaseline &&
        previous.record.resumeState?.phase === 'starting' &&
        (previous.record.resumeState?.contactPossible === false || cancelRetirement ||
          options?.retireQuiescentResume === options.restoreRebaseline) &&
        Object.hasOwn(previous.record.resumeState, 'priorCurrentCheckout') &&
        record.resumeState === undefined &&
        (record.status === previous.record.resumeState?.previousStatus || cancelRetirement ||
          (options?.settleResumeForReplacement === options.restoreRebaseline && record.status === 'failed'));
      for (const key of ['parentTaskId','agentKind','targetMode','projectRoot','currentCheckout','modelId','effortId','allowedReasoningEfforts','originTurnId','toolNetworkDisabled','deepSeekTeamwork','fastMode','trustedHostRouteId']) {
        if (JSON.stringify(previous.record[key]) === JSON.stringify(record[key])) continue;
        // Same-session reauthorization/rebaseline: allow currentCheckout and
        // projectRoot to be replaced in the same journal entry as the resume
        // claim, before provider contact.
        if (allowRebaseline && (key === 'currentCheckout' || key === 'projectRoot')) continue;
        // Undo a rebaseline only in the same no-contact claim's restore.
        if (allowRebaselineRestore && (key === 'currentCheckout' || key === 'projectRoot')) continue;
        // Bind only in the authorized claim, and undo only that same
        // no-contact claim when restoring its prior state.
        if (key === 'trustedHostRouteId' && (allowTrustedHostRouteBinding || allowTrustedHostRouteRestore)) continue;
        throw journalError('CONFLICT', `Immutable child field changed: ${key}`);
      }
      if (previous.record.resumeOpened === true && record.resumeOpened !== true)
        throw journalError('CONFLICT', 'Immutable resume completion marker cannot be removed');
      if (Array.isArray(previous.record.resumeTurnIds) && previous.record.resumeTurnIds.length > 0 &&
          (!Array.isArray(record.resumeTurnIds) || record.resumeTurnIds.length === 0))
        throw journalError('CONFLICT', 'Immutable resume turn history cannot be removed');
      if (previous.record.targetMode === 'current-branch' && previous.record.target !== record.target)
        throw journalError('CONFLICT', 'Immutable current checkout target changed');
      if (['runtimeRevision','catalogRevision'].some(key => previous.record[key] !== record[key]) &&
          (!options?.resumeBindingUpdate || previous.record.resumeState?.attemptId !== options.resumeBindingUpdate ||
           previous.record.resumeState?.phase !== 'starting' || record.resumeState?.phase !== 'bound'))
        throw journalError('CONFLICT', 'Active revisions can change only with a resumed binding');
      if (previous.record.binding && JSON.stringify(previous.record.binding) !== JSON.stringify(record.binding)) {
        const old = previous.record.binding, next = record.binding;
        const resume = previous.record.resumeState;
        if (!options?.resumeBindingUpdate || previous.record.status !== 'starting' ||
            resume?.phase !== 'starting' || resume.attemptId !== options.resumeBindingUpdate ||
            record.resumeState?.phase !== 'bound' || record.resumeState.attemptId !== resume.attemptId ||
            !next || ['sessionId','provider','model','sessionHomeIdentity'].some(key => old[key] !== next[key]))
          throw journalError('CONFLICT', 'Immutable provider binding changed');
      }
    }
    const messages = record.messages.filter((message) => !previous?.record.messages.some((prior) => prior.messageId === message.messageId));
    const priorActivity = new Set((previous?.record.activity ?? []).map((entry) => JSON.stringify(entry)));
    const activity = (record.activity ?? []).filter((entry) => !priorActivity.has(JSON.stringify(entry)));
    const log = journal(id);
    const meta = metadata(record);
    // Keep timestamps even when an oversized reply is omitted from the bounded
    // text projection. Historical checkpoints without this metadata stay unknown.
    if (messages.length) meta.messageTiming = messageTiming(messages, previous?.record.messageTiming);
    const body = { kind: 'record', meta, messages, activity,
      ...(options?.ownerSessionCleanup ? { ownerSessionCleanup: options.ownerSessionCleanup } : {}),
      ...(options?.resumeAttemptRetirement ? { resumeAttemptRetirement: options.resumeAttemptRetirement } : {}),
      ...(previous ? {} : { resumeBinding: resumeBindingFor(record) }) };
    const candidate = previous ? structuredClone(previous) : { seq: 0, totalMessages: 0, totalActivity: 0, hostMessages: 0, agentReplies: 0, record: null };
    // Validate the complete bounded state BEFORE publishing irreversible history.
    apply(candidate, { seq: candidate.seq + 1, body });
    sealProjection(body, candidate);
    // Check this session's target when an attempt starts. Other sessions may use it concurrently.
    if (hasActiveCheckoutAttempt(record) && !hasActiveCheckoutAttempt(previous?.record)) {
      try { await verifyCheckoutTarget(record); }
      catch {
        throw journalError('RESUME_CHECKOUT_UNAVAILABLE', 'the current checkout target could not be verified');
      }
    }
    const ack = await log.append(body);
    const frame = await log.readEntry(ack.seq);
    candidate.seq = ack.seq; candidate.hash = ack.hash;
    candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
    candidate.checkpointIncludesOutputReconciliation = false;
    await indexMessages(id, frame); await publishProjection(candidate); remember(id, candidate);
  }
  const legacy = createLegacyStore({ rootDir: root, storageBackend: {
    load: async (id) => { const state = await loadState(id); return countedRecord(state, structuredClone(state.record)); }, save,
  } });
  // Every store operation takes the same root lock. A reader can report how
  // long it waited, but only the holder knows it held the lock, so each
  // operation is labelled and a notable lock event is recorded with that
  // label. Ordinary operations are not recorded.
  const recordLockHold = createLockHoldRecorder(root);
  const locked = (fn) => (args) => withJournalLock(root, () => fn(args),
    { label: fn.name, onTiming: recordLockHold });
  // A busy lock is bounded. Stale projections are opt-in and must be visibly
  // marked by their consumer; authority-sensitive callers require fresh data.
  const lockedList = async (args, options = {}) => {
    const parentTaskId = args?.parentTaskId;
    const startedAt = Date.now();
    const queueDepth = journalQueueDepth(root);
    let acquiredAt = null;
    let projection;
    try {
      projection = await withJournalLock(root, async () => {
        acquiredAt = Date.now();
        try { return await list(args); }
        finally { try { options.onReadDone?.(); } catch { /* Diagnostics are advisory. */ } }
      }, { waitMs: POLL_LOCK_WAIT_MS, onTiming: options.onLockTiming, label: 'list' });
    } catch (error) {
      if (error?.code !== 'STORE_BUSY' || typeof parentTaskId !== 'string' || options.allowStale !== true) throw error;
      const cached = lastListProjection.get(parentTaskId);
      // Without a locked projection there is nothing consistent to serve.
      if (!cached) throw error;
      return { children: cached.children, summaryCache: { ...emptyListSummary },
        poll: { waitMs: Date.now() - startedAt, busy: 1, stale: 1,
          staleAgeMs: Date.now() - cached.at, queueDepth } };
    }
    const enriched = { ...projection,
      poll: { waitMs: (acquiredAt ?? Date.now()) - startedAt, busy: 0, stale: 0,
        staleAgeMs: 0, queueDepth } };
    if (typeof parentTaskId === 'string') {
      // The projection is privately owned. listShared copies it for each
      // caller, including callers served from this fallback.
      lastListProjection.set(parentTaskId, { at: Date.now(), children: projection.children });
      while (lastListProjection.size > LIST_PROJECTION_CACHE_LIMIT) {
        lastListProjection.delete(lastListProjection.keys().next().value);
      }
    }
    return enriched;
  };
  async function appendMessage(args) {
    await loadState(args.childId);
    try {
      const ref = JSON.parse(await readFileBounded(await messageIndex(args.childId, args.messageId), 1024));
      const frame = await journal(args.childId).readEntry(ref.seq);
      const message = frame.body.messages?.find((item) => item.messageId === args.messageId);
      if (!message || ref.messageId !== args.messageId || frame.hash !== ref.frameHash) throw journalError('STORE_CORRUPT', 'Invalid message index');
      if (message.actor !== args.actor || message.text !== args.text) throw journalError('CONFLICT', 'Conflicting duplicate message ID');
      return { childId: args.childId, messageId: args.messageId, deduplicated: true };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return legacy.appendMessage(args);
  }
  async function outputView(childId, state, { head = null, expectedHead = null, allowWalk = true } = {}) {
    const pending = pendingOutputView(state);
    if (pending) return pending;
    if (state.pendingScanExhausted) {
      const promptMessageId = latestPromptMessageId(state);
      const output = state.output ?? (promptMessageId ? { promptMessageId } : {});
      return publicOutput({ ...output, partial: true, invalidationUnverified: true,
        pendingScanExhausted: true });
    }
    const output = state.output;
    if (!output || output.partial !== false || output.pending !== undefined) return publicOutput(output);
    // The walk behind this view reads every frame between the output's prompt
    // and the journal head, so one read of a child with a long journal costs
    // its whole history. The journal is append-only and hash-chained, so a
    // committed head names immutable content and the view for that head
    // cannot change. Reuse it until the head moves.
    const currentHead = head ?? await journal(childId).head();
    const key = `output\u0000${childId}\u0000${state.seq}\u0000${currentHead.seq}\u0000${currentHead.hash}\u0000${output.promptMessageId}\u0000${output.jobId}\u0000${digest(JSON.stringify(output))}`;
    const memo = viewMemo.get(key);
    if (memo !== undefined) return structuredClone(memo);
    // A lock-free read serves a memoized view but never walks for one: a
    // missing memo means this head was never derived under the lock.
    if (!allowWalk) throw needRepair();
    const view = await outputViewWalk(childId, state, output, { expectedHead });
    rememberViewMemo(key, structuredClone(view));
    return structuredClone(view);
  }
  async function outputViewWalk(childId, state, output, { expectedHead = null } = {}) {
    // Only the frames between the prompt's own frame and the head can act on
    // this output. The indexed frame bounds the walk; without it the walk
    // read a whole page per step and a single read cost grew with the entire
    // journal of the child.
    const floorSeq = await indexedMessageSeq(childId, output.promptMessageId);
    const headSeq = Number.isSafeInteger(state.seq) ? state.seq : null;
    let beforeSeq, sawFinal = false, nextOutputEvent = null;
    for (let pageNumber = 0; pageNumber < MAX_OUTPUT_LOOKBACK_PAGES; pageNumber++) {
      let page;
      const remaining = floorSeq === null || headSeq === null ? null
        : (beforeSeq ?? headSeq + 1) - floorSeq;
      try {
        page = await journal(childId).readPage({ beforeSeq,
          ...(expectedHead ? { expectedHead } : {}),
          ...(remaining === null || remaining <= 0 ? {} : { limit: Math.min(128, remaining) }) });
      }
      catch (error) {
        if (error.code === 'PAGE_TOO_SMALL') return publicOutput({ ...output, partial: true,
          invalidationUnverified: true, invalidationScanExhausted: true });
        throw error;
      }
      for (const frame of [...page.entries].reverse()) {
        const body = frame.body;
        const hold = body.kind === 'record' ? body.outputReconciliation : null;
        if (hold?.reason === 'OUTPUT_LATE' && hold.promptMessageId === output.promptMessageId &&
            hold.jobId === output.jobId) return publicOutput({ ...output, partial: true, invalidated: true });
        if (body.kind === 'turn-failure' && body.outputInvalidated === true &&
            body.promptMessageId === output.promptMessageId && (body.jobId === null || body.jobId === output.jobId)) {
          return publicOutput({ ...output, partial: true, invalidated: true });
        }
        if (body.kind === 'turn-final' && body.promptMessageId === output.promptMessageId && body.jobId === output.jobId) {
          sawFinal = true;
          nextOutputEvent = body;
          continue;
        }
        if (body.kind === 'chunk' && body.promptMessageId === output.promptMessageId && body.jobId === output.jobId) {
          nextOutputEvent = body;
          continue;
        }
        if (body.kind === 'output-pending' && body.promptMessageId === output.promptMessageId) {
          const first = nextOutputEvent?.kind === 'chunk' ? nextOutputEvent.fragments?.[0] : null;
          if (body.jobId !== output.jobId || nextOutputEvent?.jobId !== body.jobId ||
              !fragmentResolvesPending(body, first) || digest(first.text) !== first.sha256)
            return publicOutput({ ...output, partial: true, invalidated: true, pendingCharacter: true });
          // An earlier pending record must have its own following resolution.
          nextOutputEvent = body;
          continue;
        }
        const promptStart = body.kind === 'record' && Array.isArray(body.messages) &&
          body.messages.some(message => message.messageId === output.promptMessageId && message.actor !== 'agent');
        if (promptStart) {
          return publicOutput(sawFinal ? output : { ...output, partial: true, invalidationUnverified: true });
        }
      }
      if (page.nextBeforeSeq === null) break;
      beforeSeq = page.nextBeforeSeq;
    }
    return publicOutput({ ...output, partial: true, invalidationUnverified: true,
      invalidationScanExhausted: true });
  }
  async function reconciliationView(childId, state, { expectedHead = null, allowWalk = true, completeScan = false } = {}) {
    if (state.outputReconciliation) return { outputReconciliation: state.outputReconciliation };
    if (state.recoveryFence) return { recoveryFence: state.recoveryFence };
    if (!['reconciliation-required', 'failed', 'cancelled'].includes(state.record?.status)) return {};
    if (state.reconciliationCheckedSeq === state.seq && !(completeScan && state.reconciliationUnverified)) {
      return state.reconciliationUnverified ? { recoveryFence: { reason: 'RECONCILIATION_UNVERIFIED' } } : {};
    }
    // The state carries the answer only while the state itself survives. A
    // rebuilt state loses it, and the walk it would repeat reads the whole
    // journal of the child. Keep the answer at the committed head instead.
    const memoKey = `reconciliation\u0000${childId}\u0000${state.seq}\u0000${state.hash}`;
    const memo = viewMemo.get(memoKey);
    if (memo !== undefined && !(completeScan && memo.recoveryFence?.reason === 'RECONCILIATION_UNVERIFIED')) {
      const view = structuredClone(memo);
      if (view.outputReconciliation) state.outputReconciliation = view.outputReconciliation;
      // An incomplete scan is a head-specific observation, not a durable
      // fence. Keep it out of state so a later journal head can be checked.
      if (view.recoveryFence && view.recoveryFence.reason !== 'RECONCILIATION_UNVERIFIED')
        state.recoveryFence = view.recoveryFence;
      state.reconciliationCheckedSeq = state.seq;
      state.reconciliationUnverified = view.recoveryFence?.reason === 'RECONCILIATION_UNVERIFIED';
      return view;
    }
    // Compatible checkpoints omit these holds. Recover them from the durable
    // journal; an incomplete scan cannot prove there was no hold. A
    // lock-free read never walks: a missing memo means this head was never
    // derived under the lock.
    if (!allowWalk) throw needRepair();
    // An explicit resume can prove the rest of a retained journal under the
    // lock. Keep polling bounded and pin the longer scan to this exact head.
    const log = journal(childId);
    const scanHead = completeScan ? { seq: state.seq, hash: state.hash } : expectedHead;
    const pageLimit = completeScan ? state.seq : MAX_OUTPUT_LOOKBACK_PAGES;
    let beforeSeq = state.seq + 1;
    let scopeFenceCleared = false;
    for (let pageNumber = 0; pageNumber < pageLimit; pageNumber++) {
      let page;
      try { page = await log.readPage({ beforeSeq, ...(scanHead ? { expectedHead: scanHead } : {}) }); }
      catch (error) {
        if (error.code === 'PAGE_TOO_SMALL') {
          const view = { recoveryFence: { reason: 'RECONCILIATION_UNVERIFIED' } };
          state.reconciliationCheckedSeq = state.seq;
          state.reconciliationUnverified = true;
          rememberViewMemo(memoKey, structuredClone(view));
          return view;
        }
        throw error;
      }
      for (const frame of [...page.entries].reverse()) {
        if (frame.body.kind === 'record' &&
            (frame.body.hostScopeRecovery || frame.body.drainedFailureSettlement || frame.body.resumeAttemptRetirement ||
              frame.body.scopeCustodyRelease || frame.body.shutdownRetainedSettlement))
          scopeFenceCleared = true;
        const hold = frame.body.kind === 'record' ? frame.body.outputReconciliation : null;
        if (hold) {
          state.outputReconciliation = hold;
          const view = { outputReconciliation: hold };
          rememberViewMemo(memoKey, structuredClone(view));
          return structuredClone(view);
        }
        const fence = frame.body.kind === 'record' ? frame.body.recoveryFence : null;
        if (fence && !scopeFenceCleared) {
          state.recoveryFence = fence;
          const view = { recoveryFence: fence };
          rememberViewMemo(memoKey, structuredClone(view));
          return structuredClone(view);
        }
      }
      if (page.nextBeforeSeq === null) {
        state.reconciliationCheckedSeq = state.seq;
        state.reconciliationUnverified = false;
        rememberViewMemo(memoKey, {});
        return {};
      }
      beforeSeq = page.nextBeforeSeq;
    }
    // The scan could not reach the beginning of the journal, so it cannot
    // prove that there was no hold. The journal only grows, so the frames
    // this scan covered keep the same answer at this head. Remember that
    // instead of re-walking the journal on every read: without it, a read of
    // a child with a long journal cost its whole history and a poll of many
    // children serialized behind the journal lock.
    state.reconciliationCheckedSeq = state.seq;
    state.reconciliationUnverified = true;
    const view = { recoveryFence: { reason: 'RECONCILIATION_UNVERIFIED' } };
    rememberViewMemo(memoKey, structuredClone(view));
    return view;
  }
  // A row the projection discarded has no place in a merged list, so its
  // journal position is dropped with it. The map holds the retained messages
  // only, and it cannot grow with the journal history.
  function pruneMessagePositions(state) {
    const existing = state?.messagePositions;
    if (!existing) {
      if (state) state.messagePositions = {};
      return {};
    }
    const keep = new Set();
    for (const message of state?.record?.messages ?? []) {
      if (message && typeof message.messageId === 'string') keep.add(message.messageId);
    }
    let stale = false;
    for (const id of Object.keys(existing)) {
      if (!keep.has(id)) { stale = true; break; }
    }
    if (!stale) return existing;
    const positions = {};
    for (const id of Object.keys(existing)) if (keep.has(id)) positions[id] = existing[id];
    if (state) state.messagePositions = positions;
    return positions;
  }
  // The journal position of every message the projection retains. The frame
  // sequence comes from the durable message index; the position inside the
  // frame follows the record's own order, which is the journal order. The
  // projection keeps a retained prompt next to the newest messages, so a
  // consumer that merges the projection with journal-ordered pages needs this
  // position to place that prompt exactly.
  async function resolveMessagePositions(id, state) {
    const messages = state?.record?.messages ?? [];
    const existing = state.messagePositions ?? {};
    let missing = false;
    for (const message of messages) {
      if (message && typeof message.messageId === 'string' && existing[message.messageId] === undefined) {
        missing = true;
        break;
      }
    }
    if (missing) {
      const positions = { ...existing };
      for (const message of messages) {
        if (!message || typeof message.messageId !== 'string') continue;
        if (positions[message.messageId] !== undefined) continue;
        let index = null;
        try { index = JSON.parse(await readFileBounded(await messageIndex(id, message.messageId), 1024)); }
        catch { continue; }
        if (!Number.isSafeInteger(index?.seq) || index.seq <= 0) continue;
        positions[message.messageId] = { seq: index.seq };
      }
      const counters = new Map();
      for (const message of messages) {
        const position = positions[message?.messageId];
        if (!position) continue;
        const used = counters.get(position.seq) ?? 0;
        positions[message.messageId] = { seq: position.seq, index: used };
        counters.set(position.seq, used + 1);
      }
      state.messagePositions = positions;
    }
    return pruneMessagePositions(state);
  }
  function cloneMessagePositions(positions) {
    if (!positions || typeof positions !== 'object') return {};
    const detached = {};
    for (const [messageId, pos] of Object.entries(positions)) {
      if (pos && typeof pos === 'object') detached[messageId] = { ...pos };
    }
    return detached;
  }
  function buildReadPayload(state, { head, child, resumeBinding, output, reconciliation, metadataOnly, messagePositions }) {
    const retainedCount = metadataOnly ? state.record.messages.length : child.messages.length;
    return {
      child: {
        ...child,
        ...resumeBinding,
        createdAt: state.createdAt,
        ...(hasDurableResume(state.record, resumeBinding) ? { resumed: true } : {}),
        totalMessages: state.totalMessages,
        // The authoritative per-actor split of the same committed state the
        // detail snapshot describes, so the panel can show exact counts
        // without loading every message body first.
        ...(Number.isSafeInteger(state.hostMessages) ? { hostMessages: state.hostMessages } : {}),
        ...(Number.isSafeInteger(state.agentReplies) ? { agentReplies: state.agentReplies } : {}),
        objective: state.objective,
        totalActivity: state.totalActivity,
        historyTruncated: state.totalMessages > retainedCount,
        historyHead: { ...head },
        ...(state.cleanupReconciliation ? { cleanupReconciliation: { ...state.cleanupReconciliation } } : {}),
        ...(output ? { durableOutput: structuredClone(output) } : {}),
        ...structuredClone(reconciliation),
        ...(state.failure ? { lastFailure: structuredClone(state.failure) } : {}),
        ...(state.checkpoint ? { recoveryCheckpoint: structuredClone(state.checkpoint) } : {}),
        ...(state.contracts ? { releaseContracts: structuredClone(state.contracts) } : {}),
      },
      ...(metadataOnly ? {} : { messagePositions: cloneMessagePositions(messagePositions) }),
    };
  }
  function detachSnapshotEnvelope(result) {
    if (!result || typeof result !== 'object') return result;
    const child = result.child ? {
      ...result.child,
      ...(result.child.historyHead ? { historyHead: { ...result.child.historyHead } } : {}),
      ...(result.child.cleanupReconciliation ? { cleanupReconciliation: { ...result.child.cleanupReconciliation } } : {}),
      ...(result.child.durableOutput ? { durableOutput: structuredClone(result.child.durableOutput) } : {}),
      ...(result.child.outputReconciliation ? { outputReconciliation: structuredClone(result.child.outputReconciliation) } : {}),
      ...(result.child.recoveryFence ? { recoveryFence: structuredClone(result.child.recoveryFence) } : {}),
      ...(result.child.lastFailure ? { lastFailure: structuredClone(result.child.lastFailure) } : {}),
      ...(result.child.recoveryCheckpoint !== undefined ? { recoveryCheckpoint: structuredClone(result.child.recoveryCheckpoint) } : {}),
      ...(result.child.releaseContracts ? { releaseContracts: structuredClone(result.child.releaseContracts) } : {}),
    } : result.child;
    return {
      child,
      ...(Object.hasOwn(result, 'messagePositions') ? { messagePositions: cloneMessagePositions(result.messagePositions) } : {}),
    };
  }
  async function read(args) {
    const metadataOnly = args?.metadataOnly === true;
    const state = await loadState(args.childId, { resolvePositions: !metadataOnly });
    const head = { seq: state.seq, hash: state.hash };
    const output = await outputView(args.childId, state, { head });
    const reconciliation = await reconciliationView(args.childId, state, {
      completeScan: args.resumeParentTaskId === state.record.parentTaskId,
    });
    const child = snapshot(countedRecord(state), { includeMessages: !metadataOnly });
    const resumeBinding = await readResumeBinding(args.childId, { cacheable: true, committedHeadSeq: head.seq });
    const messagePositions = metadataOnly ? undefined : await resolveMessagePositions(args.childId, state);
    return buildReadPayload(state, { head, child, resumeBinding, output, reconciliation, metadataOnly, messagePositions });
  }
  async function fileIdentity(file) {
    try {
      const info = await fs.lstat(file, { bigint: true });
      if (!info.isFile()) return 'missing';
      return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return 'missing';
    }
  }
  // The complete state observed by a lock-free read. Every value here is a
  // durable effect or a process-local recovery signal. A lock-free read may
  // return its derivation only when this observation is identical at the
  // start and at the end, so any append, projection, reservation or
  // resume-binding change between them falls back to the ordinary lock.
  // The cross-process fence is deliberately strict: a busy writer lock
  // (in either process) always falls back, because a recovering writer can
  // make the last committed projection unsafe before its fence is durable.
  async function observeReadState(childId) {
    if (ioRecoveryPending.has(childId)) throw needRepair();
    const recoveryEpoch = ioRecoveryEpoch.get(childId) ?? 0;
    const head = await journal(childId).headCache();
    if (!head) throw needRepair();
    const observation = {
      head: `${head.seq}:${head.hash}:${head.bytes}`,
      projection: await fileIdentity(pointer(childId)),
      contracts: await fileIdentity(contractIndex(childId)),
      pending: (await readPendingMarker(childId)).marker,
      resume: await genesisIdentity(childId),
      recoveryEpoch,
    };
    if (ioRecoveryPending.has(childId) || (ioRecoveryEpoch.get(childId) ?? 0) !== recoveryEpoch) throw needRepair();
    return observation;
  }
  function sameReadObservation(left, right) {
    return left.head === right.head && left.projection === right.projection &&
      left.contracts === right.contracts && left.pending === right.pending &&
      left.resume === right.resume && left.recoveryEpoch === right.recoveryEpoch;
  }
  // The lock-free read used by session-status refreshes. It serves the
  // committed projection and memoized head views only; anything that needs
  // a journal walk or a repair falls back to the ordinary locked read. The
  // fallback keeps writers serialized, so a lock-free read never changes a
  // transactional result, only how soon it answers.
  async function readFastUnlocked(childId, { metadataOnly = false, onReadDone = null } = {}) {
    let before;
    try {
      before = await observeReadState(childId);
      const state = await loadStateFast(childId);
      const head = { seq: state.seq, hash: state.hash };
      const output = await outputView(childId, state, { head, expectedHead: head, allowWalk: true });
      const reconciliation = await reconciliationView(childId, state, { expectedHead: head, allowWalk: true });
      const child = snapshot(countedRecord(state), { includeMessages: !metadataOnly });
      const resumeBinding = await readResumeBinding(childId, { cacheable: true, committedHeadSeq: head.seq });
      const messagePositions = metadataOnly ? undefined : await resolveMessagePositions(childId, state);
      const after = await observeReadState(childId);
      if (!sameReadObservation(before, after)) throw needRepair();
      try { onReadDone?.(); } catch { /* Coalescing coordination is advisory. */ }
      return buildReadPayload(state, { head, child, resumeBinding, output, reconciliation, metadataOnly, messagePositions });
    } catch (error) {
      if (isNeedRepair(error) || error?.code === 'SCOPE_PROOF_CHANGED' || error?.code === 'STORE_BUSY') throw needRepair();
      let after;
      try { after = await observeReadState(childId); }
      catch { throw needRepair(); }
      if (!before || !sameReadObservation(before, after)) throw needRepair();
      throw error;
    }
  }
  async function readFast(args, options = {}) {
    requireId(args?.childId, 'childId');
    try {
      return await withJournalSharedLock(root, () => readFastUnlocked(args.childId, {
        metadataOnly: args?.metadataOnly === true,
        onReadDone: options?.onReadDone,
      }));
    } catch (error) {
      if (error?.code === 'STORE_BUSY' || isNeedRepair(error) ||
          ['ENOENT', 'STORE_CORRUPT', 'INVALID_ROOT', 'UNSUPPORTED_FILESYSTEM'].includes(error?.code)) throw needRepair();
      throw error;
    }
  }
  function successorConsumesSource(state) {
    const failure = state.failure?.diagnostic;
    return !(['failed', 'cancelled'].includes(state.record.status) &&
      state.record.binding === undefined && failure?.reason === 'SESSION_PREFLIGHT_REJECTED' &&
      failure.sessionClosed === true && failure.cleanupComplete === true);
  }
  async function list({ parentTaskId }, { verifyBindingsFresh = false } = {}) {
    if (typeof parentTaskId !== 'string' || !/^[A-Za-z0-9:._-]{1,256}$/.test(parentTaskId)) throw journalError('INVALID_INPUT', 'Invalid parent identity');
    await safeDirectory(recordsDir);
    let index = null;
    if (!verifyBindingsFresh && listParentCache.size) {
      const version = await directoryVersion();
      if (membership && membership.version !== version) membership.discard();
      if (version !== null) index = membership ?? observeMembership(version);
    }
    const names = index?.byParent ? index.byParent.get(parentTaskId) ?? []
      : (await fs.readdir(recordsDir)).filter(name => name.endsWith('.json'));
    const children = [];
    // The panel polls this list every few seconds, so the count of reused
    // summaries says whether the poll reads records or reuses what it derived.
    // The rest of the breakdown says where a slow poll spent its time. The
    // derive time is worker time: the reads run concurrently, so it can be
    // larger than the poll's own wall clock.
    let reused = 0, derived = 0, scanned = 0, skipped = 0, deriveWorkerMs = 0, slowestChildMs = 0, poisoned = 0;
    let next = 0, failed = false, failure;
    async function readChildSummary(name) {
      const id = name.slice(0, -5);
      scanned += 1;
      // Retained sessions in this conversation also have stable owners.
      // Avoid four filesystem round trips per unchanged pointer under the
      // root lock. The journal and genesis checks below still run every poll.
      const owner = listParentCache.get(id);
      if (!verifyBindingsFresh && owner?.parentTaskId === parentTaskId && sameRecord(id, owner.signature))
        return deriveSummary(id, owner.signature);
      // Both the legacy record and the v2 projection put the owner near the
      // start. Read only that header for other tasks; never replay or migrate
      // their histories just to list this task's children. Unknown layouts
      // still go through the normal validation and recovery path.
      const handle = await fs.open(pointer(id), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      let otherParent = false;
      let recordSignature = null;
      let headerParent = null;
      try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile()) throw journalError('STORE_CORRUPT', 'Child record is not a regular file');
        recordSignature = recordSignatureOf(info);
        // An unchanged record keeps its parent. The remembered parent answers
        // the scope question without reading the header and the journal.
        const known = listParentCache.get(id);
        if (known && known.signature === recordSignature && known.parentTaskId !== parentTaskId) {
          skipped += 1;
          return;
        }
        const header = Buffer.alloc(1024);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        const match = /^\{"(?:schema":2,")?childId":"([A-Za-z0-9_-]{1,128})","parentTaskId":"([A-Za-z0-9:._-]{1,256})",/.exec(header.toString('utf8', 0, bytesRead));
        otherParent = match !== null && match[1] === id && match[2] !== parentTaskId;
        if (match !== null && match[1] === id) headerParent = match[2];
      } finally { await handle.close(); }
      if (otherParent) {
        skipped += 1;
        rememberListParent(id, recordSignature, headerParent);
        return;
      }
      return deriveSummary(id, recordSignature);
    }
    async function deriveSummary(id, recordSignature) {
      // Reuse the derived summary while the record, the journal head and the
      // genesis frame are unchanged. A caller that asks for fresh bindings
      // always goes through the journal, so it never reads a cached summary.
      const head = await journal(id).headSignature() ?? '';
      if (head === 'poisoned') poisoned += 1;
      const signature = `${recordSignature}|${head}|${await genesisIdentity(id)}`;
      const cached = verifyBindingsFresh || !head || head === 'poisoned' ? null : listSummaryCache.get(id);
      if (cached && cached.signature === signature) {
        rememberListParent(id, recordSignature, cached.summary.parentTaskId);
        reused += 1;
        children.push(cached.summary);
        return;
      }
      const deriveStartedAt = performance.now();
      const projection = await loadProjection(id);
      // Backfill on detail access. A session-list refresh should not scan
      // every historical journal to populate conversation-only totals.
      const state = projection?.state ?? await loadState(id, { resolvePositions: false, backfillMessageCounts: false });
      if (state.record.parentTaskId === parentTaskId) {
        derived += 1;
        const binding = await readResumeBinding(id, { cacheable: !verifyBindingsFresh,
          committedHeadSeq: projection?.headSeq ?? null });
        const summary = { ...childSummary(countedRecord(state)), ...binding, createdAt: state.createdAt,
          ...(hasDurableResume(state.record, binding) ? { resumed: true } : {}),
          totalMessages: state.totalMessages,
          ...(Number.isSafeInteger(state.hostMessages) ? { hostMessages: state.hostMessages } : {}),
          ...(Number.isSafeInteger(state.agentReplies) ? { agentReplies: state.agentReplies } : {}),
          historyHead: { seq: state.seq, hash: state.hash },
          ...(binding.resumedFromChildId === undefined ? {} : { resumeSuccessorConsumesSource: successorConsumesSource(state) }),
          messageTiming: state.record.messageTiming ?? null, currentPrompt: currentPromptSummary(state),
          ...(state.cleanupReconciliation ? { cleanupReconciliation: { ...state.cleanupReconciliation } } : {}) };
        // Take ownership once so cached projections never alias mutable state.
        const owned = structuredClone(summary);
        if (!verifyBindingsFresh) rememberListSummary(id, signature, owned);
        children.push(owned);
      }
      deriveWorkerMs += performance.now() - deriveStartedAt;
      rememberListParent(id, recordSignature, state.record.parentTaskId);
    }
    function rememberListParent(id, signature, parentTaskId) {
      if (typeof parentTaskId !== 'string') return;
      // Once full, what is remembered stays and a newcomer is read each time. Dropping entries to
      // make room would drop them just before the next scan, in the same order, needs them.
      if (!listParentCache.has(id) && listParentCache.size >= LIST_PARENT_CACHE_LIMIT) return;
      listParentCache.set(id, { signature, parentTaskId });
    }
    // Records that are gone give their places back.
    if (!index?.byParent && listParentCache.size >= LIST_PARENT_CACHE_LIMIT) {
      const present = new Set(names.map(name => name.slice(0, -5)));
      for (const id of listParentCache.keys()) if (!present.has(id)) listParentCache.delete(id);
    }
    // A failed stat goes through the full read, which reports what is wrong.
    function sameRecord(id, signature) {
      try {
        const info = fsSync.lstatSync(pointer(id), { bigint: true });
        return info.isFile() && recordSignatureOf(info) === signature;
      } catch { return false; }
    }
    const pending = [];
    // Long conversations exceed the journal LRU. Avoid reconstructing an
    // evicted journal and displacing another just to check its head. Resident
    // journals still own their poison state and must answer headSignature().
    function unchangedSummary(id, recordSignature, cached) {
      try {
        const head = fsSync.lstatSync(path.join(root, 'history', id, 'head.json'), { bigint: true });
        const genesis = fsSync.lstatSync(genesisFrame(id), { bigint: true });
        if (!head.isFile() || !genesis.isFile()) return false;
        return cached.signature === `${recordSignature}|${recordSignatureOf(head)}|${genesis.dev}:${recordSignatureOf(genesis)}`;
      } catch { return false; }
    }
    let stats = 0, batchStartedAt = 0;
    for (const name of names) {
      const id = name.slice(0, -5), known = listParentCache.get(id);
      const matching = known?.parentTaskId === parentTaskId;
      const cached = matching && index?.byParent && !journals.has(id) && listSummaryCache.get(id);
      if (!known || (matching && !cached)) { pending.push(name); continue; }
      // Yield only between stats, so a list with nothing to stat never does.
      if (stats > 0 && (stats >= LIST_STAT_BATCH || performance.now() - batchStartedAt >= LIST_STAT_BUDGET_MS)) {
        await new Promise(resolve => setImmediate(resolve));
        stats = 0;
      }
      if (stats === 0) batchStartedAt = performance.now();
      stats += 1;
      if (!sameRecord(id, known.signature)) {
        index?.discard();
        pending.push(name);
      } else if (!matching) {
        scanned += 1; skipped += 1;
      } else if (unchangedSummary(id, known.signature, cached)) {
        stats += 2;
        scanned += 1; reused += 1;
        children.push(cached.summary);
      } else pending.push(name);
    }
    // All workers remain inside the root journal lock. On failure, stop
    // scheduling and wait for every in-flight recovery before releasing it.
    async function worker() {
      while (!failed && next < pending.length) {
        const name = pending[next++];
        const startedAt = performance.now();
        try { await readChildSummary(name); }
        catch (error) { if (!failed) { failed = true; failure = error; } }
        const elapsed = performance.now() - startedAt;
        if (elapsed > slowestChildMs) slowestChildMs = elapsed;
      }
    }
    await Promise.all(Array.from({ length: Math.min(LIST_READ_CONCURRENCY, pending.length) }, worker));
    if (failed) {
      index?.discard();
      throw failure;
    }
    if (index && membership === index && !index.byParent) {
      // Publish only a complete, stable scan. Migration can replace pointers
      // under this very lock, and a capped parent cache may omit some owners.
      const groups = new Map();
      for (const name of names) {
        const owner = listParentCache.get(name.slice(0, -5));
        if (!owner) { index.discard(); break; }
        if (!groups.has(owner.parentTaskId)) groups.set(owner.parentTaskId, []);
        groups.get(owner.parentTaskId).push(name);
      }
      if (membership === index) {
        const version = await directoryVersion();
        const history = await historyVersion();
        if (membership === index && index.version === version) {
          index.history = history;
          index.byParent = groups;
          index.members = new Set(names);
        } else index.discard();
      }
    }
    return { children: children.sort((a, b) => a.childId.localeCompare(b.childId)),
      summaryCache: { reused, derived, scanned, skipped, deriveWorkerMs: Math.round(deriveWorkerMs),
        slowestChildMs: Math.round(slowestChildMs), poisoned,
        entries: listSummaryCache.size, serializedBytes: listSummaryBytes } };
  }
  async function verifyResumeClaim(args, priorId) {
      const priorState = await loadState(priorId);
      for (const { childId, head } of args.expectedScopeProofHeads ?? []) {
        const current = childId === priorId ? priorState : await scopeProofHead(childId);
        if (!sameProofHead(current, head))
          throw journalError('SCOPE_PROOF_CHANGED', 'Journal changed before the resume claim');
      }
      const prior = { ...priorState.record,
        ...await readResumeBinding(priorId) };
      if (args.resumedFromChildId != null && prior.retiredResumeAttemptId !== undefined)
        throw journalError('RESUME_PROMPT_FREE_REQUIRED', 'retry the retired attempt on the same child');
      if (args.expectedCurrentCheckoutTarget != null &&
          (prior.targetMode !== 'current-branch' ||
            path.resolve(args.expectedCurrentCheckoutTarget) !== path.resolve(prior.target)))
        throw journalError('RESUME_CHECKOUT_UNAVAILABLE', 'checkout target changed before the resume claim');
      const homeId = prior.sessionHomeChildId ?? prior.resumedFromChildId ?? prior.childId;
      // A retained failed turn keeps the child running with its provider session
      // still bound. The host proves that exact cleanup before it asks for this
      // claim, so the same child may be reopened without replaying a prompt.
      const retainedFailure = args.allowRetainedFailure === true && prior.status === 'running' &&
        priorState.failure?.diagnostic?.sessionRetained === true;
      if (prior.parentTaskId !== args.parentTaskId ||
          (!['succeeded', 'failed', 'cancelled'].includes(prior.status) && !retainedFailure) ||
          args.sessionHomeChildId !== homeId) {
        throw journalError('RESUME_PRIOR_CHANGED', 'the prior session or its durable home changed');
      }
      const reconciliation = await reconciliationView(priorId, priorState, { completeScan: true });
      const output = await outputView(priorId, priorState);
      if (reconciliation.recoveryFence) {
        throw journalError('RESUME_RECONCILIATION_REQUIRED', 'the prior session has an unresolved recovery fence');
      }
      if (reconciliation.outputReconciliation || output?.invalidated === true ||
          output?.invalidationUnverified === true || priorState.failure?.diagnostic?.reason === 'OUTPUT_LATE') {
        throw journalError('RESUME_OUTPUT_RECONCILIATION_REQUIRED', 'the prior session has an unresolved output hold');
      }
      if (args.verifyResumeHome !== undefined) {
        if (typeof args.verifyResumeHome !== 'function' || !await args.verifyResumeHome())
          throw journalError('RESUME_HOME_UNAVAILABLE', 'the original session home changed before the resume claim');
      }
      const siblings = (await list({ parentTaskId: args.parentTaskId }, { verifyBindingsFresh: true })).children;
      for (const sibling of siblings) {
        if (sibling.resumedFromChildId !== priorId) continue;
        const state = await loadState(sibling.childId);
        if (successorConsumesSource(state)) {
          throw journalError('RESUME_ALREADY_CONSUMED',
            'the prior session already has a successor; continue from that child');
        }
      }
      assertSessionHomeAvailable(siblings, homeId, prior.childId);
  }
  async function create(args) {
    // Preserve the old successor API for existing records; new resume calls
    // claim the existing record under the same cross-process journal lock.
    if (args?.resumedFromChildId != null) {
      await verifyResumeClaim(args, args.resumedFromChildId);
    }
    const created = await legacy.create(args);
    await initializePendingOutputIndex(created.childId);
    return created;
  }

  function initializePendingOutputIndex(childId) {
    return publishFile(pendingIndex(childId), JSON.stringify({ schema: 1, childId, seq: null, evidenceId: null }));
  }
  function assertSessionHomeAvailable(siblings, homeChildId, sourceChildId) {
    if (nativeSessionHomeInUse(siblings, homeChildId, sourceChildId))
      throw journalError('RESUME_HOME_IN_USE', 'the durable session home is still in use');
  }

  async function claimNativeBranch({ sourceChildId, expectedSourceHead, sourceSessionId, verifyResumeHome, ...args }) {
    const state = await loadState(sourceChildId);
    const source = { ...state.record, ...await readResumeBinding(sourceChildId) };
    const home = recordedSessionHome(source);
    if (!sameProofHead(state, expectedSourceHead) || source.parentTaskId !== args.parentTaskId ||
        source.agentKind !== args.agentKind || !['succeeded', 'failed', 'cancelled'].includes(source.status) ||
        source.targetMode !== 'read-only' || args.targetMode !== source.targetMode ||
        source.accessMode === 'trusted-full-host' || args.accessMode !== source.accessMode ||
        args.target !== source.target || args.projectRoot !== source.projectRoot ||
        args.runtimeRevision !== source.runtimeRevision || args.modelId !== source.modelId ||
        args.effortId !== source.effortId || !sourceSessionId || sourceSessionId !== source.binding?.sessionId ||
        home.sessionHomeChildId === null || home.sessionHomeChildId !== args.sessionHomeChildId ||
        home.sessionHomeIdentity === null) {
      throw journalError('RESUME_PRIOR_CHANGED', 'the native branch source or its recorded home changed');
    }
    const reconciliation = await reconciliationView(sourceChildId, state);
    if (reconciliation.recoveryFence || reconciliation.outputReconciliation)
      throw journalError('RESUME_PRIOR_CHANGED', 'the native branch source requires reconciliation');
    if (typeof verifyResumeHome !== 'function' || !await verifyResumeHome())
      throw journalError('RESUME_HOME_UNAVAILABLE', 'the native branch home changed before allocation');
    const siblings = (await list({ parentTaskId: args.parentTaskId }, { verifyBindingsFresh: true })).children;
    assertSessionHomeAvailable(siblings, home.sessionHomeChildId, sourceChildId);
    // Allocate the preassigned starting row under the same root lock as
    // claimResume. After save(), an index failure cannot release this home.
    requireId(args.reservedChildId, 'native branch child');
    const created = await legacy.create(args);
    try {
      await fault?.('native-branch-pending-index-before-publish');
      await initializePendingOutputIndex(args.reservedChildId);
      return created;
    } catch {
      // The saved row reserves the home even if the fencing write also fails.
      await api.fenceInProcessReconciliation({ childId: args.reservedChildId }).catch(() => {});
      throw Object.assign(journalError('NATIVE_BRANCH_ALLOCATION_HELD',
        'The allocated native branch could not be indexed'), { childId: args.reservedChildId });
    }
  }

  async function claimResume(args) {
    await verifyResumeClaim(args, args.childId);
    if (args.autoBoundResume !== undefined) {
      const current = await loadState(args.childId);
      if (!sameProofHead(current, args.autoBoundResume.head))
        throw journalError('RESUME_PRIOR_CHANGED', 'Bound-exceeded failure changed before the automatic claim');
    }
    // The v2 journal is the authority for the retained-failure proof; the
    // legacy compatibility record does not necessarily carry it. Pass the
    // already-verified fact through instead of re-deriving it there.
    let retainedFailureProven = false;
    if (args?.allowRetainedFailure === true) {
      try { retainedFailureProven = (await loadState(args.childId)).failure?.diagnostic?.sessionRetained === true; }
      catch { retainedFailureProven = false; }
    }
    return legacy.claimResume({ ...args, retainedFailureProven });
  }
  async function verifyResumeAttemptFenceLocked(state, attemptId, { allowPromptFailureEvidence = false } = {}) {
    const childId = state?.record?.childId;
    if (!childId || state.record.resumeState?.phase !== 'starting' ||
        state.record.resumeState.attemptId !== attemptId) {
      return { ok: false, reason: 'no-active-attempt', hasFence: false, priorBindingClosedBeforeClaim: false };
    }
    const reconciliation = await reconciliationView(childId, state);
    const output = await outputView(childId, state);
    if (reconciliation.outputReconciliation || output?.invalidated === true ||
        output?.invalidationUnverified === true ||
        state.failure?.diagnostic?.outputInvalidated === true ||
        state.failure?.diagnostic?.reason === 'OUTPUT_LATE') {
      return { ok: false, reason: 'output-hold', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
    }
    if (!allowPromptFailureEvidence && state.record.resumeState.promptFree !== true) {
      return { ok: false, reason: 'attempt-contained-prompt', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
    }
    const postClaimReversed = [];
    let claimFrame = null;
    let beforeSeq = state.seq + 1;
    let scanExhausted = false;
    for (let pageNumber = 0; pageNumber < MAX_OUTPUT_LOOKBACK_PAGES; pageNumber++) {
      let page;
      try { page = await journal(childId).readPage({ beforeSeq }); }
      catch (error) {
        if (error?.code === 'PAGE_TOO_SMALL') { scanExhausted = true; break; }
        throw error;
      }
      for (const frame of [...page.entries].reverse()) {
        const body = frame.body;
        if (body.kind === 'record' &&
            body.meta?.resumeState?.attemptId === attemptId &&
            body.meta?.resumeState?.phase === 'starting' &&
            body.meta?.resumeState?.contactPossible === false) {
          claimFrame = frame;
          break;
        }
        postClaimReversed.push(frame);
      }
      if (claimFrame || page.nextBeforeSeq === null) break;
      beforeSeq = page.nextBeforeSeq;
    }
    if (!claimFrame || scanExhausted) {
      return { ok: false, reason: 'claim-frame-unverified', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
    }
    const postClaimFrames = postClaimReversed.reverse();
    const claimedBinding = claimFrame.body.meta.binding;
    let sawRefusal = false;
    let sawStartupFailureActivity = false;
    let sawStartupFailure = false;
    let sawStartupFailureProgress = false;
    let sawInProcessFence = false;
    let sawScopeCleanupFence = false;
    let postClaimTransportEmpty = false;
    let neverLaunchedReceipt = false;
    let mutatedAfterRefusalWithoutRecon = false;
    for (const frame of postClaimFrames) {
      const body = frame.body;
      if (body.kind === 'cleanup-proof' && body.reason === 'resume-never-launched' &&
          body.attemptId === attemptId && claimedBinding?.sessionId && claimedBinding.connectionId &&
          body.binding?.sessionId === claimedBinding.sessionId &&
          body.binding?.connectionId === claimedBinding.connectionId) {
        neverLaunchedReceipt = true;
        continue;
      }
      if (body.kind === 'cleanup-proof' && body.transportEmpty === true &&
          ['desktop-shutdown', 'owner-cancel-reconciliation', 'resume-attempt-cleanup'].includes(body.reason) &&
          body.attemptId === attemptId && claimedBinding?.sessionId && claimedBinding.connectionId &&
          body.binding?.sessionId === claimedBinding.sessionId &&
          body.binding?.connectionId === claimedBinding.connectionId) {
        postClaimTransportEmpty = true;
        continue;
      }
      if (body.kind === 'chunk' || body.kind === 'output-pending' || body.kind === 'turn-final' ||
          body.kind === 'dispatch-operation' || body.kind === 'migration-activity') {
        return { ok: false, reason: 'post-claim-execution', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
      }
      if (body.kind === 'turn-failure') {
        if (!allowPromptFailureEvidence || state.record.resumeState?.promptFree !== false ||
            body.outputInvalidated === true || body.diagnostic?.reason === 'OUTPUT_LATE' ||
            body.promptMessageId !== state.record.resumeState?.promptMessageId || body.jobId !== null) {
          return { ok: false, reason: 'post-claim-failure', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
        }
        sawStartupFailure = true;
        continue;
      }
      if (body.kind === 'resume-refusal') {
        if (body.attemptId !== attemptId) {
          return { ok: false, reason: 'foreign-refusal', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
        }
        sawRefusal = true;
        continue;
      }
      if (body.kind !== 'record') continue;
      if (JSON.stringify(body.meta?.binding) !== JSON.stringify(claimedBinding)) {
        return { ok: false, reason: 'post-claim-binding-changed', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
      }
      const [activity] = body.activity ?? [];
      const exactStartupFailureActivity = allowPromptFailureEvidence &&
        state.record.resumeState?.promptFree === false && !sawStartupFailureActivity &&
        body.activity?.length === 1 && activity?.stage === 'failed-unconfirmed' &&
        activity.messageId === state.record.resumeState.promptMessageId;
      if ((body.messages?.length ?? 0) > 0 ||
          ((body.activity?.length ?? 0) > 0 && !exactStartupFailureActivity) ||
          body.outputReconciliation !== undefined) {
        return { ok: false, reason: 'post-claim-activity', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
      }
      if (exactStartupFailureActivity) sawStartupFailureActivity = true;
      if (body.meta?.resumeState?.attemptId !== attemptId || body.meta?.resumeState?.phase !== 'starting') {
        return { ok: false, reason: 'post-claim-state-changed', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
      }
      if (body.recoveryFence) {
        if (Object.hasOwn(body.recoveryFence, 'scopeOperation') ||
            !['IN_PROCESS_RECONCILIATION', 'TRUSTED_HOST_SCOPE_CLEANUP'].includes(body.recoveryFence.reason)) {
          return { ok: false, reason: 'other-recovery-fence', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
        }
        if (body.recoveryFence.reason === 'IN_PROCESS_RECONCILIATION') sawInProcessFence = true;
        if (body.recoveryFence.reason === 'TRUSTED_HOST_SCOPE_CLEANUP') sawScopeCleanupFence = true;
      }
      if (body.meta?.status === 'reconciliation-required' &&
          body.meta.progress?.title === RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED && sawInProcessFence)
        sawStartupFailureProgress = true;
      if (sawRefusal && body.meta?.status !== 'reconciliation-required') {
        mutatedAfterRefusalWithoutRecon = true;
      }
    }
    if (sawStartupFailureActivity && !sawStartupFailure) {
      return { ok: false, reason: 'post-claim-activity', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
    }
    if (mutatedAfterRefusalWithoutRecon) {
      return { ok: false, reason: 'post-refusal-mutation', hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
    }
    const fence = reconciliation.recoveryFence ?? null;
    // A restart can overwrite an attempt's startup failure progress. Its
    // generic progress is insufficient on its own: require exact attempt
    // drainage instead of allowing a historical unbound scope receipt.
    const restartFence = fence !== null && state.record.progress?.title === RECONCILIATION_PROGRESS.APP_RESTARTED;
    // Older writer cleanup could replace the startup failure's progress with
    // a generic fence after the attempt stopped. Require the exact scope
    // generation even when the original failure is still proven by the journal.
    const verifiedStartupFence = Boolean(sawStartupFailureProgress &&
      state.record.accessMode === 'trusted-full-host' && state.record.targetMode === 'isolated-worktree' &&
      state.record.resumeState.automaticBoundResume === true &&
      state.record.progress?.title === RECONCILIATION_PROGRESS.UNCLASSIFIED_RECONCILIATION);
    if (fence) {
      if (Object.hasOwn(fence, 'scopeOperation')) {
        return { ok: false, reason: 'other-recovery-fence', hasFence: true, priorBindingClosedBeforeClaim: false };
      }
      if (fence.reason === 'IN_PROCESS_RECONCILIATION') {
        // Shutdown can replace the title; the exact attempt's receipt outlives it.
        const allowCreateFailed = verifiedStartupFence || (allowPromptFailureEvidence && neverLaunchedReceipt) ||
          state.record.progress?.title === RECONCILIATION_PROGRESS.SESSION_CREATE_FAILED ||
          (allowPromptFailureEvidence && state.record.resumeState?.promptFree !== true &&
            state.record.progress?.title !== RECONCILIATION_PROGRESS.APP_RESTARTED);
        if (state.record.status !== 'reconciliation-required' || (!allowCreateFailed && !restartFence)) {
          return { ok: false, reason: 'other-recovery-fence', hasFence: true, priorBindingClosedBeforeClaim: false };
        }
      } else if (fence.reason === 'TRUSTED_HOST_SCOPE_CLEANUP') {
        if (state.record.status !== 'reconciliation-required') {
          return { ok: false, reason: 'other-recovery-fence', hasFence: true, priorBindingClosedBeforeClaim: false };
        }
      } else {
        return { ok: false, reason: 'other-recovery-fence', hasFence: true, priorBindingClosedBeforeClaim: false };
      }
    } else if (sawInProcessFence || sawScopeCleanupFence) {
      return { ok: false, reason: 'other-recovery-fence', hasFence: true, priorBindingClosedBeforeClaim: false };
    }
    let priorBindingClosedBeforeClaim = ['succeeded', 'cancelled'].includes(state.record.resumeState.previousStatus);
    if (!priorBindingClosedBeforeClaim && claimFrame.seq > 1) {
      let preBeforeSeq = claimFrame.seq;
      const bindingSessionId = state.record.binding?.sessionId ?? null;
      const bindingConnectionId = state.record.binding?.connectionId ?? null;
      for (let pageNumber = 0; pageNumber < 8 && !priorBindingClosedBeforeClaim; pageNumber++) {
        let prePage;
        try { prePage = await journal(childId).readPage({ beforeSeq: preBeforeSeq }); }
        catch { break; }
        for (const frame of [...prePage.entries].reverse()) {
          const body = frame.body;
          if (body.kind === 'record' && (body.hostScopeRecovery || body.drainedFailureSettlement)) {
            priorBindingClosedBeforeClaim = true;
            break;
          }
          if (body.kind === 'cleanup-proof' && body.transportEmpty === true &&
              bindingSessionId && bindingConnectionId &&
              body.binding?.sessionId === bindingSessionId &&
              body.binding?.connectionId === bindingConnectionId) {
            priorBindingClosedBeforeClaim = true;
            break;
          }
          if (body.kind === 'turn-final') {
            break;
          }
          if (body.kind === 'turn-failure') {
            if (state.record.resumeState.previousStatus === 'failed' &&
                body.diagnostic?.sessionClosed === true && body.diagnostic?.cleanupComplete === true &&
                body.diagnostic?.sessionRetained !== true && body.diagnostic?.outputInvalidated !== true) {
              priorBindingClosedBeforeClaim = true;
            }
            break;
          }
          if (body.kind === 'record') {
            if (bindingSessionId && bindingConnectionId &&
                (body.meta?.binding?.sessionId !== bindingSessionId ||
                  body.meta?.binding?.connectionId !== bindingConnectionId)) {
              break;
            }
            if ((body.messages ?? []).some(m => m?.actor !== 'agent') ||
                (body.activity ?? []).some(a => a?.stage &&
                  !['failed-unconfirmed', 'failed-after-response', 'steered'].includes(a.stage))) {
              break;
            }
          }
        }
        if (prePage.nextBeforeSeq === null) break;
        preBeforeSeq = prePage.nextBeforeSeq;
      }
    }
    return {
      ok: true,
      hasFence: Boolean(fence),
      priorBindingClosedBeforeClaim,
      postClaimTransportEmpty,
      neverLaunchedReceipt,
      requiresExactResumeDrain: restartFence || verifiedStartupFence,
      verifiedStartupFence,
      promptFree: state.record.resumeState?.promptFree === true,
    };
  }
  async function verifyResumeRestore(state, args) {
    if (!args.expectedHistoryHead || state.seq !== args.expectedHistoryHead.seq || state.hash !== args.expectedHistoryHead.hash)
      throw journalError('CONFLICT', 'the interrupted resume journal changed');
    const reconciliation = await reconciliationView(args.childId, state);
    const output = await outputView(args.childId, state);
    if (reconciliation.recoveryFence || reconciliation.outputReconciliation ||
        output?.invalidated === true || output?.invalidationUnverified === true ||
        state.failure?.diagnostic?.outputInvalidated === true || state.failure?.diagnostic?.reason === 'OUTPUT_LATE')
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'the interrupted resume has unresolved evidence');
  }
  function contactedReadOnlyClaim(record, attemptId) {
    const claim = record.resumeState;
    return record.status === 'starting' && record.targetMode === 'read-only' &&
      claim?.phase === 'starting' && claim.attemptId === attemptId &&
      claim.contactPossible === true && claim.promptFree === true;
  }
  async function readDrainedResumeRefusal({ childId, attemptId, expectedHistoryHead }) {
    const state = await loadState(childId);
    if (!contactedReadOnlyClaim(state.record, attemptId)) return null;
    await verifyResumeRestore(state, { childId, expectedHistoryHead });
    const body = (await journal(childId).readEntry(state.seq)).body;
    const bindingDigest = trustedHostBindingDigest(state.record.binding);
    if (body.kind !== 'resume-refusal' || body.schema !== 1 || body.attemptId !== attemptId ||
        bindingDigest === null || body.bindingDigest !== bindingDigest ||
        !Number.isSafeInteger(body.remoteCode)) return null;
    if (state.record.accessMode === 'trusted-full-host'
      ? body.remoteCode !== -32600 || !/^[a-f0-9]{64}$/u.test(body.scopeDigest ?? '')
      : body.scopeDigest !== null) return null;
    return { scopeDigest: body.scopeDigest, remoteCode: body.remoteCode };
  }
  async function recordDrainedResumeRefusal(args) {
    const { childId, attemptId, error, scopeProof = null } = args;
    const state = await loadState(childId);
    await verifyResumeRestore(state, args);
    if (!contactedReadOnlyClaim(state.record, attemptId))
      throw journalError('CONFLICT', 'the rejected resume claim changed');
    const bindingDigest = trustedHostBindingDigest(state.record.binding);
    const scopeDigest = trustedHostUnboundScopeDigest(scopeProof, childId);
    const scoped = state.record.accessMode === 'trusted-full-host';
    if (bindingDigest === null || (scoped
      ? scopeDigest === null || trustedHostUnboundScopeDigest(codexResumeScope(error), childId) !== scopeDigest
      : scopeProof !== null || !isDrainedResumeRefusal(error)))
      throw journalError('INVALID_INPUT', 'the exact drained refusal is unavailable');
    // A receipt is consumable only at the journal head. Any subsequent child
    // mutation requires reconciliation instead of borrowing this evidence.
    const payload = { kind: 'resume-refusal', schema: 1, attemptId, bindingDigest, scopeDigest,
      remoteCode: error.failure.remoteCode };
    const ack = await journal(childId).append(payload);
    forget(childId);
    return ack;
  }
  async function restorePrelaunchResume(args) {
    const state = await loadState(args.childId);
    if (!args.expectedHistoryHead || state.seq !== args.expectedHistoryHead.seq || state.hash !== args.expectedHistoryHead.hash)
      throw journalError('CONFLICT', 'the interrupted resume journal changed');
    const reconciliation = await reconciliationView(args.childId, state);
    const output = await outputView(args.childId, state);
    if (reconciliation.outputReconciliation ||
        output?.invalidated === true || output?.invalidationUnverified === true ||
        state.failure?.diagnostic?.outputInvalidated === true || state.failure?.diagnostic?.reason === 'OUTPUT_LATE')
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'the interrupted resume has unresolved evidence');
    const quiescentRequested = args.resumeDrainProof != null || args.confinedResumeDrainVerified === true;
    const fenceCheck = quiescentRequested && state.record.resumeState?.phase === 'starting' &&
        state.record.resumeState.attemptId === args.attemptId
      ? await verifyResumeAttemptFenceLocked(state, args.attemptId)
      : { ok: !reconciliation.recoveryFence, hasFence: Boolean(reconciliation.recoveryFence), priorBindingClosedBeforeClaim: false };
    if (quiescentRequested && !fenceCheck.ok || reconciliation.recoveryFence && !quiescentRequested)
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'the interrupted resume has unresolved evidence');
    if (args.resumeDrainProof != null) {
      const record = state.record;
      const claim = record.resumeState;
      const scopeOk = trustedHostScopeProvesResumeDrain(args.resumeDrainProof, args.childId, args.attemptId, record.binding) ||
        (args.allowHistoricalScopeDrain === true && fenceCheck.requiresExactResumeDrain !== true &&
          trustedHostScopeProvesHistoricalResumeDrain(args.resumeDrainProof, args.childId, args.attemptId, record.binding,
            { priorBindingClosedBeforeClaim: fenceCheck.priorBindingClosedBeforeClaim, sameBoot: args.sameBoot ?? null }));
      const scopeDigest = trustedHostUnboundScopeDigest(args.resumeDrainProof, args.childId);
      if (record.accessMode !== 'trusted-full-host' ||
          !isResumeClaimAwaitingRetirement(record, { allowAttemptFailure: fenceCheck.hasFence,
            verifiedStartupFence: fenceCheck.verifiedStartupFence }) ||
          claim.attemptId !== args.attemptId ||
          claim.promptFree !== true || (claim.contactPossible !== true && !fenceCheck.hasFence) ||
          !scopeOk || scopeDigest === null ||
          typeof args.verifyQuiescentResume !== 'function')
        throw journalError('RESUME_RECONCILIATION_REQUIRED', 'the interrupted launch and saved binding are not proven drained');
      return legacy.restorePrelaunchResume({
        ...args,
        allowAttemptFailure: fenceCheck.hasFence,
        verifiedStartupFence: fenceCheck.verifiedStartupFence,
        ...(['succeeded', 'failed', 'cancelled'].includes(claim.previousStatus) || fenceCheck.hasFence
          ? { resumeAttemptRetirement: { schema: 1, attemptId: args.attemptId, scopeDigest } } : {}),
      });
    }
    if (args.confinedResumeDrainVerified === true) {
      const record = state.record;
      const claim = record.resumeState;
      if (record.accessMode === 'trusted-full-host' ||
          !isResumeClaimAwaitingRetirement(record, { allowAttemptFailure: fenceCheck.hasFence }) ||
          claim.attemptId !== args.attemptId ||
          claim.promptFree !== true || (claim.contactPossible !== true && !fenceCheck.hasFence) ||
          fenceCheck.priorBindingClosedBeforeClaim !== true ||
          (claim.contactPossible === true && fenceCheck.postClaimTransportEmpty !== true) ||
          typeof args.verifyQuiescentResume !== 'function')
        throw journalError('RESUME_RECONCILIATION_REQUIRED', 'the confined interrupted launch is not proven drained');
      return legacy.restorePrelaunchResume({
        ...args,
        allowAttemptFailure: fenceCheck.hasFence,
        ...(fenceCheck.hasFence ? { resumeAttemptRetirement: { schema: 1, attemptId: args.attemptId, scopeDigest: 'confined-drained' } } : {}),
      });
    }
    if (state.record.resumeState?.contactPossible === true &&
        !await readDrainedResumeRefusal(args))
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'the contacted resume has no exact drained refusal');
    return legacy.restorePrelaunchResume({ ...args, verifyQuiescentResume: undefined });
  }
  // Peek never enters journal recovery, migrates a record, or publishes a
  // projection. Its cache is populated only by ordinary host operations.
  function peekCached({ childId } = {}) {
    requireId(childId, 'childId');
    const state = cache.get(childId);
    if (!state?.record) throw journalError('PEEK_NOT_CACHED', 'The child snapshot is not cached in this host');
    const output = pendingOutputView(state) ?? publicOutput(state.output);
    return { child: { ...snapshot(countedRecord(state)), totalMessages: state.totalMessages,
      ...(Number.isSafeInteger(state.hostMessages) ? { hostMessages: state.hostMessages } : {}),
      ...(Number.isSafeInteger(state.agentReplies) ? { agentReplies: state.agentReplies } : {}),
      totalActivity: state.totalActivity, historyHead: { seq: state.seq, hash: state.hash },
      ...(output ? { durableOutput: structuredClone(output) } : {}),
      ...(state.failure ? { lastFailure: structuredClone(state.failure) } : {}),
      ...(state.outputReconciliation ? { outputReconciliation: structuredClone(state.outputReconciliation) } : {}),
      ...(state.recoveryFence ? { recoveryFence: structuredClone(state.recoveryFence) } : {}) } };
  }
  // Overlapping reads for one parent can share one locked snapshot. This
  // prevents multiple panels from filling the writer queue with identical polls.
  const pendingLists = new Map();
  function listShared(args, options = {}) {
    const parentTaskId = args?.parentTaskId;
    if (typeof parentTaskId !== 'string' || !/^[A-Za-z0-9:._-]{1,256}$/.test(parentTaskId))
      return Promise.reject(journalError('INVALID_INPUT', 'Invalid parent identity'));
    // A nested reader must not join a list queued behind its own held lock.
    if (journalLockHeldInContext(root)) return withJournalLock(root, () => list({ parentTaskId }),
      { onTiming: options?.onLockTiming, label: 'list' }).then(value => structuredClone(value));
    const allowStale = options?.allowStale === true;
    const pendingKey = `${parentTaskId}\u0000${allowStale ? 'stale' : 'fresh'}`;
    let entry = pendingLists.get(pendingKey);
    // Do not join a snapshot after its read finished: another process may
    // commit a write as the old lock is being released.
    if (entry?.accepting === false) entry = undefined;
    const coalesced = entry !== undefined;
    if (!entry) {
      entry = { timing: null, promise: null, accepting: true };
      const current = entry;
      const work = lockedList({ parentTaskId }, {
        allowStale,
        onReadDone: () => { current.accepting = false; },
        onLockTiming: timing => { current.timing = timing; },
      });
      current.promise = work.finally(() => {
        if (pendingLists.get(pendingKey) === current) pendingLists.delete(pendingKey);
      });
      pendingLists.set(pendingKey, current);
    }
    const notify = () => {
      if (typeof options?.onLockTiming !== 'function' || entry.timing === null) return;
      try { options.onLockTiming({ ...entry.timing, coalesced }); } catch { /* Diagnostics are advisory. */ }
    };
    return entry.promise.then(value => { notify(); return structuredClone(value); },
      error => { notify(); throw error; });
  }
  const readOp = locked(read);
  async function readApi(args) {
    if (args.resumeParentTaskId !== undefined || journalLockHeldInContext(root)) return readOp(args);
    try { return await readFast(args); }
    catch (error) { if (!isNeedRepair(error)) throw error; return readOp(args); }
  }
  // A warm projection can use a verified shared lease. If that proof is
  // unavailable, or the projection needs repair, use the bounded writer-lock
  // path. Contention on that path can return a typed busy result. Overlapping
  // compatible snapshot reads coalesce until the holder finishes its read.
  const SNAPSHOT_LOCK_WAIT_MS = 2000;
  const pendingSnapshots = new Map();
  function stripChildMessages(value) {
    if (!value?.child) return structuredClone(value);
    const { messages: _messages, activity: _activity, ...metaChild } = value.child;
    return { child: structuredClone(metaChild) };
  }
  async function executeReadSnapshot(childId, { waitMs, metadataOnly, onReadDone }) {
    try {
      return await readFast({ childId, metadataOnly }, { onReadDone });
    } catch (error) {
      if (!isNeedRepair(error)) throw error;
      return withJournalLock(root, async () => {
        try { return await read({ childId, metadataOnly }); }
        finally { try { onReadDone?.(); } catch { /* Coalescing coordination is advisory. */ } }
      }, { waitMs, label: metadataOnly ? 'readMetadata' : 'readSnapshot', onTiming: recordLockHold });
    }
  }
  async function readSnapshotApi(args) {
    requireId(args?.childId, 'childId');
    const childId = args.childId;
    const metadataOnly = args?.metadataOnly === true;
    const waitMs = Number.isFinite(args?.waitMs) && args.waitMs >= 0 ? args.waitMs : SNAPSHOT_LOCK_WAIT_MS;
    if (journalLockHeldInContext(root)) {
      return withJournalLock(root, () => read({ childId, metadataOnly }),
        { waitMs, label: metadataOnly ? 'readMetadata' : 'readSnapshot', onTiming: recordLockHold });
    }
    if (journalSharedLockHeldInContext(root)) {
      return executeReadSnapshot(childId, { waitMs, metadataOnly, onReadDone: null });
    }
    const ownKey = `${childId}\u0000${waitMs}\u0000${metadataOnly ? 'meta' : 'full'}`;
    let entry = pendingSnapshots.get(ownKey);
    if (entry?.accepting === false) entry = undefined;
    if (!entry && metadataOnly) {
      const fullKey = `${childId}\u0000${waitMs}\u0000full`;
      const fullEntry = pendingSnapshots.get(fullKey);
      if (fullEntry && fullEntry.accepting !== false) entry = fullEntry;
    }
    if (!entry) {
      entry = { metadataOnly, accepting: true, claimedOriginal: false, promise: null };
      const current = entry;
      const work = executeReadSnapshot(childId, {
        waitMs,
        metadataOnly,
        onReadDone: () => { current.accepting = false; },
      });
      current.promise = work.finally(() => {
        if (pendingSnapshots.get(ownKey) === current) pendingSnapshots.delete(ownKey);
      });
      pendingSnapshots.set(ownKey, current);
    }
    const result = await entry.promise;
    if (metadataOnly && entry.metadataOnly !== true) {
      return stripChildMessages(result);
    }
    if (!entry.claimedOriginal) {
      entry.claimedOriginal = true;
      return detachSnapshotEnvelope(result);
    }
    return structuredClone(result);
  }
  // Host proof says the adapter was never invoked; the journal must agree that
  // nothing but claim bookkeeping followed this exact attempt's claim.
  async function cancelUninvokedResume(args) {
    const state = await loadState(args.childId);
    if (!args.expectedHistoryHead || state.seq !== args.expectedHistoryHead.seq || state.hash !== args.expectedHistoryHead.hash)
      throw journalError('CONFLICT', 'the cancelled resume journal changed');
    const fenceCheck = await verifyResumeAttemptFenceLocked(state, args.attemptId);
    if (!fenceCheck.ok || fenceCheck.hasFence)
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'the cancelled resume has unresolved evidence');
    return legacy.cancelUninvokedResume(args);
  }
  const api = { create: locked(create), claimNativeBranch: locked(claimNativeBranch),
    claimResume: locked(claimResume),
    reconstructMissingWorktree: locked(async args => {
      const state = await loadState(args.childId);
      await verifyResumeRestore(state, args);
      await verifyResumeClaim(args, args.childId);
      return legacy.reconstructMissingWorktree(args);
    }),
    restorePrelaunchResume: locked(restorePrelaunchResume),
    cancelUninvokedResume: locked(cancelUninvokedResume),
    readDrainedResumeRefusal: locked(readDrainedResumeRefusal),
    recordDrainedResumeRefusal: locked(recordDrainedResumeRefusal),
    appendMessage: locked(appendMessage), read: readApi, readSnapshot: readSnapshotApi,
    readMetadata: (args) => readSnapshotApi({ ...args, metadataOnly: true }),
    peekCached, list: listShared };
  api.resumeClaimsAtomic = true;
  api.supportsAtomicResumeRebaseline = true;
  const sameScopeOperation = (record, reference) => reference != null &&
    ['intentId', 'operationId', 'promptMessageId', 'requestDigest'].every(field =>
      typeof reference[field] === 'string' && reference[field] === record?.[field]);
  const CUSTODY_HOLD_STATUSES = ['running', 'succeeded', 'failed'];
  function validScopeCustodyHold(hold) {
    return hold != null && typeof hold === 'object' &&
      Object.keys(hold).sort().join(',') === 'ownerEpoch,previousStatus,schema,scopeDigest' && hold.schema === 1 &&
      Number.isSafeInteger(hold.ownerEpoch) && hold.ownerEpoch >= 1 &&
      /^[a-f0-9]{64}$/u.test(hold.scopeDigest ?? '') && CUSTODY_HOLD_STATUSES.includes(hold.previousStatus);
  }
  function validScopeOperation(reference) {
    return reference != null && typeof reference === 'object' && !Array.isArray(reference) &&
      Object.keys(reference).length === 4 && sameScopeOperation(reference, reference) &&
      /^[a-f0-9]{64}$/u.test(reference.requestDigest);
  }

  const scopeProofLease = operation => withJournalLock(root, operation,
    { label: 'scope-proof', onTiming: recordLockHold });

  async function scopeProofHead(childId) {
    const log = journal(childId);
    const head = await log.headCache();
    if (!head || (await log.readCommitted(head.seq, head.seq)).hash !== head.hash)
      throw journalError('SCOPE_PROOF_CHANGED', 'Journal head is unavailable for scope verification');
    return { seq: head.seq, hash: head.hash };
  }
  const sameProofHead = (left, right) => left?.seq === right?.seq && left?.hash === right?.hash;
  const scopeProofHeadMatches = ({ childId, head }) => scopeProofLease(async () =>
    head != null && sameProofHead(await scopeProofHead(childId), head));
  api.readScopeProofHead = ({ childId }) => scopeProofLease(() => scopeProofHead(childId));
  api.scopeProofHeadMatches = scopeProofHeadMatches;

  function scopeProofSnapshot(childId) {
    return scopeProofLease(async () => {
      const head = await scopeProofHead(childId);
      const genesis = await journal(childId).readGenesis(head.seq);
      if (genesis.body.kind !== 'record' || genesis.body.meta?.childId !== childId)
        throw journalError('STORE_CORRUPT', 'Scope proof journal identity mismatch');
      return { head, record: genesis.body.meta };
    });
  }

  // Each page has its own lease and stays pinned to the same committed head.
  // Inspect frames outside the lease and verify the link across pages.
  async function* scopeProofFrames(childId, { head }) {
    const log = journal(childId);
    let beforeSeq, expectedSeq = head.seq, expectedHash = head.hash;
    do {
      const page = await scopeProofLease(async () => {
        try { return await log.readPage({ beforeSeq, expectedHead: head }); }
        catch (error) {
          if (error.code !== 'PAGE_TOO_SMALL') throw error;
          // A valid frame can exceed the page byte cap. Its own frame cap
          // still bounds the single-frame lease.
          if (!sameProofHead(await scopeProofHead(childId), head))
            throw journalError('SCOPE_PROOF_CHANGED', 'Journal changed during scope verification');
          return { entries: [await log.readCommitted(expectedSeq, head.seq)],
            nextBeforeSeq: expectedSeq > 1 ? expectedSeq : null };
        }
      });
      await fault?.('scope-proof-page-read');
      if (!page.entries.length) throw journalError('STORE_CORRUPT', 'Scope proof journal page is empty');
      for (let index = page.entries.length - 1; index >= 0; index--) {
        const frame = page.entries[index];
        if (frame.seq !== expectedSeq || frame.hash !== expectedHash)
          throw journalError('STORE_CORRUPT', 'Scope proof journal pages do not join');
        expectedSeq--;
        expectedHash = frame.prev;
        yield frame;
      }
      beforeSeq = page.nextBeforeSeq;
      if (beforeSeq !== (expectedSeq > 0 ? expectedSeq + 1 : null))
        throw journalError('STORE_CORRUPT', 'Scope proof journal cursor did not advance');
      // Give queued writers an opportunity to acquire their own lease.
      if (beforeSeq !== null) await new Promise(resolve => setImmediate(resolve));
    } while (beforeSeq !== null);
  }

  // A verified journal can prove a historical publication for the exact
  // operation. Isolated writes also require their own target-binding frame.
  api.readScopePublicationEvidence = async ({ childId, parentTaskId, scopeOperation, scopeDigest,
    mode = 'isolated-worktree', delivery, inputsDigest = null, legacyBinding, allowCustodyHold = false }) => {
    const state = await scopeProofSnapshot(childId);
    if (state.record.parentTaskId !== parentTaskId || state.record.targetMode !== mode ||
        !validScopeOperation(scopeOperation) || !['isolated-worktree', 'current-branch'].includes(mode) ||
        !['local-write-complete', 'response-observed'].includes(delivery)) return null;
    const related = body => body != null &&
      (body.operationId === scopeOperation.operationId || body.intentId === scopeOperation.intentId);
    let operationEvidence, targetBindingEvidence, earliestOperationSeq;
    let latestTargetBindingSeq = 0, targetBindingCustody = null;
    let exactFence = false, unboundFenceSeq = 0, invalidBinding = false;
    let custodyReleases = 0, custodyHold = null;
    let sawInvocation = false, inLegacyInterval = false, legacyFrame, legacyBindingCount = 0;
    for await (const { seq, hash, body } of scopeProofFrames(childId, state)) {
      if (body.kind === 'dispatch-operation') {
        if (!related(body)) { inLegacyInterval = false; continue; }
        boundDispatchOperation(state, body);
        // The initial preparing frame predates the persisted prompt marker.
        const preparing = body.state === 'preparing' && body.delivery === 'not-dispatched' &&
          body.promptMessageId == null && body.intentId === scopeOperation.intentId &&
          body.operationId === scopeOperation.operationId && body.requestDigest === scopeOperation.requestDigest;
        if ((!preparing && !sameScopeOperation(body, scopeOperation)) ||
            body.parentTaskId !== parentTaskId || body.state === 'held')
          return null;
        if (body.state === 'prompt-invoked') {
          if (!operationEvidence || (body.inputsDigest ?? null) !== inputsDigest) return null;
          sawInvocation = inLegacyInterval = true;
          legacyFrame = undefined;
          legacyBindingCount = 0;
        } else if (body.state === 'preparing') inLegacyInterval = false;
        if (body.state === 'settled') {
          if (body.delivery !== delivery || (body.inputsDigest ?? null) !== inputsDigest ||
              !readVersionedRecord('dispatch-operation', body).executable) return null;
          operationEvidence ??= { seq, hash };
        }
        earliestOperationSeq = seq;
      } else if (body.kind === 'record' && body.scopeCustodyRelease) {
        if (sameScopeOperation(body.scopeCustodyRelease.scopeOperation, scopeOperation)) custodyReleases++;
      } else if (body.kind === 'record' && body.recoveryFence) {
        // Frames arrive newest first, so a release is seen before its hold.
        if (mode === 'isolated-worktree' && body.scopeCustodyHold &&
            sameScopeOperation(body.recoveryFence.scopeOperation, scopeOperation)) {
          if (custodyReleases > 0) { custodyReleases--; continue; }
          if (allowCustodyHold && !custodyHold) { custodyHold = body.scopeCustodyHold; continue; }
        }
        if (related(body.recoveryFence.scopeOperation)) exactFence = true;
        if (!body.recoveryFence.scopeOperation) unboundFenceSeq = Math.max(unboundFenceSeq, seq);
      } else if (mode === 'isolated-worktree' && body.kind === 'target-binding') {
        if (seq > latestTargetBindingSeq) latestTargetBindingSeq = seq;
        if (related(body.scopeOperation)) {
          if (body.scopeDigest !== scopeDigest || !sameScopeOperation(body.scopeOperation, scopeOperation) ||
              !readVersionedRecord('target-binding', body).executable) invalidBinding = true;
          if (!targetBindingEvidence) {
            targetBindingEvidence = { seq, hash };
            targetBindingCustody = {
              creatorChildId: body.creatorChildId ?? childId,
              worktreePath: body.creatorPath,
              ownerEpoch: body.ownerEpoch ?? 1,
            };
          }
        }
        if (inLegacyInterval) {
          legacyBindingCount++;
          legacyFrame ??= { seq, hash, body };
        }
      }
    }
    if (!operationEvidence) return null;
    const held = exactFence || unboundFenceSeq >= earliestOperationSeq;
    if (!held && mode === 'isolated-worktree' && !targetBindingEvidence && legacyBinding &&
        sawInvocation && legacyBindingCount === 1) {
      const { body, seq, hash } = legacyFrame;
      const { artifact, worktree } = legacyBinding;
      const predecessor = worktree.reusedFromChildId;
      const lineageMatches = predecessor == null
        ? body.transfer !== true && body.reusedFromChildId == null && body.retainedStateDigest == null
        : body.transfer === true && body.reusedFromChildId === predecessor &&
          body.retainedStateDigest === worktree.retainedStateDigest &&
          (body.retainedStateDigest === null || /^[a-f0-9]{64}$/u.test(body.retainedStateDigest ?? ''));
      if (lineageMatches && body.scopeOperation == null && body.legacyCreation == null &&
          body.scopeDigest === scopeDigest && (body.inputsDigest ?? null) === inputsDigest &&
          body.creatorPath === worktree.path && body.creatorChildId === worktree.creatorChildId &&
          body.branch === worktree.branch && body.baseHead === worktree.baseHead && body.ownerEpoch === worktree.ownerEpoch &&
          body.baselineArtifact?.sha256 === artifact.sha256 && body.baselineArtifact?.bytes === artifact.bytes &&
          readVersionedRecord('target-binding', body).executable) {
        await journal(childId).readArtifact(artifact);
        targetBindingEvidence = { seq, hash };
        targetBindingCustody = {
          creatorChildId: body.creatorChildId ?? childId,
          worktreePath: body.creatorPath,
          ownerEpoch: body.ownerEpoch ?? 1,
        };
      }
    }
    if (!await scopeProofHeadMatches({ childId, head: state.head })) return null;
    if (held) return { held: true };
    if (mode === 'current-branch') return { operationEvidence, head: state.head };
    // A repairable hold names one writer epoch and scope; any other is a hold.
    if (custodyHold && (custodyHold.scopeDigest !== scopeDigest ||
        custodyHold.ownerEpoch !== targetBindingCustody?.ownerEpoch)) return { held: true };
    return !invalidBinding && targetBindingEvidence
      ? { operationEvidence, targetBindingEvidence, head: state.head,
          checkoutCustody: { ...targetBindingCustody, latestBindingSeq: latestTargetBindingSeq },
          ...(custodyHold ? { custodyHold: { ownerEpoch: custodyHold.ownerEpoch,
            scopeDigest: custodyHold.scopeDigest } } : {}) }
      : null;
  };

  function boundDispatchOperation(state, body) {
    // appendEvidence uses childId to select the journal without writing it
    // into the frame body. The verified journal record supplies that identity.
    const childId = state.record.childId;
    if (body.childId !== undefined && body.childId !== childId)
      throw journalError('STORE_CORRUPT', 'Dispatch operation child does not match its journal');
    return { ...body, childId };
  }

  // The newest dispatch operation that was not proven unsent, and the target
  // binding in force without the unsent ones. A resume refused before launch
  // leaves its preparing frame and may leave a binding for a checkout epoch
  // that was rolled back; neither ever held a scope.
  api.readSentDispatchScope = async ({ childId, ownerEpoch, isUnsent }) => {
    const state = await scopeProofSnapshot(childId);
    const unsent = new Set();
    let operation = null, binding = null, unactivated = false;
    for await (const { body } of scopeProofFrames(childId, state)) {
      if (body.kind === 'target-binding' && binding === null) {
        if (body.ownerEpoch > ownerEpoch) unactivated = true;
        else binding = body;
      } else if (body.kind === 'dispatch-operation' && operation === null) {
        const candidate = boundDispatchOperation(state, body);
        if (unsent.has(candidate.operationId)) return null;
        if (await isUnsent(candidate) === true) {
          unsent.add(candidate.operationId);
          unactivated = false;
        } else {
          // A later epoch bound without an unsent attempt is not explained.
          if (unactivated) return null;
          operation = candidate;
        }
      }
      if (operation !== null && binding !== null) break;
    }
    return operation !== null && binding !== null && await scopeProofHeadMatches({ childId, head: state.head })
      ? structuredClone({ operation, binding }) : null;
  };

  // The operation of a resume that left only its preparing frame, and the last
  // operation invoked before it, only if the saved connection was already
  // bound when that one was invoked and has not changed since.
  api.readResumeDispatchOrigin = async ({ childId }) => {
    const state = await scopeProofSnapshot(childId);
    let binding = null, attempted = null, sent = null, invoked = false;
    for await (const { body } of scopeProofFrames(childId, state)) {
      if (body.kind === 'record' && body.meta) {
        binding ??= body.meta.binding ?? null;
        if (!binding?.sessionId || !binding.connectionId ||
            JSON.stringify(body.meta.binding) !== JSON.stringify(binding)) return null;
        if (invoked) return await scopeProofHeadMatches({ childId, head: state.head })
          ? structuredClone({ attempted, sent, binding }) : null;
      }
      if (body.kind !== 'dispatch-operation' || invoked) continue;
      const operation = boundDispatchOperation(state, body);
      if (attempted === null) {
        if (operation.state !== 'preparing' || operation.promptMessageId != null) return null;
        attempted = operation;
        continue;
      }
      if (operation.operationId === attempted.operationId ||
          (sent !== null && operation.operationId !== sent.operationId)) return null;
      sent ??= operation;
      invoked = operation.state === 'prompt-invoked';
    }
    return null;
  };

  api.readScopeRefusalChain = async ({ childId, scopeOperation, allowHeldResponseObserved = false, isUnsent = null }) => {
    const state = await scopeProofSnapshot(childId);
    const unsent = new Set();
    // Current-branch has no target-binding anchor. Its newest settled
    // operation is eligible for proof only if every later attempt was refused.
    if (scopeOperation === undefined && state.record.targetMode !== 'current-branch') return null;
    const later = [];
    let anchor = null;
    let checkoutSettlement = null;
    for await (const { body } of scopeProofFrames(childId, state)) {
      if (allowHeldResponseObserved && scopeOperation === undefined && later.length === 0 &&
          checkoutSettlement === null && body.hostScopeRecovery?.checkoutScopeOperation != null)
        checkoutSettlement = body.hostScopeRecovery.checkoutScopeOperation;
      if (body.kind !== 'dispatch-operation') continue;
      const operation = boundDispatchOperation(state, body);
      if (unsent.has(operation.operationId)) return null;
      if (isUnsent !== null && await isUnsent(operation) === true) {
        unsent.add(operation.operationId);
        continue;
      }
      if (later.length === 0 && checkoutSettlement !== null && operation.state === 'held' &&
          sameScopeOperation(operation, checkoutSettlement) &&
          await scopeProofHeadMatches({ childId, head: state.head }))
        return { operation, refusals: [], head: state.head, heldCheckoutReconciled: true };
      if (operation.state === 'settled' &&
          (scopeOperation === undefined || sameScopeOperation(operation, scopeOperation))) {
        anchor = operation;
        break;
      }
      later.push(operation);
    }
    if (anchor === null) {
      // A held operation can prove its original scope for an explicit
      // prompt-free resume without settling its delivery. Require the complete
      // sequence for the child's sole operation, with no later attempts.
      if (!allowHeldResponseObserved || scopeOperation !== undefined || later.length !== 3) return null;
      const [held, invoked, preparing] = later;
      const { intentId, operationId, promptMessageId, requestDigest } = held;
      if (held.state !== 'held' || held.delivery !== 'response-observed' ||
          held.noTransportRefusal === true ||
          !validScopeOperation({ intentId, operationId, promptMessageId, requestDigest }) ||
          invoked.state !== 'prompt-invoked' || invoked.delivery !== 'invoked-unconfirmed' ||
          !sameScopeOperation(invoked, held) ||
          preparing.state !== 'preparing' || preparing.delivery !== 'not-dispatched' ||
          preparing.intentId !== held.intentId || preparing.operationId !== held.operationId ||
          preparing.requestDigest !== held.requestDigest ||
          (preparing.promptMessageId != null && preparing.promptMessageId !== held.promptMessageId) ||
          later.some(frame => frame.parentTaskId !== held.parentTaskId) ||
          !await scopeProofHeadMatches({ childId, head: state.head })) return null;
      return { operation: held, refusals: [], head: state.head, heldResponseObserved: true };
    }
    if (!await scopeProofHeadMatches({ childId, head: state.head })) return null;
    if (!later.length) return scopeOperation === undefined ? { operation: anchor, refusals: [], head: state.head } : null;
    const refusals = [];
    let current = null;
    for (const operation of later.reverse()) {
      if (sameScopeOperation(operation, scopeOperation) ||
          !['not-dispatched', 'invoked-unconfirmed'].includes(operation.delivery)) return null;
      if (current?.state === 'held' && sameScopeOperation(operation, current) &&
          (operation.state !== 'held' || operation.noTransportRefusal !== true)) return null;
      if (current && !sameScopeOperation(operation, current)) {
        if (current.state !== 'held' || current.noTransportRefusal !== true ||
            refusals.some(refusal => refusal.operationId === operation.operationId)) return null;
        refusals.push(current);
      }
      current = operation;
    }
    if (!current || current.state !== 'held' || current.noTransportRefusal !== true) return null;
    refusals.push(current);
    return { operation: anchor, refusals, head: state.head };
  };
  // A published isolated writer's first admitted operation can fail with
  // observed delivery before it ever settles. Prove that exact held chain and
  // the original target binding it was admitted under without requiring a
  // settled scope anchor, and without changing the settled-anchor refusal
  // chain above.
  api.readHeldIsolatedWorktreeScopeProof = async ({ childId, parentTaskId, scopeOperation, scopeDigest }) => {
    if (!validScopeOperation(scopeOperation) || !/^[a-f0-9]{64}$/u.test(scopeDigest ?? '')) return null;
    const state = await scopeProofSnapshot(childId);
    if (state.record.targetMode !== 'isolated-worktree' || state.record.parentTaskId !== parentTaskId) return null;
    const later = [];
    const bindings = [];
    for await (const { seq, hash, body } of scopeProofFrames(childId, state)) {
      if (body.kind === 'dispatch-operation') {
        later.push(boundDispatchOperation(state, body));
        continue;
      }
      if (body.kind !== 'target-binding') continue;
      if (body.scopeDigest !== scopeDigest || !body.scopeOperation ||
          Object.keys(body.scopeOperation).length !== 4 ||
          !sameScopeOperation(body.scopeOperation, scopeOperation) ||
          typeof body.creatorPath !== 'string' || typeof body.branch !== 'string' ||
          typeof body.baseHead !== 'string' || typeof body.creatorChildId !== 'string' ||
          !body.baselineArtifact || typeof body.baselineArtifact.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(body.baselineArtifact.sha256) ||
          !Number.isSafeInteger(body.baselineArtifact.bytes) || body.baselineArtifact.bytes < 0 ||
          !Number.isSafeInteger(body.ownerEpoch) || body.ownerEpoch < 1 ||
          !readVersionedRecord('target-binding', body).executable) return null;
      if (bindings.length) {
        const first = bindings[0].body;
        if (body.creatorPath !== first.creatorPath || body.branch !== first.branch ||
            body.baseHead !== first.baseHead || body.creatorChildId !== first.creatorChildId) return null;
      }
      bindings.push({ seq, hash, body });
    }
    if (!bindings.length || later.length !== 3) return null;
    const [held, invoked, preparing] = later;
    const { intentId, operationId, promptMessageId, requestDigest } = held;
    if (held.parentTaskId !== parentTaskId || held.childId !== childId ||
        held.state !== 'held' || held.delivery !== 'response-observed' ||
        held.noTransportRefusal === true ||
        !validScopeOperation({ intentId, operationId, promptMessageId, requestDigest }) ||
        !sameScopeOperation(held, scopeOperation) ||
        invoked.childId !== childId || invoked.parentTaskId !== parentTaskId ||
        invoked.state !== 'prompt-invoked' || invoked.delivery !== 'invoked-unconfirmed' ||
        !sameScopeOperation(invoked, held) ||
        preparing.childId !== childId || preparing.parentTaskId !== parentTaskId ||
        preparing.state !== 'preparing' || preparing.delivery !== 'not-dispatched' ||
        preparing.intentId !== held.intentId || preparing.operationId !== held.operationId ||
        preparing.requestDigest !== held.requestDigest ||
        (preparing.promptMessageId != null && preparing.promptMessageId !== held.promptMessageId) ||
        later.some(frame => frame.parentTaskId !== parentTaskId) ||
        !await scopeProofHeadMatches({ childId, head: state.head })) return null;
    return { operation: held, refusals: [], head: state.head, heldResponseObserved: true };
  };
  // A scoped operation rebinds an isolated checkout only when it settles, so
  // the settled operation that published the current binding stays the scope
  // anchor while every later operation remains unsettled. Return that anchor
  // and the later operations, oldest first; the host must still prove that no
  // later intent settled or published a scope. Any later settled frame, or an
  // anchor whose newest frame is not settled, is not this shape.
  api.readUnsettledScopeSuccessors = async ({ childId, scopeOperation }) => {
    if (scopeOperation == null) return null;
    const state = await scopeProofSnapshot(childId);
    if (state.record.targetMode !== 'isolated-worktree') return null;
    const later = [];
    let anchor = null;
    for await (const { body } of scopeProofFrames(childId, state)) {
      if (body.kind !== 'dispatch-operation') continue;
      const operation = boundDispatchOperation(state, body);
      if (sameScopeOperation(operation, scopeOperation)) {
        if (operation.state !== 'settled') return null;
        anchor = operation;
        break;
      }
      if (operation.state === 'settled') return null;
      later.push(operation);
    }
    if (anchor === null || !later.length || !await scopeProofHeadMatches({ childId, head: state.head })) return null;
    return { operation: anchor, later: later.reverse(), head: state.head };
  };
  // A missing operation index is not a legacy proof. Verify the journal
  // through genesis while retaining only evidence relevant to reopens.
  api.readLegacyCreationBinding = async ({ childId }) => {
    const state = await scopeProofSnapshot(childId);
    let genesis;
    const bindings = [], pendingBindings = [];
    const attempts = new Map(), handoffsByEpoch = new Map();
    for await (const { seq, hash, body } of scopeProofFrames(childId, state)) {
      if (body.kind === 'dispatch-operation') return null;
      if (seq === 1) genesis = { hash, body };
      if (body.kind === 'target-binding') {
        const binding = { seq, body };
        bindings.push(binding);
        pendingBindings.push(binding);
      } else if (body.kind === 'handoff-attempt' && body.creatorChildId === childId &&
          body.sourceChildId === childId && body.successorChildId === childId) {
        const handoffs = handoffsByEpoch.get(body.ownerEpoch) ?? [];
        handoffs.push({ seq, retainedStateDigest: body.retainedStateDigest, manualAsIs: body.manualAsIs === true });
        handoffsByEpoch.set(body.ownerEpoch, handoffs);
      } else if (body.kind === 'record') {
        const resume = body.meta?.resumeState;
        for (const binding of pendingBindings) binding.atPublication = resume;
        pendingBindings.length = 0;
        if (resume?.promptFree !== true || typeof resume.attemptId !== 'string') continue;
        let attempt = attempts.get(resume.attemptId);
        if (!attempt) { attempt = {}; attempts.set(resume.attemptId, attempt); }
        // Backward traversal leaves the first start and first open in each
        // attempt, matching the milestones used by older records.
        if (resume.phase === 'starting') attempt.started = seq;
        if (resume.phase === 'open') {
          attempt.opened = seq;
          attempt.openWorktree = body.meta.worktree;
        }
      }
    }
    if (genesis?.body.kind !== 'record' || genesis.body.meta?.targetMode !== 'isolated-worktree' ||
        genesis.body.resumeBinding?.resumedFromChildId || genesis.body.meta.resumedFromChildId) return null;
    bindings.reverse();
    const creation = bindings[0]?.body.ownerEpoch === 1 && bindings[0].body.legacyCreation == null
      ? bindings.shift() : null;
    const creationBinding = creation?.body ?? null;
    const witness = { genesisDigest: genesis.hash, bindingEvidenceId: creationBinding?.evidenceId ?? null };
    const scopeDigest = creationBinding?.scopeDigest ?? null;
    if (creationBinding && (creationBinding.ownerEpoch !== 1 || creationBinding.transfer === true)) return null;
    const attemptsByEpoch = new Map();
    for (const entry of attempts) {
      const epoch = entry[1].openWorktree?.ownerEpoch;
      if (epoch === undefined) continue;
      const reopened = attemptsByEpoch.get(epoch) ?? [];
      reopened.push(entry);
      attemptsByEpoch.set(epoch, reopened);
    }
    const reconstructed = [];
    let previous = creation?.seq ?? 1;
    for (const [offset, { seq, body: binding, atPublication }] of bindings.entries()) {
      if (binding.scopeDigest !== scopeDigest || binding.ownerEpoch !== offset + 2) return null;
      if (binding.legacyCreation == null && binding.legacyResumeAttemptId === undefined) {
        // The old writer published the binding between the authenticated
        // claim and open. Require one completed, same-epoch attempt.
        const matching = (attemptsByEpoch.get(binding.ownerEpoch) ?? []).filter(([id, attempt]) =>
          attempts.has(id) && previous < attempt.started && attempt.started < seq && seq < attempt.opened);
        if (matching.length !== 1 || binding.creatorChildId !== childId) return null;
        const [attemptId, attempt] = matching[0];
        if (atPublication?.attemptId !== attemptId || atPublication.promptFree !== true ||
            !['starting', 'bound'].includes(atPublication.phase)) return null;
        const handoffs = (handoffsByEpoch.get(binding.ownerEpoch - 1) ?? [])
          .filter(handoff => seq < handoff.seq && handoff.seq < attempt.opened);
        const retainedStateDigest = handoffs[0]?.retainedStateDigest;
        const isManualHandoff = handoffs.length === 1 && handoffs[0]?.manualAsIs === true;
        const digestOk = isManualHandoff
          ? (retainedStateDigest === null || /^[a-f0-9]{64}$/u.test(retainedStateDigest ?? ""))
          : /^[a-f0-9]{64}$/u.test(retainedStateDigest ?? "");
        if (handoffs.length !== 1 || !digestOk ||
            attempt.openWorktree.retainedStateDigest !== retainedStateDigest ||
            attempt.openWorktree.path !== binding.creatorPath || attempt.openWorktree.branch !== binding.branch ||
            attempt.openWorktree.baseHead !== binding.baseHead || attempt.openWorktree.creatorChildId !== childId ||
            (binding.transfer === true &&
              (binding.reusedFromChildId !== childId || binding.retainedStateDigest !== retainedStateDigest))) return null;
        attempts.delete(attemptId);
        reconstructed.push({ ownerEpoch: binding.ownerEpoch, retainedStateDigest,
          creatorPath: binding.creatorPath, branch: binding.branch, baseHead: binding.baseHead });
      } else {
        if (binding.legacyCreation?.genesisDigest !== witness.genesisDigest ||
            binding.legacyCreation?.bindingEvidenceId !== witness.bindingEvidenceId ||
            !(attempts.get(binding.legacyResumeAttemptId)?.opened < seq)) return null;
        attempts.delete(binding.legacyResumeAttemptId);
      }
      previous = seq;
    }
    if (!await scopeProofHeadMatches({ childId, head: state.head })) return null;
    return { creationBinding, latestBinding: bindings.at(-1)?.body ?? creationBinding, witness, reconstructed, head: state.head };
  };
  // A bound session can be reopened even after it completed. Preserve its
  // provider home; only an unbound successful session can be pruned here.
  api.pruneTerminalSessionHome = locked(async ({ childId }) => {
    requireId(childId, 'childId');
    const child = { ...(await loadState(childId)).record, ...await readResumeBinding(childId) };
    if (typeof child.binding?.sessionId === 'string' && child.binding.sessionId.length > 0) return false;
    if (child.status !== 'succeeded' || child.resumedFromChildId != null ||
        (child.sessionHomeChildId != null && child.sessionHomeChildId !== childId)) return false;
    // A linked child can retain this home independently of the source's
    // current resume state. Check under the same lock used by resume claims.
    const siblings = (await list({ parentTaskId: child.parentTaskId }, { verifyBindingsFresh: true })).children;
    if (siblings.some(sibling => sibling.childId !== childId &&
        (sibling.sessionHomeChildId === childId || sibling.resumedFromChildId === childId))) return false;
    const homesRoot = path.join(root, 'session-homes');
    try {
      const rootInfo = await fs.lstat(homesRoot);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await fs.realpath(homesRoot) !== homesRoot) return false;
      const home = path.join(homesRoot, childId);
      const info = await fs.lstat(home);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      await fs.rm(home, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
  for (const method of ['recordActivity','setBinding','setProgress','setUsageLive','setOutputFolder','setWorktree','setWorktreeState','markResumeContact','markResumeOpen','settleStoppedWorkspaceResume']) api[method] = locked(legacy[method]);
  api.setStatus = locked(legacy.setStatus);

  api.recordSessionCleanup = locked(async function recordSessionCleanup({
    childId, parentTaskId, expectedHistoryHead, receipt, isIdle,
  }) {
    const state = await loadState(childId);
    if (state.record.parentTaskId !== parentTaskId || !isHistoricalCleanupStatus(state.record.status) ||
        state.seq !== expectedHistoryHead?.seq || state.hash !== expectedHistoryHead.hash ||
        !isIdle()) throw journalError('CONFLICT', 'The session changed during its cleanup check');
    // A display receipt does not change the record projection or provide any
    // of the cleanup-proof evidence consumed by resume or writer release.
    await save(state.record, { ownerSessionCleanup: { schema: 2, ...receipt } });
    return receipt;
  });
  // The paged read returns the message total and the head of the same
  // journal snapshot as the page. A consumer that certifies a head needs the
  // total of that head, so a projection that lags the page withholds the
  // total instead of publishing one that was sampled at another head.
  async function readHistoryFast({ childId, ...bounds }) {
    requireId(childId, 'childId');
    try {
      return await withJournalSharedLock(root, async () => {
        let before;
        try {
          before = await observeReadState(childId);
          const state = await loadStateFast(childId);
          const head = { seq: state.seq, hash: state.hash };
          if (bounds.expectedHead && (head.seq !== bounds.expectedHead.seq || head.hash !== bounds.expectedHead.hash)) {
            throw journalError('SCOPE_PROOF_CHANGED', 'Journal changed during scope verification');
          }
          const expectedHead = bounds.expectedHead ?? head;
          const page = await journal(childId).readPage({ ...bounds, expectedHead });
          const after = await observeReadState(childId);
          if (!sameReadObservation(before, after)) throw needRepair();
          return { ...page, totalMessages: state.totalMessages, historyHead: head };
        } catch (error) {
          if (isNeedRepair(error) || error?.code === 'STORE_BUSY') throw needRepair();
          let after;
          try { after = await observeReadState(childId); }
          catch { throw needRepair(); }
          if (!before || !sameReadObservation(before, after)) throw needRepair();
          if (error?.code === 'SCOPE_PROOF_CHANGED' && bounds.expectedHead === undefined) throw needRepair();
          throw error;
        }
      });
    } catch (error) {
      if (error?.code === 'STORE_BUSY' || isNeedRepair(error) ||
          ['ENOENT', 'STORE_CORRUPT', 'INVALID_ROOT', 'UNSUPPORTED_FILESYSTEM'].includes(error?.code)) throw needRepair();
      throw error;
    }
  }
  api.readHistory = async ({ childId, waitMs, ...bounds }) => {
    requireId(childId, 'childId');
    const lockOptions = {
      label: 'readHistory',
      onTiming: recordLockHold,
      ...(Number.isFinite(waitMs) && waitMs >= 0 ? { waitMs } : {}),
    };
    if (!journalLockHeldInContext(root)) {
      try { return await readHistoryFast({ childId, ...bounds }); }
      catch (error) { if (!isNeedRepair(error)) throw error; }
    }
    return withJournalLock(root, async () => {
      const state = await loadState(childId, { resolvePositions: false });
      if (bounds.expectedHead && (state.seq !== bounds.expectedHead.seq || state.hash !== bounds.expectedHead.hash)) {
        throw journalError('SCOPE_PROOF_CHANGED', 'Journal changed during scope verification');
      }
      const page = await journal(childId).readPage(bounds);
      const sameHead = state.seq === page?.head?.seq && state.hash === page?.head?.hash;
      return { ...page, totalMessages: sameHead ? state.totalMessages : null,
        historyHead: { seq: state.seq, hash: state.hash } };
    }, lockOptions);
  };
  api.readScopeGate = locked(async ({ childId, gateId }) => {
    requireId(gateId, 'gateId');
    const state = await loadState(childId);
    const gate = checkedScopeGates(state).find(entry => entry.gateId === gateId);
    if (!gate) return { status: 'unknown', noExecutionProven: false, authoritative: false };
    return { status: 'recorded', ...gate, noExecutionProven: false, authoritative: false };
  });
  // One ordinary record preserves compatibility with older projection readers
  // while atomically holding the child and recording the exact invalidation.
  // This is history, not a cross-process producer fence or release authority.
  api.holdUnexpectedOutput = locked(async (args) => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw journalError('INVALID_INPUT', 'Invalid output hold');
    const keys = Object.keys(args).sort().join(',');
    const known = keys === 'childId,jobId,promptMessageId';
    if (!known && keys !== 'childId') throw journalError('INVALID_INPUT', 'Invalid output hold identity');
    const { childId, promptMessageId, jobId } = args;
    requireId(childId, 'childId');
    if (known) {
      requireId(promptMessageId, 'prompt message');
      requireId(jobId, 'job ID', /^[A-Za-z0-9:._-]{1,256}$/);
    }
    const state = await loadState(childId), log = journal(childId);
    if (known) {
      let beforeSeq, found = false;
      for (let pageNumber = 0; pageNumber < MAX_OUTPUT_LOOKBACK_PAGES && !found; pageNumber++) {
        const page = await log.readPage({ beforeSeq });
        found = page.entries.some(frame => frame.body.kind === 'turn-final' &&
          frame.body.promptMessageId === promptMessageId && frame.body.jobId === jobId);
        if (page.nextBeforeSeq === null) break;
        beforeSeq = page.nextBeforeSeq;
      }
      if (!found) throw journalError('OUTPUT_BINDING_UNVERIFIED', 'No retained final matches the output hold');
    }
    const hold = known ? { schema: 1, reason: 'OUTPUT_LATE', promptMessageId, jobId }
      : { schema: 1, reason: 'OUTPUT_IDENTITY_MISMATCH' };
    const payload = { kind: 'record', meta: { ...metadata(state.record), status: 'reconciliation-required' },
      messages: [], activity: [], outputReconciliation: hold };
    const candidate = structuredClone(state);
    apply(candidate, { seq: state.seq + 1, body: payload });
    sealProjection(payload, candidate);
    const ack = await log.append(payload);
    await fault?.('output-hold-after-append');
    candidate.seq = ack.seq; candidate.hash = ack.hash; candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
    candidate.checkpointIncludesOutputReconciliation = false;
    await publishProjection(candidate); remember(childId, candidate);
    return ack;
  });
  // An in-process fence can race a completed orphan's status write. Preserve
  // the fence and its origin in one legacy-compatible journal record.
  async function appendRecordFrame(childId, state, payload) {
    const candidate = structuredClone(state);
    apply(candidate, { seq: state.seq + 1, body: payload });
    sealProjection(payload, candidate);
    const ack = await journal(childId).append(payload);
    candidate.seq = ack.seq; candidate.hash = ack.hash; candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
    candidate.checkpointIncludesOutputReconciliation = false;
    await publishProjection(candidate); remember(childId, candidate);
    return ack;
  }
  // custodyRebind marks a hold that exists only because checkout custody did
  // not follow a delivered scope replacement, so it can later be lifted.
  api.fenceInProcessReconciliation = locked(async ({ childId, reason = 'IN_PROCESS_RECONCILIATION', scopeOperation,
    custodyRebind }) => {
    const state = await loadState(childId);
    if (!['IN_PROCESS_RECONCILIATION', 'TRUSTED_HOST_SCOPE_CLEANUP'].includes(reason) ||
        (scopeOperation !== undefined && !validScopeOperation(scopeOperation)))
      throw journalError('INVALID_INPUT', 'Invalid reconciliation fence');
    let scopeCustodyHold;
    if (custodyRebind !== undefined) {
      scopeCustodyHold = { schema: 1, ownerEpoch: custodyRebind?.ownerEpoch,
        scopeDigest: custodyRebind?.scopeDigest, previousStatus: state.record.status };
      if (reason !== 'IN_PROCESS_RECONCILIATION' || scopeOperation === undefined ||
          !validScopeCustodyHold({ ...scopeCustodyHold, previousStatus: 'running' }))
        throw journalError('INVALID_INPUT', 'Invalid scope custody hold');
      const existing = await reconciliationView(childId, state);
      // Never cover another hold with a repairable one. Without the marker or
      // operation the fence below stays a broad hold that nothing lifts here.
      if (existing.recoveryFence || existing.outputReconciliation || state.record.targetMode !== 'isolated-worktree' ||
          !CUSTODY_HOLD_STATUSES.includes(state.record.status)) {
        scopeCustodyHold = undefined;
        scopeOperation = undefined;
      }
    }
    // A cleanup-only fence must never replace a broader existing hold.
    if (reason === 'TRUSTED_HOST_SCOPE_CLEANUP') {
      const existing = await reconciliationView(childId, state);
      if (state.record.accessMode !== 'trusted-full-host' || existing.outputReconciliation ||
          (existing.recoveryFence && existing.recoveryFence.reason !== reason))
        reason = 'IN_PROCESS_RECONCILIATION';
    }
    return appendRecordFrame(childId, state, { kind: 'record',
      meta: { ...metadata(state.record), status: 'reconciliation-required' },
      messages: [], activity: [], recoveryFence: { schema: 1, reason,
        ...(scopeOperation ? { scopeOperation } : {}) },
      ...(scopeCustodyHold ? { scopeCustodyHold } : {}) });
  });
  // Lift exactly one custody-rebind hold after the host has rebound the same
  // writer epoch to the delivered scope. It changes no scope or binding.
  api.releaseScopeCustodyRebindHold = locked(async ({ childId, parentTaskId, expectedHistoryHead, scopeOperation,
    ownerEpoch, scopeDigest, verifyCustodyRebound }) => {
    const state = await loadState(childId);
    if (state.record.parentTaskId !== parentTaskId || !sameProofHead(state, expectedHistoryHead))
      throw journalError('CONFLICT', 'the scope custody hold journal changed');
    const view = await reconciliationView(childId, state);
    const fence = view.recoveryFence;
    let held = null;
    let beforeSeq = state.seq + 1;
    for (let pageNumber = 0; !held && beforeSeq !== null && pageNumber < MAX_OUTPUT_LOOKBACK_PAGES; pageNumber++) {
      const page = await journal(childId).readPage({ beforeSeq });
      held = [...page.entries].reverse().find(frame => frame.body.kind === 'record' && frame.body.recoveryFence)?.body ?? null;
      beforeSeq = page.nextBeforeSeq;
    }
    const hold = held?.scopeCustodyHold;
    if (view.outputReconciliation || !validScopeOperation(scopeOperation) || !hold ||
        state.record.status !== 'reconciliation-required' || fence?.reason !== 'IN_PROCESS_RECONCILIATION' ||
        !sameScopeOperation(fence.scopeOperation, scopeOperation) ||
        !sameScopeOperation(held.recoveryFence.scopeOperation, scopeOperation) ||
        hold.ownerEpoch !== ownerEpoch || hold.scopeDigest !== scopeDigest)
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'no matching scope custody hold can be lifted');
    if (typeof verifyCustodyRebound !== 'function' || await verifyCustodyRebound() !== true)
      throw journalError('CONFLICT', 'checkout custody has not been rebound');
    await appendRecordFrame(childId, state, { kind: 'record',
      meta: { ...metadata(state.record), status: hold.previousStatus },
      messages: [], activity: [], scopeCustodyRelease: { schema: 1, scopeOperation } });
    return { childId, status: hold.previousStatus };
  });
  // An authenticated scope receipt proves only process cleanup for the exact
  // saved connection. Keep uncertain delivery and partial output in history;
  // this transition does not send or replay any prompt.
  api.settleTrustedHostScope = locked(async ({ childId, parentTaskId, expectedHistoryHead, proof, manualRecoveryPromptId, provenNotDispatchedPromptIds, retainedSameScopeVerified = false, currentCheckoutRecovery = null, allowUnbound = false, boundStartupResume = false , completedTurnResume}) => {
    requireId(childId, 'childId');
    const notDispatchedSet = validateProvenNotDispatchedPromptIds(provenNotDispatchedPromptIds);
    const unboundSettlement = allowUnbound === true && proof?.bindingDigest === null;
    if (!isTrustedHostScopeReceipt(proof) || proof.childId !== childId || proof.scopeEmpty !== true ||
        (!unboundSettlement && !/^[a-f0-9]{64}$/u.test(proof.bindingDigest ?? '')) ||
        (unboundSettlement && trustedHostUnboundScopeDigest(proof, childId) === null))
      throw journalError('INVALID_INPUT', 'Trusted-host scope proof is unavailable');
    const state = await loadState(childId), record = state.record;
    const bindingDigest = trustedHostBindingDigest(record.binding);
    const bindingConfirmed = unboundSettlement
      ? bindingDigest === null
      : proof.bindingDigest === bindingDigest;
    if (!expectedHistoryHead || state.seq !== expectedHistoryHead.seq || state.hash !== expectedHistoryHead.hash ||
        record.parentTaskId !== parentTaskId || !['running', 'reconciliation-required'].includes(record.status) ||
        record.accessMode !== 'trusted-full-host' || !bindingConfirmed)
      throw journalError('CONFLICT', 'Trusted-host session changed before recovery');
    const reconciliation = await reconciliationView(childId, state);
    const output = await outputView(childId, state);
    const startupSettled = boundStartupResume === true && !unboundSettlement &&
      isBoundStartupRecoveryHold({ ...record, ...reconciliation, durableOutput: output,
        lastFailure: state.failure, totalMessages: state.totalMessages, totalActivity: state.totalActivity });
    if (boundStartupResume && !startupSettled)
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'Startup recovery evidence changed');
    const activePromptId = latestActivePromptMessageId(state, notDispatchedSet);
    const matchedPrompt = manualRecoveryPromptId != null &&
      reconciliation.recoveryFence?.reason === 'IN_PROCESS_RECONCILIATION' &&
      manualRecoveryPromptId === activePromptId &&
      state.failure?.promptMessageId === manualRecoveryPromptId;
    const settlementPrompt = promptRecordForSettlement(state, manualRecoveryPromptId ?? activePromptId);
    const settlementDelivery = classifyDeliveryProof({
      ...record, lastFailure: state.failure, ...(output ? { durableOutput: output } : {}),
    }, settlementPrompt);
    const outputPartial = output?.partial === true && (output.bytes === undefined || output.bytes > 0);
    const retainedFailureFence = state.failure?.diagnostic?.sessionRetained === true &&
      reconciliation.recoveryFence?.reason === 'IN_PROCESS_RECONCILIATION';
    const preDispatchVerified = matchedPrompt &&
      state.failure?.diagnostic?.sessionClosed === true &&
      state.failure?.diagnostic?.cleanupComplete === true &&
      state.failure?.diagnostic?.sessionRetained !== true &&
      state.failure?.diagnostic?.outputInvalidated !== true &&
      settlementDelivery === 'not-dispatched';
    const checkoutReconciled = record.targetMode === 'current-branch' && !unboundSettlement &&
      retainedSameScopeVerified === true && retainedFailureFence && matchedPrompt && settlementDelivery === 'observed' &&
      record.currentCheckout != null && currentCheckoutRecovery != null &&
      JSON.stringify(currentCheckoutRecovery.checkout) === JSON.stringify(record.currentCheckout) &&
      validScopeOperation(currentCheckoutRecovery.operation) &&
      currentCheckoutRecovery.operation.promptMessageId === manualRecoveryPromptId &&
      /^[a-f0-9]{64}$/u.test(currentCheckoutRecovery.inventoryDigest ?? '');
    const openPromptFreeCancelled = Boolean(
      !unboundSettlement &&
      record.targetMode === 'current-branch' &&
      record.worktree == null &&
      record.resumeOpened === true &&
      record.resumeState?.phase === 'open' &&
      record.resumeState.promptFree === true &&
      record.resumeState.previousStatus === 'cancelled' &&
      record.resumeState.connectionId === record.binding?.connectionId &&
      typeof record.resumeState.lastPromptMessageId === 'string' &&
      record.resumeState.lastPromptMessageId === activePromptId &&
      !reconciliation.outputReconciliation &&
      (!reconciliation.recoveryFence || reconciliation.recoveryFence.reason === 'TRUSTED_HOST_SCOPE_CLEANUP') &&
      (record.status !== 'reconciliation-required' || reconciliation.recoveryFence ||
        record.progress?.title === RECONCILIATION_PROGRESS.APP_RESTARTED) &&
      !isOutputInvalidatedFailure({
        ...record,
        ...reconciliation,
        lastFailure: state.failure,
        ...(output ? { durableOutput: output } : {}),
      }),
    );
    const writerGoneCompleted = completedTurnResume === true && !unboundSettlement && proof.priorOwnerGone === true &&
      isCleanCompletedTurn({ ...record, ...reconciliation, lastFailure: state.failure,
        historyTruncated: state.totalMessages > (record.messages?.length ?? 0),
        ...(output ? { durableOutput: output } : {}) }, activePromptId);
    if (record.targetMode === 'current-branch' && record.checkoutWriteEffectsReconciled !== true &&
        settlementDelivery !== 'not-dispatched' && !checkoutReconciled && !openPromptFreeCancelled &&
        !writerGoneCompleted)
      throw journalError('CHECKOUT_WRITE_EFFECTS_UNRECONCILED',
        'Current-branch checkout write effects are not reconciled');
    const settledUnboundPrePrompt = Boolean(
      unboundSettlement && !outputPartial && settlementDelivery === 'not-dispatched' &&
      reconciliation.recoveryFence?.scopeOperation === undefined &&
      isProvenUnboundPrePromptFailure({
        ...record,
        ...(state.record.progress ? { progress: state.record.progress } : {}),
        lastFailure: state.failure,
        ...(output ? { durableOutput: output } : {}),
      }, settlementPrompt),
    );
    const settledPreWriteRefusal = matchedPrompt && !outputPartial &&
      (isPreWritePromptRefusalFailure(state.failure.diagnostic) || preDispatchVerified || settledUnboundPrePrompt);
    const settledBoundExceeded = matchedPrompt && isBoundExceededCleanupFailure(state.failure.diagnostic);
    const settledPromptFailure = (matchedPrompt &&
      (!retainedFailureFence || retainedSameScopeVerified === true) &&
      (isManualPromptFreeRecoveryFailure(state.failure.diagnostic) || preDispatchVerified ||
        (reconciliation.recoveryFence?.scopeOperation === undefined &&
          isSettledTransportLoss(state.failure.diagnostic, settlementDelivery)))) ||
      settledUnboundPrePrompt;
    if (reconciliation.outputReconciliation ||
        (reconciliation.recoveryFence && reconciliation.recoveryFence.reason !== 'TRUSTED_HOST_SCOPE_CLEANUP' &&
          !settledPromptFailure && !startupSettled) ||
        (record.status === 'reconciliation-required' && !reconciliation.recoveryFence &&
          record.progress?.title !== 'Session unavailable: the app restarted without resuming this ACP connection') ||
        output?.invalidated === true || output?.invalidationUnverified === true ||
        state.failure?.diagnostic?.reason === 'OUTPUT_LATE')
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'Output recovery evidence remains unresolved');
    const payload = { kind: 'record', meta: { ...metadata(record), status: 'failed',
      progress: { kind: 'status', status: 'failed', title: startupSettled
        ? RECONCILIATION_PROGRESS.BOUND_STARTUP_SETTLED
        : settledPreWriteRefusal || settledUnboundPrePrompt
        ? (settledUnboundPrePrompt ? 'Session stopped before binding; previous message was not sent' : 'Session stopped; previous message was not sent')
        : settledBoundExceeded
          ? (outputPartial ? 'Session stopped after update bound; partial output preserved; prompt will not be replayed'
            : 'Session stopped after update bound; previous message delivery may be uncertain')
          : 'Session stopped; previous message delivery may be uncertain',
        observedAt: new Date().toISOString() } }, messages: [], activity: [],
      hostScopeRecovery: { schema: 1, bindingDigest: unboundSettlement ? null : proof.bindingDigest,
        ...(unboundSettlement ? { unbound: true } : {}),
        ...(checkoutReconciled ? { checkoutInventoryDigest: currentCheckoutRecovery.inventoryDigest,
          checkoutScopeOperation: currentCheckoutRecovery.operation } : {}),
        scopeDigest: digest(JSON.stringify([proof.unit, proof.invocationId, proof.bootId, proof.controlGroup])) } };
    const candidate = structuredClone(state);
    apply(candidate, { seq: state.seq + 1, body: payload });
    sealProjection(payload, candidate);
    const ack = await journal(childId).append(payload);
    candidate.seq = ack.seq; candidate.hash = ack.hash; candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
    await publishProjection(candidate); remember(childId, candidate);
    return ack;
  });
  // Verified closure for a confined session that exited cleanly after hitting
  // an update/evidence bound. Preserves partial output and failure record
  // while refusing any invalidated/unverified output or unrelated fence.
  api.settleVerifiedDrainedFailure = locked(async ({ childId, parentTaskId, expectedHistoryHead, manualRecoveryPromptId, provenNotDispatchedPromptIds, unboundCleanupVerified = false, unboundNoScopeTrustedHost = false }) => {
    requireId(childId, 'childId');
    requireId(manualRecoveryPromptId, 'prompt message');
    const notDispatchedSet = validateProvenNotDispatchedPromptIds(provenNotDispatchedPromptIds);
    const state = await loadState(childId), record = state.record;
    const unboundTrustedNoScopeRequested = Boolean(
      unboundNoScopeTrustedHost === true &&
      unboundCleanupVerified === true &&
      record.accessMode === 'trusted-full-host' &&
      typeof record.binding?.sessionId !== 'string',
    );
    if (!expectedHistoryHead || state.seq !== expectedHistoryHead.seq || state.hash !== expectedHistoryHead.hash ||
        record.parentTaskId !== parentTaskId || record.status !== 'reconciliation-required' ||
        (record.accessMode === 'trusted-full-host' && !unboundTrustedNoScopeRequested))
      throw journalError('CONFLICT', 'Held session state changed before verified closure');
    const reconciliation = await reconciliationView(childId, state);
    const output = await outputView(childId, state);
    const diagnostic = state.failure?.diagnostic;
    const settlementPrompt = promptRecordForSettlement(state, manualRecoveryPromptId);
    const settlementDelivery = classifyDeliveryProof({
      ...record, lastFailure: state.failure, ...(output ? { durableOutput: output } : {}),
    }, settlementPrompt);
    const outputPartial = output?.partial === true && (output.bytes === undefined || output.bytes > 0);
    const unboundPreDispatchVerified = Boolean(
      unboundCleanupVerified === true &&
      typeof record.binding?.sessionId !== 'string' &&
      !outputPartial &&
      settlementDelivery === 'not-dispatched' &&
      reconciliation.recoveryFence?.scopeOperation === undefined &&
      diagnostic?.sessionRetained !== true &&
      diagnostic?.outputInvalidated !== true &&
      isProvenUnboundPrePromptFailure({
        ...record,
        ...(state.record.progress ? { progress: state.record.progress } : {}),
        lastFailure: state.failure,
        ...(output ? { durableOutput: output } : {}),
      }, settlementPrompt),
    );
    const preDispatchVerified = Boolean(
      (diagnostic?.sessionClosed === true &&
        diagnostic?.cleanupComplete === true &&
        diagnostic?.sessionRetained !== true &&
        diagnostic?.outputInvalidated !== true &&
        settlementDelivery === 'not-dispatched') ||
      unboundPreDispatchVerified,
    );
    if (record.accessMode === 'trusted-full-host' && (!unboundTrustedNoScopeRequested || !unboundPreDispatchVerified))
      throw journalError('CONFLICT', 'Trusted-host closure requires unbound pre-dispatch verification');
    if (record.targetMode === 'current-branch' && record.checkoutWriteEffectsReconciled !== true &&
        settlementDelivery !== 'not-dispatched')
      throw journalError('CHECKOUT_WRITE_EFFECTS_UNRECONCILED',
        'Current-branch checkout write effects are not reconciled');
    if (reconciliation.outputReconciliation ||
        reconciliation.recoveryFence?.reason !== 'IN_PROCESS_RECONCILIATION' ||
        manualRecoveryPromptId !== latestActivePromptMessageId(state, notDispatchedSet) ||
        (!unboundPreDispatchVerified && (state.failure?.promptMessageId !== manualRecoveryPromptId ||
          (!isManualPromptFreeRecoveryFailure(diagnostic) && !preDispatchVerified &&
            !(reconciliation.recoveryFence.scopeOperation === undefined &&
              isSettledTransportLoss(diagnostic, settlementDelivery))) ||
          diagnostic?.sessionClosed !== true ||
          diagnostic?.cleanupComplete !== true)) ||
        diagnostic?.sessionRetained === true ||
        diagnostic?.outputInvalidated === true ||
        output?.invalidated === true || output?.invalidationUnverified === true ||
        diagnostic?.reason === 'OUTPUT_LATE')
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'Output recovery evidence remains unresolved');
    const settlementReason = diagnostic?.reason ?? (unboundPreDispatchVerified ? 'SESSION_PREFLIGHT_REJECTED' : null);
    if (!isDrainedFailureSettlementReason(settlementReason, { preDispatchVerified }))
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'Held session has no valid drained settlement code');
    const settlementTitle = isBoundExceededCleanupFailure(diagnostic)
      ? (outputPartial ? 'Session stopped after update bound; partial output preserved; prompt will not be replayed'
        : 'Session stopped after update bound; previous message delivery may be uncertain')
      : (!outputPartial && (isPreWritePromptRefusalFailure(diagnostic) || preDispatchVerified))
        ? (unboundPreDispatchVerified ? 'Session stopped before binding; previous message was not sent' : 'Session stopped; previous message was not sent')
        : 'Session stopped after verified cleanup; previous message was not replayed';
    const payload = { kind: 'record', meta: { ...metadata(record), status: 'failed',
      progress: { kind: 'status',
        status: 'failed',
        title: settlementTitle,
        observedAt: new Date().toISOString() } }, messages: [], activity: [],
      drainedFailureSettlement: { schema: 1, promptMessageId: manualRecoveryPromptId,
        reason: settlementReason, ...(preDispatchVerified ? { preDispatchVerified: true } : {}) } };
    const candidate = structuredClone(state);
    apply(candidate, { seq: state.seq + 1, body: payload });
    sealProjection(payload, candidate);
    const ack = await journal(childId).append(payload);
    candidate.seq = ack.seq; candidate.hash = ack.hash; candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
    await publishProjection(candidate); remember(childId, candidate);
    return ack;
  });
  // Verify that an IN_PROCESS_RECONCILIATION fence on a confined read-only
  // retained session was written directly after a binding-matched
  // desktop-shutdown cleanup proof with no intervening failure, output hold,
  // scope operation, or trailing prompt.
  async function findShutdownCleanedRetainedFence(childId, state) {
    const record = state.record;
    const diagnostic = state.failure?.diagnostic;
    const promptMessageId = state.failure?.promptMessageId;
    if (record.accessMode === 'trusted-full-host' || record.targetMode !== 'read-only' ||
        record.status !== 'reconciliation-required' || record.resumeState?.phase === 'starting' ||
        typeof record.binding?.sessionId !== 'string' || !record.binding.sessionId ||
        typeof record.binding?.connectionId !== 'string' || !record.binding.connectionId ||
        diagnostic?.sessionRetained !== true || diagnostic.sessionClosed === true ||
        diagnostic.outputInvalidated === true || diagnostic.reason === 'OUTPUT_LATE' ||
        typeof promptMessageId !== 'string' || !promptMessageId) return null;
    const reconciliation = await reconciliationView(childId, state);
    if (reconciliation.outputReconciliation ||
        reconciliation.recoveryFence?.reason !== 'IN_PROCESS_RECONCILIATION' ||
        reconciliation.recoveryFence.scopeOperation !== undefined) return null;
    const output = await outputView(childId, state);
    if (output?.invalidated === true || output?.invalidationUnverified === true) return null;
    if (promptMessageId !== latestActivePromptMessageId(state, new Set())) return null;
    let beforeSeq;
    let phase = 'after-fence';
    let cleanupProofSeq = null;
    const expectedHead = { seq: state.seq, hash: state.hash };
    for (let pageIndex = 0; pageIndex < 64; pageIndex++) {
      const page = await journal(childId).readPage({ beforeSeq, limit: 128, expectedHead });
      for (const frame of [...page.entries].reverse()) {
        const body = frame.body;
        if (phase === 'after-fence') {
          if (body.kind !== 'record' || body.meta?.status !== 'reconciliation-required' ||
              body.outputReconciliation !== undefined || body.scopeCustodyHold !== undefined ||
              (body.messages ?? []).length > 0 || (body.activity ?? []).length > 0) return null;
          if (body.recoveryFence === undefined) {
            if (body.meta?.progress?.title !== RECONCILIATION_PROGRESS.UNCLASSIFIED_RECONCILIATION) return null;
            continue;
          }
          if (body.recoveryFence.reason !== 'IN_PROCESS_RECONCILIATION' ||
              body.recoveryFence.scopeOperation !== undefined) return null;
          phase = 'expect-cleanup';
          continue;
        }
        if (phase === 'expect-cleanup') {
          if (body.kind !== 'cleanup-proof' || body.reason !== 'desktop-shutdown' || body.transportEmpty !== true ||
              body.binding?.sessionId !== record.binding.sessionId ||
              body.binding?.connectionId !== record.binding.connectionId) return null;
          cleanupProofSeq = frame.seq;
          phase = 'before-cleanup';
          continue;
        }
        if (body.kind === 'output-pending' || body.outputReconciliation ||
            body.recoveryFence || body.scopeCustodyHold) return null;
        if (body.kind === 'turn-failure') {
          return body.promptMessageId === promptMessageId && body.outputInvalidated !== true
            ? { promptMessageId, cleanupProofSeq } : null;
        }
        if (body.kind === 'record') {
          if ((body.messages ?? []).some(message => message?.actor !== 'agent')) return null;
          if ((body.activity ?? []).some(entry =>
              entry?.messageId !== promptMessageId ||
              !['failed-after-response', 'failed-unconfirmed'].includes(entry?.stage))) return null;
          continue;
        }
        return null;
      }
      if (page.nextBeforeSeq === null) return null;
      beforeSeq = page.nextBeforeSeq;
    }
    return null;
  }
  api.inspectShutdownCleanedRetainedFailure = locked(async ({ childId, expectedHistoryHead }) => {
    requireId(childId, 'childId');
    const state = await loadState(childId);
    if (!expectedHistoryHead || state.seq !== expectedHistoryHead.seq || state.hash !== expectedHistoryHead.hash)
      return { ok: false };
    const found = await findShutdownCleanedRetainedFence(childId, state);
    return found ? { ok: true, ...found } : { ok: false };
  });
  api.settleShutdownCleanedRetainedFailure = locked(async ({ childId, parentTaskId, expectedHistoryHead, promptMessageId }) => {
    requireId(childId, 'childId');
    requireId(promptMessageId, 'prompt message');
    const state = await loadState(childId), record = state.record;
    if (!expectedHistoryHead || state.seq !== expectedHistoryHead.seq || state.hash !== expectedHistoryHead.hash ||
        record.parentTaskId !== parentTaskId)
      throw journalError('CONFLICT', 'Held session state changed before shutdown retained settlement');
    const found = await findShutdownCleanedRetainedFence(childId, state);
    if (!found || found.promptMessageId !== promptMessageId)
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'Shutdown cleanup fence could not be verified');
    const payload = { kind: 'record', meta: { ...metadata(record), status: 'failed',
      progress: { kind: 'status', status: 'failed',
        title: 'Desktop stopped the previous session after a retained failure',
        observedAt: new Date().toISOString() } }, messages: [], activity: [],
      shutdownRetainedSettlement: { schema: 1, promptMessageId, cleanupProofSeq: found.cleanupProofSeq } };
    const candidate = structuredClone(state);
    apply(candidate, { seq: state.seq + 1, body: payload });
    sealProjection(payload, candidate);
    const ack = await journal(childId).append(payload);
    candidate.seq = ack.seq; candidate.hash = ack.hash; candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
    await publishProjection(candidate); remember(childId, candidate);
    return ack;
  });
  api.verifyResumeAttemptFence = locked(async ({ childId, attemptId, expectedHistoryHead, allowPromptFailureEvidence = false }) => {
    requireId(childId, 'childId');
    requireId(attemptId, 'attemptId');
    const state = await loadState(childId);
    if (!expectedHistoryHead || state.seq !== expectedHistoryHead.seq || state.hash !== expectedHistoryHead.hash) {
      throw journalError('CONFLICT', 'the interrupted resume journal changed');
    }
    return verifyResumeAttemptFenceLocked(state, attemptId, { allowPromptFailureEvidence });
  });
  api.settleInterruptedResumeForReplacement = locked(async ({
    childId, parentTaskId, attemptId, expectedBinding, expectedHistoryHead, resumeDrainProof = null,
    allowHistoricalScopeDrain = false, sameBoot = null, confinedDrainVerified = false, neverLaunchedVerified = false, verifyQuiescent,
  }) => {
    requireId(childId, 'childId');
    requireId(attemptId, 'attemptId');
    const state = await loadState(childId);
    if (!expectedHistoryHead || state.seq !== expectedHistoryHead.seq || state.hash !== expectedHistoryHead.hash)
      throw journalError('CONFLICT', 'Held interrupted resume changed before verified closure');
    const record = state.record;
    const fenceCheck = await verifyResumeAttemptFenceLocked(state, attemptId, { allowPromptFailureEvidence: true });
    if (!fenceCheck.ok) {
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'Output or recovery hold prevents closing interrupted resume');
    }
    let scopeDigest = 'confined-drained';
    let neverLaunched = false;
    if (record.accessMode === 'trusted-full-host') {
      const unlaunchedDigest = !fenceCheck.neverLaunchedReceipt && neverLaunchedVerified !== true ? null
        : trustedHostUnlaunchedResumeDigest(resumeDrainProof, childId, attemptId, record.binding);
      const digestFromProof = unlaunchedDigest ?? trustedHostUnboundScopeDigest(resumeDrainProof, childId);
      const scopeOk = unlaunchedDigest !== null ||
        trustedHostScopeProvesResumeDrain(resumeDrainProof, childId, attemptId, record.binding) ||
        (allowHistoricalScopeDrain === true &&
          trustedHostScopeProvesHistoricalResumeDrain(resumeDrainProof, childId, attemptId, record.binding,
            { priorBindingClosedBeforeClaim: fenceCheck.priorBindingClosedBeforeClaim, sameBoot }));
      if (!scopeOk || digestFromProof === null) {
        throw journalError('RESUME_RECONCILIATION_REQUIRED', 'Trusted-host resume scope drain could not be verified');
      }
      scopeDigest = digestFromProof;
      neverLaunched = unlaunchedDigest !== null;
    } else if (confinedDrainVerified !== true ||
        fenceCheck.priorBindingClosedBeforeClaim !== true ||
        (record.resumeState?.contactPossible === true && fenceCheck.postClaimTransportEmpty !== true)) {
      throw journalError('RESUME_RECONCILIATION_REQUIRED', 'Confined resume transport drain could not be verified');
    } else {
      neverLaunched = fenceCheck.neverLaunchedReceipt === true;
    }
    return legacy.settleInterruptedResumeForReplacement({
      childId, parentTaskId, attemptId, expectedBinding, scopeDigest, neverLaunched, verifyQuiescent,
    });
  });
  api.appendEvidence = locked(async ({ childId, kind, ...body }) => {
    if (Object.hasOwn(body, 'retainedSessionCleanup'))
      throw journalError('INVALID_INPUT', 'Cleanup receipt carry-forward is host-owned');
    if (!['chunk','output-pending','turn-final','turn-failure','checkpoint','cleanup-proof','lease','lease-end','dispatch-operation','input-manifest','result-edition','target-binding','release-record','handoff-attempt','scope-gate','writer-job'].includes(kind)) throw journalError('INVALID_INPUT', 'Unknown evidence kind');
    if (kind === 'writer-job') validateWriterJobEvidence(body);
    if (kind === 'scope-gate' && (Object.hasOwn(body, 'evidenceId') || Object.hasOwn(body, 'projectionDigest')))
      throw journalError('INVALID_INPUT', 'Scope-gate journal fields are host-owned');
    if (kind === 'handoff-attempt') {
      requireId(body.creatorChildId, 'creator child');
      requireId(body.sourceChildId, 'source child');
      requireId(body.successorChildId, 'successor child');
      const isManual = body.manualAsIs === true;
      const keys = Object.keys(body).sort().join(',');
      const expectedManual = 'creatorChildId,manualAsIs,ownerEpoch,retainedStateDigest,schema,sourceChildId,successorChildId';
      const expectedNormal = 'creatorChildId,ownerEpoch,retainedStateDigest,schema,sourceChildId,successorChildId';
      const digestOk = isManual
        ? (body.retainedStateDigest === null || /^[a-f0-9]{64}$/.test(body.retainedStateDigest ?? ''))
        : /^[a-f0-9]{64}$/.test(body.retainedStateDigest ?? '');
      if (body.schema !== 1 || body.sourceChildId !== childId ||
          !Number.isSafeInteger(body.ownerEpoch) || body.ownerEpoch < 1 ||
          !digestOk ||
          (isManual ? keys !== expectedManual : keys !== expectedNormal))
        throw journalError('INVALID_INPUT', 'Invalid non-authoritative handoff attempt');
    }
    const state = await loadState(childId); const log = journal(childId);
    const payload = { kind, ...body }; payload.evidenceId = digest(JSON.stringify(payload));
    let prior;
    try { prior = JSON.parse(await readFileBounded(await evidenceIndex(childId, payload.evidenceId), 1024)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (prior !== undefined) {
      if (!prior || typeof prior !== 'object') throw journalError('STORE_CORRUPT', 'Invalid evidence index');
      let frame;
      try { frame = await log.readEntry(prior.seq); }
      catch (error) {
        if (error.code === 'ENOENT') throw journalError('STORE_CORRUPT', 'Indexed evidence frame is missing');
        throw error;
      }
      if (frame.hash !== prior.hash || frame.body.evidenceId !== payload.evidenceId) throw journalError('STORE_CORRUPT', 'Invalid evidence index');
      if (kind === 'scope-gate') {
        const gate = checkedScopeGates(state).find(entry => entry.gateId === body.gateId);
        // A historical intent receipt cannot authorize a second release byte.
        // Once the gate advances, even a repeated prepare is stale. A repeated
        // retirement is safe to acknowledge as an already-recorded fact.
        if (!gate || body.stage === 'execution-possible' ||
            (body.stage === 'prepared' && (gate.intentRecorded || gate.retired)))
          throw journalError('CONFLICT', 'Scope-gate transition cannot be replayed');
      }
      return { seq: prior.seq, hash: prior.hash, durable: true, deduplicated: true };
    }
    if (state.pendingScanExhausted && ['chunk', 'output-pending', 'turn-final'].includes(kind))
      throw journalError('OUTPUT_HISTORY_UNVERIFIED', 'Output history could not be checked for a pending character');
    // A new final cannot claim bytes without durable chunks. Keep exact prior
    // evidence retries idempotent, including after a later prompt starts; do
    // not silently rewrite or invalidate legacy projections during replay.
    if (kind === 'chunk' && state.pendingOutput?.promptMessageId === body.promptMessageId &&
        state.pendingOutput.jobId === body.jobId) {
      if (state.pendingOutput.conflict === true)
        throw journalError('CONFLICT', 'Output is held by a pending conflict');
      if (body.fragments?.[0] && !fragmentResolvesPending(state.pendingOutput, body.fragments[0]))
        throw journalError('CONFLICT', 'Output fragment does not resolve the pending character');
    }
    if (kind === 'turn-final' && ((state.pendingOutput?.promptMessageId === body.promptMessageId &&
        state.pendingOutput.jobId === body.jobId) || (state.output?.pending !== undefined &&
        state.output.promptMessageId === body.promptMessageId)))
      throw journalError('CONFLICT', 'Final output has a pending character');
    if (kind === 'turn-final' &&
        (!state.output || state.output.promptMessageId !== body.promptMessageId || state.output.lastOrdinal === -1) &&
        (body.fragments !== 0 || body.bytes !== 0 || body.sha256 !== digest(''))) {
      throw journalError('CONFLICT', 'Final output claims bytes without durable fragments');
    }
    const candidate = structuredClone(state);
    apply(candidate, { seq: state.seq + 1, body: payload });
    sealProjection(payload, candidate);
    if (kind === 'output-pending') {
      try {
        await publishFile(pendingIndex(childId), JSON.stringify({ schema: 1, childId,
          seq: state.seq + 1, evidenceId: payload.evidenceId }), { replace: true });
      } finally { forget(childId); }
      await fault?.('pending-output-index-prepared');
    }
    let contractRefs;
    if (CONTRACT_KINDS.includes(kind)) {
      contractRefs = await readContractIndex(childId, log, { seq: state.seq }, {});
      await publishContractIndex(childId, { ...contractRefs, [kind]: { seq: state.seq + 1, evidenceId: payload.evidenceId, pending: true, previous: contractRefs[kind] ?? null } });
      await fault?.('contract-index-prepared');
    }
    const ack = await log.append(payload); const frame = await log.readEntry(ack.seq);
    if (contractRefs) await publishContractIndex(childId, { ...contractRefs, [kind]: { seq: ack.seq, evidenceId: payload.evidenceId } });
    candidate.seq = ack.seq; candidate.hash = ack.hash;
    // A pending character is intentionally absent from the legacy projection.
    // Leaving the previous projection in place lets both old readers replay it
    // and this reader reconstruct it from the journal.
    if (kind !== 'output-pending') {
      candidate.checkpointSeq = ack.seq; candidate.checkpointHash = ack.hash;
      candidate.checkpointIncludesOutputReconciliation = false;
      const deferCheckpoint = kind === 'chunk' && state.pendingOutput === undefined &&
        state.output?.pending === undefined && Number.isSafeInteger(state.projectedSeq) &&
        ack.seq - state.projectedSeq < CHUNK_CHECKPOINT_FRAMES;
      if (!deferCheckpoint) await publishProjection(candidate);
    }
    await indexEvidence(childId, frame); remember(childId, candidate); return ack;
  });
  api.putArtifact = locked(async ({ childId, content }) => { await loadState(childId); return journal(childId).putArtifact(content); });
  api.readArtifact = locked(async ({ childId, ...ref }) => { await loadState(childId); return journal(childId).readArtifact(ref); });
  // A bounded artifact read. The artifact bytes are immutable and their
  // digest is checked by the caller, so a foreground read that asks for a
  // chunk must give up with a typed busy result instead of waiting behind an
  // unrelated writer without a bound.
  api.readArtifactBounded = async ({ childId, waitMs = SNAPSHOT_LOCK_WAIT_MS, ...ref }) => {
    requireId(childId, 'childId');
    const boundedWait = Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : SNAPSHOT_LOCK_WAIT_MS;
    return withJournalLock(root, async () => { await loadState(childId); return journal(childId).readArtifact(ref); },
      { waitMs: boundedWait, label: 'readArtifact', onTiming: recordLockHold });
  };
  // Resolve the latest authenticated contract directly through its journal
  // index; callers need not scan or expose the child's conversation history.
  api.readContract = locked(async ({ childId, kind }) => {
    if (!CONTRACT_KINDS.includes(kind)) throw journalError('INVALID_INPUT', 'Invalid contract kind');
    const state = await loadState(childId);
    const log = journal(childId);
    const refs = await readContractIndex(childId, log, { seq: state.seq }, {});
    const ref = refs[kind];
    if (!ref) return null;
    const frame = await log.readEntry(ref.seq);
    if (frame.body.kind !== kind || frame.body.evidenceId !== ref.evidenceId)
      throw journalError('STORE_CORRUPT', 'Contract reference diverged from journal');
    if (kind === 'dispatch-operation') return structuredClone(boundDispatchOperation(state, frame.body));
    return structuredClone(frame.body);
  });
  // The host calls this only for an artifact reference from a previously
  // parent-bound reply snapshot. Artifacts are immutable and readArtifact
  // checks their size and digest, so this display-only read need not wait for
  // unrelated child journal writes. Ordinary evidence reads remain locked.
  api.readPreviewArtifact = async ({ childId, ...ref }) => {
    requireId(childId, 'childId');
    return journal(childId).readArtifact(ref);
  };
  return Object.freeze(api);
}

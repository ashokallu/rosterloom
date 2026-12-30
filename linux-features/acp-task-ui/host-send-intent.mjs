// Durable logical send intent. The caller mints intentId once. The digest is a
// separate canonical identity. Reservation happens under the transfer ledger
// root lock, in a namespace that is not a transfer lane.
import path from "node:path";
import { unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { publishFile, readFileBounded, digest, journalError, JOURNAL_LIMITS } from "./child-task-journal.mjs";
import { classifyFailureView, differingDigestFields, readVersionedRecord } from "./host-release-contracts.mjs";

const MAX_RECORD = 512 * 1024;
// Host-captured evidence grows with the checkout, not with the prompt: a
// baseline holds a row for every changed, untracked and ignored path. A record
// that would exceed MAX_RECORD keeps the large fields in content-addressed
// files and stores only their digest and length, both covered by the record
// integrity. The ceiling bounds an untrusted read; it is not a prompt policy.
const EVIDENCE_FIELDS = Object.freeze(["baseline", "inputsManifest", "targetReceipt"]);
const MIN_EXTERNAL_EVIDENCE = 64 * 1024;
export const MAX_SEND_INTENT_EVIDENCE = 128 * 1024 * 1024;
const EVIDENCE_HASH = /^[a-f0-9]{64}$/u;
const INTENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SEQUENCE_FILE = 'settlement-sequence.json';
const SEQUENCE_SCHEMA = 1;
const MAX_SEQUENCE = 1_000_000_000;
export const SETTLEMENT_ROUTE_FIELDS = Object.freeze([
  'accessMode', 'agentKind', 'effortId', 'modelId', 'provider', 'runtimeDigest', 'targetId',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validSettlementRoute(value) {
  return isPlainObject(value) &&
    Object.keys(value).sort().join(',') === SETTLEMENT_ROUTE_FIELDS.join(',');
}

function mint(prefix) {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

export function intentKey(parentTaskId, intentId) {
  if (typeof parentTaskId !== "string" || !parentTaskId || !INTENT_ID.test(intentId ?? "")) {
    throw journalError("INVALID_INPUT", "Send intent needs a parent task and intent id");
  }
  return digest(JSON.stringify(["send-intent", parentTaskId, intentId]));
}

export function decideSendIntent(existing, claim, { bootId }) {
  if (!existing) {
    const operationId = mint("op");
    const childId = claim.childId ?? mint("ct");
    const promptMessageId = claim.promptMessageId ?? mint("m");
    return {
      action: "create",
      role: "owner",
      record: {
        schema: 1, namespace: "send-intent", intentId: claim.intentId, parentTaskId: claim.parentTaskId,
        requestDigest: claim.requestDigest, fieldDigests: claim.fieldDigests, operationId, childId,
        promptMessageId, state: "preparing", delivery: "not-dispatched", contactPossible: false,
        tombstone: false, dispatcherBootId: bootId, receipt: null, inputsDigest: claim.inputsDigest ?? null,
        ...(claim.readOnlyBranch ? { readOnlyBranch: claim.readOnlyBranch } : {}),
        createdAt: claim.at, updatedAt: claim.at,
      },
    };
  }
  if (existing.schema !== 1) {
    throw journalError("CONTRACT_UNSUPPORTED", "Unknown send-intent version is readable but cannot execute");
  }
  if (existing.tombstone === true || existing.state === "expired") {
    return { action: "return", role: "follower", view: publicView(existing, "expired") };
  }
  const fields = differingDigestFields(existing.fieldDigests, claim.fieldDigests);
  const declared = fields.filter((field) => field !== "inputBytes");
  const storedBytes = existing.fieldDigests?.inputBytes;
  const claimedBytes = claim.fieldDigests?.inputBytes;
  if (declared.length || (storedBytes && claimedBytes && storedBytes !== claimedBytes)) {
    const names = declared.length ? declared : ["inputBytes"];
    return { action: "conflict", fields: names, message: `Send intent conflicts on: ${names.join(", ")}` };
  }
  if (existing.state === "settled" && existing.receipt) {
    return { action: "return", role: "follower", view: publicView(existing, "replay") };
  }
  if (existing.dispatcherBootId === bootId && existing.state !== "settled") {
    return { action: "return", role: "follower", view: publicView(existing, "same-operation") };
  }
  // A published follow-up belongs to the original queue owner. A new host
  // must replay or recover that record, not take over its dispatcher.
  if (existing.followUpPublished === true && ["preparing", "reserved"].includes(existing.state)) {
    return { action: "return", role: "follower", view: publicView(existing, "same-operation") };
  }
  if (existing.contactPossible === true && existing.state !== "settled") {
    return { action: "return", role: "follower", view: publicView(existing, "held") };
  }
  return {
    action: "resume",
    role: "owner",
    record: { ...existing, dispatcherBootId: bootId, updatedAt: claim.at, state: existing.state === "reserved" ? "preparing" : existing.state },
  };
}

// Proofs, minted by Council custody, that this host never called the adapter.
function provesNoContact(proof) {
  if (proof?.kind === "live_stop_before_call") return true;
  return proof?.kind === "recovery_existing_marker_only" && proof.intactLog === true &&
    proof.enforceRecord === true && proof.contraryEvidence !== true;
}

// Phase 4 §6.7: lowers the contact marker without settling, so the operation that owns the intent still records
// its own outcome, and an intent left by a stopped host is no longer held against replay.
function retractContactMarker(record, patch) {
  if (!provesNoContact(patch.hostProof) || patch.settled !== undefined || patch.invoked !== undefined ||
      patch.contactPossible !== undefined) {
    throw journalError("CONFLICT", "Contact retraction requires a host proof of no contact and nothing else");
  }
  // A settled intent is never dispatched again; its receipt stands.
  if (record.state === "settled") return record;
  if (record.contactPinned === true) {
    throw journalError("CONFLICT", "A later attempt restored this contact marker");
  }
  if (!["preparing", "reserved", "contact-possible"].includes(record.state) ||
      !["not-dispatched", "invoked-unconfirmed"].includes(record.delivery)) {
    throw journalError("CONFLICT", "Only an uninvoked send intent can retract its contact marker");
  }
  if (record.contactPossible !== true) return record;
  return { ...record, updatedAt: patch.at, contactPossible: false, delivery: "not-dispatched",
    state: record.state === "contact-possible" ? "reserved" : record.state };
}

/**
 * Adapts a send-intent ledger to the custody `sendIntentRetractor` callback. `ok: false` keeps the custody
 * record's retraction pending, which leaves the intent held against replay.
 */
export function createSendIntentRetractor({ ledger }) {
  return async ({ intentId, parentTaskId, taskId, provenNoContact, proof } = {}) => {
    const parent = parentTaskId ?? taskId;
    if (provenNoContact !== true) return { ok: false, reason: "unproven" };
    if (typeof parent !== "string" || !parent || typeof intentId !== "string" || !intentId) {
      return { ok: false, reason: "intent-unidentified" };
    }
    try {
      const view = await ledger.updateSendIntent(parent, intentId, { provenNoContact: true, hostProof: proof ?? null });
      return { ok: true, status: view.state === "settled" ? "settled" : "retracted" };
    } catch (error) {
      // Without a send intent there is no older marker to retract.
      if (error?.code === "NOT_FOUND") return { ok: true, status: "absent" };
      return { ok: false, reason: error?.code === "CONFLICT" ? "conflict" : "unavailable" };
    }
  };
}

export function transitionSendIntent(record, patch) {
  if (!record || record.tombstone === true) throw journalError("CONFLICT", "Send intent is expired");
  if (record.schema !== 1) throw journalError("CONTRACT_UNSUPPORTED", "Unknown send-intent version cannot execute");
  if (patch.provenNoContact === true && patch.hostProof !== undefined) return retractContactMarker(record, patch);
  if (patch.requireInvokedPrompt === true && (record.state !== "prompt-invoked" || record.fenceHold === true)) {
    throw journalError("CONFLICT", "Send intent no longer owns an invoked prompt");
  }
  if (patch.requireNoContact === true && (patch.settled !== true ||
      !["preparing", "reserved"].includes(record.state) || record.contactPossible === true ||
      record.followUpPublished === true)) {
    throw journalError("CONFLICT", "Send intent may already have been dispatched");
  }
  if (["settlementRoute", "settlementSequence", "settlementIdentityUnavailable", "settlementIdentityReason"]
    .some(field => patch[field] !== undefined)) {
    throw journalError("INVALID_INPUT", "Host settlement identity is not caller-writable");
  }
  if (patch.retire === true) {
    if (patch.authorized !== true || record.state !== "settled") {
      throw journalError("CONFLICT", "Only an authorized retention rule can retire this intent");
    }
    return { ...record, tombstone: true, state: "expired", updatedAt: patch.at, receipt: record.receipt };
  }
  if (record.state === "settled" && patch.fenceHold===true) return {...record,fenceHold:true};
  if (patch.scopePublication !== undefined) {
    const proof = patch.scopePublication;
    const receipt = record.receipt?.json;
    const durable = ref => Number.isSafeInteger(ref?.seq) && ref.seq > 0 && /^[a-f0-9]{64}$/u.test(ref.hash ?? "");
    if (record.fenceHold || !requiresScopePublication(record) || record.contactPossible !== true ||
        !receipt || receipt.childId !== record.childId || receipt.intentId !== record.intentId ||
        receipt.intentDeliveryUnresolved === true ||
        (receipt.promptMessageId != null && receipt.promptMessageId !== record.promptMessageId) ||
        (receipt.delivery != null && receipt.delivery !== record.delivery) ||
        proof?.operationId !== record.operationId || proof.promptMessageId !== record.promptMessageId ||
        proof.requestDigest !== record.requestDigest || !durable(proof.operationEvidence) ||
        (record.targetReceipt.mode === "isolated-worktree" && !durable(proof.targetBindingEvidence)) ||
        (record.scopePublication && JSON.stringify(record.scopePublication) !== JSON.stringify(proof)))
      throw journalError("CONFLICT", "Scope publication must confirm this settled operation");
    return { ...record, scopePublication: structuredClone(proof) };
  }
  if (record.state === "held" && (patch.invoked||patch.contactPossible)) throw journalError("CONFLICT","Held operation cannot invoke again");
  if (record.state === "settled") {
    if (patch.contactPossible || patch.invoked || patch.held || patch.baseline || patch.inputsDigest ||
        (patch.receipt && JSON.stringify(patch.receipt) !== JSON.stringify(record.receipt))) {
      throw journalError("CONFLICT", "Settled send intent is immutable");
    }
    return record;
  }
  const next = { ...record, updatedAt: patch.at };
  if (patch.noTransportRefusal === true) {
    const receipt = patch.receipt;
    if (record.state !== "prompt-invoked" || record.contactPossible !== true ||
        record.delivery !== "invoked-unconfirmed" || patch.held !== true ||
        receipt?.ok !== false || receipt.code !== "prompt_pre_write_refused" ||
        receipt.delivery !== "not-dispatched" || receipt.childId !== record.childId ||
        receipt.intentId !== record.intentId)
      throw journalError("CONFLICT", "No-transport refusal must identify the exact unconfirmed invocation");
    // Keep the replay hold and the delivery rank. The witness only says this
    // operation did not change the effective scope.
    next.noTransportRefusal = true;
  }
  if (patch.provenNoContact === true) {
    // A proven pre-transport refusal may retract the optimistic contact marker
    // this dispatcher wrote before invoking the adapter. The proof is minted
    // only by the adapter for a local error that started no transport, so the
    // rank can be lowered back to "not-dispatched" without inviting a replay
    // of any message a provider may have seen.
    if (patch.settled !== true ||
        !["preparing", "reserved", "contact-possible"].includes(record.state)) {
      throw journalError("CONFLICT", "A proven no-contact settlement requires an uninvoked send intent");
    }
    if (!patch.receipt && !next.receipt) throw journalError("CONFLICT", "Settled intent requires a receipt");
    next.contactPossible = false;
    next.delivery = "not-dispatched";
    next.state = "settled";
    next.receipt = patch.receipt ?? next.receipt;
    return next;
  }
  if (patch.inputsDigest) next.inputsDigest = patch.inputsDigest;
  if (patch.baseline) next.baseline = patch.baseline;
  if (patch.inputsManifest) next.inputsManifest = structuredClone(patch.inputsManifest);
  if (patch.targetReceipt) next.targetReceipt = structuredClone(patch.targetReceipt);
  if (patch.bootstrapDigest) next.bootstrapDigest = patch.bootstrapDigest;
  if (patch.contactPossible === true) {
    if (record.state === "settled") throw journalError("CONFLICT", "Settled intent cannot be recontacted");
    next.contactPossible = true;
    if (record.state === "preparing" || record.state === "reserved") next.state = "contact-possible";
    if (patch.contactPinned === true) next.contactPinned = true;
    // Contact may already have reached the provider. The intent can no longer
    // claim that it was definitely not dispatched: a caller that reads
    // "not-dispatched" after contact treats an uncertain delivery as safe to
    // retry and sends the same message twice. The contract vocabulary has no
    // "uncertain" delivery, so the intent takes the rank that means "may have
    // been invoked, not confirmed".
    if (DELIVERY_RANK[next.delivery] < DELIVERY_RANK["invoked-unconfirmed"]) next.delivery = "invoked-unconfirmed";
  }
  if (patch.invoked === true) {
    if (next.contactPossible !== true && record.contactPossible !== true) {
      throw journalError("CONFLICT", "Invocation requires a contact-possible marker");
    }
    if ((patch.childId && patch.childId !== record.childId) ||
        (patch.promptMessageId && patch.promptMessageId !== record.promptMessageId))
      throw journalError("CONFLICT", "Reserved prompt and child identities cannot change");
    next.state = "prompt-invoked";
    if (DELIVERY_RANK[next.delivery] < 1) next.delivery = "invoked-unconfirmed";
  }
  if (patch.delivery && DELIVERY_RANK[patch.delivery] > DELIVERY_RANK[next.delivery] && patch.delivery !== "not-dispatched") {
    next.delivery = patch.delivery;
  }
  if (patch.receipt) next.receipt = patch.receipt;
  if (patch.held === true) {
    next.state = "held";
  }
  if (patch.settled === true) {
    if (!patch.receipt && !next.receipt) throw journalError("CONFLICT", "Settled intent requires a receipt");
    next.state = "settled";
    next.receipt = patch.receipt ?? next.receipt;
  }
  return next;
}

const DELIVERY_RANK = { "not-dispatched": 0, "invoked-unconfirmed": 1, "local-write-complete": 2, "response-observed": 3 };

function requiresScopePublication(record) {
  return record.state === "settled" && record.receipt?.ok === true && record.targetReceipt?.writeScope != null &&
    ["isolated-worktree", "current-branch"].includes(record.targetReceipt.mode) &&
    ["local-write-complete", "response-observed"].includes(record.delivery);
}

export function publicView(record, disposition) {
  // A record that was written before the ledger raised its delivery rank can
  // still claim "not-dispatched" while it is contact-possible. No caller may
  // read that pair as a safe retry: once contact was possible the delivery is
  // unknown, so the public view normalizes the older pair to "uncertain"
  // without rewriting the durable record (the rank cannot be lowered).
  const delivery = record.contactPossible === true && record.delivery === "not-dispatched"
    ? "uncertain" : record.delivery;
  // A held intent whose receipt proves this host never dispatched still cannot
  // be replayed as "not-dispatched": the ledger already crossed the contact
  // boundary elsewhere, and the delivery rank forbids lowering it. Expose one
  // consistent representation instead of two contradictory ones: the receipt
  // keeps its proof but names the only safe next step, a new intentId.
  const heldContactReceipt = record.receipt != null && record.state === "held" &&
    record.contactPossible === true && record.receipt.delivery === "not-dispatched"
    ? { ...record.receipt, newIntentIdRequired: true, intentDeliveryUnresolved: true }
    : record.receipt;
  const scopePublicationPending = requiresScopePublication(record) && record.scopePublication == null;
  const view = {
    schema: record.schema,
    intentId: record.intentId,
    operationId: record.operationId,
    childId: record.childId,
    promptMessageId: record.promptMessageId,
    requestDigest: record.requestDigest,
    fieldDigests: record.fieldDigests,
    state: record.state,
    delivery,
    contactPossible: record.contactPossible === true,
    settlementRoute: record.settlementRoute ?? null,
    settlementSequence: record.settlementSequence ?? null,
    settlementIdentityUnavailable: record.settlementIdentityUnavailable === true,
    settlementIdentityReason: record.settlementIdentityReason ?? null,
    inputsDigest: record.inputsDigest ?? null,
    ...(record.readOnlyBranch ? { readOnlyBranch: record.readOnlyBranch } : {}),
    // Queue-publication crash window: "publishing" is the durable phase marker
    // written before the queue record and cleared after its published mark.
    // Recovery uses it to tell an interrupted publication from an unpublished
    // reservation; a published record is never replayed.
    publishing: record.publishing === true,
    publishingAt: record.publishingAt ?? null,
    followUpPublished: record.followUpPublished === true,
    disposition,
    classification: classifyFailureView(record),
    receipt: record.fenceHold || scopePublicationPending ? null : heldContactReceipt,
    fenceHold: record.fenceHold === true,
    scopePublicationPending,
    noTransportRefusal: record.noTransportRefusal === true,
    baseline: record.baseline ?? null,
    inputsManifest: record.inputsManifest ?? null,
    targetReceipt: record.targetReceipt ?? null,
    readable: true,
    executable: record.schema === 1 && !record.tombstone && record.state !== "held" && !record.fenceHold,
  };
  if (disposition === "held" || record.state === "held" || record.schema !== 1 || record.fenceHold) view.held = true;
  if (disposition === "expired" || record.tombstone === true) view.expired = true;
  if (disposition === "replay") view.replay = true;
  return view;
}

export function attachSendIntent(ledger, { root, locked, bootId }) {
  const fileFor = (parentTaskId, intentId) => path.join(root, "send-intents", `${intentKey(parentTaskId, intentId)}.json`);
  const sequenceFile = path.join(root, SEQUENCE_FILE);
  async function allocateSettlementSequence() {
    let last = 0;
    try {
      const parsed = JSON.parse((await readFileBounded(sequenceFile, 4096)).toString('utf8'));
      const { checksum, ...body } = parsed;
      if (!isPlainObject(body) || body.schema !== SEQUENCE_SCHEMA ||
          !Number.isSafeInteger(body.last) || body.last < 0 || body.last >= MAX_SEQUENCE ||
          checksum !== digest(JSON.stringify(body))) {
        throw journalError('STORE_CORRUPT', 'Settlement sequence is corrupt');
      }
      last = body.last;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const next = last + 1;
    const body = { schema: SEQUENCE_SCHEMA, last: next };
    await publishFile(sequenceFile, JSON.stringify({ ...body, checksum: digest(JSON.stringify(body)) }),
      { replace: true });
    return next;
  }
  const evidenceFile = (key, field, sha256) =>
    path.join(root, "send-intents", "evidence", `${key}.${field}.${sha256}.json`);
  // The references of the last record read or written under the root lock. Every
  // write follows a read of the same intent in the same lock, so this names the
  // files a write supersedes.
  let loadedEvidence = { key: null, refs: {} };

  async function readEvidence(key, field, ref) {
    if (!EVIDENCE_FIELDS.includes(field) || !isPlainObject(ref) || !EVIDENCE_HASH.test(ref.sha256 ?? "") ||
        !Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > MAX_SEND_INTENT_EVIDENCE)
      throw journalError("STORE_CORRUPT", "Send intent evidence reference is malformed");
    let raw;
    try { raw = await readFileBounded(evidenceFile(key, field, ref.sha256), ref.bytes); }
    catch (error) {
      // ENOENT means "no intent" to readIntent callers. A record whose evidence
      // is missing must never look like an unused intent.
      if (error.code === "ENOENT") throw journalError("STORE_CORRUPT", `Send intent ${field} evidence is missing`);
      throw error;
    }
    if (raw.length !== ref.bytes || digest(raw) !== ref.sha256)
      throw journalError("STORE_CORRUPT", `Send intent ${field} evidence failed its integrity check`);
    return raw;
  }
  async function restoreEvidence(key, body) {
    if (body.schema !== 1 || body.evidence === undefined) return body;
    const { evidence, ...record } = body;
    if (!isPlainObject(evidence) || Object.keys(evidence).some(field => Object.hasOwn(record, field)))
      throw journalError("STORE_CORRUPT", "Send intent evidence is ambiguous");
    for (const [field, ref] of Object.entries(evidence))
      record[field] = JSON.parse((await readEvidence(key, field, ref)).toString("utf8"));
    loadedEvidence = { key, refs: evidence };
    return record;
  }
  // Evidence is durable before the record that names it. A crash between the
  // two leaves an unreferenced file, never a record without its evidence.
  async function externalizeEvidence(key, body) {
    const stored = { ...body }, evidence = {};
    for (const field of EVIDENCE_FIELDS) {
      if (body[field] == null) continue;
      const content = Buffer.from(JSON.stringify(body[field]));
      if (content.length < MIN_EXTERNAL_EVIDENCE) continue;
      // An isolated worktree settles by copying this baseline into a journal
      // artifact. Refuse one that cannot be copied now, before any contact.
      const limit = field === "baseline" && body.targetReceipt?.mode === "isolated-worktree"
        ? JOURNAL_LIMITS.artifactBytes : MAX_SEND_INTENT_EVIDENCE;
      if (content.length > limit)
        throw journalError("INVALID_INPUT", `Send intent ${field} evidence exceeds its ${limit}-byte bound`);
      const ref = { sha256: digest(content), bytes: content.length };
      const known = loadedEvidence.key === key && loadedEvidence.refs[field]?.sha256 === ref.sha256;
      if (!known) await publishFile(evidenceFile(key, field, ref.sha256), content, { replace: true });
      evidence[field] = ref;
      delete stored[field];
    }
    return { ...stored, evidence };
  }
  async function readIntent(parentTaskId, intentId) {
    loadedEvidence = { key: null, refs: {} };
    let raw;
    try { raw = await readFileBounded(fileFor(parentTaskId, intentId), MAX_RECORD); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    const parsed = JSON.parse(raw);
    const { integrity, ...body } = parsed;
    if (body.namespace !== "send-intent" || body.intentId !== intentId || body.parentTaskId !== parentTaskId ||
        digest(JSON.stringify(body)) !== integrity) {
      throw journalError("STORE_CORRUPT", "Send intent integrity failed");
    }
    if(body.schema===1 && !readVersionedRecord("dispatch-operation",body).ok) throw journalError("STORE_CORRUPT","Invalid send intent contract");
    return restoreEvidence(intentKey(parentTaskId, intentId), body);
  }
  const encodeIntent = body => JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) });
  async function writeIntent(body) {
    const key = intentKey(body.parentTaskId, body.intentId);
    let encoded = encodeIntent(body), refs = {};
    if (Buffer.byteLength(encoded) > MAX_RECORD) {
      const stored = await externalizeEvidence(key, body);
      refs = stored.evidence;
      encoded = encodeIntent(stored);
    }
    if (Buffer.byteLength(encoded) > MAX_RECORD) throw journalError("INVALID_INPUT", "Send intent record exceeds its bound");
    await publishFile(fileFor(body.parentTaskId, body.intentId), encoded, { replace: true });
    const superseded = loadedEvidence.key === key ? loadedEvidence.refs : {};
    loadedEvidence = { key, refs };
    for (const [field, ref] of Object.entries(superseded)) {
      if (refs[field]?.sha256 === ref.sha256) continue;
      // Cleanup only. The published record no longer names this file.
      try { await unlink(evidenceFile(key, field, ref.sha256)); } catch { /* a later write has nothing to repair */ }
    }
  }
  async function reserveSendIntent(claim) {
    if (!claim?.requestDigest || !claim.fieldDigests) throw journalError("INVALID_INPUT", "Send intent reservation needs a digest");
    intentKey(claim.parentTaskId, claim.intentId);
    const frozenClaim = structuredClone(claim);
    return locked(async () => {
      const existing = await readIntent(frozenClaim.parentTaskId, frozenClaim.intentId);
      const decision = decideSendIntent(existing, { ...frozenClaim, at: new Date().toISOString() }, { bootId });
      if (decision.action === "conflict") {
        const error = journalError("CONFLICT", decision.message);
        error.fields = decision.fields;
        throw error;
      }
      if (decision.action === "return") return { ...decision.view, role: decision.role };
      await writeIntent(decision.record);
      return { ...publicView(decision.record, decision.action === "resume" ? "resumed" : "reserved"), role: "owner" };
    });
  }
  async function readSendIntent(parentTaskId, intentId) {
    return locked(async () => {
      const record = await readIntent(parentTaskId, intentId);
      return record ? {...publicView(record, record.tombstone ? "expired" : "read"),dispatcherCurrent:record.dispatcherBootId===bootId} : null;
    });
  }
  // Whether one host instance dispatched both sends. A dispatcher identity
  // lasts for one ledger, and so for one set of host launch services.
  async function sendIntentsShareDispatcher(parentTaskId, firstIntentId, secondIntentId) {
    return locked(async () => {
      const [first, second] = [await readIntent(parentTaskId, firstIntentId), await readIntent(parentTaskId, secondIntentId)];
      return typeof first?.dispatcherBootId === "string" && first.dispatcherBootId === second?.dispatcherBootId;
    });
  }
  async function updateSendIntent(parentTaskId, intentId, patch) {
    return locked(async () => {
      const record = await readIntent(parentTaskId, intentId);
      if (!record) throw journalError("NOT_FOUND", "Send intent does not exist");
      if (patch.requireCurrentDispatcher === true && record.dispatcherBootId !== bootId)
        throw journalError("CONFLICT", "Send intent dispatcher has changed");
      const next = transitionSendIntent(record, { ...patch, at: new Date().toISOString() });
      await writeIntent(next);
      return publicView(next, next.state === "held" ? "held" : next.state === "settled" ? "settled" : "updated");
    });
  }
  async function publishQueuedSendIntent(parentTaskId, intentId, publish) {
    if (typeof publish !== "function") throw journalError("INVALID_INPUT", "Queue publication is required");
    // The journal lock is deliberately held across the queue-record I/O. The
    // publication is a createOnly link, so a concurrent publisher cannot create
    // a second record; keeping the lock also makes the marker sequence (write
    // marker, publish, mark published) linear, so a reader never observes a
    // completed phase for a record another publisher is still creating.
    return locked(async () => {
      const record = await readIntent(parentTaskId, intentId);
      if (!record) throw journalError("NOT_FOUND", "Send intent does not exist");
      if (record.dispatcherBootId !== bootId || record.contactPossible === true ||
          !["preparing", "reserved"].includes(record.state))
        throw journalError("CONFLICT", "Send intent cannot publish this follow-up");
      if (record.followUpPublished === true)
        throw journalError("CONFLICT", "Send intent follow-up is already published");
      // A marker without a published record is the crash window: the previous
      // publisher died after its durable marker and before its published mark.
      // Queue publication is createOnly, so re-publishing proves at most one
      // durable record: either the link is created exactly once, or the
      // surviving record from the crashed publisher makes the link fail with
      // EEXIST. That EEXIST is the only recoverable case; a first-attempt EEXIST
      // is an identity collision and stays a refusal.
      const recoveringPublication = record.publishing === true;
      const marked = { ...record, publishing: true,
        publishingAt: record.publishingAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString() };
      await writeIntent(marked);
      let result;
      try {
        result = await publish();
      } catch (error) {
        if (recoveringPublication && error?.code === "EEXIST") {
          // The queue record survived the crashed publication. Mark the phase
          // published and let the caller resolve the durable queue record; it
          // is never replayed from this path.
          await writeIntent({ ...record, publishing: false, followUpPublished: true,
            updatedAt: new Date().toISOString() });
          return { recovered: "already-published" };
        }
        // A refused or failed publication is not a published record. Clear the
        // phase marker so recovery cannot mistake it for an in-flight
        // publication; the caller is responsible for removing a partial link.
        try {
          await writeIntent({ ...record, publishing: false, updatedAt: new Date().toISOString() });
        } catch { /* the original refusal is the actionable failure */ }
        throw error;
      }
      await writeIntent({ ...record, publishing: false, followUpPublished: true,
        updatedAt: new Date().toISOString() });
      return result;
    });
  }
  // Deterministic queue-publication recovery. The caller supplies the durable
  // queue-record state it observed: an existing record is the publication
  // proof (mark published, never replay), a missing record only clears the
  // interrupted marker so a retry publishes exactly once.
  async function recoverQueuedSendIntent(parentTaskId, intentId, { recordExists } = {}) {
    if (typeof recordExists !== "boolean")
      throw journalError("INVALID_INPUT", "Queue publication recovery needs the durable record state");
    return locked(async () => {
      const record = await readIntent(parentTaskId, intentId);
      if (!record) throw journalError("NOT_FOUND", "Send intent does not exist");
      if (record.followUpPublished === true) return publicView(record, "replay");
      if (record.publishing !== true) return publicView(record, "read");
      if (record.contactPossible === true)
        // Published queue ownership is pre-contact by construction. A marker
        // beside contact means the record is unsafe to recover automatically.
        throw journalError("CONFLICT", "Send intent queue publication is uncertain");
      const next = recordExists
        ? { ...record, publishing: false, followUpPublished: true, updatedAt: new Date().toISOString() }
        : { ...record, publishing: false, updatedAt: new Date().toISOString() };
      await writeIntent(next);
      return publicView(next, recordExists ? "replay" : "recovered");
    });
  }
  async function bindSettlementIdentity(parentTaskId, intentId, route) {
    return locked(async () => {
      const record = await readIntent(parentTaskId, intentId);
      if (!record) throw journalError("NOT_FOUND", "Send intent does not exist");
      if (record.settlementIdentityUnavailable === true) {
        return Object.freeze({ status: "held", reason: record.settlementIdentityReason ??
          "settlement identity is unavailable", settlementRoute: null, settlementSequence: null });
      }
      if (record.settlementRoute !== undefined || record.settlementSequence !== undefined) {
        if (!validSettlementRoute(record.settlementRoute) ||
            JSON.stringify(record.settlementRoute) !== JSON.stringify(route) ||
            !Number.isSafeInteger(record.settlementSequence)) {
          throw journalError("CONFLICT", "Settlement route or order does not match the reserved intent");
        }
        return Object.freeze({ status: "bound", settlementRoute: structuredClone(record.settlementRoute),
          settlementSequence: record.settlementSequence });
      }
      if (!validSettlementRoute(route)) throw journalError("INVALID_INPUT", "Settlement route is malformed");
      if (record.contactPossible === true || !["preparing", "reserved"].includes(record.state)) {
        throw journalError("CONFLICT", "Settlement identity must be bound before contact");
      }
      let sequence;
      try {
        sequence = await allocateSettlementSequence();
      } catch (error) {
        const held = {
          ...record,
          settlementIdentityUnavailable: true,
          settlementIdentityReason: error.code === 'STORE_CORRUPT' ? 'settlement-sequence-corrupt' : 'settlement-sequence-unavailable',
          updatedAt: new Date().toISOString(),
        };
        await writeIntent(held);
        return Object.freeze({ status: "held", reason: held.settlementIdentityReason,
          settlementRoute: null, settlementSequence: null });
      }
      const next = {
        ...record,
        settlementRoute: structuredClone(route),
        settlementSequence: sequence,
        updatedAt: new Date().toISOString(),
      };
      await writeIntent(next);
      return Object.freeze({ status: "bound", settlementRoute: structuredClone(next.settlementRoute),
        settlementSequence: next.settlementSequence });
    });
  }
  async function holdSettlementIdentity(parentTaskId, intentId, reason) {
    return locked(async () => {
      const record = await readIntent(parentTaskId, intentId);
      if (!record) throw journalError("NOT_FOUND", "Send intent does not exist");
      if (record.settlementRoute !== undefined || record.settlementSequence !== undefined) {
        return Object.freeze({ status: "bound", settlementRoute: structuredClone(record.settlementRoute),
          settlementSequence: record.settlementSequence });
      }
      if (record.contactPossible === true || !["preparing", "reserved"].includes(record.state)) {
        throw journalError("CONFLICT", "Settlement identity must be decided before contact");
      }
      const next = {
        ...record,
        settlementIdentityUnavailable: true,
        settlementIdentityReason: typeof reason === "string" && reason ? reason : "host-route-unavailable",
        updatedAt: new Date().toISOString(),
      };
      await writeIntent(next);
      return Object.freeze({ status: "held", reason: next.settlementIdentityReason,
        settlementRoute: null, settlementSequence: null });
    });
  }
  return { reserveSendIntent, readSendIntent, sendIntentsShareDispatcher, updateSendIntent, publishQueuedSendIntent,
    recoverQueuedSendIntent, bindSettlementIdentity, holdSettlementIdentity };
}

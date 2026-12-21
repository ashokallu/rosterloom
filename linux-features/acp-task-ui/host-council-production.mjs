// Production Council wiring: the mode is off until the owner's private config asks
// for observation or enforcement, and the host stays wired either way, so a first
// enablement needs no restart. The mode is the owner's private choice for the whole
// application, it is read again for every decision, and nothing else can widen it:
// no project, request, environment variable or CLI flag turns enforcement on.
//
// Under observation the host records what the rules would have decided and changes
// no routing result. Under enforcement the same decisions hold the send. Nothing here
// enrols, escalates, spawns or calls a provider.
//
// The evidence is a bounded local diagnostic journal, not the Phase 6 capture
// store: production has no frozen protocol or host snapshot, so nothing here can
// qualify for D10 or promotion. Records hold code tokens, enums and per-process
// counters, never request content, paths or identifiers.
//
// Under the owner's prospective protocol the factory also returns `capture`, which feeds the
// Phase 6 observer. host-council-capture.mjs owns what that keeps; the journal is unchanged.
//
// One process at a time writes an evidence directory, so the limits hold across
// processes and the lost-event counts have one owner. Another host counts what it
// misses and takes over once the writer is gone.
//
// Each journal writes its own hash-chained segment and never appends to an older
// one. A segment names the last record before it, so a torn, edited or missing
// predecessor is reported.
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { createGlobalCouncilPolicy, createLiveProductionActivation, digest, isOwnerPrivate, loadContract,
  loadProductionActivation, PRODUCTION_DIR, projectScopeOf } from "./host-council-policy.mjs";
import { createProductionCapture } from "./host-council-capture.mjs";

export const PRODUCTION_EVIDENCE_SCHEMA = "CouncilProductionDiagnostic.v1";
export const PRODUCTION_GAP_SCHEMA = "CouncilProductionGap.v1";
/** Across all sessions. Reaching a limit stops recording; nothing is rotated away. */
export const PRODUCTION_LIMITS = Object.freeze({ records: 5000, bytes: 4 * 1024 * 1024, files: 512 });

const UNQUALIFIED = Object.freeze({ qualification: "unqualified_diagnostic", d10Eligible: false, promotionEligible: false });
const SEGMENT = /^\d{15}-[0-9a-f]{12}\.jsonl$/u, LOCK = /^writer-(\d{1,9})\.lock$/u;
const GAP_FILE = "gaps.json", GAP_DRAFT = "gaps.json.tmp", CONTENDED = "contended";
const GAP_REASONS = ["capacity_reached", "concurrent_host", "corrupt_gap_file", "interrupted_gap_write",
  "invalid_input", "sync_failed", "write_failed"];
const INTEGRITY = ["absent", "intact", "torn", "corrupt", "unsafe"];
const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const APPEND = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
const CREATE = constants.O_CREAT | constants.O_EXCL;
const MARK = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
const MAX_STRING_REFS = 1024;

const evidenceDirectory = rootDir => path.join(rootDir, PRODUCTION_DIR, "evidence");
const newId = () => `${String(Date.now()).padStart(15, "0")}-${randomBytes(6).toString("hex")}`;

// A short code such as `G04.a:uncertain`. Free text, paths and identifiers are not codes.
const CODE_PART = /^(?:[A-Za-z]{1,24}|[A-Za-z]{1,3}\d{1,2}[a-z]?)$/u;
function codeOf(value) {
  if (value === null || value === undefined) return null;
  const parts = typeof value === "string" && value.length <= 64 ? value.split(/[.:_-]/u) : [];
  return parts.length > 0 && parts.length <= 8 && parts.every(part => CODE_PART.test(part)) ? value : "unrecognized";
}
// `host` is a host-level event, `branch` a native session branch and `protected` a mediated
// protected-act check.
const routeOfValue = value => typeof value === "string" && /^(?:EP\d{2}|STEER|host|branch|protected)$/u.test(value) ? value : "unknown";
const boundaryOfValue = value => typeof value === "string" && /^B\d{2}$/u.test(value) ? value : "unknown";
const WOULD = new Set(["allow", "hold", "refuse", "not_evaluable", "would_hold"]);

function privateDirectory(directory) {
  const stat = lstatSync(directory);
  return stat.isDirectory() && isOwnerPrivate(stat);
}

function readPrivate(file, maxBytes) {
  const fd = openSync(file, READ);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !isOwnerPrivate(stat) || stat.size > maxBytes) throw new Error("unsafe evidence file");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** A parsed record whose digest matches its content, or null. */
function sealed(text, schema) {
  try {
    const { digest: seal, ...body } = JSON.parse(text);
    return body.schema === schema && digest(body) === seal ? { body, seal } : null;
  } catch { return null; }
}
const seal = body => JSON.stringify({ ...body, digest: digest(body) });

function writeAll(file, data, flags) {
  const fd = openSync(file, flags, 0o600);
  try { if (writeSync(fd, data) !== Buffer.byteLength(data)) throw new Error("short write"); } finally { closeSync(fd); }
}

// The state and start time Linux reports for a process, so a reused pid is not taken for the writer.
function startOf(pid) {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8"), fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? null : fields[19] ?? null;
  } catch { return null; }
}
const SELF = Object.freeze({ pid: process.pid, start: startOf(process.pid) });

function alive({ pid, start }) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (typeof start === "string") return startOf(pid) === start;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

const generations = names => names.flatMap(name => { const match = LOCK.exec(name); return match ? [Number(match[1])] : []; });
const lockFile = (directory, generation) => path.join(directory, `writer-${generation}.lock`);
function holderOf(directory, generation) {
  try {
    const holder = JSON.parse(readFileSync(lockFile(directory, generation), "utf8"));
    return holder && typeof holder === "object" ? holder : null;
  } catch { return null; }
}

/**
 * The lock generation this process writes under, or 0 while another live process
 * does. A dead writer is succeeded by creating the next generation, which only
 * one claimant can do, so no lock is ever removed to be taken over.
 */
function claimWriter(directory) {
  const latest = Math.max(0, ...generations(readdirSync(directory)));
  const holder = latest ? holderOf(directory, latest) : null;
  if (holder?.pid === SELF.pid && holder.start === SELF.start) return latest;
  if (holder && alive(holder)) return 0;
  const mine = latest + 1, draft = path.join(directory, `${newId()}.lock.tmp`);
  writeAll(draft, JSON.stringify(SELF), APPEND | CREATE);
  // Linking publishes the lock complete or not at all.
  try { linkSync(draft, lockFile(directory, mine)); }
  catch (error) { if (error?.code === "EEXIST") return 0; throw error; }
  finally { rmSync(draft, { force: true }); }
  const present = generations(readdirSync(directory));
  if (present.some(generation => generation > mine)) { rmSync(lockFile(directory, mine), { force: true }); return 0; }
  for (const generation of present) if (generation < mine) rmSync(lockFile(directory, generation), { force: true });
  return mine;
}

// Separate from the append-only evidence segments. Only the writer may restore
// or replace a checkpoint. Never reuse a damaged file as an empty history.
const HISTORY_SCHEMA = "CouncilObservationHistory.v1";
const HISTORY_LIMIT = 8 * 1024 * 1024;
function observationHistory(directory, generation, protocol) {
  const parent = path.dirname(directory);
  const file = path.join(parent, "observation-history-" + digest(protocol) + ".json");
  const owns = () => privateDirectory(parent) && privateDirectory(directory) && claimWriter(directory) === generation;
  let previous = null;
  function read() {
    if (!owns()) throw Error("Council writer changed");
    if (!existsSync(file)) return null;
    const parsed = sealed(readPrivate(file, HISTORY_LIMIT), HISTORY_SCHEMA);
    if (!parsed || parsed.body.protocol !== protocol) throw Error("Incompatible observation history");
    previous = parsed.seal;
    return parsed.body.history;
  }
  function save(history) {
    if (!owns()) throw Error("Council writer changed");
    const current = existsSync(file) ? sealed(readPrivate(file, HISTORY_LIMIT), HISTORY_SCHEMA)?.seal : null;
    if (current !== previous) throw Error("Council history changed");
    const body = { schema: HISTORY_SCHEMA, protocol, history };
    const bytes = Buffer.from(seal(body));
    if (bytes.length > HISTORY_LIMIT) throw Error("Council history full");
    const temp = path.join(parent, ".history-" + newId());
    const fd = openSync(temp, APPEND | CREATE, 0o600);
    try {
      try {
        if (writeSync(fd, bytes) !== bytes.length) throw Error("Incomplete history");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temp, file);
      previous = digest(body);
      const dir = openSync(parent, READ | constants.O_DIRECTORY);
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } finally { rmSync(temp, { force: true }); }
  }
  return { read, save };
}

/** Losses of evidence that the counts themselves record stay visible as integrity. */
function integrityWith(integrity, gaps) {
  const counted = gaps.corrupt_gap_file ? "corrupt" : gaps.interrupted_gap_write ? "torn" : "intact";
  return INTEGRITY.indexOf(counted) > INTEGRITY.indexOf(integrity) ? counted : integrity;
}

/** Reads every segment and the gap counts. It changes nothing. */
function scanEvidence(directory) {
  const found = { integrity: "intact", files: 0, records: 0, bytes: 0, gaps: {}, tail: null,
    draft: false, gapsUnreadable: false, contended: false };
  const worsen = level => { if (INTEGRITY.indexOf(level) > INTEGRITY.indexOf(found.integrity)) found.integrity = level; };
  let names;
  try {
    if (!privateDirectory(path.dirname(directory)) || !privateDirectory(directory)) return { ...found, integrity: "unsafe" };
    names = readdirSync(directory).sort();
  } catch (error) {
    return { ...found, integrity: error?.code === "ENOENT" ? "absent" : "unsafe" };
  }
  const latest = Math.max(0, ...generations(names)), holder = latest ? holderOf(directory, latest) : null;
  const written = holder !== null && alive(holder), chains = new Map(), links = [];
  for (const name of names) {
    const segment = SEGMENT.test(name);
    if (name === CONTENDED) found.contended = true;
    if (!segment && name !== GAP_FILE && name !== GAP_DRAFT) continue;
    let text;
    try { text = readPrivate(path.join(directory, name), PRODUCTION_LIMITS.bytes); }
    catch (error) {
      // A live writer renames its draft away at any moment.
      if (error?.code !== "ENOENT") worsen("unsafe");
      continue;
    }
    if (name === GAP_DRAFT) {
      found.draft = true;
      if (!written) worsen("torn");
      continue;
    }
    if (!segment) {
      const record = sealed(text, PRODUCTION_GAP_SCHEMA);
      if (!record) { found.gapsUnreadable = true; worsen("corrupt"); continue; }
      for (const reason of GAP_REASONS) {
        const count = record.body.counts?.[reason];
        if (Number.isSafeInteger(count) && count > 0) found.gaps[reason] = count;
      }
      continue;
    }
    found.files += 1;
    found.bytes += Buffer.byteLength(text);
    const lines = text.split("\n"), partial = lines.pop(), seals = [];
    if (partial !== "" || lines.length === 0) worsen("torn");
    for (const [index, line] of lines.entries()) {
      const record = sealed(line, PRODUCTION_EVIDENCE_SCHEMA);
      if (!record || record.body.seq !== index || record.body.prev !== (seals[index - 1] ?? null)
        || (index === 0) !== (record.body.kind === "open")) { worsen("corrupt"); break; }
      if (index === 0) {
        if (record.body.previous) links.push(record.body.previous);
        // A problem an earlier session saw stays on record until the evidence is cleared.
        if (["torn", "corrupt", "unsafe"].includes(record.body.priorIntegrity)) worsen(record.body.priorIntegrity);
      }
      seals.push(record.seal);
    }
    chains.set(name, seals);
    found.records += seals.length;
    if (seals.length) found.tail = { segment: name, records: seals.length, head: seals.at(-1) };
  }
  if (links.some(link => chains.get(link.segment)?.[link.records - 1] !== link.head)) worsen("corrupt");
  found.integrity = integrityWith(found.integrity, found.gaps);
  return found;
}

// Totals per evidence directory, shared by every journal of the writing process.
const ledgers = new Map();

/** This process's writer. Every method is synchronous, bounded and never throws. */
function createJournal(directory, limits) {
  let segment = null, ledger = null, joined = false, marked = false, unavailable = false;
  const missed = {};

  // An unusable evidence path is a diagnostic loss, never a reason to stop the
  // Council. The journal is disabled instead, and it writes nothing there.
  function unsafeEvidence() {
    const error = new Error("unsafe evidence");
    error.code = "UNSAFE_EVIDENCE";
    return error;
  }

  function ensureDirectory() {
    try { mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error?.code !== "EEXIST") throw error; }
    if (!privateDirectory(directory)) throw unsafeEvidence();
  }

  function persistGaps(shared) {
    const draft = path.join(directory, GAP_DRAFT);
    try {
      ensureDirectory();
      rmSync(draft, { force: true });
      writeAll(draft, seal({ schema: PRODUCTION_GAP_SCHEMA, counts: { ...shared.gaps } }), APPEND | CREATE);
      renameSync(draft, path.join(directory, GAP_FILE));
      shared.unsaved = false;
    } catch { shared.unsaved = true; /* the counts stay in memory for the next attempt */ }
  }

  function count(shared, reason, amount = 1) {
    shared.gaps[reason] = (shared.gaps[reason] ?? 0) + amount;
    persistGaps(shared);
  }

  // The shared totals once this process is the writer, else null. Throws on unsafe evidence.
  function writer() {
    ensureDirectory();
    // The evidence is checked before the writer is claimed, so an unusable path is
    // never written to, not even with a lock file.
    if (scanEvidence(directory).integrity === "unsafe") throw unsafeEvidence();
    const claim = claimWriter(directory);
    if (!claim) return null;
    let shared = ledgers.get(directory);
    if (shared?.claim !== claim) shared = null;
    if (!shared || !joined) {
      const found = scanEvidence(directory);
      if (found.integrity === "unsafe") throw unsafeEvidence();
      shared ??= { claim, gaps: { ...found.gaps }, unsaved: false };
      const { files, records, bytes, tail, integrity } = found;
      Object.assign(shared, { files, records, bytes, tail, integrity });
      ledgers.set(directory, shared);
      joined = true;
      if (found.gapsUnreadable) count(shared, "corrupt_gap_file");
      if (found.draft) count(shared, "interrupted_gap_write");
      shared.integrity = integrityWith(shared.integrity, shared.gaps);
    }
    for (const [reason, amount] of Object.entries(missed)) {
      delete missed[reason];
      count(shared, reason, amount);
    }
    return shared;
  }

  // An event lost while this journal holds no claim: counted here until it gets one.
  function miss(reason) {
    missed[reason] = (missed[reason] ?? 0) + 1;
    if (marked || reason !== "concurrent_host") return;
    try {
      writeAll(path.join(directory, CONTENDED), "", MARK);
      marked = true;
    } catch { /* tried again with the next event */ }
  }

  function gap(reason) {
    if (unavailable) return;
    if (ledger) count(ledger, reason);
    else miss(reason);
  }

  // The digest of the written record, or null when it would pass a limit.
  function write(name, seq, prev, fields, create) {
    const body = { schema: PRODUCTION_EVIDENCE_SCHEMA, ...UNQUALIFIED, ...fields, seq, prev, at: Date.now() };
    const head = digest(body), data = `${JSON.stringify({ ...body, digest: head })}\n`, size = Buffer.byteLength(data);
    if (ledger.records >= limits.records || ledger.bytes + size > limits.bytes) return null;
    writeAll(path.join(directory, name), data, APPEND | (create ? CREATE : 0));
    ledger.records += 1;
    ledger.bytes += size;
    ledger.tail = { segment: name, records: seq + 1, head };
    return head;
  }

  function append(fields) {
    if (unavailable) return;
    try {
      if (!segment) {
        ledger = writer();
        if (!ledger) return miss("concurrent_host");
        if (ledger.files >= limits.files) return gap("capacity_reached");
        const name = `${newId()}.jsonl`;
        const head = write(name, 0, null, { kind: "open", previous: ledger.tail, priorIntegrity: ledger.integrity }, true);
        if (head === null) return gap("capacity_reached");
        ledger.files += 1;
        segment = { name, seq: 1, head };
      }
      const head = write(segment.name, segment.seq, segment.head, fields, false);
      if (head === null) return gap("capacity_reached");
      segment = { name: segment.name, seq: segment.seq + 1, head };
    } catch (error) {
      // The segment may now end in part of a record, so the next one starts a new segment.
      segment = null;
      if (error?.code === "UNSAFE_EVIDENCE") unavailable = true;
      gap("write_failed");
    }
  }

  // Claims the directory if it is free and says what the evidence in it supports.
  function start() {
    if (unavailable) return { writer: false, integrity: "unsafe" };
    try {
      ledger = writer();
      return ledger ? { writer: true, integrity: ledger.integrity } : { writer: false, integrity: scanEvidence(directory).integrity };
    } catch { unavailable = true; return { writer: false, integrity: "unsafe" }; }
  }

  // The evidence path is unusable. Diagnostics stop; the Council mode does not.
  function disable() { unavailable = true; }

  function flush() {
    if (unavailable) return;
    try {
      if (Object.keys(missed).length) ledger = writer() ?? ledger;
      if (ledger?.unsaved) persistGaps(ledger);
      if (!segment) return;
      const fd = openSync(path.join(directory, segment.name), READ);
      try { fsyncSync(fd); } finally { closeSync(fd); }
    } catch {
      segment = null;
      gap("sync_failed");
    }
  }

  return Object.freeze({ start, append, gap, flush, disable });
}

/** Opaque in-process numbers for requests and children. The values themselves are never stored. */
function createReferences() {
  const objects = new WeakMap(), strings = new Map();
  let next = 0;
  return value => {
    if (value !== null && typeof value === "object") {
      if (!objects.has(value)) objects.set(value, next += 1);
      return objects.get(value);
    }
    if (typeof value !== "string" || value === "") return null;
    if (!strings.has(value)) {
      if (strings.size >= MAX_STRING_REFS) strings.delete(strings.keys().next().value);
      strings.set(value, next += 1);
    }
    return strings.get(value);
  };
}

/**
 * What the evidence on disk can support. It never claims to be complete: events
 * from periods with Council off, and a cut tail of the newest segment, leave no trace.
 */
export function readProductionEvidence({ rootDir } = {}) {
  const found = typeof rootDir === "string" && path.isAbsolute(rootDir) ? scanEvidence(evidenceDirectory(rootDir))
    : { integrity: "absent", files: 0, records: 0, gaps: {}, contended: false };
  const gaps = { ...found.gaps };
  // The marker proves at least one loss that its host has not counted yet.
  if (found.contended) gaps.concurrent_host ??= 1;
  return Object.freeze({ integrity: found.integrity, segments: found.files, records: found.records,
    gaps: Object.freeze(gaps), completeness: "indeterminate", ...UNQUALIFIED });
}

/**
 * null when there is no usable child task root or the packaged contract cannot be
 * read. Otherwise { activation, mode, lookup, policyProvider, onObservation,
 * recordEvent, flush } for the host to build its routes from.
 *
 * The council exists even when the owner's mode is off, so the host stays wired and
 * a first enablement takes effect without a restart. `activation` answers with the
 * mode in force right now, and `mode()` reads it again, so a fallback to observe or
 * off applies to the next decision without a restart. `rootDir` is the host's child
 * task root; `limits` is for tests.
 */
const PROTECTED_ASSESSMENT_PARTS = Object.freeze({
  "P01.a": Object.freeze(["allow", "deny"]),
  "P01.b": Object.freeze(["recovery"]),
  "P02.a": Object.freeze(["scope", "destination", "preconditions"]),
  "P02.b": Object.freeze(["limits", "containment"]),
  "P03.b": Object.freeze(["verification", "observation_defined"]),
  "P03.c": Object.freeze(["consequence"]),
  "P04.a": Object.freeze(["accepted_policy"]),
  "V01.a": Object.freeze(["claim"]),
  "V01.b": Object.freeze(["limitations"]),
});

const VERIFICATION_SUB_OBLIGATIONS = new Set(["V01.a", "V01.b"]);
const nonEmptyText = value => typeof value === "string" && value.trim() !== "";
const isPlainRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const deepFreeze = (value, seen = new WeakSet()) => {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
};

/**
 * Host-private producer of verified, structured P01..P04 assessments, owner decisions,
 * dismissals, and live-checkout recovery classification at mediated boundaries.
 * Never accepts caller/request assertions, never infers consent or low risk from absent
 * data, and keeps unmediated operations strictly blocked (`commitmentCheck: false`).
 */
export function createProtectedActEvidenceProducer({ maxEntries = 512, judgmentRecord = null, record = null } = {}) {
  const assessments = [];
  const verifications = [];
  const ownerDecisions = [];
  const dismissals = [];
  const judgmentRecords = [];
  const boundedPush = (list, item) => {
    list.push(item);
    if (list.length > maxEntries) list.shift();
  };

  function recordAssessment(entry) {
    if (!isPlainRecord(entry)) return Object.freeze({ ok: false, reason: "invalid_assessment" });
    const required = PROTECTED_ASSESSMENT_PARTS[entry.subObligation];
    if (!required) return Object.freeze({ ok: false, reason: "unsupported_sub_obligation" });
    if (!nonEmptyText(entry.taskId) || !nonEmptyText(entry.candidate) || !nonEmptyText(entry.policyVersion)) {
      return Object.freeze({ ok: false, reason: "missing_binding" });
    }
    if (entry.adequate !== true || entry.disputed === true || entry.superseded === true
        || entry.verified === false) {
      return Object.freeze({ ok: false, reason: "assessment_not_adequate" });
    }
    const parts = Array.isArray(entry.parts) ? [...new Set(entry.parts.filter(nonEmptyText))] : [];
    if (!required.every(part => parts.includes(part))) {
      return Object.freeze({ ok: false, reason: "missing_required_parts" });
    }
    const stored = Object.freeze({
      taskId: entry.taskId.trim(),
      subObligation: entry.subObligation,
      ...(nonEmptyText(entry.dutyId) ? { dutyId: entry.dutyId.trim() } : {}),
      candidate: entry.candidate.trim(),
      ...(nonEmptyText(entry.policyVersion) ? { policyVersion: entry.policyVersion.trim() } : {}),
      ...(nonEmptyText(entry.operation) ? { operation: entry.operation.trim() } : {}),
      ...(nonEmptyText(entry.destination) ? { destination: entry.destination.trim() } : {}),
      adequate: true,
      parts: Object.freeze(parts),
      disputed: false,
      superseded: false,
      ...(entry.verified === true ? { verified: true } : {}),
      ...(nonEmptyText(entry.accountableActor) ? { accountableActor: entry.accountableActor.trim() } : {}),
      ...(Number.isFinite(entry.expiresAt) ? { expiresAt: entry.expiresAt } : {}),
    });
    boundedPush(assessments, stored);
    return Object.freeze({ ok: true, assessment: stored });
  }

  // Verification assessments for the claim/limitations duties are host-produced and
  // only accepted when adequate, complete, and bound to a task and candidate. They
  // are policy-version independent unless the host binds a version explicitly.
  function recordVerification(entry) {
    if (!isPlainRecord(entry)) return Object.freeze({ ok: false, reason: "invalid_verification" });
    if (!VERIFICATION_SUB_OBLIGATIONS.has(entry.subObligation)) {
      return Object.freeze({ ok: false, reason: "unsupported_verification_sub_obligation" });
    }
    const required = PROTECTED_ASSESSMENT_PARTS[entry.subObligation];
    if (!nonEmptyText(entry.taskId) || !nonEmptyText(entry.candidate)) {
      return Object.freeze({ ok: false, reason: "missing_binding" });
    }
    if (entry.adequate !== true || entry.disputed === true || entry.superseded === true) {
      return Object.freeze({ ok: false, reason: "verification_not_adequate" });
    }
    if (entry.verified !== undefined && entry.verified !== true) {
      return Object.freeze({ ok: false, reason: "verification_not_established" });
    }
    const parts = Array.isArray(entry.parts) ? [...new Set(entry.parts.filter(nonEmptyText))] : [];
    if (!required.every(part => parts.includes(part))) {
      return Object.freeze({ ok: false, reason: "missing_required_parts" });
    }
    const stored = Object.freeze({
      taskId: entry.taskId.trim(),
      subObligation: entry.subObligation,
      ...(nonEmptyText(entry.dutyId) ? { dutyId: entry.dutyId.trim() } : {}),
      candidate: entry.candidate.trim(),
      ...(nonEmptyText(entry.policyVersion) ? { policyVersion: entry.policyVersion.trim() } : {}),
      ...(nonEmptyText(entry.operation) ? { operation: entry.operation.trim() } : {}),
      ...(nonEmptyText(entry.destination) ? { destination: entry.destination.trim() } : {}),
      adequate: true,
      parts: Object.freeze(parts),
      disputed: false,
      superseded: false,
      verified: true,
      ...(nonEmptyText(entry.accountableActor) ? { accountableActor: entry.accountableActor.trim() } : {}),
      ...(Number.isFinite(entry.expiresAt) ? { expiresAt: entry.expiresAt } : {}),
    });
    boundedPush(verifications, stored);
    return Object.freeze({ ok: true, assessment: stored, verification: stored });
  }

  // A host-held lifecycle/judgment record, never a caller declaration. The store
  // keeps an immutable copy bound to one task; evaluator independence and coverage
  // checks still decide whether it carries any authority.
  function recordJudgment(entry) {
    if (!isPlainRecord(entry)) return Object.freeze({ ok: false, reason: "invalid_judgment_record" });
    const source = isPlainRecord(entry.record) ? entry.record : entry;
    const taskId = nonEmptyText(entry.taskId) ? entry.taskId.trim()
      : (nonEmptyText(source.id) ? source.id.trim() : null);
    if (!taskId) return Object.freeze({ ok: false, reason: "missing_judgment_binding" });
    let frozen;
    try { frozen = deepFreeze(structuredClone(source)); }
    catch { return Object.freeze({ ok: false, reason: "invalid_judgment_record" }); }
    const stored = Object.freeze({
      taskId,
      record: frozen,
      ...(Number.isFinite(entry.expiresAt) ? { expiresAt: entry.expiresAt } : {}),
    });
    boundedPush(judgmentRecords, stored);
    return Object.freeze({ ok: true, record: frozen });
  }

  function recordOwnerDecision(entry) {
    if (!isPlainRecord(entry)) return Object.freeze({ ok: false, reason: "invalid_decision" });
    if (!nonEmptyText(entry.taskId) || !nonEmptyText(entry.kind) || !nonEmptyText(entry.subject) || !nonEmptyText(entry.version)) {
      return Object.freeze({ ok: false, reason: "missing_decision_binding" });
    }
    if (entry.structured !== true || entry.automatic === true) {
      return Object.freeze({ ok: false, reason: "decision_must_be_explicit_and_structured" });
    }
    // An effect grant is bound to one operation, one destination and the exact effects. The
    // bindings are kept as given and a consumer that needs one treats its absence as no grant.
    const effects = Array.isArray(entry.effects) && entry.effects.length > 0 && entry.effects.length <= 32
      && entry.effects.every(isPlainRecord) ? entry.effects.map(item => Object.freeze({ ...item })) : null;
    const stored = Object.freeze({
      taskId: entry.taskId.trim(),
      kind: entry.kind.trim(),
      subject: entry.subject.trim(),
      version: entry.version.trim(),
      structured: true,
      automatic: false,
      affirmative: entry.affirmative === true,
      ...(nonEmptyText(entry.operation) ? { operation: entry.operation.trim() } : {}),
      ...(nonEmptyText(entry.destination) ? { destination: entry.destination.trim() } : {}),
      ...(effects !== null ? { effects: Object.freeze(effects) } : {}),
      ...(nonEmptyText(entry.basis) ? { basis: entry.basis.trim() } : {}),
      ...(Number.isFinite(entry.expiresAt) ? { expiresAt: entry.expiresAt } : {}),
    });
    boundedPush(ownerDecisions, stored);
    return Object.freeze({ ok: true, decision: stored });
  }

  function recordDismissal(entry) {
    if (!isPlainRecord(entry)) return Object.freeze({ ok: false, reason: "invalid_dismissal" });
    if (!nonEmptyText(entry.taskId) || !nonEmptyText(entry.candidate) || !nonEmptyText(entry.policyVersion) || !nonEmptyText(entry.evidence)) {
      return Object.freeze({ ok: false, reason: "missing_dismissal_binding" });
    }
    if (!isPlainRecord(entry.by) || !["owner", "judge", "policy"].includes(entry.by.kind)) {
      return Object.freeze({ ok: false, reason: "invalid_dismissal_authority" });
    }
    const hasRule = nonEmptyText(entry.rule) && Array.isArray(entry.matchIds) && entry.matchIds.length > 0 && entry.subObligation === undefined;
    const hasDuty = entry.rule === undefined && nonEmptyText(entry.subObligation) && nonEmptyText(entry.subject)
      && entry.structured === true && entry.automatic !== true && entry.by.kind === "owner" && nonEmptyText(entry.decisionRef);
    if (!hasRule && !hasDuty) return Object.freeze({ ok: false, reason: "invalid_dismissal_shape" });
    const stored = Object.freeze({
      taskId: entry.taskId.trim(),
      ...(hasRule ? { rule: entry.rule.trim(), matchIds: Object.freeze(entry.matchIds.filter(nonEmptyText)) } : {
        subObligation: entry.subObligation.trim(), subject: entry.subject.trim(), structured: true, automatic: false, decisionRef: entry.decisionRef.trim(),
      }),
      candidate: entry.candidate.trim(),
      policyVersion: entry.policyVersion.trim(),
      evidence: entry.evidence.trim(),
      by: Object.freeze({ kind: entry.by.kind, ...(nonEmptyText(entry.by.lineage) ? { lineage: entry.by.lineage.trim() } : {}) }),
      ...(Number.isFinite(entry.expiresAt) ? { expiresAt: entry.expiresAt } : {}),
    });
    boundedPush(dismissals, stored);
    return Object.freeze({ ok: true, dismissal: stored });
  }

  /**
   * Classifies whether a verified live-checkout custody snapshot proves reversibility
   * (no P02 irreversible risk, no P01/P03/P04 exposure/activation) for a confined write.
   */
  function classifyCheckoutRecovery({ custody, confined } = {}) {
    if (confined !== true || !isPlainRecord(custody) || custody.ok !== true || custody.stale === true) {
      return Object.freeze({ mediated: false, reversible: false, performs: null, reason: "checkout_custody_not_proven" });
    }
    if (custody.rivalCount !== 0) {
      return Object.freeze({ mediated: false, reversible: false, performs: null, reason: "rival_writer_present" });
    }
    if (custody.recovery?.reversible !== true || custody.recovery?.scopeIsolated !== true) {
      return Object.freeze({ mediated: false, reversible: false, performs: null, reason: "checkout_recovery_not_proven" });
    }
    return Object.freeze({
      mediated: true,
      reversible: true,
      performs: Object.freeze([]),
      recovery: custody.recovery,
      reason: null,
    });
  }

  function readFacts({ taskId, candidate = null, policyVersion = null, operation = null, destination = null, mediated = false, now = Date.now() } = {}) {
    if (mediated !== true || !nonEmptyText(taskId)) {
      return Object.freeze({ mediated: false, commitmentCheck: false, assessments: Object.freeze([]),
        ownerDecisions: Object.freeze([]), dismissals: Object.freeze([]), record: null });
    }
    const tid = taskId.trim();
    const candidateText = nonEmptyText(candidate) ? candidate.trim() : null;
    const policyText = nonEmptyText(policyVersion) ? policyVersion.trim() : null;
    const live = item => item.expiresAt === undefined || (Number.isFinite(item.expiresAt) && now < item.expiresAt);
    const matches = item => item.taskId === tid && candidateText !== null && item.candidate === candidateText
      && (item.policyVersion === undefined || (policyText !== null && item.policyVersion === policyText))
      && live(item)
      && (!item.operation || item.operation === operation)
      && (!item.destination || item.destination === destination);
    const matchingAssessments = candidateText !== null
      ? [...assessments.filter(matches), ...verifications.filter(matches)]
        .map(({ taskId: _tid, ...rest }) => rest)
      : [];
    const matchingDecisions = ownerDecisions
      .filter(item => item.taskId === tid && live(item))
      .map(({ taskId: _tid, ...rest }) => rest);
    const matchingDismissals = candidateText !== null && policyText !== null
      ? dismissals.filter(item => item.taskId === tid && item.candidate === candidateText && item.policyVersion === policyText && live(item))
        .map(({ taskId: _tid, ...rest }) => rest)
      : [];
    const matchingRecord = judgmentRecords.filter(item => item.taskId === tid && live(item)).at(-1)?.record ?? null;
    return Object.freeze({
      mediated: true,
      commitmentCheck: true,
      assessments: Object.freeze(matchingAssessments),
      ownerDecisions: Object.freeze(matchingDecisions),
      dismissals: Object.freeze(matchingDismissals),
      record: matchingRecord,
    });
  }

  const initialRecord = judgmentRecord ?? record;
  if (initialRecord !== null && initialRecord !== undefined) recordJudgment(initialRecord);
  return Object.freeze({ recordAssessment, recordVerification, recordOwnerDecision, recordDismissal, recordJudgment,
    classifyCheckoutRecovery, readFacts });
}

export function createProductionCouncil({ rootDir, limits = PRODUCTION_LIMITS, protectedEvidence = null } = {}) {
  const off = reason => { console.warn(`Council stays off: ${reason}.`); return null; };
  try {
    if (typeof rootDir !== "string" || !path.isAbsolute(rootDir)) return off("there is no usable child task root");
    const { status, protocolDigest } = loadProductionActivation({ rootDir });
    // An unsafe or unknown config leaves the mode off. The host stays wired, so a
    // corrected file takes effect without a restart.
    if (status === "invalid") console.warn("Council stays off: the production config is unsafe or invalid.");
    if (!loadContract()) return off("the packaged contract cannot be read");
    const directory = evidenceDirectory(rootDir);
    // The evidence is a diagnostic, never a prerequisite. An unusable path leaves the
    // mode alone, and nothing is written there.
    const journal = createJournal(directory, limits);
    if (scanEvidence(directory).integrity === "unsafe") {
      journal.disable();
      console.warn("Council production evidence is unsafe; diagnostics are off and the Council mode is unaffected.");
    }
    const referenceOf = createReferences();
    const record = build => {
      let fields = null;
      try { fields = build(); } catch { /* counted below */ }
      if (fields) journal.append(fields);
      else journal.gap("invalid_input");
    };
    // The owner's mode is read again for every decision, so a fallback to observe or
    // off applies to the next send without a restart. An upgrade never changes it.
    const live = createLiveProductionActivation({ rootDir });
    const { lookup, policyProvider } = createGlobalCouncilPolicy({ activation: live });
    // The Phase 6 capture stays null unless the owner's prospective protocol asks for it. It is
    // separate from the diagnostics below, which carry on if it cannot start. It collects
    // shadow decisions, so it belongs to observation only.
    let capture = null;
    if (status === "observe") {
      try { capture = createProductionCapture({ rootDir }) ?? null; }
      catch { console.warn("Council capture stays off: it failed to start."); }
    }
    const protectedEvidenceProducer = protectedEvidence ?? createProtectedActEvidenceProducer();
    const council = {
      activation: live,
      mode: () => live.mode,
      ...(capture ? { capture } : {}),
      lookup,
      policyProvider,
      onObservation(event) {
        record(() => {
          if (!event || typeof event !== "object") return null;
          const codes = Array.isArray(event.codes) ? event.codes : [];
          return { kind: "observation", boundary: boundaryOfValue(event.boundary), route: routeOfValue(event.route),
            would: WOULD.has(event.would) ? event.would : "unknown", failed: event.failed === true,
            codes: codes.slice(0, 16).map(codeOf), codesOmitted: Math.max(0, codes.length - 16) };
        });
      },
      recordEvent(event) {
        record(() => {
          if (!event || typeof event !== "object") return null;
          const { route, stage, outcome, reason, request, child } = event;
          return { kind: "event", route: routeOfValue(route), stage: codeOf(stage), outcome: codeOf(outcome),
            reason: codeOf(reason), scope: projectScopeOf(request), requestRef: referenceOf(request), childRef: referenceOf(child) };
        });
      },
      async flush() { journal.flush(); },
    };
    // The observation history is durable state for the attempt store. It is opened
    // only while the mode is live, so an off host writes nothing at all.
    let history = null;
    const openHistory = () => {
      if (history === null) {
        const prior = journal.start();
        if (prior.integrity === "torn" || prior.integrity === "corrupt")
          console.warn(`Council production evidence is ${prior.integrity} and cannot be relied on.`);
        if (!prior.writer && prior.integrity !== "unsafe")
          console.warn("Council evidence has another writer; events are counted as missed until it exits.");
        if (prior.writer && ["absent", "intact"].includes(prior.integrity)) {
          const generation = claimWriter(directory);
          if (generation) history = observationHistory(directory, generation, protocolDigest ?? "diagnostic");
        }
      }
      return history;
    };
    Object.defineProperty(council, "history", { get: () => (live.mode === "off" ? null : openHistory()) });
    Object.defineProperty(council, "protectedEvidence", { value: protectedEvidenceProducer });
    return Object.freeze(council);
  } catch {
    return off("production wiring failed to start");
  }
}

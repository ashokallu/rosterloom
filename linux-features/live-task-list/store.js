"use strict";

// This store is not an authority boundary. Its caller must supply a scope from
// an authenticated, root-task-bound host request and a synchronous lifetime
// check. Nothing in this module makes a model-supplied task ID trustworthy.
// It is not registered as a tool until that boundary and the UI are wired.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const DEFAULT_REMINDERS = require("./default-reminders.json")
  .map(entry => typeof entry === "string" ? { text: entry } : entry);
const UPDATED_DEFAULT_TEXTS = new Map(DEFAULT_REMINDERS
  .flatMap(({ previousText, previousTexts = [], text }) =>
    (previousText ? [previousText, ...previousTexts] : previousTexts)
      .map(previous => [previous, text])));
const DEFAULT_REMINDER_TEXTS = new Set([
  ...DEFAULT_REMINDERS.map(({ text }) => text),
  ...UPDATED_DEFAULT_TEXTS.keys(),
]);

const STATUSES = new Set(["pending", "in_progress", "blocked", "completed", "cancelled"]);
const WORK_LOCATIONS = new Set(["unknown", "isolated-worktree", "main-checkout", "committed"]);
const COMPLETION_ORIGINS = new Set(["unknown", "end-to-end", "after-handoff"]);
const HANDOFF_KINDS = new Set(["reassigned", "takeover"]);
const MAX_HANDOFFS = 16;
const MAX_ITEMS = 512;
const MAX_PAGE_ITEMS = 256;
const TASK_LIST_REQUEST_BYTES = 64 * 1024;
const TASK_LIST_ITEM_BYTES = 512 * 1024;
const REMINDER_SOURCES = new Set(["owner", "main"]);
const MAX_REMINDERS = 64;
const MAX_PINNED_REMINDERS = 5;
const MAX_ARCHIVED_REMINDERS = 256;
const REMINDER_ARCHIVE_BYTES = 192 * 1024;
const REMINDER_TEXT_BYTES = 512;
// 64 max-size rows plus per-row JSON overhead. 64 × 512 text bytes alone is
// 32 KiB; with ~70 bytes/row overhead the full list is ~37 KiB. 48 KiB
// covers that with headroom. A pathological text (all quotes/backslashes)
// still hits `state_limit` as a final backstop after escaping.
const REMINDER_ITEM_BYTES = 48 * 1024;
const SNAPSHOT_ENVELOPE_BYTES = 256;
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const MAX_RECEIPTS = 4096;
const MAX_HISTORY_RECEIPTS = 65_536;
const MAX_HISTORY_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_OPERATIONS = 64;
const MAX_OWNED_RECOVERY_PROOFS = 2048;
// Match the repository's local-journal filesystem set. Network filesystems
// are held because rename/fsync and crash recovery guarantees vary.
const LOCAL_FS = new Set([0xef53, 0x9123683e, 0x58465342, 0x01021994, 0x794c7630]);
const ID = /^[a-f0-9]{32}$/;
const ACP_CHILD_ID = /^ct_[a-f0-9]{32}$/;
const ACP_AGENT = /^[a-z][a-z0-9-]{0,63}$/;
const ACP_ROLES = new Set(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]);
const TASK_TIME_FIELDS = ["createdAt", "updatedAt", "completedAt"];
const ACP_TASK_FIELDS = ["acpChildId", "acpRole", "acpAgent"];
// Only a waiting (pending), blocked or cancelled row keeps a status reason.
const STATUS_REASON_STATUSES = new Set(["pending", "blocked", "cancelled"]);
const MAX_STATUS_REASON_BYTES = 280;
// Session, chat and task identifiers have no place in a displayed reason.
const REASON_IDENTIFIER = /ct_[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i;
const OPERATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const isId = value => typeof value === "string" && ID.test(value);
const isOperationId = value => typeof value === "string" && OPERATION_ID.test(value);

class TaskListError extends Error {
  constructor(code) { super(code); this.name = "TaskListError"; this.code = code; }
}
const fail = code => { throw new TaskListError(code); };
const bytes = value => Buffer.byteLength(JSON.stringify(value));
// Host-generated timestamps and reminder priority have fixed overhead per
// row. Keep the existing content limits independent of those fields.
const taskItemBytes = (items, kind) => kind === "task-list"
  ? bytes(items.map(({ createdAt, updatedAt, completedAt, ...item }) => item))
  : bytes(items.map(({ priority, ...item }) => item));
const randomId = () => crypto.randomBytes(16).toString("hex");
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;
const keysOnly = (value, keys) => plain(value) && Object.keys(value).every(key => keys.includes(key));
function flockExecutable() {
  // Nix exposes util-linux through its wrapper PATH, not /usr/bin.
  const candidates = ["/usr/bin/flock", "/bin/flock", ...(process.env.PATH ?? "").split(path.delimiter)
    .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, "flock"))];
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync(candidate), stat = fs.statSync(real);
      if (!stat.isFile() || ![0, process.getuid()].includes(stat.uid) || (stat.mode & 0o022) !== 0) continue;
      fs.accessSync(real, fs.constants.X_OK);
      return real;
    } catch { /* Try the next trusted executable. */ }
  }
  fail("lock_unavailable");
}
function checkCurrent(assertCurrent, phase = "active") {
  const result = assertCurrent(phase);
  if (result !== undefined && result !== true) {
    if (result && typeof result.then === "function") Promise.resolve(result).catch(() => {});
    fail("invalid_authority");
  }
}

function validText(value, maxBytes) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > maxBytes || value.includes("\0")) return false;
  // Reject lone UTF-16 surrogates rather than silently changing their bytes.
  for (let i = 0; i < value.length; i++) {
    const char = value.charCodeAt(i);
    if (char >= 0xd800 && char <= 0xdbff) {
      if (++i >= value.length || value.charCodeAt(i) < 0xdc00 || value.charCodeAt(i) > 0xdfff) return false;
    } else if (char >= 0xdc00 && char <= 0xdfff) return false;
  }
  return true;
}

function validOwner(value) {
  return validText(value, 120) && !/[\r\n]/.test(value);
}

function validStatusReason(value) {
  return validText(value, MAX_STATUS_REASON_BYTES) && !/[\x00-\x1f\x7f]/.test(value) && !REASON_IDENTIFIER.test(value);
}

// A status reason is never written into the ledger row. Earlier readers
// enumerate row keys strictly, so an inline reason would make a rolled-back
// task list unreadable. It lives in an advisory sidecar beside the ledger that
// binds each reason to one exact stored row (id, status and a digest of the
// row) of one ledger generation. Any mismatch, including an edit by an older
// build, silently drops the reason; nothing in the sidecar can fail a read.
// The sidecar holds the entries of the stored rows beside those of the state
// being replaced, and the reader accepts at most 2 * MAX_ITEMS of them. One entry
// is sized at its worst: a longest reason made only of characters JSON doubles.
// The limit is derived from that, so the union of both generations always fits
// and an interrupted update can never cost a reason its row digest.
const REASON_ENTRY_WORST_BYTES = Buffer.byteLength(JSON.stringify({
  id: "f".repeat(32), status: "cancelled", row: "f".repeat(64), reason: "\"".repeat(MAX_STATUS_REASON_BYTES)
})) + 1;
const MAX_REASON_SIDECAR_BYTES = 2 * MAX_ITEMS * REASON_ENTRY_WORST_BYTES + 256;
const stableJson = value => Array.isArray(value) ? `[${value.map(stableJson).join(",")}]` :
  value !== null && typeof value === "object"
    ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`
    : JSON.stringify(value);
const withoutReason = ({ statusReason, ...row }) => row;
const rowDigest = row => crypto.createHash("sha256").update(stableJson(withoutReason(row))).digest("hex");
const reasonEntries = items => items.filter(item => item.statusReason !== undefined).map(item =>
  ({ id: item.id, status: item.status, row: rowDigest(item), reason: item.statusReason }));
function validReasonEntries(sidecar, generation) {
  if (!keysOnly(sidecar, ["version", "generation", "entries"]) || sidecar.version !== 1 ||
      sidecar.generation !== generation || !Array.isArray(sidecar.entries) ||
      sidecar.entries.length > 2 * MAX_ITEMS) return [];
  return sidecar.entries.filter(entry => keysOnly(entry, ["id", "status", "row", "reason"]) && isId(entry.id) &&
    STATUS_REASON_STATUSES.has(entry.status) && typeof entry.row === "string" && /^[a-f0-9]{64}$/.test(entry.row) &&
    validStatusReason(entry.reason));
}
// Attach each reason that still describes its exact stored row. The result
// stays within the item byte limit so a reason can never make a list unreadable.
function overlayReasons(items, entries, itemBytes) {
  if (entries.length === 0) return items;
  let used = taskItemBytes(items, "task-list");
  return items.map(item => {
    const digest = rowDigest(item);
    const entry = entries.find(candidate => candidate.id === item.id && candidate.row === digest &&
      candidate.status === item.status);
    if (!entry) return item;
    const cost = Buffer.byteLength(JSON.stringify(entry.reason)) + 16;
    if (used + cost > itemBytes) return item;
    used += cost;
    return { ...item, statusReason: entry.reason };
  });
}

function validTaskMetadata(item) {
  if (item.statusReason !== undefined &&
      (!STATUS_REASON_STATUSES.has(item.status) || !validStatusReason(item.statusReason))) return false;
  if (item.acpChildId !== undefined &&
      (typeof item.acpChildId !== "string" || !ACP_CHILD_ID.test(item.acpChildId))) return false;
  if (item.acpRole !== undefined && (!item.acpChildId || !ACP_ROLES.has(item.acpRole))) return false;
  if (item.acpAgent !== undefined &&
      (!item.acpChildId || typeof item.acpAgent !== "string" || !ACP_AGENT.test(item.acpAgent))) return false;
  for (const field of TASK_TIME_FIELDS) {
    const value = item[field];
    if (value !== undefined && (typeof value !== "string" || !Number.isFinite(Date.parse(value)) ||
        new Date(value).toISOString() !== value)) return false;
  }
  if (item.completedAt !== undefined && item.status !== "completed") return false;
  if (item.owner !== undefined && !validOwner(item.owner)) return false;
  if (item.workLocation !== undefined && !WORK_LOCATIONS.has(item.workLocation)) return false;
  if (item.completionOrigin !== undefined && !COMPLETION_ORIGINS.has(item.completionOrigin)) return false;
  if (item.commit !== undefined && (typeof item.commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.commit))) return false;
  if ((item.workLocation === "committed") !== (item.commit !== undefined)) return false;
  if (item.handoffs !== undefined && (!Array.isArray(item.handoffs) || item.handoffs.length > MAX_HANDOFFS ||
      item.handoffs.some(h => !keysOnly(h, ["from", "to", "kind"]) || !validOwner(h.from) ||
        !validOwner(h.to) || !HANDOFF_KINDS.has(h.kind)))) return false;
  return true;
}

function privateEntry(file, directory) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) fail("unsafe_state");
  return stat;
}

function openPrivateRecord(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.code === "ELOOP") fail("corrupt_state");
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
        stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES) fail("unsafe_state");
    try { return JSON.parse(fs.readFileSync(fd, "utf8")); } catch { fail("corrupt_state"); }
  } finally { fs.closeSync(fd); }
}

function validRecord(record, limits, archivedReceipts = [], kind = "task-list") {
  if (!keysOnly(record, ["version", "generation", "revision", "items", "key", "receipts", "receiptArchive", "manualReminderOrder"]) ||
      (record.manualReminderOrder !== undefined && (kind !== "reminders" || record.manualReminderOrder !== true)) ||
      ![1, 2].includes(record.version) ||
      (record.version === 1 && Object.hasOwn(record, "receiptArchive")) ||
      (record.version === 2 && (!keysOnly(record.receiptArchive, ["digest", "lastRevision"]) ||
        !/^[a-f0-9]{64}$/.test(record.receiptArchive.digest) ||
        !Number.isSafeInteger(record.receiptArchive.lastRevision) || record.receiptArchive.lastRevision < 1)) ||
      !isId(record.generation) || !Number.isSafeInteger(record.revision) || record.revision < 1 ||
      !Array.isArray(record.items) || typeof record.key !== "string" || !/^[a-f0-9]{64}$/.test(record.key) ||
      !Array.isArray(record.receipts) || record.receipts.length < 1 || record.receipts.length > MAX_RECEIPTS) return false;
  const ids = new Set(), operations = new Set(), minted = new Set();
  const maxItems = kind === "reminders" ? MAX_REMINDERS + MAX_ARCHIVED_REMINDERS : MAX_ITEMS;
  if (record.items.length > maxItems) return false;
  for (const item of record.items) {
    if (kind === "reminders") {
      if (!keysOnly(item, ["id", "text", "source", "archivedAt", "pinned"]) || !isId(item.id) || ids.has(item.id) ||
          (item.pinned !== undefined && (item.pinned !== true || item.archivedAt !== undefined)) ||
          (item.archivedAt !== undefined && (typeof item.archivedAt !== "string" || !Number.isFinite(Date.parse(item.archivedAt)))) ||
          !validText(reminderSnapshotText(item), limits.text) || !REMINDER_SOURCES.has(item.source)) return false;
    } else if (!keysOnly(item, ["id", "text", "status", "owner", "workLocation", "commit", "completionOrigin", "handoffs", ...ACP_TASK_FIELDS, ...TASK_TIME_FIELDS]) || !isId(item.id) || ids.has(item.id) ||
        !validText(item.text, limits.text) || !STATUSES.has(item.status) || !validTaskMetadata(item)) return false;
    ids.add(item.id);
  }
  if (kind === "reminders" ? !reminderBounds(record.items, limits) :
      taskItemBytes(record.items, kind) > limits.itemBytes) return false;
  const receipts = [...archivedReceipts, ...record.receipts];
  for (const receipt of receipts) {
    if (!keysOnly(receipt, ["operationId", "fingerprint", "revision", "addedIds"]) ||
        !isOperationId(receipt.operationId) || operations.has(receipt.operationId) ||
        typeof receipt.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(receipt.fingerprint) || !Number.isSafeInteger(receipt.revision) ||
        receipt.revision < 1 || receipt.revision > record.revision || !Array.isArray(receipt.addedIds) ||
        receipt.addedIds.length > MAX_OPERATIONS || receipt.addedIds.some(id => !isId(id))) return false;
    operations.add(receipt.operationId);
    for (const id of receipt.addedIds) {
      if (minted.has(id)) return false;
      minted.add(id);
    }
  }
  return (record.version === 1 ? archivedReceipts.length === 0 :
    archivedReceipts.length === record.receiptArchive.lastRevision) &&
    receipts.length === record.revision &&
    receipts.every((receipt, index) => receipt.revision === index + 1) &&
    [...ids].every(id => minted.has(id));
}

function normalizeOperations(operations, limits, kind = "task-list") {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > MAX_OPERATIONS) fail("invalid_operations");
  if (kind === "reminders") {
    // Reminder operations carry text and identity only. Attribution is never
    // an operation field: the host stamps `source` from its authenticated
    // actor, so a model argument or reminder text cannot impersonate one.
    return operations.map(operation => {
      if (!plain(operation)) fail("invalid_operations");
      switch (operation.type) {
        case "create":
          if (!keysOnly(operation, ["type", "text"]) || !validText(operation.text, limits.text)) fail("invalid_operations");
          return { type: "create", text: operation.text };
        case "update":
          if (!keysOnly(operation, ["type", "itemId", "text"]) || !isId(operation.itemId) ||
              !validText(operation.text, limits.text)) fail("invalid_operations");
          return { type: "update", itemId: operation.itemId, text: operation.text };
        case "delete":
          if (!keysOnly(operation, ["type", "itemId"]) || !isId(operation.itemId)) fail("invalid_operations");
          return { type: "delete", itemId: operation.itemId };
        case "pin":
          if (!keysOnly(operation, ["type", "itemId", "pinned"]) || !isId(operation.itemId) ||
              typeof operation.pinned !== "boolean") fail("invalid_operations");
          return { type: "pin", itemId: operation.itemId, pinned: operation.pinned };
        case "move":
          if (!keysOnly(operation, ["type", "itemId", "afterId"]) || !isId(operation.itemId) ||
              (operation.afterId !== null && !isId(operation.afterId)) ||
              operation.afterId === operation.itemId) fail("invalid_operations");
          return { type: "move", itemId: operation.itemId, afterId: operation.afterId };
        case "reset":
          if (!keysOnly(operation, ["type"])) fail("invalid_operations");
          return { type: "reset" };
        case "archive-all":
          if (!keysOnly(operation, ["type"])) fail("invalid_operations");
          return { type: "archive-all" };
        case "restore":
          if (!keysOnly(operation, ["type", "itemId"]) || !isId(operation.itemId)) fail("invalid_operations");
          return { type: "restore", itemId: operation.itemId };
        case "load-defaults":
          if (operations.length !== 1 || !keysOnly(operation, ["type"])) fail("invalid_operations");
          return { type: "load-defaults" };
        case "initialize-draft": {
          if (operations.length !== 1 || !keysOnly(operation, ["type", "items"]) ||
              !Array.isArray(operation.items) || operation.items.length > MAX_REMINDERS ||
              operation.items.some(item => !keysOnly(item, ["text", "pinned"]) ||
                !validText(item.text, limits.text) || (item.pinned !== undefined && item.pinned !== true)) ||
              operation.items.filter(item => item.pinned === true).length > MAX_PINNED_REMINDERS)
            fail("invalid_operations");
          return { type: "initialize-draft", items: operation.items.map(({ text, pinned }) =>
            ({ text, ...(pinned ? { pinned: true } : {}) })) };
        }
        default: fail("invalid_operations");
      }
    });
  }
  const metadata = operation => {
    if ((operation.owner !== undefined && !validOwner(operation.owner)) ||
        (operation.acpChildId != null && (typeof operation.acpChildId !== "string" || !ACP_CHILD_ID.test(operation.acpChildId))) ||
        (operation.acpRole !== undefined && !ACP_ROLES.has(operation.acpRole)) ||
        (operation.statusReason != null && !validStatusReason(operation.statusReason)) ||
        (operation.acpAgent !== undefined && (typeof operation.acpAgent !== "string" || !ACP_AGENT.test(operation.acpAgent))) ||
        (operation.workLocation !== undefined && !WORK_LOCATIONS.has(operation.workLocation)) ||
        (operation.commit !== undefined && (typeof operation.commit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(operation.commit))) ||
        (operation.completionOrigin !== undefined && !COMPLETION_ORIGINS.has(operation.completionOrigin)) ||
        (operation.handoffKind !== undefined && (!HANDOFF_KINDS.has(operation.handoffKind) || operation.owner === undefined))) fail("invalid_operations");
    return Object.fromEntries(["owner", "workLocation", "commit", "completionOrigin", "handoffKind", "statusReason", ...ACP_TASK_FIELDS]
      .filter(key => operation[key] !== undefined).map(key => [key, operation[key]]));
  };
  return operations.map(operation => {
    if (!plain(operation)) fail("invalid_operations");
    switch (operation.type) {
      case "add":
        if (!keysOnly(operation, ["type", "text", "status", "afterId", "owner", "workLocation", "commit", "completionOrigin", "statusReason", ...ACP_TASK_FIELDS]) || !validText(operation.text, limits.text) ||
            (operation.status !== undefined && !STATUSES.has(operation.status)) ||
            (operation.afterId !== undefined && operation.afterId !== null && !isId(operation.afterId))) fail("invalid_operations");
        return { type: "add", text: operation.text, status: operation.status ?? "pending", ...metadata(operation),
          ...(operation.afterId === undefined ? {} : { afterId: operation.afterId }) };
      case "update":
        if (!keysOnly(operation, ["type", "itemId", "text", "status", "owner", "workLocation", "commit", "completionOrigin", "handoffKind", "statusReason", ...ACP_TASK_FIELDS]) || !isId(operation.itemId) ||
            ["text", "status", "owner", "workLocation", "commit", "completionOrigin", "statusReason", ...ACP_TASK_FIELDS].every(key => operation[key] === undefined) ||
            (operation.text !== undefined && !validText(operation.text, limits.text)) ||
            (operation.status !== undefined && !STATUSES.has(operation.status))) fail("invalid_operations");
        return { type: "update", itemId: operation.itemId, ...metadata(operation),
          ...(operation.text === undefined ? {} : { text: operation.text }),
          ...(operation.status === undefined ? {} : { status: operation.status }) };
      case "move":
        if (!keysOnly(operation, ["type", "itemId", "afterId"]) || !isId(operation.itemId) ||
            (operation.afterId !== null && !isId(operation.afterId)) || operation.afterId === operation.itemId) fail("invalid_operations");
        return { type: "move", itemId: operation.itemId, afterId: operation.afterId };
      case "remove":
        if (!keysOnly(operation, ["type", "itemId"]) || !isId(operation.itemId)) fail("invalid_operations");
        return { type: "remove", itemId: operation.itemId };
      default: fail("invalid_operations");
    }
  });
}

// `actor` is the host-authenticated caller ("owner" for the UI route,
// "main" for the tool route). It is the only source of attribution; reminder
// text itself is inert data and can never change it. An edit restamps the
// row: `source` always names the last authenticated writer, never the
// original creator. Reminder priority is computed independently on read.
function reminderSnapshotText(item) {
  // An older build saved an oversized packaged default. Return its current
  // text so even an archived copy fits the renderer's existing limit.
  if (item.archivedAt === undefined || !validText(item.text, REMINDER_TEXT_BYTES))
    return UPDATED_DEFAULT_TEXTS.get(item.text) ?? item.text;
  return item.text;
}

function reminderSnapshotItem(item) {
  return { ...item, text: reminderSnapshotText(item), priority: DEFAULT_REMINDER_TEXTS.has(item.text) ? "default" : "owner" };
}

function orderedReminders(items, manualOrder) {
  const active = items.filter(item => item.archivedAt === undefined);
  active.sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true) ||
    (manualOrder ? 0 : Number(DEFAULT_REMINDER_TEXTS.has(a.text)) - Number(DEFAULT_REMINDER_TEXTS.has(b.text))));
  return active.concat(items.filter(item => item.archivedAt !== undefined));
}

function reminderBounds(items, limits) {
  const active = items.filter(item => item.archivedAt === undefined);
  const archive = items.filter(item => item.archivedAt !== undefined);
  return active.length <= MAX_REMINDERS && archive.length <= MAX_ARCHIVED_REMINDERS &&
    active.filter(item => item.pinned === true).length <= MAX_PINNED_REMINDERS &&
    bytes(active) <= limits.itemBytes && bytes(archive) <= REMINDER_ARCHIVE_BYTES;
}

function applyReminderOperations(items, operations, previouslyMinted, limits, actor, manualOrder) {
  const source = actor === "bootstrap" ? "main" : actor;
  if (!REMINDER_SOURCES.has(source)) fail("invalid_authority");
  const draft = operations[0]?.type === "initialize-draft" ? operations[0] : null;
  if (draft) {
    if (actor !== "owner") fail("invalid_authority");
    operations = draft.items.map(item => ({ type: "create", ...item }));
    manualOrder = true;
  }
  if (operations[0]?.type === "load-defaults") {
    if (actor !== "owner" && actor !== "bootstrap") fail("invalid_authority");
    const existing = new Set(items.map(({ text }) => UPDATED_DEFAULT_TEXTS.get(text) ?? text));
    const active = items.filter(item => item.archivedAt === undefined);
    let remaining = MAX_REMINDERS - active.length;
    let pins = active.filter(item => item.pinned === true).length;
    operations = DEFAULT_REMINDERS.flatMap(({ text, pinned }) => {
      if (!remaining || existing.has(text)) return [];
      existing.add(text);
      remaining--;
      const pin = pinned === true && pins < MAX_PINNED_REMINDERS;
      if (pin) pins++;
      return [{ type: "create", text, pinned: pin }];
    });
  }
  let next = orderedReminders(items, manualOrder).map(item => ({ ...item }));
  const addedIds = [];
  const find = (id, archived = false) => {
    const index = next.findIndex(item => item.id === id && (item.archivedAt !== undefined) === archived);
    if (index < 0) fail("item_not_found");
    return index;
  };
  for (const operation of operations) {
    if (operation.type === "create") {
      if (next.filter(item => item.archivedAt === undefined).length >= MAX_REMINDERS) fail("item_limit");
      let id;
      for (let attempt = 0; attempt < 16; attempt++) {
        const candidate = randomId();
        if (!previouslyMinted.has(candidate)) { id = candidate; break; }
      }
      if (!id) fail("identity_unavailable");
      previouslyMinted.add(id);
      next.push({ id, text: operation.text, source, ...(operation.pinned ? { pinned: true } : {}) });
      addedIds.push(id);
    } else if (operation.type === "update") {
      const row = next[find(operation.itemId)];
      row.text = operation.text;
      row.source = actor;
    }
    else if (operation.type === "delete") next.splice(find(operation.itemId), 1);
    else if (operation.type === "pin") {
      if (actor !== "owner") fail("invalid_authority");
      const item = next[find(operation.itemId)];
      if (operation.pinned && !item.pinned && next.filter(row => row.pinned).length >= MAX_PINNED_REMINDERS)
        fail("pin_limit");
      if (operation.pinned) item.pinned = true;
      else delete item.pinned;
      next = orderedReminders(next, manualOrder);
    }
    else if (operation.type === "move") {
      if (actor !== "owner") fail("invalid_authority");
      const item = next[find(operation.itemId)];
      if (operation.afterId !== null && next[find(operation.afterId)].pinned !== item.pinned)
        fail("invalid_operations");
      next.splice(find(operation.itemId), 1);
      const index = operation.afterId === null
        ? next.findIndex(row => row.archivedAt === undefined && row.pinned === item.pinned)
        : find(operation.afterId) + 1;
      next.splice(index < 0 ? next.length : index, 0, item);
      manualOrder = true;
    }
    else if (operation.type === "reset") next = next.filter(item => item.archivedAt !== undefined);
    else if (operation.type === "archive-all" || operation.type === "restore") {
      if (actor !== "owner") fail("invalid_authority");
      if (operation.type === "archive-all") {
        const archivedAt = new Date().toISOString();
        for (const item of next) if (item.archivedAt === undefined) {
          item.archivedAt = archivedAt;
          delete item.pinned;
        }
      } else {
        if (next.filter(item => item.archivedAt === undefined).length >= MAX_REMINDERS) fail("item_limit");
        delete next[find(operation.itemId, true)].archivedAt;
      }
    }
    else fail("invalid_operations");
  }
  if (!reminderBounds(next, limits)) fail("state_limit");
  return { items: next, addedIds, manualOrder };
}

function applyOperations(items, operations, previouslyMinted, limits, kind = "task-list", actor = null, manualOrder) {
  if (kind === "reminders") return applyReminderOperations(items, operations, previouslyMinted, limits, actor, manualOrder);
  const timestamp = kind === "task-list" ? new Date().toISOString() : null;
  const next = items.map(item => ({ ...item })), addedIds = [];
  const find = id => { const index = next.findIndex(item => item.id === id); if (index < 0) fail("item_not_found"); return index; };
  const insert = (item, afterId) => {
    const index = afterId === undefined ? next.length : afterId === null ? 0 : find(afterId) + 1;
    next.splice(index, 0, item);
  };
  for (const operation of operations) {
    if (operation.type === "add") {
      if (next.length >= MAX_ITEMS) fail("item_limit");
      let id;
      for (let attempt = 0; attempt < 16; attempt++) {
        const candidate = randomId();
        if (!previouslyMinted.has(candidate)) { id = candidate; break; }
      }
      if (!id) fail("identity_unavailable");
      previouslyMinted.add(id);
      const item = { id, text: operation.text, status: operation.status };
      for (const key of ["owner", "workLocation", "commit", "completionOrigin"]) if (operation[key] !== undefined) item[key] = operation[key];
      for (const field of ACP_TASK_FIELDS) if (operation[field] != null) item[field] = operation[field];
      if (operation.statusReason != null) item.statusReason = operation.statusReason;
      if (timestamp !== null) {
        item.createdAt = timestamp;
        item.updatedAt = timestamp;
        if (item.status === "completed") item.completedAt = timestamp;
      }
      if (!validTaskMetadata(item)) fail("invalid_operations");
      insert(item, operation.afterId); addedIds.push(id);
    } else if (operation.type === "update") {
      const item = next[find(operation.itemId)];
      const before = JSON.stringify(item);
      const wasCompleted = item.status === "completed";
      const previousStatus = item.status;
      const previousReason = item.statusReason;
      if (operation.text !== undefined) item.text = operation.text;
      if (operation.status !== undefined) item.status = operation.status;
      // A reason describes one state: a transition drops it unless this update supplies the next one.
      if (item.status !== previousStatus || operation.statusReason === null) delete item.statusReason;
      if (operation.statusReason != null) item.statusReason = operation.statusReason;
      if (operation.owner !== undefined) {
        if (item.owner && item.owner !== operation.owner) {
          const handoffs = item.handoffs || [];
          if (handoffs.length >= MAX_HANDOFFS) fail("handoff_limit");
          item.handoffs = [...handoffs, { from: item.owner, to: operation.owner, kind: operation.handoffKind || "reassigned" }];
        }
        item.owner = operation.owner;
      }
      if (operation.workLocation !== undefined) {
        item.workLocation = operation.workLocation;
        if (item.workLocation !== "committed") delete item.commit;
      }
      if (operation.commit !== undefined) item.commit = operation.commit;
      if (operation.completionOrigin !== undefined) item.completionOrigin = operation.completionOrigin;
      if (operation.acpChildId !== undefined && operation.acpChildId !== item.acpChildId) {
        delete item.acpRole;
        delete item.acpAgent;
        if (operation.acpChildId === null) delete item.acpChildId;
        else item.acpChildId = operation.acpChildId;
      }
      if (operation.acpRole !== undefined) item.acpRole = operation.acpRole;
      if (operation.acpAgent !== undefined) item.acpAgent = operation.acpAgent;
      if (timestamp !== null) {
        if (!wasCompleted && item.status === "completed") item.completedAt = timestamp;
        else if (wasCompleted && item.status !== "completed") delete item.completedAt;
        if (JSON.stringify(item) !== before) {
          // The ledger's row digest must change before a staged reason becomes visible.
          const previousUpdate = Date.parse(item.updatedAt);
          item.updatedAt = item.statusReason !== previousReason && previousUpdate >= Date.parse(timestamp)
            ? new Date(previousUpdate + 1).toISOString() : timestamp;
        }
      }
      if (!validTaskMetadata(item)) fail("invalid_operations");
    } else if (operation.type === "move") {
      const item = next.splice(find(operation.itemId), 1)[0]; insert(item, operation.afterId);
    } else next.splice(find(operation.itemId), 1);
  }
  if (taskItemBytes(next, kind) > limits.itemBytes) fail("state_limit");
  return { items: next, addedIds };
}

function createTaskListStore(root, { kind = "task-list", maxHistory = MAX_HISTORY_RECEIPTS,
  maxArchiveBytes = MAX_HISTORY_ARCHIVE_BYTES } = {}) {
  if (typeof root !== "string" || !path.isAbsolute(root) || path.normalize(root) !== root) fail("invalid_root");
  if (!Number.isSafeInteger(maxHistory) || maxHistory < 1 || maxHistory > MAX_HISTORY_RECEIPTS ||
      !Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1 || maxArchiveBytes > MAX_HISTORY_ARCHIVE_BYTES)
    fail("invalid_store_limits");
  // Assignment rows contain a JSON-encoded summary and evidence references.
  // Keep their larger bounded envelope separate from the native list's text
  // contract; JSON escaping can expand a valid 2,800-byte report sixfold.
  const limits = kind === "task-list" ? { text: 2048, requestBytes: TASK_LIST_REQUEST_BYTES, itemBytes: TASK_LIST_ITEM_BYTES } :
    kind === "reminders" ? { text: REMINDER_TEXT_BYTES, requestBytes: TASK_LIST_REQUEST_BYTES, itemBytes: REMINDER_ITEM_BYTES } :
    kind === "assignment" ? { text: 18 * 1024, requestBytes: 3 * 1024 * 1024, itemBytes: 3 * 1024 * 1024 } : null;
  if (limits === null) fail("invalid_store_kind");
  // The host creates the private directory through its existing state-path
  // policy; this helper never creates a directory through unverified parents.
  const rootStat = privateEntry(root, true);
  const verifyRoot = () => {
    const current = privateEntry(root, true);
    if (current.dev !== rootStat.dev || current.ino !== rootStat.ino || fs.realpathSync(root) !== root)
      fail("unsafe_state");
    if (typeof fs.statfsSync !== "function" || !LOCAL_FS.has(fs.statfsSync(root).type)) fail("unsupported_filesystem");
  };
  verifyRoot();
  // A synchronous caller can survive an uncertain publication in the same
  // thread. Keep only bounded, process-local inode/digest evidence; a fresh
  // worker instead uses the existing stopped-owner recovery path.
  const ownedRecovery = new Map();

  // scope must come from the host, never from a tool argument. Hashing it
  // keeps identifiers out of filenames; it is not a public receipt.
  function scoped(scope, assertCurrent, callback) {
    if (!plain(scope) || !keysOnly(scope, ["profile", "rootTask"]) ||
        ![scope.profile, scope.rootTask].every(value => typeof value === "string" && value.length > 0 && value.length <= 512) ||
        kind === "assignment" && !/^acp-assignment:[a-f0-9]{64}$/.test(scope.rootTask) ||
        typeof assertCurrent !== "function") fail("invalid_authority");
    checkCurrent(assertCurrent);
    verifyRoot();
    // Keep all state operations relative to an open directory descriptor. A
    // concurrent replacement of the pathname must not redirect a rename into
    // a different directory between the identity check and publication.
    const directoryFd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    let gateFd;
    try {
      const pinned = fs.fstatSync(directoryFd);
      if (!pinned.isDirectory() || pinned.dev !== rootStat.dev || pinned.ino !== rootStat.ino ||
          pinned.uid !== process.getuid() || (pinned.mode & 0o077) !== 0) fail("unsafe_state");
      const directory = `/proc/self/fd/${directoryFd}`;
      if (!LOCAL_FS.has(fs.statfsSync(directory).type)) fail("unsupported_filesystem");
      const name = crypto.createHash("sha256").update(JSON.stringify([scope.profile, scope.rootTask])).digest("hex");
      const file = path.join(directory, name + ".json"), lock = path.join(directory, name + ".lock");
      // Serialize both stale-lock recovery and ordinary writers. The lock is
      // held on the inherited file description. Node tracks the worker's open
      // descriptor and closes it at worker exit; process exit closes it too.
      // Never unlink the gate: replacing it would
      // let two processes lock different inodes for the same scope.
      const gate = path.join(directory, name + ".flock");
      let gateIdentity;
      const verifyGate = () => {
        const named = privateEntry(gate, false), held = fs.fstatSync(gateFd);
        if (!held.isFile() || held.uid !== process.getuid() || (held.mode & 0o077) !== 0 || held.nlink !== 1 ||
            held.dev !== gateIdentity.dev || held.ino !== gateIdentity.ino ||
            named.dev !== gateIdentity.dev || named.ino !== gateIdentity.ino) fail("unsafe_state");
      };
      try {
        gateFd = fs.openSync(gate, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
        const held = fs.fstatSync(gateFd), named = privateEntry(gate, false);
        if (!held.isFile() || held.uid !== process.getuid() || (held.mode & 0o077) !== 0 || held.nlink !== 1 ||
            held.dev !== named.dev || held.ino !== named.ino) fail("unsafe_state");
        // Never pretend an unavailable helper is ordinary contention.
        const acquired = spawnSync(flockExecutable(), ["--exclusive", "--nonblock", "3"],
          { stdio: ["ignore", "ignore", "ignore", gateFd] });
        if (acquired.error || acquired.signal || acquired.status === null || acquired.status > 1) fail("lock_unavailable");
        if (acquired.status !== 0) fail("lock_busy");
        gateIdentity = held;
        verifyGate();
      } catch (error) {
        if (error instanceof TaskListError) throw error;
        fail("lock_unavailable");
      }
      // Record the lock owner for crash recovery. Parse /proc/<pid>/stat
      // after the final ')' — comm may contain spaces.
      const readStartTime = (pid, tid = null) => {
        try {
          const stat = fs.readFileSync(tid === null ? `/proc/${pid}/stat` : `/proc/${pid}/task/${tid}/stat`, "utf8");
          const closeParen = stat.lastIndexOf(")");
          if (closeParen === -1) return null;
          const rest = stat.slice(closeParen + 1).trim().split(/\s+/);
          // rest[0]=state (field 3), so starttime (field 22) is rest[19].
          const start = rest[19];
          return start ? { value: Number(start) } : { unknown: true };
        } catch (error) {
          return error?.code === "ENOENT" || error?.code === "ESRCH" ? { missing: true } : { unknown: true };
        }
      };
      const isOwnerAlive = (owner) => {
        if (!Number.isInteger(owner?.pid) || owner.pid <= 0) return true; // unprovable -> treat as live, fail closed
        let alive;
        try { process.kill(owner.pid, 0); alive = true; }
        catch (e) {
          if (e?.code === "ESRCH") alive = false;
          else if (e?.code === "EPERM") return true;
          else return true;
        }
        if (!alive) return false;
        if (!Number.isSafeInteger(owner.startTime) || owner.startTime < 0) return true; // malformed birth proof -> live
        const cur = readStartTime(owner.pid);
        if (cur?.missing) return false;
        if (!cur || cur.unknown || !Number.isSafeInteger(cur.value) || cur.value < 0) return true;
        if (cur.value !== owner.startTime) return false;
        if (!Number.isInteger(owner.tid) || owner.tid <= 0 || !Number.isSafeInteger(owner.threadStartTime)) return true;
        const thread = readStartTime(owner.pid, owner.tid);
        if (thread?.missing) return false;
        return !thread || thread.unknown || !Number.isSafeInteger(thread.value) || thread.value < 0 || thread.value === owner.threadStartTime;
      };
      // Stale recovery runs while holding the kernel gate above. A live lock is
      // never touched. New locks publish their owner atomically as a file;
      // older installations used a directory containing owner.json. Ownerless
      // locks (no owner.json, or an unreadable owner) remain held: older
      // writers neither acquire this gate nor always create owner.json, so
      // age and the gate cannot prove such a writer stopped. Recovery needs
      // actual stopped-owner proof (a parseable owner passing the liveness
      // check); without it the scope stays held.
      const tryRecoverDeadLock = () => {
        let lockId;
        try { lockId = fs.lstatSync(lock); } catch { return false; }
        if (lockId.isSymbolicLink() || lockId.uid !== process.getuid() || (lockId.mode & 0o077) !== 0) return false;
        const legacy = lockId.isDirectory();
        if (!legacy && (!lockId.isFile() || lockId.nlink < 1 || lockId.nlink > 2 || lockId.size > 2048)) return false;
        let owner, legacyOwnerId;
        try {
          if (legacy) {
            const ownerPath = path.join(lock, "owner.json");
            legacyOwnerId = privateEntry(ownerPath, false);
            if (legacyOwnerId.size > 2048) return false;
            const fd = fs.openSync(ownerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            try {
              const held = fs.fstatSync(fd);
              if (held.dev !== legacyOwnerId.dev || held.ino !== legacyOwnerId.ino || held.size > 2048) return false;
              owner = JSON.parse(fs.readFileSync(fd, "utf8"));
            } finally { fs.closeSync(fd); }
          } else {
            const fd = fs.openSync(lock, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            try {
              const held = fs.fstatSync(fd);
              if (held.dev !== lockId.dev || held.ino !== lockId.ino || held.size > 2048) return false;
              owner = JSON.parse(fs.readFileSync(fd, "utf8"));
            } finally { fs.closeSync(fd); }
          }
        } catch { return false; }
        if (!owner || typeof owner !== "object" || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
        if (isOwnerAlive(owner)) return false;
        const publicationMatches = () => {
          const proof = owner.publication;
          if (proof === undefined) return true; // older lock with no publication evidence
          if (!keysOnly(proof, ["dev", "ino", "digest", "temporary"]) ||
              !Number.isSafeInteger(proof.dev) || !Number.isSafeInteger(proof.ino) ||
              !/^[a-f0-9]{64}$/.test(proof.digest ?? "") || typeof proof.temporary !== "string" ||
              !new RegExp(`^${name}\\.[a-f0-9]{32}\\.tmp$`).test(proof.temporary)) return false;
          // If rename completed, the proof points to the published record;
          // otherwise it points to the still-private pre-rename temporary.
          for (const candidate of [file, path.join(directory, proof.temporary)]) {
            try {
              const before = privateEntry(candidate, false);
              if (before.dev !== proof.dev || before.ino !== proof.ino) continue;
              const record = openPrivateRecord(candidate);
              const after = privateEntry(candidate, false);
              if (record !== null && before.dev === after.dev && before.ino === after.ino &&
                  crypto.createHash("sha256").update(JSON.stringify(record)).digest("hex") === proof.digest) return true;
            } catch { /* Missing or unsafe evidence remains held. */ }
          }
          return false;
        };
        try {
          const again = fs.lstatSync(lock);
          if (again.dev !== lockId.dev || again.ino !== lockId.ino) return false;
        } catch { return false; }
        // A dead writer may have renamed a record just before dying. Make the
        // directory entry durable before releasing its lock for another job.
        // If storage cannot acknowledge that barrier, retain the lock.
        try {
          verifyRoot(); verifyGate();
          if (!publicationMatches()) return false;
          fs.fsyncSync(directoryFd);
          verifyRoot(); verifyGate();
          if (!publicationMatches()) return false;
        }
        catch { return false; }
        try {
          if (legacy) {
            const ownerPath = path.join(lock, "owner.json"), currentOwner = privateEntry(ownerPath, false);
            if (currentOwner.dev !== legacyOwnerId.dev || currentOwner.ino !== legacyOwnerId.ino) return false;
            fs.unlinkSync(ownerPath);
            fs.rmdirSync(lock);
          } else {
            // A crash between link and unlink leaves two names for the same
            // owner inode. Remove the temporary name only when it is exactly
            // the private name recorded in that inode and still points to it.
            if (lockId.nlink === 2) {
              if (typeof owner.temporary !== "string" ||
                  !new RegExp(`^${name}\\.[a-f0-9]{32}\\.owner$`).test(owner.temporary)) return false;
              const temporaryOwner = path.join(directory, owner.temporary);
              const tempId = fs.lstatSync(temporaryOwner);
              if (!tempId.isFile() || tempId.isSymbolicLink() || tempId.uid !== process.getuid() ||
                  tempId.dev !== lockId.dev || tempId.ino !== lockId.ino || tempId.nlink !== 2) return false;
              fs.unlinkSync(temporaryOwner);
            }
            const again = privateEntry(lock, false);
            if (again.dev !== lockId.dev || again.ino !== lockId.ino) return false;
            fs.unlinkSync(lock);
          }
          try { fs.fsyncSync(directoryFd); } catch {}
          return true;
        } catch (e) {
          if (e?.code === "ENOENT" || e?.code === "ENOTEMPTY" || e?.code === "EEXIST") return false;
          throw e;
        }
      };
      const createOwnedLock = () => {
        const start = readStartTime(process.pid);
        let tid = null;
        try {
          const match = /^(\d+)\/task\/(\d+)$/u.exec(fs.readlinkSync('/proc/thread-self'));
          if (match && Number(match[1]) === process.pid) tid = Number(match[2]);
        } catch { /* Process birth remains useful after the process exits. */ }
        const threadStart = tid === null ? null : readStartTime(process.pid, tid)?.value;
        const temporaryName = `${name}.${randomId()}.owner`, temporaryOwner = path.join(directory, temporaryName);
        let fd, identity, linked = false;
        try {
          fd = fs.openSync(temporaryOwner, fs.constants.O_WRONLY | fs.constants.O_CREAT |
            fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
          identity = fs.fstatSync(fd);
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startTime: start?.value ?? null,
            tid, threadStartTime: threadStart ?? null, temporary: temporaryName }));
          fs.fsyncSync(fd);
          fs.closeSync(fd); fd = undefined;
          const beforeLink = privateEntry(temporaryOwner, false);
          if (beforeLink.dev !== identity.dev || beforeLink.ino !== identity.ino) fail("reconciliation_required");
          // link is atomic and refuses any existing file or legacy directory.
          // The published lock can therefore never lack its owner metadata.
          fs.linkSync(temporaryOwner, lock); linked = true;
          const published = fs.lstatSync(lock), afterLink = fs.lstatSync(temporaryOwner);
          if (!published.isFile() || published.dev !== identity.dev || published.ino !== identity.ino ||
              afterLink.dev !== identity.dev || afterLink.ino !== identity.ino || published.nlink !== 2 || afterLink.nlink !== 2)
            fail("reconciliation_required");
          fs.unlinkSync(temporaryOwner);
          fs.fsyncSync(directoryFd);
        } catch (error) {
          if (fd !== undefined) try { fs.closeSync(fd); } catch {}
          try {
            if (linked) {
              const current = fs.lstatSync(lock);
              if (current.dev !== identity.dev || current.ino !== identity.ino) fail("reconciliation_required");
              fs.unlinkSync(lock);
            }
            if (identity) {
              try {
                const current = fs.lstatSync(temporaryOwner);
                if (current.dev !== identity.dev || current.ino !== identity.ino) fail("reconciliation_required");
                fs.unlinkSync(temporaryOwner);
              } catch (cleanupError) { if (cleanupError?.code !== "ENOENT") throw cleanupError; }
            }
          } catch { fail("reconciliation_required"); }
          throw error;
        }
      };
      const tryRecoverOwnedLock = () => {
        const proof = ownedRecovery.get(name);
        if (!proof) return false;
        const matches = (actual, expected) => actual.dev === expected.dev && actual.ino === expected.ino;
        const recordMatches = () => {
          const before = privateEntry(file, false);
          if (!matches(before, proof.record)) return false;
          const record = openPrivateRecord(file);
          const after = privateEntry(file, false);
          return record !== null && matches(after, proof.record) &&
            crypto.createHash("sha256").update(JSON.stringify(record)).digest("hex") === proof.digest;
        };
        try {
          checkCurrent(assertCurrent);
          verifyRoot(); verifyGate();
          if (!matches(privateEntry(lock, false), proof.lock) || !recordMatches()) return false;
          // The first directory sync may have failed after rename. Do not
          // release the lock until the exact published record is durable.
          fs.fsyncSync(directoryFd);
          checkCurrent(assertCurrent);
          verifyRoot(); verifyGate();
          if (!matches(privateEntry(lock, false), proof.lock) || !recordMatches()) return false;
          fs.unlinkSync(lock);
          ownedRecovery.delete(name);
          return true;
        } catch { return false; }
      };
      try { createOwnedLock(); ownedRecovery.delete(name); }
      catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (!tryRecoverOwnedLock() && !tryRecoverDeadLock()) fail("reconciliation_required");
        try { createOwnedLock(); }
        catch (retryError) { if (retryError?.code === "EEXIST") fail("reconciliation_required"); throw retryError; }
      }
      // If the newly created lock cannot be verified, it may remain on disk.
      // Hold the scope immediately rather than reporting an ordinary failure and
      // allowing the coordinator to start another operation against it.
      let lockStat;
      try { lockStat = privateEntry(lock, false); } catch { fail("reconciliation_required"); }
      let attempted = false, published = false, temporary = null, tempStat = null, release = true;
      let publicationDigest = null;
      const rememberOwnedRecovery = () => {
        if (!attempted || !tempStat || !publicationDigest ||
            (!ownedRecovery.has(name) && ownedRecovery.size >= MAX_OWNED_RECOVERY_PROOFS)) return;
        ownedRecovery.set(name, {
          lock: { dev: lockStat.dev, ino: lockStat.ino },
          record: { dev: tempStat.dev, ino: tempStat.ino },
          digest: publicationDigest,
        });
      };
      const verifyOwned = (entry, expected, directory) => {
        const actual = privateEntry(entry, directory);
        if (actual.dev !== expected.dev || actual.ino !== expected.ino) fail("unsafe_state");
      };
      // With both the scope gate and its published lock held, no conforming
      // writer can still publish this scope's one-link record or receipt temp.
      // An owner temp can predate publication of its lock, so remove it only
      // when its own recorded process identity is demonstrably dead.
      const sweepStaleTemps = () => {
        const pattern = new RegExp(`^${name}\\.[a-f0-9]{32}\\.(tmp|receipt-tmp|owner|reasons-tmp)$`);
        let removed = false;
        for (const entry of fs.readdirSync(directory)) {
          const match = pattern.exec(entry);
          if (!match) continue;
          const candidate = path.join(directory, entry);
          let stat;
          try { stat = fs.lstatSync(candidate); }
          catch (error) { if (error?.code === "ENOENT") continue; throw error; }
          // A linked receipt may already be a published immutable page; its
          // link is recovered only after the page hash is checked on read.
          if (match[1] === "receipt-tmp" && stat.isFile() && stat.nlink === 2) continue;
          const identity = privateEntry(candidate, false);
          if (identity.size > (match[1] === "owner" ? 2048 : MAX_RECORD_BYTES + 4096)) fail("unsafe_state");
          if (match[1] === "owner") {
            let owner, fd;
            try {
              fd = fs.openSync(candidate, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
              const held = fs.fstatSync(fd);
              if (held.dev !== identity.dev || held.ino !== identity.ino || held.size > 2048) fail("unsafe_state");
              owner = JSON.parse(fs.readFileSync(fd, "utf8"));
            } catch (error) {
              if (error instanceof TaskListError) throw error;
              continue;
            } finally { if (fd !== undefined) fs.closeSync(fd); }
            if (owner?.temporary !== entry || isOwnerAlive(owner)) continue;
          }
          verifyRoot(); verifyGate(); verifyOwned(lock, lockStat, false);
          verifyOwned(candidate, identity, false);
          fs.unlinkSync(candidate); removed = true;
        }
        if (removed) fs.fsyncSync(directoryFd);
      };
      let archivedBytes = 0;
      const archivePath = digest => path.join(directory, `${name}.${digest}.receipts`);
      const readArchive = (descriptor, countHistory = false) => {
        if (!keysOnly(descriptor, ["digest", "lastRevision"]) ||
            !/^[a-f0-9]{64}$/.test(descriptor.digest) ||
            !Number.isSafeInteger(descriptor.lastRevision) || descriptor.lastRevision < 1) fail("corrupt_state");
        const file = archivePath(descriptor.digest);
        let fd;
        try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
        catch { fail("corrupt_state"); }
        let info, data;
        try {
          info = fs.fstatSync(fd);
          if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 ||
              info.nlink < 1 || info.nlink > 2 || info.size > MAX_RECORD_BYTES + 4096) fail("unsafe_state");
          data = fs.readFileSync(fd);
          if (crypto.createHash("sha256").update(data).digest("hex") !== descriptor.digest) fail("corrupt_state");
          if (countHistory) archivedBytes += data.length;
        } finally { fs.closeSync(fd); }
        if (info.nlink === 2) {
          // A crash can leave the verified immutable page linked to its own
          // private staging file. Reclaim only the matching inode, under the
          // scope gate, after checking the page's content hash.
          const pattern = new RegExp(`^${name}\\.[a-f0-9]{32}\\.receipt-tmp$`);
          const matches = fs.readdirSync(directory).filter(entry => pattern.test(entry)).filter(entry => {
            try { const st = fs.lstatSync(path.join(directory, entry));
              return st.isFile() && !st.isSymbolicLink() && st.uid === process.getuid() &&
                st.dev === info.dev && st.ino === info.ino && st.nlink === 2; }
            catch { return false; }
          });
          if (matches.length !== 1) fail("reconciliation_required");
          fs.unlinkSync(path.join(directory, matches[0]));
          fs.fsyncSync(directoryFd);
          const current = privateEntry(file, false);
          if (current.dev !== info.dev || current.ino !== info.ino) fail("unsafe_state");
        }
        try { return JSON.parse(data.toString("utf8")); } catch { fail("corrupt_state"); }
      };
      const loadArchivedReceipts = record => {
        if (record?.version !== 2) return [];
        const pages = [], seen = new Set();
        let cursor = record.receiptArchive;
        while (cursor !== null) {
          if (!cursor || seen.has(cursor.digest)) fail("corrupt_state");
          seen.add(cursor.digest);
          checkCurrent(assertCurrent);
          const page = readArchive(cursor, true);
          if (!keysOnly(page, ["version", "generation", "previous", "receipts"]) || page.version !== 1 ||
              page.generation !== record.generation || !Array.isArray(page.receipts) ||
              page.receipts.length < 1 || page.receipts.length > MAX_RECEIPTS ||
              page.receipts.at(-1)?.revision !== cursor.lastRevision) fail("corrupt_state");
          const first = cursor.lastRevision - page.receipts.length + 1;
          if (first < 1 || (page.previous === null ? first !== 1 :
              !keysOnly(page.previous, ["digest", "lastRevision"]) || page.previous.lastRevision !== first - 1))
            fail("corrupt_state");
          pages.push(page.receipts);
          cursor = page.previous;
        }
        return pages.reverse().flat();
      };
      const archiveReceipts = record => {
        const page = { version: 1, generation: record.generation,
          previous: record.version === 2 ? record.receiptArchive : null, receipts: record.receipts };
        const data = Buffer.from(JSON.stringify(page));
        if (data.length > MAX_RECORD_BYTES + 4096) fail("record_limit");
        if (archivedBytes + data.length > maxArchiveBytes) fail("history_limit");
        const descriptor = { digest: crypto.createHash("sha256").update(data).digest("hex"),
          lastRevision: record.revision };
        const file = archivePath(descriptor.digest);
        if (fs.existsSync(file)) { readArchive(descriptor); return descriptor; }
        const temp = path.join(directory, `${name}.${randomId()}.receipt-tmp`);
        let fd, identity;
        try {
          fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT |
            fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
          identity = fs.fstatSync(fd);
          fs.writeFileSync(fd, data); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
          checkCurrent(assertCurrent); verifyRoot(); verifyGate(); verifyOwned(lock, lockStat, false);
          verifyOwned(temp, identity, false);
          try { fs.linkSync(temp, file); }
          catch (error) { if (error?.code !== "EEXIST") throw error; readArchive(descriptor); }
          fs.fsyncSync(directoryFd);
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
          if (identity) {
            const current = fs.lstatSync(temp);
            if (current.dev !== identity.dev || current.ino !== identity.ino) fail("reconciliation_required");
            fs.unlinkSync(temp); fs.fsyncSync(directoryFd);
          }
        }
        return descriptor;
      };
      const publish = record => {
        const serialized = JSON.stringify(record);
        if (Buffer.byteLength(serialized) > MAX_RECORD_BYTES) fail("record_limit");
        temporary = path.join(directory, name + "." + randomId() + ".tmp");
        const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        try { tempStat = fs.fstatSync(fd); fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        checkCurrent(assertCurrent, "before_publish");
        verifyRoot(); verifyGate();
        verifyOwned(lock, lockStat, false); verifyOwned(temporary, tempStat, false);
        publicationDigest = crypto.createHash("sha256").update(serialized).digest("hex");
        // Persist the exact intended inode and bytes before rename so a later
        // worker can distinguish this publication from a replaced record.
        const lockFd = fs.openSync(lock, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
        try {
          const held = fs.fstatSync(lockFd);
          if (held.dev !== lockStat.dev || held.ino !== lockStat.ino) fail("reconciliation_required");
          const owner = JSON.parse(fs.readFileSync(lockFd, "utf8"));
          owner.publication = { dev: tempStat.dev, ino: tempStat.ino,
            digest: publicationDigest, temporary: path.basename(temporary) };
          const proofBytes = Buffer.from(JSON.stringify(owner));
          if (proofBytes.length > 2048) fail("reconciliation_required");
          fs.ftruncateSync(lockFd, 0);
          if (fs.writeSync(lockFd, proofBytes, 0, proofBytes.length, 0) !== proofBytes.length)
            fail("reconciliation_required");
          fs.fsyncSync(lockFd);
        } finally { fs.closeSync(lockFd); }
        verifyOwned(lock, lockStat, false);
        attempted = true;
        fs.renameSync(temporary, file); temporary = null; published = true;
        fs.fsyncSync(directoryFd);
      };
      const reasonsFile = path.join(directory, name + ".reasons");
      let reasonsRaw = null;
      const readReasons = record => {
        reasonsRaw = null;
        if (kind !== "task-list" || record === null) return [];
        let fd;
        try {
          fd = fs.openSync(reasonsFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
          const info = fs.fstatSync(fd);
          if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.nlink !== 1 ||
              info.size > MAX_REASON_SIDECAR_BYTES) return [];
          const raw = fs.readFileSync(fd, "utf8");
          reasonsRaw = raw;
          return validReasonEntries(JSON.parse(raw), record.generation);
        } catch { return []; }
        finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
      };
      const writeReasons = serialized => {
        const temp = path.join(directory, `${name}.${randomId()}.reasons-tmp`);
        let fd, identity;
        try {
          fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
            fs.constants.O_NOFOLLOW, 0o600);
          identity = fs.fstatSync(fd);
          fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
          verifyRoot(); verifyGate(); verifyOwned(lock, lockStat, false); verifyOwned(temp, identity, false);
          fs.renameSync(temp, reasonsFile); identity = undefined;
          fs.fsyncSync(directoryFd);
        } finally {
          if (fd !== undefined) try { fs.closeSync(fd); } catch {}
          if (identity) try { verifyOwned(temp, identity, false); fs.unlinkSync(temp); } catch {}
        }
      };
      try {
        checkCurrent(assertCurrent);
        sweepStaleTemps();
        const record = openPrivateRecord(file);
        const archivedReceipts = loadArchivedReceipts(record);
        if (record !== null && !validRecord(record, limits, archivedReceipts, kind)) fail("corrupt_state");
        const view = record === null || kind !== "task-list" ? record
          : { ...record, items: overlayReasons(record.items, readReasons(record), limits.itemBytes) };
        // Reasons are written before the ledger. The entries of the state being
        // replaced are kept beside the new ones, so a ledger write that fails
        // or never lands leaves every current reason valid; the next successful
        // write prunes them. A reason can only bind to a row digest that exists.
        const publishWithReasons = (next, { requireReasons = false } = {}) => {
          if (kind !== "task-list") return publish(next);
          const after = reasonEntries(next.items);
          const previous = view !== null && view.generation === next.generation ? reasonEntries(view.items) : [];
          const entries = [...after, ...previous.filter(old => !after.some(now => now.id === old.id && now.row === old.row))];
          let serialized = JSON.stringify({ version: 1, generation: next.generation, entries });
          // Never shrink to the new entries alone: the ledger being replaced still
          // binds its reasons to the old digests until the new ledger lands. If the
          // union cannot fit, refuse before anything is replaced.
          if (Buffer.byteLength(serialized) > MAX_REASON_SIDECAR_BYTES) fail("reason_unavailable");
          if (!(entries.length === 0 && reasonsRaw === null) && serialized !== reasonsRaw) {
            try { writeReasons(serialized); }
            catch (error) {
              if (error instanceof TaskListError) throw error;
              // A reason the caller asked for is never dropped silently. Carried
              // reasons are best effort so an unwritable sidecar cannot wedge updates.
              if (requireReasons) fail("reason_unavailable");
            }
          }
          publish({ ...next, items: next.items.map(withoutReason) });
        };
        const value = callback(view, publishWithReasons, archivedReceipts, archiveReceipts, archivedBytes);
        verifyRoot(); verifyGate();
        return value;
      } catch (error) {
        if (attempted) {
          release = false;
          rememberOwnedRecovery();
          throw new TaskListError("publication_uncertain");
        }
        throw error;
      } finally {
        if (temporary && tempStat && !attempted) {
          try { verifyOwned(temporary, tempStat, false); fs.unlinkSync(temporary); }
          catch { release = false; }
        } else if (temporary && !attempted) release = false;
        if (!release && !attempted) throw new TaskListError("reconciliation_required");
        if (release) {
          try {
            verifyGate(); verifyOwned(lock, lockStat, false);
            fs.unlinkSync(lock);
            verifyRoot();
          }
          catch {
            if (published) { rememberOwnedRecovery(); throw new TaskListError("publication_uncertain"); }
            throw new TaskListError("reconciliation_required");
          }
        }
      }
    } finally {
      // Failure to close after a possible publication cannot be reported as
      // a definite non-write.
      let closeFailed = false;
      if (gateFd !== undefined) try { fs.closeSync(gateFd); } catch { closeFailed = true; }
      try { fs.closeSync(directoryFd); } catch { closeFailed = true; }
      if (closeFailed) fail("publication_uncertain");
    }
  }

  function read(scope, assertCurrent, { offset = 0, limit, view = "full", itemId,
      query, statuses, roles, agentKinds, updatedAfterMs, updatedBeforeMs, sort = "task-order", includeArchived = false } = {}) {
    if (limit === undefined) limit = kind === "reminders" ? MAX_REMINDERS : view === "summary" ? 8 : 50;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_ITEMS) fail("invalid_page");
    const validFilter = (values, valid) => values === undefined ||
      (Array.isArray(values) && values.length > 0 && values.length <= 20 && values.every(valid));
    const validTime = value => value === undefined || (Number.isSafeInteger(value) && value >= 0);
    if (kind !== "task-list" && (view !== "full" || itemId !== undefined || query !== undefined ||
        statuses !== undefined || roles !== undefined || agentKinds !== undefined ||
        updatedAfterMs !== undefined || updatedBeforeMs !== undefined || sort !== "task-order")) fail("invalid_page");
    if (!["full", "summary"].includes(view) || (view === "summary" && limit > 20) ||
        (itemId !== undefined && !isId(itemId)) ||
        (query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 120)) ||
        !validFilter(statuses, value => STATUSES.has(value)) ||
        !validFilter(roles, value => value === "unassigned" || ACP_ROLES.has(value)) ||
        !validFilter(agentKinds, value => typeof value === "string" && ACP_AGENT.test(value)) ||
        !validTime(updatedAfterMs) || !validTime(updatedBeforeMs) ||
        (updatedAfterMs !== undefined && updatedBeforeMs !== undefined && updatedAfterMs > updatedBeforeMs) ||
        !["task-order", "active", "activity", "created", "completed"].includes(sort)) fail("invalid_page");
    const needle = query?.trim().toLowerCase();
    const filtered = view === "summary" || itemId !== undefined || needle !== undefined ||
      statuses !== undefined || roles !== undefined || agentKinds !== undefined || updatedAfterMs !== undefined ||
      updatedBeforeMs !== undefined || sort !== "task-order";
    return scoped(scope, assertCurrent, record => {
      checkCurrent(assertCurrent);
      let items = record?.items ?? [];
      const archivedItems = kind === "reminders" && includeArchived
        ? items.filter(item => item.archivedAt !== undefined).map(reminderSnapshotItem) : null;
      if (kind === "reminders") {
        items = orderedReminders(items.filter(item => item.archivedAt === undefined), record?.manualReminderOrder)
          .map(reminderSnapshotItem);
      }
      if (filtered) {
        items = items.filter(item => {
          const updated = Date.parse(item.updatedAt ?? "");
          return (itemId === undefined || item.id === itemId) &&
            (needle === undefined || item.text.toLowerCase().includes(needle)) &&
            (statuses === undefined || statuses.includes(item.status)) &&
            (roles === undefined || roles.includes(item.acpRole ?? "unassigned")) &&
            (agentKinds === undefined || agentKinds.includes(item.acpAgent ?? "unassigned")) &&
            (updatedAfterMs === undefined || updated >= updatedAfterMs) &&
            (updatedBeforeMs === undefined || updated <= updatedBeforeMs);
        });
        if (sort === "active") {
          const priority = ["in_progress", "blocked", "pending", "completed", "cancelled"];
          items.sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status));
        } else if (sort !== "task-order") {
          const field = { activity: "updatedAt", created: "createdAt", completed: "completedAt" }[sort];
          const timestamp = item => item[field] === undefined ? -1 : Date.parse(item[field]);
          items.sort((a, b) => timestamp(b) - timestamp(a));
        }
      }
      const end = Math.min(offset + limit, items.length);
      const rows = items.slice(offset, end).map(item => {
        if (view === "full") return { ...item };
        const { id, text, status, statusReason, owner, acpChildId, acpRole, acpAgent, createdAt, updatedAt, completedAt } = item;
        const excerpt = Array.from(text).slice(0, 180).join("");
        return { id, text: excerpt, status, statusReason, owner, acpChildId, acpRole, acpAgent, createdAt, updatedAt, completedAt,
          ...(excerpt !== text ? { textTruncated: true } : {}) };
      });
      const snapshot = { generation: record?.generation ?? null, revision: record?.revision ?? 0,
        items: rows, nextOffset: end < items.length ? end : null,
        ...(kind === "task-list" ? { capacity: { used: record?.items.length ?? 0, limit: MAX_ITEMS } } : {}),
        ...(record?.manualReminderOrder ? { manualReminderOrder: true } : {}),
        ...(filtered ? { totalMatching: items.length, view } : {}),
        complete: offset === 0 && end >= items.length, freshness: "snapshot" };
      const responseBytes = bytes({ ...snapshot, items: [] }) - 2 + taskItemBytes(snapshot.items, kind);
      if (responseBytes > limits.itemBytes + SNAPSHOT_ENVELOPE_BYTES) fail("response_limit");
      if (archivedItems?.length) snapshot.archivedItems = archivedItems;
      return snapshot;
    });
  }

  function update(scope, assertCurrent, input, actor = null) {
    if (kind === "reminders" && actor !== "bootstrap" && !REMINDER_SOURCES.has(actor)) fail("invalid_authority");
    if (!keysOnly(input, ["expectedGeneration", "expectedRevision", "operationId", "operations", "requireExisting"]) ||
        (input.requireExisting !== undefined && (kind !== "assignment" || typeof input.requireExisting !== "boolean")) ||
        (input.expectedGeneration !== null && !isId(input.expectedGeneration)) ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 ||
        !isOperationId(input.operationId)) fail("invalid_request");
    const operations = normalizeOperations(input.operations, limits, kind);
    // Only the host bootstrap may seed a pristine chat using Main attribution.
    if (actor === "bootstrap" && (kind !== "reminders" || operations[0]?.type !== "load-defaults" ||
        input.expectedGeneration !== null || input.expectedRevision !== 0))
      fail("invalid_authority");
    if (operations[0]?.type === "initialize-draft" &&
        (input.expectedGeneration !== null || input.expectedRevision !== 0))
      fail("invalid_request");
    // Actor is host-derived, never model input; it joins the replay
    // fingerprint so one operationId cannot be replayed under another actor.
    const canonical = JSON.stringify({ expectedGeneration: input.expectedGeneration,
      expectedRevision: input.expectedRevision, operations,
      ...(kind === "reminders" ? { actor } : {}) });
    if (Buffer.byteLength(canonical) > limits.requestBytes) fail("invalid_operations");
    return scoped(scope, assertCurrent, (record, publish, archivedReceipts, archiveReceipts, archivedBytes) => {
      if (input.requireExisting === true && record === null) fail("assignment_state_missing");
      const key = record?.key ?? crypto.randomBytes(32).toString("hex");
      const fingerprint = crypto.createHmac("sha256", Buffer.from(key, "hex")).update(canonical).digest("hex");
      const allReceipts = [...archivedReceipts, ...(record?.receipts ?? [])];
      const previous = allReceipts.find(receipt => receipt.operationId === input.operationId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) fail("operation_conflict");
        checkCurrent(assertCurrent);
        return { generation: record.generation, revision: previous.revision, addedIds: previous.addedIds.slice(), replayed: true };
      }
      if ((record?.generation ?? null) !== input.expectedGeneration || (record?.revision ?? 0) !== input.expectedRevision)
        fail("revision_conflict");
      if ((record?.revision ?? 0) >= maxHistory || archivedBytes > maxArchiveBytes) fail("history_limit");
      const previouslyMinted = new Set(allReceipts.flatMap(receipt => receipt.addedIds));
      const result = applyOperations(record?.items ?? [], operations, previouslyMinted, limits, kind, actor, record?.manualReminderOrder);
      const generation = record?.generation ?? randomId(), revision = (record?.revision ?? 0) + 1;
      const receipt = { operationId: input.operationId, fingerprint, revision, addedIds: result.addedIds };
      let next = { version: record?.version ?? 1, generation, revision, items: result.items, key,
        receipts: [...(record?.receipts ?? []), receipt],
        ...(record?.version === 2 ? { receiptArchive: record.receiptArchive } : {}) };
      if (record && (next.receipts.length > MAX_RECEIPTS || bytes(next) > MAX_RECORD_BYTES - 4096)) {
        next = { version: 2, generation, revision, items: result.items, key,
          receipts: [receipt], receiptArchive: archiveReceipts(record) };
      }
      if (result.manualOrder) next.manualReminderOrder = true;
      publish(next, { requireReasons: operations.some(operation => operation.statusReason !== undefined) });
      return { generation, revision, addedIds: result.addedIds.slice(), replayed: false };
    });
  }

  return Object.freeze({ read, update });
}

module.exports = { createTaskListStore, TaskListError };

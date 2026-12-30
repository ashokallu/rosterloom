"use strict";

// Exact, process-lifetime replay tombstones without a lifetime-sized JS Map.
// The private unlinked file disappears when the connection is collected or
// the app exits; it is not durable task data. Only SHA-256 keys and bounded
// event metadata are written. A fixed-size bucket table keeps RAM bounded.
// At 101 bytes per record this caps each connection at about 101 MB.
// A full index fails closed; a new connection owns a fresh index.
function createReplayIndex(root, { maxRecords = 1_000_000 } = {}) {
  const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), process = require("node:process");
  const MAX_REPLAY_RECORDS = 1_000_000;
  // Both features can load their own copy of this module in the same main
  // process. Share one connection budget across those copies.
  const registryKey = Symbol.for("codex-desktop.replay-index-budget.v1");
  const registry = globalThis[registryKey] ??= { records: 0 };
  const MAX_PROCESS_REPLAY_RECORDS = 4_000_000;
  const RECORD_BODY_BYTES = 69, RECORD_BYTES = RECORD_BODY_BYTES + 32, BUCKETS = 65536;
  if (!Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_REPLAY_RECORDS)
    throw Error("invalid replay index capacity");
  const VALUE_CODES = new Map([["retired", 1], ["ambiguous", 2],
    ["desktop_task_list_read", 3], ["desktop_task_list_update", 4],
    ["acp_send_child_task", 5], ["acp_cancel_child_task", 6],
    ["acp_dispatch_child_transfer", 7], ["acp_autopilot", 8],
    // Reminders ride the same persisted replay index (codes >= 5 use the
    // digest form, matching the ingress fingerprint). Without these codes
    // handleMcp records the item ambiguous and refuses as mcp_source_unverified.
    ["desktop_reminders_read", 9], ["desktop_reminders_update", 10]]);
  const CODE_VALUES = new Map([...VALUE_CODES].map(([name, code]) => [code, name]));
  if (typeof root !== "string" || !path.isAbsolute(root) || path.normalize(root) !== root)
    throw Error("invalid replay index directory");
  const directory = fs.lstatSync(root);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() ||
      (directory.mode & 0o077) !== 0 || fs.realpathSync(root) !== root)
    throw Error("unsafe replay index directory");
  const filename = path.join(root, `.replay-${crypto.randomBytes(16).toString("hex")}.tmp`);
  const fd = fs.openSync(filename, fs.constants.O_RDWR | fs.constants.O_CREAT |
    fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const opened = fs.fstatSync(fd), named = fs.lstatSync(filename);
    if (!opened.isFile() || opened.uid !== process.getuid() || (opened.mode & 0o077) !== 0 || opened.nlink !== 1 ||
        opened.dev !== named.dev || opened.ino !== named.ino || named.isSymbolicLink())
      throw Error("unsafe replay index file");
    fs.unlinkSync(filename);
  } catch (error) {
    try { fs.closeSync(fd); } catch {}
    throw error;
  }
  const heads = new Uint32Array(BUCKETS);
  let count = 0, closed = false;
  const digest = (namespace, key) => crypto.createHash("sha256").update(namespace).update("\0").update(key).digest();
  const readRecord = index => {
    if (closed || !Number.isSafeInteger(index) || index < 1 || index > count) throw Error("invalid replay index");
    const buffer = Buffer.allocUnsafe(RECORD_BYTES);
    let read = 0;
    while (read < buffer.length) {
      const got = fs.readSync(fd, buffer, read, buffer.length - read, (index - 1) * RECORD_BYTES + read);
      if (got === 0) throw Error("incomplete replay index");
      read += got;
    }
    const checksum = crypto.createHash("sha256").update(buffer.subarray(0, RECORD_BODY_BYTES)).digest();
    if (!checksum.equals(buffer.subarray(RECORD_BODY_BYTES))) throw Error("corrupt replay index");
    return buffer;
  };
  const find = (namespace, key) => {
    const hash = digest(namespace, key);
    let index = heads[hash.readUInt16BE(0)];
    while (index !== 0) {
      const record = readRecord(index);
      if (record.subarray(0, 32).equals(hash)) return record;
      const previous = record.readUInt32BE(32);
      if (previous >= index) throw Error("invalid replay index chain");
      index = previous;
    }
    return null;
  };
  // Codes 3, 4 (task list) and 9, 10 (reminders) are the task-list family
  // stored by this feature's ingress as `fingerprint`. Codes 5-8 are ACP's
  // `digest` family (kept for cross-copy compatibility; this ingress never
  // stores ACP items). Ingress and the handleMcp witness both compare
  // `fingerprint`, so reminders must stay in the fingerprint family.
  const useFingerprint = code => code === 3 || code === 4 || code === 9 || code === 10;
  const get = (namespace, key) => {
    const record = find(namespace, key);
    if (!record) return undefined;
    const code = record[36];
    if (code === 0) return true;
    const name = CODE_VALUES.get(code);
    if (!name) throw Error("invalid replay index value");
    return code <= 2 ? { [name]: true } : { tool: name,
      [useFingerprint(code) ? "fingerprint" : "digest"]: record.subarray(37, 69).toString("hex") };
  };
  const set = (namespace, key, value = true) => {
    if (closed || count >= maxRecords || registry.records >= MAX_PROCESS_REPLAY_RECORDS) throw Error("replay index unavailable or shared capacity reached");
    const hash = digest(namespace, key), bucket = hash.readUInt16BE(0);
    const record = Buffer.alloc(RECORD_BYTES);
    hash.copy(record, 0); record.writeUInt32BE(heads[bucket], 32);
    if (value !== true) {
      const name = value?.retired ? "retired" : value?.ambiguous ? "ambiguous" : value?.tool;
      const code = VALUE_CODES.get(name);
      const fingerprint = useFingerprint(code) ? value?.fingerprint : value?.digest;
      if (!code || code >= 3 && !/^[a-f0-9]{64}$/u.test(fingerprint ?? ""))
        throw Error("invalid replay index value");
      record[36] = code;
      if (code >= 3) Buffer.from(fingerprint, "hex").copy(record, 37);
    }
    crypto.createHash("sha256").update(record.subarray(0, RECORD_BODY_BYTES)).digest().copy(record, RECORD_BODY_BYTES);
    let written = 0;
    while (written < record.length) {
      const amount = fs.writeSync(fd, record, written, record.length - written, count * RECORD_BYTES + written);
      if (amount <= 0) throw Error("incomplete replay index write");
      written += amount;
    }
    heads[bucket] = ++count;
    registry.records += 1;
  };
  return Object.freeze({ get, set, close() { if (!closed) { closed = true; try { fs.closeSync(fd); } finally { registry.records -= count; } } } });
}

module.exports = { createReplayIndex };

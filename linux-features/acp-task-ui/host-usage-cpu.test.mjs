// How much work one usage sample costs. The panel samples a running child
// every few seconds, so these tests count the private copies, SQLite
// processes, worker threads and step payloads each read of an Antigravity
// trajectory needs, and check that saving them never serves a stale reading.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, promises as fs, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import workerThreads from "node:worker_threads";

const work = { copies: 0, queries: 0, payloads: 0, workers: 0 };
// Runs once after the next private copy directory is created.
let duringCopy = null;
// Rewrites the SQLite arguments, to stand in for a different shell.
let rewriteArguments = (args) => args;

const { execFile } = childProcess;
childProcess.execFile = (file, args, options, callback) => {
  if (!args.includes("/opt/sqlite3")) return execFile(file, args, options, callback);
  work.queries += 1;
  return execFile(file, rewriteArguments(args), options, (error, stdout, stderr) => {
    if (!error && stdout.trim()) work.payloads += JSON.parse(stdout).filter((row) => row.payload !== null).length;
    callback(error, stdout, stderr);
  });
};
const { Worker } = workerThreads;
workerThreads.Worker = class extends Worker {
  constructor(...args) { super(...args); work.workers += 1; }
};
syncBuiltinESMExports();
const { mkdtemp } = fs;
fs.mkdtemp = async (prefix, ...rest) => {
  const directory = await mkdtemp(prefix, ...rest);
  if (path.basename(prefix) === ".acp-usage-db-") {
    work.copies += 1;
    const hook = duringCopy;
    duringCopy = null;
    hook?.();
  }
  return directory;
};

const { readAgentUsageArtifact } = await import("./host-usage-tokens.mjs");

const IDLE = { copies: 0, queries: 0, payloads: 0, workers: 0 };
const skip = existsSync("/usr/bin/sqlite3") && existsSync("/usr/bin/bwrap") ? false : "sqlite3 or bwrap is not installed";

const varint = (value) => {
  const bytes = [];
  let rest = value;
  do {
    const byte = rest % 128;
    rest = Math.floor(rest / 128);
    bytes.push(rest ? byte + 128 : byte);
  } while (rest);
  return Buffer.from(bytes);
};
const field = (number, value) => Buffer.concat([varint(number * 8), varint(value)]);
const message = (number, payload) => Buffer.concat([varint(number * 8 + 2), varint(payload.length), payload]);
const step = (input, output) => message(5, message(9, Buffer.concat([field(2, input), field(3, output)])));

// `later` moves the clock past the window in which a fresh file timestamp is
// not yet proof that the file is unchanged.
async function setup(t, { journal = "wal" } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "acp-usage-cpu-"));
  let ahead = 0;
  const { now } = Date;
  t.mock.method(Date, "now", () => now() + ahead);
  t.after(async () => {
    duringCopy = null;
    rewriteArguments = (args) => args;
    await fs.rm(directory, { recursive: true, force: true });
  });
  const store = async (name) => {
    const root = path.join(await fs.realpath(directory), name);
    await fs.mkdir(root, { recursive: true });
    const file = path.join(root, "trajectory.db");
    const open = (target = file) => {
      const db = new DatabaseSync(target);
      t.after(() => { try { db.close(); } catch {} });
      db.exec(`PRAGMA journal_mode=${journal}; PRAGMA wal_autocheckpoint=0;
        CREATE TABLE IF NOT EXISTS steps(idx INTEGER PRIMARY KEY, step_payload BLOB)`);
      return {
        put: (idx, payload) => db.prepare("INSERT OR REPLACE INTO steps VALUES (?, ?)").run(idx, payload),
        exec: (sql) => db.exec(sql),
        close: () => db.close(),
      };
    };
    const read = async (options = {}) => {
      Object.assign(work, IDLE);
      const usage = await readAgentUsageArtifact({ agentKind: "agy", artifactPath: file, root, offload: true, ...options });
      return { input: usage?.inputTokens ?? null, output: usage?.outputTokens ?? null, usage, work: { ...work } };
    };
    return { root, file, open, read };
  };
  return { store, directory, later: () => { ahead += 60_000; } };
}

test("an unchanged trajectory is sampled without copying, querying or parsing it again", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { open, read } = await store("home");
  const db = open();
  for (let idx = 0; idx < 5; idx += 1) db.put(idx, step(100, 10));
  later();
  const first = await read();
  assert.equal(first.input, 500);
  assert.deepEqual(first.work, { copies: 1, queries: 1, payloads: 5, workers: 1 });
  for (let sample = 0; sample < 10; sample += 1) {
    const next = await read();
    assert.equal(next.input, 500);
    assert.equal(next.output, 50);
    assert.deepEqual(next.work, IDLE);
  }
});

test("a trajectory that is no evidence is not parsed again until it changes", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { open, read } = await store("home");
  const db = open();
  later();
  assert.equal((await read()).usage, null, "an empty trajectory");
  assert.deepEqual((await read()).work, IDLE);
  db.put(0, Buffer.from([0x2a, 0x7f, 0x01]));
  later();
  assert.equal((await read()).usage, null, "a malformed step");
  assert.deepEqual((await read()).work, IDLE);
  db.put(0, step(7, 1));
  assert.equal((await read()).input, 7);
});

test("a changed trajectory transfers and decodes only the steps that changed", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { open, read } = await store("home");
  const db = open();
  for (let idx = 0; idx < 50; idx += 1) db.put(idx, step(1000 + idx, 1));
  later();
  const total = (await read()).input;

  db.put(50, step(5, 1));
  const appended = await read();
  assert.equal(appended.input, total + 5);
  assert.equal(appended.work.payloads, 1);

  // An early step is rewritten in place, with a payload of the same length.
  db.put(3, step(1100, 1));
  const rewritten = await read();
  assert.equal(rewritten.input, total + 5 - 1003 + 1100);
  assert.equal(rewritten.work.payloads, 1);

  db.exec("DELETE FROM steps WHERE idx = 50");
  const removed = await read();
  assert.equal(removed.input, total - 1003 + 1100);
  assert.equal(removed.work.payloads, 0);

  // A step that left the trajectory is forgotten, not kept for ever.
  db.put(50, step(5, 1));
  assert.equal((await read()).work.payloads, 1);
});

test("a recent write is read again until its timestamp can prove the file unchanged", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { open, read } = await store("home");
  open().put(0, step(10, 1));
  await read();
  const recent = await read();
  assert.equal(recent.work.copies, 1);
  assert.equal(recent.work.payloads, 0);
  later();
  assert.equal((await read()).work.copies, 1);
  assert.deepEqual((await read()).work, IDLE);
});

test("log writes, checkpoints, log restarts and log removal are each noticed", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { file, open, read } = await store("home");
  const db = open();
  db.put(0, step(10, 1));
  later();
  assert.equal((await read()).input, 10);

  const before = await fs.stat(file);
  db.put(1, step(20, 1));
  assert.equal((await fs.stat(file)).mtimeMs, before.mtimeMs, "the write is only in the log");
  assert.equal((await read()).input, 30);

  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  assert.equal((await fs.stat(`${file}-wal`)).size, 0);
  later();
  const checkpointed = await read();
  assert.equal(checkpointed.input, 30);
  assert.equal(checkpointed.work.copies, 1);
  assert.deepEqual((await read()).work, IDLE);

  // The log is restarted in place, so it is overwritten rather than grown.
  db.put(2, step(30, 1));
  db.exec("PRAGMA wal_checkpoint(RESTART)");
  later();
  assert.equal((await read()).input, 60);
  const { size } = await fs.stat(`${file}-wal`);
  db.put(2, step(31, 1));
  assert.equal((await fs.stat(`${file}-wal`)).size, size);
  assert.equal((await read()).input, 61);

  db.close();
  assert.equal(existsSync(`${file}-wal`), false);
  later();
  const closed = await read();
  assert.equal(closed.input, 61);
  assert.equal(closed.work.copies, 1);
});

test("a replaced or removed database never answers from the previous one", { skip }, async (t) => {
  const { store, later } = await setup(t, { journal: "delete" });
  const { root, file, open, read } = await store("home");
  const db = open();
  db.put(0, step(10, 1));
  db.close();
  const stamp = 1_700_000_000;
  await fs.utimes(file, stamp, stamp);
  later();
  assert.equal((await read()).input, 10);

  // Same size and same modification time: only the file itself differs.
  const replacement = path.join(root, "replacement.db");
  const other = open(replacement);
  other.put(0, step(77, 1));
  other.close();
  const original = await fs.stat(file);
  await fs.utimes(replacement, stamp, stamp);
  assert.equal((await fs.stat(replacement)).size, original.size);
  await fs.rename(replacement, file);
  later();
  assert.equal((await read()).input, 77);

  await fs.rename(file, `${file}.away`);
  assert.equal((await read()).usage, null);
  await fs.symlink(`${file}.away`, file);
  assert.equal((await read()).usage, null, "a remembered reading does not excuse a symlink");
});

test("a WAL append during the copy forces a new snapshot", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { open, read } = await store("wal-append-during-copy");
  const writer = open();
  writer.put(1, step(10, 1));
  later();
  duringCopy = () => writer.put(2, step(20, 1));

  const usage = await read();
  assert.equal(usage.input, 30);
  assert.equal(usage.work.copies, 2);
  assert.equal(usage.work.queries, 1);
});

test("a WAL created during the copy is included in the retried snapshot", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { file, open, read } = await store("wal-created-during-copy");
  const writer = open();
  writer.put(1, step(10, 1));
  writer.close();
  await assert.rejects(fs.lstat(`${file}-wal`), { code: "ENOENT" });
  later();
  duringCopy = () => open().put(2, step(20, 1));

  const usage = await read();
  assert.equal(usage.input, 30);
  assert.equal(usage.work.copies, 2);
  assert.equal(usage.work.queries, 1);
});

test("a WAL unlinked during the copy is absent from the retried snapshot", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { file, open, read } = await store("wal-unlinked-during-copy");
  const writer = open();
  writer.put(1, step(10, 1));
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  writer.put(2, step(20, 1));
  later();
  duringCopy = () => unlinkSync(`${file}-wal`);

  const usage = await read();
  assert.equal(usage.input, 10);
  assert.equal(usage.work.copies, 2);
  assert.equal(usage.work.queries, 1);
});

test("WAL changes during both copies return no usage without querying", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { open, read } = await store("wal-changes-through-retry");
  const writer = open();
  writer.put(1, step(10, 1));
  later();
  duringCopy = () => {
    writer.put(2, step(20, 1));
    duringCopy = () => writer.put(3, step(30, 1));
  };

  const usage = await read();
  assert.equal(usage.input, null);
  assert.equal(usage.work.copies, 2);
  assert.equal(usage.work.queries, 0);
});

test("a checkpoint during the copy is copied again instead of mixing two moments", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { open, read } = await store("home");
  const db = open();
  db.put(0, step(10, 1));
  db.put(1, step(20, 1));
  later();
  duringCopy = () => db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const usage = await read();
  assert.equal(usage.input, 30);
  assert.equal(usage.work.copies, 2);
  assert.equal(usage.work.queries, 1);
});

test("readings stay separate between trajectories and callers", { skip }, async (t) => {
  const { store, directory, later } = await setup(t);
  const one = await store("one/home");
  const two = await store("two/home");
  one.open().put(0, step(10, 1));
  two.open().put(0, step(20, 1));
  later();
  assert.equal((await one.read()).input, 10);
  assert.equal((await two.read()).input, 20);
  assert.equal((await one.read()).input, 10);
  assert.equal((await two.read()).input, 20);

  // The on-thread shape carries its requests, the off-thread one its rate.
  const inline = await one.read({ offload: false });
  assert.equal(inline.input, 10);
  assert.equal("speed" in inline.usage, false);
  assert.equal("speed" in (await one.read()).usage, true);

  // A remembered reading is no answer for a caller that already gave up.
  assert.equal((await one.read({ signal: AbortSignal.abort() })).usage, null);
  const left = await fs.readdir(directory, { recursive: true });
  assert.equal(left.filter((name) => name.includes(".acp-usage-db-")).length, 0, "no private copy is left behind");
});

test("only the most recently sampled trajectories are remembered", { skip }, async (t) => {
  const { store, later } = await setup(t, { journal: "delete" });
  const stores = [];
  for (let index = 0; index < 17; index += 1) {
    const entry = await store(`home-${index}`);
    entry.open().put(0, step(index + 1, 1));
    stores.push(entry);
  }
  later();
  for (const entry of stores) await entry.read();
  assert.deepEqual((await stores[16].read()).work, IDLE);
  assert.deepEqual((await stores[1].read()).work, IDLE);
  const evicted = await stores[0].read();
  assert.equal(evicted.input, 1);
  assert.equal(evicted.work.payloads, 1);
});

test("a SQLite shell without sha3 still yields the whole reading", { skip }, async (t) => {
  const { store, later } = await setup(t);
  const { open, read } = await store("home");
  const db = open();
  db.put(0, step(10, 1));
  db.put(1, step(20, 1));
  rewriteArguments = (args) => args.map((argument) => argument.replace("sha3(", "sha3_missing("));
  later();
  const usage = await read();
  assert.equal(usage.input, 30);
  assert.deepEqual(usage.work, { copies: 1, queries: 2, payloads: 2, workers: 1 });
  assert.deepEqual((await read()).work, IDLE);
});

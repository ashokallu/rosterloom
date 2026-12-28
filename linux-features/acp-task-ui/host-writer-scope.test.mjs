import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fstatSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createChildTaskStore } from "./child-task-store-v2.mjs";
import {
  beginHeldWriterScope,
  createWriterJobGateFacility,
  createWriterJobRegistry,
  readScopeGateBytes,
  restoreWriterJobRegistry,
  writerJobWasNeverSpawned,
  writerScopeGenerationProblem,
  writerScopeSandboxArgs,
  withSharedWriterScope,
} from "./host-writer-scope.mjs";
import { StdioJsonRpcTransport } from "../../scripts/acp/stdio-transport.mjs";
import { createProjectToolsTransport as ordinaryTransport } from "../../scripts/acp/project-tools-transport.mjs";
import { createProjectToolsTransport as researchTransport } from "../../scripts/acp/project-tools-research-transport.mjs";
import { createProcReader } from "./host-writer-release-producer.mjs";
import { resolveProjectBubblewrap, startOpenCodeShellBroker } from "../../scripts/acp/opencode-shell-broker.mjs";

function fakeProc(rows, bootId) {
  return {
    async bootId() { return bootId; },
    async list() { return rows.map(row => ({ ...row })); },
  };
}

test("writer scope gate is inserted without changing the sandbox command", () => {
  const args = ["--unshare-pid", "--", "/bin/sh", "-c", "exec target"];
  assert.deepEqual(writerScopeSandboxArgs(args, "/feature/host-scope-gate"), [
    "--unshare-pid", "--ro-bind", "/feature/host-scope-gate", "/opt/acp-writer-scope-gate",
    "--", "/opt/acp-writer-scope-gate", "/bin/sh", "-c", "exec target",
  ]);
  assert.deepEqual(args, ["--unshare-pid", "--", "/bin/sh", "-c", "exec target"]);
  assert.throws(() => writerScopeSandboxArgs(["--unshare-pid"], "/feature/host-scope-gate"),
    /ACP_WRITER_SCOPE_COMMAND_CHANGED/u);
});

test("only an observed pre-spawn refusal is classified as never started", () => {
  const job = { state: "failed", identity: null, sandbox: null, reason: "pre-spawn-refused" };
  for (const reason of ["pre-spawn-refused", "broker-closed-before-spawn", "lease-retired-before-spawn"])
    assert.equal(writerJobWasNeverSpawned({ ...job, reason }), true);
  for (const reason of ["spawn-failed", "identity-unavailable", "gate-release-failed"])
    assert.equal(writerJobWasNeverSpawned({ ...job, reason }), false);
  assert.equal(writerJobWasNeverSpawned({ ...job, identity: { pid: 123 } }), false);
  assert.equal(writerJobWasNeverSpawned({ ...job, sandbox: { kind: "bubblewrap-pid-namespace" } }), false);
  assert.equal(writerJobWasNeverSpawned({ ...job, state: "running" }), false);
  assert.equal(writerJobWasNeverSpawned({ ...job, state: "settled" }), false);
  assert.equal(writerJobWasNeverSpawned(null), false);
  assert.equal(writerJobWasNeverSpawned({}), false);
});

test('project tools refuse a user-writable copy of Bubblewrap', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'untrusted-bwrap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const copy = path.join(root, 'bwrap');
  await copyFile('/usr/bin/bwrap', copy); await chmod(copy, 0o755);
  await chmod(root, 0o777);
  await assert.rejects(resolveProjectBubblewrap(copy), /ACP_PROJECT_BWRAP_UNAVAILABLE/);
});

for (const [name, createTransport] of [["ordinary", ordinaryTransport], ["research", researchTransport]]) {
  for (const enabled of [false, true]) test(`${name} transport records and closes a real shared writer scope (project tools ${enabled ? "enabled" : "disabled"})`, { timeout: 30000 }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "shared-writer-scope-"));
    let transport, shellBroker;
    // Hooks run in registration order, and a broker cannot close once its
    // socket folder is gone. Each step runs even if the one before it failed.
    t.after(async () => {
      try { await shellBroker?.close(); } catch {}
      try { transport?.close(); await transport?.reap({ allowEscalated: true }); } catch {}
      await rm(root, { recursive: true, force: true });
    });
    const featureDir = path.join(root, "feature"), rootDir = path.join(root, "state");
    const target = path.join(root, "checkout"), git = path.join(target, ".git"), objects = path.join(git, "objects");
    await mkdir(featureDir); await mkdir(objects, { recursive: true });
    const helper = path.join(featureDir, "host-scope-gate");
    const compiled = spawnSync("cc", ["-std=c11", "-O2", "-static",
      fileURLToPath(new URL("./host-scope-gate/gate.c", import.meta.url)), "-o", helper], { encoding: "utf8", timeout: 15000 });
    assert.equal(compiled.status, 0, compiled.stderr);
    await chmod(helper, 0o555);
    const store = createChildTaskStore({ rootDir });
    const parentTaskId = "task_1:fixture.test";
    const child = await store.create({ parentTaskId, agentKind: "mcode",
      targetMode: "isolated-worktree", target, actor: "codex", text: "fixture" });
    const identity = async dir => { const info = await stat(dir); return `${info.dev}:${info.ino}`; };
    const worktree = { path: target, creatorChildId: child.childId, ownerEpoch: 1,
      rootIdentity: await identity(target), gitIdentity: await identity(git), objectsIdentity: await identity(objects) };
    const scopeOptions = { featureDir, rootDir, childId: child.childId,
      parentTaskId, target, worktree,
      authority: { schema: 1, generationId: "grant_fixture", isCurrent: () => true } };
    const bwrap = '/usr/bin/bwrap';
    const transportOptions = { command: bwrap,
      args: ["--unshare-pid", "--unshare-user", "--unshare-net", "--die-with-parent",
        "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
        "--symlink", "usr/lib64", "/lib64", "--dir", "/opt", "--dir", "/workspace", "--proc", "/proc",
        "--bind", target, "/workspace", "--ro-bind", git, "/workspace/.git", "--", "/bin/sh", "-c",
        "printf tracked > /workspace/written; exec /bin/cat"],
      cwd: root, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, expectedExecutables: [bwrap] };
    const result = await withSharedWriterScope(scopeOptions, async () => {
      if (name === "ordinary" && enabled) {
        const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
        const tracking = await capability.prepareJobTracking(target);
        shellBroker = await startOpenCodeShellBroker({ socketPath: path.join(root, "shell.sock"),
          workspace: target, gitPlaceholder: git, ...tracking });
      }
      transport = await createTransport(StdioJsonRpcTransport, transportOptions, { enabled });
      if (enabled) assert.equal(transport.projectToolsEnabled, true);
      await transport.ready({ timeoutMs: 5000 });
      for (let attempt = 0; attempt < 200; attempt++) {
        try { if (await readFile(path.join(target, "written"), "utf8") === "tracked") break; }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(await readFile(path.join(target, "written"), "utf8"), "tracked");
      if (shellBroker) {
        const job = await runShellJob(shellBroker, path.join(root, "shell.sock"),
          { jobId: "shell_job", command: "printf shell-tracked > shell-result" });
        assert.equal(job.exit, 0);
        assert.equal(await readFile(path.join(target, "shell-result"), "utf8"), "shell-tracked");
        await shellBroker.close();
      }
      return transport;
    });
    assert.ok(result.controller);
    assert.equal(result.controller.snapshot().childId, child.childId);
    if (shellBroker) assert.equal((await result.controller.observe()).jobs.jobs[0].state, "settled");
    transport.close();
    assert.equal((await transport.reap({ allowEscalated: true })).status, "CONFIRMED_EMPTY");
    assert.equal((await result.controller.observe()).closed, true);
    if (name === "ordinary" && !enabled) {
      let rejectedGateFd;
      await assert.rejects(withSharedWriterScope(scopeOptions, async () => {
        const capability = process[Symbol.for("codex-desktop.acp.shared-writer-scope.v1")].getStore();
        rejectedGateFd = (await capability.prepareJobTracking(target)).writerJobGate.fd;
        const invalid = { ...transportOptions, args: transportOptions.args.slice(0, transportOptions.args.indexOf('--') + 1) };
        await capability.prepare(invalid, null, null);
      }), /ACP_SHARED_WRITER_CLEANUP_UNCONFIRMED/u);
      assert.throws(() => fstatSync(rejectedGateFd), { code: 'EBADF' },
        'a pre-spawn preparation failure closes the gate instead of leaking it');
      // A failed resume can retry session/load only after its first scope is
      // closed. A still-running attempt must not leak its CAPABILITY_DENIED.
      for (const clean of [false, true]) {
        const refusal = Object.assign(Error("capability is not effective"), { code: "CAPABILITY_DENIED" });
        try {
          await assert.rejects(withSharedWriterScope(scopeOptions, async () => {
            transport = await createTransport(StdioJsonRpcTransport, transportOptions, { enabled: false });
            await transport.ready({ timeoutMs: 5000 });
            if (clean) { transport.close(); await transport.reap({ allowEscalated: true }); }
            throw refusal;
          }), error => clean ? error === refusal : error.code === "ACP_SHARED_WRITER_CLEANUP_UNCONFIRMED");
        } finally { transport?.close(); await transport?.reap({ allowEscalated: true }); }
      }
      class DelayedReap extends StdioJsonRpcTransport {
        attempts = 0;
        async reap(...args) {
          if (++this.attempts === 1) return { status: "UNCONFIRMED" };
          return super.reap(...args);
        }
      }
      const pending = await withSharedWriterScope(scopeOptions, async () => {
        transport = await createTransport(DelayedReap, transportOptions, { enabled: false });
        await transport.ready({ timeoutMs: 5000 });
        return true;
      });
      assert.equal((await transport.reap()).status, "UNCONFIRMED");
      assert.equal((await pending.controller.observe()).jobs.closed, false,
        "an inconclusive reap must leave writer job tracking active for retry");
      transport.close();
      assert.equal((await transport.reap({ allowEscalated: true })).status, "CONFIRMED_EMPTY");
      assert.equal((await pending.controller.observe()).jobs.closed, true);
    }
  });
}

function fakeTransport({ rows, bootId, helperSha256, identity = null }) {
  let actor = null;
  let released = false;
  return {
    identity: identity ?? { pid: 4244, processGroupId: 4246, startTicks: "902" },
    async ready() {},
    async observeHeldScopeGate() {
      return {
        authoritative: false,
        completeScope: false,
        bootId,
        namespace: { device: "4", inode: "5" },
        namespaceInit: { pid: 4243, startTicks: 901, namespacePid: 1 },
        helper: { pid: 4242, startTicks: 900, namespacePid: 3,
          sha256: helperSha256, device: "6", inode: "7" },
      };
    },
    attachScopeGateActor(factory) {
      actor = factory({
        async writeRelease() { released = true; return true; },
        async closeGate() { return true; },
      });
      return { attached: true, authoritative: false };
    },
    async prepareScopeGate() { return actor.prepare(); },
    async releaseScopeGate() {
      if (!actor) throw Error("missing actor");
      const result = await actor.release();
      return { ...result, writeCompleted: result.ok && released };
    },
    async retireScopeGate() {
      if (!actor) throw Error("missing actor");
      return actor.retire();
    },
    get rows() { return rows; },
  };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "writer-scope-"));
  const stateRoot = path.join(root, "state");
  const targetPath = path.join(root, "worktree");
  const helperPath = path.join(root, "host-scope-gate");
  await mkdir(targetPath, { recursive: true });
  await mkdir(path.join(targetPath, ".git"), { recursive: true });
  await writeFile(helperPath, "fixture static gate", { mode: 0o555 });
  await chmod(helperPath, 0o555);
  const store = createChildTaskStore({ rootDir: stateRoot });
  const { childId } = await store.create({ parentTaskId: "task_1", agentKind: "codex-acp",
    targetMode: "isolated-worktree", target: targetPath, actor: "codex", text: "Write scope fixture" });
  const bootId = "b007-7f3a";
  const rows = [
    { pid: 4242, state: "S", ppid: 4243, pgrp: 4246, session: 4245, startTicks: 900 },
    { pid: 4243, state: "S", ppid: 4244, pgrp: 4246, session: 4245, startTicks: 901 },
    { pid: 4244, state: "S", ppid: 1, pgrp: 4246, session: 4245, startTicks: 902 },
  ];
  const helperSha256 = createHash("sha256").update("fixture static gate").digest("hex");
  const transport = fakeTransport({ rows, bootId, helperSha256 });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, stateRoot, targetPath, helperPath, store, childId, bootId, rows, transport };
}

test("a held Codex writer records the observed gate generation before release", async (t) => {
  const f = await fixture(t);
  const controller = await beginHeldWriterScope({
    transport: f.transport,
    rootDir: f.stateRoot,
    childId: f.childId,
    creatorChildId: f.childId,
    parentTaskId: "task_1",
    ownerEpoch: 1,
    targetMode: "isolated-worktree",
    targetPath: f.targetPath,
    worktree: { rootIdentity: "1:2", gitIdentity: "1:3", objectsIdentity: "1:4" },
    grantGenerationId: "grant_fixture",
    isCurrent: () => true,
    helperPath: f.helperPath,
    proc: fakeProc(f.rows, f.bootId),
    readNamespace: async () => `pid:[5]`,
    now: () => "2026-11-05T00:00:00.000Z",
  });
  const generation = controller.snapshot();
  assert.equal(writerScopeGenerationProblem(generation), null);
  assert.equal(generation.scopeDigest.length, 64);
  assert.equal(generation.leaderPid, 4244);
  assert.equal(generation.namespaceInitPid, 4243);
  const prepared = await f.store.readScopeGate({ childId: f.childId, gateId: generation.gateId });
  assert.equal(prepared.intentRecorded, false);
  const released = await controller.release();
  assert.equal(released.ok, true);
  assert.equal(released.intentRecorded, true);
  assert.equal(released.authoritative, false);
  const observed = await controller.observe();
  assert.equal(observed.namespaceInitPresent, true);
  assert.equal(observed.completeScope, false);
  assert.deepEqual(observed.members.map(member => member.pid), [4242, 4243]);
  f.rows.splice(0, f.rows.length);
  const closed = await controller.observe();
  assert.equal(closed.namespaceInitPresent, false);
  assert.equal(closed.closed, true);
  assert.equal(closed.authoritative, false);
  const releaseObservation = await controller.releaseObservation();
  assert.ok(releaseObservation.blockers.includes("job-registry-missing"));
  assert.ok(releaseObservation.blockers.includes("effect-inventory-incomplete"));
});

test("a missing or changed gate refuses writer-scope preparation", async (t) => {
  const f = await fixture(t);
  await assert.rejects(() => beginHeldWriterScope({
    transport: f.transport,
    rootDir: f.stateRoot,
    childId: f.childId,
    parentTaskId: "task_1",
    targetMode: "isolated-worktree",
    targetPath: f.targetPath,
    grantGenerationId: "grant_fixture",
    isCurrent: () => true,
    proc: fakeProc(f.rows, f.bootId),
    readNamespace: async () => "pid:[5]",
  }), /ACP_WRITER_SCOPE_GATE_REQUIRED/u);
  assert.ok((await readScopeGateBytes(f.helperPath)).length > 0);
  await chmod(f.helperPath, 0o644);
  await writeFile(f.helperPath, "changed", { mode: 0o555 });
  await chmod(f.helperPath, 0o555);
  await assert.rejects(() => beginHeldWriterScope({
    transport: f.transport,
    rootDir: f.stateRoot,
    childId: f.childId,
    parentTaskId: "task_1",
    targetMode: "isolated-worktree",
    targetPath: f.targetPath,
    grantGenerationId: "grant_fixture",
    isCurrent: () => true,
    helperPath: f.helperPath,
    helperSha256: "0".repeat(64),
    proc: fakeProc(f.rows, f.bootId),
    readNamespace: async () => "pid:[5]",
  }), /ACP_WRITER_SCOPE_GATE_CHANGED/u);
});

test("the writer job gate binds one verified descriptor for child execution", async (t) => {
  const f = await fixture(t);
  const bytes = await readFile(f.helperPath);
  await assert.rejects(createWriterJobGateFacility({
    helperPath: f.helperPath,
    expectedSha256: "0".repeat(64),
  }), /ACP_WRITER_JOB_GATE_CHANGED/u);
  const gate = await createWriterJobGateFacility({
    helperPath: f.helperPath,
    expectedSha256: createHash("sha256").update(bytes).digest("hex"),
  });
  assert.ok(fstatSync(gate.fd).isFile());
  assert.deepEqual(gate.sandboxArgs(["--die-with-parent", "--", "/bin/true"]), [
    "--die-with-parent", "--ro-bind-fd", "3", "/opt/codex-acp/writer-job-gate",
    "--", "/opt/codex-acp/writer-job-gate", "/bin/true",
  ]);
  assert.deepEqual(gate.stdio(["pipe", "pipe", "pipe"]),
    ["pipe", "pipe", "pipe", gate.fd]);
  await gate.close();
  await gate.close();
  assert.throws(() => gate.stdio(["pipe", "pipe", "pipe"]), /ACP_WRITER_JOB_GATE_CLOSED/u);
  assert.throws(() => fstatSync(gate.fd), { code: "EBADF" });
});



function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try {
        if (await predicate()) return resolve();
        if (Date.now() >= deadline) return reject(Error("writer-job fixture timeout"));
        setTimeout(poll, 20);
      } catch (error) { reject(error); }
    };
    void poll();
  });
}

function runShellJob(broker, socketPath, { jobId, command, timeout = 5000 }) {
  broker.allow({ jobId, sessionId: "session_1", callId: `call_${jobId}`,
    command, cwd: "/workspace", timeout });
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let buffer = "", settled = false;
    const output = [];
    const timer = setTimeout(() => {
      if (!settled) reject(Error("writer-job shell timeout"));
      socket.destroy();
    }, 15000);
    socket.once("connect", () => socket.write(JSON.stringify({ command, cwd: "/workspace" }) + "\n"));
    socket.on("data", chunk => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) break;
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try {
          const row = JSON.parse(line);
          for (const key of ["stdout", "stderr"])
            if (row[key]) output.push(Buffer.from(row[key], "base64").toString("utf8"));
          if (Number.isInteger(row.exit)) {
            settled = true; clearTimeout(timer);
            resolve({ exit: row.exit, output: output.join("") });
          }
        } catch (error) {
          settled = true; clearTimeout(timer); reject(error); socket.destroy();
        }
      }
    });
    socket.on("error", error => {
      if (!settled) { settled = true; clearTimeout(timer); reject(error); }
    });
    socket.once("close", () => {
      if (!settled) { settled = true; clearTimeout(timer); reject(Error("writer-job shell closed")); }
    });
  });
}

// A running sandboxed job whose process list the test controls once it settles.
async function drainingJob(t, listWhileSettling) {
  const f = await fixture(t);
  const real = createProcReader(), bootId = await real.bootId();
  const self = (await real.list()).find(row => row.pid === process.pid);
  const init = { ...self, pid: 2 ** 30, startTicks: self.startTicks + 1 };
  let settling = false;
  const proc = { ...real, bootId: async () => bootId,
    list: async () => settling ? listWhileSettling({ self, init }) : [self, init] };
  const jobs = createWriterJobRegistry({ rootDir: f.stateRoot, childId: f.childId, parentTaskId: "task_1", proc });
  const controller = await beginHeldWriterScope({
    transport: fakeTransport({ rows: [self], bootId,
      helperSha256: createHash("sha256").update("fixture static gate").digest("hex"),
      identity: { pid: self.pid, processGroupId: self.pgrp, startTicks: String(self.startTicks) } }),
    rootDir: f.stateRoot, childId: f.childId, creatorChildId: f.childId, parentTaskId: "task_1", ownerEpoch: 1,
    targetMode: "isolated-worktree", targetPath: f.targetPath,
    worktree: { rootIdentity: "1:2", gitIdentity: "1:3", objectsIdentity: "1:4" },
    grantGenerationId: "grant_fixture", isCurrent: () => true, helperPath: f.helperPath, jobRegistry: jobs, proc,
    readNamespace: async () => "pid:[5]", now: () => "2026-11-05T00:00:00.000Z" });
  assert.equal((await controller.release()).ok, true);
  const registration = await jobs.intent({ jobKind: "shell", jobId: "drain_job", callerSessionId: "session_1",
    callerCallId: "call_drain_job", commandDigest: "8".repeat(64), timeoutMs: 5000 });
  await jobs.started(registration, { pid: self.pid }, { childPid: init.pid,
    mountNamespace: 1, networkNamespace: 2, pidNamespace: 3 });
  settling = true;
  return { jobs, settle: () => jobs.settled(registration, { exitCode: 0 }) };
}

test("a writer job settles once its sandbox init drains and stays unknown while it remains", { timeout: 15000 }, async t => {
  for (const [lingers, state] of [[2, "settled"], [Infinity, "unknown"]]) {
    let polls = 0;
    const { jobs, settle } = await drainingJob(t, ({ self, init }) => [self, ...(++polls > lingers ? [] : [init])]);
    if (state === "settled") assert.equal(await settle(), true);
    else await assert.rejects(settle(), /ACP_WRITER_JOB_SANDBOX_UNDRAINED/u);
    assert.equal(jobs.snapshot().jobs[0].state, state);
  }
});

test("a late process-list result cannot change a job another transition settled", { timeout: 15000 }, async t => {
  for (const late of ["fails", "still shows the init"]) {
    let polls = 0, finish, reached;
    const waiting = new Promise(resolve => { reached = resolve; });
    const { jobs, settle } = await drainingJob(t, ({ self, init }) => {
      polls += 1;
      if (polls === 1) return [self, init];
      if (polls > 2) return [self];
      reached();
      return new Promise((resolve, reject) => {
        finish = () => late === "fails" ? reject(Error("fixture process list failure")) : resolve([self, init]);
      });
    });
    const first = settle();
    first.catch(() => {});
    await waiting;
    assert.equal(await settle(), true);
    const before = jobs.snapshot();
    assert.equal(before.jobs[0].state, "settled");
    finish();
    await assert.rejects(first, /ACP_WRITER_JOB_SETTLE_STATE_INVALID/u);
    assert.deepEqual(jobs.snapshot(), before);
  }
});

// Holds a job's start callback until the test allows it. A job refused before
// that callback must fail the wait, and cleanup must always release the hold.
function holdJobStart() {
  let allow, observe;
  const allowed = new Promise(resolve => { allow = resolve; });
  const observed = new Promise(resolve => { observe = resolve; });
  return {
    allow,
    async wait() { observe(); await allowed; },
    observedOrExit: job => Promise.race([observed, job.then(({ exit }) => {
      throw Error(`writer job exited before its start was observed (exit ${exit})`);
    })]),
  };
}

async function closeHeldBroker(hold, broker) {
  hold.allow();
  await broker?.close();
}

test("a writer job refused before it starts fails promptly and its broker still closes", { timeout: 15000 }, async t => {
  const hold = holdJobStart();
  let broker;
  t.after(() => closeHeldBroker(hold, broker));
  const f = await fixture(t);
  const socketPath = path.join(f.root, "shell.sock");
  const unused = () => { throw Error("a refused job must not reach this step"); };
  broker = await startOpenCodeShellBroker({
    socketPath, workspace: f.targetPath, gitPlaceholder: path.join(f.targetPath, ".git"), writable: true,
    writerJobRegistry: { intent: async () => { throw Error("fixture refusal"); },
      started: unused, settled: unused, failed: unused },
    writerJobGate: { fd: 3, sandboxArgs: unused, stdio: unused, attach: unused },
  });
  const job = runShellJob(broker, socketPath, { jobId: "refused_job", command: "true" });
  await assert.rejects(hold.observedOrExit(job),
    { message: "writer job exited before its start was observed (exit 126)" });
  let released = false;
  const held = hold.wait().then(() => { released = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(released, false);
  await closeHeldBroker(hold, broker);
  await held;
  assert.equal(broker.snapshot().closed, true);
  await assert.rejects(stat(socketPath), { code: "ENOENT" });
});

test("the actual shell broker registers and observes a normal job under one writer generation", {
  timeout: 30000,
}, async (t) => {
  const hold = holdJobStart();
  let broker;
  // Registered before the fixture's own cleanup, so a timed-out test still
  // closes its listener before the socket folder is removed.
  t.after(() => closeHeldBroker(hold, broker));
  const f = await fixture(t);
  const proc = createProcReader();
  const bootId = await proc.bootId();
  const rows = await proc.list();
  const self = rows.find(row => row.pid === process.pid);
  assert.ok(self);
  const helperSha256 = createHash("sha256").update("fixture static gate").digest("hex");
  const transport = fakeTransport({ rows, bootId, helperSha256,
    identity: { pid: self.pid, processGroupId: self.pgrp, startTicks: String(self.startTicks) } });
  const jobs = createWriterJobRegistry({
    rootDir: f.stateRoot, childId: f.childId, parentTaskId: "task_1", proc,
  });
  const gateBinary = path.join(f.root, "job-scope-gate");
  const compiled = spawnSync("cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror",
    "-static", fileURLToPath(new URL("./host-scope-gate/gate.c", import.meta.url)),
    "-o", gateBinary], { encoding: "utf8", timeout: 15000 });
  assert.equal(compiled.status, 0, `${compiled.stdout}\n${compiled.stderr}`.slice(-5000));
  await chmod(gateBinary, 0o555);
  const writerJobGate = await createWriterJobGateFacility({
    helperPath: gateBinary,
    expectedSha256: createHash("sha256").update(await readFile(gateBinary)).digest("hex"),
  });
  t.after(() => writerJobGate.close());
  const gatedJobs = Object.freeze({
    bind: jobs.bind.bind(jobs),
    replay: jobs.replay.bind(jobs),
    snapshot: jobs.snapshot.bind(jobs),
    releaseObservation: jobs.releaseObservation.bind(jobs),
    intent: jobs.intent.bind(jobs),
    async started(registration, child, sandbox) {
      await hold.wait();
      return jobs.started(registration, child, sandbox);
    },
    settled: jobs.settled.bind(jobs),
    failed: jobs.failed.bind(jobs),
    close: jobs.close.bind(jobs),
  });
  const controller = await beginHeldWriterScope({
    transport,
    rootDir: f.stateRoot,
    childId: f.childId,
    creatorChildId: f.childId,
    parentTaskId: "task_1",
    ownerEpoch: 1,
    targetMode: "isolated-worktree",
    targetPath: f.targetPath,
    worktree: { rootIdentity: "1:2", gitIdentity: "1:3", objectsIdentity: "1:4" },
    grantGenerationId: "grant_fixture",
    isCurrent: () => true,
    helperPath: f.helperPath,
    jobRegistry: gatedJobs,
    proc,
    readNamespace: async () => `pid:[5]`,
    now: () => "2026-11-05T00:00:00.000Z",
  });
  assert.equal((await controller.release()).ok, true);
  const socketPath = path.join(f.root, "shell.sock");
  await assert.rejects(startOpenCodeShellBroker({
    socketPath: path.join(f.root, "ungated-shell.sock"),
    workspace: f.targetPath,
    gitPlaceholder: path.join(f.targetPath, ".git"),
    writable: true,
    writerJobRegistry: gatedJobs,
  }), /OPENCODE_SHELL_JOB_GATE_INVALID/u);
  broker = await startOpenCodeShellBroker({
    socketPath,
    workspace: f.targetPath,
    gitPlaceholder: path.join(f.targetPath, ".git"),
    writable: true,
    writerJobRegistry: gatedJobs,
    writerJobGate,
  });
  try {
    assert.ok((await controller.releaseObservation()).blockers.includes("job-effect-inventory-incomplete"));
    const running = runShellJob(broker, socketPath, {
      jobId: "shell_job", command: "printf entered > pre-release.txt; sleep 2; printf scoped-host-job",
    });
    await hold.observedOrExit(running);
    await assert.rejects(readFile(path.join(f.targetPath, "pre-release.txt"), "utf8"),
      { code: "ENOENT" });
    hold.allow();
    await Promise.race([
      waitFor(() => {
        const rows = jobs.snapshot().jobs;
        if (rows.some(job => job.state === "running")) return true;
        if (rows.some(job => ["settled", "failed", "unknown"].includes(job.state)))
          throw Error(`writer job ended before running: ${rows.map(job => job.state).join()}`);
        return false;
      }),
      running.then(({ exit }) => {
        throw Error(`writer job exited before running was observed (exit ${exit})`);
      }),
    ]);
    const restartedWhileRunning = await restoreWriterJobRegistry({
      rootDir: f.stateRoot,
      childId: f.childId,
      parentTaskId: "task_1",
      generation: controller.snapshot(),
      proc,
    });
    assert.equal(restartedWhileRunning.snapshot().replayState, "complete");
    assert.equal(restartedWhileRunning.snapshot().restartObserved, true);
    assert.equal(restartedWhileRunning.snapshot().jobs[0].state, "running");
    assert.equal(restartedWhileRunning.releaseObservation().reason, "job-undrained");
    await assert.rejects(() => restartedWhileRunning.intent({
      jobKind: "shell", jobId: "overlap_job", callerSessionId: "session_2",
      callerCallId: "call_overlap_job", commandDigest: "8".repeat(64), timeoutMs: 5000,
    }), /ACP_WRITER_JOB_RESTART_UNRECONCILED/u);
    const held = await controller.releaseObservation();
    assert.ok(held.blockers.includes("job-undrained"));
    const result = await running;
    assert.equal(result.exit, 0);
    assert.equal(result.output, "scoped-host-job");
    assert.equal(await readFile(path.join(f.targetPath, "pre-release.txt"), "utf8"), "entered");
    const observed = await controller.observe();
    assert.equal(observed.jobs.jobs.length, 1);
    assert.equal(observed.jobs.jobs[0].state, "settled");
    assert.ok(observed.jobs.jobs[0].identity.pid > 1);
    assert.equal(observed.jobs.jobs[0].sandbox.kind, "bubblewrap-pid-namespace");
    assert.ok(observed.jobs.jobs[0].sandbox.initPid > 1);
    assert.equal(observed.jobs.jobs[0].sandbox.namespaceClosed, true);
    const finalObservation = await controller.releaseObservation();
    assert.ok(!finalObservation.blockers.includes("job-undrained"));
    assert.ok(finalObservation.blockers.includes("job-effect-inventory-incomplete"));
    assert.ok(finalObservation.blockers.includes("release-authority-unqualified"));
    assert.equal(finalObservation.ok, false);
    const restartedAfterSettlement = await restoreWriterJobRegistry({
      rootDir: f.stateRoot,
      childId: f.childId,
      parentTaskId: "task_1",
      generation: controller.snapshot(),
      proc,
    });
    assert.equal(restartedAfterSettlement.snapshot().jobs[0].state, "settled");
    assert.equal(restartedAfterSettlement.snapshot().jobs[0].sandbox.namespaceClosed, true);
    assert.equal(restartedAfterSettlement.releaseObservation().reason,
      "job-effect-inventory-incomplete");
    const interrupted = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore" });
    const interruptedClosed = new Promise(resolve => interrupted.once("close", resolve));
    const interruptedRegistration = await restartedAfterSettlement.intent({
      jobKind: "shell", jobId: "orphan_job", callerSessionId: "session_2",
      callerCallId: "call_orphan_job", commandDigest: "7".repeat(64), timeoutMs: 5000,
    });
    await restartedAfterSettlement.started(interruptedRegistration, interrupted);
    const parallelRegistration = await restartedAfterSettlement.intent({
      jobKind: "web-search", jobId: "parallel_job", callerSessionId: "session_2",
      callerCallId: "call_parallel_job", commandDigest: "6".repeat(64), timeoutMs: 5000,
    });
    assert.notEqual(parallelRegistration.writerJobId, interruptedRegistration.writerJobId,
      "a fresh job may start while another fresh job runs after a clean replay");
    await restartedAfterSettlement.failed(parallelRegistration, "fixture-not-spawned");
    interrupted.kill("SIGKILL");
    await interruptedClosed;
    const restartedAfterInterruption = await restoreWriterJobRegistry({
      rootDir: f.stateRoot,
      childId: f.childId,
      parentTaskId: "task_1",
      generation: controller.snapshot(),
      proc,
    });
    const interruptedReplay = restartedAfterInterruption.snapshot().jobs
      .find(job => job.jobId === "orphan_job");
    assert.equal(interruptedReplay.state, "unknown");
    assert.equal(interruptedReplay.reason, "restart-identity-lost");
    assert.equal(restartedAfterInterruption.releaseObservation().reason,
      "job-observation-incomplete");
  } finally {
    await closeHeldBroker(hold, broker);
    jobs.close();
    await controller.retire();
    await writerJobGate.close();
  }
});

test("carried cleanup receipt survives replay of a late writer-job event", async t => {
  const f = await fixture(t);
  const proc = fakeProc(f.rows, f.bootId);
  const { child } = await f.store.read({ childId: f.childId });
  const controller = await beginHeldWriterScope({
    transport: f.transport, rootDir: f.stateRoot, childId: f.childId,
    creatorChildId: f.childId, parentTaskId: child.parentTaskId, ownerEpoch: 1,
    targetMode: "isolated-worktree", targetPath: f.targetPath,
    worktree: { rootIdentity: "1:2", gitIdentity: "1:3", objectsIdentity: "1:4" },
    grantGenerationId: "fixture-grant", isCurrent: () => true,
    helperPath: f.helperPath, proc, readNamespace: async () => "pid:[4125]",
  });
  const scope = { rootDir: f.stateRoot, childId: f.childId,
    parentTaskId: child.parentTaskId, generation: controller.snapshot(), proc };
  const registry = await restoreWriterJobRegistry(scope);
  const job = await registry.intent({ jobKind: "shell", jobId: "fixture-job",
    callerSessionId: "fixture-session", callerCallId: "fixture-call",
    commandDigest: "a".repeat(64), timeoutMs: 5000 });
  await f.store.setStatus({ childId: f.childId, status: "reconciliation-required" });
  const held = (await f.store.read({ childId: f.childId })).child;
  const receipt = { transport: "unconfirmed", disposition: "abandoned" };
  await f.store.recordSessionCleanup({ childId: f.childId, parentTaskId: child.parentTaskId,
    expectedHistoryHead: held.historyHead, receipt, isIdle: () => true });

  await registry.failed(job, "pre-spawn-refused");
  const replayed = (await restoreWriterJobRegistry(scope)).snapshot();
  assert.equal(replayed.jobs.length, 1);
  assert.equal(replayed.jobs[0].state, "failed");
  assert.equal(replayed.jobs[0].reason, "pre-spawn-refused");
  assert.deepEqual((await f.store.read({ childId: f.childId })).child.cleanupReconciliation, receipt);

  const page = await f.store.readHistory({ childId: f.childId });
  const event = page.entries.find(frame => frame.body.kind === "writer-job" && frame.body.phase === "failed");
  const { evidenceId: _id, projectionDigest: _projection, retainedSessionCleanup, ...payload } = event.body;
  assert.ok(retainedSessionCleanup);
  await assert.rejects(f.store.appendEvidence({ childId: f.childId, ...payload, unexpected: true }), { code: "INVALID_INPUT" });
});

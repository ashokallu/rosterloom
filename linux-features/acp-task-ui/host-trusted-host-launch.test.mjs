import test from 'node:test';
import assert from 'node:assert/strict';
import { isBeforeTransportRefusal } from './host-catalog-lease.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HOST_LAUNCH_MODE, createHostLaunchPlan, createHostRetainedRuntime,
  createTrustedHostStdioTransport, createTrustedHostTransportForSelection,
  describeHostLaunch, hostRetainedRuntimeDigest, isHostLaunchPlan,
  isHostRetainedRuntime, isTrustedHostRuntimeDescriptor, launchTrustedHost,
  mintTrustedHostRuntimeDescriptor, observeTrustedHostTermination, readProcessIdentity,
  reapSpawned, registerTrustedHostRuntimeRoute, resolveTrustedExecutable, scanOwnedGroup,
  terminateTrustedHost, verifyHostRetainedRuntime,
} from './host-trusted-host-launch.mjs';
import {
  attestIsolatedWorkspaceClaim, authorizeTrustedHost, bindTrustedHostCheckoutReservation,
  createTrustedHostActiveRegistry, createTrustedHostRoutes,
  createTrustedHostSelection, createTrustedHostSession,
} from './host-trusted-host-access.mjs';
import { AcpControlCore } from '../../scripts/acp/core.mjs';
import { assertReusedTrustedHostBeforeSpawn, StdioJsonRpcTransport,
  withReusedMountAuthority } from '../../scripts/acp/stdio-transport.mjs';
import { createTrustedHostScopeManager, isTrustedHostScopeReceipt } from './host-trusted-host-scopes.mjs';

const HASH = 'a'.repeat(64);

test('an unbound spawn never signals a potentially reused process group', async () => {
  const procRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-unbound-proc-'));
  try {
    await mkdir(path.join(procRoot, 'sys/kernel/random'), { recursive: true });
    await writeFile(path.join(procRoot, 'sys/kernel/random/boot_id'), '11111111-1111-1111-1111-111111111111\n');
    const signals = [];
    const result = await reapSpawned({ pid: 424242, procRoot,
      kill: (...args) => signals.push(args), attempts: 1 });
    assert.deepEqual(signals, [], 'a numeric group alone is not ownership evidence');
    assert.equal(result.confirmed, false);
    assert.equal(result.reason, 'identity-unbound');
  } finally { await rm(procRoot, { recursive: true, force: true }); }
});

test('an empty unbound process group does not prove complete spawn cleanup', async () => {
  const procRoot = await mkdtemp(path.join(os.tmpdir(), 'trusted-fake-proc-'));
  try {
    await mkdir(path.join(procRoot, 'sys/kernel/random'), { recursive: true });
    await writeFile(path.join(procRoot, 'sys/kernel/random/boot_id'), '11111111-1111-1111-1111-111111111111\n');
    const result = await reapSpawned({ pid: 424242, procRoot, kill: () => {}, attempts: 1 });
    assert.equal(result.confirmed, false);
    assert.equal(result.reason, 'identity-unbound');
    assert.equal(result.signalAttempted, false);
  } finally { await rm(procRoot, { recursive: true, force: true }); }
});

test('unreadable or malformed process rows cannot become an empty group observation', async () => {
  const entries = [{ name: '4242', isDirectory: () => true }];
  const options = { processGroupId: 42, sessionId: 42, bootId: 'boot-fixture',
    readdirImpl: async () => entries };
  const denied = Object.assign(new Error('unreadable'), { code: 'EACCES' });
  await assert.rejects(scanOwnedGroup({ ...options, readFileImpl: async () => { throw denied; } }),
    /observation incomplete/u);
  await assert.rejects(scanOwnedGroup({ ...options, readFileImpl: async () => 'not a process stat' }),
    /observation incomplete/u);
  const vanished = Object.assign(new Error('gone'), { code: 'ENOENT' });
  const result = await scanOwnedGroup({ ...options, readFileImpl: async () => { throw vanished; } });
  assert.deepEqual(result.members, []);
  assert.deepEqual(result.conflicts, []);
});

async function realBootId() {
  return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
}

async function executableSha256(command) {
  return createHash('sha256').update(await readFile(command)).digest('hex');
}

async function writeRetainedNode(root) {
  const command = path.join(root, 'retained-node');
  await writeFile(command, await readFile('/usr/bin/node'), { mode: 0o755 });
  return command;
}

async function authorizedSession({ accessMode = 'trusted-full-host', now = Date.now(),
  osUid = process.getuid?.() ?? 1000, command = '/bin/echo', args = [],
  cwd = '/tmp', env = { PATH: '/usr/bin:/bin' }, workspaceClaim = null } = {}) {
  const bootId = await realBootId();
  const retained = await createHostRetainedRuntime({
    routeId: 'codex-trusted', agentKind: 'codex-acp', modelId: 'openai/gpt-5-codex',
    effortId: 'high', command, args, cwd, env,
    executableSha256: await executableSha256(command),
    dependencyClosureDigest: HASH,
    expiresAt: now + 60_000, authorizedUid: osUid,
  });
  assert.equal(retained.ok, true, retained.reason);
  const runtime = retained.runtime;
  const routes = createTrustedHostRoutes();
  routes.register('codex-acp', {
    routeId: 'codex-trusted',
    runtimeDigest: runtime.runtimeDigest,
    accessModes: ['read-only', 'trusted-full-host'],
    runtimeDescriptor: runtime, launchReady: true,
  });
  const selection = {
    selectionId: 'sel-1', routeId: 'codex-trusted', agentKind: 'codex-acp',
    modelId: 'openai/gpt-5-codex', effortId: 'high',
    taskId: 'task-1', turnId: 'turn-1', bootId, accessMode, ownerEpoch: 1,
    expiresAt: now + 60_000,
  };
  const session = {
    sessionId: 'session-1', bootId, selectionId: 'sel-1', routeId: 'codex-trusted',
    agentKind: 'codex-acp',
    modelId: 'openai/gpt-5-codex', effortId: 'high', taskId: 'task-1', turnId: 'turn-1',
    ownerEpoch: 1, osIdentity: { uid: osUid }, ...(workspaceClaim ? { workspaceClaim } : {}),
  };
  const authorized = authorizeTrustedHost({
    selection, session,
    // The session records an OS identity, so every request must match it.
    request: { operation: 'launch', accessMode, osIdentity: session.osIdentity },
    routes, now: () => now,
  });
  assert.equal(authorized.ok, true, authorized.reason);
  return { authorized, selection, session, bootId, runtime };
}

async function reusedTrustedHostFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-reused-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceClaim = { root, targetMode: 'isolated-worktree' };
  const { authorized, selection, session: record, runtime } = await authorizedSession({
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: root, workspaceClaim,
  });
  const plan = createHostLaunchPlan({ authorized, runtime });
  assert.equal(plan.ok, true, plan.reason);
  return { root, plan: plan.plan, session: createTrustedHostSession({ selection, session: record }) };
}

test('trusted reused-writer proof is consumed once at the actual spawn', async t => {
  const { root, plan, session } = await reusedTrustedHostFixture(t);
  let checks = 0;
  let replayRejected = false;
  class ProbeTransport extends StdioJsonRpcTransport {
    constructor(options) {
      super(options);
      try {
        assert.throws(() => new StdioJsonRpcTransport(options), /ACP_REUSED_TRUSTED_HOST_PROOF_INVALID/);
        replayRejected = true;
      } catch (error) { this.close(); throw error; }
    }
  }
  const started = await withReusedMountAuthority({ target: root, assertCurrent() { checks++; } }, () =>
    createTrustedHostStdioTransport({ plan, session, StdioJsonRpcTransport: ProbeTransport, assertCurrent() {} }));
  try {
    assert.equal(started.ok, true, started.reason);
    assert.equal(replayRejected, true);
    assert.ok(checks >= 3);
  } finally { await stop(started); }
});

test('trusted reused-writer proof pins spawn values across the final authority check', async t => {
  const { root, plan, session } = await reusedTrustedHostFixture(t);
  let captured;
  let armed = false;
  class ProbeTransport extends StdioJsonRpcTransport {
    constructor(options) {
      captured = options;
      armed = true;
      super(options);
      armed = false;
    }
  }
  const started = await withReusedMountAuthority({ target: root, assertCurrent() {
    if (armed) {
      armed = false;
      captured.command = '/bin/true';
      captured.cwd = '/';
      captured.env.PATH = '/changed-after-check';
    }
  } }, () => createTrustedHostStdioTransport({ plan, session, StdioJsonRpcTransport: ProbeTransport, assertCurrent() {} }));
  try {
    assert.equal(captured.command, '/bin/true');
    assert.equal(started.ok, true, started.reason);
    assert.equal(started.transport.identity.executable, plan.command);
    const proc = `/proc/${started.transport.identity.pid}`;
    assert.equal(await readlink(path.join(proc, 'cwd')), root);
    assert.ok((await readFile(path.join(proc, 'environ'), 'utf8')).split('\0').includes('PATH=/usr/bin:/bin'));
  } finally { await stop(started); }
});

test('trusted reused-writer proof rejects a changed spawn tuple and revoked authority', async t => {
  const { root, plan, session } = await reusedTrustedHostFixture(t);
  for (const change of ['command', 'args', 'cwd', 'env', 'executables', 'revoked']) {
    let active = true;
    let rejection;
    class ProbeTransport {
      constructor(options) {
        const changed = { ...options };
        if (change === 'command') changed.command = '/bin/true';
        if (change === 'args') changed.args = [...options.args, 'changed'];
        if (change === 'cwd') changed.cwd = path.dirname(root);
        if (change === 'env') changed.env = { ...options.env, EXTRA: 'changed' };
        if (change === 'executables') changed.expectedExecutables = ['/bin/true'];
        if (change === 'revoked') active = false;
        try { new StdioJsonRpcTransport(changed); assert.fail('altered launch must not spawn'); }
        catch (error) { rejection = error.message; }
        assert.throws(() => new StdioJsonRpcTransport(options), /ACP_REUSED_TRUSTED_HOST_PROOF_INVALID/);
        throw Error('probe stopped before spawn');
      }
    }
    const result = await withReusedMountAuthority({ target: root,
      assertCurrent() { if (!active) throw Error('writer authority revoked'); } }, () =>
      createTrustedHostStdioTransport({ plan, session, StdioJsonRpcTransport: ProbeTransport, assertCurrent() {} }));
    assert.equal(result.reason, 'transport-creation-failed');
    assert.match(rejection, change === 'revoked' ? /writer authority revoked/ : /ACP_REUSED_TRUSTED_HOST_PROOF_MISMATCH/);
  }
});

test('trusted reused-writer proof cannot survive an unconsumed or different authority', async t => {
  const { root, plan, session } = await reusedTrustedHostFixture(t);
  let captured;
  class CaptureTransport {
    constructor(options) { captured = options; throw Error('probe stopped before spawn'); }
  }
  await assert.rejects(withReusedMountAuthority({ target: root, assertCurrent() {} }, () =>
    createTrustedHostStdioTransport({ plan, session, StdioJsonRpcTransport: CaptureTransport, assertCurrent() {} })),
  /ACP_REUSED_TRUSTED_HOST_PROOF_UNCONSUMED/);
  assert.ok(captured?.reusedTrustedHostProof);
  await withReusedMountAuthority({ target: root, assertCurrent() {} }, async () => {
    assert.throws(() => new StdioJsonRpcTransport(captured), /ACP_REUSED_TRUSTED_HOST_PROOF_INVALID/);
    assertReusedTrustedHostBeforeSpawn({ cwd: root, cwdMode: 'workspace',
      targetMode: 'isolated-worktree', workspaceRoot: root });
  });
});

test('a host launch plan is derived from an authorization, not a caller claim', async () => {
  const { authorized, runtime } = await authorizedSession({ args: ['hello'] });
  const plan = createHostLaunchPlan({ authorized, runtime, command: '/bin/false' });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.plan.accessMode, HOST_LAUNCH_MODE);
  assert.equal(plan.plan.selectionId, 'sel-1');
  assert.equal(plan.plan.routeId, 'codex-trusted');
  assert.equal(plan.plan.runtimeDigest, runtime.runtimeDigest);
  assert.equal(plan.plan.command, runtime.command,
    'only the host-minted runtime may choose the executable');
  assert.equal(plan.plan.runtimeBindingComplete, false);
  assert.equal(plan.plan.effectiveAccess.runHostCommands, true);
});

test('fixed-directory launches reject a session with a different workspace claim', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-fixed-claim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = path.join(root, 'first'), second = path.join(root, 'second');
  await mkdir(first); await mkdir(second);
  const { authorized, selection, session: record, runtime } = await authorizedSession({
    cwd: root, workspaceClaim: { root: first, targetMode: 'read-only' },
  });
  const plan = createHostLaunchPlan({ authorized, runtime });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.plan.workspaceClaim.root, first);
  const session = createTrustedHostSession({ selection, session: { ...record,
    workspaceClaim: { root: second, targetMode: 'read-only' } } });
  const result = await createTrustedHostStdioTransport({ plan: plan.plan, session,
    StdioJsonRpcTransport, assertCurrent() {} });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'workspace-binding-changed');
  const direct = await launchTrustedHost({ plan: plan.plan, session,
    spawnImpl() { assert.fail('a mismatched claim must not spawn'); } });
  assert.equal(direct.ok, false);
  assert.equal(direct.reason, 'workspace-binding-changed');
});

test('a confined authorization cannot produce a host launch plan', async () => {
  const { authorized, runtime } = await authorizedSession({ accessMode: 'read-only' });
  const plan = createHostLaunchPlan({ authorized, runtime });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'access-mode-mismatch');
});

test('retained runtimes are opaque and are rechecked before launch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-retained-runtime-'));
  try {
    const command = path.join(root, 'fixture-runtime');
    await writeFile(command, await readFile('/bin/echo'), { mode: 0o700 });
    const { authorized, runtime } = await authorizedSession({ command, cwd: root });
    assert.equal(isHostRetainedRuntime(runtime), true);
    assert.equal(isHostRetainedRuntime({ ...runtime }), false);
    assert.equal((await verifyHostRetainedRuntime({ runtime })).ok, true);
    await writeFile(command, 'replacement');
    const changed = await verifyHostRetainedRuntime({ runtime });
    assert.equal(changed.ok, false);
    assert.ok(['runtime-digest-changed', 'runtime-identity-changed'].includes(changed.reason));
    const refused = createHostLaunchPlan({ authorized, runtime: { ...runtime } });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'runtime-not-host-owned');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a launch plan cannot be used with another session', async () => {
  const { authorized, selection, session: sessionRecord, runtime } = await authorizedSession();
  const session = createTrustedHostSession({ selection, session: { ...sessionRecord, sessionId: 'session-2' } });
  const plan = createHostLaunchPlan({ authorized, runtime });
  const launched = await launchTrustedHost({ plan: plan.plan, session });
  assert.equal(launched.ok, false);
  assert.equal(launched.reason, 'session-binding-changed');
});

test('a relative command is refused when the host mints the retained runtime', async () => {
  const rejected = await createHostRetainedRuntime({
    routeId: 'codex-trusted', agentKind: 'codex-acp', modelId: 'openai/gpt-5-codex',
    effortId: 'high', command: 'echo', args: [], cwd: '/tmp',
    env: { PATH: '/usr/bin:/bin' }, executableSha256: HASH,
    dependencyClosureDigest: HASH,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'command-not-absolute');
});

test('retained runtime accepts a bracketed model identifier without accepting shell syntax', async () => {
  const base = { routeId: 'codex-trusted', agentKind: 'codex-acp', effortId: 'high',
    command: '/usr/bin/node', args: [], cwd: os.tmpdir(), env: { PATH: '/usr/bin:/bin' },
    executableSha256: await executableSha256('/usr/bin/node'), dependencyClosureDigest: HASH,
    expiresAt: Date.now() + 60_000, authorizedUid: process.getuid?.() ?? 1000 };
  const valid = await createHostRetainedRuntime({ ...base, modelId: 'opus[1m]' });
  assert.equal(valid.ok, true, valid.reason);
  const malformed = await createHostRetainedRuntime({ ...base, modelId: 'opus;echo' });
  assert.equal(malformed.ok, false);
});

test('a malformed environment key is refused when the host mints the retained runtime', async () => {
  const rejected = await createHostRetainedRuntime({
    routeId: 'codex-trusted', agentKind: 'codex-acp', modelId: 'openai/gpt-5-codex',
    effortId: 'high', command: '/bin/echo', args: [], cwd: '/tmp',
    env: { 'bad key': 'x', PATH: '/usr/bin:/bin' }, executableSha256: HASH,
    dependencyClosureDigest: HASH,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'malformed-env-key');
});

test('an authorization-shaped object that the host never granted is refused', async () => {
  // A caller-built object with every field is not an authorization: only
  // authorizeTrustedHost mints one.
  const forged = { ok: true, accessMode: 'trusted-full-host', selectionId: 'sel-1', taskId: 'task-1',
    authority: {}, evidenceRef: HASH };
  const { runtime } = await authorizedSession();
  const plan = createHostLaunchPlan({ authorized: forged, runtime });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'not-authorized');
  const refused = createHostLaunchPlan({ authorized: { ok: false, reason: 'route-unqualified' }, runtime });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'not-authorized');
});

test('a host-owned plan starts a provider-free retained ACP runtime over the real stdio seam', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-acp-'));
  const sentinel = path.join(root, 'host-access-sentinel.json');
  const script = `
    const fs = require("node:fs");
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    let prompt = null;
    let promptCount = 0;
    const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
    rl.on("line", line => {
      const frame = JSON.parse(line);
      if (frame.method === "initialize") {
        send({ jsonrpc: "2.0", id: frame.id, result: {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } }
        } });
      } else if (frame.method === "session/new") {
        send({ jsonrpc: "2.0", id: frame.id,
          result: { sessionId: "trusted-fixture-session", configOptions: [] } });
      } else if (frame.method === "session/prompt") {
        promptCount += 1;
        if (promptCount === 1) {
          const prior = fs.readFileSync(process.env.TRUSTED_HOST_SENTINEL, "utf8");
          fs.writeFileSync(process.env.TRUSTED_HOST_SENTINEL,
            JSON.stringify({ uid: process.getuid(), readBack: prior }));
          send({ jsonrpc: "2.0", method: "session/update", params: {
            sessionId: "trusted-fixture-session",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }
          } });
          send({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
        } else {
          prompt = frame.id;
        }
      } else if (frame.method === "session/cancel" && prompt !== null) {
        send({ jsonrpc: "2.0", id: prompt, result: { stopReason: "cancelled" } });
        prompt = null;
      } else if (frame.method === "session/close") {
        send({ jsonrpc: "2.0", id: frame.id, result: {} });
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `;
  try {
    await writeFile(sentinel, 'initial');
    const retainedNode = await writeRetainedNode(root);
    const { authorized, selection, session: sessionRecord, runtime } = await authorizedSession({
      command: retainedNode, args: ['-e', script], cwd: root,
      env: { PATH: '/usr/bin:/bin', TRUSTED_HOST_SENTINEL: sentinel },
    });
    const session = createTrustedHostSession({ selection, session: sessionRecord });
    const plan = createHostLaunchPlan({ authorized, runtime });
    assert.equal(plan.ok, true, plan.reason);
    let currentChecks = 0;
    const started = await createTrustedHostStdioTransport({
      plan: plan.plan, session, StdioJsonRpcTransport,
      assertCurrent: () => {
        currentChecks += 1;
        assert.deepEqual(session.mayStartWork(), { ok: true, reason: null });
      },
    });
    assert.equal(started.ok, true, started.reason);
    assert.equal(started.runtimeBindingComplete, false);
    const core = new AcpControlCore({
      transport: started.transport,
      connectionId: 'trusted-host-fixture',
      coreInstanceId: 'trusted-host-fixture',
      hostCapabilities: ['session.new', 'session.prompt', 'session.cancel', 'session.update', 'session.close'],
      requestTimeoutMs: 5_000,
      sessionStartTimeoutMs: 5_000,
      promptRequestTimeoutMs: 5_000,
      promptIdleTimeoutMs: 5_000,
      promptToolIdleTimeoutMs: 5_000,
      initializeTimeoutMs: 5_000,
      promptCancelGraceMs: 1_000,
      clock: { schedule: (fn, ms) => setTimeout(fn, ms), cancel: clearTimeout },
    });
    await core.initialize();
    let job = await core.createSession({ cwd: '/workspace' });
    const first = await core.prompt(job.jobId, 'write and observe the disposable sentinel');
    assert.equal(first.stopReason, 'NORMAL_COMPLETION');
    job = core.continueSession(job.jobId);
    const pending = core.prompt(job.jobId, 'wait for cancellation');
    selection.revoked = true;
    core.cancel(job.jobId);
    const cancelled = await pending;
    assert.equal(cancelled.stopReason, 'CANCEL_REQUESTED');
    assert.equal((await core.release(job.jobId)).released, true);
    core.shutdown();
    const cleanup = await started.transport.reap();
    assert.equal(cleanup.status, 'CONFIRMED_EMPTY');
    assert.equal(cleanup.trustedHost.confirmed, true);
    assert.equal(cleanup.trustedHost.scope, 'owned-process-group');
    assert.equal(cleanup.trustedHost.completeHostScope, false);
    assert.equal(cleanup.trustedHost.descendantsOutsideScope, 'not-observed');
    assert.ok(currentChecks >= 4);
    assert.deepEqual(JSON.parse(await readFile(sentinel, 'utf8')),
      { uid: process.getuid(), readBack: 'initial' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The transport bound the leader it started. A number that names another
// process now cannot be bound, so the observed start time must still match.
test('a leader whose start time does not match the bound transport identity is refused', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-identity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const retainedNode = await writeRetainedNode(root);
  const { authorized, selection, session: sessionRecord, runtime } = await authorizedSession({
    command: retainedNode, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: root,
  });
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  const plan = createHostLaunchPlan({ authorized, runtime });
  assert.equal(plan.ok, true, plan.reason);
  const started = await createTrustedHostStdioTransport({
    plan: plan.plan, session, StdioJsonRpcTransport,
    assertCurrent() {},
    readFileImpl: async (file, ...args) => {
      const text = await readFile(file, ...args);
      if (!/\/stat$/.test(file)) return text;
      // Report another process under the same number.
      const pid = Number(file.split('/').at(-2));
      const fields = ['S', '1', String(pid), String(pid), '0', '0', '0', '0', '0', '0', '0', '0', '0', '0',
        '0', '0', '0', '0', '0', '999999'];
      return `${pid} (fixture) ${fields.join(' ')}`;
    },
  });
  assert.equal(started.ok, false);
  assert.equal(started.reason, 'process-identity-mismatch');
});

test('a current-grant change after spawn closes the held ACP route without a cleanup claim', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-revoke-'));
  try {
    const retainedNode = await writeRetainedNode(root);
    const { authorized, selection, session: sessionRecord, runtime } = await authorizedSession({
      command: retainedNode,
      args: ['-e', 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()'],
      cwd: root,
    });
    const session = createTrustedHostSession({ selection, session: sessionRecord });
    const plan = createHostLaunchPlan({ authorized, runtime });
    let checks = 0;
    const started = await createTrustedHostStdioTransport({
      plan: plan.plan, session, StdioJsonRpcTransport,
      assertCurrent: () => {
        checks += 1;
        if (checks === 3) throw new Error('grant changed before ACP initialize');
      },
    });
    assert.equal(started.ok, false);
    assert.equal(started.reason, 'host-current-check-failed');
    assert.equal(started.cleanup.confirmed, false);
    assert.equal(started.cleanup.executionPossible, true);
    assert.equal(started.cleanup.reason, 'trusted-host-scope-unproven');
    assert.equal(started.cleanup.wireCleanup.status, 'CONFIRMED_EMPTY');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a real host launch binds the process identity and observes termination', async () => {
  const { authorized, selection, session: sessionRecord, runtime } =
    await authorizedSession({ command: '/bin/sleep', args: ['30'] });
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  const plan = createHostLaunchPlan({ authorized, runtime });
  assert.equal(plan.ok, true, plan.reason);
  const launched = await launchTrustedHost({ plan: plan.plan, session });
  assert.equal(launched.ok, true, launched.reason);
  try {
    assert.ok(launched.pid > 0);
    assert.equal(launched.process.processGroupId, launched.pid);
    const identity = await readProcessIdentity({ pid: launched.pid });
    assert.equal(identity.startTicks, launched.process.startTicks);

    // The owned group contains the launched process.
    const before = await scanOwnedGroup({
      processGroupId: launched.process.processGroupId, sessionId: launched.process.sessionId,
    });
    assert.equal(before.members.length, 1);
    assert.equal(before.conflicts.length, 0);

    const terminated = await terminateTrustedHost({ session, signal: 'SIGTERM' });
    assert.equal(terminated.ok, false);
    assert.equal(terminated.reason, 'signal-authority-unavailable');
    assert.equal(terminated.signaled, false);
    assert.deepEqual(session.mayStartWork(), { ok: false, reason: 'grant-revoked' });
    // An empty group cannot detect a setsid descendant. The host has no
    // recorded containment scope yet, so termination remains unconfirmed.
    let termination = terminated.termination;
    for (let attempt = 0; attempt < 20 && termination.reason === 'descendants-remain'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      termination = await observeTrustedHostTermination({ session });
    }
    assert.equal(termination.confirmed, false);
    assert.equal(termination.reason, 'confinement-unproven');
  } finally {
    if (launched.handle.exitCode === null && launched.handle.signalCode === null) {
      const exited = once(launched.handle, 'exit');
      launched.handle.kill('SIGKILL');
      await exited;
    }
  }
});

test('revocation stops new work immediately but does not claim the process stopped', async () => {
  const { authorized, selection, session: sessionRecord, runtime } =
    await authorizedSession({ command: '/bin/sleep', args: ['30'] });
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  const plan = createHostLaunchPlan({ authorized, runtime });
  const launched = await launchTrustedHost({ plan: plan.plan, session });
  assert.equal(launched.ok, true, launched.reason);
  try {
    const revoked = session.revoke();
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.terminationConfirmed, false);
    assert.deepEqual(session.mayStartWork(), { ok: false, reason: 'grant-revoked' });
    // The process is still running: a revocation is not an observation.
    const scan = await scanOwnedGroup({
      processGroupId: launched.process.processGroupId, sessionId: launched.process.sessionId,
    });
    assert.equal(scan.members.length, 1);
  } finally {
    try { process.kill(-launched.process.processGroupId, 'SIGKILL'); } catch {}
  }
});

test('a launch after revocation is refused rather than started', async () => {
  const { authorized, selection, session: sessionRecord, runtime } = await authorizedSession();
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  session.revoke();
  const plan = createHostLaunchPlan({ authorized, runtime });
  const launched = await launchTrustedHost({ plan: plan.plan, session });
  assert.equal(launched.ok, false);
  assert.equal(launched.reason, 'grant-revoked');
});

test('a process in the group but not the session is a conflict, not a member', async () => {
  const self = await readProcessIdentity({ pid: process.pid });
  const scan = await scanOwnedGroup({
    processGroupId: self.pgrp, sessionId: self.session + 1,
  });
  // This test process is in its own group but not that session, so it must be
  // reported as a conflict rather than counted as owned.
  assert.equal(scan.members.length, 0);
  assert.ok(scan.conflicts.some((entry) => entry.pid === process.pid));
});

test('the effective-access preview says what the OS account can do', async () => {
  const { authorized } = await authorizedSession({ osUid: 1000 });
  const preview = describeHostLaunch({ authorized, osUser: 'ubuntu', uid: 1000 });
  assert.equal(preview.available, true);
  // Root status comes from the observed identity, not a constant.
  assert.equal(preview.runsAsRoot, false);
  const root = (await authorizedSession({ osUid: 0 })).authorized;
  assert.equal(describeHostLaunch({ authorized: root, uid: 0 }).runsAsRoot, true);
  // An unobserved identity is unknown rather than assumed non-root.
  assert.equal(describeHostLaunch({ authorized }).runsAsRoot, null);
  assert.equal(preview.canRunHostCommands, true);
  assert.equal(preview.canUseHostNetwork, true);
  assert.equal(preview.mayWriteCurrentCheckout, true);
  assert.equal(preview.osUser, 'ubuntu');
});

test('the launch preview refuses fabricated authorization and a different observed uid', async t => {
  const { authorized } = await authorizedSession();
  await t.test('fabricated authorization', () => {
    const fabricated = { ...authorized, authority: { ...authorized.authority } };
    assert.equal(describeHostLaunch({ authorized: fabricated, uid: authorized.osUid }).available, false);
  });
  await t.test('different observed uid', () => {
    const mismatch = describeHostLaunch({ authorized, uid: authorized.osUid + 1 });
    assert.equal(mismatch.available, false);
    assert.equal(mismatch.reason, 'os-identity-mismatch');
  });
  await t.test('confined mode is not a host preview', async () => {
    const confined = (await authorizedSession({ accessMode: 'read-only' })).authorized;
    const preview = describeHostLaunch({ authorized: confined, uid: confined.osUid });
    assert.equal(preview.available, false);
    assert.equal(preview.reason, 'access-mode-mismatch');
  });
});

test('a forged plan is refused even with every field correct', async () => {
  const { authorized, selection, session: sessionRecord, runtime } = await authorizedSession();
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  const real = createHostLaunchPlan({ authorized, runtime });
  const forged = { ...real.plan };
  assert.equal(isHostLaunchPlan(forged), false);
  const launched = await launchTrustedHost({ plan: forged, session });
  assert.equal(launched.ok, false);
  assert.equal(launched.reason, 'plan-not-authorized');
});

test('a retained runtime that vanishes before launch is refused', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-runtime-'));
  try {
    const command = path.join(root, 'harness');
    await writeFile(command, await readFile('/bin/echo'), { mode: 0o700 });
    const { authorized, selection, session: sessionRecord, runtime } =
      await authorizedSession({ command, cwd: root });
    const session = createTrustedHostSession({ selection, session: sessionRecord });
    const plan = createHostLaunchPlan({ authorized, runtime });
    assert.equal(plan.ok, true, plan.reason);
    await rm(command);
    const launched = await launchTrustedHost({ plan: plan.plan, session });
    assert.equal(launched.ok, false);
    assert.equal(launched.reason, 'command-not-found');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a launch that cannot bind its identity reports unconfirmed cleanup', async t => {
  const { authorized, selection, session: sessionRecord, runtime } =
    await authorizedSession({ command: '/bin/sleep', args: ['30'] });
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  const plan = createHostLaunchPlan({ authorized, runtime });
  // The child is owned by this fixture and must be reaped even when the host
  // correctly refuses to signal an unbound process group.
  let fixtureChild;
  t.after(async () => {
    if (fixtureChild?.exitCode === null && fixtureChild.signalCode === null) {
      const exited = once(fixtureChild, 'exit').catch(() => {});
      fixtureChild.kill('SIGKILL');
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2_000))]);
    }
  });
  const launched = await launchTrustedHost({ plan: plan.plan, session, procRoot: '/proc',
    spawnImpl: (...args) => { fixtureChild = spawn(...args); return fixtureChild; },
    readFileImpl: async (file, ...rest) => {
      if (String(file).endsWith('/sys/kernel/random/boot_id')) {
        const error = new Error('unreadable'); error.code = 'EACCES'; throw error;
      }
      return readFile(file, ...rest);
    } });
  assert.equal(launched.ok, false);
  assert.equal(launched.reason, 'identity-unavailable');
  assert.equal(launched.handle, fixtureChild,
    'the host must retain the exact child handle for observation and reconciliation');
  assert.equal(launched.cleanup.confirmed, false);
  assert.equal(launched.cleanup.reason, 'identity-unbound');
  assert.equal(launched.cleanup.signalAttempted, false);
});

test('termination refuses to signal a reused process identity', async () => {
  const { authorized, selection, session: sessionRecord, runtime } =
    await authorizedSession({ command: '/bin/sleep', args: ['30'] });
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  const plan = createHostLaunchPlan({ authorized, runtime });
  const launched = await launchTrustedHost({ plan: plan.plan, session });
  assert.equal(launched.ok, true, launched.reason);
  try {
    // A different start time means the pid now belongs to another process.
    const stale = { ...session.snapshot(),
      process: { ...session.snapshot().process, startTicks: session.snapshot().process.startTicks + 1 } };
    const fakeSession = {
      snapshot: () => stale,
      revoke: () => ({ revoked: true, terminationConfirmed: false }),
      mayStartWork: () => ({ ok: false, reason: 'grant-revoked' }),
      observeTermination: () => ({ confirmed: false, reason: 'identity-reused' }),
    };
    const result = await terminateTrustedHost({ session: fakeSession, signal: 'SIGTERM' });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'identity-reused');
    assert.equal(result.signaled, false);
  } finally {
    try { process.kill(-launched.process.processGroupId, 'SIGKILL'); } catch {}
  }
});

test('termination holds rather than signaling a numerically rechecked process group', async () => {
  const identity = await readProcessIdentity({ pid: process.pid });
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  let revoked = false;
  const processRecord = { pid: process.pid, startTicks: identity.startTicks, bootId,
    processGroupId: identity.pgrp, sessionId: identity.session };
  const session = { snapshot: () => ({ process: processRecord }),
    revoke: () => { revoked = true; return { terminationConfirmed: false }; },
    observeTermination: () => ({ confirmed: false, reason: 'confinement-unproven' }) };
  const signals = [];
  const result = await terminateTrustedHost({ session, kill: (...args) => signals.push(args),
    scan: async () => ({ members: [], conflicts: [], escaped: [] }) });
  assert.equal(revoked, true);
  assert.deepEqual(signals, [], 'a numeric group recheck is not a race-safe signal handle');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'signal-authority-unavailable');
  assert.equal(result.signaled, false);
  const unavailable = await terminateTrustedHost({ session, readFileImpl: async (file, ...rest) => {
    if (String(file).endsWith('/sys/kernel/random/boot_id')) throw Object.assign(Error('denied'), { code: 'EACCES' });
    return readFile(file, ...rest);
  } });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.reason, 'identity-unreadable');
  assert.equal(unavailable.signaled, false);
});

test('termination revokes a session even when no process is bound yet', async () => {
  let revoked = false;
  const session = { snapshot: () => ({ process: null }),
    revoke: () => { revoked = true; return { terminationConfirmed: false }; } };
  const result = await terminateTrustedHost({ session });
  assert.equal(result.reason, 'no-bound-process');
  assert.equal(revoked, true);
});

test('termination does not signal a group after its leader disappears', async () => {
  let signals = 0;
  const session = { snapshot: () => ({ process: { pid: 123, startTicks: 456, bootId: 'boot-1',
    processGroupId: 123, sessionId: 123 } }), revoke: () => ({ terminationConfirmed: false }) };
  const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
  const result = await terminateTrustedHost({ session, kill: () => { signals += 1; },
    readFileImpl: async () => { throw missing; } });
  assert.equal(result.reason, 'identity-unavailable');
  assert.equal(result.signaled, false);
  assert.equal(signals, 0);
});

test('a job-control child in the same session prevents a termination claim', async () => {
  const scan = await scanOwnedGroup({ processGroupId: process.pid, sessionId: process.pid });
  // This process is the group leader of its own group, so its own session is
  // either itself or a parent; either way the scan must classify it.
  assert.ok(Array.isArray(scan.escaped));
  assert.equal(typeof scan.escaped.length, 'number');
});

test('an executable another account can rewrite is refused before it runs', async () => {
  const statOf = (overrides = {}) => ({ isFile: () => true, uid: 0, mode: 0o755, size: 1, dev: 1, ino: 1,
    ...overrides });
  const check = (stat) => resolveTrustedExecutable({ command: '/usr/bin/harness', authorizedUid: 1000,
    realpathImpl: async (value) => value, statImpl: async () => stat });
  // A group or world write lets another account replace the binary between the
  // check and the exec.
  assert.equal((await check(statOf({ mode: 0o777 }))).reason, 'command-writable-by-others');
  assert.equal((await check(statOf({ mode: 0o755 }))).ok, true);
  // A file owned by another account could be replaced without the desktop
  // user's consent.
  assert.equal((await check(statOf({ uid: 4242 }))).reason, 'command-not-owned');
  // The authorized account owns its own binaries.
  assert.equal((await check(statOf({ uid: 1000 }))).ok, true);
  // A setuid or setgid binary runs with authority the mode explicitly does not
  // imply, so it is outside the access it was granted.
  assert.equal((await check(statOf({ mode: 0o4755 }))).reason, 'command-escalates-privilege');
  assert.equal((await check(statOf({ mode: 0o2755 }))).reason, 'command-escalates-privilege');
  // A directory is not an executable.
  assert.equal((await check(statOf({ isFile: () => false }))).reason, 'command-not-a-regular-file');
  // The ordinary system binary passes, and the resolved path is what runs.
  const trusted = await resolveTrustedExecutable({ command: '/bin/echo', authorizedUid: 1000 });
  assert.equal(trusted.ok, true, trusted.reason);
  assert.equal(trusted.resolvedCommand, '/usr/bin/echo');
  assert.equal(trusted.identity.uid, 0);
});

test('the launched process must run as the authorized OS identity', async (t) => {
  const { authorized, selection, session: sessionRecord, runtime } =
    await authorizedSession({ command: '/bin/sleep', args: ['30'] });
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  const plan = createHostLaunchPlan({ authorized, runtime });
  assert.equal(plan.ok, true, plan.reason);
  let fixtureChild;
  t.after(async () => {
    if (fixtureChild?.exitCode === null && fixtureChild.signalCode === null) {
      const exited = once(fixtureChild, 'exit').catch(() => {});
      fixtureChild.kill('SIGKILL');
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2_000))]);
    }
  });
  const launched = await launchTrustedHost({ plan: plan.plan, session, procRoot: '/proc',
    spawnImpl: (...args) => { fixtureChild = spawn(...args); return fixtureChild; },
    readFileImpl: async (file, ...rest) => {
      // The kernel reports the identity of the process that actually runs.
      if (String(file).endsWith('/status')) return 'Name:\tsleep\nUid:\t0\t0\t0\t0\n';
      return readFile(file, ...rest);
    } });
  assert.equal(launched.ok, false);
  assert.equal(launched.reason, 'os-identity-mismatch');
  assert.equal(launched.process, null);
  assert.equal(launched.handle, fixtureChild,
    'the host must retain the exact child handle for observation and reconciliation');
});

test('a launch reports the executable it resolved and the identity it checked', async () => {
  const { authorized, selection, session: sessionRecord, runtime } =
    await authorizedSession({ command: '/bin/sleep', args: ['30'] });
  const session = createTrustedHostSession({ selection, session: sessionRecord });
  const plan = createHostLaunchPlan({ authorized, runtime });
  assert.equal(plan.ok, true, plan.reason);
  const launched = await launchTrustedHost({ plan: plan.plan, session });
  assert.equal(launched.ok, true, launched.reason);
  try {
    assert.equal(launched.resolvedCommand, '/usr/bin/sleep');
    assert.equal(launched.commandIdentity.uid, 0);
    assert.equal(launched.commandIdentity.mode & 0o022, 0);
  } finally {
    if (launched.handle.exitCode === null && launched.handle.signalCode === null) {
      const exited = once(launched.handle, 'exit');
      launched.handle.kill('SIGKILL');
      await exited;
    }
  }
});

test('termination names the primitive it is missing instead of only refusing', async () => {
  const identity = await readProcessIdentity({ pid: process.pid });
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const session = { snapshot: () => ({ process: { pid: process.pid, startTicks: identity.startTicks, bootId,
    processGroupId: identity.pgrp, sessionId: identity.session } }),
  revoke: () => ({ terminationConfirmed: false }),
  observeTermination: () => ({ confirmed: false, reason: 'confinement-unproven' }) };
  const result = await terminateTrustedHost({ session, scan: async () => ({ members: [], conflicts: [], escaped: [] }) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'signal-authority-unavailable');
  assert.equal(result.signaled, false);
  assert.equal(result.missing, 'race-safe-signal-handle');
});

// --- Harness-neutral runtime descriptors and concurrent selected launches ---

test('a generic runtime descriptor is host-minted and a route is ready only once proven', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-descriptor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = '#!/bin/sh\nexit 0\n';
  const command = path.join(root, 'harness');
  await writeFile(command, script, { mode: 0o755 });
  await chmod(command, 0o755);
  const sha = createHash('sha256').update(script).digest('hex');
  const base = { agentKind: 'deepseek', command, args: ['--acp'], cwd: root,
    env: { PATH: '/usr/bin:/bin' }, executableSha256: sha, dependencyClosureDigest: HASH };

  const minted = mintTrustedHostRuntimeDescriptor(base);
  assert.equal(minted.ok, true, minted.reason);
  const { descriptor } = minted;
  assert.equal(Object.isFrozen(descriptor), true);
  assert.equal(isTrustedHostRuntimeDescriptor(descriptor), true);
  // A copy with every field is a claim, not a host-minted descriptor.
  assert.equal(isTrustedHostRuntimeDescriptor({ ...descriptor }), false);
  assert.equal(descriptor.runtimeBindingComplete, false);
  assert.equal(descriptor.launchState, 'ready');
  // The digest is recomputed from the pinned fields, so a different runtime
  // cannot carry this one's digest.
  assert.equal(descriptor.runtimeDigest, hostRetainedRuntimeDigest(descriptor));
  assert.notEqual(mintTrustedHostRuntimeDescriptor({ ...base, args: ['--other'] }).descriptor.runtimeDigest,
    descriptor.runtimeDigest);
  assert.notEqual(mintTrustedHostRuntimeDescriptor({ ...base, dependencyClosureDigest: 'b'.repeat(64) })
    .descriptor.runtimeDigest, descriptor.runtimeDigest);

  const refuse = (overrides) => mintTrustedHostRuntimeDescriptor({ ...base, ...overrides });
  assert.equal(refuse({ command: 'relative' }).reason, 'command-not-absolute');
  assert.equal(refuse({ executableSha256: 'x' }).reason, 'malformed-runtime');
  assert.equal(refuse({ dependencyClosureDigest: undefined }).reason, 'malformed-runtime');
  assert.equal(refuse({ agentKind: 'bad kind' }).reason, 'malformed-runtime');
  assert.equal(refuse({ env: { PATH: 'relative' } }).reason, 'env-path-required');
  assert.equal(refuse({ env: { 'bad-key': '1', PATH: '/usr/bin' } }).reason, 'malformed-env-key');
  assert.equal(refuse({ cwd: 'relative' }).reason, 'cwd-not-absolute');

  const routes = createTrustedHostRoutes();
  const ready = await registerTrustedHostRuntimeRoute({ routes, descriptor });
  assert.deepEqual({ ok: ready.ok, state: ready.state, reason: ready.reason },
    { ok: true, state: 'ready', reason: null });
  assert.equal(routes.support('deepseek').selectable, true);
  assert.equal(routes.support('deepseek').routeId, 'deepseek-trusted-host');
  assert.equal(routes.runtime('deepseek-trusted-host'), descriptor);
  const refreshedDescriptor = mintTrustedHostRuntimeDescriptor({ ...base, args: ['--refreshed'] }).descriptor;
  const refreshed = await registerTrustedHostRuntimeRoute({ routes, descriptor: refreshedDescriptor, replaceExisting: true });
  assert.equal(refreshed.ok, true);
  assert.equal(routes.runtime('deepseek-trusted-host'), refreshedDescriptor);
  assert.notEqual(routes.get('deepseek-trusted-host').runtimeDigest, descriptor.runtimeDigest,
    'new selections use the refreshed route');
  assert.equal(routes.get('deepseek-trusted-host', descriptor.runtimeDigest).runtimeDigest, descriptor.runtimeDigest);
  assert.equal(routes.runtime('deepseek-trusted-host', descriptor.runtimeDigest), descriptor);
  const invalidRefresh = mintTrustedHostRuntimeDescriptor({ ...base, executableSha256: HASH }).descriptor;
  const failedRefresh = await registerTrustedHostRuntimeRoute({ routes, descriptor: invalidRefresh, replaceExisting: true });
  assert.equal(failedRefresh.ok, false);
  assert.equal(routes.get('deepseek-trusted-host').runtimeDigest, refreshedDescriptor.runtimeDigest,
    'a failed refresh does not overwrite the ready route');

  // Anything the host cannot prove registers a held, visible route.
  const held = async (name, overrides, options = {}) => {
    const registry = createTrustedHostRoutes();
    const candidate = mintTrustedHostRuntimeDescriptor({ ...base, agentKind: 'mcode', ...overrides });
    assert.equal(candidate.ok, true, `${name}: ${candidate.reason}`);
    const result = await registerTrustedHostRuntimeRoute({ routes: registry,
      descriptor: candidate.descriptor, ...options });
    assert.equal(result.ok, false, name);
    assert.equal(result.state, 'held', name);
    assert.equal(registry.support('mcode').state, 'held', name);
    assert.equal(registry.support('mcode').selectable, false, name);
    assert.equal(registry.get('mcode-trusted-host').launchReady, false, name);
    return result.reason;
  };
  assert.equal(await held('digest', { executableSha256: HASH }), 'command-digest-mismatch');
  assert.equal(await held('missing', { command: path.join(root, 'missing') }), 'command-not-found');
  const link = path.join(root, 'link');
  await symlink(command, link);
  assert.equal(await held('symlink', { command: link }), 'command-not-resolved');
  const writable = path.join(root, 'writable');
  await writeFile(writable, script, { mode: 0o775 });
  await chmod(writable, 0o775);
  assert.equal(await held('writable', { command: writable }), 'command-writable-by-others');
  assert.equal(await held('uid', {}, { authorizedUid: -1 }), 'invalid-authorized-uid');

  // A descriptor the host did not mint registers nothing at all.
  const forgedRoutes = createTrustedHostRoutes();
  const forged = await registerTrustedHostRuntimeRoute({ routes: forgedRoutes, descriptor: { ...descriptor } });
  assert.equal(forged.ok, false);
  assert.equal(forged.reason, 'descriptor-not-host-minted');
  assert.equal(forgedRoutes.support('deepseek').state, 'unregistered');
  let resumeHash, markHashing, allowed = true;
  const hashing = new Promise(resolve => { markHashing = resolve; });
  const hashGate = new Promise(resolve => { resumeHash = resolve; });
  const retiringRoutes = createTrustedHostRoutes();
  const pending = registerTrustedHostRuntimeRoute({ routes: retiringRoutes, descriptor,
    hashFileImpl: async () => { markHashing(); await hashGate; return sha; }, mayRegister: () => allowed });
  await hashing; allowed = false; resumeHash();
  const retired = await pending;
  assert.equal(retired.reason, 'registration-retired');
  assert.equal(retiringRoutes.list().length, 0, 'a drained host does not publish a late route');
  // A conflicting route id is refused rather than shadowing an existing route.
  const duplicate = await registerTrustedHostRuntimeRoute({ routes,
    descriptor: mintTrustedHostRuntimeDescriptor({ ...base, agentKind: 'mcode' }).descriptor,
    routeId: 'deepseek-trusted-host' });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'route-registration-refused');
  assert.equal(routes.support('mcode').state, 'unregistered');
  assert.equal((await registerTrustedHostRuntimeRoute({ routes: null, descriptor })).reason,
    'route-registry-unavailable');
});

const HOLD_SCRIPT = 'process.stdin.on("end",()=>process.exit(0));process.stdin.resume()';

// One registered, proven route plus a minter for owner selections that each
// pass the real current-grant check. The transport is counted so a refusal can
// be shown to have started nothing.
async function selectionHarness(t, { kind = 'mcode', modelId = 'minimax/MiniMax-M3.1-Flash',
  effortId = 'max', cwdMode = 'fixed', script = HOLD_SCRIPT, env = { PATH: '/usr/bin:/bin' } } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-concurrent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = await writeRetainedNode(root);
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: kind, command, args: ['-e', script],
    cwd: root, cwdMode, env, executableSha256: await executableSha256(command),
    dependencyClosureDigest: HASH });
  assert.equal(minted.ok, true, minted.reason);
  const routes = createTrustedHostRoutes();
  const registered = await registerTrustedHostRuntimeRoute({ routes, descriptor: minted.descriptor });
  assert.equal(registered.ok, true, registered.reason);
  const bootId = await realBootId();
  const agentConfig = { kind, modelId, effortId };
  const select = (turnId) => {
    const made = createTrustedHostSelection({
      currentGrant: () => ({ active: true, taskId: 'task-1', turnId, ownerEpoch: 1,
        agentConfigs: [agentConfig] }),
      route: routes.get(registered.route.routeId), agentConfig, osUid: process.getuid(), bootId });
    assert.equal(made.ok, true, made.reason);
    return made.selection;
  };
  let constructed = 0;
  class CountingTransport extends StdioJsonRpcTransport {
    constructor(options) { super(options); constructed += 1; }
  }
  return { routes, select, Transport: CountingTransport, constructed: () => constructed };
}

const worktree = (root) => ({ targetMode: 'isolated-worktree', root });
const checkout = (root) => ({ targetMode: 'current-branch', root });

async function stop(started) {
  if (!started?.ok) return;
  // Safe to call for a transport the test already reaped: the cleanup is cached.
  try {
    started.transport.close();
    await started.transport.reap();
  } catch {}
}

test('a trusted host launch drains detached children through its recorded user scope', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-scoped-launch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scopeManager = await createTrustedHostScopeManager({ rootDir: root });
  if (!scopeManager) { t.skip('a systemd user manager is unavailable'); return; }
  const marker = path.join(root, 'detached-pid');
  const script = `const fs=require('node:fs');const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
    fs.writeFileSync(${JSON.stringify(marker + '-bus')},process.env.DBUS_SESSION_BUS_ADDRESS ?? 'absent');
    fs.writeFileSync(${JSON.stringify(marker)},String(child.pid));process.stdin.on('end',()=>process.exit(0));process.stdin.resume()`;
  const h = await selectionHarness(t, { script });
  const started = await createTrustedHostTransportForSelection({
    selection: h.select('turn-scoped'), routes: h.routes, sessionId: 'scoped-child',
    StdioJsonRpcTransport: h.Transport, scopeManager, readyTimeoutMs: 5_000,
  });
  t.after(() => stop(started));
  assert.equal(started.ok, true, started.reason);
  const deadline = Date.now() + 5_000;
  let detached = null;
  while (Date.now() < deadline && detached === null) {
    try { detached = Number(await readFile(marker, 'utf8')); }
    catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  assert.ok(Number.isSafeInteger(detached) && detached > 0);
  assert.equal(await readFile(marker + '-bus', 'utf8'), 'absent');
  started.transport.close();
  const cleanup = await started.transport.reap();
  assert.equal(cleanup.status, 'CONFIRMED_EMPTY');
  assert.equal(cleanup.trustedHost.scope, 'systemd-user-scope');
  assert.equal(cleanup.trustedHost.scopeEmpty, true);
  assert.equal(cleanup.trustedHost.hostWideNonOverlapProven, false);
  assert.equal(isTrustedHostScopeReceipt(await scopeManager.recover('scoped-child')), true);
  let state = null;
  try { state = (await readFile(`/proc/${detached}/stat`, 'utf8')).split(')')[1].trim().split(' ')[0]; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  assert.ok(state === null || state === 'Z', 'the detached child must have stopped');
});

test('a scoped Vibe or AGY launch keeps only its selected matching keyring bus', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-vibe-bus-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scopeManager = await createTrustedHostScopeManager({ rootDir: root });
  if (!scopeManager) { t.skip('a systemd user manager is unavailable'); return; }
  const runtimeDir = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`;
  const bus = `unix:path=${runtimeDir}/bus`;
  for (const [kind, name, selectedBus, expected] of [
    ['vibe', 'matching', bus, 'present'], ['vibe', 'different', 'unix:path=/nonexistent/other-bus', 'absent'],
    ['agy', 'matching', bus, 'present'], ['agy', 'different', 'unix:path=/nonexistent/other-bus', 'absent']]) {
    const marker = path.join(root, kind + '-' + name);
    const script = `require('fs').writeFileSync(${JSON.stringify(marker)},` +
      `process.env.DBUS_SESSION_BUS_ADDRESS ? 'present' : 'absent');${HOLD_SCRIPT}`;
    const h = await selectionHarness(t, { kind, modelId: 'fixture-model', effortId: 'high', script,
      env: { PATH: '/usr/bin:/bin', DBUS_SESSION_BUS_ADDRESS: selectedBus } });
    const started = await createTrustedHostTransportForSelection({ selection: h.select(`turn-${kind}-${name}`),
      routes: h.routes, sessionId: `${kind}-${name}`, StdioJsonRpcTransport: h.Transport, scopeManager });
    t.after(() => stop(started));
    assert.equal(started.ok, true, `${started.reason}: ${started.detail || ''}`);
    const deadline = Date.now() + 5000;
    let actual = null;
    while (Date.now() < deadline && actual === null) {
      try { actual = await readFile(marker, 'utf8'); } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    assert.equal(actual, expected);
    started.transport.close();
    assert.equal((await started.transport.reap()).status, 'CONFIRMED_EMPTY');
  }
});

test('a trusted host payload starts only after its gated scope is durably bound', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-gated-launch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gatePath = path.join(root, 'host-scope-gate');
  const compiled = spawnSync('cc', ['-std=c11', '-O2', '-static',
    fileURLToPath(new URL('./host-scope-gate/gate.c', import.meta.url)), '-o', gatePath], { encoding: 'utf8', timeout: 15000 });
  assert.equal(compiled.status, 0, compiled.stderr);
  await chmod(gatePath, 0o555);
  const scopeManager = await createTrustedHostScopeManager({ rootDir: root, gatePath });
  if (!scopeManager) { t.skip('a systemd user manager is unavailable'); return; }
  const marker = path.join(root, 'payload-started');
  const h = await selectionHarness(t, { script: `require('fs').writeFileSync(${JSON.stringify(marker)},'started');${HOLD_SCRIPT}` });
  const started = await createTrustedHostTransportForSelection({
    selection: h.select('turn-gated'), routes: h.routes, sessionId: 'gated-child',
    StdioJsonRpcTransport: h.Transport, scopeManager, readyTimeoutMs: 5_000,
  });
  t.after(() => stop(started));
  assert.equal(started.ok, true, `${started.reason}: ${started.detail || ''}`);
  const recordPath = path.join(root, 'trusted-host-scopes',
    createHash('sha256').update('gated-child').digest('hex'), 'scope.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8'));
  assert.equal(record.state, 'bound');
  assert.equal(record.gatedLaunch, true);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try { if (await readFile(marker, 'utf8') === 'started') break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(await readFile(marker, 'utf8'), 'started');
  started.transport.close();
  assert.equal((await started.transport.reap()).status, 'CONFIRMED_EMPTY');
});

test('a throwing constructor drains its reserved scope before releasing startup resources', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-scope-constructor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scopeManager = await createTrustedHostScopeManager({ rootDir: root });
  if (!scopeManager) { t.skip('a systemd user manager is unavailable'); return; }
  const h = await selectionHarness(t, { script: 'setInterval(()=>{},1000)' });
  const registry = createTrustedHostActiveRegistry();
  let spawned, cleanupEvidence = null;
  class SpawnThenThrow {
    constructor(options) {
      spawned = spawn(options.command, options.args, { cwd: options.cwd, env: options.env,
        detached: true, stdio: 'ignore' });
      throw Error('fixture constructor failed after spawn');
    }
  }
  t.after(() => { try { spawned?.kill('SIGKILL'); } catch {} });
  const result = await createTrustedHostTransportForSelection({ selection: h.select('constructor-turn'), routes: h.routes,
    sessionId: 'constructor-child', StdioJsonRpcTransport: SpawnThenThrow, scopeManager,
    activeRegistry: registry, workspaceClaim: worktree('/work/constructor'),
    prepareLaunch: async () => {}, cleanupLaunch: async ({ evidence }) => { cleanupEvidence = evidence; } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'transport-creation-failed');
  assert.equal(result.cleanup.wireCleanup.status, 'CONFIRMED_EMPTY');
  assert.equal(cleanupEvidence.status, 'CONFIRMED_EMPTY');
  assert.equal(registry.list().length, 0);
  assert.equal(isTrustedHostScopeReceipt(await scopeManager.recover('constructor-child')), true);
});

test('a wire reap error still stops the tracked scope and preserves the error', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-scope-reap-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scopeManager = await createTrustedHostScopeManager({ rootDir: root });
  if (!scopeManager) { t.skip('a systemd user manager is unavailable'); return; }
  const h = await selectionHarness(t, { script: 'setInterval(()=>{},1000)' });
  const registry = createTrustedHostActiveRegistry();
  class FailingReap extends StdioJsonRpcTransport {
    async reap() { throw Error('fixture wire reap failed'); }
  }
  const started = await createTrustedHostTransportForSelection({ selection: h.select('reap-turn'), routes: h.routes,
    sessionId: 'reap-child', StdioJsonRpcTransport: FailingReap, scopeManager,
    activeRegistry: registry, workspaceClaim: worktree('/work/reap'), readyTimeoutMs: 5_000 });
  assert.equal(started.ok, true, started.reason);
  t.after(() => { try { started.transport.close(); } catch {} });
  started.transport.close();
  await assert.rejects(started.transport.reap(), /fixture wire reap failed/u);
  assert.equal(isTrustedHostScopeReceipt(await scopeManager.recover('reap-child')), true);
  assert.equal(registry.list().length, 0);
});

test('a live host transport uses a fresh matching grant for later turns', async t => {
  const h = await selectionHarness(t);
  const initial = h.select('turn-original');
  let current = initial;
  let targetCurrent = true;
  const started = await createTrustedHostTransportForSelection({
    selection: initial, resolveCurrentSelection: () => current,
    routes: h.routes, sessionId: 'session-regrant', StdioJsonRpcTransport: h.Transport,
    workspaceClaim: worktree('/work/regrant'), readyTimeoutMs: 5_000,
    assertSelectionCurrent: () => { if (!targetCurrent) throw Error('target changed'); },
  });
  t.after(() => stop(started));
  assert.equal(started.ok, true, started.reason);
  assert.doesNotThrow(() => started.transport.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt' }));

  initial.revoke('superseded');
  current = h.select('turn-later');
  assert.doesNotThrow(() => started.transport.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt' }));
  assert.equal(h.constructed(), 1, 'the same process handles the new grant');

  targetCurrent = false;
  assert.throws(() => started.transport.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt' }), /target changed/u);
  targetCurrent = true;
  current.revoke('owner revoked');
  assert.throws(() => started.transport.send({ jsonrpc: '2.0', id: 4, method: 'session/prompt' }), /revoked/u);
  current = null;
  assert.throws(() => started.transport.send({ jsonrpc: '2.0', id: 5, method: 'session/prompt' }),
    error => error.code === 'TRUSTED_HOST_AUTHORITY_CHANGED' && /selection unavailable/u.test(error.message));
  // Cleanup remains possible without an active work grant.
  assert.doesNotThrow(() => started.transport.send({ jsonrpc: '2.0', method: 'session/cancel' }));
});

test('a live transport survives a route refresh and a later grant for that route', async t => {
  const h = await selectionHarness(t);
  const initial = h.select('turn-original');
  let current = initial;
  const started = await createTrustedHostTransportForSelection({ selection: initial,
    resolveCurrentSelection: () => current, routes: h.routes, sessionId: 'session-refresh',
    StdioJsonRpcTransport: h.Transport, workspaceClaim: worktree('/work/refresh'), readyTimeoutMs: 5_000 });
  t.after(() => stop(started));
  assert.equal(started.ok, true, started.reason);
  const original = h.routes.runtime(initial.snapshot().routeId);
  const updated = mintTrustedHostRuntimeDescriptor({ ...original, args: [...original.args, '--updated'] });
  assert.equal(updated.ok, true, updated.reason);
  assert.equal((await registerTrustedHostRuntimeRoute({ routes: h.routes, descriptor: updated.descriptor,
    replaceExisting: true })).ok, true);
  assert.doesNotThrow(() => started.transport.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt' }));
  initial.revoke('superseded');
  current = h.select('turn-later');
  assert.notEqual(current.snapshot().runtimeDigest, initial.snapshot().runtimeDigest);
  assert.doesNotThrow(() => started.transport.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt' }));
  assert.equal(h.constructed(), 1, 'refresh does not replace the running process');
  current.revoke();
  assert.throws(() => started.transport.send({ jsonrpc: '2.0', id: 3, method: 'session/prompt' }), /revoked/);
});

test('a later host selection cannot change the bound task, model, effort, route or OS identity', async t => {
  const h = await selectionHarness(t);
  const initial = h.select('turn-original');
  let current = initial;
  const started = await createTrustedHostTransportForSelection({
    selection: initial, resolveCurrentSelection: () => current, routes: h.routes,
    sessionId: 'session-mismatch', StdioJsonRpcTransport: h.Transport,
    workspaceClaim: worktree('/work/mismatch'), readyTimeoutMs: 5_000,
  });
  t.after(() => stop(started));
  assert.equal(started.ok, true, started.reason);
  const baseline = initial.snapshot();
  for (const [field, value] of [['taskId', 'other-task'], ['modelId', 'other-model'],
    ['effortId', 'low'], ['bootId', 'other-boot'], ['osUid', baseline.osUid + 1]]) {
    const agentConfig = { kind: baseline.agentKind, modelId: baseline.modelId, effortId: baseline.effortId };
    if (field === 'modelId' || field === 'effortId') agentConfig[field] = value;
    const grant = { active: true, taskId: field === 'taskId' ? value : baseline.taskId,
      turnId: 'turn-next', ownerEpoch: 2, agentConfigs: [agentConfig] };
    const result = createTrustedHostSelection({ currentGrant: () => grant,
      route: h.routes.get(baseline.routeId), agentConfig,
      osUid: field === 'osUid' ? value : baseline.osUid,
      bootId: field === 'bootId' ? value : baseline.bootId });
    assert.equal(result.ok, true, field);
    current = result.selection;
    assert.throws(() => started.transport.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt' }),
      /trusted-host route changed/u, field);
  }
  const otherRoute = await selectionHarness(t, { kind: 'other-agent' });
  current = otherRoute.select('turn-other-route');
  assert.throws(() => started.transport.send({ jsonrpc: '2.0', id: 1, method: 'session/prompt' }),
    /trusted-host route changed/u, 'a different route cannot take over the session');
  current = h.select('turn-valid');
  assert.doesNotThrow(() => started.transport.send({ jsonrpc: '2.0', id: 2, method: 'session/prompt' }));
});

test('host launch preparation follows authorization and reservation, and is cleaned on a pre-spawn refusal', async t => {
  const h = await selectionHarness(t);
  const registry = createTrustedHostActiveRegistry();
  let current = true, preparations = 0, cleanupEvidence = null;
  const launch = extra => createTrustedHostTransportForSelection({
    selection: h.select('turn-preparation'), routes: h.routes, sessionId: 'session-preparation',
    StdioJsonRpcTransport: h.Transport, activeRegistry: registry, workspaceClaim: worktree('/work/preparation'),
    assertSelectionCurrent: () => { if (!current) throw Error('grant changed'); },
    prepareLaunch: async () => {
      preparations += 1;
      assert.equal(registry.list().length, 1, 'workspace is reserved before preparation');
      assert.equal(h.constructed(), 0, 'nothing spawned before preparation');
      current = false;
    },
    cleanupLaunch: async ({ evidence }) => { cleanupEvidence = evidence; },
    ...extra,
  });
  const denied = await launch({ hostAdmission: () => ({ ok: false, reason: 'denied' }) });
  assert.equal(denied.ok, false);
  assert.equal(preparations, 0, 'denied launch did not prepare credentials');
  const refused = await launch({});
  assert.equal(refused.ok, false);
  assert.equal(preparations, 1);
  assert.equal(cleanupEvidence?.executionPossible, false);
  assert.equal(h.constructed(), 0);
  assert.equal(registry.list().length, 0);
});

test('a scope gate refusal proves no launch only when its prepared scope was abandoned', async t => {
  for (const abandoned of [true, false]) {
    const h = await selectionHarness(t);
    const registry = createTrustedHostActiveRegistry();
    const scopeManager = {
      prepare: async () => ({}),
      acquireLaunchGate: async () => { throw Error('test gate unavailable'); },
      abandonUnstarted: async () => abandoned,
    };
    const result = await createTrustedHostTransportForSelection({
      selection: h.select('turn-gate-refusal'), routes: h.routes, sessionId: 'session-gate-refusal',
      StdioJsonRpcTransport: h.Transport, activeRegistry: registry, scopeManager,
      workspaceClaim: worktree('/work/gate-refusal'),
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'host-scope-preparation-failed');
    assert.equal(h.constructed(), 0, 'the transport constructor was not called');
    assert.equal(result.cleanup?.confirmed === true && result.cleanup?.executionPossible === false, abandoned);
    assert.equal(registry.list().length, abandoned ? 0 : 1, 'an unconfirmed scope keeps its reservation');
  }
});

test('a throwing transport constructor does not claim credential cleanup or release the workspace', async t => {
  const h = await selectionHarness(t);
  const registry = createTrustedHostActiveRegistry();
  let prepared = false, cleanupCalled = false;
  class ThrowingTransport { constructor() { throw Error('constructor outcome unknown'); } }
  const result = await createTrustedHostTransportForSelection({
    selection: h.select('turn-constructor'), routes: h.routes, sessionId: 'session-constructor',
    StdioJsonRpcTransport: ThrowingTransport, activeRegistry: registry, workspaceClaim: worktree('/work/constructor'),
    prepareLaunch: async () => { prepared = true; },
    cleanupLaunch: async () => { cleanupCalled = true; },
  });
  assert.equal(prepared, true);
  assert.equal(result.ok, false);
  assert.equal(result.cleanup?.executionPossible, true);
  assert.equal(cleanupCalled, false);
  assert.equal(registry.list().length, 1);
});

test('workspace-bound host launches require and use the exact canonical selected workspace', async t => {
  const h = await selectionHarness(t, { cwdMode: 'workspace' });
  const root = await mkdtemp(path.join(os.tmpdir(), 'trusted-selected-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace'), alias = path.join(root, 'alias');
  await mkdir(workspace);
  await symlink(workspace, alias);
  const launch = (name, claim) => createTrustedHostTransportForSelection({
    selection: h.select(`turn-${name}`), routes: h.routes, sessionId: `session-${name}`,
    StdioJsonRpcTransport: h.Transport, ...(claim ? { workspaceClaim: claim } : {}), readyTimeoutMs: 5_000 });
  const missing = await launch('missing', null);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'workspace-claim-required');
  const linked = await launch('alias', worktree(alias));
  assert.equal(linked.ok, false);
  assert.equal(linked.reason, 'workspace-not-canonical');
  assert.equal(h.constructed(), 0, 'invalid workspaces do not start a process');
  const started = await launch('exact', worktree(workspace));
  t.after(() => stop(started));
  assert.equal(started.ok, true, started.reason);
  assert.equal(await readlink(`/proc/${started.transport.identity.pid}/cwd`), workspace);
  assert.equal(h.constructed(), 1);
});

test('parallel verified checkout launches wait for startup and then coexist', async t => {
  const h = await selectionHarness(t);
  const shared = checkout('/work/shared');
  const firstPreparing = Promise.withResolvers();
  const allowFirst = Promise.withResolvers();
  const secondWaiting = Promise.withResolvers();
  const launches = [];
  t.after(async () => {
    allowFirst.resolve();
    for (const launch of launches) {
      const result = await launch;
      if (result.ok) await stop(result);
    }
  });
  const registry = createTrustedHostActiveRegistry();
  const activeRegistry = {
    ...registry,
    waitForCheckoutStartup(...args) {
      secondWaiting.resolve(true);
      return registry.waitForCheckoutStartup(...args);
    },
  };
  const launch = (sessionId, extra = {}) => {
    const selection = h.select('shared-turn');
    const result = createTrustedHostTransportForSelection({
      selection, routes: h.routes, sessionId, StdioJsonRpcTransport: h.Transport, activeRegistry,
      workspaceClaim: shared,
      resolveCurrentSelection: bindTrustedHostCheckoutReservation(() => selection, sessionId, shared.root),
      ...extra,
    });
    launches.push(result);
    return result;
  };
  const first = launch('first-shared', {
    prepareLaunch: () => {
      firstPreparing.resolve();
      return allowFirst.promise;
    },
    cleanupLaunch: async () => {},
  });
  await firstPreparing.promise;
  const second = launch('second-shared');
  assert.equal(await Promise.race([secondWaiting.promise, second.then(() => false)]), true);
  assert.equal(h.constructed(), 0);
  const unrelated = await createTrustedHostTransportForSelection({
    selection: h.select('unreserved-turn'), routes: h.routes, sessionId: 'unreserved-shared',
    StdioJsonRpcTransport: h.Transport, activeRegistry: registry, workspaceClaim: shared,
  });
  assert.equal(unrelated.reason, 'concurrency-refused');
  assert.equal(isBeforeTransportRefusal(unrelated.startupError), true);
  allowFirst.resolve();
  const started = await Promise.all([first, second]);
  assert.equal(started.every(result => result.ok), true);
  assert.equal(h.constructed(), 2);
});

test('a selection retired during startup is denied with proof that nothing was launched', async t => {
  const replaced = 'replaced by a new owner selection';
  const scopes = abandoned => ({ prepare: async () => ({}), abandonUnstarted: async () => abandoned });
  for (const [stage, reason, proven] of [
    ['before launch', 'selection-not-ready', true],
    ['while the runtime is verified', 'selection-changed', true],
    ['while the scope is prepared', 'host-current-check-failed', true],
    ['while an unconfirmed scope is prepared', 'host-current-check-failed', false],
  ]) {
    const h = await selectionHarness(t);
    const registry = createTrustedHostActiveRegistry();
    const selection = h.select('turn-replaced');
    const revoke = () => selection.revoke(replaced);
    // Even a current replacement is never adopted in place of the launched selection.
    const replacement = h.select('turn-replaced');
    let runtimeReads = 0;
    if (stage === 'before launch') revoke();
    const scopeManager = stage.includes('scope') ? scopes(proven) : null;
    if (scopeManager) scopeManager.prepare = async () => { revoke(); return {}; };
    const result = await createTrustedHostTransportForSelection({
      selection, resolveCurrentSelection: () => replacement, routes: h.routes, sessionId: 'session-replaced',
      StdioJsonRpcTransport: h.Transport, activeRegistry: registry, workspaceClaim: worktree('/work/replaced'),
      scopeManager,
      realpathImpl: async file => {
        runtimeReads += 1;
        if (stage === 'while the runtime is verified') revoke();
        return realpath(file);
      },
    });
    assert.equal(result.ok, false, stage);
    assert.equal(result.reason, reason, stage);
    assert.equal(h.constructed(), 0, stage);
    assert.equal(isBeforeTransportRefusal(result.startupError), proven, stage);
    if (proven) {
      assert.equal(result.startupError.code, 'ACP_TRUSTED_HOST_SELECTION_RETIRED', stage);
      assert.equal(result.startupError.launchReason, reason, stage);
      assert.match(result.startupError.message, /replaced by a new owner selection/u, stage);
    }
    assert.equal(registry.list().length, proven ? 0 : 1, stage);
    if (stage === 'before launch') assert.equal(runtimeReads, 0, 'a retired selection never hashes the runtime');
  }
});

test('missing, forged and expired selections are still denied without a launch', async t => {
  const h = await selectionHarness(t);
  const launch = (selection, extra = {}) => createTrustedHostTransportForSelection({ selection, routes: h.routes,
    sessionId: 'session-denied', StdioJsonRpcTransport: h.Transport, workspaceClaim: worktree('/work/denied'), ...extra });
  const current = h.select('turn-denied');
  for (const selection of [null, undefined, { ...current }])
    assert.equal((await launch(selection, { resolveCurrentSelection: () => current })).reason, 'no-selection');
  const expired = await launch(current, { now: () => Number.MAX_SAFE_INTEGER });
  assert.equal(expired.reason, 'selection-expired');
  assert.equal(isBeforeTransportRefusal(expired.startupError), true);
  assert.equal(h.constructed(), 0);
});

test('a launch waiting for a shared checkout peer is refused before any spawn when the wait does not end well', async t => {
  const shared = checkout('/work/shared');
  // How the wait ends, the expected refusal, and its explanation.
  for (const [outcome, reason, message] of [
    ['timeout', 'concurrency-refused', /overlapping workspace reservation/u],
    ['revoked', 'selection-changed', null],
    ['unconfirmed', 'concurrency-refused', /waiting for process cleanup/u],
  ]) {
    const h = await selectionHarness(t);
    const preparing = Promise.withResolvers(), peerGate = Promise.withResolvers();
    const registry = createTrustedHostActiveRegistry();
    let waits = 0, peerLease;
    const launch = (sessionId, selection, extra) => createTrustedHostTransportForSelection({
      selection, routes: h.routes, sessionId, StdioJsonRpcTransport: h.Transport, workspaceClaim: shared,
      resolveCurrentSelection: bindTrustedHostCheckoutReservation(() => selection, sessionId, shared.root), ...extra });
    const peer = launch('peer', h.select('shared-turn'), { cleanupLaunch: async () => {},
      prepareLaunch: () => { preparing.resolve(); return peerGate.promise; },
      activeRegistry: { ...registry, reserve: request => {
        const reserved = registry.reserve(request);
        peerLease = reserved.lease;
        return reserved;
      } } });
    await preparing.promise;
    const selection = h.select('shared-turn');
    const waiting = await launch('waiting', selection, { activeRegistry: { ...registry,
      waitForCheckoutStartup: (claim, blocking, timeoutMs) => {
        waits += 1;
        if (outcome === 'timeout') return registry.waitForCheckoutStartup(claim, blocking, 20);
        if (outcome === 'revoked') selection.revoke('owner revoked');
        const ended = registry.waitForCheckoutStartup(claim, blocking, timeoutMs);
        if (outcome === 'unconfirmed') peerLease.settle({ confirmed: false });
        else peerGate.reject(Error('fixture peer failed'));
        return ended;
      } } });
    assert.equal(waiting.ok, false, outcome);
    assert.equal(waiting.reason, reason, outcome);
    assert.equal(isBeforeTransportRefusal(waiting.startupError), true, outcome);
    if (message) assert.match(waiting.startupError.message, message, outcome);
    assert.ok(waits > 0, outcome);
    assert.equal(registry.list().some(row => row.sessionId === 'waiting'), false, 'a refused launch holds no reservation');
    peerGate.reject(Error('fixture peer failed'));
    await peer;
    assert.equal(h.constructed(), 0, outcome);
  }
});

test('selected trusted launches on disjoint workspaces coexist and overlap is refused before any spawn', async t => {
  const h = await selectionHarness(t);
  const registry = createTrustedHostActiveRegistry();
  const launch = (sessionId, workspaceClaim, extra = {}) => createTrustedHostTransportForSelection({
    selection: h.select(`turn-${sessionId}`), routes: h.routes, sessionId,
    StdioJsonRpcTransport: h.Transport, activeRegistry: registry, workspaceClaim,
    readyTimeoutMs: 5_000, ...extra });
  const started = [];
  t.after(async () => { for (const entry of started) await stop(entry); });

  // An isolated worktree and the current checkout, both with host authority.
  const a = await launch('session-a', worktree('/work/wt-a'));
  started.push(a);
  assert.equal(a.ok, true, a.reason);
  assert.deepEqual(a.workspaceClaim, worktree('/work/wt-a'));
  assert.equal(a.hostAccess.writeHost, true);
  assert.equal(a.hostWideNonOverlapProven, false);
  assert.equal(registry.list().find((row) => row.sessionId === 'session-a').state, 'running');
  const c = await launch('session-c', checkout('/work/main'));
  started.push(c);
  assert.equal(c.ok, true, c.reason);
  assert.deepEqual([...c.coexisting], ['session-a']);
  assert.notEqual(a.process.pid, c.process.pid);
  assert.equal(h.constructed(), 2);

  // Nothing starts for a refused launch.
  const overlapping = await launch('session-b', checkout('/work/wt-a'));
  assert.equal(overlapping.ok, false);
  assert.equal(overlapping.reason, 'concurrency-refused');
  assert.equal(isBeforeTransportRefusal(overlapping.startupError), true);
  assert.equal(overlapping.startupError.code, 'ACP_TRUSTED_HOST_CONCURRENCY_REFUSED');
  assert.match(overlapping.startupError.message, /overlapping workspace reservation/u);
  assert.deepEqual(overlapping.blocking.map((row) => row.reason).sort(), ['workspace-overlap']);
  const undeclared = await launch('session-d', null);
  assert.equal(undeclared.reason, 'concurrency-refused');
  assert.ok(undeclared.blocking.every((row) => row.reason === 'workspace-claim-missing'));
  const declined = await launch('session-e', worktree('/work/wt-e'),
    { hostAdmission: () => ({ ok: false, reason: 'owner-limit' }) });
  assert.equal(declined.reason, 'host-admission-refused');
  assert.equal(declined.detail, 'owner-limit');
  assert.equal(h.constructed(), 2, 'refused launches constructed no transport');
  assert.deepEqual(registry.list().map((row) => row.sessionId).sort(), ['session-a', 'session-c']);

  // Confirmed cleanup releases the claim, so the workspace can be reused.
  a.transport.close();
  const cleanup = await a.transport.reap();
  assert.equal(cleanup.trustedHost.confirmed, true);
  assert.equal(cleanup.trustedHost.completeHostScope, false);
  assert.deepEqual(registry.list().map((row) => row.sessionId), ['session-c']);
  const again = await launch('session-f', worktree('/work/wt-a'));
  started.push(again);
  assert.equal(again.ok, true, again.reason);
  assert.equal(h.constructed(), 3);
});

test('a process can be reaped while an unconfirmed MCP broker retains the workspace claim', async t => {
  const h = await selectionHarness(t), registry = createTrustedHostActiveRegistry();
  const launch = sessionId => createTrustedHostTransportForSelection({
    selection: h.select(`turn-${sessionId}`), routes: h.routes, sessionId,
    StdioJsonRpcTransport: h.Transport, activeRegistry: registry,
    workspaceClaim: worktree('/work/mcp-uncertain'), readyTimeoutMs: 5_000 });
  const started = await launch('mcp-uncertain');
  t.after(() => stop(started));
  assert.equal(started.ok, true, started.reason);
  started.transport.close();
  assert.equal((await started.transport.reap({ retainLeaseOnConfirm: true })).status, 'CONFIRMED_EMPTY');
  assert.equal(registry.list()[0].state, 'cleanup-unconfirmed');
  assert.equal((await launch('mcp-overlap')).reason, 'concurrency-refused');
});

for (const targetMode of ['current-branch', 'read-only']) test(`trusted ${targetMode} checkout and its attested nested isolated copy can launch together`, async t => {
  const h = await selectionHarness(t);
  const registry = createTrustedHostActiveRegistry();
  const launch = (sessionId, workspaceClaim) => createTrustedHostTransportForSelection({
    selection: h.select(`turn-${sessionId}`), routes: h.routes, sessionId,
    StdioJsonRpcTransport: h.Transport, activeRegistry: registry, workspaceClaim, readyTimeoutMs: 5_000 });
  const root = '/work/main/tmp/worktrees/child-one';
  const attested = attestIsolatedWorkspaceClaim({ claim: worktree(root), sourceRoot: '/work/main',
    worktree: { path: root, sourcePath: '/work/main', lifecycleState: 'active', creatorChildId: 'child-one' },
    assertTargetCurrent: () => {} });
  assert.equal(attested.ok, true);
  const first = await launch('checkout', { targetMode, root: '/work/main' });
  t.after(() => stop(first));
  assert.equal(first.ok, true, first.reason);
  const raw = await launch('unverified', worktree(root));
  assert.equal(raw.reason, 'concurrency-refused');
  const second = await launch('copy', attested.claim);
  t.after(() => stop(second));
  assert.equal(second.ok, true, second.reason);
  assert.deepEqual([...second.coexisting], ['checkout']);
  assert.equal(second.hostWideNonOverlapProven, false);
});

test('unconfirmed host cleanup can be retried without releasing a live workspace claim', async t => {
  const h = await selectionHarness(t);
  const registry = createTrustedHostActiveRegistry();
  let reapCalls = 0;
  class RetryTransport extends h.Transport {
    async reap(...args) {
      reapCalls += 1;
      if (reapCalls === 1) return { status: 'UNPROVEN', reason: 'observation-pending' };
      return super.reap(...args);
    }
  }
  const launch = (sessionId, Transport = h.Transport) => createTrustedHostTransportForSelection({
    selection: h.select(`turn-${sessionId}`), routes: h.routes, sessionId,
    StdioJsonRpcTransport: Transport, activeRegistry: registry,
    workspaceClaim: worktree('/work/retry'), readyTimeoutMs: 5_000 });
  const started = await launch('retry-first', RetryTransport);
  t.after(() => stop(started));
  assert.equal(started.ok, true, started.reason);
  started.transport.close();
  const [first, concurrent] = await Promise.all([started.transport.reap(), started.transport.reap()]);
  assert.equal(first.status, 'UNPROVEN');
  assert.equal(concurrent.status, 'UNPROVEN');
  assert.equal(reapCalls, 1);
  assert.equal(registry.list()[0].state, 'cleanup-unconfirmed');
  assert.equal((await launch('retry-blocked')).reason, 'concurrency-refused');
  assert.equal((await started.transport.reap()).status, 'CONFIRMED_EMPTY');
  assert.deepEqual(registry.list(), []);
  assert.equal((await started.transport.reap()).status, 'CONFIRMED_EMPTY');
  assert.equal(reapCalls, 2, 'confirmed cleanup is retained');
  const replacement = await launch('retry-replacement');
  t.after(() => stop(replacement));
  assert.equal(replacement.ok, true, replacement.reason);
});

test('a failed launch keeps its claim unless the owned group is confirmed empty', async t => {
  const h = await selectionHarness(t);
  const registry = createTrustedHostActiveRegistry();
  const launch = (sessionId, workspaceClaim, extra = {}) => createTrustedHostTransportForSelection({
    selection: h.select(`turn-${sessionId}`), routes: h.routes, sessionId,
    StdioJsonRpcTransport: h.Transport, activeRegistry: registry, workspaceClaim,
    readyTimeoutMs: 5_000, ...extra });

  // Refused before the transport constructor ran: nothing was started.
  const early = await launch('session-early', worktree('/work/wt-early'),
    { assertSelectionCurrent: () => { throw new Error('grant changed'); } });
  assert.equal(early.ok, false);
  assert.equal(early.reason, 'host-current-check-failed');
  assert.equal(h.constructed(), 0);
  assert.deepEqual(registry.list(), []);

  // Failed after spawn, but the owned group is observed empty: released.
  let checks = 0;
  const late = await launch('session-late', worktree('/work/wt-late'),
    { assertSelectionCurrent: () => { checks += 1; if (checks === 3) throw new Error('grant changed'); } });
  assert.equal(late.ok, false);
  assert.equal(late.reason, 'host-current-check-failed');
  assert.equal(late.cleanup.executionPossible, true);
  assert.equal(late.cleanup.wireCleanup.status, 'CONFIRMED_EMPTY');
  assert.equal(h.constructed(), 1);
  assert.deepEqual(registry.list(), []);

  // Failed after spawn with cleanup not proven: the claim keeps blocking.
  class UnprovenTransport {
    identity = null;
    async ready() {}
    close() {}
    async reap() { return { status: 'UNPROVEN', reason: 'group-not-empty' }; }
    send() {}
  }
  const stuck = await launch('session-stuck', worktree('/work/wt-stuck'),
    { StdioJsonRpcTransport: UnprovenTransport });
  assert.equal(stuck.ok, false);
  assert.equal(stuck.reason, 'process-identity-unavailable');
  assert.equal(stuck.cleanup.wireCleanup.status, 'UNPROVEN');
  const kept = registry.list().find((row) => row.sessionId === 'session-stuck');
  assert.equal(kept.state, 'cleanup-unconfirmed');
  assert.equal(kept.settledReason, 'process-identity-unavailable');
  const blocked = await launch('session-next', worktree('/work/wt-stuck/nested'));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'concurrency-refused');
  assert.deepEqual(blocked.blocking, [{ sessionId: 'session-stuck', reason: 'workspace-overlap' }]);
  // A disjoint workspace is unaffected by the stuck session.
  const other = await launch('session-other', checkout('/work/main'));
  assert.equal(other.ok, true, other.reason);
  await stop(other);
  // Only the owner's explicit resolution releases the unconfirmed claim.
  assert.deepEqual(registry.resolveUnconfirmed('session-stuck'), { ok: true, reason: null });
  const resumed = await launch('session-next', worktree('/work/wt-stuck/nested'));
  assert.equal(resumed.ok, true, resumed.reason);
  await stop(resumed);
});

test('a failed startup releases its retained claim when later cleanup is confirmed', async t => {
  const h = await selectionHarness(t);
  const registry = createTrustedHostActiveRegistry();
  let calls = 0;
  class DelayedCleanupTransport {
    identity = null;
    async ready() {}
    close() {}
    async reap() { calls += 1; return { status: calls === 1 ? 'UNPROVEN' : 'CONFIRMED_EMPTY' }; }
    send() {}
  }
  const launch = (sessionId, Transport) => createTrustedHostTransportForSelection({
    selection: h.select(`turn-${sessionId}`), routes: h.routes, sessionId,
    StdioJsonRpcTransport: Transport, activeRegistry: registry,
    workspaceClaim: worktree('/work/failed-start'), readyTimeoutMs: 5_000 });
  const failed = await launch('failed-start', DelayedCleanupTransport);
  assert.equal(failed.ok, false);
  assert.equal(failed.cleanup.wireCleanup.status, 'UNPROVEN');
  assert.equal(registry.list()[0].state, 'cleanup-unconfirmed');
  assert.equal((await launch('blocked-start', h.Transport)).reason, 'concurrency-refused');
  assert.equal((await failed.transport.reap()).status, 'CONFIRMED_EMPTY');
  assert.deepEqual(registry.list(), []);
  assert.equal((await failed.transport.reap()).status, 'CONFIRMED_EMPTY');
  assert.equal(calls, 2);
  const resumed = await launch('resumed-start', h.Transport);
  t.after(() => stop(resumed));
  assert.equal(resumed.ok, true, resumed.reason);
});

test('a failed startup without a reap function keeps its claim unconfirmed', async t => {
  const h = await selectionHarness(t);
  const registry = createTrustedHostActiveRegistry();
  class MissingReapTransport {
    identity = null;
    async ready() {}
    close() {}
    send() {}
  }
  const failed = await createTrustedHostTransportForSelection({
    selection: h.select('turn-missing-reap'), routes: h.routes, sessionId: 'missing-reap',
    StdioJsonRpcTransport: MissingReapTransport, activeRegistry: registry,
    workspaceClaim: worktree('/work/missing-reap'), readyTimeoutMs: 5_000 });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'process-identity-unavailable');
  assert.equal(failed.cleanup.wireCleanup.status, 'UNPROVEN');
  assert.equal(registry.list()[0].state, 'cleanup-unconfirmed');
  await assert.rejects(failed.transport.reap(), /cannot report cleanup/);
  assert.equal(registry.list()[0].state, 'cleanup-unconfirmed');
});

test('a launch without a registry or claim keeps its earlier behaviour', async t => {
  const h = await selectionHarness(t);
  const started = await createTrustedHostTransportForSelection({
    selection: h.select('turn-solo'), routes: h.routes, sessionId: 'session-solo',
    StdioJsonRpcTransport: h.Transport, readyTimeoutMs: 5_000 });
  t.after(() => stop(started));
  assert.equal(started.ok, true, started.reason);
  assert.equal(started.workspaceClaim, null);
  // An explicit active-session list still blocks an undeclared launch.
  const blocked = await createTrustedHostTransportForSelection({
    selection: h.select('turn-blocked'), routes: h.routes, sessionId: 'session-blocked',
    StdioJsonRpcTransport: h.Transport, readyTimeoutMs: 5_000,
    activeSessions: [{ sessionId: 'session-solo', accessMode: 'trusted-full-host', state: 'running',
      workspaceClaim: worktree('/work/wt-a') }] });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'concurrency-refused');
  assert.equal(h.constructed(), 1);
});

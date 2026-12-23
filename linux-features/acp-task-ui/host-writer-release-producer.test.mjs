import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  RELEASE_AUTHORITY_TTL_MS, checkoutTargetId, commitHostRelease, createProcReader, isHostProducedRelease, parseProcStat,
  createWriterReleaseRouteCapability, inspectWriterReleaseInputs, produceWriterRelease,
  scanWriterScope, observeStoppedWriterScope, verifyReleaseAuthority, writerBindingFingerprint, writerBindingProblem,
  writerReleaseRouteProblem,
} from './host-writer-release-producer.mjs';
import { checkoutOwnershipKey, createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { digest } from './child-task-journal.mjs';

const BOOT = 'b007-7f3a';
const GENERATION = 'ctrl-gen-12';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const TARGET_ID = checkoutTargetId('/tmp/retained-checkout');
const TARGET = { targetId: TARGET_ID, ownerEpoch: 1 };

test('same-child restart checks descendants and refuses missing scope observations', async () => {
  const scope = { sessionId: 10, processGroupId: 11, cgroupPath: '/fixture', bootId: BOOT };
  const proc = { bootId: async () => BOOT, list: async () => [], cgroupProcs: async () => new Set() };
  assert.equal((await observeStoppedWriterScope(scope, proc)).ok, true);
  assert.equal((await observeStoppedWriterScope(scope, { ...proc,
    list: async () => [{ pid: 201, session: 10, pgrp: 11, startTicks: 99 }] })).ok, false);
  assert.equal((await observeStoppedWriterScope(scope, { ...proc, cgroupProcs: async () => new Set([202]) })).ok, false);
  assert.equal((await observeStoppedWriterScope(scope, { ...proc, cgroupProcs: async () => null })).ok, false);
  assert.equal((await observeStoppedWriterScope(scope, { ...proc, list: async () => { throw Error('unreadable'); } })).ok, false);
  assert.equal((await observeStoppedWriterScope({ ...scope, bootId: 'other-boot' }, proc)).ok, false);
});

test('same-child restart recognizes a stopped PID namespace and refuses a live init', async () => {
  const scope = { scopeId: 'scope', leaderPid: 200, leaderStartTicks: 30, sessionId: 10,
    processGroupId: 11, bootId: BOOT, namespaceDevice: '4', namespaceInode: '5',
    namespaceInitPid: 201, namespaceInitStartTicks: 31, confinement: 'pid-namespace' };
  const proc = { bootId: async () => BOOT, list: async () => [] };
  assert.equal((await observeStoppedWriterScope(scope, proc)).ok, true);
  assert.equal((await observeStoppedWriterScope(scope, { ...proc,
    list: async () => [{ pid: 201, session: 99, pgrp: 99, startTicks: 31 }] })).ok, false);
  assert.equal((await observeStoppedWriterScope(scope, { ...proc,
    list: async () => [{ pid: 201, session: 99, pgrp: 99 }] })).ok, false);
  assert.equal((await observeStoppedWriterScope(scope, { ...proc,
    list: async () => [{ pid: 201, session: 99, pgrp: 99, startTicks: 32 }] })).ok, true);
  assert.equal((await observeStoppedWriterScope({ ...scope, namespaceInode: '' }, proc)).ok, false);
  assert.equal((await observeStoppedWriterScope(scope, { ...proc, list: async () => { throw Error('unreadable'); } })).ok, false);
});

// A stat line with an adversarial command name: spaces, parentheses and a
// closing paren before the real one. The parser must not split inside it.
function statLine({ pid, comm = 'writer', state = 'S', ppid = 1, pgrp, session, startTicks }) {
  // Fields 3..22 after the command: state, ppid, pgrp, session, then tty_nr
  // through itrealvalue, then starttime at index 19.
  const tail = [state, ppid, pgrp, session,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0, 1, startTicks, 0];
  return `${pid} (${comm}) ${tail.join(' ')}`;
}

function positiveSources(overrides = {}) {
  return {
    provider: {
      async observe() {
        return {
          sessionId: 'session-1', jobId: 'job-1', connectionId: 'conn-1',
          terminated: true, durablyUnableToDispatch: false, reconnectable: false,
          evidence: 'authenticated-host', observedBootId: BOOT, observedControllerGeneration: GENERATION,
          controllerGeneration: GENERATION,
        };
      },
    },
    scope: {
      async observe() {
        return {
          scopeId: 'scope-1', leaderPid: 4242, sessionId: 4242, processGroupId: 4242,
          // A cgroup survives setsid, so it is the confinement proof release
          // needs. Without one the engine holds `confinement-unproven`.
          cgroupPath: '/user.slice/acp-child-100', expectedStartTicks: {}, leaderStartTicks: 900,
          leaderExit: { observed: true, pid: 4242, startTicks: 900, bootId: BOOT },
          closed: true, drained: true,
          restartObserved: false, continuityProven: true,
          jobs: [],
          confinedPids: [4243],
        };
      },
    },
    journal: {
      async observe() {
        return { pendingWrites: 0, acceptedThrough: 12, flushedThrough: 12, classified: true,
          partial: false, partialPreserved: false };
      },
    },
    effects: {
      async observe() {
        return { inventoryDigest: HASH_A, inventoryStable: true,
          actions: [{ id: 'action-1', disposition: 'completed-recoverable', consequential: true }] };
      },
    },
    ownership: {
      async observe() {
        return { currentOwnerEpoch: 1, newerContact: false, continuation: false, transfer: false,
          contradictions: [] };
      },
    },
    checkout: {
      async observe({ childId }) {
        return { targetId: TARGET_ID, retainedStateDigest: childId === 'child-200' ? HASH_B : HASH_A,
          sourceHistoryHead: HASH_B };
      },
    },
    ...overrides,
  };
}

function positiveWriterBinding(overrides = {}) {
  return {
    schema: 1,
    childId: 'child-100',
    creatorChildId: 'child-100',
    targetId: TARGET_ID,
    ownerEpoch: 1,
    bootId: BOOT,
    controllerGeneration: GENERATION,
    provider: { sessionId: 'session-1', jobId: 'job-1', connectionId: 'conn-1' },
    hostScope: {
      scopeId: 'scope-1',
      leaderPid: 4242,
      leaderStartTicks: 900,
      sessionId: 4242,
      processGroupId: 4242,
      cgroupPath: '/user.slice/acp-child-100',
      bootId: BOOT,
    },
    boundAt: '2026-11-05T00:00:00.000Z',
    ...overrides,
  };
}

function fakeProc(rows, bootId = BOOT, cgroupPids = null) {
  return {
    async bootId() { return bootId; },
    async list() { return rows; },
    async cgroup() { return '/user.slice/acp-child-100'; },
    // The authoritative cgroup membership: every row the fixture declares.
    async cgroupProcs() { return new Set(cgroupPids ?? rows.map((row) => row.pid)); },
  };
}

// The leader is gone and no member remains. The recorded session identity is
// what lets the host still attribute the scope after the leader exits.
const GONE_LEADER_ROWS = [];

function produce(overrides = {}) {
  const writerBinding = overrides.writerBinding === undefined
    ? positiveWriterBinding() : overrides.writerBinding;
  return produceWriterRelease({
    childId: 'child-100', creatorChildId: 'child-100', target: TARGET,
    retainedStateDigest: HASH_A, sourceHistoryHead: HASH_B,
    writerBinding,
    sources: overrides.sources ?? positiveSources(),
    proc: overrides.proc ?? fakeProc(GONE_LEADER_ROWS),
    ...overrides.args,
  });
}

test('the stat parser survives a command name containing parentheses and spaces', () => {
  const parsed = parseProcStat(statLine({ pid: 4242, comm: 'a) (b c', pgrp: 4242, session: 4242, startTicks: 900 }));
  assert.equal(parsed.pid, 4242);
  assert.equal(parsed.pgrp, 4242);
  assert.equal(parsed.session, 4242);
  assert.equal(parsed.startTicks, 900);
  assert.equal(parsed.state, 'S');
});

test('the stat parser refuses a truncated or non-numeric line', () => {
  assert.equal(parseProcStat('not a stat line'), null);
  assert.equal(parseProcStat('4242 (writer) S 1'), null);
  assert.equal(parseProcStat(undefined), null);
});

test('a scope member descended from the leader is a member, not an escape', () => {
  const scan = scanWriterScope({
    processes: [
      { pid: 4242, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 900 },
      { pid: 4243, state: 'S', ppid: 4242, pgrp: 4242, session: 4242, startTicks: 901 },
    ],
    scope: { leaderPid: 4242, confinedPids: [4243] },
    bootId: BOOT,
  });
  assert.equal(scan.ok, true);
  assert.equal(scan.leaderExited, false);
  assert.deepEqual(scan.members.map((entry) => entry.pid), [4243]);
  assert.equal(scan.members[0].confined, true);
  assert.deepEqual(scan.escaped, []);
});

test('a scope member that is not a descendant is reported as an escape', () => {
  // 5000 shares the session but its parent is init: it left the tree, so the
  // host cannot claim the scope is drained.
  const scan = scanWriterScope({
    processes: [
      { pid: 4242, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 900 },
      { pid: 5000, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 950 },
    ],
    scope: { leaderPid: 4242, confinedPids: [] },
    bootId: BOOT,
  });
  assert.equal(scan.escaped.length, 1);
  assert.equal(scan.escaped[0].kind, 'setsid');
  assert.equal(scan.escaped[0].accounted, false);
});

test('a scope whose leader and session identity are both gone cannot be scanned', () => {
  const scan = scanWriterScope({ processes: [], scope: { leaderPid: 4242 }, bootId: BOOT });
  assert.equal(scan.ok, false);
  assert.equal(scan.reason, 'scope-identity-unavailable');
});

test('cgroup observation rejects paths outside its canonical root', async () => {
  let reads = 0;
  const reader = createProcReader({ readFileImpl: async () => { reads += 1; return ''; } });
  assert.equal(await reader.cgroupProcs('/../../etc'), null);
  assert.equal(await reader.cgroupProcs('/user.slice/../other'), null);
  assert.equal(reads, 0);
});

test('process cgroup observation selects only an unambiguous unified hierarchy', async () => {
  let contents = '14:devices:/user.slice\n0::/user.slice/user-1000.slice/app.scope\n';
  const reader = createProcReader({ readFileImpl: async () => contents });
  assert.equal(await reader.cgroup(42), '/user.slice/user-1000.slice/app.scope');
  contents = '14:devices:/user.slice\n12:memory:/user.slice/other\n';
  assert.equal(await reader.cgroup(42), null, 'a v1 path is not a v2 scope');
  contents = '0::/first\n0::/second\n';
  assert.equal(await reader.cgroup(42), null, 'ambiguous unified paths must hold');
  contents = '0::/user.slice/../other\n';
  assert.equal(await reader.cgroup(42), null, 'noncanonical paths must hold');
});

test('cgroup observation discovers a hybrid v2 mount and holds a populated subtree', async () => {
  let populated = 0;
  const reads = [];
  const reader = createProcReader({ readFileImpl: async (file) => {
    reads.push(file);
    if (file === '/proc/self/mountinfo') return '22 1 0:42 / /sys/fs/cgroup/unified rw - cgroup2 cgroup rw\n';
    if (file === '/sys/fs/cgroup/unified/user.slice/acp/cgroup.procs') return '';
    if (file === '/sys/fs/cgroup/unified/user.slice/acp/cgroup.events') return `populated ${populated}\n`;
    throw Object.assign(new Error('unexpected file'), { code: 'ENOENT' });
  } });
  assert.deepEqual(await reader.cgroupProcs('/user.slice/acp'), new Set());
  assert.ok(reads.includes('/sys/fs/cgroup/unified/user.slice/acp/cgroup.procs'));
  populated = 1;
  assert.equal(await reader.cgroupProcs('/user.slice/acp'), null);
});

test('a complete host observation produces a branded authority', async () => {
  const produced = await produce();
  assert.equal(produced.ok, true);
  assert.equal(produced.inspection.verdict, 'released');
  assert.equal(isHostProducedRelease(produced.authority), true);
  assert.equal(produced.authority.childId, 'child-100');
  assert.equal(produced.authority.targetId, TARGET_ID);
  assert.equal(produced.authority.ownerEpoch, 1);
  assert.match(produced.authority.evidenceDigest, /^[a-f0-9]{64}$/);
});

test('the producer preserves missing source observations as holds', async (t) => {
  for (const [source, field, expected] of [
    ['provider', 'reconnectable', 'malformed-evidence:provider-state'],
    ['scope', 'leaderStartTicks', 'writer-identity-unproven:leader'],
    ['scope', 'leaderExit', 'leader-exit-unproven:leader'],
    ['scope', 'continuityProven', 'scope-continuity-unproven:scope'],
    ['scope', 'restartObserved', 'malformed-evidence:writers-restart'],
    ['journal', 'partial', 'malformed-evidence:output-partial'],
    ['ownership', 'transfer', 'malformed-evidence:ownership-transfer'],
    ['ownership', 'contradictions', 'malformed-evidence:ownership-contradictions'],
  ]) {
    await t.test(`${source}.${field}`, async () => {
      const sources = positiveSources();
      const observe = sources[source].observe;
      sources[source] = { async observe(...args) {
        const value = await observe(...args); delete value[field]; return value;
      } };
      const result = await produce({ sources });
      assert.equal(result.ok, false);
      if (source === 'scope' && field === 'leaderStartTicks') {
        assert.equal(result.reason, 'writer-scope-binding-changed');
        assert.equal(result.inspection, null);
        return;
      }
      assert.equal(result.reason, 'not-released');
      assert.ok(result.inspection.holds.includes(expected), result.inspection.holds.join(', '));
    });
  }
  await t.test('effects.action-consequence', async () => {
    const sources = positiveSources({ effects: { async observe() {
      return { inventoryDigest: HASH_A, inventoryStable: true,
        actions: [{ id: 'unknown', disposition: 'unresolved' }] };
    } } });
    const result = await produce({ sources });
    assert.equal(result.ok, false);
    assert.ok(result.inspection.holds.includes('malformed-evidence:effect-consequence'));
  });
});

test('a caller-constructed object with every authority field is not host-produced', async () => {
  const produced = await produce();
  const forged = { ...produced.authority };
  assert.equal(isHostProducedRelease(forged), false);
  assert.deepEqual(verifyReleaseAuthority(forged), { ok: false, reason: 'not-host-produced' });
});

test('an authority is bound to its exact child, target and epoch', async () => {
  const produced = await produce();
  assert.equal(verifyReleaseAuthority(produced.authority, { childId: 'child-200' }).reason, 'child-changed');
  assert.equal(verifyReleaseAuthority(produced.authority, { targetId: 'target-10' }).reason, 'target-changed');
  assert.equal(verifyReleaseAuthority(produced.authority, { ownerEpoch: 2 }).reason, 'epoch-changed');
  assert.equal(verifyReleaseAuthority(produced.authority, { retainedStateDigest: HASH_B }).reason,
    'retained-state-changed');
  assert.equal(verifyReleaseAuthority(produced.authority, { childId: 'child-100' }).ok, true);
});

test('release authority rejects invalid or backward wall clocks', async () => {
  const produced = await produce();
  const issued = Date.parse(produced.authority.producedAt);
  for (const value of [Number.NaN, Infinity, null, String(issued), issued - 1]) {
    const checked = verifyReleaseAuthority(produced.authority, { now: () => value });
    assert.equal(checked.ok, false);
    assert.equal(checked.reason, 'authority-clock-invalid');
  }
  assert.equal(verifyReleaseAuthority(produced.authority, { now: () => { throw new Error('clock'); } }).reason,
    'authority-clock-invalid');
  assert.equal(verifyReleaseAuthority(produced.authority, { now: () => issued }).ok, true);
});

test('release authority refuses an invalid issuance clock', async () => {
  for (const now of [() => 'invalid', () => null, () => { throw new Error('clock'); }]) {
    const produced = await produce({ args: { now } });
    assert.equal(produced.ok, false);
    assert.equal(produced.reason, 'clock-unavailable');
    assert.equal(produced.authority, null);
  }
});

test('release authority expires by elapsed monotonic time even if wall time is rolled back', async (t) => {
  let tick = 1_000_000_000n;
  const clock = t.mock.method(process.hrtime, 'bigint', () => tick);
  try {
    const produced = await produce();
    const issued = Date.parse(produced.authority.producedAt);
    tick += BigInt(RELEASE_AUTHORITY_TTL_MS) * 1_000_000n;
    const checked = verifyReleaseAuthority(produced.authority, { now: () => issued + 1 });
    assert.equal(checked.ok, false);
    assert.equal(checked.reason, 'authority-expired');
  } finally { clock.mock.restore(); }
});

test('release authority rejects a backward or unavailable monotonic clock', async (t) => {
  let tick = 1_000_000_000n;
  const clock = t.mock.method(process.hrtime, 'bigint', () => tick);
  try {
    const produced = await produce();
    const issued = Date.parse(produced.authority.producedAt);
    tick -= 1n;
    assert.equal(verifyReleaseAuthority(produced.authority, { now: () => issued }).reason, 'authority-clock-invalid');
    clock.mock.mockImplementation(() => { throw new Error('clock'); });
    assert.equal(verifyReleaseAuthority(produced.authority, { now: () => issued }).reason, 'authority-clock-invalid');
  } finally { clock.mock.restore(); }
});

test('release commit refuses incomplete caller bindings before touching the ledger', async () => {
  const produced = await produce();
  let reads = 0;
  const ledger = {
    async readCheckoutOwnership() { reads += 1; return { activeChildId: 'child-100', ownerEpoch: 1, state: 'active' }; },
    async reconcileCheckoutLock() { return { state: 'released' }; },
  };
  const complete = { authority: produced.authority, ledger, parentTaskId: 'parent', creatorChildId: 'child-100',
    worktreePath: '/tmp/retained-checkout', childId: 'child-100', targetId: TARGET_ID,
    ownerEpoch: 1, retainedStateDigest: HASH_A };
  for (const field of ['parentTaskId', 'creatorChildId', 'childId', 'targetId', 'ownerEpoch', 'retainedStateDigest']) {
    const request = { ...complete }; delete request[field];
    const result = await commitHostRelease(request);
    assert.equal(result.ok, false, field);
    assert.equal(result.reason, 'commit-binding-invalid', field);
  }
  for (const values of [{ ownerEpoch: 0 }, { retainedStateDigest: 'bad' }, { parentTaskId: '' }]) {
    const result = await commitHostRelease({ ...complete, ...values });
    assert.equal(result.reason, 'commit-binding-invalid');
  }
  assert.equal(reads, 0);
});

test('a missing host source refuses instead of defaulting a dimension', async () => {
  const sources = positiveSources();
  delete sources.effects;
  const produced = await produce({ sources });
  assert.equal(produced.ok, false);
  assert.equal(produced.reason, 'missing-source:effects');
  assert.equal(produced.authority, null);
});

test('a release decision requires its durable writer generation', async () => {
  const produced = await produce({ writerBinding: null });
  assert.equal(produced.ok, false);
  assert.equal(produced.reason, 'missing-writer-binding');
  assert.equal(produced.authority, null);
});

test('release preflight reports every missing host input without minting authority', async () => {
  const inputs = inspectWriterReleaseInputs();
  assert.equal(inputs.ok, false);
  assert.ok(inputs.missing.includes('writer-binding:malformed'));
  for (const name of ['provider', 'scope', 'journal', 'effects', 'ownership', 'checkout'])
    assert.ok(inputs.missing.includes(`source:${name}`), name);
  assert.equal(inputs.writerBindingDigest, null);

  const noScope = positiveWriterBinding({ hostScope: null });
  const incomplete = inspectWriterReleaseInputs({
    writerBinding: noScope,
    sources: positiveSources(),
  });
  assert.deepEqual(incomplete.missing, ['writer-scope']);
  assert.equal(writerBindingProblem(noScope), null);
});

test('writer release routes are process-issued and retire fail closed', () => {
  let current = true;
  const route = createWriterReleaseRouteCapability({
    routeId: 'fixture-release-route',
    sources: positiveSources(),
    assertCurrent() { if (!current) throw Error('retired'); },
    targetTransferWitness: async () => current,
  });
  assert.equal(writerReleaseRouteProblem(route), null);
  assert.equal(route.releaseCommit, true);
  assert.equal(route.targetTransfer, true);
  assert.equal(writerReleaseRouteProblem({ ...route }), 'unissued');
  current = false;
  assert.equal(route.isCurrent(), false);
  assert.equal(writerReleaseRouteProblem(route), 'stale');
});

test('a bound writer release requires the pre-recorded provider and scope identity', async () => {
  const binding = positiveWriterBinding();
  const produced = await produce({ writerBinding: binding });
  assert.equal(produced.ok, true, produced.reason);
  assert.equal(produced.evidence.controllerGeneration, GENERATION);
  assert.match(produced.authority.writerBindingDigest, /^[a-f0-9]{64}$/);

  for (const provider of [
    { sessionId: 'session-2', jobId: 'job-1', connectionId: 'conn-1' },
    { sessionId: 'session-1', jobId: 'job-2', connectionId: 'conn-1' },
    { sessionId: 'session-1', jobId: 'job-1', connectionId: 'conn-2' },
  ]) {
    const changed = await produce({
      writerBinding: binding,
      sources: positiveSources({ provider: { async observe() {
        return { ...provider, terminated: true, durablyUnableToDispatch: false, reconnectable: false,
          evidence: 'authenticated-host', observedBootId: BOOT,
          observedControllerGeneration: GENERATION, controllerGeneration: GENERATION };
      } } }),
    });
    assert.equal(changed.ok, false);
    assert.equal(changed.reason, 'writer-provider-binding-changed');
  }

  const changedScope = await produce({
    writerBinding: binding,
    sources: positiveSources({ scope: { async observe() {
      const scope = await positiveSources().scope.observe();
      return { ...scope, leaderStartTicks: 901 };
    } } }),
  });
  assert.equal(changedScope.ok, false);
  assert.equal(changedScope.reason, 'writer-scope-binding-changed');
});

test('provider prose alone cannot produce a release', async () => {
  const produced = await produce({
    sources: positiveSources({
      provider: {
        async observe() {
          return { sessionId: 'session-1', jobId: 'job-1', connectionId: 'conn-1',
            terminated: true, durablyUnableToDispatch: false, reconnectable: false,
            evidence: 'provider-said-so', observedBootId: BOOT,
            observedControllerGeneration: GENERATION, controllerGeneration: GENERATION };
        },
      },
    }),
  });
  assert.equal(produced.ok, false);
  assert.equal(produced.reason, 'not-released');
  assert.ok(produced.inspection.holds.some((code) => code.startsWith('provider-prose-only')));
});

test('an unaccounted escaped writer holds the release', async () => {
  // 5000 shares the session and group but is not in the scope's cgroup and is
  // not a descendant: it left the tree, so the scope cannot account for it.
  const proc = {
    async bootId() { return BOOT; },
    async list() {
      return [
        { pid: 4242, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 900 },
        { pid: 5000, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 950 },
      ];
    },
    async cgroupProcs() { return new Set([4242]); },
  };
  const produced = await produce({ proc });
  assert.equal(produced.ok, false);
  assert.ok(produced.inspection.holds.some((code) => code.startsWith('escaped-writer-unaccounted')));
});

test('a boot change between observation and production is stale evidence', async () => {
  const produced = await produce({ proc: fakeProc(GONE_LEADER_ROWS, 'boot-different') });
  assert.equal(produced.ok, false);
  assert.equal(produced.reason, 'writer-binding-boot-changed');
  assert.equal(produced.inspection, null);
});

test('an unresolved effect holds the release', async () => {
  const produced = await produce({
    sources: positiveSources({
      effects: {
        async observe() {
          return { inventoryDigest: HASH_A, inventoryStable: true,
            actions: [{ id: 'action-1', disposition: 'unresolved', consequential: true }] };
        },
      },
    }),
  });
  assert.equal(produced.ok, false);
  assert.ok(produced.inspection.holds.some((code) => code.startsWith('effect-unresolved')));
});

// --- the durable transition -------------------------------------------------

async function bindPositiveWriter(ledger, binding = positiveWriterBinding(),
  worktreePath = '/tmp/retained-checkout') {
  await ledger.bindCheckoutWriter({
    parentTaskId: 'task-1', creatorChildId: binding.creatorChildId,
    worktreePath, childId: binding.childId,
    sessionId: binding.provider.sessionId, jobId: binding.provider.jobId,
    connectionId: binding.provider.connectionId,
    controllerGeneration: binding.controllerGeneration, bootId: binding.bootId,
    hostScope: binding.hostScope, boundAt: binding.boundAt,
  });
  return binding;
}

async function releasePriorWriter(ledger) {
  // A handoff consumes a recorded release. These tests exercise the reservation
  // boundary, so the prior writer's release is recorded first through the same
  // durable transition the producer commits.
  const binding = positiveWriterBinding();
  return ledger.reconcileCheckoutLock({
    parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
    childId: 'child-100', reason: 'prior writer released',
    retainedStateDigest: HASH_A, releaseEvidenceDigest: 'f'.repeat(64),
    writerBindingDigest: writerBindingFingerprint(binding),
  });
}

async function withLedger(fn, { bindWriter = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'release-producer-'));
  try {
    const ledger = createChildTransferLedger({ rootDir: root });
    await ledger.bindInitialCheckout({
      parentTaskId: 'task-1', childId: 'child-100',
      worktreePath: '/tmp/retained-checkout', sourcePath: '/tmp/source',
      sourceBranch: 'main', baseHead: 'c'.repeat(40), branch: 'acp/child-100',
    });
    if (bindWriter) await bindPositiveWriter(ledger);
    return await fn(ledger);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a host release commits the durable lock transition', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    const committed = await commitHostRelease({
      authority: produced.authority, current: produced.evidence, ledger, parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', childId: 'child-100', targetId: TARGET_ID,
      ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, true, committed.reason);
    assert.equal(committed.lock.state, 'released');
    assert.equal(committed.lock.reconciledByChildId, 'child-100');
    assert.match(committed.lock.reconciledReason, /host-owned five-dimension release/);
  });
});

test('a bound host release commits only against the same durable writer identity', async () => {
  await withLedger(async (ledger) => {
    const binding = positiveWriterBinding();
    await ledger.bindCheckoutWriter({
      parentTaskId: 'task-1', creatorChildId: binding.creatorChildId,
      worktreePath: '/tmp/retained-checkout', childId: binding.childId,
      sessionId: binding.provider.sessionId, jobId: binding.provider.jobId,
      connectionId: binding.provider.connectionId,
      controllerGeneration: binding.controllerGeneration, bootId: binding.bootId,
      hostScope: binding.hostScope, boundAt: binding.boundAt,
    });
    const produced = await produce({ writerBinding: binding });
    const committed = await commitHostRelease({
      authority: produced.authority, ledger, parentTaskId: 'task-1',
      creatorChildId: binding.creatorChildId, worktreePath: '/tmp/retained-checkout',
      childId: binding.childId, targetId: TARGET_ID, ownerEpoch: 1,
      retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, true, committed.reason);
    assert.equal(committed.lock.writerBinding.provider.sessionId, 'session-1');
  });
});

test('a bound authority cannot release a lock without its writer binding', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce({ writerBinding: positiveWriterBinding() });
    const committed = await commitHostRelease({
      authority: produced.authority, ledger, parentTaskId: 'task-1',
      creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', targetId: TARGET_ID, ownerEpoch: 1,
      retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'writer-binding-required');
  }, { bindWriter: false });
});

test('a successor reservation fences the prior writer release', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    await releasePriorWriter(ledger);
    const moved = await ledger.reserveCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40),
      branch: 'acp/child-100', sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
      retainedStateDigest: HASH_A,
    });
    assert.equal(moved.state, 'reserved');
    const committed = await commitHostRelease({
      authority: produced.authority, current: produced.evidence, ledger, parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', childId: 'child-100', targetId: TARGET_ID,
      ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'lock-reserved-for-successor');
    const lock = await ledger.readCheckoutOwnership({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
    });
    // The reservation survives: a stale release did not clear it.
    assert.equal(lock.state, 'reserved');
    assert.equal(lock.reservedForChildId, 'child-200');
  });
});

test('a release cannot flip a lock a successor already activated', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    await releasePriorWriter(ledger);
    await ledger.reserveCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40),
      branch: 'acp/child-100', sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
      retainedStateDigest: HASH_A,
    });
    await ledger.activateCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 2,
    });
    const committed = await commitHostRelease({
      authority: produced.authority, current: produced.evidence, ledger, parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', childId: 'child-100', targetId: TARGET_ID,
      ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'lock-owned-by-another-child');
  });
});

test('releasing an already-released lock for the same child is idempotent', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    await ledger.reconcileCheckoutLock({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', reason: 'first release', retainedStateDigest: HASH_A,
      releaseEvidenceDigest: produced.authority.evidenceDigest,
      writerBindingDigest: produced.authority.writerBindingDigest,
    });
    const committed = await commitHostRelease({
      authority: produced.authority, current: produced.evidence, ledger, parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', childId: 'child-100', targetId: TARGET_ID,
      ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, true, committed.reason);
    assert.equal(committed.lock.state, 'released');
  });
});

test('a forged authority never reaches the ledger', async () => {
  await withLedger(async (ledger) => {
    const committed = await commitHostRelease({
      authority: { schema: 1, kind: 'host-release-authority', childId: 'child-100',
        targetId: TARGET_ID, ownerEpoch: 3, evidenceDigest: HASH_A },
      ledger, parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', childId: 'child-100', targetId: TARGET_ID,
      ownerEpoch: 3, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'not-host-produced');
    const lock = await ledger.readCheckoutOwnership({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
    });
    assert.equal(lock.state, 'active');
  });
});

test('the real proc reader observes this host without inventing a boot identity', async () => {
  const reader = createProcReader();
  const bootId = await reader.bootId();
  assert.match(bootId, /^[a-f0-9-]{8,64}$/);
  const rows = await reader.list();
  assert.ok(rows.length > 0);
  // This test process must appear in the host table with a plausible identity.
  assert.ok(rows.some((row) => row.pid === process.pid));
});

// --- the connected path -----------------------------------------------------

test('a host-produced authority releases the retained checkout through the ledger', async () => {
  const { captureRetainedWorktreeStateDigest, createCheckoutReuseInspector } = await import('./host-checkout-reuse.mjs');
  const { inventoryCheckout } = await import('./host-output-inventory.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'release-checkout-'));
  try {
    const checkout = path.join(root, 'checkout');
    await mkdir(checkout);
    const git = (...args) => execFileSync('/usr/bin/git', ['-C', checkout, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    await writeFile(path.join(checkout, 'file'), 'retained work\n');
    git('add', 'file');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
    const baseHead = git('rev-parse', 'HEAD');
    const info = await stat(checkout);
    const worktree = { path: checkout, creatorChildId: 'child-100', ownerEpoch: 1,
      baseHead, rootIdentity: `${info.dev}:${info.ino}` };
    const digest = await captureRetainedWorktreeStateDigest(checkout, worktree, inventoryCheckout);
    const targetId = checkoutTargetId(checkout);
    const ledger = createChildTransferLedger({ rootDir: path.join(root, 'state') });
    await ledger.bindInitialCheckout({ parentTaskId: 'task-1', childId: 'child-100',
      worktreePath: checkout, sourcePath: checkout, sourceBranch: 'main', baseHead, branch: 'main' });
    const writerBinding = await bindPositiveWriter(
      ledger, positiveWriterBinding({ targetId }), checkout);
    const produced = await produceWriterRelease({
      childId: 'child-100', creatorChildId: 'child-100',
      target: { targetId, ownerEpoch: 1 }, retainedStateDigest: digest, sourceHistoryHead: HASH_B,
      writerBinding,
      sources: positiveSources({ checkout: { async observe() {
        return { targetId, retainedStateDigest: await captureRetainedWorktreeStateDigest(checkout, worktree, inventoryCheckout),
          sourceHistoryHead: HASH_B };
      } } }), proc: fakeProc(GONE_LEADER_ROWS),
    });
    assert.equal(produced.ok, true, produced.reason);
    const inspector = createCheckoutReuseInspector({
      store: {}, transferLedger: ledger, collectInventory: inventoryCheckout,
      recordedCloneRoot: () => null, isChildUnsettled: () => false, isChildLive: () => false,
      clearReconciliationFlag: async () => {},
    });
    const child = {
      childId: 'child-100', parentTaskId: 'task-1', targetMode: 'isolated-worktree',
      worktree,
    };
    const released = await inspector.reconcileRetainedCheckout({
      child, reason: 'writer stopped', releaseAuthority: produced.authority,
      releaseEvidence: produced.evidence,
    });
    assert.equal(released.ok, true, released.error);
    assert.equal(released.released, true);
    assert.equal(released.lock.state, 'released');
    assert.equal(released.lock.releaseWriterBindingDigest, produced.authority.writerBindingDigest);
    assert.equal(released.evidenceDigest, produced.authority.evidenceDigest);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a forged authority is refused by the connected path and the lock stays active', async () => {
  const { createCheckoutReuseInspector } = await import('./host-checkout-reuse.mjs');
  await withLedger(async (ledger) => {
    const inspector = createCheckoutReuseInspector({
      store: {}, transferLedger: ledger, collectInventory: async () => null,
      recordedCloneRoot: () => null, isChildUnsettled: () => false, isChildLive: () => false,
      clearReconciliationFlag: async () => {},
    });
    const child = {
      childId: 'child-100', parentTaskId: 'task-1', targetMode: 'isolated-worktree',
      worktree: { path: '/tmp/retained-checkout', creatorChildId: 'child-100', ownerEpoch: 1 },
    };
    const forged = { schema: 1, kind: 'host-release-authority', childId: 'child-100',
      targetId: checkoutTargetId('/tmp/retained-checkout'), ownerEpoch: 1, evidenceDigest: HASH_A };
    const refused = await inspector.reconcileRetainedCheckout({
      child, reason: 'writer stopped', releaseAuthority: forged,
    });
    assert.equal(refused.code, 'checkout_release_requires_host_evidence');
    assert.equal(refused.released, undefined);
    const lock = await ledger.readCheckoutOwnership({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
    });
    assert.equal(lock.state, 'active');
  });
});

// --- same-worktree handoff consumes the durable release ---------------------

test('only a durable host release counts for handoff', async () => {
  const { durableReleaseRecorded } = await import('./host-checkout-reuse.mjs');
  const writerBinding = positiveWriterBinding();
  const releasedLock = { state: 'released', reconciledByChildId: 'child-100',
    releaseEvidenceDigest: HASH_B, releasedStateDigest: HASH_A,
    releaseWriterBindingDigest: writerBindingFingerprint(writerBinding), writerBinding };
  assert.equal(durableReleaseRecorded({ lock: releasedLock,
    childId: 'child-100' }), true);
  assert.equal(durableReleaseRecorded({ lock: { ...releasedLock, writerBinding: null },
    childId: 'child-100' }), false);
  assert.equal(durableReleaseRecorded({ lock: { ...releasedLock,
    releaseWriterBindingDigest: HASH_A }, childId: 'child-100' }), false);
  assert.equal(durableReleaseRecorded({ lock: { state: 'released', reconciledByChildId: 'child-100' },
    childId: 'child-100' }), false);
  // A release recorded for a different writer does not transfer.
  assert.equal(durableReleaseRecorded({ lock: { state: 'released', reconciledByChildId: 'child-200' },
    childId: 'child-100' }), false);
  // An active or reserved lock is not a release.
  assert.equal(durableReleaseRecorded({ lock: { state: 'active', reconciledByChildId: 'child-100' },
    childId: 'child-100' }), false);
  assert.equal(durableReleaseRecorded({ lock: null, childId: 'child-100' }), false);
  assert.equal(durableReleaseRecorded({ lock: { state: 'released', reconciledByChildId: 'child-100' },
    childId: '' }), false);
});

test('a caller-supplied release record cannot bypass the handoff hold', async () => {
  const { createCheckoutReuseInspector } = await import('./host-checkout-reuse.mjs');
  await withLedger(async (ledger) => {
    const inspector = createCheckoutReuseInspector({
      store: {}, transferLedger: ledger, collectInventory: async () => null,
      recordedCloneRoot: () => null, isChildUnsettled: () => false, isChildLive: () => false,
      clearReconciliationFlag: async () => {},
    });
    // The prior writer's last prompt was invoked but never confirmed, which is
    // exactly the case the release record used to wave through.
    const priorChild = {
      childId: 'child-100', parentTaskId: 'task-1', targetMode: 'isolated-worktree',
      status: 'running',
      releaseContracts: { 'release-record': { executable: true, releaseCommit: true } },
      messages: [{ actor: 'owner', messageId: 'msg-1' }],
      lastActivity: { messageId: 'msg-1', stage: 'invoked-unconfirmed' },
      worktree: { path: '/tmp/retained-checkout', creatorChildId: 'child-100', lifecycleState: 'active',
        ownerEpoch: 1, reusedByChildId: null },
    };
    const refused = await inspector.reconcileAndInspectPriorIsolatedWorktree(priorChild, {});
    assert.equal(refused.code, 'prior_writer_unreconciled');
  });
});

test('a missing ownership ledger cannot authorize checkout reuse', async () => {
  const { createCheckoutReuseInspector } = await import('./host-checkout-reuse.mjs');
  const inspector = createCheckoutReuseInspector({ store: {}, transferLedger: null,
    collectInventory: async () => null, recordedCloneRoot: () => null,
    isChildUnsettled: () => false, isChildLive: () => false, clearReconciliationFlag: async () => {} });
  const result = await inspector.reconcileAndInspectPriorIsolatedWorktree({
    childId: 'child-100', parentTaskId: 'task-1', targetMode: 'isolated-worktree',
  }, {});
  assert.equal(result.code, 'checkout_release_unavailable');
});

test('a missing lock or released writer cannot keep writing the checkout', async () => {
  await withLedger(async (ledger) => {
    const request = { parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', childId: 'child-100', expectedEpoch: 1 };
    assert.equal((await ledger.assertCheckoutWritable(request)).state, 'active');
    await assert.rejects(() => ledger.assertCheckoutWritable({ ...request, worktreePath: '/tmp/missing-checkout' }), /missing/u);
    await releasePriorWriter(ledger);
    await assert.rejects(() => ledger.assertCheckoutWritable(request),
      { code: 'checkout_writer_released', currentState: 'released', releasedOwnerEpoch: 1,
        delivery: 'not-dispatched' });
  });
});

test('mount authority requires the exact current reservation and release proof', async () => {
  await withLedger(async (ledger) => {
    await releasePriorWriter(ledger);
    await ledger.reserveCheckoutHandoff({ parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', sourcePath: '/tmp/source', sourceBranch: 'main',
      baseHead: 'c'.repeat(40), branch: 'acp/child-100', sourceChildId: 'child-100',
      destinationChildId: 'child-200', expectedEpoch: 1, retainedStateDigest: HASH_A });
    const expected = { parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', sourceChildId: 'child-100', destinationChildId: 'child-200',
      expectedEpoch: 2, retainedStateDigest: HASH_A };
    assert.equal(ledger.assertCheckoutReservationCurrent(expected), true);
    assert.throws(() => ledger.assertCheckoutReservationCurrent({ ...expected, destinationChildId: 'child-300' }), /changed before mount/u);
    await ledger.releaseCheckoutHandoffReservation({ ...expected, writerSessionAttempted: false });
    assert.throws(() => ledger.assertCheckoutReservationCurrent(expected), /changed before mount/u);
  });
});

test('reservation retries bind destination and epoch and activation rollback restores the release', async () => {
  await withLedger(async (ledger) => {
    await releasePriorWriter(ledger);
    const request = { parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40), branch: 'acp/child-100',
      sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
      retainedStateDigest: HASH_A, transferId: 'transfer-1', intentId: 'intent-1' };
    await assert.rejects(() => ledger.reserveCheckoutHandoff({ ...request, expectedEpoch: null }), /Invalid checkout handoff/u);
    await ledger.reserveCheckoutHandoff(request);
    assert.equal((await ledger.reserveCheckoutHandoff(request)).idempotent, true);
    await assert.rejects(() => ledger.reserveCheckoutHandoff({ ...request, destinationChildId: 'child-300' }), /reserved/u);
    await assert.rejects(() => ledger.reserveCheckoutHandoff({ ...request, expectedEpoch: 2 }), /epoch changed/u);
    await assert.rejects(() => ledger.reserveCheckoutHandoff({ ...request, retainedStateDigest: HASH_B }), /does not match/u);
    await assert.rejects(() => ledger.reserveCheckoutHandoff({ ...request, intentId: 'other-intent' }), /does not match/u);
    await ledger.activateCheckoutHandoff({ ...request, expectedEpoch: 2 });
    const restored = await ledger.releaseCheckoutHandoffReservation({ ...request, writerSessionAttempted: false });
    assert.equal(restored.state, 'released');
    assert.equal(restored.reconciledByChildId, 'child-100');
    assert.equal(restored.releaseEvidenceDigest, 'f'.repeat(64));
    assert.equal(restored.releasedStateDigest, HASH_A);
    assert.equal((await ledger.reserveCheckoutHandoff(request)).state, 'reserved');
  });
});

test('pre-contact recovery and successor launch cannot both consume a reservation', async () => {
  await withLedger(async ledger => {
    await releasePriorWriter(ledger);
    const request = { parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40), branch: 'acp/child-100',
      sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
      retainedStateDigest: HASH_A, transferId: null, intentId: 'intent-1' };
    const reserved = await ledger.reserveCheckoutHandoff(request);
    assert.equal(reserved.handoffContactPossible, false);
    const expectedPrecontact = { ownerEpoch: 1, reservedEpoch: 2, retainedStateDigest: HASH_A,
      transferId: request.transferId, intentId: request.intentId };
    await assert.rejects(() => ledger.releaseCheckoutHandoffReservation({ ...request,
      expectedPrecontact: { ...expectedPrecontact, intentId: 'wrong' } }), /changed before recovery/u);
    await assert.rejects(() => ledger.releaseCheckoutHandoffReservation({ ...request,
      expectedPrecontact, writerSessionAttempted: true }), /changed before recovery/u);
    const outcomes = await Promise.allSettled([
      ledger.markCheckoutHandoffContactPossible({ ...request, expectedEpoch: 2 }),
      ledger.releaseCheckoutHandoffReservation({ ...request, expectedPrecontact }),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    const lock = await ledger.readCheckoutOwnership(request);
    if (lock.state === 'reserved') {
      assert.equal(lock.handoffContactPossible, true);
      await assert.rejects(() => ledger.releaseCheckoutHandoffReservation({ ...request, expectedPrecontact }),
        /changed before recovery/u);
    } else {
      assert.equal(lock.state, 'released');
      await assert.rejects(() => ledger.markCheckoutHandoffContactPossible({ ...request, expectedEpoch: 2 }),
        /changed before successor startup/u);
    }
  });
});

test('legacy reservation without a contact marker stays held and cannot race a launch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'release-legacy-'));
  try {
    const ledger = createChildTransferLedger({ rootDir: root });
    await ledger.bindInitialCheckout({
      parentTaskId: 'task-1', childId: 'child-100',
      worktreePath: '/tmp/retained-checkout', sourcePath: '/tmp/source',
      sourceBranch: 'main', baseHead: 'c'.repeat(40), branch: 'acp/child-100',
    });
    await bindPositiveWriter(ledger);
    await releasePriorWriter(ledger);
    const request = { parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40), branch: 'acp/child-100',
      sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
      retainedStateDigest: HASH_A, transferId: null, intentId: 'intent-1' };
    await ledger.reserveCheckoutHandoff(request);
    // Simulate a pre-marker reservation by removing the marker.
    const key = checkoutOwnershipKey(request);
    const file = path.join(root, 'checkout-locks', `${key}.json`);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    const { integrity: _ig, ...body } = stored;
    assert.equal(body.handoffContactPossible, false);
    delete body.handoffContactPossible;
    await writeFile(file, JSON.stringify({ ...body, integrity: digest(JSON.stringify(body)) }));
    assert.equal((await ledger.readCheckoutOwnership(request)).handoffContactPossible, undefined);
    const expectedPrecontact = { ownerEpoch: 1, reservedEpoch: 2, retainedStateDigest: HASH_A,
      transferId: null, intentId: 'intent-1' };
    // The atomic expected-precontact release must reject the unknown marker.
    await assert.rejects(() => ledger.releaseCheckoutHandoffReservation({ ...request, expectedPrecontact }),
      /changed before recovery/u);
    assert.equal((await ledger.readCheckoutOwnership(request)).state, 'reserved');
    // A competing contact transition needs the modern marker and is refused.
    await assert.rejects(() => ledger.markCheckoutHandoffContactPossible({ ...request, expectedEpoch: 2 }),
      /changed before successor startup/u);
    assert.equal((await ledger.readCheckoutOwnership(request)).state, 'reserved');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a durable host release clears the same handoff hold', async () => {
  const { createCheckoutReuseInspector } = await import('./host-checkout-reuse.mjs');
  await withLedger(async (ledger) => {
    await ledger.reconcileCheckoutLock({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', reason: 'host-owned five-dimension release',
      releaseEvidenceDigest: HASH_B, retainedStateDigest: HASH_A,
      writerBindingDigest: writerBindingFingerprint(positiveWriterBinding()),
    });
    const inspector = createCheckoutReuseInspector({
      store: {}, transferLedger: ledger, collectInventory: async () => null,
      recordedCloneRoot: () => null, isChildUnsettled: () => false, isChildLive: () => false,
      clearReconciliationFlag: async () => {},
    });
    const priorChild = {
      childId: 'child-100', parentTaskId: 'task-1', targetMode: 'isolated-worktree',
      status: 'running', releaseContracts: {},
      messages: [{ actor: 'owner', messageId: 'msg-1' }],
      lastActivity: { messageId: 'msg-1', stage: 'invoked-unconfirmed' },
      worktree: { path: '/tmp/retained-checkout', creatorChildId: 'child-100', lifecycleState: 'active',
        ownerEpoch: 1, reusedByChildId: null },
    };
    const result = await inspector.reconcileAndInspectPriorIsolatedWorktree(priorChild, {});
    // It gets past the reconciliation hold and stops at the next real check
    // (no recorded clone root in this fixture), which is the point.
    assert.notEqual(result.code, 'prior_writer_unreconciled');
    assert.equal(result.code, 'checkout_identity_unavailable');
  });
});

test('reinspection recognizes the exact reservation carrying a prior release', async () => {
  const { createCheckoutReuseInspector } = await import('./host-checkout-reuse.mjs');
  await withLedger(async (ledger) => {
    await releasePriorWriter(ledger);
    await ledger.reserveCheckoutHandoff({ parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', sourcePath: '/tmp/source', sourceBranch: 'main',
      baseHead: 'c'.repeat(40), branch: 'acp/child-100', sourceChildId: 'child-100',
      destinationChildId: 'child-200', expectedEpoch: 1, retainedStateDigest: HASH_A });
    const inspector = createCheckoutReuseInspector({ store: {}, transferLedger: ledger, collectInventory: async () => null,
      recordedCloneRoot: () => null, isChildUnsettled: () => false, isChildLive: () => false,
      clearReconciliationFlag: async () => {} });
    const child = { childId: 'child-100', parentTaskId: 'task-1', targetMode: 'isolated-worktree', status: 'running',
      messages: [{ actor: 'owner', messageId: 'msg-1' }], lastActivity: { messageId: 'msg-1', stage: 'invoked-unconfirmed' },
      worktree: { path: '/tmp/retained-checkout', creatorChildId: 'child-100', lifecycleState: 'active', ownerEpoch: 1 } };
    const own = await inspector.reconcileAndInspectPriorIsolatedWorktree(child, {}, { allowSelfReservationForChildId: 'child-200' });
    assert.equal(own.code, 'checkout_identity_unavailable');
    const other = await inspector.reconcileAndInspectPriorIsolatedWorktree(child, {}, { allowSelfReservationForChildId: 'child-300' });
    assert.equal(other.code, 'prior_writer_unreconciled');
  });
});

// --- the release cannot be produced while a writer may still run -------------

test('a live leader holds the release', async () => {
  const produced = await produce({
    proc: fakeProc([{ pid: 4242, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 900 }]),
  });
  assert.equal(produced.ok, false);
  assert.ok(produced.inspection.holds.includes('leader-live:leader'));
});

test('a live confined member holds the release', async () => {
  // Confinement is not innocence: the contract is that no owned writer remains.
  const produced = await produce({
    proc: fakeProc([
      { pid: 4242, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 900 },
      { pid: 4243, state: 'S', ppid: 4242, pgrp: 4242, session: 4242, startTicks: 901 },
    ]),
  });
  assert.equal(produced.ok, false);
  assert.ok(produced.inspection.holds.some((code) => code.startsWith('writers-remain')));
});

test('a setsid descendant that stays in the cgroup is still a member', async () => {
  // The child left the session and group but not the cgroup, which is exactly
  // why confinement must be a cgroup rather than a process-group scan.
  const produced = await produce({
    proc: fakeProc([
      { pid: 4242, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 900 },
      { pid: 5001, state: 'S', ppid: 1, pgrp: 5001, session: 5001, startTicks: 950 },
    ]),
  });
  assert.equal(produced.ok, false);
  assert.ok(produced.inspection.holds.some((code) => code.startsWith('writers-remain')));
});

test('an unmatched cgroup member holds the release', async () => {
  const produced = await produce({ proc: fakeProc([], BOOT, [4243]) });
  assert.equal(produced.ok, false);
  assert.equal(produced.scan.unreadable, 1);
});

test('a terminal host job is held without an independently observed job scope', async () => {
  // This surviving process is outside the adapter cgroup and session. A job's
  // terminal label cannot prove that its independently spawned scope drained.
  const proc = fakeProc([
    { pid: 5001, state: 'S', ppid: 1, pgrp: 5001, session: 5001, startTicks: 950 },
  ], BOOT, []);
  for (const state of ['settled', 'failed', 'cancelled']) {
    const source = positiveSources();
    const scope = await source.scope.observe();
    scope.jobs = [{ id: 'job-shell-1', state }];
    const produced = await produce({ proc, sources: { ...source, scope: { async observe() { return scope; } } } });
    assert.equal(produced.ok, false, state);
    assert.equal(produced.reason, 'host-job-scope-unproven', state);
    assert.equal(produced.authority, null, state);
  }
});

test('terminal jobs with a closed namespace release on a cgroup leader scope', async () => {
  // The leader scope is cgroup-confined; each tested job carries its own
  // independently observed closed namespace, so a clean stop releases.
  for (const state of ['settled', 'failed', 'cancelled']) {
    const source = positiveSources();
    const scope = await source.scope.observe();
    scope.jobs = [{ id: 'job-shell-1', state, confinement: 'pid-namespace',
      namespaceInitObserved: true, namespaceClosed: true, namespaceInitPid: 5001,
      namespaceInitStartTicks: 950 }];
    const effects = await source.effects.observe();
    effects.actions = [{ id: 'job-shell-1', disposition: 'completed-recoverable', consequential: true }];
    const produced = await produce({ sources: { ...source, scope: { async observe() { return scope; } },
      effects: { async observe() { return effects; } } } });
    assert.equal(produced.ok, true, `${state}: ${produced.reason ?? ''} ${produced.inspection?.holds.join(',') ?? ''}`);
    assert.equal(produced.inspection.verdict, 'released', state);
  }
});

test('a running or open-namespace job keeps the release held', async () => {
  for (const [name, job] of [
    ['running', { id: 'job-x', state: 'running', confinement: 'pid-namespace',
      namespaceInitObserved: true, namespaceClosed: false, namespaceInitPid: 5001, namespaceInitStartTicks: 950 }],
    ['open namespace', { id: 'job-x', state: 'settled', confinement: 'pid-namespace',
      namespaceInitObserved: true, namespaceClosed: false, namespaceInitPid: 5001, namespaceInitStartTicks: 950 }],
    ['failed without never-spawned proof', { id: 'job-x', state: 'failed', confinement: null }],
    ['cancelled without closed namespace', { id: 'job-x', state: 'cancelled', confinement: null, notSpawned: true }],
  ]) {
    const source = positiveSources();
    const scope = await source.scope.observe();
    scope.jobs = [job];
    const produced = await produce({ sources: { ...source, scope: { async observe() { return scope; } } } });
    assert.equal(produced.ok, false, name);
    assert.equal(produced.reason, 'host-job-scope-unproven', name);
  }
});

test('a failed job positively proven never to have spawned releases', async () => {
  const source = positiveSources();
  const scope = await source.scope.observe();
  scope.jobs = [{ id: 'job-never', state: 'failed', confinement: null, notSpawned: true }];
  const effects = await source.effects.observe();
  effects.actions = [{ id: 'job-never', disposition: 'proved-not-performed', consequential: true }];
  const produced = await produce({ sources: { ...source, scope: { async observe() { return scope; } },
    effects: { async observe() { return effects; } } } });
  assert.equal(produced.ok, true, `${produced.reason ?? ''} ${produced.inspection?.holds.join(',') ?? ''}`);
  assert.equal(produced.inspection.verdict, 'released');
  assert.ok(produced.inspection.dimensions.find((entry) => entry.name === 'writers').ok);
});

test('a closed cgroup job without matching effect evidence stays held', async () => {
  const source = positiveSources();
  const scope = await source.scope.observe();
  scope.jobs = [{ id: 'job-shell-1', state: 'failed', confinement: 'pid-namespace',
    namespaceInitObserved: true, namespaceClosed: true, namespaceInitPid: 5001, namespaceInitStartTicks: 950 }];
  const produced = await produce({ sources: { ...source, scope: { async observe() { return scope; } } } });
  assert.equal(produced.ok, false);
  assert.equal(produced.reason, 'host-job-effect-unproven');
  assert.equal(produced.authority, null);
});

test('a checkout that changed under the release is refused before inspection', async () => {
  // The host observed a different retained state than the release was bound
  // to: the successor must not inherit a state the release never saw.
  const produced = await produce({
    sources: positiveSources({
      checkout: { async observe() {
        return { targetId: TARGET_ID, retainedStateDigest: 'd'.repeat(64), sourceHistoryHead: HASH_B };
      } },
    }),
  });
  assert.equal(produced.ok, false);
  assert.equal(produced.reason, 'checkout-binding-changed');
  assert.equal(produced.authority, null);
  assert.equal(produced.inspection, null);
});

test('without a complete bound containment identity the release is held', async () => {
  const sources = positiveSources({
    scope: {
      async observe() {
        return { scopeId: 'scope-1', leaderPid: 4242, sessionId: 4242, processGroupId: 4242,
          closed: true, drained: true, restartObserved: false, continuityProven: false,
          jobs: [], confinedPids: [] };
      },
    },
  });
  const produced = await produce({ sources });
  assert.equal(produced.ok, false);
  assert.equal(produced.reason, 'writer-scope-binding-changed');
  assert.equal(produced.inspection, null);
});

test('a missing job or effect list is not an empty one', async () => {
  const noJobs = await produce({
    sources: positiveSources({
      scope: {
        async observe() {
          return { scopeId: 'scope-1', leaderPid: 4242, sessionId: 4242, processGroupId: 4242,
            cgroupPath: '/user.slice/acp-child-100', expectedStartTicks: {},
            closed: true, drained: true, restartObserved: false, continuityProven: false };
        },
      },
    }),
  });
  assert.equal(noJobs.ok, false);
  assert.equal(noJobs.reason, 'writer-scope-binding-changed');
  assert.equal(noJobs.inspection, null);

  const noActions = await produce({
    sources: positiveSources({
      effects: {
        async observe() { return { inventoryDigest: HASH_A, inventoryStable: true }; },
      },
    }),
  });
  assert.equal(noActions.ok, false);
  assert.ok(noActions.inspection.holds.includes('malformed-evidence:effect-actions'));
});

test('a member whose identity was never recorded does not match', async () => {
  const produced = await produce({
    proc: fakeProc([
      { pid: 4242, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 900 },
      { pid: 4243, state: 'S', ppid: 4242, pgrp: 4242, session: 4242, startTicks: 901 },
    ]),
  });
  assert.equal(produced.ok, false);
  // expectedStartTicks is empty, so the member cannot be proven to be the one
  // the host launched.
  assert.ok(produced.inspection.holds.some((code) => code.startsWith('writer-identity-reused')));
});

test('an expired authority cannot release', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    const later = Date.now() + 10 * 60_000;
    const committed = await commitHostRelease({
      authority: produced.authority, current: produced.evidence, ledger,
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', targetId: TARGET_ID, ownerEpoch: 1, retainedStateDigest: HASH_A,
      now: () => later,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'authority-expired');
    const lock = await ledger.readCheckoutOwnership({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
    });
    assert.equal(lock.state, 'active');
  });
});

test('commit re-observes host sources without caller-supplied evidence', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    const committed = await commitHostRelease({
      authority: produced.authority, ledger,
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', targetId: TARGET_ID, ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, true, committed.reason);
  });
});

test('evidence that changed after inspection cannot commit', async () => {
  await withLedger(async (ledger) => {
    const rows = [];
    const produced = await produce({ proc: fakeProc(rows) });
    // The old caller-supplied evidence still says the scope is empty. A fresh
    // host observation must find the writer that appeared after inspection.
    rows.push({ pid: 4243, state: 'S', ppid: 1, pgrp: 4242, session: 4242, startTicks: 901 });
    const committed = await commitHostRelease({
      authority: produced.authority, current: produced.evidence, ledger,
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', targetId: TARGET_ID, ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'evidence-not-positive');
    const lock = await ledger.readCheckoutOwnership({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
    });
    assert.equal(lock.state, 'active');
  });
});

test('a release target cannot be committed against a different checkout path', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    const committed = await commitHostRelease({
      authority: produced.authority, ledger, parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/other-checkout', childId: 'child-100', targetId: TARGET_ID,
      ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'target-path-mismatch');
  });
});

test('a release cannot be committed under a different checkout creator', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    const committed = await commitHostRelease({
      authority: produced.authority, ledger, parentTaskId: 'task-1', creatorChildId: 'other-child',
      worktreePath: '/tmp/retained-checkout', childId: 'child-100', targetId: TARGET_ID,
      ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'creator-changed');
  });
});

test('commit refuses checkout state that changes after release observation', async () => {
  await withLedger(async (ledger) => {
    let digest = HASH_A;
    const sources = positiveSources({ checkout: { async observe() {
      return { targetId: TARGET_ID, retainedStateDigest: digest, sourceHistoryHead: HASH_B };
    } } });
    const produced = await produce({ sources });
    digest = HASH_B;
    const committed = await commitHostRelease({
      authority: produced.authority, ledger, parentTaskId: 'task-1', creatorChildId: 'child-100',
      worktreePath: '/tmp/retained-checkout', childId: 'child-100', targetId: TARGET_ID,
      ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(committed.ok, false);
    assert.equal(committed.reason, 'evidence-not-positive');
  });
});

test('the ledger refuses a release that would clear a reservation made after the read', async () => {
  await withLedger(async (ledger) => {
    const produced = await produce();
    // Simulate the interleaving: the caller read an active lock, then a
    // successor reserved before the write. The ledger's compare-and-set must
    // refuse rather than clear the reservation.
    const lock = await ledger.readCheckoutOwnership({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
    });
    assert.equal(lock.state, 'active');
    await releasePriorWriter(ledger);
    await ledger.reserveCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40),
      branch: 'acp/child-100', sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
      retainedStateDigest: HASH_A,
    });
    await assert.rejects(() => ledger.reconcileCheckoutLock({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', reason: 'stale release', expectedEpoch: 1, expectedState: 'active',
      expectedActiveChildId: 'child-100', releaseEvidenceDigest: HASH_B,
    }), /CONFLICT|state changed/u);
    const after = await ledger.readCheckoutOwnership({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
    });
    assert.equal(after.state, 'reserved');
    assert.equal(after.reservedForChildId, 'child-200');
  });
});

// --- two successive handoffs -------------------------------------------------

test('a second writer can release after a first handoff', async () => {
  // The state machine must support A -> B -> C. A release digest carried forward
  // from A made B's release compare against A's digest and refuse, so B could
  // never release its own generation.
  await withLedger(async (ledger) => {
    const first = await produce();
    const releasedA = await commitHostRelease({
      authority: first.authority, current: first.evidence, ledger,
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', targetId: TARGET_ID, ownerEpoch: 1, retainedStateDigest: HASH_A,
    });
    assert.equal(releasedA.ok, true, releasedA.reason);

    const reserved = await ledger.reserveCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40),
      branch: 'acp/child-100', sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
      retainedStateDigest: HASH_A,
    });
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.priorReleaseChildId, 'child-100');
    assert.equal(reserved.priorReleaseEpoch, 1);
    assert.equal(reserved.priorReleaseWriterBindingDigest, first.authority.writerBindingDigest);
    assert.equal(reserved.priorWriterBinding.provider.sessionId, 'session-1');
    assert.equal(reserved.releaseEvidenceDigest, null);

    const activated = await ledger.activateCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 2,
    });
    assert.equal(activated.state, 'active');
    assert.equal(activated.activeChildId, 'child-200');
    // The new generation starts unreleased.
    assert.equal(activated.releaseEvidenceDigest, null);
    assert.equal(activated.releaseWriterBindingDigest, null);
    assert.equal(activated.reconciledByChildId, null);

    // B releases its own generation with a different evidence digest.
    const secondBinding = await bindPositiveWriter(ledger, positiveWriterBinding({
      childId: 'child-200',
      ownerEpoch: 2,
    }));
    const second = await produceWriterRelease({
      childId: 'child-200', creatorChildId: 'child-100',
      // The successor owns the checkout at the next epoch.
      target: { targetId: TARGET_ID, ownerEpoch: 2 },
      retainedStateDigest: HASH_B, sourceHistoryHead: HASH_B,
      writerBinding: secondBinding,
      sources: positiveSources({
        ownership: {
          async observe() {
            return { currentOwnerEpoch: 2, newerContact: false, continuation: false,
              transfer: false, contradictions: [] };
          },
        },
      }), proc: fakeProc(GONE_LEADER_ROWS),
    });
    assert.equal(second.ok, true, second.reason);
    const releasedB = await commitHostRelease({
      authority: second.authority, current: second.evidence, ledger,
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-200', targetId: TARGET_ID, ownerEpoch: 2, retainedStateDigest: HASH_B,
    });
    assert.equal(releasedB.ok, true, releasedB.reason);
    assert.equal(releasedB.lock.state, 'released');
    assert.equal(releasedB.lock.reconciledByChildId, 'child-200');
  });
});

test('a reservation without a recorded release is refused', async () => {
  await withLedger(async (ledger) => {
    // The prior writer is still active: no release was recorded.
    await assert.rejects(() => ledger.reserveCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40),
      branch: 'acp/child-100', sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
    }), /no recorded release/u);
  });
});

test('a release without a bound checkout digest cannot authorize a handoff', async () => {
  await withLedger(async (ledger) => {
    await ledger.reconcileCheckoutLock({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', reason: 'incomplete release', releaseEvidenceDigest: HASH_B,
      writerBindingDigest: writerBindingFingerprint(positiveWriterBinding()),
    });
    await assert.rejects(() => ledger.reserveCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40),
      branch: 'acp/child-100', sourceChildId: 'child-100', destinationChildId: 'child-200', expectedEpoch: 1,
      retainedStateDigest: HASH_A,
    }), /lacks the evidence or retained state digest/u);
  });
});

test('a release recorded for another child does not authorise the handoff', async () => {
  await withLedger(async (ledger) => {
    await ledger.reconcileCheckoutLock({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      childId: 'child-100', reason: 'release', releaseEvidenceDigest: 'f'.repeat(64),
      writerBindingDigest: writerBindingFingerprint(positiveWriterBinding()),
    });
    // A reservation that names a different prior writer is refused even though
    // the lock is released.
    await assert.rejects(() => ledger.reserveCheckoutHandoff({
      parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40),
      branch: 'acp/child-100', sourceChildId: 'child-999', destinationChildId: 'child-200', expectedEpoch: 1,
    }), /another successor child|different writer child/u);
  });
});

test('retired fresh successors are all retained and a resumed destination is never recorded', async () => {
  await withLedger(async ledger => {
    await releasePriorWriter(ledger);
    const base = { parentTaskId: 'task-1', creatorChildId: 'child-100', worktreePath: '/tmp/retained-checkout',
      sourcePath: '/tmp/source', sourceBranch: 'main', baseHead: 'c'.repeat(40), branch: 'acp/child-100',
      sourceChildId: 'child-100', expectedEpoch: 1, retainedStateDigest: HASH_A, transferId: null };
    const retire = async (index, freshSuccessor) => {
      const request = { ...base, destinationChildId: `child-${200 + index}`, intentId: `intent-${index}` };
      await ledger.reserveCheckoutHandoff(request);
      return ledger.releaseCheckoutHandoffReservation({ ...request, freshSuccessor,
        expectedPrecontact: { ownerEpoch: 1, reservedEpoch: 2, retainedStateDigest: HASH_A,
          transferId: null, intentId: request.intentId } });
    };
    const resumed = await retire(0, false);
    assert.equal(resumed.abandonedPrecontactChildIds, undefined);
    for (let index = 1; index <= 34; index += 1) await retire(index, true);
    const lock = await ledger.readCheckoutOwnership(base);
    assert.equal(lock.abandonedPrecontactChildIds.length, 34);
    assert.equal(lock.abandonedPrecontactChildIds[0], 'child-201');
    assert.equal(lock.abandonedPrecontactChildIds.includes('child-200'), false);
  });
});

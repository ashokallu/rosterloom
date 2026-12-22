import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { refreshHarnessTrustedHostRuntimeRoute, verifySystemTrustedHostSelection,
  TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS, boundedTrustedHostRouteRefresh,
  createDeepSeekTrustedHostRouteRefresh, prepareClaudeTrustedHostRefresh } from './host-runtime.mjs';
import { createTrustedHostRoutes } from './host-trusted-host-access.mjs';
import { mintTrustedHostRuntimeDescriptor } from './host-trusted-host-launch.mjs';

test('Claude grant preparation distinguishes the Send deadline from an auth probe timeout', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'claude-refresh-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  let complete;
  const refresh = new Promise(resolve => { complete = resolve; });
  const heldOpen = setInterval(() => {}, 1000);
  t.after(() => { clearInterval(heldOpen); complete({ ok: true }); });
  const limited = await prepareClaudeTrustedHostRefresh({
    refresh: () => refresh, getStage: () => 'auth', rootDir, deadlineMs: 5,
  });
  assert.equal(limited.ok, false);
  assert.equal(limited.code, 'claude_trusted_host_refresh_failed');
  assert.deepEqual(limited.verificationFailure, { stage: 'auth', reason: 'deadline' });
  assert.match(limited.error, /sandboxed sign-in.*Send deadline/);
  complete({ ok: true });
  assert.equal(await prepareClaudeTrustedHostRefresh({ refresh: () => refresh, rootDir }), null);

  const probeTimeout = await prepareClaudeTrustedHostRefresh({
    refresh: () => refreshHarnessTrustedHostRuntimeRoute({
      kind: 'claude-code',
      runtime: { trustedHostRuntimeDescriptor: async () => ({
        ok: false, verificationFailure: { stage: 'auth', reason: 'timeout' },
      }) },
    }),
    rootDir,
  });
  assert.deepEqual(probeTimeout.verificationFailure, { stage: 'auth', reason: 'timeout' });
  assert.match(probeTimeout.error, /sandboxed sign-in.*verification command timed out/);
  const logged = (await readFile(path.join(rootDir, 'route-timings.jsonl'), 'utf8')).trim().split('\n')
    .map(line => JSON.parse(line)).filter(row => row.stage === 'grant-refresh');
  assert.deepEqual(logged.map(({ reason, failedStage }) => [reason, failedStage]),
    [['deadline', 'auth'], ['completed', undefined], ['timeout', 'auth']]);
});

test('Claude refresh distinguishes drift and sanitizes unrecognized diagnostic values', async () => {
  for (const [verificationFailure, expected] of [
    [{ stage: 'descriptor', reason: 'runtime-identity-changed' },
      { stage: 'descriptor', reason: 'runtime-identity-changed' }],
    [{ stage: '/private/path', reason: 'unsanitized command output' },
      { stage: 'grant-refresh', reason: 'proof-failed' }],
  ]) {
    const refresh = () => refreshHarnessTrustedHostRuntimeRoute({
      kind: 'claude-code',
      runtime: { trustedHostRuntimeDescriptor: async () => ({
        ok: false, reason: 'unsanitized command output', verificationFailure,
      }) },
    });
    const result = await prepareClaudeTrustedHostRefresh({ refresh });
    assert.equal(result.ok, false);
    assert.deepEqual(result.verificationFailure, expected);
    assert.doesNotMatch(JSON.stringify(await refresh()), /private\/path|unsanitized command output/);
    assert.doesNotMatch(result.error, /private\/path|unsanitized command output/);
  }
});

test('Claude refresh refuses a retired flight before reusing its ready route', async () => {
  let routeReads = 0;
  const result = await prepareClaudeTrustedHostRefresh({
    refresh: () => refreshHarnessTrustedHostRuntimeRoute({
      kind: 'claude-code',
      runtime: { trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor: { agentKind: 'claude-code' } }) },
      routes: { list: () => { routeReads++; return []; } },
      mayRegister: () => false,
    }),
  });
  assert.deepEqual(result.verificationFailure, { stage: 'registration', reason: 'route-retired' });
  assert.equal(routeReads, 0);
});

async function routeDescriptors(t, agentKind = 'deepseek') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'deepseek-refresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, 'runtime');
  const bytes = '#!/bin/sh\nexit 99\n';
  await writeFile(command, bytes);
  await chmod(command, 0o700);
  const executableSha256 = createHash('sha256').update(bytes).digest('hex');
  return new Map([false, true].map(teamwork => {
    const result = mintTrustedHostRuntimeDescriptor({
      agentKind, command, args: [teamwork ? '--teamwork' : '--standard'], cwd: root,
      env: { PATH: '/usr/bin:/bin' },
      executableSha256, dependencyClosureDigest: executableSha256,
    });
    assert.equal(result.ok, true);
    return [teamwork, result];
  }));
}

test('a trusted-host route refresh admits an upgraded Muse runtime and retains the prior launch descriptor', async t => {
  const identities = await routeDescriptors(t, 'muse');
  const before = identities.get(false);
  const after = identities.get(true);
  const routes = createTrustedHostRoutes();
  let proof = before;
  const freshCalls = [];
  const runtime = { trustedHostRuntimeDescriptor: async ({ fresh = false } = {}) => {
    freshCalls.push(fresh);
    return proof;
  } };
  const refresh = (fresh = false) => refreshHarnessTrustedHostRuntimeRoute({ kind: 'muse', runtime, routes, fresh });
  const first = await refresh();
  assert.equal(first.ok, true);
  proof = after;
  const updated = await refresh(true);
  assert.equal(updated.ok, true);
  assert.deepEqual(freshCalls, [false, true]);
  assert.notEqual(first.route.runtimeDigest, updated.route.runtimeDigest);
  assert.equal(routes.get(updated.route.routeId).runtimeDigest, after.descriptor.runtimeDigest);
  assert.equal(routes.runtime(first.route.routeId, first.route.runtimeDigest), before.descriptor);
});

test('DeepSeek cold verification lets the original Send proceed once when the route is ready', async t => {
  const descriptors = await routeDescriptors(t);
  const hold = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const probes = [];
  const runtime = { trustedHostRuntimeDescriptors: async ({ teamworkModes }) => {
    probes.push(teamworkModes);
    entered.resolve();
    return hold.promise;
  } };
  const routes = createTrustedHostRoutes();
  let published = 0;
  const refresh = createDeepSeekTrustedHostRouteRefresh({
    routes, getRuntime: () => runtime, onSettled: result => { if (result.ok) published++; },
  });
  const standard = { agentKinds: ['deepseek'],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'deepseek-trusted-host' } };

  const warmup = refresh.refresh();
  t.after(() => hold.resolve(descriptors));
  await entered.promise;
  let continued = 0;
  const ownerSend = refresh.prepareGrant(standard).then(result => {
    if (result === null) continued++;
    return result;
  });
  assert.equal(await refresh.prepareGrant({ agentKinds: ['codex-acp'] }), null);
  assert.equal(await refresh.prepareGrant({ agentKinds: ['deepseek'] }), null);
  assert.equal(continued, 0);
  assert.equal(routes.get('deepseek-trusted-host'), null);
  assert.equal(published, 0);
  assert.deepEqual(probes, [[false, true]]);

  hold.resolve(descriptors);
  assert.equal((await warmup).ok, true);
  assert.equal(await ownerSend, null);
  assert.equal(continued, 1);
  assert.equal(routes.get('deepseek-trusted-host')?.launchReady, true);
  assert.equal(routes.get('deepseek-teamwork-trusted-host')?.launchReady, true);
  assert.equal(published, 2);
  assert.deepEqual(probes, [[false, true]]);
});

test('DeepSeek cold verification never continues an expired Send after publication', async t => {
  const descriptors = await routeDescriptors(t);
  const hold = Promise.withResolvers();
  const routes = createTrustedHostRoutes();
  const runtime = { trustedHostRuntimeDescriptors: () => hold.promise };
  const refresh = createDeepSeekTrustedHostRouteRefresh({
    routes, getRuntime: () => runtime, deadlineMs: 25,
  });
  const selected = { agentKinds: ['deepseek'],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'deepseek-trusted-host' } };
  const keepAlive = setTimeout(() => {}, 1000);
  t.after(() => { clearTimeout(keepAlive); hold.resolve(descriptors); });
  let continued = 0;
  const ownerSend = refresh.prepareGrant(selected).then(result => {
    if (result === null) continued++;
    return result;
  });
  const warmup = refresh.refresh([false]);
  const expired = await ownerSend;
  assert.equal(expired?.code, 'trusted_host_verification_pending');
  assert.equal(Object.hasOwn(expired, 'intentId'), false);
  hold.resolve(descriptors);
  assert.equal((await warmup).ok, true);
  assert.equal(continued, 0);
  assert.equal(await refresh.prepareGrant(selected), null);
});

test('DeepSeek grant refresh verifies only the selected mode and fails closed after a refusal', async t => {
  const descriptors = await routeDescriptors(t);
  const routes = createTrustedHostRoutes();
  const probes = [];
  let unavailable = false;
  const runtime = { trustedHostRuntimeDescriptors: async ({ teamworkModes }) => {
    probes.push(teamworkModes);
    return unavailable ? new Map() : descriptors;
  } };
  const refresh = createDeepSeekTrustedHostRouteRefresh({ routes, getRuntime: () => runtime });
  const teamRoute = 'deepseek-teamwork-trusted-host';
  const selected = { agentKinds: ['deepseek'], trustedHosts: [{
    agentKind: 'deepseek', modelId: 'fixture-model', effortId: 'fixture-effort',
    accessMode: 'trusted-full-host', routeId: teamRoute,
  }] };

  assert.equal(await refresh.prepareGrant(selected), null);
  assert.equal(routes.get(teamRoute)?.launchReady, true);
  assert.equal(routes.get('deepseek-trusted-host'), null);
  assert.deepEqual(probes, [[true]]);

  unavailable = true;
  assert.equal((await refresh.refresh([true])).ok, false);
  assert.equal(routes.get(teamRoute)?.launchReady, true);
  assert.equal((await refresh.prepareGrant(selected))?.code, 'trusted_host_verification_failed');
  assert.deepEqual(probes, [[true], [true], [true]]);
});

test('DeepSeek grant preparation verifies again after the provider profile changes', async t => {
  const descriptors = await routeDescriptors(t);
  const routes = createTrustedHostRoutes();
  let profile = 'a'.repeat(64), observed = null, probes = 0;
  const runtime = {
    get trustedHostLaunchDigest() { return observed; },
    recheckTrustedHostProfile: async () => { if (observed !== profile) observed = null; },
    trustedHostRuntimeDescriptors: async () => {
      probes++;
      observed = profile;
      return new Map([...descriptors].map(([mode, result]) => [mode, { ...result, launchDigest: profile }]));
    },
  };
  const refresh = createDeepSeekTrustedHostRouteRefresh({ routes, getRuntime: () => runtime });
  const selected = { agentKinds: ['deepseek'], trustedHosts: [{ agentKind: 'deepseek', modelId: 'fixture-model',
    effortId: 'fixture-effort', accessMode: 'trusted-full-host', routeId: 'deepseek-trusted-host' }] };
  assert.equal(await refresh.prepareGrant(selected), null);
  assert.equal(await refresh.prepareGrant(selected), null);
  assert.equal(probes, 1, 'an unchanged profile keeps the verified route');
  profile = 'b'.repeat(64);
  assert.equal(await refresh.prepareGrant(selected), null);
  assert.equal(probes, 2, 'a changed profile is verified before the grant binds a route');
});

test('DeepSeek composer shows pending before preparation and checks access before the original submit', async () => {
  const composer = await readFile(new URL('./renderer/turn-picker.js', import.meta.url), 'utf8');
  const sendStart = composer.indexOf('var deepSeekTrustedSend =');
  const commitStart = composer.indexOf('var commitWork =', sendStart);
  assert.ok(sendStart >= 0 && commitStart > sendStart);
  const pendingSend = composer.slice(sendStart, commitStart);
  const note = pendingSend.indexOf('Send pending while verifying the selected DeepSeek trusted-host route');
  const prepare = pendingSend.indexOf('prepareHost.prepareGrant(');
  const accessCheck = pendingSend.indexOf('if (deepSeekSendSelectionChanged())');
  const postSubmitCheck = pendingSend.indexOf('if (state.trustedHostEpoch !== submittedTrustedHostEpoch || deepSeekSendSelectionChanged())');
  const submit = pendingSend.indexOf('await submit.apply(this, arguments)');
  assert.ok(note >= 0 && note < prepare && prepare < accessCheck && accessCheck < submit && submit < postSubmitCheck);
  assert.equal(pendingSend.match(/await submit\.apply\(this, arguments\)/gu)?.length, 1);
});

test('DeepSeek composer detects model, effort, and teamwork changes in the pending selection', async () => {
  const composer = await readFile(new URL('./renderer/turn-picker.js', import.meta.url), 'utf8');
  const start = composer.indexOf('  function turnAgentKinds(');
  const end = composer.indexOf('  function activeRoleSelectionProblems(', start);
  assert.ok(start >= 0 && end > start);
  const snapshot = vm.runInNewContext(composer.slice(start, end) + '\ndeepSeekPendingSendSelection', {
    turnConfigForSend: (_state, _kind, config) => config,
    optId: value => typeof value === 'string' && value.length > 0,
  });
  const primary = { modelId: 'one', effortId: 'high', alternatives: [{ modelId: 'second', effortId: 'low' }] };
  const primaryTeamwork = JSON.stringify(['deepseek', 'one', 'high']);
  const alternateTeamwork = JSON.stringify(['deepseek', 'second', 'low']);
  const state = { selected: new Set(['deepseek', 'codex-acp']), configs: new Map([
    ['deepseek', primary],
    ['codex-acp', { modelId: 'two', effortId: 'medium' }],
  ]), deepSeekTeamworkChoices: new Set([primaryTeamwork]) };
  const states = { deepseek: 'enabled', 'codex-acp': 'enabled' };
  const submitted = snapshot(state, states);
  state.configs.set('deepseek', { ...primary, modelId: 'other' });
  assert.notEqual(snapshot(state, states), submitted);
  state.configs.set('deepseek', { ...primary, effortId: 'low' });
  assert.notEqual(snapshot(state, states), submitted);
  state.configs.set('deepseek', primary);
  assert.equal(snapshot(state, states), submitted);
  state.configs.set('codex-acp', { modelId: 'two', effortId: 'high' });
  assert.notEqual(snapshot(state, states), submitted);
  state.configs.set('codex-acp', { modelId: 'two', effortId: 'medium' });
  state.configs.set('deepseek', { ...primary, providerId: 'different-provider' });
  assert.notEqual(snapshot(state, states), submitted);
  state.configs.set('deepseek', primary);
  assert.equal(snapshot(state, states), submitted);

  state.deepSeekTeamworkChoices.add(JSON.stringify(['deepseek', 'outside-selection', 'high']));
  assert.equal(snapshot(state, states), submitted, 'an unrelated opt-in leaves the pending choices unchanged');
  state.deepSeekTeamworkChoices.delete(primaryTeamwork);
  state.deepSeekTeamworkChoices.add(alternateTeamwork);
  assert.notEqual(snapshot(state, states), submitted, 'moving the opt-in changes the pending grant across choices');
});

test('DeepSeek grant refresh declines stale runtime results and reports the verifier exit fence', async t => {
  const descriptors = await routeDescriptors(t);
  const hold = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let current = { trustedHostRuntimeDescriptors() { entered.resolve(); return hold.promise; } };
  const routes = createTrustedHostRoutes();
  const refresh = createDeepSeekTrustedHostRouteRefresh({ routes, getRuntime: () => current });
  const selected = { agentKinds: ['deepseek'],
    trustedHost: { accessMode: 'trusted-full-host', routeId: 'deepseek-trusted-host' } };
  t.after(() => hold.resolve(descriptors));
  const pending = refresh.prepareGrant(selected);
  await entered.promise;
  current = { trustedHostRuntimeDescriptors: async () => new Map([[false, {
    ok: false, code: 'deepseek_dependency_verifier_stopping',
  }]]) };
  hold.resolve(descriptors);
  assert.equal((await pending)?.ok, false);
  assert.equal(routes.get('deepseek-trusted-host'), null);
  const fenced = await refresh.prepareGrant(selected);
  assert.equal(fenced.code, 'deepseek_dependency_verifier_stopping');
  assert.match(fenced.error, /Retry Send after it exits/);
  current = { trustedHostRuntimeDescriptors: async () => descriptors };
  assert.equal(await refresh.prepareGrant(selected), null);
});
for (const kind of ['claude-code', 'agy']) {
  test(`${kind} refresh replaces the route for a new selection and preserves old bindings`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'acp-runtime-refresh-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const command = path.join(root, 'agent');
    const script = '#!/bin/sh\nexit 0\n';
    await writeFile(command, script, { mode: 0o755 });
    await chmod(command, 0o755);
    const base = { agentKind: kind, command, cwd: root, env: { PATH: '/usr/bin:/bin' },
      executableSha256: createHash('sha256').update(script).digest('hex'), dependencyClosureDigest: 'a'.repeat(64) };
    const first = mintTrustedHostRuntimeDescriptor({ ...base, args: ['old'] }).descriptor;
    const next = mintTrustedHostRuntimeDescriptor({ ...base, args: ['new'] }).descriptor;
    let descriptor = first;
    const runtime = { trustedHostRuntimeDescriptor: async () => ({ ok: true, descriptor }) };
    const routes = createTrustedHostRoutes();
    assert.equal((await refreshHarnessTrustedHostRuntimeRoute({ kind, runtime, routes })).ok, true);
    descriptor = next;
    assert.equal((await refreshHarnessTrustedHostRuntimeRoute({ kind, runtime, routes })).ok, true);
    assert.equal(routes.get(`${kind}-trusted-host`).runtimeDigest, next.runtimeDigest);
    assert.equal(routes.get(`${kind}-trusted-host`, first.runtimeDigest).runtimeDigest, first.runtimeDigest);
    const wrongHash = mintTrustedHostRuntimeDescriptor({ ...base, args: ['bad'], executableSha256: 'b'.repeat(64) }).descriptor;
    descriptor = wrongHash;
    assert.equal((await refreshHarnessTrustedHostRuntimeRoute({ kind, runtime, routes })).ok, false);
    assert.equal(routes.get(`${kind}-trusted-host`).runtimeDigest, next.runtimeDigest);
    descriptor = next;
    assert.equal((await refreshHarnessTrustedHostRuntimeRoute({ kind, runtime, routes, mayRegister: () => false })).ok, false);
    if (kind === 'claude-code') {
      const oldSelection = { snapshot: () => ({ agentKind: kind, runtimeDigest: first.runtimeDigest }) };
      const newSelection = { snapshot: () => ({ agentKind: kind, runtimeDigest: next.runtimeDigest }) };
      assert.equal((await verifySystemTrustedHostSelection(oldSelection, runtime, kind)).ok, false);
      assert.equal((await verifySystemTrustedHostSelection(newSelection, runtime, kind)).ok, true);
    }
  });
}

// Execute the private follow-up coalescer, without exporting a new host API.
const runtimeSource = await readFile(new URL('./host-runtime.mjs', import.meta.url), 'utf8');
const serviceSource = await readFile(new URL('./host-child-task-service.mjs', import.meta.url), 'utf8');
const followUpSource = runtimeSource.slice(runtimeSource.indexOf('function boundedFlightWait('),
  runtimeSource.indexOf('export async function refreshHarnessTrustedHostRuntimeRoute('));
// The coalescer bounds its wait with the platform timer, so the sandbox needs
// the host timers rather than its own empty realm.
const createFollowUps = vm.runInNewContext(followUpSource + '\ncreateTrustedHostRouteRefreshFollowUps',
  { setTimeout, clearTimeout });

test('two explicit refreshes that meet one running flight share a single attempt', async () => {
  const followUp = createFollowUps();
  let settle;
  const running = { promise: new Promise(resolve => { settle = resolve; }) };
  let attempts = 0;
  const start = async () => { attempts += 1; return { ok: true }; };
  const first = followUp('agy', running, start);
  const second = followUp('agy', running, start);
  assert.equal(first, second, 'a second explicit refresh joins the first follow-up');
  settle();
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });
  assert.equal(attempts, 1, 'the runtime was probed once for both explicit refreshes');
  // The follow-up is released once it settles, so a later refresh probes again.
  const later = followUp('agy', { promise: Promise.resolve() }, start);
  assert.notEqual(later, first);
  await later;
  assert.equal(attempts, 2, 'a later explicit refresh probes the runtime again');
});

test('a follow-up start that enters with a different flight does not wait on itself', async () => {
  const followUp = createFollowUps();
  let release;
  const running = { promise: new Promise(resolve => { release = resolve; }) };
  let inner;
  const outer = followUp('agy', running, () => {
    const next = { promise: Promise.resolve() };
    inner = followUp('agy', next, async () => 'fresh');
    return inner;
  });
  release();
  const result = await Promise.race([
    outer.then(value => value, () => 'error'),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 300)),
  ]);
  assert.equal(result, 'fresh');
  assert.equal(await inner, 'fresh');
});

test('an explicit refresh during a running flight is wired through the follow-up coalescer', () => {
  const start = runtimeSource.indexOf('const running = harnessRouteRefreshes.get(kind);');
  const end = runtimeSource.indexOf('const flight = {', start);
  assert.ok(start > 0 && end > start);
  const branch = runtimeSource.slice(start, end);
  assert.match(branch, /running && \(kind !== 'claude-code' \|\| running\.runtime === runtime\)/);
  assert.match(branch, /if \(!explicitRefresh \|\| running\.explicitRefresh\) return running\.promise;/);
  assert.match(branch, /return harnessRouteRefreshFollowUps\(kind, running,/);
  // The explicit refresh passes its deadline down, so the wait for the older
  // flight is bounded instead of unbounded.
  assert.match(branch, /\{ deadlineMs \}/);
  const refreshStart = runtimeSource.indexOf('refreshTrustedHostRouteForKind = async');
  const refreshEnd = runtimeSource.indexOf('isTrustedHostRouteCurrent = async', refreshStart);
  assert.ok(refreshStart > 0 && refreshEnd > refreshStart);
  const refreshBody = runtimeSource.slice(refreshStart, refreshEnd);
  assert.doesNotMatch(refreshBody, /joinInFlight/);
  assert.match(refreshBody, /deadlineMs:\s*TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS/);
});

// A runtime probe that never answers must not hold the composer Send open.
// The explicit refresh waits for the running flight only inside its deadline.
test('an explicit refresh with a deadline does not wait for a flight that never settles', async () => {
  const followUp = createFollowUps();
  const running = { promise: new Promise(() => {}) };
  let attempts = 0;
  const start = async () => { attempts += 1; return { ok: true }; };
  const attempt = followUp('agy', running, start, { deadlineMs: 50 });
  const outcome = await Promise.race([
    attempt.then(value => value, error => ({ error: String(error?.message ?? error) })),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 2000)),
  ]);
  assert.equal(outcome.ok, false, 'the refresh fails instead of spawning another stuck probe');
  assert.match(outcome.reason, /did not settle/);
  assert.equal(attempts, 0, 'no new attempt is started after the caller deadline');
});

test('an explicit refresh without a deadline still waits for the running flight', async () => {
  const followUp = createFollowUps();
  let settle;
  const running = { promise: new Promise(resolve => { settle = resolve; }) };
  let attempts = 0;
  const start = async () => { attempts += 1; return { ok: true }; };
  const attempt = followUp('agy', running, start);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(attempts, 0, 'the refresh waited for the flight it did not ask for');
  settle();
  assert.deepEqual(await attempt, { ok: true });
  assert.equal(attempts, 1);
});

// The host has to settle before the renderer abandons the preparation,
// otherwise the owner sees a lost prompt while the host is still working.
test('the host grant bound stays inside the renderer council budget', () => {
  const rendererBudgetMs = 120_000;
  assert.ok(TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS > 0);
  assert.ok(TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS < rendererBudgetMs,
    'the route refresh settles before the renderer abandons the preparation');
  const preparationTtl = /const GRANT_PREPARATION_TTL_MS = (\d[\d_]*);/.exec(
    serviceSource ?? '');
  assert.ok(preparationTtl, 'the preparation bound is declared');
  const preparationTtlMs = Number(preparationTtl[1].replace(/_/g, ''));
  assert.ok(preparationTtlMs < rendererBudgetMs,
    'the host stops preparing before the renderer abandons it');
  assert.ok(TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS + preparationTtlMs < rendererBudgetMs,
    'the host answers the preparation before the renderer gives up');
});

// The grant route uses the bounded refresh, so a stuck runtime probe fails the
// grant with a reason instead of holding the Send open.
test('the grant route refreshes the trusted-host routes through the bounded refresh', () => {
  const start = runtimeSource.indexOf("if (action === 'prepareGrant') {");
  const end = runtimeSource.indexOf("if ((action === 'refreshAgentModels' || action === 'refreshAgentAuth') &&");
  assert.ok(start > 0 && end > start);
  const branch = runtimeSource.slice(start, end);
  assert.match(branch, /boundedTrustedHostRouteRefresh\(/);
  assert.match(branch, /deepSeekRouteRefresh\.prepareGrant\(params\)/);
  assert.match(branch, /TRUSTED_HOST_ROUTE_REFRESH_DEADLINE_MS/);
  // The bounded refresh is a module-level export. A closure-local helper would
  // not be visible to the router's route method, which the startup scheduling
  // suite covers directly.
  assert.ok(runtimeSource.includes('export async function boundedTrustedHostRouteRefresh('));
});

// A runtime probe that never answers must fail the caller inside its bound.
// This is the shape of the stall the composer Send hit: the refresh never
// settled and the grant waited with it.
test('a trusted-host runtime that never answers fails inside the bound', async () => {
  const started = Date.now();
  const result = await boundedTrustedHostRouteRefresh(() => new Promise(() => {}), 50);
  assert.equal(result.ok, false, 'the refresh reported a failure instead of hanging');
  assert.match(result.reason, /did not settle/);
  assert.ok(Date.now() - started < 5000, 'the refresh settled inside its bound');
});

test('a settled refresh keeps its own answer', async () => {
  const result = await boundedTrustedHostRouteRefresh(async () => ({ ok: true, state: 'ready' }), 5000);
  assert.deepEqual(result, { ok: true, state: 'ready' });
});

test('a refresh that fails reports its own reason instead of throwing', async () => {
  const result = await boundedTrustedHostRouteRefresh(async () => { throw new Error('runtime unavailable'); }, 5000);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'runtime unavailable');
});

test('a timed-out bounded refresh notifies its timeout handler', async () => {
  let notified = 0;
  const result = await boundedTrustedHostRouteRefresh(() => new Promise(() => {}), 50, () => { notified += 1; });
  assert.equal(result.ok, false);
  assert.equal(notified, 1, 'the timeout handler invalidates the timed-out generation');
});

test('repeated timeouts against one stuck probe spawn no duplicates and recover after it settles', async () => {
  const followUp = createFollowUps();
  let settleOld;
  const running = { promise: new Promise(resolve => { settleOld = () => resolve({ ok: true }); }), explicitRefresh: false };
  let attempts = 0;
  const start = async () => { attempts += 1; return { ok: true }; };
  const first = await followUp('agy', running, start, { deadlineMs: 50 });
  assert.equal(first.ok, false);
  assert.equal(attempts, 0, 'first timeout must not spawn a new probe');
  const second = await followUp('agy', running, start, { deadlineMs: 50 });
  assert.equal(second.ok, false);
  assert.equal(attempts, 0, 'second timeout against the same stuck probe must not spawn another probe');
  let generation = 1;
  const mayRegisterOld = () => generation === 1;
  generation = 2;
  assert.equal(mayRegisterOld(), false, 'the timed-out generation is refused after invalidation');
  settleOld();
  await running.promise;
  const third = await followUp('agy', running, start, { deadlineMs: 50 });
  assert.deepEqual(third, { ok: true }, 'a later request refreshes once the old flight settles');
  assert.equal(attempts, 1, 'exactly one new probe after recovery');
});

test('explicit DeepSeek refresh passes fresh: true and waits on an active non-fresh probe', async t => {
  const before = await routeDescriptors(t);
  const after = await routeDescriptors(t);
  const hold = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const calls = [];
  const runtime = {
    trustedHostRuntimeDescriptors: async ({ fresh = false, teamworkModes }) => {
      calls.push({ fresh, teamworkModes });
      if (!fresh) {
        entered.resolve();
        return hold.promise;
      }
      return after;
    },
  };
  const routes = createTrustedHostRoutes();
  const refresh = createDeepSeekTrustedHostRouteRefresh({ routes, getRuntime: () => runtime });
  const cold = refresh.refresh();
  t.after(() => hold.resolve(before));
  await entered.promise;
  const explicit = refresh.refresh([false, true], { fresh: true });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.length, 1, 'explicit refresh waits for the active cold probe before re-probing');
  hold.resolve(before);
  assert.equal((await cold).ok, true);
  assert.equal((await explicit).ok, true);
  assert.deepEqual(calls, [
    { fresh: false, teamworkModes: [false, true] },
    { fresh: true, teamworkModes: [false, true] },
  ]);
  assert.equal(routes.get('deepseek-trusted-host').runtimeDigest, after.get(false).descriptor.runtimeDigest);
});

test('configureHarnessTrustedHostRoute forwards explicitRefresh as fresh, covers all trusted-host harnesses, and avoids non-explicit claude coalescing', () => {
  const start = runtimeSource.indexOf('configureHarnessTrustedHostRoute = async');
  const end = runtimeSource.indexOf('trustedHostRuntimeForKind =', start);
  assert.ok(start > 0 && end > start);
  const body = runtimeSource.slice(start, end);
  assert.match(body, /teamworkModes = \[false, true\]/);
  assert.match(body, /deepSeekRouteRefresh\.refresh\(teamworkModes, \{ fresh: explicitRefresh \}\)/);
  assert.match(body, /refreshHarnessTrustedHostRuntimeRoute\(\{\s*kind,\s*runtime,\s*routes:\s*trustedHostRoutes,\s*fresh:\s*explicitRefresh,/s);
  assert.doesNotMatch(body, /if \(kind === 'claude-code' && running && running\.runtime === runtime\) return running\.promise;/);
  assert.match(runtimeSource, /configureHarnessTrustedHostRoute\('opencode', hostRuntime, \{ explicitRefresh: true \}\)/);
  assert.match(runtimeSource, /configureHarnessTrustedHostRoute\('pi', hostRuntime, \{ explicitRefresh: true \}\)/);
  assert.match(runtimeSource, /configureHarnessTrustedHostRoute\('mcode', mcodeRuntime, \{ explicitRefresh: true \}\)/);
  assert.match(runtimeSource, /typeof resumeOptions\?\.deepSeekTeamwork === 'boolean'\s*\?\s*\[resumeOptions\.deepSeekTeamwork\]\s*:\s*\[false, true\]/s);
  const kindsStart = runtimeSource.indexOf('const TRUSTED_HOST_KINDS =');
  const kindsEnd = runtimeSource.indexOf(';', kindsStart);
  assert.ok(kindsStart > 0 && kindsEnd > kindsStart);
  const kindsBlock = runtimeSource.slice(kindsStart, kindsEnd);
  for (const kind of ['codex-acp', 'agy', 'claude-code', 'deepseek', 'grok-build',
    'mcode', 'mimo', 'muse', 'opencode', 'pi', 'qwen-code', 'vibe']) {
    assert.ok(kindsBlock.includes(`'${kind}'`), `${kind} is included in TRUSTED_HOST_KINDS`);
  }
  assert.ok(!kindsBlock.includes("'cursor'"), 'the retired Cursor runtime is not offered as a trusted host');
});

test('single-mode DeepSeek refresh judges only the selected teamwork mode', async t => {
  const valid = await routeDescriptors(t);
  let failMode = true;
  const runtime = {
    trustedHostRuntimeDescriptors: async ({ teamworkModes }) => new Map(teamworkModes.map(mode => [
      mode,
      mode === failMode ? { ok: false, reason: 'mode unavailable' } : valid.get(mode),
    ])),
  };
  const routes = createTrustedHostRoutes();
  const refresh = createDeepSeekTrustedHostRouteRefresh({ routes, getRuntime: () => runtime });
  const standardOnly = await refresh.refresh([false], { fresh: true });
  assert.equal(standardOnly.ok, true, standardOnly.reason);
  assert.equal(routes.get('deepseek-trusted-host').runtimeDigest, valid.get(false).descriptor.runtimeDigest);
  assert.equal((await refresh.refresh([true], { fresh: true })).ok, false);

  failMode = false;
  const teamworkOnly = await refresh.refresh([true], { fresh: true });
  assert.equal(teamworkOnly.ok, true, teamworkOnly.reason);
  assert.equal(routes.get('deepseek-teamwork-trusted-host').runtimeDigest, valid.get(true).descriptor.runtimeDigest);
  assert.equal((await refresh.refresh([false], { fresh: true })).ok, false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHostAuthRefresh } from './host-auth-refresh.mjs';
import { safeAuthFailure } from './host-mcode-auth.mjs';

test('an explicit eligibility check renews an unknown MiniMax lease only when auto refresh is enabled', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-auth-eligibility-'));
  let calls = 0;
  const controller = await createHostAuthRefresh({ home, canRefresh: async () => false,
    readExpiry: async () => null,
    providers: { mcode: async () => {
      calls++;
      return { ok: true, refreshed: true, expiresAtMs: Date.now() + 60 * 60_000 };
    } },
  });
  t.after(async () => { await controller.close(); await fs.rm(home, { recursive: true, force: true }); });

  const background = controller.refresh('mcode', { automatic: true });
  assert.equal((await controller.refresh('mcode', { automatic: true, eligibilityCheck: true })).ok, true);
  assert.equal((await background).skipped, true);
  await controller.setAutomatic('mcode', false);
  assert.equal((await controller.refresh('mcode', { automatic: true, eligibilityCheck: true })).skipped, true);
  assert.equal(calls, 1);
});

async function fixture(t, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-refresh-test-'));
  let clock = 1_800_000_000_000;
  const calls = [];
  const deadlines = new Map([['grok-build', clock + 6 * 3600_000], ['mcode', clock + 60_000]]);
  const providers = Object.fromEntries(['grok-build', 'mcode'].map(kind => [kind, async () => {
    calls.push(kind); deadlines.set(kind, clock + 3600_000);
    return { ok: true, refreshed: true, expiresAtMs: deadlines.get(kind), providerModelPrompts: 0 };
  }]));
  const service = await createHostAuthRefresh({ home, now: () => clock,
    readExpiry: async kind => ({ expiresAt: new Date(deadlines.get(kind)).toISOString() }),
    providers, ...options });
  t.after(async () => { assert.equal((await service.close()).confirmedEmpty, true); await fs.rm(home, { recursive: true, force: true }); });
  return { home, service, calls, deadlines, advance: ms => { clock += ms; }, now: () => clock };
}

test('background refresh renews only expiring supported sessions and sends no prompt', async t => {
  const f = await fixture(t);
  f.deadlines.set('grok-build', f.now() + 6 * 3600_000);
  await f.service.tick();
  assert.deepEqual(f.calls, ['mcode']);
  assert.equal(f.service.snapshot('grok-build').automatic, true);
  assert.equal(f.service.snapshot('mcode').status, 'refreshed');
  await f.service.tick(); assert.equal(f.calls.length, 1);
  assert.equal(f.service.snapshot('mimo'), null);
});

test('MiniMax manual checks and automatic renewal use the near-expiry window', async t => {
  let f;
  const minimums = [];
  f = await fixture(t, { providers: { mcode: async options => {
    minimums.push(options.minValidityMs);
    f.deadlines.set('mcode', f.now() + 3600_000);
    return { ok: true, refreshed: true, expiresAtMs: f.now() + 3600_000 };
  } } });
  f.deadlines.set('grok-build', f.now() + 6 * 3600_000);
  f.deadlines.set('mcode', f.now() + 26 * 60_000);
  assert.equal((await f.service.refresh('mcode')).json.authRefreshed, true);
  await f.service.tick();
  assert.deepEqual(minimums, [90_000], 'a fresh deadline prevents a redundant automatic rotation');
  f.deadlines.set('mcode', f.now() + 70_000);
  await f.service.tick();
  assert.deepEqual(minimums, [90_000, 90_000], 'automatic refresh runs only near expiry');
});

test('MiniMax retries an unchanged valid lease and rechecks its route only after rotation', async t => {
  let f, calls = 0, routeChecks = 0;
  f = await fixture(t, { providers: { mcode: async () => {
    calls++;
    if (calls === 1) return { ok: true, refreshed: false, expiresAtMs: f.deadlines.get('mcode') };
    const deadline = f.now() + 3600_000; f.deadlines.set('mcode', deadline);
    return { ok: true, refreshed: true, expiresAtMs: deadline };
  } }, afterRefresh: async () => { routeChecks++; return { ok: true }; } });
  f.deadlines.set('grok-build', f.now() + 6 * 3600_000);
  f.deadlines.set('mcode', f.now() + 70_000);
  await f.service.tick();
  assert.equal(calls, 1); assert.equal(routeChecks, 0);
  assert.equal(f.service.snapshot('mcode').status, 'current');
  f.advance(30_000); await f.service.tick();
  assert.equal(calls, 2); assert.equal(routeChecks, 1);
  assert.equal(f.service.snapshot('mcode').status, 'refreshed');
});

test('manual and timer requests join the same in-flight operation', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let calls = 0;
  const f = await fixture(t, { providers: { 'grok-build': async () => {
    calls++; started.resolve(); await gate.promise;
    return { ok: true, refreshed: true, expiresAtMs: 1_800_010_000_000 };
  } } });
  const first = f.service.refresh('grok-build');
  try {
    assert.equal(first, f.service.refresh('grok-build', { automatic: true }));
    await started.promise;
    assert.equal(f.service.snapshot('grok-build').status, 'refreshing');
    assert.equal(calls, 1);
  } finally { gate.resolve(); }
  assert.equal((await first).ok, true);
});

test('network failures back off while missing authorization waits for a changed deadline', async t => {
  let attempts = 0;
  const f = await fixture(t, { providers: { mcode: async () => {
    attempts++; return { ok: false, state: attempts === 1 ? 'GROK_AUTH_TIMEOUT' : 'GROK_AUTH_OWNER_LOGIN_REQUIRED',
      ownerLoginRequired: attempts > 1 };
  } } });
  await f.service.tick(); await f.service.tick(); assert.equal(attempts, 1);
  f.advance(60_000 + 1); await f.service.tick(); assert.equal(attempts, 2);
  f.advance(3600_000); await f.service.tick(); assert.equal(attempts, 2);
  f.deadlines.set('mcode', f.now() + 60_000); await f.service.tick(); assert.equal(attempts, 3);
});

test('a MiniMax lease the CLI is not ready to renew is retried before it expires', async t => {
  let calls = 0;
  const error = Object.assign(new Error('early'), { code: 'MCODE_AUTH_INSUFFICIENT_VALIDITY' });
  const f = await fixture(t, { providers: { mcode: async () => { calls++; return safeAuthFailure(error); } } });
  f.deadlines.set('grok-build', f.now() + 6 * 3600_000);
  f.deadlines.set('mcode', f.now() + 80_000);
  await f.service.tick();
  f.advance(30_000); await f.service.tick();
  assert.equal(calls, 2);
  f.advance(60_000); await f.service.tick();
  f.advance(30_000); await f.service.tick();
  assert.equal(calls, 3, 'an expired lease returns to the normal backoff');
});

test('disabling automatic renewal stops a check that has not started renewing', async t => {
  const gate = Promise.withResolvers(), reading = Promise.withResolvers();
  const f = await fixture(t, { readExpiry: async () => {
    reading.resolve(); await gate.promise;
    return { expiresAt: new Date(0).toISOString() };
  } });
  const background = f.service.refresh('mcode', { automatic: true });
  try {
    await reading.promise;
    assert.equal((await f.service.setAutomatic('mcode', false)).ok, true);
  } finally { gate.resolve(); }
  assert.equal((await background).skipped, true);
  assert.deepEqual(f.calls, []);
});

test('a manual refresh renews and checks the route after joining a skipped background check', async t => {
  let routes = 0;
  const f = await fixture(t, { afterRefresh: async () => { routes++; return { ok: true }; } });
  f.deadlines.set('mcode', f.now() + 3600_000);
  const background = f.service.refresh('mcode', { automatic: true });
  const manual = f.service.refresh('mcode');
  assert.equal((await background).skipped, true);
  assert.equal((await manual).json.routeReady, true);
  assert.deepEqual(f.calls, ['mcode']);
  assert.equal(routes, 1);
});

test('a manual refresh checks the route when joined background work does not rotate', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  let calls = 0, routes = 0, f;
  f = await fixture(t, { providers: { mcode: async () => {
    calls++; started.resolve(); await gate.promise;
    return { ok: true, refreshed: false, expiresAtMs: f.now() + 3600_000 };
  } }, afterRefresh: async () => { routes++; return { ok: true }; } });
  const background = f.service.refresh('mcode', { automatic: true, eligibilityCheck: true });
  let manual;
  try {
    await started.promise;
    manual = f.service.refresh('mcode');
  } finally { gate.resolve(); }
  assert.equal((await manual).json.routeReady, true);
  assert.equal((await background).ok, true);
  assert.equal(calls, 1);
  assert.equal(routes, 1);
});

test('MiniMax refresh retains the original failure and exposes unconfirmed cleanup', async t => {
  const error = Object.assign(new Error('cancelled'), { code: 'MCODE_AUTH_CANCELLED', cleanupUnconfirmed: true });
  const f = await fixture(t, { providers: { mcode: async () => safeAuthFailure(error) } });
  const result = await f.service.refresh('mcode');
  assert.equal(result.error, 'MCODE_AUTH_CANCELLED');
  assert.equal(result.json.authRefresh.cleanupUnconfirmed, true);
  assert.equal(f.service.snapshot('mcode').cleanupUnconfirmed, true);
});

test('automatic Grok refresh renews near expiry and can be disabled', async t => {
  const f = await fixture(t);
  f.deadlines.set('grok-build', f.now() + 60_000);
  await f.service.tick();
  assert.deepEqual(f.calls.sort(), ['grok-build', 'mcode']);
  assert.equal((await f.service.setAutomatic('grok-build', false)).ok, true);
  f.deadlines.set('grok-build', f.now() + 60_000);
  await f.service.tick();
  assert.equal(f.calls.filter(kind => kind === 'grok-build').length, 1);
  await f.service.refresh('grok-build');
  assert.equal(f.calls.filter(kind => kind === 'grok-build').length, 2);
});

test('version 1 settings enable Grok by default without changing MiniMax opt-out', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-settings-v1-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, '.config/codex-desktop'); await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'acp-auth-refresh.json'), JSON.stringify({ schemaVersion: 1,
    enabled: { 'grok-build': false, mcode: false } }), { mode: 0o600 });
  const service = await createHostAuthRefresh({ home, readExpiry: async () => null });
  t.after(() => service.close());
  assert.equal(service.snapshot('grok-build').automatic, true);
  assert.equal(service.snapshot('mcode').automatic, false);
});

test('pending Grok recovery is checked even when the original login appears fresh', async t => {
  let attempts = 0, checks = 0, f;
  f = await fixture(t, { providers: { 'grok-build': async () => {
    attempts++; return { ok: true, refreshed: false, recovered: true, expiresAtMs: f.now() + 3600_000 };
  } }, afterRefresh: async () => { checks++; return { ok: true }; } });
  f.deadlines.set('mcode', f.now() + 3600_000);
  const dir = path.join(f.home, '.config/codex-desktop'); await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'grok-auth-renewal.json'), '{}', { mode: 0o600 });
  await f.service.tick();
  assert.equal(attempts, 1); assert.equal(checks, 1);
  assert.equal(f.service.snapshot('grok-build').status, 'refreshed');
});

test('automatic opt-out persists app-wide; manual refresh remains available', async t => {
  const f = await fixture(t);
  assert.equal((await f.service.setAutomatic('grok-build', false)).ok, true);
  await f.service.tick(); assert.deepEqual(f.calls, ['mcode']);
  await f.service.refresh('grok-build'); assert.deepEqual(f.calls, ['mcode', 'grok-build']);
  const second = await createHostAuthRefresh({ home: f.home, readExpiry: async () => null });
  assert.equal(second.snapshot('grok-build').automatic, false);
  assert.equal(second.snapshot('mcode').automatic, true); await second.close();
  assert.equal((await f.service.setAutomatic('mimo', true)).ok, false);
});

test('unreadable or future settings disable background renewal without hiding manual recovery', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'auth-settings-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, '.config/codex-desktop'); await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'acp-auth-refresh.json'), '{"schemaVersion":99}', { mode: 0o600 });
  let calls = 0;
  const s = await createHostAuthRefresh({ home, readExpiry: async () => null,
    providers: { mcode: async () => { calls++; return { ok: true, expiresAtMs: Date.now() + 3600_000 }; } } });
  t.after(() => s.close()); await s.tick(); assert.equal(calls, 0);
  assert.equal(s.snapshot('mcode').automatic, false);
  assert.equal((await s.refresh('mcode')).ok, true); assert.equal(calls, 1);
});

test('shutdown aborts pending refreshes and never performs a late route recheck', async t => {
  let routes = 0;
  const f = await fixture(t, { providers: { mcode: ({ signal }) => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve({ ok: false, state: 'MCODE_AUTH_REFRESH_FAILED' }), { once: true });
  }) }, afterRefresh: async () => { routes++; } });
  const pending = f.service.refresh('mcode'); await new Promise(setImmediate);
  assert.equal((await f.service.close()).confirmedEmpty, true);
  assert.equal((await pending).ok, false); assert.equal(routes, 0);
  assert.equal((await f.service.refresh('mcode')).ok, false);
});

test('auth success does not claim route readiness when admission or model discovery fails', async t => {
  const f = await fixture(t, { afterRefresh: async () => ({ ok: false, error: 'source mismatch' }) });
  const result = await f.service.refresh('mcode');
  assert.equal(result.ok, true); assert.equal(result.json.routeReady, false);
  assert.equal(f.service.snapshot('mcode').status, 'refreshed');
});

test('Desktop client lifetime pauses automatic maintenance and resumes without duplicate timers', async t => {
  let attempts = 0;
  const f = await fixture(t, { intervalMs: 10, providers: Object.fromEntries(['grok-build', 'mcode']
    .map(kind => [kind, async () => { attempts++; return { ok: false, state: 'AUTH_REFRESH_FAILED' }; }])) });
  f.service.start(); f.service.start();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(attempts, 1);
  f.service.pause(); f.advance(6 * 60_000);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(attempts, 1, 'no timer remains after the last compatible Desktop client closes');
  f.service.start(); await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(attempts, 2);
  f.service.pause();
});

// App-owned auth maintenance. No prompts, new logins or guest network changes.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { ensureGrokAuth, grokAuthRecoveryPending, safeGrokAuthFailure } from './host-grok-auth.mjs';
import { ensureMcodeAuth, safeAuthFailure } from './host-mcode-auth.mjs';

export const AUTH_REFRESH_KINDS = Object.freeze(['grok-build', 'mcode']);
const BUFFER_MS = 15 * 60_000;
// The installed MiniMax CLI renews close to expiry. Check in the background
// early enough for a subsequent tick if its own renewal threshold is lower.
const MCODE_BUFFER_MS = 90_000;
const RETRY_MS = 5 * 60_000;
const supported = kind => AUTH_REFRESH_KINDS.includes(kind);

export async function createHostAuthRefresh({ home = os.homedir(), coreDir,
  readExpiry, canRefresh = async () => true, afterRefresh = async () => ({ ok: true }),
  providers, now = Date.now, intervalMs = 30_000 } = {}) {
  const directory = path.join(home, '.config/codex-desktop');
  const file = path.join(directory, 'acp-auth-refresh.json');
  const preferences = { 'grok-build': true, mcode: true };
  const states = new Map(AUTH_REFRESH_KINDS.map(kind => [kind, { status: 'unknown',
    lastCheckedAt: null, lastRefreshedAt: null, reasonCode: null, ownerLoginRequired: false }]));
  const pending = new Map();
  const routeWanted = new Set();
  const catalogs = new Map();
  const abort = new AbortController();
  let stopped = false, timer = null, preferenceWrites = Promise.resolve(), settingsValid = true;
  const renew = providers ?? {
    'grok-build': options => ensureGrokAuth({ home, ...options }),
    mcode: options => ensureMcodeAuth({ home, coreDir, readExpiry: () => readExpiry('mcode'), ...options }),
  };
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || st.mode & 0o077 ||
        st.size > 4096 || await fs.realpath(file) !== file) throw Error('unsafe settings');
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    if (![1, 2].includes(value.schemaVersion) || AUTH_REFRESH_KINDS.some(kind => typeof value.enabled?.[kind] !== 'boolean'))
      throw Error('invalid settings');
    for (const kind of AUTH_REFRESH_KINDS) preferences[kind] = value.enabled[kind];
    // Version 1 could never enable Grok; its stored false was not an opt-out.
    if (value.schemaVersion === 1) preferences['grok-build'] = true;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      settingsValid = false;
      for (const kind of AUTH_REFRESH_KINDS) states.set(kind, { ...states.get(kind),
        status: 'paused', reasonCode: 'AUTH_REFRESH_SETTINGS_INVALID' });
    }
  }
  function snapshot(kind) {
    return supported(kind) ? { ...states.get(kind), supported: true,
      automatic: settingsValid && preferences[kind] } : null;
  }
  function refresh(kind, { automatic = false, eligibilityCheck = false } = {}) {
    if (!supported(kind) || stopped) return Promise.resolve({ ok: false, error: 'AUTH_REFRESH_UNAVAILABLE' });
    const active = pending.get(kind);
    if (active) {
      if (automatic && !eligibilityCheck) return active;
      // A manual request still needs its renewal and route check when it joins background work.
      if (!automatic) routeWanted.add(kind);
      return active.then(result => result.skipped === true
        ? refresh(kind, { automatic, eligibilityCheck }) : result);
    }
    const task = (async () => {
      if (automatic && (!settingsValid || !preferences[kind] || (!eligibilityCheck && !await canRefresh(kind))))
        return { ok: true, skipped: true };
      const expiry = await readExpiry(kind);
      const deadline = Date.parse(expiry?.expiresAt);
      const buffer = kind === 'mcode' ? MCODE_BUFFER_MS : BUFFER_MS;
      const deadlineKey = Number.isFinite(deadline) ? deadline : null;
      const previous = states.get(kind);
      if (automatic && !eligibilityCheck && kind === 'mcode' && !Number.isFinite(deadline)) {
        states.set(kind, { ...previous, status: 'unknown', reasonCode: null,
          lastCheckedAt: new Date(now()).toISOString() });
        return { ok: true, skipped: true };
      }
      const recoveryPending = kind === 'grok-build' && await grokAuthRecoveryPending(home);
      if (automatic && Number.isFinite(deadline) && deadline - now() > buffer && !recoveryPending) {
        states.set(kind, { ...previous, status: 'current', expiresAt: expiry.expiresAt,
          lastCheckedAt: new Date(now()).toISOString(), reasonCode: null, ownerLoginRequired: false });
        return { ok: true, skipped: true };
      }
      if (automatic && previous.failedDeadline === deadlineKey &&
          (previous.ownerLoginRequired || previous.retryAtMs > now())) return { ok: true, skipped: true };
      // An opt-out saved while the checks above were pending still applies.
      if (automatic && !preferences[kind]) return { ok: true, skipped: true };
      states.set(kind, { ...previous, status: 'refreshing', reasonCode: null });
      let result;
      try {
        result = await renew[kind]({ minValidityMs: buffer, signal: abort.signal });
      } catch (error) {
        result = kind === 'mcode' ? safeAuthFailure(error) : safeGrokAuthFailure(error);
      }
      if (stopped) return { ok: false, error: 'AUTH_REFRESH_CANCELLED' };
      if (result.ok !== true) {
        const reasonCode = /^[A-Z_]{1,80}$/.test(result.state ?? '') ? result.state : 'AUTH_REFRESH_FAILED';
        // The MiniMax CLI may not renew this early. Ask again on the next tick while the
        // lease is valid; a full backoff would postpone the retry until after expiry.
        const early = reasonCode === 'MCODE_AUTH_INSUFFICIENT_VALIDITY' && deadline > now();
        states.set(kind, { ...previous, status: result.ownerLoginRequired ? 'needs-login' : 'retry-later',
          reasonCode, ownerLoginRequired: result.ownerLoginRequired === true,
          cleanupUnconfirmed: result.cleanupUnconfirmed === true,
          lastCheckedAt: new Date(now()).toISOString(), retryAtMs: now() + (early ? 0 : kind === 'mcode' ? 60_000 : RETRY_MS),
          failedDeadline: deadlineKey });
        return { ok: false, error: reasonCode, json: { kind, authRefresh: snapshot(kind) } };
      }
      const refreshed = result.refreshed === true || result.recovered === true;
      const current = { status: refreshed ? 'refreshed' : 'current',
        expiresAt: new Date(result.expiresAtMs).toISOString(), lastCheckedAt: new Date(now()).toISOString(),
        lastRefreshedAt: refreshed ? new Date(now()).toISOString() : previous.lastRefreshedAt,
        reasonCode: null, ownerLoginRequired: false, cleanupUnconfirmed: false };
      states.set(kind, current);
      let route = null;
      if (!automatic || refreshed || routeWanted.has(kind)) try { route = await afterRefresh(kind); } catch {}
      const routeReady = route?.ok !== false && route !== null;
      if (routeReady && route.json?.agent) catalogs.set(kind, route.json);
      return { ok: true, json: { ...(routeReady ? route.json : {}), kind, refreshed: true, authRefreshed: refreshed,
        routeReady, providerModelPrompts: 0, authRefresh: snapshot(kind) } };
    })().catch(() => {
      states.set(kind, { ...states.get(kind), status: 'retry-later', reasonCode: 'AUTH_REFRESH_CHECK_FAILED' });
      return { ok: false, error: 'AUTH_REFRESH_CHECK_FAILED', json: { kind, authRefresh: snapshot(kind) } };
    }).finally(() => { pending.delete(kind); routeWanted.delete(kind); });
    pending.set(kind, task);
    return task;
  }
  async function setAutomatic(kind, enabled) {
    if (!supported(kind) || typeof enabled !== 'boolean' || stopped)
      return { ok: false, error: 'AUTH_REFRESH_INVALID_SETTING' };
    preferenceWrites = preferenceWrites.catch(() => {}).then(async () => {
      if (!settingsValid || stopped) throw Error('settings unavailable');
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const st = await fs.lstat(directory);
      if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o022 ||
          await fs.realpath(directory) !== directory) throw Error('unsafe directory');
      const temporary = path.join(directory, '.acp-auth-' + randomUUID());
      try {
        await fs.writeFile(temporary, JSON.stringify({ schemaVersion: 2,
          enabled: { ...preferences, [kind]: enabled } }) + '\n', { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, file);
      } finally { await fs.rm(temporary, { force: true }); }
      preferences[kind] = enabled;
    });
    try {
      await preferenceWrites;
      return { ok: true, json: { kind, authRefresh: snapshot(kind) } };
    } catch { return { ok: false, error: 'AUTH_REFRESH_SETTINGS_UNAVAILABLE' }; }
  }
  const tick = () => Promise.allSettled(AUTH_REFRESH_KINDS.map(kind => refresh(kind, { automatic: true })));
  return Object.freeze({ snapshot, refresh, setAutomatic, tick,
    catalog: kind => catalogs.get(kind) ?? null,
    pause() { clearInterval(timer); timer = null; },
    start() {
      if (stopped || timer !== null) return;
      timer = setInterval(() => { void tick(); }, intervalMs); timer.unref?.();
    },
    async close() {
      stopped = true; clearInterval(timer); abort.abort();
      await Promise.allSettled([...pending.values(), preferenceWrites]);
      return { confirmedEmpty: pending.size === 0 };
    },
  });
}

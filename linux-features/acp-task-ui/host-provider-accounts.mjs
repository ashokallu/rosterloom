import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveSystemExecutable } from './host-system-runtime.mjs';

const run = promisify(execFile);
const outputLimit = 128 * 1024;
const commandOptions = { encoding: 'utf8', maxBuffer: outputLimit, timeout: 10_000, killSignal: 'SIGKILL' };
const safeLabel = (value) => typeof value === 'string' && /^[\p{L}\p{N} ._()/-]{1,80}$/u.test(value) &&
  !/(?:[a-f\d]{24,}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})/i.test(value)
  ? value : null;
const safePercent = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
const resetDate = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) value = new Date(value < 1e12 ? value * 1000 : value);
  else if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value)) value = new Date(value);
  return value instanceof Date && value.getTime() > 0 ? value.toISOString() : null;
};

export function parseAgyUsage(value) {
  const data = value?.command?.data;
  if (value?.status !== 'SUCCESS' || value?.command?.name !== 'usage' || !Array.isArray(data?.groups)) return [];
  const limits = [];
  for (const group of data.groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      const fraction = bucket?.remaining_fraction;
      if (!safePercent(fraction) || fraction > 1) continue;
      const groupLabel = safeLabel(group.name) ?? 'Antigravity';
      const windowLabel = bucket.window === 'weekly' ? 'Weekly' : bucket.window === '5h' ? '5-hour' :
        safeLabel(bucket.name) ?? 'Quota';
      const label = groupLabel + ' · ' + windowLabel;
      const percent = 100 * (1 - fraction);
      limits.push({ label, usedPercent: Math.round(percent * 10) / 10,
        resetsAt: resetDate(bucket.reset_time) });
      if (limits.length === 24) return limits;
    }
  }
  return limits;
}

export function parseClaudeUsage(value) {
  if (value?.rate_limits_available !== true || !value.rate_limits) return [];
  const windows = value.rate_limits;
  const models = Array.isArray(windows.model_scoped) ? windows.model_scoped.slice(0, 16) : [];
  const rows = [
    ['5-hour', windows.five_hour],
    ['Weekly · all models', windows.seven_day],
    ['Weekly · OAuth apps', windows.seven_day_oauth_apps],
    ...(models.length ? models.map(model => {
      const name = safeLabel(model?.display_name);
      return [name && 'Weekly · ' + name, model];
    }) : [['Weekly · Opus', windows.seven_day_opus], ['Weekly · Sonnet', windows.seven_day_sonnet]]),
  ];
  return rows.flatMap(([label, bucket]) => {
    const usedPercent = safePercent(bucket?.utilization_precise) ? bucket.utilization_precise : bucket?.utilization;
    return label && safePercent(usedPercent)
      ? [{ label, usedPercent, resetsAt: resetDate(bucket.resets_at) }] : [];
  });
}

// Invoked in a separate Node process so the installed SDK runs with the same
// process boundary as the installed adapter. Keep stdin open without yielding
// a model prompt. The control request asks only for the plan usage information.
export async function probeClaudeSdkUsage(adapter, cli) {
  const sdk = createRequire(adapter).resolve('@anthropic-ai/claude-agent-sdk');
  const { query } = await import(pathToFileURL(sdk).href);
  return probeClaudeQueryUsage(query, cli);
}

export async function probeClaudeQueryUsage(query, cli) {
  const controller = new AbortController();
  async function* noPrompts() {
    if (!controller.signal.aborted)
      await new Promise(done => controller.signal.addEventListener('abort', done, { once: true }));
  }
  const session = query({ prompt: noPrompts(), options: {
    cwd: os.homedir(), pathToClaudeCodeExecutable: cli, abortController: controller,
    settingSources: [], tools: [], mcpServers: {}, strictMcpConfig: true, persistSession: false,
    extraArgs: { 'safe-mode': null },
  } });
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const getUsage = session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof getUsage !== 'function') return { supported: false, limits: [] };
    await session.initializationResult();
    const reply = await getUsage.call(session, { skipBehaviors: true });
    return { supported: true, limits: parseClaudeUsage(reply) };
  } finally {
    clearTimeout(timer);
    controller.abort();
    session.close();
  }
}

async function checkClaudeUsage(resolve, execute) {
  try {
    const [node, adapter, cli] = await Promise.all(
      ['node', 'claude-agent-acp', 'claude'].map(name => resolve(name)));
    const code = 'try { const m = await import(process.argv[1]); ' +
      'process.stdout.write(JSON.stringify(await m.probeClaudeSdkUsage(process.argv[2], process.argv[3]))); ' +
      '} catch { process.exitCode = 1; }';
    const { stdout } = await execute(node, ['--input-type=module', '--eval', code, import.meta.url, adapter, cli],
      { ...commandOptions, timeout: 28_000, cwd: os.homedir() });
    const reply = JSON.parse(stdout);
    if (reply.supported === true && Array.isArray(reply.limits) && reply.limits.length)
      return { ok: true, json: { limits: reply.limits, checkedAt: new Date().toISOString(), accountScope: 'desktop-cli' } };
    return { ok: false, error: 'Claude did not return account limits. Run /usage in Claude Code to check the account directly.' };
  } catch {
    return { ok: false, error: 'Could not check Claude usage. Run /usage in Claude Code to check the account directly.' };
  }
}

async function openClaudeTerminal(args, { resolve, launch }) {
  try {
    const [cli, terminal] = await Promise.all([resolve('claude'), resolve('x-terminal-emulator', { trustedSystem: true })]);
    return await new Promise((done) => {
      const child = launch(terminal, ['-e', cli, ...args], {
        cwd: os.homedir(), detached: true, stdio: 'ignore',
      });
      child.once('error', () => done(false));
      child.once('spawn', () => { child.unref(); done(true); });
    });
  } catch {
    return false;
  }
}

function parseMuseUsage(value) {
  const { window, weekly } = value?.allowance ?? {};
  const limits = [];
  for (const [period, label] of [[window, 'Current window'], [weekly, 'Weekly']]) {
    if (!safePercent(period?.usedPercent)) continue;
    const reset = Number.isFinite(period.resetsAtMs) ? new Date(period.resetsAtMs) : null;
    const resetsAt = reset?.getTime() > 0 ? reset.toISOString() : null;
    limits.push({ label, usedPercent: period.usedPercent, ...(resetsAt ? { resetsAt } : {}) });
  }
  return limits;
}

async function checkMuseUsage(resolve, execute) {
  try {
    const cli = await resolve('muse');
    const { stdout } = await execute(cli, ['usage', '--json'], { ...commandOptions, cwd: os.homedir() });
    const limits = parseMuseUsage(JSON.parse(stdout));
    return limits.length ? { ok: true, json: { limits, checkedAt: new Date().toISOString(), accountScope: 'desktop-cli' } } :
      { ok: false, error: 'Muse Code returned no recognizable subscription limits.' };
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr : '';
    if (/sign in|not authenticated|not logged in/i.test(stderr)) {
      return { ok: false, error: 'Sign in to Muse Code, then check again.' };
    }
    if (/(?:unknown|unrecognized) (?:command|subcommand).{0,40}\busage\b/i.test(stderr)) {
      return { ok: false, error: 'Update Muse Code to a version with the usage command, then check again.' };
    }
    return { ok: false, error: 'Could not read usage limits from the Muse Code sign-in on this desktop.' };
  }
}

export function parseGrokUsage(value) {
  // Only surface numbers the vendor CLI itself returned. The daemon-route
  // `--json` shape is not published, so accept the window spellings the CLI
  // family already uses and drop anything unrecognised instead of guessing.
  const source = value && typeof value === 'object' && !Array.isArray(value) ?
    (value.limits ?? value.windows ?? value.plan?.limits ?? value.plan?.windows ??
      value.usage_limit?.limits ?? value.usage_limit?.windows ?? null) : value;
  const entries = [];
  if (Array.isArray(source)) entries.push(...source);
  else if (value && typeof value === 'object' && !Array.isArray(value)) {
    const allowance = value.allowance ?? value.plan?.allowance ?? value.usage_limit?.allowance;
    if (allowance && typeof allowance === 'object' && !Array.isArray(allowance)) {
      for (const [name, bucket] of Object.entries(allowance)) entries.push({ name, ...bucket });
    } else entries.push(value.plan ?? value.usage_limit ?? value);
  }
  const limits = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    let usedPercent = null;
    for (const field of ['usedPercent', 'used_percent', 'used_percentage', 'usedPercentage']) {
      if (safePercent(entry[field])) { usedPercent = entry[field]; break; }
    }
    if (usedPercent === null && safePercent(entry.remaining_fraction) && entry.remaining_fraction <= 1)
      usedPercent = 100 * (1 - entry.remaining_fraction);
    if (usedPercent === null) {
      for (const field of ['remainingPercent', 'remaining_percent', 'remaining_percentage', 'remaining_percentage_precise']) {
        if (safePercent(entry[field])) { usedPercent = 100 - entry[field]; break; }
      }
    }
    if (usedPercent === null && Number.isFinite(entry.used) && Number.isFinite(entry.limit) && entry.limit > 0 &&
        entry.used >= 0) usedPercent = Math.min(100, 100 * entry.used / entry.limit);
    if (!safePercent(usedPercent)) continue;
    const label = safeLabel(entry.label) ?? safeLabel(entry.name) ??
      (entry.window === 'weekly' ? 'Weekly' : entry.window === '5h' ? '5-hour' :
        entry.window === 'monthly' ? 'Monthly' : safeLabel(entry.window)) ?? 'Plan limit';
    limits.push({ label, usedPercent: Math.round(usedPercent * 10) / 10,
      resetsAt: resetDate(entry.resetsAt ?? entry.resets_at ?? entry.reset_time ?? entry.resetAt ?? entry.resetsAtMs) });
    if (limits.length === 24) break;
  }
  return limits;
}

async function checkGrokUsage(resolve, execute) {
  try {
    const cli = await resolve('grok');
    const { stdout } = await execute(cli, ['usage', '--json'], { ...commandOptions, cwd: os.homedir() });
    if (/usage limits are managed by your team/i.test(stdout))
      return { ok: false, error: 'Usage limits are managed by your team.' };
    const limits = parseGrokUsage(JSON.parse(stdout));
    return limits.length ? { ok: true, json: { limits, checkedAt: new Date().toISOString(), accountScope: 'desktop-cli' } } :
      { ok: false, error: 'Grok Build returned no recognizable plan limits.' };
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr : '';
    const stdout = typeof error?.stdout === 'string' ? error.stdout : '';
    if (/usage limits are managed by your team/i.test(stderr) || /usage limits are managed by your team/i.test(stdout))
      return { ok: false, error: 'Usage limits are managed by your team.' };
    if (/can't show your plan's usage here yet|run \/usage inside grok/i.test(stderr))
      return { ok: false, error: 'Grok Build plan limits are not available from the desktop CLI here. Run /usage inside Grok Build to see plan usage.' };
    if (/not signed in|not logged in|sign in|not authenticated|authentication required/i.test(stderr))
      return { ok: false, error: 'Sign in to Grok Build with grok login, then check again.' };
    if (/background service can't report usage yet|background service.*usage/i.test(stderr))
      return { ok: false, error: 'Update Grok Build so its background service can report usage, then check again.' };
    if (/(?:unknown|unrecognized) (?:command|subcommand).{0,40}\busage\b|unexpected argument.{0,40}\busage\b/i.test(stderr))
      return { ok: false, error: 'Update Grok Build to a version with the usage command, then check again.' };
    return { ok: false, error: 'Could not read usage limits from the Grok Build sign-in on this desktop.' };
  }
}

export async function checkProviderUsage(kind, { resolve = resolveSystemExecutable, execute = run } = {}) {
  if (kind === 'claude-code') return checkClaudeUsage(resolve, execute);
  if (kind === 'muse') return checkMuseUsage(resolve, execute);
  if (kind === 'grok-build') return checkGrokUsage(resolve, execute);
  if (kind !== 'agy') return { ok: false, error: 'Usage limits are unavailable for this agent.' };
  try {
    const cli = await resolve('agy');
    const { stdout } = await execute(cli, ['usage', '--json'], {
      ...commandOptions,
      cwd: os.homedir(),
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    const limits = parseAgyUsage(JSON.parse(stdout));
    return limits.length ? { ok: true, json: { limits, checkedAt: new Date().toISOString(), accountScope: 'desktop-cli' } } :
      { ok: false, error: 'The Antigravity CLI returned no recognizable account limits.' };
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr : '';
    if (/sign in|not authenticated|eligibility check failed|verify your account/i.test(stderr)) {
      return { ok: false, error: 'Open Antigravity CLI to sign in or complete Google account verification, then check again.' };
    }
    if (/(?:unexpected argument|unknown (?:command|subcommand)).{0,40}\busage\b/i.test(stderr)) {
      return { ok: false, error: 'Update Antigravity CLI to a version with the usage command, then check again.' };
    }
    return { ok: false, error: 'Could not read usage limits from the Antigravity CLI sign-in on this desktop.' };
  }
}

export async function openClaudeSignIn({ resolve = resolveSystemExecutable, launch = spawn } = {}) {
  const opened = await openClaudeTerminal(['auth', 'login'], { resolve, launch });
  return opened ? { ok: true, json: { opened: true } } :
    { ok: false, error: 'Could not open a terminal. Run claude auth login.' };
}

export async function checkClaudeSignIn({ resolve = resolveSystemExecutable, execute = run } = {}) {
  try {
    const cli = await resolve('claude');
    let stdout;
    try { ({ stdout } = await execute(cli, ['auth', 'status', '--json'], commandOptions)); }
    catch (error) {
      if (error?.code !== 1 || typeof error.stdout !== 'string') throw error;
      stdout = error.stdout;
    }
    const result = JSON.parse(stdout);
    if (typeof result.loggedIn !== 'boolean') throw Error('INVALID_SIGN_IN_STATUS');
    return { ok: true, json: { loggedIn: result.loggedIn,
      loginExpiresAt: result.authMethod === 'claude.ai' ? resetDate(result.loginExpiresAt) : null } };
  } catch {
    return { ok: false, error: 'Could not check Claude Code sign-in.' };
  }
}

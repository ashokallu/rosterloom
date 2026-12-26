import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveSystemExecutable, resolveSystemTerminal } from './host-system-runtime.mjs';
import { MCODE_CREDENTIAL_ERRORS, readMcodeCredential } from './host-mcode-credential.mjs';
import { mcodeInstallPaths } from './host-mcode-runtime.mjs';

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

// Overrides that change what a script terminal and its helpers load. The display,
// session bus, HOME and PATH stay, so the CLI signs in as it normally does.
const INTERPRETER_OVERRIDE = /^(?:LD_|PYTHON|PERL|RUBY|BASH_FUNC_|(?:BASH_ENV|ENV|SHELLOPTS|BASHOPTS|NODE_OPTIONS|NODE_PATH|GI_TYPELIB_PATH)$)/;
const terminalEnv = (env) => ({
  ...Object.fromEntries(Object.entries(env).filter(([name]) => !INTERPRETER_OVERRIDE.test(name))),
  PYTHONNOUSERSITE: '1',
});

// Resolves true when the launch request was taken. It cannot observe the
// terminal window, the browser or the sign-in.
async function openClaudeTerminal(args, { cli, terminal, env, launch }) {
  try {
    return await new Promise((done) => {
      const child = launch(terminal.file, [...terminal.commandArgs, cli, ...args], {
        cwd: os.homedir(), detached: true, stdio: 'ignore', env: terminalEnv(env),
      });
      let launchCheck, settled = false;
      function finish(requested) {
        if (settled) return;
        settled = true;
        clearTimeout(launchCheck);
        child.unref();
        done(requested);
      }
      child.on('error', () => finish(false));
      child.once('exit', (code) => finish(code === 0));
      child.once('spawn', () => { if (!settled) launchCheck = setTimeout(() => finish(true), 300); });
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
  // Only surface numbers the vendor CLI itself returned. The daemon route
  // prints one period: {status, plan, period, usedPercent, resetsAt}. Here
  // `plan` is the plan's name, not a container for limits.
  if (typeof value?.status === 'string') {
    if (value.status !== 'ok') return [];
    if (safePercent(value.usedPercent)) {
      const label = value.period === 'weekly' ? 'Weekly' : value.period === 'monthly' ? 'Monthly' : 'Plan limit';
      return [{ label, usedPercent: Math.round(value.usedPercent * 10) / 10, resetsAt: resetDate(value.resetsAt) }];
    }
    // A status-only payload can still carry limits, windows, or an allowance.
  }
  // Older window spellings. Anything unrecognised is dropped, never guessed.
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

function grokPeriodTimestamp(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  // Date parsing can normalize impossible calendar days.
  const day = value.slice(0, 10);
  return resetDate(day + 'T00:00:00Z')?.slice(0, 10) === day ? resetDate(value) : null;
}

// The `x.ai/billing` reply that Grok's own /usage view reads.
function parseGrokBilling(reply) {
  const config = reply?.config;
  const period = config?.currentPeriod;
  let usedPercent = config?.creditUsagePercent;
  const budget = config?.monthlyLimit?.val;
  // proto3 JSON omits a zero cent value, so an empty `used` object is $0.
  const spent = config?.used ? config.used.val ?? 0 : null;
  const legacy = !safePercent(usedPercent) && Number.isFinite(budget) && budget > 0 &&
    Number.isFinite(spent) && spent >= 0;
  if (legacy) usedPercent = Math.min(100, 100 * spent / budget);
  if (!safePercent(usedPercent)) {
    // Grok Build 1.0.116 omits a zero percentage in its complete unified weekly reply.
    if (config?.isUnifiedBillingUser !== true || Object.hasOwn(config, 'creditUsagePercent') ||
        typeof period?.type !== 'string' || !/WEEKLY$/.test(period.type) ||
        typeof config.billingPeriodStart !== 'string' || typeof config.billingPeriodEnd !== 'string' ||
        ![config.onDemandCap, config.onDemandUsed, config.prepaidBalance].every(amount => Number.isFinite(amount?.val))) return [];
    const start = grokPeriodTimestamp(period.start);
    const end = grokPeriodTimestamp(period.end);
    return start && end && start < end ? [{ label: 'Weekly', usedPercent: 0, resetsAt: end }] : [];
  }
  const type = String(period?.type ?? '');
  const label = /WEEKLY$/.test(type) ? 'Weekly' : /MONTHLY$/.test(type) || legacy ? 'Monthly' : 'Plan limit';
  return [{ label, usedPercent: Math.round(usedPercent * 10) / 10,
    resetsAt: resetDate(period?.end ?? config.billingPeriodEnd) }];
}

// Asks the installed CLI for billing over its ACP stdio agent: initialize and
// one extension request. It opens no session and sends no prompt, and the CLI
// keeps custody of the sign-in.
function readGrokBilling(cli, { launch, env, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const child = launch(cli, ['agent', '--no-leader', 'stdio'],
      { cwd: os.homedir(), env, stdio: ['pipe', 'pipe', 'ignore'] });
    let buffered = '', received = 0, settled = false, timer = null, billingRequested = false;
    const finish = (error, reply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      if (error) reject(error); else resolve(reply);
    };
    // A synchronous write failure must still settle, or the timer and the
    // child stay alive.
    const send = (id, method, params) => {
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch {
        finish(Error('grok-billing-closed'));
      }
    };
    child.on('error', () => finish(Error('grok-billing-launch')));
    child.on('close', () => finish(Error('grok-billing-closed')));
    child.stdin.on('error', () => finish(Error('grok-billing-closed')));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      received += chunk.length;
      if (received > 8 * outputLimit) return finish(Error('grok-billing-output'));
      const lines = (buffered + chunk).split('\n');
      buffered = lines.pop();
      for (const line of lines) {
        if (settled) return;
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        // Notices and agent-side requests carry a method; replies do not.
        if (!frame || frame.method !== undefined || (frame.id !== 1 && frame.id !== 2)) continue;
        if (frame.error) return finish(Object.assign(Error('grok-billing-refused'), { rpc: frame.error }));
        if (frame.id === 1) {
          // A repeated initialize reply must not request billing twice.
          if (billingRequested) continue;
          billingRequested = true;
          send(2, '_x.ai/billing', {});
        }
        else finish(null, frame.result?.config === undefined && frame.result?.result ? frame.result.result : frame.result);
      }
    });
    timer = setTimeout(() => finish(Error('grok-billing-timeout')), timeoutMs);
    send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  });
}

const GROK_USAGE_UNAVAILABLE = 'Grok Build plan limits are not available from the desktop CLI here. Run /usage inside Grok Build to see plan usage.';
const GROK_SIGN_IN = 'Sign in to Grok Build with grok login, then check again.';

async function checkGrokBillingUsage(cli, options) {
  try {
    const reply = await readGrokBilling(cli, options);
    const limits = parseGrokBilling(reply);
    if (!limits.length) return { ok: false, error: 'Grok Build reported no usage percentage. Run /usage inside Grok Build to see plan usage.' };
    const plan = safeLabel(reply.subscription_tier ?? reply.subscriptionTier);
    return { ok: true, json: { limits, ...(plan ? { account: { plan } } : {}),
      checkedAt: new Date().toISOString(), accountScope: 'desktop-cli' } };
  } catch (error) {
    // Vendor error text can name the account, so it is classified and dropped.
    const detail = error?.rpc ? JSON.stringify(error.rpc) : '';
    return { ok: false, error: /authentication required|requires auth|grok login/i.test(detail) ? GROK_SIGN_IN : GROK_USAGE_UNAVAILABLE };
  }
}

async function checkGrokUsage(resolve, execute, launch) {
  let cli;
  const env = { ...process.env, GROK_DISABLE_AUTOUPDATER: '1' };
  try {
    cli = await resolve('grok');
    const { stdout } = await execute(cli, ['usage', '--json'], { ...commandOptions, cwd: os.homedir(), env });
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
    // The CLI's shell route refuses this command without reading the account,
    // and only a resolved CLI can answer the agent route.
    const shellRefusal = /can't show your plan's usage here yet|run \/usage inside grok/i;
    if (cli && (shellRefusal.test(stderr) || shellRefusal.test(stdout)))
      return checkGrokBillingUsage(cli, { launch, env });
    if (/not signed in|not logged in|sign in|not authenticated|authentication required/i.test(stderr))
      return { ok: false, error: GROK_SIGN_IN };
    if (/background service can't report usage yet|background service.*usage/i.test(stderr))
      return { ok: false, error: 'Update Grok Build so its background service can report usage, then check again.' };
    if (/(?:unknown|unrecognized) (?:command|subcommand).{0,40}\busage\b|unexpected argument.{0,40}\busage\b/i.test(stderr))
      return { ok: false, error: 'Update Grok Build to a version with the usage command, then check again.' };
    return { ok: false, error: 'Could not read usage limits from the Grok Build sign-in on this desktop.' };
  }
}

// MiniMax Code's published account client uses the global signed-in account's
// personal workspace group to query Token Plan quota. This is account data,
// so there is no ACP session, model prompt, or credential renewal here.
const mcodeHash = (value) => createHash('md5').update(value).digest('hex');

function mcodeAccountRequest(pathname, key, userId, payload) {
  const url = new URL(pathname, 'https://agent.minimax.io');
  const now = Date.now();
  const timestamp = String(Math.floor(now / 1000));
  url.search = new URLSearchParams({ device_platform: 'mcode', biz_id: '3', app_id: '3001',
    version_code: '22201', unix: String(now), timezone_offset: String(-60 * new Date(now).getTimezoneOffset()),
    sys_language: 'en', lang: 'en', device_id: '0', os_name: process.platform, browser_name: 'mcode',
    user_id: userId, client: 'mcode' }).toString();
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  // Public client attribution constants from MiniMax's account protocol.
  return [url, { method: body === undefined ? 'GET' : 'POST', body, headers: {
    Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'MiniMaxCode',
    Authorization: `Bearer ${key}`,
    yy: mcodeHash(`${encodeURIComponent(url.pathname + url.search)}_${body ?? '{}'}${mcodeHash(String(now))}ooui`),
    'x-timestamp': timestamp, 'x-signature': mcodeHash(`${timestamp}I*7Cf%WZ#S&%1RlZJ&C2${body ?? ''}`),
  } }];
}

async function readMcodeAccountResponse(request, url, options, signal) {
  const response = await request(url, { ...options, signal, redirect: 'error' });
  if (response.status === 401 || response.status === 403) throw Error('mcode-sign-in');
  if (!response.ok || !response.body) throw Error('mcode-usage-unavailable');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > outputLimit) throw Error('mcode-usage-unavailable');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (value?.statusInfo?.code === 1_000_048) throw Error('mcode-sign-in');
  if (!value || (value.statusInfo?.code ?? 0) !== 0 || (value.base_resp?.status_code ?? 0) !== 0)
    throw Error('mcode-usage-unavailable');
  return value;
}

// MiniMax Code reports every Token Plan timestamp as epoch milliseconds (its /usage view subtracts them from
// Date.now() directly). Accept only that shape: a missing or malformed value stays unknown rather than being
// guessed from a window length or reinterpreted as seconds. The 2020-2100 range excludes epoch seconds and
// microseconds while still accepting a reset or expiry that has already passed.
const MCODE_EPOCH_MS_MIN = Date.UTC(2020, 0, 1);
const MCODE_EPOCH_MS_MAX = Date.UTC(2100, 0, 1);
const mcodeEpochMs = (value) => Number.isInteger(value) && value >= MCODE_EPOCH_MS_MIN && value < MCODE_EPOCH_MS_MAX
  ? new Date(value).toISOString() : null;
// Commas are accepted only as thousands separators, so a malformed amount stays unknown.
const mcodeCredits = (value) => {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  return /^(?:\d{1,15}|\d{1,3}(?:,\d{3}){1,4})(?:\.\d{1,6})?$/.test(text) ? text.replaceAll(',', '') : null;
};
const mcodeField = (value, key) => value?.[key] ?? value?.data?.[key];

// Plan identity, expiry and remaining credits as MiniMax Code's /usage view reads them: the personal workspace
// entry and the membership response share this shape, with fields at the top level or under `data`.
export function parseMcodeMembership(value) {
  if (!value || typeof value !== 'object') return {};
  const tier = mcodeField(value, 'token_plan_tier');
  const summary = mcodeField(value, 'op_credit_summary');
  const rawCredits = summary?.total_remaining_amount ?? mcodeField(value, 'opcredit_balance');
  const credits = mcodeCredits(rawCredits);
  const hasPlan = mcodeField(value, 'has_token_plan');
  const plan = safeLabel(typeof tier === 'string' ? tier.trim() : null);
  const expiresAt = mcodeEpochMs(mcodeField(value, 'token_plan_expires_at'));
  return {
    ...(typeof hasPlan === 'boolean' ? { hasPlan } : {}),
    ...(plan ? { plan } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(credits ? { credits } : {}),
  };
}

function parseMcodeUsage(value) {
  const allowance = Array.isArray(value.model_remains) ? value.model_remains[0] : null;
  if (!allowance) return [];
  return [['interval', '5-hour', 'end_time'], ['weekly', 'Weekly', 'weekly_end_time']].flatMap(([window, label, reset]) => {
    const field = `current_${window}`;
    if (allowance[`${field}_status`] === 3) return [];
    const direct = allowance[`${field}_remaining_percent`];
    const count = allowance[`${field}_usage_count`];
    const total = allowance[`${field}_total_count`];
    // MiniMax's legacy usage_count denotes remaining allowance.
    const remaining = safePercent(direct) ? direct : Number.isFinite(count) && Number.isFinite(total) && total > 0
      ? 100 * count / total : null;
    return safePercent(remaining) ? [{ label, usedPercent: 100 - remaining, resetsAt: mcodeEpochMs(allowance[reset]) }] : [];
  });
}

async function checkMcodeUsage(request, readCredential) {
  try {
    const { key } = await readCredential();
    const signal = AbortSignal.timeout(10_000);
    const query = (url, options, deadline = signal) => readMcodeAccountResponse(request, url, options, deadline);
    const identity = await query(...mcodeAccountRequest('/v1/api/user/info', key, '0'));
    const user = identity.data?.userInfo ?? identity.data?.user_info ?? identity.userInfo ?? identity.user_info;
    const userId = user?.realUserID ?? user?.real_user_id;
    if (typeof userId !== 'string' || !userId.trim()) throw Error('mcode-usage-unavailable');
    const account = await query(...mcodeAccountRequest('/matrix/api/v1/user/get_user_extra_info', key, userId, {}));
    const workspaces = account.workspaces ?? account.data?.workspaces;
    const personal = Array.isArray(workspaces) ? workspaces.find(workspace => workspace?.workspace_type === 0) : null;
    const group = personal?.op_group_id ?? personal?.data?.op_group_id;
    if (typeof group !== 'string' || !/^[\w-]{1,128}$/.test(group))
      return { ok: false, error: 'Could not verify the personal MiniMax Code Token Plan for this sign-in.' };
    // Plan, expiry and credits ride on the personal workspace entry; MiniMax Code then overlays the membership
    // response for that workspace. A membership failure only leaves those fields unknown, as in the CLI. It runs
    // beside the quota request on its own shorter deadline, so a stalled lookup cannot use up the quota's time.
    let membership = parseMcodeMembership(personal);
    let overlayPending = null;
    const workspaceId = personal?.workspace_id ?? personal?.data?.workspace_id;
    if (typeof workspaceId === 'number' && Number.isFinite(workspaceId) && workspaceId >= 0 ||
        typeof workspaceId === 'string' && /^[\w-]{1,128}$/.test(workspaceId)) {
      overlayPending = query(
        ...mcodeAccountRequest('/matrix/api/v1/commerce/get_membership_info', key, userId, { workspace_id: workspaceId }),
        AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      ).then(parseMcodeMembership, () => null); // keep the workspace entry's fields
    }
    // The CLI scopes the quota request to the Agent business on its own device platform.
    const allowance = await query('https://platform.minimax.io/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}`, 'X-Group-Id': group },
    });
    const overlay = await overlayPending;
    if (overlay) membership = { ...membership, ...overlay,
      ...(membership.hasPlan === true || overlay.hasPlan === true ? { hasPlan: true } : {}) };
    const limits = parseMcodeUsage(allowance);
    if (!limits.length) return { ok: false, error: membership.hasPlan === false
      ? 'This MiniMax Code account has no Token Plan subscription.' : 'MiniMax Code returned no metered Token Plan limits.' };
    // Each value is a separate unknown: null means the provider did not report it, never an estimate.
    const { plan = null, expiresAt = null, credits = null } = membership;
    return { ok: true, json: { limits, account: { plan, expiresAt, credits },
      checkedAt: new Date().toISOString(), accountScope: 'desktop-cli' } };
  } catch (error) {
    if (error?.code === MCODE_CREDENTIAL_ERRORS.expired)
      return { ok: false, error: 'Refresh the MiniMax Code session, then check again.' };
    if (error?.code === 'ENOENT' || error?.code === MCODE_CREDENTIAL_ERRORS.unavailable || error?.message === 'mcode-sign-in')
      return { ok: false, error: 'Sign in to MiniMax Code with a global account, then check again.' };
    return { ok: false, error: 'Could not read usage limits from the MiniMax Code sign-in on this desktop.' };
  }
}

export async function checkProviderUsage(kind, { resolve = resolveSystemExecutable, execute = run, request = fetch,
  launch = spawn,
  readMcodeDesktopCredential = () => readMcodeCredential(mcodeInstallPaths()) } = {}) {
  if (kind === 'claude-code') return checkClaudeUsage(resolve, execute);
  if (kind === 'muse') return checkMuseUsage(resolve, execute);
  if (kind === 'grok-build') return checkGrokUsage(resolve, execute, launch);
  if (kind === 'mcode') return checkMcodeUsage(request, readMcodeDesktopCredential);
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

export async function openClaudeSignIn({ resolve = resolveSystemExecutable,
  resolveTerminal = resolveSystemTerminal, launch = spawn, env = process.env } = {}) {
  const manual = (reason) => ({ ok: false, error: `${reason} Run claude auth login in a terminal.` });
  let cli, terminal;
  try { cli = await resolve('claude'); } catch { return manual('Claude Code was not found.'); }
  try { terminal = await resolveTerminal(); } catch { return manual('No supported system terminal was found.'); }
  return await openClaudeTerminal(['auth', 'login'], { cli, terminal, env, launch }) ?
    { ok: true, json: { opened: true } } : manual('Could not open a terminal.');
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

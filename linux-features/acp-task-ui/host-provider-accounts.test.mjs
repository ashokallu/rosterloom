import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { checkClaudeSignIn, checkProviderUsage, openClaudeSignIn, parseGrokUsage } from './host-provider-accounts.mjs';
import { isTrustedSystemExecutable, resolveSystemTerminal } from './host-system-runtime.mjs';

test('MiniMax Code reads the current sign-in’s personal quota without launching an agent', async () => {
  const calls = [];
  const accountToken = 'fixture-account-token';
  const result = await checkProviderUsage('mcode', {
    readMcodeDesktopCredential: async () => ({ key: accountToken }),
    execute: () => assert.fail('usage should not launch a CLI'),
    request: async (url, options) => {
      const target = new URL(url);
      calls.push(target.pathname);
      assert.equal(options.headers.Authorization, `Bearer ${accountToken}`);
      assert.equal(options.redirect, 'error');
      if (target.pathname.endsWith('/user/info')) {
        assert.equal(target.origin, 'https://agent.minimax.io');
        return Response.json({ data: { user_info: { real_user_id: 'personal-account' } } });
      }
      if (target.pathname.endsWith('/get_user_extra_info')) {
        assert.equal(target.origin, 'https://agent.minimax.io');
        assert.equal(options.method, 'POST');
        assert.equal(target.searchParams.get('user_id'), 'personal-account');
        return Response.json({ data: { workspaces: [ { workspace_type: 1, op_group_id: 'team', token_plan_tier: 'Team' },
          { workspace_type: 0, op_group_id: 'personal', workspace_id: 'workspace-1', has_token_plan: true,
            token_plan_tier: 'Plus' } ] } });
      }
      if (target.pathname.endsWith('/get_membership_info')) {
        assert.equal(options.method, 'POST');
        assert.deepEqual(JSON.parse(options.body), { workspace_id: 'workspace-1' });
        return Response.json({ data: { has_token_plan: true, token_plan_expires_at: 1798761600000,
          op_credit_summary: { total_remaining_amount: '1,234.50' } } });
      }
      assert.equal(target.origin, 'https://platform.minimax.io');
      assert.equal(target.searchParams.get('business'), 'Agent');
      assert.equal(options.headers['X-Group-Id'], 'personal');
      return Response.json({ base_resp: { status_code: 0 }, model_remains: [{
        current_interval_remaining_percent: 86, end_time: 1796947200000,
        current_weekly_usage_count: 75, current_weekly_total_count: 100, weekly_end_time: 1797552000000,
      }] });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['/v1/api/user/info', '/matrix/api/v1/user/get_user_extra_info',
    '/matrix/api/v1/commerce/get_membership_info', '/v1/api/openplatform/coding_plan/remains']);
  // The renderer reads `resetsAt`; both windows keep their own provider-reported reset.
  assert.deepEqual(result.json.limits, [
    { label: '5-hour', usedPercent: 14, resetsAt: new Date(1796947200000).toISOString() },
    { label: 'Weekly', usedPercent: 25, resetsAt: new Date(1797552000000).toISOString() },
  ]);
  assert.deepEqual(result.json.account, { plan: 'Plus', expiresAt: new Date(1798761600000).toISOString(), credits: '1234.50' });
});

test('MiniMax Code keeps unreported or malformed reset and account fields as separate unknowns', async () => {
  const run = (workspace, remains, membership = () => { throw Error('membership unavailable'); }) => checkProviderUsage('mcode', {
    readMcodeDesktopCredential: async () => ({ key: 'fixture-account-token' }),
    request: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/user/info')) return Response.json({ data: { user_info: { real_user_id: 'personal-account' } } });
      if (path.endsWith('/get_user_extra_info')) return Response.json({ data: { workspaces: [workspace] } });
      if (path.endsWith('/get_membership_info')) return membership();
      return Response.json({ base_resp: { status_code: 0 }, model_remains: [remains] });
    },
  });
  const personal = { workspace_type: 0, op_group_id: 'personal', workspace_id: 7 };
  // Interval reset is absent, weekly reset is not epoch milliseconds, and the plan name looks like an identifier.
  const unknown = await run({ ...personal, token_plan_tier: '0123456789abcdef0123456789abcdef', token_plan_expires_at: 'soon',
    opcredit_balance: 'a lot' }, { current_interval_remaining_percent: 100, current_weekly_remaining_percent: 40,
    weekly_end_time: '2026-12-31' });
  assert.equal(unknown.ok, true);
  assert.deepEqual(unknown.json.limits, [
    { label: '5-hour', usedPercent: 0, resetsAt: null },
    { label: 'Weekly', usedPercent: 60, resetsAt: null },
  ]);
  assert.deepEqual(unknown.json.account, { plan: null, expiresAt: null, credits: null });
  // A workspace entry alone can supply plan identity; reported numeric credits are kept and an unlimited window is omitted.
  const partial = await run({ ...personal, token_plan_tier: 'Max', opcredit_balance: 250 },
    { current_interval_status: 3, current_weekly_remaining_percent: 40, weekly_end_time: 1797552000000 });
  assert.deepEqual(partial.json.limits, [{ label: 'Weekly', usedPercent: 60, resetsAt: new Date(1797552000000).toISOString() }]);
  assert.deepEqual(partial.json.account, { plan: 'Max', expiresAt: null, credits: '250' });
  // Epoch seconds, fractions and microseconds are not milliseconds; a reset that has already passed still is.
  const past = Date.UTC(2026, 0, 2);
  for (const [stamp, parsed] of [[1798761600, null], [0.5, null], [past + 0.5, null], [past * 1000, null],
    [18_000_000, null], [undefined, null], [null, null],
    [0, null], [-past, null], [String(past), null], [Date.UTC(2100, 0, 1), null], [past, new Date(past).toISOString()]]) {
    const result = await run({ ...personal, token_plan_expires_at: stamp },
      { current_interval_remaining_percent: 50, end_time: stamp });
    assert.equal(result.json.limits[0].resetsAt, parsed);
    assert.equal(result.json.account.expiresAt, parsed);
  }
  // Commas count only as thousands separators.
  for (const [amount, parsed] of [['12,34', null], ['1,2345', null], [',123', null], ['1234,567', null],
    ['-5', null], ['1,234,567.25', '1234567.25'], ['123456789012345', '123456789012345']]) {
    const result = await run({ ...personal, opcredit_balance: amount }, { current_interval_remaining_percent: 50 });
    assert.equal(result.json.account.credits, parsed);
  }
  // An account without a Token Plan reports that, not a generic outage.
  const none = await run({ ...personal, has_token_plan: false }, {});
  assert.deepEqual(none, { ok: false, error: 'This MiniMax Code account has no Token Plan subscription.' });
});

test('MiniMax Code membership answers never cost the quota or a known workspace value', async () => {
  const run = async (workspace, membership, remains = { current_interval_remaining_percent: 86 }) => {
    let lookups = 0;
    const result = await checkProviderUsage('mcode', {
      readMcodeDesktopCredential: async () => ({ key: 'fixture-account-token' }),
      request: async (url) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/user/info')) return Response.json({ data: { user_info: { real_user_id: 'personal-account' } } });
        if (path.endsWith('/get_user_extra_info')) return Response.json({ data: { workspaces: [
          { workspace_type: 0, op_group_id: 'personal', token_plan_tier: 'Plus', ...workspace }] } });
        if (path.endsWith('/get_membership_info')) { lookups++; return membership(); }
        return Response.json({ base_resp: { status_code: 0 }, model_remains: [remains] });
      },
    });
    return { result, lookups };
  };
  const plus = { plan: 'Plus', expiresAt: null, credits: null };
  for (const [name, membership] of [
    ['an HTTP error', () => new Response('', { status: 500 })],
    ['a provider error', () => Response.json({ base_resp: { status_code: 1 } })],
    ['an expired sign-in', () => Response.json({ statusInfo: { code: 1_000_048 } })],
    ['a body that is not JSON', () => new Response('<html>')],
    ['no data', () => Response.json({ data: null })],
    ['fields that do not validate', () => Response.json({ data: { token_plan_tier: 7, token_plan_expires_at: 1, opcredit_balance: '1,2' } })],
  ]) {
    const { result, lookups } = await run({ workspace_id: 7 }, membership);
    assert.equal(lookups, 1, name);
    assert.equal(result.ok, true, name);
    assert.equal(result.json.limits[0].usedPercent, 14, name);
    assert.deepEqual(result.json.account, plus, name);
  }
  // Only a usable workspace identifier is looked up.
  for (const workspace_id of [undefined, null, -1, '', '../other', { id: 7 }]) {
    const { result, lookups } = await run({ workspace_id }, () => assert.fail('no lookup expected'));
    assert.equal(lookups, 0);
    assert.deepEqual(result.json.account, plus);
  }
  // A lookup that answers after the quota still supplies its fields, including the missing-plan explanation.
  const late = data => () => new Promise(resolve => setTimeout(resolve, 20, Response.json({ data })));
  const answered = await run({ workspace_id: 0 }, late({ token_plan_tier: 'Max', opcredit_balance: '1,000' }));
  assert.deepEqual(answered.result.json.account, { plan: 'Max', expiresAt: null, credits: '1000' });
  const none = await run({ workspace_id: 7 }, late({ has_token_plan: false }), {});
  assert.match(none.result.error, /no Token Plan subscription/);
  // Either source can confirm a plan, so a contradicting lookup does not deny it.
  const confirmed = await run({ workspace_id: 7, has_token_plan: true }, late({ has_token_plan: false }), {});
  assert.match(confirmed.result.error, /no metered Token Plan limits/);
});

test('MiniMax Code still reads quota when the optional membership lookup stalls', async (t) => {
  // Real deadlines scaled down 100 times.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms / 100));
  let membershipAborted = false;
  const result = await checkProviderUsage('mcode', {
    readMcodeDesktopCredential: async () => ({ key: 'fixture-account-token' }),
    request: async (url, { signal }) => {
      const path = new URL(url).pathname;
      signal.throwIfAborted();
      if (path.endsWith('/user/info')) return Response.json({ data: { user_info: { real_user_id: 'personal-account' } } });
      if (path.endsWith('/get_user_extra_info')) return Response.json({ data: { workspaces: [
        { workspace_type: 0, op_group_id: 'personal', workspace_id: 7, token_plan_tier: 'Plus' }] } });
      if (path.endsWith('/get_membership_info')) return new Promise((resolve, reject) => {
        // Holds the event loop open, since timeout signals alone do not.
        const hold = setTimeout(resolve, 5_000);
        signal.addEventListener('abort', () => { membershipAborted = true; clearTimeout(hold); reject(signal.reason); });
      });
      return Response.json({ base_resp: { status_code: 0 }, model_remains: [{ current_interval_remaining_percent: 86 }] });
    },
  });
  assert.equal(membershipAborted, true);
  assert.equal(result.ok, true);
  assert.equal(result.json.limits[0].usedPercent, 14);
  assert.deepEqual(result.json.account, { plan: 'Plus', expiresAt: null, credits: null });
});

test('MiniMax Code handles stale credentials and masks provider diagnostics', async () => {
  const result = await checkProviderUsage('mcode', {
    readMcodeDesktopCredential: async () => ({ key: 'fixture-account-token' }),
    request: async () => { throw Error('unexpected provider detail'); },
  });
  assert.deepEqual(result, { ok: false, error: 'Could not read usage limits from the MiniMax Code sign-in on this desktop.' });
  const expired = await checkProviderUsage('mcode', {
    readMcodeDesktopCredential: async () => { throw Object.assign(Error(), { code: 'MCODE_AUTH_EXPIRED_REFRESH_NEEDED' }); },
    request: async () => assert.fail('an expired credential should not be sent'),
  });
  assert.equal(expired.ok, false);
  assert.match(expired.error, /Refresh the MiniMax Code session/);
});

test('Antigravity uses the explicit quota command and returns only safe limit fields', async () => {
  const result = await checkProviderUsage('agy', {
    resolve: async (name) => `/opt/local/${name}`,
    execute: async (file, args, options) => {
      assert.equal(file, '/opt/local/agy');
      assert.deepEqual(args, ['usage', '--json']);
      assert.equal(options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
      return { stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [
        { window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-07T02:00:00Z', privateData: 'ignored' },
        { window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        { name: 'Invalid', remaining_fraction: -1 },
      ] }] } } }) };
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.json.limits, [
    { label: 'Gemini · Weekly', usedPercent: 25, resetsAt: '2026-12-07T02:00:00.000Z' },
    { label: 'Gemini · 5-hour', usedPercent: 0, resetsAt: null },
  ]);
});

test('Antigravity usage returns signed-out and unsupported states without copying CLI diagnostics', async () => {
  const resolve = async () => '/opt/local/agy';
  for (const [stderr, message] of [
    ['Eligibility check failed: verify your account', /complete Google account verification/],
    ['unexpected argument "usage"', /Update Antigravity CLI/],
  ]) {
    const result = await checkProviderUsage('agy', {
      resolve,
      execute: async () => { throw Object.assign(new Error('probe failed'), { stderr }); },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, message);
  }
});

test('Claude usage returns machine-readable desktop-account limits without opening a terminal', async () => {
  const result = await checkProviderUsage('claude-code', {
    resolve: async (name) => `/opt/local/${name}`,
    execute: async (file, args) => {
      assert.equal(file, '/opt/local/node');
      assert.deepEqual(args.slice(-2), ['/opt/local/claude-agent-acp', '/opt/local/claude']);
      return { stdout: JSON.stringify({ supported: true, limits: [{ label: '5-hour', usedPercent: 70, resetsAt: null }] }) };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.json.accountScope, 'desktop-cli');
  assert.deepEqual(result.json.limits, [{ label: '5-hour', usedPercent: 70, resetsAt: null }]);
});

test('Claude usage sends only the SDK control request and closes without a model prompt', async () => {
  const { probeClaudeQueryUsage } = await import('./host-provider-accounts.mjs');
  let stream, initialized = false, closed = false;
  const result = await probeClaudeQueryUsage(({ prompt, options }) => {
    stream = prompt.next();
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.mcpServers, {});
    assert.equal(options.persistSession, false);
    return {
      initializationResult: async () => { initialized = true; },
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (args) => {
        assert.equal(initialized, true);
        assert.deepEqual(args, { skipBehaviors: true });
        return { rate_limits_available: true, rate_limits: {
          five_hour: { utilization: 70, resets_at: null },
          model_scoped: [
            { display_name: 'Sonnet', utilization: 33, resets_at: '2026-12-07T02:00:00Z' },
            { display_name: 'invalid@example.test', utilization: 12 },
          ],
        } };
      },
      close: () => { closed = true; },
    };
  }, '/opt/local/claude');
  assert.equal(closed, true);
  assert.equal((await stream).done, true);
  assert.deepEqual(result.limits, [
    { label: '5-hour', usedPercent: 70, resetsAt: null },
    { label: 'Weekly · Sonnet', usedPercent: 33, resetsAt: '2026-12-07T02:00:00.000Z' },
  ]);
});

test('Claude sign-in status exposes only the vendor login deadline and owner sign-in uses the native command', async () => {
  const resolve = async (name) => `/opt/local/${name}`;
  const status = await checkClaudeSignIn({ resolve, execute: async () => ({ stdout: JSON.stringify({
    loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2026-12-31T00:00:00Z', privateData: 'ignored',
  }) }) });
  assert.deepEqual(status, { ok: true, json: { loggedIn: true, loginExpiresAt: '2026-12-31T00:00:00.000Z' } });
  const resolveTerminal = async () => ({ file: '/usr/bin/xterm', commandArgs: ['-e'] });
  const launch = (file, args) => {
    assert.equal(file, '/usr/bin/xterm');
    assert.deepEqual(args, ['-e', '/opt/local/claude', 'auth', 'login']);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  assert.deepEqual(await openClaudeSignIn({ resolve, resolveTerminal, launch }), { ok: true, json: { opened: true } });
});

test('Claude sign-in reports a terminal that exits with an error before opening', async () => {
  const result = await openClaudeSignIn({
    resolve: async (name) => `/mock/bin/${name}`,
    resolveTerminal: async () => ({ file: '/usr/bin/xterm', commandArgs: ['-e'] }),
    launch() {
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => {
        child.emit('spawn');
        child.emit('exit', 2);
      });
      return child;
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /claude auth login/);
});

test('Muse usage reads only the current window and weekly CLI allowance', async () => {
  const result = await checkProviderUsage('muse', {
    resolve: async (name) => {
      assert.equal(name, 'muse');
      return '/mock/bin/muse';
    },
    execute: async (file, args, options) => {
      assert.equal(file, '/mock/bin/muse');
      assert.deepEqual(args, ['usage', '--json']);
      assert.equal(options.timeout, 10_000);
      return { stdout: JSON.stringify({
        allowance: {
          window: { usedPercent: 37.5, resetsAtMs: Date.parse('2026-12-07T03:00:00Z'), internal: 'ignored' },
          weekly: { usedPercent: 0 },
        },
        metadata: 'ignored',
      }) };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.json.accountScope, 'desktop-cli');
  assert.deepEqual(result.json.limits, [
    { label: 'Current window', usedPercent: 37.5, resetsAt: '2026-12-07T03:00:00.000Z' },
    { label: 'Weekly', usedPercent: 0 },
  ]);
});

test('Grok usage reads only recognizable vendor plan windows from the usage command', async () => {
  const result = await checkProviderUsage('grok-build', {
    resolve: async (name) => {
      assert.equal(name, 'grok');
      return '/mock/bin/grok';
    },
    execute: async (file, args, options) => {
      assert.equal(file, '/mock/bin/grok');
      assert.deepEqual(args, ['usage', '--json']);
      assert.equal(options.timeout, 10_000);
      return { stdout: JSON.stringify({ limits: [
        { label: 'Monthly', usedPercent: 40, resetsAt: '2026-12-07T03:00:00Z', privateData: 'ignored' },
        { label: 'Weekly', remaining_fraction: 0.25, reset_time: '2026-12-07T02:00:00Z' },
        { label: 'Invalid', usedPercent: -1 },
      ], metadata: 'ignored' }) };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.json.accountScope, 'desktop-cli');
  assert.deepEqual(result.json.limits, [
    { label: 'Monthly', usedPercent: 40, resetsAt: '2026-12-07T03:00:00.000Z' },
    { label: 'Weekly', usedPercent: 75, resetsAt: '2026-12-07T02:00:00.000Z' },
  ]);
  assert.deepEqual(parseGrokUsage({ allowance: {
    window: { usedPercent: 10, resetsAtMs: Date.parse('2026-12-07T03:00:00Z') },
    weekly: { remainingPercent: 50 },
  } }), [
    { label: 'window', usedPercent: 10, resetsAt: '2026-12-07T03:00:00.000Z' },
    { label: 'weekly', usedPercent: 50, resetsAt: null },
  ]);
  assert.deepEqual(parseGrokUsage({ unrelated: true }), []);
  assert.deepEqual(parseGrokUsage(null), []);
});

test('Grok usage represents shell-route unavailability and login accurately without inventing limits', async () => {
  const resolve = async () => '/mock/bin/grok';
  for (const [stderr, message] of [
    ["Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.", /Run \/usage inside Grok Build/],
    ['you are not signed in', /grok login/],
    ['unknown subcommand "usage"', /Update Grok Build/],
  ]) {
    const result = await checkProviderUsage('grok-build', {
      resolve,
      execute: async () => { throw Object.assign(new Error('probe failed'), { stderr }); },
      // The shell route falls back to the ACP agent; here it cannot start.
      launch: () => grokAgent(null),
    });
    assert.equal(result.ok, false);
    assert.match(result.error, message);
  }
  const managed = await checkProviderUsage('grok-build', {
    resolve,
    execute: async () => ({ stdout: 'Usage limits are managed by your team.' }),
  });
  assert.deepEqual(managed, { ok: false, error: 'Usage limits are managed by your team.' });
  const unrecognized = await checkProviderUsage('grok-build', {
    resolve,
    execute: async () => ({ stdout: JSON.stringify({ unrelated: true }) }),
  });
  assert.equal(unrecognized.ok, false);
  assert.match(unrecognized.error, /no recognizable plan limits/);
});

// A synthetic ACP agent. `answer` maps one request to a reply body; null
// models a launch failure.
function grokAgent(answer, seen = {}) {
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.kill = (signal) => { seen.killed = signal; };
  child.stdin.write = (line) => {
    if (!answer) return;
    const request = JSON.parse(line);
    (seen.methods ??= []).push(request.method);
    const body = answer(request);
    if (body) queueMicrotask(() => {
      const frames = JSON.stringify({ jsonrpc: '2.0', method: '_x.ai/notice', params: {} }) + '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: request.id, ...body }) + '\n';
      child.stdout.emit('data', frames.slice(0, 20));
      child.stdout.emit('data', frames.slice(20));
    });
  };
  if (!answer) queueMicrotask(() => child.emit('error', new Error('ENOENT')));
  return child;
}

const shellRoute = async () => {
  throw Object.assign(new Error('probe failed'), {
    stderr: "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.",
  });
};
const checkShellRoute = (answer, seen) => checkProviderUsage('grok-build', {
  resolve: async () => '/mock/bin/grok',
  execute: shellRoute,
  launch: (file, args, options) => {
    Object.assign(seen, { file, args, options });
    return grokAgent(answer, seen);
  },
});

test('Grok usage reads the daemon-route JSON where plan is a name', async () => {
  const result = await checkProviderUsage('grok-build', {
    resolve: async () => '/mock/bin/grok',
    execute: async (file, args, options) => {
      assert.equal(options.env.GROK_DISABLE_AUTOUPDATER, '1');
      return { stdout: JSON.stringify({ status: 'ok', plan: 'Premium', period: 'weekly', usedPercent: 42.5,
        resetsAt: '2026-08-10T00:00:00Z', payAsYouGo: { mode: 'unlimited', usedCents: 0 }, partialFailure: null }) };
    },
    launch: () => assert.fail('the usage command answered; no agent is needed'),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.json.limits,
    [{ label: 'Weekly', usedPercent: 42.5, resetsAt: '2026-08-10T00:00:00.000Z' }]);
  assert.deepEqual(parseGrokUsage({ status: 'error', usedPercent: 10 }), []);
  assert.deepEqual(parseGrokUsage({ status: 'ok', plan: 'Premium' }), []);
});

test('Grok shell route reads billing from the CLI agent without a session or prompt', async () => {
  const seen = {};
  const result = await checkShellRoute((request) => ({ result: request.id === 1 ? {} : {
    config: { creditUsagePercent: 13,
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-09-22T21:25:12.584887+00:00' } },
    subscription_tier: 'X Premium',
  } }), seen);
  assert.deepEqual(seen.args, ['agent', '--no-leader', 'stdio']);
  assert.equal(seen.options.env.GROK_DISABLE_AUTOUPDATER, '1');
  assert.deepEqual(seen.methods, ['initialize', '_x.ai/billing']);
  assert.equal(seen.killed, 'SIGKILL');
  assert.equal(result.ok, true);
  assert.deepEqual(result.json.limits,
    [{ label: 'Weekly', usedPercent: 13, resetsAt: '2026-09-22T21:25:12.584Z' }]);
  assert.deepEqual(result.json.account, { plan: 'X Premium' });
});

test('Grok billing handles cent budgets and never invents a missing percentage', async () => {
  const legacy = await checkShellRoute((request) => ({ result: request.id === 1 ? {} : { result: {
    config: { monthlyLimit: { val: 2000 }, used: { val: 500 }, billingPeriodEnd: '2026-05-01T00:00:00Z' },
  } } }), {});
  assert.deepEqual(legacy.json.limits,
    [{ label: 'Monthly', usedPercent: 25, resetsAt: '2026-05-01T00:00:00.000Z' }]);
  const unknown = await checkShellRoute((request) => ({ result: request.id === 1 ? {} : {
    config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' } },
  } }), {});
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /no usage percentage/);
});

const unifiedWeeklyBilling = {
  isUnifiedBillingUser: true,
  currentPeriod: {
    type: 'CREDIT_PERIOD_TYPE_WEEKLY',
    start: '2026-01-15T00:00:00Z',
    end: '2026-01-22T00:00:00Z',
  },
  onDemandCap: { val: 200 },
  onDemandUsed: { val: 150 },
  prepaidBalance: { val: 35 },
  billingPeriodStart: '2026-01-01T00:00:00Z',
  billingPeriodEnd: '2026-02-01T00:00:00Z',
};
const checkBillingConfig = (config) => checkShellRoute((request) => ({ result: request.id === 1 ? {} : { config } }), {});

test('Grok billing reports omitted zero on a complete unified weekly reply and preserves explicit percentages', async () => {
  const omitted = await checkBillingConfig(unifiedWeeklyBilling);
  assert.equal(omitted.ok, true);
  assert.deepEqual(omitted.json.limits, [
    { label: 'Weekly', usedPercent: 0, resetsAt: '2026-01-22T00:00:00.000Z' },
  ]);
  const explicit = await checkBillingConfig({ ...unifiedWeeklyBilling, creditUsagePercent: 12.5 });
  assert.equal(explicit.ok, true);
  assert.deepEqual(explicit.json.limits, [
    { label: 'Weekly', usedPercent: 12.5, resetsAt: '2026-01-22T00:00:00.000Z' },
  ]);
});

test('Grok billing keeps incomplete and malformed unified weekly replies unknown', async () => {
  const period = unifiedWeeklyBilling.currentPeriod;
  const invalid = [
    ['null percentage', { creditUsagePercent: null }],
    ['string percentage', { creditUsagePercent: '0' }],
    ['unrelated billing', { isUnifiedBillingUser: false }],
    ['missing period', { currentPeriod: undefined }],
    ['monthly period', { currentPeriod: { ...period, type: 'CREDIT_PERIOD_TYPE_MONTHLY' } }],
    ['invalid period end', { currentPeriod: { ...period, end: '2026-02-30T00:00:00Z' } }],
    ['reversed periods', { currentPeriod: { ...period, start: period.end, end: period.start } }],
    ['numeric period end', { currentPeriod: { ...period, end: 1769040000 } }],
    ['missing cap amount', { onDemandCap: {} }],
    ['non-numeric spend', { onDemandUsed: { val: '150' } }],
    ['missing balance', { prepaidBalance: undefined }],
    ['missing billing start', { billingPeriodStart: undefined }],
    ['non-string billing end', { billingPeriodEnd: null }],
  ];
  for (const [name, changes] of invalid) {
    const outcome = await checkBillingConfig({ ...unifiedWeeklyBilling, ...changes });
    assert.equal(outcome.ok, false, name);
    assert.match(outcome.error, /no usage percentage/, name);
  }
});

test('Grok billing refusals are classified without echoing vendor text', async () => {
  for (const [error, message] of [
    [{ code: -32000, message: 'Authentication required to fetch billing data', data: 'private-detail' }, /grok login/],
    [{ code: -32601, message: 'Method not found private-detail' }, /Run \/usage inside Grok Build/],
  ]) {
    const seen = {};
    const result = await checkShellRoute((request) => request.id === 1 ? { result: {} } : { error }, seen);
    assert.equal(result.ok, false);
    assert.match(result.error, message);
    assert.doesNotMatch(result.error, /private-detail/);
    assert.equal(seen.killed, 'SIGKILL');
  }
});

test('Grok usage falls through to limits when a status payload has no percentage', () => {
  assert.deepEqual(parseGrokUsage({ status: 'ok', plan: 'Premium', limits: [
    { label: 'Monthly', usedPercent: 40, resetsAt: '2026-12-07T03:00:00Z' },
  ] }), [{ label: 'Monthly', usedPercent: 40, resetsAt: '2026-12-07T03:00:00.000Z' }]);
  assert.deepEqual(parseGrokUsage({ status: 'ok', allowance: { weekly: { remainingPercent: 50 } } }),
    [{ label: 'weekly', usedPercent: 50, resetsAt: null }]);
  // A non-ok status still drops everything the vendor reported.
  assert.deepEqual(parseGrokUsage({ status: 'error', limits: [{ label: 'Monthly', usedPercent: 40 }] }), []);
  assert.deepEqual(parseGrokUsage({ status: 'ok', plan: 'Premium' }), []);
});

test('Grok billing settles and kills the agent when stdin cannot be written', async () => {
  const seen = {};
  const result = await checkProviderUsage('grok-build', {
    resolve: async () => '/mock/bin/grok',
    execute: shellRoute,
    launch: () => {
      const child = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.kill = (signal) => { seen.killed = signal; };
      child.stdin.write = () => { throw new Error('EPIPE'); };
      return child;
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /Run \/usage inside Grok Build/);
  assert.equal(seen.killed, 'SIGKILL');
});

test('Grok billing asks for billing once when the agent repeats its initialize reply', async () => {
  const methods = [];
  let killed;
  const result = await checkProviderUsage('grok-build', {
    resolve: async () => '/mock/bin/grok',
    execute: shellRoute,
    launch: () => {
      const child = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.kill = (signal) => { killed = signal; };
      child.stdin.write = (line) => {
        const request = JSON.parse(line);
        methods.push(request.method);
        queueMicrotask(() => {
          if (request.id === 1) {
            const reply = JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\n';
            child.stdout.emit('data', reply);
            child.stdout.emit('data', reply);
          } else {
            child.stdout.emit('data', JSON.stringify({ jsonrpc: '2.0', id: 2,
              result: { config: { creditUsagePercent: 13 } } }) + '\n');
          }
        });
      };
      return child;
    },
  });
  assert.deepEqual(methods, ['initialize', '_x.ai/billing']);
  assert.equal(killed, 'SIGKILL');
  assert.equal(result.ok, true);
  assert.deepEqual(result.json.limits, [{ label: 'Plan limit', usedPercent: 13, resetsAt: null }]);
});

test('Grok shell-route refusal is read from stdout and needs a resolved CLI', async () => {
  const seen = {};
  const viaStdout = await checkProviderUsage('grok-build', {
    resolve: async () => '/mock/bin/grok',
    execute: async () => { throw Object.assign(new Error('probe failed'), {
      stdout: "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead." }); },
    launch: (file, args, options) => {
      Object.assign(seen, { file, args, options });
      return grokAgent((request) => ({ result: request.id === 1 ? {} : { config: { creditUsagePercent: 7 } } }), seen);
    },
  });
  assert.equal(viaStdout.ok, true);
  assert.deepEqual(viaStdout.json.limits, [{ label: 'Plan limit', usedPercent: 7, resetsAt: null }]);

  let launched = false;
  const unresolved = await checkProviderUsage('grok-build', {
    resolve: async () => { throw Object.assign(new Error('probe failed'), {
      stderr: "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead." }); },
    execute: async () => assert.fail('resolve failed first'),
    launch: () => { launched = true; return grokAgent(null); },
  });
  assert.equal(launched, false);
  assert.equal(unresolved.ok, false);
  assert.match(unresolved.error, /Could not read usage limits/);
});
test('Muse usage leaves missing allowance unknown without a second command', async () => {
  let calls = 0;
  const result = await checkProviderUsage('muse', {
    resolve: async () => '/mock/bin/muse',
    execute: async () => {
      calls++;
      return { stdout: JSON.stringify({ allowance: { weekly: { usedPercent: null } } }) };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
});

// A system tree held in memory, so trust is tested without root or a desktop.
function systemFiles(files = {}, links = {}) {
  const entry = (file) => Object.hasOwn(files, file) ? files[file] : undefined;
  const known = (file) => file === '/' || entry(file) !== undefined ||
    Object.keys(files).some((name) => name.startsWith(`${file}/`));
  return {
    async realpath(file) {
      let current = file;
      while (links[current]) current = links[current];
      if (!known(current)) throw Object.assign(Error('ENOENT'), { code: 'ENOENT' });
      return current;
    },
    async stat(file) {
      const isFile = entry(file)?.head !== undefined;
      return { uid: 0, mode: 0o755, ...entry(file), isFile: () => isFile, isDirectory: () => !isFile };
    },
    async open(file) {
      return { read: async (buffer) => ({ bytesRead: buffer.write(entry(file).head, 'latin1') }),
        close: async () => {} };
    },
  };
}
const elf = { head: '\x7fELF' };
const script = (interpreter) => ({ head: `#!${interpreter}\nbody\n` });
const python = { '/usr/bin/python3.12': elf };
const pythonLink = { '/usr/bin/python3': '/usr/bin/python3.12' };
const alternative = (target) => ({ '/usr/bin/x-terminal-emulator': target, ...pythonLink });

test('each supported system terminal gets its own argument convention', async () => {
  for (const [names, commandArgs] of [
    [['gnome-terminal', 'gnome-terminal.real', 'ptyxis', 'kgx'], ['--']],
    [['konsole', 'alacritty', 'kitty', 'xterm', 'uxterm', 'lxterm', 'koi8rxterm'], ['-e']],
    [['xfce4-terminal', 'mate-terminal', 'terminator', 'sakura'], ['-x']],
    [['wezterm'], ['start', '--']],
  ]) for (const name of names) {
    const fs = systemFiles({ [`/usr/bin/${name}`]: elf }, alternative(`/usr/bin/${name}`));
    assert.deepEqual(await resolveSystemTerminal({ fs }), { file: `/usr/bin/${name}`, commandArgs }, name);
  }
});

test('a script terminal needs a root-owned system interpreter, and wrappers are bypassed', async () => {
  const terminator = systemFiles({ ...python, '/usr/bin/terminator': script('/usr/bin/python3') },
    alternative('/usr/bin/terminator'));
  assert.deepEqual(await resolveSystemTerminal({ fs: terminator }),
    { file: '/usr/bin/terminator', commandArgs: ['-x'] });
  const wrapped = systemFiles({ '/usr/bin/gnome-terminal.wrapper': script('/usr/bin/perl -w'),
    '/usr/bin/gnome-terminal': elf }, alternative('/usr/bin/gnome-terminal.wrapper'));
  assert.deepEqual(await resolveSystemTerminal({ fs: wrapped }),
    { file: '/usr/bin/gnome-terminal', commandArgs: ['--'] });
  const wezterm = systemFiles({ '/usr/bin/open-wezterm-here': script('/bin/sh'), '/usr/bin/wezterm': elf },
    alternative('/usr/bin/open-wezterm-here'));
  assert.deepEqual(await resolveSystemTerminal({ fs: wezterm }),
    { file: '/usr/bin/wezterm', commandArgs: ['start', '--'] });
  const socat = systemFiles({ ...python, '/usr/bin/socat': script('/usr/bin/python3') }, pythonLink);
  assert.equal(await isTrustedSystemExecutable('/usr/bin/socat', { fs: socat }), false);
  assert.equal(await isTrustedSystemExecutable('/usr/bin/terminator', { fs: terminator }), false,
    'scripts stay rejected unless the terminal resolver asks');
});

test('untrusted or unsupported terminals fall back to an installed one, then to manual sign-in', async () => {
  const user = { uid: 1000 };
  const rejected = [
    ['unsupported emulator', { '/usr/bin/tilix': elf }, '/usr/bin/tilix'],
    ['user-owned launcher', { '/usr/bin/terminator': { ...elf, ...user } }, '/usr/bin/terminator'],
    ['writable launcher', { '/usr/bin/terminator': { ...elf, mode: 0o775 } }, '/usr/bin/terminator'],
    ['user directory', { '/home/u/bin/terminator': elf, '/home/u': user }, '/home/u/bin/terminator'],
    ['env interpreter', { '/usr/bin/terminator': script('/usr/bin/env python3'), '/usr/bin/env': elf },
      '/usr/bin/terminator'],
    ['relative interpreter', { '/usr/bin/terminator': script('python3') }, '/usr/bin/terminator'],
    ['user interpreter', { '/usr/bin/terminator': script('/home/u/python3'), '/home/u/python3': elf },
      '/usr/bin/terminator'],
    ['user-owned interpreter', { '/usr/bin/terminator': script('/usr/bin/python3'),
      '/usr/bin/python3.12': { ...elf, ...user } }, '/usr/bin/terminator'],
    ['script interpreter', { '/usr/bin/terminator': script('/usr/bin/python3'),
      '/usr/bin/python3.12': script('/usr/bin/sh') }, '/usr/bin/terminator'],
  ];
  for (const [reason, files, target] of rejected) {
    const links = alternative(target);
    await assert.rejects(resolveSystemTerminal({ fs: systemFiles(files, links) }),
      /SYSTEM_TERMINAL_UNSUPPORTED/, reason);
    const fallback = systemFiles({ ...files, '/usr/bin/xterm': elf }, links);
    assert.equal((await resolveSystemTerminal({ fs: fallback })).file, '/usr/bin/xterm', reason);
  }
  const looked = [], system = systemFiles({ '/usr/bin/xterm': elf });
  await resolveSystemTerminal({ fs: { ...system, realpath: (file) => (looked.push(file), system.realpath(file)) } });
  assert.ok(looked.every((file) => file.startsWith('/usr/bin/')), 'PATH and home launchers are never consulted');
  assert.deepEqual(await openClaudeSignIn({
    resolve: async () => '/mock/claude',
    resolveTerminal: () => resolveSystemTerminal({ fs: systemFiles() }),
    launch: () => assert.fail('nothing to launch'),
  }), { ok: false, error: 'No supported system terminal was found. Run claude auth login in a terminal.' });
});

test('the terminal launch drops interpreter overrides and settles once', async () => {
  let launched, unrefs = 0;
  const kept = { HOME: '/home/u', PATH: '/usr/bin', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', XDG_RUNTIME_DIR: '/run/user/1000' };
  const child = new EventEmitter();
  child.unref = () => { unrefs += 1; };
  const result = await openClaudeSignIn({
    resolve: async () => '/mock/Claude CLI/claude',
    resolveTerminal: async () => ({ file: '/usr/bin/terminator', commandArgs: ['-x'] }),
    env: { ...kept, LD_PRELOAD: 'x', PYTHONPATH: 'x', PERL5LIB: 'x', RUBYOPT: 'x', BASH_ENV: 'x', ENV: 'x',
      NODE_OPTIONS: 'x', GI_TYPELIB_PATH: 'x' },
    launch(file, args, options) {
      launched = { file, args, env: options.env };
      queueMicrotask(() => { child.emit('spawn'); child.emit('exit', 0); child.emit('error', Error('late')); });
      return child;
    },
  });
  assert.deepEqual(result, { ok: true, json: { opened: true } });
  assert.deepEqual(launched, { file: '/usr/bin/terminator',
    args: ['-x', '/mock/Claude CLI/claude', 'auth', 'login'], env: { ...kept, PYTHONNOUSERSITE: '1' } });
  assert.equal(unrefs, 1);
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { checkClaudeSignIn, checkProviderUsage, openClaudeSignIn, parseGrokUsage } from './host-provider-accounts.mjs';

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
        return Response.json({ data: { workspaces: [ { workspace_type: 1, op_group_id: 'team' },
          { workspace_type: 0, op_group_id: 'personal' } ] } });
      }
      assert.equal(target.origin, 'https://platform.minimax.io');
      assert.equal(options.headers['X-Group-Id'], 'personal');
      return Response.json({ base_resp: { status_code: 0 }, model_remains: [{
        current_interval_remaining_percent: 86, end_time: 1796947200000,
        current_weekly_usage_count: 75, current_weekly_total_count: 100, weekly_end_time: 1797552000000,
      }] });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['/v1/api/user/info', '/matrix/api/v1/user/get_user_extra_info', '/v1/api/openplatform/coding_plan/remains']);
  assert.deepEqual(result.json.limits, [
    { label: '5-hour', usedPercent: 14, resetAt: new Date(1796947200000).toISOString() },
    { label: 'Weekly', usedPercent: 25, resetAt: new Date(1797552000000).toISOString() },
  ]);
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
  const launch = (file, args) => {
    assert.equal(file, '/opt/local/x-terminal-emulator');
    assert.deepEqual(args, ['-e', '/opt/local/claude', 'auth', 'login']);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  assert.deepEqual(await openClaudeSignIn({ resolve, launch }), { ok: true, json: { opened: true } });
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

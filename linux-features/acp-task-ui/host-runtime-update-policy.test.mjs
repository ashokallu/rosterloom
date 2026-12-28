// The shared retained-session update policy, over the launch shapes the
// registered adapters use. No provider is named by the policy itself.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { createTrustedHostRoutes, evaluateRuntimeUpdate, isTrustedHostRuntimeUpdate,
  succeedTrustedHostSelection } from './host-trusted-host-access.mjs';
import { mintTrustedHostRuntimeDescriptor } from './host-trusted-host-launch.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const component = (name, path, slot, version) => ({ name, path, slot, owner: 1000, sha256: hash(`${name} ${version}`) });
const evidence = (components, change = {}) => ({ fixed: hash('fixed'), account: hash('account'), components, ...change });

// One entry per launch shape: the replaced binary is the command, its path and
// digest are named in the environment, or its path is an argument.
const shapes = {
  'the command itself': version => {
    const cli = component('cli', '/opt/agent/cli', '/opt/agent/cli', version);
    return { components: [cli], command: cli.path, args: ['acp'], env: { PATH: '/usr/bin' }, executableSha256: cli.sha256 };
  },
  'a versioned path and digest in the environment': version => {
    const cli = component('cli', `/opt/agent/versions/${version}`, '/opt/agent/versions', version);
    return { components: [cli], command: '/usr/bin/node', args: ['/opt/loader.mjs'],
      env: { PATH: '/usr/bin', AGENT_CLI: cli.path, AGENT_CLI_SHA256: cli.sha256 }, executableSha256: hash('node') };
  },
  'a versioned package path argument': version => {
    const adapter = component('acp-adapter', `/opt/packages/${version}/index.js`, '/opt/packages', version);
    return { components: [adapter], command: '/usr/bin/node', args: [adapter.path], env: { PATH: '/usr/bin' }, executableSha256: hash('node') };
  },
};
const descriptor = (shape, version, { identity = {}, launch = {} } = {}) => {
  const { components, ...fields } = shapes[shape](version);
  const minted = mintTrustedHostRuntimeDescriptor({ agentKind: 'any-agent', cwd: '/work', ...fields, ...launch,
    dependencyClosureDigest: hash(`closure ${version} ${JSON.stringify([identity, launch])}`),
    runtimeRevision: hash(`revision ${version}`), updateIdentity: evidence(components, identity) });
  assert.equal(minted.ok, true, minted.reason);
  return minted.descriptor;
};
const updated = (before, after, extra = {}) => {
  const routes = createTrustedHostRoutes();
  for (const value of [before, after]) routes.register('any-agent', { routeId: 'route', accessModes: ['trusted-full-host'],
    runtimeDigest: value.runtimeDigest, runtimeDescriptor: value, launchReady: true, replace: true });
  return isTrustedHostRuntimeUpdate({ routes, routeId: 'route', fromDigest: before.runtimeDigest,
    fromRevision: before.runtimeRevision, toRevision: after.runtimeRevision, live: true, fromIdentity: before.updateIdentity, ...extra });
};

for (const shape of Object.keys(shapes)) {
  test(`an update is recognized when the component is ${shape}`, () => {
    const before = descriptor(shape, 'one');
    assert.equal(updated(before, descriptor(shape, 'two')), true);
    for (const foreign of [{ identity: { account: hash('other') } }, { identity: { account: null } },
      { identity: { fixed: hash('other') } }, { launch: { env: { PATH: '/usr/bin', EXTRA: '1' } } }, { launch: { cwd: '/elsewhere' } }])
      assert.equal(updated(before, descriptor(shape, 'two', foreign)), false, JSON.stringify(Object.values(foreign)[0]));
    assert.equal(updated(before, descriptor(shape, 'two'), { toRevision: hash('unseen') }), false);
    // The route's record of the launch runtime must match the session's own.
    assert.equal(updated(before, descriptor(shape, 'two'),
      { fromIdentity: { ...before.updateIdentity, account: hash('signed in later') } }), false);
  });
}

test('an interpreter that is not a declared component cannot change', () => {
  const shape = 'a versioned package path argument';
  assert.equal(updated(descriptor(shape, 'one'),
    descriptor(shape, 'two', { launch: { executableSha256: hash('other node') } })), false);
});

test('each refusal names the missing or changed evidence', () => {
  const at = (path, slot, owner = 1000) => [{ ...component('cli', path, slot, path), owner }];
  const before = evidence(at('/opt/v/1', '/opt/v'));
  const reason = after => evaluateRuntimeUpdate(before, after).reason;
  assert.equal(reason(evidence(at('/opt/v/2', '/opt/v'))), null);
  assert.equal(reason(null), 'update-identity-unavailable');
  assert.equal(reason(evidence([])), 'update-identity-unavailable');
  assert.equal(reason(evidence(at('/opt/vx/2', '/opt/v'))), 'update-identity-unavailable');
  assert.equal(reason(evidence(at('/opt/v/2', '/opt/v'), { account: null })), 'account-evidence-unavailable');
  assert.equal(reason(evidence(at('/opt/v/2', '/opt/v'), { account: hash('b') })), 'account-changed');
  assert.equal(reason(evidence(at('/opt/v/2', '/opt/v'), { fixed: hash('b') })), 'fixed-inputs-changed');
  assert.equal(reason(evidence(at('/usr/v/2', '/usr/v'))), 'component-location-changed');
  assert.equal(reason(evidence(at('/opt/v/2', '/opt/v', 0))), 'component-location-changed');
});

test('a behavior row is about another Claude model only when both names show it', () => {
  const at = behavesAs => evidence([component('cli', '/opt/v/1', '/opt/v', 'one')],
    { modelSettings: { availableModels: null, customModel: null, behavesAs } });
  const refusal = (selected, row) => evaluateRuntimeUpdate(at([]), at([[row, 'other-model']]), selected).reason;
  for (const [selected, row] of [['claude-opus-5-6', 'claude-sonnet-5-6'], ['claude-opus-5-6[1m]', 'claude-haiku-5-5'],
    ['opus', 'sonnet'], ['opus[1m]', 'haiku']]) assert.equal(refusal(selected, row), null, `${selected} and ${row}`);
  for (const [selected, row] of [['opus', 'claude-opus-5-6'], ['opus[1m]', 'claude-opus-5-6'], ['default', 'claude-opus-5-6'],
    ['claude-opus-5-6', 'opus'], ['claude-opus-5-6[1m]', 'default'], ['default', 'sonnet'], ['opus', 'default'],
    ['opusplan', 'sonnet'], ['opus', 'gateway-model'], ['gateway-model', 'claude-opus-5-6'],
    ['claude-opus-5-6', 'claude-opus-5-6[1m]'], ['opus', 'OPUS[1m]'], [null, 'claude-opus-5-6']])
    assert.equal(refusal(selected, row), 'model-settings-changed', `${selected} and ${row}`);
});

test('shared update evidence never authorizes a new launch', () => {
  const shape = 'the command itself', before = descriptor(shape, 'one'), after = descriptor(shape, 'two');
  const routes = createTrustedHostRoutes();
  for (const value of [before, after]) routes.register('any-agent', { routeId: 'route', accessModes: ['trusted-full-host'],
    runtimeDigest: value.runtimeDigest, runtimeDescriptor: value, launchReady: true, replace: true });
  const selection = { assertCurrent() {}, snapshot: () => ({ routeId: 'route', agentKind: 'any-agent',
    runtimeDigest: before.runtimeDigest }) };
  const result = succeedTrustedHostSelection({ selection, routes,
    fromRevision: before.runtimeRevision, toRevision: after.runtimeRevision });
  assert.deepEqual([result.ok, result.reason], [false, 'update-identity-unavailable']);
  assert.equal(updated(before, after), true);
  assert.equal(updated(before, after, { live: false }), false);
});

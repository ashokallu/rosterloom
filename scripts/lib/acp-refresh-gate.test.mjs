import assert from 'node:assert/strict';
import test from 'node:test';
import { checkAcpRefresh } from './acp-refresh-gate.mjs';

function check(rows, consumers, versions = { passed: true, components: [] }) {
  return checkAcpRefresh('unused', versions, {
    releases: async () => ({ passed: rows.every(row => row.status === 'current'), components: rows }),
    consumers,
  });
}

const live = async () => ({ verified: true, counts: { 'claude-code': 2 } });
const update = { kind: 'claude-code', component: 'adapter', status: 'version-drift' };

for (const component of ['adapter', 'cli']) {
  test('an open Claude session protects its ' + component + ' across chats', async () => {
    const result = await check([{ ...update, component }], live);
    assert.equal(result.state, 'BUILD_ACP_RUNTIME_IN_USE');
    assert.equal(result.summary[0].openSessions, 2);
  });
}

test('unrelated updates can proceed and a current installation needs no session read', async () => {
  const current = { ...update, status: 'current' };
  assert.equal((await check([current], () => assert.fail())).state, 'ACP_REFRESH_NOT_REQUIRED');
  assert.equal((await check([current, { ...update, kind: 'muse' }], live)).state, 'ACP_REFRESH_SAFE_TO_UPDATE');
});

test('missing evidence never authorizes mutation or leaks a diagnostic', async () => {
  for (const read of [async () => { throw Error('private'); }, async () => ({ verified: false }),
    async () => ({ verified: true, counts: { 'claude-code': -1 } })]) {
    const result = await check([update], read);
    assert.equal(result.state, 'BUILD_ACP_CONSUMERS_UNVERIFIED');
    assert.ok(!JSON.stringify(result).includes('private'));
  }
});

test('unverified releases and pin mismatches never imply current', async () => {
  const empty = async () => ({ verified: true, counts: {} });
  assert.equal((await check([{ ...update, status: 'release-unverified' }], empty)).state,
    'BUILD_ACP_REFRESH_UNVERIFIED');
  const mismatch = { passed: false, components: [{ ...update, status: 'mismatch' }] };
  assert.equal((await check([], empty, mismatch)).state, 'BUILD_ACP_REFRESH_UNVERIFIED');
  assert.equal((await check([], live, mismatch)).state, 'BUILD_ACP_RUNTIME_IN_USE');
});

test('recheck after a launch cannot reuse an earlier clear result', async () => {
  let count = 0;
  const consumers = async () => ({ verified: true, counts: { 'claude-code': count++ } });
  assert.equal((await check([update], consumers)).state, 'ACP_REFRESH_SAFE_TO_UPDATE');
  assert.equal((await check([update], consumers)).state, 'BUILD_ACP_RUNTIME_IN_USE');
});

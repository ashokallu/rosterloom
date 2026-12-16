import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectAcpBuildReleases } from './acp-build-releases.mjs';

const version = (kind, component, installed, status = 'verified') => ({ kind, component, installed, status });

test('Muse CLI and SDK use their own official release channels', async () => {
  const cli = 'https://api.meta.ai/muse-code/channels/muse-stable';
  const sdk = 'https://registry.npmjs.org/-/package/%40muse-code%2Fsdk/dist-tags';
  const manifest = new Map([
    [cli, { channel: 'muse-stable', version: '1.5.0-R11039.1' }],
    [sdk, { latest: '1.4.28' }],
  ]);
  const result = await inspectAcpBuildReleases('/unused', {
    components: [version('muse', 'cli', '1.5.0'), version('muse', 'adapter', '1.4.28')],
  }, {
    fetchRelease: async url => {
      assert.ok(manifest.has(url));
      return { ok: true, json: async () => manifest.get(url) };
    },
  });
  assert.equal(result.passed, true);
  assert.deepEqual(result.components.map(row => row.latest), ['1.5.0', '1.4.28']);
});

test('native Claude freshness follows the installer channel while npm Claude follows the dist-tag', async () => {
  const urls = [];
  const report = await inspectAcpBuildReleases('', { components: [
    { ...version('claude-code', 'cli', '2.1.339'), releaseChannel: 'native-latest' },
    { ...version('claude-code', 'cli', '2.1.332'), releaseChannel: 'native-stable' },
    version('claude-code', 'cli', '2.1.337'),
  ] }, {
    fetchRelease: async url => {
      urls.push(url);
      return { ok: true, text: async () => url.endsWith('/stable') ? '2.1.332\n' : '2.1.339\n',
        json: async () => ({ latest: '2.1.337' }) };
    },
  });
  assert.equal(report.passed, true);
  assert.deepEqual(urls.map(url => new URL(url).hostname), [
    'downloads.claude.ai', 'downloads.claude.ai', 'registry.npmjs.org',
  ]);
});

test('version checks share release queries and skip absent optional runtimes', async () => {
  const fetched = [];
  const report = await inspectAcpBuildReleases('', { components: [
    version('muse', 'adapter', '1.2.3'),
    version('muse', 'adapter', '1.2.3'),
    version('opencode', 'cli', null, 'not-installed'),
    version('agy', 'server', '1.5.2'),
  ] }, {
    fetchRelease: async url => {
      fetched.push(url);
      return { ok: true, json: async () => ({ latest: '1.2.3' }) };
    },
  });
  assert.equal(report.passed, true);
  assert.deepEqual(report.components.map(row => row.status), ['current', 'current', 'pinned-archive']);
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /registry\.npmjs\.org.*muse-code%2Fsdk/);
});

test('a pin matching an installed runtime cannot pass against a newer channel release', async () => {
  const report = await inspectAcpBuildReleases('', { components: [
    version('grok-build', 'cli', '1.2.3'),
    version('vibe', 'cli', '3.2.0'),
    version('qwen-code', 'cli', '0.29.3'),
  ] }, {
    checkGrok: async () => '1.2.4',
    fetchRelease: async url => {
      if (url.includes('pypi.org')) return { ok: true, json: async () => ({ info: { version: '3.2.0' } }) };
      return { ok: false };
    },
  });
  assert.equal(report.passed, false);
  assert.deepEqual(report.components.map(row => row.status), ['version-drift', 'current', 'release-unverified']);
});

test('a release that excludes the paired Node requires the newest compatible release instead', async () => {
  const next = '^24.22.3 || >=26.13.1';
  const versions = {
    '0.2.2-rc.4': { engines: { node: '>=24.9.0' } },
    '0.2.2-rc.5': { engines: { node: '>=24.9.0' } },
    '0.2.2-rc.6': { engines: { node: '>=24.9.0' }, deprecated: 'withdrawn' },
    '0.2.3-alpha.1': { engines: { node: '>=24.9.0' } },
    '0.3.0-rc.1': { engines: { node: next } },
  };
  const check = async (installed, node, published = versions, cliVersion = installed) => {
    const report = await inspectAcpBuildReleases('', { components: [version('deepseek', 'cli', installed)] }, {
      readNode: async () => ({ node, cliVersion }),
      fetchRelease: async url => ({ ok: true,
        json: async () => {
          assert.equal(url, 'https://registry.npmjs.org/%40deepseek-ai%2Fdsh');
          return { 'dist-tags': { latest: '0.3.0-rc.1' }, versions: published };
        } }),
    });
    if (report.passed) assert.equal(report.components[0].node, node);
    return [report.passed, report.components[0].status];
  };
  assert.deepEqual(await check('0.2.2-rc.5', '24.18.0'), [true, 'current-compatible']);
  // An older release, or any Node the channel release supports, is still drift.
  assert.deepEqual(await check('0.2.2-rc.4', '24.18.0'), [false, 'version-drift']);
  for (const node of ['24.22.3', '26.13.1', '27.0.0'])
    assert.deepEqual(await check('0.2.2-rc.5', node), [false, 'version-drift']);
  for (const node of ['25.1.0', '26.13.0'])
    assert.deepEqual(await check('0.2.2-rc.5', node), [true, 'current-compatible']);
  assert.deepEqual(await check('0.3.0-rc.1', '24.24.0'), [true, 'current']);
  // The channel release itself fails on a Node it does not support.
  assert.deepEqual(await check('0.3.0-rc.1', '24.18.0'), [false, 'version-drift']);
  // Unreadable evidence never passes.
  assert.deepEqual(await check('0.2.2-rc.5', 'unknown'), [false, 'release-unverified']);
  assert.deepEqual(await check('0.2.2-rc.5', '24.18.0',
    { ...versions, '0.3.0-rc.1': { engines: { node: '~24.22' } } }), [false, 'release-unverified']);
  // An unreadable range matters only on a release newer than the match.
  const unreadable = { engines: { node: '>=20' } };
  assert.deepEqual(await check('0.2.2-rc.5', '24.18.0',
    { ...versions, '0.2.0-rc.1': unreadable }), [true, 'current-compatible']);
  assert.deepEqual(await check('0.2.2-rc.5', '24.18.0',
    { ...versions, '0.2.3-rc.1': unreadable }), [false, 'release-unverified']);
  // No compatible release, or metadata that omits the channel release, never passes.
  const { '0.3.0-rc.1': channelRelease, ...older } = versions;
  assert.deepEqual(await check('0.2.2-rc.5', '24.18.0',
    { '0.3.0-rc.1': channelRelease }), [false, 'release-unverified']);
  assert.deepEqual(await check('0.2.2-rc.5', '24.18.0', older), [false, 'release-unverified']);
  // The paired install must be the one whose version was inspected.
  assert.deepEqual(await check('0.2.2-rc.5', '24.18.0', versions, '0.2.2-rc.4'), [false, 'release-unverified']);
});

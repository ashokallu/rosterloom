import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectAcpBuildReleases } from './acp-build-releases.mjs';

const version = (kind, component, installed, status = 'verified') => ({ kind, component, installed, status });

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
    version('muse', 'cli', '1.2.3'),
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

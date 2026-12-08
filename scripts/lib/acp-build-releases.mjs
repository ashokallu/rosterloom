import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const npmPackages = {
  'claude-code:adapter': '@agentclientprotocol/claude-agent-acp',
  'claude-code:cli': '@anthropic-ai/claude-code',
  'codex-acp:adapter': '@agentclientprotocol/codex-acp',
  'codex-acp:cli': '@openai/codex',
  'deepseek:cli': '@deepseek-ai/dsh',
  'mcode:cli': '@minimax-ai/code',
  'mimo:cli': '@mimo-ai/cli',
  'muse:adapter': '@muse-code/sdk',
  'muse:cli': '@muse-code/sdk',
  'opencode:cli': '@opencode/cli',
  'pi:adapter': 'pi-acp',
  'pi:cli': '@earendil-works/pi-coding-agent',
  'qwen-code:cli': '@qwen-code/qwen-code',
};
const agyManifests = { x64: 'linux_amd64', arm64: 'linux_arm64' };
const agyManifestRoot = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const claudeNativeRoot = 'https://downloads.claude.ai/claude-code-releases';
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

async function checkGrokRelease(featureDir) {
  const runtime = pathToFileURL(path.resolve(featureDir, 'host-system-runtime.mjs'));
  const { resolveSystemExecutable } = await import(runtime.href);
  const grok = await resolveSystemExecutable('grok');
  const { stdout } = await execute(grok, ['update', '--check', '--json'],
    { timeout: 15000, maxBuffer: 8192, killSignal: 'SIGKILL' });
  const release = JSON.parse(stdout);
  if (release.error) throw Error('Grok update channel unavailable');
  return release.latestVersion;
}

export async function inspectAcpBuildReleases(featureDir, { components }, {
  fetchRelease = fetch, checkGrok = checkGrokRelease,
} = {}) {
  const requests = new Map();
  function metadata(url) {
    if (!requests.has(url)) {
      requests.set(url, (async () => {
        const response = await fetchRelease(url, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw Error('Release metadata unavailable');
        return response.json();
      })());
    }
    return requests.get(url);
  }
  const entries = await Promise.all(components.filter(row => row.status === 'verified').map(async row => {
    const { kind, component, installed } = row;
    const key = `${kind}:${component}`;
    const npmPackage = npmPackages[key];
    const observed = { kind, component, installed };
    // The standalone server is distributed as a versioned archive with a
    // published checksum. Antigravity's rolling CLI channel is separate.
    if (key === 'agy:server') return { ...observed, status: 'pinned-archive' };
    try {
      let latest;
      if (key === 'claude-code:cli' && ['native-latest', 'native-stable'].includes(row.releaseChannel)) {
        const channel = row.releaseChannel.slice('native-'.length);
        const response = await fetchRelease(`${claudeNativeRoot}/${channel}`, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw Error('Native Claude release metadata unavailable');
        latest = (await response.text()).trim();
      } else if (npmPackage) {
        const url = `https://registry.npmjs.org/-/package/${encodeURIComponent(npmPackage)}/dist-tags`;
        latest = (await metadata(url)).latest;
      } else if (key === 'agy:cli' && agyManifests[process.arch]) {
        latest = (await metadata(`${agyManifestRoot}/${agyManifests[process.arch]}.json`)).version;
      } else if (key === 'grok-build:cli') {
        latest = await checkGrok(featureDir);
      } else if (key === 'vibe:cli') {
        latest = (await metadata('https://pypi.org/pypi/mistral-vibe/json')).info.version;
      }
      if (typeof latest === 'string' && versionPattern.test(latest)) {
        return { ...observed, latest, status: latest === installed ? 'current' : 'version-drift' };
      }
    } catch {
      // Fail the build with a component name and keep transport details private.
    }
    return { ...observed, status: 'release-unverified' };
  }));
  return {
    passed: entries.every(row => row.status === 'current' || row.status === 'pinned-archive'),
    components: entries,
  };
}

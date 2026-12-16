import { execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { compareSemver, parseSemver } from '../../linux-features/acp-task-ui/host-projectless-eligibility.mjs';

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
  'opencode:cli': '@opencode/cli',
  'pi:adapter': 'pi-acp',
  'pi:cli': '@earendil-works/pi-coding-agent',
  'qwen-code:cli': '@qwen-code/qwen-code',
};
const agyManifests = { x64: 'linux_amd64', arm64: 'linux_arm64' };
const agyManifestRoot = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests';
const claudeNativeRoot = 'https://downloads.claude.ai/claude-code-releases';
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

// Read the install and Node that Desktop pairs, using its PATH when supplied. Only
// routes listed here can report an engine-limited release; others must match latest.
const pairedNodes = {
  'deepseek:cli': async featureDir => {
    const runtime = pathToFileURL(path.resolve(featureDir, 'host-deepseek-runtime.mjs'));
    const { resolveDeepSeekSystemInstall } = await import(runtime.href);
    const PATH = process.env.CODEX_BUILD_DESKTOP_PATH ?? process.env.PATH;
    return resolveDeepSeekSystemInstall(undefined, { ...process.env, PATH });
  },
};

async function readPairedNode(key, featureDir) {
  const { node, cliVersion } = await pairedNodes[key](featureDir);
  const { stdout } = await execute(node, ['--version'],
    { timeout: 5000, maxBuffer: 8192, killSignal: 'SIGKILL' });
  return { node: stdout.trim().replace(/^v/, ''), cliVersion };
}

// Accept only the `^x.y.z` and `>=x.y.z` alternatives these packages publish.
// An unknown range throws, so the release stays unverified.
function nodeSupported(range, node) {
  if (range === undefined) return true;
  if (!parseSemver(node)) throw Error('Node version is unreadable');
  return String(range).split('||').map(part => {
    const [, operator, minimum] = /^\s*(\^|>=)\s*(\d+\.\d+\.\d+)\s*$/.exec(part) ?? [];
    if (!minimum || (operator === '^' && minimum.startsWith('0.'))) throw Error('Node engine range is unsupported');
    return compareSemver(node, minimum) >= 0 &&
      (operator === '>=' || parseSemver(node).major === parseSemver(minimum).major);
  }).some(Boolean);
}

// When the channel release excludes the paired Node, the newest release of the
// same kind that supports it is the current compatible version.
function newestCompatible({ versions }, latest, node) {
  const requiredNode = versions[latest].engines?.node;
  if (nodeSupported(requiredNode, node)) return null;
  const label = version => parseSemver(version).prerelease.split('.')[0];
  // Search newest first and stop at the first match, so an unreadable range fails
  // only when it belongs to a release that could be newer than the match.
  const compatible = Object.keys(versions).filter(version => parseSemver(version) &&
    compareSemver(version, latest) < 0 && ['', label(latest)].includes(label(version)) &&
    !versions[version].deprecated)
    .sort((left, right) => compareSemver(right, left))
    .find(version => nodeSupported(versions[version].engines?.node, node));
  if (!compatible) throw Error('No compatible release');
  return { compatible, requiredNode };
}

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
  fetchRelease = fetch, checkGrok = checkGrokRelease, readNode = readPairedNode,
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
      let latest, registry;
      if (key === 'claude-code:cli' && ['native-latest', 'native-stable'].includes(row.releaseChannel)) {
        const channel = row.releaseChannel.slice('native-'.length);
        const response = await fetchRelease(`${claudeNativeRoot}/${channel}`, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw Error('Native Claude release metadata unavailable');
        latest = (await response.text()).trim();
      } else if (pairedNodes[key]) {
        // One response supplies both the latest tag and the versions it names.
        registry = await metadata(`https://registry.npmjs.org/${encodeURIComponent(npmPackage)}`);
        latest = registry['dist-tags'].latest;
      } else if (npmPackage) {
        const url = `https://registry.npmjs.org/-/package/${encodeURIComponent(npmPackage)}/dist-tags`;
        latest = (await metadata(url)).latest;
      } else if (key === 'agy:cli' && agyManifests[process.arch]) {
        latest = (await metadata(`${agyManifestRoot}/${agyManifests[process.arch]}.json`)).version;
      } else if (key === 'grok-build:cli') {
        latest = await checkGrok(featureDir);
      } else if (key === 'muse:cli') {
        const manifest = await metadata('https://api.meta.ai/muse-code/channels/muse-stable');
        if (manifest.channel === 'muse-stable') {
          // The CLI reports its semantic version separately from the native build suffix.
          latest = /^([0-9]+\.[0-9]+\.[0-9]+)(?:-R[0-9]+(?:\.[0-9]+)?)?$/.exec(manifest.version)?.[1];
        }
      } else if (key === 'vibe:cli') {
        latest = (await metadata('https://pypi.org/pypi/mistral-vibe/json')).info.version;
      }
      if (typeof latest === 'string' && versionPattern.test(latest)) {
        if (registry) {
          const { node, cliVersion } = await readNode(key, featureDir);
          if (cliVersion !== installed) throw Error('Paired install differs from the inspected version');
          observed.node = node;
          const held = newestCompatible(registry, latest, node);
          if (held) return { ...observed, latest, ...held,
            status: held.compatible === installed ? 'current-compatible' : 'version-drift' };
        }
        return { ...observed, latest, status: latest === installed ? 'current' : 'version-drift' };
      }
    } catch {
      // Fail the build with a component name and keep transport details private.
    }
    return { ...observed, status: 'release-unverified' };
  }));
  return {
    passed: entries.every(row => ['current', 'current-compatible', 'pinned-archive'].includes(row.status)),
    components: entries,
  };
}

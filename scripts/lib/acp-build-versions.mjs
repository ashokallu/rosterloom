import { execFile } from 'node:child_process';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const candidates = [
  ['claude-code', 'host-claude-candidate.mjs', 'describeClaudeCandidate', ['claude', 'claude-agent-acp']],
  ['codex-acp', 'host-codex-candidate.mjs', 'describeCodexCandidate', ['codex', 'codex-acp']],
  ['muse', 'host-muse-candidate.mjs', 'describeMuseCandidate', ['muse']],
  ['opencode', 'host-opencode-candidate.mjs', 'describeOpenCodeCandidate'],
  ['mcode', 'host-mcode-candidate.mjs', 'describeMcodeCandidate', ['mcode']],
  ['deepseek', 'host-deepseek-candidate.mjs', 'describeDeepSeekCandidate', ['dsh']],
  ['grok-build', 'host-grok-candidate.mjs', 'describeGrokCandidate', ['grok']],
  ['mimo', 'host-mimo-candidate.mjs', 'describeMimoCandidate'],
  ['pi', 'host-pi-candidate.mjs', 'describePiCandidate', ['pi', 'pi-acp']],
  ['qwen-code', 'host-qwen-candidate.mjs', 'describeQwenCandidate', ['qwen']],
  ['vibe', 'host-vibe-candidate.mjs', 'describeVibeCandidate', ['vibe', 'vibe-acp']],
];

// CLIs whose candidate reports the npm wrapper manifest above the executable
// Desktop resolves. A manifest proves only that the wrapper was unpacked: its
// install script can still fail to place the native executable or bin shim.
const NPM_WRAPPED_CLIS = Object.freeze({
  opencode: Object.freeze({
    component: 'cli',
    command: 'opencode',
    packageName: '@opencode/cli',
    nativePackages: Object.freeze({
      x64: '@opencode/cli-linux-x64 (or @opencode/cli-linux-x64-baseline on a CPU without AVX2)',
      arm64: '@opencode/cli-linux-arm64',
    }),
  }),
});
const SEMVER = /(?:^|[^\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(?![\w.])/;
const SCAN_LIMIT = 512;
const DESKTOP_PATH_FALLBACK = '/usr/local/bin:/usr/bin:/bin';

// Runs only `--version`, with no input, a short timeout and a small output cap.
async function probeVersion(file, pattern, env) {
  try {
    const { stdout, stderr } = await execute(file, ['--version'],
      { timeout: 5000, maxBuffer: 8192, killSignal: 'SIGKILL', env });
    const version = pattern.exec(stdout + stderr)?.[1];
    return version ? { version } : { failure: 'printed no version' };
  } catch (error) {
    if (error?.killed || error?.signal) return { failure: 'did not finish within 5 seconds' };
    if (typeof error?.code === 'number') return { failure: `exited with status ${error.code}` };
    // The file was just resolved, so ENOENT means its program loader is missing,
    // for example a musl native executable on a glibc system.
    if (error?.code === 'ENOENT') return { failure: 'could not start because its program loader is missing ' +
      '(for example, a musl build on a glibc system)' };
    if (error?.code === 'EACCES') return { failure: 'is not permitted to run' };
    return { failure: 'could not be executed' };
  }
}

async function executableVersion(file, pattern) {
  return (await probeVersion(file, pattern)).version ?? 'unknown';
}

const shown = (file, home) =>
  file === home || file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file;

async function wrapperManifest(dir, packageName) {
  try {
    const manifest = path.join(dir, 'package.json');
    if ((await stat(manifest)).size > 1024 * 1024) return null;
    const data = JSON.parse(await readFile(manifest, 'utf8'));
    return data?.name === packageName && typeof data.version === 'string' ? data.version : null;
  } catch {
    return null;
  }
}

// Look for the wrapper only in the npm prefixes whose bin directories the
// Desktop resolver searches, so an orphaned wrapper is one Desktop would use.
async function orphanedWrappers(spec, home, env) {
  const binDirs = [...(env.PATH ?? '').split(path.delimiter), path.join(home, '.local/bin'),
    '/usr/local/bin', '/usr/bin', '/bin'].filter(path.isAbsolute);
  const prefixes = new Set(binDirs.map(dir => path.dirname(dir)));
  const installs = path.join(home, '.local/share/mise/installs');
  try {
    const tools = (await readdir(installs, { withFileTypes: true })).slice(0, SCAN_LIMIT);
    for (const tool of tools) {
      if (!tool.isDirectory()) continue;
      try {
        const versions = await readdir(path.join(installs, tool.name));
        for (const version of versions.slice(0, SCAN_LIMIT)) prefixes.add(path.join(installs, tool.name, version));
      } catch { /* This tool has no readable installations. */ }
    }
  } catch { /* No mise installations. */ }

  const found = new Map();
  for (const prefix of prefixes) {
    try {
      const dir = await realpath(path.join(prefix, 'lib/node_modules', spec.packageName));
      if (found.has(dir)) continue;
      const version = await wrapperManifest(dir, spec.packageName);
      if (version) found.set(dir, version);
    } catch { /* No wrapper in this prefix. */ }
  }
  return [...found].map(([dir, version]) => ({ dir, version }))
    .sort((left, right) => left.dir.localeCompare(right.dir));
}

function repairHint(spec, version) {
  const native = spec.nativePackages[process.arch] ?? `the ${spec.packageName} native package for ${process.arch}`;
  return `Reinstall ${spec.packageName}@${version ?? '<version>'} with npm, including its optional dependency ${native}, ` +
    `then rerun this check. Remove the wrapper instead if this optional agent is not wanted.`;
}

// OpenCode detects npm ownership from the real executable's package and prefix.
// The platform package can contain identical bytes but cannot self-update.
export async function managedOpenCodeChannel(home, executable) {
  const prefix = path.join(home, '.local/share/opencode-cli/npm');
  const failure = { status: 'npm-prefix-mismatch', diagnostic:
    'Repair @opencode/cli in ~/.local/share/opencode-cli/npm and link ~/.local/bin/opencode to its bin/opencode.' };
  try {
    if (!(await lstat(prefix)).isDirectory()) return failure;
  } catch (error) {
    return error.code === 'ENOENT' ? null : failure;
  }
  try {
    const dir = path.join(prefix, 'lib/node_modules/@opencode/cli');
    const manifest = path.join(dir, 'package.json');
    if ((await stat(manifest)).size > 1024 * 1024) return failure;
    const pkg = JSON.parse(await readFile(manifest, 'utf8'));
    if (pkg.name !== '@opencode/cli' || typeof pkg.bin?.opencode !== 'string') return failure;
    const entry = path.resolve(dir, pkg.bin.opencode);
    if (path.dirname(entry) !== path.join(dir, 'bin') || executable !== entry ||
        await realpath(path.join(prefix, 'bin/opencode')) !== entry ||
        await realpath(path.join(home, '.local/bin/opencode')) !== entry) return failure;
    return { installation: 'npm-global' };
  } catch { return failure; }
}

// A present wrapper is verified only after the command Desktop resolves runs
// and reports the manifest's version. An absent CLI is not an error.
async function checkWrappedCli(spec, manifestVersion, resolveSystemExecutable, home, env, desktopEnv, desktopPathSource) {
  const pathDescription = desktopPathSource === 'supplied' ? 'the supplied Desktop PATH' : 'the conservative Desktop PATH fallback';
  let executable = null;
  try {
    executable = await resolveSystemExecutable(spec.command, { home, env: desktopEnv });
  } catch (error) {
    if (error?.code === 'SYSTEM_EXECUTABLE_AMBIGUOUS') return { installed: null, status: 'ambiguous',
      diagnostic: `Multiple OpenCode launchers match under ${pathDescription}. ` +
        'Select the intended native executable with ~/.local/bin/opencode or on Desktop’s PATH, then rerun this check.' };
  }
  const channel = spec.command === 'opencode' ? await managedOpenCodeChannel(home, executable) : null;
  if (channel?.diagnostic) return channel;
  if (!executable) {
    const shellExecutable = await resolveSystemExecutable(spec.command, { home, env }).catch(() => null);
    if (shellExecutable) {
      const supplied = desktopPathSource === 'supplied';
      return { installed: manifestVersion, status: supplied ? 'shell-only' : 'desktop-path-unverified',
        diagnostic: `${spec.command} discovery failed under ${pathDescription}. The invoking shell resolves ${shown(shellExecutable, home)}. ` +
          (supplied
            ? 'Expose the intended native executable through ~/.local/bin/opencode or Desktop’s PATH, then rerun this check.'
            : 'Set CODEX_BUILD_DESKTOP_PATH to the effective Desktop PATH and rerun this check.') };
    }
    const wrappers = await orphanedWrappers(spec, home, desktopEnv);
    if (!wrappers.length) return null;
    const { dir, version } = wrappers[0];
    const more = wrappers.length > 1 ? ` (and ${wrappers.length - 1} more)` : '';
    return { installed: version, diagnostic: `${spec.packageName} ${version} is installed at ${shown(dir, home)}${more}. ` +
      `The command lookup under ${pathDescription} cannot resolve its ${spec.command} command. ` +
      `The install script may have failed to find its native executable. ${repairHint(spec, version)}` };
  }
  const probe = await probeVersion(executable, SEMVER, desktopEnv);
  const where = shown(executable, home);
  if (probe.failure) return { installed: manifestVersion, diagnostic: `${spec.command} at ${where} ${probe.failure} ` +
    `when run with --version, so the installation is incomplete. ${repairHint(spec, manifestVersion)}` };
  if (manifestVersion && probe.version !== manifestVersion) return { installed: manifestVersion,
    diagnostic: `${spec.command} at ${where} reports ${probe.version}. The selected executable’s package manifest reports ` +
      `${manifestVersion}. Reinstall that package or select a matching executable, then rerun this check.` };
  return { installed: probe.version, ...channel };
}

export async function inspectAcpBuildVersions(featureDir) {
  const load = file => import(pathToFileURL(path.resolve(featureDir, file)).href);
  const { TESTED_ACP_VERSIONS, resolveSystemExecutable } = await load('host-system-runtime.mjs');
  const claudePath = await resolveSystemExecutable('claude').catch(() => null);
  let claudeReleaseChannel;
  if (claudePath && path.dirname(claudePath) === path.join(os.homedir(), '.local/share/claude/versions')) {
    const settingsPath = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
    let channel = 'latest';
    try {
      if ((await stat(settingsPath)).size <= 1024 * 1024 &&
          JSON.parse(await readFile(settingsPath, 'utf8')).autoUpdatesChannel === 'stable') channel = 'stable';
    } catch { /* The native installer defaults to latest. */ }
    claudeReleaseChannel = `native-${channel}`;
  }
  const { CLI_VERSION: grok } = await load('host-grok-runtime.mjs');
  const { MIMO_CLI_VERSION: mimo } = await load('host-mimo-contract.mjs');
  const { PI_TESTED_ADAPTER_VERSION: piAdapter, PI_TESTED_CLI_VERSION: pi } = await load('host-pi-system.mjs');
  const { QWEN_CLI_VERSION: qwen } = await load('host-qwen-runtime.mjs');
  const { VIBE_ACP_CLI_VERSION: vibe } = await load('host-vibe-catalog.mjs');
  const tested = {
    ...TESTED_ACP_VERSIONS,
    'grok-build': { cli: grok },
    mimo: { cli: mimo },
    pi: { adapter: piAdapter, cli: pi },
    'qwen-code': { cli: qwen },
    vibe: { cli: vibe },
  };
  const desktopPath = process.env.CODEX_BUILD_DESKTOP_PATH;
  const desktopPathSource = desktopPath === undefined ? 'fallback' : 'supplied';
  const desktopEnv = { ...process.env, PATH: desktopPath ?? DESKTOP_PATH_FALLBACK };
  const observed = await Promise.all(candidates.map(async ([kind, file, describe, commands = []]) => {
    const candidate = await load(file);
    const inventory = await candidate[describe](kind === 'opencode' ? { env: desktopEnv } : undefined);
    const hasVersion = Object.values(inventory.components).some(row => row?.installedVersion != null);
    const installed = hasVersion ? [] : await Promise.all(
      commands.map(command => resolveSystemExecutable(command).catch(() => null)));
    return [kind, inventory.components, inventory.status === 'runtime-invalid' || installed.some(Boolean)];
  }));

  // Check both optional Antigravity installations when they coexist.
  const { describeAgyCandidate, AGY_TESTED_CLI_VERSION } = await load('host-agy-candidate.mjs');
  const agy = await describeAgyCandidate();
  const [agyCli, agyServer] = await Promise.all([
    agy.cliPath && executableVersion(agy.cliPath, /^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s*$/m),
    agy.serverPath && executableVersion(agy.serverPath, /^Build label: (\S+)\s*$/m),
  ]);
  observed.push(['agy', {
    cli: { expectedVersion: AGY_TESTED_CLI_VERSION, installedVersion: agyCli },
    server: { expectedVersion: agy.components.server.expectedVersion, installedVersion: agyServer },
  }]);

  const runtime = new Map();
  if (agy.cliPath && !agyCli) runtime.set('agy\0cli', { diagnostic: 'Antigravity CLI did not report a version' });
  if (agy.serverPath && !agyServer) runtime.set('agy\0server', { diagnostic: 'Antigravity server did not report a build label' });
  const mimoEntry = observed.find(([kind]) => kind === 'mimo');
  const mimoPath = await resolveSystemExecutable('mimo').catch(() => null);
  if (mimoPath) {
    const { readConfinedMimoVersion } = await load('host-mimo-runtime.mjs');
    try {
      const bwrap = await resolveSystemExecutable('bwrap');
      mimoEntry[1].cli.installedVersion = await readConfinedMimoVersion(mimoPath, bwrap);
    } catch {
      // The build reports a broken installation below.
    }
    if (!mimoEntry[1].cli.installedVersion)
      runtime.set('mimo\0cli', { diagnostic: 'MiMo CLI version probe did not complete in its sandbox' });
  }
  for (const [kind, spec] of Object.entries(NPM_WRAPPED_CLIS)) {
    const inventory = observed.find(([name]) => name === kind)?.[1];
    if (!inventory || typeof resolveSystemExecutable !== 'function') continue;
    const result = await checkWrappedCli(spec, inventory[spec.component]?.installedVersion ?? null,
      resolveSystemExecutable, os.homedir(), process.env, desktopEnv, desktopPathSource);
    if (result) runtime.set(`${kind}\0${spec.component}`, result);
  }

  const components = observed.flatMap(([kind, inventory, invalid]) => {
    const required = Object.entries(tested[kind]);
    const installedOf = component => runtime.get(`${kind}\0${component}`)?.installed
      ?? inventory[component]?.installedVersion ?? null;
    const present = required.some(([component]) => installedOf(component) != null);
    return required.map(([component, expected]) => {
      const reported = inventory[component]?.expectedVersion ?? null;
      const installed = installedOf(component);
      const observation = runtime.get(`${kind}\0${component}`);
      if (observation?.diagnostic) return { kind, component, expected, reported, installed,
        status: observation.status ?? 'broken', diagnostic: observation.diagnostic };
      const needsVersion = installed != null || (kind !== 'agy' && present);
      const mismatch = reported !== expected || (needsVersion && installed !== expected);
      const status = invalid ? 'broken' : mismatch
        ? 'mismatch' : installed ? 'verified' : 'not-installed';
      return { kind, component, expected, reported, installed, status,
        ...(observation?.installation ? { installation: observation.installation } : {}),
        ...(kind === 'claude-code' && component === 'cli' && claudeReleaseChannel ? { releaseChannel: claudeReleaseChannel } : {}) };
    });
  });
  return {
    passed: components.every(entry => entry.status === 'verified' || entry.status === 'not-installed'),
    desktopPathSource,
    components,
  };
}

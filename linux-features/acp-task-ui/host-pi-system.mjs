import { readFile, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { assertSandboxRootExcludesHome, resolveSystemExecutable, systemFileDigest } from './host-system-runtime.mjs';
import { systemCodexAdapterTreeDigest } from './host-codex-system.mjs';

export const PI_TESTED_ADAPTER_VERSION = '0.0.36';
export const PI_TESTED_CLI_VERSION = '1.10.0';

export function systemPiIdentityDigest(system) {
  if (!system || typeof system !== 'object') throw TypeError('Pi system identity is required');
  return createHash('sha256').update(JSON.stringify(system)).digest('hex');
}

async function packageForEntry(entry, expected) {
  let current = path.dirname(entry);
  for (let depth = 0; depth < 12 && current !== path.dirname(current); depth++, current = path.dirname(current)) {
    try {
      const pkg = JSON.parse(await readFile(path.join(current, 'package.json'), 'utf8'));
      if (pkg?.name === expected) return { root: await realpath(current), pkg };
    } catch { /* try the next parent */ }
  }
  return null;
}

// Mount only declared production dependencies, including packages npm placed
// beside the adapter instead of beneath it. Nested dependencies remain in the
// package mounts; the explicit sibling mounts also cover hoisted packages.
export async function piAdapterDependencyMounts(adapterPackageRoot, { home = os.homedir() } = {}) {
  const queue = [await realpath(adapterPackageRoot)], seen = new Set(), mounts = new Map();
  while (queue.length) {
    if (seen.size >= 8192) throw Error('Pi ACP dependency graph exceeds the inspection limit');
    const directory = queue.shift();
    if (seen.has(directory)) continue;
    seen.add(directory);
    const metadata = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
    const dependencies = { ...metadata.dependencies, ...metadata.optionalDependencies, ...metadata.peerDependencies };
    for (const name of Object.keys(dependencies).sort()) {
      if (!/^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/.test(name)) throw Error('Pi ACP dependency name is invalid');
      let parent = directory, resolved = null;
      while (true) {
        try {
          const candidate = await realpath(path.join(parent, 'node_modules', name));
          if ((await stat(path.join(candidate, 'package.json'))).isFile()) { resolved = candidate; break; }
        } catch { /* Try the next Node resolution ancestor. */ }
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
      if (resolved === null) continue;
      await assertSandboxRootExcludesHome(resolved, home, 'Pi ACP');
      queue.push(resolved);
      // Dependencies physically nested under this package travel with its
      // mount and can legitimately have different versions in other packages.
      const nestedRoot = path.join(directory, 'node_modules') + path.sep;
      if (name !== 'pi-acp' && !resolved.startsWith(nestedRoot)) {
        if (mounts.has(name) && mounts.get(name) !== resolved)
          throw Error(`Pi ACP dependency ${name} has conflicting installations that cannot be mounted safely`);
        mounts.set(name, resolved);
      }
    }
  }
  return Object.freeze([...mounts].map(([name, source]) => Object.freeze({ name, source })));
}

export function piAdapterDependencyArgs(mounts = []) {
  if (!Array.isArray(mounts)) throw Error('Pi ACP dependency mounts are invalid');
  const scopeDirs = new Set(), args = [];
  for (const mount of mounts) {
    if (!mount || !/^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/.test(mount.name ?? '') ||
        typeof mount.source !== 'string' || !path.isAbsolute(mount.source) || path.normalize(mount.source) !== mount.source)
      throw Error('Pi ACP dependency mount is invalid');
    if (mount.name.startsWith('@')) {
      const scope = mount.name.split('/')[0];
      if (!scopeDirs.has(scope)) { scopeDirs.add(scope); args.push('--dir', '/opt/pi-acp/node_modules/' + scope); }
    }
    args.push('--ro-bind', mount.source, '/opt/pi-acp/node_modules/' + mount.name);
  }
  return args;
}

// Support the common explicit mise wrapper without executing a shell script or
// guessing from an unrelated Node on PATH. More complex wrappers need a direct
// system Pi executable so the chosen package can be resolved honestly.
async function resolveMisePiWrapper(command, home) {
  const info = await stat(command);
  if (!info.isFile() || info.size > 4096) throw Error('Pi system wrapper layout is unsupported');
  const lines = (await readFile(command, 'utf8')).split(/\r?\n/u)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (lines.length !== 1) throw Error('Pi system wrapper layout is unsupported');
  const word = '(?:"([^"\\n]+)"|([^\\s"\'`]+))';
  const pattern = new RegExp(`^exec\\s+${word}\\s+exec\\s+node@([0-9]+\\.[0-9]+\\.[0-9]+)\\s+--\\s+${word}\\s+(?:"\\$@"|\\$@)$`, 'u');
  const match = pattern.exec(lines[0]);
  if (!match) throw Error('Pi system wrapper layout is unsupported');
  const expand = value => {
    const absolute = value.startsWith('$HOME/') ? path.join(home, value.slice(6)) : value;
    if (!path.isAbsolute(absolute) || path.normalize(absolute) !== absolute || /[\x00-\x1f`;$&|<>()*?\\]/u.test(absolute))
      throw Error('Pi system wrapper layout is unsupported');
    return absolute;
  };
  const mise = expand(match[1] ?? match[2]);
  const version = match[3];
  const selectedPi = expand(match[4] ?? match[5]);
  const expectedBinSuffix = path.join('mise', 'installs', 'node', version, 'bin');
  if (path.basename(mise) !== 'mise' || path.basename(selectedPi) !== 'pi' ||
      !path.dirname(selectedPi).endsWith(path.sep + expectedBinSuffix))
    throw Error('Pi system wrapper layout is unsupported');
  const [miseInfo, node, cli] = await Promise.all([
    stat(mise), realpath(path.join(path.dirname(selectedPi), 'node')), realpath(selectedPi),
  ]);
  const nodeInfo = await stat(node);
  if (!miseInfo.isFile() || !(miseInfo.mode & 0o111) || !nodeInfo.isFile() || !(nodeInfo.mode & 0o111))
    throw Error('Pi system wrapper tools are unavailable');
  return { cli, node };
}

// Resolve the user's Pi and pi-acp installations without consulting a
// Desktop-owned private runtime.
export async function inspectSystemPi({ home = os.homedir(), env = process.env } = {}) {
  const [command, adapter, bwrap] = await Promise.all([
    resolveSystemExecutable('pi', { home, env }), resolveSystemExecutable('pi-acp', { home, env }),
    resolveSystemExecutable('bwrap', { home, env }),
  ]);
  let socat;
  try { socat = await resolveSystemExecutable('socat', { home, env }); }
  catch { socat = await resolveSystemExecutable('socat1', { home, env }); }
  const adapterPackage = await packageForEntry(adapter, 'pi-acp');
  if (!adapterPackage || adapter !== path.join(adapterPackage.root, 'dist/index.js'))
    throw Error('Pi ACP system adapter layout is unsupported');
  let cliPackage = await packageForEntry(command, '@earendil-works/pi-coding-agent');
  let node;
  if (!cliPackage) {
    const wrapper = await resolveMisePiWrapper(command, home);
    cliPackage = await packageForEntry(wrapper.cli, '@earendil-works/pi-coding-agent');
    node = wrapper.node;
  } else node = await resolveSystemExecutable('node', { home, env });
  if (!cliPackage) throw Error('Pi system CLI package is unavailable');
  await Promise.all([assertSandboxRootExcludesHome(adapterPackage.root, home, 'Pi ACP'),
    assertSandboxRootExcludesHome(cliPackage.root, home, 'Pi CLI')]);
  const cli = await realpath(path.join(cliPackage.root, 'dist/bundle/cli.js'));
  const adapterRoot = path.dirname(path.dirname(adapterPackage.root));
  if (path.join(adapterRoot, 'node_modules/pi-acp/dist/index.js') !== adapter)
    throw Error('Pi ACP system dependency layout is unsupported');
  const [nodeSha256, cliSha256, adapterSha256, bwrapSha256, socatSha256, commandSha256, adapterDependencyMounts, adapterTreeSha256] = await Promise.all([
    ...[node, cli, adapter, bwrap, socat, command].map(systemFileDigest),
    piAdapterDependencyMounts(adapterPackage.root, { home }), systemCodexAdapterTreeDigest(adapterPackage.root),
  ]);
  const version = value => typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : 'unknown';
  return Object.freeze({ command, adapter, adapterRoot, adapterDependencyMounts, adapterTreeSha256, piRoot: cliPackage.root, node, cli, bwrap, socat,
    nodeSha256, cliSha256, adapterSha256, bwrapSha256, socatSha256, commandSha256,
    cliVersion: version(cliPackage.pkg.version), adapterVersion: version(adapterPackage.pkg.version) });
}

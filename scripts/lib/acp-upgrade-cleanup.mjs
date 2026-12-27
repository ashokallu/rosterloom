import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { inspectRuntimeConsumers } from './acp-runtime-consumers.mjs';
import { mountPoints } from './build-cleanup.mjs';
import { processUse } from './build-process-audit.mjs';

// Only side-by-side layouts whose previous active installation we witnessed.
// npm global prefixes, vendor-managed stores and ACP profile roots are opaque.
const routes = [
  { kind: 'qwen-code', component: 'cli', command: 'qwen', parent: 'lib',
    pattern: /^qwen-code-(\d+\.\d+\.\d+)(?:\.[A-Za-z0-9]{8})?$/,
    entry: 'lib/node_modules/@qwen-code/qwen-code/cli-entry.js', pkg: '@qwen-code/qwen-code',
    files: ['bin', 'lib'] },
  { kind: 'opencode', component: 'cli', command: 'opencode', parent: 'share/opencode-cli',
    pattern: /^(\d+\.\d+\.\d+)\.[A-Za-z0-9]{8}$/,
    entry: 'node_modules/@opencode/cli-linux-ARCH/bin/opencode',
    files: ['node_modules', 'package.json', 'package-lock.json'] },
  { kind: 'agy', component: 'server', command: 'agy_acp_server.par', parent: 'share/antigravity-acp',
    pattern: /^(\d+\.\d+\.\d+)$/, entry: 'agy_acp_server.par',
    files: ['agy_acp_server.par', 'localharness_external', 'provenance.json'] },
];

function requireSafe(ok) {
  if (!ok) throw Error('unverified');
}

function newer(a, b) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  const index = left.findIndex((n, i) => n !== right[i]);
  return index >= 0 && left[index] > right[index];
}

function installation(route, root, name, version) {
  const dir = path.join(root, name);
  requireSafe(fs.realpathSync(dir) === dir && fs.lstatSync(dir).isDirectory());
  const entries = fs.readdirSync(dir);
  requireSafe(entries.every(file => route.files.includes(file)));
  const entry = route.entry.replace('ARCH', process.arch);
  const executable = path.join(dir, entry);
  requireSafe(fs.realpathSync(executable) === executable && fs.statSync(executable).isFile());
  fs.accessSync(executable, fs.constants.X_OK);
  if (route.component === 'server') {
    requireSafe(fs.lstatSync(path.join(dir, 'localharness_external')).isFile());
  } else {
    const pkg = route.pkg ?? '@opencode/cli-linux-' + process.arch;
    const manifest = path.join(dir, route.pkg ? 'lib' : '', 'node_modules', pkg, 'package.json');
    requireSafe(fs.realpathSync(manifest) === manifest && fs.statSync(manifest).size < 1024 * 1024);
    const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    requireSafe(data.name === pkg && data.version === version);
  }
  return { dir, executable };
}

function existingPath(file) {
  try { return fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function samePath(left, right) {
  return left && right && left.dev === right.dev && left.ino === right.ino && left.ctimeNs === right.ctimeNs;
}

// Detect replacements and files added since the previous successful selection.
// Never traverse links or a mounted subtree, even to fingerprint it.
function fingerprint(dir) {
  const device = fs.lstatSync(path.dirname(dir), { bigint: true }).dev;
  requireSafe(!mountPoints('/proc').some(p => p === dir || p.startsWith(dir + '/')));
  const hash = createHash('sha256');
  function visit(file) {
    const s = fs.lstatSync(file, { bigint: true });
    requireSafe(s.dev === device && s.uid === BigInt(process.getuid()) &&
      (s.isDirectory() || s.isFile() || s.isSymbolicLink()));
    hash.update(JSON.stringify([file, String(s.ino), String(s.ctimeNs), String(s.size)]));
    if (s.isDirectory()) for (const name of fs.readdirSync(file).sort()) {
      requireSafe(!['.git', '.env', 'credentials'].includes(name));
      visit(path.join(file, name));
    }
  }
  visit(dir);
  return hash.digest('hex');
}

function unused(live, kind) {
  return live?.verified === true && live.counts && typeof live.counts === 'object' &&
    !Array.isArray(live.counts) && Object.values(live.counts).every(n => Number.isSafeInteger(n) && n >= 0) &&
    !live.counts[kind];
}

function checkLinks(bin, old, current, command, env) {
  requireSafe(fs.realpathSync(path.join(bin, command)) === current);
  for (const folder of new Set([bin, ...(env.PATH || '').split(':'), ...(env.CODEX_BUILD_DESKTOP_PATH || '').split(':')])) {
    if (!folder || !fs.existsSync(folder)) continue;
    const resolved = fs.realpathSync(folder);
    requireSafe(resolved !== old && !resolved.startsWith(old + '/'));
    for (const name of folder === bin ? fs.readdirSync(bin) : [command]) {
      const link = path.join(folder, name);
      if (!fs.existsSync(link)) continue;
      const dest = fs.realpathSync(link);
      requireSafe(dest !== old && !dest.startsWith(old + '/'));
    }
  }
}

export async function trackAcpUpgrades(featureDir, versions, gate, {
  home = os.homedir(), env = process.env, consumers = inspectRuntimeConsumers,
  audit = processUse, resolveCommand,
} = {}) {
  const results = [];
  const verified = gate.state === 'ACP_REFRESH_NOT_REQUIRED' && gate.inventory?.passed;
  if (!versions.passed || (!verified && gate.state !== 'ACP_REFRESH_SAFE_TO_UPDATE')) return results;
  const local = path.join(home, '.local');
  const bin = path.join(local, 'bin');
  const state = path.join(local, 'state/rosterloom/acp-upgrades');
  for (const route of routes) {
    const { kind, component, command } = route;
    const matches = r => r.kind === kind && r.component === component;
    const row = versions.components.find(matches);
    if (row?.status !== 'verified') continue;
    if (kind === 'opencode' && row.installation === 'npm-global') {
      results.push({ kind, component, outcome: 'npm-managed' });
      continue;
    }
    const result = { kind, component, outcome: 'held' };
    results.push(result);
    try {
      const version = row.installed;
      const release = gate.inventory.components.find(matches);
      requireSafe(version && version === row.expected && version === release.installed);
      if (verified) requireSafe(['current', 'current-compatible', 'pinned-archive'].includes(release.status));
      const root = path.join(local, route.parent);
      const link = path.join(bin, command);
      requireSafe(fs.lstatSync(link).isSymbolicLink());
      const name = path.relative(root, fs.realpathSync(link)).split(path.sep)[0];
      requireSafe(route.pattern.exec(name)?.[1] === version);
      const current = installation(route, root, name, version);
      const resolve = resolveCommand ?? (await import(pathToFileURL(
        path.resolve(featureDir, 'host-system-runtime.mjs')).href)).resolveSystemExecutable;
      const checkCurrent = async () => {
        for (const PATH of new Set([env.PATH, env.CODEX_BUILD_DESKTOP_PATH ?? env.PATH])) {
          requireSafe(await resolve(command, { home, env: { ...env, PATH } }) === current.executable);
        }
        requireSafe(fs.realpathSync(link) === current.executable);
      };
      await checkCurrent();
      fs.mkdirSync(state, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(state);
      requireSafe(fs.realpathSync(state) === state && st.uid === process.getuid() && !(st.mode & 0o077));
      // One independent receipt per selected installation. A held predecessor
      // must not prevent recording the next successful upgrade.
      const receipt = value => kind + '-' + createHash('sha256').update(value).digest('hex') + '.json';
      const record = path.join(state, receipt(name));
      const pending = fs.readdirSync(state).filter(file =>
        file.startsWith(kind + '-') && file.endsWith('.json') && file !== receipt(name));
      if (!fs.existsSync(record)) {
        const digest = fingerprint(current.dir);
        const temp = record + '.' + randomUUID();
        fs.writeFileSync(temp, JSON.stringify({ version, name, digest }), { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, record);
        result.outcome = 'tracked';
      } else {
        result.outcome = 'unchanged';
      }
      if (!pending.length) continue;
      result.held = 0;
      result.inUse = 0;
      result.unfenced = 0;
      result.auditIncomplete = 0;
      result.absent = 0;
      result.changed = 0;
      result.receiptErrors = 0;
      for (const file of pending) {
        try {
          requireSafe(verified);
          const saved = path.join(state, file);
          const stat = existingPath(saved);
          requireSafe(stat?.isFile() && stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o077n) && stat.size < 4096n);
          const prior = JSON.parse(fs.readFileSync(saved, 'utf8'));
          requireSafe(typeof prior.name === 'string' && route.pattern.exec(prior.name)?.[1] === prior.version &&
            file === receipt(prior.name) && newer(version, prior.version));
          const old = path.join(root, prior.name);
          requireSafe(old !== current.dir && fs.realpathSync(root) === root);
          await checkCurrent();
          if (!existingPath(old)) {
            result.absent++;
            try {
              requireSafe(samePath(stat, existingPath(saved)) && !existingPath(old));
              fs.unlinkSync(saved);
            } catch {
              result.receiptErrors++;
            }
            continue;
          }
          requireSafe(unused(await consumers(), kind));
          checkLinks(bin, old, current.executable, command, env);
          requireSafe(unused(await consumers(), kind));
          checkLinks(bin, old, current.executable, command, env);
          const checked = existingPath(old);
          requireSafe(checked?.isDirectory() && fs.realpathSync(old) === old);
          if (fingerprint(old) !== prior.digest) {
            // Includes interrupted removal by an earlier version. Keep the
            // receipt and all remaining files for inspection.
            result.changed++;
            continue;
          }
          let usage;
          try { usage = audit(old, '/proc'); }
          catch { result.auditIncomplete++; throw Error('unverified'); }
          requireSafe(samePath(checked, existingPath(old)) && fs.realpathSync(link) === current.executable);
          if (usage === 'in-use') result.inUse++;
          else if (usage === 'clear') result.unfenced++;
          else result.auditIncomplete++;
          // Neither launcher links nor a process scan fence a subsequent
          // open through an absolute path. Preserve the installation.
          result.held++;
        } catch {
          result.held++;
        }
      }
      result.outcome = result.receiptErrors ? 'receipt-error' : result.changed ? 'changed' :
        result.held ? 'held' : 'absent';
    } catch {
      // Never fail a verified upgrade or disclose runtime or session paths.
    }
  }
  return results;
}

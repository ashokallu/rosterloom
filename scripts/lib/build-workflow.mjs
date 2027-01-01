import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const upstream = require('./upstream-linux-package.js');
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";
export const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
export function fileHash(file) {
  const h = createHash('sha256'), fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw Error('BUILD_REGULAR_FILE_REQUIRED');
    if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('BUILD_FILE_CHANGED');
    const buffer = Buffer.allocUnsafe(256 * 1024);
    const length = Number(before.size); let offset = 0;
    while (offset < length) {
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, length - offset), offset);
      if (!n) throw Error('BUILD_FILE_CHANGED');
      h.update(buffer.subarray(0, n)); offset += n;
    }
    const extra = fs.readSync(fd, buffer, 0, 1, offset);
    const after = fs.fstatSync(fd, { bigint: true });
    const named = fs.lstatSync(file, { bigint: true });
    const fields = ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
    if (extra !== 0 || !named.isFile() ||
        fields.some(field => before[field] !== after[field] || before[field] !== named[field]))
      throw Error('BUILD_FILE_CHANGED');
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}
export function writeNew(file, value) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
export function readJson(file, maximum = 2 * 1024 * 1024) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || st.size > maximum) throw Error('BUILD_JSON_UNSAFE');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
export function privateDirectory(dir) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || fs.realpathSync(dir) !== dir ||
      st.uid !== process.getuid() || (st.mode & 0o077)) throw Error('BUILD_PRIVATE_DIRECTORY_REQUIRED');
}
export function assertAbsent(file) {
  try { fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw Error('BUILD_OUTPUT_ALREADY_EXISTS');
}
export function managedBuildRoots() {
  const home = process.env.HOME;
  const cacheHome = process.env.XDG_CACHE_HOME || (home && path.join(home, '.cache'));
  if (!cacheHome) return [];
  const roots = [path.join(cacheHome, 'codex-desktop-dev')];
  if (home) roots.push(path.join(home, '.local/state/codex-builds'));
  return roots;
}
export function isManagedBuildRun(run, repo) {
  if (!path.isAbsolute(run ?? '') || path.normalize(run) !== run ||
      run === repo || run.startsWith(repo + path.sep)) return false;
  return managedBuildRoots().some(root => fs.existsSync(root) && fs.realpathSync(root) === root && run.startsWith(root + path.sep));
}
export function assertPlanPaths(plan, repo) {
  privateDirectory(plan.run); privateDirectory(plan.tmp); privateDirectory(plan.work);
  if (!isManagedBuildRun(plan.run, repo) ||
      plan.tmp !== path.join(plan.run, 't') || plan.work !== path.join(plan.run, 'work') ||
      Buffer.byteLength(plan.tmp) > 50 || !/^\d[0-9A-Za-z.+:~-]*$/.test(plan.packageVersion ?? ''))
    throw Error('BUILD_PLAN_PATH_INVALID');
  const tag = plan.pin.commit.slice(0, 8) + '-' + path.basename(plan.run);
  if (plan.app !== path.join(repo, 'codex-app-build-' + tag) ||
      plan.packageRoot !== path.join(repo, 'dist/deb-root-build-' + tag) ||
      plan.deb !== path.join(repo, `dist/rosterloom_${plan.packageVersion}_${plan.upstream.architecture}.deb`))
    throw Error('BUILD_PLAN_PATH_INVALID');
  for (const dir of [repo, path.join(repo, 'dist')])
    if (fs.realpathSync(dir) !== dir) throw Error('BUILD_OUTPUT_PARENT_UNSAFE');
  assertIgnoredOutputs(repo, plan.app, plan.packageRoot, plan.deb);
}
export function assertIgnoredOutputs(repo, app, packageRoot, deb) {
  const base = path.basename(app);
  for (const target of [app + '/', packageRoot + '/', deb,
    path.join(repo, '.' + base + '.candidate-preflight') + '/',
    path.join(repo, '.' + base + '.promotion.lock'), path.join(repo, '.' + base + '.promotion.json'),
    path.join(repo, base + '.backup-preflight') + '/']) {
    try { git(repo, 'check-ignore', '--no-index', '-q', '--', target); }
    catch { throw Error('BUILD_TRANSACTION_PATH_NOT_IGNORED'); }
  }
}
// repo.md: this branch is Rosterloom's development source and Rosterloom's
// origin/main is a separate public history, so its baseline is the wrapper upstream.
const DEVELOPMENT_BRANCH = 'local/codex-stable-features-20260819';
const githubRemote = slug => new RegExp(`^(https://github\\.com/|git@github\\.com:|ssh://git@github\\.com/)${slug}(\\.git)?/?$`);
const ROSTERLOOM_ORIGIN = githubRemote('ashokallu/rosterloom');
const WRAPPER_UPSTREAM = githubRemote('ilysenko/codex-desktop-linux');
// get-url applies insteadOf rewrites: it names what ls-remote will really contact.
const remoteUrl = (repo, remote) => {
  try { return git(repo, 'remote', 'get-url', remote); } catch { return null; }
};
const usesWrapperBaseline = (repo, branch) => branch === DEVELOPMENT_BRANCH &&
  ROSTERLOOM_ORIGIN.test(remoteUrl(repo, 'origin') ?? '');
// Only strict-final validation needs this ref, and it rejects a null tip.
function upstreamMainRef(repo) {
  try { return git(repo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/upstream/main'); }
  catch { return null; }
}
export function sourcePin(repo, featureConfig) {
  if (git(repo, 'status', '--porcelain=v1')) throw Error('BUILD_CLEAN_COMMIT_REQUIRED');
  const branch = git(repo, 'branch', '--show-current');
  return { repo: fs.realpathSync(repo), commit: git(repo, 'rev-parse', 'HEAD'),
    branch, originMain: git(repo, 'rev-parse', 'origin/main'),
    ...(usesWrapperBaseline(repo, branch) && { upstreamMain: upstreamMainRef(repo) }),
    featureConfig, featureSha256: fileHash(featureConfig) };
}
export function assertSourceFreshness(pin, lsRemote = (repo, remote) => git(repo, 'ls-remote', remote, 'refs/heads/main')) {
  const liveTip = remote => lsRemote(pin.repo, remote).trim().split(/\s/)[0];
  const assertAncestor = (baseline, code) => {
    try { git(pin.repo, 'merge-base', '--is-ancestor', baseline, pin.commit); }
    catch { throw Error(code); }
  };
  if (liveTip('origin') !== pin.originMain) throw Error('BUILD_ORIGIN_REFRESH_REQUIRED');
  if (!usesWrapperBaseline(pin.repo, pin.branch)) return assertAncestor(pin.originMain, 'BUILD_ORIGIN_MERGE_REQUIRED');
  if (!WRAPPER_UPSTREAM.test(remoteUrl(pin.repo, 'upstream') ?? '')) throw Error('BUILD_UPSTREAM_REMOTE_MISMATCH');
  if (!pin.upstreamMain || liveTip('upstream') !== pin.upstreamMain) throw Error('BUILD_UPSTREAM_REFRESH_REQUIRED');
  assertAncestor(pin.upstreamMain, 'BUILD_UPSTREAM_MERGE_REQUIRED');
}
export function assertSourcePin(pin) {
  if (JSON.stringify(sourcePin(pin.repo, pin.featureConfig)) !== JSON.stringify(pin)) throw Error('BUILD_INPUTS_CHANGED');
}
export function verifySignedInput({ repo, signedDir, upstreamDeb, architecture }) {
  architecture = upstream.mapMachineArch(architecture);
  const key = path.join(signedDir, 'codex-linux-repository-key.gpg');
  const pinned = Buffer.from(fs.readFileSync(path.join(repo, 'assets/openai-codex-linux-repository-key.gpg.base64'), 'utf8').replace(/\s/g, ''), 'base64');
  if (!fs.readFileSync(key).equals(pinned)) throw Error('BUILD_REPOSITORY_KEY_CHANGED');
  const release = upstream.parseReleaseSha256(upstream.verifyInRelease(path.join(signedDir, 'InRelease'), key));
  const packages = path.join(signedDir, `Packages.${architecture}`);
  const expected = release.get(`main/binary-${architecture}/Packages`);
  if (!expected) throw Error('BUILD_SIGNED_INDEX_MISSING');
  upstream.verifyIndexedFile(packages, expected, 'signed Packages');
  const metadata = upstream.selectChatgptPackage(fs.readFileSync(packages, 'utf8'), architecture);
  if (fs.statSync(upstreamDeb).size !== metadata.size || fileHash(upstreamDeb) !== metadata.sha256)
    throw Error('BUILD_UPSTREAM_PACKAGE_CHANGED');
  return metadata;
}

export const helperSpecs = [
  { id: 'sigchld', env: 'CODEX_SIGCHLD_GUARD_SOURCE', staged: '.codex-linux/lib/libcodex-sigchld-guard.so', relative: 'launcher/sigchld-guard/prebuilt/libcodex-sigchld-guard.so', inputs: ['launcher/sigchld-guard'], always: true },
  { id: 'computer-use', env: 'CODEX_COMPUTER_USE_BINARY_SOURCE', staged: 'resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux', relative: 'target/release/codex-computer-use-linux', features: ['computer-use-linux'], inputs: ['computer-use-linux'], workspaceCargo: true },
  { id: 'cosmic', env: 'CODEX_COMPUTER_USE_COSMIC_BINARY_SOURCE', staged: 'resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-cosmic', relative: 'target/release/codex-computer-use-cosmic', features: ['computer-use-linux'], inputs: ['computer-use-linux'], workspaceCargo: true },
  { id: 'indicator', env: 'CODEX_COMPUTER_USE_INDICATOR_BINARY_SOURCE', staged: 'resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-indicator', relative: 'target/release/codex-computer-use-indicator', features: ['computer-use-linux'], inputs: ['computer-use-linux'], workspaceCargo: true },
  { id: 'dictation', env: 'CODEX_GLOBAL_DICTATION_LINUX_SOURCE', staged: 'resources/native/codex-global-dictation-linux', relative: 'global-dictation-linux/target/release/codex-global-dictation-linux', features: ['global-dictation'], inputs: ['global-dictation-linux'] },
  { id: 'read-aloud', env: 'CODEX_LINUX_READ_ALOUD_MCP_SOURCE', staged: 'resources/plugins/openai-bundled/plugins/read-aloud/bin/codex-read-aloud-linux', relative: 'target/release/codex-read-aloud-linux', features: ['read-aloud-mcp'], inputs: ['read-aloud-linux'], workspaceCargo: true },
  { id: 'record-replay', env: 'CODEX_RECORD_REPLAY_LINUX_SOURCE', staged: 'resources/native/codex-record-replay-linux', relative: 'target/release/codex-record-replay-linux', features: ['record-and-replay', 'chronicle-skysight'], inputs: ['record-replay-linux', 'computer-use-linux'], workspaceCargo: true },
  { id: 'reaper', env: 'CODEX_MCP_HELPER_REAPER_SOURCE', staged: '.codex-linux/mcp-helper-reaper/codex-mcp-helper-reaper', relative: 'linux-features/mcp-helper-reaper/reaper/target/release/codex-mcp-helper-reaper', features: ['mcp-helper-reaper'], inputs: ['linux-features/mcp-helper-reaper/reaper'] },
  // The pinned Rust checkout is transformed only by these two patches. Staging
  // version pins, docs and JS tests do not change the already compiled CLI.
  { id: 'structured-decisions', env: 'CODEX_STRUCTURED_USER_DECISIONS_SOURCE', staged: 'resources/codex', relative: 'linux-features/structured-user-decisions/target/release/codex', features: ['structured-user-decisions', 'project-codex-skills-only'], inputs: [
    'linux-features/structured-user-decisions/build-source.sh',
    'linux-features/structured-user-decisions/rust-toolchain-version',
    'linux-features/structured-user-decisions/patch-digest.sh',
    'linux-features/structured-user-decisions/codex-0.181.0-alpha.34.patch',
    'linux-features/project-codex-skills-only/codex-0.181.0-alpha.34.patch',
  ] },
  // This helper is compiled by its own tracked build.sh. The per-helper record
  // binds those tracked inputs and the delivered bytes; it is comparison data,
  // not binary provenance by itself.
  { id: 'acp-scope-gate', env: 'CODEX_HOST_SCOPE_GATE_SOURCE', staged: '.codex-linux/features/acp-task-ui/host-scope-gate',
    relative: 'linux-features/acp-task-ui/host-scope-gate/target/release/codex-acp-scope-gate',
    features: ['acp-task-ui'], inputs: [
      'linux-features/acp-task-ui/host-scope-gate/gate.c',
      'linux-features/acp-task-ui/host-scope-gate/build.sh',
    ], requireSources: true },
];
export const requiredHelpers = enabled => helperSpecs.filter(spec => spec.always || spec.features.some(id => enabled.includes(id)));
// Called after a source build whose helper inputs the operator has attested.
// The pinned CLI and gate keep their separately recorded expected digests.
export function recordStagedHelpers(appDir, enabled, sourceCommit, prior = {}) {
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) throw Error('BUILD_HELPER_SOURCE_PROVENANCE_INVALID');
  return Object.fromEntries(requiredHelpers(enabled).map(spec => {
    const file = path.join(appDir, spec.staged);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (spec.id !== 'sigchld' && !(stat.mode & 0o111))) {
      throw Error('BUILD_HELPER_MISSING:' + spec.id);
    }
    const sha256 = fileHash(file);
    if (spec.id === 'acp-scope-gate' &&
        (prior.gate?.sourceCommit !== sourceCommit || prior.gate?.sha256 !== sha256)) {
      throw Error('BUILD_HELPER_HASH_MISMATCH:' + spec.id);
    }
    if (spec.id === 'structured-decisions' && prior.cliSha256 !== sha256) {
      throw Error('BUILD_HELPER_HASH_MISMATCH:' + spec.id);
    }
    return [spec.id, { sourceCommit, sha256 }];
  }));
}

const helperInputs = spec => [...(spec.workspaceCargo ? ['Cargo.toml', 'Cargo.lock'] : []), ...spec.inputs];
function assertCliStartupContract(file) {
  let help;
  try {
    help = execFileSync(file, ['app-server', '--print-startup-config', '--startup-client-info',
      JSON.stringify({ name: 'codex_desktop', title: 'Codex Desktop', version: 'compatibility-check' }), '--help'],
    { encoding: 'utf8', timeout: 10000, maxBuffer: 262144, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { throw Error('BUILD_CLI_STARTUP_CONTRACT_INCOMPATIBLE'); }
  if (!['--print-startup-config', '--startup-client-info', '--startup-sign-out'].every(flag => help.includes(flag)))
    throw Error('BUILD_CLI_STARTUP_CONTRACT_INCOMPATIBLE');
}
function helperSourceRecords(info, required) {
  if (!Object.hasOwn(info, 'helperSources')) {
    const strict = required.filter(spec => spec.requireSources).map(spec => spec.id);
    if (strict.length) throw Error('BUILD_HELPER_SOURCE_PROVENANCE_REQUIRED:' + strict.join(','));
    return null;
  }
  const sources = info.helperSources;
  if (!sources || typeof sources !== 'object' || Array.isArray(sources) ||
      JSON.stringify(Object.keys(sources).sort()) !== JSON.stringify(required.map(spec => spec.id).sort()))
    throw Error('BUILD_HELPER_SOURCE_COVERAGE_INVALID');
  for (const source of Object.values(sources)) {
    if (!source || typeof source !== 'object' || Array.isArray(source) ||
        JSON.stringify(Object.keys(source).sort()) !== JSON.stringify(['sha256', 'sourceCommit']) ||
        !/^[a-f0-9]{40}$/.test(source.sourceCommit ?? '') || !/^[a-f0-9]{64}$/.test(source.sha256 ?? ''))
      throw Error('BUILD_HELPER_SOURCE_PROVENANCE_INVALID');
  }
  return sources;
}
export function captureHelpers(repo, root, enabled) {
  const provenance = path.join(root, '.codex-linux/source-info.json');
  const info = readJson(provenance);
  if (!/^[a-f0-9]{40}$/.test(info.commit ?? '')) throw Error('BUILD_HELPER_PROVENANCE_INVALID');
  let buildProvenance;
  if (info.dirty !== false) {
    // Packaged builders omit worktree state; the enclosing app must attest it.
    if (info.dirty !== null || info.provenance !== 'packaged-update-builder' || path.basename(root) !== 'update-builder')
      throw Error('BUILD_HELPER_PROVENANCE_INVALID');
    const file = path.join(path.dirname(root), '.codex-linux/build-info.json');
    const app = readJson(file);
    if (app.appIdentity?.id !== 'rosterloom' || app.source?.commit !== info.commit || app.source?.dirty !== false)
      throw Error('BUILD_HELPER_PROVENANCE_INVALID');
    buildProvenance = { file, sha256: fileHash(file) };
  }
  git(repo, 'cat-file', '-e', info.commit + '^{commit}');
  const required = requiredHelpers(enabled), sources = helperSourceRecords(info, required);
  return required.map(spec => {
    const sourceCommit = sources?.[spec.id].sourceCommit ?? info.commit;
    try { git(repo, 'cat-file', '-e', sourceCommit + '^{commit}'); }
    catch { throw Error('BUILD_HELPER_SOURCE_PROVENANCE_INVALID:' + spec.id); }
    const inputs = helperInputs(spec);
    if (git(repo, 'diff', '--name-only', sourceCommit, 'HEAD', '--', ...inputs)) throw Error('BUILD_HELPER_SOURCE_CHANGED:' + spec.id);
    const file = path.join(root, spec.relative), st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || (spec.id !== 'sigchld' && !(st.mode & 0o111)))
      throw Error('BUILD_HELPER_MISSING:' + spec.id);
    // The production gate staging verifier refuses hard links, symlinked
    // ancestors, foreign ownership and writable or privileged source modes.
    // Catch those same input defects before a full app build starts.
    if (spec.id === 'acp-scope-gate' && (st.nlink !== 1 || fs.realpathSync(file) !== file ||
        st.uid !== 0 && st.uid !== process.getuid() || (st.mode & 0o7022) !== 0))
      throw Error('BUILD_HELPER_SOURCE_UNSAFE:' + spec.id);
    const sha256 = fileHash(file);
    if (sources && sources[spec.id].sha256 !== sha256) throw Error('BUILD_HELPER_HASH_MISMATCH:' + spec.id);
    const cliProvenance = spec.id === 'structured-decisions' ? path.join(path.dirname(file), 'source-provenance.json') : null;
    if (cliProvenance && readJson(cliProvenance).sha256 !== sha256) throw Error('BUILD_CLI_PROVENANCE_CHANGED');
    if (cliProvenance) assertCliStartupContract(file);
    return { id: spec.id, env: spec.env, file, sha256, sourceCommit,
      ...(cliProvenance ? { cliProvenance, cliProvenanceSha256: fileHash(cliProvenance) } : {}),
      provenance, provenanceSha256: fileHash(provenance), ...(buildProvenance ? { buildProvenance } : {}), inputs };
  });
}
export function assertHelpers(repo, rows, enabled) {
  if (JSON.stringify(rows.map(row => row.id).sort()) !== JSON.stringify(requiredHelpers(enabled).map(row => row.id).sort()))
    throw Error('BUILD_HELPER_COVERAGE_INCOMPLETE');
  try {
    const provenance = rows[0].provenance;
    if (typeof provenance !== 'string' || path.basename(provenance) !== 'source-info.json' ||
        path.basename(path.dirname(provenance)) !== '.codex-linux') throw Error('PROVENANCE_PATH_INVALID');
    const current = captureHelpers(repo, path.dirname(path.dirname(provenance)), enabled);
    for (const row of rows) {
      if (JSON.stringify(row) !== JSON.stringify(current.find(candidate => candidate.id === row.id)))
        throw Error(row.id);
    }
  } catch (error) { throw Error('BUILD_HELPER_CHANGED:' + error.message); }
}

// Match package-common.sh's prebuilt-updater freshness check before spending
// time building an app that packaging would later refuse.
export function assertUpdaterFresh(repo, binary) {
  let updater;
  try {
    updater = fs.statSync(binary, { bigint: true });
    fs.accessSync(binary, fs.constants.X_OK);
  } catch { throw Error('BUILD_UPDATER_STALE'); }
  if (!updater.isFile()) throw Error('BUILD_UPDATER_STALE');
  function newer(file) {
    let state;
    try { state = fs.statSync(file, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    return state.isFile() && state.mtimeNs > updater.mtimeNs;
  }
  function directoryHasNewerFile(directory) {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    return entries.some(entry => entry.isDirectory()
      ? directoryHasNewerFile(path.join(directory, entry.name))
      : entry.isFile() && newer(path.join(directory, entry.name)));
  }
  if (newer(path.join(repo, 'Cargo.toml')) || newer(path.join(repo, 'Cargo.lock')) ||
      directoryHasNewerFile(path.join(repo, 'updater'))) throw Error('BUILD_UPDATER_STALE');
}
export function projectCapacity(stages) {
  let consumed = 0, consumedInodes = 0;
  const rows = stages.map(row => {
    for (const name of ['availableBytes', 'requiredBytes', 'retainedGrowthBytes', 'availableInodes', 'reserveInodes', 'retainedGrowthInodes'])
      if (!Number.isSafeInteger(row[name]) || row[name] < 0) throw Error('BUILD_CAPACITY_EVIDENCE_INVALID');
    const projectedAvailableBytes = row.availableBytes - consumed;
    const projectedAvailableInodes = row.availableInodes - consumedInodes;
    const passed = projectedAvailableBytes >= row.requiredBytes && projectedAvailableInodes > row.reserveInodes;
    consumed += row.retainedGrowthBytes;
    consumedInodes += row.retainedGrowthInodes;
    if (!Number.isSafeInteger(consumed) || !Number.isSafeInteger(consumedInodes)) throw Error('BUILD_CAPACITY_OVERFLOW');
    return { ...row, projectedAvailableBytes, projectedAvailableInodes, passed };
  });
  if (!rows.length) throw Error('BUILD_CAPACITY_EMPTY');
  return { passed: rows.every(row => row.passed), stages: rows, freshGuardRequired: true };
}
export function treeFiles(root, { omitTop = [] } = {}) {
  if (!fs.lstatSync(root).isDirectory() || fs.realpathSync(root) !== root) throw Error('BUILD_PAYLOAD_ROOT_UNSAFE');
  const files = new Map();
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), relative = path.relative(root, file), st = fs.lstatSync(file);
      if (dir === root && omitTop.includes(entry.name)) continue;
      if (entry.isDirectory()) { files.set(relative, { type: 'directory', mode: st.mode & 0o7777 }); walk(file); }
      else if (entry.isSymbolicLink()) files.set(relative, { type: 'link', target: fs.readlinkSync(file) });
      else if (entry.isFile()) files.set(relative, { type: 'file', mode: st.mode & 0o7777, sha256: fileHash(file) });
      else throw Error('BUILD_PAYLOAD_FILE_UNSAFE');
    }
  }
  walk(root);
  return files;
}
export function compareTrees(left, right, options) {
  return compareFiles(treeFiles(left, options), treeFiles(right, options));
}
export function compareFiles(a, b) {
  const mismatches = [];
  for (const file of new Set([...a.keys(), ...b.keys()]))
    if (JSON.stringify(a.get(file)) !== JSON.stringify(b.get(file))) mismatches.push(file);
  if (!a.size || !b.size) throw Error('BUILD_PAYLOAD_EMPTY');
  return { passed: mismatches.length === 0, expectedFiles: a.size, actualFiles: b.size, mismatches };
}
// The exact bytes a tree digest covers, so a saved manifest proves itself.
export function treeManifest(root, options) {
  return JSON.stringify([...treeFiles(root, options)].sort(([a], [b]) => a.localeCompare(b)));
}
export function treeDigest(root, options) {
  return sha256(treeManifest(root, options));
}
export function requireReceipt(receipt, { planSha256, sourceCommit, stage }) {
  if (receipt?.schemaVersion !== 1 || receipt.ok !== true || receipt.stage !== stage ||
      receipt.planSha256 !== planSha256 || receipt.sourceCommit !== sourceCommit)
    throw Error('BUILD_REQUIRED_CHECKPOINT_MISSING:' + stage);
  return receipt;
}

#!/usr/bin/env node
// Debian build checkpoints. Each materializing worker is owned by the existing
// storage/runtime guard; no command installs or closes an app.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { sha256, fileHash, readJson, writeNew, sourcePin, assertSourcePin, git,
  captureHelpers, assertHelpers, assertUpdaterFresh, projectCapacity, compareFiles, compareTrees, treeDigest, treeFiles, requireReceipt,
  privateDirectory, assertAbsent, assertPlanPaths, isManagedBuildRun, assertSourceFreshness } from './lib/build-workflow.mjs';
import { assertDesktopClosed, selectBuildRuntime } from './lib/desktop-process-ownership.mjs';
import { inspectAcpBuildVersions } from './lib/acp-build-versions.mjs';
import { checkAcpRefresh } from './lib/acp-refresh-gate.mjs';
import { trackAcpUpgrades } from './lib/acp-upgrade-cleanup.mjs';
import { shellQuote } from './lib/build-workflow.mjs';
import { cleanupSummary, reclaimBuildScratch, reclaimedVerification, reclaimVerification } from './lib/build-cleanup.mjs';
import { captureCliArtifactEvidence, reclaimCliArtifacts } from './lib/cli-artifact-cleanup.mjs';

const require = createRequire(import.meta.url);
const repository = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

export function aptHandoff(deb, sha256) {
  const staged = spawnSync('/usr/bin/python3', ['-I', path.join(repository, 'scripts/lib/stage-apt-package.py'),
    deb, sha256], { encoding: 'utf8' });
  if (staged.status !== 0 || !staged.stdout.trim()) throw Error('BUILD_APT_STAGING_FAILED');
  const installPackage = staged.stdout.trim();
  return { installPackage, ownerInstallCommand: 'sudo apt install ' + shellQuote(installPackage) };
}
const skill = path.join(repository, '.codex/skills/codex-desktop-custom-build');
const space = require(path.join(skill, 'scripts/check-build-space.js'));
const upstream = require('./lib/upstream-linux-package.js');
const features = require('./lib/linux-features.js');
const upstreamVerifier = (await import('./lib/build-workflow.mjs')).verifySignedInput;
const footprint = require('./lib/build-footprint.js');
const absolute = value => {
  if (!path.isAbsolute(value ?? '') || path.normalize(value) !== value) throw Error('BUILD_ABSOLUTE_PATH_REQUIRED');
  return value;
};
const run = (command, args, options = {}) => execFileSync(command, args, { cwd: repository,
  encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, ...options });
const bytes = file => space.copyInputBytes(file);

function environment(plan) {
  const env = { ...process.env, TMPDIR: plan.tmp, CODEX_LINUX_FEATURES_CONFIG: plan.pin.featureConfig,
    CODEX_ASAR_BIN: plan.asar.file, NPM_CONFIG_CACHE: path.join(plan.work, 'npm'),
    REBUILD_REPORT_DIR: path.join(plan.work, 'inspection'), APP_DIR_OVERRIDE: plan.app,
    PKG_ROOT_OVERRIDE: plan.packageRoot, DIST_DIR_OVERRIDE: path.dirname(plan.deb),
    CODEX_APP_ID: 'rosterloom', PACKAGE_VERSION: plan.packageVersion,
    PACKAGE_WITH_UPDATER: '1', MAX_BUILD_THREADS: '4' };
  for (const helper of plan.helpers) env[helper.env] = helper.file;
  env.CODEX_NATIVE_HELPER_SOURCES = JSON.stringify(Object.fromEntries(plan.helpers.map(helper =>
    [helper.id, { sourceCommit: helper.sourceCommit, sha256: helper.sha256 }])));
  env.UPDATER_BINARY_SOURCE = plan.updater.file;
  // All native inputs were source/hash verified by assertPins. Never compile
  // during packaging under the prebuilt-only storage envelope.
  env.PACKAGE_PREBUILT_ONLY = '1';
  const cli = plan.helpers.find(row => row.id === 'structured-decisions');
  if (cli) {
    env.CODEX_STRUCTURED_USER_DECISIONS_PROVENANCE = path.join(path.dirname(cli.file), 'source-provenance.json');
    env.CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256 = cli.sha256;
  }
  return env;
}
function assertPins(plan, installed = false) {
  assertPlanPaths(plan, repository);
  assertSourcePin(plan.pin);
  if (!['strict-final', 'rapid-alpha'].includes(plan.mode) ||
      JSON.stringify(features.loadEnabledLinuxFeatures({ featuresConfigPath: plan.pin.featureConfig }).map(row => row.id).sort()) !==
      JSON.stringify([...plan.enabled].sort()))
    throw Error('BUILD_FEATURE_OR_MODE_CHANGED');
  // Installation legitimately replaces the pre-build helper/provenance paths.
  // Installed acceptance binds the verified payload and live verifier instead.
  if (installed) return;
  assertHelpers(repository, plan.helpers, plan.enabled);
  if (fileHash(plan.upstreamDeb) !== plan.upstream.sha256 || fileHash(plan.asar.file) !== plan.asar.sha256 ||
      fileHash(plan.updater.file) !== plan.updater.sha256) throw Error('BUILD_PINNED_BINARY_CHANGED');
  if (git(repository, 'diff', '--name-only', plan.updater.sourceCommit, 'HEAD', '--', 'Cargo.toml', 'Cargo.lock', 'updater'))
    throw Error('BUILD_UPDATER_SOURCE_CHANGED');
  assertUpdaterFresh(repository, plan.updater.file);
}
function assertRuntimeChoice(plan, closed = false) {
  if (!closed) return selectBuildRuntime(plan.runningApp);
  for (const root of ['/opt/rosterloom', '/opt/codex-desktop', '/opt/chatgpt', '/usr/lib/chatgpt']) {
    if (!fs.existsSync(root)) continue;
    assertDesktopClosed(root);
  }
}
function guardRoles(plan, phase) {
  const r = { tmpdir: plan.tmp };
  if (plan.footprint && ['full-inspection', 'clean-app', 'final-package', 'final-package-prebuilt', 'package-verification'].includes(phase))
    r.signed_footprint = plan.footprint.file;
  if (phase === 'js-skill-validation') r.eval_workspace = plan.work;
  if (phase === 'full-inspection' || phase === 'clean-app') Object.assign(r, {
    report_dir: path.join(plan.work, 'inspection'), cache_dir: path.join(plan.work, 'npm'),
    upstream_package: plan.upstreamDeb, reference_app: plan.referenceApp,
    asar: path.join(plan.referenceApp, 'resources/app.asar') });
  if (phase === 'clean-app') Object.assign(r, { output_app: plan.app, transaction_parent: repository });
  if (phase === 'final-package') Object.assign(r, { package_root: plan.packageRoot, output_dir: path.dirname(plan.deb),
    upstream_package: plan.upstreamDeb, clean_app: plan.app, top_target: path.join(repository, 'target'),
    nested_target: path.join(repository, 'linux-features/mcp-helper-reaper/reaper/target'), updater_source: path.join(repository, 'updater') });
  if (phase === 'final-package-prebuilt') Object.assign(r, { package_root: plan.packageRoot, output_dir: path.dirname(plan.deb),
    upstream_package: plan.upstreamDeb, clean_app: plan.app, prebuilt_updater: plan.updater.file });
  if (phase === 'package-verification') Object.assign(r, { verification_workspace: path.join(plan.work, 'verify'),
    final_deb: plan.deb, clean_app: plan.app, report_dir: path.join(plan.work, 'verification-reports') });
  return Object.entries(r).map(([name, value]) => ({ name, path: value }));
}
export function fullChainCapacity(plan, inspect = options => space.buildReport(options), allocation = bytes,
  inodeAllocation = file => Number(run('du', ['--inodes', '-s', file]).trim().split(/\s/)[0])) {
  // Evidence-bound planning estimates. The real guard remeasures every phase;
  // a changed upstream/feature footprint invalidates the reference below.
  const bounds = plan.footprint ? footprint.readFootprint(plan.footprint.file) : null;
  const appBytes = Math.max(allocation(plan.referenceApp), bounds?.appBytes ?? 0);
  const builderBytes = allocation(plan.prebuiltRoot);
  const debBytes = Math.max(fs.statSync(plan.referenceDeb).size, bounds?.packageBytes ?? 0);
  const appInodes = Math.max(inodeAllocation(plan.referenceApp), bounds?.appInodes ?? 0), builderInodes = inodeAllocation(plan.prebuiltRoot);
  const stages = ['clean-app', packagePhase(plan), 'package-verification'].map((phase, i) => {
    const roles = guardRoles(plan, phase).map(role => role.name === 'clean_app' ? { ...role, path: plan.referenceApp } :
      role.name === 'final_deb' ? { ...role, path: plan.referenceDeb } : role);
    const report = inspect({ phase, repo: repository, roles });
    if (!report.ok || report.filesystems.length !== 1) throw Error('BUILD_CAPACITY_OR_DEVICE_UNPROVEN');
    const device = report.filesystems[0];
    return { phase, availableBytes: device.available_bytes, requiredBytes: device.required_bytes,
      availableInodes: device.available_inodes, reserveInodes: device.reserve_inodes,
      retainedGrowthInodes: i === 0 ? Math.ceil(appInodes * 1.1) : i === 1 ? Math.ceil((appInodes + builderInodes) * 1.1) + 1 : 0,
      retainedGrowthBytes: i === 0 ? Math.ceil(appBytes * 1.1) : i === 1 ?
        Math.ceil((appBytes + builderBytes) * 1.1 + debBytes * 1.25) : 0 };
  });
  return { ...projectCapacity(stages), assumptions: [bounds ? 'signed data archive plus complete current source/helper upper bounds; no compression assumed' : 'same signed upstream and enabled features as measured reference',
    '10 percent app/package-root and 25 percent compressed-package planning allowance',
    'inspection scratch finalized before app/package; fresh guards remain mandatory'] };
}
function packagePhase(plan) {
  return plan.updater?.file ? 'final-package-prebuilt' : 'final-package';
}
export function nextBuildCapacity(plan, inspect = options => space.buildReport(options), allocation = bytes, inodeAllocation) {
  const reports = [];
  try {
    const root = path.join(plan.run, 'next-build');
    const referenceApp = path.join(plan.work, 'verify/opt/rosterloom');
    const next = { ...plan, tmp: path.join(root, 't'), work: path.join(root, 'work'),
      app: plan.app + '.next-build', packageRoot: plan.packageRoot + '.next-build', deb: plan.deb + '.next-build',
      referenceApp, referenceDeb: plan.deb, prebuiltRoot: path.join(referenceApp, 'update-builder') };
    // Retained construction copies occupy disk; they are not reusable output for the next build.
    for (const file of [root, next.app, next.packageRoot, next.deb]) assertAbsent(file);
    const reclaimed = reclaimedVerification(plan);
    if (reclaimed) {
      // The payload was measured before removal; only availability can move.
      const disk = fs.statfsSync(plan.run);
      const projection = projectCapacity(reclaimed.record.capacityStages.map(row => ({ ...row,
        availableBytes: disk.bavail * disk.bsize, availableInodes: disk.ffree })));
      return { passed: projection.passed, projection, reports, measuredFrom: 'verification-reclaim',
        cleanupAuthorized: false };
    }
    const projection = fullChainCapacity(next, request => {
      const report = inspect(request); reports.push(report); return report;
    }, allocation, inodeAllocation);
    return { passed: projection.passed, projection, reports, cleanupAuthorized: false };
  } catch (error) {
    return { passed: false, reason: error.code ?? error.message, reports, cleanupAuthorized: false };
  }
}
export function assertPackagedBuilder(plan, app, workspace, repo = repository) {
  const builder = path.join(app, 'update-builder');
  if (readJson(path.join(builder, '.codex-linux/source-info.json')).commit !== plan.pin.commit ||
      fileHash(path.join(workspace, 'usr/bin/rosterloom-update-manager')) !== plan.updater.sha256)
    throw Error('BUILD_UPDATE_BUILDER_MISMATCH');
  const helpers = captureHelpers(repo, builder, plan.enabled);
  if (helpers.length !== plan.helpers.length || helpers.some(row =>
    !plan.helpers.some(expected => expected.id === row.id && expected.sha256 === row.sha256)))
    throw Error('BUILD_PACKAGED_HELPER_CHANGED');
}
export function checkReference(plan) {
  if (plan.footprint) {
    if (plan.footprint.file !== path.join(plan.work, 'signed-footprint.json') ||
        fileHash(plan.footprint.file) !== plan.footprint.sha256) throw Error('BUILD_FOOTPRINT_CHANGED');
    const bound = footprint.readFootprint(plan.footprint.file);
    if (bound.repo !== repository || bound.upstreamDeb !== plan.upstreamDeb ||
        bound.upstreamSha256 !== plan.upstream.sha256 || bound.sourceCommit !== plan.pin.commit ||
        bound.featureConfig !== plan.pin.featureConfig || bound.featureSha256 !== plan.pin.featureSha256 ||
        bound.prebuiltRoot !== plan.prebuiltRoot) throw Error('BUILD_FOOTPRINT_BINDING_CHANGED');
    return;
  }
  const info = readJson(path.join(plan.referenceApp, '.codex-linux/build-info.json'));
  if (info.upstreamLinuxPackage?.sha256 !== plan.upstream.sha256)
    throw Error('BUILD_FOOTPRINT_REFERENCE_UPSTREAM_CHANGED');
  if (JSON.stringify([...(info.linuxFeatures?.enabled ?? [])].sort()) !== JSON.stringify([...plan.enabled].sort()))
    throw Error('BUILD_FOOTPRINT_REFERENCE_FEATURES_CHANGED');
}
function receipt(plan, stage, value) {
  writeNew(path.join(plan.run, stage + '.json'), { schemaVersion: 1, stage,
    planSha256: plan.digest, sourceCommit: plan.pin.commit, ...value });
}
function checkpoint(plan, stage) {
  const value = readJson(path.join(plan.run, stage + '.json'));
  return requireReceipt(value, { planSha256: plan.digest, sourceCommit: plan.pin.commit, stage });
}
function guarded(plan, stage, phase, command, args, closed = false) {
  const runtime = assertRuntimeChoice(plan, closed);
  for (const name of fs.readdirSync(plan.run).filter(name => name.endsWith('-guard.json'))) {
    const prior = readJson(path.join(plan.run, name));
    if (prior.attention_required === true && prior.state !== 'invalid-request') throw Error('BUILD_GUARD_STOP_LATCHED');
  }
  const argv = [path.join(skill, 'scripts/run-guarded-command.js'), '--phase', phase, '--repo', repository,
    ...guardRoles(plan, phase).map(row => stage === 'installed' && row.name === 'eval_workspace'
      ? { ...row, path: path.join(plan.run, 'installed-check-work') } : row)
      .flatMap(row => ['--role', row.name + '=' + row.path]),
    '--log-file', path.join(plan.run, stage + '.log')];
  if (runtime) {
    argv.push('--app-root', runtime.appRoot);
    if (runtime.requireRunning) argv.push('--require-running');
  }
  argv.push('--', command, ...args);
  const result = spawnSync(process.execPath, argv, { cwd: repository, env: environment(plan), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (!result.stdout?.trim()) throw Error('BUILD_GUARD_RECEIPT_MISSING');
  const report = JSON.parse(result.stdout);
  writeNew(path.join(plan.run, stage + '-guard.json'), report);
  if (result.status !== 0 || report.ok !== true || report.attention_required || !report.process_group_empty ||
      report.residual_process_count !== 0) throw Error('BUILD_GUARDED_STEP_FAILED:' + stage);
  return report;
}

async function verifyAcpVersions(plan, featureDir, reportName, { checkReleases = false } = {}) {
  if (!plan.enabled.includes('acp-task-ui')) return null;
  const report = await inspectAcpBuildVersions(featureDir);
  const reportFile = path.join(plan.run, reportName);
  writeNew(reportFile, report);
  if (checkReleases) {
    const gate = await checkAcpRefresh(featureDir, report);
    const { inventory, summary, state } = gate;
    writeNew(path.join(plan.run, 'acp-release-versions.json'), inventory);
    writeNew(path.join(plan.run, 'acp-refresh-gate.json'), { state, summary });
    if (state === 'BUILD_ACP_RUNTIME_IN_USE' || state === 'BUILD_ACP_CONSUMERS_UNVERIFIED')
      throw Error(state);
    if (report.passed && state !== 'ACP_REFRESH_NOT_REQUIRED') throw Error('BUILD_ACP_REFRESH_REQUIRED');
    if (report.passed) writeNew(path.join(plan.run, 'acp-upgrade-cleanup.json'),
      await trackAcpUpgrades(featureDir, report, gate));
  }
  if (!report.passed) throw Error('BUILD_ACP_VERSION_MISMATCH: ' + reportFile);
  return report;
}

async function worker(plan, stage) {
  const parent = fs.readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\0');
  if (!parent.includes(path.join(skill, 'scripts/run-guarded-command.js')) ||
      !parent.includes('--internal-launcher')) throw Error('BUILD_WORKER_REQUIRES_GUARD');
  if (stage !== 'installed') requireGuardedBuildLineage(process.ppid);
  assertPins(plan, stage === 'installed');
  if (stage === 'freshness') {
    assertSourceFreshness(plan.pin);
    const fresh = path.join(plan.work, 'signed-fresh'); fs.mkdirSync(fresh, { mode: 0o700 });
    const result = await upstream.resolveOfficialPackage({ outputDir: fresh, metadataPath: path.join(fresh, 'metadata.json'),
      keyBase64Path: path.join(repository, 'assets/openai-codex-linux-repository-key.gpg.base64'), architecture: plan.upstream.architecture, metadataOnly: true });
    if (result.sha256 !== plan.upstream.sha256) throw Error('BUILD_SIGNED_UPSTREAM_REFRESH_REQUIRED');
  } else if (stage === 'verify') {
    const workspace = path.join(plan.work, 'verify');
    fs.mkdirSync(workspace, { mode: 0o700 });
    run('dpkg-deb', ['-x', plan.deb, workspace]);
    require('./lib/verify-rosterloom-deb.js').verifyDebLayout(workspace, true, {
      featuresConfigPath: plan.pin.featureConfig, strictConfig: true,
    });
    const app = path.join(workspace, 'opt/rosterloom');
    if (run('dpkg-deb', ['-f', plan.deb, 'Package']).trim() !== 'rosterloom' ||
        run('dpkg-deb', ['-f', plan.deb, 'Version']).trim() !== plan.packageVersion) throw Error('BUILD_PACKAGE_IDENTITY_MISMATCH');
    const info = readJson(path.join(app, '.codex-linux/build-info.json'));
    if (info.appIdentity?.id !== 'rosterloom' || info.source?.commit !== plan.pin.commit || info.source?.dirty !== false ||
        info.upstreamLinuxPackage?.sha256 !== plan.upstream.sha256 ||
        JSON.stringify([...(info.linuxFeatures?.enabled ?? [])].sort()) !== JSON.stringify([...plan.enabled].sort()))
      throw Error('BUILD_PACKAGE_SOURCE_MISMATCH');
    assertAbsent(path.join(workspace, 'DEBIAN'));
    const packaged = checkpoint(plan, 'package');
    if (packaged.packageTreeSha256 !== treeDigest(plan.packageRoot, { omitTop: ['DEBIAN'] })) throw Error('BUILD_STAGED_PAYLOAD_CHANGED');
    const parity = compareTrees(plan.packageRoot, workspace, { omitTop: ['DEBIAN'] });
    if (!parity.passed) throw Error('BUILD_PACKAGE_PARITY_FAILED');
    require('./lib/verify-managed-asar.js').probeToolchain(
      path.join(app, 'update-builder/asar-toolchain'), path.join(app, 'resources/cua_node/bin/node'));
    const acpVersions = await verifyAcpVersions(plan,
      path.join(app, '.codex-linux/features/acp-task-ui'), 'acp-package-versions.json');
    if (acpVersions && JSON.stringify(acpVersions) !== JSON.stringify(readJson(path.join(plan.run, 'acp-source-versions.json'))))
      throw Error('BUILD_ACP_VERSIONS_CHANGED: compare acp-source-versions.json and acp-package-versions.json');
    const canonical = JSON.parse(run('bash', [path.join(skill, 'scripts/verify-package.sh'), plan.deb, plan.app]));
    writeNew(path.join(plan.run, 'canonical-package-verification.json'), canonical);
    writeNew(path.join(plan.run, 'package-detail.json'), { parity, packageSha256: fileHash(plan.deb),
      packageVersion: plan.packageVersion, sourceCommit: plan.pin.commit });
    assertPackagedBuilder(plan, app, workspace);
  } else if (stage === 'installed') {
    await installedCheck(plan);
  } else throw Error('BUILD_WORKER_UNKNOWN');
}

export function installedParity(plan, pkg, installedRoot) {
  let reclaimed = null, damaged;
  try { reclaimed = reclaimedVerification(plan); } catch (error) { damaged = error; }
  if (reclaimed) {
    const prefix = 'opt/rosterloom/';
    return compareFiles(new Map([...reclaimed.files].filter(([file]) => file.startsWith(prefix))
      .map(([file, entry]) => [file.slice(prefix.length), entry])), treeFiles(installedRoot));
  }
  // An intact copy still proves the payload when its saved manifest does not.
  const verifiedRoot = path.join(plan.work, 'verify');
  if (!fs.existsSync(verifiedRoot)) throw damaged ?? Error('BUILD_VERIFIED_PAYLOAD_MISSING');
  // The open directory makes a concurrent handoff's process audit see this reader.
  const reader = fs.openSync(verifiedRoot, 'r');
  try {
    if (treeDigest(verifiedRoot) !== pkg.packageTreeSha256) throw damaged ?? Error('BUILD_VERIFIED_PAYLOAD_CHANGED');
    return compareTrees(path.join(verifiedRoot, 'opt/rosterloom'), installedRoot);
  } finally { fs.closeSync(reader); }
}

// A failed check, such as one run before installing, stays as evidence and may
// be retried. A passed, unsettled or latched check may not.
export function archiveFailedInstalledCheck(plan) {
  const file = name => path.join(plan.run, name), guard = 'installed-guard.json';
  const names = ['installed.log', 'installed-code-parity.json', guard].filter(name => fs.existsSync(file(name)));
  if (fs.existsSync(file('installed.json'))) throw Error('BUILD_INSTALLED_CHECK_ALREADY_PASSED');
  if (!names.length) return null;
  if (!names.includes(guard)) throw Error('BUILD_INSTALLED_CHECK_UNSETTLED');
  const report = readJson(file(guard));
  if (report.state !== 'invalid-request' && (report.attention_required !== false ||
      report.process_group_empty !== true || report.residual_process_count !== 0)) throw Error('BUILD_GUARD_STOP_LATCHED');
  const archive = fs.mkdtempSync(file('installed-failed-'));
  // The guard report moves last, so an interrupted archive can resume.
  for (const name of names) fs.renameSync(file(name), path.join(archive, name));
  return archive;
}

async function installedCheck(plan) {
  assertRuntimeChoice(plan, true);
  const parity = installedParity(plan, checkpoint(plan, 'package'), '/opt/rosterloom');
  writeNew(path.join(plan.run, 'installed-code-parity.json'), parity);
  if (!parity.passed) throw Error('BUILD_INSTALLED_CODE_MISMATCH');
  const info = readJson('/opt/rosterloom/.codex-linux/build-info.json');
  if (info.source?.commit !== plan.pin.commit || info.source?.dirty !== false) throw Error('BUILD_INSTALLED_SOURCE_MISMATCH');
  const version = run('dpkg-query', ['-W', '-f=${Version}', 'rosterloom']).trim();
  if (version !== plan.packageVersion) throw Error('BUILD_INSTALLED_VERSION_MISMATCH');
}

import { requireBuildTerminal, requireGuardedBuildLineage } from './lib/build-terminal.mjs';

export async function main(argv) {
  const command = argv.shift(), options = {};
  if (command === 'check-build-terminal') {
    if (argv.length) throw Error('BUILD_ARGUMENT_UNKNOWN');
    requireBuildTerminal();
    console.log('BUILD_TERMINAL_READY');
    return;
  }
  if (command === 'check-acp-refresh') {
    const track = argv.length === 1 && argv[0] === '--track-upgrades';
    if (argv.length && !track) throw Error('BUILD_ARGUMENT_UNKNOWN');
    const featureDir = path.join(repository, 'linux-features/acp-task-ui');
    const report = await inspectAcpBuildVersions(featureDir);
    const gate = await checkAcpRefresh(featureDir, report);
    const { state, summary } = gate;
    const cleanup = track ? await trackAcpUpgrades(featureDir, report, gate) : undefined;
    console.log(JSON.stringify({ state, summary, cleanup }));
    if (state.startsWith('BUILD_')) throw Error(state);
    return;
  }
  if (command === '--help' && !argv.length) {
    console.log('First run in the background Workbench terminal (activate: false): node scripts/build-workflow.mjs check-build-terminal');
    console.log('Before updating any ACP runtime: node scripts/build-workflow.mjs check-acp-refresh (read only)');
    console.log('For upgrades, add --track-upgrades before replacement and after pin verification to track versioned installs.');
    console.log('Usage: node scripts/build-workflow.mjs init --run DIR --upstream-deb DEB --signed-dir DIR --reference-app DIR --reference-deb DEB --prebuilt-root DIR --asar-bin FILE --updater FILE [--mode strict-final|rapid-alpha] [--running-app DIR] [--features FILE] [--package-version VERSION]\nThen: preflight | build-app | package | verify-package | finalize | handoff | installed-check --plan FILE\nSee .codex/skills/codex-desktop-custom-build/references/scripted-build-checkpoints.md');
    console.log('For OpenCode and DeepSeek preflight, set CODEX_BUILD_DESKTOP_PATH to the effective Desktop PATH for both source and package checks. ' +
      'Without it, OpenCode uses a labeled fallback PATH and DeepSeek uses the current PATH.');
    return;
  }
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if (!name?.startsWith('--') || options[name] || !argv[i + 1]) throw Error('BUILD_ARGUMENT_INVALID');
    options[name] = argv[i + 1];
  }
  if (command === 'init') {
    const allowed = ['--run', '--upstream-deb', '--signed-dir', '--reference-app', '--reference-deb', '--prebuilt-root', '--asar-bin', '--updater', '--mode', '--running-app', '--features', '--package-version'];
    if (Object.keys(options).some(key => !allowed.includes(key))) throw Error('BUILD_ARGUMENT_UNKNOWN');
    for (const name of ['--run', '--upstream-deb', '--signed-dir', '--reference-app', '--reference-deb', '--prebuilt-root', '--asar-bin', '--updater']) absolute(options[name]);
    requireBuildTerminal();
    const root = absolute(options['--run']);
    const tmp = path.join(root, 't'), work = path.join(root, 'work');
    if (Buffer.byteLength(tmp) > 50) throw Error('BUILD_SHORT_DISK_TMPDIR_REQUIRED');
    if (!isManagedBuildRun(root, repository)) throw Error('BUILD_RUN_MUST_BE_NEW_AND_EXTERNAL');
    if (fs.existsSync(root)) { privateDirectory(root); if (fs.readdirSync(root).length) throw Error('BUILD_RUN_MUST_BE_EMPTY'); }
    const featureConfig = absolute(options['--features'] ?? features.linuxFeaturesConfigPath(path.join(repository, 'linux-features')));
    const pin = sourcePin(repository, featureConfig);
    const enabled = features.loadEnabledLinuxFeatures({ featuresConfigPath: featureConfig }).map(row => row.id);
    const mode = options['--mode'] ?? 'strict-final';
    if (!['strict-final', 'rapid-alpha'].includes(mode)) throw Error('BUILD_MODE_REQUIRED');
    const prebuiltRoot = absolute(options['--prebuilt-root']);
    const metadata = upstreamVerifier({ repo: repository, signedDir: absolute(options['--signed-dir']),
      upstreamDeb: absolute(options['--upstream-deb']), architecture: os.arch() });
    const tag = pin.commit.slice(0, 8) + '-' + path.basename(root);
    const version = options['--package-version'] ?? new Date().toISOString().replace(/[-:TZ]/g, '').replace(/(\d{4})(\d{2})(\d{2})(\d{6}).*/, '$1.$2.$3.$4');
    if (!/^\d[0-9A-Za-z.+:~-]*$/.test(version)) throw Error('BUILD_PACKAGE_VERSION_INVALID');
    const helpers = captureHelpers(repository, prebuiltRoot, enabled);
    const cliArtifactEvidence = captureCliArtifactEvidence(repository, helpers.find(row => row.id === 'structured-decisions'));
    const helperInfo = readJson(path.join(prebuiltRoot, '.codex-linux/source-info.json'));
    const updaterFile = absolute(options['--updater']);
    const installedUpdater = prebuiltRoot === '/opt/rosterloom/update-builder' && updaterFile === '/usr/bin/rosterloom-update-manager' &&
      readJson('/opt/rosterloom/.codex-linux/build-info.json').source?.commit === helperInfo.commit;
    if ((!installedUpdater && updaterFile !== path.join(prebuiltRoot, 'target/release/rosterloom-update-manager')) ||
        git(repository, 'diff', '--name-only', helperInfo.commit, 'HEAD', '--', 'Cargo.toml', 'Cargo.lock', 'updater'))
      throw Error('BUILD_UPDATER_PROVENANCE_INVALID');
    assertUpdaterFresh(repository, updaterFile);
    const plan = { schemaVersion: 1, run: root, tmp, work, pin, enabled, mode, prebuiltRoot,
      signedDir: options['--signed-dir'], upstreamDeb: options['--upstream-deb'], upstream: metadata,
      referenceApp: absolute(options['--reference-app']), referenceDeb: absolute(options['--reference-deb']),
      runningApp: options['--running-app'] ? absolute(options['--running-app']) : null,
      asar: { file: absolute(options['--asar-bin']), sha256: fileHash(options['--asar-bin']) },
      updater: { file: absolute(options['--updater']), sha256: fileHash(options['--updater']), sourceCommit: helperInfo.commit },
      helpers, cliArtifactEvidence, packageVersion: version,
      app: path.join(repository, 'codex-app-build-' + tag), packageRoot: path.join(repository, 'dist/deb-root-build-' + tag),
      deb: path.join(repository, `dist/rosterloom_${version}_${metadata.architecture}.deb`) };
    const reference = readJson(path.join(plan.referenceApp, '.codex-linux/build-info.json'));
    const referenceMatches = reference.upstreamLinuxPackage?.sha256 === plan.upstream.sha256 &&
      JSON.stringify([...(reference.linuxFeatures?.enabled ?? [])].sort()) === JSON.stringify([...plan.enabled].sort());
    if (referenceMatches) checkReference(plan);
    for (const target of [plan.app, plan.packageRoot, plan.deb]) assertAbsent(target);
    assertRuntimeChoice(plan);
    if (!fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
    fs.mkdirSync(tmp, { mode: 0o700 }); fs.mkdirSync(work, { mode: 0o700 });
    if (!referenceMatches) {
      const bound = footprint.captureFootprint({ repo: repository, upstreamDeb: plan.upstreamDeb,
        upstreamSha256: plan.upstream.sha256, featureConfig, prebuiltRoot });
      const file = path.join(work, 'signed-footprint.json'); writeNew(file, bound);
      plan.footprint = { file, sha256: fileHash(file) };
      checkReference(plan);
    }
    assertPlanPaths(plan, repository);
    writeNew(path.join(root, 'plan.json'), plan);
    console.log(JSON.stringify({ state: 'BUILD_PLAN_FROZEN', plan: path.join(root, 'plan.json') }));
    return;
  }
  if (!['preflight', 'build-app', 'package', 'verify-package', 'handoff', 'installed-check', 'finalize', '_worker'].includes(command) ||
      Object.keys(options).some(key => !['--plan', '--stage'].includes(key))) throw Error('BUILD_COMMAND_OR_ARGUMENT_UNKNOWN');
  const file = absolute(options['--plan']), plan = readJson(file);
  if (plan.schemaVersion !== 1 || plan.pin?.repo !== repository || file !== path.join(plan.run, 'plan.json')) throw Error('BUILD_PLAN_INVALID');
  plan.digest = fileHash(file);
  // Detached workers verify the attached guard's lineage at entry.
  if (command !== 'installed-check' && command !== '_worker') requireBuildTerminal();
  if (command === '_worker') { await worker(plan, options['--stage']); return; }
  assertPins(plan, command === 'installed-check');
  const self = new URL(import.meta.url).pathname;
  if (command === 'preflight') {
    checkReference(plan);
    const projection = fullChainCapacity(plan);
    writeNew(path.join(plan.run, 'capacity.json'), projection);
    if (!projection.passed) throw Error('BUILD_FULL_CHAIN_STORAGE_BLOCKED');
    writeNew(path.join(plan.run, 'initial-inventory.json'), JSON.parse(run('bash', [path.join(skill, 'scripts/inventory-build-artifacts.sh')])));
    if (plan.mode === 'strict-final') guarded(plan, 'freshness', 'js-skill-validation', process.execPath, [self, '_worker', '--plan', file, '--stage', 'freshness']);
    upstreamVerifier({ repo: repository, ...plan, architecture: plan.upstream.architecture });
    const composedCli = plan.helpers.find(helper => helper.id === 'structured-decisions');
    if (composedCli) guarded(plan, 'cli-launch', 'js-skill-validation', process.execPath, [
      path.join(repository, 'linux-features/structured-user-decisions/native-launch-check.cjs'), composedCli.file,
    ]);
    const acpSource = path.join(repository, 'linux-features/acp-task-ui');
    await verifyAcpVersions(plan, acpSource, 'acp-source-versions.json', { checkReleases: true });
    guarded(plan, 'inspection', 'full-inspection', 'bash', ['install.sh', '--inspect', '--report-dir', path.join(plan.work, 'inspection'), plan.upstreamDeb]);
    const report = readJson(path.join(plan.work, 'inspection/patch-report.json'));
    if (!Array.isArray(report.patches) || report.patches.some(row => ['failed', 'error'].includes(row.status))) throw Error('BUILD_FEATURE_INSPECTION_FAILED');
    receipt(plan, 'preflight', { ok: true, acpEnabled: plan.enabled.includes('acp-task-ui'),
      fullChainPassed: true, signedInputVerified: true, helpersVerified: true,
      composedCliLaunchVerified: Boolean(composedCli), inspectionPassed: true });
  } else if (command === 'build-app') {
    checkpoint(plan, 'preflight');
    assertAbsent(plan.app);
    guarded(plan, 'app', 'clean-app', 'make', ['build-app', 'APP_DIR=' + plan.app, 'UPSTREAM_DEB=' + plan.upstreamDeb]);
    // Staging replaces only codex, so check it against the signed host it ships with.
    if (plan.helpers.some(helper => helper.id === 'structured-decisions'))
      guarded(plan, 'code-mode-pair', 'js-skill-validation', process.execPath, [
        path.join(repository, 'linux-features/structured-user-decisions/native-code-mode-pair.fixture.js'),
        ...['codex', 'codex-code-mode-host'].map(name => path.join(plan.app, 'resources', name))]);
    receipt(plan, 'app', { ok: true, appTreeSha256: treeDigest(plan.app) });
  } else if (command === 'package') {
    checkpoint(plan, 'preflight'); const app = checkpoint(plan, 'app');
    if (app.appTreeSha256 !== treeDigest(plan.app)) throw Error('BUILD_APP_CHANGED');
    assertAbsent(plan.packageRoot); assertAbsent(plan.deb);
    guarded(plan, 'package', packagePhase(plan), 'bash', ['scripts/build-deb.sh']);
    receipt(plan, 'package', { ok: true, sha256: fileHash(plan.deb), packageTreeSha256: treeDigest(plan.packageRoot, { omitTop: ['DEBIAN'] }),
      // Cleanup removes the whole staging root, control files included.
      packageStagingSha256: treeDigest(plan.packageRoot) });
  } else if (command === 'verify-package') {
    const pkg = checkpoint(plan, 'package');
    if (pkg.sha256 !== fileHash(plan.deb)) throw Error('BUILD_PACKAGE_CHANGED');
    guarded(plan, 'verify', 'package-verification', process.execPath, [self, '_worker', '--plan', file, '--stage', 'verify']);
    receipt(plan, 'verification', { ok: true, ...readJson(path.join(plan.run, 'package-detail.json')) });
  } else if (command === 'handoff') {
    checkpoint(plan, 'preflight'); checkpoint(plan, 'finalization'); const verified = checkpoint(plan, 'verification');
    if (verified.packageSha256 !== fileHash(plan.deb)) throw Error('BUILD_PACKAGE_CHANGED');
    const install = aptHandoff(plan.deb, verified.packageSha256);
    const evidence = fs.mkdtempSync(path.join(plan.run, 'handoff-'));
    // Only now is this run's construction output disposable; measure capacity after.
    const cleanup = reclaimBuildScratch(plan, { repo: repository, checkpoint: stage => checkpoint(plan, stage) });
    const cliArtifacts = reclaimCliArtifacts(repository, plan.helpers.find(row => row.id === 'structured-decisions'),
      plan.cliArtifactEvidence);
    // Payload sizes need the unpacked copy; free space is measured again below.
    const verification = reclaimVerification(plan, { repo: repository, checkpoint: stage => checkpoint(plan, stage),
      capacity: nextBuildCapacity(plan) });
    cleanup.targets.push(verification);
    cleanup.performed ||= verification.outcome === 'removed';
    const cleanupFile = path.join(evidence, 'cleanup.json');
    writeNew(cleanupFile, { schemaVersion: 1, stage: 'handoff-cleanup', planSha256: plan.digest,
      sourceCommit: plan.pin.commit, ...cleanup, cliArtifacts });
    const nextBuild = nextBuildCapacity(plan);
    const capacityFile = path.join(evidence, 'capacity.json');
    writeNew(capacityFile, { schemaVersion: 1, stage: 'handoff-capacity', checkedAt: new Date().toISOString(),
      planSha256: plan.digest, sourceCommit: plan.pin.commit, packageSha256: verified.packageSha256, ...nextBuild });
    console.log(JSON.stringify({ state: !nextBuild.passed ? 'PACKAGE_VERIFIED_NEXT_BUILD_CAPACITY_HELD' : 'PACKAGE_VERIFIED_NOT_INSTALLED',
      package: plan.deb, sha256: verified.packageSha256, installedAcceptance: 'pending',
      nextBuildStorageReady: nextBuild.passed, nextBuildCapacityEvidence: capacityFile,
      cleanupEvidence: cleanupFile, cliArtifacts,
      verificationCleanup: verification.outcome,
      ...cleanupSummary(cleanup.targets, cliArtifacts),
      ...install,
      installedCheckCommand: `node scripts/build-workflow.mjs installed-check --plan ${shellQuote(file)}`,
      providerModelPrompts: 0, automaticInstall: false, automaticRestart: false }));
    if (!nextBuild.passed) throw Error('BUILD_NEXT_BUILD_CAPACITY_HELD');
  } else if (command === 'installed-check') {
    checkpoint(plan, 'verification');
    archiveFailedInstalledCheck(plan);
    const output = path.join(plan.run, 'installed-check-work');
    if (!fs.existsSync(output)) fs.mkdirSync(output, { mode: 0o700 });
    privateDirectory(output);
    guarded(plan, 'installed', 'js-skill-validation', process.execPath, [self, '_worker', '--plan', file, '--stage', 'installed'], true);
    receipt(plan, 'installed', { ok: true, uiAcceptance: 'pending-in-fresh-task' });
  } else if (command === 'finalize') {
    const verified = checkpoint(plan, 'verification');
    if (verified.packageSha256 !== fileHash(plan.deb)) throw Error('BUILD_PACKAGE_CHANGED');
    const inventory = JSON.parse(run('bash', [path.join(skill, 'scripts/inventory-build-artifacts.sh')]));
    writeNew(path.join(plan.run, 'final-inventory.json'), inventory);
    receipt(plan, 'finalization', { ok: true, retainedPackage: plan.deb, sha256: verified.packageSha256,
      scratchRetainedForEvidence: plan.work, cleanupPerformed: false, allHostReferenceAuditRequiredBeforeDeletion: true });
  }
  console.log(JSON.stringify({ state: 'BUILD_CHECKPOINT_COMPLETE', checkpoint: command, source: plan.pin.commit, providerModelPrompts: 0 }));
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname)
  main(process.argv.slice(2)).catch(error => { console.error(JSON.stringify({ state: 'BUILD_WORKFLOW_BLOCKED',
    reason: /^[A-Z0-9_]+(?::[A-Za-z0-9._-]+)?$/.test(error.message) ? error.message : 'BUILD_CHECK_FAILED',
    ...(error.message.startsWith('BUILD_INTEGRATED_TERMINAL_REQUIRED') || error.message.startsWith('BUILD_AUDIT_REQUIRED:')
      ? { action: 'Use this task’s integrated Workbench terminal and verify noninteractive access to the installed audit helper.' } : {}),
    installed: false, providerModelPrompts: 0 })); process.exitCode = 1; });

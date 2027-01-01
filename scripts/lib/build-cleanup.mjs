// Post-handoff reclaim of one verified run's disposable construction files.
// Targets are derived from the frozen plan and checked again here. Anything
// that cannot be proven safe is left in place and reported; nothing throws.
import { spawnSync } from 'node:child_process';
import { processUse } from './build-process-audit.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertPlanPaths, fileHash, managedBuildRoots, readJson, requireReceipt, sha256, treeDigest, treeManifest, writeNew } from './build-workflow.mjs';

const within = (file, root) => file === root || file.startsWith(root + path.sep);
const gone = error => error.code === 'ENOENT' || error.code === 'ESRCH';

function skip(reason) { return Object.assign(Error(reason), { skipReason: reason }); }

const auditor = '/usr/local/libexec/rosterloom-build-process-audit.mjs';

export function installedAudit(target, launch = spawnSync) {
  // Only an administrator-installed, matching standalone checker can run
  // with elevated visibility. Never run the checkout or the handoff as root.
  try {
    for (let file = auditor; file !== '/'; file = path.dirname(file)) {
      const st = fs.lstatSync(file);
      if (st.uid !== 0 || (st.mode & 0o022) || (file === auditor ? !st.isFile() : !st.isDirectory()))
        return 'audit-helper-unsafe';
    }
    if (!fs.readFileSync(auditor).equals(fs.readFileSync(new URL('./build-process-audit.mjs', import.meta.url))))
      return 'audit-helper-outdated';
    const result = launch('/usr/bin/sudo', ['-n', '--', auditor], {
      input: JSON.stringify(target), encoding: 'utf8', timeout: 30000,
      cwd: '/', env: { PATH: '/usr/bin:/bin' }, maxBuffer: 1024,
    });
    if (result.status === 0 && !result.error && !result.signal) {
      if (result.stdout === 'clear\n') return 'clear';
      if (result.stdout === 'in-use\n') return 'in-use';
    }
  } catch (error) {
    if (gone(error)) return 'audit-helper-missing';
  }
  return 'audit-helper-unavailable';
}

export function checkProcessUse(target, procRoot, audit = installedAudit) {
  const usage = processUse(target, procRoot);
  if (usage !== 'incomplete-process-audit' || procRoot !== '/proc') return usage;
  const result = audit(target);
  if (result === 'clear' || result === 'in-use') return result;
  throw Object.assign(skip(usage), { auditIssue: result });
}

// Files the run was given, or must keep, are never inside a reclaimed tree.
function protectedPaths(plan, repo) {
  const inputs = [repo, plan.deb, plan.upstreamDeb, plan.signedDir, plan.referenceApp, plan.referenceDeb,
    plan.prebuiltRoot, plan.runningApp, plan.asar?.file, plan.updater?.file, plan.pin.featureConfig,
    ...(plan.helpers ?? []).map(row => row.file)]
    .filter(file => typeof file === 'string' && file);
  return inputs.flatMap(file => {
    try { return [path.resolve(file), fs.realpathSync(file)]; }
    catch (error) { if (gone(error)) return [path.resolve(file)]; throw error; }
  });
}

export function mountPoints(procRoot) {
  return fs.readFileSync(path.join(procRoot, 'self/mountinfo'), 'utf8').split('\n').filter(Boolean)
    .map(line => line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))));
}

// One owned filesystem, with no checkout inside. Symlinks are never followed.
function inspectTree(file, device) {
  const stat = fs.lstatSync(file);
  if (stat.dev !== device) throw skip('foreign-device');
  if (stat.uid !== process.getuid()) throw skip('foreign-owner');
  if (path.basename(file) === '.git') throw skip('contains-checkout');
  if (stat.isDirectory()) for (const name of fs.readdirSync(file)) inspectTree(path.join(file, name), device);
}

function reclaim(target, { keep, procRoot, identity }) {
  let before;
  try { before = fs.lstatSync(target); }
  catch (error) { if (gone(error)) return { outcome: 'absent' }; throw error; }
  if (before.isSymbolicLink()) throw skip('symlink');
  if (fs.realpathSync(target) !== target) throw skip('replaced-path');
  if (before.dev !== fs.lstatSync(path.dirname(target)).dev) throw skip('mount');
  if (keep.some(file => within(file, target))) throw skip('holds-retained-input');
  if (mountPoints(procRoot).some(mount => within(mount, target))) throw skip('mount');
  inspectTree(target, before.dev);
  if (identity) identity();
  // Scan last, after the slow digest, so a newly started user is seen.
  const usage = checkProcessUse(target, procRoot);
  if (usage !== 'clear') throw skip(usage);
  const now = fs.lstatSync(target);
  if (now.dev !== before.dev || now.ino !== before.ino) throw skip('replaced-path');
  try { fs.rmSync(target, { recursive: true }); }
  catch { return { outcome: 'partial', reason: 'removal-failed' }; }
  return { outcome: 'removed' };
}

/**
 * Reclaim the app assembly, the package staging tree and the TMPDIR contents.
 * The .deb, verification extraction (see reclaimVerification), run evidence, the TMPDIR itself and all
 * caches stay. `checkpoint(stage)` returns this run's bound receipt or throws.
 */
export function reclaimBuildScratch(plan, { repo, checkpoint, procRoot = '/proc' }) {
  const targets = [];
  const attempt = (name, target, action) => {
    try { targets.push({ name, path: target, ...action() }); }
    catch (error) {
      targets.push({ name, path: target, outcome: 'skipped', reason: error.skipReason ?? 'safety-check-failed',
        ...(error.auditIssue ? { auditIssue: error.auditIssue } : {}) });
    }
  };
  let keep;
  try {
    assertPlanPaths(plan, repo);
    checkpoint('finalization');
    if (checkpoint('verification').packageSha256 === undefined) throw skip('unverified');
    keep = [...protectedPaths(plan, repo), path.join(plan.work, 'verify')];
  } catch { return { performed: false, reason: 'run-not-proven', targets }; }
  // The receipt digests prove each tree is still the one this run produced.
  for (const [name, target, stage, field, options] of [
    ['app', plan.app, 'app', 'appTreeSha256'],
    ['package-root', plan.packageRoot, 'package', 'packageStagingSha256'],
  ]) attempt(name, target, () => reclaim(target, { keep, procRoot, identity: () => {
    if (treeDigest(target, options) !== checkpoint(stage)[field]) throw skip('content-changed');
  } }));
  // TMPDIR belongs to this private run; the directory stays for installed checks.
  let entries = [];
  attempt('tmp', plan.tmp, () => { entries = fs.readdirSync(plan.tmp); return { outcome: 'retained-directory' }; });
  for (const entry of entries) {
    const target = path.join(plan.tmp, entry);
    attempt('tmp-entry', target, () => reclaim(target, { keep, procRoot }));
  }
  return { performed: targets.some(row => row.outcome === 'removed'), targets };
}

const manifestFile = plan => path.join(plan.run, 'verified-payload-manifest.json');
const reclaimFile = plan => path.join(plan.run, 'verification-reclaim.json');

/**
 * Evidence that replaces this run's verification copy, or null when the copy
 * is still the evidence. The manifest must hash to the package receipt.
 */
export function reclaimedVerification(plan) {
  let record;
  try { record = readJson(reclaimFile(plan)); }
  catch (error) { if (gone(error)) return null; throw error; }
  const bound = { planSha256: fileHash(path.join(plan.run, 'plan.json')), sourceCommit: plan.pin.commit };
  requireReceipt(record, { ...bound, stage: 'verification-reclaim' });
  const pkg = requireReceipt(readJson(path.join(plan.run, 'package.json')), { ...bound, stage: 'package' });
  if (!fs.lstatSync(manifestFile(plan), { throwIfNoEntry: false })?.isFile()) throw Error('BUILD_VERIFIED_MANIFEST_CHANGED');
  const text = fs.readFileSync(manifestFile(plan), 'utf8');
  if (record.packageTreeSha256 !== pkg.packageTreeSha256 || sha256(text) !== pkg.packageTreeSha256)
    throw Error('BUILD_VERIFIED_MANIFEST_CHANGED');
  return { record, files: new Map(JSON.parse(text)) };
}

// Another unfinished run, in either managed root, may still read its
// reference app or helpers from here. Unreadable state holds the copy.
function neededByUnfinishedRun(plan, target) {
  const list = dir => {
    try { return fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { if (gone(error)) return []; throw error; }
  };
  const mentions = value => {
    if (value !== null && typeof value === 'object') return Object.values(value).some(mentions);
    if (typeof value !== 'string' || !path.isAbsolute(value)) return false;
    if (within(path.resolve(value), target)) return true;
    try { return within(fs.realpathSync(value), target); }
    catch { return false; }
  };
  const finished = (run, other) => {
    try {
      return Boolean(requireReceipt(readJson(path.join(run, 'finalization.json')), { stage: 'finalization',
        planSha256: fileHash(path.join(run, 'plan.json')), sourceCommit: other.pin?.commit }));
    } catch { return false; }
  };
  function search(dir) {
    if (dir === plan.run) return false;
    const entries = list(dir);
    if (entries.some(entry => entry.name === 'plan.json' && entry.isFile())) {
      const text = fs.readFileSync(path.join(dir, 'plan.json'), 'utf8');
      let other;
      // A plan still being written cannot be parsed yet.
      try { other = JSON.parse(text); } catch { if (text.includes(target)) return true; }
      // Copies kept as evidence elsewhere cannot run; only a bound plan can.
      if (other?.run === dir) return mentions(other) && !finished(dir, other);
    }
    return entries.some(entry => entry.isDirectory() && search(path.join(dir, entry.name)));
  }
  const roots = managedBuildRoots().filter(root => fs.existsSync(root)).map(root => fs.realpathSync(root));
  return [...new Set(roots)].some(search);
}

function recordReclaim(plan, pkg, text, capacity) {
  const temporary = manifestFile(plan) + '.' + randomUUID();
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, manifestFile(plan));
  writeNew(reclaimFile(plan), { schemaVersion: 1, ok: true, stage: 'verification-reclaim',
    planSha256: pkg.planSha256, sourceCommit: pkg.sourceCommit, packageSha256: pkg.sha256,
    packageTreeSha256: pkg.packageTreeSha256, capacityStages: capacity.projection.stages });
  const dir = fs.openSync(plan.run, 'r');
  try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
}

/**
 * Reclaim the unpacked verification copy once the package is handed to APT.
 * `capacity` is the next-build projection measured while the copy exists.
 * Its manifest and capacity measurements are durable before the first unlink,
 * so later checks and an interrupted removal never depend on a partial tree.
 */
export function reclaimVerification(plan, { repo, checkpoint, capacity, procRoot = '/proc' }) {
  const target = path.join(plan.work, 'verify'), row = { name: 'verification', path: target };
  try {
    if (!capacity?.projection?.stages?.length) throw skip('next-build-sizes-unmeasured');
    assertPlanPaths(plan, repo);
    checkpoint('finalization');
    const pkg = checkpoint('package'), packageSha256 = fileHash(plan.deb);
    if (pkg.sha256 !== packageSha256 || checkpoint('verification').packageSha256 !== packageSha256)
      throw skip('package-changed');
    const prior = reclaimedVerification(plan);
    if (neededByUnfinishedRun(plan, target)) throw skip('needed-by-unfinished-run');
    return { ...row, ...reclaim(target, { keep: protectedPaths(plan, repo), procRoot, identity: () => {
      const text = treeManifest(target);
      if (sha256(text) === pkg.packageTreeSha256) {
        if (!prior) recordReclaim(plan, pkg, text, capacity);
        return;
      }
      // An interrupted removal may leave fewer files, never different ones.
      if (!prior || JSON.parse(text).some(([file, entry]) =>
        JSON.stringify(prior.files.get(file)) !== JSON.stringify(entry))) throw skip('content-changed');
    } }) };
  } catch (error) {
    return { ...row, outcome: 'skipped', reason: error.skipReason ?? 'safety-check-failed',
      ...(error.auditIssue ? { auditIssue: error.auditIssue } : {}) };
  }
}

// An unselected CLI build has nothing to reclaim, so it is not a skipped cleanup.
export function cleanupSummary(targets, cliArtifacts) {
  const rows = cliArtifacts.reason === 'cli-not-selected' ? targets : [...targets, cliArtifacts];
  return {
    cleanupSkipped: rows.filter(row => ['skipped', 'partial'].includes(row.outcome)).length,
    cleanupAuditIssues: [...new Set(rows.map(row => row.auditIssue).filter(Boolean))],
  };
}

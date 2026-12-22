// Post-handoff reclaim of one verified run's disposable construction files.
// Targets are derived from the frozen plan and checked again here. Anything
// that cannot be proven safe is left in place and reported; nothing throws.
import fs from 'node:fs';
import path from 'node:path';
import { assertPlanPaths, treeDigest } from './build-workflow.mjs';

const within = (file, root) => file === root || file.startsWith(root + path.sep);
const gone = error => error.code === 'ENOENT' || error.code === 'ESRCH';
const denied = error => error.code === 'EACCES' || error.code === 'EPERM';

function skip(reason) { return Object.assign(Error(reason), { skipReason: reason }); }

// Files the run was given, or must keep, are never inside a reclaimed tree.
function protectedPaths(plan, repo) {
  const inputs = [repo, plan.deb, plan.upstreamDeb, plan.signedDir, plan.referenceApp, plan.referenceDeb,
    plan.prebuiltRoot, plan.runningApp, plan.asar?.file, plan.updater?.file, plan.pin.featureConfig,
    path.join(plan.work, 'verify'), ...(plan.helpers ?? []).map(row => row.file)]
    .filter(file => typeof file === 'string' && file);
  return inputs.flatMap(file => {
    try { return [path.resolve(file), fs.realpathSync(file)]; }
    catch (error) { if (gone(error)) return [path.resolve(file)]; throw error; }
  });
}

function mountPoints(procRoot) {
  return fs.readFileSync(path.join(procRoot, 'self/mountinfo'), 'utf8').split('\n').filter(Boolean)
    .map(line => line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))));
}

// Every path a visible process holds open, maps, runs from or names.
function liveReferences(procRoot) {
  const references = new Set();
  for (const pid of fs.readdirSync(procRoot).filter(name => /^\d+$/.test(name))) {
    const base = path.join(procRoot, pid);
    let blocked = false;
    const attempt = read => {
      try { return read(); }
      catch (error) {
        if (denied(error)) blocked = true; else if (!gone(error)) throw error;
        return null;
      }
    };
    const link = file => { const value = attempt(() => fs.readlinkSync(file)); if (value) references.add(value); };
    for (const name of ['cwd', 'exe', 'root']) link(path.join(base, name));
    for (const fd of attempt(() => fs.readdirSync(path.join(base, 'fd'))) ?? []) link(path.join(base, 'fd', fd));
    for (const line of (attempt(() => fs.readFileSync(path.join(base, 'maps'), 'utf8')) ?? '').split('\n')) {
      const start = line.indexOf('/');
      if (start !== -1) references.add(line.slice(start));
    }
    for (const arg of (attempt(() => fs.readFileSync(path.join(base, 'cmdline'), 'utf8')) ?? '').split('\0')) {
      if (!arg) continue;
      references.add(arg);
      if (arg.includes('=')) references.add(arg.slice(arg.indexOf('=') + 1));
    }
    if (blocked && fs.existsSync(base)) throw skip('incomplete-process-audit');
  }
  let sockets = '';
  try { sockets = fs.readFileSync(path.join(procRoot, 'net/unix'), 'utf8'); }
  catch (error) { if (!gone(error)) throw error; }
  for (const line of sockets.split('\n')) {
    const start = line.indexOf('/');
    if (start !== -1) references.add(line.slice(start));
  }
  return [...references];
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
  if (liveReferences(procRoot).some(file => within(file, target))) throw skip('in-use');
  const now = fs.lstatSync(target);
  if (now.dev !== before.dev || now.ino !== before.ino) throw skip('replaced-path');
  try { fs.rmSync(target, { recursive: true }); }
  catch { return { outcome: 'partial', reason: 'removal-failed' }; }
  return { outcome: 'removed' };
}

/**
 * Reclaim the app assembly, the package staging tree and the TMPDIR contents.
 * The .deb, verification extraction, run evidence, the TMPDIR itself and all
 * caches stay. `checkpoint(stage)` returns this run's bound receipt or throws.
 */
export function reclaimBuildScratch(plan, { repo, checkpoint, procRoot = '/proc' }) {
  const targets = [];
  const attempt = (name, target, action) => {
    try { targets.push({ name, path: target, ...action() }); }
    catch (error) {
      targets.push({ name, path: target, outcome: 'skipped', reason: error.skipReason ?? 'safety-check-failed' });
    }
  };
  let keep;
  try {
    assertPlanPaths(plan, repo);
    checkpoint('finalization');
    if (checkpoint('verification').packageSha256 === undefined) throw skip('unverified');
    keep = protectedPaths(plan, repo);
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

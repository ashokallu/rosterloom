// Track trusted-host launches in transient user scopes when systemd is
// available. A process group alone does not contain a child that calls setsid.
// These scopes track the processes started inside them; they do not claim that
// arbitrary work delegated to an unrelated host service is contained.
import { execFile } from 'node:child_process';
import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants as C, promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { publishFile, withJournalLock } from './child-task-journal.mjs';

const exec = promisify(execFile);
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const UNIT = /^codex-acp-[a-f0-9]{32}\.scope$/u;
const HASH = /^[a-f0-9]{32}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const BOOT = /^[a-f0-9-]{8,64}$/u;
const FILE_ID = /^[0-9]+:[0-9]+$/u;
const OWNED = new WeakSet();
const RECEIPTS = new WeakSet();
const LAUNCH_GATES = new WeakSet();

export function isTrustedHostScopeReceipt(value) {
  return value !== null && typeof value === 'object' && RECEIPTS.has(value);
}

export function trustedHostUnboundScopeDigest(proof, childId) {
  if (!isTrustedHostScopeReceipt(proof) || proof.childId !== childId ||
      proof.scopeEmpty !== true || proof.bindingDigest !== null) return null;
  return createHash('sha256').update(JSON.stringify(
    [childId, proof.unit, proof.bootId, proof.invocationId, proof.controlGroup])).digest('hex');
}

export function trustedHostBindingDigest(binding) {
  if (!binding || typeof binding.sessionId !== 'string' || !binding.sessionId ||
      typeof binding.connectionId !== 'string' || !binding.connectionId) return null;
  return createHash('sha256').update(JSON.stringify([binding.sessionId, binding.connectionId])).digest('hex');
}

export function trustedHostScopeProvesBinding(proof, binding) {
  const digest = trustedHostBindingDigest(binding);
  return digest !== null && isTrustedHostScopeReceipt(proof) &&
    (proof.bindingDigest === digest || (proof.bindingDigest === null &&
      proof.resumeAttemptId != null && proof.drainedPriorBindingDigest === digest));
}

export function trustedHostScopeProvesResumeDrain(proof, childId, attemptId, binding) {
  return isTrustedHostScopeReceipt(proof) && proof.childId === childId &&
    proof.bindingDigest === null && proof.resumeAttemptId === attemptId &&
    trustedHostScopeProvesBinding(proof, binding);
}

// Pre-70f86a745 scope files never recorded resumeAttemptId or
// drainedPriorBindingDigest. Accept such a legacy unbound drained scope only
// when no post-70f86a745 attempt mismatch exists, systemd actually bound an
// invocation/controlGroup for it (excluding abandonUnstarted stubs), and either
// the prior binding had already closed in the journal or the host rebooted.
export function trustedHostScopeProvesHistoricalResumeDrain(proof, childId, attemptId, binding, {
  priorBindingClosedBeforeClaim = false, sameBoot = null,
} = {}) {
  if (trustedHostScopeProvesResumeDrain(proof, childId, attemptId, binding)) return true;
  if (trustedHostBindingDigest(binding) === null || !isTrustedHostScopeReceipt(proof) ||
      proof.childId !== childId || proof.scopeEmpty !== true || proof.bindingDigest !== null ||
      proof.resumeAttemptId !== undefined || proof.drainedPriorBindingDigest !== undefined ||
      !HASH.test(proof.invocationId ?? '') || typeof proof.controlGroup !== 'string') {
    return false;
  }
  return priorBindingClosedBeforeClaim === true || sameBoot === false;
}

// Whether a child's drained scope record is still the saved connection's, with
// no trace of this resume attempt. That alone does not prove the attempt never
// launched: a host without a scope manager launches without a scope record.
// The caller must also hold positive no-launch evidence. Returns the digest
// that retires such an attempt, or null.
export function trustedHostUnlaunchedResumeDigest(proof, childId, attemptId, binding) {
  const digest = trustedHostBindingDigest(binding);
  if (digest === null || !ID.test(attemptId ?? '') || !isTrustedHostScopeReceipt(proof) ||
      proof.childId !== childId || proof.scopeEmpty !== true || proof.bindingDigest !== digest ||
      proof.resumeAttemptId === attemptId) return null;
  return createHash('sha256').update(JSON.stringify(['unlaunched-resume', childId, attemptId, digest,
    proof.unit, proof.bootId, proof.invocationId, proof.controlGroup])).digest('hex');
}

function statFields(text) {
  const close = text.lastIndexOf(')');
  const fields = close < 0 ? [] : text.slice(close + 1).trim().split(/\s+/u);
  const ticks = Number(fields[19]);
  return Number.isSafeInteger(ticks) && ticks > 0 ? { state: fields[0], startTicks: ticks } : null;
}

async function processIdentity(pid) {
  try {
    const identity = statFields(await fs.readFile(`/proc/${pid}/stat`, 'utf8'));
    if (!identity) throw Error('host process identity is unreadable');
    return identity;
  }
  catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

async function currentBoot() {
  const boot = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  if (!BOOT.test(boot)) throw Error('host boot identity unavailable');
  return boot;
}

async function readPrivateBytes(file, uid, maxBytes, label) {
  let handle;
  try {
    handle = await fs.open(file, C.O_RDONLY | C.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || (uid !== undefined && info.uid !== uid) || info.nlink !== 1 ||
        (info.mode & 0o077) !== 0 || info.size > maxBytes)
      throw Error(`${label} is not private`);
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (bytes.length !== info.size || info.dev !== after.dev || info.ino !== after.ino ||
        info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs)
      throw Error(`${label} changed while reading`);
    return bytes;
  } finally { await handle?.close(); }
}

// Confined sessions have no transient scope. The host records the Linux boot
// before every launch, then ties that record to the launch's saved binding. A
// record from an earlier boot proves every process of that launch, and of any
// launch before it, has ended. A missing, altered or same-boot record proves
// nothing.
export function createConfinedLaunchBootStore({ rootDir }) {
  const uid = process.getuid?.();
  const directory = path.join(rootDir, 'confined-launch-boots');
  const keyFile = path.join(directory, 'key');
  const fileFor = childId => path.join(directory, `${createHash('sha256').update(childId).digest('hex')}.json`);
  const readKey = async () => {
    const key = await readPrivateBytes(keyFile, uid, 32, 'confined launch key');
    if (key.length !== 32) throw Error('confined launch key is invalid');
    return key;
  };
  const ensureKey = async () => {
    try { return await readKey(); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    try { await publishFile(keyFile, randomBytes(32)); }
    catch (error) { if (error?.code !== 'EEXIST') throw error; }
    return readKey();
  };
  const sign = (key, { childId, bootId, bindingDigest }) =>
    createHmac('sha256', key).update(JSON.stringify([1, childId, bootId, bindingDigest])).digest('hex');
  // null: never recorded. false: recorded but not trustworthy.
  const read = async childId => {
    let bytes;
    try { bytes = await readPrivateBytes(fileFor(childId), uid, 16 * 1024, 'confined launch record'); }
    catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
    try {
      const record = JSON.parse(bytes.toString('utf8'));
      const expected = Buffer.from(sign(await readKey(), record));
      const actual = Buffer.from(String(record.mac));
      return record.childId === childId && BOOT.test(record.bootId ?? '') &&
        actual.length === expected.length && timingSafeEqual(actual, expected) ? record : false;
    } catch { return false; }
  };
  const write = async (childId, bootId, bindingDigest) => {
    const record = { childId, bootId, bindingDigest };
    record.mac = sign(await ensureKey(), record);
    await publishFile(fileFor(childId), JSON.stringify(record), { replace: true });
  };
  return Object.freeze({
    // Call before the launch. The last saved binding is kept, so a launch that
    // never binds still leaves this boot on record until the next reboot.
    async record(childId) {
      const previous = await read(childId);
      await write(childId, await currentBoot(), previous ? previous.bindingDigest : null);
    },
    async attach(childId, binding) {
      const previous = await read(childId), bootId = await currentBoot();
      if (!previous || previous.bootId !== bootId) throw Error('confined launch was not recorded');
      await write(childId, bootId, trustedHostBindingDigest(binding));
    },
    async inspect(childId, binding) {
      const record = await read(childId);
      if (record === null) return 'unrecorded';
      const digest = trustedHostBindingDigest(binding);
      return record && digest !== null && record.bindingDigest === digest &&
        record.bootId !== await currentBoot() ? 'prior-boot' : 'unproven';
    },
  });
}

async function checkedExecutable(file, uid) {
  try {
    const real = await fs.realpath(file), info = await fs.stat(real);
    return info.isFile() && (info.mode & 0o111) !== 0 && (info.mode & 0o6022) === 0 &&
      (info.uid === 0 || info.uid === uid) ? real : null;
  } catch { return null; }
}

function validRecord(value, childId) {
  return value && typeof value === 'object' && !Array.isArray(value) && value.schema === 1 &&
    value.childId === childId && UNIT.test(value.unit ?? '') && BOOT.test(value.bootId ?? '') &&
    Number.isSafeInteger(value.uid) && value.uid >= 0 && Number.isSafeInteger(value.ownerPid) && value.ownerPid > 0 &&
    Number.isSafeInteger(value.ownerStartTicks) && value.ownerStartTicks > 0 &&
    ['prepared', 'unstarted', 'bound', 'drained'].includes(value.state) &&
    (value.spawnPossible === undefined || typeof value.spawnPossible === 'boolean') &&
    (value.gatedLaunch === undefined || typeof value.gatedLaunch === 'boolean') &&
    (value.bindingDigest === undefined || DIGEST.test(value.bindingDigest)) &&
    (value.resumeAttemptId === undefined || ID.test(value.resumeAttemptId)) &&
    (value.drainedPriorBindingDigest === undefined || DIGEST.test(value.drainedPriorBindingDigest)) &&
    (['prepared', 'unstarted'].includes(value.state) || (HASH.test(value.invocationId ?? '') &&
      Number.isSafeInteger(value.cgroupMountId) && value.cgroupMountId > 0 &&
      FILE_ID.test(value.cgroupMountIdentity ?? '') && FILE_ID.test(value.cgroupIdentity ?? '') &&
      typeof value.controlGroup === 'string' && value.controlGroup.startsWith('/') &&
      path.posix.normalize(value.controlGroup) === value.controlGroup &&
      value.controlGroup.split('/').includes(`user-${value.uid}.slice`) &&
      value.controlGroup.split('/').includes(`user@${value.uid}.service`) &&
      path.posix.basename(value.controlGroup) === value.unit));
}

async function readRecord(file, childId, uid) {
  try {
    const bytes = await readPrivateBytes(file, uid, 16 * 1024, 'trusted-host scope record');
    const value = JSON.parse(bytes.toString('utf8'));
    if (!validRecord(value, childId) || value.uid !== uid) throw Error('trusted-host scope record is invalid');
    return value;
  } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

// The cgroup2 events file reports whether this group or any sub-group still
// contains processes. A removed cgroup is empty; inability to inspect the
// mount or its parent is never treated as an empty observation.
async function cgroupObservation(controlGroup, expected = null) {
  const mountinfo = await fs.readFile('/proc/self/mountinfo', 'utf8');
  const row = mountinfo.split('\n').find(line => line.includes(' - cgroup2 '));
  if (!row) return null;
  const fields = row.split(' - ')[0].split(' ');
  const mountId = Number(fields[0]);
  if (fields[3] !== '/' || !Number.isSafeInteger(mountId) || mountId < 1) return null;
  const raw = fields[4];
  const mount = raw?.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
  if (!mount || !path.isAbsolute(mount)) return null;
  const root = await fs.realpath(mount);
  const rootInfo = await fs.stat(root);
  const mountIdentity = `${rootInfo.dev}:${rootInfo.ino}`;
  if (!rootInfo.isDirectory() || (expected &&
      (mountId !== expected.cgroupMountId || mountIdentity !== expected.cgroupMountIdentity))) return null;
  const candidate = path.join(root, controlGroup.slice(1));
  if (!candidate.startsWith(root + path.sep)) return null;
  try {
    const real = await fs.realpath(candidate);
    if (real !== candidate) return null;
    const info = await fs.stat(candidate);
    const identity = `${info.dev}:${info.ino}`;
    if (!info.isDirectory() || (expected && identity !== expected.cgroupIdentity)) return null;
    const events = await fs.readFile(path.join(candidate, 'cgroup.events'), 'utf8');
    const populated = [...events.matchAll(/^populated ([01])$/gmu)];
    if (populated.length !== 1) return null;
    return { empty: populated[0][1] === '0', cgroupMountId: mountId,
      cgroupMountIdentity: mountIdentity, cgroupIdentity: identity };
  } catch (error) {
    // Disappearance is proof only on the exact cgroup2 mount observed at
    // bind time; it must never manufacture the initial identity.
    if (error?.code === 'ENOENT' && expected) {
      try { await fs.lstat(candidate); } catch (missing) {
        if (missing?.code === 'ENOENT')
          return { empty: true, cgroupMountId: mountId, cgroupMountIdentity: mountIdentity };
      }
    }
    return null;
  }
}

export async function createTrustedHostScopeManager({ rootDir, env = process.env, gatePath = null,
  systemdRun = '/usr/bin/systemd-run', systemctl = '/usr/bin/systemctl' } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir)) throw new TypeError('absolute scope root required');
  if (gatePath !== null && (typeof gatePath !== 'string' || !path.isAbsolute(gatePath)))
    throw new TypeError('absolute host scope gate required');
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid)) return null;
  const [run, ctl] = await Promise.all([checkedExecutable(systemdRun, uid), checkedExecutable(systemctl, uid)]);
  const runtimeDir = typeof env.XDG_RUNTIME_DIR === 'string' && path.isAbsolute(env.XDG_RUNTIME_DIR)
    ? env.XDG_RUNTIME_DIR : `/run/user/${uid}`;
  try {
    const info = await fs.lstat(runtimeDir), bus = await fs.lstat(path.join(runtimeDir, 'bus'));
    if (!run || !ctl || !info.isDirectory() || info.isSymbolicLink() || info.uid !== uid ||
        (info.mode & 0o022) !== 0 || await fs.realpath(runtimeDir) !== runtimeDir ||
        !bus.isSocket() || bus.uid !== uid) return null;
  } catch { return null; }
  const managerEnv = { HOME: env.HOME ?? '', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: runtimeDir, LANG: 'C.UTF-8' };
  try {
    await exec(ctl, ['--user', 'show', '--property=Version'],
      { env: managerEnv, timeout: 1_500, maxBuffer: 16 * 1024 });
  } catch { return null; }
  const directory = path.join(rootDir, 'trusted-host-scopes');
  const rootFor = childId => path.join(directory, createHash('sha256').update(childId).digest('hex'));
  const fileFor = childId => path.join(rootFor(childId), 'scope.json');
  const locked = (childId, operation) => withJournalLock(rootFor(childId), operation);
  async function show(unit) {
    const { stdout } = await exec(ctl, ['--user', 'show', unit, '--property=Id', '--property=LoadState',
      '--property=ActiveState', '--property=ControlGroup', '--property=InvocationID', '--property=KillMode'],
    { env: managerEnv, timeout: 5_000, maxBuffer: 16 * 1024 });
    return Object.fromEntries(stdout.split('\n').filter(line => line.includes('='))
      .map(line => { const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1)]; }));
  }
  async function publish(record) {
    await publishFile(fileFor(record.childId), JSON.stringify(record), { replace: true });
  }
  function receipt(record, sameBootBoundDrain = false, priorOwnerGone = false) {
    const value = Object.freeze({ childId: record.childId, unit: record.unit, bootId: record.bootId,
      invocationId: record.invocationId, controlGroup: record.controlGroup, scope: 'systemd-user-scope',
      bindingDigest: record.bindingDigest ?? null,
      ...(sameBootBoundDrain ? { sameBootBoundDrain: true } : {}),
      ...(priorOwnerGone ? { priorOwnerGone: true } : {}),
      ...(record.resumeAttemptId ? { resumeAttemptId: record.resumeAttemptId } : {}),
      ...(record.drainedPriorBindingDigest ? { drainedPriorBindingDigest: record.drainedPriorBindingDigest } : {}),
      scopeEmpty: true, hostWideNonOverlapProven: false });
    RECEIPTS.add(value);
    return value;
  }
  async function attachBinding(childId, binding) {
    const bindingDigest = trustedHostBindingDigest(binding);
    if (!ID.test(childId ?? '') || bindingDigest === null) throw Error('invalid trusted-host scope binding');
    return locked(childId, async () => {
      const record = await readRecord(fileFor(childId), childId, uid);
      if (!record || record.state !== 'bound' || record.ownerPid !== process.pid ||
          record.bootId !== await currentBoot() ||
          (record.bindingDigest && record.bindingDigest !== bindingDigest))
        throw Error('trusted-host scope is not bound to this live session');
      const owner = await processIdentity(process.pid);
      if (!owner || owner.startTicks !== record.ownerStartTicks) throw Error('trusted-host scope owner changed');
      await publish({ ...record, bindingDigest });
      return true;
    });
  }
  async function prepare(childId, { resumeAttemptId = null } = {}) {
    if (!ID.test(childId ?? '') || (resumeAttemptId !== null && !ID.test(resumeAttemptId)))
      throw Error('invalid trusted-host child or resume attempt');
    return locked(childId, async () => {
      let previous = await readRecord(fileFor(childId), childId, uid);
      const bootId = await currentBoot();
      // An exact prompt-free resume may have verified this binding with
      // withAlreadyDrainedProof across a reboot. Preserve its digest when
      // replacing the old scope record below.
      if (resumeAttemptId !== null && previous?.state === 'bound' && previous.bootId !== bootId)
        previous = { ...previous, state: 'drained' };
      if (previous && !['drained', 'unstarted'].includes(previous.state)) {
        if (previous.state !== 'prepared' || !await drainRecord(previous))
          throw Error('prior trusted-host process scope is not drained');
      }
      const owner = await processIdentity(process.pid);
      if (!owner) throw Error('host process identity unavailable');
      const record = { schema: 1, childId, uid, bootId, ownerPid: process.pid,
        ownerStartTicks: owner.startTicks, unit: `codex-acp-${randomUUID().replaceAll('-', '')}.scope`,
        state: 'prepared', spawnPossible: false };
      if (resumeAttemptId !== null) {
        record.resumeAttemptId = resumeAttemptId;
        // Only a verified, drained predecessor may carry the saved binding
        // through a failed resume that never attached a new connection.
        const retired = ['drained', 'unstarted'].includes(previous?.state)
          ? previous.bindingDigest ?? previous.drainedPriorBindingDigest : null;
        if (retired) record.drainedPriorBindingDigest = retired;
      }
      await publish(record);
      const handle = Object.freeze({ childId, unit: record.unit, bootId, run,
        args: ['--user', '--scope', '--quiet', '--unit', record.unit], env: managerEnv });
      OWNED.add(handle);
      return handle;
    });
  }
  async function acquireLaunchGate() {
    if (gatePath === null) return null;
    let handle;
    try {
      if (path.normalize(gatePath) !== gatePath || await fs.realpath(gatePath) !== gatePath)
        throw Error('trusted-host launch gate path is unsafe');
      handle = await fs.open(gatePath, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
      const before = await handle.stat({ bigint: true });
      const parent = path.dirname(gatePath), parentBefore = await fs.lstat(parent, { bigint: true });
      const named = await fs.lstat(gatePath, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size < 4n || before.size > 4n * 1024n * 1024n ||
          (before.mode & 0o7777n) !== 0o555n || (before.uid !== 0n && before.uid !== BigInt(uid)) ||
          !parentBefore.isDirectory() || parentBefore.isSymbolicLink())
        throw Error('trusted-host launch gate is unsafe');
      const magic = Buffer.alloc(4);
      if ((await handle.read(magic, 0, magic.length, 0)).bytesRead !== magic.length ||
          !magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])))
        throw Error('trusted-host launch gate is not an ELF executable');
      const after = await handle.stat({ bigint: true }), parentAfter = await fs.lstat(parent, { bigint: true });
      const fields = ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
      if (fields.some(field => before[field] !== after[field] || before[field] !== named[field]) ||
          ['dev', 'ino', 'mode', 'uid', 'gid'].some(field => parentBefore[field] !== parentAfter[field]) ||
          await fs.realpath(gatePath) !== gatePath)
        throw Error('trusted-host launch gate changed during inspection');
      const ownedHandle = handle;
      const gate = Object.freeze({ fd: handle.fd, executablePath: gatePath, close: () => ownedHandle.close() });
      LAUNCH_GATES.add(gate);
      handle = null;
      return gate;
    } finally { await handle?.close(); }
  }
  async function markSpawnPossible(handle, { launchGate = null } = {}) {
    if (!OWNED.has(handle)) throw Error('invalid host scope handle');
    if (launchGate !== null && !LAUNCH_GATES.has(launchGate)) throw Error('invalid host launch gate');
    if (gatePath !== null && launchGate === null) throw Error('host launch gate is required');
    return locked(handle.childId, async () => {
      const record = await readRecord(fileFor(handle.childId), handle.childId, uid);
      if (!record || record.state !== 'prepared' || record.unit !== handle.unit ||
          record.spawnPossible !== false || !await ownedByCurrentProcess(record))
        throw Error('trusted-host scope changed before launch');
      await publish({ ...record, spawnPossible: true, gatedLaunch: launchGate !== null });
      return true;
    });
  }
  async function abandonUnstarted(handle) {
    if (!OWNED.has(handle)) throw Error('invalid host scope handle');
    return locked(handle.childId, async () => {
      const record = await readRecord(fileFor(handle.childId), handle.childId, uid);
      if (!record || record.state !== 'prepared' || record.unit !== handle.unit) return false;
      await publish({ ...record, state: 'unstarted' });
      return true;
    });
  }
  async function bind(handle, pid) {
    if (!OWNED.has(handle) || !Number.isSafeInteger(pid) || pid < 1) throw Error('invalid host scope handle');
    return locked(handle.childId, async () => {
      const record = await readRecord(fileFor(handle.childId), handle.childId, uid);
      if (!record || record.state !== 'prepared' || record.spawnPossible !== true ||
          record.unit !== handle.unit || record.bootId !== await currentBoot())
        throw Error('trusted-host scope changed before binding');
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const process = await processIdentity(pid);
        if (!process) break;
        let unit, cgroups, observed;
        try {
          unit = await show(handle.unit);
          cgroups = await fs.readFile(`/proc/${pid}/cgroup`, 'utf8');
          if (typeof unit.ControlGroup === 'string') observed = await cgroupObservation(unit.ControlGroup);
        } catch { /* The scope may not have been registered yet. */ }
        if (unit?.Id === handle.unit && unit.LoadState === 'loaded' && unit.ActiveState === 'active' &&
            unit.KillMode === 'control-group' && HASH.test(unit.InvocationID ?? '') &&
            typeof unit.ControlGroup === 'string' && path.posix.basename(unit.ControlGroup) === handle.unit &&
            observed && !observed.empty &&
            cgroups?.split('\n').some(line => line.slice(line.lastIndexOf(':') + 1) === unit.ControlGroup)) {
          const { empty, ...identity } = observed;
          const bound = { ...record, ...identity, state: 'bound', invocationId: unit.InvocationID,
            controlGroup: unit.ControlGroup, leaderPid: pid, leaderStartTicks: process.startTicks };
          if (!validRecord(bound, handle.childId)) throw Error('trusted-host scope identity is invalid');
          await publish(bound);
          return true;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw Error('trusted-host process scope could not be bound');
    });
  }
  async function drainRecord(record, { allowOwner = false, forceAfterStop = false } = {}) {
    const boot = await currentBoot();
    if (record.state === 'unstarted') return receipt(record);
    if (record.state === 'prepared') {
      if (record.bootId !== boot) {
        await publish({ ...record, state: 'unstarted' });
        return receipt(record);
      }
      const owner = await processIdentity(record.ownerPid);
      if (owner && owner.state !== 'Z' && owner.startTicks === record.ownerStartTicks) return null;
      if (record.spawnPossible === false) {
        await publish({ ...record, state: 'unstarted' });
        return receipt(record);
      }
      // If launch was possible, retire an already registered exact scope.
      // An absent unit alone cannot rule out a delayed systemd registration.
      let unit, observed;
      try {
        unit = await show(record.unit);
        if (unit.LoadState === 'loaded' && typeof unit.ControlGroup === 'string')
          observed = await cgroupObservation(unit.ControlGroup);
      } catch { return null; }
      // The gate can only execute the payload after bind() has durably
      // published the scope. If the owner died with this record still
      // prepared, its pipe and pinned helper descriptor are gone; a delayed
      // systemd-run cannot start the payload even if the unit appears later.
      if (record.gatedLaunch === true && unit.LoadState === 'not-found') {
        await publish({ ...record, state: 'unstarted' });
        return receipt(record);
      }
      if (unit?.Id !== record.unit || unit.LoadState !== 'loaded' || unit.KillMode !== 'control-group' ||
          !HASH.test(unit.InvocationID ?? '') || !observed) return null;
      const { empty, ...identity } = observed;
      const bound = { ...record, ...identity, state: 'bound', invocationId: unit.InvocationID,
        controlGroup: unit.ControlGroup };
      if (!validRecord(bound, record.childId)) return null;
      await publish(bound);
      return drainRecord(bound);
    }
    if (record.bootId !== boot) {
      // Reboot retired every process from the recorded boot.
      await publish({ ...record, state: 'drained' });
      return receipt(record);
    }
    const owner = await processIdentity(record.ownerPid);
    if (record.state !== 'drained' && !allowOwner && owner && owner.state !== 'Z' && owner.startTicks === record.ownerStartTicks) return null;
    let unit;
    try { unit = await show(record.unit); } catch { return null; }
    if (unit.LoadState === 'loaded') {
      if (unit.Id !== record.unit || unit.InvocationID !== record.invocationId ||
          unit.ControlGroup !== record.controlGroup || unit.KillMode !== 'control-group') return null;
      try { await exec(ctl, ['--user', 'stop', record.unit], { env: managerEnv, timeout: 10_000, maxBuffer: 16 * 1024 }); }
      catch { /* A timed-out stop may still finish in systemd; inspect the exact scope below. */ }
    } else if (unit.LoadState !== 'not-found') return null;
    async function waitForEmpty() {
      for (let i = 0; i < 100; i++) {
        const observation = await cgroupObservation(record.controlGroup, record);
        if (observation?.empty === true) {
          await publish({ ...record, state: 'drained' });
          return receipt(record);
        }
        if (observation === null) return null;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return null;
    }
    const gracefulProof = await waitForEmpty();
    if (gracefulProof || !forceAfterStop || record.state !== 'bound') return gracefulProof;
    try {
      const current = await show(record.unit);
      if (current.LoadState !== 'loaded' || current.Id !== record.unit ||
          current.InvocationID !== record.invocationId || current.ControlGroup !== record.controlGroup ||
          current.KillMode !== 'control-group' || !await cgroupObservation(record.controlGroup, record)) return null;
      await exec(ctl, ['--user', 'kill', '--kill-whom=all', '--signal=SIGKILL', record.unit],
        { env: managerEnv, timeout: 10_000, maxBuffer: 16 * 1024 });
    } catch { return null; }
    return waitForEmpty();
  }
  async function drain(handle) {
    if (!OWNED.has(handle)) throw Error('invalid host scope handle');
    return locked(handle.childId, async () => {
      const record = await readRecord(fileFor(handle.childId), handle.childId, uid);
      if (!record || record.unit !== handle.unit) return null;
      return drainRecord(record, { allowOwner: true });
    });
  }
  // A constructor or identity check can fail after spawn but before bind.
  // The random unit was reserved before spawn; stop it only after systemd and
  // cgroup2 independently identify that exact unit. No provider binding is
  // asserted for this startup-cleanup receipt.
  async function abortUnbound(handle, { launcherReaped = false } = {}) {
    if (!OWNED.has(handle)) throw Error('invalid host scope handle');
    return locked(handle.childId, async () => {
      const record = await readRecord(fileFor(handle.childId), handle.childId, uid);
      if (!record || record.unit !== handle.unit) return null;
      if (record.state === 'bound' || record.state === 'drained' || record.state === 'unstarted')
        return drainRecord(record, { allowOwner: true });
      if (record.state !== 'prepared') return null;
      if (record.bootId !== await currentBoot()) return drainRecord(record, { allowOwner: true });
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        let unit, observed;
        try {
          unit = await show(handle.unit);
          if (unit.LoadState === 'loaded' && typeof unit.ControlGroup === 'string')
            observed = await cgroupObservation(unit.ControlGroup);
        } catch { return null; }
        if (launcherReaped && unit.LoadState === 'not-found') {
          // The spawning transport has been reaped and the unique reserved
          // unit is absent, so it cannot subsequently be registered by it.
          await publish({ ...record, state: 'unstarted' });
          return receipt(record);
        }
        if (unit.Id === handle.unit && unit.LoadState === 'loaded' && unit.KillMode === 'control-group' &&
            HASH.test(unit.InvocationID ?? '') && observed && !observed.empty) {
          const { empty, ...identity } = observed;
          const bound = { ...record, ...identity, state: 'bound', invocationId: unit.InvocationID,
            controlGroup: unit.ControlGroup };
          if (!validRecord(bound, handle.childId)) return null;
          try { await publish(bound); }
          catch {
            // Even when durable evidence cannot be saved, try to stop the
            // verified unit; the caller must still retain its cleanup hold.
            try { await exec(ctl, ['--user', 'stop', record.unit],
              { env: managerEnv, timeout: 10_000, maxBuffer: 16 * 1024 }); } catch {}
            return null;
          }
          return drainRecord(bound, { allowOwner: true });
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return null;
    });
  }
  async function recover(childId) {
    if (!ID.test(childId ?? '')) return null;
    return locked(childId, async () => {
      const record = await readRecord(fileFor(childId), childId, uid);
      if (!record) return null;
      return drainRecord(record);
    });
  }
  async function ownedByCurrentProcess(record) {
    if (!record || record.ownerPid !== process.pid || record.bootId !== await currentBoot()) return false;
    const owner = await processIdentity(process.pid);
    return !!owner && owner.startTicks === record.ownerStartTicks;
  }
  async function recoverOwned(childId) {
    if (!ID.test(childId ?? '')) return null;
    return locked(childId, async () => {
      const record = await readRecord(fileFor(childId), childId, uid);
      if (!await ownedByCurrentProcess(record) || !['bound', 'drained'].includes(record.state)) return null;
      return drainRecord(record, { allowOwner: true });
    });
  }
  // Keep the scope generation locked until the journal has consumed its
  // cleanup proof. A new launch cannot replace the proof during that commit.
  async function withDrainedProof(childId, operation, {
    allowCurrentOwner = false, forceAfterStop = false, expectedBindingDigest = null,
    resumeAttempt = null,
  } = {}) {
    if (!ID.test(childId ?? '') || typeof operation !== 'function') return null;
    return locked(childId, async () => {
      const record = await readRecord(fileFor(childId), childId, uid);
      if (!record) return null;
      if (resumeAttempt !== null &&
          (record.state === 'unstarted' || record.resumeAttemptId !== resumeAttempt.id ||
            record.bindingDigest != null ||
            record.drainedPriorBindingDigest !== trustedHostBindingDigest(resumeAttempt.binding) ||
            resumeAttempt.isCurrent() !== true)) return null;
      if ((forceAfterStop && expectedBindingDigest === null) ||
          (expectedBindingDigest !== null && record.bindingDigest !== expectedBindingDigest))
        return null;
      const allowOwner = allowCurrentOwner && await ownedByCurrentProcess(record) &&
        ['bound', 'drained'].includes(record.state);
      const proof = await drainRecord(record, { allowOwner, forceAfterStop });
      return proof ? operation(proof) : null;
    });
  }
  // A closed session may use a durably drained scope without stopping any
  // process or treating an empty in-memory registry as proof after restart.
  // A scope recorded from a previous boot has no surviving process, so its
  // bound record is already drained; a same-boot record must be proven drained
  // and empty below.
  async function withAlreadyDrainedProof(childId, operation, {
    expectedBindingDigest = null, allowStaleBound = false, allowCurrentOwner = false, persistDrainIf = null,
    resumeAttempt = null, historicalUnbound = false,
  } = {}) {
    if (!ID.test(childId ?? '') || typeof operation !== 'function') return null;
    return locked(childId, async () => {
      const record = await readRecord(fileFor(childId), childId, uid);
      if (!record || !['drained', 'bound', 'unstarted'].includes(record.state)) return null;
      if (expectedBindingDigest !== null && record.bindingDigest !== expectedBindingDigest) return null;
      if (resumeAttempt !== null &&
          (record.state === 'unstarted' || record.resumeAttemptId !== resumeAttempt.id ||
            record.bindingDigest != null ||
            record.drainedPriorBindingDigest !== trustedHostBindingDigest(resumeAttempt.binding) ||
            resumeAttempt.isCurrent() !== true)) return null;
      // A reboot ends every process of the recorded scope and its owner.
      if (record.bootId !== await currentBoot()) return operation(receipt(record, false, true));
      // Within one boot, the recorded owner must itself be gone (app restart).
      let ownerGone = false;
      try {
        const recordedOwner = await processIdentity(record.ownerPid);
        ownerGone = !recordedOwner || recordedOwner.startTicks !== record.ownerStartTicks || recordedOwner.state === 'Z';
      } catch { /* An unreadable owner is treated as still present. */ }
      if (record.state === 'unstarted') {
        let unit;
        try { unit = await show(record.unit); } catch { return null; }
        if (unit.LoadState !== 'not-found') return null;
        return operation(receipt(record, false, ownerGone));
      }
      const staleBound = record.state === 'bound';
      if (staleBound) {
      const legacyUnbound = historicalUnbound && record.bindingDigest == null &&
        record.resumeAttemptId === undefined && record.drainedPriorBindingDigest === undefined;
      if (!legacyUnbound && resumeAttempt === null && (!allowStaleBound || !DIGEST.test(expectedBindingDigest ?? ''))) return null;
        const owner = await processIdentity(record.ownerPid);
        if (owner && owner.startTicks === record.ownerStartTicks && owner.state !== 'Z' &&
            !(allowCurrentOwner && record.ownerPid === process.pid)) return null;
      }
      let unit;
      try { unit = await show(record.unit); } catch { return null; }
      if (unit.LoadState === 'loaded') {
        if (unit.Id !== record.unit || unit.InvocationID !== record.invocationId ||
            unit.ControlGroup !== record.controlGroup || unit.KillMode !== 'control-group') return null;
        if (staleBound && !['inactive', 'failed'].includes(unit.ActiveState)) return null;
      } else if (unit.LoadState !== 'not-found' || (staleBound &&
          ((unit.Id && unit.Id !== record.unit) || unit.ControlGroup ||
            (unit.ActiveState && unit.ActiveState !== 'inactive') ||
            (unit.InvocationID && !/^0+$/u.test(unit.InvocationID))))) return null;
      const observation = await cgroupObservation(record.controlGroup, record);
      if (observation?.empty !== true || (resumeAttempt !== null && resumeAttempt.isCurrent() !== true)) return null;
      const result = await operation(receipt(record, staleBound, ownerGone));
      // Only a successful consuming operation may retire the durable scope.
      // Preflight leaves the record untouched and submission proves it again.
      if (staleBound && persistDrainIf?.(result) === true) await publish({ ...record, state: 'drained' });
      return result;
    });
  }
  // Read-only scope state inspection: never stops a process or writes to disk.
  async function inspectState(childId, binding = null) {
    if (!ID.test(childId ?? '')) {
      return Object.freeze({ exists: false, state: null, sameBoot: false, hasBindingDigest: false, bindingMatches: null });
    }
    try {
      const [record, boot] = await Promise.all([readRecord(fileFor(childId), childId, uid), currentBoot()]);
      if (!record) {
        return Object.freeze({ exists: false, state: null, sameBoot: false, hasBindingDigest: false, bindingMatches: null });
      }
      const expectedDigest = binding ? trustedHostBindingDigest(binding) : null;
      const bindingMatches = expectedDigest && record.bindingDigest ? record.bindingDigest === expectedDigest : null;
      const drainedPriorBindingMatches = expectedDigest && record.drainedPriorBindingDigest
        ? record.drainedPriorBindingDigest === expectedDigest : null;
      return Object.freeze({
        exists: true,
        state: record.state,
        sameBoot: record.bootId === boot,
        hasBindingDigest: typeof record.bindingDigest === 'string',
        bindingMatches,
        resumeAttemptId: record.resumeAttemptId ?? null,
        hasDrainedPriorBindingDigest: typeof record.drainedPriorBindingDigest === 'string',
        drainedPriorBindingMatches,
        invocationIdPresent: HASH.test(record.invocationId ?? ''),
      });
    } catch {
      return Object.freeze({
        exists: false, state: null, sameBoot: false, hasBindingDigest: false, bindingMatches: null, unreadable: true,
      });
    }
  }
  return Object.freeze({ prepare, acquireLaunchGate, markSpawnPossible, abandonUnstarted, bind, attachBinding, drain, abortUnbound, recover, recoverOwned, withDrainedProof, withAlreadyDrainedProof, inspectState });
}

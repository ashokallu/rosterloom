// Read-only inventory of ACP child sessions that still consume an installed
// agent runtime, across every chat. The maintainer build gate uses it before
// refreshing adapters and CLIs.
//
// It reads the Desktop host's persisted child-task store directly. The store
// module itself is not used because reading through it can repair, migrate and
// republish records. Nothing here writes, locks or deletes, and nothing read
// from a record other than the agent kind leaves this module.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Mirrors host-child-task-service.mjs LIVE_STATUSES: an idle session waiting
// for a follow-up is still `running`. `reconciliation-required` is a session
// that needed recovery; the host lists it as closed and keeps it indefinitely,
// so only one written during the latest host run counts.
const OPEN = new Set(['starting', 'running', 'cancelling', 'reconciliation-required']);
const CLOSED = new Set(['succeeded', 'failed', 'cancelled']);
// Follow-up states from the host's durable queue records. The host never
// re-sends an `interrupted-uncertain` row on its own.
const SETTLED_FOLLOW_UP = new Set(['delivered', 'failed', 'cancelled', 'interrupted-uncertain']);
const PENDING_FOLLOW_UP = new Set(['queued', 'held', 'dispatching', 'sending', 'sent']);
const CHILD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const POINTER_BYTES = 16 * 1024 * 1024;
const FRAME_BYTES = 2 * 1024 * 1024;
// The host refuses to read back a queue record larger than this bound.
const QUEUE_BYTES = 256 * 1024;
// Mirrors the host's follow-up record identity, which it validates on every path.
const QUEUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_TAIL_FRAMES = 100_000;
const INVENTORY_ATTEMPTS = 3;
const PID = /^[1-9]\d*$/;
const PROC_SUPER_MAGIC = 0x9fa0;
const PF_KTHREAD = 0x00200000;

class Ambiguous extends Error {}
class InventoryChanged extends Error {}
const demand = condition => { if (!condition) throw new Ambiguous(); };
const unchanged = condition => { if (!condition) throw new InventoryChanged(); };
const sha256 = value => createHash('sha256').update(value).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Mirrors the store's projectedOutput and projectionValue. A stored pointer is
// evidence of its own session only when it reproduces the digest sealed in the
// checkpoint frame it names, which is what the host verifies when it loads one.
// Exported so fixtures can seal a digest the producer would have written.
const projectedOutput = (output) => {
  if (!output || output.pending === undefined) return output;
  if (output.lastOrdinal === -1 && output.bytes === 0 && output.preview === '' && output.finalObserved !== true)
    return undefined;
  const { pending, ...value } = output;
  return value;
};
export const projectionValue = (state, { includeOutputReconciliation = false } = {}) => {
  const output = projectedOutput(state.output);
  return { record: state.record, totalMessages: state.totalMessages, totalActivity: state.totalActivity,
    createdAt: state.createdAt,
    ...(state.objective ? { objective: state.objective } : {}),
    ...(output ? { output } : {}),
    ...(includeOutputReconciliation && state.outputReconciliation ? { outputReconciliation: state.outputReconciliation } : {}),
    ...(state.checkpoint ? { checkpoint: state.checkpoint } : {}),
    ...(state.failure ? { failure: state.failure } : {}),
    ...(state.scopeGates ? { scopeGates: state.scopeGates } : {}),
    ...(state.legacyDigest ? { legacyDigest: state.legacyDigest } : {}) };
};
const projectionMatches = (state, expected) =>
  sha256(JSON.stringify(projectionValue(state))) === expected ||
  Boolean(state.outputReconciliation &&
    sha256(JSON.stringify(projectionValue(state, { includeOutputReconciliation: true }))) === expected);

// Same precedence as resolveChildTaskRootDir in host-runtime.mjs.
function childTaskRoot(env) {
  const first = (...values) => values.find(value => typeof value === 'string' && value.trim() !== '');
  const explicit = first(env.CODEX_LINUX_ACP_CHILD_TASK_ROOT);
  if (explicit) return explicit;
  const subdirectory = path.join('codex-desktop', 'acp-child-tasks');
  const stateHome = first(env.XDG_STATE_HOME);
  if (stateHome) return path.join(stateHome, subdirectory);
  const home = first(env.HOME, os.homedir());
  return home ? path.join(home, '.local', 'state', subdirectory) : null;
}

// Returns null only for a path that does not exist.
async function statOrNull(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Use only for entries already observed in this attempt.
async function readPresent(read) {
  try { return await read(); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') throw new InventoryChanged();
    throw error;
  }
}

async function entries(directory) {
  const info = await statOrNull(directory);
  if (info === null) return [];
  demand(info.isDirectory());
  return (await readPresent(() => fs.readdir(directory, { withFileTypes: true })))
    .filter(entry => !entry.name.startsWith('.pending-'))
    .sort((left, right) => (left.name < right.name ? -1 : 1));
}

async function readJson(file, maxBytes) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    demand(info.isFile() && info.size <= maxBytes);
    const value = JSON.parse(await handle.readFile('utf8'));
    demand(isObject(value));
    return value;
  } finally { await handle.close(); }
}

const framePath = (root, id, seq) => path.join(root, 'history', id,
  String(Math.floor((seq - 1) / 256)).padStart(6, '0'), `${String(seq).padStart(12, '0')}.json`);

async function readFrame(root, id, seq) {
  const { hash, ...payload } = await readJson(framePath(root, id, seq), FRAME_BYTES);
  demand(payload.v === 1 && payload.childId === id && payload.seq === seq &&
    isObject(payload.body) && hash === sha256(JSON.stringify(payload)));
  return { hash, prev: payload.prev, body: payload.body };
}

// The owner abandoned the session and its transport is confirmed gone.
function abandoned(body) {
  const receipt = (body.kind === 'record' ? body.ownerSessionCleanup : null) ?? body.retainedSessionCleanup;
  return receipt?.schema === 2 && receipt.transport === 'confirmed' && receipt.disposition === 'abandoned';
}

// The saved record is a checkpoint; later journal frames supersede it.
async function inspectChild(root, id, hasPointer) {
  let record = null, seq = 0, hash = null, closedByOwner = false;
  if (hasPointer) {
    const file = path.join(root, 'children', `${id}.json`);
    const pointer = await readPresent(() => readJson(file, POINTER_BYTES));
    // A record from the first store format has no journal of its own yet.
    if (pointer.schema !== 2) {
      demand(pointer.childId === id && await statOrNull(path.join(root, 'history', id)) === null);
      const { mtimeMs } = await readPresent(() => fs.lstat(file));
      return { record: pointer, closedByOwner, seq: null, writtenAt: mtimeMs };
    }
    demand(pointer.childId === id && isObject(pointer.record) && pointer.record.childId === id &&
      Number.isSafeInteger(pointer.seq) && pointer.seq >= 1);
    const checkpoint = await readFrame(root, id, pointer.seq);
    demand(checkpoint.hash === pointer.hash);
    // The pointer carries its own copy of the record. The frame hash above
    // authenticates the frame, not this projection, so seal it the same way
    // the host does when it loads a pointer.
    demand(typeof checkpoint.body.projectionDigest === 'string' &&
      projectionMatches(pointer, checkpoint.body.projectionDigest));
    ({ record, seq, hash } = pointer);
    closedByOwner = abandoned(checkpoint.body);
  }
  for (let walked = 0; await statOrNull(framePath(root, id, seq + 1)) !== null; walked += 1) {
    demand(walked < MAX_TAIL_FRAMES);
    const frame = await readPresent(() => readFrame(root, id, seq + 1));
    demand(hash === null || frame.prev === hash);
    seq += 1;
    hash = frame.hash;
    if (frame.body.kind === 'record') {
      demand(isObject(frame.body.meta) && frame.body.meta.childId === id);
      record = frame.body.meta;
      closedByOwner = abandoned(frame.body);
    }
  }
  // An acknowledged head beyond the last readable frame means lost history.
  const headFile = path.join(root, 'history', id, 'head.json');
  if (await statOrNull(headFile) !== null) {
    const head = await readPresent(() => readJson(headFile, 1024));
    demand(Number.isSafeInteger(head.seq) && head.seq <= seq);
  }
  const writtenAt = record === null ? null :
    (await readPresent(() => fs.lstat(framePath(root, id, seq)))).mtimeMs;
  return { record, closedByOwner, seq, writtenAt };
}

// Start of the latest host run, from the follow-up queue owner marker. Null
// when no host has written one, so nothing can be dated as an earlier run.
async function latestHostStart(root) {
  const marker = path.join(root, 'follow-up-queue-owner.json');
  if (await statOrNull(marker) === null) return { startedAt: null, cutoff: null };
  const owner = await readPresent(() => readJson(marker, 4096));
  const startedAt = Date.parse(owner.startedAt);
  demand(Number.isFinite(startedAt));
  // A timestamp alone cannot retire an open writer. Match the queue owner's
  // root, boot and process generation, then use the earlier of process birth
  // and queue acquisition. A host can acquire its queue after opening sessions.
  const unproven = { startedAt, cutoff: null };
  if (owner.schema !== 1 || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return unproven;
  const info = await fs.lstat(root);
  if (owner.rootIdentity !== `${info.dev}:${info.ino}`) return unproven;
  try {
    const boot = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    if (boot !== owner.systemBootId) return unproven;
    const stat = await fs.readFile(`/proc/${owner.pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
    if (ticks !== owner.processStart || !/^\d+$/.test(ticks)) return unproven;
    const hz = Number(execFileSync('/usr/bin/getconf', ['CLK_TCK'], { timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }));
    if (!(hz > 0 && Number.isFinite(hz))) return unproven;
    const born = Date.now() - (os.uptime() - Number(ticks) / hz) * 1000;
    return { startedAt, cutoff: Math.min(born, startedAt) - 5000, generation: ticks };
  } catch { return unproven; }
}

// These records can outlive their transport without an owner cleanup receipt.
// Restrict process-based retirement to journaled failures in the verified run.
function failedClaudeRecovery(record, seq, owner) {
  return seq !== null && owner.generation !== undefined &&
    record.agentKind === 'claude-code' && record.accessMode === 'trusted-full-host' &&
    record.status === 'reconciliation-required' && record.resumeState?.phase !== 'starting' &&
    record.progress?.kind === 'status' && record.progress.status === 'failed';
}

// The trusted route runs Node with the SDK adapter's dist/index.js and sets
// CLAUDE_CODE_EXECUTABLE to the resolved native or npm CLI.
function isClaudeCommand(value) {
  return /(?:^|\/)(?:claude|claude-code|claude-agent-acp|claude-agent-ac)$/i.test(value) ||
    /(?:^|\/)(?:@agentclientprotocol\/claude-agent-acp|@anthropic-ai\/claude-code)\//.test(value) ||
    /\/claude\/versions\/[^/]+$/.test(value);
}

async function procIdentity(proc, pid) {
  const stat = await readPresent(() => proc.readFile('/proc/' + pid + '/stat', 'utf8'));
  const end = stat.lastIndexOf(') ');
  const prefix = pid + ' (';
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  demand(stat.startsWith(prefix) && end > prefix.length && /^[A-Zt]$/.test(fields[0]) &&
    /^\d+$/.test(fields[6]) && /^\d+$/.test(fields[19]));
  return { command: stat.slice(prefix.length, end), exited: ['Z', 'X'].includes(fields[0]),
    flags: Number(fields[6]), start: fields[19] };
}

async function inspectClaudeTransport(proc) {
  if (process.platform !== 'linux' || process.getuid() !== process.geteuid()) return 'unknown';
  try {
    // An alternate or restricted proc mount cannot prove negative evidence.
    demand((await proc.statfs('/proc')).type === PROC_SUPER_MAGIC &&
      await proc.readlink('/proc/self') === String(process.pid));
    const mounts = (await proc.readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n')
      .map(line => line.split(' ')).filter(fields => fields[4] === '/proc');
    demand(mounts.length === 1 && mounts[0][3] === '/');
    const mount = mounts[0], separator = mount.indexOf('-');
    demand(separator >= 6 && mount[separator + 1] === 'proc' && mount.length === separator + 4);
    demand(![mount[5], mount[separator + 3]].join(',').split(',')
      .some(option => option.startsWith('hidepid=') && !['hidepid=0', 'hidepid=off'].includes(option)));

    const pids = (await proc.readdir('/proc')).filter(name => PID.test(name)).sort();
    demand(pids.includes('1') && pids.includes(String(process.pid)));
    const uid = String(process.getuid());
    for (const pid of pids) {
      const before = await procIdentity(proc, pid);
      const status = await readPresent(() => proc.readFile('/proc/' + pid + '/status', 'utf8'));
      const owners = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)$/m.exec(status);
      demand(owners !== null);
      const currentUser = owners.slice(1).includes(uid);
      let args;
      if (currentUser && !before.exited && !(before.flags & PF_KTHREAD)) {
        if (isClaudeCommand(before.command)) return 'present';
        args = await readPresent(() => proc.readFile('/proc/' + pid + '/cmdline', 'utf8'));
        if (args.split('\0').some(isClaudeCommand)) return 'present';
      }
      const after = await procIdentity(proc, pid);
      if (currentUser && !after.exited && !(after.flags & PF_KTHREAD) && isClaudeCommand(after.command))
        return 'present';
      unchanged(before.start === after.start && before.command === after.command && before.exited === after.exited);
      if (args !== undefined) demand(args.length > 1 && args[0] !== '\0' && args.endsWith('\0'));
    }
    const after = (await proc.readdir('/proc')).filter(name => PID.test(name)).sort();
    unchanged(pids.length === after.length && pids.every((pid, index) => pid === after[index]));
    return 'absent';
  } catch (error) {
    return error instanceof InventoryChanged ? 'changed' : 'unknown';
  }
}

async function listStore(root) {
  const pointers = new Set();
  for (const entry of await entries(path.join(root, 'children'))) {
    if (!entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -5);
    demand(CHILD_ID.test(id) && entry.isFile());
    pointers.add(id);
  }
  const histories = new Set();
  for (const entry of await entries(path.join(root, 'history'))) {
    demand(CHILD_ID.test(entry.name) && entry.isDirectory());
    histories.add(entry.name);
  }
  // Top-level files here are the queue's own lock and owner records.
  const queued = [];
  for (const entry of await entries(path.join(root, 'follow-up-queues'))) {
    demand(!entry.isSymbolicLink());
    if (!entry.isDirectory()) continue;
    demand(CHILD_ID.test(entry.name));
    for (const item of await entries(path.join(root, 'follow-up-queues', entry.name))) {
      if (!item.name.endsWith('.json')) continue;
      demand(item.isFile());
      queued.push([entry.name, item.name]);
    }
  }
  return { pointers, ids: [...new Set([...pointers, ...histories])].sort(), queued };
}

async function readQueueItem(file, id, messageId) {
  const { integrity, ...item } = await readPresent(() => readJson(file, QUEUE_BYTES));
  // Reject any row the host itself would refuse to read back.
  demand(QUEUE_ID.test(messageId) && item.schema === 1 && item.childId === id && item.messageId === messageId &&
    typeof item.text === 'string' && item.text.length > 0 &&
    typeof item.queuedAt === 'string' && Number.isFinite(Date.parse(item.queuedAt)) &&
    sha256(JSON.stringify(item)) === integrity);
  return { item, integrity };
}

async function inventory(root, proc, canRetry) {
  const info = await statOrNull(root);
  // No store at all: this account has never saved an ACP child session.
  if (info === null) return {};
  demand((await fs.stat(root)).isDirectory());
  const owner = await latestHostStart(root);
  const prior = new Set();
  const listing = await listStore(root);
  const kinds = new Map(), open = new Map(), positions = new Map();
  const cancelled = new Map(), historicalHolds = [];
  const failedClaude = new Set();
  for (const id of listing.ids) {
    const { record, closedByOwner, seq, writtenAt } = await inspectChild(root, id, listing.pointers.has(id));
    positions.set(id, seq);
    // A history directory with no frame yet holds no session evidence.
    if (record === null) { demand(!listing.pointers.has(id)); continue; }
    demand(typeof record.agentKind === 'string' && KIND.test(record.agentKind) &&
      (OPEN.has(record.status) || CLOSED.has(record.status)));
    kinds.set(id, record.agentKind);
    if (seq > 0 && record.status === 'cancelled' &&
        (record.resumeState == null || record.resumeState.phase === 'open') &&
        typeof record.parentTaskId === 'string' && record.parentTaskId.length > 0)
      cancelled.set(id, record);
    if (owner.cutoff !== null && writtenAt < owner.cutoff) prior.add(id);
    const retained = prior.has(id) || (record.status === 'reconciliation-required' &&
      (closedByOwner || (owner.startedAt !== null && writtenAt < owner.startedAt)));
    if (OPEN.has(record.status) && !retained) {
      open.set(id, record.agentKind);
      if (failedClaudeRecovery(record, seq, owner)) failedClaude.add(id);
    }
  }
  // A follow-up that has not been delivered will reopen its session.
  for (const [id, name] of listing.queued) {
    const file = path.join(root, 'follow-up-queues', id, name);
    const messageId = name.slice(0, -5);
    const { item, integrity } = await readQueueItem(file, id, messageId);
    if (SETTLED_FOLLOW_UP.has(item.state)) continue;
    // Historical holds may predate durable retirement. Require both the
    // journal-backed cancellation and the exact undispatched queue receipt.
    const closed = cancelled.get(id);
    if (closed && (item.state === 'held' || item.state === 'interrupted-not-dispatched') &&
        item.delivery === 'not-dispatched' && item.startedAt === null && item.ack == null &&
        (item.workspaceHold?.schema === 1 || isObject(item.custodyHold)) &&
        item.parentTaskId === closed.parentTaskId && item.agentKind === closed.agentKind &&
        item.sessionId === (closed.binding?.sessionId ?? null)) {
      historicalHolds.push({ file, id, messageId, integrity });
      continue;
    }
    // An undispatched row under a custody or workspace hold can be queued
    // again by recovery. Without a hold it is only history.
    if (item.state === 'interrupted-not-dispatched') {
      if (item.custodyHold == null && item.workspaceHold == null) continue;
      // The host preserves these terminal rows as ordering evidence. Any
      // actual pending cohort members are counted separately below.
      if (prior.has(id) && item.delivery === 'not-dispatched') continue;
    } else demand(PENDING_FOLLOW_UP.has(item.state));
    const kind = kinds.get(id) ?? item.agentKind;
    demand(typeof kind === 'string' && KIND.test(kind));
    open.set(id, kind);
    failedClaude.delete(id);
  }
  const transport = failedClaude.size ? await inspectClaudeTransport(proc) : null;
  // The host may be writing while we read. Any session or frame that appeared
  // during the scan makes the result unusable.
  try {
    unchanged(JSON.stringify(await listStore(root), replaceSets) === JSON.stringify(listing, replaceSets));
    const after = await latestHostStart(root);
    unchanged(owner.startedAt === after.startedAt && owner.generation === after.generation);
    for (const [id, seq] of positions) {
      if (seq !== null) unchanged(await statOrNull(framePath(root, id, seq + 1)) === null);
    }
    for (const { file, id, messageId, integrity } of historicalHolds)
      unchanged((await readQueueItem(file, id, messageId)).integrity === integrity);
  } catch (error) {
    // A later store race cannot erase positive transport evidence or a hard
    // process-read failure. The combined observation must hold the gate.
    if (transport === 'present' || transport === 'unknown') throw new Ambiguous();
    throw error;
  }
  if (transport === 'changed' && canRetry) throw new InventoryChanged();
  if (transport === 'absent') {
    for (const id of failedClaude) open.delete(id);
  }
  const counts = {};
  for (const kind of [...open.values()].sort()) counts[kind] = (counts[kind] ?? 0) + 1;
  return counts;
}

function replaceSets(_key, value) {
  return value instanceof Set ? [...value].sort() : value;
}

/**
 * Counts sessions that are open (including idle ones awaiting a follow-up),
 * starting, in recovery during the latest host run, or holding an undelivered
 * follow-up. A failed Claude trusted-host recovery can become historical once
 * its transport is proven absent.
 * `verified: false` means the evidence could not be read or understood, so the
 * caller must not treat any runtime as unused.
 */
export async function inspectRuntimeConsumers({ env = process.env, proc = fs } = {}) {
  try {
    const root = childTaskRoot(env);
    demand(root !== null && path.isAbsolute(root));
    for (let remaining = INVENTORY_ATTEMPTS - 1; ; remaining--) {
      const canRetry = remaining > 0;
      try { return { verified: true, counts: await inventory(root, proc, canRetry) }; }
      catch (error) {
        if (!canRetry || !(error instanceof InventoryChanged)) throw error;
      }
    }
  } catch {
    // Errors can carry session paths and record text; none of it is reported.
    return { verified: false, counts: {} };
  }
}

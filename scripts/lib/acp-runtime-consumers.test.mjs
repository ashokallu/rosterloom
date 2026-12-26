import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createChildTaskStore } from '../../linux-features/acp-task-ui/child-task-store-v2.mjs';
import { inspectRuntimeConsumers, projectionValue } from './acp-runtime-consumers.mjs';

const input = { parentTaskId: 'parent', agentKind: 'codex-acp', targetMode: 'read-only',
  target: '/workspace', actor: 'codex', text: 'private objective text' };

async function fixture(t) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-consumers-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true }));
  const store = createChildTaskStore({ rootDir });
  const child = async (agentKind, status, parentTaskId = 'parent') => {
    const { childId } = await store.create({ ...input, agentKind, parentTaskId });
    if (status !== 'starting') await store.setStatus({ childId, status: 'running' });
    if (!['starting', 'running'].includes(status)) await store.setStatus({ childId, status });
    return childId;
  };
  const inspect = () => inspectRuntimeConsumers({ env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: rootDir } });
  return { rootDir, store, child, inspect };
}

const pointerFile = (rootDir, id) => path.join(rootDir, 'children', `${id}.json`);

const sha256 = value => createHash('sha256').update(value).digest('hex');

// A row shaped the way the host writes one and reads it back.
async function queue(rootDir, childId, state, extra = {}) {
  const directory = path.join(rootDir, 'follow-up-queues', childId);
  await fs.mkdir(directory, { recursive: true });
  const messageId = `${state}${Object.keys(extra).join('')}`;
  const body = { schema: 1, childId, messageId, agentKind: 'pi', state,
    text: 'private follow-up', queuedAt: new Date().toISOString(), ...extra };
  await fs.writeFile(path.join(directory, `${messageId}.json`),
    JSON.stringify({ ...body, integrity: sha256(JSON.stringify(body)) }));
}

async function snapshot(directory) {
  const names = (await fs.readdir(directory, { recursive: true })).sort();
  return Promise.all(names.map(async name => {
    const info = await fs.lstat(path.join(directory, name), { bigint: true });
    return [name, info.size, info.mtimeNs];
  }));
}

test('counts open and recovering sessions across chats and ignores closed history', async t => {
  const { rootDir, child, inspect } = await fixture(t);
  await child('codex-acp', 'starting');
  await child('codex-acp', 'running', 'other-chat');
  await child('claude-code', 'cancelling');
  await child('grok', 'reconciliation-required', 'third-chat');
  for (const status of ['succeeded', 'failed', 'cancelled']) await child('qwen', status);
  const before = await snapshot(rootDir);
  assert.deepEqual(await inspect(), { verified: true,
    counts: { 'claude-code': 1, 'codex-acp': 2, grok: 1 } });
  assert.deepEqual(await snapshot(rootDir), before, 'the inventory must not write');
});

test('recovery records from before the latest host run are retained history', async t => {
  const { rootDir, child, inspect } = await fixture(t);
  await child('grok', 'reconciliation-required');
  await child('pi', 'running');
  const marker = startedAt => fs.writeFile(path.join(rootDir, 'follow-up-queue-owner.json'),
    JSON.stringify({ schema: 1, startedAt: new Date(startedAt).toISOString() }));
  await marker(Date.now() - 60_000);
  assert.deepEqual(await inspect(), { verified: true, counts: { grok: 1, pi: 1 } });
  await marker(Date.now() + 60_000);
  // A live status is counted however old it is.
  assert.deepEqual(await inspect(), { verified: true, counts: { pi: 1 } });
  await fs.writeFile(path.join(rootDir, 'follow-up-queue-owner.json'), '{}');
  assert.deepEqual(await inspect(), { verified: false, counts: {} });
});

test('an absent store has no consumers', async t => {
  const { rootDir } = await fixture(t);
  assert.deepEqual(await inspectRuntimeConsumers({
    env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: path.join(rootDir, 'missing') } }), { verified: true, counts: {} });
});

test('journal frames newer than the saved record decide the status', async t => {
  const { rootDir, store, child, inspect } = await fixture(t);
  const id = await child('codex-acp', 'running');
  const stale = await fs.readFile(pointerFile(rootDir, id));
  await store.setStatus({ childId: id, status: 'succeeded' });
  await fs.writeFile(pointerFile(rootDir, id), stale);
  assert.deepEqual(await inspect(), { verified: true, counts: {} });
  // A session whose record was never published is still found.
  await child('pi', 'running');
  const unpublished = await child('grok', 'running');
  await fs.rm(pointerFile(rootDir, unpublished));
  assert.deepEqual(await inspect(), { verified: true, counts: { grok: 1, pi: 1 } });
});

test('inventory exempts only exact undispatched holds on journal-backed cancelled sessions', async t => {
  const { child, rootDir, inspect } = await fixture(t);
  const hold = { state: 'held', delivery: 'not-dispatched', startedAt: null, sessionId: null,
    parentTaskId: input.parentTaskId, agentKind: input.agentKind, workspaceHold: { schema: 1 } };
  const cancelled = await child(input.agentKind, 'cancelled');
  await queue(rootDir, cancelled, 'held', hold);
  await queue(rootDir, cancelled, 'interrupted-not-dispatched', {
    ...hold, state: 'interrupted-not-dispatched', workspaceHold: null, custodyHold: { schema: 1 },
  });
  assert.deepEqual(await inspect(), { verified: true, counts: {} });

  const liveCases = [
    ['cancelled', { delivery: 'uncertain' }],
    ['cancelled', { startedAt: new Date().toISOString() }],
    ['cancelled', { startedAt: undefined }],
    ['cancelled', { ack: {} }],
    ['cancelled', { sessionId: 'other' }],
    ['cancelled', { parentTaskId: 'other' }],
    ['cancelled', { agentKind: 'pi' }],
    ['cancelled', { state: 'queued' }],
    ['cancelled', { state: 'dispatching' }],
    ['failed', {}],
    ['running', {}],
  ];
  for (const [status, extra] of liveCases) {
    const protectedId = await child(input.agentKind, status);
    await queue(rootDir, protectedId, 'held', { ...hold, ...extra });
  }
  assert.deepEqual(await inspect(), { verified: true, counts: { 'codex-acp': liveCases.length } });

  const directory = path.join(rootDir, 'follow-up-queues', cancelled);
  const [name] = await fs.readdir(directory);
  const file = path.join(directory, name);
  const row = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...row, integrity: 'invalid' }));
  assert.deepEqual(await inspect(), { verified: false, counts: {} });
});

test('an undelivered follow-up keeps a closed session in use and counts it once', async t => {
  const { rootDir, child, inspect } = await fixture(t);
  const closed = await child('pi', 'succeeded');
  for (const state of ['delivered', 'failed', 'cancelled', 'interrupted-uncertain', 'interrupted-not-dispatched'])
    await queue(rootDir, closed, state);
  assert.deepEqual(await inspect(), { verified: true, counts: {} });
  await queue(rootDir, closed, 'queued');
  await queue(rootDir, closed, 'held');
  assert.deepEqual(await inspect(), { verified: true, counts: { pi: 1 } });
  const interrupted = await child('grok', 'failed');
  await queue(rootDir, interrupted, 'interrupted-not-dispatched', { custodyHold: { schema: 1 } });
  assert.deepEqual(await inspect(), { verified: true, counts: { grok: 1, pi: 1 } });
});

test('reads records from the first store format', async t => {
  const { rootDir, inspect } = await fixture(t);
  await fs.mkdir(path.join(rootDir, 'children'));
  await fs.writeFile(pointerFile(rootDir, 'ct_old'),
    JSON.stringify({ childId: 'ct_old', agentKind: 'opencode', status: 'running' }));
  assert.deepEqual(await inspect(), { verified: true, counts: { opencode: 1 } });
});

const corruptions = {
  'unparseable record': ({ rootDir, id }) => fs.writeFile(pointerFile(rootDir, id), '{"private'),
  'unreadable record': ({ rootDir, id }) => fs.chmod(pointerFile(rootDir, id), 0),
  'symlinked record': async ({ rootDir, id }) => {
    const moved = path.join(rootDir, 'moved.json');
    await fs.rename(pointerFile(rootDir, id), moved);
    await fs.symlink(moved, pointerFile(rootDir, id));
  },
  'unknown status': ({ rootDir }) => fs.writeFile(pointerFile(rootDir, 'ct_new'),
    JSON.stringify({ childId: 'ct_new', agentKind: 'pi', status: 'paused' })),
  'missing history': ({ rootDir, id }) => fs.rm(path.join(rootDir, 'history', id), { recursive: true }),
  'tampered frame': async ({ rootDir, id }) => {
    const shard = path.join(rootDir, 'history', id, '000000');
    const last = (await fs.readdir(shard)).filter(name => name.endsWith('.json')).sort().at(-1);
    await fs.appendFile(path.join(shard, last), 'x');
  },
  'lost acknowledged frame': async ({ rootDir, id }) => {
    const shard = path.join(rootDir, 'history', id, '000000');
    const last = (await fs.readdir(shard)).filter(name => /^\d+\.json$/.test(name)).sort().at(-1);
    await fs.rm(path.join(shard, last));
  },
  'unknown follow-up state': ({ rootDir, id }) => queue(rootDir, id, 'mystery'),
};

for (const [name, corrupt] of Object.entries(corruptions)) {
  test(`fails closed without details on ${name}`, async t => {
    const { rootDir, child, inspect } = await fixture(t);
    const id = await child('codex-acp', 'succeeded');
    await corrupt({ rootDir, id });
    assert.deepEqual(await inspect(), { verified: false, counts: {} });
  });
}

test('a relative state root is not trusted', async () => {
  assert.deepEqual(await inspectRuntimeConsumers({ env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: 'relative' } }),
    { verified: false, counts: {} });
});

test('only a verified later host retires old open records and historical ordering holds', async t => {
  const io = await import('node:fs/promises');
  const { inspectRuntimeConsumers: inspect } = await import('./acp-runtime-consumers.mjs');
  const root = await io.mkdtemp((await import('node:os')).tmpdir() + '/prior-');
  t.after(() => io.rm(root, { recursive: true, force: true }));
  const env = { CODEX_LINUX_ACP_CHILD_TASK_ROOT: root };
  const dir = await io.stat(root);
  const stat = await io.readFile('/proc/self/stat', 'utf8');
  const marker = {
    schema: 1, startedAt: new Date().toISOString(), rootIdentity: dir.dev + ':' + dir.ino,
    pid: process.pid, systemBootId: (await io.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    processStart: stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19],
  };
  const save = (file, value) => io.writeFile(root + '/' + file, JSON.stringify(value));
  await io.mkdir(root + '/children');
  await io.mkdir(root + '/follow-up-queues/example', { recursive: true });
  const row = { childId: 'example', schema: 1, agentKind: 'claude-code', status: 'running' };
  await save('children/example.json', row);
  await io.utimes(root + '/children/example.json', 1, 1);
  const count = async () => {
    const result = await inspect({ env });
    assert.equal(result.verified, true);
    return result.counts['claude-code'] ?? 0;
  };
  for (const bad of [{ processStart: '0' }, { systemBootId: 'other' }, { rootIdentity: 'other' }]) {
    await save('follow-up-queue-owner.json', { ...marker, ...bad });
    assert.equal(await count(), 1);
  }
  await save('follow-up-queue-owner.json', marker);
  assert.equal(await count(), 0);
  const queueRow = (state, extra = {}) => {
    const body = { ...row, messageId: 'row', text: 'private follow-up',
      queuedAt: new Date().toISOString(), state, ...extra };
    return { ...body, integrity: sha256(JSON.stringify(body)) };
  };
  const pending = queueRow('interrupted-not-dispatched', { delivery: 'not-dispatched', custodyHold: {} });
  await save('follow-up-queues/example/row.json', pending);
  assert.equal(await count(), 0);
  await save('follow-up-queues/example/row.json', queueRow('queued', { delivery: 'not-dispatched', custodyHold: {} }));
  assert.equal(await count(), 1);
  await save('follow-up-queues/example/row.json', pending);
  await save('children/example.json', row);
  assert.equal(await count(), 1);
});

// A one-frame journal whose pointer reproduces the digest the producer seals.
async function syntheticChild(rootDir, id, { status = 'running', agentKind = 'codex-acp',
  hold = false, headSeq = null, recordFields = {} } = {}) {
  const record = { childId: id, parentTaskId: 'parent', agentKind, status, messages: [], activity: [] };
  const pointer = { schema: 2, childId: id, parentTaskId: 'parent', seq: 1, hash: null,
    record, totalMessages: 0, totalActivity: 0, createdAt: new Date().toISOString(),
    ...(hold ? { outputReconciliation: { schema: 1 } } : {}) };
  Object.assign(record, recordFields);
  const payload = { v: 1, childId: id, seq: 1, prev: null,
    body: { kind: 'checkpoint', meta: record,
      projectionDigest: sha256(JSON.stringify(projectionValue(pointer, { includeOutputReconciliation: hold }))) } };
  pointer.hash = sha256(JSON.stringify(payload));
  await fs.mkdir(path.join(rootDir, 'children'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'history', id, '000000'), { recursive: true });
  await fs.writeFile(path.join(rootDir, 'history', id, '000000', '000000000001.json'),
    JSON.stringify({ ...payload, hash: pointer.hash }));
  await fs.writeFile(pointerFile(rootDir, id), JSON.stringify(pointer));
  if (headSeq !== null)
    await fs.writeFile(path.join(rootDir, 'history', id, 'head.json'), JSON.stringify({ seq: headSeq }));
  return pointer;
}

test('a pointer that reproduces its sealed projection is a live consumer', async t => {
  const { rootDir, inspect } = await fixture(t);
  await syntheticChild(rootDir, 'ct_plain');
  assert.deepEqual(await inspect(), { verified: true, counts: { 'codex-acp': 1 } });
});

test('a pointer sealed with the legacy output reconciliation hold still verifies', async t => {
  const { rootDir, inspect } = await fixture(t);
  await syntheticChild(rootDir, 'ct_hold', { hold: true });
  assert.deepEqual(await inspect(), { verified: true, counts: { 'codex-acp': 1 } });
});

test('an acknowledged head beyond the last readable frame is lost history', async t => {
  const { rootDir, inspect } = await fixture(t);
  await syntheticChild(rootDir, 'ct_head', { headSeq: 2 });
  assert.deepEqual(await inspect(), { verified: false, counts: {} });
});

for (const [name, edit] of Object.entries({
  'a closed status': pointer => { pointer.record.status = 'succeeded'; },
  'another agent kind': pointer => { pointer.record.agentKind = 'qwen'; },
  'edited counters': pointer => { pointer.totalActivity = 9; },
  'a dropped hold': pointer => { delete pointer.outputReconciliation; },
})) {
  test(`fails closed on a pointer projection with ${name}`, async t => {
    const { rootDir, inspect } = await fixture(t);
    const pointer = await syntheticChild(rootDir, 'ct_edited', { hold: true });
    edit(pointer);
    await fs.writeFile(pointerFile(rootDir, 'ct_edited'), JSON.stringify(pointer));
    assert.deepEqual(await inspect(), { verified: false, counts: {} });
  });
}

test('a queue row the host would refuse to read back fails closed', async t => {
  const { rootDir, child, inspect } = await fixture(t);
  const closed = await child('pi', 'succeeded');
  const directory = path.join(rootDir, 'follow-up-queues', closed);
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, 'm1.json');
  const body = { schema: 1, childId: closed, messageId: 'm1', agentKind: 'pi', state: 'queued',
    text: 'private follow-up', queuedAt: new Date().toISOString() };
  const sealed = value => ({ ...value, integrity: sha256(JSON.stringify(value)) });
  for (const [name, encoded] of [
    ['a broken digest', { ...body, integrity: sha256('other') }],
    ['a missing digest', { ...body }],
    ['a renamed message', sealed({ ...body, messageId: 'other' })],
    ['an empty text', sealed({ ...body, text: '' })],
    ['an unparseable queuedAt', sealed({ ...body, queuedAt: 'soon' })],
  ]) {
    await fs.writeFile(file, JSON.stringify(encoded));
    assert.deepEqual(await inspect(), { verified: false, counts: {} }, name);
  }
  await fs.writeFile(file, JSON.stringify(sealed(body)));
  assert.deepEqual(await inspect(), { verified: true, counts: { pi: 1 } });
});

async function failedClaudeFixture(t) {
  const { rootDir } = await fixture(t);
  const owner = await fs.stat(rootDir);
  const ownerStat = await fs.readFile('/proc/self/stat', 'utf8');
  await fs.writeFile(path.join(rootDir, 'follow-up-queue-owner.json'), JSON.stringify({
    schema: 1, pid: process.pid, startedAt: new Date(Date.now() - 10_000).toISOString(),
    rootIdentity: `${owner.dev}:${owner.ino}`,
    systemBootId: (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
    processStart: ownerStat.slice(ownerStat.lastIndexOf(')') + 2).trim().split(/\s+/)[19],
  }));
  for (const [id, stage] of [['unconfirmed', 'failed-unconfirmed'], ['after-completion', 'complete']]) {
    await syntheticChild(rootDir, id, {
      status: 'reconciliation-required', agentKind: 'claude-code',
      recordFields: { accessMode: 'trusted-full-host',
        lastActivity: { stage }, progress: { kind: 'status', status: 'failed' } },
    });
  }
  await syntheticChild(rootDir, 'other-chat', { agentKind: 'grok-build' });
  return { rootDir, inspect: proc => inspectRuntimeConsumers({
    env: { CODEX_LINUX_ACP_CHILD_TASK_ROOT: rootDir }, proc,
  }) };
}

function claudeProcessFixture({ argv = ['/usr/bin/node', 'unrelated.js'], comm = 'node', nextComm = comm,
  state = 'S', hidepid = false, unverifiedMount = false, unreadable = false, reused = false,
  appeared = false, disappeared = false } = {}) {
  const pids = ['1', String(process.pid), String(process.pid + 1)];
  const candidate = pids[2];
  let listed = false, candidateRead = false;
  return {
    statfs: async () => {
      listed = candidateRead = false;
      return { type: unverifiedMount ? 0 : 0x9fa0 };
    },
    readlink: async () => String(process.pid),
    readdir: async () => {
      const result = listed && appeared ? [...pids, String(process.pid + 2)] : pids;
      listed = true;
      return result;
    },
    readFile: async file => {
      if (file === '/proc/self/mountinfo') {
        return `17 12 0:5 / /proc rw - proc proc rw${hidepid ? ',hidepid=2' : ''}\n`;
      }
      const [, , pid, name] = file.split('/');
      assert.ok(pids.includes(pid));
      if (pid === candidate && disappeared) throw Object.assign(Error('process exited'), { code: 'ENOENT' });
      if (name === 'status') {
        const uid = pid === '1' ? process.getuid() + 1 : process.getuid();
        return `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`;
      }
      if (name === 'stat') {
        const command = pid === candidate && candidateRead ? nextComm : comm;
        const start = pid === candidate && candidateRead && reused ? 2 : 1;
        if (pid === candidate) candidateRead = true;
        const fields = [pid === candidate ? state : 'S', ...Array(18).fill('0'), start];
        return `${pid} (${pid === candidate ? command : 'node'}) ${fields.join(' ')}\n`;
      }
      assert.equal(name, 'cmdline');
      if (pid === candidate && unreadable) throw Error('unreadable process');
      const args = pid === candidate ? argv : ['node'];
      return args.length ? `${args.join('\0')}\0` : '';
    },
  };
}

function successiveProcessScans(...scenarios) {
  let attempts = 0, proc;
  return {
    get attempts() { return attempts; },
    statfs: directory => {
      proc = claudeProcessFixture(scenarios[Math.min(attempts++, scenarios.length - 1)]);
      return proc.statfs(directory);
    },
    readlink: file => proc.readlink(file),
    readdir: directory => proc.readdir(directory),
    readFile: file => proc.readFile(file),
  };
}

test('Claude failed recovery is historical only after transport absence is proven', { skip: process.platform !== 'linux' }, async t => {
  const { inspect } = await failedClaudeFixture(t);
  assert.deepEqual(await inspect(claudeProcessFixture()), { verified: true, counts: { 'grok-build': 1 } });
  for (const process of [
    { argv: ['/usr/bin/node', '/opt/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js'] },
    { argv: ['/home/operator/.local/share/claude/versions/1.2.3'] },
    { argv: ['node', '/opt/node_modules/@anthropic-ai/claude-code/cli.js'] },
    { argv: ['renamed'], comm: 'claude' },
    { unreadable: true }, { reused: true }, { appeared: true }, { argv: [] },
    { hidepid: true }, { unverifiedMount: true },
  ]) {
    assert.deepEqual(await inspect(claudeProcessFixture(process)),
      { verified: true, counts: { 'claude-code': 2, 'grok-build': 1 } });
  }
  assert.deepEqual(await inspect(claudeProcessFixture({ state: 'Z', argv: [] })),
    { verified: true, counts: { 'grok-build': 1 } });
});

test('Claude failed recovery exemption preserves open states and queued work', { skip: process.platform !== 'linux' }, async t => {
  const { rootDir, inspect } = await failedClaudeFixture(t);
  const failed = { progress: { kind: 'status', status: 'failed' } };
  for (const [id, status, recordFields] of [
    ['active', 'running', failed],
    ['idle', 'running', { progress: { kind: 'status', status: 'idle' } }],
    ['starting', 'starting', failed],
    ['cancelling', 'cancelling', failed],
    ['another-recovery', 'reconciliation-required', { progress: { kind: 'status', status: 'recovering' } }],
    ['resuming', 'reconciliation-required', { ...failed, resumeState: { phase: 'starting' } }],
    ['confined', 'reconciliation-required', { ...failed, accessMode: 'confined' }],
    ['unknown-progress', 'reconciliation-required', { progress: { kind: 'message', status: 'failed' } }],
  ]) {
    await syntheticChild(rootDir, id, { status, agentKind: 'claude-code',
      recordFields: { accessMode: 'trusted-full-host', ...recordFields } });
  }
  await queue(rootDir, 'unconfirmed', 'queued');
  assert.deepEqual(await inspect(claudeProcessFixture()),
    { verified: true, counts: { 'claude-code': 9, 'grok-build': 1 } });
});

test('Claude failed recovery still requires a verified host generation', { skip: process.platform !== 'linux' }, async t => {
  const { rootDir, inspect } = await failedClaudeFixture(t);
  const marker = path.join(rootDir, 'follow-up-queue-owner.json');
  const owner = JSON.parse(await fs.readFile(marker, 'utf8'));
  await fs.writeFile(marker, JSON.stringify({ ...owner, processStart: 'unverified' }));
  assert.deepEqual(await inspect(claudeProcessFixture()),
    { verified: true, counts: { 'claude-code': 2, 'grok-build': 1 } });
});

test('Claude failed recovery retries from scratch when a new session appears', { skip: process.platform !== 'linux' }, async t => {
  const { rootDir, inspect } = await failedClaudeFixture(t);
  const proc = successiveProcessScans({});
  const readdir = proc.readdir;
  let wroteSession = false;
  proc.readdir = async directory => {
    if (!wroteSession) {
      await syntheticChild(rootDir, 'new-session', { agentKind: 'claude-code' });
      wroteSession = true;
    }
    return readdir(directory);
  };
  assert.deepEqual(await inspect(proc), { verified: true, counts: { 'claude-code': 1, 'grok-build': 1 } });
  assert.equal(proc.attempts, 2);
});

test('Claude failed recovery retries only transient PID churn', { skip: process.platform !== 'linux' }, async t => {
  const { inspect } = await failedClaudeFixture(t);
  for (const churn of [{ appeared: true }, { reused: true }, { disappeared: true }]) {
    const proc = successiveProcessScans(churn, {});
    assert.deepEqual(await inspect(proc), { verified: true, counts: { 'grok-build': 1 } });
    assert.equal(proc.attempts, 2);
  }
  const churn = successiveProcessScans({ disappeared: true });
  assert.deepEqual(await inspect(churn), { verified: true, counts: { 'claude-code': 2, 'grok-build': 1 } });
  assert.equal(churn.attempts, 3);
  const unreadable = successiveProcessScans({ unreadable: true }, {});
  assert.deepEqual(await inspect(unreadable), { verified: true, counts: { 'claude-code': 2, 'grok-build': 1 } });
  assert.equal(unreadable.attempts, 1);
});

test('Claude failed recovery retains live transport evidence despite subsequent churn', { skip: process.platform !== 'linux' }, async t => {
  const { rootDir, inspect } = await failedClaudeFixture(t);
  const liveClaude = { comm: 'claude', unreadable: true };
  const newlyLive = successiveProcessScans({ appeared: true }, liveClaude, {});
  assert.deepEqual(await inspect(newlyLive), { verified: true, counts: { 'claude-code': 2, 'grok-build': 1 } });
  assert.equal(newlyLive.attempts, 2);

  const renamed = successiveProcessScans({ nextComm: 'claude' }, {});
  assert.deepEqual(await inspect(renamed), { verified: true, counts: { 'claude-code': 2, 'grok-build': 1 } });
  assert.equal(renamed.attempts, 1);

  const storeRace = successiveProcessScans(liveClaude, {});
  const readdir = storeRace.readdir;
  storeRace.readdir = async directory => {
    await syntheticChild(rootDir, 'racing-session', { agentKind: 'claude-code' });
    return readdir(directory);
  };
  assert.deepEqual(await inspect(storeRace), { verified: false, counts: {} });
  assert.equal(storeRace.attempts, 1);
});

test('Claude failed recovery fails closed after repeated store races', { skip: process.platform !== 'linux' }, async t => {
  const { rootDir, inspect } = await failedClaudeFixture(t);
  const proc = successiveProcessScans({});
  const statfs = proc.statfs;
  proc.statfs = async directory => {
    const info = await statfs(directory);
    await syntheticChild(rootDir, `another-session-${proc.attempts}`, { agentKind: 'claude-code' });
    return info;
  };
  assert.deepEqual(await inspect(proc), { verified: false, counts: {} });
  assert.equal(proc.attempts, 3);
});

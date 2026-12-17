import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChildTransferLedger } from './host-child-transfer-ledger.mjs';
import { captureBaseline } from './host-output-inventory.mjs';
import { intentKey, MAX_SEND_INTENT_EVIDENCE } from './host-send-intent.mjs';

const RECORD_BOUND = 512 * 1024;
const sha = value => createHash('sha256').update(value).digest('hex');
const claim = { parentTaskId: 'parent', intentId: 'large-evidence', childId: 'child',
  requestDigest: 'a'.repeat(64), fieldDigests: { message: 'b'.repeat(64) } };

async function temporary(t, prefix) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

// A synthetic capture with the row shape captureBaseline records.
function baselineOf(rows, label = 'rows') {
  const states = {}, indexStates = {};
  for (let index = 0; index < rows; index++) {
    const name = `${label}/${'nested-directory/'.repeat(3)}file-${index}.txt`;
    states[name] = { kind: 'file', sha256: sha(name), gitOid: 'c'.repeat(40), bytes: index, mode: '100644' };
    indexStates[name] = null;
  }
  return { schema: 1, head: 'd'.repeat(40), states, indexStates, writeScope: { prefixes: ['owned'] } };
}

async function storage(rootDir) {
  const directory = path.join(rootDir, 'send-intents');
  const record = path.join(directory, `${intentKey(claim.parentTaskId, claim.intentId)}.json`);
  let evidence = [];
  try { evidence = await fs.readdir(path.join(directory, 'evidence')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { record, evidence: evidence.map(name => path.join(directory, 'evidence', name)) };
}

async function rewriteRecord(file, mutate) {
  const { integrity, ...body } = JSON.parse(await fs.readFile(file, 'utf8'));
  mutate(body);
  await fs.writeFile(file, JSON.stringify({ ...body, integrity: sha(JSON.stringify(body)) }));
}

test('a checkout with thousands of changed paths keeps its authority through restart and settlement', async t => {
  const checkout = await temporary(t, 'acp-intent-checkout-');
  const git = (...args) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', ...args]);
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'fixture');
  const bulk = path.join(checkout, 'bulk', 'nested-directory'.repeat(4));
  await fs.mkdir(bulk, { recursive: true });
  for (let index = 0; index < 2400; index++) await fs.writeFile(path.join(bulk, `changed-${index}.txt`), `${index}\n`);
  const baseline = { ...await captureBaseline(checkout), writeScope: { prefixes: ['owned'] } };
  assert.ok(Buffer.byteLength(JSON.stringify(baseline)) > RECORD_BOUND, 'the real capture exceeds the record bound');
  const targetReceipt = { mode: 'current-branch', writeScope: baseline.writeScope,
    currentCheckout: { checkoutPath: checkout, headCommit: baseline.head } };

  const rootDir = await temporary(t, 'acp-intent-evidence-');
  const first = createChildTransferLedger({ rootDir });
  assert.equal((await first.reserveSendIntent(claim)).role, 'owner');
  const updated = await first.updateSendIntent(claim.parentTaskId, claim.intentId, { baseline, targetReceipt });
  assert.equal(JSON.stringify(updated.baseline), JSON.stringify(baseline));
  const stored = await storage(rootDir);
  assert.ok((await fs.stat(stored.record)).size <= RECORD_BOUND);
  assert.equal(stored.evidence.length, 1);
  assert.equal((await fs.stat(stored.evidence[0])).mode & 0o077, 0);
  await first.updateSendIntent(claim.parentTaskId, claim.intentId, { contactPossible: true });

  // A new host reads the same evidence and still refuses a second dispatch.
  const second = createChildTransferLedger({ rootDir });
  const recovered = await second.readSendIntent(claim.parentTaskId, claim.intentId);
  assert.equal(JSON.stringify(recovered.baseline), JSON.stringify(baseline));
  assert.equal(recovered.evidence, undefined);
  const repeated = await second.reserveSendIntent(claim);
  assert.equal(repeated.role, 'follower');
  assert.equal(repeated.held, true);
  await second.updateSendIntent(claim.parentTaskId, claim.intentId, { invoked: true });
  const receipt = { ok: false, code: 'fixture_turn_failed', intentId: claim.intentId };
  assert.equal((await second.updateSendIntent(claim.parentTaskId, claim.intentId,
    { delivery: 'response-observed', settled: true, receipt })).state, 'settled');
  const replay = await first.reserveSendIntent(claim);
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.receipt, receipt);
  assert.equal(JSON.stringify(replay.baseline), JSON.stringify(baseline));
  assert.equal((await storage(rootDir)).evidence.length, 1, 'state changes reuse the verified evidence');
});

test('missing, altered or misdescribed evidence never reads as an unused intent', async t => {
  for (const [label, damage] of [
    ['missing', async ({ evidence }) => fs.rm(evidence[0])],
    ['altered', async ({ evidence }) => {
      const bytes = await fs.readFile(evidence[0]);
      bytes[bytes.length - 2] ^= 1;
      await fs.writeFile(evidence[0], bytes);
    }],
    ['grown', async ({ evidence }) => fs.appendFile(evidence[0], ' ')],
    ['linked', async ({ evidence }) => {
      await fs.rename(evidence[0], evidence[0] + '.moved');
      await fs.symlink(evidence[0] + '.moved', evidence[0]);
    }],
    ['unbounded', async ({ record }) => rewriteRecord(record, body => {
      body.evidence.baseline.bytes = MAX_SEND_INTENT_EVIDENCE + 1;
    })],
    ['unknown field', async ({ record }) => rewriteRecord(record, body => {
      body.evidence.receipt = body.evidence.baseline;
    })],
    ['shadowed', async ({ record }) => rewriteRecord(record, body => { body.baseline = {}; })],
  ]) {
    const rootDir = await temporary(t, 'acp-intent-damage-');
    const ledger = createChildTransferLedger({ rootDir });
    await ledger.reserveSendIntent(claim);
    await ledger.updateSendIntent(claim.parentTaskId, claim.intentId, { baseline: baselineOf(2400) });
    const stored = await storage(rootDir);
    assert.equal(stored.evidence.length, 1, label);
    await damage(stored);
    const before = await fs.readFile(stored.record);
    const code = label === 'linked' ? 'ELOOP' : 'STORE_CORRUPT';
    await assert.rejects(ledger.readSendIntent(claim.parentTaskId, claim.intentId), { code }, label);
    await assert.rejects(ledger.reserveSendIntent(claim), { code }, label);
    await assert.rejects(ledger.updateSendIntent(claim.parentTaskId, claim.intentId, { contactPossible: true }), { code }, label);
    assert.deepEqual(await fs.readFile(stored.record), before, `${label}: the record is unchanged`);
  }
});

test('evidence stays inline when it fits and replaced evidence is removed', async t => {
  const rootDir = await temporary(t, 'acp-intent-inline-');
  const ledger = createChildTransferLedger({ rootDir });
  await ledger.reserveSendIntent(claim);
  const update = patch => ledger.updateSendIntent(claim.parentTaskId, claim.intentId, patch);
  await update({ baseline: baselineOf(4) });
  const inline = await storage(rootDir);
  assert.deepEqual(inline.evidence, []);
  const body = JSON.parse(await fs.readFile(inline.record, 'utf8'));
  assert.equal(body.evidence, undefined);
  assert.equal(Object.keys(body.baseline.states).length, 4);

  await update({ baseline: baselineOf(2400, 'first') });
  const [original] = (await storage(rootDir)).evidence;
  const replacement = baselineOf(2400, 'second');
  await update({ baseline: replacement });
  const replaced = (await storage(rootDir)).evidence;
  assert.equal(replaced.length, 1);
  assert.notEqual(replaced[0], original);
  assert.deepEqual((await ledger.readSendIntent(claim.parentTaskId, claim.intentId)).baseline, replacement);
});

test('an isolated baseline that settlement could not copy is refused before contact', async t => {
  const rootDir = await temporary(t, 'acp-intent-artifact-');
  const ledger = createChildTransferLedger({ rootDir });
  await ledger.reserveSendIntent(claim);
  const baseline = { schema: 1, padding: 'x'.repeat(16 * 1024 * 1024) };
  const update = mode => ledger.updateSendIntent(claim.parentTaskId, claim.intentId,
    { baseline, targetReceipt: { mode, writeScope: { prefixes: ['owned'] } } });
  await assert.rejects(update('isolated-worktree'), { code: 'INVALID_INPUT' });
  const unchanged = await ledger.readSendIntent(claim.parentTaskId, claim.intentId);
  assert.equal(unchanged.baseline, null);
  assert.equal(unchanged.contactPossible, false);
  // A current checkout has no journal copy, so that limit does not apply.
  assert.equal((await update('current-branch')).baseline.padding.length, baseline.padding.length);
});

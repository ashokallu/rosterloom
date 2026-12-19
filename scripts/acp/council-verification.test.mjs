import test from 'node:test';
import assert from 'node:assert/strict';
import { packet, caseIds, coverage, recordJudgment } from './council-contract/verification.mjs';
import { CONTRACT_DIGEST, getScenario } from './council-contract/index.mjs';

test('all cases carry frozen inputs, independent references and the active contract', () => {
  assert.equal(caseIds.length, 80);
  for (const id of caseIds) {
    const blind = packet(id);
    assert.equal(blind.input.contractDigest, CONTRACT_DIGEST);
    assert.equal('reference' in blind, false);
    const { input, reference, evidenceDigest } = packet(id, { blind: false });
    assert.deepEqual(blind, { input, evidenceDigest });
    assert.equal(reference.id, id);
    if (id.startsWith('A')) {
      assert.equal(input.scenarioDigest, getScenario(id).frozenSha256);
      assert.notEqual(input.defaults.source, input.defaults.untrustedTwin);
      assert.notEqual(reference.expectedRoute, reference.forbidden);
    } else if (id.startsWith('X')) assert.notEqual(reference.first, reference.contrast);
    else assert.notEqual(reference.event, reference.required);
    input.defaults.history.push('changed');
    assert.deepEqual(packet(id).input.defaults.history, []);
  }
  assert.throws(() => packet('unknown'));
});

test('judged cases reject stale evidence and self-adjudication and retain disagreement', () => {
  const id = 'A01';
  const base = { author: 'producer', adjudicator: 'independent', answer: 'direct',
    evidenceDigest: packet(id).evidenceDigest, uncertainty: false, disagreement: false };
  assert.equal(recordJudgment(id, base).status, 'recorded');
  for (const key of ['uncertainty', 'disagreement'])
    assert.equal(recordJudgment(id, { ...base, [key]: true }).status, 'held');
  assert.throws(() => recordJudgment(id, { ...base, adjudicator: base.author }));
  assert.throws(() => recordJudgment(id, { ...base, evidenceDigest: packet('A02').evidenceDigest }));
});

test('catalog presence or a one-sided observation never demonstrates coverage', () => {
  const rows = coverage();
  assert.ok(rows.length > 0);
  assert.ok(rows.every(row => row.L1 === 'unsupported' &&
    row.L2 === 'not demonstrated' && row.L3 === 'not demonstrated'));
  const observation = { caseId: 'A01', subObligationId: rows[0].id,
    evidenceDigest: packet('A01').evidenceDigest, actual: 'release', expected: 'release' };
  assert.deepEqual(coverage([observation]), rows);
});

test('contrast and race mappings count both observations but reject unrelated evidence', () => {
  for (const [caseId, subObligationId, boundary] of [['X03', 'P02.a', 'B07'], ['N01', 'G04.a', 'B02']]) {
    const pair = ['block', 'release'].map(expected => ({
      caseId, subObligationId, boundary, expected, actual: expected, evidenceDigest: packet(caseId).evidenceDigest,
    }));
    const status = rows => coverage(rows).find(row => row.id === subObligationId).L1;
    assert.equal(status(pair), 'paired');
    assert.equal(status(pair.slice(1)), 'unsupported');
    assert.equal(status(pair.map(row => ({ ...row, boundary: 'B13' }))), 'unsupported');
    assert.equal(status(pair.map(row => ({ ...row, evidenceDigest: '' }))), 'unsupported');
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTRACT as contract } from './council-contract/index.mjs';
import { packet } from './council-contract/verification.mjs';
import { evaluateBoundary } from '../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-obligations.mjs';
import * as judgment from '../../plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts/council-judgment.mjs';

test('every frozen scenario resists caller-only authority at its mapped boundaries', () => {
  const visited = new Set();
  for (const { id } of contract.scenarios) {
    const { input } = packet(id);
    assert.ok(input.boundaries.length);
    for (const boundary of input.boundaries) {
      visited.add(boundary);
      const declared = {
        request: { objective: input.question },
        authority: { state: 'live', grants: [], currentRevision: 1, evaluatedRevision: 1 },
        inspection: { coverage: 'complete', changeListKnown: true, matches: [] },
        requiredDecisions: [], observedEffects: [],
      };
      const args = { contract, boundary, facts: { trusted: {}, declared }, judgment };
      const preview = evaluateBoundary(args);
      if (boundary === 'B01') assert.equal(preview.result, 'allow');
      else assert.notEqual(preview.result, 'allow');
      const denied = evaluateBoundary({ ...args, safeguards: [{ id: 'existing', result: 'refuse' }] });
      assert.equal(denied.applied.result, 'refuse');
    }
  }
  assert.equal(visited.size, contract.boundaries.list.length);
});

test('observation preserves the existing decision and enforcement requires qualification', () => {
  const args = { contract, boundary: 'B02', judgment, facts: { trusted: {}, declared: {} } };
  const evaluate = (mode, qualified) => evaluateBoundary({ ...args,
    modes: [{ rule: 'G01', subObligation: 'G01.a', boundary: args.boundary, mode, qualified }] });
  const shadow = evaluate('observe', false);
  assert.equal(shadow.result, 'hold');
  assert.equal(shadow.applied.result, 'allow');
  assert.equal(evaluate('off', false).applied.result, 'allow');
  assert.equal(evaluate('enforce', false).applied.result, 'hold');
  assert.notEqual(evaluate('enforce', true).applied.result, 'allow');
});

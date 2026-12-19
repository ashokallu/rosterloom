// Uses the real observation, admission bridge, evaluator and judgment modules. Host facts other
// than the observation are fixtures, so this does not show that production wiring supplies them.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createRecord } from './council-judgment.mjs';
import { DETECTED_RULES, observeCandidate } from './host-candidate-observation.mjs';
import { createCouncilTaskState, INVALIDATION_CODES, markInvalidated } from './host-council-task-state.mjs';
import { captureBaseline } from './host-output-inventory.mjs';

const run = promisify(execFile);
const TASK = 'task-1', SUBJECT = 'task-subject', ACTOR = 'workhorse-1', TARGET = 'checkout/src';
const quiet = DETECTED_RULES.map(rule => ({ id: `quiet-${rule}`, rule, detect: () => false }));
const accessPath = { id: 'access-path', rule: 'P01', detect: item => item.path === 'src/access.mjs' ? 'mechanical' : false };

function trustedFacts(observation) {
  const candidate = observation.candidate?.id ?? 'none';
  const assessment = (subObligation, ...parts) => ({ subObligation, candidate, adequate: true, parts });
  return {
    policy: { version: 'policy-1', acceptedVersion: 'policy-1' }, overlays: { state: 'baseline_only' },
    operation: { id: 'operation-1', actor: ACTOR, role: 'workhorse', route: 'acp', folder: 'isolated', destination: 'task-result',
      effects: [], performs: [], judge: false, consequence: 'low' },
    authority: { state: 'live', evaluatedRevision: 1, currentRevision: 1,
      grants: [{ actor: ACTOR, route: 'acp', folder: 'isolated', effects: [{ kind: 'product_write', target: TARGET }] }] },
    roles: { workflow: 'direct', selections: { workhorse: 'enabled_acp' }, assignments: [{ role: 'workhorse', actor: ACTOR, target: TARGET }] },
    request: { objective: 'objective-1', outcome: 'change', newAllocation: false },
    custody: { claims: [{ resource: TARGET, holder: ACTOR, state: 'held', mode: 'exclusive_write', generation: 1, currentGeneration: 1 }] },
    reliance: { candidate: true, evidence: [{ id: 'evidence-1', candidate }], proposal: null, premises: [] },
    assessments: [assessment('V01.a', 'claim'), assessment('V01.b', 'limitations')],
    deliveries: [{ id: 'delivery-1', state: 'settled' }], evidence: [], repair: null, disputes: [], contributions: [],
    exceptions: [], dismissals: [], ownerDecisions: [],
  };
}

async function setup(t, { isolated = true, kind = 'isolated', detectors = quiet, adjust = () => {} } = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'task-state-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'checkout'), records = path.join(base, 'records');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = (...args) => run('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { env });
  const write = (name, value) => writeFile(path.join(root, name), value);
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(records);
  await git('init', '-q', '-b', 'main');
  for (const name of ['src/a.mjs', 'src/access.mjs', 'package.json']) await write(name, 'original\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'base');
  const baseline = await captureBaseline(root);
  await write('src/a.mjs', 'assigned\n');

  const world = { adjust, now: 1_000, fail: false, root, records, git, write };
  const collect = async () => {
    if (world.fail) throw new Error('fixture');
    const observation = await observeCandidate({ subject: SUBJECT, resource: 'checkout', root, kind }, baseline,
      { stage: 'completion', scope: ['src'], baselineCapturedBeforeAdmission: true, dependencies: [{ name: 'manifest', path: 'package.json' }],
        configuration: { digests: { policy: 'policy-1' } }, externalEffects: [], integration: { inputs: [] }, detectors });
    const facts = { subject: SUBJECT, observation, trusted: trustedFacts(observation), record: null, modes: [], safeguards: [],
      subjects: [{ id: observation.candidate?.id ?? 'none', identity: { subject: SUBJECT, content: observation.candidate?.content ?? 'none' } }] };
    world.adjust(facts);
    return facts;
  };
  world.store = (options = {}) => createCouncilTaskState({ root: records, collect, isolated, clock: () => world.now, ...options });
  world.state = world.store();
  assert.equal((await world.state.transition(TASK, 0, { state: 'open' })).ok, true);
  return world;
}

const missingReviewException = ({ observation, trusted }, expiresAt) => {
  const { id, base, dependencies } = observation.candidate;
  trusted.assessments.push({ subObligation: 'P01.a', candidate: id, adequate: true, parts: ['allow', 'deny'] },
    { subObligation: 'P01.b', candidate: id, adequate: true, parts: ['recovery'] });
  trusted.exceptions.push({ contract: 'X1', subObligation: 'P01.c', structured: true, mechanismSupported: true, decidedBy: 'owner', expiresAt,
    fields: { matchedRule: 'P01', subObligation: 'P01.c', reason: 'no eligible judge', exactCandidate: id, base, dependencies,
      intendedOperation: 'operation-1', destination: 'task-result', missingCoverage: 'one judgment', knownConsequences: 'stated',
      availableVerification: 'focused tests', containmentAndRecovery: 'revert', acceptedScope: 'this result', invalidationConditions: 'any change' } });
};

test('verified needs the evaluator to allow the exact current result', async t => {
  const { state } = await setup(t), moved = await state.transition(TASK, 1, { state: 'verified' });
  assert.deepEqual(moved.hold?.blocking ?? [], []);
  assert.deepEqual([moved.task.state, moved.task.revision, moved.task.qualification], ['verified', 2, 'isolated_test']);
  const shown = await state.read(TASK);
  assert.deepEqual([shown.state, shown.heldBecause, shown.qualifiers], ['verified', [], []]);
});

test('production wiring cannot record or show a favorable state', async t => {
  const { state, store } = await setup(t);
  assert.deepEqual((await store({ isolated: undefined }).transition(TASK, 1, { state: 'verified' })).hold.blocking, ['state:not_qualified']);
  await state.transition(TASK, 1, { state: 'verified' });
  const shown = await store({ isolated: undefined }).read(TASK);
  assert.deepEqual([shown.state, shown.recordedState, shown.qualification, shown.heldBecause], ['held', 'verified', 'not_qualified', ['state:not_qualified']]);
});

test('an unmet duty holds even when every mode is off', async t => {
  const { state } = await setup(t, { adjust: ({ trusted }) => { trusted.assessments.pop(); } });
  const refused = await state.transition(TASK, 1, { state: 'verified' });
  assert.deepEqual(refused.hold.blocking, ['V01.b:missing']);
  assert.equal((await state.read(TASK)).state, 'open');
  const held = await state.transition(TASK, 1, { state: 'held' });
  assert.deepEqual([held.task.state, held.task.blocking], ['held', ['V01.b:missing']]);
});

test('held needs something that blocks, and a declaration cannot release a duty', async t => {
  const world = await setup(t);
  assert.deepEqual((await world.state.transition(TASK, 1, { state: 'held' })).hold.blocking, ['state:nothing_blocks']);
  world.adjust = facts => {
    facts.declared = { assessments: [{ subObligation: 'V01.b', candidate: facts.observation.candidate.id, adequate: true, parts: ['limitations'] }] };
    facts.trusted.assessments.pop();
  };
  assert.ok((await world.state.transition(TASK, 1, { state: 'verified' })).hold.blocking.includes('V01.b:missing'));
});

test('a shared checkout, an undetected rule and an out-of-scope change never verify', async t => {
  const shared = await setup(t, { kind: 'shared' });
  assert.ok((await shared.state.transition(TASK, 1, { state: 'verified' })).hold.blocking.includes('G06.b:missing'));
  const undetected = await setup(t, { detectors: quiet.slice(1) });
  assert.ok((await undetected.state.transition(TASK, 1, { state: 'verified' })).hold.blocking.some(code => code.startsWith('P01')));
  const outside = await setup(t);
  await outside.write('package.json', 'outside\n');
  assert.ok((await outside.state.transition(TASK, 1, { state: 'verified' })).hold.blocking.includes('G01.a:missing'));
});

test('unsettled delivery, uncertain custody and an open finding each hold', async t => {
  const world = await setup(t);
  const blocked = async adjust => { world.adjust = adjust; return (await world.state.transition(TASK, 1, { state: 'verified' })).hold.blocking; };
  assert.ok((await blocked(({ trusted }) => { trusted.deliveries[0].state = 'uncertain'; })).includes('G04.a:uncertain'));
  assert.ok((await blocked(({ trusted }) => { trusted.custody.claims[0].state = 'uncertain'; })).includes('S02.a:uncertain'));
  // P01 did not trigger, so only the finding check can see this one.
  assert.ok((await blocked(facts => {
    facts.record = { ...createRecord({ id: 'record-1', newDecision: true }).record,
      findings: [{ id: 'finding-1', material: true, duties: ['P01.c'], disposition: null }] };
  })).includes('P01.c:conflict'));
});

test('a later content change shows held without any write, and the same bytes restore it', async t => {
  const { state, write, git } = await setup(t);
  await state.transition(TASK, 1, { state: 'verified' });
  await write('src/a.mjs', 'changed later\n');
  const stale = await state.read(TASK);
  assert.deepEqual([stale.state, stale.recordedState, stale.revision, stale.heldBecause], ['held', 'verified', 2, ['I-CAND']]);
  await write('src/a.mjs', 'assigned\n');
  assert.equal((await state.read(TASK)).state, 'verified');
  await git('commit', '-q', '-am', 'same bytes');
  assert.equal((await state.read(TASK)).state, 'verified');
});

test('every read checks policy, objective, plan, evidence, authority, delivery and availability', async t => {
  const world = await setup(t);
  await world.state.transition(TASK, 1, { state: 'verified' });
  const reasons = async adjust => { world.adjust = adjust; return (await world.state.read(TASK)).heldBecause; };
  assert.deepEqual(await reasons(({ trusted }) => { trusted.policy.version = 'policy-2'; }), ['I-POL']);
  assert.deepEqual(await reasons(({ trusted }) => { trusted.request.objective = 'objective-2'; }), ['I-OBJ']);
  assert.deepEqual(await reasons(({ trusted }) => { trusted.planning = { version: 'plan-2' }; }), ['I-DES']);
  assert.deepEqual(await reasons(({ trusted }) => { trusted.assessments[0].adequate = false; }), ['I-FACT']);
  assert.deepEqual(await reasons(({ trusted }) => { trusted.authority.state = 'revoked'; }), ['I-AUTH']);
  assert.deepEqual(await reasons(({ trusted }) => { trusted.deliveries.push({ id: 'delivery-2', state: 'contacted' }); }), ['G04.a:uncertain']);
  assert.deepEqual(await reasons(facts => { facts.ledgers = [{ id: 'late-cost' }]; }), []);
  world.fail = true;
  assert.deepEqual(await reasons(() => {}), ['task:subject_not_established']);
});

test('an excepted review gives owner acceptance with its qualifier, and expiry holds it', async t => {
  const world = await setup(t, { detectors: [...quiet, accessPath] });
  await world.write('src/access.mjs', 'changed access\n');
  assert.ok((await world.state.transition(TASK, 1, { state: 'owner_accepted' })).hold.blocking.includes('P01.c:missing'));
  world.adjust = facts => missingReviewException(facts, 5_000);
  assert.deepEqual((await world.state.transition(TASK, 1, { state: 'verified' })).hold.blocking, ['state:owner_acceptance_required']);
  const accepted = await world.state.transition(TASK, 1, { state: 'owner_accepted' });
  assert.deepEqual(accepted.hold?.blocking ?? [], []);
  assert.deepEqual(accepted.task.qualifiers.map(item => item.label), ['without independent review']);
  assert.deepEqual(accepted.task.acceptedGaps, ['P01.c']);
  world.now = 6_000;
  const expired = await world.state.read(TASK);
  assert.deepEqual([expired.state, expired.heldBecause, expired.qualifiers.length], ['held', ['I-AUTH'], 1]);
});

const openFinding = (facts, finding = {}) => {
  facts.record = { ...createRecord({ id: 'record-1', newDecision: true }).record,
    findings: [{ id: 'finding-1', material: true, disposition: null, ...finding }] };
};
const amendment = ({ observation, trusted }) => trusted.ownerDecisions.push({ kind: 'amended_acceptance', structured: true, version: '1',
  decisionRef: 'amended-1', subject: observation.candidate.id, claim: 'the narrower claim', findings: ['finding-1'], judgments: [] });

test('amended acceptance keeps an optional finding visible, and withdrawing it holds the task', async t => {
  const world = await setup(t, { adjust: facts => {} });
  world.adjust = facts => openFinding(facts);
  assert.ok((await world.state.transition(TASK, 1, { state: 'owner_accepted' })).hold.blocking.includes('V01.a:conflict'));
  world.adjust = facts => { openFinding(facts); amendment(facts); };
  assert.deepEqual((await world.state.transition(TASK, 1, { state: 'verified' })).hold.blocking, ['state:owner_acceptance_required']);
  const accepted = await world.state.transition(TASK, 1, { state: 'owner_accepted' });
  assert.deepEqual(accepted.hold?.blocking ?? [], []);
  assert.deepEqual(accepted.task.acceptedGaps, ['V01.a']);
  assert.deepEqual(accepted.task.qualifiers.map(item => [item.label, item.claim]), [['with open findings', 'the narrower claim']]);
  assert.equal((await world.state.read(TASK)).state, 'owner_accepted');
  world.adjust = facts => openFinding(facts);
  assert.deepEqual((await world.state.read(TASK)).heldBecause, ['I-AUTH']);
});

test('amended acceptance cannot release a protected finding or a required review', async t => {
  const world = await setup(t, { adjust: () => {} });
  world.adjust = facts => { openFinding(facts, { duties: ['P01.c'] }); amendment(facts); };
  assert.ok((await world.state.transition(TASK, 1, { state: 'owner_accepted' })).hold.blocking.includes('P01.c:conflict'));
  const triggered = await setup(t, { detectors: [...quiet, accessPath] });
  await triggered.write('src/access.mjs', 'changed access\n');
  triggered.adjust = facts => { openFinding(facts); amendment(facts); };
  const { blocking } = (await triggered.state.transition(TASK, 1, { state: 'owner_accepted' })).hold;
  assert.ok(blocking.includes('V01.a:conflict') && blocking.includes('P01.c:conflict'));
});

test('owner acceptance needs an accepted gap, and partial verification needs named parts and a remainder', async t => {
  const world = await setup(t);
  assert.deepEqual((await world.state.transition(TASK, 1, { state: 'owner_accepted' })).hold.blocking, ['state:no_accepted_gap']);
  assert.ok((await world.state.transition(TASK, 1, { state: 'partially_verified', remaining: ['live check'] })).hold.blocking.includes('parts:not_named'));
  world.adjust = facts => { facts.parts = [{ ...facts, name: 'source change' }]; };
  assert.deepEqual((await world.state.transition(TASK, 1, { state: 'partially_verified' })).hold.blocking, ['parts:remaining_not_listed']);
  const partial = await world.state.transition(TASK, 1, { state: 'partially_verified', remaining: ['live check'] });
  assert.deepEqual([partial.task.parts, partial.task.remaining], [['source change'], ['live check']]);
  assert.equal((await world.state.read(TASK)).state, 'partially_verified');
  await world.write('src/a.mjs', 'changed later\n');
  assert.deepEqual((await world.state.read(TASK)).heldBecause, ['I-CAND']);
});

test('one of two racing writers wins, and a stale revision changes nothing', async t => {
  const { state } = await setup(t);
  const results = await Promise.all([state.transition(TASK, 1, { state: 'verified' }), state.transition(TASK, 1, { state: 'verified' })]);
  assert.equal(results.filter(item => item.ok).length, 1);
  assert.deepEqual(results.find(item => !item.ok).hold.blocking, ['record:revision_conflict']);
  assert.deepEqual((await state.transition(TASK, 1, { state: 'open' })).hold.blocking, ['record:revision_conflict']);
  assert.equal((await state.read(TASK)).revision, 2);
});

test('a recorded invalidation is durable, and reopening is a new revision', async t => {
  const { state } = await setup(t);
  await state.transition(TASK, 1, { state: 'verified' });
  const held = await state.invalidate(TASK, 2, { code: 'I-FACT', id: 'diagnosis-1' });
  assert.deepEqual([held.task.state, held.task.blocking, held.task.revision], ['held', ['I-FACT'], 3]);
  assert.equal((await state.read(TASK)).state, 'held');
  assert.deepEqual((await state.invalidate(TASK, 3, { code: 'I-NONE', id: 'x' })).hold.blocking, ['request:invalid']);
  assert.equal((await state.transition(TASK, 3, { state: 'open' })).task.revision, 4);
});

test('cancellation needs the owner, lists what is outstanding and is final', async t => {
  const world = await setup(t);
  assert.deepEqual((await world.state.transition(TASK, 1, { state: 'cancelled' })).hold.blocking, ['state:owner_stop_missing']);
  world.adjust = ({ trusted }) => {
    trusted.deliveries.push({ id: 'delivery-2', state: 'uncertain' });
    trusted.ownerDecisions.push({ kind: 'task_cancellation', subject: SUBJECT, structured: true });
  };
  const { outstanding } = (await world.state.transition(TASK, 1, { state: 'cancelled' })).task;
  assert.deepEqual([outstanding.deliveries.length, outstanding.claims.length, outstanding.changes], [1, 1, 1]);
  assert.deepEqual((await world.state.transition(TASK, 2, { state: 'open' })).hold.blocking, ['record:cancelled']);
});

test('an altered record is unreadable, and an unknown task is absent', async t => {
  const { state, records } = await setup(t);
  assert.equal(await state.read('other-task'), null);
  assert.deepEqual((await state.transition('other-task', 0, { state: 'verified' })).hold.blocking, ['record:not_open']);
  const [folder] = await readdir(records), [file] = await readdir(path.join(records, folder));
  await writeFile(path.join(records, folder, file), '{"state":"verified"}');
  assert.deepEqual((await state.read(TASK)).heldBecause, ['record:unreadable']);
  assert.deepEqual((await state.transition(TASK, 1, { state: 'open' })).hold.blocking, ['record:unreadable']);
});

test('invalidation follows the design table and treats unproven independence as affected', () => {
  const items = ['evidence', 'judgment', 'approval', 'admission', 'obligation', 'readiness'].map(kind => ({ kind }));
  const stale = (code, rows = items, extra = {}) => markInvalidated(rows, { code, id: 'change-1', ...extra }).filter(item => item.stale).map(item => item.kind);
  assert.deepEqual(stale('I-CAND'), ['evidence', 'judgment', 'approval']);
  assert.deepEqual(stale('I-INT'), ['evidence', 'judgment', 'approval']);
  assert.deepEqual(stale('I-AUTH'), ['approval', 'admission']);
  assert.deepEqual(stale('I-POL'), ['obligation']);
  assert.deepEqual(stale('I-RES'), ['readiness']);
  for (const code of ['I-FACT', 'I-DES', 'I-OBJ']) assert.equal(stale(code).length, items.length);
  assert.deepEqual(stale('I-FACT', [{ kind: 'evidence', dependsOn: ['other'] }, { kind: 'judgment', dependsOn: ['change-1'] }]), ['judgment']);
  assert.deepEqual(stale('I-CAND', [{ kind: 'evidence', independentOf: ['change-1'] }, { kind: 'evidence' }, {}]).length, 2);
  assert.deepEqual(stale('I-AUTH', [{ kind: 'approval', operation: 'a' }, { kind: 'approval' }], { operations: ['b'] }), ['approval']);
  assert.equal(markInvalidated(items, { code: 'I-CAND', id: 'change-1' }).length, items.length);
  assert.throws(() => markInvalidated(items, { code: 'I-NONE', id: 'change-1' }), TypeError);
  assert.equal(INVALIDATION_CODES.length, 8);
});

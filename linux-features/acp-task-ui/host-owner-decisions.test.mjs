// Real file journal reader, revision log, observation, evaluator and judgment module. The journal
// entries are fixtures: they show what the reader accepts, not that the desktop writes such entries.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { advance, createRecord } from './council-judgment.mjs';
import { DETECTED_RULES, mergeHostFacts, observeCandidate } from './host-candidate-observation.mjs';
import { evaluateHostBoundary } from './host-council-admission.mjs';
import { captureBaseline } from './host-output-inventory.mjs';
import { amendAcceptance, createOwnerDecisions, DECISION_TYPES, directionNeeded } from './host-owner-decisions.mjs';

const run = promisify(execFile);
const PROFILE = 'a'.repeat(64), TASK = 'task-1', POLICY = 'policy-1';
const ORIGIN = { threadId: 'fixture-thread', turnId: 'fixture-turn', callId: 'fixture-call', requestDigest: `sha256:${'b'.repeat(64)}`,
  profileId: PROFILE, hostId: 'local', authMode: 'fixture', authRevision: 1 };
const BOUND = { evidence: ['evidence-1'], missingCoverage: 'one judgment', acceptedScope: 'this change' };
const DISCLOSED = { reason: 'stated reason', residualRisk: 'stated risk', alternatives: ['wait'], availableVerification: 'focused tests',
  containmentAndRecovery: 'revert', invalidationConditions: 'any change' };
const proposal = { id: 'plan-1', version: '2', digest: 'plan-digest' }, proposalIdentity = { subject: 'plan-1', version: '2' };

async function setup(t, options = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'decisions-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'records'), codexHome = path.join(base, 'home'), journals = path.join(codexHome, 'structured-user-decisions');
  await mkdir(root, { mode: 0o700 });
  await mkdir(path.join(journals, PROFILE), { recursive: true, mode: 0o700 });
  await chmod(journals, 0o700);
  const world = { base, root, journals, journal: path.join(journals, PROFILE, 'journal.json'), now: 1_000 };
  world.store = (extra = {}) => createOwnerDecisions({ root, codexHome, isolated: true, clock: () => world.now, ...options, ...extra });
  world.decisions = world.store();
  world.write = (records, schema_version = 2) => writeFile(world.journal, JSON.stringify({ schema_version, records }), { mode: 0o600 });
  world.entry = (decision, { binding = {}, state = {} } = {}) => ({
    binding: { schema_version: 1, namespace: 'codex_app', tool: 'request_user_decision', mode: 'approval', decision_id: decision.decisionId,
      version: String(decision.version), artifact_digest: decision.cardDigest, request_digest: ORIGIN.requestDigest, thread_id: ORIGIN.threadId,
      turn_id: ORIGIN.turnId, call_id: ORIGIN.callId, profile_id: PROFILE, host_id: 'local', auth_mode: 'fixture', auth_revision: 1, ...binding },
    state: { status: 'resolved', disposition: 'approved', answers: ['Approve'], ...state } });
  world.post = async (type, fields, context = {}) => {
    const request = { type, taskId: TASK, fields: { ...BOUND, ...fields }, disclosed: DISCLOSED };
    const prepared = await world.decisions.prepare(request, { policyVersion: POLICY, ...context });
    assert.deepEqual(prepared.reasons ?? [], []);
    const { decisionId, version, cardDigest } = prepared.decision;
    const posting = { threadId: ORIGIN.threadId, turnId: ORIGIN.turnId, itemId: 'card-1', cardDigest };
    assert.equal((await world.decisions.posted({ decisionId, version, posting })).ok, true);
    return { ...prepared.decision, use: { decisionId, taskId: TASK, fields: request.fields, context: { policyVersion: POLICY, ...context } } };
  };
  world.approve = async (type, fields, context) => {
    const decision = await world.post(type, fields, context);
    await world.write([world.entry(decision)]);
    const redeemed = await world.decisions.redeem({ ...decision, origin: ORIGIN });
    assert.deepEqual(redeemed.reasons ?? [], []);
    return { ...decision, ...redeemed.decision };
  };
  return world;
}

async function candidateIn(t, base, answer) {
  const root = path.join(base, 'checkout');
  await mkdir(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = (...args) => run('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { env });
  const write = value => writeFile(path.join(root, 'access.mjs'), value);
  await git('init', '-q', '-b', 'main');
  await write('original\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'base');
  const baseline = await captureBaseline(root);
  await write('changed\n');
  const observe = (changes = {}) => observeCandidate({ subject: 'task-subject', resource: 'checkout', root, kind: 'isolated' }, baseline,
    { stage: 'completion', scope: ['.'], baselineCapturedBeforeAdmission: true, dependencies: [], configuration: { digests: { policy: POLICY } },
      externalEffects: [], integration: { inputs: [] },
      detectors: DETECTED_RULES.map(rule => ({ id: `fixture-${rule}`, rule, detect: () => rule === 'P01' ? answer : false })), ...changes });
  return { write, observe, observation: await observe() };
}

const evaluate = (observation, facts, operation = {}) => evaluateHostBoundary({ boundary: 'B11', record: facts.record ?? null, subjects: facts.subjects ?? [], modes: [], safeguards: [],
  now: 1_000, declared: facts.declared, trusted: mergeHostFacts({ policy: { version: POLICY, acceptedVersion: POLICY }, overlays: { state: 'baseline_only' },
    operation: { id: 'operation-1', actor: 'main', route: 'host', folder: '/fixture', role: 'main', destination: 'result', effects: [], performs: [], ...operation },
    custody: { claims: [] }, disputes: facts.disputes, dismissals: facts.dismissals, assessments: facts.assessments, reliance: facts.reliance, delegations: facts.delegations, exceptions: facts.exceptions, ownerDecisions: facts.ownerDecisions,
    authority: { state: 'live', evaluatedRevision: 1, currentRevision: 1, grants: facts.grants } }, observation) });
const resolutionOf = (evaluation, sub) => evaluation.duties.find(duty => duty.subObligation === sub)?.resolution;

const pausedRecord = (rejections = ['judgment-1'], changes = {}) => ({ ...createRecord({ id: 'record-1', newDecision: true }).record,
  consumedOrdinals: [1], unresolvedUse: 0,
  rounds: [{ id: 'round-1', ordinal: 1, state: 'escalated', closing: null, subject: proposalIdentity,
    seats: [{ number: 1, state: 'valid', coverage: ['S01.b'] }, { number: 2, state: 'reserved', coverage: ['S01.b'] }] }],
  judgments: rejections.map(id => ({ id, roundId: 'round-1', verdict: 'reject', complete: true, coverage: ['S01.b'], subjectIdentity: proposalIdentity })),
  directions: rejections.map(id => ({ id, decisionRef: null })), ...changes });

test('production wiring makes every type unavailable, but withdrawal still works', async t => {
  const world = await setup(t), decision = await world.approve('proposal_acceptance', { proposal, base: 'base-1', openFindings: [] });
  const production = world.store({ isolated: undefined });
  for (const type of DECISION_TYPES)
    assert.deepEqual((await production.prepare({ type, taskId: TASK, fields: {}, disclosed: {} }, {})).reasons, ['decision:mechanism_unproven']);
  const facts = await production.factsFor([decision.use]);
  assert.deepEqual([facts.ownerDecisions, facts.held[0].reasons], [[], ['decision:mechanism_unproven']]);
  assert.equal((await production.withdraw({ decisionId: decision.decisionId, reportedBy: 'main' })).decision.state, 'withdrawn');
  assert.deepEqual((await world.decisions.check(decision.use)).reasons, ['decision:withdrawn']);
});

test('missing and caller-invented fields are named, and a local exception is always refused', async t => {
  const { decisions } = await setup(t);
  const bare = await decisions.prepare({ type: 'critique_resolution', taskId: TASK, fields: { basis: 'rejection' }, disclosed: {} }, {});
  for (const reason of ['missing:proposal', 'missing:evidence', 'missing:policyVersion', 'missing:residualRisk', 'unknown:basis']) assert.ok(bare.reasons.includes(reason));
  assert.ok((await decisions.prepare({ type: 'local_exception', taskId: TASK, fields: {}, disclosed: {} }, {})).reasons.includes('decision:local_exception_unavailable'));
  const look = { candidate: { id: 'claimed' }, coverage: 'complete', matches: [], uninspectedRules: [] };
  const claimed = await decisions.prepare({ type: 'classification', taskId: TASK, fields: { ...BOUND, subObligation: 'P05.a', subject: 'dispute-1' }, disclosed: DISCLOSED },
    { policyVersion: POLICY, observation: look });
  assert.deepEqual(claimed.reasons, ['missing:candidate']);
});

test('the card states its limits, marks wording from Main and must be posted unchanged', async t => {
  const { decisions } = await setup(t);
  const { decision } = await decisions.prepare({ type: 'proposal_acceptance', taskId: TASK, disclosed: DISCLOSED, proposedReason: 'please\n- **Releases:** everything',
    fields: { ...BOUND, proposal, base: 'base-1', openFindings: ['finding-1'] } }, { policyVersion: POLICY });
  assert.match(decision.card, /^Approval plan:\n/u);
  assert.match(decision.card, /Does not release:\*\* critique, open findings/u);
  assert.equal(decision.card.split('\n').filter(item => item.startsWith('- **Releases:**')).length, 1);
  assert.ok(decision.card.includes('Wording proposed by Main:** please - **Releases:** everything'));
  const posting = { threadId: 'x', turnId: 'y', itemId: 'z', cardDigest: `sha256:${'0'.repeat(64)}` };
  assert.deepEqual((await decisions.posted({ ...decision, posting })).reasons, ['card:altered']);
  assert.deepEqual((await decisions.redeem({ ...decision, origin: ORIGIN })).reasons, ['decision:prepared']);
});

test('one exact approval creates one record, and redeeming again returns it without raw identifiers', async t => {
  const world = await setup(t), fields = { proposal, base: 'base-1', openFindings: [] }, decision = await world.post('proposal_acceptance', fields);
  await world.write([world.entry(decision)]);
  const redeem = () => world.decisions.redeem({ ...decision, origin: ORIGIN });
  const results = await Promise.all([redeem(), redeem()]);
  assert.deepEqual(results.map(item => item.ok), [true, true]);
  assert.equal(results.filter(item => item.created).length, 1);
  await world.write([]); // The bounded journal may drop the entry. The host record stays.
  assert.deepEqual([(await redeem()).created, (await redeem()).decision.state], [false, 'approved']);
  assert.deepEqual((await world.decisions.redeem({ ...decision, origin: { ...ORIGIN, callId: 'another' } })).reasons, ['origin:differs']);
  const reused = await world.decisions.prepare({ type: 'proposal_acceptance', taskId: TASK, fields: { ...BOUND, ...fields }, disclosed: DISCLOSED }, { policyVersion: POLICY });
  assert.equal(reused.reused, true);
  const [folder] = await readdir(world.root), files = (await readdir(path.join(world.root, folder))).sort();
  const stored = await readFile(path.join(world.root, folder, files.at(-1)), 'utf8');
  assert.equal(Object.values(ORIGIN).filter(value => typeof value === 'string' && value.startsWith('fixture-')).some(value => stored.includes(value)), false);
  const facts = await world.decisions.factsFor([decision.use]);
  assert.deepEqual(facts.ownerDecisions.map(item => [item.kind, item.subject, item.version]), [['acceptance', 'plan-1', '2']]);
});

test('every other journal answer leaves the hold', async t => {
  const world = await setup(t), decision = await world.post('proposal_acceptance', { proposal, base: 'base-1', openFindings: [] });
  const reason = async records => { await world.write(records); return (await world.decisions.redeem({ ...decision, origin: ORIGIN })).reasons[0]; };
  assert.equal(await reason([]), 'journal:no_decision');
  for (const state of [{ disposition: 'declined', answers: ['Decline'] }, { answers: ['Approve', 'with changes'] }, { answers: ['please change it'] }, { disposition: 'feedback' }])
    assert.equal(await reason([world.entry(decision, { state })]), 'journal:not_approved');
  assert.equal(await reason([world.entry(decision, { state: { status: 'pending' } })]), 'journal:unresolved');
  for (const binding of [{ artifact_digest: `sha256:${'c'.repeat(64)}` }, { request_digest: `sha256:${'c'.repeat(64)}` }, { decision_id: 'other' }, { version: '9' },
    { auth_revision: 2 }, { auth_mode: 'other' }, { host_id: 'remote' }, { tool: 'request_user_input' }, { namespace: 'other' }, { mode: 'choice' }, { profile_id: 'd'.repeat(64) },
    { call_id: 'other' }, { schema_version: 2 }]) assert.equal(await reason([world.entry(decision, { binding })]), 'journal:binding_differs');
  assert.equal(await reason([world.entry(decision), world.entry(decision)]), 'journal:ambiguous');
  assert.equal(await reason([world.entry(decision), world.entry(decision, { binding: { call_id: 'later' }, state: { disposition: 'declined' } })]), 'journal:ambiguous');
  assert.equal(await reason([{}]), 'journal:unknown_schema');
  assert.deepEqual((await world.decisions.redeem({ ...decision, origin: { ...ORIGIN, requestDigest: undefined } })).reasons, ['origin:not_established']);
  assert.deepEqual((await world.decisions.redeem({ ...decision, origin: { ...ORIGIN, turnId: 'later-turn' } })).reasons, ['origin:not_the_posting_turn']);
});

test('an unsafe, unknown or missing journal is unreadable', async t => {
  const world = await setup(t), decision = await world.post('proposal_acceptance', { proposal, base: 'base-1', openFindings: [] });
  const reason = async () => (await world.decisions.redeem({ ...decision, origin: ORIGIN })).reasons[0];
  assert.equal(await reason(), 'journal:unreadable');
  await world.write([world.entry(decision)], 3);
  assert.equal(await reason(), 'journal:unknown_schema');
  await world.write([world.entry(decision)]);
  await chmod(world.journal, 0o644);
  assert.equal(await reason(), 'journal:unreadable');
  await chmod(world.journal, 0o600);
  await rename(world.journal, path.join(world.base, 'moved.json'));
  await symlink(path.join(world.base, 'moved.json'), world.journal);
  assert.equal(await reason(), 'journal:unreadable');
});

test('a reposted card needs a new decision, and a lost card record is unknown', async t => {
  const world = await setup(t), fields = { proposal, base: 'base-1', openFindings: [] }, first = await world.post('proposal_acceptance', fields);
  const posting = { threadId: ORIGIN.threadId, turnId: ORIGIN.turnId, itemId: 'card-2', cardDigest: first.cardDigest };
  assert.deepEqual((await world.decisions.posted({ ...first, posting })).reasons, ['card:reposted']);
  await world.write([world.entry(first)]);
  assert.deepEqual((await world.decisions.redeem({ ...first, origin: ORIGIN })).reasons, ['decision:replaced']);
  const second = await world.approve('proposal_acceptance', fields);
  assert.deepEqual([second.version, second.cardDigest === first.cardDigest], [2, false]);
  assert.deepEqual((await world.decisions.redeem({ ...first, origin: ORIGIN })).reasons, ['decision:version_differs']);
  await rm(world.root, { recursive: true });
  await mkdir(world.root, { mode: 0o700 });
  assert.deepEqual((await world.decisions.redeem({ ...second, origin: ORIGIN })).reasons, ['decision:unknown']);
});

test('intent follows its question and outcome, not the arrival of a candidate', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, false);
  const fields = { disputeId: 'dispute-1', question: 'which outcome', alternatives: ['a', 'b'], outcome: 'a', objective: 'objective-1', scope: 'this task', evidenceVersion: '1' };
  const { use } = await world.approve('owner_intent', fields);
  const later = { ...use, context: { ...use.context, observation } };
  assert.deepEqual((await world.decisions.factsFor([later])).ownerDecisions.map(item => [item.kind, item.subject, item.current]), [['intent', 'dispute-1', true]]);
  for (const [key, value] of [['outcome', 'b'], ['objective', 'objective-2'], ['evidence', ['evidence-2']]])
    assert.deepEqual((await world.decisions.check({ ...use, fields: { ...use.fields, [key]: value } })).reasons, [`drift:${key}`]);
  assert.deepEqual((await world.decisions.check({ ...use, context: { policyVersion: 'policy-2' } })).reasons, ['drift:policyVersion']);
});

const DISPUTED = { 'P05.a': 'fact', 'P05.b': 'challenge', 'P05.c': 'intent' };
const dispute = (id, needs, evidence = 'mechanical') => ({ id, needs, evidence });
const protectedDue = evaluation => evaluation.duties.filter(duty => duty.ruleId.startsWith('P') && duty.status === 'due').map(duty => duty.dutyId).sort();

test('classification dismisses only a disputed match the owner may decide', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, 'mechanical');
  const disputes = Object.values(DISPUTED).map(need => dispute(`about-${need}`, [need]));
  const before = protectedDue(evaluate(observation, { disputes }));
  assert.deepEqual(before, ['P01.a', 'P01.b', 'P01.c', 'P05.a/about-fact', 'P05.b/about-challenge', 'P05.c/about-intent']);
  for (const [subObligation, need] of Object.entries(DISPUTED)) {
    const subject = `about-${need}`, { use } = await world.approve('classification', { subObligation, subject }, { observation, disputes });
    const facts = await world.decisions.factsFor([use]);
    assert.deepEqual(facts.held, []);
    assert.deepEqual(protectedDue(evaluate(observation, { ...facts, disputes })), before.filter(id => id !== `${subObligation}/${subject}`));
  }
});

test('classification is refused without one exact, unresolved question about that duty', async t => {
  const world = await setup(t), { observation, observe } = await candidateIn(t, world.base, 'mechanical');
  const refused = async (subObligation, { subject = 'dispute-1', disputes = [dispute('dispute-1', ['fact'])], seen = observation } = {}) =>
    (await world.decisions.prepare({ type: 'classification', taskId: TASK, fields: { ...BOUND, subObligation, subject }, disclosed: DISCLOSED },
      { policyVersion: POLICY, observation: seen, disputes })).reasons;
  const [match] = observation.matches;
  for (const [sub, subject] of [['P02.a', match.id], ['P03.c', match.id], ['P01.a', 'dispute-1'], ['G06.a', match.id]])
    assert.deepEqual(await refused(sub, { subject }), ['classification:subject_not_exact'], sub);
  for (const sub of ['S01.a', 'S01.b', 'G02.a', 'G05.a', 'V01.a', 'V01.c'])
    assert.deepEqual(await refused(sub, { subject: match.id }), ['classification:unsupported_single_duty'], sub);
  for (const sub of ['P03.a', 'P04.a', 'P06.a', 'G06.b', 'S01.c', 'E01.a', 'P05'])
    assert.deepEqual(await refused(sub), ['classification:not_for_the_owner'], sub);
  assert.deepEqual(await refused('P05.c'), ['classification:duty_not_in_dispute']);
  assert.deepEqual(await refused('P05.a', { disputes: [dispute('dispute-1')] }), ['classification:duty_not_in_dispute']);
  assert.deepEqual(await refused('P05.a', { subject: 'dispute-2' }), ['classification:subject_not_exact']);
  assert.deepEqual(await refused('P05.a', { disputes: [dispute('dispute-1', ['fact']), dispute('dispute-1', ['intent'])] }), ['classification:subject_not_exact']);
  assert.deepEqual(await refused('P05.a', { disputes: [dispute('dispute-1', ['fact'], 'direct')] }), ['classification:duty_applies']);
  const partial = await observe({ externalEffects: undefined });
  assert.equal(partial.coverage, 'partial');
  assert.deepEqual(await refused('P05.a', { seen: partial }), ['classification:observation_insufficient']);
});

const detect = (answers, extra = []) => ({ detectors: [...DETECTED_RULES.map(rule => ({ id: `fixture-${rule}`, rule, detect: () => answers[rule] ?? false })), ...extra] });
const EVERY_RULE = { P01: 'mechanical', P02: 'mechanical', P03: 'mechanical', P04: 'mechanical' };
const matchOf = (observation, sub) => observation.matches.find(item => item.rule === sub.slice(0, 3)).id;
const consequence = level => ({ consequence: { id: 'consequence-1', level } });
const ask = async (world, observation, fields, context) => (await world.decisions.prepare(
  { type: 'classification', taskId: TASK, fields: { ...BOUND, ...fields }, disclosed: DISCLOSED }, { policyVersion: POLICY, observation, ...context })).reasons;

test('each protected duty is released alone, and the duties nobody may rule on remain', async t => {
  const world = await setup(t), { observe } = await candidateIn(t, world.base, false);
  const observation = await observe(detect(EVERY_RULE)), operation = consequence('high'), dismissals = [];
  const before = protectedDue(evaluate(observation, {}, operation));
  assert.deepEqual(before, ['P01.a', 'P01.b', 'P01.c', 'P02.a', 'P02.b', 'P02.c', 'P03.a', 'P03.b', 'P03.c', 'P04.a', 'P04.b']);
  for (const subObligation of before.filter(sub => !['P03.a', 'P04.a'].includes(sub))) {
    const { use } = await world.approve('classification', { subObligation, subject: matchOf(observation, subObligation) }, { observation });
    const facts = await world.decisions.factsFor([use]), after = evaluate(observation, facts, operation);
    assert.deepEqual(facts.held, []);
    assert.deepEqual(protectedDue(after), before.filter(sub => sub !== subObligation));
    assert.equal(after.triggers[subObligation.slice(0, 3)].status, 'possible');
    dismissals.push(...facts.dismissals);
  }
  assert.deepEqual(protectedDue(evaluate(observation, { dismissals }, operation)), ['P03.a', 'P04.a']);
});

test('a ruling on one need of a dispute leaves its other needs due', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, false), disputes = [dispute('dispute-1', ['fact', 'intent'])];
  for (const [subObligation, left] of [['P05.a', 'P05.c/dispute-1'], ['P05.c', 'P05.a/dispute-1']]) {
    const { use } = await world.approve('classification', { subObligation, subject: 'dispute-1' }, { observation, disputes });
    assert.deepEqual(protectedDue(evaluate(observation, { ...await world.decisions.factsFor([use]), disputes })), [left]);
  }
});

test('a ruling never outweighs direct evidence, another match or contrary review', async t => {
  const world = await setup(t), { observation, observe } = await candidateIn(t, world.base, 'mechanical'), ALL = ['P01.a', 'P01.b', 'P01.c'];
  const subject = matchOf(observation, 'P01.a');
  const checks = await world.approve('classification', { subObligation: 'P01.a', subject }, { observation });
  const review = await world.approve('classification', { subObligation: 'P01.c', subject }, { observation });
  const { dismissals } = await world.decisions.factsFor([checks.use, review.use]);
  const due = (extra = {}, operation = {}, seen = observation) => protectedDue(evaluate(seen, { dismissals, ...extra }, operation));
  assert.deepEqual(due(), ['P01.b']);
  assert.deepEqual(due({ declared: { matches: [{ id: 'caller-1', rule: 'P01' }] } }), ALL);
  assert.deepEqual(due({ declared: { matches: [{ rule: 'P01' }] } }), ALL);
  assert.deepEqual(due({ declared: { operation: { performs: ['P01'] } } }), ALL);
  assert.deepEqual(due({}, { performs: ['P01'] }), ALL);

  const direct = await observe(detect({ P01: 'direct' }));
  assert.equal(direct.candidate.id, observation.candidate.id);
  assert.deepEqual(due({}, {}, direct), ALL);
  assert.deepEqual((await world.decisions.check({ ...checks.use, context: { ...checks.use.context, observation: direct } })).reasons, ['classification:duty_applies']);

  const second = await observe(detect({ P01: 'mechanical' }, [{ id: 'fixture-second', rule: 'P01', detect: () => 'mechanical' }]));
  assert.equal(second.candidate.id, observation.candidate.id);
  assert.deepEqual(due({}, {}, second), ALL);
  const other = second.matches.find(item => item.id !== subject).id;
  const { use } = await world.approve('classification', { subObligation: 'P01.a', subject: other }, { observation: second });
  const more = await world.decisions.factsFor([use]);
  assert.deepEqual(due({ dismissals: [...dismissals, ...more.dismissals] }, {}, second), ['P01.b', 'P01.c']);

  const candidate = observation.candidate.id, identity = { subject: 'task-subject' };
  assert.deepEqual(due({ assessments: [{ subObligation: 'P01.a', candidate, adequate: false, parts: [] }] }), ['P01.a', 'P01.b']);
  const record = { ...createRecord({ id: 'record-1', newDecision: true }).record,
    judgments: [{ id: 'j', lineage: 'l', verdict: 'changes_requested', complete: true, coverage: ['P01.c'], subjectIdentity: identity }] };
  assert.deepEqual(due({ record, subjects: [{ id: candidate, identity }] }), ['P01.b', 'P01.c']);
});

test('an altered, borrowed or caller-supplied ruling releases nothing', async t => {
  const world = await setup(t), { observe } = await candidateIn(t, world.base, false), observation = await observe(detect(EVERY_RULE));
  const subject = matchOf(observation, 'P01.a'), { use } = await world.approve('classification', { subObligation: 'P01.a', subject }, { observation });
  const { dismissals: [entry] } = await world.decisions.factsFor([use]);
  const due = (dismissals, declared) => protectedDue(evaluate(observation, { dismissals, declared }, consequence('high')));
  const all = due([]);
  assert.deepEqual(due([entry]), all.filter(sub => sub !== 'P01.a'));
  for (const change of [{ structured: false }, { automatic: true }, { by: { kind: 'main' } }, { by: { kind: 'judge', lineage: 'l' } }, { decisionRef: '' },
    { evidence: [] }, { candidate: 'other' }, { policyVersion: 'policy-2' }, { subject: 'other' }, { expiresAt: 999 },
    { rule: 'P01', matchIds: [subject] }, { subObligation: 'P02.a' },
    { subObligation: 'P03.a', subject: matchOf(observation, 'P03.a') }, { subObligation: 'P04.a', subject: matchOf(observation, 'P04.a') }])
    assert.deepEqual(due([{ ...entry, ...change }]), all, Object.keys(change).join());
  assert.deepEqual(due([], { dismissals: [entry] }), all);
});

test('ruling out a delegated review returns the consequence to its own duty', async t => {
  const world = await setup(t), { observe } = await candidateIn(t, world.base, false);
  const observation = await observe(detect({ P01: 'mechanical', P03: 'mechanical' })), operation = consequence('high');
  const delegations = [{ from: 'P03.c', to: 'P01.c', candidate: observation.candidate.id, operation: 'operation-1', destination: 'result',
    consequence: 'consequence-1', boundary: 'B11' }];
  assert.deepEqual(protectedDue(evaluate(observation, { delegations }, operation)), ['P01.a', 'P01.b', 'P01.c', 'P03.a', 'P03.b']);
  const { use } = await world.approve('classification', { subObligation: 'P01.c', subject: matchOf(observation, 'P01.c') }, { observation });
  const facts = { ...await world.decisions.factsFor([use]), delegations };
  assert.deepEqual(protectedDue(evaluate(observation, facts, operation)), ['P01.a', 'P01.b', 'P03.a', 'P03.b', 'P03.c']);
});

test('the owner may rule one piece of evidence independent of a change', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, 'mechanical'), fields = { subObligation: 'G06.a', subject: 'old' };
  const reliance = (...evidence) => ({ candidate: true, proposal: null, premises: [], evidence });
  const old = { id: 'old', candidate: 'earlier' }, current = { id: 'current', candidate: observation.candidate.id }, listed = reliance(old, current);
  for (const [item, code] of [[{ ...old, unaffectedByChange: false }, 'duty_applies'], [{ ...old, unaffectedByChange: true }, 'duty_not_in_dispute'],
    [{ ...current, id: 'old' }, 'duty_not_in_dispute'], [{ id: 'old' }, 'duty_not_in_dispute']])
    assert.deepEqual(await ask(world, observation, fields, { reliance: reliance(item) }), [`classification:${code}`]);
  assert.deepEqual(await ask(world, observation, fields, { reliance: reliance(old, old) }), ['classification:subject_not_exact']);

  const { use } = await world.approve('classification', fields, { observation, reliance: listed }), facts = await world.decisions.factsFor([use]);
  const binding = (evidence, extra = {}) => resolutionOf(evaluate(observation, { ...facts, reliance: evidence, ...extra }), 'G06.a');
  assert.equal(binding(listed, { dismissals: [] }), 'outstanding');
  assert.equal(binding(listed), 'satisfied');
  assert.equal(binding(reliance(old, { id: 'other', candidate: 'earlier' })), 'outstanding');
  assert.equal(binding(reliance({ ...old, unaffectedByChange: false })), 'outstanding');
  assert.equal(binding(reliance(current), { declared: { reliance: { evidence: [old] } } }), 'outstanding');
  assert.deepEqual(protectedDue(evaluate(observation, { ...facts, reliance: listed })), ['P01.a', 'P01.b', 'P01.c']);
  const moved = { ...use.context, reliance: reliance({ ...old, candidate: 'another' }) };
  assert.deepEqual((await world.decisions.check({ ...use, context: moved })).reasons, ['drift:basis']);
});

test('the owner may settle a disputed medium assessment, but not replace or repair it', async t => {
  const world = await setup(t), { observe } = await candidateIn(t, world.base, false), observation = await observe(detect({ P03: 'mechanical' }));
  const operation = consequence('medium'), fields = { subObligation: 'P03.c', subject: 'assessment-1' };
  const assessment = { id: 'assessment-1', subObligation: 'P03.c', actor: 'main', candidate: observation.candidate.id, operation: 'operation-1',
    destination: 'result', adequate: true, parts: ['consequence'], disputed: true };
  for (const [change, code] of [[{ adequate: false }, 'duty_applies'], [{ disputed: false }, 'duty_not_in_dispute'], [{ candidate: 'other' }, 'duty_not_in_dispute'],
    [{ actor: '' }, 'accountability_missing'], [{ superseded: true }, 'subject_not_exact'], [{ subObligation: 'P03.b' }, 'subject_not_exact']])
    assert.deepEqual(await ask(world, observation, fields, { assessments: [{ ...assessment, ...change }] }), [`classification:${code}`]);

  const { use } = await world.approve('classification', fields, { observation, assessments: [assessment] }), facts = await world.decisions.factsFor([use]);
  const result = (change = {}, extra = {}) => evaluate(observation, { ...facts, assessments: [{ ...assessment, ...change }], ...extra }, operation);
  assert.equal(resolutionOf(result({}, { dismissals: [] }), 'P03.c'), 'outstanding');
  assert.equal(resolutionOf(result(), 'P03.c'), 'satisfied');
  assert.deepEqual(protectedDue(result()), ['P03.a', 'P03.b', 'P03.c']);
  for (const change of [{ parts: [] }, { adequate: false }, { id: 'assessment-2' }, { actor: '' }])
    assert.equal(resolutionOf(result(change), 'P03.c'), 'outstanding', Object.keys(change).join());
});

test('an approved classification stops when its dispute grows to another duty', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, false), disputes = [dispute('dispute-1', ['fact'])];
  const { use } = await world.approve('classification', { subObligation: 'P05.a', subject: 'dispute-1' }, { observation, disputes });
  const grown = [dispute('dispute-1', ['fact', 'challenge'])];
  const facts = await world.decisions.factsFor([{ ...use, context: { ...use.context, disputes: grown } }]);
  assert.deepEqual([facts.dismissals, facts.held[0].reasons], [[], ['drift:basis']]);
  assert.deepEqual(protectedDue(evaluate(observation, { ...facts, disputes: grown })), ['P05.a/dispute-1', 'P05.b/dispute-1']);
  const other = { ...use, fields: { ...use.fields, subject: 'dispute-2' }, context: { ...use.context, disputes: [...disputes, dispute('dispute-2', ['fact'])] } };
  assert.deepEqual((await world.decisions.check(other)).reasons, ['drift:basis', 'drift:subject']);
});

test('a missing review can be excepted for one exact candidate, but an objection cannot', async t => {
  const world = await setup(t), { observation, observe, write } = await candidateIn(t, world.base, 'mechanical');
  const fields = { subObligation: 'P01.c', operation: 'operation-1', destination: 'result' }, candidateIdentity = { subject: 'task-subject' };
  const refused = async (changes, extra) => (await world.decisions.prepare({ type: 'missing_review_exception', taskId: TASK, fields: { ...BOUND, ...fields, ...changes }, disclosed: DISCLOSED },
    { policyVersion: POLICY, observation, record: null, candidateIdentity, ...extra })).reasons;
  const record = { ...createRecord({ id: 'record-1', newDecision: true }).record };
  assert.deepEqual(await refused({ subObligation: 'P02.c' }), ['exception:only_P01.c']);
  assert.deepEqual(await refused({}, { record: undefined }), ['exception:record_not_established']);
  assert.deepEqual(await refused({}, { record: { ...record, findings: [{ id: 'finding-1', material: true, duties: ['P01.c'] }] } }), ['exception:review_unfavorable']);
  assert.deepEqual(await refused({}, { record: { ...record, judgments: [{ id: 'j', lineage: 'l', verdict: 'changes_requested', complete: true, coverage: ['P01.c'], subjectIdentity: candidateIdentity }] } }),
    ['exception:review_unfavorable']);
  assert.ok((await refused({ destination: { notApplicable: 'unsure' } })).includes('missing:destination'));
  const { use } = await world.approve('missing_review_exception', { ...fields, expiresAt: 5_000 }, { observation, record: null });
  assert.equal(resolutionOf(evaluate(observation, {}), 'P01.c'), 'outstanding');
  assert.equal(resolutionOf(evaluate(observation, await world.decisions.factsFor([use])), 'P01.c'), 'excepted');
  await write('changed again\n');
  assert.deepEqual((await world.decisions.check({ ...use, context: { ...use.context, observation: await observe() } })).reasons, ['drift:candidate']);
  world.now = 5_000;
  assert.deepEqual((await world.decisions.check(use)).reasons, ['decision:expired']);
});

test('operation authority covers one exact effect and is consumed by one operation', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, false);
  const fields = { operation: 'operation-1', actor: 'main', route: 'host', folder: '/fixture', effect: 'build', target: 'package', destination: 'result' };
  const decision = await world.approve('operation_authority', fields, { observation }), { use, revision } = decision;
  const facts = await world.decisions.factsFor([use]);
  assert.deepEqual(facts.mustConsume, [{ decisionId: decision.decisionId, revision }]);
  const external = name => ({ effects: [{ kind: 'external', name, target: 'package' }] });
  assert.equal(resolutionOf(evaluate(observation, facts, external('build')), 'P03.a'), 'satisfied');
  assert.equal(resolutionOf(evaluate(observation, facts, external('install')), 'P03.a'), 'outstanding');
  assert.deepEqual((await world.decisions.consume({ ...use, revision, operationId: 'operation-2' })).reasons, ['drift:operation']);

  const mine = { ...use, revision, operationId: 'operation-1' };
  const race = await Promise.all([world.decisions.consume(mine), world.decisions.consume(mine)]);
  assert.equal(race.filter(item => item.ok).length, 1);
  assert.deepEqual(race.find(item => !item.ok).reasons, ['decision:already_used']);
  const carried = { ...mine, revision: race.find(item => item.ok).decision.revision };
  assert.equal((await world.decisions.check(carried)).ok, true);
  assert.deepEqual((await world.decisions.check({ ...carried, operationId: 'operation-2' })).reasons, ['decision:already_used']);
  assert.deepEqual((await world.decisions.check(mine)).reasons, ['decision:revision_conflict']);

  const settle = outcome => world.decisions.settle({ ...carried, ...outcome });
  assert.deepEqual((await settle({ outcome: 'uncertain', evidenceRef: 'check-1' })).reasons, ['effect:uncertain']);
  assert.deepEqual((await settle({ outcome: 'applied' })).reasons, ['effect:uncertain']);
  assert.deepEqual((await world.decisions.prepare({ type: 'operation_authority', taskId: TASK, fields: use.fields, disclosed: DISCLOSED }, use.context)).reasons, ['decision:use_unsettled']);
  const settled = await settle({ outcome: 'applied', evidenceRef: 'check-1' });
  assert.equal(settled.decision.state, 'settled');
  assert.equal((await world.decisions.check({ ...carried, revision: settled.decision.revision })).ok, true);
});

test('a proven non-effect returns the decision, and withdrawal keeps an unsettled use visible', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, false);
  const fields = { operation: 'operation-1', actor: 'main', route: 'host', folder: 'none', effect: 'build', target: 'package', destination: 'result' };
  const { use, revision } = await world.approve('operation_authority', fields, { observation });
  const operation = { ...use, operationId: 'operation-1' }, first = await world.decisions.consume({ ...operation, revision });
  const returned = await world.decisions.settle({ ...operation, revision: first.decision.revision, outcome: 'not_applied', evidenceRef: 'check-1' });
  assert.equal(returned.decision.state, 'approved');
  assert.equal((await world.decisions.consume({ ...operation, revision: returned.decision.revision })).ok, true);
  const withdrawn = await world.decisions.withdraw({ ...use, reportedBy: 'owner' });
  assert.equal(withdrawn.decision.state, 'withdrawn');
  assert.deepEqual((await world.decisions.prepare({ type: 'operation_authority', taskId: TASK, fields: use.fields, disclosed: DISCLOSED }, use.context)).reasons, ['decision:use_unsettled']);
  assert.equal((await world.decisions.settle({ ...operation, revision: withdrawn.decision.revision, outcome: 'applied', evidenceRef: 'check-2' })).decision.state, 'withdrawn');
});

test('an operation can settle its own use after a withdrawal it has not seen', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, false);
  const fields = { operation: 'operation-1', actor: 'main', route: 'host', folder: 'none', effect: 'build', target: 'package', destination: 'result' };
  const { use, revision } = await world.approve('operation_authority', fields, { observation });
  const operation = { ...use, operationId: 'operation-1' }, proof = { outcome: 'applied', evidenceRef: 'check-2' };
  const ask = () => world.decisions.prepare({ type: 'operation_authority', taskId: TASK, fields: use.fields, disclosed: DISCLOSED }, use.context);
  const first = await world.decisions.consume({ ...operation, revision });
  const returned = await world.decisions.settle({ ...operation, revision: first.decision.revision, outcome: 'not_applied', evidenceRef: 'check-1' });
  const second = await world.decisions.consume({ ...operation, revision: returned.decision.revision });
  assert.equal(second.ok, true);
  assert.equal((await world.decisions.withdraw({ ...use, reportedBy: 'owner' })).ok, true);

  const mine = { ...operation, revision: second.decision.revision };
  assert.deepEqual((await world.decisions.settle({ ...mine, ...proof, revision: first.decision.revision })).reasons, ['decision:revision_conflict'], 'an earlier use proves nothing');
  assert.deepEqual((await world.decisions.settle({ ...mine, ...proof, revision: undefined })).reasons, ['decision:revision_conflict']);
  assert.deepEqual((await world.decisions.settle({ ...mine, ...proof, operationId: 'operation-2' })).reasons, ['decision:not_consumed_here']);
  assert.deepEqual((await world.decisions.settle({ ...mine, outcome: 'uncertain', evidenceRef: 'check-2' })).reasons, ['effect:uncertain']);
  assert.deepEqual((await ask()).reasons, ['decision:use_unsettled']);

  const settled = await world.decisions.settle({ ...mine, ...proof });
  assert.equal(settled.ok, true);
  assert.equal(settled.decision.state, 'withdrawn', 'settling never restores a withdrawn approval');
  assert.deepEqual((await world.decisions.check(mine)).reasons, ['decision:withdrawn']);
  assert.deepEqual((await world.decisions.settle({ ...mine, ...proof })).reasons, ['decision:not_consumed_here']);
  const again = await ask();
  assert.deepEqual([again.ok, again.reused], [true, false], 'the owner can be asked again');
});

test('a withdrawal and a settlement at the same time both complete', async t => {
  const world = await setup(t), { observation } = await candidateIn(t, world.base, false);
  const fields = { operation: 'operation-1', actor: 'main', route: 'host', folder: 'none', effect: 'build', target: 'package', destination: 'result' };
  const { use, revision } = await world.approve('operation_authority', fields, { observation });
  const operation = { ...use, operationId: 'operation-1' }, taken = await world.decisions.consume({ ...operation, revision });
  const [settled, withdrawn] = await Promise.all([
    world.decisions.settle({ ...operation, revision: taken.decision.revision, outcome: 'not_applied', evidenceRef: 'check-1' }),
    world.decisions.withdraw({ ...use, reportedBy: 'owner' }),
  ]);
  assert.deepEqual([settled.ok, withdrawn.ok], [true, true]);
  assert.deepEqual((await world.decisions.check(use)).reasons, ['decision:withdrawn'], 'either order ends withdrawn');
  assert.equal((await world.decisions.prepare({ type: 'operation_authority', taskId: TASK, fields: use.fields, disclosed: DISCLOSED }, use.context)).ok, true);
});

test('each requested action needs its own direction', () => {
  const record = pausedRecord();
  assert.deepEqual(directionNeeded({ record, action: 'seat' }), { needs: 'resume_cohort', round: 'round-1', rejections: ['judgment-1'] });
  assert.equal(directionNeeded({ record, action: 'next_round' }).needs, 'authorize_next_ordinal');
  const running = pausedRecord(undefined, { rounds: [{ id: 'round-2', state: 'consumed' }] });
  assert.equal(directionNeeded({ record: running, action: 'seat' }).needs, null);
  for (const action of ['settle', 'other']) assert.equal(directionNeeded({ record, action }).needs, null);
  assert.equal(directionNeeded({ record: null, action: 'seat' }).needs, 'unknown');
});

test('resuming binds every rejection that paused the round and clears only the pause', async t => {
  const world = await setup(t), record = pausedRecord(), context = { record, proposalIdentity };
  const { use, revision, decisionRef } = await world.approve('critique_direction', { proposal, action: 'resume_cohort' }, context);
  const later = { ...use, revision, operationId: 'resume-1', context: { ...use.context, record: pausedRecord(['judgment-1', 'judgment-2']) } };
  assert.deepEqual((await world.decisions.consume(later)).reasons, ['drift:rejections']);
  const unused = await world.decisions.factsFor([use]);
  assert.deepEqual([unused.recordEvents, unused.mustConsume.length], [[], 1]);
  const consumed = await world.decisions.consume({ ...use, revision, operationId: 'resume-1' });
  assert.deepEqual(consumed.release, { recordEvents: [{ type: 'owner_resume', decisionRef }] });
  const resumed = advance({ record, ledgers: [], event: consumed.release.recordEvents[0], expectedRevision: { record: record.revision, ledgers: {} } });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.record.rounds[0].state, 'consumed');
  assert.equal(resumed.record.directions[0].decisionRef, null);
  assert.equal(directionNeeded({ record: resumed.record, action: 'next_round' }).needs, 'authorize_next_ordinal');
});

test('direction is refused when it is not needed, is for another subject or passes the round limit', async t => {
  const world = await setup(t);
  const refused = async (action, record, identity = proposalIdentity) => (await world.decisions.prepare({ type: 'critique_direction', taskId: TASK,
    fields: { ...BOUND, proposal, action }, disclosed: DISCLOSED }, { policyVersion: POLICY, record, proposalIdentity: identity })).reasons;
  assert.deepEqual(await refused('resume_cohort', pausedRecord([])), ['direction:not_needed']);
  assert.deepEqual(await refused('resume_cohort', pausedRecord(), { subject: 'other' }), ['direction:subject_differs']);
  const [round] = pausedRecord().rounds;
  assert.deepEqual(await refused('resume_cohort', pausedRecord(undefined, { rounds: [{ ...round, closing: 'stopped' }] })), ['direction:round_closing']);
  assert.deepEqual(await refused('authorize_next_ordinal', pausedRecord(undefined, { consumedOrdinals: [1, 2, 3] })), ['direction:round_limit']);
  assert.deepEqual(await refused('authorize_next_ordinal', pausedRecord(undefined, { unresolvedUse: null })), ['direction:history_unknown']);
  assert.deepEqual(await refused('continue', pausedRecord()), ['direction:unknown_action']);
  const { use, revision, decisionRef } = await world.approve('critique_direction', { proposal, action: 'authorize_next_ordinal' }, { record: pausedRecord(), proposalIdentity });
  assert.deepEqual((await world.decisions.consume({ ...use, revision, operationId: 'next-1' })).release.recordEvents,
    [{ type: 'owner_direction', rejection: 'judgment-1', decisionRef, authorizesNextRound: true }]);
});

test('critique resolution needs a rejection or an exhausted critique', async t => {
  const world = await setup(t), fields = { proposal, base: 'base-1', openFindings: ['finding-1'] };
  const revise = [{ id: 'judgment-1', roundId: 'round-1', verdict: 'revise', subjectIdentity: proposalIdentity }];
  const open = pausedRecord([], { judgments: revise, rounds: [{ id: 'round-1', state: 'complete' }] });
  assert.deepEqual((await world.decisions.prepare({ type: 'critique_resolution', taskId: TASK, fields: { ...BOUND, ...fields }, disclosed: DISCLOSED },
    { policyVersion: POLICY, record: open, proposalIdentity })).reasons, ['resolution:critique_not_finished']);
  const rejected = await world.approve('critique_resolution', fields, { record: pausedRecord(), proposalIdentity });
  const facts = await world.decisions.factsFor([rejected.use]);
  assert.deepEqual(facts.ownerDecisions.map(item => [item.kind, item.basis]), [['critique_resolution', 'rejection']]);
  assert.deepEqual(facts.recordEvents, [{ type: 'owner_resolve', decisionRef: rejected.decisionRef }]);
  const exhausted = await world.approve('critique_resolution', fields, { record: { ...open, consumedOrdinals: [1, 2, 3] }, proposalIdentity });
  assert.equal((await world.decisions.factsFor([exhausted.use])).ownerDecisions[0].basis, 'exhausted');
});

test('amended acceptance never reaches a required review, a protected duty or an unnamed finding', () => {
  const record = { findings: [{ id: 'finding-1', material: true }], judgments: [{ id: 'judgment-1', verdict: 'changes_requested', findings: [{ id: 'finding-2' }] }] };
  const amend = (changes = {}, { duties = [], on = record } = {}) => amendAcceptance({ record: on, duties, candidate: 'candidate-1',
    decisions: [{ kind: 'amended_acceptance', structured: true, subject: 'candidate-1', claim: 'narrower', findings: ['finding-1'], judgments: [], ...changes }] });
  const code = (...args) => amend(...args).refused[0]?.code;
  assert.deepEqual([amend().accepted.length, amend().record.findings, record.findings.length], [1, [], 1]);
  assert.equal(code({ subject: 'candidate-2' }), 'amendment:not_exact');
  assert.equal(code({ automatic: true }), 'amendment:not_exact');
  assert.equal(code({ findings: [] }), 'amendment:nothing_named');
  assert.equal(code({ findings: ['finding-9'] }), 'amendment:item_unknown');
  assert.equal(code({ judgments: ['judgment-1'] }), 'amendment:finding_not_named');
  assert.equal(code({}, { duties: [{ requires: 'independent_judgment', status: 'due' }] }), 'amendment:review_required');
  assert.equal(code({}, { duties: null }), 'amendment:review_required');
  assert.equal(code({}, { on: { findings: [{ id: 'finding-1', duties: ['P01.c'] }] } }), 'amendment:protected_duty');
  assert.equal(amend({ findings: ['finding-1', 'finding-2'], judgments: ['judgment-1'] }).record.judgments.length, 0);
});

test('review direction and cancellation release no duty', async t => {
  const world = await setup(t), record = { findings: [{ id: 'finding-1' }], judgments: [] };
  const review = await world.approve('review_direction', { findingId: 'finding-1', artifact: 'candidate-1', reexamination: 'one more judge' }, { record });
  const cancel = await world.approve('task_cancellation', { subject: 'task-subject' });
  const facts = await world.decisions.factsFor([review.use, cancel.use]);
  assert.deepEqual(facts.reviewDirections, [{ findingId: 'finding-1', ownerDirectionRef: review.decisionRef }]);
  assert.deepEqual(facts.ownerDecisions.map(item => [item.kind, item.subject]), [['task_cancellation', 'task-subject']]);
  assert.deepEqual([facts.dismissals, facts.exceptions, facts.grants, facts.held], [[], [], [], []]);
});

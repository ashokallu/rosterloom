// Real Git checkouts and the real inventory. The detectors are fixtures, so these tests show
// how detector answers are handled, not that any production detector is calibrated.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { accumulateTriggers, compareCandidate, DETECTED_RULES, isHostObservation, mergeHostFacts, observationRecord,
  observeCandidate } from './host-candidate-observation.mjs';
import { captureBaseline } from './host-output-inventory.mjs';

const run = promisify(execFile);
const quiet = DETECTED_RULES.map(rule => ({ id: `quiet-${rule}`, rule, detect: () => false }));
const openAccess = { id: 'open-access', rule: 'P01',
  detect: async item => (await item.read())?.includes('allow-everyone') ? 'direct' : false };

async function repository(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'candidate-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = (...args) => run('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { env });
  const write = async (name, value) => { await mkdir(path.dirname(path.join(root, name)), { recursive: true }); await writeFile(path.join(root, name), value); };
  await git('init', '-q', '-b', 'main');
  for (const name of ['src/a.mjs', 'src/b.mjs', 'src/access.mjs', 'docs/guide.md']) await write(name, `original ${name}\n`);
  await write('package.json', '{"private":true}\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'base');
  return { root, git, write };
}

const observe = (root, baseline, context = {}, target = {}) => observeCandidate(
  { subject: 'task-subject', resource: 'checkout', root, kind: 'isolated', ...target }, baseline,
  { stage: 'submission', scope: ['src'], baselineCapturedBeforeAdmission: true, dependencies: [{ name: 'manifest', path: 'package.json' }],
    configuration: { digests: { policy: 'policy-digest', brief: 'brief-digest' } }, externalEffects: [], detectors: quiet, ...context });

test('a settled isolated change is complete, repeatable and stored without paths or content', async t => {
  const { root, write } = await repository(t), baseline = await captureBaseline(root);
  await write('src/a.mjs', 'private-marker\n');
  const first = await observe(root, baseline), second = await observe(root, baseline);
  assert.deepEqual([first.coverage, first.gaps, first.uninspectedRules], ['complete', [], []]);
  assert.equal(first.changes[0].attribution, 'assignment');
  assert.deepEqual(first.effects, [{ kind: 'product_write', target: 'checkout/src', isolated: true }]);
  assert.equal(second.candidate.id, first.candidate.id);
  assert.deepEqual(compareCandidate(observationRecord(first), second), { same: true, code: null, changed: [], reason: null });
  const stored = JSON.stringify(observationRecord(first));
  assert.equal(stored.includes('private-marker') || stored.includes('src/a.mjs'), false);
});

test('content, dependency and configuration changes each give a new candidate', async t => {
  const { root, write } = await repository(t), baseline = await captureBaseline(root);
  await write('src/a.mjs', 'one\n');
  const first = await observe(root, baseline);
  const configured = await observe(root, baseline, { configuration: { digests: { policy: 'other', brief: 'brief-digest' } } });
  assert.deepEqual(compareCandidate(first, configured).changed, ['configuration']);
  const depended = await observe(root, baseline, { dependencies: [{ name: 'service', revision: 'r2', inspected: true }] });
  assert.deepEqual(compareCandidate(first, depended).changed, ['dependencies']);
  await write('src/a.mjs', 'two\n');
  const edited = compareCandidate(first, await observe(root, baseline));
  assert.deepEqual([edited.same, edited.code, edited.changed], [false, 'I-CAND', ['content']]);
});

test('the same patch on another base is another candidate', async t => {
  const { root, git, write } = await repository(t), earlier = await captureBaseline(root);
  await write('src/a.mjs', 'patch\n');
  const first = await observe(root, earlier);
  await git('checkout', '-q', '--', 'src/a.mjs');
  await write('docs/guide.md', 'moved base\n');
  await git('commit', '-q', '-am', 'move base');
  const later = await captureBaseline(root);
  await write('src/a.mjs', 'patch\n');
  assert.deepEqual(compareCandidate(first, await observe(root, later)).changed, ['base']);
});

test('committing the observed bytes keeps the candidate, but hidden staged bytes do not pass as complete', async t => {
  const { root, git, write } = await repository(t), baseline = await captureBaseline(root);
  await write('src/a.mjs', 'visible\n');
  const before = await observe(root, baseline);
  await git('commit', '-q', '-am', 'same bytes');
  const after = await observe(root, baseline);
  assert.equal(after.candidate.id, before.candidate.id);
  assert.equal(after.digest, before.digest);
  assert.equal(after.commits, 1);
  await write('src/b.mjs', 'hidden\n');
  await git('add', 'src/b.mjs');
  await write('src/b.mjs', 'shown\n');
  const divergent = await observe(root, baseline);
  assert.equal(divergent.coverage, 'partial');
  assert.ok(divergent.gaps.includes('content:divergent_versions'));
});

test('a shared checkout stays partial and separates another assignment from unattributed work', async t => {
  const { root, write } = await repository(t), baseline = await captureBaseline(root);
  for (const name of ['src/a.mjs', 'src/b.mjs', 'docs/guide.md']) await write(name, 'changed\n');
  const seen = await observe(root, baseline, { otherClaims: ['src/b.mjs'] }, { kind: 'shared' });
  assert.equal(seen.coverage, 'partial');
  assert.ok(seen.gaps.includes('effects:shared_checkout_unattributed') && seen.gaps.includes('dirty_baseline:unattributed'));
  const found = Object.fromEntries(seen.dirty.map(item => [item.path, [item.attribution, item.separated]]));
  assert.deepEqual(found, { 'checkout/docs/guide.md': ['unattributed', true], 'checkout/src/a.mjs': ['unattributed', false],
    'checkout/src/b.mjs': ['other_assignment', false] });
});

test('untouched owner edits are preserved and separate; edits on top of them are mixed', async t => {
  const { root, write } = await repository(t);
  await write('docs/guide.md', 'owner draft\n');
  await write('src/b.mjs', 'owner draft\n');
  const baseline = await captureBaseline(root);
  await write('src/a.mjs', 'assigned\n');
  const clean = await observe(root, baseline);
  assert.equal(clean.coverage, 'complete');
  assert.ok(clean.dirty.every(item => item.attribution === 'owner_baseline' && item.separated === true));
  const relied = await observe(root, baseline, { dependencies: [{ name: 'guide', path: 'docs/guide.md' }] });
  assert.equal(relied.dirty.find(item => item.path === 'checkout/docs/guide.md').separated, false);
  await write('src/b.mjs', 'assigned over owner draft\n');
  const mixed = await observe(root, baseline);
  assert.deepEqual([mixed.coverage, mixed.gaps], ['partial', ['dirty_baseline:mixed']]);
  assert.equal(await readFile(path.join(root, 'docs/guide.md'), 'utf8'), 'owner draft\n');
});

test('a change outside the authorized scope is kept and reported as its own effect', async t => {
  const { root, write } = await repository(t), baseline = await captureBaseline(root);
  await write('src/a.mjs', 'inside\n');
  await write('docs/guide.md', 'outside\n');
  const seen = await observe(root, baseline);
  assert.deepEqual(seen.effects.map(item => item.target).sort(), ['checkout/docs/guide.md', 'checkout/src']);
  assert.equal(await readFile(path.join(root, 'docs/guide.md'), 'utf8'), 'outside\n');
});

test('missing inputs are named gaps, and an opaque or moving item leaves no identity', async t => {
  const { root, write } = await repository(t), baseline = await captureBaseline(root);
  await write('src/a.mjs', 'changed\n');
  const bare = await observe(root, baseline, { dependencies: undefined, configuration: undefined, externalEffects: undefined, baselineCapturedBeforeAdmission: undefined });
  assert.equal(bare.coverage, 'partial');
  assert.deepEqual(bare.gaps, ['base:origin_unproven', 'configuration:not_bound', 'dependencies:not_listed', 'effects:external_not_listed']);
  const external = await observe(root, baseline, { dependencies: [{ name: 'service' }], externalEffects: [{ name: 'publish', target: 'registry' }] });
  assert.deepEqual(external.gaps, ['dependencies:external_not_inspected', 'effects:external_unattributed']);
  const moving = await observe(root, baseline, { writerActive: true });
  assert.deepEqual([moving.candidate, moving.coverage, moving.changeListKnown], [null, 'partial', false]);
  await symlink('a.mjs', path.join(root, 'src/link.mjs'));
  const opaque = await observe(root, baseline);
  assert.equal(opaque.candidate, null);
  assert.ok(opaque.gaps.includes('content:opaque_item'));
});

test('no baseline, no checkout or no folder is unavailable', async t => {
  const { root } = await repository(t), baseline = await captureBaseline(root);
  const missing = await observe(root, null), projectless = await observe(root, baseline, {}, { kind: 'projectless' });
  const gone = await observe(path.join(root, 'absent'), baseline);
  assert.deepEqual([missing, projectless, gone].map(item => [item.coverage, item.candidate]), Array(3).fill(['unavailable', null]));
  assert.equal(projectless.supported, false);
});

test('a missing or failing detector leaves its rule uninspected', async t => {
  const { root, write } = await repository(t), baseline = await captureBaseline(root);
  await write('src/a.mjs', 'allow-everyone\n');
  assert.deepEqual((await observe(root, baseline, { detectors: undefined })).uninspectedRules, [...DETECTED_RULES]);
  const broken = { id: 'broken', rule: 'P02', detect: () => { throw new Error('fixture'); } };
  const vague = { id: 'vague', rule: 'P03', detect: () => undefined };
  const seen = await observe(root, baseline, { detectors: [...quiet, openAccess, broken, vague] });
  assert.deepEqual(seen.uninspectedRules, ['P02', 'P03']);
  assert.deepEqual(seen.matches.map(item => [item.rule, item.evidence, item.detector]), [['P01', 'direct', 'open-access']]);
});

test('a real merge raises I-INT only for what neither input contained', async t => {
  const { root, git, write } = await repository(t), baseline = await captureBaseline(root), detectors = [...quiet, openAccess];
  await git('checkout', '-q', '-b', 'one');
  await write('src/a.mjs', 'one\n');
  await git('commit', '-q', '-am', 'one');
  const one = await observe(root, baseline, { detectors });
  await git('checkout', '-q', 'main');
  await git('checkout', '-q', '-b', 'two');
  await write('src/b.mjs', 'two\n');
  await git('commit', '-q', '-am', 'two');
  const two = await observe(root, baseline, { detectors });
  await git('merge', '-q', '--no-ff', '-m', 'combine', 'one');
  const integration = { inputs: [one, two] };
  const plain = await observe(root, baseline, { stage: 'integration', integration, detectors });
  assert.deepEqual([plain.coverage, plain.scope, plain.invalidations, plain.matches], ['complete', 'integrated', [], []]);
  await write('src/access.mjs', 'allow-everyone\n');
  await git('commit', '-q', '-am', 'integration edit');
  const combined = await observe(root, baseline, { stage: 'integration', integration, detectors });
  assert.deepEqual([combined.invalidations, combined.integrationOnly.length, combined.integrationOnlyChanges.length], [['I-INT'], 1, 1]);
  assert.equal(mergeHostFacts({}, combined).inspection.matches[0].rule, 'P01');
  assert.equal(compareCandidate(plain, combined).code, 'I-INT');
  const forged = await observe(root, baseline, { stage: 'integration', integration: { inputs: [{ ...one }, two] }, detectors });
  assert.ok(forged.gaps.includes('content:integration_input_unverified'));
  const unlisted = await observe(root, baseline, { stage: 'completion', detectors });
  assert.deepEqual([unlisted.scope, unlisted.coverage], ['candidate', 'partial']);
});

test('a look-alike observation supplies no facts, and observed facts replace supplied ones', async t => {
  const { root, write } = await repository(t), baseline = await captureBaseline(root);
  await write('src/a.mjs', 'changed\n');
  const seen = await observe(root, baseline), copy = { ...seen };
  assert.deepEqual([isHostObservation(seen), isHostObservation(copy)], [true, false]);
  const claimed = { candidate: { id: 'claimed' }, inspection: { coverage: 'complete' }, custody: { claims: [], dirty: [] } };
  assert.deepEqual(mergeHostFacts(claimed, copy), { candidate: null, inspection: null, custody: { claims: [] } });
  assert.equal(mergeHostFacts(claimed, seen).candidate.id, seen.candidate.id);
  const failed = await observe(path.join(root, 'absent'), baseline);
  const kept = mergeHostFacts({}, failed, { lastKnown: seen });
  assert.deepEqual([kept.candidate.id, kept.inspection.coverage], [seen.candidate.id, 'unavailable']);
});

test('a destination counts as inspected only at its current revision', async t => {
  const { root } = await repository(t), baseline = await captureBaseline(root);
  const seen = await observe(root, baseline, { stage: 'exposure', destinations: [
    { id: 'current', observedRevision: 'r1', currentRevision: 'r1' }, { id: 'moved', observedRevision: 'r1', currentRevision: 'r2' }, { id: 'unknown' }] });
  assert.deepEqual(seen.destinations, ['current']);
});

test('trigger status rises, survives a failed inspection and does not move to another candidate', async t => {
  const { root, write } = await repository(t), baseline = await captureBaseline(root), policyVersion = 'policy-1';
  await write('src/a.mjs', 'allow-everyone\n');
  const strong = accumulateTriggers(null, await observe(root, baseline, { detectors: [openAccess] }), { policyVersion });
  assert.equal(strong.statuses.P01.status, 'established');
  const weaker = { ...openAccess, detect: () => 'mechanical' };
  const again = accumulateTriggers(strong, await observe(root, baseline, { detectors: [weaker] }), { policyVersion });
  assert.equal(again.statuses.P01.status, 'established');
  assert.equal(accumulateTriggers(strong, await observe(path.join(root, 'absent'), baseline), { policyVersion }), strong);
  await write('src/a.mjs', 'closed\n');
  const changed = await observe(root, baseline);
  assert.deepEqual(accumulateTriggers(strong, changed, { policyVersion }).statuses, {});
  assert.equal(accumulateTriggers(strong, changed, { policyVersion, independentOfChange: ['P01'] }).statuses.P01.status, 'established');
});

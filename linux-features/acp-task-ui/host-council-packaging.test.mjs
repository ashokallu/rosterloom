// Stages the real feature with the real stager into an empty folder outside the repository, then
// loads the council modules from there in a separate process. It covers the staged layout only: it
// is not a package build, and the runtime module lists have their own checks.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const FEATURE = path.dirname(fileURLToPath(import.meta.url)), REPOSITORY = path.resolve(FEATURE, '../..');
const { stageEnabledLinuxFeatureInstall } = createRequire(import.meta.url)('../../scripts/lib/linux-features.js');
const SKILL = 'plugins/openai-bundled/plugins/acp-client/skills/acp-client-orchestration/scripts';

// Staged name -> the file it must stay identical to.
const COPIES = {
  'council-adapters.mjs': `${SKILL}/council-adapters.mjs`,
  'council-judgment.mjs': `${SKILL}/council-judgment.mjs`,
  'council-demand.mjs': `${SKILL}/council-demand.mjs`,
  'council-obligations.mjs': `${SKILL}/council-obligations.mjs`,
  'contract.v1.json': 'scripts/acp/council-contract/contract.v1.json',
  'host-council-demand.mjs': `${SKILL}/council-demand.mjs`,
};
const EXPORTS = {
  'council-adapters.mjs': ['evaluateCouncil'],
  'council-judgment.mjs': ['advance', 'coverageOf'],
  'council-demand.mjs': ['selectJudges'],
  'council-obligations.mjs': ['evaluateBoundary'],
  'host-council-demand.mjs': ['selectJudges'],
  'host-council-observation.mjs': ['createCouncilObservation', 'freezeObservationProtocol'],
  'host-council-capture.mjs': ['createProductionCapture', 'readCaptureRuntime'],
  'host-council-policy.mjs': ['createPolicySnapshot', 'loadContract'],
  'host-council-mode.mjs': ['currentMode', 'writeProductionMode'],
  'host-council-attempts.mjs': ['HOST_JUDGMENT', 'createAttemptStore'],
  'host-council-admission.mjs': ['captureFacts', 'createHostAdmission', 'evaluateHostBoundary'],
  'host-council-task-state.mjs': ['createCouncilTaskState'],
  'host-owner-decisions.mjs': ['createOwnerDecisions', 'createRevisionLog'],
  'host-candidate-observation.mjs': ['mergeHostFacts', 'observeCandidate'],
  'host-council-compat.mjs': ['evaluateCompatibility', 'mergedCritiqueAllowance', 'checkMigrationFence', 'checkRollbackSafety'],
  'host-council-rollout.mjs': ['evaluateRolloutReadiness', 'resolveStageBoundaries', 'planRolloutActivation', 'checkPreTakeoverCompatibility', 'evaluateRecoveryContainment', 'PRODUCTION_ENFORCEMENT_LOCKED'],
};

async function stage(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'council-layout-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const app = path.join(base, 'app'), featuresConfigPath = path.join(base, 'features.json');
  await mkdir(app);
  await writeFile(featuresConfigPath, JSON.stringify({ enabled: ['acp-task-ui'] }));
  stageEnabledLinuxFeatureInstall(app, { featuresRoot: path.join(REPOSITORY, 'linux-features'), featuresConfigPath });
  return path.join(app, '.codex-linux/features/acp-task-ui');
}

// A fresh process with no module path or preload, started in the staged folder.
async function inLayout(folder, source) {
  const env = { ...process.env };
  for (const key of ['NODE_PATH', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT']) delete env[key];
  const script = `const load = name => import(${JSON.stringify(`${pathToFileURL(folder).href}/`)} + name);
const show = value => process.stdout.write(JSON.stringify(value));
${source}`;
  const { stdout } = await run(process.execPath, ['--input-type=module', '--eval', script], { cwd: folder, env, timeout: 60_000 });
  return JSON.parse(stdout);
}

// "allow" in applied.result would mean the missing part was ignored.
const EVALUATE = `const { evaluateHostBoundary } = await load('host-council-admission.mjs');
const { result, contractId, applied } = evaluateHostBoundary({ boundary: 'B11', trusted: {}, declared: {}, record: null, subjects: [], safeguards: [],
  modes: [{ rule: 'G06', subObligation: 'G06.b', boundary: 'B11', mode: 'enforce', qualified: true }] });
show({ result, contractId: contractId ?? null, applied: applied.result });`;

test('each staged council copy is identical to its source', async t => {
  const folder = await stage(t);
  for (const [name, source] of Object.entries(COPIES)) {
    const [staged, checkedIn, original] = await Promise.all([path.join(folder, name), path.join(FEATURE, name), path.join(REPOSITORY, source)].map(file => readFile(file)));
    assert.ok(checkedIn.equals(original), `${name} differs from its source`);
    assert.ok(staged.equals(original), `${name} changed while staging`);
  }
});

test('the staged modules import only Node and staged files', async t => {
  const folder = await stage(t), seen = new Set(), waiting = Object.keys(EXPORTS);
  while (waiting.length) {
    const name = waiting.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    const source = await readFile(path.join(folder, name), 'utf8');
    for (const [, specifier] of source.matchAll(/^(?:import|export)\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']([^"']+)["']/gmu)) {
      if (specifier.startsWith('node:')) continue;
      assert.match(specifier, /^\.\/[^/]+$/u, `${name} imports something outside the staged folder`);
      waiting.push(specifier.slice(2));
    }
  }
  assert.ok(seen.has('host-output-inventory.mjs') && seen.has('host-input-staging.mjs'));
});

test('every council module loads from the staged layout under its original name', async t => {
  const folder = await stage(t);
  const found = await inLayout(folder, `const found = {};
for (const name of ${JSON.stringify(Object.keys(EXPORTS))}) found[name] = Object.keys(await load(name));
show(found);`);
  for (const [name, expected] of Object.entries(EXPORTS)) for (const item of expected) assert.ok(found[name].includes(item), `${name} does not export ${item}`);
});

test('the staged evaluator reads the staged contract, and holds without it', async t => {
  const folder = await stage(t), { contractId } = JSON.parse(await readFile(path.join(REPOSITORY, COPIES['contract.v1.json']), 'utf8'));
  assert.deepEqual(await inLayout(folder, EVALUATE), { result: 'hold', contractId, applied: 'hold' });
  await rm(path.join(folder, 'contract.v1.json'));
  assert.deepEqual(await inLayout(folder, EVALUATE), { result: 'not_evaluable', contractId: null, applied: 'hold' });
});

test('a layout without the evaluator cannot load admission, task state or a stand-in', async t => {
  const folder = await stage(t);
  await rm(path.join(folder, 'council-obligations.mjs'));
  const codes = await inLayout(folder, `const codes = [];
for (const name of ['host-council-admission.mjs', 'host-council-task-state.mjs']) codes.push(await load(name).then(() => 'loaded', error => error.code));
show(codes);`);
  assert.deepEqual(codes, ['ERR_MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND']);
});

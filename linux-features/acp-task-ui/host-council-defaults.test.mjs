import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseCouncilConfig as hostParse, parseCouncilRolePolicy, loadProjectCouncilDefaults, projectCouncilPresence, councilPreferencesPolicy, validateCouncilPreferences, validateActiveRoleSelection, selectedCouncilRoles, createCouncilPolicyGuard } from "./host-council-defaults.mjs";

const ROLE_NAMES = ["investigator", "planner", "critic", "architect", "workhorse", "code-reviewer"];

function role(seats = []) { return { quorum: seats.length ? 1 : 0, width: 2, seats }; }

function config(overrides = {}) {
  return { version: 2, roles: Object.fromEntries(ROLE_NAMES.map((name) =>
    [name, overrides[name] ?? role()])) };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-project-council-"));
  execFileSync("git", ["init", "-q", root]);
  fs.mkdirSync(path.join(root, ".codex-council"));
  return root;
}

test("live Council revisions detect isolated roster, policy and favourite changes", async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, ".codex-council", "config");
  fs.mkdirSync(directory);
  const replace = (name, text) => {
    const file = path.join(directory, name), scratch = file + ".new";
    fs.writeFileSync(scratch, text);
    fs.renameSync(scratch, file);
  };
  const revisions = async () => {
    const result = await projectCouncilPresence({ projectRoot: root, checkFiles: true });
    assert.equal(result.present, true);
    assert.equal(Object.hasOwn(result, "projectBranch"), false);
    return result.councilFiles;
  };
  for (const [name, expected] of [
    ["config.jsonc", "roster"], ["local.jsonc", "roster"],
    ["role-policy.jsonc", "policy"], ["favourite-council-config.jsonc", "favourite"],
  ]) {
    replace(name, "{}");
    const before = await revisions();
    replace(name, "[]");
    const after = await revisions();
    assert.deepEqual(Object.keys(after).filter(key => after[key] !== before[key]), [expected]);
    fs.unlinkSync(path.join(directory, name));
    const removed = await revisions();
    assert.deepEqual(Object.keys(removed).filter(key => removed[key] !== after[key]), [expected]);
  }
  fs.rmSync(path.dirname(directory), { recursive: true, force: true });
  assert.deepEqual(await projectCouncilPresence({ projectRoot: root, checkFiles: true }), { present: false });
});

test('project metadata reports the checked-out branch before any council files exist', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-council-branch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--initial-branch=feature/picker', root]);
  assert.deepEqual(await projectCouncilPresence({ projectRoot: root }),
    { present: false, gitCheckout: true, projectBranch: 'feature/picker', branchState: 'branch' });
  execFileSync('git', ['-C', root, 'symbolic-ref', 'HEAD', 'refs/heads/other-branch']);
  assert.equal((await projectCouncilPresence({ projectRoot: root })).projectBranch, 'other-branch');
});

test('council directory presence is advisory and needs neither a Git repo nor council files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-council-presence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(await projectCouncilPresence({ projectRoot: root }), { present: false, gitCheckout: false });
  fs.mkdirSync(path.join(root, '.codex-council'));
  assert.deepEqual(await projectCouncilPresence({ projectRoot: root }), { present: true, gitCheckout: false });
  fs.rmdirSync(path.join(root, '.codex-council'));
  fs.symlinkSync(root, path.join(root, '.codex-council'));
  assert.deepEqual(await projectCouncilPresence({ projectRoot: root }), { present: false, gitCheckout: false });
  fs.mkdirSync(path.join(root, ".git"));
  // A .git that Git cannot read is a checkout whose branch is unavailable, not a detached HEAD.
  assert.deepEqual(await projectCouncilPresence({ projectRoot: root }),
    { present: false, gitCheckout: true, branchState: 'unavailable' });
});

test('a detached HEAD is reported as detached, never as an unknown or invented branch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-council-detached-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', root]);
  git('commit', '--allow-empty', '-q', '-m', 'one');
  git('checkout', '-q', '--detach');
  const result = await projectCouncilPresence({ projectRoot: root });
  assert.deepEqual(result, { present: false, gitCheckout: true, branchState: 'detached' });
  assert.equal('projectBranch' in result, false);
});

test('active council requires an exact selected model while off roles keep dormant choices', () => {
  const chosen = { kind: 'codex-acp', modelId: 'model-a', effortId: 'high', accessMode: 'sandboxed', targetMode: 'isolated-worktree' };
  const roles = config({ workhorse: role([{ agent: chosen.kind, model: chosen.modelId,
    'reasoning-effort': chosen.effortId }]) }).roles;
  const preferences = { parallelAgents: Object.fromEntries(ROLE_NAMES.map(name => [name, 0])),
    selectedMembers: Object.fromEntries(ROLE_NAMES.map(name => [name, []])) };
  const check = (prefs, selected = [chosen]) => validateActiveRoleSelection(prefs, roles, selected);
  preferences.selectedMembers.workhorse = [chosen];
  assert.equal(check(preferences).ok, true, 'an off role keeps its saved models without becoming active');
  assert.deepEqual(selectedCouncilRoles(roles, preferences).workhorse.seats, [], 'off roles expose no dispatch seats');
  preferences.parallelAgents.workhorse = 1;
  assert.equal(check(preferences).ok, true);
  // A saved member carrying only half of its permission scope never matches a selected choice.
  for (const dropped of ['accessMode', 'targetMode']) {
    const { [dropped]: _dropped, ...partial } = chosen;
    const result = check({ ...preferences, selectedMembers: { ...preferences.selectedMembers, workhorse: [partial] } });
    assert.deepEqual(result.blockers.map(blocker => [blocker.code, blocker.role]),
      [['council_role_model_required', 'workhorse']], `a member without ${dropped} is not the selected choice`);
  }
  preferences.parallelAgents.planner = 1;
  preferences.selectedMembers.planner = [chosen];
  assert.equal(check(preferences).ok, true, 'the same exact model can be selected for multiple enabled roles');
  preferences.parallelAgents.planner = 0;
  assert.equal(check(preferences).ok, true, 'the off planner retains its selection without blocking Send');
  assert.deepEqual(selectedCouncilRoles(roles, preferences).planner.seats, []);
  preferences.selectedMembers.planner = [];
  assert.deepEqual(check(preferences, []).blockers.map(item => item.code), ['council_role_model_required']);
  assert.deepEqual(check(preferences, [{ ...chosen, effortId: 'low' }]).blockers.map(item => item.code),
    ['council_role_model_required'], 'model and effort must both match');
  preferences.mainRoles = ['workhorse'];
  assert.equal(check(preferences, []).ok, true, 'Main pauses the saved ACP members');
  assert.equal(validateActiveRoleSelection(null, roles, []).ok, true, 'an inactive council is not checked');
  preferences.mainRoles = [];
  preferences.parallelAgents.workhorse = 0;
  assert.equal(check(preferences, []).ok, true, 'saved models that are not selected are dormant');
  const legacy = { parallelAgents: preferences.parallelAgents };
  assert.equal(check(legacy).ok, true, 'a disabled legacy roster is not an explicit role selection');
  legacy.parallelAgents.workhorse = 1;
  assert.equal(check(legacy).ok, true, 'an enabled legacy role can use an exactly selected roster seat');
  assert.throws(() => check({ ...preferences, mainRoles: 'workhorse' }), /invalid/);
  assert.throws(() => check({ ...preferences, parallelAgents: { ...preferences.parallelAgents, planner: -1 } }), /invalid/);
});

test('no role selection is blocked by its read or write access', () => {
  const haiku = { kind: 'claude-code', modelId: 'haiku', effortId: 'high' };
  const seats = [{ agent: haiku.kind, model: haiku.modelId, 'reasoning-effort': haiku.effortId }];
  const roles = config(Object.fromEntries(ROLE_NAMES.map(name => [name, { quorum: 1, width: 2, seats }]))).roles;
  const grants = [haiku, { ...haiku, targetMode: 'isolated-worktree' }, { ...haiku, targetMode: 'current-branch' },
    { ...haiku, assignedWorkspace: { path: '/tmp/ws', access: 'read-write' } }];
  for (const role of ROLE_NAMES) for (const grant of grants) {
    const result = validateActiveRoleSelection({
      parallelAgents: Object.fromEntries(ROLE_NAMES.map(name => [name, name === role ? 1 : 0])),
      selectedMembers: Object.fromEntries(ROLE_NAMES.map(name => [name, name === role ? [haiku] : []])),
    }, roles, [grant]);
    assert.deepEqual(result.blockers, [], `${role} ${grant.targetMode ?? grant.assignedWorkspace?.access ?? 'read-only'}`);
  }
});

test('turn preferences preserve quorum and membership, accept zero and reject expanded or stale limits', () => {
  const roles = config().roles;
  roles.workhorse['parallel-agents'] = 1;
  const before = JSON.stringify(roles), policy = councilPreferencesPolicy(roles);
  const value = { version: 1, revision: policy.revision, rankWorkhorses: false, newPlanningTask: false,
    parallelAgents: Object.fromEntries(ROLE_NAMES.map(role => [role, 0])) };
  assert.deepEqual(validateCouncilPreferences(value, roles), value);
  value.parallelAgents.planner = 1; value.parallelAgents.workhorse = 1; value.rankWorkhorses = true;
  assert.deepEqual(validateCouncilPreferences(value, roles), { ...value, rankWorkhorses: false });
  assert.equal(validateCouncilPreferences({ ...value, parallelAgents: { ...value.parallelAgents, planner: 0 } }, roles).rankWorkhorses, false,
    'a retired preference does not block old saved settings');
  assert.equal(JSON.stringify(roles), before);
  for (const patch of [{ version: 2 }, { revision: 'a'.repeat(64) }, { rankWorkhorses: 'yes' },
    { quorum: 0 }, { parallelAgents: {} }, { parallelAgents: { ...value.parallelAgents, workhorse: 2 } },
    { parallelAgents: { ...value.parallelAgents, critic: -1 } },
    { parallelAgents: { ...value.parallelAgents, critic: 0.5 } },
    { parallelAgents: { ...value.parallelAgents, other: 1 } }])
    assert.throws(() => validateCouncilPreferences({ ...value, ...patch }, roles));
  roles.planner.quorum = 1;
  assert.throws(() => validateCouncilPreferences(value, roles), /policy changed/);
});

test('automatic plan approval is an explicit boolean turn preference', () => {
  const roles = config().roles;
  const value = { version: 1, revision: councilPreferencesPolicy(roles).revision,
    rankWorkhorses: false, newPlanningTask: false,
    parallelAgents: Object.fromEntries(ROLE_NAMES.map(role => [role, 0])) };
  assert.equal(validateCouncilPreferences(value, roles).autoApprovePlans, undefined);
  for (const allowed of [true, false])
    assert.equal(validateCouncilPreferences({ ...value, autoApprovePlans: allowed }, roles).autoApprovePlans, allowed);
  for (const invalid of [null, 1, 'true', {}, []])
    assert.throws(() => validateCouncilPreferences({ ...value, autoApprovePlans: invalid }, roles), /invalid/);
});

test('council policy guard refuses missing, malformed, replaced or changed declarations', async t => {
  const root = fixture(), directory = path.join(root, '.codex-council');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(directory, 'config.jsonc'), overlay = path.join(directory, 'local.jsonc');
  const original = JSON.stringify(config()); fs.writeFileSync(file, original);
  const revision = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy.revision;
  const guard = createCouncilPolicyGuard(root, revision);
  assert.doesNotThrow(() => guard.assertCurrent());
  fs.writeFileSync(overlay, '{ invalid'); assert.throws(() => guard.assertCurrent());
  fs.rmSync(overlay); fs.writeFileSync(file, JSON.stringify(config({ planner: { quorum: 0, width: 3, seats: [] } })));
  assert.doesNotThrow(() => guard.assertCurrent(), "old declaration limits do not change the effective policy");
  const policyFile = path.join(directory, "config", "role-policy.jsonc");
  fs.mkdirSync(path.dirname(policyFile));
  const policy = { version: 1, roles: structuredClone(parseCouncilRolePolicy(null).roles) };
  policy.roles.planner["parallel-agents"] = 2;
  fs.writeFileSync(policyFile, JSON.stringify(policy));
  const changed = await loadProjectCouncilDefaults({ projectRoot: root });
  assert.equal(changed.turnPolicy.roles.planner.parallelAgents, 2);
  assert.throws(() => guard.assertCurrent());
  fs.rmSync(policyFile);
  assert.doesNotThrow(() => guard.assertCurrent());
  fs.writeFileSync(file, original); fs.renameSync(file, file + '.real'); fs.symlinkSync('config.jsonc.real', file);
  assert.throws(() => guard.assertCurrent());
  fs.rmSync(file); fs.renameSync(file + '.real', file); assert.doesNotThrow(() => guard.assertCurrent());
  fs.renameSync(path.join(root, '.git'), path.join(root, '.git-away'));
  assert.throws(() => guard.assertCurrent(), /Git|checkout/);
  fs.renameSync(path.join(root, '.git-away'), path.join(root, '.git'));
  fs.renameSync(directory, directory + '.old'); fs.mkdirSync(directory); fs.writeFileSync(file, original);
  assert.throws(() => guard.assertCurrent(), /replaced/);
});

test('council policy guard binds Git metadata while allowing ordinary repository updates', async t => {
  const root = fixture(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.codex-council/config.jsonc'), JSON.stringify(config()));
  const revision = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy.revision;
  const guard = createCouncilPolicyGuard(root, revision);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'fixture']);
  assert.doesNotThrow(() => guard.assertCurrent(), 'ordinary Git configuration does not replace the checkout');
  fs.renameSync(path.join(root, '.git'), path.join(root, '.git-old'));
  execFileSync('git', ['init', '-q', root]);
  assert.throws(() => guard.assertCurrent(), /replaced|changed|Git|checkout/, 'another valid repository at the same path is refused');
});

test('council policy guard supports linked worktrees and binds their Git pointer', async t => {
  const root = fixture(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
  const linked = path.join(root, 'linked');
  execFileSync('git', ['-C', root, 'worktree', 'add', '--quiet', '--detach', linked]);
  fs.mkdirSync(path.join(linked, '.codex-council'));
  fs.writeFileSync(path.join(linked, '.codex-council/config.jsonc'), JSON.stringify(config()));
  const revision = (await loadProjectCouncilDefaults({ projectRoot: linked })).turnPolicy.revision;
  const guard = createCouncilPolicyGuard(linked, revision);
  assert.doesNotThrow(() => guard.assertCurrent());
  const pointer = path.join(linked, '.git'), original = fs.readFileSync(pointer);
  fs.renameSync(pointer, pointer + '.old'); fs.writeFileSync(pointer, original);
  assert.throws(() => guard.assertCurrent(), /replaced|changed|Git|checkout/, 'replacing the pointer is refused even if its text is unchanged');
});

// Real checkouts of a committed council, its policy-free ancestor and a changed one.
async function switchableCheckout(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-council-switch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  const council = path.join(root, '.codex-council'), file = path.join(council, 'config.jsonc');
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  git('commit', '-q', '--allow-empty', '-m', 'before the council'); git('branch', 'snapshot');
  fs.mkdirSync(council); fs.writeFileSync(file, JSON.stringify(config()));
  fs.writeFileSync(path.join(council, '.gitignore'), '/local.jsonc\n/model-catalog.jsonc\n');
  git('add', '.'); git('commit', '-q', '-m', 'council');
  const revision = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy.revision;
  const unassigned = guard => guard.assertCurrent({ unassigned: true });
  return { root, git, council, file, unassigned, guard: () => createCouncilPolicyGuard(root, revision) };
}

test('council policy guard accepts only a clean switch to a commit without the council, for unassigned work', async t => {
  const { root, git, council, file, unassigned, guard: create } = await switchableCheckout(t);
  const guard = create();
  const refused = message => { assert.throws(() => unassigned(guard), undefined, message); assert.equal(guard.policyFreeCheckout(), null, message); };
  const allowed = () => { assert.doesNotThrow(() => unassigned(guard)); assert.ok(guard.policyFreeCheckout()); };
  // Missing at the original commit is a deletion, whatever state the index is in.
  fs.renameSync(council, council + '.away'); refused('deleted on disk');
  git('rm', '-rq', '--cached', '.codex-council'); refused('deletion staged');
  git('reset', '-q'); fs.renameSync(council + '.away', council); assert.doesNotThrow(() => unassigned(guard));

  git('checkout', '-q', 'snapshot'); assert.equal(fs.existsSync(council), false); allowed();
  assert.throws(() => guard.assertCurrent(), undefined, 'role work needs the policy on disk');
  git('checkout', '-q', '--detach'); allowed();
  // Anything council-shaped on disk or in the index is an override.
  fs.mkdirSync(council); allowed();
  for (const name of ['local.jsonc', 'config.jsonc', 'agents.json', 'notes.md', '.gitignore']) {
    fs.writeFileSync(path.join(council, name), '{}'); refused(name); fs.rmSync(path.join(council, name)); }
  fs.symlinkSync('/dev/null', path.join(council, 'model-catalog.jsonc')); refused('linked catalog');
  fs.rmSync(path.join(council, 'model-catalog.jsonc')); fs.rmdirSync(council);
  fs.symlinkSync('missing', council); refused('dangling link'); fs.rmSync(council);
  git('checkout', 'main', '--', '.codex-council'); refused('staged and restored policy');
  fs.rmSync(council, { recursive: true }); refused('policy staged only');
  git('reset', '-q'); allowed();
  // The original branch must still name the commit the grant was checked against.
  const main = git('rev-parse', 'main');
  git('update-ref', 'refs/heads/main', 'snapshot'); refused('original branch moved');
  git('update-ref', '-d', 'refs/heads/main'); refused('original branch deleted');
  git('update-ref', 'refs/heads/main', main); allowed();
  git('pack-refs', '--all'); allowed();
  git('update-ref', 'refs/heads/main', 'snapshot'); refused('packed branch moved');
  git('update-ref', 'refs/heads/main', main); allowed();
  process.env.GIT_DIR = path.join(root, '.git');
  try { refused('redirected Git'); } finally { delete process.env.GIT_DIR; }

  git('checkout', '-q', 'main');
  assert.doesNotThrow(() => guard.assertCurrent(), 'the recreated directory holds the original committed policy');
  assert.equal(guard.policyFreeCheckout(), null);
  // Once accepted, the recreated directory is bound as the original was.
  fs.renameSync(council, council + '.old'); fs.cpSync(council + '.old', council, { recursive: true });
  fs.appendFileSync(path.join(council, '.gitignore'), '/extra\n');
  assert.throws(() => guard.assertCurrent(), /replaced/, 'a replaced, edited directory is not a return');
  fs.rmSync(council, { recursive: true }); fs.renameSync(council + '.old', council); assert.doesNotThrow(() => guard.assertCurrent());
  git('checkout', '-q', '-b', 'changed');
  const policy = { version: 1, roles: structuredClone(parseCouncilRolePolicy(null).roles) };
  policy.roles.planner['parallel-agents'] = 2;
  fs.writeFileSync(path.join(council, 'role-policy.jsonc'), JSON.stringify(policy)); git('add', '.'); git('commit', '-qm', 'changed');
  refused('another commit with a changed policy');
  git('checkout', '-q', 'main'); assert.doesNotThrow(() => guard.assertCurrent());
  fs.renameSync(path.join(root, '.git'), path.join(root, '.git-away'));
  execFileSync('git', ['clone', '-q', '--bare', path.join(root, '.git-away'), path.join(root, '.git')]);
  execFileSync('git', ['-C', root, 'config', 'core.bare', 'false']); git('symbolic-ref', 'HEAD', 'refs/heads/snapshot'); git('reset', '-q');
  fs.rmSync(council, { recursive: true }); refused('another repository at the same path');
  assert.equal(fs.existsSync(file), false);
});

test('council policy guard needs a committed, unmodified council before it accepts a switch', async t => {
  for (const [name, prepare] of Object.entries({
    'modified file': ({ council }) => fs.appendFileSync(path.join(council, '.gitignore'), '/extra\n'),
    'untracked file': ({ council }) => fs.writeFileSync(path.join(council, 'notes.md'), 'x'),
    'ignored override': ({ council }) => fs.writeFileSync(path.join(council, 'local.jsonc'), '{"version":2,"roles":{}}'),
    'hidden edit': ({ council, git }) => { git('update-index', '--assume-unchanged', '.codex-council/.gitignore');
      fs.appendFileSync(path.join(council, '.gitignore'), '/extra\n'); },
    'detached start': ({ git }) => git('checkout', '-q', '--detach'),
  })) {
    const context = await switchableCheckout(t), { root, council, git, unassigned } = context;
    prepare(context);
    const guard = context.guard();
    assert.doesNotThrow(() => guard.assertCurrent(), name + ' still works in place');
    git('update-index', '--no-assume-unchanged', '.codex-council/.gitignore'); git('checkout', '-q', '-f', 'snapshot');
    fs.rmSync(council, { recursive: true, force: true });
    assert.throws(() => unassigned(guard), undefined, name); assert.equal(root, context.root);
  }
  const ready = await switchableCheckout(t);
  fs.writeFileSync(path.join(ready.council, 'model-catalog.jsonc'), '{}');
  const guard = ready.guard(); ready.git('checkout', '-q', 'snapshot');
  assert.deepEqual(fs.readdirSync(ready.council), ['model-catalog.jsonc']);
  assert.doesNotThrow(() => ready.unassigned(guard), 'the generated catalog is not policy');
});

test('council policy guard proves an unchanged policy-free checkout without starting Git again', async t => {
  const { git, unassigned, guard: create } = await switchableCheckout(t), runs = countGit(t), guard = create();
  git('checkout', '-q', 'snapshot');
  for (let i = 0; i < 3; i++) unassigned(guard);
  assert.equal(runs(() => { for (let i = 0; i < 25; i++) unassigned(guard); }), 0);
  assert.ok(runs(() => { git('commit', '-q', '--allow-empty', '-m', 'later'); unassigned(guard); }) > 1);
});

// Count real Git processes through a PATH shim, not an injected fake.
function countGit(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-council-git-')), log = path.join(bin, 'log');
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), previous = process.env.PATH;
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho run >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + previous;
  t.after(() => { process.env.PATH = previous; fs.rmSync(bin, { recursive: true, force: true }); });
  return action => {
    fs.writeFileSync(log, ''); action();
    return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
  };
}

async function guardedCheckouts(t) {
  const root = fixture(); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
  const linked = path.join(root, 'linked');
  execFileSync('git', ['-C', root, 'worktree', 'add', '--quiet', '--detach', linked]);
  fs.mkdirSync(path.join(linked, '.codex-council'));
  for (const checkout of [root, linked])
    fs.writeFileSync(path.join(checkout, '.codex-council/config.jsonc'), JSON.stringify(config()));
  const revision = (await loadProjectCouncilDefaults({ projectRoot: root })).turnPolicy.revision;
  return { root, linked, revision };
}

test('council policy guard starts no Git process while every resolution input is unchanged', async t => {
  const { root, linked, revision } = await guardedCheckouts(t), runs = countGit(t);
  for (const checkout of [root, linked]) {
    let guard;
    // Two runs resolve the checkout; the rest find no committed council on a branch to return to.
    assert.equal(runs(() => { guard = createCouncilPolicyGuard(checkout, revision); }), checkout === root ? 4 : 3);
    assert.equal(runs(() => { for (let i = 0; i < 25; i++) guard.assertCurrent(); }), 0);
    // An ordinary configuration edit is accepted, but only after asking Git again.
    execFileSync('git', ['-C', root, 'config', 'user.name', 'changed-' + path.basename(checkout)]);
    assert.ok(runs(() => guard.assertCurrent()) > 0);
    assert.equal(runs(() => guard.assertCurrent()), 0);
  }
});

test('council policy guard asks Git again for each changed resolution input and refuses what Git refuses', async t => {
  const { root, linked, revision } = await guardedCheckouts(t), runs = countGit(t);
  const gitDir = path.join(root, '.git'), linkedDir = path.join(gitDir, 'worktrees', 'linked');
  const refuses = (checkout, change, undo) => {
    const guard = createCouncilPolicyGuard(checkout, revision);
    assert.equal(runs(() => guard.assertCurrent()), 0);
    change();
    try { assert.ok(runs(() => assert.throws(() => guard.assertCurrent())) > 0); } finally { undo(); }
    assert.doesNotThrow(() => guard.assertCurrent());
  };
  const rewrite = (file, text) => { const original = fs.readFileSync(file); return [() => fs.writeFileSync(file, text), () => fs.writeFileSync(file, original)]; };
  const move = file => [() => fs.renameSync(file, file + '.away'), () => fs.renameSync(file + '.away', file)];
  refuses(root, ...rewrite(path.join(gitDir, 'HEAD'), 'not a ref\n'));
  refuses(root, ...rewrite(path.join(gitDir, 'config'), '[core]\n\trepositoryformatversion = 99\n'));
  refuses(root, ...rewrite(path.join(gitDir, 'config'), '[core]\n\trepositoryformatversion = 0\n\tworktree = /\n'));
  refuses(root, ...move(path.join(gitDir, 'objects')));
  refuses(root, ...move(path.join(gitDir, 'refs')));
  refuses(linked, ...rewrite(path.join(linkedDir, 'commondir'), '../../missing\n'));
  refuses(linked, ...rewrite(path.join(linkedDir, 'HEAD'), 'not a ref\n'));
  refuses(root, () => { process.env.GIT_DIR = linkedDir; }, () => { delete process.env.GIT_DIR; });
});

test('council policy guard keeps asking Git when core.worktree makes the layout indirect', async t => {
  const { root, revision } = await guardedCheckouts(t), runs = countGit(t);
  execFileSync('git', ['-C', root, 'config', 'core.worktree', root]);
  const guard = createCouncilPolicyGuard(root, revision);
  assert.equal(runs(() => guard.assertCurrent()), 2);
});

test('new planning task needs three distinct selected Planner tuples and three parallel agents', () => {
  const seats = ['a', 'b', 'c', 'd'].map(model => ({ agent: 'muse', model, 'reasoning-effort': 'max' }));
  const roles = config({ planner: { quorum: 1, width: 4, 'parallel-agents': 4, seats } }).roles;
  const selected = seats.slice(0, 3).map(seat => ({ kind: seat.agent, modelId: seat.model, effortId: seat['reasoning-effort'] }));
  const value = { version: 1, revision: councilPreferencesPolicy(roles).revision, rankWorkhorses: false,
    newPlanningTask: true, parallelAgents: Object.fromEntries(ROLE_NAMES.map(role => [role, role === 'planner' ? 3 : 0])) };
  const before = JSON.stringify(roles);
  assert.deepEqual(validateCouncilPreferences(value, roles, selected), value);
  for (const choices of [[], selected.slice(0, 2), [selected[0], selected[0], selected[1]],
    [...selected.slice(0, 2), { ...selected[2], effortId: 'high' }],
    [...selected.slice(0, 2), { ...selected[2], kind: 'pi' }]])
    assert.throws(() => validateCouncilPreferences(value, roles, choices), /three eligible selected Planner/);
  for (const count of [0, 1, 2]) assert.throws(() => validateCouncilPreferences({ ...value,
    parallelAgents: { ...value.parallelAgents, planner: count } }, roles, selected), /above two/);
  for (const malformed of [null, 1, 'true', {}, []])
    assert.throws(() => validateCouncilPreferences({ ...value, newPlanningTask: malformed }, roles, selected), /invalid/);
  assert.throws(() => validateCouncilPreferences({ ...value, newTask: true }, roles, selected), /invalid/);
  const { newPlanningTask, ...legacy } = value;
  assert.equal(validateCouncilPreferences(legacy, roles).newPlanningTask, false, 'old preferences default off');
  assert.equal(JSON.stringify(roles), before, 'the hint never changes membership or policy');
});

test('DeepSeek seats use workflow v3 without accepting an unknown provider', async () => {
  const root = fixture();
  try {
    const seat = { agent: 'deepseek', model: 'deepseek-v4-pro', 'reasoning-effort': 'max' };
    const source = config({ workhorse: role([seat]) });
    assert.equal(hostParse(JSON.stringify(source)).ok, true);
    fs.writeFileSync(path.join(root, '.codex-council/config.jsonc'), JSON.stringify(source));
    const loaded = await loadProjectCouncilDefaults({ projectRoot: root });
    assert.equal(loaded.workflowVersion, 3);
    assert.equal(loaded.declaration.state, 'populated');
    assert.equal(loaded.declaration.mainMayExecute, false);
    assert.deepEqual(loaded.defaults, [{ kind: 'deepseek', modelId: 'deepseek-v4-pro', effortId: 'max', roles: ['workhorse'] }]);
    source.roles.workhorse.seats[0].agent = 'not-a-provider';
    assert.equal(hostParse(JSON.stringify(source)).ok, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("project council defaults merge local role overrides and deduplicate exact agent tuples", async () => {
  const root = fixture();
  try {
    const claude = { agent: "claude-code", model: "sonnet", "reasoning-effort": "low" };
    fs.writeFileSync(path.join(root, ".codex-council", "config.jsonc"),
      "// project defaults\n" + JSON.stringify(config({ planner: role([claude]), critic: role([claude]) }), null, 2));
    fs.writeFileSync(path.join(root, ".codex-council", "local.jsonc"), JSON.stringify({ version: 2,
      roles: { planner: role([{ agent: "pi", model: "xai/grok-4.7", "reasoning-effort": "high" }]) } }, null, 2));
    const result = await loadProjectCouncilDefaults({ projectRoot: root });
    assert.deepEqual(result.defaults, [
      { kind: "pi", modelId: "xai/grok-4.7", effortId: "high", roles: ["planner"] },
      { kind: "claude-code", modelId: "sonnet", effortId: "low", roles: ["critic"] },
    ]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("project council defaults preserve different tuples for one agent", async () => {
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, ".codex-council", "config.jsonc"), JSON.stringify(config({
      planner: role([{ agent: "claude-code", model: "sonnet", "reasoning-effort": "low" }]),
      critic: role([{ agent: "claude-code", model: "opus", "reasoning-effort": "high" }]),
    }), null, 2));
    const loaded = await loadProjectCouncilDefaults({ projectRoot: root });
    assert.deepEqual(loaded.defaults.map(({ modelId, effortId }) => [modelId, effortId]),
      [["sonnet", "low"], ["opus", "high"]]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('automatic writes are explicit, per-role project defaults', async () => {
  const policy = flags => JSON.stringify({ version: 1, roles: Object.fromEntries(ROLE_NAMES.map(name => [name,
    { quorum: 1, width: 2, 'parallel-agents': 1, ...(Object.hasOwn(flags, name) ? { 'auto-writes': flags[name] } : {}) }])) });
  for (const name of ROLE_NAMES) for (const value of [true, false, 'true', null, 1])
    assert.equal(parseCouncilRolePolicy(policy({ [name]: value })).ok, typeof value === 'boolean', `${name} ${value}`);
  const unset = parseCouncilRolePolicy(policy({})).roles;
  assert.equal(unset.workhorse['auto-writes'], false);
  assert.deepEqual(ROLE_NAMES.filter(name => Object.hasOwn(unset[name], 'auto-writes')), ['workhorse'],
    'unset roles add no key, so saved preference revisions do not move');
  const root = fixture();
  try {
    fs.writeFileSync(path.join(root, '.codex-council/config.jsonc'), JSON.stringify(config({})));
    for (const name of [null, ...ROLE_NAMES]) {
      fs.writeFileSync(path.join(root, '.codex-council/role-policy.jsonc'), policy(name ? { [name]: true } : {}));
      const loaded = await loadProjectCouncilDefaults({ projectRoot: root });
      assert.equal(loaded.autoWorkhorseWrites, name !== null, String(name));
      assert.deepEqual(ROLE_NAMES.filter(entry => loaded.turnPolicy.roles[entry].autoWrites), name ? [name] : [],
        'only the role that opted in selects writes');
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("picker imports investigator and reports six roles without selecting a missing role", async () => {
  const root = fixture();
  try {
    const seat = { agent: "claude-code", model: "opus", "reasoning-effort": "high" };
    const source = config({ investigator: role([seat]) });
    fs.writeFileSync(path.join(root, ".codex-council/config.jsonc"), JSON.stringify(source));
    const result = await loadProjectCouncilDefaults({ projectRoot: root });
    assert.equal(result.roleCount, 6);
    assert.deepEqual(result.defaults, [{ kind: seat.agent, modelId: seat.model, effortId: "high", roles: ["investigator"] }]);
    source.version = 1;
    fs.writeFileSync(path.join(root, ".codex-council/config.jsonc"), JSON.stringify(source));
    await assert.rejects(loadProjectCouncilDefaults({ projectRoot: root }), /explicitly migrate/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test("host and shipped parsers agree on ranked configuration and invalid limits", async () => {
  const { parseCouncilConfig: shippedParse, parseCouncilRolePolicy: shippedPolicy } = await import("../../scripts/acp/council-config.mjs");
  const seat = { agent: "claude-code", model: "opus", "reasoning-effort": "high", rank: 2 };
  const valid = config({ investigator: { quorum: 99, width: "ignored", "parallel-agents": 0, seats: [seat] } });
  const policy = { version: 1, roles: structuredClone(parseCouncilRolePolicy(null).roles) };
  policy.roles.investigator = { quorum: 3, width: 4, "parallel-agents": 2 };
  const rolePolicy = parseCouncilRolePolicy(JSON.stringify(policy));
  assert.equal(rolePolicy.ok, true);
  assert.deepEqual(rolePolicy, shippedPolicy(JSON.stringify(policy)));
  const fixtures = [valid, config()];
  for (const value of [0, -1, 1.5, null, true, "1", 2 ** 54]) {
    const bad = structuredClone(valid); bad.roles.investigator.seats[0].rank = value; fixtures.push(bad);
  }
  for (const value of [0, -1, 1.5, null, true, "2", 5, 2 ** 54]) {
    const bad = structuredClone(policy);
    bad.roles.investigator["parallel-agents"] = value;
    const input = JSON.stringify(bad);
    assert.equal(parseCouncilRolePolicy(input).ok, false);
    assert.deepEqual(parseCouncilRolePolicy(input), shippedPolicy(input));
  }
  const duplicate = structuredClone(valid); duplicate.roles.investigator.seats.push({ ...seat, rank: 1 }); fixtures.push(duplicate);
  for (const [index, source] of fixtures.entries()) {
    const options = { rolePolicy: rolePolicy.roles };
    const a = shippedParse(JSON.stringify(source), options), b = hostParse(JSON.stringify(source), options);
    assert.equal(a.ok, index < 2);
    assert.equal(b.ok, a.ok);
    assert.deepEqual(b.roles, a.roles);
    if (a.ok) {
      assert.deepEqual(a.roles.investigator, { ...policy.roles.investigator, seats: source.roles.investigator.seats });
    }
  }
});

test("picker accepts ranking metadata without changing tuple identity", async () => {
  const root = fixture();
  try {
    const seat = { agent: "claude-code", model: "opus", "reasoning-effort": "high" };
    fs.writeFileSync(path.join(root, ".codex-council/config.jsonc"), JSON.stringify(config({
      investigator: { quorum: 1, width: 4, "parallel-agents": 2, seats: [{ ...seat, rank: 2 }] },
      critic: { quorum: 1, width: 2, seats: [{ ...seat, rank: 1 }] },
    })));
    const result = await loadProjectCouncilDefaults({ projectRoot: root });
    assert.deepEqual(result.defaults, [{ kind: seat.agent, modelId: seat.model, effortId: "high", roles: ["investigator", "critic"] }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('host and shipped parsers agree on opt-in producer compatibility', async () => {
  const { parseCouncilConfig: shipped } = await import('../../scripts/acp/council-config.mjs');
  for (const [name, from, expected] of [['planner',['investigator'],true],['architect',[],true],
    ['planner',['critic'],false],['workhorse',['investigator'],false],['critic',['planner'],false],
    ['planner',['planner'],false],['planner',['investigator','investigator'],false],['planner',null,false]]) {
    const source=config(); source.roles[name]['reuse-from']=from;
    const a=hostParse(JSON.stringify(source)), b=shipped(JSON.stringify(source));
    assert.equal(a.ok,expected);assert.equal(b.ok,expected);assert.deepEqual(a.roles,b.roles);
  }
});


test("member settings restrict each role without changing project policy, quorum or width", () => {
  const seats = ["a", "b", "c"].map(model => ({ agent: "muse", model, "reasoning-effort": "max" }));
  const roles = config(Object.fromEntries(ROLE_NAMES.map(name => [name, { quorum: 1, width: 4, seats }]))).roles;
  const original = JSON.stringify(roles), revision = councilPreferencesPolicy(roles).revision;
  const member = modelId => ({ kind: "muse", modelId, effortId: "max" });
  const preferences = { version: 1, revision, rankWorkhorses: false, newPlanningTask: false,
    parallelAgents: Object.fromEntries(ROLE_NAMES.map(name => [name, 3])),
    selectedMembers: Object.fromEntries(ROLE_NAMES.map(name => [name, [member("a")]])) };
  preferences.selectedMembers.planner = [];
  const checked = validateCouncilPreferences(preferences, roles);
  const selected = selectedCouncilRoles(roles, checked);
  assert.equal(selected.planner.seats.length, 0);
  assert.equal(selected.planner.quorum, 1); assert.equal(selected.planner.width, 4);
  assert.deepEqual(selected.investigator.seats, seats.slice(0, 1));
  assert.equal(JSON.stringify(roles), original);
  assert.equal(councilPreferencesPolicy(roles).revision, revision);
  assert.deepEqual(selectedCouncilRoles(roles, null), roles, "legacy project selections remain supported");
  const invalid = [null, [], {}, { ...preferences.selectedMembers, unknown: [] },
    { ...preferences.selectedMembers, planner: [member("outside")] },
    { ...preferences.selectedMembers, planner: [member("a"), member("a")] },
    { ...preferences.selectedMembers, planner: [{ ...member("a"), access: "write" }] }];
  for (const selectedMembers of invalid) assert.throws(() => validateCouncilPreferences({ ...preferences, selectedMembers }, roles));
  assert.throws(() => validateCouncilPreferences({ ...preferences, newPlanningTask: true }, roles,
    seats.map(seat => member(seat.model))), /three eligible selected/);
  assert.equal(validateCouncilPreferences({ ...preferences, newPlanningTask: true,
    selectedMembers: { ...preferences.selectedMembers, planner: seats.map(seat => member(seat.model)) } }, roles,
    seats.map(seat => member(seat.model))).newPlanningTask, true);
});

test('Main ownership pauses saved members and permits only exact owner-selected additions', () => {
  const seats = [{ agent: 'muse', model: 'a', 'reasoning-effort': 'max' }];
  const roles = config(Object.fromEntries(ROLE_NAMES.map(name => [name, { quorum: 1, width: 3, seats }]))).roles;
  const member = { kind: 'muse', modelId: 'a', effortId: 'max' };
  const added = { kind: 'pi', modelId: 'kimi-coding/k3.1-pro', effortId: 'high' };
  const prefs = { version: 1, revision: councilPreferencesPolicy(roles).revision,
    rankWorkhorses: false, newPlanningTask: false,
    parallelAgents: Object.fromEntries(ROLE_NAMES.map(role => [role, 1])),
    selectedMembers: Object.fromEntries(ROLE_NAMES.map(role => [role, [member, added]])), mainRoles: ['planner'] };
  const checked = validateCouncilPreferences(prefs, roles, [member, added]);
  assert.deepEqual(checked.mainRoles, ['planner']);
  assert.deepEqual(checked.selectedMembers.planner, [member, added], 'saved choices survive Main ownership');
  assert.deepEqual(selectedCouncilRoles(roles, checked).planner.seats, []);
  assert.equal(selectedCouncilRoles(roles, checked).workhorse.seats[1].model, added.modelId);
  assert.throws(() => validateCouncilPreferences(prefs, roles, [member]), /investigator, choice 2: .*is unavailable in this turn/);
  for (const mainRoles of [['unknown'], ['planner', 'planner'], null])
    assert.throws(() => validateCouncilPreferences({ ...prefs, mainRoles }, roles, [member, added]));
  assert.equal(validateCouncilPreferences({ ...prefs, rankWorkhorses: true }, roles, [member, added]).rankWorkhorses, false);
  assert.throws(() => validateCouncilPreferences({ ...prefs, parallelAgents: { ...prefs.parallelAgents, planner: 0 } }, roles, [member, added]));
});

test('dormant custom members remain saved but must be in the grant when activated', () => {
  const roles = config(Object.fromEntries(ROLE_NAMES.map(name => [name, { quorum: 1, width: 3, seats: [] }]))).roles;
  const custom = { kind: 'muse', modelId: 'custom-model', effortId: 'high' };
  const prefs = { version: 1, revision: councilPreferencesPolicy(roles).revision,
    rankWorkhorses: false, newPlanningTask: false,
    parallelAgents: Object.fromEntries(ROLE_NAMES.map(role => [role, 0])),
    selectedMembers: Object.fromEntries(ROLE_NAMES.map(role => [role, role === 'critic' ? [custom] : []])) };
  const checked = validateCouncilPreferences(prefs, roles);
  assert.deepEqual(checked.selectedMembers.critic, [custom]);
  assert.deepEqual(selectedCouncilRoles(roles, checked).critic.seats, []);
  const active = { ...prefs, parallelAgents: { ...prefs.parallelAgents, critic: 1 } };
  assert.throws(() => validateCouncilPreferences(active, roles), error =>
    error.message.includes(`critic, choice 1: ${custom.kind} ${custom.modelId} / ${custom.effortId}`) &&
    error.message.includes('unavailable in this turn’s agent selection') &&
    error.message.includes('remove it from Council roles'));
  assert.deepEqual(validateCouncilPreferences(active, roles, [custom]).selectedMembers.critic, [custom]);
  const saved = { ...custom, accessMode: 'trusted-full-host', targetMode: 'current-branch' };
  const scoped = { ...active, selectedMembers: { ...active.selectedMembers, critic: [saved] } };
  const changed = { ...custom, accessMode: 'sandboxed', targetMode: 'read-only' };
  assert.throws(() => validateCouncilPreferences(scoped, roles, [changed]), error =>
    error.message.includes('(trusted-full-host, current-branch)') &&
    error.message.includes('selected with different access or workspace settings'));
  const malformed = { ...prefs, selectedMembers: { ...prefs.selectedMembers, critic: [{ ...custom, modelId: 'bad\nmodel' }] } };
  assert.throws(() => validateCouncilPreferences(malformed, roles), /critic, choice 1: invalid saved member/);
});

test("project favourites create, replace and read a project-local JSONC draft", async (t) => {
  const { projectCouncilFavourite } = await import("./host-council-defaults.mjs");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-project-favourite-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projectRoot = path.join(home, "project");
  const otherRoot = path.join(home, "other");
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(otherRoot);
  const file = path.join(projectRoot, ".codex-council", "config", "favourite-council-config.jsonc");
  assert.deepEqual(await projectCouncilFavourite({ projectRoot }), { preset: null });
  const choice = { modelId: "model-one", effortId: "high", catalogRevision: "a".repeat(64),
    runtimeRevision: "b".repeat(64), trustedHost: true, projectFolder: "fixture" };
  const preferences = { version: 1, enabledRoles: ["planner"], revision: "c".repeat(64), autoApprovePlans: true,
    parallelAgents: Object.fromEntries(["investigator", "planner", "architect", "workhorse", "critic", "code-reviewer"]
      .map(role => [role, role === "planner" ? 1 : 0])) };
  await projectCouncilFavourite({ projectRoot, preset: { version: 1, configs: [["muse", choice]], preferences } });
  const initial = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(initial.configs[0][1].modelId, "model-one");
  assert.equal(Object.hasOwn(initial.configs[0][1], "trustedHost"), false);
  assert.equal(Object.hasOwn(initial.configs[0][1], "projectFolder"), false);
  const cli = fileURLToPath(new URL("../../scripts/acp/council-config.mjs", import.meta.url));
  execFileSync(process.execPath, [cli, "--init", projectRoot, "--no-catalog"], { stdio: "pipe" });
  assert.equal(fs.existsSync(path.join(projectRoot, ".codex-council", "config", "config.jsonc")), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), initial);
  assert.deepEqual(initial.preferences.enabledRoles, ["planner"]);
  assert.equal(Object.hasOwn(initial.preferences, "parallelAgents"), false);
  assert.equal(Object.hasOwn(initial.preferences, "revision"), false);
  assert.equal(Object.hasOwn(initial.preferences, "autoApprovePlans"), false);
  assert.deepEqual(await projectCouncilFavourite({ projectRoot: otherRoot }), { preset: null });
  await projectCouncilFavourite({ projectRoot,
    preset: { version: 1, configs: [["muse", { ...choice, modelId: "model-two" }]] } });
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored.preferences = { ...initial.preferences, parallelAgents: { planner: 999 } };
  const legacy = "// Favourite council\n" + JSON.stringify(stored);
  fs.writeFileSync(file, legacy);
  const { preset } = await projectCouncilFavourite({ projectRoot });
  assert.equal(preset.configs[0][1].modelId, "model-two");
  assert.deepEqual(preset.preferences.enabledRoles, ["planner"]);
  assert.equal(Object.hasOwn(preset.preferences, "parallelAgents"), false);
  assert.equal(fs.readFileSync(file, "utf8"), legacy);
});

test("project favourites keep an unchecked choice apart from an older one without access", async (t) => {
  const { projectCouncilFavourite } = await import("./host-council-defaults.mjs");
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "acp-project-favourite-access-"));
  t.after(() => fs.rmSync(projectRoot, { recursive: true, force: true }));
  const choice = { modelId: "model-one", effortId: "high", catalogRevision: "a".repeat(64),
    runtimeRevision: "b".repeat(64) };
  await projectCouncilFavourite({ projectRoot, preset: { version: 1, configs: [
    ["muse", { ...choice, access: null, alternatives: [{ ...choice, modelId: "model-two" }] }],
  ] } });
  const { preset } = await projectCouncilFavourite({ projectRoot });
  assert.equal(preset.configs[0][1].access, null);
  assert.equal(Object.hasOwn(preset.configs[0][1].alternatives[0], "access"), false);
});

test("project favourites refuse a linked settings directory without writing through it", async (t) => {
  const { projectCouncilFavourite } = await import("./host-council-defaults.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-project-favourite-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const council = path.join(root, ".codex-council");
  const target = path.join(root, "another-folder");
  fs.mkdirSync(council);
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(council, "config"), "dir");
  const preset = { version: 1, configs: [["muse", { modelId: "model-one", effortId: "high",
    catalogRevision: "a".repeat(64), runtimeRevision: "b".repeat(64) }]] };
  await assert.rejects(projectCouncilFavourite({ projectRoot: root, preset }), /symbolic links/);
  await assert.rejects(projectCouncilFavourite({ projectRoot: root }), /symbolic links/);
  assert.deepEqual(fs.readdirSync(target), []);
});

test("seat access reaches project defaults, and roles that disagree declare none", async () => {
  const root = fixture();
  try {
    const writer = { mode: "sandboxed", target: "isolated-worktree" };
    const shared = { agent: "claude-code", model: "sonnet", "reasoning-effort": "low" };
    const trusted = { agent: "pi", model: "xai/grok-4.7", "reasoning-effort": "high",
      access: { mode: "trusted-full-host", target: "read-only" } };
    const mixed = { agent: "muse", model: "muse-one", "reasoning-effort": "high" };
    fs.writeFileSync(path.join(root, ".codex-council", "config.jsonc"), JSON.stringify(config({
      planner: role([shared, { ...mixed, access: { mode: "sandboxed", target: "read-only" } }]),
      workhorse: role([{ ...shared, access: writer }, { ...mixed, access: writer }]) })));
    fs.writeFileSync(path.join(root, ".codex-council", "local.jsonc"), JSON.stringify({ version: 2,
      roles: { critic: role([trusted]) } }));
    const defaults = (await loadProjectCouncilDefaults({ projectRoot: root })).defaults;
    const byKind = Object.fromEntries(defaults.map(item => [item.kind, item]));
    assert.deepEqual(byKind["claude-code"].access, writer);
    assert.deepEqual(byKind.pi.access, trusted.access);
    assert.equal(byKind.muse.accessConflict, true);
    assert.equal(Object.hasOwn(byKind.muse, "access"), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the version 1 project favourite persists 64 choices and refuses a 65th", async () => {
  const { projectCouncilFavourite } = await import("./host-council-defaults.mjs");
  const root = fixture(), otherRoot = fixture();
  try {
    const revision = "a".repeat(64);
    const choice = (index) => ({ modelId: `model-${index}`, effortId: "high",
      catalogRevision: revision, runtimeRevision: revision });
    const [primary, ...alternatives] = Array.from({ length: 64 }, (_, index) => choice(index));
    const preset = { version: 1, configs: [["muse", { ...primary, alternatives }]] };
    await projectCouncilFavourite({ projectRoot: root, preset });
    // 64 choices (one primary plus 63 alternatives) survive a copy to another project.
    const file = path.join(".codex-council", "config", "favourite-council-config.jsonc");
    fs.mkdirSync(path.join(otherRoot, path.dirname(file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(otherRoot, file));
    assert.deepEqual(await projectCouncilFavourite({ projectRoot: otherRoot }), { preset });
    // The 65th choice is refused before anything is written, so the saved 64 remain.
    const overLimit = { version: 1, configs: [["muse", { ...primary, alternatives: [...alternatives, choice(64)] }]] };
    await assert.rejects(projectCouncilFavourite({ projectRoot: root, preset: overLimit }), /invalid model choice/);
    assert.deepEqual(await projectCouncilFavourite({ projectRoot: root }), { preset });
  } finally {
    for (const directory of [root, otherRoot]) fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the version 1 project favourite keeps portable access on choices and alternatives only", async () => {
  const { projectCouncilFavourite } = await import("./host-council-defaults.mjs");
  const root = fixture(), otherRoot = fixture();
  try {
    const revision = "a".repeat(64);
    const choice = (effortId, access) => ({ modelId: "model-one", effortId, catalogRevision: revision,
      runtimeRevision: revision, ...(access ? { access } : {}) });
    const primary = choice("high", { mode: "trusted-full-host", target: "current-branch" });
    const alternative = choice("low", { mode: "sandboxed", target: "read-only" });
    const preset = { version: 1, configs: [["muse", { ...primary, alternatives: [alternative, choice("medium")] }]] };
    await projectCouncilFavourite({ projectRoot: root, preset });
    // The file is copied to another project and loaded there unchanged.
    const file = path.join(".codex-council", "config", "favourite-council-config.jsonc");
    fs.mkdirSync(path.join(otherRoot, path.dirname(file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(otherRoot, file));
    assert.deepEqual(await projectCouncilFavourite({ projectRoot: otherRoot }), { preset });
    for (const access of [{ mode: "sandboxed" }, { mode: "root", target: "read-only" },
      { mode: "trusted-full-host", target: "read-only", routeId: "route" }, "trusted-full-host"]) {
      await assert.rejects(projectCouncilFavourite({ projectRoot: root,
        preset: { version: 1, configs: [["muse", choice("high", access)]] } }), /invalid access settings/);
    }
  } finally {
    for (const directory of [root, otherRoot]) fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("distinct access choices bind council roles to the exact access, target and folder", async () => {
  const { councilMemberSelected } = await import("./host-council-continuity.mjs");
  const roleNames = ["investigator", "planner", "critic", "architect", "workhorse", "code-reviewer"];
  const roles = Object.fromEntries(roleNames.map(role => [role, { quorum: 1, seats: [] }]));
  const base = { kind: "codex-acp", modelId: "same-model", effortId: "high" };
  const sandbox = { ...base, accessMode: "sandboxed", targetMode: "read-only" };
  const trusted = { ...base, accessMode: "trusted-full-host", targetMode: "current-branch", projectFolder: "packages/tools" };
  const preferences = member => ({
    parallelAgents: Object.fromEntries(roleNames.map(role => [role, role === "workhorse" ? 1 : 0])),
    selectedMembers: Object.fromEntries(roleNames.map(role => [role, role === "workhorse" ? [member] : []])),
  });
  const choices = [sandbox, trusted];
  const ambiguous = validateActiveRoleSelection(preferences(base), roles, choices);
  assert.equal(ambiguous.blockers.some(blocker => blocker.code === "council_role_choice_ambiguous"), true);
  assert.equal(validateActiveRoleSelection(preferences(sandbox), roles, choices).ok, true,
    "an explicit read-only choice stays selectable");
  assert.equal(validateActiveRoleSelection(preferences(trusted), roles, choices).ok, true);
  assert.equal(validateActiveRoleSelection(preferences(base), roles, [trusted]).ok, true);
  assert.equal(councilMemberSelected(preferences(trusted), "workhorse", trusted), true);
  assert.equal(councilMemberSelected(preferences(trusted), "workhorse", { ...trusted, accessMode: "sandboxed" }), false);
  assert.equal(councilMemberSelected(preferences(trusted), "workhorse", { ...trusted, targetMode: "isolated-worktree" }), false);
  assert.equal(councilMemberSelected(preferences(trusted), "workhorse", { ...trusted, projectFolder: "packages/other" }), false);
});

test("a project favourite never carries additional reasoning efforts to another project", async () => {
  const { projectCouncilFavourite } = await import("./host-council-defaults.mjs");
  const root = fixture();
  try {
    const revision = "a".repeat(64), access = { mode: "sandboxed", target: "read-only" };
    const exact = { modelId: "model-one", effortId: "high", catalogRevision: revision,
      runtimeRevision: revision, access };
    // A well-formed saved access scope must not revive the extra efforts either.
    const widened = { ...exact, allowedReasoningEfforts: ["max"],
      effortAccess: JSON.stringify([null, "read-only", null, null, false]) };
    const preset = choice => ({ version: 1, configs: [["muse", { ...choice, alternatives: [choice] }]] });
    await projectCouncilFavourite({ projectRoot: root, preset: preset(widened) });
    assert.deepEqual(await projectCouncilFavourite({ projectRoot: root }), { preset: preset(exact) });
    await assert.rejects(projectCouncilFavourite({ projectRoot: root,
      preset: preset({ ...exact, allowedReasoningEfforts: "max" }) }), /invalid model choice/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

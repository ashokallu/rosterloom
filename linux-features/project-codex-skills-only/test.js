'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const test = require('node:test');
const {loadEnabledLinuxFeatures, enabledLinuxFeatureInstallPlan} = require('../../scripts/lib/linux-features.js');
const root = path.resolve(__dirname, '../..');
const shared = path.join(__dirname, '../structured-user-decisions');
test('standalone policy is opt-in and does not enable unrelated features', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname,'feature.json')));
  assert.equal(manifest.defaultEnabled,false);
  for (const ids of [['project-codex-skills-only'], ['structured-user-decisions'], ['project-codex-skills-only','structured-user-decisions']]) {
    const options = {featuresRoot:path.join(root,'linux-features'), enabledFeatureIds:ids};
    const features = loadEnabledLinuxFeatures(options).map(f=>f.id);
    if (ids.length === 1 && ids[0] === 'project-codex-skills-only') assert.deepEqual(features,ids);
    const hooks = enabledLinuxFeatureInstallPlan(options).runtimeHooks;
    assert.equal(hooks.filter(h=>h.id==='project-codex-skills-only').length, Number(ids.includes('project-codex-skills-only')));
  }
  const hook=spawnSync('bash',[path.join(__dirname,'launcher-hook.sh')],{encoding:'utf8'});
  assert.equal(hook.status,0,hook.stderr);
  assert.equal(hook.stdout,'env CODEX_PROJECT_CODEX_SKILLS_ONLY=1\n');
});
test('shared receipt binds both ordered patches', () => {
  const files=[path.join(shared,'codex-0.179.0-alpha.5.1.patch'),path.join(__dirname,'codex-0.179.0-alpha.5.1.patch')];
  const hash=crypto.createHash('sha256');
  for(const file of files) hash.update(fs.readFileSync(file));
  const actual=spawnSync('bash',[path.join(shared,'patch-digest.sh')],{encoding:'utf8'});
  assert.equal(actual.status,0,actual.stderr);
  assert.equal(actual.stdout.trim(),hash.digest('hex'));
  assert.match(fs.readFileSync(path.join(__dirname,'stage.sh'),'utf8'), /bash "\$SCRIPT_DIR\/linux-features\/structured-user-decisions\/stage.sh"/);
});
test('patch affects only repository ancestor discovery with an independent runtime gate',()=>{
  const patch=fs.readFileSync(path.join(__dirname,'codex-0.179.0-alpha.5.1.patch'),'utf8');
  const removed=patch.split('\n').filter(l=>l.startsWith('-')&&!l.startsWith('---'));
  assert.deepEqual(removed,['-        candidates.push(directory.join(AGENTS_DIR_NAME).join(SKILLS_DIR_NAME));']);
  assert.match(patch,/CODEX_PROJECT_CODEX_SKILLS_ONLY/);
  assert.match(patch,/project_skill_directory\(false\), ".agents"/);
});
